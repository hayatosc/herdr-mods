import type { Target } from "./target.ts";
import type { Parsed } from "../screen/types.ts";
type Reset = { at: number; turn: number; baseline: string[]; clearedSessions: Set<string> };
import type { Entry, Session, Result, Lookup, Receipt, Message, Screen, Block, Position } from "../core/types.ts";
import { harnessIdentity, agentKeyOf } from "./target.ts";
import { withOptimisticPrompts, promptsForSession } from "../chat/prompt-receipts.ts";
import { terminalView } from "../chat/transcript-state.ts";
import { sessionTelemetry } from "../screen/model-picker.ts";
import { ViewTrust } from "./screen.ts";
import { backgroundPreview } from "./transcript-cache.ts";
import type { PastedImage } from "../chat/clipboard-images.ts";

const PAGE_SIZE = 40;

/**
 * Everything the chat knows about one conversation: a terminal address
 * running one harness process. When the pane's harness, process or launch
 * changes, the store retires this object and starts another, so async work
 * that captured the old one can never write into the new conversation.
 * `epoch` advances on an in-place reset (/clear) for the same reason.
 */
export class Conversation {
  address: string;
  identity: string | null;
  agentKey: string | null;
  alive = true;
  epoch = 0;
  entry: Entry | null = null;
  screen: Screen | null = null;
  session: Session | null = null;
  lookup: Lookup | null = null;
  sessionError: string | null = null;
  receipts: Receipt[] = [];
  reset: Reset | null = null;
  freshAt: number | null = null;
  freshDraftId: string | null = null;
  piBeforeChat: string[] | null = null;
  copilotStatusLine = false;
  turnLimit = PAGE_SIZE;
  lastResolvedSession: string | null = null;
  sessionCheck: { screenRead: boolean } | null = null;
  openCodePrompt: string | null = null;
  watch: { paths: string[] | null; sig: unknown } = { paths: null, sig: null };
  stateDir: string | null = null;
  lane: {
    running: boolean;
    issued: number;
    applied: number;
    again: boolean;
    force: boolean;
    started?: boolean;
    lastReadAt?: number;
    watching?: boolean;
    immediate?: boolean;
    noFeed?: boolean;
  } = { running: false, issued: 0, applied: 0, again: false, force: false };
  screenRead: { busy: boolean; at: number; view: string | null; key: string | null; stitched: boolean } = {
    busy: false,
    at: 0,
    view: null,
    key: null,
    stitched: false,
  };
  prefetchedSeq: number | null = null;
  viewTrust = new ViewTrust();
  sending: { start: number; delayed: boolean } | null = null;
  attaching: { paths: Set<string>; available: () => boolean; pastes: Promise<{ image: PastedImage } | { error: string }>[] } | null = null;
  error: string | null = null;
  readingPosition: Position | null = null;
  seenEpoch: string | null = null;
  markingSeen = false;
  loadingOlder = false;
  sendingAnswer: string | null = null;

  constructor(target: Target) {
    this.address = target.address;
    this.identity = harnessIdentity(target);
    this.agentKey = agentKeyOf(target);
  }

  owns(token: { conv: Conversation; epoch: number } | null) {
    return this.alive && token?.conv === this && token.epoch === this.epoch;
  }

  capture() {
    return { conv: this, epoch: this.epoch };
  }

  checkResumedScreen(view: string | null) {
    this.openCodePrompt = null;
    if (!this.agentKey || !(this.session?.id || this.lastResolvedSession || this.reset || this.screen?.parsed.meta.fresh)) return;
    if (view && view === this.screen?.controlScreen && !this.sessionCheck && !this.screen.parsed.meta.openCodeEnd) return;
    this.sessionCheck = { screenRead: false };
  }

  get redrawing() {
    return Boolean(this.agentKey && this.screen?.controlScreen === "");
  }

  get sessionId() {
    return this.entry?.sessionId ?? null;
  }

  get startedHere() {
    if (this.receipts.length) return true;
    if (this.freshAt === null || !this.session || this.session.hasEarlier || this.lookup?.piResumed) return false;
    // Claude can create the new log before its first prompt has a timestamp.
    if (
      this.agentKey === "claude" &&
      this.screen?.parsed.meta.fresh &&
      !this.session.messages.length &&
      this.lookup?.resetAt === this.freshAt
    )
      return true;
    // A first prompt entered in the terminal has no chat receipt. Resuming an older log can show the same screen.
    const first = this.session.messages.find((message) => message.role === "user")?.timestamp;
    const time = typeof first === "number" ? first : Date.parse(first ?? "");
    return time >= this.freshAt;
  }

  clear(reset: Reset | null) {
    this.epoch++;
    this.reset = reset;
    this.freshAt = reset?.at ?? null;
    this.freshDraftId = null;
    this.piBeforeChat = null;
    this.entry = null;
    this.screen = null;
    this.session = null;
    this.lookup = null;
    this.sessionError = null;
    this.sessionCheck = null;
    this.openCodePrompt = null;
    this.receipts = [];
    this.turnLimit = PAGE_SIZE;
    this.watch = { paths: null, sig: null };
    this.readingPosition = null;
    this.sending = null;
    this.sendingAnswer = null;
    this.error = null;
    this.attaching = null;
    this.loadingOlder = false;
    this.prefetchedSeq = null;
  }

  expandHistory() {
    this.loadingOlder = true;
    this.turnLimit += PAGE_SIZE;
  }

  compactHistory() {
    if (!this.session || this.session.restored || this.loadingOlder || this.sending || this.attaching) return;
    const recent = backgroundPreview(this.session);
    if (recent === this.session) return;
    this.session = recent;
    this.watch.sig = null;
    this.lane.applied = ++this.lane.issued;
    this.entry = composeEntry(this, null);
  }

  /** The harness began a new conversation: forget the shown one, and never pick its session again. */
  startOver(turn: number, baseline: string[], draftId: string | null = null) {
    const clearedSessions = new Set(this.reset?.clearedSessions);
    for (const id of [this.entry?.sessionId, this.session?.id, this.lastResolvedSession]) if (id) clearedSessions.add(id);
    this.lastResolvedSession = null;
    this.clear({ at: Date.now(), turn, baseline, clearedSessions });
    this.freshDraftId = draftId;
  }

  retire() {
    this.alive = false;
  }
}

const MAX_CONVERSATIONS = 64;

export class ConversationStore {
  byAddress = new Map<string, Conversation>();
  onCreate?: (conv: Conversation, target: Target) => void;

  get(address: string | null | undefined) {
    if (!address) return null;
    return this.byAddress.get(address) ?? null;
  }

  pruneClosed(terminals: { address: string }[], active: string | null) {
    if (this.byAddress.size < MAX_CONVERSATIONS) return;
    const live = new Set(terminals.map((t) => t.address));
    for (const [address, conv] of this.byAddress) {
      if (address === active || live.has(address)) continue;
      conv.retire();
      this.byAddress.delete(address);
    }
  }

  canPrefetch(address: string) {
    return this.byAddress.size < MAX_CONVERSATIONS || this.byAddress.has(address);
  }

  /** The conversation for this target, replacing one whose harness identity changed. */
  sync(target: Target): { conv: Conversation; replaced: boolean };
  sync(target: Target | null): { conv: Conversation | null; replaced: boolean };
  sync(target: Target | null) {
    if (!target) return { conv: null, replaced: false };
    const existing = this.byAddress.get(target.address);
    const identity = harnessIdentity(target);
    if (existing?.identity === identity) return { conv: existing, replaced: false };
    existing?.retire();
    const conv = new Conversation(target);
    this.byAddress.set(target.address, conv);
    this.onCreate?.(conv, target);
    if (this.byAddress.size > MAX_CONVERSATIONS) {
      const pair = this.byAddress.entries().next().value;
      if (!pair) throw new Error("Missing conversation");
      const [oldest, stale] = pair;
      if (oldest !== target.address) {
        stale.retire();
        this.byAddress.delete(oldest);
      }
    }
    return { conv, replaced: Boolean(existing) };
  }

  retireAll() {
    for (const conv of this.byAddress.values()) conv.retire();
    this.byAddress.clear();
  }
}

function terminalMessagesToBlocks(parsed: Parsed["messages"]): Message[] {
  return (parsed ?? []).map((m) => {
    if (m.role === "user") return { id: m.id, role: "user", text: m.text, attachments: 0 };
    const blocks: Block[] = [];
    if (m.activities?.length) blocks.push({ kind: "activities", items: m.activities });
    if (m.markdown?.trim()) blocks.push({ kind: "markdown", text: m.markdown.trim() });
    return { id: m.id, role: "assistant", duration: m.duration ?? null, blocks };
  });
}

/**
 * Merges a delta transcript page into the rows it was computed against, or
 * returns null when those rows are not the ones this view holds.
 */
export function mergeSessionMessages(previous: Session | null, result: Result, prevRev: unknown) {
  if (result.delta !== true) return result.messages ?? [];
  if (!(
    previous &&
    !previous.restored &&
    previous.id === result.sessionId &&
    previous.rev === prevRev &&
    Array.isArray(previous.messages) &&
    result.dropHead !== undefined &&
    result.keepCount !== undefined &&
    Number.isInteger(result.dropHead) &&
    Number.isInteger(result.keepCount) &&
    result.dropHead >= 0 &&
    result.keepCount >= 0 &&
    result.dropHead + result.keepCount <= previous.messages.length
  ))
    return null;
  const end = result.dropHead + result.keepCount;
  const rest = result.messages ?? [];
  if (result.keepBlocks === undefined) return previous.messages.slice(result.dropHead, end).concat(rest);
  const base = previous.messages[end],
    head = rest[0];
  if (
    !Number.isInteger(result.keepBlocks) ||
    result.keepBlocks < 1 ||
    !base ||
    !head ||
    base.id !== head.id ||
    !Array.isArray(base.blocks) ||
    !Array.isArray(head.blocks) ||
    base.blocks.length < result.keepBlocks
  )
    return null;
  const joined = { ...head, blocks: base.blocks.slice(0, result.keepBlocks).concat(head.blocks) };
  return previous.messages.slice(result.dropHead, end).concat([joined], rest.slice(1));
}

/**
 * The rendered state of a conversation, derived from its screen, its last
 * transcript read and the prompts sent from this view. Pure: the same inputs
 * give an equivalent entry.
 */
export function composeEntry(conv: Conversation, target: Target | null, now = Date.now()): Entry {
  const screen = conv.screen;
  const parsed = screen?.parsed ?? null;
  const meta = parsed?.meta ?? null;
  const status = target?.status ?? screen?.status ?? null;
  const base = {
    rawText: screen?.rawText ?? "",
    status,
    termParsed: parsed,
    error: screen?.error ?? null,
    epoch: conv.epoch,
  };

  if (
    (conv.sessionCheck && (screen?.error || conv.sessionError)) ||
    (!conv.session && conv.agentKey === "codex" && conv.sessionError && !meta?.sideChat)
  ) {
    return {
      ...base,
      source: "terminal",
      pendingHistory: true,
      sessionId: null,
      sessionTitle: null,
      sessionMessages: [],
      sessionError: conv.sessionError,
      messages: [],
    };
  }

  if (meta?.sideChat) {
    return {
      ...base,
      source: "terminal",
      sideChat: true,
      sessionId: null,
      sessionTitle: "Codex side chat",
      sessionMessages: [],
      messages: [],
      model: meta.model ?? null,
      context: meta.context ?? null,
    };
  }

  const session = conv.session;
  if (session) {
    const receipts = (conv.receipts = promptsForSession(conv.receipts, session.id));
    return {
      ...base,
      source: "session",
      sessionId: session.id,
      sessionPath: session.path,
      sessionDir: session.dir,
      sessionRev: session.rev,
      historyRev: session.historyRev,
      sessionTitle: session.title,
      sessionMessages: session.messages,
      messages: withOptimisticPrompts(session.messages, receipts, now, "session", meta?.piShell?.command),
      hasEarlier: session.hasEarlier,
      firstUser: session.firstUser,
      worktreeRoot: session.worktreeRoot,
      progress: session.progress,
      legacyGoal: session.legacyGoal,
      syncMembers: session.syncMembers,
      candidates: session.candidates ?? [],
      sessionLookup: conv.lookup,
      processId: session.processId,
      historyPane: session.pane,
      sessionError: conv.sessionError,
      ...(meta
        ? sessionTelemetry(meta, session.raw)
        : { model: session.raw.model ?? null, modelProvider: session.raw.provider ?? null, context: session.raw.context ?? null }),
    };
  }

  const recent = conv.receipts.filter((receipt) => now - receipt.at <= 45000);
  const reset = conv.reset;
  const turn = target?.turn ?? 0;
  const fresh = reset && turn <= reset.turn && !recent.length && status !== "working" && status !== "blocked";
  const fallback = terminalView(parsed?.messages ?? [], fresh ? "idle" : status, conv.lookup, recent, fresh ? 0 : turn);
  return {
    ...base,
    source: "terminal",
    pendingHistory: !parsed ? !reset : fallback.pendingHistory,
    sessionId: null,
    sessionTitle: null,
    sessionMessages: [],
    messages: withOptimisticPrompts(
      terminalMessagesToBlocks(fallback.messages),
      conv.receipts,
      now,
      "terminal",
      meta?.piShell?.command,
      screen?.turn,
    ),
    candidates: [],
    sessionError: conv.sessionError,
    model: meta?.model || null,
    modelProvider: meta?.modelProvider || null,
    context: meta?.context ?? null,
  };
}

export function visibleControlsChanged(prev: Screen | null, next: Screen) {
  const pm = prev?.parsed?.meta,
    nm = next?.parsed?.meta;
  if (!pm || !nm) return pm !== nm;
  if (!prev || prev.status !== next.status || (prev.error ?? null) !== (next.error ?? null)) return true;
  if (prev.parsed?.retryControls !== next.parsed?.retryControls || prev.parsed?.controlEpoch !== next.parsed?.controlEpoch) return true;
  if (
    pm.sideChat !== nm.sideChat ||
    pm.claudeInterrupt !== nm.claudeInterrupt ||
    pm.piShell?.command !== nm.piShell?.command ||
    pm.piScrolled !== nm.piScrolled ||
    pm.sessionSlot !== nm.sessionSlot
  )
    return true;
  if (
    pm.model !== nm.model ||
    pm.activeModel !== nm.activeModel ||
    pm.modelProvider !== nm.modelProvider ||
    pm.modelClipped !== nm.modelClipped ||
    pm.context !== nm.context
  )
    return true;
  if (pm.approvalKind !== nm.approvalKind || pm.approvalContext !== nm.approvalContext) return true;
  if (JSON.stringify(pm.approvalLines ?? []) !== JSON.stringify(nm.approvalLines ?? [])) return true;
  return JSON.stringify(pm.picker ?? null) !== JSON.stringify(nm.picker ?? null);
}

export function liveLineChanged(prev: Screen | null, next: Screen) {
  const pm = prev?.parsed?.meta,
    nm = next?.parsed?.meta;
  return (pm?.activity ?? null) !== (nm?.activity ?? null) || (pm?.outputPreview ?? null) !== (nm?.outputPreview ?? null);
}

/**
 * A Map-like view of one field across conversations. The value lives on the
 * conversation, so it disappears when another harness takes the pane.
 */
export function conversationField<K extends "error" | "attaching" | "sendingAnswer" | "readingPosition" | "sending">(
  store: ConversationStore,
  field: K,
) {
  const present = (value: unknown) => value != null && value !== false;
  return {
    get size() {
      let n = 0;
      for (const conv of store.byAddress.values()) if (present(conv[field])) n++;
      return n;
    },
    get: (addr: string | null | undefined) => store.get(addr)?.[field] ?? undefined,
    has: (addr: string | null | undefined) => present(store.get(addr)?.[field]),
    set(addr: string, value: Conversation[K]) {
      const conv = store.get(addr);
      if (conv) conv[field] = value;
      return this;
    },
    add(addr: string) {
      const conv = store.get(addr);
      if (conv && field === "sending") conv.sending = { start: Date.now(), delayed: false };
      return this;
    },
    delete(addr: string | null | undefined) {
      const conv = store.get(addr);
      const had = present(conv?.[field]);
      if (conv) {
        if (field === "sending") conv.sending = null;
        else if (field === "error") conv.error = null;
        else if (field === "attaching") conv.attaching = null;
        else if (field === "sendingAnswer") conv.sendingAnswer = null;
        else conv.readingPosition = null;
      }
      return had;
    },
  };
}
