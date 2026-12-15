import assert from "node:assert/strict";
import test from "node:test";
import { loadNativeView, seed, setEntry } from "./native-view.mjs";
import { ComposerState } from "../mods/agent-chat/chat/composer-state.ts";

const Chat = await loadNativeView(`
  export class View {}
  export const terminals = () => globalThis.fixture.terminals ?? [], agents = () => globalThis.fixture.agents ?? [];
  export const panes = () => globalThis.fixture.panes ?? [], spaces = () => globalThis.fixture.spaces ?? [], checking = () => false;
  export const focused = () => globalThis.fixture.focus, props = () => globalThis.fixture.props ?? {},
    layout = () => globalThis.fixture.layout, run = (name, args) => globalThis.fixture.run(name, args);
  export const pickFiles = opts => globalThis.fixture.pick(opts), hc = args => globalThis.fixture.hc(args);
  export const exec = (...args) => globalThis.fixture.exec(...args), settings = () => globalThis.fixture.settings ?? {};
  export let div, image, svg, h_flex, v_flex, TextView, TextareaState, Textarea, ScrollHandle, Input, InputState,
    knownAgents, theme, closeOverlay, nextCommand;
  export const window = () => globalThis.fixture.window ?? { active: true };
`);

test("native shells and TUIs keep their pane, including after an agent leaves or the selected split changes", () => {
  const chat = new Chat();
  const pi = { key: "pi", agent: true };
  const shell = { key: "shell", shell: true };
  globalThis.fixture = {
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
  const calls = [];
  assert.equal(chat.resolveActiveTarget().active.address, "t2");
  assert.equal(chat.preferredChild(chat.resolveActiveTarget().active), "main");
  chat.selectSplitPane("previous-tab", "t1");
  chat.selectSplitPane("tb", "t1");
  assert.deepEqual(calls, [["pane.focus", { terminal: "t1" }]]);
  fixture.focus.terminal = "t1";
  assert.equal(chat.preferredChild(chat.resolveActiveTarget().active), "chat");
  for (const name of ["-zsh", "/usr/bin/vim", "C:\\Windows\\pwsh.exe"]) {
    fixture.terminals[0].foreground.name = name;
    assert.equal(chat.preferredChild(chat.resolveActiveTarget().active), "main");
  }
  assert.equal(chat.preferredChild({ address: "t1", program: { key: "htop" }, foregroundName: "htop" }), "main");
  const sticky = { address: "r/t4", app: "pi", program: pi, reportedAt: 110 };
  assert.equal(chat.preferredChild({ ...sticky, foregroundName: "python", processId: 5 }), "chat");
  assert.equal(chat.preferredChild({ ...sticky, foregroundName: "zsh", processId: 6 }), "main");
  assert.equal(chat.preferredChild({ ...sticky, foregroundName: "less", processId: 7 }), "main");
  assert.equal(chat.preferredChild({ ...sticky, foregroundName: "python", processId: 8, reportedAt: 120 }), "chat");
  assert.equal(chat.preferredChild({ address: "t1", program: { key: "codex" }, foregroundName: "codex" }), "chat");
  fixture.focus.terminal = null;
  fixture.panes[1].focused = false;
  fixture.panes.push({ tab: "tb", terminal: null, focused: true });
  assert.equal(chat.resolveActiveTarget().active, null);
});

test("a tab of mod panes only shows no chat, though focus still names another tab's agent", () => {
  const chat = new Chat();
  const pi = { key: "pi", agent: true };
  globalThis.fixture = {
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
  assert.equal(chat.resolveActiveTarget().active, null);
  assert.equal(chat.preferredChild(chat.resolveActiveTarget().active), "main");
  fixture.focus = { tab: "review", pane: null, terminal: "t9" };
  fixture.terminals.push({ address: "t9", foreground: { name: "node", pid: 9 } });
  assert.equal(chat.resolveActiveTarget().active.address, "t9");
});

test("the stack controller rechecks deferred selection, keeps explicit terminal choices by process, and leaves shells in the terminal", () => {
  const view = new Chat();
  view.rawChoices = new ComposerState(null);
  const shell = { address: "r/t2", program: { shell: true } };
  const agent = { address: "r/t1", app: "pi", processId: 88, program: { agent: true }, foregroundName: "pi" };
  let active = shell;
  const calls = [],
    timers = [];
  const stack = { id: "main-stack", active: "chat" };
  globalThis.fixture = {
    layout: stack,
    run: (name, args) => {
      calls.push([name, args]);
      if (name === "layout.select") stack.active = args.child;
    },
  };
  view.resolveActiveTarget = () => ({ active });
  const cx = { notify() {}, timer: { after: (_delay, callback) => timers.push(callback) } };
  view.scheduleStackSync(stack, active, cx);
  view.scheduleStackSync(stack, active, cx);
  assert.equal(timers.length, 1);
  assert.deepEqual(calls, []);
  active = agent;
  timers.shift()(cx);
  assert.deepEqual(calls, []);
  active = shell;
  view.scheduleStackSync(stack, active, cx);
  timers.shift()(cx);
  assert.equal(stack.active, "main");
  const count = calls.length;
  view.switchStack("new", cx);
  view.switchStack("toggle", cx);
  assert.equal(calls.length, count);
  assert.equal(stack.active, "main");
  active = agent;
  view.scheduleStackSync(stack, active, cx);
  timers.shift()(cx);
  assert.equal(stack.active, "chat");
  view.switchStack("terminal", cx);
  assert.equal(stack.active, "main");
  assert.equal(view.preferredChild(shell), "main");
  assert.equal(view.preferredChild(agent), "main");
  assert.equal(view.preferredChild({ ...agent, address: "t1" }), "chat");
  assert.equal(view.preferredChild({ ...agent, processId: 99 }), "chat");
  view.switchStack("toggle", cx);
  assert.equal(view.preferredChild(agent), "chat");
});

test("palette commands go to the open chat dialog, and a command reaches the shown terminal's own editor", (t) => {
  const active = { address: "r/t1", app: "codex", processId: 34, program: { agent: true } };
  const stack = { id: "main-stack", active: "main" };
  const calls = [],
    timers = [];
  const spawned = [];
  const cx = { notify() {}, spawn: (fn) => spawned.push(fn), timer: { after: (_delay, callback) => timers.push(callback) } };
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
  const select = (view) => {
    fixture.props = view === dialog ? { overlay: "new-chat" } : { stack: stack.id };
  };
  const deliver = (cmd, views) => {
    for (const view of views) {
      select(view);
      view.handleCommand(cmd, cx);
    }
  };
  const broadcast = (cmd) => deliver(cmd, stack.active === "main" ? [controller] : [controller, background]);
  globalThis.fixture = {
    layout: stack,
    run(name, args) {
      calls.push(name);
      if (name === "layout.select") stack.active = args.child;
    },
    hc: async (args) => {
      calls.push(args.join(" "));
      return { code: 0, stdout: "" };
    },
  };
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
  // The shown terminal's own editor takes the command; the stack stays put.
  broadcast("slash");
  spawned.pop()(cx);
  assert.equal(stack.active, "main");
  assert.deepEqual(calls, ["pane.focus", "keys r/t1 /"]);
  calls.length = 0;
  select(dialog);
  dialog.listenForCommands(cx);
  deliver("terminal", [dialog, controller, background]);
  assert.equal(stack.active, "main");
  assert.equal(controller.preferredChild(active), "main");
});

test("a delayed history reader cannot hide a live request, acknowledge delivery, or overwrite another process", async () => {
  const addr = "slow/t1";
  let active = { address: addr, app: "codex", status: "blocked", processId: 41, turn: 2, reportedAt: 15 };
  const oldRows = [{ id: "previous", role: "user", text: "Keep the saved transcript" }];
  const view = Object.assign(new Chat(), {
    resolveActiveTarget: () => ({ active }),
    isChatShown: () => true,
    currentAddress: addr,
    liveTargetOf: (conv) => (conv.alive && active.processId === 41 ? active : null),
    ensureCommandsLoaded() {},
  });
  const conv = seed(view, active);
  conv.session = { id: "thread-a", rev: "revision-a", messages: oldRows, raw: {}, processId: 41 };
  assert.equal(view.waitingForChoice(active), true);
  const historyStarted = Promise.withResolvers(),
    historyRelease = Promise.withResolvers();
  globalThis.fixture = {
    exec: async () => {
      historyStarted.resolve();
      await historyRelease.promise;
      return { code: 1, stderr: "offline" };
    },
  };
  const tasks = [];
  const cx = { spawn: (fn) => tasks.push(fn(cx)), notify() {}, sleep: async () => {} };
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

test("quoting an excerpt replaces the selected draft text in one native edit", () => {
  const active = { address: "t1" },
    saved = [],
    edits = [];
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
      focus() {},
      replace: (text) => {
        edits.push(text);
        value = value.slice(0, range.start) + text + value.slice(range.end);
      },
    },
  });
  view.appendContext("> 引用", { notify() {} });
  assert.deepEqual(edits, ["\n> 引用"]);
  assert.deepEqual(saved, ["前📝\n\n> 引用\n\n後"]);
});

test("machine-local labels on a remote child resolve to that machine's workspace", () => {
  globalThis.fixture = {
    spaces: [
      { id: "sp", name: "local", tabs: [] },
      { id: "box/sp", name: "remote", tabs: [{ id: "box/tb", name: "Review" }] },
    ],
    terminals: [{ address: "box/t7", labels: { "herdr.space": "sp", "herdr.tab": "tb" } }],
  };
  const target = new Chat().buildTargetRecord("box/t7");
  assert.equal(target.space_id, "box/sp");
  assert.equal(target.tab_name, "Review");
  fixture.terminals[0].labels = { "herdr.space": "box/sp", "herdr.tab": "box/tb" };
  assert.equal(new Chat().buildTargetRecord("box/t7").tab_name, "Review");
  fixture.terminals[0].labels["herdr.space"] = "another/sp";
  assert.equal(new Chat().buildTargetRecord("box/t7").space_id, null);
});

test("attachments use the returned destination on the target, retain partial success and cancel on a switch", async () => {
  let active = { address: "box/t7", app: "pi", processId: 77 };
  const request = active;
  const added = [],
    calls = [],
    tasks = [];
  const view = Object.assign(new Chat(), {
    currentAddress: active.address,
    attachingTo: new Map(),
    sendErrors: new Map(),
    isChatShown: () => true,
    resolveActiveTarget: () => ({ active }),
    waitingForChoice: () => false,
    appendContext: (path) => added.push(path),
  });
  seed(view, active);
  const cx = {
    notify() {},
    spawn(task) {
      tasks.push(task);
    },
  };
  globalThis.fixture = {
    pick: () => ["C:/文 件", "C:/文 件", "C:/next"],
    hc: (args) => {
      calls.push(args);
      return args.at(-1) === "C:/next"
        ? { code: 1, stderr: "no space" }
        : { code: 0, stdout: JSON.stringify({ path: "/received/file_1" }) };
    },
  };
  view.attachFiles(request, cx);
  view.attachFiles(request, cx);
  assert.equal(tasks.length, 1);
  await tasks.shift()(cx);
  assert.deepEqual(calls[0], ["put", "--json", "--", "box/t7", "C:/文 件"]);
  assert.deepEqual(added, ["Attached file: /received/file_1"]);
  assert.equal(calls.length, 2);
  assert.equal(view.sendErrors.get(request.address), "next: no space");
  fixture.pick = () => {
    active = { ...active, processId: 88 };
    return ["C:/other"];
  };
  view.attachFiles(request, cx);
  await tasks.shift()(cx);
  assert.equal(calls.length, 2);
  assert.equal(view.attachingTo.size, 0);
  active = { address: "t7", app: "pi", processId: 77 };
  view.currentAddress = active.address;
  seed(view, active);
  fixture.pick = () => ["C:/local/path.png"];
  view.attachFiles(active, cx);
  await tasks.shift()(cx);
  assert.equal(added.at(-1), "Attached file: C:/local/path.png");
  assert.equal(calls.length, 2);
});

test("a desktop drop stages each reachable WSL file and reports only the files that failed", async () => {
  const active = { address: "remote/t5", app: "pi", processId: 1 },
    address = active.address;
  const added = [],
    sources = [],
    copies = [],
    tasks = [];
  const view = Object.assign(new Chat(), {
    currentAddress: address,
    attachingTo: new Map(),
    sendErrors: new Map(),
    isChatShown: () => true,
    resolveActiveTarget: () => ({ active }),
    waitingForChoice: () => false,
    appendContext: (ref) => added.push(ref),
  });
  const conv = seed(view, active);
  const cx = {
    notify() {},
    spawn(task) {
      tasks.push(task);
    },
  };
  globalThis.fixture = {
    settings: { wsl: "Ubuntu" },
    pick: () => assert.fail("a drop must not open the picker"),
    exec: (program, args) => {
      assert.equal(program, "wslpath");
      const path = args.at(-1);
      sources.push(path);
      return { code: 0, stdout: "/mnt/c/" + path.slice(3) + "\n" };
    },
    hc: (args) => {
      const path = args.at(-1);
      copies.push(path);
      if (path === "/mnt/c/bad") {
        view.attachFiles(active, cx, ["C:/画像 1.png", "C:/second-drop"]);
      }
      return path.endsWith("/bad")
        ? { code: 1, stderr: "out of space" }
        : { code: 0, stdout: JSON.stringify({ path: path.replace("/mnt/c/", "/staged/") }) };
    },
  };
  view.attachFiles(active, cx, ["C:/bad", "C:/unsafe\x7f", "C:/画像 1.png", "C:/画像 1.png", "C:/last.txt"]);
  await tasks.shift()(cx);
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
    await tasks.shift()(cx);
    assert.equal(added.length, 3);
    assert.equal(view.attachingTo.size, 0);
  }
});

test("adding a reference during editing keeps the user's current selection and reading position", () => {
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
      replace(v) {
        assert.deepEqual(range, { start: value.length, end: value.length });
        value += v;
        range = { start: value.length, end: value.length };
      },
      set_selected_range(v) {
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

test("only the completed turn still visible at the end of the live timeline is marked seen", async () => {
  const active = { address: "work/t1", app: "pi", status: "done", processId: 10, turn: 2, seq: 7 };
  let selected = active,
    response;
  const calls = [],
    tasks = [];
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
  globalThis.fixture = {
    hc: async (args) => {
      if (args[0] === "get") return response.promise;
      calls.push(args);
      return { code: 0 };
    },
  };
  const cx = {
    spawn(fn) {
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

test("a slow file refresh keeps the last project matches available while replacing expired folder indexes", async () => {
  const view = Object.assign(new Chat(), { fileIndexes: new Map() });
  const target = { address: "r/t1", cwd: "/repo" };
  view.fileIndexes.set(JSON.stringify(["r", "/repo"]), { paths: ["a-old"], expires: 0 });
  view.fileIndexes.set(JSON.stringify(["r", "/other"]), { paths: ["a-other"], expires: 0 });
  const draft = { prefix: "@", query: "a-" };
  let finish;
  const pending = Promise.withResolvers();
  const timers = [];
  const cx = {
    spawn(fn) {
      finish = fn(cx);
    },
    notify() {},
    timer: { after: (_ms, fn) => timers.push(fn) },
  };
  globalThis.fixture = { exec: () => pending.promise };
  assert.deepEqual(
    view.suggestions(target, draft, cx).items.map((i) => i.name),
    ["a-old"],
  );
  assert.equal(view.fileIndexes.size, 1);
  // Suggestions are drawn during render; the read starts once it is over.
  assert.equal(finish, undefined);
  timers.shift()(cx);
  pending.resolve({ code: 0, stdout: "a-new\0" });
  await finish;
  assert.deepEqual(
    view.suggestions(target, draft, cx).items.map((i) => i.name),
    ["a-new"],
  );
});

test("a terminal action verifies against Herdr's in-process record and rejects a write once its status, turn or process moved on", async () => {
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
  const calls = [];
  globalThis.fixture = {
    terminals: [terminal],
    hc: async (args) => {
      calls.push(args);
      return args[0] === "read" ? { code: 0, stdout: '{"text":"Ready"}' } : { code: 0, stdout: "" };
    },
  };
  const view = Object.assign(new Chat(), {
    currentAddress: active.address,
    resolveActiveTarget: () => ({ active }),
    isChatShown: () => true,
  });
  seed(view, active);
  const snapshot = view.actionSnapshot(active);
  const send = () => view.verifiedAction(snapshot, { kind: "message", text: "/model" }, null);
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
