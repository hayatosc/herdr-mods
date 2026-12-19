import { required } from "./required.ts";
import { messageFixture, nextFrame } from "./message-fixture.ts";
import type { Task, Tick } from "./native-types.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { loadNativeView, seed } from "./native-view.ts";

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
  ${messageFixture}
  export const hc = args => args[0]==="server"?serverInfo:globalThis.fixture.hc(args);
  export const exec = async (bin, args, options) => {
    const target = globalThis.fixture;
    let command;
    const pending = messageResult(bin,args,options?.timeout,recipient => {
      if (recipient.command === "edit") command = args.at(-1);
      return target?.beforeSend?.(recipient);
    });
    if (!pending) return target?.exec?.(args) ?? { code: 1, stdout: "", stderr: "no exec" };
    const result = await pending;
    if (result.code === 0 && command) target.command = command;
    return result;
  };
`);
type Fixture = {
  overlays: {
    kind: string;
    width: number;
    layout: { children: { content: { terminal?: string; props: { part: string; typed: string; terminal: string } } }[] };
  }[];
  closed: string[];
  runs: unknown[];
  command?: string;
  terminals: object[];
  hc: (args: string[]) => unknown;
  terminalRows?: () => unknown;
};
declare const fixture: Fixture;

const { DrawerBar }: { DrawerBar: new (props: object, cx: object) => { close: () => void } } = await import(
  new URL("../mods/agent-chat/ui/command-drawer.ts", import.meta.url).href
);

const memory = () => {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  };
};

function chat(status = "idle") {
  Reflect.set(globalThis, "localStorage", memory());
  const tasks: Promise<void>[] = [];
  const cx = {
    notify() {},
    bind_keys() {},
    focus_handle: () => ({ focus() {}, is_focused: () => false }),
    new: () => ({}),
    timer: { after() {} },
    spawn: (fn: Task) => tasks.push(fn(cx)),
    sleep: nextFrame,
  };
  const calls: string[][] = [];
  const term = {
    address: "t1",
    rows: 30,
    turn: 3,
    created_ms: 1,
    foreground: { pid: 5, name: "claude", argv: ["claude"] },
    report: { app: "claude", state: status },
    status,
  };
  const fixture: Fixture = {
    overlays: [],
    runs: [],
    closed: [],
    terminals: [term],
    hc: async (args: string[]) => {
      calls.push(args);
      if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ ...term, status: term.report }) };
      if (args[0] === "read") {
        const name = fixture.command;
        const menu = name ? "  ❯ " + name + "   Command details\n" : "";
        return { code: 0, stdout: JSON.stringify({ text: menu + "────────────\n❯ " + (name ?? "") + "\n────────────\n? for shortcuts" }) };
      }
      if (args[0] === "keys" && args.at(-1) === "enter") delete fixture.command;
      return { code: 0, stdout: "" };
    },
  };
  Object.assign(globalThis, { fixture });
  const view = new Chat();
  view.init({}, cx);
  tasks.length = 0;
  const active = {
    seq: 0,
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

await test("a slash typed into an empty composer opens the harness's own editor at the chat's width and leaves no draft", () => {
  const { view, cx } = chat();
  view.composer.set_value("/");
  view.composer.emit("change", cx);
  const [drawer] = fixture.overlays;
  assert.equal(required(drawer).kind, "dialog");
  assert.equal(required(drawer).width, 720);
  assert.deepEqual(
    required(drawer).layout.children.map((node) => node.content.terminal ?? node.content.props.part),
    ["drawer", "t1"],
  );
  assert.equal(required(required(drawer).layout.children[0]).content.props.typed, "/");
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

await test("a sent slash command reaches the harness as typed text, without a chat bubble, and shows its editor", async () => {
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
  assert.equal(required(required(fixture.overlays[0]).layout.children[0]).content.props.typed, "");
  assert.equal(view.composer.value(), "");
});

await test("a reset command clears the conversation instead of opening the editor", async () => {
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

await test("a message sent while the agent works goes straight to the harness", async () => {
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

await test("the drawer types what the composer received through herdr-core and closes once the command starts a turn or the process changes", () => {
  const { term, calls } = chat();
  const timers: Tick[] = [];
  const cx = { timer: { after: (_ms: number, fn: Tick) => timers.push(fn) }, spawn: (fn: Task) => fn(cx) };
  new DrawerBar({ terminal: "t1", overlay: "o7", typed: "/m" }, cx);
  assert.deepEqual(calls, [["keys", "t1", "/", "m"]]);
  assert.deepEqual(fixture.runs, []);
  required(timers.shift())(cx);
  assert.deepEqual(fixture.closed, []);
  term.status = "working";
  required(timers.shift())(cx);
  assert.deepEqual(fixture.closed, ["o7"]);
  assert.deepEqual(fixture.runs.at(-1), ["agent-chat.focus", {}]);

  term.status = "idle";
  new DrawerBar({ terminal: "t1", overlay: "o8" }, cx);
  assert.equal(calls.length, 1);
  term.foreground = { ...term.foreground, pid: 6 };
  required(timers.shift())(cx);
  assert.deepEqual(fixture.closed, ["o7", "o8"]);
});

await test("rendering a status change reads the attached view on the next tick, never inside render", () => {
  const { view, active, conv } = chat();
  const ticks: Tick[] = [];
  let rendering = false,
    notified = 0;
  const cx = {
    notify() {
      assert.ok(!rendering, "notify during render");
      notified++;
    },
    spawn() {},
    bind_keys() {},
    timer: { after: (_ms: number, fn: Tick) => ticks.push(fn) },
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

await test("a transcript restored at startup starts its reader after the first render, never from inside it", () => {
  const { view, conv } = chat();
  const ticks: Tick[] = [],
    spawned: Task[] = [];
  let rendering = false;
  const cx = {
    notify() {
      assert.ok(!rendering, "notify during render");
    },
    bind_keys() {},
    spawn: (fn: Task) => {
      assert.ok(!rendering, "spawn during render");
      spawned.push(fn);
    },
    timer: { after: (_ms: number, fn: Tick) => ticks.push(fn) },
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
