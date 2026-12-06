import assert from "node:assert/strict";
import test from "node:test";
import { loadNativeView, seed } from "./native-view.mjs";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.js";

const Chat = await loadNativeView(`
  export class View {}
  export const terminals = () => globalThis.fixture.terminals ?? [], agents = () => [], panes = () => [], spaces = () => [];
  export const focused = () => null, props = () => ({}), layout = () => ({}), run = () => {}, pickFiles = () => null;
  export const hc = args => globalThis.fixture.hc(args), exec = (...args) => globalThis.fixture.exec(...args);
  export const settings = () => ({}), checking = () => false, knownAgents = async () => [];
  export const window = () => ({ active: true, visible: true }), theme = () => ({}), closeOverlay = () => {};
  export const nextCommand = () => new Promise(() => {});
  export let div, svg, image, h_flex, v_flex, TextView, Textarea, Input;
  export const TextareaState = { new: () => ({ set_auto_grow() {}, on() {}, value: () => "", selected_range: () => ({ start: 0, end: 0 }) }) };
  export const InputState = { new: () => ({ on() {}, value: () => "" }) };
  export const ScrollHandle = { new: () => ({ offset: () => ({ y: 0 }), viewport_size: () => ({ height: 400 }), content_size: () => ({ height: 400 }), scroll_to_item() {} }) };
`);
const { ConversationSync } = await import("../mods/agent-chat/core/sync.js");
const { Conversation, mergeSessionMessages, visibleControlsChanged } = await import("../mods/agent-chat/core/conversation.js");
const { viewFingerprint, screenUnchanged } = await import("../mods/agent-chat/core/screen.js");

// Speaks the helper's upload protocol and answers each `run` with `respond(payload)`.
function python(respond) {
  let staged = "";
  return async (_bin, args) => {
    const at = args.indexOf("-c");
    if (args[at + 1].includes("sys.version_info")) return { code: 0, stdout: "3.15\n", stderr: "" };
    const action = args[at + 2];
    if (action === "inspect" || action === "begin") {
      staged = args[at + 5] ? JSON.parse(args[at + 5]) : "";
      return args[at + 4] === "complete" ? { code: 0, stdout: JSON.stringify({ source: staged, digest: "d", token: "t" }), stderr: "" } :
        { code: 0, stdout: JSON.stringify("t"), stderr: "" };
    }
    if (action === "append" || action === "inspect-upload") {
      if (args[at + 5]) staged += JSON.parse(args[at + 5]);
      return action === "inspect-upload" ? { code: 0, stdout: JSON.stringify({ source: staged, digest: "d" }), stderr: "" } :
        { code: 0, stdout: "", stderr: "" };
    }
    if (action === "publish" || action === "discard") return { code: 0, stdout: "", stderr: "" };
    if (action === "run") return { code: 0, stdout: JSON.stringify(await respond(JSON.parse(args[at + 5]))), stderr: "" };
    return { code: 1, stdout: "", stderr: "unexpected exec" };
  };
}

function harness(target, { visible = () => true } = {}) {
  const conv = new Conversation(target);
  const changes = [];
  const sync = new ConversationSync({ terminalRows: (...args) => globalThis.fixture.terminalRows?.(...args) ?? null,
    hc: args => globalThis.fixture.hc(args) }, {
    target: c => (c.alive ? target : null), visible,
    changed: (_c, _cx, kind) => changes.push(kind), screenObserved() {}, sessionObserved() {},
  });
  const tasks = [];
  const cx = { spawn: fn => tasks.push(fn(cx)), notify() {}, sleep: async () => {} };
  return { conv, sync, changes, tasks, cx };
}

const reply = (id, text) => ({ id, role: "assistant", blocks: [{ kind: "markdown", text }] });

test("the transcript lane long-polls with the signature of its last read and keeps the view on an idle result", async () => {
  const target = { address: "t1", app: "claude", status: "idle", processId: 42, cwd: "/repo" };
  let visible = true;
  const { conv, sync, changes, tasks, cx } = harness(target, { visible: () => visible });
  const payloads = [];
  globalThis.fixture = { exec: python(payload => {
    payloads.push(payload);
    if (payloads.length === 1) return { ok: true, sessionId: "s", sessionPath: "/s.jsonl", sessionDir: "/", rev: "r1", messages: [reply("a", "Hi")] };
    if (payloads.length === 2) return { ok: true, unchanged: true, sessionId: "s", rev: "r1", watchSig: "sig-1", watchPaths: ["/s.jsonl", "/"] };
    visible = false;
    return { ok: true, idle: true, watchSig: "sig-1", watchPaths: ["/s.jsonl", "/"] };
  }) };
  sync.requestRead(conv, cx);
  await tasks[0];
  assert.equal(payloads[0].watch, undefined);
  assert.deepEqual(payloads[1].watch, { paths: ["/s.jsonl", "/"], sig: null, timeoutMs: 0 });
  assert.deepEqual(payloads[2].watch, { paths: ["/s.jsonl", "/"], sig: "sig-1", timeoutMs: 20000 });
  assert.equal(payloads[2].prevRev, "r1");
  assert.equal(payloads[2].allowDelta, true);
  assert.deepEqual(changes, ["session"]);
  assert.deepEqual(conv.entry.messages.map(m => m.id), ["a"]);
  assert.equal(conv.lane.running, false);
});

test("a watch that returns after a newer immediate read cannot replace it", async () => {
  const target = { address: "t1", app: "claude", status: "working", processId: 42 };
  const { conv, sync, tasks, cx } = harness(target);
  conv.session = { id: "s", path: "/s.jsonl", dir: "/", rev: "r1", messages: [reply("a", "old")], raw: {}, processId: 42 };
  conv.watch = { paths: ["/s.jsonl", "/"], sig: "sig-1" };
  const watch = Promise.withResolvers();
  globalThis.fixture = { exec: python(payload => payload.watch?.timeoutMs ? watch.promise :
    { ok: true, sessionId: "s", sessionPath: "/s.jsonl", rev: "r2", messages: [reply("a", "new")] }) };
  conv.lane.started = true;
  conv.lane.running = true;
  conv.lane.watching = true;
  const waiting = sync.fetchAndApply(conv, cx, true);
  sync.readOnce(conv, cx);
  await tasks.shift();
  assert.equal(conv.entry.messages[0].blocks[0].text, "new");
  watch.resolve({ ok: true, sessionId: "s", rev: "r1", messages: [reply("a", "old")] });
  assert.equal(await waiting, "again");
  assert.equal(conv.entry.messages[0].blocks[0].text, "new");
});

test("a transcript without a watchable file is re-read on a period instead of continuously", async () => {
  let visible = true;
  const target = { address: "t1", app: "opencode", status: "idle", processId: 42 };
  const { conv, sync, tasks } = harness(target, { visible: () => visible });
  const sleeps = [], payloads = [];
  const cx = { spawn: fn => tasks.push(fn(cx)), notify() {}, sleep: async ms => { sleeps.push(ms); if (sleeps.length === 2) visible = false; } };
  globalThis.fixture = { exec: python(payload => {
    payloads.push(payload);
    return { ok: true, sessionId: "s", rev: "r" + payloads.length, messages: [] };
  }) };
  sync.requestRead(conv, cx);
  await tasks[0];
  assert.deepEqual(sleeps, [1500, 1500]);
  assert.equal(payloads.length, 2);
});

test("a delta read keeps the identity of unchanged rows", () => {
  const m0 = { id: "u-0", role: "user", text: "First" }, m1 = reply("a-1", "Reply"), m2 = reply("a-2", "Partial");
  const updated = reply("a-2", "Partial and more");
  const merged = mergeSessionMessages({ id: "s", rev: "r1", messages: [m0, m1, m2] },
    { sessionId: "s", delta: true, dropHead: 0, keepCount: 2, messages: [updated] }, "r1");
  assert.strictEqual(merged[0], m0);
  assert.strictEqual(merged[1], m1);
  assert.strictEqual(merged[2], updated);
  assert.deepEqual(mergeSessionMessages({ id: "s", rev: "r0", messages: [m0] },
    { sessionId: "s", delta: true, dropHead: 0, keepCount: 1, messages: [updated] }, "r1"), [updated]);
});

test("a streaming Pi keeps its confirmed transcript while its log does not name the session yet", async () => {
  const target = { address: "t1", app: "pi", status: "working", processId: 77 };
  const { conv, sync, changes, cx } = harness(target);
  const saved = [{ id: "u-1", role: "user", text: "Persisted prompt" }, reply("a-1", "Persisted reply")];
  conv.session = { id: "pi-1", path: "/tmp/pi-1.jsonl", dir: "/tmp", rev: "r", messages: saved, raw: {}, processId: 77 };
  conv.screen = { rawText: "thinking", parsed: parseTerminalOutput("thinking", { agentKey: "pi", status: "working" }) };
  const payloads = [];
  globalThis.fixture = { exec: python(payload => { payloads.push(payload); return { ok: false, noSession: true }; }) };
  assert.equal(await sync.fetchAndApply(conv, cx, false), "ok");
  assert.equal(payloads[0].keepPrevOnStreaming, true);
  assert.equal(conv.session.id, "pi-1");
  assert.deepEqual(changes, []);
  target.status = "idle";
  conv.screen = { rawText: "", parsed: parseTerminalOutput("", { agentKey: "pi", status: "idle" }) };
  await sync.fetchAndApply(conv, cx, false);
  assert.equal(conv.session, null);
  assert.equal(conv.entry.source, "terminal");
});

test("an idle view whose rows did not change skips the screen read, and a working agent always reads", async () => {
  const target = { address: "t1", app: "claude", status: "idle", processId: 42, rows: 2 };
  const { conv, sync, tasks, cx } = harness(target, { visible: () => false });
  conv.session = { id: "s", messages: [], raw: {}, processId: 42 };
  let rows = ["Ready", ""];
  const reads = [];
  globalThis.fixture = {
    terminalRows: (_addr, from, count) => ({ total: 2, rows: rows.slice(from, from + count).map(text => ({ cells: [{ text }], wrapped: false })) }),
    hc: async args => { reads.push(args); return { code: 0, stdout: JSON.stringify({ text: rows.join("\n") }) }; },
    exec: python(() => ({ ok: true, unchanged: true, sessionId: "s" })),
  };
  sync.pollScreen(conv, target, cx);
  await Promise.all(tasks);
  sync.pollScreen(conv, target, cx);
  assert.equal(reads.length, 1);
  rows = ["Ready", "> typed"];
  sync.pollScreen(conv, target, cx);
  await Promise.all(tasks);
  assert.equal(reads.length, 2);
  target.status = "working";
  sync.pollScreen(conv, target, cx);
  await Promise.all(tasks);
  assert.equal(reads.length, 3);
  assert.equal(screenUnchanged({ fingerprint: "a", at: 0 }, "a", 10_000), false);
  assert.equal(viewFingerprint(() => null, "t1", 2), null);
});

test("a screen read that only advances a spinner leaves a session-backed view untouched", () => {
  const screen = text => ({ rawText: text, status: "working", parsed: parseTerminalOutput(text, { agentKey: "claude", status: "working" }) });
  const before = screen("Reply\n✻ Thinking… (3s)");
  assert.equal(visibleControlsChanged(before, screen("Reply\n✻ Thinking… (3s)")), false);
  const asking = screen("Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel");
  asking.status = "blocked";
  assert.equal(visibleControlsChanged(before, asking), true);
});

test("the view polls quickly only while the agent works, waits for input or runs a command", () => {
  const view = new Chat();
  const conv = seed(view, { address: "t1", app: "claude", processId: 1 });
  assert.equal(view.pollInterval({ status: "idle" }, conv), 1500);
  assert.equal(view.pollInterval({ status: "working" }, conv), 250);
  assert.equal(view.pollInterval({ status: "blocked" }, conv), 250);
  conv.slashTrack = {};
  assert.equal(view.pollInterval({ status: "idle" }, conv), 250);
});

test("row measurements during one frame coalesce into a single notify", () => {
  const view = new Chat();
  Object.assign(view, { currentAddress: "t1", rowHeights: new Map(), lastRowCount: 2, stickToBottom: true, scrollToBottomNow() {} });
  seed(view, "t1", { messages: [] });
  let notified = 0;
  const timers = [];
  const cx = { notify() { notified++; }, timer: { after: (ms, fn) => timers.push({ ms, fn }) } };
  for (let i = 0; i < 15; i++) view.handleRowSizeChange(`m-${i}`, { height: 100 + i }, cx);
  assert.equal(notified, 0);
  assert.equal(timers.length, 1);
  timers[0].fn(cx);
  assert.equal(notified, 1);
});
