import assert from "node:assert/strict";
import test from "node:test";
import { loadNativeView, seed } from "./native-view.mjs";

const Chat = await loadNativeView(`
  export class View {}
  export function div() {
    const element = new Proxy({}, { get(target, name) {
      if (name === "when") return (ok, render) => ok ? render(element) : element;
      if (name === "on_click") return callback => { target.click = callback; return element; };
      return () => element;
    }});
    return element;
  }
  export const svg = div, image = div, v_flex = div, h_flex = div, Textarea = { new: div }, Input = { new: div }, TextView = div;
  export const InputState = { new: div }, ScrollHandle = { new: div };
  export const TextareaState = { new: () => {
    let value = "", range = { start: 0, end: 0 };
    const handlers = {};
    return { value: () => value, set_value: next => { value = next; }, selected_range: () => range,
      set_selected_range: next => { range = next; }, on: (name, fn) => { handlers[name] = fn; },
      emit: (name, cx) => handlers[name]?.({}, cx), set_auto_grow() {}, focus() {}, replace() {} };
  } };
  export const checking = () => false, props = () => globalThis.fixture?.props ?? {};
  export const terminals = () => globalThis.fixture?.terminals ?? [], agents = () => [], spaces = () => [], panes = () => [];
  export const focused = () => null, layout = () => ({}), theme = () => ({}), settings = () => ({}), pickFiles = () => null;
  export const knownAgents = async () => [], nextCommand = () => new Promise(() => {});
  export const window = () => ({ active: true, visible: true, platform: "linux" });
  export const run = (name, args) => { globalThis.fixture?.runs?.push([name, args]); return null; };
  export const openOverlay = spec => { globalThis.fixture.overlays.push(spec); return "o" + globalThis.fixture.overlays.length; };
  export const closeOverlay = id => globalThis.fixture?.closed?.push(id);
  export const hc = args => globalThis.fixture.hc(args), exec = async () => ({ code: 1, stdout: "", stderr: "no exec" });
`);
const { DrawerBar } = await import("../mods/agent-chat/ui/command-drawer.ts");

const memory = () => {
  const items = new Map();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, value),
    removeItem: (key) => items.delete(key),
  };
};

function chat(status = "idle") {
  globalThis.localStorage = memory();
  const tasks = [];
  const cx = {
    notify() {},
    bind_keys() {},
    focus_handle: () => ({ focus() {}, is_focused: () => false }),
    new: () => ({}),
    timer: { after() {} },
    spawn: (fn) => tasks.push(fn(cx)),
    sleep: async () => {},
  };
  const calls = [];
  const term = {
    address: "t1",
    rows: 30,
    turn: 3,
    created_ms: 1,
    foreground: { pid: 5, name: "claude", argv: ["claude"] },
    report: { app: "claude", state: status },
    status,
  };
  globalThis.fixture = {
    overlays: [],
    runs: [],
    closed: [],
    terminals: [term],
    hc: async (args) => {
      calls.push(args);
      return { code: 0, stdout: "" };
    },
  };
  const view = new Chat();
  view.init({}, cx);
  tasks.length = 0;
  const active = {
    address: "t1",
    app: "claude",
    status,
    rows: 30,
    processId: 5,
    turn: 3,
    createdMs: 1,
    program: { key: "claude", agent: true },
  };
  Object.assign(view, {
    currentAddress: "t1",
    bodyWidth: 720,
    resolveActiveTarget: () => ({ active, tabPanes: [] }),
    isConversationTarget: () => true,
    isChatShown: () => true,
  });
  const conv = seed(view, active, { source: "session", sessionId: "s1", messages: [], sessionMessages: [], rawText: "> " });
  return { view, cx, tasks, calls, active, conv, term };
}

test("a slash typed into an empty composer opens the harness's own editor at the chat's width and leaves no draft", () => {
  const { view, cx } = chat();
  view.composer.set_value("/");
  view.composer.emit("change", cx);
  const [drawer] = fixture.overlays;
  assert.equal(drawer.kind, "dialog");
  assert.equal(drawer.width, 720);
  assert.deepEqual(
    drawer.layout.children.map((node) => node.content.terminal ?? node.content.props.part),
    ["drawer", "t1"],
  );
  assert.equal(drawer.layout.children[0].content.props.typed, "/");
  assert.equal(view.composer.value(), "");

  // A slash inside a draft, or a key the drawer cannot type, stays ordinary text.
  view.composer.set_value("note");
  view.composer.emit("change", cx);
  view.composer.set_value("/note");
  view.composer.emit("change", cx);
  view.composer.set_value("");
  view.composer.emit("change", cx);
  view.composer.set_value("/Model");
  view.composer.emit("change", cx);
  assert.equal(fixture.overlays.length, 1);
  assert.equal(view.composer.value(), "/Model");
});

test("a sent slash command reaches the harness as typed text, without a chat bubble, and shows its editor", async () => {
  const { view, cx, tasks, calls, active, conv } = chat();
  view.composer.set_value("/model gpt-6.2");
  view.messageTarget = view.actionSnapshot(active);
  view.sendMessage(cx);
  await Promise.all(tasks);
  assert.deepEqual(
    calls.filter((args) => args[0] === "send"),
    [["send", "--if", "idle", "--", "t1", "/model gpt-6.2"]],
  );
  assert.ok(!calls.some((args) => args[0] === "get"), "the process is verified in-process");
  assert.deepEqual(conv.receipts, []);
  assert.equal(fixture.overlays.length, 1);
  assert.equal(fixture.overlays[0].layout.children[0].content.props.typed, "");
  assert.equal(view.composer.value(), "");
});

test("a reset command clears the conversation instead of opening the editor", async () => {
  const { view, cx, tasks, active, conv } = chat();
  const epoch = conv.epoch;
  view.composer.set_value("/clear");
  view.messageTarget = view.actionSnapshot(active);
  view.sendMessage(cx);
  await Promise.all(tasks);
  assert.equal(conv.epoch, epoch + 1);
  assert.deepEqual([...conv.reset.clearedSessions], ["s1"]);
  assert.equal(fixture.overlays.length, 0);
});

test("a message sent while the agent works goes straight to the harness", async () => {
  const { view, cx, tasks, calls, active } = chat("working");
  view.composer.set_value("also check the tests");
  view.messageTarget = view.actionSnapshot(active);
  view.sendMessage(cx);
  await Promise.all(tasks);
  assert.deepEqual(
    calls.filter((args) => args[0] === "send"),
    [["send", "--", "t1", "also check the tests"]],
  );
  assert.equal(view.composer.value(), "");
});

test("the drawer types what the composer received through herdr-core and closes once the command starts a turn or the process changes", () => {
  const { term, calls } = chat();
  const timers = [];
  const cx = { timer: { after: (_ms, fn) => timers.push(fn) }, spawn: (fn) => fn(cx) };
  new DrawerBar({ terminal: "t1", overlay: "o7", typed: "/m" }, cx);
  assert.deepEqual(calls, [["keys", "t1", "/", "m"]]);
  assert.deepEqual(fixture.runs, []);
  timers.shift()(cx);
  assert.deepEqual(fixture.closed, []);
  term.status = "working";
  timers.shift()(cx);
  assert.deepEqual(fixture.closed, ["o7"]);
  assert.deepEqual(fixture.runs.at(-1), ["agent-chat.focus", {}]);

  term.status = "idle";
  new DrawerBar({ terminal: "t1", overlay: "o8" }, cx);
  assert.equal(calls.length, 1);
  term.foreground = { ...term.foreground, pid: 6 };
  timers.shift()(cx);
  assert.deepEqual(fixture.closed, ["o7", "o8"]);
});

test("rendering a status change reads the attached view on the next tick, never inside render", () => {
  const { view, active, conv } = chat();
  const ticks = [];
  let rendering = false,
    notified = 0;
  const cx = {
    notify() {
      assert.ok(!rendering, "notify during render");
      notified++;
    },
    spawn() {},
    bind_keys() {},
    timer: { after: (_ms, fn) => ticks.push(fn) },
    focus_handle: () => ({ focus() {}, is_focused: () => false }),
    new: () => ({}),
  };
  fixture.terminalRows = () => ({ total: 1, rows: [{ cells: [{ text: "Fresh screen line" }], wrapped: false }] });
  active.seq = 2;
  rendering = true;
  view.render(cx);
  rendering = false;
  assert.doesNotMatch(conv.screen?.rawText ?? "", /Fresh screen line/);
  for (const tick of ticks.splice(0)) tick(cx);
  assert.match(conv.screen.rawText, /Fresh screen line/);
  assert.ok(notified > 0);
});

test("a transcript restored at startup starts its reader after the first render, never from inside it", () => {
  const { view, conv } = chat();
  const ticks = [],
    spawned = [];
  let rendering = false;
  const cx = {
    notify() {
      assert.ok(!rendering, "notify during render");
    },
    bind_keys() {},
    spawn: (fn) => {
      assert.ok(!rendering, "spawn during render");
      spawned.push(fn);
    },
    timer: { after: (_ms, fn) => ticks.push(fn) },
    focus_handle: () => ({ focus() {}, is_focused: () => false }),
    new: () => ({}),
  };
  fixture.terminalRows = () => ({ total: 1, rows: [{ cells: [{ text: "> " }], wrapped: false }] });
  conv.session = { id: "s1", messages: [], restored: true };
  view.paused = true;
  rendering = true;
  view.render(cx);
  rendering = false;
  assert.equal(spawned.length, 0);
  for (const tick of ticks.splice(0)) tick(cx);
  assert.equal(conv.lane.running, true);
  assert.ok(spawned.length > 0);
});
