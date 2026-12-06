import assert from "node:assert/strict";
import test from "node:test";
import { loadNativeView } from "./native-view.mjs";
import { ComposerState } from "../mods/agent-chat/chat/composer-state.js";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.js";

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
const { ChatLauncher } = await import("../mods/agent-chat/launch/launcher-view.js");

test("the launcher prefers the project's selected agent and resumes without sending or clearing its new-chat draft", () => {
  const actions = [];
  const pi = { key: "pi", name: "Pi", run: ["pi"] }, codex = { key: "codex", name: "Codex", run: ["codex"] };
  const active = { address: "work/t1", program: { key: "codex" } };
  const project = { key: JSON.stringify(["work", "work/sp", "/my repo"]), machine: "work", space: "work/sp", folder: "/my repo" };
  const store = new ComposerState(null);
  const prompt = "A separate first task.";
  store.saveDraft(`launch/${project.key}`, prompt, null);
  const launcher = Object.assign(Object.create(ChatLauncher.prototype), {
    resolveTarget: () => active, isConversationTarget: () => true, active, project, store,
    catalogs: new Map([["work", { agents: [pi, codex] }]]),
    starter: { value: () => prompt, selected_range: () => null, set_value() { assert.fail("resume changed the fresh-chat draft"); } },
  });
  globalThis.fixture = { spaces: [{ id: "work/sp", machine: "work", tabs: [{ id: "work/tb" }] }],
    panes: [{ terminal: active.address, tab: "work/tb", cwd: project.folder }], run: (...args) => actions.push(args) };
  store.write("launcher-agent", JSON.stringify("work"), "pi");
  assert.equal(launcher.selected(project), codex);
  globalThis.testSharedState = new Map([[`agent-chat.launcher.agent.${project.key}`, "pi"]]);
  assert.equal(launcher.selected(project), pi);
  assert.equal(launcher.selected({ ...project, key: "another-worktree" }), codex);
  launcher.isConversationTarget = () => false;
  assert.equal(launcher.selected({ ...project, key: "another-worktree" }), pi);
  const cx = { notify() {}, timer: { after() {} } };
  launcher.start(cx, true);
  launcher.start(cx, true);
  assert.deepEqual(actions, [["tab.new", { argv: ["pi", "--continue"], folder: project.folder, space: project.space }]]);
  assert.equal(store.draft(`launch/${project.key}`).value, prompt);
  launcher.pending = null;
  fixture.panes[0].cwd = "/another-checkout";
  launcher.start(cx, true);
  assert.equal(actions.length, 1);
  delete globalThis.testSharedState;
});

test("launch errors retain the editor and an accepted launch keeps a recoverable message in its project", t => {
  globalThis.testSharedState = new Map();
  t.after(() => delete globalThis.testSharedState);
  const active = { address: "t1" };
  const project = { key: JSON.stringify([null, "work", "/repo"]), space: "work", machine: null, folder: "/repo" };
  const agent = { key: "opencode", name: "OpenCode", run: ["opencode"] };
  const cx = { notify() {}, timer: { after() {} } };
  function editor() {
    let value = "";
    return { value: () => value, set_value: text => { value = text; }, selected_range: () => null, set_selected_range() {}, focus() {} };
  }
  function launcher() {
    return Object.assign(Object.create(ChatLauncher.prototype), {
      active, project, resolveTarget: () => active, isConversationTarget: () => false,
      catalogs: new Map([[null, { agents: [agent] }]]), store: new ComposerState(null),
      starter: editor(), transfer: editor(),
    });
  }
  globalThis.fixture = { spaces: [{ id: "work", tabs: [{ id: "tab" }] }],
    panes: [{ terminal: active.address, tab: "tab", cwd: "/repo" }],
    run() { throw new Error("Machine offline"); } };
  const view = launcher();
  view.starter.set_value("Fix the startup bug.");
  view.start(cx);
  assert.equal(view.failure, "Machine offline");
  assert.equal(view.starter.value(), "Fix the startup bug.");
  let dispatches = 0;
  fixture.run = () => { dispatches++; return null; }; // No receipt for the launched process.
  view.start(cx);
  assert.equal(view.starter.value(), "");
  const reopen = launcher();
  reopen.restorePrevious({ ...project, key: "another checkout" }, cx);
  assert.equal(reopen.starter.value(), "");
  reopen.starter.set_value("A newer draft");
  reopen.restorePrevious(project, cx);
  assert.equal(reopen.starter.value(), "A newer draft");
  reopen.starter.set_value("");
  reopen.restorePrevious(project, cx);
  assert.equal(reopen.starter.value(), "Fix the startup bug.");
  assert.equal(reopen.store.draft(`launch/${project.key}`).value, "Fix the startup bug.");

  view.pending = null;
  view.starter.set_value("A separate opening draft");
  view.handoff = { address: "t1", sourceKeys: [] };
  view.transfer.set_value("Edited handoff context");
  view.start(cx);
  assert.equal(view.starter.value(), "A separate opening draft");
  const recoverHandoff = launcher();
  recoverHandoff.restorePrevious(project, cx);
  assert.equal(recoverHandoff.starter.value(), "Edited handoff context");
  assert.equal(dispatches, 2);
});

test("native shells and TUIs keep their pane, including after an agent leaves or the selected split changes", () => {
  const chat = new Chat();
  const pi = { key: "pi", agent: true };
  const shell = { key: "shell", shell: true };
  globalThis.fixture = {
    spaces: [{ id: "sp", active: true, tabs: [{ id: "tb", active: true }] }],
    panes: [{ tab: "tb", terminal: "t1", program: pi }, { tab: "tb", terminal: "t2", program: shell, focused: true }],
    terminals: [{ address: "t1", foreground: { name: "node", pid: 1 } }, { address: "t2", foreground: { name: "zsh", pid: 2 } }],
    focus: { tab: "tb", terminal: "t2" }, run: (name, args) => { calls.push([name, args]); },
  };
  const calls = [];
  assert.equal(chat.resolveActiveTarget().active.address, "t2");
  assert.equal(chat.preferredChild(chat.resolveActiveTarget().active), "main");
  assert.equal(chat.showLauncher(chat.resolveActiveTarget().active), false);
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

test("the stack controller rechecks deferred selection, keeps explicit terminal choices by process, and leaves shells in the terminal", () => {
  const view = new Chat();
  view.rawChoices = new ComposerState(null);
  const shell = { address: "r/t2", program: { shell: true } };
  const agent = { address: "r/t1", app: "pi", processId: 88, program: { agent: true }, foregroundName: "pi" };
  let active = shell;
  const calls = [], timers = [];
  const stack = { id: "main-stack", active: "chat" };
  globalThis.fixture = { layout: stack, run: (name, args) => {
    calls.push([name, args]);
    if (name === "layout.select") stack.active = args.child;
  } };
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

test("palette commands go to the open chat dialog and preserve the native terminal underneath", (t) => {
  const active = { address: "r/t1", app: "codex", processId: 34, program: { agent: true } };
  const stack = { id: "main-stack", active: "main" };
  const calls = [], timers = [];
  const cx = { notify() {}, spawn() {}, timer: { after: (_delay, callback) => timers.push(callback) } };
  const makeChat = () => Object.assign(new Chat(), {
    currentAddress: active.address, resolveActiveTarget: () => ({ active }),
    harnessByAddress: new Map(), cache: new Map(), review: { close() {} },
    history: { open() {} }, focusEditor() {}, launcher: { focus() {}, leaveHandoff() {} }, outbox: { pause() {}, close() {} },
  });
  const controller = Object.assign(makeChat(), { isTogglePart: true, rawChoices: new ComposerState(null) });
  controller.rawChoices.write("terminal-view", active.address, controller.rawOwner(active));
  const background = makeChat(), dialog = makeChat();
  const select = view => { fixture.props = view === dialog ? { overlay: "new-chat" } : { stack: stack.id }; };
  const deliver = (cmd, views) => {
    for (const view of views) {
      select(view);
      view.handleCommand(cmd, cx);
    }
  };
  const broadcast = cmd => deliver(cmd, stack.active === "main" ? [controller] : [controller, background]);
  globalThis.fixture = { layout: stack, run(name, args) {
    calls.push(name);
    if (name === "layout.select") stack.active = args.child;
  } };
  select(dialog);
  dialog.listenForCommands(cx);
  t.after(() => dialog.close());
  for (const cmd of ["new", "find", "quote-diff"]) {
    deliver(cmd, [controller, dialog]);
    broadcast(cmd);
  }
  assert.ok(!dialog.launching && !dialog.historyOpen);
  assert.equal(stack.active, "main");
  assert.deepEqual(calls, []);
  assert.deepEqual(timers, []);
  dialog.close();
  broadcast("slash");
  assert.equal(stack.active, "chat");
  timers.shift()(cx);
  assert.deepEqual(calls, ["layout.select", "agent-chat.slash"]);
  select(dialog);
  dialog.listenForCommands(cx);
  deliver("terminal", [dialog, controller, background]);
  assert.equal(stack.active, "main");
  assert.equal(controller.preferredChild(active), "main");
});

test("a delayed history reader cannot hide a live request, acknowledge delivery, or overwrite another process", async () => {
  const addr = "slow/t1";
  let active = { address: addr, app: "codex", status: "blocked", processId: 41, turn: 2, reportedAt: 15 };
  const oldRows = [{ id: "previous", role: "user", content: "Keep the saved transcript" }];
  const saved = { source: "session", sessionId: "thread-a", sessionRev: "revision-a", messages: oldRows,
    sessionMessages: oldRows, processId: 41, status: "idle", rawText: "Ready", termParsed: parseTerminalOutput("Ready", {}) };
  const view = Object.assign(new Chat(), {
    readRequests: new Map(), sessionResets: new Map(), lastResolvedSessions: new Map(), turnLimits: new Map(),
    activeInteractiveSlash: new Map(), pendingSlashTrack: new Map(), sentByAddress: new Map(), cache: new Map(),
    resolveActiveTarget: () => ({ active }), isChatShown: () => true, ensureTermMeta: () => ({ pid: 41 }),
    ensureCommandsLoaded() {}, outbox: { advance: () => assert.fail("unconfirmed history advanced the queue") },
  });
  assert.equal(view.waitingForChoice(active), true);
  view.cache.set(addr, saved);
  let screen = "";
  const historyStarted = Promise.withResolvers(), historyRelease = Promise.withResolvers();
  globalThis.fixture = {
    hc: async args => ({ code: 0, stdout: JSON.stringify({ text: args[3] === "0" ? screen : "Ready" }) }),
    exec: async () => { historyStarted.resolve(); await historyRelease.promise; return { code: 1, stderr: "offline" }; },
  };
  const tasks = [];
  const cx = { spawn: fn => tasks.push(fn(cx)), notify() {} };
  view.refresh(cx);
  await historyStarted.promise;
  assert.equal(view.waitingForChoice(active), true);
  screen = "Select an option\n❯ Continue\n  Cancel\nEnter to confirm";
  view.refresh(cx);
  await tasks[1];
  const current = view.cache.get(addr);
  assert.deepEqual(current.termParsed.meta.approvalLines, screen.split("\n"));
  assert.equal(current.messages, oldRows);
  assert.equal(current.sessionRev, saved.sessionRev);
  assert.equal(current.sessionId, saved.sessionId);
  assert.equal(current.pendingHistory, undefined);
  assert.equal(current.fetchedAt, undefined);
  assert.equal(view.lastResolvedSessions.has(addr), false);
  active = { ...active, processId: 42 };
  historyRelease.resolve();
  await tasks[0];
  assert.equal(view.cache.get(addr), current);
  assert.equal(view.readRequests.size, 0);
});

test("the project opening draft moves between a dialog and stack with its selection", t => {
  globalThis.testSharedState = new Map();
  t.after(() => delete globalThis.testSharedState);
  const project = { key: "worktree A" };
  const cx = { timer: { after: (_delay, fn) => fn() } };
  const fresh = () => {
    let value = "", range = { start: 0, end: 0 };
    return Object.assign(Object.create(ChatLauncher.prototype), {
      store: new ComposerState(null), starter: {
        selected_range: () => range, value: () => value,
        set_value(text) { value = text; }, set_selected_range(next) { range = next; },
      },
    });
  };
  const dialog = fresh(), stack = fresh();
  dialog.selectProject(project, cx);
  stack.selectProject(project, cx);
  dialog.starter.set_value("A saved opening prompt");
  dialog.starter.set_selected_range({ start: 2, end: 7 });
  dialog.saveTask();
  dialog.leaveHandoff();
  stack.selectProject(project, cx);
  assert.equal(stack.starter.value(), "A saved opening prompt");
  assert.deepEqual(stack.starter.selected_range(), { start: 2, end: 7 });
  stack.starter.set_value("");
  stack.starter.set_selected_range({ start: 0, end: 0 });
  stack.saveTask();
  stack.publishTask();
  dialog.selectProject(project, cx);
  assert.equal(dialog.starter.value(), "");
  dialog.selectProject({ key: "worktree B" }, cx);
  assert.equal(dialog.starter.value(), "");
});

test("workspace review delegates once to the stock Changes panel or its overlay", () => {
  const calls = [], stack = { id: "main-stack", active: "chat" };
  const view = new Chat(), toggle = Object.assign(new Chat(), { isTogglePart: true });
  globalThis.fixture = { props: { stack: "main-stack" }, run: (...args) => calls.push(args),
    layout: { id: "root", children: [stack, { id: "panel", children: [{ id: "panel-body",
      children: [{ id: "changes", content: { mod: "changes" } }] }] }] } };
  const show = () => { toggle.handleCommand("review", {}); view.handleCommand("review", {}); };
  show();
  const panel = [["layout.select", { stack: "panel-body", child: "changes" }], ["layout.show", { id: "panel" }]];
  assert.deepEqual(calls.splice(0), panel);
  stack.active = "main";
  show();
  assert.deepEqual(calls.splice(0), panel);
  fixture.layout.children.pop();
  show();
  assert.deepEqual(calls.splice(0), [["mod.open", { name: "changes" }]]);
});

test("a diff citation remains tied to the draft that opened the selector", () => {
  let active = { address: "box/t1", app: "codex", processId: 10, cwd: "/repo" };
  const entry = { sessionId: "one" };
  const view = Object.assign(new Chat(), { currentAddress: active.address, cache: new Map([[active.address, entry]]),
    sessionResets: new Map(), outbox: {}, isChatShown: () => true, waitingForChoice: () => false,
    resolveActiveTarget: () => ({ active }) });
  const available = view.draftContextOwner(active);
  assert.ok(available());
  entry.sessionId = "two";
  assert.equal(available(), false);
  entry.sessionId = "one";
  active = { ...active, processId: 11 };
  assert.equal(available(), false);
  active.processId = 10;
  entry.termParsed = { meta: { sideChat: true } };
  assert.equal(available(), false);
  delete entry.termParsed;
  view.sessionResets.set(active.address, {});
  assert.equal(available(), false);
});

test("quoting an excerpt replaces the selected draft text in one native edit", () => {
  const active = { address: "t1" }, saved = [], edits = [];
  let value = "前📝\n差し替え\n\n後", range = { start: 4, end: 8 };
  const view = Object.assign(new Chat(), { currentAddress: "t1", resolveActiveTarget: () => ({ active }),
    isConversationTarget: () => true, review: { close() {} }, closeHistory() {}, saveCurrentDraft: () => saved.push(value),
    composer: { value: () => value, selected_range: () => range, focus() {}, replace: text => {
      edits.push(text);
      value = value.slice(0, range.start) + text + value.slice(range.end);
    } } });
  view.appendContext("> 引用", {notify() {}});
  assert.deepEqual(edits, ["\n> 引用"]);
  assert.deepEqual(saved, ["前📝\n\n> 引用\n\n後"]);
});

test("machine-local labels on a remote child resolve to that machine's workspace", () => {
  globalThis.fixture = { spaces: [{ id: "sp", name: "local", tabs: [] },
    { id: "box/sp", name: "remote", tabs: [{ id: "box/tb", name: "Review" }] }],
    terminals: [{ address: "box/t7", labels: { "herdr.space": "sp", "herdr.tab": "tb" } }] };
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
  const added = [], calls = [], tasks = [];
  const view = Object.assign(new Chat(), {
    currentAddress: active.address, cache: new Map(), sessionResets: new Map(), outbox: {},
    attachingTo: new Map(), sendErrors: new Map(), isChatShown: () => true,
    showLauncher: () => false, resolveActiveTarget: () => ({ active }), waitingForChoice: () => false,
    appendContext: path => added.push(path),
  });
  const cx = { notify() {}, spawn(task) { tasks.push(task); } };
  globalThis.fixture = { pick: () => ["C:/文 件", "C:/文 件", "C:/next"], hc: args => {
    calls.push(args);
    return args.at(-1) === "C:/next" ? { code: 1, stderr: "no space" } :
      { code: 0, stdout: JSON.stringify({ path: "/received/file_1" }) };
  } };
  view.attachFiles(request, cx);
  view.attachFiles(request, cx);
  assert.equal(tasks.length, 1);
  await tasks.shift()(cx);
  assert.deepEqual(calls[0], ["put", "--json", "--", "box/t7", "C:/文 件"]);
  assert.deepEqual(added, ["Attached file: /received/file_1"]);
  assert.equal(calls.length, 2);
  assert.equal(view.sendErrors.get(request.address), "next: no space");
  fixture.pick = () => { active = { ...active, processId: 88 }; return ["C:/other"]; };
  view.attachFiles(request, cx);
  await tasks.shift()(cx);
  assert.equal(calls.length, 2);
  assert.equal(view.attachingTo.size, 0);
  active = { address: "t7", app: "pi", processId: 77 };
  view.currentAddress = active.address;
  fixture.pick = () => ["C:/local/path.png"];
  view.attachFiles(active, cx);
  await tasks.shift()(cx);
  assert.equal(added.at(-1), "Attached file: C:/local/path.png");
  assert.equal(calls.length, 2);
});

test("a desktop drop stages each reachable WSL file and reports only the files that failed", async () => {
  const active = { address: "remote/t5", app: "pi", processId: 1 }, address = active.address;
  const added = [], sources = [], copies = [], tasks = [];
  const view = Object.assign(new Chat(), {
    currentAddress: address, cache: new Map(), sessionResets: new Map(), outbox: {},
    attachingTo: new Map(), sendErrors: new Map(), isChatShown: () => true,
    showLauncher: () => false, resolveActiveTarget: () => ({ active }), waitingForChoice: () => false,
    appendContext: ref => added.push(ref),
  });
  const cx = { notify() {}, spawn(task) { tasks.push(task); } };
  globalThis.fixture = { settings: { wsl: "Ubuntu" }, pick: () => assert.fail("a drop must not open the picker"),
    exec: (program, args) => {
      assert.equal(program, "wslpath");
      const path = args.at(-1);
      sources.push(path);
      return { code: 0, stdout: "/mnt/c/" + path.slice(3) + "\n" };
    },
    hc: args => {
      const path = args.at(-1);
      copies.push(path);
      if (path === "/mnt/c/bad") {
        view.attachFiles(active, cx, ["C:/画像 1.png", "C:/second-drop"]);
      }
      return path.endsWith("/bad") ? { code: 1, stderr: "out of space" } :
        { code: 0, stdout: JSON.stringify({ path: path.replace("/mnt/c/", "/staged/") }) };
    },
  };
  view.attachFiles(active, cx, ["C:/bad", "C:/unsafe\x7f", "C:/画像 1.png", "C:/画像 1.png", "C:/last.txt"]);
  await tasks.shift()(cx);
  assert.deepEqual(sources, ["C:/bad", "C:/画像 1.png", "C:/last.txt", "C:/second-drop"]);
  assert.deepEqual(copies, ["/mnt/c/bad", "/mnt/c/画像 1.png", "/mnt/c/last.txt", "/mnt/c/second-drop"]);
  assert.deepEqual(added, ["Attached file: /staged/画像 1.png", "Attached file: /staged/last.txt",
    "Attached file: /staged/second-drop"]);
  assert.equal(view.sendErrors.get(address), "bad: out of space\nunsafe: Invalid attachment path.");
  for (const changeDestination of [
    () => view.sessionResets.set(address, {}), () => { view.outbox.edit = {}; },
    () => view.cache.set(address, { termParsed: { meta: { sideChat: true } } }),
  ]) {
    view.outbox.edit = null;
    view.cache.clear();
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
  let value = "draft 👩‍💻 結論", range = { start: 6, end: 11 };
  const active = { address: "t4" }, cx = { notify() {} };
  const view = Object.assign(new Chat(), { currentAddress: active.address,
    resolveActiveTarget: () => ({ active }), isConversationTarget: () => true,
    closeHistory: () => assert.fail("an asynchronous attachment must not close history"),
    saveCurrentDraft() {},
    composer: {
      value: () => value, selected_range: () => range,
      replace(v) {
        assert.deepEqual(range, { start: value.length, end: value.length });
        value += v;
        range = { start: value.length, end: value.length };
      },
      set_selected_range(v) { range = v; }, focus() { assert.fail("file completion stole focus"); },
    },
  });
  view.appendContext("Attached file: /tmp/diagram.png", cx, true);
  assert.equal(value, "draft 👩‍💻 結論\n\nAttached file: /tmp/diagram.png");
  assert.deepEqual(range, { start: 6, end: 11 });
});

test("only the completed turn still visible at the end of the live timeline is marked seen", async () => {
  const active = { address: "work/t1", app: "pi", status: "done", processId: 10, turn: 2, seq: 7 };
  let selected = active, reviewing = false, response;
  const calls = [], tasks = [];
  const view = Object.assign(new Chat(), {
    currentAddress: active.address, lastRowCount: 2, stickToBottom: true, cache: new Map([[active.address, { messages: [{}] }]]),
    markingSeen: new Set(), seenMarkedSeq: new Map(), isChatShown: () => true, isNearBottom: () => true,
    scroll: { viewport_size: () => ({ height: 400 }) }, review: { isOpenFor: () => reviewing }, reviewFolder() {},
    resolveActiveTarget: () => ({ active: selected }),
  });
  globalThis.fixture = { hc: async args => {
    if (args[0] === "get") return response.promise;
    calls.push(args);
    return { code: 0 };
  } };
  const cx = { spawn(fn) { tasks.push(fn()); } };
  view.stickToBottom = false;
  view.maybeMarkSeen(active, cx);
  view.stickToBottom = true;
  reviewing = true;
  view.maybeMarkSeen(active, cx);
  assert.equal(tasks.length, 0);
  reviewing = false;
  for (const state of ["switch", "search", "new turn", "visible"]) {
    response = Promise.withResolvers();
    selected = active;
    view.maybeMarkSeen(active, cx);
    assert.equal(tasks.length, 1);
    if (state === "switch") selected = { ...active, address: "work/t2" };
    if (state === "search") view.historyOpen = true;
    response.resolve({ code: 0, stdout: JSON.stringify({ turn: state === "new turn" ? 3 : 2, pid: 10 }) });
    await tasks.shift();
    if (state !== "visible") assert.equal(calls.length, 0);
    view.historyOpen = false;
  }
  assert.deepEqual(calls, [["label", active.address, "herdr.seen=2"]]);
});

test("a slow file refresh keeps the last project matches available while replacing expired folder indexes", async () => {
  const view = Object.assign(new Chat(), { fileIndexes: new Map(), reviewFolder: t => t.cwd });
  const target = { address: "r/t1", cwd: "/repo" };
  view.fileIndexes.set(JSON.stringify(["r", "/repo"]), { paths: ["a-old"], expires: 0 });
  view.fileIndexes.set(JSON.stringify(["r", "/other"]), { paths: ["a-other"], expires: 0 });
  const draft = { prefix: "@", query: "a-" };
  let finish;
  const pending = Promise.withResolvers();
  const cx = { spawn(fn) { finish = fn(cx); }, notify() {} };
  globalThis.fixture = { exec: () => pending.promise };
  assert.deepEqual(view.suggestions(target, draft, cx).items.map(i => i.name), ["a-old"]);
  assert.equal(view.fileIndexes.size, 1);
  pending.resolve({ code: 0, stdout: "a-new\0" });
  await finish;
  assert.deepEqual(view.suggestions(target, draft, cx).items.map(i => i.name), ["a-new"]);
});

test("a terminal action independently checks desktop and core status timestamps", async () => {
  const foreground = { name: "agy", argv: ["agy"], pid: 123 };
  const active = { address: "t6", app: "antigravity", processId: 123, status: "idle", reportedAt: 100, turn: 20 };
  const terminal = { address: active.address, foreground, turn: 20, status_ms: 100 };
  const core = { foreground, turn: 20, status_ms: 999, created_ms: 1, status: { app: "antigravity", state: "idle" } };
  const sent = [];
  globalThis.fixture = { terminals: [terminal], hc: async args => {
    if (args[0] === "get") return { code: 0, stdout: JSON.stringify(core) };
    if (args[0] === "read") return { code: 0, stdout: '{"text":"Ready"}' };
    sent.push(args);
    return { code: 0, stdout: "" };
  } };
  const view = Object.assign(new Chat(), { currentAddress: active.address, termMeta: new Map(), sessionResets: new Map(),
    cache: new Map(), resolveActiveTarget: () => ({ active }), showLauncher: () => false, isChatShown: () => true });
  await view.ensureTermMeta(active, () => true);
  const snapshot = view.actionSnapshot(active);
  const send = () => view.verifiedAction(snapshot, { kind: "message", text: "/model" }, null);
  await send();
  assert.deepEqual(sent, [["send", "--if", "idle", "--", "t6", "/model"]]);
  core.status_ms++;
  await assert.rejects(send, /changed/i);
  core.status_ms--;
  terminal.status_ms++;
  await assert.rejects(send, /changed/i);
  assert.equal(sent.length, 1);
  active.reportedAt++;
  core.status_ms++;
  await view.ensureTermMeta(active, () => true);
  assert.equal(view.actionSnapshot(active).statusMs, core.status_ms);
});
