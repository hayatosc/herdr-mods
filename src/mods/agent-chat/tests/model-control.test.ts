import { required } from "./required.ts";
import type { Task } from "./native-types.ts";
import { field } from "../../../shared/decode.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadNativeView, setEntry } from "./native-view.ts";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.ts";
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
      if (name === "child") return child => {
        if (typeof child === "string") globalThis.visibleText?.push(child);
        return element;
      };
      if (name === "h") return height => { target.height = height; return element; };
      if (name === "max_h") return height => { target.maxHeight = height; return element; };
      if (name === "overflow_y_scroll") return () => { target.scrollable = true; return element; };
      if (name === "key_context") return context => { target.context = context; return element; };
      if (name === "on_action") return (action, handler) => { (target.actions ??= {})[action] = handler; return element; };
      if (name === "accessibility_label") return label => { target.label = label; return element; };
      if (name === "tab_stop") return value => { target.tabStop = value; return element; };
      if (name === "disabled") return value => { target.disabled = value; return element; };
      if (name === "on_click") return callback => { target.click = callback; return element; };
      if (name === "on_selection_change") return callback => { target.select = callback; return element; };
      if (name === "on_size_change") return callback => { target.resize = callback; return element; };
      if (name === "on_drop") return callback => { globalThis.fileDrop = callback; return element; };
      if (name === "on_key_down") return callback => { target.keyDown = callback; return element; };
      if (name === "tooltip") return value => { target.hint = value; return element; };
      return () => element;
    }});
    return element;
  }
  export const svg = div, image = div, v_flex = div, h_flex = div, Textarea = {new: div}, Input = {new: div}, TextView = { markdown: id => div().id(id) };
  export const InputState = {new: () => globalThis.pageField ?? div()}, ScrollHandle = {new: div}, TextareaState = {new: div};
`;
const host = `
  export const checking = () => true, props = () => globalThis.testPlacement ?? {}, terminals = () => [];
  export const agents = terminals, spaces = terminals, panes = terminals, focused = props, exec = (...args) => globalThis.outputTestExec?.(...args) ?? props(),
    hc = props, layout = props, run = props, theme = props, window = () => globalThis.testWindow ?? props(), settings = props,
    closeOverlay = id => globalThis.closedChat?.push(id), nextCommand = props, pickFiles = props, knownAgents = terminals;
`;

type Button = {
  height: number;
  maxHeight: number;
  scrollable: boolean;
  context: string;
  actions: Record<string, (event: object, cx: object) => void>;
  tabStop: boolean;
  click: (e: object, cx: object) => void;
  select: (selection: { text: string } | null, cx: object) => void;
  resize: (size: { width: number; height: number }, cx: object) => void;
  keyDown: (e: object, cx: object) => void;
  disabled: boolean;
  hint: string;
  label: string;
};
declare global {
  var drawn: Map<string, Button>;
  var testNativeButtons: Set<string>;
  var testPlacement: { terminal?: string; stack?: string; overlay?: string; active?: boolean };
  var testWindow: { platform: string };
  var visibleText: string[];
  var closedChat: string[];
  var fileDrop: (e: object, cx: object) => void;
  var outputTestExec: (bin: string, args: string[], options: { on: string }) => Promise<unknown>;
  var pageField: object;
}
const Chat = await loadNativeView(ui + host);

await test("a user bubble remeasures at each width without losing a live text selection", (t) => {
  globalThis.drawn = new Map();
  t.after(() => {
    Reflect.deleteProperty(globalThis, "drawn");
  });
  const view = new Chat();
  Object.assign(view, {
    currentAddress: "t1",
    resolveActiveTarget: () => ({ active: { address: "t1" } }),
    draftContextOwner: () => () => true,
  });
  const cx = { notify() {}, timer: { after: (_ms: number, cb: (context: object) => void) => cb(cx) } };
  const bubble = (width: number) => {
    view.bodyWidth = width;
    view.handleRowSizeChange("1", { width, height: width < 500 ? 66 : 45 }, cx);
    drawn.clear();
    view.renderUserBubble({}, "t1", { id: "1", role: "user", text: "日本語のテスト ☕" });
    return required([...drawn.keys()].find((key) => key.startsWith("tv-")));
  };
  const wide = bubble(619);
  const narrow = bubble(379);
  assert.notEqual(narrow, wide);
  const selected = bubble(619);
  required(drawn.get(selected)).select({ text: "日本語" }, cx);
  assert.equal(bubble(379), selected);
  assert.equal(bubble(619), selected);
  assert.ok([...drawn.keys()].some((key) => key.startsWith("quote-")));
  required(drawn.get(selected)).select(null, cx);
  const updated = bubble(619);
  assert.notEqual(updated, selected);
  assert.equal(bubble(619), updated);
  bubble(379);
  assert.ok(![...drawn.keys()].some((key) => key.startsWith("quote-")));
});

await test("48 steps form one uninterrupted list and stale reads cannot populate another session", async (t) => {
  const source = await readFile(new URL("../mods/agent-chat/agents/session_extractor.py", import.meta.url), "utf8");
  globalThis.drawn = new Map();
  globalThis.visibleText = [];
  t.after(() => {
    Reflect.deleteProperty(globalThis, "outputTestExec");
    Reflect.deleteProperty(globalThis, "drawn");
    Reflect.deleteProperty(globalThis, "visibleText");
  });
  const view = new Chat();
  const active = { address: "steps-test/t1", processId: 7 };
  const overview = { length: 48, counts: { read: 48 }, ref: "first", failed: 0, rejected: 0 };
  const group = { kind: "activities", items: [], overview };
  const entry = {
    sessionId: "s",
    processId: 7,
    sessionLookup: { agent: "pi" },
    messages: [{ id: "a", role: "assistant", blocks: [group] }],
  };
  const conv = setEntry(view, active.address, entry);
  view.currentAddress = active.address;
  view.resolveActiveTarget = () => ({ active });
  const rows: Promise<void>[] = [];
  const cx = { notify() {}, spawn: (fn: Task) => rows.push(fn(cx)) };
  let data = Promise.withResolvers<object>();
  let started = Promise.withResolvers<object>();
  globalThis.outputTestExec = async (_bin, args, options) => {
    assert.equal(options.on, "steps-test");
    if (args.some((arg) => arg.includes("sys.version_info"))) return { code: 0, stdout: "3.15" };
    if (args.includes("inspect")) return { code: 0, stdout: JSON.stringify({ source, digest: "step-digest" }) };
    assert.ok(args.includes("run"));
    started.resolve(JSON.parse(required(args.at(-1))).activityPage);
    return { code: 0, stdout: JSON.stringify({ ok: true, sessionId: "s", activityPage: await data.promise }) };
  };
  const draw = () => {
    drawn.clear();
    visibleText.length = 0;
    view.renderActivityGroup({}, active.address, "a", 0, group, "steps", "a");
  };
  const toggle = () => required(drawn.get("act-toggle-steps-test/t1-a-b0")).click({}, cx);
  const items = Array.from({ length: 48 }, (_, index) => ({ kind: "tool", title: "step " + (index + 1), detail: "saved" }));
  const result = { ref: "first", length: 48, size: 64, offset: 0, items };
  const begin = async () => {
    draw();
    data = Promise.withResolvers<object>();
    started = Promise.withResolvers<object>();
    toggle();
    await Promise.race([
      started.promise,
      required(rows.at(-1)).then(() => {
        throw new Error("Step read did not reach the helper");
      }),
    ]);
    assert.deepEqual(await started.promise, { sessionId: "s", messageId: "a", block: 0, ref: "first", offset: 0 });
    draw();
  };
  await begin();
  assert.ok(visibleText.includes("Reading steps…"));
  data.resolve(result);
  await rows.pop();
  draw();
  assert.deepEqual(
    visibleText.filter((s) => s.startsWith("step ")),
    items.map((i) => i.title),
  );
  assert.ok(drawn.has("activity-steps:i47"));
  assert.ok(!visibleText.some((s) => /Next|Previous|of 48/u.test(s)));
  Object.assign(view, { scroll: { offset: () => ({ y: 0 }) } });
  const second = { ...group, overview: { ...overview, ref: "second" } };
  required(entry.messages[0]).blocks.push(second);
  const drawSecond = () => view.renderActivityGroup({}, active.address, "a", 1, second, "later", "a");
  const toggleSecond = () => required(drawn.get("act-toggle-steps-test/t1-a-b1")).click({}, cx);
  drawSecond();
  started = Promise.withResolvers<object>();
  data = Promise.withResolvers<object>();
  toggleSecond();
  data.resolve({ ...result, ref: "second" });
  await rows.pop();
  assert.deepEqual(await started.promise, { sessionId: "s", messageId: "a", block: 1, ref: "second", offset: 0 });
  draw();
  drawSecond();
  assert.ok(drawn.has("activity-steps:i47"));
  assert.ok(drawn.has("activity-later:i47"));
  toggleSecond();
  draw();
  drawSecond();
  assert.ok(drawn.has("activity-steps:i47"));
  assert.ok(!drawn.has("activity-later:i47"));
  toggle();
  const refresh = (block: object) => {
    setEntry(view, active.address, { ...entry, messages: [{ id: "a", role: "assistant", blocks: [block] }] });
    view.prepareActivityReaders(conv);
    drawn.clear();
    visibleText.length = 0;
    view.renderActivityGroup({}, active.address, "a", 0, block, "steps", "a");
  };
  const inline = { kind: "activities", items: items.slice(0, 31) };
  refresh(inline);
  toggle();
  refresh(inline);
  assert.ok(drawn.has("activity-steps:i30"));
  refresh(group);
  assert.ok(visibleText.includes("Reading steps…"));
  data = Promise.withResolvers<object>();
  started = Promise.withResolvers<object>();
  required(drawn.get("steps-steps-0-pending-first")).resize({ width: 660, height: 1056 }, cx);
  assert.deepEqual(await started.promise, { sessionId: "s", messageId: "a", block: 0, ref: "first", offset: 0 });
  refresh(second);
  data.resolve(result);
  await rows.pop();
  refresh(second);
  assert.ok(!visibleText.includes("step 1"));
  assert.ok(!visibleText.includes("Retry"));
  data = Promise.withResolvers<object>();
  required(drawn.get("steps-steps-0-pending-second")).resize({ width: 660, height: 1056 }, cx);
  data.resolve({ ...result, ref: "second" });
  await rows.pop();
  refresh(second);
  assert.ok(drawn.has("activity-steps:i47"));
  refresh(inline);
  assert.ok(drawn.has("activity-steps:i30"));
  toggle();
  setEntry(view, active.address, entry);
  await begin();
  toggle();
  data.resolve(result);
  await rows.pop();
  draw();
  assert.ok(!visibleText.includes("step 1"));
  await begin();
  setEntry(view, active.address, { ...entry, sessionId: "s2" });
  data.resolve(result);
  await rows.pop();
  draw();
  assert.ok(!visibleText.includes("step 1"));
  setEntry(view, active.address, entry);
  conv.epoch++;
  draw();
  assert.ok(!visibleText.includes("Reading steps…"));
  await begin();
  data.resolve({ ...result, ref: "changed" });
  await rows.pop();
  draw();
  assert.ok(!visibleText.includes("step 1"));
  assert.ok(visibleText.includes("Retry"));
});

await test("an async question only appends to the current conversation draft while the original question is still present", () => {
  const view = new Chat();
  const active = { address: "q/t1", processId: 7 };
  const block = {
    kind: "questions",
    async: true,
    pending: true,
    questions: [{ id: "q", text: "どれ？", options: [{ label: "赤", description: "暖色" }] }],
  };
  const entry = { sessionId: "s", processId: 7, messages: [{ id: "a", role: "assistant", blocks: [block] }] };
  setEntry(view, active.address, entry);
  view.currentAddress = active.address;
  const draft: string[] = [];
  let current = true;
  Object.assign(view, {
    waitingForChoice: () => false,
    draftContextOwner: () => () => current,
    appendContext: (text: string) => draft.push(text),
  });
  globalThis.drawn = new Map();
  globalThis.visibleText = [];
  try {
    view.renderQuestions({}, active, "ask", block, true);
    const pick = required(drawn.get("ask-q0-0")).click;
    assert.ok(visibleText.includes("暖色"));
    pick({}, {});
    assert.deepEqual(draft, ["> どれ？\n\n赤"]);
    current = false;
    pick({}, {});
    current = true;
    setEntry(view, active.address, { ...entry, messages: [...entry.messages, { id: "b", role: "user", text: "Other" }] });
    pick({}, {});
    assert.equal(draft.length, 1);
    drawn.clear();
    view.renderQuestions({}, active, "ask", block, false);
    assert.ok(!drawn.has("ask-q0-0"));
  } finally {
    Reflect.deleteProperty(globalThis, "drawn");
    Reflect.deleteProperty(globalThis, "visibleText");
  }
});

await test("saved output paging keeps its focused controls and copies only the verified page", async (t) => {
  const source = await readFile(new URL("../mods/agent-chat/agents/session_extractor.py", import.meta.url), "utf8");
  globalThis.drawn = new Map();
  globalThis.testNativeButtons = new Set();
  let input = "";
  const events = new Map<string, Button["click"]>();
  globalThis.pageField = {
    value: () => input,
    set_value: (text: string) => {
      input = text;
    },
    on: (event: string, callback: Button["click"]) => events.set(event, callback),
  };
  t.after(() => {
    Reflect.deleteProperty(globalThis, "pageField");
    Reflect.deleteProperty(globalThis, "outputTestExec");
    Reflect.deleteProperty(globalThis, "drawn");
    Reflect.deleteProperty(globalThis, "testNativeButtons");
  });
  let resolveRun: (outputPage: object) => void, requested: { offset: number } | undefined, signal: () => void;
  globalThis.outputTestExec = async (_bin, args, options) => {
    assert.equal(options.on, "output-test");
    if (args.some((arg) => arg.includes("sys.version_info"))) return { code: 0, stdout: "3.15" };
    if (args.includes("inspect")) return { code: 0, stdout: JSON.stringify({ source, digest: "test-digest" }) };
    assert.ok(args.includes("run"));
    requested = JSON.parse(required(args.at(-1))).outputPage;
    signal();
    return new Promise((done) => {
      resolveRun = (outputPage) => done({ code: 0, stdout: JSON.stringify({ ok: true, sessionId: "s", outputPage }) });
    });
  };
  const view = new Chat();
  const rows: Promise<void>[] = [];
  const active = { address: "output-test/t1", processId: 7 };
  const result = { text: "first…last", ref: "sample", length: 15000 };
  const entry = {
    sessionId: "s",
    processId: 7,
    sessionLookup: { agent: "pi" },
    messages: [{ id: "m", blocks: [{ kind: "activities", items: [{ result }] }] }],
  };
  setEntry(view, active.address, entry);
  view.currentAddress = active.address;
  view.resolveActiveTarget = () => ({ active });
  let copied;
  const cx = {
    notify() {},
    write_to_clipboard: (text: string) => {
      copied = text;
    },
    spawn: (fn: Task) => rows.push(fn(cx)),
  };
  const draw = () => view.renderSavedOutput({}, active.address, "m", 0, 0, result, "detail");
  const click = (name: string) => {
    const id = "detail-output-" + name;
    assert.ok(testNativeButtons.has(id) && required(drawn.get(id)).tabStop);
    required(drawn.get(id)).click({}, cx);
  };
  const start = async (name: string) => {
    const started = new Promise<void>((done) => {
      signal = done;
    });
    if (name === "jump") required(events.get("submit"))({}, cx);
    else click(name);
    await Promise.race([
      started,
      required(rows.at(-1)).then(() => {
        throw new Error("Output read did not reach the helper");
      }),
    ]);
    return required(requested).offset;
  };
  const finish = async (text: string) => {
    resolveRun({ ref: "sample", size: 4096, offset: required(requested).offset, length: result.length, text });
    await rows.pop();
    draw();
  };
  draw();
  view.stickToBottom = true;
  assert.equal(await start("toggle"), 0);
  assert.equal(view.stickToBottom, false);
  assert.deepEqual(requested, { sessionId: "s", messageId: "m", block: 0, item: 0, ref: "sample", offset: 0 });
  view.stickToBottom = true;
  await finish("current page");
  assert.equal(view.stickToBottom, false);
  click("copy");
  assert.equal(copied, "current page");
  assert.equal(await start("next"), 4096);
  await finish("second page");
  for (const invalid of ["5", "0", "-1", "1e0", "0x2", "1.0", "NaN", " "]) {
    input = invalid;
    required(events.get("submit"))({}, cx);
    assert.equal(field(view.outputReader, "jumpError"), "Enter a page from 1 to 4.", invalid);
    assert.equal(rows.length, 0);
  }
  input = "4";
  required(events.get("change"))({}, cx);
  assert.equal(field(view.outputReader, "jumpError"), undefined);
  assert.equal(await start("jump"), 12288);
  assert.equal(input, "");
  await finish("an error on the last page");
  click("copy");
  assert.equal(copied, "an error on the last page");
  assert.equal(required(drawn.get("detail-output-next")).disabled, true);
  const original = active.address;
  const lastPage = view.outputReader;
  active.address = view.currentAddress = "output-test/t2";
  setEntry(view, active.address, { ...entry });
  draw();
  assert.equal(view.outputReader, null);
  assert.equal(await start("toggle"), 0);
  await finish("other terminal");
  assert.notEqual(view.outputReader, lastPage);
  active.address = view.currentAddress = original;
  draw();
  assert.equal(view.outputReader, lastPage);
  assert.equal(required(drawn.get("detail-output-next")).disabled, true);
  input = "1";
  assert.equal(await start("prev"), 8192);
  assert.equal(input, "");
  entry.sessionId = "replacement";
  await finish("late result from an old session");
  assert.equal(view.outputReader, null);
  assert.equal(copied, "an error on the last page");
});

await test("Copilot help offers a verified Close and the underlying terminal", () => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "local/t2", app: "copilot", status: "idle" };
  const picker = parseTerminalOutput(" GLOBAL   ┃\n /help   show full help   ┃\n ?    show quick help  ┃\n↑/↓ scroll · esc close", {
    agentKey: "copilot",
    status: "idle",
  }).meta.picker;
  let action;
  view.sendQuickApproval = (_cx, request, key) => {
    action = [field(request.prompt, "picker", "kind"), key];
  };
  view.openUnderlyingTerminal = (target) => {
    action = target.address;
  };
  globalThis.drawn = new Map();
  view.renderPickerCard({}, active, required(picker));
  required(drawn.get("pk-esc")).click({}, {});
  assert.deepEqual(action, ["copilot-help", "escape"]);
  required(drawn.get("model-sign-in-terminal")).click({}, {});
  assert.equal(action, active.address);
});

await test("a Node-hosted Grok tab snapshots both its native executable identity and its real harness", () => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "host/t1", app: "node", processId: 42, status: "idle", program: { key: "node", agent: true } };
  const terminal = {
    address: active.address,
    pid: 7,
    foreground: { pid: 42, name: "MainThread", argv: ["node", "/node_modules/@xai-official/grok/bin/grok"] },
  };
  view.frameSnapshot = { terminals: [terminal], agents: [], panes: [], spaces: [], focused: null };
  const request = view.actionSnapshot(active);
  assert.equal(request.app, "node");
  assert.equal(request.agentKey, "grok");
  assert.equal(request.pid, 42);
  assert.ok(request.foregroundProgram?.includes("/node_modules/@xai-official/grok/bin/grok"));
  terminal.foreground = { pid: 43, name: "node", argv: ["node", "server.js"] };
  assert.equal(view.actionSnapshot(active).agentKey, null);
});

await test("interaction cards expose named choices and open the terminal for an unreadable selection", () => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "t4", app: "pi", status: "working" };
  view.actionSnapshot = (_target, prompt) => ({ prompt, address: active.address });
  let selected;
  view.runUserAction = (_cx, _request, action) => {
    selected = action;
  };
  globalThis.drawn = new Map();
  const options = ["Keep the current branch", "Start a new branch"].map((text, lineIndex) => ({ text, lineIndex, selected: !lineIndex }));
  view.renderPickerCard({}, active, {
    kind: "pi-choice",
    title: "Which branch?",
    options,
    selectedOptionIdx: 0,
    lines: options.map((item) => item.text),
  });
  const button = drawn.get("pk-opt-1");
  assert.equal(required(button).label, "Start a new branch");
  required(button).click({}, {});
  assert.deepEqual(selected, { kind: "option", index: 1 });
  for (const id of ["pk-up", "pk-down", "pk-enter"]) assert.equal(drawn.has(id), false);

  drawn.clear();
  view.openUnderlyingTerminal = (target) => {
    selected = target.address;
  };
  view.renderPickerCard({}, active, { kind: "terminal-only", title: "Choose a branch", options: [], selectedOptionIdx: -1 });
  const native = [...drawn.values()].filter((el) => el.click);
  assert.equal(native.length, 1);
  required(native[0]).click({}, {});
  assert.equal(selected, "t4");
  for (const [footer, label] of [
    ["Enter to select · Esc to close", "Cancel"],
    ["Enter to select", null],
  ]) {
    drawn.clear();
    const parsed = parseTerminalOutput(["Select an option", "❯ First", "  Second", footer].join("\n"), {
      expectPicker: true,
      status: "idle",
    }).meta;
    view.renderPickerCard({}, active, required(parsed.picker));
    assert.equal(drawn.get("pk-esc")?.label ?? null, label);
    if (label) {
      required(drawn.get("pk-esc")).click({}, {});
      assert.deepEqual(selected, { kind: "key", key: "escape" });
    }
  }
  Reflect.deleteProperty(globalThis, "drawn");
});

await test("a saved slash draft cannot consume keys used to select an answer", () => {
  const view = new Chat();
  const target = { address: "t4" };
  view.composerFocused = true;
  view.waitingForChoice = () => true;
  view.slashTrigger = () => {
    throw new Error("Hidden draft was consulted");
  };
  assert.equal(view.handleMenuAction("complete", target, {}), false);
  view.waitingForChoice = () => false;
  view.composerFocused = false;
  assert.equal(view.handleMenuAction("complete", target, {}), false);
});

await test("Escape dispatches the visible safe cancellation before closing an overlay and does not reject a request in a stack", (t) => {
  const active = { address: "work/t1", app: "codex", status: "working" };
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const sent: unknown[] = [];
  globalThis.drawn = new Map();
  globalThis.closedChat = [];
  t.after(() => {
    Reflect.deleteProperty(globalThis, "drawn");
    Reflect.deleteProperty(globalThis, "closedChat");
    Reflect.deleteProperty(globalThis, "testPlacement");
  });
  Object.assign(view, {
    currentAddress: active.address,
    resolveActiveTarget: () => ({ active }),
    syncHarness: () => false,
    isConversationTarget: () => true,
    isChatShown: () => false,
    maybeMarkSeen() {},
    syncAnswer() {},
    reviewFolder() {},
    handleMenuAction: () => false,
    renderHeader() {},
    renderMessages() {},
    renderComposer() {},
    renderTurnIndex() {},
    syncLiveParts() {},
    sendQuickApproval: (_cx: object, request: { address: string }, key: string) => sent.push([request.address, key]),
  });
  const cx = {
    notify() {},
    handled: false,
    stop_propagation() {
      this.handled = true;
    },
  };
  const key = (prompt: object, placement: typeof testPlacement, held = false) => {
    globalThis.testPlacement = placement;
    setEntry(view, active.address, { termParsed: { meta: prompt } });
    view.render(cx);
    cx.handled = false;
    required(drawn.get("agent-chat-root")).keyDown({ key: "escape", keystroke: "escape", is_held: held }, cx);
    return cx.handled;
  };
  const picker = parseTerminalOutput("Select Model and Effort\n› 1. First\n  2. Second\nenter select · esc back", {
    agentKey: "codex",
  }).meta;
  const reject = { approvalKind: "opencode-permission", approvalLines: ["ctrl+f fullscreen  ⇆ select  enter confirm"] };
  const interrupt = {
    approvalKind: "codex-question",
    approvalLines: ["Question 1/1", "Where?", "", "enter to submit answer | esc to interrupt"],
  };
  assert.equal(key(picker, { stack: "main" }), true);
  assert.equal(key(picker, { overlay: "chat" }), true);
  assert.equal(key(picker, { overlay: "chat" }, true), true);
  assert.deepEqual(sent, [
    [active.address, "escape"],
    [active.address, "escape"],
  ]);
  assert.deepEqual(closedChat, []);
  assert.equal(key(reject, { stack: "main" }), false);
  assert.equal(key(interrupt, { stack: "main" }), false);
  assert.equal(key(reject, { overlay: "chat" }), true);
  assert.deepEqual(closedChat, ["chat"]);
  assert.equal(sent.length, 2);
});

await test("a new control surface transfers a visible editor or its original stack terminal exactly once", (t) => {
  const active = { address: "t1", app: "pi" };
  const view = new Chat();
  const calls: unknown[] = [],
    tasks: (() => void)[] = [];
  const cx = {
    timer: {
      after(_ms: number, task: () => void) {
        tasks.push(task);
      },
    },
  };
  let choices = true,
    shown = true;
  Object.assign(view, {
    handle: { focus: () => calls.push("root"), is_focused: () => false },
    composer: { focus: () => calls.push("editor") },
    resolveActiveTarget: () => ({ active }),
    waitingForChoice: () => choices,
    isConversationTarget: () => true,
    isChatShown: () => shown,
  });
  globalThis.testPlacement = { stack: "chat", terminal: "t1", active: true };
  t.after(() => {
    Reflect.deleteProperty(globalThis, "testPlacement");
  });
  view.syncControlFocus(active, true, cx);
  required(tasks.shift())();
  view.syncControlFocus(active, true, cx);
  assert.deepEqual(calls, ["root"]);
  assert.equal(tasks.length, 0);
  choices = false;
  view.syncControlFocus(active, true, cx);
  assert.equal(tasks.length, 0);
  choices = true;
  view.composerFocused = true;
  view.syncControlFocus(active, true, cx);
  required(tasks.shift())();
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
  required(tasks.shift())();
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
  tasks.splice(0).forEach((task) => task());
  assert.deepEqual(calls, ["root", "root", "root"]);
});

await test("the composer exposes keyboard actions and the platform send shortcut", (t) => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "t7", app: "pi", status: "idle", program: { key: "pi", agent: true } };
  view.currentAddress = active.address;
  let hasText = true;
  view.composerControls = () => ({ hasText });
  let sent = 0;
  let focused = 0;
  view.sendMessage = () => {
    sent++;
  };
  view.focusEditor = () => {
    focused++;
  };
  globalThis.drawn = new Map();
  t.after(() => {
    Reflect.deleteProperty(globalThis, "drawn");
    Reflect.deleteProperty(globalThis, "testWindow");
    Reflect.deleteProperty(globalThis, "fileDrop");
  });
  for (const [platform, shortcut] of [
    ["macos", "⌘ Enter"],
    ["windows", "Ctrl+Enter"],
  ] satisfies [string, string][]) {
    globalThis.testWindow = { platform };
    view.renderComposer({}, active, null, {});
    assert.equal(required(drawn.get("chat-send-btn")).hint, `Send message (${shortcut})`);
    for (const [id, label] of [
      ["attach-files", "Add file references"],
      ["chat-slash-btn", "Agent commands"],
      ["chat-send-btn", "Send message"],
    ] satisfies [string, string][]) {
      assert.equal(required(drawn.get(id)).label, label);
      assert.equal(required(drawn.get(id)).tabStop, true);
    }
  }
  const stages: unknown[] = [];
  view.attachFiles = (target, _cx, paths) => stages.push([target.address, paths]);
  required(drawn.get("attach-files")).click({}, {});
  fileDrop({ paths: ["/tmp/mock.png"] }, {});
  assert.deepEqual(stages, [
    [active.address, undefined],
    [active.address, ["/tmp/mock.png"]],
  ]);
  required(drawn.get("chat-send-btn")).click({}, {});
  assert.deepEqual([sent, focused], [1, 1]);
  hasText = false;
  view.renderComposer({}, { ...active, status: "working" }, null, {});
  assert.equal(required(drawn.get("chat-send-btn")).disabled, true);
  assert.equal(required(drawn.get("chat-send-btn")).label, "Send message");
  assert.equal(required(drawn.get("chat-stop-btn")).label, "Interrupt agent");
  assert.equal(required(drawn.get("chat-stop-btn")).tabStop, true);
  required(drawn.get("chat-send-btn")).click({}, {});
  assert.equal(sent, 1);
});

await test("a pending write cannot follow a different session resumed in the same CLI process and turn", async () => {
  const target = { address: "t1", app: "pi", processId: 120, status: "idle" };
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  view.currentAddress = target.address;
  view.resolveActiveTarget = () => ({ active: target });
  view.isChatShown = () => true;
  setEntry(view, target.address, { sessionId: "first" });
  const snapshot = view.actionSnapshot(target);
  setEntry(view, target.address, { sessionId: "second" });
  await assert.rejects(view.verifiedAction(snapshot, { kind: "message", text: "draft for first session" }, null), /changed/);
});

await test("every picker harness hands its menu to the composer", () => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "test/t1", status: "idle", app: "pi" };
  let shown;
  Object.assign(view, {
    currentAddress: active.address,
    stickToBottom: false,
    resolveActiveTarget: () => ({ active }),
    syncHarness: () => false,
    isConversationTarget: () => true,
    isChatShown: () => false,
    maybeMarkSeen() {},
    syncAnswer() {},
    reviewFolder() {},
    renderHeader() {},
    renderMessages() {},
    syncLiveParts() {},
    renderComposer(_t: object, _active: object, entry: { termParsed?: { meta?: { picker?: object } } }) {
      shown = entry?.termParsed?.meta?.picker ?? null;
    },
  });
  for (const kind of ["pi", "claude", "codex", "antigravity", "opencode", "copilot-model", "grok-model", "pi-choice", "terminal-only"]) {
    const picker = { kind, options: [], selectedOptionIdx: -1 };
    setEntry(view, active.address, { termParsed: { meta: { picker, approvalLines: [] } } });
    shown = null;
    view.render({ notify() {} });
    assert.equal(shown, picker, kind);
  }
});

await test("the composer stays visible while a native picker is open", (t) => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "test/t1", app: "pi", processId: 31, status: "idle" };
  const cx = { notify() {} };
  view.currentAddress = active.address;
  view.resolveActiveTarget = () => ({ active });
  view.isChatShown = () => true;
  view.composer = { value: () => "/model", selected_range: () => ({ start: 6, end: 6 }) };
  globalThis.drawn = new Map();
  t.after(() => {
    Reflect.deleteProperty(globalThis, "drawn");
  });
  const picker = { kind: "pi", title: "Select model", options: [], lines: [], selectedOptionIdx: 0, searchQuery: "" };
  const progress = { goal: { objective: "finish the task", status: "active" } };
  const pickerEntry = { progress, termParsed: { meta: { picker, approvalLines: [] } } };
  Object.assign(view, { bodyHeight: 372, headerHeight: 64, inputHeight: 98, zoom: 1.2 });
  setEntry(view, active.address, pickerEntry);
  let card = null;
  const render = view.renderPickerCard.bind(view);
  view.renderPickerCard = (...args) => {
    card = args[2];
    return render(...args);
  };
  view.renderComposer({}, active, pickerEntry, cx);
  assert.ok(drawn.has("attach-files"));
  assert.equal(card, picker);
  assert.ok(drawn.has("chat-picker-scroll"));
  const room = required(drawn.get("chat-picker-scroll")).maxHeight;
  assert.ok(room > 80 && room * view.zoom + 64 + 98 + 40 < 372);
  const menu = required(drawn.get("picker-body-test/t1"));
  assert.equal(menu.maxHeight, room);
  assert.equal(menu.scrollable, true);
  assert.equal(drawn.has("chat-progress-goal"), false);
  drawn.clear();
  view.stickToBottom = false;
  setEntry(view, active.address, { progress });
  view.renderComposer({}, active, { progress }, cx);
  assert.ok(drawn.has("chat-progress-goal"));
  assert.ok(required(drawn.get("chat-details")).maxHeight < room);
  Object.assign(view, { bodyHeight: 800 });
  view.renderComposer({}, active, { progress }, cx);
  assert.ok(required(drawn.get("chat-details")).maxHeight > 300);
  const blockedEntry = { termParsed: { meta: { approvalKind: "permission", approvalLines: ["Allow this command?"] } } };
  setEntry(view, active.address, blockedEntry);
  drawn.clear();
  view.renderComposer({}, active, blockedEntry, cx);
  assert.equal(drawn.has("attach-files"), false);
});

await test("escape reaches searchable and read-only pickers while a child has focus", async (t) => {
  const source = await readFile(new URL("../mods/agent-chat/main.ts", import.meta.url), "utf8");
  assert.match(source, /keystroke: "escape", action: "agent-chat-dismiss-picker", context: "AgentChatPicker > Input"/);
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "test/t1", app: "pi", status: "idle" };
  globalThis.drawn = new Map();
  t.after(() => {
    Reflect.deleteProperty(globalThis, "drawn");
  });
  const dismissed: string[] = [];
  view.dismissPicker = (target) => dismissed.push(target.address);
  for (const kind of ["pi", "terminal-only"] as const) {
    drawn.clear();
    view.renderPickerCard({}, active, { kind, options: [], lines: [], selectedOptionIdx: -1, searchQuery: "" });
    const container = required(drawn.get("picker-test/t1"));
    assert.equal(container.context, "AgentChatPicker");
    let stopped = false;
    required(container.actions["agent-chat-dismiss-picker"])(
      {},
      {
        stop_propagation: () => {
          stopped = true;
        },
      },
    );
    assert.equal(stopped, true);
  }
  assert.deepEqual(dismissed, ["test/t1", "test/t1"]);
});

await test("dismissing the picker sends escape only when the card offers a cancel", () => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "test/t1", app: "pi", processId: 41, status: "blocked" };
  const picker = {
    kind: "pi",
    title: "Select model",
    options: [],
    lines: [],
    selectedOptionIdx: 0,
    searchQuery: "",
    cancelLabel: "Cancel",
  };
  setEntry(view, active.address, { termParsed: { meta: { picker, approvalLines: [] } } });
  const sent: unknown[] = [];
  view.sendQuickApproval = (_cx, request, key) => sent.push([request.address, key]);
  assert.equal(view.dismissPicker(active, {}), true);
  assert.deepEqual(sent, [["test/t1", "escape"]]);
  setEntry(view, active.address, { termParsed: { meta: { picker: { ...picker, cancelLabel: null }, approvalLines: [] } } });
  assert.equal(view.dismissPicker(active, {}), false);
  assert.equal(sent.length, 1);
});
