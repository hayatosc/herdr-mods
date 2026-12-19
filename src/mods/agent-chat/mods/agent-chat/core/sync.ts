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
  changed: (c: Conversation, cx: Context, kind: string) => void;
};
import type { Result, Entry, Lookup, Session } from "../core/types.ts";
import { readScreen, readView, HISTORY_LINES } from "./screen.ts";
import { composeEntry, liveLineChanged, mergeSessionMessages, visibleControlsChanged } from "./conversation.ts";
import { parseTerminalOutput, reconcileLiveControls, terminalResetBaseline } from "../screen/terminal-parser.ts";
import { fetchAgentSession } from "../agents/session.ts";
import { machineOf } from "../../../../../shared/terminal-io.ts";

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
let feedSerial = 0;

// Each view keeps its own feeds, so two chats showing one terminal never take turns owning one.
function feedKey(scope: string, conv: Conversation) {
  let hash = 2166136261;
  const text = scope + "\n" + conv.address + "\n" + conv.identity;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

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
  return JSON.stringify([target.app || target.program?.key, target.processId, target.status, target.reportedAt ?? target.seq, target.turn]);
}

/** A blocked terminal whose request this view has not yet read from its current screen. */
export function pendingBlockedRequest(target: Target | null, entry: Entry | null) {
  if (target?.status !== "blocked") return false;
  const parsed = entry?.termParsed;
  return (
    !parsed ||
    Boolean(entry.error || parsed.retryControls) ||
    (parsed.controlEpoch != null && parsed.controlEpoch !== controlEpoch(target)) ||
    !(parsed.meta.picker || parsed.meta.approvalLines?.length)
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
  feedScope: string;
  constructor(host: Host, hooks: Hooks) {
    this.host = host;
    this.hooks = hooks;
    this.feedScope = Date.now().toString(36) + Math.random().toString(36).slice(2);
  }

  needsHistory(conv: Conversation) {
    // Without a transcript the screen's scrollback is the conversation.
    return !conv.session || Boolean(conv.lookup?.noSession);
  }

  /** Restarts the transcript lane after the chat was hidden. */
  resume(conv: Conversation, cx: Context) {
    if (conv.agentKey && conv.session && !conv.lane.running && !conv.entry?.sideChat) this.requestRead(conv, cx);
  }

  /**
   * Parses the screen when it changed. The attached view is read in-process,
   * so this normally applies synchronously; hc read covers a missing or
   * distrusted view.
   */
  pollScreen(conv: Conversation, target: Target, cx: Context, force = false) {
    if (!conv.alive) return;
    const history = this.needsHistory(conv) ? HISTORY_LINES : 0;
    const key = JSON.stringify([controlEpoch(target), history]);
    const rows = this.host.terminalRows;
    const view = conv.viewTrust.usable() ? readView(rows, target.address, target.rows) : null;
    if (view == null) return this.pollCore(conv, target, cx, history, key);
    this.revalidate(conv, target, cx);
    if (!force && conv.screen && conv.screenRead.key === key && conv.screenRead.view === view) return;
    // History is the costly part of a view read, and it only moves with the screen.
    const text = history ? readView(rows, target.address, target.rows, history) : view;
    if (text == null) return this.pollCore(conv, target, cx, history, key);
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
    const view = conv.viewTrust.usable() ? readView(this.host.terminalRows, target.address, target.rows, history) : null;
    let read: Read = { text: view };
    if (view == null) {
      conv.screenRead.busy = true;
      try {
        read = await readScreen(this.host.hc, target.address, history);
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

  pollCore(conv: Conversation, target: Target, cx: Context, history: number, key: string) {
    if (conv.screenRead.busy) return;
    conv.screenRead.busy = true;
    const token = conv.capture();
    cx.spawn(async (cx) => {
      try {
        const read = await readScreen(this.host.hc, target.address, history);
        if (!conv.owns(token)) return;
        let controlRead = null;
        const prevParsed = conv.screen?.parsed;
        const wantsControls = target.status === "blocked" || prevParsed?.meta?.picker || prevParsed?.meta?.approvalLines?.length;
        if (history && wantsControls && read.text != null) controlRead = await readScreen(this.host.hc, target.address, 0);
        if (!conv.owns(token)) return;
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
        const before = readView(rows, target.address, target.rows);
        const core = await readScreen(this.host.hc, target.address, 0);
        if (!conv.owns(token) || core.text == null) return;
        const after = readView(rows, target.address, target.rows);
        // Output between the two view reads makes the comparison inconclusive.
        if (before == null || before !== after) return;
        if (!trust.record(after === core.text)) {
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
    const rawText = read.text ?? prev?.rawText ?? "";
    const error = read.error ?? null;
    const options = {
      agentKey: conv.agentKey || target.app,
      status,
      statusKind,
      sentPrompts: conv.receipts,
      beforeReset: conv.reset?.baseline,
    };
    const controlScreen = controlRead ? (controlRead.text ?? null) : (read.text ?? null);
    if (
      prev &&
      prev.rawText === rawText &&
      prev.status === status &&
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
    parsed = { ...parsed, controlScreen, retryControls, controlEpoch: epoch };
    const next = { rawText, parsed, status, epoch, error, controlScreen };
    // A new conversation begun in the terminal leaves the session file alone, so only the screen tells.
    if (parsed.meta.fresh && conv.session) {
      conv.startOver(target.turn ?? 0, terminalResetBaseline(prev?.rawText ?? ""));
      conv.screen = next;
      conv.entry = composeEntry(conv, target);
      this.hooks.changed(conv, cx, "session-switched");
      this.requestRead(conv, cx, true);
      return;
    }
    conv.screen = next;

    const before = conv.entry;
    conv.entry = composeEntry(conv, target);
    const statusChanged = prev?.status !== status || prev?.epoch !== epoch;
    const visible =
      !prev ||
      visibleControlsChanged(prev, next) ||
      (conv.entry.source !== "session" && messagesSignature(prev.parsed) !== messagesSignature(parsed)) ||
      Boolean(before?.sideChat) !== Boolean(conv.entry.sideChat);
    if (visible) this.hooks.changed(conv, cx, "screen");
    else if (liveLineChanged(prev, next)) this.hooks.changed(conv, cx, "live");

    if (conv.agentKey && !conv.entry.sideChat) {
      const waitingForSession = !conv.session && Date.now() - (conv.lane.lastReadAt ?? 0) > NO_SESSION_RETRY_MS;
      if (statusChanged || !conv.lane.started || (waitingForSession && rawText !== prev?.rawText)) this.requestRead(conv, cx);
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
      conversationHint: meta?.conversationHint ?? null,
      fingerprint: meta?.fingerprint ?? [],
      screenText: conv.screen?.rawText ?? "",
      spreadPiScreen: piStreaming && this.needsHistory(conv),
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
          const canWatch = Boolean(conv.session && conv.watch.sig && conv.watch.paths?.length) && !conv.lane.force && !conv.lane.again;
          conv.lane.again = false;
          const outcome =
            canWatch && conv.stateDir && !conv.lane.noFeed ? await this.followFeed(conv, cx) : await this.fetchAndApply(conv, cx, canWatch);
          if (outcome === "gone") break;
          if (outcome === "failed") {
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
    const key = feedKey(this.feedScope, conv);
    const id = Date.now().toString(36) + "-" + (++feedSerial).toString(36);
    const base = `${conv.stateDir}/feed-${key}`;
    const lookup = this.lookupFor(conv, target, false);
    const feed = { ended: false };
    const started = Date.now();
    conv.lane.watching = true;
    cx.spawn(async () => {
      try {
        await fetchAgentSession(target, {
          ...lookup,
          watch: { paths: conv.watch.paths, sig: conv.watch.sig, timeoutMs: 0 },
          feed: { key, id, seconds: FEED_SECONDS },
        });
      } finally {
        feed.ended = true;
      }
    });
    let applied = 0,
      lastHead = null,
      generation = conv.lane.applied;
    // An immediate read already holds a sequence number. Applying a feed entry
    // would take a later number and the lane would drop that read as stale.
    const waitForImmediateRead = async () => {
      if (!conv.lane.immediate) return false;
      await cx.sleep(FEED_LIVE_MS);
      return true;
    };
    // A page read before a newer read landed is not the transcript.
    const newerReadLanded = () => conv.lane.applied !== generation;
    try {
      for (;;) {
        if (!conv.owns(token)) return conv.alive ? "again" : "gone";
        if (!this.hooks.visible(conv) || conv.lane.force || conv.lane.again || newerReadLanded()) return "again";
        if (await waitForImmediateRead()) continue;
        const ended = feed.ended;
        const text = await this.host.readTextFile(base + ".head", { on });
        if (!conv.owns(token)) return conv.alive ? "again" : "gone";
        if (!this.hooks.visible(conv) || conv.lane.force || conv.lane.again || newerReadLanded()) return "again";
        if (await waitForImmediateRead()) continue;
        const head = text === lastHead ? null : parseFeed(text);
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
            const current = this.hooks.target(conv);
            if (!conv.owns(token) || !current) return conv.alive ? "again" : "gone";
            const result = entry.result;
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
        const live = ["working", "blocked"].includes(this.hooks.target(conv)?.status ?? "");
        await cx.sleep(live ? FEED_LIVE_MS : FEED_IDLE_MS);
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
      result = await fetchAgentSession(target, request);
    } catch (e) {
      result = { ok: false, error: String(e instanceof Error ? e.message : e) };
    } finally {
      if (watching) conv.lane.watching = false;
    }
    if (!conv.owns(token)) return conv.alive ? "again" : "gone";
    // A watch that waited while a newer immediate read was applied is stale.
    if (seq < conv.lane.applied) return "again";
    conv.lane.applied = seq;
    return this.applySession(conv, target, lookup, result, cx);
  }

  applySession(conv: Conversation, target: Target, lookup: Lookup, result: Result, cx: Context) {
    if (result?.watchPaths) conv.watch = { paths: result.watchPaths, sig: result.watchSig ?? null };
    if (result?.stateDir) conv.stateDir = result.stateDir;
    if (result?.idle) return "idle";
    const prev = conv.session;
    if (result?.ok && result.sessionId) conv.lastResolvedSession = result.sessionId;

    if (result?.ok && result.unchanged) {
      if (prev && result.sessionId === prev.id) {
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
      const switched = Boolean(prev?.id && prev.id !== result.sessionId);
      const messages = mergeSessionMessages(prev, result, lookup.prevRev);
      if (!messages) {
        conv.lane.force = true;
        return "again";
      }
      const delta = result.delta === true;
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
    // A model menu or a long unpersisted thought can hide the text that identifies a Pi log.
    const piTransient =
      conv.agentKey === "pi" &&
      result?.noSession &&
      !conv.reset &&
      (meta?.picker?.kind === "pi" || target.status === "working" || target.status === "blocked" || Boolean(meta?.activity));
    conv.loadingOlder = false;
    if ((error || piTransient) && prev && prev.processId === target.processId) {
      // A failed read must not replace a known conversation with an empty view.
      if (conv.sessionError !== error) {
        conv.sessionError = error;
        conv.entry = composeEntry(conv, target);
        this.hooks.changed(conv, cx, "session");
      }
      return error ? "failed" : "ok";
    }
    conv.session = null;
    conv.lookup = { ...lookup, noSession: Boolean(result?.noSession) };
    const before = conv.entry;
    conv.sessionError = error;
    conv.entry = composeEntry(conv, target);
    if (!before || before.source !== "terminal" || before.sessionError !== error || before.pendingHistory !== conv.entry.pendingHistory) {
      this.hooks.changed(conv, cx, "session");
    }
    return error ? "failed" : "ok";
  }

  trackWatchPaths(conv: Conversation, session: Session) {
    const paths = [session.path, session.dir].filter((path): path is string => !!path);
    if (JSON.stringify(paths) !== JSON.stringify(conv.watch.paths)) conv.watch = { paths, sig: null };
  }
}
