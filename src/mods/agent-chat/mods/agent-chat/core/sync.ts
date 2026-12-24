import type { Context } from "gpui-kit";
import type { terminalRows, hc, readTextFile } from "herdr";
import type { Target } from "./target.ts";
import type { Conversation } from "./conversation.ts";
import type { Parsed } from "../screen/types.ts";
import { isResult } from "./types.ts";
import { isRecord, records } from "../../../../../shared/decode.ts";
type Read = { text?: string | null; error?: string };
type Host = { hc: typeof hc; terminalRows: typeof terminalRows; readTextFile: typeof readTextFile };
type Hooks = {
  target: (c: Conversation) => Target | null;
  visible: (c: Conversation) => boolean;
  beforePageShift?: (c: Conversation) => void;
  changed: (c: Conversation, cx: Context, kind: string) => void;
};
import type { Result, Entry, Lookup, Session } from "../core/types.ts";
import { machineOf, matchesGrid, readScreen } from "../../../../../shared/terminal-io.ts";
import { terminalEditor } from "../../../../../shared/terminal-editor.ts";
import { retireReturnedCommand } from "../chat/prompt-receipts.ts";
import { prepareMarkdown } from "../chat/chat-helpers.ts";
import { readView, readViewPages, HISTORY_LINES } from "./screen.ts";
import { composeEntry, liveLineChanged, mergeSessionMessages, visibleControlsChanged } from "./conversation.ts";
import { parseTerminalOutput, reconcileLiveControls, terminalResetBaseline } from "../screen/terminal-parser.ts";
import { copilotCommandBox } from "../screen/terminal-request.ts";
import { fetchAgentSession } from "../agents/session.ts";
import { claudeSuggestion } from "../agents/claude-suggestion.ts";
import { launchSessionOptions } from "../agents/launch-options.ts";

const WATCH_MS = 20000;
const NO_SESSION_RETRY_MS = 1500;
const FAILURE_RETRY_MS = 2500;
// A transcript without a watchable file (or a helper too old to report one) is re-read on this period.
const UNWATCHED_POLL_MS = 1500;
// A feed process lives this long; its successor starts from the last applied state.
const FEED_SECONDS = 60;
// How often the view reads a feed's head file. A local read costs a few milliseconds;
// Windows rounds timers up to its ~16 ms tick, which then sets the pace.
const FEED_LIVE_MS = 8;
const FEED_IDLE_MS = 150;
const REMOTE_FEED_IDLE_MS = 1500;
let feedSerial = 0;

function parseFeed(text: string | null) {
  try {
    const data: unknown = text ? JSON.parse(text) : null;
    if (!isRecord(data) || typeof data.id !== "string") return null;
    const entries = Array.isArray(data.entries)
      ? records(data.entries).flatMap((e) =>
          typeof e.seq === "number" && isResult(e.result) ? [{ seq: e.seq, result: e.result, prevRev: e.prevRev }] : [],
        )
      : null;
    return { id: data.id, seq: typeof data.seq === "number" ? data.seq : 0, entries };
  } catch {
    return null;
  }
}

export function controlEpoch(target: Target) {
  return JSON.stringify([
    target.app || target.program?.key,
    target.processId,
    target.status,
    target.statusKind,
    target.reportedAt ?? target.seq,
    target.turn,
  ]);
}

function unsavedPiMessages(conv: Conversation, target: Target, parsed: Parsed) {
  const { messages, meta } = parsed;
  const previous = conv.screen?.parsed.messages ?? [];
  if (meta.piScrolled) return previous;
  const first = messages.findIndex((row) => row.role === "user");
  if (!conv.receipts.length && first < 0) {
    // Without a log Pi's existing grid cannot say which lines are questions. Only new rows can echo a subsequent send.
    if (!meta.picker && !meta.approvalKind) conv.piBeforeChat = terminalResetBaseline(meta.rawClean.trimEnd());
    return [];
  }
  const tail = messages[0];
  if (
    tail?.role !== "assistant" ||
    !tail.markdown ||
    (meta.picker && !meta.picker.terminalInput) ||
    meta.approvalKind ||
    meta.fresh ||
    meta.piShell
  )
    return first > 0 ? messages.slice(first) : messages;
  const [prior, reply, following] = previous;
  const next = messages[first];
  // The next draft can appear in Pi's editor before the new user row reaches the grid.
  if (prior?.role === "user" && reply?.role === "assistant" && reply.markdown.endsWith(tail.markdown)) {
    const sameTurn = first < 0 && !following && conv.screen?.turn === target.turn;
    const sameNext = first === 1 && next?.role === "user" && (!following || (following.role === "user" && following.text === next.text));
    if (sameTurn || sameNext) return [prior, ...messages];
  }
  if (first < 0) {
    if (meta.picker) return messages;
    // A fast reply can push the question off the grid before even the first read.
    const working = target.status === "working";
    const turn = target.turn == null ? null : target.turn - (working ? 0 : 1);
    const prompt = conv.receipts.findLast((r) => r.terminalTurn === turn && (r.echoedIn === "terminal" || (!working && r.piDelivered)));
    if (prompt && !prompt.text.startsWith("!") && (working || target.status === "idle" || target.status === "done"))
      return [{ role: "user" as const, id: prompt.id, text: prompt.text }, ...messages];
    return messages;
  }
  return messages.slice(first);
}

/** A blocked terminal whose request this view has not yet read from its current screen. */
export function pendingBlockedRequest(target: Target | null, entry: Entry | null) {
  if (target?.status !== "blocked") return false;
  const parsed = entry?.termParsed;
  return (
    !parsed ||
    Boolean(entry.error || parsed.retryControls) ||
    (parsed.controlEpoch != null && parsed.controlEpoch !== controlEpoch(target)) ||
    !(
      parsed.meta.picker ||
      parsed.meta.approvalLines?.length ||
      parsed.meta.approvalKind === "auth" ||
      parsed.meta.approvalKind === "permission"
    )
  );
}

function messagesSignature(parsed: Parsed | undefined) {
  return JSON.stringify(parsed?.messages ?? []);
}

/**
 * Keeps one conversation's screen and transcript current. The screen comes
 * from Herdr's in-process terminal rows; the transcript from the Python
 * helper, which long-polls the session file so a quiet conversation costs one
 * sleeping process instead of a process per poll.
 */
export class ConversationSync {
  /**
   * host: { terminalRows, hc, readTextFile }; hooks: { target(conv), visible(conv), changed(conv, cx, kind) }
   */
  host: Host;
  hooks: Hooks;
  // Each view shows one transcript. A tab switch must displace its previous watcher even if the old transcript stays idle.
  readonly feedKey = Date.now().toString(16) + Math.random().toString(16).slice(2);
  constructor(host: Host, hooks: Hooks) {
    this.host = host;
    this.hooks = hooks;
  }

  needsHistory(conv: Conversation) {
    // Without a transcript the screen's scrollback is the conversation.
    return !conv.session || Boolean(conv.lookup?.noSession) || (conv.agentKey === "codex" && (!conv.screen || Boolean(conv.sessionCheck)));
  }

  coreHistory(conv: Conversation, target: Target, history: number) {
    // hc read with history can send scroll input to a fullscreen application. Attached terminalRows reads are passive.
    return history && conv.agentKey && launchSessionOptions(conv.agentKey, target.foregroundArgv).regularScreen ? history : 0;
  }

  /** Restarts the transcript lane after the chat was hidden. */
  resume(conv: Conversation, cx: Context) {
    if (conv.sessionCheck) return;
    if (conv.agentKey && conv.session && conv.screen && !conv.lane.running && !conv.entry?.sideChat) this.requestRead(conv, cx);
  }

  /**
   * Parses the screen when it changed. The attached view is read in-process,
   * so this normally applies synchronously; hc read covers a missing or
   * distrusted view.
   */
  pollScreen(conv: Conversation, target: Target, cx: Context, force = false) {
    if (!conv.alive) return;
    const history = this.needsHistory(conv) ? HISTORY_LINES : 0;
    const key = JSON.stringify([controlEpoch(target), history, target.cols]);
    const rows = this.host.terminalRows;
    const physical = conv.agentKey === "opencode";
    const view = conv.viewTrust.usable() ? readView(rows, target.address, target.rows, { physical }) : null;
    if (view == null) return this.pollCore(conv, target, cx, this.coreHistory(conv, target, history), key);
    this.revalidate(conv, target, cx);
    if (!force && !conv.sessionCheck && conv.screen && conv.screenRead.key === key && conv.screenRead.view === view) return;
    // History is the costly part of a view read, and it only moves with the screen.
    const text = history ? readView(rows, target.address, target.rows, { history, physical }) : view;
    if (text == null) return this.pollCore(conv, target, cx, this.coreHistory(conv, target, history), key);
    Object.assign(conv.screenRead, { view, key, at: Date.now() });
    this.applyScreen(conv, target, { text }, history ? { text: view } : null, cx);
  }

  /**
   * Reads a hidden conversation's screen and transcript once, so showing it
   * needs no round trip. The visible conversation belongs to its lane.
   */
  async prefetch(conv: Conversation, target: Target, cx: Context) {
    if (!conv.alive || !conv.agentKey || conv.screenRead.busy || this.hooks.visible(conv)) return;
    const token = conv.capture();
    const history = this.needsHistory(conv) ? HISTORY_LINES : 0;
    let view = null;
    if (conv.viewTrust.usable()) {
      const { address, rows, cols, seq } = target;
      const pages = readViewPages(this.host.terminalRows, address, rows, { history, physical: conv.agentKey === "opencode" });
      let page = pages.next();
      while (!page.done) {
        await cx.sleep(1);
        if (!conv.owns(token) || this.hooks.visible(conv)) return;
        const live = this.hooks.target(conv);
        if (!live || live.rows !== rows || live.cols !== cols || live.seq !== seq) return;
        page = pages.next();
      }
      view = page.value;
    }
    let read: Read = { text: view };
    if (view == null) {
      conv.screenRead.busy = true;
      try {
        read = await this.readCore(conv, this.coreHistory(conv, target, history));
      } finally {
        conv.screenRead.busy = false;
      }
    }
    if (!conv.owns(token) || this.hooks.visible(conv)) return;
    // The first visible poll parses the screen again, with its live controls.
    Object.assign(conv.screenRead, { view: null, key: null, at: Date.now() });
    this.applyScreen(conv, target, read, null, cx);
    if (conv.entry?.sideChat) return;
    await this.fetchAndApply(conv, cx, false);
  }

  async readCore(conv: Conversation, history: number) {
    const token = conv.capture();
    const read = await readScreen(this.host.hc, conv.address, conv.screenRead.stitched ? 0 : history);
    if (!history || read.how !== "stitched" || !conv.owns(token)) return read;
    // A stitched snapshot can retain the pre-send editor after the next answer. Only --lines 0 reads this grid live.
    conv.screenRead.stitched = true;
    return readScreen(this.host.hc, conv.address);
  }

  pollCore(conv: Conversation, target: Target, cx: Context, history: number, key: string) {
    if (conv.screenRead.busy) return;
    conv.screenRead.busy = true;
    const token = conv.capture();
    const check = conv.sessionCheck;
    cx.spawn(async (cx) => {
      try {
        const read = await this.readCore(conv, history);
        if (!conv.owns(token) || conv.sessionCheck !== check) return;
        let controlRead = null;
        const prevParsed = conv.screen?.parsed;
        const wantsControls = target.status === "blocked" || prevParsed?.meta?.picker || prevParsed?.meta?.approvalLines?.length;
        if (history && !conv.screenRead.stitched && read.how !== "screen" && wantsControls && read.text != null)
          controlRead = await readScreen(this.host.hc, target.address, 0);
        if (!conv.owns(token) || conv.sessionCheck !== check) return;
        if (read.text != null) Object.assign(conv.screenRead, { view: null, key, at: Date.now() });
        this.applyScreen(conv, target, read, controlRead, cx);
      } finally {
        conv.screenRead.busy = false;
      }
    });
  }

  /** Compares the view with the core grid now and then; a view that keeps disagreeing is set aside. */
  revalidate(conv: Conversation, target: Target, cx: Context) {
    const trust = conv.viewTrust;
    if (!trust.due()) return;
    trust.checking = true;
    const token = conv.capture();
    const rows = this.host.terminalRows;
    cx.spawn(async (cx) => {
      try {
        const padded = conv.agentKey === "opencode";
        const before = readView(rows, target.address, target.rows, { padded });
        const core = await readScreen(this.host.hc, target.address, 0);
        if (!conv.owns(token) || core.text == null) return;
        const after = readView(rows, target.address, target.rows, { padded });
        // Output between the two view reads makes the comparison inconclusive.
        if (before == null || before !== after) return;
        if (!trust.record(padded ? matchesGrid(before, core.text) : before === core.text)) {
          conv.screenRead.key = null;
          const current = this.hooks.target(conv);
          if (current) this.pollScreen(conv, current, cx, true);
        }
      } finally {
        trust.checking = false;
      }
    });
  }

  applyScreen(conv: Conversation, target: Target, read: Read, controlRead: Read | null, cx: Context) {
    const prev = conv.screen;
    const status = target.status;
    const epoch = controlEpoch(target);
    const statusKind = status === "blocked" ? (target.statusKind ?? null) : null;
    const rawText = read.text ?? (conv.sessionCheck ? "" : (prev?.rawText ?? ""));
    const error = read.error ?? null;
    const options = {
      agentKey: conv.agentKey || target.app,
      columns: target.cols,
      copilotStatusLine: conv.copilotStatusLine,
      status,
      statusKind,
      sentPrompts: conv.receipts,
      beforeReset: conv.reset?.baseline,
      piBeforeChat:
        conv.receipts.length && conv.piBeforeChat?.length
          ? {
              lines: conv.piBeforeChat,
              completed: conv.receipts.filter((r) => r.terminalTurn != null && r.terminalTurn < (target.turn ?? 0)).map((r) => r.text),
            }
          : null,
      sideChatScreen: prev?.parsed?.meta.sideChat ? prev.controlScreen : null,
    };
    const controlScreen = controlRead ? (controlRead.text ?? null) : (read.text ?? null);
    const piDelivery = conv.agentKey === "pi" && !conv.session ? conv.receipts.findLast((r) => r.piDelivered)?.id : undefined;
    let checking = conv.sessionCheck && !conv.sessionCheck.screenRead;
    if (
      !checking &&
      prev &&
      prev.rawText === rawText &&
      prev.columns === target.cols &&
      Boolean(prev.copilotStatusLine) === conv.copilotStatusLine &&
      prev.status === status &&
      prev.piDelivery === piDelivery &&
      prev.epoch === epoch &&
      (prev.error ?? null) === error &&
      prev.controlScreen === controlScreen
    )
      return;

    let parsed = parseTerminalOutput(rawText, options);
    const wantsControls = status === "blocked" || parsed.meta.picker || parsed.meta.approvalLines.length;
    const retryControls = Boolean(controlRead && controlRead.text == null);
    if (wantsControls && controlRead?.text != null) {
      parsed = reconcileLiveControls(rawText, parsed, controlRead.text, options);
    } else if (retryControls && (parsed.meta.sideChat || prev?.parsed?.meta?.sideChat)) {
      parsed = prev?.parsed?.meta?.sideChat ? prev.parsed : parsed;
    }
    // Codex omits interrupted output from the rollout. A shorter read of the same grid must retain the question above it.
    if (
      conv.agentKey === "codex" &&
      prev?.epoch === epoch &&
      !checking &&
      !controlRead &&
      !error &&
      read.text &&
      prev.rawText.length > rawText.length &&
      ((prev.controlScreen === rawText && prev.rawText.endsWith(rawText)) ||
        (prev.controlScreen === prev.rawText && prev.rawText.endsWith("\n" + rawText)))
    )
      parsed.meta.fingerprint = prev.parsed.meta.fingerprint;
    if (conv.agentKey === "pi" && !error) {
      const launch = launchSessionOptions("pi", target.foregroundArgv);
      // Pi can replace its argv with "pi" before Herdr observes --continue.
      // A resumed lookup still requires a unique match against the visible history.
      if (
        status === "idle" &&
        !conv.lastResolvedSession &&
        !conv.receipts.length &&
        !launch.piNoSession &&
        !launch.piSessionArgs?.length &&
        target.foregroundArgv?.length === 1 &&
        Number.parseFloat(parsed.meta.context ?? "") > 0 &&
        parsed.meta.rawClean.slice(parsed.meta.piHistoryStart).trim() &&
        !parsed.meta.picker &&
        !parsed.meta.activity &&
        !parsed.meta.piTree &&
        !parsed.meta.piShell
      )
        parsed.meta.piResumed = true;
      if (
        parsed.meta.piStartup &&
        !launch.piSessionArgs?.some((arg) => ["--session", "--session-id", "--resume", "--continue", "-r", "-c"].includes(arg))
      )
        parsed.meta.fresh = true;
      if (!conv.session && launch.piNoSession) parsed.messages = unsavedPiMessages(conv, target, parsed);
    }
    parsed = { ...parsed, controlScreen, retryControls, controlEpoch: epoch };
    // Copilot can replace the list with a partial editor before drawing the resumed prompt.
    const selectingSession =
      /^(?:Search sessions\b|Fork session$|Resume (?:a (?:previous |Pi )?)?session$|Select (?:a )?session$)/iu.test(
        parsed.meta.picker?.title ?? "",
      ) || Boolean(prev?.selectingSession && (parsed.meta.picker || error || !rawText.trim()));
    const next = {
      rawText,
      parsed,
      piDelivery,
      selectingSession,
      columns: target.cols,
      copilotStatusLine: conv.copilotStatusLine,
      turn: target.turn,
      status,
      epoch,
      error,
      controlScreen,
    };
    if (conv.sessionCheck && error) {
      if (conv.sessionCheck.screenRead) conv.sessionCheck = { screenRead: false };
      if (prev?.error !== error) {
        conv.screen = next;
        conv.entry = composeEntry(conv, target);
        this.hooks.changed(conv, cx, "screen");
      }
      return;
    }
    const sharedProcess = conv.agentKey === "grok" || conv.agentKey === "copilot";
    // Grok's Ctrl+[/] and Copilot sidebar clicks can change sessions without a menu, PID change or turn increment.
    const sent = conv.receipts.at(-1);
    const promoted =
      conv.reset &&
      !prev?.selectingSession &&
      sent &&
      sent.terminalTurn === target.turn &&
      parsed.meta.visibleTurn?.prompt === sent.text &&
      parsed.meta.sessionSlot != null &&
      prev?.parsed.meta.sessionSlot != null &&
      parsed.meta.sessionSlot < prev.parsed.meta.sessionSlot;
    const slotChanged =
      prev && !selectingSession && !promoted && parsed.meta.sessionSlot != null && parsed.meta.sessionSlot !== prev.parsed.meta.sessionSlot;
    // Copilot moves the sidebar highlight one redraw before replacing the previous timeline and its ready prompt.
    if (
      slotChanged &&
      prev.parsed.meta.sessionSlot != null &&
      parsed.meta.copilotTimeline != null &&
      parsed.meta.copilotTimeline === prev.parsed.meta.copilotTimeline
    ) {
      conv.sessionCheck = { screenRead: false };
      conv.screen = { ...next, selectingSession: true };
      this.hooks.changed(conv, cx, "screen");
      return;
    }
    const visibleSession =
      sharedProcess &&
      (slotChanged ||
        (parsed.meta.conversationHint &&
          (prev?.selectingSession || parsed.meta.conversationHint !== prev?.parsed.meta.conversationHint))) &&
      !parsed.meta.picker &&
      !parsed.meta.fresh &&
      !parsed.meta.approvalLines.length &&
      (status === "idle" || status === "done");
    if ((slotChanged || (prev?.selectingSession && !selectingSession)) && !parsed.meta.fresh) {
      conv.checkResumedScreen(null);
      checking = Boolean(conv.sessionCheck);
    }
    if (
      visibleSession &&
      conv.reset &&
      (checking || Boolean(conv.freshDraftId && conv.reset.turn === target.turn && !conv.receipts.length)) &&
      parsed.messages.some((row) => row.role === "user")
    )
      conv.reset = null;
    if (conv.agentKey === "opencode") {
      const meta = parsed.meta;
      const menu = meta.picker && !meta.picker.terminalInput;
      if (menu || error || (status === "working" && prev?.status !== "working")) conv.openCodePrompt = null;
      // OpenCode scrolls the question off the grid before persisting the streamed text.
      if (status === "working" && !menu && !meta.openCodeEnd && !meta.openCodeHistory && meta.openCodeTurn && meta.conversationHint)
        conv.openCodePrompt = meta.conversationHint;
      if (status !== "working" && prev?.status !== "working" && meta.conversationHint && meta.conversationHint !== conv.openCodePrompt)
        conv.openCodePrompt = null;
    }
    if (
      conv.agentKey === "claude" &&
      prev?.status === "working" &&
      controlScreen &&
      parsed.meta.picker?.kind === "terminal-only" &&
      (status === "idle" || status === "done")
    ) {
      const editor = terminalEditor(terminalResetBaseline(controlScreen), "claude");
      if (editor?.shell) retireReturnedCommand(conv.receipts, editor.value);
    }
    if (parsed.meta.fresh) {
      // Grok shows each agent's UUID before creating its updates.jsonl. Claude can already have a matching empty log.
      const draftId = parsed.meta.copilotNew
        ? "copilot:" + target.processId + ":" + parsed.meta.copilotNew
        : conv.agentKey === "grok"
          ? parsed.meta.conversationHint
          : null;
      const start = draftId
        ? draftId !== (conv.session?.id ?? conv.freshDraftId)
        : conv.session
          ? conv.session.messages.length > 0
          : (target.turn ?? 0) > (conv.reset?.turn ?? 0);
      if (start) conv.startOver(target.turn ?? 0, terminalResetBaseline(prev?.rawText ?? ""), draftId);
      conv.freshAt ??= Date.now();
      // Fullscreen clients replace the entire grid. The new view can repeat the same header or reopened conversation.
      if (conv.reset && ["opencode", "copilot", "grok"].includes(conv.agentKey ?? "")) conv.reset.baseline = [];
      if (start) {
        conv.screen = next;
        conv.entry = composeEntry(conv, target);
        this.hooks.changed(conv, cx, "session-switched");
        this.requestRead(conv, cx, true);
        return;
      }
    }
    conv.screen = next;
    if (conv.agentKey === "claude" && controlScreen && parsed.meta.picker?.terminalInput && (status === "idle" || status === "done")) {
      const editor = terminalEditor(terminalResetBaseline(controlScreen), "claude");
      if (editor?.value && !editor.shell) {
        cx.spawn(async (cx) => {
          await cx.sleep(120);
          if (!conv.alive || conv.screen !== next || !(await claudeSuggestion(target.address, editor.value))) return;
          if (!conv.alive || conv.screen !== next) return;
          conv.screen = { ...next, parsed: { ...parsed, meta: { ...parsed.meta, picker: null } } };
          conv.entry = composeEntry(conv, target);
          this.hooks.changed(conv, cx, "screen");
        });
      }
    }

    const before = conv.entry;
    conv.entry = composeEntry(conv, target);
    if (checking && conv.sessionCheck) {
      if (conv.entry.sideChat || parsed.meta.fresh) conv.sessionCheck = null;
      else conv.sessionCheck.screenRead = true;
    }
    const statusChanged = prev?.status !== status || prev?.epoch !== epoch;
    const visible =
      !prev ||
      visibleControlsChanged(prev, next) ||
      (conv.entry.source !== "session" && messagesSignature(prev.parsed) !== messagesSignature(parsed)) ||
      Boolean(before?.sideChat) !== Boolean(conv.entry.sideChat);
    if (visible || checking) this.hooks.changed(conv, cx, "screen");
    else if (liveLineChanged(prev, next)) this.hooks.changed(conv, cx, "live");

    if (conv.agentKey && !conv.entry.sideChat) {
      const waitingForSession = !conv.session && Date.now() - (conv.lane.lastReadAt ?? 0) > NO_SESSION_RETRY_MS;
      // Resuming another log can replace the whole screen without starting a turn or writing either file.
      const changedHistory =
        (conv.agentKey === "pi" || conv.agentKey === "codex" || conv.agentKey === "opencode") &&
        (status === "idle" || status === "done") &&
        (!parsed.meta.picker ||
          parsed.meta.piTree ||
          parsed.meta.piResumed ||
          (conv.agentKey === "codex" && conv.lookup?.noSession && parsed.meta.picker.terminalInput)) &&
        !parsed.meta.approvalLines.length &&
        (((conv.agentKey === "pi" || conv.agentKey === "opencode") && prev?.parsed.meta.picker && !parsed.meta.picker) ||
          (parsed.meta.openCodeTurn &&
            (!prev?.parsed.meta.openCodeTurn || parsed.meta.conversationHint !== prev.parsed.meta.conversationHint)) ||
          JSON.stringify(parsed.meta.openCodeHistory) !== JSON.stringify(prev?.parsed.meta.openCodeHistory) ||
          ((parsed.meta.piResumed || parsed.meta.piTree || parsed.meta.piInfo) && rawText !== prev?.rawText) ||
          (parsed.meta.fingerprint.length > 0 &&
            JSON.stringify(parsed.meta.fingerprint) !== JSON.stringify(prev?.parsed.meta.fingerprint)));
      if (
        changedHistory &&
        conv.reset &&
        target.turn === conv.reset.turn &&
        !conv.receipts.length &&
        (conv.agentKey === "pi"
          ? parsed.meta.piResumed || parsed.meta.piInfo?.total
          : conv.agentKey === "opencode"
            ? parsed.meta.openCodeTurn
            : /^›\s+.+\n[\s\S]*^[•■]\s+/mu.test(rawText))
      )
        conv.reset = null;
      if (
        checking ||
        visibleSession ||
        statusChanged ||
        !conv.lane.started ||
        changedHistory ||
        (waitingForSession && rawText !== prev?.rawText)
      )
        this.requestRead(conv, cx);
    }
  }

  lookupFor(conv: Conversation, target: Target, force: boolean): Lookup {
    const session = conv.session;
    const meta = conv.screen?.parsed?.meta;
    const status = target.status;
    const piStreaming = conv.agentKey === "pi" && !conv.reset && (status === "working" || status === "blocked" || Boolean(meta?.activity));
    return {
      agent: conv.agentKey,
      termMeta: { fgArgv: target.foregroundArgv, fgName: target.foregroundName, launchCwd: target.launchCwd },
      cwd: target.cwd || "",
      pid: target.processId ?? null,
      conversationHint: meta?.conversationHint ?? (status === "working" || meta?.openCodeEnd ? conv.openCodePrompt : null),
      visibleTurn: meta?.visibleTurn,
      copilotCommand:
        conv.agentKey === "copilot" && status === "blocked" && target.statusKind === "permission" && meta?.approvalKind === "menu"
          ? copilotCommandBox(meta.approvalLines)?.command
          : undefined,
      openCodeEnd: meta?.openCodeEnd,
      openCodeHistory: meta?.openCodeHistory,
      openCodeStreaming: conv.agentKey === "opencode" && status === "working",
      fingerprint: meta?.fingerprint ?? [],
      screenText: meta?.rawClean.slice(meta.piHistoryStart) ?? "",
      spreadPiScreen: piStreaming && this.needsHistory(conv),
      piResumed: meta?.piResumed,
      piTree: meta?.piTree,
      piInfo: meta?.piInfo,
      selectedSessionId: null,
      lastResolvedSession: conv.lastResolvedSession,
      progressSource: session?.progressSource,
      progressRev: force ? null : session?.progressRev,
      prevRev: force ? null : (session?.rev ?? null),
      prevSessionId: session?.id ?? null,
      prevSessionPath: session?.path ?? null,
      keepPrevOnStreaming: piStreaming && Boolean(session?.path) && session?.processId === target.processId,
      allowDelta: !force && Boolean(session?.id && session?.rev),
      maxTurns: conv.turnLimit,
      createdMs: target.createdMs ?? null,
      resetAt: conv.reset?.at,
      clearedSessions: conv.reset ? [...conv.reset.clearedSessions] : undefined,
    };
  }

  /** Reads the transcript as soon as possible, beside any watch already waiting. */
  requestRead(conv: Conversation, cx: Context, force = false) {
    if (!conv.agentKey || !conv.alive) return;
    conv.lane.force ||= force;
    conv.lane.started = true;
    if (!conv.lane.running) this.runLane(conv, cx);
    else if (conv.lane.watching && !conv.lane.immediate) this.readOnce(conv, cx);
    else conv.lane.again = true;
  }

  readOnce(conv: Conversation, cx: Context) {
    conv.lane.immediate = true;
    cx.spawn(async (cx) => {
      try {
        await this.fetchAndApply(conv, cx, false);
      } finally {
        conv.lane.immediate = false;
      }
    });
  }

  runLane(conv: Conversation, cx: Context) {
    conv.lane.running = true;
    cx.spawn(async (cx) => {
      try {
        for (;;) {
          if (!conv.alive || !this.hooks.visible(conv)) break;
          if (conv.sessionCheck && !conv.sessionCheck.screenRead) break;
          const canWatch =
            !conv.sessionCheck &&
            !conv.sessionError &&
            Boolean(conv.session && conv.watch.sig && conv.watch.paths?.length) &&
            !conv.lane.force &&
            !conv.lane.again;
          conv.lane.again = false;
          const outcome =
            canWatch && conv.stateDir && !conv.lane.noFeed ? await this.followFeed(conv, cx) : await this.fetchAndApply(conv, cx, canWatch);
          if (outcome === "gone") break;
          if (outcome === "failed") {
            conv.lane.again = true;
            await cx.sleep(FAILURE_RETRY_MS);
            continue;
          }
          if (conv.lane.again || conv.lane.force) continue;
          // Without a session the screen pokes the lane when it changes.
          if (!conv.session) break;
          if (!conv.watch.paths?.length) await cx.sleep(UNWATCHED_POLL_MS);
        }
      } finally {
        conv.lane.running = false;
        conv.lane.watching = false;
      }
    });
  }

  /**
   * Starts a feed process for the shown transcript and applies what it
   * publishes, in order. Returns when the lane must read directly: a forced or
   * repeated read, a gap or broken delta chain, a failure, or the feed's end.
   */
  async followFeed(conv: Conversation, cx: Context) {
    const target = this.hooks.target(conv);
    if (!target) return "gone";
    const token = conv.capture();
    const on = machineOf(target.address);
    const key = this.feedKey;
    const id = Date.now().toString(36) + "-" + (++feedSerial).toString(36);
    const base = `${conv.stateDir}/feed-${key}`;
    const lookup = this.lookupFor(conv, target, false);
    const feed = { ended: false, needsRead: false };
    const started = Date.now();
    conv.lane.watching = true;
    cx.spawn(async () => {
      try {
        const result = await fetchAgentSession(target, {
          ...lookup,
          watch: { paths: conv.watch.paths, sig: conv.watch.sig, timeoutMs: 0 },
          feed: { key, id, seconds: FEED_SECONDS },
        });
        feed.needsRead = Boolean(result.needsRead);
      } finally {
        feed.ended = true;
      }
    });
    let applied = 0,
      lastHead: string | null | undefined,
      generation = conv.lane.applied;
    // An immediate read already holds a sequence number. Applying a feed entry
    // would take a later number and the lane would drop that read as stale.
    const waitForImmediateRead = async () => {
      if (!conv.lane.immediate) return false;
      await cx.sleep(FEED_LIVE_MS);
      return true;
    };
    // A page read before a newer read landed is not the transcript.
    const newerReadLanded = () => conv.lane.applied !== generation || Boolean(conv.sessionCheck);
    const restart = () => !this.hooks.visible(conv) || conv.lane.force || conv.lane.again || newerReadLanded();
    try {
      for (;;) {
        if (!conv.owns(token)) return conv.alive ? "again" : "gone";
        if (restart()) return "again";
        if (await waitForImmediateRead()) continue;
        if (feed.needsRead) {
          conv.lane.again = true;
          return "again";
        }
        const ended = feed.ended;
        const text = await this.host.readTextFile(base + ".head", { on });
        if (!conv.owns(token)) return conv.alive ? "again" : "gone";
        if (restart()) return "again";
        if (await waitForImmediateRead()) continue;
        const unchanged = text === lastHead;
        const head = unchanged ? null : parseFeed(text);
        lastHead = text;
        if (head?.id === id && head.seq > applied) {
          // The helper inlines a small log into the head, saving a read.
          const log = head.entries ? head : parseFeed(await this.host.readTextFile(base + ".log", { on }));
          if (await waitForImmediateRead()) {
            lastHead = null;
            continue;
          }
          if (newerReadLanded()) return "again";
          const entries = log?.id === id ? (log.entries ?? []).filter((entry) => entry.seq > applied) : [];
          if (!entries.length || entries[0]?.seq !== applied + 1) return "again";
          for (const entry of entries) {
            const result = entry.result;
            if (result.messages?.length) {
              await prepareMarkdown(result.messages, () => cx.sleep(1));
              if (newerReadLanded() || conv.lane.immediate) return "again";
            }
            const current = this.hooks.target(conv);
            if (!conv.owns(token) || !current) return conv.alive ? "again" : "gone";
            // A delta or unchanged reply only extends the exact revision it was read against.
            if ((result?.delta || result?.unchanged) && (entry.prevRev ?? null) !== (conv.session?.rev ?? null)) return "again";
            applied = entry.seq;
            conv.lane.applied = ++conv.lane.issued;
            generation = conv.lane.applied;
            conv.lane.lastReadAt = Date.now();
            const outcome = this.applySession(conv, current, { ...lookup, prevRev: entry.prevRev ?? null }, result, cx);
            if (outcome !== "ok" && outcome !== "idle") return outcome;
          }
        }
        if (ended) {
          // A feed that could not run falls back to one process per read for this conversation.
          if (!applied && Date.now() - started < 5000) conv.lane.noFeed = true;
          return "again";
        }
        const status = this.hooks.target(conv)?.status;
        const live = status === "working" || status === "blocked";
        // Even checking for a missing remote head starts a process. The first change creates the file.
        const interval = live ? FEED_LIVE_MS : FEED_IDLE_MS;
        const wait = on && unchanged && !live ? REMOTE_FEED_IDLE_MS : interval;
        const screen = conv.screen;
        for (let elapsed = 0; elapsed < wait; elapsed += interval) {
          await cx.sleep(interval);
          if (
            elapsed + interval >= wait ||
            feed.ended ||
            conv.lane.immediate ||
            conv.screen !== screen ||
            !conv.owns(token) ||
            restart() ||
            this.hooks.target(conv)?.status !== status
          )
            break;
        }
      }
    } catch {
      return "failed";
    } finally {
      conv.lane.watching = false;
    }
  }

  async fetchAndApply(conv: Conversation, cx: Context, watching: boolean) {
    const target = this.hooks.target(conv);
    if (!target) return "gone";
    const token = conv.capture();
    const check = conv.sessionCheck;
    const force = conv.lane.force;
    conv.lane.force = false;
    const seq = ++conv.lane.issued;
    const lookup = this.lookupFor(conv, target, force);
    const request = watching
      ? { ...lookup, watch: { paths: conv.watch.paths, sig: conv.watch.sig, timeoutMs: WATCH_MS } }
      : { ...lookup, watch: conv.watch.paths?.length ? { paths: conv.watch.paths, sig: null, timeoutMs: 0 } : undefined };
    if (watching) conv.lane.watching = true;
    conv.lane.lastReadAt = Date.now();
    let result;
    try {
      // Herdr's turn count belongs to the terminal. A new Pi process has no file until it saves a turn.
      const meta = conv.screen?.parsed.meta;
      result = meta?.piStartup && meta.fresh ? { ok: false, noSession: true } : await fetchAgentSession(target, request);
      if (result.messages?.length) await prepareMarkdown(result.messages, () => cx.sleep(1));
    } catch (e) {
      result = { ok: false, error: String(e instanceof Error ? e.message : e) };
    } finally {
      if (watching) conv.lane.watching = false;
    }
    if (!conv.owns(token)) return conv.alive ? "again" : "gone";
    if (conv.sessionCheck !== check || (check && !check.screenRead)) return "again";
    // A watch that waited while a newer immediate read was applied is stale.
    if (seq < conv.lane.applied) return "again";
    conv.lane.applied = seq;
    const outcome = this.applySession(conv, target, lookup, result, cx);
    if (check && conv.sessionCheck === check && outcome === "ok") {
      conv.sessionCheck = null;
      cx.notify();
    }
    return outcome;
  }

  applySession(conv: Conversation, target: Target, lookup: Lookup, result: Result, cx: Context) {
    if (result.copilotStatusLine != null && result.copilotStatusLine !== conv.copilotStatusLine) {
      conv.copilotStatusLine = result.copilotStatusLine;
      conv.screenRead.key = null;
    }
    if (result?.watchPaths) conv.watch = { paths: result.watchPaths, sig: result.watchSig ?? null };
    if (result?.stateDir) conv.stateDir = result.stateDir;
    if (result?.idle) return "idle";
    const prev = conv.session;

    if (result?.ok && result.unchanged) {
      if (prev && !prev.restored && result.sessionId === prev.id) {
        Object.assign(prev, {
          rev: result.rev ?? prev.rev,
          historyRev: result.historyRev ?? result.rev ?? prev.historyRev,
          path: result.sessionPath ?? prev.path,
          dir: result.sessionDir ?? prev.dir,
        });
        if (result.progressRev) prev.progressRev = result.progressRev;
        const progressChanged = result.progress && JSON.stringify(prev.progress) !== JSON.stringify(result.progress);
        if (progressChanged) prev.progress = result.progress;
        this.trackWatchPaths(conv, prev);
        const errorCleared = Boolean(conv.sessionError);
        conv.sessionError = null;
        if (progressChanged || errorCleared) {
          conv.entry = composeEntry(conv, target);
          this.hooks.changed(conv, cx, "session");
        }
        return "ok";
      }
      // An unchanged reply for a session this view never loaded carries no rows.
      conv.lane.force = true;
      return "again";
    }

    if (result?.ok) {
      const previousId = prev?.id ?? conv.lastResolvedSession;
      const switched = Boolean(previousId && previousId !== result.sessionId);
      const messages = mergeSessionMessages(prev, result, lookup.prevRev);
      if (!messages) {
        conv.lane.force = true;
        return "again";
      }
      const delta = result.delta === true;
      if (prev && !switched && !conv.loadingOlder && result.hasEarlier && messages.length && prev.messages[0]?.id !== messages[0]?.id) {
        const dropped = prev.messages.findIndex((row) => row.id === messages[0]?.id);
        if (dropped > 0) {
          this.hooks.beforePageShift?.(conv);
          const anchor = conv.readingPosition;
          if (
            anchor?.sessionId === prev.id &&
            prev.messages.slice(0, dropped).some((m) => m.id === (anchor.sourceId ?? anchor.messageId))
          ) {
            conv.expandHistory();
            conv.lane.force = true;
            return "again";
          }
        }
      }
      if (switched) {
        const screen = conv.screen;
        conv.clear(null);
        conv.screen = screen;
      }
      if (result.sessionId) {
        conv.lastResolvedSession = result.sessionId;
        conv.reset = null;
      }
      conv.session = {
        raw: result,
        id: result.sessionId ?? null,
        path: result.sessionPath ?? prev?.path ?? null,
        dir: result.sessionDir ?? prev?.dir ?? null,
        rev: result.rev ?? null,
        historyRev: result.historyRev ?? result.rev ?? null,
        title: result.title ?? null,
        messages,
        hasEarlier: Boolean(result.hasEarlier),
        firstUser: result.firstUser !== undefined ? result.firstUser : result.hasEarlier && delta ? (prev?.firstUser ?? null) : null,
        worktreeRoot: result.worktreeRoot ?? (delta ? prev?.worktreeRoot : undefined),
        progress: result.progress ?? (result.sessionId === prev?.id ? prev?.progress : null),
        progressRev: result.progressRev,
        progressSource: result.progressSource,
        legacyGoal: result.legacyGoal,
        syncMembers: result.syncMembers,
        candidates: result.candidates ?? (delta ? (prev?.candidates ?? []) : []),
        processId: target.processId,
        pane: target.pane,
      };
      conv.lookup = lookup;
      conv.sessionError = null;
      conv.loadingOlder = false;
      this.trackWatchPaths(conv, conv.session);
      conv.entry = composeEntry(conv, target);
      this.hooks.changed(conv, cx, switched ? "session-switched" : "session");
      return "ok";
    }

    const error = result?.noSession ? null : (result?.error ?? "Could not read the conversation history.");
    const meta = conv.screen?.parsed?.meta;
    // A dialog or a long unpersisted thought can hide the rows that identify the log.
    const obscured =
      result?.noSession &&
      !conv.reset &&
      (((conv.agentKey === "opencode" || conv.agentKey === "copilot" || conv.agentKey === "grok") && meta?.picker) ||
        (conv.agentKey === "pi" &&
          !meta?.piResumed &&
          !meta?.piTree &&
          (meta?.picker ||
            meta?.approvalLines.length ||
            target.status === "working" ||
            target.status === "blocked" ||
            Boolean(meta?.activity))));
    conv.loadingOlder = false;
    if ((error || obscured) && prev && prev.processId === target.processId) {
      // A failed read must not replace a known conversation with an empty view.
      if (conv.sessionError !== error) {
        conv.sessionError = error;
        conv.entry = composeEntry(conv, target);
        this.hooks.changed(conv, cx, "session");
      }
      return error ? "failed" : "ok";
    }
    conv.session = null;
    const noMatch = result?.noSession && (!conv.lookup?.noSession || Boolean(result.ambiguous) !== Boolean(conv.lookup.ambiguous));
    conv.lookup = { ...lookup, noSession: Boolean(result?.noSession), ambiguous: Boolean(result?.ambiguous) };
    const before = conv.entry;
    conv.sessionError = error;
    conv.entry = composeEntry(conv, target);
    if (
      !before ||
      noMatch ||
      before.source !== "terminal" ||
      before.sessionError !== error ||
      before.pendingHistory !== conv.entry.pendingHistory ||
      before.messages.length !== conv.entry.messages.length
    ) {
      this.hooks.changed(conv, cx, "session");
    }
    return error ? "failed" : "ok";
  }

  trackWatchPaths(conv: Conversation, session: Session) {
    const paths = [session.path, session.dir].filter((path): path is string => !!path);
    // The extractor can also watch goal files and subagent status alongside the transcript.
    if (!paths.length || paths.some((path, i) => conv.watch.paths?.[i] !== path)) conv.watch = { paths, sig: null };
  }
}
