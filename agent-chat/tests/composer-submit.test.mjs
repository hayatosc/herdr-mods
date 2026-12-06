import assert from "node:assert/strict";
import { loadNativeView } from "./native-view.mjs";
import test from "node:test";
import { ComposerState } from "../mods/agent-chat/chat/composer-state.js";
import { QueueDelivery } from "../mods/agent-chat/chat/queue-delivery.js";

// Load the real view and its event registration in Node. Only the three
// native Herdr/GPUI modules are substituted.
const host = `
  export class View {}
  const input = { new: () => ({ events: new Map(), on(k, f) { this.events.set(k, f); }, set_auto_grow() {} }) };
  export const InputState = input, TextareaState = input, ScrollHandle = { new: () => ({}) };
  export const checking = () => false, props = () => null;
  export let div, svg, image, h_flex, v_flex, TextView, Textarea, Input;
  export let agents, knownAgents, terminals, spaces, panes, pickFiles, focused, exec, layout, run, theme, window, settings, closeOverlay, nextCommand;
  export const hc = args => globalThis.testSlashRead(args);
`;
const AgentChat = await loadNativeView(host);

function input(value = "") {
  let range = { start: value.length, end: value.length };
  return {
    value: () => value, selected_range: () => range,
    set_value(next) { value = next; range = { start: next.length, end: next.length }; },
    set_selected_range(next) { range = next; },
  };
}

function questionView(draftStore = new ComposerState(null)) {
  const active = { address: "t2", app: "codex", processId: 88, turn: 3, status: "working" };
  const address = active.address;
  const view = new AgentChat();
  const tasks = [], writes = [];
  const cx = { notify() {}, sleep() {}, spawn(f) { tasks.push(f); } };
  Object.assign(view, {
    currentAddress: address, composer: input("Unsent chat draft"), answerEditor: input(), outbox: {}, draftStore,
    sendingAnswers: new Map(), sendingTo: new Set(), sendErrors: new Map(), messageTarget: active,
    resolveActiveTarget: () => ({ active }), showLauncher: () => false, waitingForChoice: () => false,
    promptReceipt: () => ({}), refresh() {},
    async verifiedAction(_request, action, _cx, stillCurrent) {
      assert.ok(stillCurrent());
      writes.push(action);
      return { code: 0 };
    },
  });
  draftStore.saveDraft(address, view.composer.value(), { start: 1, end: 3 });
  const show = (question, seconds = 59, page = "1/1", mode = "codex-answer") => {
    const meta = question ? { approvalKind: mode, approvalLines: [
      `Question ${page} · auto-resolves in ${seconds}s`, question, "› Type your answer", "enter to submit all",
    ] } : { approvalLines: [] };
    view.blockedReply = question ? { ...active, prompt: meta } : null;
    view.syncAnswer(active, { termParsed: { meta } });
  };
  return { active, address, cx, tasks, writes, show, view };
}

test("a Codex answer starts empty, stays scoped across countdown updates, and only submits that answer", async () => {
  const h = questionView();
  h.show("Which branch?");
  assert.equal(h.view.answer.editor.value(), "");
  h.view.sendMessage(h.cx);
  assert.equal(h.tasks.length, 0);
  h.view.answer.editor.set_value("/model is my literal answer");
  h.view.answer.editor.set_selected_range({ start: 1, end: 4 });
  h.show("Which branch?", 57);
  assert.deepEqual(h.view.answer.editor.selected_range(), { start: 1, end: 4 });
  assert.deepEqual(h.view.composerControls(), { hasText: true, draft: null, command: null });
  h.view.sendMessage(h.cx);
  await h.tasks.shift()(h.cx);
  assert.deepEqual(h.writes, [{ kind: "reply", text: "/model is my literal answer" }]);
  assert.equal(h.view.answer.editor.value(), "");
  assert.equal(h.view.composer.value(), "Unsent chat draft");
  assert.equal(h.view.draftStore.draft(h.address).value, "Unsent chat draft");
});

test("an unsent answer survives reload and a different question recovers it into the original draft once", () => {
  const h = questionView();
  h.show("Which branch?");
  h.view.answer.editor.set_value("release");
  h.view.answer.editor.set_selected_range({ start: 2, end: 4 });
  h.view.saveAnswer();
  const reopened = questionView(h.view.draftStore);
  reopened.view.syncAnswer(reopened.active, null);
  reopened.show("Which branch?", 42);
  assert.equal(reopened.view.answer.editor.value(), "release");
  assert.deepEqual(reopened.view.answer.editor.selected_range(), { start: 2, end: 4 });
  reopened.show("What format?");
  assert.equal(reopened.view.answer.editor.value(), "");
  assert.equal(reopened.view.composer.value(), "Unsent chat draft\n\nrelease");
  reopened.show(null);
  assert.equal(reopened.view.composer.value(), "Unsent chat draft\n\nrelease");
});

test("the question card sends the matching editor value and ignores an old question's submit button", async () => {
  const h = questionView();
  h.show("Which branch?");
  const old = h.view.blockedReply;
  h.show("What format?");
  h.view.answer.editor.set_value("markdown");
  h.view.sendQuickApproval(h.cx, old, "enter");
  assert.equal(h.tasks.length, 0);
  h.view.sendQuickApproval(h.cx, h.view.blockedReply, "enter");
  await h.tasks.shift()(h.cx);
  assert.deepEqual(h.writes, [{ kind: "reply", text: "markdown" }]);
});

test("switching machines isolates identical terminal IDs and questions, and returning restores the answer", () => {
  const h = questionView();
  h.show("Which branch?");
  h.view.answer.editor.set_value("local only");
  h.active.address = h.view.currentAddress = "lab/t2";
  h.show("Which branch?");
  assert.equal(h.view.answer.editor.value(), "");
  h.view.answer.editor.set_value("remote only");
  h.active.address = h.view.currentAddress = "t2";
  h.show("Which branch?");
  assert.equal(h.view.answer.editor.value(), "local only");
  h.active.turn++;
  h.show("Which branch?");
  assert.equal(h.view.answer.editor.value(), "");
  assert.equal(h.view.composer.value(), "Unsent chat draft\n\nlocal only");
});

test("Codex multi-page answers survive question navigation and the unanswered-count change", () => {
  const h = questionView();
  h.show("Which branch?", 59, "1/2 (2 unanswered)");
  h.view.answer.editor.set_value("release");
  h.view.answer.editor.set_selected_range({ start: 2, end: 5 });
  h.show("What format?", 58, "2/2 (2 unanswered)", "codex-question");
  assert.equal(h.view.answer, null);
  h.show("What format?", 57, "2/2 (2 unanswered)");
  assert.equal(h.view.answer.editor.value(), "");
  h.view.answer.editor.set_value("markdown");
  h.show("Which branch?", 55, "1/2 (1 unanswered)");
  assert.equal(h.view.answer.editor.value(), "release");
  assert.deepEqual(h.view.answer.editor.selected_range(), { start: 2, end: 5 });
  assert.equal(h.view.composer.value(), "Unsent chat draft");
  h.show(null);
  assert.equal(h.view.composer.value(), "Unsent chat draft\n\nrelease\n\nmarkdown");
  assert.deepEqual(h.view.draftStore.answers(h.address), []);
});

test("a closed question defers recovering in-flight text until the send result preserves any later edit", async () => {
  for (const later of ["", " edited"]) {
    const h = questionView();
    h.show("Which branch?");
    h.view.answer.editor.set_value("release");
    h.view.sendMessage(h.cx);
    let finish;
    h.view.verifiedAction = () => new Promise(resolve => { finish = resolve; });
    const flight = h.tasks.shift()(h.cx);
    h.view.answer.editor.set_value("release" + later);
    h.show(null);
    assert.equal(h.view.composer.value(), "Unsent chat draft");
    finish({ code: 0 });
    await flight;
    h.show(null);
    assert.equal(h.view.composer.value(), "Unsent chat draft" + (later ? "\n\nrelease edited" : ""));
  }
});

test("only modified Enter submits a textarea and plain Enter can complete an open suggestion", () => {
  const view = new AgentChat();
  let bindings;
  globalThis.localStorage = {};
  try {
    // Stop after the real shortcuts are installed, before starting any IO.
    assert.throws(() => view.init({}, { focus_handle() {}, bind_keys(keys) {
      bindings = keys;
      throw new Error("bindings captured");
    }}), /bindings captured/);
  } finally { delete globalThis.localStorage; }
  for (const editor of [view.composer, view.outbox.editor, view.launcher.starter, view.launcher.transfer]) {
    // GPUI emits this *after* modifying a textarea on plain and Shift+Enter.
    assert.equal(editor.events.has("submit"), false);
  }
  for (const [context, action] of [["AgentChatComposer", "agent-chat-send"], ["AgentChatMenu", "agent-chat-send"],
                                   ["AgentChatLauncher", "agent-chat-start"]]) {
    const selected = bindings.filter(b => b.context === context + " > Input" && b.action === action);
    assert.deepEqual(selected.map(b => b.keystroke), ["ctrl-enter", "cmd-enter"]);
  }
  assert.deepEqual(bindings.filter(b => b.keystroke === "enter").map(b => b.action), ["agent-chat-menu-activate"]);
  assert.deepEqual(bindings.filter(b => b.keystroke === "tab").map(b => b.action), ["agent-chat-menu-complete"]);
});

test("pasting a clipboard image explains file intake without changing the draft or losing a delivery warning", () => {
  const view = new AgentChat(), active = { address: "t1" };
  globalThis.localStorage = {};
  try {
    assert.throws(() => view.init({}, { focus_handle() {}, bind_keys() { throw new Error("inputs ready"); } }), /inputs ready/);
  } finally { delete globalThis.localStorage; }
  view.currentAddress = active.address;
  view.resolveActiveTarget = () => ({ active });
  view.waitingForChoice = () => false;
  view.composer.set_value = () => assert.fail("pasting non-text changed the draft");
  const paste = view.composer.events.get("paste_other");
  paste({}, { notify() {} });
  assert.match(view.sendErrors.get("t1"), /Drop a file here/);
  view.sendErrors.set("t1", "Check the terminal before sending again.");
  paste({}, { notify() {} });
  assert.match(view.sendErrors.get("t1"), /before sending again/);
});

test("an asynchronous send snapshots the literal multiline prompt and leaves later edits intact", async () => {
  const view = new AgentChat();
  const active = { address: "t1", app: "pi", status: "idle" };
  const original = "  Confirm this turn.\n\n🌱 Keep this line.\n";
  let value = original;
  const emitted = [];
  const cx = { tasks: [], notify() {}, sleep() {}, spawn(f) { this.tasks.push(f); } };
  Object.assign(view, {
    currentAddress: active.address, outbox: {}, messageTarget: active,
    composer: { value: () => value, selected_range: () => ({ start: 10, end: 10 }), set_value(s) { value = s; } },
    sendingTo: new Set(), sendErrors: new Map(), draftStore: { queue: () => [], saveDraft() {} },
    resolveActiveTarget: () => ({ active }), showLauncher: () => false, waitingForChoice: () => false,
    getCommandCatalog: () => ({ items: [] }), ownsPromptReceipt: () => true, promptReceipt() {}, recordSentPrompt() {}, refresh() {},
    async verifiedAction(_target, action) { emitted.push(action.text); return { code: 0 }; },
  });
  view.sendMessage(cx);
  value += "A newly typed follow-up";
  await cx.tasks.shift()(cx);
  assert.deepEqual(emitted, [original]);
  assert.equal(value, original + "A newly typed follow-up");
  value = original;
  view.sendMessage(cx);
  await cx.tasks.shift()(cx);
  assert.equal(value, "");
  active.status = "working";
  value = original;
  view.outbox.add = (_target, text) => emitted.push(text);
  view.sendMessage(cx);
  assert.equal(emitted.at(-1), original);
  assert.equal(value, "");
});

test("a late send result cannot add a bubble to a replacement conversation on the same terminal", () => {
  const view = new AgentChat();
  const addr = "host/t1";
  Object.assign(view, {
    currentAddress: addr, sendSerial: 0, sentByAddress: new Map(), sessionResets: new Map(),
    harnessByAddress: new Map([[addr, "codex:42"]]),
    cache: new Map([[addr, { sessionId: "A", source: "session", messages: [], sessionMessages: [] }]]),
  });
  const receipt = view.promptReceipt(addr, "continue");
  view.cache.get(addr).sessionId = "B";
  view.recordSentPrompt(addr, "continue", {}, receipt);
  assert.equal(view.sentByAddress.has(addr), false);
  view.cache.delete(addr);
  view.harnessByAddress.set(addr, "pi:97");
  assert.equal(view.ownsPromptReceipt(addr, receipt), false);
});

test("a model option clicked before the opening command finishes is checked once against the live picker", async t => {
  t.after(() => { delete globalThis.testSlashRead; });
  const view = new AgentChat();
  const target = { address: "t1", app: "pi" };
  const request = { ...target, prompt: { picker: { kind: "pi" } } };
  const commands = [];
  const tasks = [];
  const cx = { notify() {}, sleep() {}, timer: { after() {} }, spawn(f) { tasks.push(f); } };
  Object.assign(view, {
    resolveActiveTarget: () => ({active: target}), harnessByAddress: new Map(), sessionResets: new Map(),
    currentAddress: "t1", activeInteractiveSlash: new Map(), pendingSlashTrack: new Map(), cache: new Map(), sendingTo: new Set(),
    sendErrors: new Map(), slashFeedback: new Map(), composer: { value: () => "unsent draft" },
    refresh() {}, isChatShown: () => true, verifiedAction: async (snapshot, action) => {
      commands.push([snapshot, action]);
      return { code: 0 };
    },
  });
  globalThis.testSlashRead = async () => ({ code: 0, stdout: '{"text":"Previous reply"}' });
  view.dispatchSlashCommand({ mode: "interactive", dispatch: "/model" }, "/model", target, target, cx, true);
  view.runUserAction(cx, request, { kind: "option", index: 1 });
  assert.equal(tasks.length, 1);
  await tasks.shift()(cx);
  await tasks.shift()(cx);
  assert.equal(tasks.length, 0);
  assert.deepEqual(commands, [[target, { kind: "message", text: "/model", fromControl: true }],
    [request, { kind: "option", index: 1 }]]);
});

function commandView() {
  const active = { address: "lab/t1", app: "opencode", processId: 42 };
  const entry = { source: "session", sessionId: "session-a", sessionMessages: [], termParsed: { meta: {} } };
  const tasks = [], timers = [];
  const cx = { notify() {}, sleep() {}, spawn(task) { tasks.push(task); }, timer: { after(ms, run) { timers.push({ ms, run }); } } };
  const view = new AgentChat();
  Object.assign(view, {
    currentAddress: active.address, composer: input("/status"), cache: new Map([[active.address, entry]]),
    sendingTo: new Set(), slashFeedback: new Map(), pendingSlashTrack: new Map(), activeInteractiveSlash: new Map(),
    sessionResets: new Map(), harnessByAddress: new Map([[active.address, "opencode:42"]]), sendErrors: new Map(),
    resolveActiveTarget: () => ({ active }), refresh() {}, finishDraft() {}, isChatShown: () => true,
  });
  return { active, entry, tasks, timers, cx, view, dispatch: () =>
    view.dispatchSlashCommand({ mode: "immediate", dispatch: "/status" }, "/status", active, { ...active, pid: 42 }, cx) };
}

test("an acknowledged slash command whose result stays unconfirmed reports nothing", async t => {
  const { active, entry, tasks, timers, cx, view, dispatch } = commandView();
  globalThis.testSlashRead = async () => ({ code: 0, stdout: JSON.stringify({ text: "Previous reply" }) });
  t.after(() => { delete globalThis.testSlashRead; });
  let ack;
  view.verifiedAction = () => new Promise(resolve => { ack = resolve; });
  dispatch();
  const run = tasks.shift()(cx);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers.length, 0);
  assert.equal(view.pendingSlashTrack.size, 0);
  ack({ code: 0 });
  await run;
  const track = view.pendingSlashTrack.get(active.address);
  entry.sessionMessages = [{ id:"u1", role:"user", text:"/status" }];
  const echo = "Previous reply\n┃  /status\n┃  Build · Test model";
  for (const screen of [echo, null, "Previous\nreply", "Previous reply\n┃ /sta\n┃ tus"]) {
    view.observeSlashResult(track, active, screen, cx);
  }
  assert.equal(view.slashFeedback.size, 0);
  assert.equal(timers[0].ms, 15000);
  view.observeSlashResult(track, active, "Previous reply\n┃  /status\nWorkspace ready", cx);
  assert.equal(view.slashFeedback.get(active.address).text, "Workspace ready");
  assert.equal(view.pendingSlashTrack.size, 0);
  assert.equal(view.sendErrors.size, 0);
});

test("late command evidence is bounded and never crosses a new provider session or foreground process", async t => {
  globalThis.testSlashRead = async () => ({ code: 1, stderr: "read unavailable" });
  t.after(() => { delete globalThis.testSlashRead; });
  for (const change of ["session", "process", "none"]) {
    const { active, entry, tasks, timers, cx, view, dispatch } = commandView();
    view.verifiedAction = async () => ({ code: 0 });
    dispatch();
    await tasks.shift()(cx);
    const track = view.pendingSlashTrack.get(active.address);
    view.observeSlashResult(track, active, "Unattributable output after a failed baseline read.", cx);
    assert.equal(view.slashFeedback.size, 0);
    if (change === "session") entry.sessionId = "session-b";
    if (change === "process") active.processId++;
    timers.shift().run(cx);
    assert.equal(view.slashFeedback.size, 0);
    if (change === "none") {
      assert.equal(view.pendingSlashTrack.size, 0);
      view.observeSlashResult(track, active, "Late output after the window closed.", cx);
      assert.equal(view.slashFeedback.size, 0);
    }
    assert.equal(view.pendingSlashTrack.size, 0);
  }
});

test("a manually typed native command stays in the draft until the target can run it", async () => {
  const { getStaticCommands } = await import("../mods/agent-chat/slash/slash-catalog.js");
  const { active, cx, view } = commandView();
  active.app = "pi";
  active.status = "working";
  let queue = [];
  const commands = [], queued = [];
  Object.assign(view, {
    messageTarget: active, composer: input("/share"),
    getCommandCatalog: () => ({ items: getStaticCommands("pi"), agent: "pi" }), showLauncher: () => false,
    waitingForChoice: () => false, outbox: { add: (_target, value) => queued.push(value) },
    draftStore: { queue: () => queue }, dispatchSlashCommand: (command, value) => commands.push([command, value]),
  });
  view.sendMessage(cx);
  active.status = "idle";
  queue = ["send this first"];
  view.sendMessage(cx);
  assert.equal(view.composer.value(), "/share");
  assert.match(view.sendErrors.get(active.address), /queued messages finish/);
  assert.deepEqual(commands, []);
  assert.deepEqual(queued, []);
  queue = [];
  view.sendMessage(cx);
  assert.deepEqual(commands.map(([item, text]) => [item.dispatch, item.mode, text]), [["/share", "passthrough", "/share"]]);
});

test("a cold Pi catalog holds possible extension commands and leaves paths and ordinary follow-ups usable", () => {
  const { active, cx, view } = commandView();
  Object.assign(active, { app: "pi", status: "working" });
  const queued = [], knownSkill = { dispatch: "/skill:test", category: "skill" };
  let loading = true, unavailable = false;
  Object.assign(view, {
    composer: input("/subagents"), messageTarget: active, showLauncher: () => false,
    getCommandCatalog: () => ({ items: [knownSkill], loading, unavailable }), waitingForChoice: () => false,
    outbox: { add: (_target, value) => queued.push(value) }, draftStore: { queue: () => [] },
    finishDraft: () => view.composer.set_value(""),
  });
  for (const status of ["working", "idle"]) {
    active.status = status;
    view.sendMessage(cx);
    assert.match(view.sendErrors.get(active.address), /Reading.*commands/);
    assert.equal(view.composer.value(), "/subagents");
    assert.deepEqual(queued, []);
  }
  active.status = "working";
  for (const text of ["read this", "look at /subagents", "/tmp/path with arguments", "/skill:test go"]) {
    view.composer.set_value(text);
    view.sendMessage(cx);
    assert.equal(queued.at(-1), text);
  }
  loading = false;
  view.composer.set_value("/unregistered");
  view.sendMessage(cx);
  assert.equal(queued.at(-1), "/unregistered");
  unavailable = true;
  view.composer.set_value("/subagents");
  view.sendMessage(cx);
  assert.equal(queued.at(-1), "/unregistered");
  assert.equal(view.composer.value(), "/subagents");
  assert.match(view.sendErrors.get(active.address), /menu to retry/);
  active.status = "idle";
  const calls = [];
  view.dispatchSlashCommand = (command, text) => calls.push([command.mode, text]);
  view.sendMessage(cx);
  assert.deepEqual(calls, [["passthrough", "/subagents"]]);
});

test("failed discovery keeps the prior catalog, finishes loading and allows retry from the command menu", async () => {
  const { view, active, cx, tasks } = commandView();
  const meta = { pid: active.processId, fgCwd: "/project" };
  view.termMeta = new Map([[active.address, meta]]);
  const old = [{ dispatch: "/custom", category: "custom", mode: "interactive" },
    { dispatch: "/known-skill", category: "skill", mode: "prompt" }];
  view.commandCatalogs = new Map([[view.catalogKeyFor(active, meta, "opencode"), { items: old }]]);
  view.ensureCommandsLoaded(active, meta, "opencode", true, cx);
  const queue = new QueueDelivery(view, new ComposerState());
  assert.equal(view.getCommandCatalog(active).loading, true);
  assert.equal(queue.commandFor(active, "/known-skill example"), null);
  await tasks.shift()(cx); // This host has no executable for discovery.
  assert.equal(view.getCommandCatalog(active).loading, false);
  assert.equal(view.getCommandCatalog(active).unavailable, true);
  assert.deepEqual(view.getCommandCatalog(active).items, old);
  view.composer = input("/");
  view.composer.focus = () => {};
  view.dismissedTrigger = { start: 0, query: "" };
  view.slashList = { scroll_to_item() {} };
  view.toggleSlashPalette(active, cx);
  assert.equal(view.getCommandCatalog(active).loading, true);
  await tasks.shift()(cx);
  assert.equal(view.getCommandCatalog(active).loading, false);
  assert.equal(queue.commandFor(active, "/known-skill example"), null);
  assert.equal(queue.commandFor(active, "/not-yet-known").mode, "passthrough");
  assert.equal(queue.commandFor(active, "look at /not-yet-known"), null);
});

test("a reviewed queued command uses native result tracking and leaves the ordinary draft and later queue intact", async t => {
  const { active, cx, tasks, view } = commandView();
  active.status = "idle";
  const item = { dispatch: "/qa-command", category: "custom", mode: "passthrough" };
  const head = { id: "one", text: "/qa-command 1" }, later = { id: "two", text: "later" };
  view.draftStore = new ComposerState();
  view.draftStore.saveQueue(active.address, [head, later]);
  view.outbox = new QueueDelivery(view, view.draftStore);
  view.composer = input("A separate draft");
  view.getCommandCatalog = () => ({ items: [item] });
  view.isActionTarget = () => true;
  view.waitingForChoice = () => false;
  view.finishDraft = () => assert.fail("A queue command cleared the independent draft");
  view.verifiedAction = async (_request, action, _cx, selected) => {
    assert.equal(selected(), true);
    assert.equal(action.queued, true);
    assert.equal(action.text, head.text);
    return { code: 0 };
  };
  globalThis.testSlashRead = async () => ({ code: 0, stdout: '{"text":"Previous output"}' });
  t.after(() => { delete globalThis.testSlashRead; });
  view.outbox.runReviewedCommand(active, head, { ...active, pid: 42 }, cx);
  await tasks.shift()(cx);
  assert.deepEqual(view.draftStore.queue(active.address), [later]);
  assert.equal(view.pendingSlashTrack.get(active.address).command, item.dispatch);
  assert.equal(view.composer.value(), "A separate draft");
  assert.equal(view.outbox.pending, null);
  assert.equal(view.outbox.watch, null);
});

test("confirmed Pi reload output invalidates command discovery only once", async t => {
  const { active, entry, tasks, cx, view } = commandView();
  const screen = "Previous reply";
  const reload = "Reloaded keybindings, extensions, skills, prompts, themes, and context files";
  globalThis.testSlashRead = async () => ({ code: 0, stdout: JSON.stringify({ text: screen }) });
  t.after(() => { delete globalThis.testSlashRead; });
  active.app = "pi";
  const meta = { pid: 42, fgName: "pi", fgArgv: ["pi"] };
  view.termMeta = new Map([[active.address, meta]]);
  view.verifiedAction = async () => ({ code: 0 });
  const discoveries = [];
  view.ensureCommandsLoaded = (...args) => discoveries.push(args);
  view.dispatchSlashCommand({ mode: "immediate", dispatch: "/reload" }, "/reload", active,
    { ...active, agentKey: "pi", pid: 42, sessionId: entry.sessionId }, cx);
  await tasks.shift()(cx);
  const track = view.pendingSlashTrack.get(active.address);
  view.observeSlashResult(track, active, screen, cx);
  assert.equal(discoveries.length, 0);
  view.observeSlashResult(track, active, screen + "\n" + reload, cx);
  view.observeSlashResult(track, active, screen + "\n" + reload, cx);
  assert.deepEqual(discoveries, [[active, meta, "pi", true, cx]]);
  assert.equal(view.slashFeedback.get(active.address).text, reload);
});

test("a live Codex side chat detaches the parent history, search, handoff and queued follow-ups", async t => {
  const { active, entry, tasks, cx, view } = commandView();
  Object.assign(active, { app: "codex", status: "idle", turn: 4 });
  const side = "› Ask a follow-up question\n← for agents · ? for shortcuts · Side from main thread · ^/ to switch · ^c to close";
  entry.sessionMessages = [{ role: "assistant", text: "Parent conversation" }];
  entry.messages = entry.sessionMessages;
  const reads = [];
  globalThis.testSlashRead = async args => {
    reads.push(args);
    return { code: 0, stdout: JSON.stringify({ text: args.includes("0") ? side : "Parent conversation\n" + side }) };
  };
  t.after(() => { delete globalThis.testSlashRead; });
  let paused = 0;
  Object.assign(view, {
    historyOpen: true, historyArchive: { messages: entry.messages }, outbox: { pause() { paused++; } },
    readRequests: new Map(), sentByAddress: new Map(), ensureTermMeta: async () => ({ pid: active.processId }),
    ensureCommandsLoaded() { assert.fail("looked up a command in the parent session"); },
    refresh: AgentChat.prototype.refresh,
  });
  view.refresh(cx, true);
  await tasks.shift()(cx);
  const showing = view.cache.get(active.address);
  assert.equal(showing?.termParsed?.meta?.sideChat, true);
  assert.equal(showing.sessionId, null);
  const lateReceipt = { harness: view.harnessByAddress.get(active.address), reset: undefined, sessionId: entry.sessionId };
  assert.equal(view.ownsPromptReceipt(active.address, lateReceipt), false);
  assert.deepEqual(showing.messages, []);
  assert.equal(showing.rawText, side);
  assert.equal(view.historyArchive, null);
  assert.equal(paused, 1);
  assert.equal(view.waitingForChoice(active), true);
  view.toggleHistory(cx);
  assert.equal(view.historyOpen, false);
  view.offerHandoff(active, entry, cx);
  assert.equal(reads.length, 2);
});

test("a remote Pi /model result is confirmed from its current footer without waiting for session history", () => {
  const { active, view, cx } = commandView();
  active.app = "pi";
  const addr = active.address;
  const owner = { addr, app: "pi", pid: active.processId, harness: view.harnessByAddress.get(addr), agentKey: "pi" };
  const track = { owner, command: "/model", submitted: "/model openai-codex/astra" };
  view.pendingSlashTrack.set(addr, track);
  const screen = ["The assistant mentioned openai-codex/astra.", "────────────────", "  2 active agents · ↓/← to inspect",
    "~/project", "30.2%/272k (auto)     (other) astra • medium"].join("\n");
  view.observeSlashScreen(track, active, screen, null, cx);
  assert.equal(view.pendingSlashTrack.get(addr), track);
  view.observeSlashScreen(track, active, screen.replace("(other)", "(openai-codex)"), null, cx);
  assert.equal(view.slashFeedback.get(addr).text, "Current model: openai-codex/astra");
  assert.equal(view.pendingSlashTrack.size, 0);
});

test("activating /model dispatches the harness's model menu once, while Tab or arguments keep the draft editable", async t => {
  const { getStaticCommands } = await import("../mods/agent-chat/slash/slash-catalog.js");
  globalThis.testSlashRead = async () => ({ code: 0, stdout: '{"text":"ready"}' });
  t.after(() => { delete globalThis.testSlashRead; });
  for (const agent of ["pi", "codex", "claude", "antigravity", "opencode", "grok", "copilot"]) {
    const { view, active, tasks, cx } = commandView();
    Object.assign(active, { app: agent, status: "done" });
    const items = getStaticCommands(agent);
    const item = items.find(i => i.name === "/model");
    const command = agent === "opencode" ? "/models" : "/model";
    let text = "/model";
    let range = { start: 6, end: 6 };
    const writes = [];
    Object.assign(view, {
      getCommandCatalog: () => ({ agent, items }), messageTarget: { ...active, pid: active.processId },
      composerFocused: true, isActionTarget: () => true, isConversationTarget: () => true, showLauncher: () => false,
      waitingForChoice: () => false, draftStore: { queue: () => [] }, outbox: {}, suggestions: () => ({ items: [item] }),
      composer: { value: () => text, selected_range: () => range, set_selected_range(r) { range = r; },
        replace(value) { text = text.slice(0, range.start) + value + text.slice(range.end); }, focus() {} },
      verifiedAction: async (_request, action) => { writes.push(action.text); return { code: 0 }; },
    });
    view.handleMenuAction("complete", active, cx);
    assert.equal(text, "/model ");
    assert.equal(tasks.length, 0);
    text = "/model existing-argument";
    range = { start: 6, end: 6 };
    view.activateCommand(item, { start: 0, end: 6 }, cx);
    assert.equal(text, "/model existing-argument");
    assert.equal(tasks.length, 0);
    text = "/model";
    range = { start: 6, end: 6 };
    view.composerFocused = false;
    assert.equal(view.handleMenuAction("activate", active, cx, true), true);
    assert.equal(tasks.length, 1, agent);
    await tasks.shift()(cx);
    assert.deepEqual(writes, [command], agent);
  }
});

test("a typed Pi effort alias confirms only the requested level on the live status line", () => {
  const { view, active, cx } = commandView();
  active.app = "pi";
  const addr = active.address;
  const owner = { addr, app: "pi", pid: active.processId, harness: view.harnessByAddress.get(addr), agentKey: "pi" };
  const track = { owner, command: "/effort", submitted: "/thinking high" };
  view.pendingSlashTrack.set(addr, track);
  const screen = ["> /thinking high", "────────────────", "  1 active agent · ↓/← to inspect",
    "~/project", "33.9%/272k (auto)        (local) model • medium"].join("\n");
  view.observeSlashScreen(track, active, screen, null, cx);
  assert.equal(view.pendingSlashTrack.get(addr), track);
  view.observeSlashScreen(track, active, screen.replace("• medium", "• high"), null, cx);
  assert.equal(view.slashFeedback.get(addr).text, "Thinking level: high");
  assert.equal(view.pendingSlashTrack.size, 0);
});

test("the working Pi composer dispatches the armed thinking control while preserving queued follow-ups", async t => {
  const { getStaticCommands } = await import("../mods/agent-chat/slash/slash-catalog.js");
  const { view, active, cx, tasks } = commandView();
  globalThis.testSlashRead = async () => ({ code: 0, stdout: '{"text":"ready"}' });
  t.after(() => { delete globalThis.testSlashRead; });
  Object.assign(active, { app: "pi", status: "working" });
  const writes = [], queued = ["later"];
  Object.assign(view, {
    messageTarget: { ...active, agentKey: "pi", pid: active.processId }, composer: input(),
    getCommandCatalog: () => ({ agent: "pi", items: getStaticCommands("pi") }), showLauncher: () => false,
    waitingForChoice: () => false, outbox: { add: (_target, text) => queued.push(text) }, draftStore: { queue: () => queued },
    verifiedAction: async (_request, action) => { writes.push([action.kind, action.text]); return { code: 0 }; },
  });
  for (const text of ["/thinking ", "/effort ", "/thinking high", "/model"]) {
    view.composer.set_value(text);
    view.sendMessage(cx);
    assert.equal(tasks.length, 1);
    await tasks.shift()(cx);
  }
  assert.deepEqual(writes, ["/thinking", "/thinking", "/thinking high", "/model"].map(text => ["pi-control", text]));
  assert.deepEqual(queued, ["later"]);
});
