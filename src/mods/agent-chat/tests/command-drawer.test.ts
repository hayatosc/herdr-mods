import { required } from "./required.ts";
import { messageFixture, nextFrame } from "./message-fixture.ts";
import type { Task, Tick } from "./native-types.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { loadNativeView, seed } from "./native-view.ts";
import { ComposerState } from "../mods/agent-chat/chat/composer-state.ts";
import { resetsConversation, submittedCommand } from "../mods/agent-chat/chat/slash.ts";

const Chat = await loadNativeView(`
  export class View {}
  export function div() {
    const element = new Proxy({}, { get(target, name) {
      if (name === "when") return (ok, render) => ok ? render(element) : element;
      if (name === "id") return id => { target.id = id; return element; };
      if (name === "on_key_down") return callback => {
        if (target.id === "agent-chat-root") globalThis.fixture.keyDown = callback;
        return element;
      };
      if (name === "on_key_up") return callback => {
        if (target.id?.startsWith("chat-editor-")) globalThis.fixture.keyUp = callback;
        return element;
      };
      if (name === "on_mouse_up") return (button, callback) => {
        if (button === "left" && target.id?.startsWith("chat-editor-")) globalThis.fixture.mouseUp = callback;
        return element;
      };
      if (name === "on_click") return callback => { target.click = callback; return element; };
      if (name === "on_mouse_down_out") return callback => {
        if (target.id === "agent-chat-drawer-bar") globalThis.fixture.outside = callback;
        return element;
      };
      return () => element;
    }});
    return element;
  }
  export const svg = div, image = div, v_flex = div, h_flex = div, Textarea = { new: div }, Input = { new: div }, TextView = { markdown: div };
  export const InputState = { new: div }, ScrollHandle = { new: div };
  export const TextareaState = { new: () => {
    let value = "", range = { start: 0, end: 0 };
    const handlers = {};
    const select = pos => { range = { start: pos, end: pos }; };
    return { value: () => value, set_value: next => { value = next; select(value.length); }, selected_range: () => range,
      set_selected_range: next => { range = next; }, on: (name, fn) => { handlers[name] = fn; },
      emit: (name, cx) => handlers[name]?.({}, cx), set_auto_grow() {}, focus() {},
      replace(text) { value = value.slice(0,range.start) + text + value.slice(range.end); select(range.start + text.length); } };
  } };
  export const checking = () => false, props = () => globalThis.fixture?.props ?? {};
  export const terminals = () => globalThis.fixture?.terminals ?? [], agents = () => [], spaces = () => [], panes = () => [];
  export const focused = () => globalThis.fixture?.focus ?? null, layout = () => ({}), theme = () => ({}), settings = () => ({}), pickFiles = () => null;
  export const knownAgents = async () => [], nextCommand = () => new Promise(() => {});
  export const window = () => ({ active: true, visible: true, platform: "linux" });
  export const run = (name, args) => {
    const start = "agent-chat.command-ready-";
    if (name.startsWith(start)) globalThis.fixture?.mount(name.slice(start.length));
    else if (name === "terminal.send_key") globalThis.fixture?.typed.push([args.terminal, args.keys]);
    else globalThis.fixture?.runs?.push([name, args]);
    return null;
  };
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
  outside?: (event: object, cx: object) => void;
  keyDown?: (event: { key_char?: string; keystroke: string }, cx: object) => void;
  keyUp?: (event: { key: string; keystroke: string }, cx: object) => void;
  mouseUp?: (event: object, cx: object) => void;
  focus?: { pane: string | null; terminal: string | null; shown?: string; agent?: string | null };
  props?: object;
  overlays: {
    kind: string;
    width: number;
    height: number;
    layout: {
      children: {
        content: {
          terminal?: string;
          tab?: string;
          agent?: string;
          props: { part: string; typed: string; terminal: string; origin?: { pane: string; agent: boolean; height: number } | null };
        };
      }[];
    };
  }[];
  closed: string[];
  mount: (overlay: string) => void;
  runs: unknown[];
  typed: string[][];
  terminals: object[];
  hc: (args: string[]) => unknown;
  command?: string;
  beforeSend?: (recipient: { state: string; turn: number }) => unknown;
  exec?: (args: string[]) => unknown;
  writeTextFile?: (path: string, text: string, expected: string | null) => unknown;
  terminalRows?: () => unknown;
};
declare const fixture: Fixture;

const {
  DrawerBar,
}: {
  DrawerBar: {
    new (props: object, cx: object): { inputFailed: boolean; close: () => void; dispose: () => void };
    enter(overlay: string, cx: object): void;
  };
} = await import(new URL("../mods/agent-chat/ui/command-drawer.ts", import.meta.url).href);

const memory = () => {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  };
};

function chat(status = "idle", app = "claude") {
  const disk = memory();
  Reflect.set(globalThis, "localStorage", disk);
  const tasks: Promise<void>[] = [];
  const timers: Tick[] = [];
  const cx = {
    notify() {},
    bind_keys() {},
    focus_handle: () => ({ focus() {}, is_focused: () => false }),
    new: () => ({}),
    timer: {
      after(_ms: number, fn: Tick) {
        timers.push(fn);
      },
    },
    spawn: (fn: Task) => tasks.push(fn(cx)),
    sleep: nextFrame,
  };
  const calls: string[][] = [];
  const term = {
    address: "t1",
    rows: 30,
    turn: 3,
    created_ms: 1,
    foreground: { pid: 5, name: app, argv: [app] },
    report: { app, state: status },
    status,
  };
  const fixture: Fixture = {
    overlays: [],
    mount: (overlay) => DrawerBar.enter(overlay, cx),
    runs: [],
    typed: [],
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
  view.draftStore = new ComposerState(disk);
  tasks.length = 0;
  timers.length = 0;
  view.composer.emit("focus", cx);
  const active = {
    seq: 0,
    address: "t1",
    app,
    status,
    rows: 30,
    processId: 5,
    turn: 3,
    createdMs: 1,
    program: { key: app, agent: true },
  };
  Object.assign(view, {
    currentAddress: "t1",
    bodyWidth: 720,
    resolveActiveTarget: () => ({ active, tabPanes: [] }),
    isChatShown: () => true,
  });
  const conv = seed(view, active, { source: "session", sessionId: "s1", messages: [], sessionMessages: [], rawText: "> " });
  const commands = async () => {
    for (const event of fixture.runs.splice(0))
      if (Array.isArray(event)) view.handleCommand(String(event[0]).slice("agent-chat.".length), cx);
    await Promise.all(tasks);
  };
  return { view, cx, tasks, calls, active, conv, term, disk, commands, flush: () => timers.splice(0).forEach((fn) => fn(cx)) };
}

await test("closing chat before the save timer fires preserves the prefetched transcript that was just shown", () => {
  const { view, cx, disk } = chat();
  const target = { address: "t2", app: "pi", processId: 9 };
  const conv = seed(view, target);
  conv.session = { id: "branch", raw: {}, messages: [{ id: "q", role: "user", text: "recent" }] };
  view.switchTarget("t2", cx);
  view.close();
  const next = new Chat();
  next.init({}, cx);
  assert.equal(next.store.sync(target).conv.session?.id, "branch");
  assert.ok(disk.getItem("agent-chat.transcript.v1.index"));
  assert.equal(next.store.sync({ ...target, processId: 42 }).conv.session, null);
  next.close();
});

function mountDrawer(props: object, cx: ReturnType<typeof chat>["cx"]) {
  fixture.props = { ...props, overlay: "o1" };
  const drawer = new Chat();
  try {
    drawer.init(fixture.props, cx);
    return drawer;
  } finally {
    delete fixture.props;
  }
}

function attachEditor(value = "", choice = "") {
  const lines = [...(choice ? ["  ❯ " + choice + "    Local test"] : []), "────────────", "❯ " + value, "────────────", "? for shortcuts"];
  fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
}

await test("the command dialog isolates the active agent and closes when its pane or agent changes", async () => {
  for (const mode of ["same", "matching agent", "different agent", "different pane", "shown", "no pane", "modal"]) {
    const { view, cx, tasks, flush } = chat();
    attachEditor();
    fixture.focus = {
      pane: mode === "no pane" ? null : "p1",
      terminal: mode === "different pane" ? "t2" : "t1",
      agent: mode === "matching agent" ? "t1" : mode === "different agent" ? "t2" : null,
      ...(mode === "shown" ? { shown: "t1" } : {}),
    };
    if (mode === "modal") fixture.props = { overlay: "chat" };
    view.handleCommand("slash", cx);
    await Promise.all(tasks);
    const overlay = required(fixture.overlays[0]);
    const content = required(overlay.layout.children[1]).content;
    const agent = mode === "matching agent";
    const follows = agent || mode === "same" || mode === "different agent";
    assert.equal(overlay.kind, follows ? "window" : "dialog", mode);
    assert.deepEqual(fixture.runs, follows ? [["pane.focus", { pane: "p1" }]] : [], mode);
    assert.deepEqual(content, agent ? { agent: "focused" } : follows ? { tab: "active" } : { terminal: "t1" }, mode);
    const props = required(overlay.layout.children[0]).content.props;
    assert.equal(Object.hasOwn(props, "pane"), false);
    assert.deepEqual(props.origin, follows ? { pane: "p1", agent, height: overlay.height } : null);
    const bar = mountDrawer(props, cx);
    flush();
    assert.deepEqual(fixture.closed, []);
    fixture.focus = agent
      ? { pane: "p1", terminal: "t1", agent: "t2" }
      : { pane: "p2", terminal: mode === "different agent" ? null : "t2" };
    flush();
    assert.deepEqual(fixture.closed, follows ? ["o1"] : [], mode);
    assert.equal(
      fixture.runs.some((call) => Array.isArray(call) && call[0] === "agent-chat.focus"),
      mode === "same",
      mode,
    );
    bar.close();
  }
});

await test("resuming with the button gives the existing terminal the keyboard without editing its input", () => {
  const { view, active } = chat();
  fixture.focus = { pane: "p1", terminal: active.address, agent: active.address };
  attachEditor("/mod");
  view.openCommands(active);
  const drawer = required(fixture.overlays[0]);
  assert.equal(drawer.kind, "window");
  assert.deepEqual(drawer.layout.children[1]?.content, { agent: "focused" });
  assert.deepEqual(fixture.runs, [["pane.focus", { pane: "p1" }]]);
  assert.deepEqual(fixture.typed, []);
});

await test("a press in the terminal stays in the command menu and a press outside returns to chat", async () => {
  const { view, cx, tasks } = chat("idle", "codex");
  fixture.focus = { pane: "p1", terminal: "t1", agent: "t1" };
  view.bodyHeight = 550;
  const lines = ["› Ask Codex to do anything", "", "  gpt-5.4 default · /repo"];
  fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
  view.handleCommand("slash", cx);
  await Promise.all(tasks);
  const props = required(fixture.overlays[0]?.layout.children[0]?.content.props);
  const drawer = mountDrawer(props, cx);
  drawer.render(cx);
  let consumed = 0;
  const press = (x: number, y: number) =>
    required(fixture.outside)({ local_position: { x, y }, bounds: { width: 718 } }, { stop_propagation: () => consumed++ });
  press(1, 45);
  press(698, 540);
  assert.deepEqual(fixture.closed, []);
  assert.equal(consumed, 0);
  press(500, 555);
  assert.equal(consumed, 1);
  assert.deepEqual(fixture.closed, ["o1"]);
  drawer.close();
});

await test("reactivating Herdr with the menu open keeps the keyboard out of the chat behind it", async () => {
  const { view, cx, tasks, active, flush } = chat();
  fixture.props = { stack: "main-stack" };
  fixture.focus = { pane: "p1", terminal: active.address, agent: active.address };
  attachEditor();
  view.handleCommand("slash", cx);
  await Promise.all(tasks);
  const drawer = mountDrawer(required(fixture.overlays[0]?.layout.children[0]?.content.props), cx);
  fixture.props = { stack: "main-stack" };
  view.composer.emit("blur", cx);
  let focused = 0;
  Object.assign(view.composer, { focus: () => focused++ });
  view.syncControlFocus(active, false, cx);
  view.syncControlFocus(active, true, cx);
  flush();
  assert.equal(focused, 0);
  view.focusEditor();
  assert.equal(focused, 0);
  drawer.close();
  view.handleCommand("focus", cx);
  assert.equal(focused, 1);
});

await test("the active terminal menu replaces its chat controls until the drawer closes", () => {
  const { view, cx, active, conv, term } = chat();
  const text = "────────────\n❯ /mod\n────────────\n? for shortcuts";
  conv.viewTrust.checkedAt = Date.now();
  view.sync.applyScreen(conv, active, { text }, null, cx);
  const controls = new Set<string>();
  const render = () => {
    controls.clear();
    view.renderComposer({}, active, view.entryOf(active.address), cx);
    return ["pk-esc", "model-sign-in-terminal"].filter((id) => controls.has(id));
  };
  Object.assign(globalThis, { testNativeButtons: controls });
  try {
    const actions = ["pk-esc", "model-sign-in-terminal"];
    assert.deepEqual(render(), actions);
    fixture.terminals.push({ ...term, address: "t2" });
    view.openCommands(active);
    const props = required(fixture.overlays[0]?.layout.children[0]?.content.props);
    for (const terminal of ["t2", active.address]) {
      const drawer = mountDrawer({ ...props, terminal }, cx);
      try {
        assert.deepEqual(render(), terminal === active.address ? [] : actions);
        assert.equal(view.waitingForChoice(active), true);
      } finally {
        drawer.close();
      }
      assert.deepEqual(render(), actions);
    }
  } finally {
    Reflect.deleteProperty(globalThis, "testNativeButtons");
  }
});

await test("a replacement process cannot receive a slash while the dialog opens", async () => {
  const { view, cx, term, tasks, calls, flush } = chat();
  view.handleCommand("slash", cx);
  await Promise.all(tasks);
  const props = required(fixture.overlays[0]?.layout.children[0]?.content.props);
  term.foreground.pid++;
  const drawer = mountDrawer(props, cx);
  await Promise.all(tasks);
  flush();
  assert.deepEqual(calls, []);
  assert.deepEqual(fixture.closed, ["o1"]);
  drawer.close();
});

await test("typing a slash in an empty composer automatically opens the live menu with the complete prefix", async () => {
  for (const name of ["/", "/model", "/Review:qa_call", "/?"]) {
    const { view, cx, tasks } = chat();
    attachEditor();
    for (const ch of name) {
      view.composer.set_value(view.composer.value() + ch);
      view.composer.emit("change", cx);
    }
    assert.equal(fixture.overlays.length, 0);
    await Promise.all(tasks);
    assert.equal(fixture.overlays.length, 1, name);
    assert.equal(fixture.overlays[0]?.layout.children[0]?.content.props.typed, name);
    assert.deepEqual(
      fixture.typed,
      [...name].map((key) => ["t1", key]),
    );
    view.composer.emit("blur", cx);
    view.handleCommand("command-entered-o1", cx);
    assert.equal(view.composer.value(), "");
  }
});

await test("a typed slash replaces a selected draft, but deleting text down to a slash does not open commands", async () => {
  for (const [value, start, end, key] of [
    ["draft", 0, 5, "/"],
    ["下書き 📁", 0, 6, "/"],
    ["/model", 0, 6, "/"],
    ["/tmp", 1, 4, "backspace"],
    ["memo/", 0, 4, "delete"],
  ] as const) {
    const { view, cx, tasks } = chat();
    attachEditor();
    view.render(cx);
    view.composer.set_value(value);
    view.composer.emit("change", cx);
    view.composer.set_selected_range({ start, end });
    const typed = key === "/";
    required(fixture.keyDown)(typed ? { keystroke: key, key_char: key } : { keystroke: key }, cx);
    view.composer.set_value(value.slice(0, start) + (typed ? key : "") + value.slice(end));
    assert.equal(view.composer.value(), "/");
    view.composer.emit("change", cx);
    await Promise.all(tasks);
    assert.equal(fixture.overlays.length, typed ? 1 : 0, value);
    assert.deepEqual(fixture.typed, typed ? [["t1", "/"]] : [], value);
  }
});

await test("a slash delivered as text can replace a selection without a preceding slash key event", async () => {
  for (const from of ["ctrl-a", "cmd-a", "mouse", "shortened"]) {
    const { view, cx, tasks } = chat();
    attachEditor();
    view.render(cx);
    const value = "/下書き 📁";
    view.composer.set_value(value);
    view.composer.emit("change", cx);
    view.composer.set_selected_range({ start: 0, end: value.length });
    if (from === "mouse") required(fixture.mouseUp)({}, cx);
    else required(fixture.keyUp)({ key: "a", keystroke: from === "cmd-a" ? from : "ctrl-a" }, cx);
    if (from === "shortened") {
      view.composer.set_selected_range({ start: 1, end: value.length });
      required(fixture.mouseUp)({}, cx);
    }
    view.composer.set_value("/");
    view.composer.emit("change", cx);
    await Promise.all(tasks);
    assert.equal(fixture.overlays.length, from === "shortened" ? 0 : 1, from);
    assert.deepEqual(fixture.typed, from === "shortened" ? [] : [["t1", "/"]], from);
  }
});

await test("a new slash waits for cleanup of the previous menu, including edits and cancellation while closing", async () => {
  for (const change of ["slash", "prefix", "escape", "owner", "occupied", "failed"]) {
    const { view, cx, tasks, active, conv } = chat();
    attachEditor();
    view.handleCommand("slash", cx);
    await Promise.all(tasks);
    const gate = Promise.withResolvers<void>();
    const hc = fixture.hc;
    let reads = 0;
    fixture.command = "/";
    attachEditor("/");
    conv.viewTrust.checkedAt = Date.now();
    view.sync.applyScreen(conv, active, { text: "────────────\n❯ /\n────────────\n? for shortcuts" }, null, cx);
    assert.equal(view.waitingForChoice(active), true);
    fixture.hc = async (args) => {
      if (args[0] === "read") {
        if (!reads++) {
          await gate.promise;
          if (change === "failed") {
            attachEditor();
            return { code: 1, stdout: "", stderr: "read failed" };
          }
        } else {
          delete fixture.command;
          attachEditor();
        }
      }
      return hc(args);
    };
    view.handleCommand("command-closed-o1", cx);
    view.composer.set_value("/");
    view.composer.emit("change", cx);
    if (change === "prefix") {
      view.composer.set_value("/mod");
      view.composer.emit("change", cx);
    }
    await nextFrame();
    await nextFrame();
    assert.equal(fixture.overlays.length, 1);
    if (change === "escape") view.handleMenuAction("dismiss", active, cx);
    if (change === "owner") conv.epoch++;
    if (change === "occupied") attachEditor("/other");
    gate.resolve();
    await Promise.all(tasks);
    const expected = change === "slash" ? "/" : change === "prefix" ? "/mod" : "";
    assert.equal(fixture.overlays.length, expected ? 2 : 1, change);
    const cleared = change === "occupied" || change === "failed" ? [] : ["end", "ctrl-u"];
    assert.deepEqual(
      fixture.typed.map(([, key]) => key),
      ["/", ...cleared, ...expected],
      change,
    );
  }
});

await test("a lone slash resumes an unfinished terminal command without writing or taking ownership of it", async () => {
  for (const scenario of ["prefix", "slash", "text", "escape", "edited", "changed", "cleared", "blocked", "approval", "detached", "turn"]) {
    const { view, cx, active, conv, term, tasks, calls } = chat();
    const input = scenario === "text" ? "other text" : scenario === "slash" ? "/" : "/mod";
    const text = "────────────\n❯ " + input + "\n────────────\n? for shortcuts";
    conv.viewTrust.checkedAt = Date.now();
    view.sync.applyScreen(conv, active, { text }, null, cx);
    assert.equal(view.waitingForChoice(active), true, scenario);
    if (scenario !== "detached") attachEditor(input);
    if (scenario === "blocked") active.status = term.status = term.report.state = "blocked";
    view.composer.set_value("/");
    view.composer.emit("change", cx);
    if (scenario === "turn") term.turn++;
    if (scenario === "approval") view.entryOf(active.address).termParsed.meta.approvalKind = "confirm";
    if (scenario === "changed") attachEditor("/other");
    if (scenario === "cleared") attachEditor();
    if (scenario === "escape") assert.equal(view.handleMenuAction("dismiss", active, cx), true);
    if (scenario === "edited") {
      view.composer.set_value("/help");
      view.composer.emit("change", cx);
    }
    await Promise.all(tasks);
    const resumed = scenario === "prefix" || scenario === "slash";
    assert.equal(fixture.overlays.length, resumed ? 1 : 0, scenario);
    if (resumed) {
      assert.equal(fixture.overlays[0]?.layout.children[0]?.content.props.typed, "");
      view.handleCommand("command-closed-o1", cx);
      await Promise.all(tasks);
    }
    assert.equal(view.composer.value(), resumed ? "" : scenario === "edited" ? "/help" : "/", scenario);
    assert.deepEqual(fixture.typed, [], scenario);
    assert.deepEqual(calls, [], scenario);
  }
});

await test("keys still reaching Chat before the terminal takes focus follow the slash once, in order", async () => {
  for (const order of ["mounted", "blur", "changed owner", "changed turn", "other input"]) {
    const { view, cx, tasks, conv, term } = chat();
    attachEditor();
    view.composer.set_value("/");
    view.composer.emit("change", cx);
    await Promise.all(tasks);
    assert.equal(fixture.overlays.length, 1);
    if (order === "mounted") view.handleCommand("command-entered-o1", cx);
    assert.equal(view.composer.value(), "/");
    if (order === "changed owner") conv.epoch++;
    if (order === "changed turn") term.turn++;
    const extra = order === "other input" ? ["my text"] : ["/mo", "/model"];
    for (const value of extra) {
      view.composer.set_value(value);
      view.composer.emit("change", cx);
    }
    view.composer.emit("blur", cx);
    view.handleCommand("command-entered-o1", cx);
    const transferred = order === "mounted" || order === "blur";
    assert.equal(view.composer.value(), transferred ? "" : extra.at(-1), order);
    const keys = transferred ? [..."/model"] : ["/"];
    if (order === "other input") keys.push("backspace");
    assert.deepEqual(
      fixture.typed.map(([, key]) => key),
      keys,
      order,
    );
    assert.deepEqual(fixture.closed, order === "other input" ? ["o1"] : [], order);
    assert.equal(fixture.overlays.length, 1, order);
  }
});

await test("Escape in the focused composer cancels an opening drawer and retains the draft", async () => {
  for (const phase of ["opening", "mounted", "owner", "turn", "blocked", "process", "edited", "blur"]) {
    const { view, active, cx, conv, term, tasks, calls } = chat();
    attachEditor();
    for (const ch of "/mod") {
      view.composer.set_value(view.composer.value() + ch);
      view.composer.emit("change", cx);
    }
    await Promise.all(tasks);
    const props = required(fixture.overlays[0]?.layout.children[0]?.content.props);
    const bar = phase === "mounted" ? mountDrawer(props, cx) : null;
    if (phase === "owner") conv.epoch++;
    if (phase === "turn") term.turn++;
    if (phase === "process") term.foreground.pid++;
    if (phase === "blocked") term.report.state = active.status = "blocked";
    if (phase === "edited") view.composer.set_value("/help");
    if (phase === "blur") view.composer.emit("blur", cx);
    view.handleMenuAction("dismiss", active, cx, true);
    const cancel = phase === "opening" || phase === "mounted";
    assert.deepEqual(fixture.closed, cancel ? ["o1"] : [], phase);
    const typed = [..."/mod"];
    if (cancel) typed.push(...Array(4).fill("backspace"));
    assert.deepEqual(
      fixture.typed.map(([, key]) => key),
      typed,
      phase,
    );
    if (cancel) {
      view.composer.emit("blur", cx);
      view.handleCommand("command-entered-o1", cx);
      assert.equal(view.composer.value(), "/mod");
    }
    assert.equal(calls.length, 0, phase);
    bar?.close();
  }
});

await test("the last edit before focus moves extends, shortens or withdraws the transferred command", async () => {
  for (const [prefix, next, moved] of [
    ["/", "/review file.ts", true],
    ["/review", "/review ", true],
    ["/review", "/review src/index.ts", true],
    ["/", "/usr/local", false],
    ["/", "/review\n/clear", false],
    ["/review", "/review 日本語", false],
    ["/review", "/rev", true],
    ["/review", "/help", false],
    ["/", "", false],
    ["/model", "", false],
  ] as const) {
    const { view, cx, tasks } = chat();
    attachEditor();
    for (const key of prefix) {
      view.composer.set_value(view.composer.value() + key);
      view.composer.emit("change", cx);
    }
    await Promise.all(tasks);
    assert.equal(fixture.overlays.length, 1);
    view.composer.set_value(next);
    view.composer.emit("change", cx);
    view.composer.emit("blur", cx);
    const keys = [...prefix];
    if (moved && next.startsWith(prefix)) keys.push(...next.slice(prefix.length));
    else keys.push(...Array(prefix.length - (moved ? next.length : 0)).fill("backspace"));
    assert.deepEqual(
      fixture.typed.map(([, key]) => key),
      keys.map((key) => (key === " " ? "space" : key)),
      next,
    );
    assert.deepEqual(fixture.closed, moved ? [] : ["o1"], next);
    assert.equal(view.composer.value(), moved ? "" : next, next);
  }
});

await test("backspacing and correcting a name uses the same terminal only until focus or ownership changes", async () => {
  for (const phase of ["editing", "turned", "blocked", "replaced", "blur"]) {
    const { view, cx, tasks, term, active, calls } = chat();
    attachEditor();
    const change = (value: string) => {
      view.composer.set_value(value);
      view.composer.emit("change", cx);
    };
    change("/");
    change("/modx");
    await Promise.all(tasks);
    if (phase === "turned") term.turn++;
    if (phase === "replaced") term.foreground.pid++;
    if (phase === "blocked") term.report.state = active.status = "blocked";
    if (phase === "blur") view.composer.emit("blur", cx);
    change("/mod");
    change("/model");
    view.composer.emit("blur", cx);
    const keys = [..."/modx"];
    if (phase === "editing") keys.push("backspace", "e", "l");
    assert.deepEqual(
      fixture.typed.map(([, key]) => key),
      keys,
      phase,
    );
    assert.equal(view.composer.value(), phase === "editing" ? "" : "/model", phase);
    assert.deepEqual(calls, [], phase);
  }
});

await test("a command shortened to a slash releases only that slash on dismissal", async () => {
  for (const remaining of ["/", "/more", "other text"]) {
    const { view, cx, tasks, calls, commands } = chat();
    attachEditor();
    for (const value of ["/", "/m"]) {
      view.composer.set_value(value);
      view.composer.emit("change", cx);
    }
    await Promise.all(tasks);
    const props = required(fixture.overlays[0]?.layout.children[0]?.content.props);
    const bar = new DrawerBar({ ...props, overlay: "o1" }, cx);
    view.composer.set_value("/");
    view.composer.emit("change", cx);
    view.composer.emit("blur", cx);
    assert.equal(view.composer.value(), "");
    assert.deepEqual(
      fixture.typed.map(([, key]) => key),
      ["/", "m", "backspace"],
    );
    fixture.command = remaining;
    attachEditor(remaining);
    bar.dispose();
    await commands();
    assert.deepEqual(
      calls.filter(([verb]) => verb === "keys"),
      [],
    );
    assert.deepEqual(
      fixture.typed.slice(3),
      remaining === "/"
        ? [
            ["t1", "end"],
            ["t1", "ctrl-u"],
          ]
        : [],
    );
  }
});

await test("closing an attached command menu never queues a delayed clear behind newer terminal input", async () => {
  for (const edit of ["same", "typed", "cleared", "detached", "new turn", "new process"]) {
    const { view, cx, tasks, calls, commands, term } = chat();
    attachEditor();
    view.handleCommand("slash", cx);
    await Promise.all(tasks);
    const bar = mountDrawer(required(fixture.overlays[0]?.layout.children[0]?.content.props), cx);
    assert.deepEqual(fixture.typed, [["t1", "/"]]);
    attachEditor("/");
    fixture.command = "/";
    const hc = fixture.hc;
    fixture.hc = async (args) => {
      const response = await hc(args);
      if (args[0] === "read") {
        if (edit === "typed") attachEditor("/qa");
        if (edit === "cleared") attachEditor();
        if (edit === "detached") fixture.terminalRows = () => null;
        if (edit === "new turn") term.turn++;
        if (edit === "new process") term.foreground.pid++;
      }
      return response;
    };
    bar.close();
    await commands();
    assert.deepEqual(
      calls.filter(([verb]) => verb === "keys"),
      [],
      edit,
    );
    assert.deepEqual(
      fixture.typed.slice(1),
      edit === "same"
        ? [
            ["t1", "end"],
            ["t1", "ctrl-u"],
          ]
        : [],
      edit,
    );
  }
});

await test("Copilot hides the typed prefix behind a completion until the cursor leaves the end", async () => {
  for (const scenario of [
    "slash",
    "wrapped",
    "wrapped-prefix",
    "sidebar",
    "sidebar-prefix",
    "status-rows",
    "vim",
    "moved",
    "prefix",
    "manual",
    "typed",
    "blocked",
    "selection",
    "other view",
    "detached",
    "stale",
    "late",
    "missing",
  ]) {
    const { view, cx, active, conv, term, tasks, commands, calls } = chat();
    term.report.app = term.foreground.name = active.app = active.program.key = conv.agentKey = "copilot";
    term.foreground.argv = ["copilot"];
    const name = scenario === "moved" ? "/after" : "/add-dir";
    let reads = 0;
    const lines = (attached: boolean) => {
      const started = fixture.typed.length > 0;
      const moved = fixture.typed.length === 2 && (scenario !== "late" || reads >= 3);
      const cleared = fixture.typed.at(-1)?.[1] === "ctrl-u";
      const value = !started || cleared ? "" : moved ? (scenario.endsWith("prefix") ? "/a" : "/") : name;
      const input = attached && ((scenario === "typed" && moved) || (scenario === "other view" && started)) ? "/abc" : value;
      const menu = ["/add-dir", "/after", "/agent", "/ahp", "/allow-all", "/app"];
      if (scenario.startsWith("wrapped")) {
        const options = input ? menu.flatMap((c) => (c === name ? ["Current          " + c, "selection:"] : ["  " + c])) : [];
        const rule = "─".repeat(49);
        return [...options, rule, "Start of Prompt Indicator " + input, rule, " Interactive · Manual Approval · /help… qa-model"];
      }
      const rows = input && scenario !== "manual" ? menu.map((c) => "┃ " + (c === name ? "❯" : " ") + " " + c + "    Description") : [];
      const footer = " Interactive · Manual Approval · /help show help";
      const frame = [...rows, "╻▄▄▄▄▄▄▄▄▄▄▄▄", "┃ " + input, "╹▀▀▀▀▀▀▀▀▀▀▀▀"];
      if (scenario.startsWith("sidebar")) {
        const left = ["  ←   +", " Sorted: Recent", "  ●  Session 1"];
        return ["  Current   Sessions   Issues", "", ...frame, input ? footer : " ← use sidebar · → close sidebar    QA"].map(
          (line, i) => (left[i] ?? "").padEnd(32) + "│" + line,
        );
      }
      if (scenario === "status-rows") return [...frame, footer, "Project status", "2 files"];
      return [...frame, scenario === "vim" ? " -- INSERT -- ·" + footer : footer];
    };
    fixture.terminalRows = () => {
      if (scenario === "detached" && fixture.typed.length > 1) return null;
      const rows = lines(true);
      return { total: rows.length, rows: rows.map((text) => ({ cells: [{ text }], wrapped: false })) };
    };
    view.handleCommand("slash", cx);
    await Promise.all(tasks);
    const bar = mountDrawer(required(fixture.overlays[0]?.layout.children[0]?.content.props), cx);
    assert.deepEqual(fixture.typed, [["t1", "/"]]);
    if (scenario === "selection") Object.assign(term, { selection: { start: { row: 3, col: 2 }, end: { row: 3, col: 4 } } });
    const hc = fixture.hc;
    fixture.hc = async (args) => {
      if (args[0] !== "read") return hc(args);
      reads++;
      if (reads === 2) {
        if (scenario === "stale") term.foreground.pid++;
        if (scenario === "blocked") term.report.state = "blocked";
        if (scenario === "missing") return { code: 0, stdout: "" };
      }
      return { code: 0, stdout: JSON.stringify({ text: lines(false).join("\n") }) };
    };
    bar.close();
    await commands();
    assert.deepEqual(
      calls.filter(([verb]) => verb === "keys"),
      [],
      scenario,
    );
    const expected = ["manual", "selection", "other view"].includes(scenario) ? [] : ["left"];
    if (["slash", "moved", "late", "wrapped", "sidebar", "status-rows", "vim"].includes(scenario)) expected.push("end", "ctrl-u");
    if (scenario.endsWith("prefix")) expected.push("right");
    assert.deepEqual(
      fixture.typed.slice(1).map(([, key]) => key),
      expected,
      scenario,
    );
  }
});

await test("a delayed slash cannot open on a different target, over another draft or after an explicit edit", async () => {
  for (const change of [
    "blur",
    "target",
    "owner",
    "agent",
    "selection",
    "cursor",
    "clear",
    "path",
    "escape",
    "navigate",
    "busy",
    "occupied",
    "paste",
    "draft",
    "detached",
  ]) {
    const { view, cx, tasks, conv, active, calls, term } = chat();
    if (change !== "detached") attachEditor(change === "occupied" ? "unfinished" : "");
    if (change === "draft") {
      view.composer.set_value("old");
      view.composer.emit("change", cx);
    }
    view.composer.set_value(change === "paste" ? "/model" : "/");
    view.composer.emit("change", cx);
    if (change === "blur") view.composer.emit("blur", cx);
    if (change === "target") view.currentAddress = "t2";
    if (change === "owner") conv.epoch++;
    if (change === "agent") term.foreground.pid++;
    if (change === "selection") view.composer.set_selected_range({ start: 0, end: 1 });
    if (change === "cursor") view.composer.set_selected_range({ start: 0, end: 0 });
    if (change === "busy") view.sendingTo.add("t1");
    if (change === "clear" || change === "path") {
      view.composer.set_value(change === "clear" ? "" : "/tmp/pkg");
      view.composer.emit("change", cx);
    }
    if (change === "escape" || change === "navigate") view.handleMenuAction(change === "escape" ? "dismiss" : "next", active, cx);
    await Promise.all(tasks);
    assert.deepEqual(fixture.overlays, [], change);
    assert.deepEqual(fixture.typed, [], change);
    assert.deepEqual(calls, [], change);
    assert.equal(view.sendErrors.size, 0, change);
  }
});

await test("selecting the slash row opens the harness's own editor at the chat's width and leaves no draft", () => {
  const { view, active, cx, flush } = chat();
  view.composer.set_value("/");
  view.composer.emit("change", cx);
  flush();
  assert.equal(fixture.overlays.length, 0);
  assert.equal(view.handleMenuAction("activate", active, cx), true);
  const [drawer] = fixture.overlays;
  assert.equal(required(drawer).kind, "dialog");
  assert.equal(required(drawer).width, 720);
  assert.deepEqual(
    required(drawer).layout.children.map((node) => node.content.terminal ?? node.content.props.part),
    ["drawer", "t1"],
  );
  assert.equal(required(required(drawer).layout.children[0]).content.props.typed, "/");
  assert.equal(view.composer.value(), "/");
  view.handleCommand("command-entered-wrong-overlay", cx);
  assert.equal(view.composer.value(), "/");
  view.handleCommand("command-entered-o1", cx);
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
  flush();
  assert.equal(fixture.overlays.length, 1);
  assert.equal(view.composer.value(), "/Model");
});

await test("a command in an attached editor precedes subsequent typing and is never replayed on mount", async () => {
  for (const text of ["/", "/model", "/review my-file.v1", "/Review:qa_call", "/?"]) {
    const { view, cx, tasks, calls, commands, flush } = chat();
    const lines = ["────────────", "❯ ", "────────────", "? for shortcuts"];
    fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
    view.composer.set_value(text);
    view.composer.emit("change", cx);
    flush();
    assert.deepEqual(fixture.typed, []);
    view.handleCommand("slash", cx);
    await Promise.all(tasks);
    const expected = [...text].map((key) => ["t1", key === " " ? "space" : key]);
    assert.deepEqual(fixture.typed, expected);
    assert.equal(fixture.overlays.length, 1);
    const props = required(fixture.overlays[0]?.layout.children[0]?.content.props);
    assert.equal(props.typed, text);
    const drawer = mountDrawer(props, cx);
    await commands();
    assert.equal(view.composer.value(), "");
    assert.deepEqual(fixture.typed, expected);
    assert.deepEqual(calls, []);
    drawer.close();
  }
});

await test("native completion supports namespaced and mixed-case skills without changing them on the hc fallback", async () => {
  for (const attached of [true, false])
    for (const value of ["/Review:qa_call", "/qaMore", "/qa_call", "/?"]) {
      const { view, active, cx, tasks, calls, flush } = chat();
      if (attached) {
        const lines = ["────────────", "❯ ", "────────────", "? for shortcuts"];
        fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
      }
      view.composer.set_value(value);
      view.composer.emit("change", cx);
      flush();
      assert.equal(view.mentionTrigger()?.query, value);
      assert.equal(view.handleMenuAction("activate", active, cx), true);
      await Promise.all(tasks);
      assert.deepEqual(calls, []);
      assert.deepEqual(fixture.typed, attached ? [...value].map((ch) => ["t1", ch]) : []);
      assert.equal(fixture.overlays.length, attached ? 1 : 0);
      assert.equal(view.composer.value(), value);
      if (!attached) assert.match(view.sendErrors.get(active.address) ?? "", /saved/i);
    }
});

await test("typing, blurring, submitting or switching during the command owner check invalidates the old prefix", async () => {
  for (const scenario of ["extend", "blur", "switch", "draft", "submit"]) {
    const { view, active, term, cx, tasks, calls, flush } = chat();
    term.foreground = { name: "bash", pid: 5, argv: ["bash"] };
    const ready = Promise.withResolvers<{ code: number; stdout: string }>();
    fixture.exec = () => ready.promise;
    let native = "";
    fixture.terminalRows = () => {
      const rows = ["────────────", "❯ " + native, "────────────", "? for shortcuts"];
      return { total: rows.length, rows: rows.map((text) => ({ cells: [{ text }], wrapped: false })) };
    };
    view.composer.set_value("/");
    view.composer.emit("change", cx);
    flush();
    view.handleCommand("slash", cx);
    assert.equal(fixture.overlays.length, 0);
    if (scenario === "extend") {
      view.composer.set_value("/model");
      view.composer.emit("change", cx);
      flush();
    } else if (scenario === "blur") view.composer.emit("blur", cx);
    else if (scenario === "switch") view.currentAddress = "t2";
    else if (scenario === "draft") native = "my unsent message";
    else {
      view.messageTarget = view.actionSnapshot(active);
      view.sendMessage(cx);
    }
    ready.resolve({ code: 0, stdout: "72\n" });
    await Promise.all(tasks);
    const expected = scenario === "submit" ? [["t1", "/"]] : [];
    assert.deepEqual(fixture.typed, expected, scenario);
    assert.ok(
      calls.every(([verb]) => verb !== "keys"),
      scenario,
    );
    assert.equal(calls.filter(([verb]) => verb === "send").length, 0);
    assert.equal(fixture.overlays.length, scenario === "submit" ? 1 : 0, scenario);
    assert.equal(view.pendingSlash, null, scenario);
  }
});

await test("Pi has the full dialog height for its ten-row fork menu", () => {
  const { view, cx, active, flush } = chat();
  active.app = active.program.key = "pi";
  view.composer.set_value("/fork");
  view.composer.emit("change", cx);
  flush();
  view.handleCommand("slash", cx);
  assert.equal(required(fixture.overlays[0]).height, 1);
});

await test("the Codex drawer matches the measured terminal pane height at every zoom", () => {
  for (const zoom of [0.8, 1, 1.2]) {
    const { view, cx, active } = chat();
    active.app = active.program.key = "codex";
    view.bodyHeight = 900;
    view.zoom = zoom;
    view.handleCommand("slash", cx);
    assert.equal(required(fixture.overlays[0]).height, Math.round(900 / zoom));
  }
});

await test("the header and command drawer use the chat's logical width at every zoom", () => {
  for (const [zoom, width] of [
    [1.2, 500],
    [1, 600],
    [0.8, 750],
  ] as const) {
    const { view, cx, flush } = chat();
    view.bodyWidth = 600;
    view.zoom = zoom;
    assert.equal(view.compactHeader, width < 550);
    view.composer.set_value("/");
    view.composer.emit("change", cx);
    flush();
    view.handleCommand("slash", cx);
    assert.equal(required(fixture.overlays[0]).width, width);
  }
});

await test("without an attached terminal only explicit selection can hand the prefix to hc", () => {
  for (const scenario of ["typed", "sending", "blurred", "switched", "cancelled", "changed agent"]) {
    const { view, cx, flush, conv, calls } = chat();
    if (scenario === "sending") view.sendingTo.add("t1");
    for (const ch of "/model") {
      view.composer.set_value(view.composer.value() + ch);
      view.composer.emit("change", cx);
      flush();
      assert.deepEqual(fixture.overlays, []);
      assert.deepEqual(fixture.typed, []);
      assert.deepEqual(calls, []);
    }
    assert.equal(fixture.overlays.length, 0);
    if (scenario === "blurred") view.composer.emit("blur", cx);
    if (scenario === "switched") view.currentAddress = "t2";
    if (scenario === "changed agent") conv.epoch++;
    if (scenario === "cancelled") {
      view.composer.set_value("");
      view.composer.emit("change", cx);
    }
    flush();
    if (scenario === "typed" || scenario === "sending" || scenario === "switched") view.handleCommand("slash", cx);
    assert.deepEqual(
      fixture.overlays.map((o) => o.layout.children[0]?.content.props.typed),
      scenario === "typed" ? ["/model"] : [],
      scenario,
    );
    assert.equal(view.composer.value(), scenario === "cancelled" ? "" : "/model", scenario);
    view.handleCommand("command-entered-o1", cx);
    assert.equal(view.composer.value(), ["typed", "cancelled"].includes(scenario) ? "" : "/model", scenario);
  }
});

await test("only the agent editor offers slash commands, including extensions and agent-specific commands", () => {
  for (const app of ["codex", "claude", "pi", "copilot", "opencode", "grok", "antigravity"]) {
    const { view, active, cx, calls } = chat("idle", app);
    view.suggestions = () => assert.fail("a slash must not request chat suggestions");
    for (const value of ["/", "/mod", "/model", "/custom-skill", "/review:Change", "/config model"]) {
      view.composer.set_value(value);
      view.renderComposer({}, active, view.entryOf(active.address), cx);
      assert.equal(view.composer.value(), value);
      assert.equal(view.fileIndexes.size, 0);
      assert.equal(view.handleMenuAction("activate", active, cx, true, "file:stale"), false);
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(fixture.overlays, []);
  }
});

await test("slash on the focused Copilot command card returns to the editor and leaves the chat draft alone", async () => {
  for (const scenario of ["card", "unfocused", "changed", "blocked", "other picker"]) {
    const { view, conv, active, cx, term, tasks, calls } = chat("idle", "copilot");
    term.foreground.name = "MainThread";
    const lines = [
      "  ❯ /config     Open settings",
      "    /continue   Continue",
      "",
      "",
      "",
      "",
      "╻▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄",
      "┃ /config",
      "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
      " Interactive · Manual Approval · /help show help     QA",
    ];
    fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
    view.composer.set_value("my draft");
    view.composer.emit("change", cx);
    view.composer.emit("blur", cx);
    conv.viewTrust.checkedAt = Date.now();
    view.sync.applyScreen(conv, active, { text: lines.join("\n") }, null, cx);
    const picker = required(view.entryOf(active.address).termParsed.meta.picker);
    assert.equal(picker.kind, "copilot-command");
    if (scenario === "blocked") active.status = term.status = term.report.state = "blocked";
    if (scenario === "other picker") picker.kind = "copilot-help";
    Object.assign(view, { handle: { focus() {}, is_focused: () => scenario !== "unfocused" } });
    view.render(cx);
    if (scenario === "changed") lines[7] = "┃ /help";
    required(fixture.keyDown)({ keystroke: "/", key_char: "/" }, { ...cx, stop_propagation() {} });
    await Promise.all(tasks);
    assert.equal(fixture.overlays.length, scenario === "card" ? 1 : 0, scenario);
    assert.deepEqual(fixture.typed, [], scenario);
    assert.deepEqual(calls, [], scenario);
    assert.equal(view.composer.value(), "my draft", scenario);
  }
});

await test("the auto menu follows a typed Copilot subcommand across the space without choosing a setting", async () => {
  for (const name of ["/config ", "/config m", "/config model", "/config model other", "/config @file"]) {
    const { view, conv, active, cx, term, tasks } = chat();
    term.report.app = active.app = active.program.key = conv.agentKey = "copilot";
    term.foreground.name = "MainThread";
    const lines = ["╻▄▄▄▄▄▄▄▄▄▄", "┃", "╹▀▀▀▀▀▀▀▀▀▀", " Interactive · Manual Approval"];
    fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
    for (const ch of name) {
      view.composer.set_value(view.composer.value() + ch);
      view.composer.emit("change", cx);
    }
    await Promise.all(tasks);
    const expected = "/config model".startsWith(name) ? name : "";
    assert.equal(fixture.overlays.length, expected ? 1 : 0, name);
    assert.deepEqual(
      fixture.typed.map(([, key]) => key),
      [...expected].map((ch) => (ch === " " ? "space" : ch)),
      name,
    );
  }
});

await test("Copilot preserves the entered prefix when a stale completion arrives during handoff", async () => {
  for (const mode of ["tab", "selected", "owner", "turn", "process", "edit", "blur"]) {
    const { view, conv, active, cx, term, tasks, calls } = chat("idle", "copilot");
    term.foreground.name = "MainThread";
    const lines = ["╻▄▄▄▄▄▄▄▄▄▄", "┃", "╹▀▀▀▀▀▀▀▀▀▀", " Interactive · Manual Approval"];
    fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
    const name = mode === "selected" ? "/model" : "/mod";
    for (const ch of name) {
      view.composer.set_value(view.composer.value() + ch);
      view.composer.emit("change", cx);
    }
    await Promise.all(tasks);
    assert.equal(fixture.overlays.length, 1);
    if (mode === "owner") conv.epoch++;
    if (mode === "turn") term.turn++;
    if (mode === "process") term.foreground.pid++;
    if (mode === "blur") view.composer.emit("blur", cx);
    else if (mode === "edit") {
      view.composer.set_value("/config model");
      view.composer.emit("change", cx);
    } else assert.equal(view.handleMenuAction("complete", active, cx, true, "command:model"), false);
    view.composer.emit("blur", cx);
    await Promise.all(tasks);
    const keys = [...name];
    if (mode === "edit") keys.push(...Array(name.length).fill("backspace"));
    assert.deepEqual(fixture.closed, mode === "edit" ? ["o1"] : [], mode);
    assert.deepEqual(
      fixture.typed.map(([, key]) => key),
      keys,
      mode,
    );
    assert.equal(view.composer.value(), mode === "edit" ? "/config model" : mode === "owner" ? name : "", mode);
    assert.ok(!calls.some(([verb]) => verb === "keys" || verb === "send"));
  }
});

await test("Enter and Tab open the native editor with the typed prefix and never complete a hidden command", async () => {
  for (const action of ["activate", "complete"]) {
    for (const value of ["/", "/mod", "/model", "/unknown"]) {
      const { view, active, cx, calls, tasks } = chat();
      attachEditor();
      for (const ch of value) {
        view.composer.set_value(view.composer.value() + ch);
        view.composer.emit("change", cx);
      }
      assert.equal(view.handleMenuAction(action, active, cx, true), true);
      await Promise.all(tasks);
      assert.deepEqual(
        fixture.typed,
        [...value].map((key) => ["t1", key]),
      );
      assert.equal(fixture.overlays.length, 1);
      assert.equal(fixture.overlays[0]?.layout.children[0]?.content.props.typed, value);
      assert.deepEqual(calls, []);
    }
  }
});

await test("arrows and Escape keep the slash draft unchanged without running a hidden command", () => {
  const { view, active, cx, calls, flush } = chat();
  view.composer.set_value("/");
  view.composer.emit("change", cx);
  for (const key of ["previous", "next"]) assert.equal(view.handleMenuAction(key, active, cx), false);
  flush();
  assert.equal(view.composer.value(), "/");
  assert.deepEqual(view.composer.selected_range(), { start: 1, end: 1 });
  assert.equal(view.draftStore.draft(active.address)?.value, "/");
  assert.equal(view.handleMenuAction("dismiss", active, cx), true);
  assert.equal(view.mentionTrigger(), null);
  assert.equal(view.handleMenuAction("activate", active, cx), false);
  assert.equal(view.composer.value(), "/");
  assert.equal(view.fileIndexes.size, 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(fixture.overlays, []);
  assert.deepEqual(fixture.typed, []);
});

await test("the send shortcut sends the exact command once without a slash as an optimistic message", async () => {
  for (const how of ["delayed", "immediate"]) {
    const { view, active, cx, calls, tasks, conv, flush } = chat();
    view.messageTarget = view.actionSnapshot(active);
    view.composer.set_value("/model");
    view.composer.emit("change", cx);
    if (how !== "immediate") flush();
    view.sendMessage(cx);
    view.sendMessage(cx);
    await Promise.all(tasks);
    assert.deepEqual(
      calls.filter(([verb]) => verb === "send"),
      [["send", "--if", "idle", "--", "t1", "/model"]],
      how,
    );
    assert.deepEqual(fixture.typed, []);
    assert.equal(fixture.overlays.length, 1);
    assert.equal(fixture.overlays[0]?.layout.children[0]?.content.props.typed, "");
    assert.deepEqual(conv.receipts, []);
    assert.equal(view.composer.value(), "");
  }
});

await test("the slash command trigger yields to selections, paths, Japanese arguments, literal text and file references", () => {
  const { view, active, cx, calls } = chat();
  for (const value of [
    "/model ",
    "/model 日本語",
    "/review\n続き",
    "/src/test",
    "/.env",
    "/./",
    "/:id",
    "//",
    "/*",
    " /mo",
    "text /model",
    "／",
    "/a\\b",
  ]) {
    view.composer.set_value(value);
    view.composer.emit("change", cx);
    assert.equal(view.mentionTrigger(), null, value);
    assert.equal(view.handleMenuAction("activate", active, cx), false, value);
  }
  view.composer.set_value("/review @file");
  assert.deepEqual(view.mentionTrigger(), { start: 8, end: 13, query: "file" });
  view.composer.set_value("/model");
  for (const range of [
    { start: 0, end: 6 },
    { start: 4, end: 4 },
  ]) {
    view.composer.set_selected_range(range);
    assert.equal(view.mentionTrigger(), null);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(fixture.overlays, []);
});

await test("a custom prefix enters the harness only after selection and can never become an accidental message", () => {
  const { view, active, cx, flush, calls } = chat();
  view.composer.set_value("/my-skill");
  view.composer.emit("change", cx);
  flush();
  assert.equal(view.handleMenuAction("activate", active, cx, true, "command:model"), false);
  assert.equal(fixture.overlays.length, 0);
  assert.equal(view.handleMenuAction("activate", active, cx), true);
  assert.equal(fixture.overlays[0]?.layout.children[0]?.content.props.typed, "/my-skill");
  assert.equal(view.composer.value(), "/my-skill");
  view.handleCommand("command-entered-o1", cx);
  assert.equal(view.composer.value(), "");
  assert.deepEqual(calls, []);
});

await test("rooted paths and source comments stay in the draft and are sent as ordinary prompts", async () => {
  for (const text of ["/tmp/docs/notes.md", "/docs/資料 を見て", "/a\\b", "// keep this line", "/* note */", "  /src/main.ts\n次の行"]) {
    const { view, cx, tasks, calls, active, conv, flush } = chat();
    for (let i = 1; i <= text.length; i++) {
      view.composer.set_value(text.slice(0, i));
      view.composer.emit("change", cx);
    }
    flush();
    assert.equal(fixture.overlays.length, 0, text);
    assert.equal(view.composer.value(), text);
    view.messageTarget = view.actionSnapshot(active);
    view.sendMessage(cx);
    assert.equal(conv.receipts.length, 1, text);
    await Promise.all(tasks);
    assert.equal(fixture.overlays.length, 0, text);
    assert.deepEqual(
      calls.filter((args) => args[0] === "send"),
      [["send", "--if", "idle", "--", "t1", text]],
    );
  }
  const { view, cx, flush } = chat();
  view.composer.set_value("/review /tmp/example");
  view.composer.emit("change", cx);
  flush();
  assert.equal(fixture.overlays.length, 0);
  view.handleCommand("slash", cx);
  assert.equal(fixture.overlays[0]?.layout.children[0]?.content.props.typed, "/review /tmp/example");
});

await test("a bare command copied with trailing whitespace takes the same path as a typed name", async () => {
  assert.equal(submittedCommand("/config model  ", "copilot"), "/config model");
  assert.equal(submittedCommand("/config model  ", "pi"), "/config model  ");
  assert.equal(submittedCommand("/config model local  ", "copilot"), "/config model local  ");
  for (const [text, expected, menu] of [
    ["/model ", "/model", true],
    ["/ag\t", "/ag", true],
    ["/help　", "/help", true],
    ["/model\r\n", "/model", true],
    ["/qa-repeat   日本語  ", "/qa-repeat   日本語  ", true],
    ["/qa-repeat\n  indented\n", "/qa-repeat\n  indented\n", true],
    ["  /model ", "  /model ", false],
    [" /", " /", false],
    ["/tmp/file.txt ", "/tmp/file.txt ", false],
  ] as const) {
    const { view, cx, tasks, calls, active, conv } = chat();
    view.messageTarget = view.actionSnapshot(active);
    view.composer.set_value(text);
    view.composer.emit("change", cx);
    view.sendMessage(cx);
    await Promise.all(tasks);
    assert.deepEqual(
      calls.filter(([verb]) => verb === "send").map((args) => args.at(-1)),
      [expected],
      text,
    );
    assert.equal(view.composer.value(), "");
    assert.equal(fixture.overlays.length, menu ? 1 : 0, text);
    assert.equal(conv.receipts.length, menu ? 0 : 1, text);
  }
});

await test("the send shortcut preserves case and punctuation and waits for the actual command row", async () => {
  for (const [text, selection] of [
    ["/qaMore", "/qaMore"],
    ["/qa_call", "/qa_call"],
    ["/plugin:action", "/plugin:action"],
    ["/qaMore", "/qamore"],
    ["/qa_call", "/qa-other"],
  ] as const) {
    const { view, cx, tasks, active, calls } = chat();
    const lines = ["────────────", "❯ ", "────────────", "? for shortcuts"];
    fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
    const hc = fixture.hc;
    fixture.hc = (args) => {
      if (args[0] === "read" && fixture.typed.length) {
        const value = fixture.typed.map(([, key]) => key).join("");
        attachEditor(value, selection);
        return {
          code: 0,
          stdout: JSON.stringify({ text: ["  ❯ " + selection + "    Local test", lines[0], "❯ " + value, ...lines.slice(2)].join("\n") }),
        };
      }
      return hc(args);
    };
    view.composer.set_value(text);
    view.composer.emit("change", cx);
    view.messageTarget = view.actionSnapshot(active);
    view.sendMessage(cx);
    await Promise.all(tasks);
    assert.deepEqual(
      fixture.typed,
      [...text, ...(text === selection ? ["enter"] : [])].map((ch) => ["t1", ch]),
    );
    assert.deepEqual(
      calls.filter(([verb]) => verb === "send" || verb === "keys"),
      [],
    );
    assert.equal(view.composer.value(), "");
    assert.equal(fixture.overlays.length, 1);
    assert.equal(view.sendErrors.get("t1"), undefined);
  }
});

await test("a refused command restores the original draft including trailing whitespace", async () => {
  const { view, cx, tasks, active } = chat();
  fixture.beforeSend = () => ({ code: 1, stdout: "", stderr: "refused" });
  const text = "/model  ";
  view.messageTarget = view.actionSnapshot(active);
  view.composer.set_value(text);
  view.composer.emit("change", cx);
  view.sendMessage(cx);
  await Promise.all(tasks);
  assert.equal(view.composer.value(), text);
  assert.equal(view.draftStore.draft("t1")?.value, text);
  assert.equal(fixture.overlays.length, 0);
});

await test("a failed command and the next message are restored as separate drafts in the same chat", async () => {
  for (const [original, later] of [
    ["/clear ", "do not run this as an argument"],
    ["unrelated question", "/model"],
    ["/model", "/model local"],
    ["/qa-repeat α", "/qa-repeat β"],
  ] as const) {
    const { view, cx, tasks, active, conv } = chat();
    const store = view.draftStore;
    store.saveDraft("t1", original, null, [], [{ value: "older", range: null }]);
    const entered = Promise.withResolvers<void>();
    const refused = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
    fixture.beforeSend = () => {
      entered.resolve();
      return refused.promise;
    };
    view.messageTarget = view.actionSnapshot(active);
    view.composer.set_value(original);
    view.composer.emit("change", cx);
    view.sendMessage(cx);
    await entered.promise;
    view.composer.set_value(later);
    view.composer.emit("change", cx);
    refused.resolve({ code: 1, stdout: "", stderr: "cannot write" });
    await Promise.all(tasks);
    assert.equal(view.composer.value(), later);
    assert.equal(store.draft("t1")?.value, later);
    assert.equal(store.switchDraft("t1")?.value, original);
    assert.equal(store.switchDraft("t1")?.value, "older");
    assert.equal(store.switchDraft("t1")?.value, later);
    assert.deepEqual(conv.receipts, []);
    assert.equal(fixture.overlays.length, 0);
  }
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

await test("Enter during automatic handoff confirms the live selection once without sending the prefix again", async () => {
  for (const scenario of [
    "activate",
    "send",
    "complete",
    "mount",
    "rewrapped output",
    "rewrapped and edited",
    "rewrapped and moved",
    "rewrapped and replaced",
    "closed",
    "other command",
    "different input",
    "owner",
    "turn",
    "process",
  ]) {
    const { view, active, cx, calls, tasks, conv, term } = chat();
    attachEditor();
    const name = scenario === "complete" ? "/mod" : "/model";
    for (const ch of name) {
      view.composer.set_value(view.composer.value() + ch);
      view.composer.emit("change", cx);
    }
    await Promise.all(tasks);
    const props = required(fixture.overlays[0]?.layout.children[0]?.content.props);
    assert.equal(props.typed, name);
    const open = () => mountDrawer(props, cx);
    const drawer = scenario === "mount" ? null : open();
    fixture.command = scenario === "other command" ? "/help" : "/model";
    attachEditor(fixture.command, fixture.command);
    if (scenario.startsWith("rewrapped")) {
      conv.viewTrust.record(false);
      conv.viewTrust.record(false);
      assert.equal(conv.viewTrust.usable(), false);
      const edited = scenario === "rewrapped and edited";
      const moved = scenario === "rewrapped and moved";
      const lines = [
        "Old output that",
        " wrapped",
        "  ❯ " + (moved ? "/models" : "/model") + "   Command details",
        "────────────",
        edited ? "❯ /modelq" : "❯ /model",
        "────────────",
        "? for shortcuts",
      ];
      fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
      if (scenario === "rewrapped and replaced") fixture.command = "/new";
    }
    if (scenario === "different input") view.composer.set_value("other");
    if (scenario === "owner") conv.epoch++;
    if (scenario === "turn") term.turn++;
    if (scenario === "process") term.foreground.pid++;
    view.messageTarget = view.actionSnapshot(active);
    if (scenario === "activate" || scenario === "complete") {
      assert.equal(view.handleMenuAction("activate", active, cx, true), true);
    } else view.sendMessage(cx);
    view.sendMessage(cx);
    const mounted = drawer ?? open();
    if (scenario === "closed") mounted.close();
    view.composer.emit("blur", cx);
    await Promise.all(tasks);
    const sent = ["activate", "send", "mount", "rewrapped output"].includes(scenario);
    if (scenario.startsWith("rewrapped")) assert.equal(conv.viewTrust.usable(), false);
    assert.deepEqual(
      calls.filter(([verb]) => verb === "keys" || verb === "send"),
      [],
      scenario,
    );
    assert.deepEqual(
      fixture.typed.map(([, key]) => key),
      [...name, ...(sent ? ["enter"] : [])],
      scenario,
    );
    assert.equal(fixture.overlays.length, 1, scenario);
    assert.equal(view.sendingTo.has("t1"), false, scenario);
    mounted.close();
  }
});

await test("submitting while a slash command is moving to its drawer does not send a second copy", async () => {
  for (const openFirst of [false, true]) {
    const { view, cx, tasks, active, calls, flush } = chat();
    view.messageTarget = view.actionSnapshot(active);
    view.composer.set_value("/plan");
    view.composer.emit("change", cx);
    if (openFirst) view.handleCommand("slash", cx);
    view.sendMessage(cx);
    flush();
    await Promise.all(tasks);
    assert.equal(fixture.overlays.length, 1);
    assert.equal(fixture.overlays[0]?.layout.children[0]?.content.props.typed, openFirst ? "/plan" : "");
    assert.equal(calls.filter((args) => args[0] === "send").length, openFirst ? 0 : 1);
    if (openFirst) view.handleCommand("command-entered-o1", cx);
    assert.equal(view.composer.value(), "");
  }
});

await test("an undelivered command returns to the composer when its own drawer closes", async () => {
  const { view, cx, tasks, active, calls, flush } = chat();
  view.messageTarget = view.actionSnapshot(active);
  view.composer.set_value("/plan");
  view.composer.emit("change", cx);
  flush();
  view.handleCommand("slash", cx);
  const hc = fixture.hc;
  fixture.hc = async (args) => (args[0] === "read" ? { code: 1, stdout: "" } : hc(args));
  const bar = new DrawerBar({ terminal: "t1", overlay: "o1", typed: "/plan" }, cx);
  await Promise.all(tasks);
  assert.equal(bar.inputFailed, true);
  view.handleCommand("command-cancelled-o2", cx);
  view.sendMessage(cx);
  assert.equal(view.composer.value(), "/plan");
  bar.dispose();
  fixture.hc = hc;
  for (const cmd of fixture.runs) if (Array.isArray(cmd)) view.handleCommand(String(cmd[0]).slice("agent-chat.".length), cx);
  view.sendMessage(cx);
  await Promise.all(tasks);
  assert.deepEqual(
    calls.filter((args) => args[0] === "send"),
    [["send", "--if", "idle", "--", "t1", "/plan"]],
  );
  assert.equal(view.composer.value(), "");
});

await test("closing Chat during a held send keeps the unsent text and the next draft in their original conversation", async () => {
  const { view, cx, tasks, active, disk } = chat();
  view.draftStore.bind("t1", "claude", "s1");
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
  fixture.beforeSend = () => {
    entered.resolve();
    return held.promise;
  };
  const writes: string[] = [];
  fixture.writeTextFile = (path, body) => {
    assert.match(path, /herdr-cancel-/);
    writes.push(body);
    held.resolve({ code: 1, stdout: '{"error":{"kind":"cancelled"}}', stderr: "" });
    return null;
  };
  fixture.exec = () => ({ code: 0, stdout: "", stderr: "" });
  view.composer.set_value("pending question");
  view.composer.emit("change", cx);
  view.messageTarget = view.actionSnapshot(active);
  view.sendMessage(cx);
  await entered.promise;
  view.composer.set_value("new draft");
  view.composer.emit("change", cx);
  await view.close();
  assert.deepEqual(writes, [""]);
  await Promise.all(tasks);
  const next = new ComposerState(disk);
  next.bind("t1", "claude", "s2");
  assert.equal(next.draft("t1"), null);
  next.bind("t1", "claude", "s1");
  assert.equal(next.draft("t1")?.value, "pending question\n\nnew draft");
});

await test("a hot reload during a held send preserves a separate draft without a close callback", async () => {
  const { view, cx, tasks, active, disk } = chat();
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
  fixture.beforeSend = () => {
    entered.resolve();
    return held.promise;
  };
  view.draftStore.bind("t1", "claude", "s1");
  view.composer.set_value("first 🌿");
  view.composer.emit("change", cx);
  view.messageTarget = view.actionSnapshot(active);
  view.sendMessage(cx);
  await entered.promise;
  try {
    view.composer.set_value("second");
    view.composer.emit("change", cx);
    const peer = new ComposerState(disk, view.draftStore.updates);
    peer.bind("t1", "claude", "s1");
    assert.equal(peer.draft("t1")?.value, "second");
    assert.equal(peer.otherCount("t1"), 0);
    const reloaded = new ComposerState(disk);
    reloaded.bind("t1", "claude", "s2");
    assert.equal(reloaded.draft("t1"), null);
    assert.equal(reloaded.otherCount("t1"), 0);
    reloaded.bind("t1", "claude", "s1");
    assert.equal(reloaded.draft("t1")?.value, "second");
    assert.equal(reloaded.otherCount("t1"), 1);
    assert.equal(reloaded.switchDraft("t1")?.value, "first 🌿");
    const again = new ComposerState(disk);
    again.bind("t1", "claude", "s1");
    assert.equal(again.draft("t1")?.value, "first 🌿");
    assert.equal(again.otherCount("t1"), 1);
    assert.equal(again.switchDraft("t1")?.value, "second");
  } finally {
    held.resolve({ code: 0, stdout: "delivered", stderr: "" });
    await Promise.all(tasks);
  }
});

await test("a settled send leaves no extra draft after restarting Chat", async () => {
  for (const accepted of [false, true]) {
    const { view, cx, tasks, active, disk } = chat();
    view.draftStore.bind("t1", "claude", "s1");
    if (!accepted) fixture.beforeSend = () => ({ code: 1, stdout: '{"error":{"kind":"cancelled"}}', stderr: "" });
    view.composer.set_value("send once");
    view.composer.emit("change", cx);
    view.messageTarget = view.actionSnapshot(active);
    view.sendMessage(cx);
    await Promise.all(tasks);
    const next = new ComposerState(disk);
    next.bind("t1", "claude", "s1");
    assert.equal(next.draft("t1")?.value, accepted ? undefined : "send once");
    assert.equal(next.otherCount("t1"), 0);
  }
});

await test("a cleanup error cannot turn a delivery receipt into a draft to send twice", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  for (const outcome of ["exit", "throw"]) {
    const { view, cx, tasks, active, disk } = chat();
    const held = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
    let delivering = false;
    fixture.beforeSend = () => {
      delivering = true;
      return held.promise;
    };
    const hc = fixture.hc;
    fixture.hc = (args) => {
      if (delivering && args[0] === "read") return { code: 0, stdout: JSON.stringify({ text: "" }) };
      return hc(args);
    };
    fixture.writeTextFile = () => {
      held.resolve({ code: 0, stdout: "delivered", stderr: "" });
      return null;
    };
    fixture.exec = (args) => {
      assert.match(required(args.at(-1)), /herdr-cancel-/);
      if (outcome === "throw") throw new Error("cleanup disconnected");
      return { code: 1, stdout: "", stderr: "cleanup failed" };
    };
    view.composer.set_value("send once");
    view.messageTarget = view.actionSnapshot(active);
    view.sendMessage(cx);
    await Promise.all(tasks);
    assert.equal(view.composer.value(), "");
    assert.equal(view.sendErrors.get("t1"), undefined);
    assert.equal(new ComposerState(disk).draft("t1"), null);
  }
  assert.equal(warnings.mock.callCount(), 2);
});

await test("a late command acknowledgement leaves a second view's newer draft intact", async () => {
  const { view, cx, tasks, active } = chat();
  view.composer.set_value("/model other");
  view.composer.emit("change", cx);
  view.messageTarget = view.actionSnapshot(active);
  view.sendMessage(cx);
  const dialog = new ComposerState(memory(), view.draftStore.updates);
  dialog.saveDraft("t1", "next question", null);
  await Promise.all(tasks);
  assert.equal(view.draftStore.changed("t1"), true);
  assert.equal(view.draftStore.draft("t1")?.value, "next question");
  assert.equal(dialog.draft("t1")?.value, "next question");
});

await test("a session switch before a command acknowledgement retires only the delivered command", async () => {
  for (const outcome of ["delivered", "refused", "edited"]) {
    const { view, cx, tasks, active, conv } = chat();
    const store = view.draftStore;
    store.bind("t1", "claude", "old");
    view.messageTarget = view.actionSnapshot(active);
    view.composer.set_value("/clear");
    view.composer.emit("change", cx);
    view.verifiedAction = async () => ({ code: outcome === "refused" ? 1 : 0 });
    view.sendMessage(cx);
    if (outcome === "edited") store.saveDraft("t1", "later text", null);
    conv.clear(null);
    store.bind("t1", "claude", "new");
    store.saveDraft("t1", "unrelated draft", null);
    view.composer.set_value("unrelated draft");
    await Promise.all(tasks);
    assert.equal(view.composer.value(), "unrelated draft");
    assert.equal(store.draft("t1")?.value, "unrelated draft");
    assert.equal(fixture.overlays.length, 0);
    store.bind("t1", "claude", "old");
    assert.equal(store.draft("t1")?.value, outcome === "refused" ? "/clear" : outcome === "edited" ? "later text" : undefined);
  }
});

await test("the composer waits for a fresh conversation only for reset commands of the current agent", () => {
  for (const [agent, commands] of [
    ["claude", ["/new", "/clear", "/reset"]],
    ["copilot", ["/new", "/clear", "/reset"]],
    ["codex", ["/clear"]],
    ["pi", ["/new"]],
    ["opencode", ["/new", "/clear"]],
    ["grok", ["/new", "/clear"]],
    ["antigravity", []],
    ["custom", []],
    [null, []],
  ] as const) {
    const resets = new Set<string>(commands);
    for (const name of ["/clear", "/new", "/reset", "/new message", "/reset-local", "/clear-logs", "/status"]) {
      assert.equal(resetsConversation(agent, name), resets.has(name), String(agent) + " " + name);
    }
    assert.equal(resetsConversation(agent, null), false);
  }
});

await test("a delivered slash command waits for the harness to confirm a new conversation", async () => {
  const { view, cx, tasks, active, conv } = chat();
  view.sync.requestRead = () => {};
  const epoch = conv.epoch;
  view.composer.set_value("/clear");
  view.messageTarget = view.actionSnapshot(active);
  view.sendMessage(cx);
  await Promise.all(tasks);
  assert.equal(conv.epoch, epoch);
  assert.equal(conv.entry.sessionId, "s1");
  assert.equal(view.composer.value(), "");
  view.sync.applyScreen(conv, active, { text: "Claude Code v2.1.339\n❯ /clear\n────────────\n❯\n────────────\n? for shortcuts" }, null, cx);
  assert.equal(conv.epoch, epoch + 1);
  assert.deepEqual([...conv.reset.clearedSessions], ["s1"]);
  assert.equal(fixture.overlays.length, 0);
});

await test("the next submit waits for both the fresh screen and its composer binding", async () => {
  for (const sameOwner of [false, true]) {
    const { view, cx, tasks, active, conv, calls, flush } = chat();
    view.draftStore.bind("t1", "claude", sameOwner ? null : "s1");
    view.messageTarget = view.actionSnapshot(active);
    view.composer.set_value("/clear");
    view.composer.emit("change", cx);
    view.sendMessage(cx);
    await Promise.all(tasks);
    const next = "すぐ次の質問です。";
    view.composer.set_value(next);
    view.composer.emit("change", cx);
    for (const phase of ["acknowledged", "before render"]) {
      if (phase === "before render") conv.startOver(active.turn, []);
      view.sendMessage(cx);
      view.handleCommand("slash", cx);
      assert.equal(view.composer.value(), next, phase);
      assert.equal(view.commandBusy("t1"), true, phase);
      assert.equal(fixture.overlays.length, 0, phase);
      assert.equal(conv.receipts.length, 0, phase);
    }
    view.syncDraftSession(cx);
    view.messageTarget = view.actionSnapshot(active);
    flush();
    assert.equal(view.commandBusy("t1"), false);
    assert.equal(view.composer.value(), next);
    assert.equal(view.draftStore.draft("t1")?.value, next);
    view.sendMessage(cx);
    await Promise.all(tasks);
    assert.equal(view.composer.value(), "");
    assert.deepEqual(
      calls.filter(([verb]) => verb === "send").map((args) => args.at(-1)),
      ["/clear", next],
    );
  }
});

await test("a session change while Chat is still typing a command cannot claim the next draft or submit the command", async () => {
  const { view, cx, tasks, active, conv, calls } = chat();
  const store = view.draftStore;
  store.bind("t1", "claude", "s1");
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
  fixture.beforeSend = () => {
    entered.resolve();
    return held.promise;
  };
  view.messageTarget = view.actionSnapshot(active);
  view.composer.set_value("/clear");
  view.composer.emit("change", cx);
  view.sendMessage(cx);
  await entered.promise;
  view.composer.set_value("only the first conversation");
  view.composer.emit("change", cx);
  conv.startOver(active.turn, []);
  view.syncDraftSession(cx);
  held.resolve({ code: 0, stdout: "delivered", stderr: "" });
  await Promise.all(tasks);
  assert.equal(view.composer.value(), "");
  assert.equal(store.draft("t1"), null);
  assert.ok(!calls.some(([verb, , key]) => verb === "keys" && key === "enter"));
  store.bind("t1", "claude", "s1");
  assert.equal(store.draft("t1")?.value, "only the first conversation");
  assert.equal(store.switchDraft("t1")?.value, "/clear");
});

await test("only the message typed after a Chat reset follows the confirmed fresh screen, on either side of the acknowledgement", async () => {
  for (const timing of ["before", "after"]) {
    const { view, cx, tasks, active, conv, disk, flush } = chat();
    const store = view.draftStore;
    store.bind("t1", "claude", null);
    store.saveDraft("t1", "other new chat draft", null);
    store.bind("t1", "claude", "s1");
    store.saveDraft("t1", "/clear", null, [], [{ value: "older draft", range: null }]);
    store.saveAnswer("t1", { key: "pending", group: null, page: 1 }, "private answer", null);
    const entered = Promise.withResolvers<void>();
    const held = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
    const hc = fixture.hc;
    fixture.hc = (args) => {
      if (args[0] !== "keys" || args.at(-1) !== "enter") return hc(args);
      entered.resolve();
      return held.promise;
    };
    view.messageTarget = view.actionSnapshot(active);
    view.composer.set_value("/clear");
    view.composer.emit("change", cx);
    view.sendMessage(cx);
    await entered.promise;
    const ack = async () => {
      held.resolve({ code: 0, stdout: "delivered", stderr: "" });
      await Promise.all(tasks);
    };
    if (timing === "after") await ack();
    const next = { value: "次の質問 📝", range: { start: 1, end: 3 } };
    view.composer.set_value(next.value);
    view.composer.set_selected_range(next.range);
    view.composer.emit("change", cx);
    conv.startOver(active.turn, []);
    view.syncDraftSession(cx);
    if (timing === "before") await ack();
    flush();
    assert.equal(view.composer.value(), next.value, timing);
    assert.deepEqual(view.composer.selected_range(), next.range);
    assert.deepEqual(store.draft("t1"), next);
    assert.deepEqual(
      store.otherDrafts("t1").map((draft) => draft.value),
      ["other new chat draft"],
    );
    assert.deepEqual(store.answers("t1"), []);
    const old = new ComposerState(disk);
    old.bind("t1", "claude", "s1");
    assert.equal(old.draft("t1"), null);
    assert.deepEqual(
      old.otherDrafts("t1").map((draft) => draft.value),
      ["older draft"],
    );
    assert.equal(old.answers("t1")[0]?.value, "private answer");
  }
});

await test("only a live queued Claude reset keeps the next draft bound across a long turn", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const variant of ["queued", "no title", "other command", "edited", "completed", "prior queue", "withdrawn"]) {
    const { view, cx, tasks, active, conv, flush } = chat("working");
    view.draftStore.bind("t1", "claude", "s1");
    view.messageTarget = view.actionSnapshot(active);
    view.composer.set_value("/clear");
    view.composer.emit("change", cx);
    view.sendMessage(cx);
    await Promise.all(tasks);
    assert.equal(view.commandBusy("t1"), true, variant);
    view.composer.set_value("入力中の次のメッセージ 📝");
    view.composer.emit("change", cx);
    const waiting = variant === "queued" || variant === "no title" || variant === "withdrawn";
    const name = variant === "other command" ? "/help" : "/clear";
    const input = variant === "edited" ? "/clear" : "Press up to edit queued messages";
    const controlScreen =
      "❯ " +
      name +
      "\n  ⎿  Queued · ctrl+enter to send now\n\n✢ Working…\n────────\n❯\u00a0" +
      input +
      "\n────────\n  ⏸ manual mode on · esc to interrupt";
    const screen = {
      status: variant === "completed" ? "done" : variant === "no title" ? null : "working",
      rawText: controlScreen,
      controlScreen: variant === "prior queue" ? "❯\u00a0Press up to edit queued messages" : controlScreen,
      parsed: { meta: { claudeInterrupt: variant === "no title" } },
    };
    Object.assign(conv, { screen });
    for (let n = 0; n < 3; n++) {
      now += 9000;
      if (variant === "withdrawn" && n === 1) screen.controlScreen = "❯\u00a0/clear";
      flush();
      assert.equal(view.commandBusy("t1"), waiting && (variant !== "withdrawn" || !n), variant);
    }
    now += 500;
    conv.startOver(active.turn, []);
    view.syncDraftSession(cx);
    assert.equal(view.composer.value(), waiting && variant !== "withdrawn" ? "入力中の次のメッセージ 📝" : "", variant);
    assert.equal(view.commandBusy("t1"), false, variant);
  }
});

await test("Claude's empty log can identify a confirmed reset before or after the fresh editor renders", async () => {
  for (const when of ["before", "after", "unrelated"]) {
    const { view, cx, tasks, active, conv } = chat();
    view.sync.requestRead = () => {};
    view.draftStore.bind("t1", "claude", "s1");
    view.messageTarget = view.actionSnapshot(active);
    view.composer.set_value("/reset");
    view.composer.emit("change", cx);
    view.sendMessage(cx);
    await Promise.all(tasks);
    view.composer.set_value("next question");
    view.composer.emit("change", cx);
    const text = "Claude Code v2.1.339\n❯ /clear\n────────────\n❯\n────────────\n? for shortcuts";
    view.sync.applyScreen(conv, active, { text }, null, cx);
    if (when !== "before") view.syncDraftSession(cx);
    const lookup = when === "unrelated" ? {} : view.sync.lookupFor(conv, active, true);
    view.sync.applySession(conv, active, lookup, { ok: true, sessionId: "s2", messages: [] }, cx);
    view.syncDraftSession(cx);
    assert.equal(view.composer.value(), when === "unrelated" ? "" : "next question", when);
    assert.equal(view.draftStore.draft("t1")?.value, when === "unrelated" ? undefined : "next question", when);
    view.draftStore.bind("t1", "claude", null);
    assert.equal(view.draftStore.draft("t1")?.value, when === "unrelated" ? "next question" : undefined, when);
  }
});

await test("a reset cannot adopt text from a resumed chat, another editor, a failed send or an unrelated command", async () => {
  for (const reason of ["resume", "another editor", "failed", "status", "switched tab", "external reset", "another reset"]) {
    const { view, cx, tasks, active, conv } = chat();
    const store = view.draftStore;
    store.bind("t1", "claude", "s1");
    if (reason !== "external reset") {
      if (reason === "failed") fixture.beforeSend = () => ({ code: 1, stdout: "", stderr: "refused" });
      view.messageTarget = view.actionSnapshot(active);
      view.composer.set_value(reason === "status" ? "/status" : "/clear");
      view.composer.emit("change", cx);
      view.sendMessage(cx);
      await Promise.all(tasks);
    }
    if (reason === "another editor") {
      const peer = new ComposerState(memory(), store.updates);
      peer.bind("t1", "claude", "s1");
      peer.saveDraft("t1", "other editor", null);
    } else {
      view.composer.set_value("existing conversation only");
      view.composer.emit("change", cx);
    }
    if (reason === "switched tab") {
      view.switchTarget(null, cx);
      view.switchTarget("t1", cx);
    }
    if (reason === "resume") {
      conv.clear(null);
      conv.session = { id: "s2", messages: [{ role: "user", text: "resumed" }] };
    } else {
      if (reason === "another reset") conv.startOver(active.turn, []);
      conv.startOver(active.turn, []);
    }
    view.syncDraftSession(cx);
    assert.equal(view.composer.value(), "", reason);
    assert.equal(store.draft("t1"), null, reason);
    store.bind("t1", "claude", "s1");
    assert.equal(store.draft("t1")?.value, reason === "another editor" ? "other editor" : "existing conversation only", reason);
  }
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

await test("an interrupted screen read keeps the draft, and retrying after a fresh read sends just once", async () => {
  const { view, cx, tasks, calls, active, conv } = chat();
  conv.session = { id: "s1", raw: {}, messages: [], rev: "1", processId: 5 };
  const hc = fixture.hc;
  const text = "他にもバグは無さそうですか？";
  view.composer.set_value(text);
  view.messageTarget = view.actionSnapshot(active);
  fixture.hc = (args) => (args[0] === "read" ? { code: 0, stdout: '{"text":' } : hc(args));
  view.sendMessage(cx);
  await Promise.all(tasks);
  assert.equal(view.composer.value(), text);
  assert.match(view.sendErrors.get("t1") ?? "", /terminal response/i);
  assert.deepEqual(
    calls.filter((args) => args[0] === "send"),
    [],
  );
  fixture.hc = hc;
  view.messageTarget = view.actionSnapshot(active);
  view.sendMessage(cx);
  while (tasks.length) await Promise.all(tasks.splice(0));
  assert.equal(view.entryOf("t1").sessionId, "s1");
  assert.equal(view.sendErrors.get("t1"), undefined);
  assert.deepEqual(
    calls.filter((args) => args[0] === "send"),
    [["send", "--if", "idle", "--", "t1", text]],
  );
  assert.equal(view.composer.value(), "");
});

await test("long messages are staged before checking the destination and are never replayed after losing the reply", async () => {
  for (const outcome of ["ok", "switched", "native draft", "no acknowledgement", "write failed", "truncated setup"]) {
    const { view, cx, tasks, calls, active, term } = chat();
    const text = '"テスト🌷"'.repeat(4000);
    const events: string[] = [];
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    const hc = fixture.hc;
    fixture.hc = (args) => {
      if (args[0] === "read") {
        events.push("check");
        if (outcome === "native draft") return ok("────────────\n❯ draft\n────────────\n? for shortcuts");
      }
      return hc(args);
    };
    fixture.writeTextFile = (path, body, previous) => {
      assert.deepEqual([path, body === text, previous], ["/tmp/fixture/0", true, null]);
      events.push("stage");
      if (outcome === "switched") term.foreground.pid++;
      if (outcome === "write failed") throw new Error("No space");
    };
    fixture.exec = (args) => {
      assert.ok(!args.includes(text));
      if (args.at(-1)?.includes("mkdtemp")) return ok(outcome === "truncated setup" ? '"/tmp/fix' : '"/tmp/fixture"');
      if (args.at(-1) === "/tmp/fixture") events.push("cleanup");
      else {
        assert.equal(args.at(-5), "test-server");
        const { cancel, ...recipient } = JSON.parse(required(args.at(-4)));
        assert.match(cancel, /^\/tmp\/herdr-cancel-/);
        assert.deepEqual(recipient, { pid: 5, created_ms: 1, app: "claude", name: "claude", turn: 3, state: "idle" });
        assert.deepEqual(JSON.parse(required(args.at(-3))), { terminal: "t1", force: false, if: "idle" });
        assert.deepEqual(args.slice(-2), ["/tmp/fixture", "1"]);
        events.push("send");
        if (outcome === "no acknowledgement") throw new Error("Lost the core");
        return ok("delivered");
      }
      return ok("");
    };
    view.composer.set_value(text);
    view.messageTarget = view.actionSnapshot(active);
    view.sendMessage(cx);
    await Promise.all(tasks);
    assert.equal(
      calls.some((args) => args[0] === "send"),
      false,
    );
    const didSend = outcome === "ok" || outcome === "no acknowledgement";
    assert.equal(events.filter((e) => e === "send").length, didSend ? 1 : 0, outcome);
    if (didSend) assert.deepEqual(events.slice(0, 3), ["stage", "check", "send"]);
    if (outcome === "truncated setup") {
      assert.ok(!events.includes("stage"));
      assert.match(view.sendErrors.get("t1") ?? "", /Invalid or incomplete message setup response/);
    } else if (outcome !== "ok") assert.ok(events.includes("cleanup"));
    assert.ok(view.composer.value() === (outcome === "ok" ? "" : text), outcome);
  }
});

await test("a multi-file prompt reaches one send only after every UTF-8 part was written", async () => {
  const size = Math.floor((1 << 20) / 3);
  const text = "日".repeat(size - 1) + "🌷" + "語".repeat(size) + "\r\n終";
  for (const outcome of ["sent", "partial write", "switched"]) {
    const { view, cx, tasks, active, term } = chat();
    const parts: string[] = [];
    let sends = 0,
      cleanup = 0;
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    fixture.writeTextFile = (path, body, expected) => {
      assert.equal(path, "/tmp/fixture/" + parts.length);
      assert.equal(expected, null);
      assert.ok(Buffer.byteLength(body) <= 1 << 20);
      assert.equal(Buffer.from(body).toString(), body);
      parts.push(body);
      if (parts.length === 2 && outcome === "partial write") throw new Error("No space");
      if (parts.length === 3 && outcome === "switched") term.foreground.pid++;
    };
    fixture.exec = (args) => {
      if (args.at(-1)?.includes("mkdtemp")) return ok('"/tmp/fixture"');
      const folder = args.indexOf("/tmp/fixture");
      if (folder === args.length - 1) {
        assert.equal(args[folder - 1], String(parts.length));
        cleanup++;
      } else {
        assert.equal(args[folder + 1], String(parts.length));
        assert.equal(parts.join(""), text);
        sends++;
        return ok("delivered");
      }
      return ok("");
    };
    view.composer.set_value(text);
    view.messageTarget = view.actionSnapshot(active);
    view.sendMessage(cx);
    await Promise.all(tasks);
    assert.equal(parts.length, outcome === "partial write" ? 2 : 3, outcome);
    assert.deepEqual([sends, cleanup], outcome === "sent" ? [1, 0] : [0, 1], outcome);
    assert.ok(view.composer.value() === (outcome === "sent" ? "" : text), outcome);
  }
});

await test("a turn finishing between render, click and the last screen read delivers a follow-up exactly once", async () => {
  const text = "他にもバグは無さそうですか？";
  for (const timing of ["before click", "during setup", "during read"]) {
    for (const state of ["done", "idle"]) {
      const { view, cx, tasks, calls, active, conv, term } = chat("working");
      view.composer.set_value(text);
      view.messageTarget = view.actionSnapshot(active);
      const finish = () => {
        term.turn++;
        active.turn = term.turn;
        active.status = term.status = term.report.state = state;
      };
      if (timing === "before click") finish();
      if (timing === "during read") {
        const hc = fixture.hc;
        fixture.hc = (args) => {
          if (args[0] === "read" && term.turn === 3) finish();
          return hc(args);
        };
      }
      view.sendMessage(cx);
      if (timing === "during setup") finish();
      await Promise.all(tasks);
      assert.deepEqual(
        calls.filter((args) => args[0] === "send"),
        [["send", ...(state === "idle" ? ["--if", "idle"] : []), "--", "t1", text]],
        timing + " " + state,
      );
      const beforeSend = calls.slice(
        0,
        calls.findIndex((args) => args[0] === "send"),
      );
      assert.equal(beforeSend.filter((args) => args[0] === "read" && args[3] === "0").length, timing === "during read" ? 2 : 1);
      assert.equal(view.sendErrors.get("t1"), undefined);
      assert.equal(conv.receipts.length, 1);
      assert.equal(view.composer.value(), "");
    }
  }
});

await test("a turn finishing during the helper handshake requires a fresh check before the only write", async () => {
  const text = "他にもうバグは無さそうですか？";
  for (const step of [
    "done",
    "idle",
    "session",
    "pid",
    "menu",
    "same turn",
    "delayed",
    "delayed switch",
    "two turns",
    "lost receipt",
    "server error",
    "repeated",
    "command",
  ]) {
    const { view, cx, tasks, calls, active, conv, term } = chat("working");
    const prompt = step === "command" ? "/model" : text;
    view.composer.set_value(prompt);
    view.messageTarget = view.actionSnapshot(active);
    const seen: unknown[] = [];
    fixture.beforeSend = ({ state, turn }) => {
      seen.push([state, turn]);
      if (seen.length > 1 && step !== "repeated") return;
      if (step.startsWith("delayed")) {
        setImmediate(() => {
          if (step === "delayed switch") conv.entry = { sessionId: "changed" };
          active.turn = ++term.turn;
          active.status = term.status = term.report.state = "done";
        });
        return { code: 3, stdout: "turn_completed_before_send\n", stderr: "" };
      }
      if (step !== "same turn") term.turn += step === "two turns" ? 2 : 1;
      active.turn = term.turn;
      active.status = term.status = term.report.state = step === "idle" ? "idle" : "done";
      if (step === "pid") term.foreground.pid++;
      if (step === "session") conv.entry = { sessionId: "unrelated" };
      if (step === "menu") {
        const hc = fixture.hc;
        fixture.hc = (args) =>
          args[0] === "read" ? { code: 0, stdout: "────────────\n❯ Keep my text\n────────────\n? for shortcuts" } : hc(args);
      }
      if (step === "lost receipt") return { code: 0, stdout: "", stderr: "" };
      if (step === "server error") return { code: 1, stdout: '{"error":{"kind":"turn_completed_before_send"}}', stderr: "" };
      return { code: 3, stdout: "turn_completed_before_send\n", stderr: "" };
    };
    view.sendMessage(cx);
    await Promise.all(tasks);
    const allowed = step === "done" || step === "idle" || step === "delayed";
    assert.equal(calls.filter((args) => args[0] === "send").length, allowed ? 1 : 0, step);
    assert.deepEqual(seen[0], ["working", 3], step);
    assert.ok(seen.length <= 2, step);
    if (allowed) {
      assert.deepEqual(seen[1], [step === "idle" ? "idle" : "done", 4], step);
      const beforeWrite = calls.slice(
        0,
        calls.findIndex((args) => args[0] === "send"),
      );
      assert.deepEqual(
        beforeWrite.map((args) => args[0]),
        ["read", "read"],
      );
      assert.equal(view.sendErrors.get("t1"), undefined);
      assert.equal(conv.receipts.length, 1);
    }
    if (step !== "session") assert.equal(view.composer.value(), allowed ? "" : prompt, step);
  }
});

await test("a completed turn cannot authorize a new destination, a menu, a command or a stale reply", async () => {
  for (const reason of [
    "pid",
    "session",
    "terminal",
    "blocked",
    "another turn",
    "working",
    "menu",
    "command",
    "shell",
    "reply",
    "queued",
  ]) {
    const { view, active, calls, term, conv, cx } = chat("working");
    const request = view.actionSnapshot(active);
    term.turn++;
    active.status = term.status = term.report.state = "done";
    if (reason === "pid") term.foreground.pid++;
    if (reason === "session") conv.entry = { sessionId: "new" };
    if (reason === "terminal") term.created_ms++;
    if (reason === "blocked" || reason === "working") active.status = term.status = term.report.state = reason;
    if (reason === "another turn") term.turn++;
    if (reason === "menu") {
      const hc = fixture.hc;
      fixture.hc = (args) => (args[0] === "read" ? { code: 0, stdout: "────────────\n❯ draft\n────────────\n? for shortcuts" } : hc(args));
    }
    const text = reason === "command" ? "/model" : reason === "shell" ? " !pwd" : "continue";
    const action = { kind: reason === "reply" ? "reply" : "message", text, queued: reason === "queued" };
    await assert.rejects(view.verifiedAction(request, action, cx), /changed/i, reason);
    assert.deepEqual(
      calls.filter((args) => args[0] !== "read"),
      [],
      reason,
    );
  }
});

await test("a Pi launched without history can finish its turn during a remote read only in the same conversation", async () => {
  for (const scenario of ["same", "unknown", "ambiguous", "reset", "different mode", "resolved", "menu", "different process"]) {
    const { view, cx, calls, active, term } = chat("working");
    const argv = scenario === "unknown" ? ["pi"] : ["pi", "--no-session"];
    active.app = active.program.key = term.report.app = term.foreground.name = "pi";
    term.foreground.argv = argv;
    const conv = seed(
      view,
      active,
      { source: "terminal", sessionId: null },
      { lookup: { noSession: true, ambiguous: scenario === "ambiguous" } },
    );
    const request = view.actionSnapshot(active);
    const hc = fixture.hc;
    fixture.hc = (args) => {
      if (args[0] !== "read") return hc(args);
      calls.push(args);
      if (term.turn === request.turn) {
        term.turn++;
        active.status = term.status = term.report.state = "done";
        if (scenario === "reset") conv.startOver(term.turn, []);
        if (scenario === "different mode") term.foreground.argv = ["pi"];
        if (scenario === "resolved") conv.entry = { sessionId: "new" };
        if (scenario === "different process") term.foreground.pid++;
      }
      const text = "────────────\n" + (scenario === "menu" ? "draft" : "") + "\n────────────\n/tmp/qa\n0.8%/16k (auto)";
      return { code: 0, stdout: JSON.stringify({ text }) };
    };
    const result = view.verifiedAction(request, { kind: "message", text: "続き" }, cx);
    if (scenario === "same") {
      await result;
      assert.equal(calls.filter((args) => args[0] === "read").length, 2);
    } else await assert.rejects(result, /changed/i, scenario);
    assert.deepEqual(
      calls.filter((args) => args[0] === "send"),
      scenario === "same" ? [["send", "--", "t1", "続き"]] : [],
      scenario,
    );
  }
});

await test("the final screen owns the write even when a follow-up was already being checked", async () => {
  for (const outcome of ["terminal draft", "another completion", "no acknowledgement"]) {
    const { view, cx, tasks, calls, active, term } = chat("working");
    const reads: string[] = [];
    fixture.hc = async (args) => {
      calls.push(args);
      if (args[0] === "send") throw new Error("Connection lost");
      if (args[0] !== "read" || args[3] !== "0") return { code: 0, stdout: "" };
      reads.push(view.sendingTo.has("t1") ? "checking" : "refresh");
      if (reads.length === 1) {
        term.turn++;
        active.status = term.status = term.report.state = "done";
      } else if (reads.length === 2 && outcome === "another completion") term.turn++;
      const draft = reads.length >= 2 && outcome === "terminal draft" ? " terminal draft" : "";
      return { code: 0, stdout: JSON.stringify({ text: "────────────\n❯" + draft + "\n────────────\n? for shortcuts" }) };
    };
    view.messageTarget = view.actionSnapshot(active);
    view.composer.set_value("keep this draft");
    view.sendMessage(cx);
    while (tasks.length) await Promise.all(tasks.splice(0));
    assert.deepEqual(reads, ["checking", "checking", "refresh"], outcome);
    assert.equal(calls.filter((args) => args[0] === "send").length, outcome === "no acknowledgement" ? 1 : 0, outcome);
    assert.equal(view.composer.value(), "keep this draft");
    assert.match(view.sendErrors.get("t1") ?? "", outcome === "no acknowledgement" ? /confirm delivery/ : /changed/);
  }
});

await test("the drawer releases its current timer on close or outside dismissal", () => {
  for (const manual of [true, false]) {
    const { cx } = chat();
    const pending: { tick: Tick; cancelled: number }[] = [];
    const env = {
      ...cx,
      timer: {
        after: (_ms: number, tick: Tick) => {
          const row = { tick, cancelled: 0 };
          pending.push(row);
          return {
            cancel() {
              row.cancelled++;
            },
          };
        },
      },
    };
    const bar = new DrawerBar({ terminal: "t1", overlay: "o9", typed: "" }, env);
    required(pending.shift()).tick(env);
    assert.equal(pending.length, 1);
    if (manual) bar.close();
    bar.dispose();
    assert.equal(pending[0]?.cancelled, 1);
    assert.deepEqual(fixture.closed, manual ? ["o9"] : []);
  }
});

await test("a command that already started or finished a turn does not leave an empty drawer over the reply", async () => {
  for (const when of ["acknowledgement", "mount"]) {
    for (const change of ["working", "complete", "blocked", "replacement", "prior turn", "none"]) {
      const previous = change === "prior turn";
      const { view, active, cx, tasks, term, flush } = chat(previous ? "working" : "idle");
      function advance() {
        if (change === "complete" || previous) {
          term.turn++;
          term.status = term.report.state = "done";
        } else if (change === "working" || change === "blocked") term.status = term.report.state = change;
        else if (change === "replacement") term.foreground.pid++;
      }
      if (when === "acknowledgement")
        fixture.beforeSend = () => {
          advance();
          return { code: 0, stdout: "delivered", stderr: "" };
        };
      view.composer.set_value("/qaMore local");
      view.messageTarget = view.actionSnapshot(active);
      view.sendMessage(cx);
      await Promise.all(tasks);
      const keep = change === "none" || previous;
      const scenario = when + " " + change;
      if (when === "acknowledgement" && !keep) {
        assert.equal(fixture.overlays.length, 0, scenario);
        continue;
      }
      const props = required(fixture.overlays[0]?.layout.children[0]?.content.props);
      if (when === "mount") advance();
      mountDrawer(props, cx);
      flush();
      assert.deepEqual(fixture.closed, keep ? [] : ["o1"], scenario);
    }
  }
});

await test("the drawer types what the composer received through herdr-core and closes once the command starts a turn or the process changes", () => {
  const { term, calls } = chat();
  const lines = ["────────────", "❯", "────────────", "? for shortcuts"];
  fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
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

await test("a command menu survives completion of the reply in progress when it opened", () => {
  for (const next of ["working", "blocked", "another turn", "agent", "process", "terminal"]) {
    const { term, cx, flush } = chat("working");
    new DrawerBar({ terminal: "t1", overlay: "o5", typed: "" }, cx);
    flush();
    term.turn++;
    term.status = term.report.state = "done";
    flush();
    term.status = term.report.state = "idle";
    flush();
    assert.deepEqual(fixture.closed, [], next);
    if (next === "another turn") term.turn++;
    else if (next === "agent") term.report.app = "codex";
    else if (next === "process") term.foreground.pid++;
    else if (next === "terminal") term.created_ms++;
    else term.status = term.report.state = next;
    flush();
    assert.deepEqual(fixture.closed, ["o5"], next);
  }
});

await test("a drawer never follows a replacement process or a second turn finishing between ticks", () => {
  for (const next of ["idle", "blocked", "working", "replaced", "twice"]) {
    const { term, cx, flush } = chat("working");
    new DrawerBar({ terminal: "t1", overlay: "o6", typed: "" }, cx);
    term.turn += next === "twice" ? 2 : 1;
    if (next === "replaced") term.foreground.pid++;
    term.status = term.report.state = next === "blocked" || next === "working" ? next : "idle";
    flush();
    assert.deepEqual(fixture.closed, next === "idle" ? [] : ["o6"], next);
  }
});

await test("a drawer hands off the draft only after confirmed delivery to the same terminal editor", async () => {
  for (const scenario of [
    "delivered",
    "busy",
    "old process",
    "changed agent",
    "native draft",
    "missing screen",
    "refused",
    "disconnected",
  ]) {
    const { view, term, flush, cx, tasks, calls, conv } = chat();
    view.composer.set_value("/model");
    view.composer.emit("change", cx);
    flush();
    view.handleCommand("slash", cx);
    if (scenario === "busy") term.status = "blocked";
    const read = Promise.withResolvers<void>();
    fixture.hc = async (args) => {
      if (args[0] === "read") {
        await read.promise;
        if (scenario === "missing screen") return { code: 1, stdout: "" };
        const value = scenario === "native draft" ? "unfinished" : "";
        return { code: 0, stdout: ["──────────", "❯ " + value, "──────────", "? for shortcuts"].join("\n") };
      }
      calls.push(args);
      if (scenario === "disconnected") throw new Error("disconnect");
      return { code: scenario === "refused" ? 1 : 0, stdout: "" };
    };
    new DrawerBar({ terminal: "t1", overlay: "o1", typed: "/model" }, cx);
    if (scenario === "old process") term.foreground = { ...term.foreground, pid: 99 };
    read.resolve();
    await Promise.all(tasks);
    if (scenario === "changed agent") conv.epoch++;
    for (const command of fixture.runs) {
      assert.ok(Array.isArray(command));
      view.handleCommand(String(command[0]).slice("agent-chat.".length), cx);
    }
    assert.equal(view.composer.value(), scenario === "delivered" ? "" : "/model", scenario);
    const skipped = ["busy", "old process", "native draft", "missing screen"].includes(scenario);
    assert.deepEqual(calls, skipped ? [] : [["keys", "t1", "/", "m", "o", "d", "e", "l"]], scenario);
  }
});

await test("a remote command acknowledgement outlives the drawer, including dismissal before dispatch", async () => {
  const rule = "─".repeat(20);
  for (const scenario of ["in flight", "before ready", "typed", "undelivered"]) {
    const { view, cx, tasks, calls, commands } = chat();
    view.handleCommand("slash", cx);
    const ack = Promise.withResolvers<void>();
    const rows = (value: string) => [rule, "❯ " + value, rule, "? for shortcuts"];
    let value = "";
    fixture.terminalRows = () => ({ total: 4, rows: rows(value).map((text) => ({ cells: [{ text }], wrapped: false })) });
    fixture.hc = async (args) => {
      if (args[0] === "read") return { code: 0, stdout: JSON.stringify({ text: rows(value).join("\n") }) };
      calls.push(args);
      if (args.at(-1) === "/") {
        await ack.promise;
        if (scenario === "undelivered") return { code: 1, stdout: "" };
        value = scenario === "typed" ? "/model" : "/";
      } else value = "";
      return { code: 0, stdout: "" };
    };
    fixture.mount = (id) => {
      view.handleCommand("command-ready-other", cx);
      assert.equal(calls.length, 0);
      if (scenario !== "before ready") view.handleCommand("command-ready-" + id, cx);
    };
    const bar = new DrawerBar(
      { terminal: "t1", overlay: "o1", typed: "/" },
      {
        timer: cx.timer,
        spawn: () => assert.fail("the host cancels drawer tasks on close"),
      },
    );
    bar.dispose();
    view.handleCommand("command-ready-o1", cx);
    ack.resolve();
    await Promise.all(tasks);
    await commands();
    assert.deepEqual(
      calls.flatMap((args) => args.slice(2)),
      scenario === "before ready" ? [] : scenario === "in flight" ? ["/", "end", "ctrl+u"] : ["/"],
    );
    assert.equal(value, scenario === "typed" ? "/model" : "");
  }
});

await test("drawer teardown removes only its own slash in the same editor, including when an earlier response finished", async () => {
  const rule = "─".repeat(20);
  for (const scenario of [
    "empty",
    "early dismissal",
    "draft",
    "existing",
    "turn",
    "process",
    "status",
    "menu",
    "missing",
    "done to idle",
    "previous reply",
    "replacement reply",
    "reopened",
  ]) {
    const working = scenario.endsWith(" reply");
    const { view, cx, tasks, calls, term, commands } = chat(working ? "working" : scenario === "done to idle" ? "done" : "idle");
    view.handleCommand("slash", cx);
    let value = scenario === "existing" ? "/" : "";
    const lines = () => [rule, "❯ " + value, rule, "? for shortcuts"];
    const hc = fixture.hc;
    fixture.hc = async (args) =>
      args[0] === "read"
        ? { code: 0, stdout: JSON.stringify({ text: scenario === "menu" ? "Select model" : lines().join("\n") }) }
        : hc(args);
    fixture.terminalRows = () => ({
      total: 4,
      rows: lines().map((text) => ({ cells: [{ text }], wrapped: false })),
    });
    const bar = new DrawerBar({ terminal: "t1", overlay: "o1", typed: "/" }, cx);
    const early = scenario === "early dismissal";
    if (early) {
      bar.dispose();
      value = "/";
    }
    await Promise.all(tasks);
    if (early) await commands();
    if (early) assert.deepEqual(calls.at(-1), ["keys", "t1", "end", "ctrl+u"]);
    value = scenario === "draft" ? "/mod" : "/";
    if (working) {
      term.turn++;
      term.status = term.report.state = "done";
      if (scenario === "replacement reply") term.foreground.pid++;
    }
    if (scenario === "turn") term.turn++;
    if (scenario === "process") term.foreground.pid++;
    if (scenario === "status") term.status = "blocked";
    if (scenario === "done to idle") term.status = term.report.state = "idle";
    if (scenario === "reopened") view.handleCommand("slash", cx);
    fixture.terminalRows = () => null;
    if (scenario === "missing") fixture.terminals = [];
    bar.dispose();
    bar.dispose();
    await commands();
    const expected = scenario === "existing" ? [] : [["keys", "t1", "/"]];
    if (scenario === "empty" || early || scenario === "done to idle" || scenario === "previous reply")
      expected.push(["keys", "t1", "end", "ctrl+u"]);
    assert.deepEqual(calls, expected, scenario);
  }
});

await test("clearing a command keeps keyboard focus in the composer, while active choices retain their keys", async () => {
  for (const [surface, action, expected] of [
    ["editor", { kind: "clear-command" }, ["editor"]],
    ["editor", { kind: "key", key: "escape" }, ["editor"]],
    ["editor", { kind: "pi-latest" }, ["editor"]],
    ["choices", { kind: "key", key: "escape" }, ["choices"]],
    ["choices", { kind: "option", index: 0 }, ["choices"]],
    ["editor", { kind: "interrupt" }, []],
  ] as const) {
    const { view, active, cx, tasks } = chat();
    const focused: string[] = [];
    Object.assign(view.composer, { focus: () => focused.push("editor") });
    Object.assign(view, {
      controlFocus: { addr: active.address, surface },
      handle: { focus: () => focused.push("choices") },
      verifiedAction: async () => ({ code: 0 }),
      refresh: () => {},
    });
    view.runUserAction(cx, active, action);
    await Promise.all(tasks);
    assert.deepEqual(focused, expected, action.kind);
  }
});

await test("a quick send waits for the verified lone slash and the core draft hold to clear", async () => {
  for (const scenario of ["same", "delayed", "stale", "edited", "changed", "failed", "earlier draft", "after clear"]) {
    const { view, cx, active, conv, term, calls, tasks } = chat();
    view.handleCommand("slash", cx);
    let value = scenario === "earlier draft" ? "/mode" : "/";
    let pending = false;
    const screen = () => ["Earlier answer", "────────────", "❯ " + value, "────────────", "? for shortcuts"].join("\n");
    const rows = screen()
      .split("\n")
      .map((text) => ({ cells: [{ text }], wrapped: false }));
    fixture.terminalRows = () => ({ total: rows.length, rows });
    conv.viewTrust.checkedAt = Date.now();
    view.sync.applyScreen(conv, active, { text: screen() }, null, cx);
    assert.equal(view.waitingForChoice(active), true);
    const live = Promise.withResolvers<void>();
    const hc = fixture.hc;
    fixture.hc = async (args) => {
      if (args[0] === "read") {
        await live.promise;
        const text = screen();
        if (pending && scenario === "delayed") value = "";
        return { code: 0, stdout: JSON.stringify({ text }) };
      }
      if (args[0] === "keys") {
        if (scenario === "failed") return { code: 1, stdout: "" };
        pending = scenario === "delayed" || scenario === "stale";
        if (!pending) value = scenario === "after clear" ? "more text" : "";
      }
      return hc(args);
    };
    view.handleCommand("command-closed-o1", cx);
    view.messageTarget = view.actionSnapshot(active);
    view.composer.set_value("quick 🌸");
    view.sendMessage(cx);
    view.sendMessage(cx);
    assert.equal(calls.length, 0);
    if (scenario === "changed") term.turn++;
    if (scenario === "edited") value = "/model";
    live.resolve();
    await Promise.all(tasks);
    const sent = scenario === "same" || scenario === "delayed";
    const cleared = calls.filter((args) => args[0] === "keys");
    assert.ok(cleared.length <= 1);
    if (sent) assert.deepEqual(cleared, [["keys", "t1", "end", "ctrl+u"]]);
    assert.deepEqual(
      calls.filter((args) => args[0] === "send"),
      sent ? [["send", "--if", "idle", "--", "t1", "quick 🌸"]] : [],
      scenario,
    );
    assert.equal(view.composer.value(), sent ? "" : "quick 🌸", scenario);
    if (scenario === "edited" || scenario === "earlier draft") assert.notEqual(value, "");
  }
});

await test("the command drawer recognizes the empty Copilot truecolor frame without appending to its native input", async () => {
  for (const value of ["", "unfinished", "first\n┃ second"]) {
    const { cx, tasks, calls, term } = chat();
    term.report.app = "copilot";
    term.foreground.name = "MainThread";
    const lines = ["╻▄▄▄▄▄▄▄▄▄▄", ...("┃ " + value).trimEnd().split("\n"), "╹▀▀▀▀▀▀▀▀▀▀", " Interactive · Manual Approval"];
    fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
    const bar = new DrawerBar({ terminal: "t1", overlay: "o1", typed: "/" }, cx);
    await Promise.all(tasks);
    assert.deepEqual(calls, value ? [] : [["keys", "t1", "/"]]);
    bar.close();
  }
});

await test("the drawer reads a narrow Copilot prompt above a configured status without appending to native text", async () => {
  for (const value of ["", "unfinished", "Execute shell command"]) {
    const { cx, tasks, calls, term } = chat();
    term.report.app = "copilot";
    term.foreground.name = "MainThread";
    const lines = [
      "╻" + "▄".repeat(27),
      ("┃ " + value).trimEnd(),
      "╹" + "▀".repeat(27),
      " Interactive     qa-copilot",
      " One",
      " Two 日本語",
      " Three",
    ];
    fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
    const bar = new DrawerBar({ terminal: "t1", overlay: "o1", typed: "/", copilotStatusLine: true }, cx);
    await Promise.all(tasks);
    assert.deepEqual(calls, value ? [] : [["keys", "t1", "/"]]);
    bar.close();
  }
});

await test("the command drawer respects the monochrome Copilot prompt and Vim mode under a sidebar", async () => {
  for (const [mode, marker, canOpen] of [
    ["INSERT", "Start of Prompt Indicator", true],
    ["INSERT", "Start of Prompt Indicator private", false],
    ["NORMAL", "❯", false],
  ] as const) {
    const { cx, tasks, calls, term } = chat();
    term.report.app = "copilot";
    term.foreground.name = "MainThread";
    const raw = [
      "  Current   Sessions",
      "────────────",
      marker,
      "────────────",
      " -- " + mode + " -- · ← use sidebar · → close sidebar · ? sidebar help     demo",
    ];
    const left = [" Sorted: Recent", "", "  ●  Example", "     ⎇ main"];
    const lines = raw.map((line, i) => (left[i] ?? "").padEnd(28) + "│" + line);
    fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
    const bar = new DrawerBar({ terminal: "t1", overlay: "o1", typed: "/" }, cx);
    await Promise.all(tasks);
    assert.deepEqual(calls, canOpen ? [["keys", "t1", "/"]] : mode === "NORMAL" ? [["read", "--json", "--lines", "0", "t1"]] : []);
    bar.close();
  }
});

await test("a second child during shell startup keeps Chat off only until Codex owns the terminal", async () => {
  const { active, view, cx, flush, tasks } = chat();
  Object.assign(active, { app: "codex", launcher: { kind: "shell", pid: 5, app: "codex" }, foregroundName: "bash" });
  let calls = 0;
  fixture.exec = (args) => {
    assert.equal(args.at(-1), "/proc/5/stat");
    calls++;
    if (calls === 1) throw new Error("temporarily unavailable");
    return calls < 3 ? { code: 1, stdout: "" } : { code: 0, stdout: "43\n" };
  };
  assert.equal(view.checkingAgentChild(active, cx), true);
  for (let i = 1; i <= 4; i++) {
    flush();
    await Promise.all(tasks);
    assert.equal(view.checkingAgentChild(active, cx), false);
    assert.equal(view.preferredChild(active), i < 3 ? "main" : "chat");
    assert.equal(calls, Math.min(i, 3));
  }
});

await test("a retry cannot claim the next shell or keep probing a tab that lost focus", async () => {
  const { active, view, cx, tasks, flush } = chat();
  Object.assign(active, { app: "codex", launcher: { kind: "shell", pid: 5, app: "codex" } });
  let calls = 0;
  fixture.exec = () => (++calls === 1 ? { code: 1, stdout: "" } : { code: 0, stdout: "77\n" });
  assert.equal(view.checkingAgentChild(active, cx), true);
  flush();
  await Promise.all(tasks);
  const next = { ...active, address: "t2" };
  view.resolveActiveTarget = () => ({ active: next });
  flush();
  await Promise.all(tasks);
  assert.equal(calls, 1);
  assert.equal(view.preferredChild(next), "main");
  assert.equal(view.checkingAgentChild(next, cx), true);
  flush();
  await Promise.all(tasks);
  assert.equal(view.preferredChild(next), "chat");
  assert.equal(view.preferredChild(active), "main");
});

await test("a batch file keeps the native agent's identity for chat and both slash keys", async () => {
  for (const phase of ["missing", "replaced", "closed", "same"]) {
    const { cx, tasks, calls, term, view, commands, active, flush } = chat();
    term.report.app = "pi";
    term.foreground.name = "cmd.exe";
    term.foreground.argv = ["C:\\Windows\\System32\\cmd.exe", "/d", "/c", "C:\\test\\launch.cmd"];
    Object.assign(active, view.buildTargetRecord("t1"));
    let pid = phase === "missing" ? 0 : 5552;
    fixture.exec = async (args) => {
      assert.match(args.at(-1) ?? "", /ParentProcessId=5\b/u);
      await nextFrame();
      return { code: pid ? 0 : 1, stdout: pid ? pid + " pi.exe\r\n" : "" };
    };
    assert.equal(view.checkingAgentChild(active, cx), true);
    flush();
    await Promise.all(tasks);
    assert.equal(view.preferredChild(active), pid ? "chat" : "main");
    if (!pid) continue;
    Object.assign(active, view.buildTargetRecord("t1"));
    assert.equal(active.processId, 5552);
    const ready = (v: string) => ["────────────", v, "────────────", "C:\\project (main)", "0.0%/66k (auto)       qa-pi"];
    const hc = fixture.hc;
    fixture.hc = (args) => (args[0] === "read" ? { code: 0, stdout: JSON.stringify({ text: ready("/").join("\n") }) } : hc(args));
    fixture.terminalRows = () => ({ total: 5, rows: ready("").map((text) => ({ cells: [{ text }], wrapped: false })) });
    view.handleCommand("slash", cx);
    if (phase === "replaced") pid++;
    await Promise.all(tasks);
    const props = required(fixture.overlays[0]?.layout.children[0]?.content.props);
    const bar = mountDrawer(props, cx);
    await Promise.all(tasks);
    if (phase === "closed") pid = 0;
    fixture.terminalRows = () => ({ total: 5, rows: ready("/").map((text) => ({ cells: [{ text }], wrapped: false })) });
    bar.close();
    await commands();
    const keys = phase === "replaced" ? [] : ["/"];
    if (phase === "same") keys.push("end", "ctrl-u", "backspace");
    assert.deepEqual(
      fixture.typed,
      keys.map((key) => ["t1", key]),
      phase,
    );
    assert.deepEqual(calls, [], phase);
  }
});

await test("Claude with title updates disabled must own the script's terminal before Chat can open or type", async () => {
  const { view, cx, tasks, term, active, flush, calls, commands } = chat();
  Reflect.deleteProperty(term, "report");
  Reflect.deleteProperty(term, "status");
  term.foreground = { name: "bash", pid: 5, argv: ["/bin/bash", "--rcfile", "launch.sh", "-i"] };
  let owner = 64;
  let checks = 0;
  fixture.exec = (args) => {
    assert.ok(args.includes("app=claude"));
    assert.equal(args.at(-1), "/proc/5/stat");
    checks++;
    return { code: owner ? 0 : 1, stdout: owner ? owner + "\n" : "" };
  };
  const prompt = (value = "") => ["────────────", "❯ " + value, "────────────", "  ⏵⏵ auto mode on (shift+tab to cycle)"];
  let lines = ["unrelated shell$"];
  fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
  const update = () => Object.assign(active, view.buildTargetRecord(term.address));
  update();
  view.checkingAgentChild(active, cx);
  flush();
  await Promise.all(tasks);
  assert.equal(checks, 0);
  assert.equal(view.preferredChild(active), "main");
  lines = prompt();
  flush();
  await Promise.all(tasks);
  update();
  assert.equal(view.preferredChild(active), "chat");
  assert.equal(active.processId, 64);
  assert.equal(active.app, "claude");
  assert.equal(active.program.key, "claude");
  const snapshot = view.actionSnapshot(active);
  await view.verifiedAction(snapshot, { kind: "message", text: "こんにちは" }, cx);
  assert.deepEqual(
    calls.filter((a) => a[0] === "send"),
    [["send", "--", "t1", "こんにちは"]],
  );
  calls.length = 0;
  view.handleCommand("slash", cx);
  await Promise.all(tasks);
  const props = required(fixture.overlays[0]?.layout.children[0]?.content.props);
  fixture.props = { ...props, overlay: "o1" };
  const bar = new Chat();
  bar.init(fixture.props, cx);
  delete fixture.props;
  await Promise.all(tasks);
  const hc = fixture.hc;
  fixture.hc = (args) => (args[0] === "read" ? { code: 0, stdout: JSON.stringify({ text: prompt("/").join("\n") }) } : hc(args));
  lines = prompt("/");
  bar.close();
  await commands();
  assert.deepEqual(fixture.typed, [
    ["t1", "/"],
    ["t1", "end"],
    ["t1", "ctrl-u"],
  ]);
  assert.deepEqual(
    calls.filter((a) => a[0] === "keys"),
    [],
  );
  lines = [...lines, "QA shell> "];
  owner = 0;
  flush();
  await Promise.all(tasks);
  update();
  assert.equal(view.preferredChild(active), "main");
  await assert.rejects(view.verifiedAction(snapshot, { kind: "message", text: "do not deliver" }, cx), /changed/);
  assert.deepEqual(
    calls.filter((a) => a[0] === "send"),
    [],
  );
});

await test("a shell waiting on Codex needs live ownership for both slash keys", async () => {
  for (const phase of ["owned", "unconfirmed", "exited", "reflowing", "unreadable"]) {
    const { cx, tasks, calls, term, view, commands } = chat();
    term.report.app = "codex";
    term.foreground.name = term.foreground.argv[0] = "bash";
    let alive = phase !== "unconfirmed";
    fixture.exec = (args) => {
      if (args[0] === "-c") {
        assert.equal(args.at(-1), "72");
        return { code: phase === "reflowing" ? 2 : phase === "unreadable" ? 1 : 0, stdout: "" };
      }
      assert.equal(args.at(-1), "/proc/5/stat");
      assert.ok(args.includes("shell=1"));
      return { code: alive ? 0 : 1, stdout: alive ? "72\n" : "" };
    };
    const prompt = (value: string) => ["› " + value, "", "  gpt-5.4 default · /project"];
    fixture.terminalRows = () => ({
      total: 3,
      rows: prompt("Ask Codex to do anything").map((text) => ({ cells: [{ text }], wrapped: false })),
    });
    const hc = fixture.hc;
    fixture.hc = (args) => (args[0] === "read" ? { code: 0, stdout: JSON.stringify({ text: prompt("/").join("\n") }) } : hc(args));
    view.handleCommand("slash", cx);
    await Promise.all(tasks);
    const bar = mountDrawer(required(fixture.overlays[0]?.layout.children[0]?.content.props), cx);
    fixture.terminalRows = () => ({ total: 3, rows: prompt("/").map((text) => ({ cells: [{ text }], wrapped: false })) });
    if (phase === "exited") alive = false;
    bar.close();
    await commands();
    const keys = phase === "unconfirmed" ? [] : ["/"];
    if (phase === "owned") keys.push("end", "ctrl-u");
    assert.deepEqual(
      fixture.typed,
      keys.map((key) => ["t1", key]),
      phase,
    );
    assert.deepEqual(calls, [], phase);
  }
});

await test("closing a visible Codex command cannot erase the last key of a draft queued behind a redraw", async () => {
  const { cx, tasks, calls, term, view, commands } = chat();
  term.report.app = "codex";
  term.foreground.name = term.foreground.argv[0] = "codex";
  let checks = 0;
  fixture.exec = (args) => {
    checks++;
    assert.equal(args.at(-1), "5");
    return { code: 2, stdout: "" };
  };
  const hc = fixture.hc;
  fixture.hc = (args) =>
    args[0] === "read" ? { code: 0, stdout: JSON.stringify({ text: ["› /", "", "  gpt-5.4 default · /project"].join("\n") }) } : hc(args);
  fixture.terminalRows = () => ({
    total: 3,
    rows: ["› Ask Codex to do anything", "", "  gpt-5.4 default · /project"].map((text) => ({ cells: [{ text }], wrapped: false })),
  });
  view.handleCommand("slash", cx);
  await Promise.all(tasks);
  const bar = mountDrawer(required(fixture.overlays[0]?.layout.children[0]?.content.props), cx);
  fixture.terminalRows = () => ({
    total: 3,
    rows: ["› /", "", "  gpt-5.4 default · /project"].map((text) => ({ cells: [{ text }], wrapped: false })),
  });
  bar.close();
  await commands();
  assert.ok(checks > 0);
  assert.deepEqual(fixture.typed, [["t1", "/"]]);
  assert.deepEqual(
    calls.filter(([verb]) => verb === "keys"),
    [],
  );
});

await test("closing a minimal Grok command list distinguishes the prompt from its selected completion", async () => {
  for (const [header, value, clear, clipped] of [
    ["minimal · /help", "/", true],
    ["minimal · /help", "/", true, true],
    ["minimal · /help", "/model", false, true],
    ["minimal · /help", "/model", false],
    ["minimal · /help", "/new session", false],
    ["minimal · /help", "/\n─────────────\n❯ /old\nminimal · /help\n❯ /edited", false],
    ["⠴ Responding… 6.8s                              6.9s ⇣151", "/", true],
    ["⠹ Waiting for response… 0.3s     0.4s ⇣151", "/", true],
    ["⠹ Waiting for response… 0.3s     0.4s ⇣151", "/mo", false],
    ["Transcript text", "/", false],
  ] as const) {
    const working = !header.startsWith("minimal");
    const { view, cx, tasks, calls, term, commands } = chat(working ? "working" : "done");
    term.report.app = term.foreground.name = "grok";
    const lines = [
      "minimal · /help",
      "❯",
      clipped ? "Grok 4.6 (high) · auto-review · 1.3k…" : "Local QA · auto-review · 133 / 200k (0%) · ctrl+o transcript",
    ];
    fixture.terminalRows = () => ({ total: 3, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
    const hc = fixture.hc;
    const menu = clipped
      ? [
          "❯ /settings           Open the",
          "                      settings",
          "                      modal",
          " ↑/↓ navigate · enter confirm · esc c",
        ]
      : ["❯ /model  Switch model", " ↑/↓ navigate · enter confirm · esc cancel"];
    const text = [header, "❯ " + value, "─────────────", ...menu].join("\n");
    fixture.hc = (args) => (args[0] === "read" ? { code: 0, stdout: JSON.stringify({ text }) } : hc(args));
    view.handleCommand("slash", cx);
    await Promise.all(tasks);
    const bar = mountDrawer(required(fixture.overlays[0]?.layout.children[0]?.content.props), cx);
    const rows = text.split("\n").map((text) => ({ cells: [{ text }], wrapped: false }));
    fixture.terminalRows = () => ({ total: rows.length, rows });
    if (!working) term.status = term.report.state = "idle";
    bar.close();
    await commands();
    const expected = clear ? ["/", "end", "ctrl-u"] : ["/"];
    assert.deepEqual(
      fixture.typed,
      expected.map((key) => ["t1", key]),
      header + " " + value,
    );
    assert.deepEqual(calls, []);
  }
});

await test("a minimal Grok menu leaves only the drawer's own lone slash eligible for a quick send", async () => {
  for (const value of ["/", "/model"]) {
    const { view, cx, active, term, tasks } = chat();
    active.app = active.program.key = term.report.app = term.foreground.name = "grok";
    const { conv } = view.store.sync(active);
    view.handleCommand("slash", cx);
    const text = [
      "Earlier answer",
      "minimal · /help",
      "❯ " + value,
      "─────────────",
      "❯ /model  Switch model",
      " ↑/↓ navigate · enter confirm · esc cancel",
    ].join("\n");
    view.sync.applyScreen(conv, active, { text }, null, cx);
    assert.equal(view.waitingForChoice(active), true);
    view.handleCommand("command-closed-o1", cx);
    assert.equal(view.waitingForChoice(active), value !== "/");
    await Promise.all(tasks);
  }
});

await test("the command drawer only inserts a slash in an empty compact OpenCode prompt on a live agent", async () => {
  for (const [name, value] of [
    ["opencode.exe", "unfinished"],
    ["-zsh", ""],
    ["opencode.exe", ""],
  ] as const) {
    const { cx, tasks, calls, term } = chat();
    term.report.app = "opencode";
    term.foreground.name = name;
    const lines = [" ┃", " ┃ " + value, " ┃", " ┃ QA Demo", " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀", " /…/repo"];
    fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
    const bar = new DrawerBar({ terminal: "t1", overlay: "o1", typed: "/" }, cx);
    await Promise.all(tasks);
    assert.deepEqual(calls, name === "opencode.exe" && !value ? [["keys", "t1", "/"]] : []);
    bar.close();
  }
});

await test("a slash cannot reach a native OpenCode modal over an idle composer", async () => {
  for (const modal of [
    ["     Search sessions in demo       esc", "", "     Today", " ┃ ▪ Earlier", "     all projects   pin/unpin ctrl+f"],
    ["     Search mode  esc", "     Recent", " ┃ ▪ QA Two", "       favorite", "       ctrl+f"],
    ["     Search comm  esc", "", "     Suggested", " ┃   Sw ctrl+x l", "     Ne ctrl+x n"],
    ["     Rename session    esc", "", "     Initial title", "              Submit"],
  ]) {
    const { cx, tasks, calls, term } = chat();
    term.report.app = term.foreground.name = "opencode";
    const lines = [...modal, "", " ┃", " ┃", " ┃", " ┃ QA Demo", " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀", " /…/repo"];
    fixture.terminalRows = () => ({ total: lines.length, rows: lines.map((text) => ({ cells: [{ text }], wrapped: false })) });
    const hc = fixture.hc;
    fixture.hc = async (args) => (args[0] === "read" ? { code: 0, stdout: JSON.stringify({ text: lines.join("\n") }) } : hc(args));
    const bar = new DrawerBar({ terminal: "t1", overlay: "o1", typed: "/" }, cx);
    await Promise.all(tasks);
    assert.deepEqual(calls, [], modal[0]);
    bar.close();
  }
});

await test("OpenCode command completion rows do not mask a lone slash or erase a longer draft", async () => {
  for (const draft of ["/", "/model", "a note"]) {
    const { view, cx, tasks, calls, term, commands } = chat();
    term.report.app = "opencode";
    view.handleCommand("slash", cx);
    const editor = (value: string) => ["  ┃", "  ┃  " + value, "  ┃", "  ┃  Build · Local", "  ╹▀▀▀▀▀▀▀▀▀▀", " /repo    ctrl+p commands"];
    fixture.terminalRows = () => ({ total: 6, rows: editor("").map((text) => ({ cells: [{ text }], wrapped: false })) });
    const hc = fixture.hc;
    const text = ["  ┃", "  ┃  previous prompt", "  ┃", "  ┃ /diff   Open diff viewer    ┃", ...editor(draft)].join("\n");
    fixture.hc = async (args) => (args[0] === "read" ? { code: 0, stdout: JSON.stringify({ text }) } : hc(args));
    const bar = new DrawerBar({ terminal: "t1", overlay: "o1", typed: "/" }, cx);
    await Promise.all(tasks);
    bar.dispose();
    await commands();
    const expected = [["keys", "t1", "/"]];
    if (draft === "/") expected.push(["keys", "t1", "end", "ctrl+u"]);
    assert.deepEqual(calls, expected);
  }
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
