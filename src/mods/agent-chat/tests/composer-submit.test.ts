import { required } from "./required.ts";
import type { Task, Tick } from "./native-types.ts";
import assert from "node:assert/strict";
import { loadNativeView, seed } from "./native-view.ts";
import test from "node:test";
import { ComposerState } from "../mods/agent-chat/chat/composer-state.ts";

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
    view.syncAnswer(active, { termParsed: { meta } });
  };
  return { active, address, cx, tasks, writes, show, view };
}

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

await test("only modified Enter submits a textarea and plain Enter can complete an open suggestion", () => {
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
  for (const editor of [view.composer, view.answerEditor]) {
    // GPUI emits this *after* modifying a textarea on plain and Shift+Enter.
    assert.equal(editor.events.has("submit"), false);
  }
  for (const [context, action] of [
    ["AgentChatComposer", "agent-chat-send"],
    ["AgentChatMenu", "agent-chat-send"],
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
});

await test("pasting a clipboard image explains file intake without changing the draft or losing a delivery warning", () => {
  const view = new AgentChat(),
    active = { address: "t1" };
  Reflect.set(globalThis, "localStorage", {});
  try {
    assert.throws(
      () =>
        view.init(
          {},
          {
            focus_handle() {},
            new: () => ({}),
            bind_keys() {
              throw new Error("inputs ready");
            },
          },
        ),
      /inputs ready/,
    );
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
  view.currentAddress = active.address;
  seed(view, active);
  view.resolveActiveTarget = () => ({ active });
  view.waitingForChoice = () => false;
  view.composer.set_value = () => assert.fail("pasting non-text changed the draft");
  const paste = view.composer.events.get("paste_other");
  required(paste)({}, { notify() {} });
  assert.match(required(view.sendErrors.get("t1")), /Drop a file here/);
  view.sendErrors.set("t1", "Check the terminal before sending again.");
  required(paste)({}, { notify() {} });
  assert.match(required(view.sendErrors.get("t1")), /before sending again/);
});

await test("a send shows the literal multiline prompt at once, keeps later edits, and returns a failed prompt to the draft", async () => {
  const view = new AgentChat();
  const active = { address: "t1", app: "pi", status: "idle" };
  const original = "  Confirm this turn.\n\n🌱 Keep this line.\n";
  let value = original;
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
    composer: {
      value: () => value,
      selected_range: () => ({ start: 10, end: 10 }),
      set_value(s: string) {
        value = s;
      },
    },
    sendingTo: new Set(),
    sendErrors: new Map(),
    draftStore: { saveDraft() {} },
    resolveActiveTarget: () => ({ active }),
    waitingForChoice: () => false,
    getCommandCatalog: () => ({ items: [] }),
    ownsPromptReceipt: () => true,
    promptReceipt: () => ({}),
    recordSentPrompt: () => shown.push(value),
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
  assert.equal(value, "");
  value += "A newly typed follow-up";
  await required(cx.tasks.shift())(cx);
  assert.deepEqual(emitted, [original]);
  assert.equal(value, "A newly typed follow-up");
  value = original;
  failing = true;
  view.sendMessage(cx);
  assert.equal(value, "");
  await required(cx.tasks.shift())(cx);
  assert.equal(value, original);
  assert.equal(view.sendErrors.get("t1"), "refused");
  failing = false;
  view.sendErrors.clear();
  // A message during a turn is sent too; the harness decides how to take it.
  active.status = "working";
  value = original;
  view.sendMessage(cx);
  await required(cx.tasks.shift())(cx);
  assert.deepEqual(emitted, [original, original, original]);
  assert.equal(value, "");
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
    dispatch: () => view.dispatchSlashCommand({ mode: "immediate", dispatch: "/status" }, "/status", active, { ...active, pid: 42 }, cx),
  };
}

await test("a live Codex side chat detaches the parent history", async () => {
  const { active, entry, cx, view } = commandView();
  Object.assign(active, { app: "codex", status: "idle", turn: 4 });
  const side = "› Ask a follow-up question\n← for agents · ? for shortcuts · Side from main thread · ^/ to switch · ^c to close";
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
});
