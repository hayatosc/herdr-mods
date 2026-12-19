import { required } from "./required.ts";
import type { Task } from "./native-types.ts";
import { field } from "../../../shared/decode.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadNativeView, setEntry } from "./native-view.ts";
import { imagePrompt } from "../mods/agent-chat/chat/clipboard-images.ts";
import { ComposerState } from "../mods/agent-chat/chat/composer-state.ts";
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

await test("Codex can submit a pending question selection once, only after the terminal verifies the row", async (t) => {
  globalThis.drawn = new Map();
  t.after(() => {
    Reflect.deleteProperty(globalThis, "drawn");
  });
  const active = { address: "t2", app: "codex", agentKey: "codex", status: "blocked", turn: 4 };
  const question = (moved: boolean, page = 1) =>
    parseTerminalOutput(
      [
        `  Question ${page}/2 (2 unanswered)`,
        "  Which color?",
        "",
        (moved ? "    " : "  › ") + "1. Blue",
        (moved ? "  › " : "    ") + "2. Orange",
        "",
        "  tab to add notes | enter to submit answer | ←/→ to navigate questions | esc to interrupt",
      ].join("\n"),
      { agentKey: "codex", status: "blocked" },
    ).meta;
  const original = question(false);
  const selectedQuestion = question(true);
  for (const mode of ["early", "moved", "rejected", "select only", "other question", "other tab"]) {
    const view = new Chat();
    const tasks: Task[] = [];
    const actions: object[] = [];
    const cx = { notify() {}, sleep() {}, spawn: (task: Task) => tasks.push(task) };
    view.init({}, { focus_handle: () => ({ focus() {} }), new: () => ({}) });
    Object.assign(view, {
      currentAddress: active.address,
      actionSnapshot: (_active: object, prompt: object) => ({ ...active, prompt }),
      isActionTarget: () => mode !== "other tab",
      sendingTo: new Set(),
      sendErrors: new Map(),
      refresh() {},
      async verifiedAction(request: { prompt: object }, action: { kind: string }) {
        actions.push(action);
        if (mode === "rejected") throw new Error("The terminal changed.");
        if (action.kind === "request-option") return { code: 0, selectedQuestion };
        assert.equal(request.prompt, selectedQuestion);
        return { code: 0 };
      },
    });
    const render = (prompt: typeof original) => {
      drawn.clear();
      view.renderBlockedCard({}, active, prompt.approvalLines, "codex-question");
      return required(drawn.get("appr-enter"));
    };
    render(original);
    required([...drawn.values()].find((row) => row.label === "Orange")).click({}, cx);
    const button = render(mode === "other question" ? question(false, 2) : mode === "moved" ? selectedQuestion : original);
    assert.equal(Boolean(button.disabled), mode === "other question", mode);
    if (mode !== "select only" && !button.disabled) {
      button.click({}, cx);
      button.click({}, cx);
      if (mode !== "other tab") assert.ok(render(original).disabled);
    }
    assert.equal(tasks.length, 1);
    await required(tasks[0])(cx);
    assert.deepEqual(
      actions,
      [{ kind: "request-option", index: 1 }, ...(["early", "moved"].includes(mode) ? [{ kind: "key", key: "enter" }] : [])],
      mode,
    );
    assert.ok(!view.sendingTo.has(active.address));
    assert.equal(view.sendErrors.has(active.address), mode === "rejected");
  }
});

await test("copying a caption omits generated image paths and still copies a whole split message", (t) => {
  globalThis.drawn = new Map();
  t.after(() => {
    Reflect.deleteProperty(globalThis, "drawn");
  });
  const view = new Chat();
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
  view.draftStore = new ComposerState(storage);
  const pic = { name: "pasted-1680516123000-f9as76dfs8k.png", width: 640, height: 400 };
  const files = [{ image: pic, path: "/some machine/" + pic.name }];
  const caption = "Read `report.png`\n\n画像を確認して";
  let copied: string | null = null;
  const cx = {
    notify() {},
    timer: { after() {} },
    write_to_clipboard: (value: string) => {
      copied = value;
    },
  };
  for (const agent of ["claude", "codex"]) {
    const source = { id: "prompt", role: "user", text: imagePrompt(storage, agent, caption, files) };
    drawn.clear();
    view.renderUserBubble({}, "t1", { ...source, text: imagePrompt(storage, agent, "", files) });
    assert.ok(!drawn.has("copy-t1-prompt"));
    for (const msg of [source, { ...source, id: "tail", part: { source, last: true }, text: source.text.slice(5) }]) {
      drawn.clear();
      copied = null;
      view.renderUserBubble({}, "t1", msg);
      required(drawn.get("copy-t1-prompt")).click({}, cx);
      assert.equal(copied, caption);
    }
  }
});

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

await test("file suggestions fit above a multiline composer when zoomed and while reading older messages", (t) => {
  globalThis.drawn = new Map();
  t.after(() => {
    Reflect.deleteProperty(globalThis, "drawn");
  });
  const view = new Chat();
  const draft = { start: 0, end: 1, query: "", prefix: "@" };
  const revealed: number[] = [];
  Object.assign(view, {
    stickToBottom: false,
    renderedComposerControls: { hasText: true, draft },
    highlightedCommand: "23",
    suggestList: { scroll_to_item: (i: number) => revealed.push(i) },
  });
  const items = Array.from({ length: 24 }, (_, i) => ({ id: String(i), name: "note-" + i }));
  let updated = 0;
  for (const [height, zoom, rows] of [
    [640, 1, 9],
    [200, 1, 6],
    [201, 1.2, 4],
    [26, 1, 1],
  ] as const) {
    view.zoom = zoom;
    view.handleViewportSizeChange({ height, width: 600 }, { notify: () => updated++ });
    view.renderSuggestions({}, draft, items, false);
    const results = required(drawn.get("file-results"));
    assert.equal(results.height, rows * 32);
    results.resize({ width: 360, height: results.height * zoom }, { notify() {} });
  }
  assert.equal(updated, 4);
  assert.deepEqual(revealed, [23, 23, 23, 23]);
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
  view.mentionTrigger = () => {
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
  const root = required(drawn.get("agent-chat-root"));
  assert.equal(root.context, "AgentChatDismiss");
  cx.handled = false;
  required(root.actions["agent-chat-dismiss-request"])({}, cx);
  assert.equal(cx.handled, true);
  assert.deepEqual(sent, [
    [active.address, "escape"],
    [active.address, "escape"],
    [active.address, "escape"],
  ]);
  assert.deepEqual(closedChat, []);
  assert.equal(key(reject, { stack: "main" }), false);
  assert.equal(key(interrupt, { stack: "main" }), false);
  assert.equal(key(reject, { overlay: "chat" }), true);
  assert.notEqual(required(drawn.get("agent-chat-root")).context, "AgentChatDismiss");
  assert.deepEqual(closedChat, ["chat"]);
  assert.equal(sent.length, 3);
});

await test("switching splits restores the selection and input focus in one post-render update", () => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "t2", app: "pi" };
  const range = { start: 2, end: 4 };
  view.draftStore.saveDraft("t2", "次は🌸です", range);
  const tasks: ((cx: object) => void)[] = [];
  const cx = { timer: { after: (_ms: number, task: (cx: object) => void) => tasks.push(task) }, notify() {} };
  let value = "",
    selected = { start: 0, end: 0 };
  const calls: unknown[] = [];
  Object.assign(view, {
    currentAddress: "t1",
    composerFocused: true,
    composer: {
      value: () => value,
      selected_range: () => selected,
      set_selected_range: (range: typeof selected) => {
        selected = range;
      },
      set_value: (next: string) => {
        value = next;
      },
      focus: () => calls.push([value, selected]),
    },
    resolveActiveTarget: () => ({ active }),
    isConversationTarget: () => true,
    isChatShown: () => true,
  });
  view.switchTarget(active.address, cx);
  view.syncControlFocus(active, true, cx);
  assert.deepEqual(calls, []);
  required(tasks.shift())(cx);
  assert.deepEqual(calls, [["次は🌸です", range]]);
  assert.equal(tasks.length, 0);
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
  assert.equal(tasks.length, 1);
  tasks.splice(0).forEach((task) => task());
  assert.deepEqual(calls, ["root", "root", "root"]);
});

await test("a new question accepts typing as soon as it replaces this conversation's focused input", () => {
  const active = { address: "t1", app: "pi" };
  const view = new Chat();
  const calls: string[] = [];
  const cx = { timer: { after: () => calls.push("delayed") } };
  Object.assign(view, {
    controlFocus: { addr: "t1", surface: "editor" },
    composerFocused: true,
    composer: { value: () => "" },
    answer: { editor: { focus: () => calls.push("answer") } },
    handle: { is_focused: () => false },
    isConversationTarget: () => true,
    isChatShown: () => true,
  });
  view.syncControlFocus(active, true, cx);
  view.syncControlFocus(active, true, cx);
  assert.deepEqual(calls, ["answer"]);
  Object.assign(view, { controlFocus: { addr: "t1", surface: "editor" }, composerFocused: false });
  view.syncControlFocus(active, true, cx);
  assert.deepEqual(calls, ["answer"]);
});

await test("a question arriving between keystrokes never submits the tail of a message as an answer", () => {
  for (const delayed of [false, true]) {
    const active = { address: "t1", app: "pi", status: "blocked", statusKind: "question" };
    const view = new Chat();
    const focused: string[] = [];
    const cx = { notify() {}, timer: { after: (_ms: number, run: () => void) => run() } };
    let draft = "";
    const entry = { termParsed: { meta: { approvalKind: "pi-answer", approvalLines: ["Which release?"] } } };
    let reading = delayed;
    Object.assign(view, {
      currentAddress: active.address,
      controlFocus: { addr: active.address, surface: "editor" },
      composerFocused: true,
      composer: { value: () => draft, focus: () => focused.push("draft") },
      handle: { focus: () => focused.push("choices"), is_focused: () => false },
      entryOf: () => (reading ? null : entry),
      resolveActiveTarget: () => ({ active }),
      isConversationTarget: () => true,
      isChatShown: () => true,
    });
    if (reading) view.syncControlFocus(active, true, cx);
    draft = "Release ";
    reading = false;
    const editor = { focus: () => focused.push("answer"), value: () => "" };
    Object.assign(view, { answer: { address: active.address, key: "q", editor }, answerEditor: editor });
    view.syncControlFocus(active, true, cx);
    draft += "12";
    assert.deepEqual(focused, []);
    assert.ok(view.composerControls().hasText);
    view.sendMessage(cx);
    assert.deepEqual(focused, ["answer"]);
    assert.equal(view.composerControls().hasText, false);
    assert.equal(draft, "Release 12");
  }
});

await test("a question that reappears before the pending focus handoff keeps the keyboard", () => {
  const active = { address: "t1", app: "pi" };
  const view = new Chat();
  const calls: string[] = [];
  const tasks: (() => void)[] = [];
  const cx = { timer: { after: (_ms: number, fn: () => void) => tasks.push(fn) } };
  const answer = { editor: { focus: () => calls.push("answer") } };
  let pending = false;
  Object.assign(view, {
    composerFocused: true,
    handle: { focus: () => calls.push("root"), is_focused: () => false },
    answer,
    resolveActiveTarget: () => ({ active }),
    waitingForChoice: () => pending,
    isConversationTarget: () => true,
    isChatShown: () => true,
  });
  view.syncControlFocus(active, true, cx);
  required(tasks.shift())();
  Object.assign(view, { answer: null, composerFocused: false, answerFocused: true });
  pending = true;
  view.syncControlFocus(active, true, cx);
  Object.assign(view, { answer, answerFocused: false });
  pending = false;
  view.syncControlFocus(active, true, cx);
  assert.equal(tasks.length, 1);
  required(tasks.shift())();
  assert.deepEqual(calls, ["answer", "answer"]);
  Object.assign(view, { answer: null });
  pending = true;
  view.syncControlFocus(active, true, cx);
  assert.equal(tasks.length, 0);
});

await test("a transient terminal paste keeps the chat editor focused while blocking a second send", () => {
  const view = new Chat();
  const active = { address: "t1", app: "opencode", status: "idle" };
  const cx = { timer: { after: (_ms: number, fn: () => void) => fn() } };
  const calls: string[] = [];
  Object.assign(view, {
    composerFocused: true,
    handle: { focus: () => calls.push("root"), is_focused: () => false },
    composer: { focus: () => calls.push("editor") },
    resolveActiveTarget: () => ({ active }),
    isConversationTarget: () => true,
    isChatShown: () => true,
  });
  const update = (value: string) => {
    const screen = [" ┃", " ┃  " + value, " ┃", " ┃ QA Demo", " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀", " /…/repo"].join("\n");
    const termParsed = parseTerminalOutput(screen, { agentKey: "opencode", status: "idle" });
    setEntry(view, active.address, { termParsed });
    view.syncControlFocus(active, true, cx);
    return termParsed.meta.picker;
  };
  update("");
  assert.ok(update("A prompt being pasted")?.terminalInput);
  assert.ok(view.waitingForChoice(active));
  update("");
  assert.equal(view.waitingForChoice(active), false);
  assert.deepEqual(calls, ["editor"]);
});

await test("an explicitly unsaved Pi session offers its terminal without prompting a history retry", (t) => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  t.after(() => Reflect.deleteProperty(globalThis, "visibleText"));
  for (const args of [["--no-session"], [], ["--", "--no-session"], ["--model", "--no-session"], ["--session-dir", "--no-session"]]) {
    const active = { address: "t7", app: "pi", foregroundArgv: ["pi", ...args], status: "idle", program: { key: "pi", agent: true } };
    const { conv } = view.store.sync(active);
    conv.lookup = { noSession: true };
    globalThis.visibleText = [];
    view.renderEmptyState({}, active, { pendingHistory: true });
    assert.ok(visibleText.includes("Open Terminal"));
    assert.equal(visibleText.includes("Pi is running without saved history"), args.length === 1);
    assert.equal(visibleText.includes("Retry"), args.length !== 1);
  }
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
    Reflect.deleteProperty(globalThis, "visibleText");
    Reflect.deleteProperty(globalThis, "fileDrop");
  });
  for (const [platform, shortcut] of [
    ["macos", "⌘ Enter"],
    ["windows", "Ctrl+Enter"],
  ] satisfies [string, string][]) {
    globalThis.testWindow = { platform };
    globalThis.visibleText = [];
    view.renderEmptyState({}, active, null);
    assert.ok(visibleText.some((hint) => hint.startsWith(shortcut + " sends")));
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
  const conv = setEntry(view, active.address, null);
  view.sendingTo.add(active.address);
  hasText = true;
  for (const delayed of [false, true]) {
    required(conv.sending).delayed = delayed;
    view.renderComposer({}, active, null, {});
    const button = required(drawn.get("chat-send-btn"));
    assert.equal(button.disabled, true);
    assert.equal(button.label, button.hint);
    assert.match(button.hint, delayed ? /Waiting for Herdr.*60s by default/ : /^Sending…$/);
    button.click({}, {});
    assert.equal(sent, 1);
  }
  view.sendingTo.delete(active.address);
  view.renderComposer({}, active, null, {});
  assert.equal(required(drawn.get("chat-send-btn")).disabled, false);
  assert.equal(required(drawn.get("chat-send-btn")).hint, "Send message (Ctrl+Enter)");
});

await test("Escape dismisses an empty or failed file search before the dialog without intercepting Enter or Tab", (t) => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "t7", app: "pi", status: "idle", cwd: "/project" };
  view.currentAddress = active.address;
  const draft = { start: 0, end: 4, query: "xyz" };
  view.composerControls = () => ({ hasText: true, draft });
  globalThis.drawn = new Map();
  t.after(() => Reflect.deleteProperty(globalThis, "drawn"));
  let dismissed = 0;
  view.handleMenuAction = (action, target, _cx, fromMenu) => {
    assert.equal(target, active);
    assert.equal(fromMenu, true);
    assert.equal(action, "dismiss");
    dismissed++;
    return true;
  };
  for (const state of [{ loading: false }, { loading: false, error: "Missing ripgrep" }, { loading: true }]) {
    drawn.clear();
    view.suggestions = () => ({ items: [], ...state });
    view.renderComposer({}, active, null, {});
    assert.ok(drawn.has("file-suggestions"));
    const editor = required([...drawn].find(([id]) => id.startsWith("chat-editor-")))[1];
    assert.equal(editor.context, state.loading ? "AgentChatFilePopup AgentChatResults" : "AgentChatFilePopup");
    let stopped = false;
    required(editor.actions["agent-chat-menu-dismiss"])({}, { stop_propagation: () => (stopped = true) });
    assert.ok(stopped);
  }
  assert.equal(dismissed, 3);
});

await test("Tab and Enter accept the displayed file while its folder refreshes", (t) => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "t7", app: "pi", status: "idle", cwd: "/project" };
  const draft = { start: 3, end: 8, query: "test" };
  const items = [{ id: "file:test.txt", name: "test.txt", dispatch: "@test.txt" }];
  const index = { paths: ["test.txt"], loading: true };
  const accepted: string[] = [];
  globalThis.drawn = new Map();
  t.after(() => Reflect.deleteProperty(globalThis, "drawn"));
  Object.assign(view, {
    currentAddress: active.address,
    composerFocused: true,
    composerControls: () => ({ hasText: true, draft }),
    mentionTrigger: () => draft,
    draftContextOwner: () => () => true,
    suggestions: () => ({ items, loading: true, index }),
    insertMention: (file: { name: string }) => accepted.push(file.name),
  });
  for (const action of ["complete", "activate"]) {
    view.renderComposer({}, active, null, {});
    assert.ok(drawn.has("file-results"));
    assert.equal(view.handleMenuAction(action, active, {}, true), true);
  }
  assert.deepEqual(accepted, ["test.txt", "test.txt"]);
});

await test("the editor keeps its press across turn completion but not across conversations", (t) => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  view.composerControls = () => ({ hasText: true });
  const conv = setEntry(view, "t7", { sessionId: "first" });
  globalThis.drawn = new Map();
  t.after(() => Reflect.deleteProperty(globalThis, "drawn"));
  const editor = (address: string, turn: number, status: string, processId = 10) => {
    drawn.clear();
    view.currentAddress = address;
    view.renderComposer({}, { address, app: "pi", processId, turn, status }, null, {});
    return required([...drawn.keys()].find((key) => key.startsWith("chat-editor-")));
  };
  const pressed = editor("t7", 40, "working");
  assert.equal(editor("t7", 41, "done"), pressed);
  assert.notEqual(editor("t8", 41, "done"), pressed);
  assert.notEqual(editor("t7", 41, "done", 11), pressed);
  conv.clear(null);
  assert.notEqual(editor("t7", 41, "done"), pressed);
});

await test("narrow panes keep the command and send actions through a working turn and prioritize the send shortcut", (t) => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  view.currentAddress = "t7";
  view.composerControls = () => ({ hasText: true });
  globalThis.testWindow = { platform: "windows" };
  t.after(() => {
    Reflect.deleteProperty(globalThis, "drawn");
    Reflect.deleteProperty(globalThis, "testWindow");
    Reflect.deleteProperty(globalThis, "visibleText");
  });
  for (const zoom of [1, 1.5]) {
    view.zoom = zoom;
    for (const width of [98, 274, 418, 610]) {
      view.bodyWidth = width * zoom;
      for (const status of ["working", "done"]) {
        globalThis.drawn = new Map();
        globalThis.visibleText = [];
        view.renderComposer({}, { address: "t7", app: "pi", status }, { context: "0.8%/16k" }, {});
        for (const name of ["attach-files", "chat-slash-btn", "chat-send-btn"]) assert.ok(drawn.has(name), name);
        assert.equal(drawn.has("chat-stop-btn"), status === "working");
        assert.equal(visibleText.includes("0.8%/16k"), width >= 418);
        if (width === 98) assert.ok(!visibleText.some((label) => label.includes("Ctrl+Enter")));
        if (width === 274 && status === "done") assert.ok(visibleText.includes("Ctrl+Enter send"));
        if (width >= 418) assert.ok(visibleText.some((label) => label.includes("Ctrl+Enter send")));
      }
    }
  }
});

await test("the slash button and keyboard match the current session check and preserve the unfinished query", (t) => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "t7", app: "copilot", status: "done" };
  view.currentAddress = active.address;
  view.bodyWidth = 790;
  view.composerFocused = true;
  view.composer.value = () => "/mod";
  view.composer.selected_range = () => ({ start: 4, end: 4 });
  const entry = { messages: [] };
  const conv = setEntry(view, active.address, entry);
  globalThis.drawn = new Map();
  globalThis.visibleText = [];
  t.after(() => {
    Reflect.deleteProperty(globalThis, "drawn");
    Reflect.deleteProperty(globalThis, "visibleText");
  });
  for (const checking of [true, false]) {
    drawn.clear();
    visibleText.length = 0;
    conv.sessionCheck = checking ? { screenRead: true } : null;
    view.renderComposer({}, active, entry, {});
    assert.equal(visibleText.includes("Checking conversation…"), checking);
    assert.equal(drawn.has("file-suggestions"), false);
    assert.equal(required(drawn.get("chat-slash-btn")).disabled, checking);
    assert.equal(required(drawn.get("chat-send-btn")).disabled, checking);
    if (checking) {
      assert.equal(view.handleMenuAction("activate", active, {}, true), false);
      assert.equal(view.pendingSlash, null);
    }
  }
});

await test("a Copilot completion painted while Chat writes a command keeps keyboard focus in the message editor", () => {
  const view = new Chat();
  const active = { address: "t7", app: "copilot", status: "done" };
  const screen =
    "  ❯ /clear     Start fresh\n\n\n\n\n\n╻▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄\n┃ /clear [prompt]\n╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀\n Interactive · Manual Approval · /help show help     QA";
  const termParsed = parseTerminalOutput(screen, { agentKey: active.app, status: active.status });
  const conv = setEntry(view, active.address, { termParsed });
  assert.equal(termParsed.meta.picker?.kind, "copilot-command");
  assert.equal(view.focusChoice(active), true);
  view.sendingTo.add(active.address);
  assert.equal(view.focusChoice(active), false);
  const reset = { conv, epoch: conv.epoch, owner: "s1", until: Date.now() + 9000 };
  Object.assign(view, { resetCommand: reset });
  view.sendingTo.delete(active.address);
  assert.equal(view.focusChoice(active), false);
  reset.until = 0;
  assert.equal(view.focusChoice(active), true);
});

await test("a minimal Grok suggestion allows browsing and known menus while guarding shell input and unlisted commands", (t) => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "t7", app: "grok", status: "done" };
  view.currentAddress = active.address;
  globalThis.drawn = new Map();
  t.after(() => Reflect.deleteProperty(globalThis, "drawn"));
  const termParsed = parseTerminalOutput("minimal · /help\n❯ Reply suggestion\nLocal QA · 136 / 200k (0%) · ctrl+o transcript", {
    agentKey: active.app,
    status: active.status,
  });
  const entry = { termParsed };
  const conv = setEntry(view, active.address, entry);
  assert.equal(view.focusChoice(active), false);
  let draft = "hello";
  view.composer.value = () => draft;
  for (const [text, enabled] of [
    ["hello", true],
    ["", false],
    ["/model", true],
    ["/help", true],
    ["/", true],
    ["/clear", false],
    ["/my-command", false],
    [" /clear", false],
    ["!ls", false],
    ["次の質問", true],
  ] as const) {
    draft = text;
    drawn.clear();
    view.renderComposer({}, active, entry, {});
    assert.equal(required(drawn.get("chat-send-btn")).disabled, !enabled, text);
    assert.ok(drawn.has("chat-slash-btn"));
  }
  draft = "/mod";
  view.composerFocused = true;
  view.composer.selected_range = () => ({ start: 4, end: 4 });
  drawn.clear();
  view.renderComposer({}, active, entry, {});
  assert.equal(drawn.has("file-suggestions"), false);
  assert.equal(view.handleMenuAction("dismiss", active, { notify() {} }), true);
  draft = "hello";
  Object.assign(conv, { agentKey: active.app, screen: { controlScreen: "" } });
  view.renderComposer({}, active, entry, {});
  assert.equal(required(drawn.get("chat-send-btn")).disabled, true);
});

await test("a working agent offers Stop beside native text but not while a menu owns the keys", (t) => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "t7", app: "opencode", status: "working" };
  view.currentAddress = active.address;
  view.composerControls = () => ({ hasText: true });
  globalThis.drawn = new Map();
  t.after(() => Reflect.deleteProperty(globalThis, "drawn"));
  for (const [value, body, stop] of [
    ["draft", "", true],
    ["", "     Search commands                esc\n\n     Suggested\n ┃   Switch model   ctrl+x m", false],
    ["", "", true],
  ] as const) {
    drawn.clear();
    const screen = [body, "", " ┃", " ┃ " + value, " ┃", " ┃ QA Demo", " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀", "  ■⬝⬝⬝ esc interrupt"].join("\n");
    const termParsed = parseTerminalOutput(screen, { agentKey: active.app, status: active.status });
    const entry = { termParsed };
    setEntry(view, active.address, entry);
    view.renderComposer({}, active, entry, {});
    assert.equal(drawn.has("chat-stop-btn"), stop, body);
    assert.equal(required(drawn.get("chat-send-btn")).disabled, Boolean(body || value));
  }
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

await test("a pending Codex command shows its warning above the saved draft until the turn finishes", (t) => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "t7", app: "codex", status: "working" };
  view.currentAddress = active.address;
  view.composerFocused = true;
  view.composer.value = () => "/review";
  view.composer.selected_range = () => ({ start: 7, end: 7 });
  globalThis.drawn = new Map();
  globalThis.visibleText = [];
  t.after(() => {
    Reflect.deleteProperty(globalThis, "drawn");
    Reflect.deleteProperty(globalThis, "visibleText");
  });
  const render = (status: string | null) => {
    drawn.clear();
    visibleText.length = 0;
    const target = { ...active, status };
    view.syncHarness(target);
    view.renderComposer({}, target, null, {});
  };
  const busy = "Wait for Codex to finish before using this command. Your draft is saved.";
  view.syncHarness(active);
  for (const ready of ["done", "idle"]) {
    view.sendErrors.set(active.address, busy);
    for (const status of ["working", null, "blocked"]) {
      render(status);
      assert.ok(visibleText.includes(busy));
      assert.equal(drawn.has("file-suggestions"), false);
    }
    render(ready);
    assert.equal(view.sendErrors.has(active.address), false);
    assert.ok(!visibleText.includes(busy));
    assert.equal(drawn.has("file-suggestions"), false);
    assert.equal(view.composer.value(), "/review");
    render("working");
    assert.ok(!visibleText.includes(busy));
  }
  const running = "The agent is still working. Open Terminal to check its interrupt shortcut.";
  view.sendErrors.set(active.address, running);
  render("working");
  assert.ok(visibleText.includes(running));
  render("done");
  assert.equal(view.sendErrors.has(active.address), false);
  view.sendErrors.set(active.address, "Delivery was interrupted");
  render("idle");
  assert.ok(visibleText.includes("Delivery was interrupted"));
  assert.equal(drawn.has("file-suggestions"), false);
});

await test("a reported agent failure shows its reason without offering a transcript retry", (t) => {
  const view = new Chat();
  view.init({}, { focus_handle: () => ({}), new: () => ({}) });
  const active = { address: "t7", app: "pi", status: "error", agentError: "Compaction failed: Nothing to compact" };
  view.currentAddress = active.address;
  view.resolveActiveTarget = () => ({ active });
  view.composerControls = () => ({ hasText: true });
  globalThis.drawn = new Map();
  globalThis.visibleText = [];
  t.after(() => {
    Reflect.deleteProperty(globalThis, "drawn");
    Reflect.deleteProperty(globalThis, "visibleText");
  });
  view.renderComposer({}, active, null, {});
  assert.ok(visibleText.includes(active.agentError));
  assert.equal(drawn.has("chat-retry-read"), false);
  visibleText.length = 0;
  view.renderComposer({}, { ...active, status: "idle", agentError: null }, { error: "Read failed" }, {});
  assert.ok(visibleText.includes("Read failed"));
  assert.ok(!visibleText.includes(active.agentError));
  assert.ok(drawn.has("chat-retry-read"));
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
