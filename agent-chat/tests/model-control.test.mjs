import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadNativeView, seed, setEntry } from "./native-view.mjs";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.js";
import test from "node:test";

// Exercise the native view's real init and nested header. Herdr's check
// renders an empty workspace, where the model control is never mounted.
const ui = `
  export class View {}
  export function div() {
    let element;
    const state = { click: null };
    element = new Proxy(state, { get(target, name) {
      if (name in target) return target[name];
      if (name === "when") return (ok, render) => ok ? render(element) : element;
      if (name === "id") return id => { globalThis.drawn?.set(id, target); return element; };
      if (name === "accessibility_label") return label => { target.label = label; return element; };
      if (name === "tab_stop") return value => { target.tabStop = value; return element; };
      if (name === "disabled") return value => { target.disabled = value; return element; };
      if (name === "on_click") return callback => { target.click = callback; return element; };
      if (name === "on_drop") return callback => { globalThis.fileDrop = callback; return element; };
      if (name === "on_key_down") return callback => { target.keyDown = callback; return element; };
      if (name === "tooltip") return value => { target.hint = value; return element; };
      return () => element;
    }});
    return element;
  }
  export const svg = div, image = div, v_flex = div, h_flex = div, Textarea = {new: div}, Input = {new: div}, TextView = div;
  export const InputState = {new: div}, ScrollHandle = {new: div}, TextareaState = {new: div};
`;
const host = `
  export const checking = () => true, props = () => globalThis.testPlacement ?? {}, terminals = () => [];
  export const agents = terminals, spaces = terminals, panes = terminals, focused = props, exec = (...args) => globalThis.outputTestExec?.(...args) ?? props(),
    hc = props, layout = props, run = props, theme = props, window = () => globalThis.testWindow ?? props(), settings = props,
    closeOverlay = id => globalThis.closedChat?.push(id), nextCommand = props, pickFiles = props, knownAgents = terminals;
`;
const Chat = await loadNativeView(ui + host);

test("saved output paging keeps its focused controls and copies only the verified page", async t => {
  const source = (await readFile(new URL("../mods/agent-chat/agents/session-extractor.js", import.meta.url), "utf8"))
    .replace(/\r\n/g, "\n").split("const SESSION_EXTRACTOR_PY = String.raw`")[1].split("`;")[0];
  globalThis.drawn = new Map();
  globalThis.testNativeButtons = new Set();
  t.after(() => { delete globalThis.outputTestExec; delete globalThis.drawn; delete globalThis.testNativeButtons; });
  let resolveRun, requested, signal;
  globalThis.outputTestExec = async (_bin, args, options) => {
    assert.equal(options.on, "output-test");
    if (args.some(arg => arg.includes("sys.version_info"))) return { code: 0, stdout: "3.15" };
    if (args.includes("inspect")) return { code: 0, stdout: JSON.stringify({ source, digest: "test-digest" }) };
    assert.ok(args.includes("run"));
    requested = JSON.parse(args.at(-1)).outputPage;
    signal();
    return new Promise(done => { resolveRun = outputPage => done({ code: 0, stdout: JSON.stringify({ ok: true, sessionId: "s", outputPage }) }); });
  };
  const view = new Chat();
  const rows = [];
  const active = { address: "output-test/t1", processId: 7 };
  const result = { text: "first…last", ref: "sample", length: 5000 };
  const entry = { sessionId: "s", processId: 7, sessionLookup: { agent: "pi" },
    messages: [{ id: "m", blocks: [{ kind: "activities", items: [{ result }] }] }] };
  setEntry(view, active.address, entry);
  view.currentAddress = active.address;
  view.resolveActiveTarget = () => ({ active });
  let copied;
  const cx = { notify() {}, write_to_clipboard: text => { copied = text; }, spawn: fn => rows.push(fn(cx)) };
  const draw = () => view.renderSavedOutput({}, active.address, "m", 0, 0, result, "detail");
  const click = name => {
    const id = "detail-output-" + name;
    assert.ok(testNativeButtons.has(id) && drawn.get(id).tabStop);
    drawn.get(id).click({}, cx);
  };
  const start = async name => {
    const started = new Promise(done => { signal = done; });
    click(name);
    await Promise.race([started, rows.at(-1).then(() => { throw new Error("Output read did not reach the helper"); })]);
    return requested.offset;
  };
  const finish = async text => {
    resolveRun({ ref: "sample", size: 4096, offset: requested.offset, length: 5000, text });
    await rows.pop();
    draw();
  };
  draw();
  assert.equal(await start("toggle"), 0);
  assert.deepEqual(requested, { sessionId: "s", messageId: "m", block: 0, item: 0, ref: "sample", offset: 0 });
  await finish("current page");
  click("copy");
  assert.equal(copied, "current page");
  assert.equal(await start("next"), 4096);
  await finish("an error on the last page");
  click("copy");
  assert.equal(copied, "an error on the last page");
  assert.equal(drawn.get("detail-output-next").disabled, true);
  assert.equal(await start("prev"), 0);
  entry.sessionId = "replacement";
  await finish("late result from an old session");
  assert.equal(view.outputReader, null);
  assert.equal(copied, "an error on the last page");
});

test("review file, commit and quote rows support native keyboard activation and range selection", async t => {
  const { WorkspaceReview } = await import("../mods/agent-chat/review/review-view.js");
  const { parsePatch } = await import("../mods/agent-chat/review/review-data.js");
  const review = Object.create(WorkspaceReview.prototype);
  review.filter = { value: () => "" };
  const file = { path: "a.txt", scopes: ["Working tree"] };
  const commit = { sha: "a".repeat(40), subject: "Initial text" };
  const context = { files: [file], commits: [commit], mode: "worktree" };
  const cx = { notify() {}, stop_propagation() {} };
  globalThis.drawn = new Map();
  globalThis.testNativeButtons = new Set();
  t.after(() => { delete globalThis.testNativeButtons; delete globalThis.drawn; });
  const activate = (id, label) => {
    const row = drawn.get(id);
    assert.ok(testNativeButtons.has(id), `${id} needs native keyboard activation`);
    assert.equal(row.tabStop, true);
    assert.equal(row.label, label);
    row.click({}, cx);
  };
  let picked;
  review.select = selected => { picked = selected; };
  review.renderIndex({}, context);
  activate("review-file-0", file.path);
  assert.equal(picked, file);
  review.source = (_mode, selected) => { picked = selected; };
  review.renderIndex({}, { ...context, mode: "history" });
  activate(`review-commit-${commit.sha}`, commit.subject);
  assert.equal(picked, commit);
  const selection = { file, scope: "Working tree", hunkIndex: 0, patch: parsePatch("@@ -1 +1 @@\n-old\n+new\n") };
  let quote;
  const draw = () => review.renderDiff({}, selection, text => { quote = text; });
  draw();
  const prefix = "review-lines-a.txt-Working tree-0-";
  activate(prefix + "0", "Removed line 1, -old");
  draw();
  assert.ok(testNativeButtons.has(prefix + "1"));
  drawn.get(prefix + "1").keyDown({ keystroke: "shift-enter" }, cx);
  assert.deepEqual(selection.range, [0, 1]);
  draw();
  activate("review-quote", "Add 2 lines to chat");
  assert.match(quote, /    -old\n    \+new$/);
});

test("OpenCode and Antigravity advertise their native command names", async () => {
  const { getStaticCommands } = await import("../mods/agent-chat/slash/slash-catalog.js");
  const names = agent => getStaticCommands(agent).map(item => item.dispatch);
  assert.ok(names("opencode").includes("/agents") && names("opencode").includes("/skills"));
  for (const stale of ["/agent", "/share"]) assert.ok(!names("opencode").includes(stale));
  assert.ok(names("antigravity").includes("/usage") && !names("antigravity").includes("/status"));
});

test("Copilot help offers a verified Close and the underlying terminal", () => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  const active = { address: "local/t2", app: "copilot", status: "idle" };
  const picker = parseTerminalOutput(" GLOBAL   ┃\n /help   show full help   ┃\n ?    show quick help  ┃\n↑/↓ scroll · esc close",
    { agentKey: "copilot", status: "idle" }).meta.picker;
  let action;
  view.sendQuickApproval = (_cx, request, key) => { action = [request.prompt.picker.kind, key]; };
  view.openUnderlyingTerminal = target => { action = target.address; };
  globalThis.drawn = new Map();
  view.renderPickerCard({}, active, picker);
  drawn.get("pk-esc").click({}, {});
  assert.deepEqual(action, ["copilot-help", "escape"]);
  drawn.get("model-sign-in-terminal").click({}, {});
  assert.equal(action, active.address);
});

test("a Node-hosted Grok tab snapshots both its native executable identity and its real harness", () => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  const active = { address: "host/t1", app: "node", processId: 42, status: "idle", program: { key: "node", agent: true } };
  const terminal = { address: active.address, pid: 7, foreground: { pid: 42, name: "MainThread", argv: ["node", "/node_modules/@xai-official/grok/bin/grok"] } };
  view.frameSnapshot = { terminals: [terminal], agents: [], panes: [], spaces: [], focused: null };
  const request = view.actionSnapshot(active);
  assert.equal(request.app, "node");
  assert.equal(request.agentKey, "grok");
  assert.equal(request.pid, 42);
  assert.ok(request.foregroundProgram.includes("/node_modules/@xai-official/grok/bin/grok"));
  terminal.foreground = { pid: 43, name: "node", argv: ["node", "server.js"] };
  assert.equal(view.actionSnapshot(active).agentKey, null);
});

test("Copilot lists its session model command and its permission buttons announce consequences", async () => {
  const { discoverAgentCommands } = await import("../mods/agent-chat/slash/slash-discovery.js");
  const active = { address: "t1", app: "copilot", status: "idle", program: { key: "copilot", agent: true } };
  const { items } = await discoverAgentCommands(active, { agent: "copilot" });
  assert.deepEqual(items.filter(i => i.mode !== "passthrough").map(i => [i.name, i.mode]), [["/model", "interactive"], ["/permissions", "interactive"],
    ["/context", "immediate"], ["/usage", "immediate"], ["/help", "interactive"]]);
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  globalThis.drawn = new Map();
  const opt = { text: "Manual Approval", description: "Require approval for each request", current: true, selected: true, lineIndex: 0 };
  view.renderPickerCard({}, active, { kind: "copilot-permissions", lines: [opt.text], selectedOptionIdx: 0, options: [opt] });
  assert.equal(drawn.get("pk-opt-0").label, "Manual Approval · Require approval for each request · Current mode");
});

test("the header reports the active model and typed /model arguments reach the native command", () => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  const label = view.renderModelLabel({}, { model: "test-model", modelProvider: "another-provider" }, false);
  assert.equal(label.hint, "another-provider · test-model");
  assert.equal(label.click, null);
  assert.notEqual(label.tabStop, true);
  for (const [app, text] of [["pi", "/model openai-codex/gpt-6.2-astra"], ["antigravity", "/model Gemini 4 Neon"]]) {
    const active = { address: "work/t1", app, status: "idle", processId: 42 };
    view.currentAddress = active.address;
    view.resolveActiveTarget = () => ({ active });
    view.isChatShown = () => true;
    view.composer = { value: () => text };
    view.messageTarget = view.actionSnapshot(active);
    let dispatched;
    view.dispatchSlashCommand = (item, submitted) => { dispatched = [item.dispatch, submitted]; };
    view.sendMessage({ notify() {} });
    assert.deepEqual(dispatched, ["/model", text]);
  }
});

test("interaction cards expose named choices and open the terminal for an unreadable selection", () => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  const active = { address: "t4", app: "pi", status: "working" };
  view.actionSnapshot = (_target, prompt) => ({ prompt, address: active.address });
  let selected;
  view.runUserAction = (_cx, _request, action) => { selected = action; };
  globalThis.drawn = new Map();
  const options = ["Keep the current branch", "Start a new branch"].map((text, lineIndex) => ({ text, lineIndex, selected: !lineIndex }));
  view.renderPickerCard({}, active, { kind: "pi-choice", title: "Which branch?", options,
    selectedOptionIdx: 0, lines: options.map(item => item.text) });
  const button = drawn.get("pk-opt-1");
  assert.equal(button.label, "Start a new branch");
  button.click({}, {});
  assert.deepEqual(selected, { kind: "option", index: 1 });
  for (const id of ["pk-up", "pk-down", "pk-enter"]) assert.equal(drawn.has(id), false);

  drawn.clear();
  view.openUnderlyingTerminal = target => { selected = target.address; };
  view.renderPickerCard({}, active, { kind: "terminal-only", title: "Choose a branch", options: [], selectedOptionIdx: -1 });
  const native = [...drawn.values()].filter(el => el.click);
  assert.equal(native.length, 1);
  native[0].click();
  assert.equal(selected, "t4");
  for (const [footer, label] of [["Enter to select · Esc to close", "Cancel"], ["Enter to select", null]]) {
    drawn.clear();
    const parsed = parseTerminalOutput(["Select an option", "❯ First", "  Second", footer].join("\n"),
      { expectPicker: true, status: "idle" }).meta;
    view.renderPickerCard({}, active, parsed.picker);
    assert.equal(drawn.get("pk-esc")?.label ?? null, label);
    if (label) {
      drawn.get("pk-esc").click({}, {});
      assert.deepEqual(selected, { kind:"key", key:"escape" });
    }
  }
  delete globalThis.drawn;
});

test("a saved slash draft cannot consume keys used to select an answer", () => {
  const view = new Chat();
  const target = { address: "t4" };
  view.composerFocused = true;
  view.waitingForChoice = () => true;
  view.slashTrigger = () => { throw new Error("Hidden draft was consulted"); };
  assert.equal(view.handleMenuAction("complete", target, {}), false);
  view.waitingForChoice = () => false;
  view.composerFocused = false;
  assert.equal(view.handleMenuAction("complete", target, {}), false);
});

test("Escape dispatches the visible safe cancellation before closing an overlay and does not reject a request in a stack", t => {
  const active = { address: "work/t1", app: "codex", status: "working" };
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  const sent = [];
  globalThis.drawn = new Map();
  globalThis.closedChat = [];
  t.after(() => { delete globalThis.drawn; delete globalThis.closedChat; delete globalThis.testPlacement; });
  Object.assign(view, {
    currentAddress: active.address, resolveActiveTarget: () => ({ active }), syncHarness: () => false,
    isConversationTarget: () => true, showLauncher: () => false, isChatShown: () => false,
    maybeMarkSeen() {}, syncAnswer() {}, reviewFolder() {}, handleMenuAction: () => false,
    renderHeader() {}, renderMessages() {}, renderComposer() {}, renderTurnIndex() {},
    sendQuickApproval: (_cx, request, key) => sent.push([request.address, key]),
  });
  const cx = { notify() {}, stop_propagation() { this.handled = true; } };
  const key = (prompt, placement, held = false) => {
    globalThis.testPlacement = placement;
    setEntry(view, active.address, { termParsed: { meta: prompt } });
    view.render(cx);
    cx.handled = false;
    drawn.get("agent-chat-root").keyDown({ key: "escape", keystroke: "escape", is_held: held }, cx);
    return cx.handled;
  };
  const picker = parseTerminalOutput("Select Model and Effort\n› 1. First\n  2. Second\nenter select · esc back", { agentKey: "codex" }).meta;
  const reject = { approvalKind: "opencode-permission", approvalLines: ["ctrl+f fullscreen  ⇆ select  enter confirm"] };
  const interrupt = { approvalKind: "codex-question", approvalLines: ["Question 1/1", "Where?", "", "enter to submit answer | esc to interrupt"] };
  assert.equal(key(picker, { stack: "main" }), true);
  assert.equal(key(picker, { overlay: "chat" }), true);
  assert.equal(key(picker, { overlay: "chat" }, true), true);
  assert.deepEqual(sent, [[active.address, "escape"], [active.address, "escape"]]);
  assert.deepEqual(closedChat, []);
  assert.equal(key(reject, { stack: "main" }), false);
  assert.equal(key(interrupt, { stack: "main" }), false);
  assert.equal(key(reject, { overlay: "chat" }), true);
  assert.deepEqual(closedChat, ["chat"]);
  assert.equal(sent.length, 2);
});

test("a new control surface transfers a visible editor or its original stack terminal exactly once", t => {
  const active = { address: "t1", app: "pi" };
  const view = new Chat();
  const calls = [], tasks = [];
  const cx = { timer: { after(_ms, task) { tasks.push(task); } } };
  let choices = true, shown = true;
  Object.assign(view, {
    outbox: {}, handle: { focus: () => calls.push("root"), is_focused: () => false },
    composer: { focus: () => calls.push("editor") }, resolveActiveTarget: () => ({ active }),
    waitingForChoice: () => choices, isConversationTarget: () => true, isChatShown: () => shown,
    showLauncher: () => false, reviewFolder() {}, review: { isOpenFor: () => false },
  });
  globalThis.testPlacement = { stack:"chat", terminal:"t1", active:true };
  t.after(() => { delete globalThis.testPlacement; });
  view.syncControlFocus(active, true, cx);
  tasks.shift()();
  view.syncControlFocus(active, true, cx);
  assert.deepEqual(calls, ["root"]);
  assert.equal(tasks.length, 0);
  choices = false;
  view.syncControlFocus(active, true, cx);
  assert.equal(tasks.length, 0);
  choices = true;
  view.composerFocused = true;
  view.syncControlFocus(active, true, cx);
  tasks.shift()();
  assert.deepEqual(calls, ["root", "root"]);
  view.syncControlFocus(active, false, cx);
  view.composerFocused = false;
  globalThis.testPlacement.terminal = "other";
  view.syncControlFocus(active, true, cx);
  assert.equal(tasks.length, 0);
  view.syncControlFocus(active, false, cx);
  globalThis.testPlacement.terminal = "t1";
  globalThis.testPlacement.active = false;
  view.syncControlFocus(active, true, cx);
  assert.equal(tasks.length, 0);
  globalThis.testPlacement.active = true;
  view.syncControlFocus(active, true, cx);
  shown = false;
  tasks.shift()();
  assert.deepEqual(calls, ["root", "root"]);
  // The empty first frame may be replaced before the composer receives its
  // first focus event. Preserve the handover to the now-visible picker.
  view.syncControlFocus(active, false, cx);
  choices = false;
  shown = true;
  view.syncControlFocus(active, true, cx);
  choices = true;
  view.syncControlFocus(active, true, cx);
  assert.equal(tasks.length, 2);
  tasks.splice(0).forEach(task => task());
  assert.deepEqual(calls, ["root", "root", "root"]);
});

test("the queue exposes keyboard recovery for exactly the reviewed item and conversation", t => {
  const active = { address: "work/t4", app: "pi", processId: 12, status: "error" };
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  view.currentAddress = active.address;
  view.resolveActiveTarget = () => ({ active });
  view.waitingForChoice = () => false;
  const queue = view.outbox;
  queue.open = true;
  setEntry(view, active.address, { sessionId: "thread-a" });
  const items = [{ id:"one", text:"try this" }, { id:"two", text:"next task" }];
  view.draftStore.saveQueue(active.address, items);
  globalThis.drawn = new Map();
  t.after(() => { delete globalThis.drawn; });
  const sends = [];
  queue.advance = (target, _cx, manual, session) => sends.push([target.address, manual, session]);
  const cx = { notify() {} };
  queue.render({}, active);
  const next = drawn.get("queue-control");
  assert.equal(next.label, "Send next");
  for (const id of ["queue-expand", "queue-control", "queue-edit-one", "queue-remove-two", "queue-first-two"]) {
    assert.equal(drawn.get(id).tabStop, true, id);
  }
  next.click({}, cx);
  view.entryOf(active.address).sessionId = "thread-b";
  next.click({}, cx);
  view.entryOf(active.address).sessionId = "thread-a";
  view.draftStore.saveQueue(active.address, [{ ...items[0], deliveryUnconfirmed: true }, items[1]]);
  next.click({}, cx);
  queue.render({}, active);
  assert.equal(drawn.get("queue-control").label, "Resend next");
  view.draftStore.saveQueue(active.address, items.slice().reverse());
  next.click({}, cx);
  assert.deepEqual(sends, [[active.address, true, "thread-a"]]);
  view.waitingForChoice = () => true;
  queue.render({}, active);
  assert.equal(drawn.get("queue-control").disabled, true);
});

test("a reclassified queue item needs the button for the exact visible command and destination", t => {
  const active = { address: "lab/t9", app: "pi", processId: 13, status: "idle" };
  const view = new Chat(); view.init({}, { focus_handle: () => ({}) });
  view.currentAddress = active.address;
  view.resolveActiveTarget = () => ({ active });
  view.waitingForChoice = () => false;
  view.isActionTarget = () => true;
  view.getCommandCatalog = () => ({ items: [{ dispatch: "/subagents", mode: "interactive", category: "extension" }] });
  view.actionSnapshot = () => ({ address: active.address, pid: 13 });
  setEntry(view, active.address, { sessionId: "first" });
  const head = { id: "one", text: "/subagents example" };
  view.draftStore.saveQueue(active.address, [head]);
  const calls = [];
  view.dispatchSlashCommand = (...args) => { calls.push(args.slice(0, 4)); args[6].finish(true); };
  globalThis.drawn = new Map();
  t.after(() => { delete globalThis.drawn; });
  view.outbox.render({}, active);
  assert.equal(drawn.has("queue-control"), false);
  const run = drawn.get("queue-run-command");
  assert.match(run.label, /\/subagents.*pi.*lab\/t9/);
  assert.equal(run.tabStop, true);
  const cx = { notify() {} };
  setEntry(view, active.address, { sessionId: "next" });
  run.click({}, cx);
  setEntry(view, active.address, { sessionId: "first" });
  view.draftStore.saveQueue(active.address, [{ ...head, text: "/subagents someone else" }]);
  run.click({}, cx);
  assert.equal(calls.length, 0);
  view.draftStore.saveQueue(active.address, [head]);
  run.click({}, cx);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], head.text);
  assert.deepEqual(view.draftStore.queue(active.address), []);
});

test("the composer exposes keyboard actions, the platform send shortcut and the current queue action", t => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  const active = { address: "t7", app: "pi", status: "idle", program: { key: "pi", agent: true } };
  view.currentAddress = active.address;
  let hasText = true;
  view.composerControls = () => ({ hasText });
  let sent = 0;
  let focused = 0;
  view.sendMessage = () => { sent++; };
  view.focusEditor = () => { focused++; };
  globalThis.drawn = new Map();
  t.after(() => { delete globalThis.drawn; delete globalThis.testWindow; delete globalThis.fileDrop; });
  for (const [platform, shortcut] of [["macos", "⌘ Enter"], ["windows", "Ctrl+Enter"]]) {
    globalThis.testWindow = { platform };
    view.renderComposer({}, active, null, {});
    assert.equal(drawn.get("chat-send-btn").hint, `Send message (${shortcut})`);
    for (const [id, label] of [["attach-files", "Add file references"], ["chat-slash-btn", "Slash commands"], ["chat-send-btn", "Send message"]]) {
      assert.equal(drawn.get(id).label, label);
      assert.equal(drawn.get(id).tabStop, true);
    }
  }
  const stages = [];
  view.attachFiles = (target, _cx, paths) => stages.push([target.address, paths]);
  drawn.get("attach-files").click({}, {});
  fileDrop({ paths: ["/tmp/mock.png"] }, {});
  assert.deepEqual(stages, [[active.address, undefined], [active.address, ["/tmp/mock.png"]]]);
  drawn.get("chat-send-btn").click({}, {});
  assert.deepEqual([sent, focused], [1, 1]);
  hasText = false;
  view.renderComposer({}, { ...active, status: "working" }, null, {});
  assert.equal(drawn.get("chat-send-btn").disabled, true);
  assert.equal(drawn.get("chat-send-btn").label, "Queue follow-up");
  assert.equal(drawn.get("chat-stop-btn").label, "Interrupt agent");
  assert.equal(drawn.get("chat-stop-btn").tabStop, true);
  drawn.get("chat-send-btn").click({}, {});
  assert.equal(sent, 1);
});

test("a pending write cannot follow a different session resumed in the same CLI process and turn", async () => {
  const target = { address: "t1", app: "pi", processId: 120, status: "idle" };
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  view.currentAddress = target.address;
  view.resolveActiveTarget = () => ({ active: target });
  view.isChatShown = () => true;
  view.showLauncher = () => false;
  setEntry(view, target.address, { sessionId: "first" });
  const snapshot = view.actionSnapshot(target);
  setEntry(view, target.address, { sessionId: "second" });
  await assert.rejects(view.verifiedAction(snapshot, {kind: "message", text:"draft for first session"}, null), /changed/);
});

test("direct native slash commands are recognized only in their own CLI and at the command head", async () => {
  const { getStaticCommands, matchArmedCommand, filterCommands } = await import("../mods/agent-chat/slash/slash-catalog.js");
  for (const [name, head] of [["grok", "/rewind"], ["copilot", "/fleet"], ["pi", "/share"], ["codex", "/archive"]]) {
    const items = getStaticCommands(name);
    assert.equal(filterCommands(items, { query: head.slice(1) })[0].dispatch, head);
    assert.equal(matchArmedCommand(head + " sample", items)?.dispatch, head);
    for (const text of ["Describe " + head, head + "/file", head + "-unknown"]) assert.equal(matchArmedCommand(text, items), null);
    assert.equal(matchArmedCommand(head, getStaticCommands("generic")), null);
  }
  assert.equal(matchArmedCommand("/tmp", getStaticCommands("codex")), null);
});

test("a stale slash suggestion cannot replace the draft of another chat or a resumed session", () => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  const active = { address: "t1", app: "pi", processId: 37, status: "idle" };
  Object.assign(view, { currentAddress: "t1", resolveActiveTarget: () => ({ active }),
    showLauncher: () => false, isChatShown: () => true });
  setEntry(view, "t1", { sessionId: "first" });
  view.messageTarget = view.actionSnapshot(active);
  const draft = { prefix: "/", start: 0, end: 3, query: "mo" };
  const completed = [];
  view.slashTrigger = () => draft;
  view.completeCommand = item => completed.push(item.dispatch);
  globalThis.drawn = new Map();
  view.renderSlashPalette({}, draft, [{ id: "model", dispatch: "/model" }]);
  const click = () => drawn.get("slash-model").click({}, {});
  active.address = view.currentAddress = "t2";
  click();
  active.address = view.currentAddress = "t1";
  setEntry(view, "t1", { sessionId: "resumed" });
  click();
  assert.deepEqual(completed, []);
  setEntry(view, "t1", { sessionId: "first" });
  click();
  assert.deepEqual(completed, ["/model"]);
});

test("Claude launched with slash commands disabled keeps /model literal and offers no model button", async () => {
  const { discoverAgentCommands } = await import("../mods/agent-chat/slash/slash-discovery.js");
  const { slashCommandsDisabled } = await import("../mods/agent-chat/slash/slash-catalog.js");
  const argv = ["claude", "--strict-mcp-config", "--disable-slash-commands"];
  const target = { address: "t1", processId: 31, app: "claude", status: "idle", foregroundArgv: argv };
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  assert.deepEqual(view.getCommandCatalog(target), { agent: "claude", items: [], disabled: true, loading: false });
  assert.deepEqual((await discoverAgentCommands(target, { agent: "claude", argv })).items, []);
  globalThis.drawn = new Map();
  view.renderModelLabel({}, { model: "Sonnet" }, false);
  assert.equal(drawn.get("chat-model").click, null);
  assert.equal(slashCommandsDisabled("claude", ["claude", "--system-prompt", "--disable-slash-commands"]), false);
  assert.equal(slashCommandsDisabled("claude", ["claude", "--", "--disable-slash-commands"]), false);
});

test("an agent without a verified command catalog uses its own terminal for typed commands", t => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  const active = { address: "box/t7", app: "custom-agent", processId: 128, status: "idle", program: { key: "agent", agent: true } };
  const cx = { notify() {} };
  view.currentAddress = active.address;
  seed(view, active);
  view.resolveActiveTarget = () => ({ active });
  view.isChatShown = () => true;
  view.composer = { value: () => "/native", selected_range: () => ({ start: 7, end: 7 }) };
  globalThis.drawn = new Map();
  t.after(() => { delete globalThis.drawn; });
  view.renderComposer({}, active, null, cx);
  assert.equal(drawn.has("chat-slash-btn"), false);
  assert.equal(drawn.has("slash-palette"), false);
  assert.ok(drawn.has("attach-files"));
  let dispatched;
  view.dispatchSlashCommand = (item, text) => { dispatched = [item.dispatch, text]; };
  view.sendMessage(cx);
  assert.deepEqual(dispatched, ["/native", "/native"]);
  active.status = "working";
  dispatched = null;
  view.sendMessage(cx);
  assert.equal(dispatched, null);
  assert.deepEqual(view.draftStore.queue(active.address), []);
  assert.match(view.sendErrors.get(active.address), /after the current turn/);
  assert.equal(view.outbox.commandFor(active, "/native").dispatch, "/native");
  assert.equal(view.outbox.commandFor(active, "/src/file"), null);
  active.status = "idle";
  view.composer = { value: () => "/model", selected_range: () => ({ start: 6, end: 6 }) };
  view.renderComposer({}, active, null, cx);
  assert.ok(drawn.has("slash-native:/model"));
  assert.equal(view.suggestions({ ...active, foregroundName: "zsh" }, view.slashTrigger(), cx).items.length, 0);
});

test("removing a slash command keeps its arguments and cannot edit a replaced agent's draft", t => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  const active = { address: "t1", app: "pi", processId: 41, status: "idle" };
  view.currentAddress = active.address;
  view.resolveActiveTarget = () => ({ active });
  view.isChatShown = () => true;
  let value = "/model 日本語の下書き";
  let selection;
  view.composer = { value: () => value, selected_range: () => ({ start: value.length, end: value.length }),
    set_selected_range(range) { selection = range; }, replace(text) { value = value.slice(0, selection.start) + text + value.slice(selection.end); },
    focus() {} };
  globalThis.drawn = new Map();
  t.after(() => { delete globalThis.drawn; });
  view.renderComposer({}, active, null, {});
  const clear = drawn.get("armed-cmd-clear");
  assert.equal(clear.tabStop, true);
  active.processId++;
  clear.click({}, { notify() {} });
  assert.equal(value, "/model 日本語の下書き");
  view.renderComposer({}, active, null, {});
  drawn.get("armed-cmd-clear").click({}, { notify() {} });
  assert.equal(value, "日本語の下書き");
});

test("every picker harness hands its menu to the composer", () => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  const active = { address: "test/t1", status: "idle", app: "pi" };
  let shown;
  Object.assign(view, {
    currentAddress: active.address, stickToBottom: false, resolveActiveTarget: () => ({ active }),
    syncHarness: () => false, isConversationTarget: () => true, showLauncher: () => false, isChatShown: () => false,
    maybeMarkSeen() {}, syncAnswer() {}, reviewFolder() {}, renderHeader() {}, renderMessages() {},
    renderComposer(_t, _active, entry) { shown = entry?.termParsed?.meta?.picker ?? null; },
  });
  for (const kind of ["pi", "claude", "codex", "antigravity", "opencode", "copilot-model", "grok-model", "pi-choice", "terminal-only"]) {
    const picker = { kind, options: [], selectedOptionIdx: -1 };
    setEntry(view, active.address, { termParsed: { meta: { picker, approvalLines: [] } } });
    shown = null;
    view.render({ notify() {} });
    assert.equal(shown, picker, kind);
  }
});

test("the composer stays visible while a native picker is open", t => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  const active = { address: "test/t1", app: "pi", processId: 31, status: "idle" };
  const cx = { notify() {} };
  view.currentAddress = active.address;
  view.resolveActiveTarget = () => ({ active });
  view.isChatShown = () => true;
  view.composer = { value: () => "/model", selected_range: () => ({ start: 6, end: 6 }) };
  globalThis.drawn = new Map();
  t.after(() => { delete globalThis.drawn; });
  const picker = { kind: "pi", title: "Select model", options: [], lines: [], selectedOptionIdx: 0, searchQuery: "" };
  const pickerEntry = { termParsed: { meta: { picker, approvalLines: [] } } };
  setEntry(view, active.address, pickerEntry);
  let card = null;
  view.renderPickerCard = (_t, _active, shownPicker) => { card = shownPicker; };
  view.renderComposer({}, active, pickerEntry, cx);
  assert.ok(drawn.has("attach-files"));
  assert.equal(card, picker);
  const blockedEntry = { termParsed: { meta: { approvalKind: "permission", approvalLines: ["Allow this command?"] } } };
  setEntry(view, active.address, blockedEntry);
  drawn.clear();
  view.renderComposer({}, active, blockedEntry, cx);
  assert.equal(drawn.has("attach-files"), false);
});

test("clearing through the model card updates the native search even when set_value emits no change", async t => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  const active = { address: "remote/t1", app: "pi", status: "idle" };
  const picker = { kind: "pi", title: "Select model", searchQuery: "opus", options: [], lines: [], selectedOptionIdx: -1 };
  const timers = [], tasks = [], calls = [];
  let value = "opus", release;
  view.modelFilterInput = { value: () => value, set_value: next => { value = next; }, focus() {} };
  view.isActionTarget = () => true;
  view.refresh = () => {};
  view.verifiedAction = async (request, action) => {
    calls.push([request.prompt.picker.searchQuery, action.query]);
    if (calls.length === 1) await new Promise(resolve => { release = resolve; });
    return { code: 0 };
  };
  const cx = { notify() {}, timer: { after: (_ms, fn) => timers.push(fn) }, spawn: fn => tasks.push(fn(cx)) };
  globalThis.drawn = new Map();
  t.after(() => { delete globalThis.drawn; });
  view.syncModelSearch(active, picker, cx);
  view.renderPickerCard({}, active, picker);
  drawn.get("clear-model-search").click({}, cx);
  assert.equal(value, "");
  timers.shift()(cx);
  const field = view.modelSearch;
  view.queueModelSearch(field, "so", cx);
  view.queueModelSearch(field, "sonnet", cx);
  timers.splice(0).forEach(fn => fn(cx));
  assert.deepEqual(calls, [["opus", ""]]);
  release();
  await tasks[0];
  await tasks[1];
  assert.deepEqual(calls, [["opus", ""], ["", "sonnet"]]);
  view.queueModelSearch(field, "other", cx);
  view.syncModelSearch(null, null, cx);
  timers.shift()(cx);
  assert.equal(calls.length, 2);
});

test("the native reasoning command wins over compatibility spellings and unrelated visibility toggles", async () => {
  const { getStaticCommands, matchArmedCommand, filterCommands } = await import("../mods/agent-chat/slash/slash-catalog.js");
  for (const [agent, alias, native] of [["pi", "/effort", "/thinking"], ["claude", "/thinking", "/effort"]]) {
    const items = getStaticCommands(agent);
    assert.equal(matchArmedCommand(alias + " high", items).nativeCommand, native);
    assert.equal(filterCommands(items, { query: alias.slice(1) })[0].name, native);
    const projectCommand = { dispatch: alias, name: alias, description: "Project command" };
    assert.equal(matchArmedCommand(alias, [...items, projectCommand]), projectCommand);
  }
  assert.match(matchArmedCommand("/thinking", getStaticCommands("antigravity")).description, /streaming/);
  for (const head of ["/thinking", "/effort", "/variants"]) {
    assert.equal(matchArmedCommand(head, getStaticCommands("opencode")).mode, "interactive");
  }
});

test("escape reaches the picker card while its search field holds focus", async () => {
  const source = await readFile(new URL("../mods/agent-chat/main.js", import.meta.url), "utf8");
  assert.match(source, /keystroke: "escape", action: "agent-chat-dismiss-picker", context: "AgentChatPicker > Input"/);
  assert.equal(source.match(/\.key_context\("AgentChatPicker"\)/g).length, 2);
  assert.equal(source.match(/\.on_action\("agent-chat-dismiss-picker"/g).length, 2);
});

test("dismissing the picker sends escape only when the card offers a cancel", () => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}) });
  const active = { address: "test/t1", app: "pi", processId: 41, status: "blocked" };
  const picker = { kind: "pi", title: "Select model", options: [], lines: [], selectedOptionIdx: 0, searchQuery: "", cancelLabel: "Cancel" };
  setEntry(view, active.address, { termParsed: { meta: { picker, approvalLines: [] } } });
  const sent = [];
  view.sendQuickApproval = (_cx, request, key) => sent.push([request.address, key]);
  assert.equal(view.dismissPicker(active, {}), true);
  assert.deepEqual(sent, [["test/t1", "escape"]]);
  setEntry(view, active.address, { termParsed: { meta: { picker: { ...picker, cancelLabel: null }, approvalLines: [] } } });
  assert.equal(view.dismissPicker(active, {}), false);
  assert.equal(sent.length, 1);
});
