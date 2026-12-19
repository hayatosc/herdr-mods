import { required } from "./required.ts";
import type { Task, Tick } from "./native-types.ts";
import assert from "node:assert/strict";
import { loadNativeView, seed } from "./native-view.ts";
import test from "node:test";
import { ComposerState } from "../mods/agent-chat/chat/composer-state.ts";

const host = `
  export class View {}
  const input = { new: () => ({ events: new Map(), on(k, f) { this.events.set(k, f); }, set_auto_grow() {} }) };
  export const InputState = input, TextareaState = input, ScrollHandle = { new: () => ({}) };
  export const checking = () => false, props = () => null;
  export let div, svg, image, h_flex, v_flex, TextView, Textarea, Input;
  export let agents, knownAgents, terminals, spaces, panes, pickFiles, focused, layout, run, theme, closeOverlay, nextCommand;
  export const window = () => ({platform:"linux"}), settings = () => ({});
  export const exec = (...args) => globalThis.fixture.exec(...args);
  export const hc = args => globalThis.testSlashRead(args);
`;
const AgentChat = await loadNativeView(host);

function input(value = "") {
  let range = { start: value.length, end: value.length };
  return {
    value: () => value,
    selected_range: () => range,
    set_value(next: string) {
      value = next;
      range = { start: next.length, end: next.length };
    },
    set_selected_range(next: { start: number; end: number }) {
      range = next;
    },
  };
}

function questionView(draftStore = new ComposerState(null)) {
  const active = { address: "t2", app: "codex", processId: 88, turn: 3, status: "working" };
  const address = active.address;
  const view = new AgentChat();
  const tasks: Task[] = [],
    writes: object[] = [];
  const cx = {
    notify() {},
    sleep() {},
    timer: { after: (_ms: number, fn: (cx: object) => void) => fn(cx) },
    spawn(f: Task) {
      tasks.push(f);
    },
  };
  Object.assign(view, {
    currentAddress: address,
    composer: input("Unsent chat draft"),
    answerEditor: input(),
    draftStore,
    sendingAnswers: new Map(),
    sendingTo: new Set(),
    sendErrors: new Map(),
    messageTarget: active,
    resolveActiveTarget: () => ({ active }),
    waitingForChoice: () => false,
    promptReceipt: () => ({}),
    refresh() {},
    async verifiedAction(_request: object, action: object, _cx: object, stillCurrent: () => boolean) {
      assert.ok(stillCurrent());
      writes.push(action);
      return { code: 0 };
    },
  });
  draftStore.saveDraft(address, view.composer.value(), { start: 1, end: 3 });
  const show = (question: string | null, seconds = 59, page = "1/1", mode = "codex-answer") => {
    const meta = question
      ? {
          approvalKind: mode,
          approvalLines: [`Question ${page} · auto-resolves in ${seconds}s`, question, "› Type your answer", "enter to submit all"],
        }
      : { approvalLines: [] };
    view.blockedReply = question ? { ...active, prompt: meta } : null;
    view.syncAnswer(active, { termParsed: { meta } }, cx);
  };
  return { active, address, cx, tasks, writes, show, view };
}

function piToolQuestion() {
  const h = questionView();
  Object.assign(h.active, { app: "pi", status: "working", statusKind: null });
  const show = (title = "Release name 🪷", pending = false) => {
    const meta = { approvalKind: "pi-answer", approvalLines: [title] };
    h.view.blockedReply = pending ? null : { ...h.active, prompt: meta };
    h.view.syncAnswer(h.active, { termParsed: { meta, ...(pending && { controlEpoch: "working" }) } }, h.cx);
  };
  show();
  h.view.answer.editor.set_value("回答🌷末");
  h.view.answer.editor.set_selected_range({ start: 4, end: 4 });
  Object.assign(h.active, { status: "blocked", statusKind: "question" });
  return { ...h, show };
}

await test("Pi can report a tool question one turn after the editor first appears", async () => {
  const h = piToolQuestion();
  h.active.turn++;
  h.show(undefined, true);
  assert.equal(h.view.answer?.editor.value(), "回答🌷末");
  assert.equal(AgentChat.prototype.waitingForChoice.call(h.view, h.active), true);
  h.view.answer.editor.set_value("回答🌷続き末");
  h.view.answer.editor.set_selected_range({ start: 6, end: 6 });
  h.show();
  assert.equal(h.view.answer.editor.value(), "回答🌷続き末");
  assert.deepEqual(h.view.answer.editor.selected_range(), { start: 6, end: 6 });
  assert.equal(h.view.composer.value(), "Unsent chat draft");
  const restored = questionView(h.view.draftStore);
  Object.assign(restored.active, h.active);
  restored.view.syncAnswer(restored.active, { termParsed: { meta: h.view.blockedReply?.prompt } }, restored.cx);
  assert.equal(restored.view.answer.editor.value(), "回答🌷続き末");
  assert.deepEqual(restored.view.answer.editor.selected_range(), { start: 6, end: 6 });
  h.view.sendMessage(h.cx);
  await required(h.tasks.shift())(h.cx);
  assert.deepEqual(h.writes, [{ kind: "reply", text: "回答🌷続き末" }]);
  assert.equal(h.view.draftStore.answers(h.address).length, 0);
});

await test("submitting during the Pi status update only writes to a synchronously revalidated question", async () => {
  for (const change of ["same", "title", "process", "turn", "still reading", "draft conflict"]) {
    const h = piToolQuestion();
    h.active.turn++;
    h.show(undefined, true);
    let entry: object | null = null;
    Object.assign(h.view, {
      entryOf: () => entry,
      waitingForChoice: AgentChat.prototype.waitingForChoice,
      refresh() {
        if (change === "still reading") return;
        if (change === "process") h.active.processId++;
        if (change === "turn") h.active.turn++;
        const meta = { approvalKind: "pi-answer", approvalLines: [change === "title" ? "Different" : "Release name 🪷"] };
        entry = { termParsed: { meta } };
        if (change === "draft conflict") {
          const second = questionView(h.view.draftStore);
          second.view.syncAnswer(h.active, entry, second.cx);
          second.view.answer.editor.set_value("A different draft");
          second.view.saveAnswer();
        }
      },
      actionSnapshot: (active: object, prompt: object) => ({ ...active, prompt }),
    });
    h.view.sendMessage(h.cx);
    if (change === "same") {
      await required(h.tasks.shift())(h.cx);
      assert.deepEqual(h.writes, [{ kind: "reply", text: "回答🌷末" }]);
      assert.equal(h.view.draftStore.answers(h.address).length, 0);
    } else {
      assert.equal(h.tasks.length, 0, change);
      assert.deepEqual(h.writes, [], change);
    }
  }
});

await test("a changed Pi question, process or later turn never adopts an earlier answer", () => {
  for (const change of ["title", "process", "missed", "already blocked"]) {
    const h = piToolQuestion();
    if (change === "already blocked") h.show();
    h.active.turn += change === "missed" ? 2 : 1;
    if (change === "process") h.active.processId++;
    h.show(change === "title" ? "Different question" : undefined);
    assert.equal(h.view.answer.editor.value(), "", change);
    assert.equal(h.view.composer.value(), "Unsent chat draft\n\n回答🌷末", change);
  }
});

await test("a Codex answer starts empty, stays scoped across countdown updates, and only submits that answer", async () => {
  const h = questionView();
  h.show("Which branch?");
  assert.equal(h.view.answer.editor.value(), "");
  h.view.sendMessage(h.cx);
  assert.equal(h.tasks.length, 0);
  h.view.answer.editor.set_value("/model is my literal answer");
  h.view.answer.editor.set_selected_range({ start: 1, end: 4 });
  h.show("Which branch?", 57);
  assert.deepEqual(h.view.answer.editor.selected_range(), { start: 1, end: 4 });
  assert.deepEqual(h.view.composerControls(), { hasText: true, draft: null });
  h.view.sendMessage(h.cx);
  await required(h.tasks.shift())(h.cx);
  assert.deepEqual(h.writes, [{ kind: "reply", text: "/model is my literal answer" }]);
  assert.equal(h.view.answer.editor.value(), "");
  assert.equal(h.view.composer.value(), "Unsent chat draft");
  assert.equal(required(h.view.draftStore.draft(h.address)).value, "Unsent chat draft");
});

await test("an unsent answer survives reload and a different question recovers it into the original draft once", () => {
  const h = questionView();
  h.show("Which branch?");
  h.view.answer.editor.set_value("release");
  h.view.answer.editor.set_selected_range({ start: 2, end: 4 });
  h.view.saveAnswer();
  const reopened = questionView(h.view.draftStore);
  reopened.view.syncAnswer(reopened.active, null, reopened.cx);
  reopened.show("Which branch?", 42);
  assert.equal(reopened.view.answer.editor.value(), "release");
  assert.deepEqual(reopened.view.answer.editor.selected_range(), { start: 2, end: 4 });
  reopened.show("What format?");
  assert.equal(reopened.view.answer.editor.value(), "");
  assert.equal(reopened.view.composer.value(), "Unsent chat draft\n\nrelease");
  reopened.show(null);
  assert.equal(reopened.view.composer.value(), "Unsent chat draft\n\nrelease");
});

await test("the question card sends the matching editor value and ignores an old question's submit button", async () => {
  const h = questionView();
  h.show("Which branch?");
  const old = h.view.blockedReply;
  h.show("What format?");
  h.view.answer.editor.set_value("markdown");
  h.view.sendQuickApproval(h.cx, required(old), "enter");
  assert.equal(h.tasks.length, 0);
  h.view.sendQuickApproval(h.cx, required(h.view.blockedReply), "enter");
  await required(h.tasks.shift())(h.cx);
  assert.deepEqual(h.writes, [{ kind: "reply", text: "markdown" }]);
});

await test("switching machines isolates identical terminal IDs and questions, and returning restores the answer", () => {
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

await test("Codex multi-page answers survive question navigation and the unanswered-count change", () => {
  const h = questionView();
  h.show("Which branch?", 59, "1/2 (2 unanswered)");
  h.view.answer.editor.set_value("release");
  h.view.answer.editor.set_selected_range({ start: 2, end: 5 });
  h.show("What format?", 58, "2/2 (2 unanswered)", "codex-question");
  assert.equal(Boolean(h.view.answer), false);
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

await test("a closed question defers recovering in-flight text until the send result preserves any later edit", async () => {
  for (const later of ["", " edited"]) {
    const h = questionView();
    h.show("Which branch?");
    h.view.answer.editor.set_value("release");
    h.view.sendMessage(h.cx);
    let finish: ((response: { code: number }) => void) | undefined;
    h.view.verifiedAction = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const flight = required(h.tasks.shift())(h.cx);
    h.view.answer.editor.set_value("release" + later);
    h.show(null);
    assert.equal(h.view.composer.value(), "Unsent chat draft");
    required(finish)({ code: 0 });
    await flight;
    h.show(null);
    assert.equal(h.view.composer.value(), "Unsent chat draft" + (later ? "\n\nrelease edited" : ""));
  }
});

function initializedView() {
  const view = new AgentChat();
  type Binding = { context: string; action: string; keystroke: string };
  let bindings: Binding[] = [];
  Reflect.set(globalThis, "localStorage", {});
  try {
    // Stop after the real shortcuts are installed, before starting any IO.
    assert.throws(
      () =>
        view.init(
          {},
          {
            focus_handle() {},
            new: () => ({}),
            bind_keys(keys: Binding[]) {
              bindings = keys;
              throw new Error("bindings captured");
            },
          },
        ),
      /bindings captured/,
    );
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
  return { view, bindings };
}

await test("typing into each new answer enables its send button even when the last answer was submitted", () => {
  const { view } = initializedView();
  Object.assign(view.answerEditor, input());
  view.draftStore = new ComposerState(null);
  const changed = required(view.answerEditor.events.get("change"));
  let frames = 0;
  const cx = { notify: () => frames++ };
  for (const key of ["first", "second"]) {
    Object.assign(view, { answer: { address: "t3", key, editor: view.answerEditor } });
    view.answerEditor.set_value("");
    view.renderedComposerControls = view.composerControls();
    const before = frames;
    view.answerEditor.set_value("春🌸");
    changed({}, cx);
    assert.equal(frames, before + 1, key);
    view.renderedComposerControls = view.composerControls();
    view.answerEditor.set_value("春🌸夏");
    changed({}, cx);
    assert.equal(frames, before + 1);
  }
});

await test("only modified Enter submits a textarea and plain Enter can complete an open suggestion", () => {
  const { view, bindings } = initializedView();
  for (const editor of [view.composer, view.answerEditor]) {
    // GPUI emits this *after* modifying a textarea on plain and Shift+Enter.
    assert.equal(editor.events.has("submit"), false);
  }
  for (const [context, action] of [
    ["AgentChatComposer", "agent-chat-send"],
    ["AgentChatFilePopup", "agent-chat-send"],
  ]) {
    const selected = bindings.filter((b) => b.context === context + " > Input" && b.action === action);
    assert.deepEqual(
      selected.map((b) => b.keystroke),
      ["ctrl-enter", "cmd-enter"],
    );
  }
  assert.deepEqual(
    bindings.filter((b) => b.keystroke === "enter").map((b) => b.action),
    ["agent-chat-menu-activate"],
  );
  assert.deepEqual(
    bindings.filter((b) => b.keystroke === "tab").map((b) => b.action),
    ["agent-chat-menu-complete"],
  );
  assert.deepEqual(
    bindings.filter((b) => b.context === "AgentChatFilePopup > Input" && b.action.startsWith("agent-chat-menu-")).map((b) => b.keystroke),
    ["escape"],
  );
  assert.deepEqual(
    bindings.filter((b) => b.context === "AgentChatResults > Input").map((b) => b.keystroke),
    ["up", "ctrl-p", "down", "ctrl-n", "enter", "tab"],
  );
  assert.deepEqual(
    bindings.filter((b) => b.context === "AgentChatDismiss"),
    [{ keystroke: "escape", action: "agent-chat-dismiss-request", context: "AgentChatDismiss" }],
  );
});

await test("retyping a dismissed file trigger opens a new list without applying the old Tab", () => {
  const { view } = initializedView();
  const active = { address: "t1", cwd: "/project" };
  const files = { paths: [] as string[], loading: true, expires: Infinity };
  const cx = { notify() {} };
  Object.assign(view, {
    currentAddress: active.address,
    composerFocused: true,
    waitingForChoice: () => false,
    fileIndexes: new Map([[JSON.stringify([null, active.cwd]), files]]),
    insertMention: () => assert.fail("the cancelled Tab completed a new mention"),
    saveCurrentDraft() {},
    suggestList: { scroll_to_item() {} },
    draftContextOwner: () => () => true,
  });
  Object.assign(view.composer, input("確認 @"));
  const change = required(view.composer.events.get("change"));
  const type = (value: string) => {
    view.composer.set_value(value);
    change({}, cx);
  };
  assert.equal(view.handleMenuAction("complete", active, cx), true);
  assert.equal(view.handleMenuAction("dismiss", active, cx), true);
  assert.equal(view.composerControls().draft, null);
  type("確認 ");
  type("確認 @");
  assert.ok(view.composerControls().draft);
  files.paths.push("old.md");
  files.loading = false;
  view.resumeCompletion(files, cx);
  assert.equal(view.composer.value(), "確認 @");
});

function clipboardView(value = "") {
  const { view } = initializedView();
  const active = { address: "t1", app: "pi", status: "idle", cwd: "/project", processId: 944 };
  const files = new Set<string>();
  const tasks: Task[] = [];
  const captures: ((result: { code: number; stdout: string }) => void)[] = [];
  const writes: object[] = [];
  const cx = {
    notify() {},
    sleep() {},
    spawn(f: Task) {
      tasks.push(f);
    },
  };
  const capture = () => {
    required(view.composer.events.get("paste_other"))({}, cx);
  };
  const run = async () => {
    await required(tasks.shift())(cx);
  };
  Reflect.set(globalThis, "fixture", {
    files,
    exec: (bin: string, args: string[]) => {
      assert.equal(bin, "sh");
      for (const p of args.slice(-3, -1)) files.add(p);
      return new Promise((resolve) => captures.push(resolve));
    },
  });
  seed(view, active);
  Object.assign(view.composer, input(value));
  Object.assign(view, {
    currentAddress: active.address,
    messageTarget: active,
    draftStore: new ComposerState(null),
    isChatShown: () => true,
    resolveActiveTarget: () => ({ active }),
    waitingForChoice: () => false,
    recordSentPrompt() {},
    refresh() {},
    verifiedAction: async (_req: unknown, action: object) => {
      writes.push(action);
      return { code: 0 };
    },
  });
  view.saveCurrentDraft();
  return { view, cx, files, capture, captures, tasks, run, writes, active };
}

await test("clipboard images preserve selected text and finish in paste order even when the second capture resolves first", async () => {
  const { view, files, capture, captures, tasks, run } = clipboardView("前半 🍁 後半");
  const range = { start: 3, end: 5 };
  view.composer.set_selected_range(range);
  view.composer.set_value = () => assert.fail("changed the draft during paste");
  capture();
  capture();
  assert.equal(tasks.length, 1);
  assert.ok(view.commandBusy("t1"));
  required(captures[1])({ code: 0, stdout: "300 120" });
  required(captures[0])({ code: 0, stdout: "640 400" });
  await run();
  assert.equal(files.size, 4);
  assert.equal(view.commandBusy("t1"), false);
  assert.equal(view.composer.value(), "前半 🍁 後半");
  const draft = required(view.draftStore.draft("t1"));
  assert.deepEqual(draft.range, range);
  assert.deepEqual(
    draft.images?.map((i) => i.width),
    [640, 300],
  );
  assert.deepEqual(view.composer.selected_range(), range);
});

await test("an unsupported paste preserves a delivery warning, a successful retry clears only a paste error", async () => {
  const { view, capture, captures, run } = clipboardView("kept");
  const paste = async (result: number) => {
    capture();
    required(captures.shift())({ code: result, stdout: result ? "" : "64 64" });
    await run();
    assert.equal(view.composer.value(), "kept");
    return view.sendErrors.get("t1");
  };
  assert.match(required(await paste(3)), /No image/);
  assert.equal(await paste(0), undefined);
  const warning = "Check the terminal before sending again.";
  view.sendErrors.set("t1", warning);
  assert.equal(await paste(3), warning);
  assert.equal(await paste(0), warning);
  assert.equal(view.draftStore.draft("t1")?.images?.length, 2);
});

await test("changing the target before a paste finishes discards the captured files without attaching them to either draft", async () => {
  const { view, capture, captures, run, files } = clipboardView("kept");
  capture();
  view.currentAddress = "t2";
  required(captures[0])({ code: 0, stdout: "640 400" });
  await run();
  assert.equal(files.size, 0);
  assert.equal(view.draftStore.draft("t1")?.images, undefined);
  assert.equal(view.draftStore.draft("t2"), null);
});

await test("image-only messages use the verified send path once, with no text required", async () => {
  const { view, capture, captures, cx, run, writes } = clipboardView();
  capture();
  required(captures[0])({ code: 0, stdout: "640 400" });
  await run();
  assert.equal(view.composerControls().hasText, true);
  const picture = required(view.draftStore.draft("t1")?.images?.[0]);
  view.sendMessage(cx);
  view.sendMessage(cx);
  await run();
  assert.deepEqual(writes, [{ kind: "message", text: "Attached image: /app/cache/agent-chat/" + picture.name }]);
  assert.equal(view.draftStore.draft("t1"), null);
  assert.equal(view.composerControls().hasText, false);
});

await test("missing image files, rejected sends and commands retain the original draft and its picture", async () => {
  for (const problem of ["missing", "rejected", "command"]) {
    const value = problem === "command" ? "/model" : "この画像を見て";
    const { view, capture, captures, cx, run, files, writes, tasks } = clipboardView(value);
    capture();
    required(captures[0])({ code: 0, stdout: "600 370" });
    await run();
    const picture = required(view.draftStore.draft("t1")?.images?.[0]);
    if (problem === "rejected") view.verifiedAction = async () => ({ code: 1, stderr: "refused" });
    if (problem === "missing") files.clear();
    if (problem === "command") assert.equal(view.mentionTrigger(), null);
    view.sendMessage(cx);
    if (problem !== "command") await run();
    assert.equal(tasks.length, 0);
    assert.deepEqual(writes, []);
    assert.equal(view.composer.value(), value);
    assert.equal(view.draftStore.draft("t1")?.images?.[0]?.name, picture.name);
    assert.match(required(view.sendErrors.get("t1")), problem === "missing" ? /missing/ : problem === "command" ? /command/ : /refused/);
    view.updateImages([], cx);
    assert.equal(view.sendErrors.get("t1"), problem === "rejected" ? "refused" : undefined);
    assert.equal(view.composer.value(), value);
  }
});

await test("resuming two conversations on one terminal switches drafts without resetting a selection on every poll", () => {
  const view = new AgentChat();
  const target = { address: "t1", app: "opencode", status: "idle", processId: 42 };
  const conv = seed(view, target);
  const composer = input("前半 🍁 後半");
  const range = { start: 3, end: 5 };
  composer.set_selected_range(range);
  const draftStore = new ComposerState(null);
  const pending: ((cx: object) => void)[] = [];
  const cx = { timer: { after: (_ms: number, fn: (cx: object) => void) => pending.push(fn) }, notify() {} };
  Object.assign(view, { composer, draftStore, currentAddress: target.address });
  const show = (id: string) => {
    conv.session = { id, messages: [] };
    view.syncDraftSession(cx);
  };
  show("a");
  assert.equal(pending.length, 0);
  show("b");
  assert.equal(composer.value(), "");
  composer.set_value("二番目");
  show("a");
  assert.equal(composer.value(), "前半 🍁 後半");
  view.saveCurrentDraft();
  show("b");
  assert.equal(composer.value(), "二番目");
  for (const callback of pending.splice(0)) callback(cx);
  assert.deepEqual(composer.selected_range(), { start: 3, end: 3 });
  show("a");
  required(pending.shift())(cx);
  assert.deepEqual(composer.selected_range(), range);
  composer.set_selected_range({ start: 1, end: 1 });
  show("a");
  assert.deepEqual(composer.selected_range(), { start: 1, end: 1 });
  conv.startOver(3, []);
  view.syncDraftSession(cx);
  assert.equal(composer.value(), "");
  composer.set_value("before a new turn");
  show("a");
  assert.equal(composer.value(), "前半 🍁 後半");
  conv.startOver(3, []);
  view.syncDraftSession(cx);
  assert.equal(composer.value(), "before a new turn");
  conv.receipts = [{ text: "first prompt" }];
  show("new");
  assert.equal(composer.value(), "before a new turn");
  seed(view, { ...target, processId: 43 });
  view.syncDraftSession(cx, true);
  assert.equal(composer.value(), "");
});

await test("two empty Grok agents in one process keep separate drafts before either writes a history file", () => {
  const { view, active, cx, address } = questionView();
  Object.assign(active, { app: "grok", status: "done", turn: 0 });
  const conv = seed(view, active);
  Object.assign(view, { conversationChanged() {} });
  view.sync.requestRead = () => {};
  const ids = ["01a281eb-13f2-7483-8fb7-c322bb013381", "01a281f3-4c06-7303-ab20-9e0e835525df"];
  const show = (index: number) => {
    const text = [
      " /project   1.3k / 200k │ ‹ " + (index + 1) + "/2 › │ [Dashboard]",
      "",
      "     Session " + ids[index] + ", use /dashboard to switch between sessions",
      "",
      "  ╭──────────╮",
      "  │ ❯        │",
      "  ╰─ Local ─╯",
      "Shift+Tab:mode  │  Ctrl+.:shortcuts",
    ].join("\n");
    view.sync.applyScreen(conv, active, { text }, null, cx);
    view.sync.applySession(conv, active, {}, { ok: false, noSession: true }, cx);
    view.syncDraftSession(cx);
  };
  view.composer.set_value("");
  show(0);
  const first = conv.epoch;
  view.composer.set_value("一人目 🍁");
  show(1);
  assert.equal(view.composer.value(), "");
  assert.ok(conv.epoch > first);
  view.composer.set_value("二人目 🍀");
  show(0);
  assert.equal(view.composer.value(), "一人目 🍁");
  show(1);
  assert.equal(view.composer.value(), "二人目 🍀");
  view.sync.applySession(conv, active, {}, { ok: true, sessionId: ids[1], messages: [] }, cx);
  view.syncDraftSession(cx);
  assert.equal(view.draftStore.draft(address)?.value, "二人目 🍀");
});

await test("identifying a first turn started in the terminal keeps both halves of a follow-up in the same editor", () => {
  for (const kind of ["new", "launch", "resume", "older page"]) {
    const { view, active, cx, address } = questionView();
    Object.assign(active, { status: "idle", turn: kind === "launch" ? 0 : 4 });
    const conv = seed(view, active);
    Object.assign(view, { conversationChanged() {} });
    view.sync.requestRead = () => {};
    const footer = "› Ask Codex to do anything\n\n  gpt-5.4 default · /repo";
    view.composer.set_value("");
    view.sync.applyScreen(conv, active, { text: "  >_ OpenAI Codex (v0.177.3)\n     /repo\n\n" + footer }, null, cx);
    view.syncDraftSession(cx);
    const prefix = "他にもバグは無さそ";
    view.composer.set_value(prefix);
    view.saveCurrentDraft();
    view.sync.applyScreen(conv, active, { text: "› A native prompt\n• Working\n" + footer }, null, cx);
    const time = Date.now() + (kind === "resume" ? -60000 : 500);
    const result = {
      ok: true,
      sessionId: "identified",
      hasEarlier: kind === "older page",
      messages: [
        { role: "user", id: "first", text: "A native prompt", timestamp: kind === "launch" ? time : new Date(time).toISOString() },
      ],
    };
    view.sync.applySession(conv, active, {}, result, cx);
    view.syncDraftSession(cx);
    const fresh = kind === "new" || kind === "launch";
    assert.equal(view.composer.value(), fresh ? prefix : "", kind);
    view.composer.set_value(view.composer.value() + "うですか？");
    view.saveCurrentDraft();
    assert.equal(view.draftStore.draft(address)?.value, fresh ? "他にもバグは無さそうですか？" : "うですか？");
    conv.startOver(active.turn, []);
    view.syncDraftSession(cx);
    assert.equal(view.composer.value(), fresh ? "" : prefix);
  }
});

await test("typing over a resumed terminal waits for the new log and keeps the whole edit together", () => {
  const { view, active, cx, tasks, address } = questionView();
  const conv = seed(view, active);
  const show = (id: string) => {
    conv.session = { id, messages: [] };
    view.syncDraftSession(cx);
  };
  show("a");
  show("b");
  view.composer.set_value("Second draft");
  show("a");
  conv.checkResumedScreen("Second conversation");
  view.syncDraftSession(cx);
  assert.equal(view.composer.value(), "");
  view.composer.set_value("新しい入力🌸");
  view.saveCurrentDraft();
  view.sendMessage(cx);
  assert.equal(tasks.length, 0);
  view.syncDraftSession(cx);
  assert.equal(view.composer.value(), "新しい入力🌸");
  conv.sessionCheck = null;
  show("b");
  assert.equal(view.composer.value(), "新しい入力🌸");
  assert.equal(view.composer.selected_range().start, view.composer.value().length);
  view.composer.set_value(view.composer.value() + "後半");
  show("a");
  assert.equal(view.composer.value(), "Unsent chat draft");
  assert.equal(view.draftStore.draft(address)?.value, "Unsent chat draft");
  show("b");
  assert.equal(view.composer.value(), "新しい入力🌸後半");
  assert.equal(view.draftStore.otherCount(address), 1);
  assert.equal(view.draftStore.switchDraft(address)?.value, "Second draft");
  assert.equal(view.draftStore.switchDraft(address)?.value, "新しい入力🌸後半");
});

await test("an unresolved session selected in the command drawer cannot expose the previous session's draft", () => {
  const { view, active, cx, address, tasks } = questionView();
  const conv = seed(view, active);
  conv.session = { id: "a", messages: [] };
  conv.lastResolvedSession = "a";
  view.syncDraftSession(cx);
  conv.session = null;
  conv.lookup = { noSession: true, ambiguous: true };
  view.syncDraftSession(cx);
  assert.equal(view.composer.value(), "");
  view.sendMessage(cx);
  assert.equal(tasks.length, 0);
  conv.session = { id: "b", messages: [] };
  conv.lookup = {};
  view.syncDraftSession(cx);
  assert.equal(view.composer.value(), "");
  conv.session = { id: "a", messages: [] };
  view.syncDraftSession(cx);
  assert.equal(view.composer.value(), "Unsent chat draft");
  assert.equal(view.draftStore.draft(address)?.value, "Unsent chat draft");
});

await test("a delayed blur after a tab switch cannot save the reset cursor over a pending selection", () => {
  const view = new AgentChat();
  const composer = input("前半 🍁 後半");
  const range = { start: 3, end: 5 };
  composer.set_selected_range(range);
  const draftStore = new ComposerState(null);
  const pending: ((cx: object) => void)[] = [];
  const cx = { timer: { after: (_ms: number, fn: (cx: object) => void) => pending.push(fn) }, notify() {} };
  draftStore.saveDraft("t2", "other draft", { start: 2, end: 2 });
  Object.assign(view, { composer, draftStore, currentAddress: "t1", rememberReadingPosition() {} });
  for (let i = 0; i < 2; i++) {
    view.switchTarget("t2", cx);
    view.saveCurrentDraft();
    required(pending.shift())(cx);
    assert.equal(composer.value(), "other draft");
    assert.deepEqual(composer.selected_range(), { start: 2, end: 2 });
    view.switchTarget("t1", cx);
    view.saveCurrentDraft();
    required(pending.shift())(cx);
    assert.equal(composer.value(), "前半 🍁 後半");
    assert.deepEqual(composer.selected_range(), range);
  }
});

await test("a send before the session lookup finishes leaves a late draft available only on request, including after a failed write", async () => {
  for (const fail of [false, true]) {
    const { view, address, active, cx, tasks } = questionView();
    const store = view.draftStore;
    const conv = seed(view, active);
    store.saveDraft(JSON.stringify([address, "codex", "A"]), "元の文🌻", null);
    Object.assign(view, {
      recordSentPrompt() {},
      verifiedAction: async () => ({ code: fail ? 1 : 0, stderr: "refused" }),
    });
    view.sendMessage(cx);
    assert.equal(view.composer.value(), "");
    conv.session = { id: "A", messages: [] };
    view.syncDraftSession(cx);
    assert.equal(view.composer.value(), "");
    assert.equal(store.otherCount(address), 1);
    await required(tasks.shift())(cx);
    assert.equal(view.composer.value(), fail ? "Unsent chat draft" : "");
    assert.equal(store.switchDraft(address)?.value, "元の文🌻");
  }
});

await test("a send shows the literal multiline prompt at once, keeps later edits, and returns a failed prompt to the draft", async () => {
  const view = new AgentChat();
  const active = { address: "t1", app: "pi", status: "idle" };
  const original = "  Confirm this turn.\n\n🌱 Keep this line.\n";
  const composer = input(original);
  const emitted: string[] = [];
  const cx = {
    tasks: new Array<Task>(),
    notify() {},
    sleep() {},
    spawn(f: Task) {
      this.tasks.push(f);
    },
  };
  Object.assign(view, {
    currentAddress: active.address,
    messageTarget: active,
    composer,
    sendingTo: new Set(),
    sendErrors: new Map(),
    draftStore: new ComposerState(null),
    resolveActiveTarget: () => ({ active }),
    waitingForChoice: () => false,
    getCommandCatalog: () => ({ items: [] }),
    ownsPromptReceipt: () => true,
    promptReceipt: () => ({}),
    recordSentPrompt: () => shown.push(composer.value()),
    refresh() {},
    saveCurrentDraft() {},
    conversation: () => null,
    async verifiedAction(_target: object, action: { text: string }) {
      emitted.push(action.text);
      return { code: failing ? 1 : 0, stderr: "refused" };
    },
  });
  const shown: string[] = [];
  let failing = false;
  view.sendMessage(cx);
  assert.deepEqual(shown, [original]);
  assert.equal(composer.value(), "");
  composer.set_value("A newly typed follow-up");
  await required(cx.tasks.shift())(cx);
  assert.deepEqual(emitted, [original]);
  assert.equal(composer.value(), "A newly typed follow-up");
  composer.set_value(original);
  failing = true;
  view.sendMessage(cx);
  assert.equal(composer.value(), "");
  await required(cx.tasks.shift())(cx);
  assert.equal(composer.value(), original);
  assert.deepEqual(composer.selected_range(), { start: original.length, end: original.length });
  assert.equal(view.sendErrors.get("t1"), "refused");
  failing = false;
  view.sendErrors.clear();
  // A message during a turn is sent too; the harness decides how to take it.
  active.status = "working";
  composer.set_value(original);
  view.sendMessage(cx);
  await required(cx.tasks.shift())(cx);
  assert.deepEqual(emitted, [original, original, original]);
  assert.equal(composer.value(), "");
});

await test("a rejected send restores the exact prompt ahead of later edits in the originating draft", async () => {
  for (const visible of [true, false]) {
    const { view, cx, tasks, address } = questionView();
    const submitted = " Check 🌱\nsecond line";
    const later = "続き @demo.ts";
    const range = { start: 1, end: 3 };
    Object.assign(view, { verifiedAction: async () => ({ code: 1, stderr: "refused" }) });
    view.composer.set_value(submitted);
    view.sendMessage(cx);
    assert.equal(view.composer.value(), "");
    if (!visible) {
      view.currentAddress = "other";
      view.draftStore.saveDraft(address, later, range);
      view.composer.set_value("Other conversation");
    } else {
      view.composer.set_value(later);
      view.composer.set_selected_range(range);
    }
    await required(tasks.shift())(cx);
    const expected = submitted + "\n\n" + later;
    const offset = submitted.length + 2;
    const restored = { start: offset + 1, end: offset + 3 };
    assert.deepEqual(view.draftStore.draft(address), { value: expected, range: restored });
    assert.equal(view.composer.value(), visible ? expected : "Other conversation");
    if (visible) assert.deepEqual(view.composer.selected_range(), restored);
    assert.equal(view.sendErrors.get(address), "refused");
  }
});

await test("a failed send preserves newer text from a second view of the same terminal", async () => {
  const { view, cx, tasks, address } = questionView();
  const dialog = new ComposerState(null, view.draftStore.updates);
  Object.assign(view, { verifiedAction: async () => ({ code: 1, stderr: "refused" }) });
  view.composer.set_value("送信できなかった文");
  view.sendMessage(cx);
  dialog.saveDraft(address, "別の入力欄 🌿", { start: 2, end: 5 });
  await required(tasks.shift())(cx);
  const expected = "送信できなかった文\n\n別の入力欄 🌿";
  assert.equal(view.composer.value(), expected);
  assert.equal(dialog.draft(address)?.value, expected);
});

await test("a failed send leaves a replacement agent's error, draft and newer send intact", async () => {
  const { view, cx, tasks, address, active } = questionView();
  seed(view, active);
  Object.assign(view, { verifiedAction: async () => ({ code: 1, stderr: "old refusal" }) });
  view.sendMessage(cx);
  seed(view, { ...active, processId: 99 });
  view.sendErrors.set(address, "new error");
  await required(tasks.shift())(cx);
  assert.equal(view.composer.value(), "");
  assert.equal(view.sendErrors.get(address), "new error");
  assert.ok(view.sendingTo.has(address));
});

await test("a send refused during resume recovers the original draft only in its own session", async () => {
  for (const outcome of ["changed", "refused", "delivered"]) {
    const { view, cx, tasks, address, active } = questionView();
    const conv = seed(view, active, { sessionId: "first" });
    const drafts = view.draftStore;
    drafts.bind(address, "codex", "first");
    const message = "送信の途中で\n別の会話を開く";
    view.composer.set_value(message);
    Object.assign(view, {
      async verifiedAction() {
        if (outcome === "changed") throw new Error("The terminal or prompt changed");
        return { code: outcome === "refused" ? 1 : 0, stderr: "refused" };
      },
    });
    view.sendMessage(cx);
    drafts.saveDraft(address, "new text", { start: 1, end: 2 });
    conv.clear(null);
    drafts.bind(address, "codex", "second");
    drafts.saveDraft(address, "second draft", null);
    view.composer.set_value("second draft");
    await required(tasks.shift())(cx);
    assert.equal(view.sendErrors.size, 0);
    assert.equal(view.composer.value(), "second draft");
    assert.equal(drafts.draft(address)?.value, "second draft");
    drafts.bind(address, "codex", "first");
    const prefix = outcome === "delivered" ? "" : message + "\n\n";
    assert.deepEqual(drafts.draft(address), { value: prefix + "new text", range: { start: prefix.length + 1, end: prefix.length + 2 } });
  }
});

await test("a second Pi shell command stays in the composer while a previous one is running", () => {
  const h = questionView();
  Object.assign(h.active, { app: "pi", status: "idle" });
  seed(h.view, h.active, { termParsed: { meta: { piShell: { command: "sleep 28" } } } });
  for (const text of ["!echo hello", "!! echo hello"]) {
    h.view.composer.set_value(text);
    h.view.sendMessage(h.cx);
    assert.equal(h.view.composer.value(), text);
    assert.equal(h.tasks.length, 0);
  }
});

await test("shell receipts strip only the whitespace each harness drops from its command prefix", () => {
  const view = new AgentChat();
  for (const app of ["pi", "claude", "codex"]) {
    seed(view, { address: "t1", app, processId: 42 });
    for (const prefix of ["!", "!!"]) {
      const command = prefix + "  printf 'keep  spaces'";
      const saved = prefix + "printf 'keep  spaces'";
      const trim = app === "pi" || (app === "codex" && prefix === "!");
      assert.equal(view.promptReceipt("t1", command).text, trim ? saved : command);
    }
    assert.equal(view.promptReceipt("t1", "Hello!  World").text, "Hello!  World");
  }
});

await test("a late send result cannot add a bubble to a replacement conversation on the same terminal", () => {
  const view = new AgentChat();
  const addr = "host/t1";
  view.currentAddress = addr;
  view.sendSerial = 0;
  const conv = seed(
    view,
    { address: addr, app: "codex", processId: 42 },
    { sessionId: "A", source: "session", messages: [], sessionMessages: [] },
  );
  const receipt = view.promptReceipt(addr, "continue");
  conv.entry.sessionId = "B";
  view.recordSentPrompt(addr, "continue", {}, receipt);
  assert.deepEqual(conv.receipts, []);
  conv.entry.sessionId = "A";
  assert.equal(view.ownsPromptReceipt(addr, receipt), true);
  seed(view, { address: addr, app: "pi", processId: 97 }, { sessionId: "A", source: "session", messages: [], sessionMessages: [] });
  assert.equal(view.ownsPromptReceipt(addr, receipt), false);
});

function commandView() {
  const active = { address: "lab/t1", app: "opencode", processId: 42 };
  const entry = {
    source: "session",
    sessionId: "session-a",
    messages: new Array<object>(),
    sessionMessages: new Array<object>(),
    termParsed: { meta: {} },
  };
  const tasks: Task[] = [],
    timers: { ms: number; run: Tick }[] = [];
  const cx = {
    notify() {},
    sleep() {},
    spawn(task: Task) {
      tasks.push(task);
    },
    timer: {
      after(ms: number, run: Tick) {
        timers.push({ ms, run });
      },
    },
  };
  const view = new AgentChat();
  seed(view, active, entry);
  Object.assign(view, {
    currentAddress: active.address,
    composer: input("/status"),
    resolveActiveTarget: () => ({ active }),
    schedulePoll() {},
    finishDraft() {},
    isChatShown: () => true,
  });
  return {
    active,
    entry,
    tasks,
    timers,
    cx,
    view,
  };
}

await test("a live Codex side chat detaches the parent history", async () => {
  const { active, entry, cx, view } = commandView();
  Object.assign(active, { app: "codex", status: "idle", turn: 4 });
  const side =
    "› Side question\n• Side reply\n\n› Ask a follow-up question\n\n  gpt-5.4 default · /repo\n  ← for agents · ? for shortcuts  ⚠ 1";
  entry.sessionMessages = [{ role: "assistant", text: "Parent conversation" }];
  entry.messages = entry.sessionMessages;
  const conv = seed(view, active, entry);
  conv.session = { id: entry.sessionId, messages: entry.messages, raw: {} };
  const receipt = view.promptReceipt(active.address, "late follow-up");
  Object.assign(view, {
    ensureCommandsLoaded() {
      assert.fail("looked up a command in the parent session");
    },
    conversationChanged() {},
  });
  view.sync.applyScreen(conv, active, { text: "Parent conversation\n" + side }, { text: side }, cx);
  const showing = view.entryOf(active.address);
  assert.equal(showing?.termParsed?.meta?.sideChat, true);
  assert.equal(showing.sessionId, null);
  assert.equal(view.ownsPromptReceipt(active.address, receipt), false);
  assert.deepEqual(showing.messages, []);
  assert.equal(view.waitingForChoice(active), true);
  const typed = side.replace("Ask a follow-up question", "private note").replace("← for agents · ? for shortcuts", "    ");
  view.sync.applyScreen(conv, active, { text: typed }, null, cx);
  assert.equal(view.entryOf(active.address)?.sessionId, null);
  assert.deepEqual(view.entryOf(active.address)?.messages, []);
  const main = typed.replace("Side reply", "Parent conversation");
  view.sync.applyScreen(conv, active, { text: main }, null, cx);
  assert.equal(view.entryOf(active.address)?.sessionId, "session-a");
});
