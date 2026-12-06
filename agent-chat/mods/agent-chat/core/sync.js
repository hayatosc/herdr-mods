import { readScreen, screenUnchanged, viewFingerprint, HISTORY_LINES } from "./screen.js";
import { composeEntry, mergeSessionMessages, visibleControlsChanged } from "./conversation.js";
import { parseTerminalOutput, reconcileLiveControls } from "../screen/terminal-parser.js";
import { fetchAgentSession } from "../agents/session.js";

const WATCH_MS = 20000;
const INTERACTIVE_SLASH_TTL_MS = 25000;
const NO_SESSION_RETRY_MS = 1500;
const FAILURE_RETRY_MS = 2500;
// A transcript without a watchable file (or a helper too old to report one) is re-read on this period.
const UNWATCHED_POLL_MS = 1500;

export function controlEpoch(target) {
  return JSON.stringify([target.app || target.program?.key, target.processId, target.status,
    target.reportedAt ?? target.seq, target.turn]);
}

/** A blocked terminal whose request this view has not yet read from its current screen. */
export function pendingBlockedRequest(target, entry) {
  if (target?.status !== "blocked") return false;
  const parsed = entry?.termParsed;
  return !parsed || Boolean(entry.error || parsed.retryControls) ||
    (parsed.controlEpoch != null && parsed.controlEpoch !== controlEpoch(target)) ||
    !(parsed.meta.picker || parsed.meta.approvalLines?.length);
}

function expectsPicker(conv) {
  const menu = conv.slashMenu;
  return Boolean(menu && Date.now() - menu.startedAt < INTERACTIVE_SLASH_TTL_MS);
}

function messagesSignature(parsed) {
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
   * host: { terminalRows, hc }; hooks: { target(conv), visible(conv), changed(conv, cx, kind),
   * screenObserved(conv, target, cx), sessionObserved(conv, target, cx) }
   */
  constructor(host, hooks) {
    this.host = host;
    this.hooks = hooks;
  }

  needsHistory(conv) {
    // Slash output appears only on the screen, so its baseline keeps the scrollback.
    return !conv.session || Boolean(conv.lookup?.noSession) || Boolean(conv.slashTrack);
  }

  /** Restarts the transcript lane after the chat was hidden. */
  resume(conv, cx) {
    if (conv.agentKey && conv.session && !conv.lane.running && !conv.entry?.sideChat) this.requestRead(conv, cx);
  }

  /** Reads the screen unless the view shows the same rows it showed at the last read. */
  pollScreen(conv, target, cx, force = false) {
    if (conv.screenRead.busy || !conv.alive) return;
    const history = this.needsHistory(conv) ? HISTORY_LINES : 0;
    // Reading the view costs a few milliseconds on the UI thread; a working agent changes it anyway.
    const fingerprint = target.status === "working" ? null : viewFingerprint(this.host.terminalRows, target.address, target.rows);
    const key = JSON.stringify([controlEpoch(target), history, expectsPicker(conv)]);
    if (!force && conv.screenRead.key === key && conv.screen && screenUnchanged(conv.screenRead, fingerprint)) return;
    conv.screenRead.busy = true;
    const token = conv.capture();
    cx.spawn(async cx => {
      try {
        const read = await readScreen(this.host.hc, target.address, history);
        if (!conv.owns(token)) return;
        let controlRead = null;
        const prevParsed = conv.screen?.parsed;
        const wantsControls = target.status === "blocked" || expectsPicker(conv) ||
          prevParsed?.meta?.picker || prevParsed?.meta?.approvalLines?.length;
        if (history && wantsControls && read.text != null) controlRead = await readScreen(this.host.hc, target.address, 0);
        if (!conv.owns(token)) return;
        if (read.text != null) Object.assign(conv.screenRead, { fingerprint, key, at: Date.now() });
        this.applyScreen(conv, target, read, controlRead, cx);
      } finally {
        conv.screenRead.busy = false;
      }
    });
  }

  applyScreen(conv, target, read, controlRead, cx) {
    const prev = conv.screen;
    const status = target.status;
    const epoch = controlEpoch(target);
    const expectPicker = expectsPicker(conv);
    const statusKind = status === "blocked" ? target.statusKind ?? null : null;
    const rawText = read.text ?? prev?.rawText ?? "";
    const error = read.error ?? null;
    const options = { agentKey: conv.agentKey || target.app, status, statusKind, sentPrompts: conv.receipts,
      expectPicker, beforeReset: conv.reset?.baseline };
    const controlScreen = controlRead ? controlRead.text ?? null : read.text ?? null;
    if (prev && prev.rawText === rawText && prev.status === status && prev.epoch === epoch && prev.expectPicker === expectPicker &&
        (prev.error ?? null) === error && prev.controlScreen === controlScreen) return;

    let parsed = parseTerminalOutput(rawText, options);
    const wantsControls = status === "blocked" || expectPicker || parsed.meta.picker || parsed.meta.approvalLines.length;
    const retryControls = Boolean(controlRead && controlRead.text == null);
    if (wantsControls && controlRead?.text != null) {
      parsed = reconcileLiveControls(rawText, parsed, controlRead.text, options);
    } else if (retryControls && (parsed.meta.sideChat || prev?.parsed?.meta?.sideChat)) {
      parsed = prev?.parsed?.meta?.sideChat ? prev.parsed : parsed;
    }
    parsed = { ...parsed, controlScreen, retryControls, controlEpoch: epoch };
    const next = { rawText, parsed, status, epoch, expectPicker, error, controlScreen };
    conv.screen = next;

    const before = conv.entry;
    conv.entry = composeEntry(conv, target);
    const statusChanged = prev?.status !== status || prev?.epoch !== epoch;
    const visible = !prev || visibleControlsChanged(prev, next) ||
      (conv.entry.source !== "session" && messagesSignature(prev.parsed) !== messagesSignature(parsed)) ||
      Boolean(before?.sideChat) !== Boolean(conv.entry.sideChat);
    this.hooks.screenObserved(conv, target, cx);
    if (visible) this.hooks.changed(conv, cx, "screen");

    if (conv.agentKey && !conv.entry.sideChat) {
      const waitingForSession = !conv.session && Date.now() - (conv.lane.lastReadAt ?? 0) > NO_SESSION_RETRY_MS;
      if (statusChanged || !conv.lane.started || (waitingForSession && rawText !== prev?.rawText)) this.requestRead(conv, cx);
    }
  }

  lookupFor(conv, target, force) {
    const session = conv.session;
    const meta = conv.screen?.parsed?.meta;
    const status = target.status;
    const piStreaming = conv.agentKey === "pi" && !conv.reset &&
      (status === "working" || status === "blocked" || Boolean(meta?.activity));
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
      prevRev: force ? null : session?.rev ?? null,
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
  requestRead(conv, cx, force = false) {
    if (!conv.agentKey || !conv.alive) return;
    conv.lane.force ||= force;
    conv.lane.started = true;
    if (!conv.lane.running) this.runLane(conv, cx);
    else if (conv.lane.watching && !conv.lane.immediate) this.readOnce(conv, cx);
    else conv.lane.again = true;
  }

  readOnce(conv, cx) {
    conv.lane.immediate = true;
    cx.spawn(async cx => {
      try {
        await this.fetchAndApply(conv, cx, false);
      } finally {
        conv.lane.immediate = false;
      }
    });
  }

  runLane(conv, cx) {
    conv.lane.running = true;
    cx.spawn(async cx => {
      try {
        for (;;) {
          if (!conv.alive || !this.hooks.visible(conv)) break;
          const canWatch = Boolean(conv.session && conv.watch.sig && conv.watch.paths?.length) && !conv.lane.force && !conv.lane.again;
          conv.lane.again = false;
          const outcome = await this.fetchAndApply(conv, cx, canWatch);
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

  async fetchAndApply(conv, cx, watching) {
    const target = this.hooks.target(conv);
    if (!target) return "gone";
    const token = conv.capture();
    const force = conv.lane.force;
    conv.lane.force = false;
    const seq = ++conv.lane.issued;
    const lookup = this.lookupFor(conv, target, force);
    const request = watching ? { ...lookup, watch: { paths: conv.watch.paths, sig: conv.watch.sig, timeoutMs: WATCH_MS } } :
      { ...lookup, watch: conv.watch.paths?.length ? { paths: conv.watch.paths, sig: null, timeoutMs: 0 } : undefined };
    if (watching) conv.lane.watching = true;
    conv.lane.lastReadAt = Date.now();
    let result;
    try {
      result = await fetchAgentSession(target, request);
    } catch (e) {
      result = { ok: false, error: String(e?.message ?? e) };
    } finally {
      if (watching) conv.lane.watching = false;
    }
    if (!conv.owns(token)) return conv.alive ? "again" : "gone";
    // A watch that waited while a newer immediate read was applied is stale.
    if (seq < conv.lane.applied) return "again";
    conv.lane.applied = seq;
    return this.applySession(conv, target, lookup, result, cx);
  }

  applySession(conv, target, lookup, result, cx) {
    if (result?.watchPaths) conv.watch = { paths: result.watchPaths, sig: result.watchSig ?? null };
    if (result?.idle) return "idle";
    const prev = conv.session;
    if (result?.ok && result.sessionId) conv.lastResolvedSession = result.sessionId;

    if (result?.ok && result.unchanged) {
      if (prev && result.sessionId === prev.id) {
        Object.assign(prev, {
          rev: result.rev ?? prev.rev, historyRev: result.historyRev ?? result.rev ?? prev.historyRev,
          path: result.sessionPath ?? prev.path, dir: result.sessionDir ?? prev.dir,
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
        this.hooks.sessionObserved(conv, target, cx);
        return "ok";
      }
      // An unchanged reply for a session this view never loaded carries no rows.
      conv.lane.force = true;
      return "again";
    }

    if (result?.ok) {
      const switched = Boolean(prev?.id && prev.id !== result.sessionId);
      const messages = mergeSessionMessages(prev, result, lookup.prevRev);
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
        firstUser: result.firstUser !== undefined ? result.firstUser : (result.hasEarlier && delta ? prev?.firstUser ?? null : null),
        worktreeRoot: result.worktreeRoot ?? (delta ? prev?.worktreeRoot : undefined),
        progress: result.progress ?? (result.sessionId === prev?.id ? prev?.progress : null),
        progressRev: result.progressRev,
        progressSource: result.progressSource,
        legacyGoal: result.legacyGoal,
        syncMembers: result.syncMembers,
        candidates: result.candidates ?? (delta ? prev?.candidates ?? [] : []),
        processId: target.processId,
        pane: target.pane,
      };
      conv.lookup = lookup;
      conv.sessionError = null;
      conv.loadingOlder = false;
      this.trackWatchPaths(conv, conv.session);
      conv.entry = composeEntry(conv, target);
      this.hooks.changed(conv, cx, switched ? "session-switched" : "session");
      this.hooks.sessionObserved(conv, target, cx);
      return "ok";
    }

    const error = result?.noSession ? null : result?.error ?? "Could not read the conversation history.";
    const meta = conv.screen?.parsed?.meta;
    // A model menu or a long unpersisted thought can hide the text that identifies a Pi log.
    const piTransient = conv.agentKey === "pi" && result?.noSession && !conv.reset &&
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

  trackWatchPaths(conv, session) {
    const paths = [session.path, session.dir].filter(Boolean);
    if (JSON.stringify(paths) !== JSON.stringify(conv.watch.paths)) conv.watch = { paths, sig: null };
  }
}


