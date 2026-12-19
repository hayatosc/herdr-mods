import { required } from "./required.ts";
import { messageFixture, nextFrame } from "./message-fixture.ts";
import type { SyncModule, Task, Tick } from "./native-types.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { loadNativeView, seed, setEntry } from "./native-view.ts";
import { ComposerState } from "../mods/agent-chat/chat/composer-state.ts";

const Chat = await loadNativeView(`
  export class View {}
  export const terminals = () => globalThis.fixture.terminals ?? [], agents = () => globalThis.fixture.agents ?? [];
  export const panes = () => globalThis.fixture.panes ?? [], spaces = () => globalThis.fixture.spaces ?? [], checking = () => false;
  export const focused = () => globalThis.fixture.focus, props = () => globalThis.fixture.props ?? {},
    layout = () => globalThis.fixture.layout, run = (name, args) => globalThis.fixture.run(name, args);
  ${messageFixture}
  export const pickFiles = opts => globalThis.fixture.pick(opts), hc = args => args[0]==="server"?serverInfo:globalThis.fixture.hc(args);
  export const exec = async (bin, args, options) => messageResult(bin,args,options?.timeout) ?? globalThis.fixture.exec(bin, args, options);
  export const settings = () => globalThis.fixture.settings ?? {};
  export let div, image, svg, h_flex, v_flex, TextView, TextareaState, Textarea, ScrollHandle, Input, InputState,
    knownAgents, theme, closeOverlay, nextCommand;
  export const window = () => globalThis.fixture.window ?? { active: true };
`);
type Fixture = {
  focus?: { tab?: string; pane?: string | null; terminal?: string | null };
  panes?: ({ focused?: boolean } & Record<string, unknown>)[];
  terminals?: ({ address: string; foreground?: { name: string; pid?: number; argv?: string[] }; labels?: Record<string, string> } & Record<
    string,
    unknown
  >)[];
  props?: object;
  pick?: (options: object) => unknown;
  hc?: (args: string[]) => unknown;
  exec?: (bin: string, args: string[], options: { on?: string; cwd?: string }) => unknown;
  run?: (name: string, args: object) => unknown;
  [key: string]: unknown;
};

await test("native shells and TUIs keep their pane, including after an agent leaves or the selected split changes", () => {
  const chat = new Chat();
  const pi = { key: "pi", agent: true };
  const shell = { key: "shell", shell: true };
  const fixture: Fixture = {
    spaces: [{ id: "sp", active: true, tabs: [{ id: "tb", active: true }] }],
    panes: [
      { tab: "tb", terminal: "t1", program: pi },
      { tab: "tb", terminal: "t2", program: shell, focused: true },
    ],
    terminals: [
      { address: "t1", foreground: { name: "node", pid: 1 } },
      { address: "t2", foreground: { name: "zsh", pid: 2 } },
    ],
    focus: { tab: "tb", terminal: "t2" },
    run: (name, args) => {
      calls.push([name, args]);
    },
  };
  Object.assign(globalThis, { fixture });
  const calls: unknown[] = [];
  assert.equal(required(chat.resolveActiveTarget().active).address, "t2");
  assert.equal(chat.preferredChild(chat.resolveActiveTarget().active), "main");
  chat.selectSplitPane("previous-tab", "t1", {});
  chat.selectSplitPane("tb", "t1", {});
  assert.deepEqual(calls, [["pane.focus", { terminal: "t1" }]]);
  required(fixture.focus).terminal = "t1";
  chat.currentAddress = "t1";
  let refocused = 0;
  chat.focusEditor = () => {
    refocused++;
  };
  chat.selectSplitPane("previous-tab", "t1", {});
  chat.selectSplitPane("tb", "t1", {});
  assert.equal(refocused, 1);
  assert.equal(calls.length, 1);
  assert.equal(chat.preferredChild(chat.resolveActiveTarget().active), "chat");
  for (const name of [
    "-zsh",
    "/usr/bin/vim",
    "/usr/bin/vim.basic",
    "nano",
    "/usr/bin/hx",
    "helix.exe",
    "micro",
    "emacsclient",
    "C:\\Windows\\pwsh.exe",
  ]) {
    required(required(required(fixture.terminals)[0]).foreground).name = name;
    assert.equal(chat.preferredChild(chat.resolveActiveTarget().active), "main");
  }
  assert.equal(chat.preferredChild({ address: "t1", program: { key: "htop" }, foregroundName: "htop" }), "main");
  const sticky = { address: "r/t4", app: "pi", program: pi, reportedAt: 110 };
  assert.equal(chat.preferredChild({ ...sticky, foregroundName: "python", processId: 5 }), "chat");
  assert.equal(chat.preferredChild({ ...sticky, foregroundName: "zsh", processId: 6 }), "main");
  assert.equal(chat.preferredChild({ ...sticky, foregroundName: "less", processId: 7 }), "main");
  assert.equal(chat.preferredChild({ ...sticky, foregroundName: "python", processId: 8, reportedAt: 120 }), "chat");
  assert.equal(chat.preferredChild({ address: "t1", program: { key: "codex" }, foregroundName: "codex" }), "chat");
  required(fixture.focus).terminal = null;
  required(required(fixture.panes)[1]).focused = false;
  required(fixture.panes).push({ tab: "tb", terminal: null, focused: true });
  assert.equal(chat.resolveActiveTarget().active, null);
});

await test("a split press moves the draft and caret before the next frame, keeping sends locked until confirmation", () => {
  const left = { address: "t1", app: "pi", program: { key: "pi", agent: true } };
  const right = { address: "t2", app: "codex", program: { key: "codex", agent: true } };
  const calls: unknown[] = [];
  const focus = { terminal: left.address };
  Object.assign(globalThis, {
    fixture: { props: { stack: "chat-stack" }, focus, run: (name: string, args: object) => calls.push([name, args]) },
  });
  const draftStore = new ComposerState(null);
  draftStore.saveDraft("t2", "右🌞尾", { start: 3, end: 3 });
  let value = "左";
  let range = { start: 1, end: 1 };
  let active = left;
  let focused = 0;
  const chat = Object.assign(new Chat(), {
    currentAddress: "t1",
    draftStore,
    resolveActiveTarget: () => ({ active, activeTabId: "tb", tabPanes: [left, right] }),
    buildTargetRecord: (address: string) => (address === left.address ? left : right),
    waitingForChoice: () => false,
    composer: {
      focus() {
        focused++;
      },
      value: () => value,
      set_value(v: string) {
        value = v;
        range = { start: 0, end: 0 };
      },
      selected_range: () => range,
      set_selected_range(r: typeof range) {
        range = r;
      },
    },
  });
  chat.selectSplitPane("tb", "t2", {});
  chat.selectSplitPane("tb", "t2", {});
  assert.deepEqual(calls, [["pane.focus", { terminal: "t2" }]]);
  assert.equal(value, "右🌞尾");
  assert.deepEqual(range, { start: 3, end: 3 });
  value = value.slice(0, range.start) + "A" + value.slice(range.end);
  range = { start: 4, end: 4 };
  chat.saveCurrentDraft();
  assert.equal(draftStore.draft("t1")?.value, "左");
  assert.equal(draftStore.draft("t2")?.value, "右🌞A尾");
  active = right;
  chat.sendMessage({});
  assert.equal(chat.sendErrors.size, 0);
  focus.terminal = right.address;
  const before = focused;
  chat.syncControlFocus(active, true, {}, true);
  chat.syncControlFocus(active, true, {});
  assert.equal(focused, before + 1);
  chat.selectSplitPane("tb", "t1", {});
  assert.equal(value, "左");
  assert.deepEqual(range, { start: 1, end: 1 });
});

await test("a split restores an answer immediately only for the current prompt in the same harness", async () => {
  const { controlEpoch }: SyncModule = await import(new URL("../mods/agent-chat/core/sync.ts", import.meta.url).href);
  const left = { address: "t1", app: "pi", program: { key: "pi", agent: true }, processId: 42, turn: 4, seq: 7, status: "blocked" };
  const right = { address: "t2", app: "codex", program: { key: "codex", agent: true } };
  const entry = {
    termParsed: { meta: { approvalKind: "pi-answer", approvalLines: ["Name a release"] }, controlEpoch: controlEpoch(left) },
  };
  Object.assign(globalThis, { fixture: { props: { stack: "chat-stack" }, focus: { terminal: "t1" }, run() {} } });
  for (const target of [left, { ...left, seq: 8 }, { ...left, processId: 43 }]) {
    const focused: string[] = [];
    function editor(name: string) {
      let value = "";
      let range = { start: 0, end: 0 };
      return {
        focus: () => focused.push(name),
        value: () => value,
        set_value: (text: string) => {
          value = text;
        },
        selected_range: () => range,
        set_selected_range: (r: typeof range) => {
          range = r;
        },
      };
    }
    const chat = Object.assign(new Chat(), {
      currentAddress: "t2",
      draftStore: new ComposerState(null),
      resolveActiveTarget: () => ({ active: right, activeTabId: "tb", tabPanes: [target, right] }),
      buildTargetRecord: () => target,
      handle: { focus: () => focused.push("controls") },
      composer: editor("message"),
      answerEditor: editor("answer"),
    });
    seed(chat, left, entry);
    chat.syncAnswer(left, entry, {});
    chat.answerEditor.set_value("回答🌸末");
    chat.answerEditor.set_selected_range({ start: 4, end: 4 });
    chat.syncAnswer(right, null, {});
    chat.answerEditor.set_value("");
    chat.selectSplitPane("tb", "t1", {});
    if (target === left) {
      chat.syncControlFocus(target, true, {}, true);
      assert.deepEqual(focused, ["answer", "answer"]);
      assert.equal(chat.answerEditor.value(), "回答🌸末");
      assert.deepEqual(chat.answerEditor.selected_range(), { start: 4, end: 4 });
    } else {
      assert.deepEqual(focused, ["controls"]);
      assert.equal(chat.answerEditor.value(), "");
    }
  }
});

await test("a provider error grouped under blocked is distinct from a real input request", () => {
  const chat = new Chat();
  const report = { app: "copilot", state: "error", msg: " Operation failed " };
  const fixture: Fixture = {
    props: { terminal: "t1" },
    agents: [{ address: "t1", status: "blocked" }],
    terminals: [{ address: "t1", report }],
  };
  Object.assign(globalThis, { fixture });
  assert.equal(chat.resolveActiveTarget().active?.status, "error");
  assert.equal(chat.resolveActiveTarget().active?.agentError, "Operation failed");
  report.state = "blocked";
  assert.equal(chat.resolveActiveTarget().active?.status, "blocked");
  assert.equal(chat.resolveActiveTarget().active?.agentError, null);
});

await test("a tab of mod panes only shows no chat, though focus still names another tab's agent", () => {
  const chat = new Chat();
  const pi = { key: "pi", agent: true };
  const fixture: Fixture = {
    spaces: [
      {
        id: "sp",
        active: true,
        tabs: [
          { id: "tb", active: false },
          { id: "review", active: true },
        ],
      },
    ],
    panes: [
      { pane: "p1", tab: "tb", terminal: "t1", program: pi, status: "working" },
      { pane: "p2", tab: "review", terminal: null, mod: "review", focused: true },
    ],
    terminals: [{ address: "t1", foreground: { name: "node", pid: 1 } }],
    focus: { tab: "review", pane: "p1", terminal: "t1" },
  };
  Object.assign(globalThis, { fixture });
  assert.equal(chat.resolveActiveTarget().active, null);
  assert.equal(chat.preferredChild(chat.resolveActiveTarget().active), "main");
  fixture.focus = { tab: "review", pane: null, terminal: "t9" };
  required(fixture.terminals).push({ address: "t9", foreground: { name: "node", pid: 9 } });
  assert.equal(required(chat.resolveActiveTarget().active).address, "t9");
});

await test("returning from the terminal restores keyboard focus once even when the hidden chat missed every frame", () => {
  const toggle = new Chat(),
    chat = new Chat();
  const active = { address: "t1", app: "pi", processId: 42, foregroundName: "pi", program: { agent: true } };
  const timers: Tick[] = [];
  const cx = { notify() {}, spawn() {}, timer: { after: (_ms: number, fn: Tick) => timers.push(fn) } };
  const layout = { id: "test-stack", active: "chat" };
  const fixture: Fixture = { props: { stack: layout.id }, layout, focus: { terminal: "t1" }, run: () => (layout.active = "chat") };
  Object.assign(globalThis, { fixture });
  let count = 0;
  Object.assign(chat, {
    currentAddress: active.address,
    handle: { is_focused: () => false },
    resolveActiveTarget: () => ({ active }),
    waitingForChoice: () => false,
    focusEditor: () => count++,
  });
  seed(chat, active);
  chat.listenForCommands(cx);
  toggle.resolveActiveTarget = () => ({ active });
  const frame = () => {
    chat.syncControlFocus(active, true, cx);
    timers.splice(0).forEach((cb) => cb(cx));
  };
  frame();
  frame();
  assert.equal(count, 1);
  toggle.rawChoices = new ComposerState(null);
  toggle.rawChoices.write("terminal-view", active.address, toggle.rawOwner(active));
  layout.active = "main";
  toggle.scheduleStackSync(layout, active, cx);
  toggle.switchStack("chat", cx);
  assert.equal(count, 2);
  frame();
  frame();
  assert.equal(count, 2);
  layout.active = "main";
  active.processId++;
  toggle.switchStack("chat", cx);
  assert.equal(count, 2);
  chat.close();
});

await test("the stack controller rechecks deferred selection, keeps explicit terminal choices by process, and leaves shells in the terminal", () => {
  const view = new Chat();
  view.rawChoices = new ComposerState(null);
  const shell = { address: "r/t2", program: { shell: true } };
  const agent = { address: "r/t1", app: "pi", processId: 88, program: { agent: true }, foregroundName: "pi" };
  let active: typeof shell | typeof agent = shell;
  const calls: unknown[] = [],
    timers: Tick[] = [];
  const stack = { id: "main-stack", active: "chat" };
  const fixture: Fixture = {
    layout: stack,
    run: (name, args) => {
      calls.push([name, args]);
      if (name === "layout.select") if ("child" in args && typeof args.child === "string") stack.active = args.child;
    },
  };
  Object.assign(globalThis, { fixture });
  view.resolveActiveTarget = () => ({ active });
  const cx = { notify() {}, timer: { after: (_delay: number, callback: Tick) => timers.push(callback) } };
  view.scheduleStackSync(stack, active, cx);
  view.scheduleStackSync(stack, active, cx);
  assert.equal(timers.length, 1);
  assert.deepEqual(calls, []);
  active = agent;
  required(timers.shift())(cx);
  assert.deepEqual(calls, []);
  active = shell;
  view.scheduleStackSync(stack, active, cx);
  required(timers.shift())(cx);
  assert.equal(stack.active, "main");
  const count = calls.length;
  view.switchStack("new", cx);
  view.switchStack("toggle", cx);
  assert.equal(calls.length, count);
  assert.equal(stack.active, "main");
  active = agent;
  view.scheduleStackSync(stack, active, cx);
  required(timers.shift())(cx);
  assert.equal(stack.active, "chat");
  view.switchStack("terminal", cx);
  assert.equal(stack.active, "main");
  assert.equal(view.preferredChild(shell), "main");
  assert.equal(view.preferredChild(agent), "main");
  assert.equal(view.preferredChild({ ...agent, address: "t1" }), "chat");
  assert.equal(view.preferredChild({ ...agent, processId: 99 }), "chat");
  view.switchStack("toggle", cx);
  assert.equal(view.preferredChild(agent), "chat");
  view.switchStack("terminal", cx);
  const before = calls.length;
  view.switchStack("chat", cx);
  view.switchStack("chat", cx);
  assert.equal(stack.active, "chat");
  assert.deepEqual(calls.slice(before), [["layout.select", { stack: stack.id, child: "chat" }]]);
});

await test("Files can address only the visible chat, including across a deferred tab or process switch", (t) => {
  const view = new Chat();
  const stack = { id: "main-stack", active: "chat" };
  const state = new Map<string, unknown>();
  const fixture = {
    layout: stack,
    props: { stack: stack.id },
    run: (_name: string, args: { child: string }) => {
      stack.active = args.child;
    },
  };
  Object.assign(globalThis, { fixture, testSharedState: state });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "testSharedState");
  });
  const first = { address: "r/t1", app: "pi", processId: 101, cwd: "/repo", status: "idle", program: { agent: true } };
  let active = first;
  const timers: Tick[] = [];
  const cx = { notify() {}, timer: { after: (_ms: number, callback: Tick) => timers.push(callback) } };
  const flush = () => {
    for (const timer of timers.splice(0)) timer(cx);
  };
  const insertions: string[] = [];
  Object.assign(view, {
    resolveActiveTarget: () => ({ active }),
    insertMention: (text: string) => insertions.push(text),
    rawChoices: new ComposerState(null),
    currentAddress: first.address,
  });
  seed(view, first);
  view.syncFilesPanel(first, cx);
  flush();
  assert.deepEqual(state.get("agent-chat.chat"), { address: first.address, cwd: "/repo", on: "r" });
  const request = (id: string) => {
    state.set("agent-chat.mention", { id, address: first.address, path: "/repo/README.md", on: "r", at: Date.now() });
    view.syncFilesPanel(first, cx);
  };
  request("first");
  flush();
  assert.deepEqual(insertions, ["@README.md"]);
  request("during-transition");
  active = { ...first, status: "blocked" };
  view.syncFilesPanel(active, cx);
  flush();
  assert.equal(state.get("agent-chat.chat"), null);
  assert.equal(state.get("agent-chat.mention"), null);
  assert.deepEqual(insertions, ["@README.md"]);
  active = first;
  Object.assign(view, { answer: { address: active.address } });
  request("during-answer");
  flush();
  Object.assign(view, { answer: null });
  view.syncFilesPanel(active, cx);
  flush();
  assert.deepEqual(state.get("agent-chat.chat"), { address: first.address, cwd: "/repo", on: "r" });
  assert.deepEqual(insertions, ["@README.md"]);
  request("second");
  active = { ...first, address: "r/t2" };
  view.currentAddress = active.address;
  flush();
  active = first;
  view.currentAddress = first.address;
  request("third");
  seed(view, { ...first, processId: 202 });
  flush();
  assert.deepEqual(insertions, ["@README.md"]);
  view.switchStack("terminal", cx);
  assert.equal(stack.active, "main");
  assert.equal(state.get("agent-chat.chat"), null);
});

await test("palette commands go to the open chat dialog, and a command reaches the shown terminal's own editor", async (t) => {
  const active = { address: "r/t1", app: "codex", processId: 34, program: { agent: true } };
  const stack = { id: "main-stack", active: "main" };
  const calls: unknown[] = [],
    timers: Tick[] = [];
  const spawned: Task[] = [];
  const cx = {
    notify() {},
    spawn: (fn: Task) => spawned.push(fn),
    timer: { after: (_delay: number, callback: Tick) => timers.push(callback) },
  };
  const makeChat = () =>
    Object.assign(new Chat(), {
      currentAddress: active.address,
      resolveActiveTarget: () => ({ active }),
      focusEditor() {},
    });
  const controller = Object.assign(makeChat(), { isTogglePart: true, rawChoices: new ComposerState(null) });
  controller.rawChoices.write("terminal-view", active.address, controller.rawOwner(active));
  const background = makeChat(),
    dialog = makeChat();
  const select = (view: ReturnType<typeof makeChat>) => {
    fixture.props = view === dialog ? { overlay: "new-chat" } : { stack: stack.id };
  };
  const deliver = (cmd: string, views: ReturnType<typeof makeChat>[]) => {
    for (const view of views) {
      select(view);
      view.handleCommand(cmd, cx);
    }
  };
  const broadcast = (cmd: string) => deliver(cmd, stack.active === "main" ? [controller] : [controller, background]);
  let input = "";
  const fixture: Fixture = {
    layout: stack,
    terminals: [{ address: active.address, report: { app: "codex", state: "idle" }, foreground: { name: "codex", pid: 34 } }],
    run(name: string, args: object) {
      calls.push(name);
      if (name === "layout.select") if ("child" in args && typeof args.child === "string") stack.active = args.child;
    },
    hc: async (args: string[]) => {
      if (args[0] === "read") return { code: 0, stdout: "› " + input + "\n\n GPT-5 · /repo" };
      calls.push(args.join(" "));
      return { code: 0, stdout: "" };
    },
  };
  Object.assign(globalThis, { fixture });
  select(dialog);
  dialog.listenForCommands(cx);
  t.after(() => dialog.close());
  for (const cmd of ["new", "find", "quote-diff"]) {
    deliver(cmd, [controller, dialog]);
    broadcast(cmd);
  }
  assert.equal(stack.active, "main");
  assert.deepEqual(calls, []);
  assert.deepEqual(timers, []);
  dialog.close();
  assert.deepEqual(calls, ["agent-chat.sync-draft"]);
  calls.length = 0;
  // The shown terminal's own editor takes the command; the stack stays put.
  broadcast("slash");
  await required(spawned.pop())(cx);
  assert.equal(stack.active, "main");
  assert.deepEqual(calls, ["pane.focus", "keys r/t1 /"]);
  calls.length = 0;
  input = "unfinished";
  broadcast("slash");
  await required(spawned.pop())(cx);
  assert.deepEqual(calls, ["pane.focus"]);
  calls.length = 0;
  select(dialog);
  dialog.listenForCommands(cx);
  deliver("terminal", [dialog, controller, background]);
  assert.equal(stack.active, "main");
  assert.equal(controller.preferredChild(active), "main");
});

await test("a delayed history reader cannot hide a live request, acknowledge delivery, or overwrite another process", async () => {
  const addr = "slow/t1";
  let active = { address: addr, app: "codex", status: "blocked", processId: 41, turn: 2, reportedAt: 15 };
  const oldRows = [{ id: "previous", role: "user", text: "Keep the saved transcript" }];
  const view = Object.assign(new Chat(), {
    resolveActiveTarget: () => ({ active }),
    isChatShown: () => true,
    currentAddress: addr,
    liveTargetOf: (conv: { alive: boolean }) => (conv.alive && active.processId === 41 ? active : null),
    ensureCommandsLoaded() {},
  });
  const conv = seed(view, active);
  conv.session = { id: "thread-a", rev: "revision-a", messages: oldRows, raw: {}, processId: 41 };
  assert.equal(view.waitingForChoice(active), true);
  const historyStarted = Promise.withResolvers<void>(),
    historyRelease = Promise.withResolvers<void>();
  const fixture: Fixture = {
    exec: async () => {
      historyStarted.resolve();
      await historyRelease.promise;
      return { code: 1, stderr: "offline" };
    },
  };
  Object.assign(globalThis, { fixture });
  const tasks: Promise<void>[] = [];
  const cx = { spawn: (fn: Task) => tasks.push(fn(cx)), notify() {}, sleep: async () => {} };
  view.sync.requestRead(conv, cx, true);
  await historyStarted.promise;
  const screen = "Select an option\n❯ Continue\n  Cancel\nEnter to confirm";
  view.sync.applyScreen(conv, active, { text: screen }, null, cx);
  const current = view.entryOf(addr);
  assert.deepEqual(current.termParsed.meta.approvalLines, screen.split("\n"));
  assert.deepEqual(current.messages, oldRows);
  assert.equal(current.sessionRev, "revision-a");
  assert.equal(current.sessionId, "thread-a");
  active = { ...active, processId: 42 };
  view.store.sync(active);
  historyRelease.resolve();
  await tasks[0];
  assert.equal(conv.entry, current);
  assert.equal(conv.alive, false);
  assert.equal(view.entryOf(addr), null);
});

await test("quoting an excerpt replaces the selected draft text in one native edit", () => {
  const active = { address: "t1" },
    saved: string[] = [],
    edits: string[] = [];
  let value = "前📝\n差し替え\n\n後",
    range = { start: 4, end: 8 };
  const view = Object.assign(new Chat(), {
    currentAddress: "t1",
    resolveActiveTarget: () => ({ active }),
    isConversationTarget: () => true,
    saveCurrentDraft: () => saved.push(value),
    composer: {
      value: () => value,
      selected_range: () => range,
      set_selected_range: (r: typeof range) => {
        assert.notDeepEqual(r, range);
        range = r;
      },
      focus() {},
      replace: (text: string) => {
        edits.push(text);
        value = value.slice(0, range.start) + text + value.slice(range.end);
        range = { start: range.start + text.length, end: range.start + text.length };
      },
    },
  });
  view.appendContext("> 引用", { notify() {} });
  assert.deepEqual(edits, ["\n> 引用"]);
  assert.deepEqual(saved, ["前📝\n\n> 引用\n\n後"]);
  assert.equal(range.start, value.indexOf("後"));
  range = { start: value.length, end: value.length };
  view.appendContext("> reply🌿", { notify() {} });
  assert.equal(value, "前📝\n\n> 引用\n\n後\n\n> reply🌿\n\n");
  assert.equal(range.start, value.length);
});

await test("file completion and undo preserve adjacent prose and line references outside the edit", () => {
  for (const separator of [" ", "　", "、", "。", "）", ", ", ". ", ":2-8 ", "\n", "の"]) {
    const active = { address: "t7", cwd: "/project" };
    let value = "前半 🐱、@10-edit" + separator + "後半 🐈";
    const cursor = value.indexOf("edit");
    let range = { start: cursor, end: cursor };
    const replaced: string[] = [];
    const view = Object.assign(new Chat(), {
      currentAddress: active.address,
      resolveActiveTarget: () => ({ active }),
      isConversationTarget: () => true,
      waitingForChoice: () => false,
      saveCurrentDraft() {},
      fileIndexes: new Map([[JSON.stringify([null, active.cwd]), { paths: ["10-edit 🐾.md"], expires: Infinity }]]),
      composer: {
        value: () => value,
        selected_range: () => range,
        set_selected_range: (next: typeof range) => {
          range = next;
        },
        focus() {},
        replace(text: string) {
          replaced.push(value.slice(range.start, range.end));
          value = value.slice(0, range.start) + text + value.slice(range.end);
          range = { start: range.start + text.length, end: range.start + text.length };
        },
      },
    });
    assert.equal(view.handleMenuAction("complete", active, { notify() {} }, true), true);
    assert.deepEqual(replaced, ["@10-edit"]);
    assert.equal(value, '前半 🐱、@"10-edit 🐾.md"' + separator + "後半 🐈");
    const caret = value.indexOf(separator + "後半") + Number(separator === " " || separator === "　");
    assert.deepEqual(range, { start: caret, end: caret });
  }
});

await test("redoing a completed reference keeps Enter available without hiding suggestions for other edits", () => {
  const active = { address: "t7", cwd: "/project" };
  let value = "@notes.md。次";
  const completed = value;
  const end = value.indexOf("。");
  const view = Object.assign(new Chat(), {
    currentAddress: active.address,
    waitingForChoice: () => false,
    composer: { value: () => value, selected_range: () => ({ start: end, end }) },
    fileIndexes: new Map([[JSON.stringify([null, active.cwd]), { paths: ["notes.md"], expires: Infinity }]]),
    suggestList: { scroll_to_item() {} },
  });
  const action = (key: string) => view.handleMenuAction(key, active, { notify() {} }, true);
  assert.equal(action("dismiss"), true);
  value = "@notes.md。別";
  assert.equal(action("next"), true);
  value = completed;
  assert.equal(action("activate"), false);
});

await test("machine-local labels on a remote child resolve to that machine's workspace", () => {
  const fixture: Fixture = {
    spaces: [
      { id: "sp", name: "local", tabs: [] },
      { id: "box/sp", name: "remote", tabs: [{ id: "box/tb", name: "Review" }] },
    ],
    terminals: [{ address: "box/t7", labels: { "herdr.space": "sp", "herdr.tab": "tb" } }],
  };
  Object.assign(globalThis, { fixture });
  const target = new Chat().buildTargetRecord("box/t7");
  assert.equal(required(target).space_id, "box/sp");
  assert.equal(required(target).tab_name, "Review");
  required(required(fixture.terminals)[0]).labels = { "herdr.space": "box/sp", "herdr.tab": "box/tb" };
  assert.equal(required(new Chat().buildTargetRecord("box/t7")).tab_name, "Review");
  required(required(required(fixture.terminals)[0]).labels)["herdr.space"] = "another/sp";
  assert.equal(required(new Chat().buildTargetRecord("box/t7")).space_id, null);
});

await test("attachments use the returned destination on the target, retain partial success and cancel on a switch", async () => {
  let active = { address: "box/t7", app: "pi", processId: 77 };
  const request = active;
  const added: string[] = [],
    calls: unknown[] = [],
    tasks: Task[] = [];
  const view = Object.assign(new Chat(), {
    currentAddress: active.address,
    attachingTo: new Map(),
    sendErrors: new Map(),
    isChatShown: () => true,
    resolveActiveTarget: () => ({ active }),
    waitingForChoice: () => false,
    appendContext: (path: string) => added.push(path),
  });
  seed(view, active);
  const cx = {
    notify() {},
    spawn(task: Task) {
      tasks.push(task);
    },
  };
  const fixture: Fixture = {
    pick: () => ["C:/文 件", "C:/文 件", "C:/next"],
    hc: (args) => {
      calls.push(args);
      return args.at(-1) === "C:/next"
        ? { code: 1, stderr: "no space" }
        : { code: 0, stdout: JSON.stringify({ path: "/received/file_1" }) };
    },
  };
  Object.assign(globalThis, { fixture });
  view.attachFiles(request, cx);
  view.attachFiles(request, cx);
  assert.equal(tasks.length, 1);
  await required(tasks.shift())(cx);
  assert.deepEqual(calls[0], ["put", "--json", "--", "box/t7", "C:/文 件"]);
  assert.deepEqual(added, ["Attached file: /received/file_1"]);
  assert.equal(calls.length, 2);
  assert.equal(view.sendErrors.get(request.address), "next: no space");
  fixture.pick = () => {
    active = { ...active, processId: 88 };
    return ["C:/other"];
  };
  view.attachFiles(request, cx);
  await required(tasks.shift())(cx);
  assert.equal(calls.length, 2);
  assert.equal(view.attachingTo.size, 0);
  active = request;
  fixture.hc = () => ({ code: 0, stdout: '{"path":' });
  view.attachFiles(active, cx, ["C:/partial.txt"]);
  await required(tasks.shift())(cx);
  assert.deepEqual(added, ["Attached file: /received/file_1"]);
  assert.equal(view.sendErrors.get(active.address), "partial.txt: Invalid or incomplete file transfer response.");
  active = { address: "t7", app: "pi", processId: 77 };
  view.currentAddress = active.address;
  seed(view, active);
  fixture.pick = () => ["C:/local/path.png"];
  view.attachFiles(active, cx);
  await required(tasks.shift())(cx);
  assert.equal(added.at(-1), "Attached file: C:/local/path.png");
  assert.equal(calls.length, 2);
});

await test("a desktop drop stages each reachable WSL file and reports only the files that failed", async () => {
  const active = { address: "remote/t5", app: "pi", processId: 1 },
    address = active.address;
  const added: string[] = [],
    sources: string[] = [],
    copies: string[] = [],
    tasks: Task[] = [];
  const view = Object.assign(new Chat(), {
    currentAddress: address,
    attachingTo: new Map(),
    sendErrors: new Map(),
    isChatShown: () => true,
    resolveActiveTarget: () => ({ active }),
    waitingForChoice: () => false,
    appendContext: (ref: string) => added.push(ref),
  });
  const conv = seed(view, active);
  const cx = {
    notify() {},
    spawn(task: Task) {
      tasks.push(task);
    },
  };
  const fixture: Fixture = {
    settings: { wsl: "Ubuntu" },
    pick: () => assert.fail("a drop must not open the picker"),
    exec: (program, args) => {
      assert.equal(program, "wslpath");
      const path = required(args.at(-1));
      sources.push(path);
      return { code: 0, stdout: "/mnt/c/" + path.slice(3) + "\n" };
    },
    hc: (args) => {
      const path = required(args.at(-1));
      copies.push(path);
      if (path === "/mnt/c/bad") {
        view.attachFiles(active, cx, ["C:/画像 1.png", "C:/second-drop"]);
      }
      return path.endsWith("/bad")
        ? { code: 1, stderr: "out of space" }
        : { code: 0, stdout: JSON.stringify({ path: path.replace("/mnt/c/", "/staged/") }) };
    },
  };
  Object.assign(globalThis, { fixture });
  view.attachFiles(active, cx, ["C:/bad", "C:/unsafe\x7f", "C:/画像 1.png", "C:/画像 1.png", "C:/last.txt"]);
  await required(tasks.shift())(cx);
  assert.deepEqual(sources, ["C:/bad", "C:/画像 1.png", "C:/last.txt", "C:/second-drop"]);
  assert.deepEqual(copies, ["/mnt/c/bad", "/mnt/c/画像 1.png", "/mnt/c/last.txt", "/mnt/c/second-drop"]);
  assert.deepEqual(added, ["Attached file: /staged/画像 1.png", "Attached file: /staged/last.txt", "Attached file: /staged/second-drop"]);
  assert.equal(view.sendErrors.get(address), "bad: out of space\nunsafe: Invalid attachment path.");
  for (const changeDestination of [
    () => conv.clear({ clearedSessions: new Set() }),
    () => setEntry(view, address, { termParsed: { meta: { sideChat: true } } }),
  ]) {
    setEntry(view, address, null);
    fixture.hc = () => {
      changeDestination();
      return { code: 0, stdout: '{"path":"/old-conversation"}' };
    };
    view.attachFiles(active, cx, ["C:/one", "C:/two"]);
    await required(tasks.shift())(cx);
    assert.equal(added.length, 3);
    assert.equal(view.attachingTo.size, 0);
  }
});

await test("adding a reference during editing keeps the user's current selection and reading position", () => {
  let value = "draft 👩‍💻 結論",
    range = { start: 6, end: 11 };
  const active = { address: "t4" },
    cx = { notify() {} };
  const view = Object.assign(new Chat(), {
    currentAddress: active.address,
    resolveActiveTarget: () => ({ active }),
    isConversationTarget: () => true,
    closeHistory: () => assert.fail("an asynchronous attachment must not close history"),
    saveCurrentDraft() {},
    composer: {
      value: () => value,
      selected_range: () => range,
      replace(v: string) {
        assert.deepEqual(range, { start: value.length, end: value.length });
        value += v;
        range = { start: value.length, end: value.length };
      },
      set_selected_range(v: { start: number; end: number }) {
        range = v;
      },
      focus() {
        assert.fail("file completion stole focus");
      },
    },
  });
  view.appendContext("Attached file: /tmp/diagram.png", cx, true);
  assert.equal(value, "draft 👩‍💻 結論\n\nAttached file: /tmp/diagram.png");
  assert.deepEqual(range, { start: 6, end: 11 });
});

await test("only the completed turn still visible at the end of the live timeline is marked seen", async () => {
  const active = { address: "work/t1", app: "pi", status: "done", processId: 10, turn: 2, seq: 7 };
  let selected = active,
    response: PromiseWithResolvers<unknown>;
  const calls: unknown[] = [],
    tasks: Promise<void>[] = [];
  const view = Object.assign(new Chat(), {
    currentAddress: active.address,
    lastRowCount: 2,
    stickToBottom: true,
    isChatShown: () => true,
    isNearBottom: () => true,
    scroll: { viewport_size: () => ({ height: 400 }) },
    resolveActiveTarget: () => ({ active: selected }),
  });
  seed(view, active, { messages: [{}] });
  const fixture: Fixture = {
    hc: async (args: string[]) => {
      if (args[0] === "get") return response.promise;
      calls.push(args);
      return { code: 0 };
    },
  };
  Object.assign(globalThis, { fixture });
  const cx = {
    spawn(fn: () => Promise<void>) {
      tasks.push(fn());
    },
  };
  view.stickToBottom = false;
  view.maybeMarkSeen(active, cx);
  assert.equal(tasks.length, 0);
  view.stickToBottom = true;
  for (const state of ["switch", "new turn", "visible"]) {
    response = Promise.withResolvers();
    selected = active;
    view.maybeMarkSeen(active, cx);
    assert.equal(tasks.length, 1);
    if (state === "switch") selected = { ...active, address: "work/t2" };
    response.resolve({ code: 0, stdout: JSON.stringify({ turn: state === "new turn" ? 3 : 2, pid: 10 }) });
    await tasks.shift();
    if (state !== "visible") assert.equal(calls.length, 0);
  }
  assert.deepEqual(calls, [["label", active.address, "herdr.seen=2"]]);
});

await test("a slow file refresh keeps the last project matches available while replacing expired folder indexes", async () => {
  const view = Object.assign(new Chat(), { fileIndexes: new Map() });
  const target = { address: "r/t1", cwd: "/repo" };
  view.fileIndexes.set(JSON.stringify(["r", "/repo"]), { paths: ["a-old"], expires: 0 });
  view.fileIndexes.set(JSON.stringify(["r", "/other"]), { paths: ["a-other"], expires: 0 });
  const draft = { prefix: "@", query: "a-" };
  let finish;
  const pending = Promise.withResolvers();
  const timers: Tick[] = [];
  const cx = {
    spawn(fn: Task) {
      finish = fn(cx);
    },
    notify() {},
    timer: { after: (_ms: number, fn: Tick) => timers.push(fn) },
  };
  const fixture: Fixture = { exec: () => pending.promise };
  Object.assign(globalThis, { fixture });
  assert.deepEqual(
    view.suggestions(target, draft, cx).items.map((i) => i.name),
    ["a-old"],
  );
  assert.equal(view.fileIndexes.size, 1);
  // Suggestions are drawn during render; the read starts once it is over.
  assert.equal(finish, undefined);
  required(timers.shift())(cx);
  pending.resolve({ code: 0, stdout: "? a-new\0" });
  await finish;
  assert.deepEqual(
    view.suggestions(target, draft, cx).items.map((i) => i.name),
    ["a-new"],
  );
  assert.equal(timers.length, 0);
  fixture.exec = async () => ({ code: 0, stdout: "? a-renamed\0" });
  assert.equal(view.suggestions(target, draft, cx, true).loading, true);
  assert.equal(view.suggestions(target, { ...draft, query: "a-r" }, cx).loading, true);
  assert.equal(timers.length, 1);
  required(timers.shift())(cx);
  await finish;
  assert.deepEqual(
    view.suggestions(target, draft, cx).items.map((i) => i.name),
    ["a-renamed"],
  );
  assert.equal(timers.length, 0);
});

await test("completion during an index read waits for ranking and only edits the same focused draft", async () => {
  for (const scenario of [
    "tab",
    "enter",
    "rename",
    "renamed choice",
    "edit",
    "escape",
    "blur",
    "move",
    "switch",
    "no match",
    "no match enter",
  ]) {
    const active = { address: "t1", cwd: "/repo" };
    let value = "確認 @spec";
    let start = value.length;
    const timers: Tick[] = [];
    const tasks: Promise<void>[] = [];
    const cx = {
      timer: { after: (_ms: number, fn: Tick) => timers.push(fn) },
      spawn: (fn: Task) => tasks.push(Promise.resolve(fn(cx))),
      sleep: async () => {},
      notify() {},
    };
    const fixture: Fixture = {
      exec: async () => ({
        code: 0,
        stdout:
          Array.from({ length: 1200 }, (_, i) => "? doc" + i + "\0").join("") + (scenario.startsWith("no match") ? "" : "? spec.md\0"),
      }),
    };
    Object.assign(globalThis, { fixture });
    const view = Object.assign(new Chat(), {
      currentAddress: active.address,
      resolveActiveTarget: () => ({ active }),
      composerFocused: true,
      isConversationTarget: () => true,
      waitingForChoice: () => false,
      draftContextOwner: () => () => scenario !== "switch",
      saveCurrentDraft() {},
      composer: {
        value: () => value,
        selected_range: () => ({ start, end: start }),
        set_selected_range: (range: { start: number }) => {
          start = range.start;
        },
        focus() {},
        replace(text: string) {
          value = value.slice(0, start) + text;
          start = value.length;
        },
      },
    });
    if (scenario.startsWith("rename")) {
      view.fileIndexes.set(JSON.stringify([null, active.cwd]), { paths: ["spec-old.md"], expires: 0 });
      if (scenario === "renamed choice") Object.assign(view, { highlightedCommand: "file:spec-old.md" });
    }
    const action = scenario.endsWith("enter") ? "activate" : "complete";
    assert.equal(view.handleMenuAction(action, active, cx), true);
    assert.equal(value, "確認 @spec");
    if (scenario === "escape") view.handleMenuAction("dismiss", active, cx);
    if (scenario === "edit") value += " later";
    if (scenario === "blur") view.composerFocused = false;
    if (scenario === "move") start--;
    while (timers.length) {
      required(timers.shift())(cx);
      await Promise.all(tasks);
    }
    const expected =
      scenario === "tab" || scenario === "enter" || scenario === "rename"
        ? "確認 @spec.md "
        : scenario === "edit"
          ? "確認 @spec later"
          : scenario === "no match enter"
            ? "確認 @spec\n"
            : "確認 @spec";
    assert.equal(value, expected, scenario);
  }
});

await test("large file menus yield outside render and a late search cannot replace a newer query", async () => {
  const paths = Array.from({ length: 23000 }, (_, i) => "dir/item" + i + ".md");
  paths.push("exact.md", "second.md");
  const view = Object.assign(new Chat(), { fileIndexes: new Map() });
  const target = { address: "t1", cwd: "/repo" };
  view.fileIndexes.set(JSON.stringify([null, "/repo"]), { paths, expires: Date.now() + 60000 });
  const timers: Tick[] = [];
  const tasks: Promise<void>[] = [];
  let yielded = 0;
  const cx = {
    timer: { after: (_ms: number, fn: Tick) => timers.push(fn) },
    spawn: (fn: Task) => tasks.push(Promise.resolve(fn(cx))),
    sleep: async () => {
      yielded++;
    },
    notify() {},
  };
  const get = (query: string) => view.suggestions(target, { prefix: "@", query }, cx);
  assert.equal(get("exact").loading, true);
  required(timers.shift())(cx);
  assert.equal(get("second").loading, true);
  required(timers.shift())(cx);
  await Promise.all(tasks);
  assert.ok(yielded > 0);
  assert.equal(get("second").loading, false);
  assert.deepEqual(
    get("second").items.map((item) => item.name),
    ["second.md"],
  );
  assert.equal(timers.length, 0);
});

await test("a terminal action verifies against Herdr's in-process record and rejects a write once its status, turn or process moved on", async () => {
  const foreground = { name: "agy", argv: ["agy"], pid: 123 };
  const active = { address: "t6", app: "antigravity", processId: 123, status: "idle", reportedAt: 100, turn: 20 };
  const terminal = {
    address: active.address,
    foreground,
    turn: 20,
    status_ms: 100,
    created_ms: 1,
    report: { app: "antigravity", state: "idle" },
  };
  const calls: string[][] = [];
  const fixture: Fixture = {
    terminals: [terminal],
    hc: async (args: string[]) => {
      calls.push(args);
      return args[0] === "read" ? { code: 0, stdout: '{"text":"Ready"}' } : { code: 0, stdout: "" };
    },
  };
  Object.assign(globalThis, { fixture });
  const view = Object.assign(new Chat(), {
    currentAddress: active.address,
    resolveActiveTarget: () => ({ active }),
    isChatShown: () => true,
  });
  seed(view, active);
  const snapshot = view.actionSnapshot(active);
  const send = () => view.verifiedAction(snapshot, { kind: "message", text: "/model" }, { sleep: nextFrame });
  await send();
  assert.deepEqual(
    calls.filter((args) => args[0] !== "read"),
    [["send", "--if", "idle", "--", "t6", "/model"]],
  );
  terminal.status_ms++;
  await assert.rejects(send, /changed/i);
  terminal.status_ms--;
  terminal.turn++;
  await assert.rejects(send, /changed/i);
  terminal.turn--;
  terminal.foreground = { ...foreground, pid: 124 };
  await assert.rejects(send, /changed/i);
  assert.equal(calls.filter((args) => args[0] === "send").length, 1);
});
