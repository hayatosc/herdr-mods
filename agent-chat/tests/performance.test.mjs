import assert from "node:assert/strict";
import test from "node:test";
import { loadNativeView } from "./native-view.mjs";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.js";

const Chat = await loadNativeView(`
  export class View {}
  export const terminals = () => globalThis.fixture.terminals ?? [];
  export const agents = () => globalThis.fixture.agents ?? [];
  export const panes = () => globalThis.fixture.panes ?? [];
  export const spaces = () => globalThis.fixture.spaces ?? [];
  export const focused = () => globalThis.fixture.focus ?? null;
  export const props = () => globalThis.fixture.props ?? {};
  export const layout = () => globalThis.fixture.layout ?? {};
  export const run = (name, args) => globalThis.fixture.run?.(name, args);
  export const pickFiles = () => null;
  export const hc = args => globalThis.fixture.hc(args);
  export const exec = (...args) => globalThis.fixture.exec(...args);
  export const settings = () => globalThis.fixture.settings ?? {};
  export const checking = () => false;
  export const knownAgents = async () => [];
  export const window = () => globalThis.fixture.window ?? { active: true, visible: true };
  export const theme = () => ({});
  export const closeOverlay = () => {};
  export const nextCommand = () => new Promise(() => {});
  export const div = () => ({});
  export const svg = () => ({});
  export const image = () => ({});
  export const h_flex = () => ({});
  export const v_flex = () => ({});
  export const TextView = { markdown: () => ({}) };
  export const TextareaState = { new: () => ({ set_auto_grow() {}, on() {}, value: () => "", selected_range: () => ({ start: 0, end: 0 }) }) };
  export const Textarea = { new: () => ({}) };
  export const InputState = { new: () => ({ on() {}, value: () => "" }) };
  export const Input = { new: () => ({}) };
  export const ScrollHandle = { new: () => ({ offset: () => ({ y: 0 }), viewport_size: () => ({ height: 400 }), content_size: () => ({ height: 400 }), scroll_to_item() {} }) };
`);

function mockPythonExec(getResponse) {
  let staged = "";
  const digest = "mock-digest";
  return async (_bin, args) => {
    const cIdx = args.indexOf("-c");
    const expr = cIdx >= 0 ? args[cIdx + 1] : "";
    if (expr.includes("sys.version_info")) return { code: 0, stdout: "3.15\n", stderr: "" };
    const action = args[cIdx + 2];
    if (action === "inspect" || action === "begin") {
      staged = args[cIdx + 5] ? JSON.parse(args[cIdx + 5]) : "";
      if (args[cIdx + 4] === "complete") {
        return { code: 0, stdout: JSON.stringify({ source: staged, digest, token: "t-1" }), stderr: "" };
      }
      return { code: 0, stdout: JSON.stringify("t-1"), stderr: "" };
    }
    if (action === "append" || action === "inspect-upload") {
      if (args[cIdx + 5]) staged += JSON.parse(args[cIdx + 5]);
      if (action === "inspect-upload") return { code: 0, stdout: JSON.stringify({ source: staged, digest }), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    }
    if (action === "publish" || action === "discard") return { code: 0, stdout: "", stderr: "" };
    if (action === "run") return { code: 0, stdout: JSON.stringify(getResponse(JSON.parse(args[cIdx + 5]))), stderr: "" };
    return { code: 1, stdout: "", stderr: "unexpected exec" };
  };
}

function makeView(active) {
  const view = Object.assign(new Chat(), {
    readRequests: new Map(),
    sessionResets: new Map(),
    lastResolvedSessions: new Map(),
    termMeta: new Map(),
    turnLimits: new Map(),
    activeInteractiveSlash: new Map(),
    pendingSlashTrack: new Map(),
    sentByAddress: new Map(),
    seenMarkedSeq: new Map(),
    markingSeen: new Set(),
    cache: new Map(),
    rowHeights: new Map(),
    readingPositions: new Map(),
    sendingTo: new Set(),
    sendErrors: new Map(),
    commandCatalogs: new Map(),
    unwatchableDirs: new Set(),
    currentAddress: active.address,
    lastPollAt: 0,
    fastPollUntil: 0,
    pollScheduled: false,
    pollScheduledDue: 0,
    pollGen: 0,
    lastRowCount: 2,
    stickToBottom: true,
    restorePosition: null,
    rowSizeNotifyScheduled: false,
    resolveActiveTarget: () => ({ active, tabPanes: [], activeTabId: null }),
    isChatShown: () => true,
    isConversationTarget: () => true,
    showLauncher: () => false,
    maybeMarkSeen() {},
    ensureCommandsLoaded() {},
    scrollToBottomNow() {},
    scheduleScrollSettle() {},
    review: { isOpenFor: () => false },
    outbox: { observe() {}, advance() {} },
  });
  return view;
}

test("pollInterval stays fast when working/blocked and schedulePoll runs without beat-aliasing skips", () => {
  const active = { address: "t1", app: "codex", status: "working", processId: 10 };
  const view = makeView(active);
  assert.ok(view.pollInterval(active) <= 250);
  active.status = "blocked";
  assert.ok(view.pollInterval(active) <= 250);
  active.status = "idle";
  assert.ok(view.pollInterval(active) >= 1000);
  view.fastPollUntil = Date.now() + 5000;
  assert.ok(view.pollInterval(active) <= 250);

  active.status = "working";
  view.fastPollUntil = 0;
  view.lastPollAt = Date.now() - 300;
  const timers = [];
  let refreshed = 0;
  view.refresh = () => { refreshed++; view.lastPollAt = Date.now(); };
  const cx = {
    notify() {},
    timer: {
      after(ms, fn) { timers.push({ ms, fn }); },
    },
  };
  view.schedulePoll(cx);
  assert.equal(timers.length, 1);
  assert.ok(timers[0].ms <= 250);
  // First timer firing must invoke refresh immediately (no skipped beat).
  timers.shift().fn(cx);
  assert.equal(refreshed, 1);
});

test("refresh delta merge preserves exact object identity of unchanged earlier messages", async () => {
  const addr = "t1";
  const active = { address: addr, app: "claude", status: "working", processId: 42, turn: 2 };
  const view = makeView(active);
  const m0 = { id: "u-0", role: "user", text: "First", attachments: 0 };
  const m1 = { id: "a-1", role: "assistant", blocks: [{ kind: "markdown", text: "Reply 1" }] };
  const m2 = { id: "a-2", role: "assistant", blocks: [{ kind: "markdown", text: "Partial" }] };
  view.cache.set(addr, {
    source: "session",
    sessionId: "sess-1",
    sessionRev: "rev-1",
    sessionPath: "/tmp/sess-1.jsonl",
    sessionDir: "/tmp",
    processId: 42,
    status: "working",
    rawText: "Screen",
    termParsed: parseTerminalOutput("Screen", { agentKey: "claude", status: "working" }),
    sessionMessages: [m0, m1, m2],
    messages: [m0, m1, m2],
  });
  view.ensureTermMeta = async () => ({ pid: 42, fgCwd: "/repo" });
  const m2Updated = { id: "a-2", role: "assistant", blocks: [{ kind: "markdown", text: "Partial + more" }] };
  globalThis.fixture = {
    panes: [{ terminal: addr, pane: "p1" }],
    hc: async () => ({ code: 0, stdout: JSON.stringify({ text: "Screen" }) }),
    exec: mockPythonExec((payload) => {
      assert.equal(payload.allowDelta, true);
      assert.equal(payload.prevSessionId, "sess-1");
      assert.equal(payload.prevSessionPath, "/tmp/sess-1.jsonl");
      return {
        ok: true,
        agent: "claude",
        sessionId: "sess-1",
        sessionPath: "/tmp/sess-1.jsonl",
        sessionDir: "/tmp",
        rev: "rev-2",
        delta: true,
        dropHead: 0,
        keepCount: 2,
        hasEarlier: false,
        messages: [m2Updated],
      };
    }),
  };

  const tasks = [];
  let notified = 0;
  const cx = {
    spawn(fn) { tasks.push(fn(cx)); },
    notify() { notified++; },
    timer: { after() {} },
  };
  view.refresh(cx, false);
  await tasks[0];

  const entry = view.cache.get(addr);
  assert.equal(entry.sessionMessages.length, 3);
  assert.strictEqual(entry.sessionMessages[0], m0);
  assert.strictEqual(entry.sessionMessages[1], m1);
  assert.deepEqual(entry.sessionMessages[2], m2Updated);
  assert.equal(entry.sessionRev, "rev-2");
  assert.equal(notified, 1);
});

test("visibleControlsChanged suppresses spurious cx.notify on spinner-only rawText and updates live cache entry", async () => {
  const addr = "t1";
  const active = { address: addr, app: "claude", status: "working", processId: 42, turn: 2 };
  const view = makeView(active);
  const m0 = { id: "u-0", role: "user", text: "Hi", attachments: 0 };
  view.cache.set(addr, {
    source: "session",
    sessionId: "sess-1",
    sessionRev: "rev-1",
    processId: 42,
    status: "working",
    rawText: "⠋ Working…",
    termParsed: parseTerminalOutput("⠋ Working…", { agentKey: "claude", status: "working" }),
    sessionMessages: [m0],
    messages: [m0],
  });
  view.ensureTermMeta = async () => ({ pid: 42, fgCwd: "/repo" });

  let screen = "⠙ Working…";
  let nextRev = "rev-2";
  globalThis.fixture = {
    panes: [{ terminal: addr, pane: "p1" }],
    hc: async () => ({ code: 0, stdout: JSON.stringify({ text: screen }) }),
    exec: mockPythonExec(() => ({
      ok: true,
      unchanged: true,
      sessionId: "sess-1",
      sessionPath: "/tmp/sess-1.jsonl",
      sessionDir: "/tmp",
      rev: nextRev,
    })),
  };

  let notified = 0;
  const tasks = [];
  const cx = {
    spawn(fn) { tasks.push(fn(cx)); },
    notify() { notified++; },
    timer: { after() {} },
  };
  view.refresh(cx, false);
  await tasks.pop();
  assert.equal(notified, 0);
  assert.equal(view.cache.get(addr).sessionRev, "rev-2");
  assert.equal(view.cache.get(addr).sessionPath, "/tmp/sess-1.jsonl");

  // Now change visible approval prompt -> must notify once and preserve live metadata.
  screen = "Do you want to allow running ls?\n❯ 1. Yes\n  2. No\nEnter to confirm";
  nextRev = "rev-3";
  view.refresh(cx, false);
  await tasks.pop();
  view.stopSessionWatch();
  assert.equal(notified, 1);
  assert.equal(view.cache.get(addr).sessionRev, "rev-3");
  assert.ok(view.cache.get(addr).termParsed.meta.approvalLines.length > 0);
});

test("handleRowSizeChange coalesces rapid row measurements into a single cx.notify", () => {
  const active = { address: "t1", app: "claude", status: "idle", processId: 42 };
  const view = makeView(active);
  view.cache.set("t1", { source: "session", messages: [] });
  let notified = 0;
  const timers = [];
  const cx = {
    notify() { notified++; },
    timer: { after(ms, fn) { timers.push({ ms, fn }); } },
  };

  for (let i = 0; i < 15; i++) {
    view.handleRowSizeChange(`m-${i}`, { height: 100 + i }, cx);
  }
  assert.equal(notified, 0);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 0);
  timers[0].fn(cx);
  assert.equal(notified, 1);
});

test("local Pi first open uses --lines 0, defers command discovery until after session load, and falls back to --lines 400 on noSession", async () => {
  const addr = "t1";
  const active = { address: addr, app: "pi", status: "idle", processId: 99, turn: 1 };
  const view = makeView(active);
  view.ensureTermMeta = async () => ({ pid: 99, fgName: "pi", fgCwd: "/repo" });
  view.termMeta.set(addr, { signature: `${addr}|99|pi|`, epoch: "1:99", checkedAt: Date.now(), pid: 99, fgName: "pi", fgCwd: "/repo" });

  const events = [];
  const hcLines = [];
  let allowMatch = false;
  globalThis.fixture = {
    panes: [{ terminal: addr, pane: "p1" }],
    hc: async (args) => {
      const idx = args.indexOf("--lines");
      if (idx >= 0) hcLines.push(args[idx + 1]);
      events.push(`hc:${idx >= 0 ? args[idx + 1] : args[0]}`);
      return { code: 0, stdout: JSON.stringify({ text: "Visible screen line" }) };
    },
    exec: mockPythonExec(() => {
      events.push("session");
      if (hcLines.at(-1) === "400" || allowMatch) {
        return {
          ok: true,
          agent: "pi",
          sessionId: "pi-1.jsonl",
          sessionPath: "/tmp/pi-1.jsonl",
          sessionDir: "/tmp",
          rev: "pi:d:h:pi-1.jsonl",
          messages: [{ id: "u-1", role: "user", text: "Hi", attachments: 0 }],
        };
      }
      return { ok: false, noSession: true, error: "no active pi session" };
    }),
  };
  view.ensureCommandsLoaded = () => {
    events.push("commands");
  };

  const tasks = [];
  const cx = {
    spawn(fn) { tasks.push(fn(cx)); },
    notify() {},
    timer: { after() {} },
  };
  view.refresh(cx, false);
  await tasks.pop();
  view.stopSessionWatch();

  assert.deepEqual(hcLines, ["0", "400"]);
  assert.deepEqual(events, ["hc:0", "session", "hc:400", "session", "commands"]);
  assert.equal(view.cache.get(addr).sessionId, "pi-1.jsonl");

  // Cached idle Pi tab runs --lines 0 and fetchAgentSession in parallel and calls commands immediately on session cache hit.
  allowMatch = true;
  hcLines.length = 0;
  events.length = 0;
  view.refresh(cx, false);
  await tasks.pop();
  view.stopSessionWatch();
  assert.deepEqual(hcLines, ["0"]);
  assert.equal(events.filter((e) => e === "session").length, 1);
  assert.ok(events.includes("commands"));
});

test("streaming Pi preserves confirmed session on unpersisted thought and spreads cold --lines 400 retry samples", async () => {
  const addr = "t1";
  const active = { address: addr, app: "pi", status: "working", processId: 77, turn: 2 };
  const view = makeView(active);
  view.ensureTermMeta = async () => ({ pid: 77, fgName: "pi", fgCwd: "/repo" });
  view.ensureCommandsLoaded = () => {};

  const savedMsgs = [
    { id: "u-1", role: "user", text: "Persisted user prompt", attachments: 0 },
    { id: "a-1", role: "assistant", blocks: [{ kind: "markdown", text: "Persisted earlier reply" }] },
  ];
  view.cache.set(addr, {
    source: "session",
    sessionId: "pi-1.jsonl",
    sessionPath: "/tmp/pi-1.jsonl",
    sessionDir: "/tmp",
    sessionRev: "pi:d:h:pi-1.jsonl",
    processId: 77,
    status: "working",
    rawText: "Persisted line",
    termParsed: parseTerminalOutput("Persisted line", { agentKey: "pi", status: "working" }),
    sessionMessages: savedMsgs,
    messages: savedMsgs,
  });

  // 1. Confirmed streaming Pi tab passes keepPrevOnStreaming=true and preserves session even if extractor returns noSession.
  const payloads = [];
  const thoughtLines = Array.from({ length: 40 }, (_, i) => `Streaming thought detail line ${i} alpha beta gamma`).join("\n");
  globalThis.fixture = {
    panes: [{ terminal: addr, pane: "p1" }],
    hc: async () => ({ code: 0, stdout: JSON.stringify({ text: thoughtLines + "\nWorking..." }) }),
    exec: mockPythonExec((payload) => {
      payloads.push(payload);
      return { ok: false, noSession: true, error: "no active pi session" };
    }),
  };

  const tasks = [];
  const cx = {
    spawn(fn) { tasks.push(fn(cx)); },
    notify() {},
    timer: { after() {} },
  };
  view.refresh(cx, false);
  await tasks.pop();
  view.stopSessionWatch();

  assert.equal(payloads.at(-1).keepPrevOnStreaming, true);
  assert.equal(view.cache.get(addr).source, "session");
  assert.strictEqual(view.cache.get(addr).messages, savedMsgs);

  // 2. Cold open during long unpersisted thought retries --lines 400 with spread samples bounded after last Pi banner.
  view.cache.delete(addr);
  const coldPayloads = [];
  const fullScrollback = [
    "prebanneroldsessionline1234567890",
    " pi v1.5.0",
    "persistedearlierturnline1234567890",
    thoughtLines,
  ].join("\n");
  globalThis.fixture = {
    panes: [{ terminal: addr, pane: "p1" }],
    hc: async (args) => ({
      code: 0,
      stdout: JSON.stringify({ text: args.includes("400") ? fullScrollback : thoughtLines }),
    }),
    exec: mockPythonExec((payload) => {
      coldPayloads.push(payload);
      return { ok: false, noSession: true, error: "no active pi session" };
    }),
  };

  view.refresh(cx, false);
  await tasks.pop();
  view.stopSessionWatch();

  assert.equal(coldPayloads.length, 2);
  const spreadSamples = coldPayloads[1].piScreen;
  assert.ok(spreadSamples.includes("persistedearlierturnline1234567890"));
  assert.ok(!spreadSamples.includes("prebanneroldsessionline1234567890"));
});
