import { required } from "./required.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { ComposerState, type DraftUpdate } from "../mods/agent-chat/chat/composer-state.ts";

function storage() {
  const entries = new Map<string, string>();
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  };
}

await test("drafts survive reload with a UTF-16 selection and machine-qualified address", (t) => {
  t.mock.method(Date, "now", () => 5000);
  const disk = storage();
  const a = new ComposerState(disk);
  a.saveDraft("t1", "local", { start: 0, end: 5 });
  a.saveDraft("lab/t1", "🌱 草稿", { start: 2, end: 5 });
  const b = new ComposerState(disk);
  assert.deepEqual(b.draft("lab/t1"), { value: "🌱 草稿", range: { start: 2, end: 5 } });
  b.saveDraft("t1", "", null);
  assert.equal(a.draft("t1"), null);
  assert.equal(required(a.draft("lab/t1")).value, "🌱 草稿");
  disk.setItem("composer.v1.draft.t9", "{");
  assert.equal(b.draft("t9"), null);
});

const photo = { name: "pasted-1769235231066-f70nk6aq6ju.png", width: 1440, height: 720 };
const otherPhoto = { ...photo, name: "pasted-1769235235320-f70nk6aq6ju.png" };

await test("an image-only draft follows its own conversation through lookup, reload and a recovered answer", () => {
  const disk = storage();
  const view = new ComposerState(disk);
  const draft = { value: "", range: { start: 0, end: 0 }, images: [photo] };
  view.beginInput("lab/t1");
  view.saveMessage("lab/t1", draft);
  view.bind("lab/t1", "pi", "first");
  assert.deepEqual(view.draft("lab/t1"), draft);
  assert.equal(view.draft("t1"), null);
  view.bind("lab/t1", "pi", "second");
  assert.equal(view.draft("lab/t1"), null);
  const reloaded = new ComposerState(disk);
  reloaded.bind("lab/t1", "pi", "first");
  assert.deepEqual(reloaded.draft("lab/t1"), draft);
  reloaded.saveAnswer("lab/t1", { key: "a", group: null, page: 0 }, "続けて", null);
  assert.deepEqual(reloaded.recoverAnswers("lab/t1", null, undefined), { ...draft, value: "続けて" });
  reloaded.saveMessage("lab/t1", { value: "", range: null });
  assert.equal(reloaded.draft("lab/t1"), null);
});

await test("a later caption with another image survives an interrupted send and cannot silently replace the first image", () => {
  const disk = storage();
  const a = new ComposerState(disk);
  const earlier = { value: "ここ", range: null, images: [photo] };
  const later = { ...earlier, images: [otherPhoto] };
  a.hold("t1", earlier);
  a.saveMessage("t1", later);
  const b = new ComposerState(disk);
  assert.deepEqual(b.draft("t1"), later);
  assert.deepEqual(b.switchDraft("t1"), { ...earlier, unconfirmed: true });
  assert.deepEqual(b.switchDraft("t1"), later);
  b.restorePrompt("t1", earlier.value, later, earlier.images);
  assert.deepEqual(b.draft("t1"), later);
  assert.equal(b.otherCount("t1"), 1);
  assert.deepEqual(b.switchDraft("t1"), { ...earlier, unconfirmed: true });
  assert.deepEqual(b.switchDraft("t1"), later);
});

await test("draft storage rejects untrusted cache paths without losing the rest of a message", () => {
  const disk = storage();
  disk.setItem(
    "composer.v1.draft.t1",
    JSON.stringify({ value: "keep", images: [null, photo, { ...photo, name: "../private" }, { ...photo, width: 0 }] }),
  );
  assert.deepEqual(new ComposerState(disk).draft("t1"), { value: "keep", range: null, images: [photo] });
});

await test("an interrupted send is offered for manual recovery once, including its UTF-16 selection", () => {
  const disk = storage();
  const before = new ComposerState(disk);
  const draft = { value: "🌿 Write", range: { start: 2, end: 8 } };
  before.hold("lab/t1", draft);
  before.saveDraft("lab/t1", "", null);
  const after = new ComposerState(disk);
  assert.equal(after.draft("lab/t1"), null);
  assert.equal(after.otherCount("lab/t1"), 1);
  assert.equal(after.draft("t1"), null);
  assert.equal(after.otherCount("t1"), 0);
  assert.deepEqual(after.switchDraft("lab/t1"), { ...draft, unconfirmed: true });
  assert.equal(after.otherCount("lab/t1"), 0);
  after.saveDraft("lab/t1", "", null);
  const again = new ComposerState(disk);
  assert.equal(again.draft("lab/t1"), null);
  assert.equal(again.otherCount("lab/t1"), 0);
});

await test("uncertain delivery follows the recovered text through draft switches, selection changes and reload", () => {
  const disk = storage();
  const before = new ComposerState(disk);
  const sent = { value: "Was this delivered?", range: null };
  const later = "Leave this one alone";
  before.hold("t1", sent);
  before.saveDraft("t1", later, null);
  const after = new ComposerState(disk);
  after.bind("t1", "opencode", "session");
  assert.deepEqual(after.draft("t1"), { value: later, range: null });
  assert.deepEqual(after.switchDraft("t1"), { ...sent, unconfirmed: true });
  const range = { start: 1, end: 3 };
  after.saveDraft("t1", sent.value, range);
  assert.deepEqual(after.switchDraft("t1"), { value: later, range: null });
  assert.deepEqual(after.switchDraft("t1"), { ...sent, range, unconfirmed: true });
  const again = new ComposerState(disk);
  again.bind("t1", "opencode", "session");
  assert.deepEqual(again.draft("t1"), { ...sent, range, unconfirmed: true });
  again.saveDraft("t1", "Changed content", null);
  assert.deepEqual(again.draft("t1"), { value: "Changed content", range: null });
});

await test("a crash before clearing the composer marks the identical draft instead of silently dropping the warning", () => {
  const disk = storage();
  const before = new ComposerState(disk);
  const text = "続けて";
  const range = { start: 1, end: 1 };
  before.saveDraft("t1", text, range);
  before.hold("t1", { value: text, range: null });
  for (let i = 0; i < 2; i++) {
    const restored = new ComposerState(disk);
    restored.bind("t1", "pi", "session");
    assert.deepEqual(restored.draft("t1"), { value: text, range, unconfirmed: true });
    assert.equal(restored.otherCount("t1"), 0);
  }
});

await test("a failed attempt to save recovered text cannot erase the only durable copy", () => {
  const disk = storage();
  const draft = { value: "keep through reload", range: null };
  new ComposerState(disk).hold("t1", draft);
  const full = new ComposerState({
    ...disk,
    setItem() {
      throw new Error("quota");
    },
  });
  for (let i = 0; i < 3; i++) {
    assert.equal(full.draft("t1"), null);
    assert.equal(full.otherCount("t1"), 1);
  }
  const again = new ComposerState(disk);
  assert.equal(again.draft("t1"), null);
  assert.equal(again.switchDraft("t1")?.value, draft.value);
});

await test("a second Chat surface cannot start a competing send for the same conversation", () => {
  const layout = new ComposerState(storage());
  const overlay = new ComposerState(storage(), layout.updates);
  const draft = { value: "only once", range: null };
  const release = required(layout.hold("t1", draft));
  assert.equal(overlay.hold("t1", draft), null);
  const other = required(overlay.hold("lab/t1", draft));
  release();
  const second = required(overlay.hold("t1", draft));
  release();
  assert.equal(layout.hold("t1", draft), null);
  second();
  other();
});

await test("late session discovery cannot admit two simultaneous writes to one terminal", () => {
  for (const early of [true, false]) {
    const layout = new ComposerState(storage());
    const overlay = new ComposerState(storage(), layout.updates);
    const draft = { value: "only once", range: null };
    if (!early) layout.bind("t1", "codex", "session");
    const done = required(layout.hold("t1", draft));
    if (early) overlay.bind("t1", "codex", "session");
    assert.equal(overlay.hold("t1", draft), null);
    layout.bind("t1", "codex", "session");
    assert.equal(layout.otherCount("t1"), 0);
    done();
    const retry = required(overlay.hold("t1", draft));
    retry();
  }
});

await test("the first Copilot turn adopts its numbered draft after an intervening session check", () => {
  for (const editing of [false, true]) {
    const store = new ComposerState(null);
    const initial = "copilot:42:16";
    store.bind("t1", "copilot", initial);
    store.saveDraft("t1", "次の下書き ✨", { start: 2, end: 4 });
    store.bind("t1", null, null);
    assert.equal(store.draft("t1"), null);
    if (editing) {
      store.beginInput("t1");
      store.saveDraft("t1", "検証中に入力", null);
    }
    store.bind("t1", "copilot", "uuid", true, initial);
    if (editing) {
      assert.equal(store.draft("t1")?.value, "検証中に入力");
      store.switchDraft("t1");
    }
    assert.deepEqual(store.draft("t1"), { value: "次の下書き ✨", range: { start: 2, end: 4 } });
    store.bind("t1", "copilot", initial);
    assert.equal(store.draft("t1"), null);
  }
});

await test("switching sessions on one terminal keeps each draft, selection and question separate after a restart", () => {
  const disk = storage();
  const a = new ComposerState(disk);
  const address = "remote/t1";
  const range = { start: 2, end: 4 };
  a.saveDraft(address, "🌿下書き", range);
  a.saveAnswer(address, { key: "q", group: null, page: 1 }, "first answer", null);
  a.bind(address, "opencode", "session-a");
  assert.deepEqual(a.draft(address), { value: "🌿下書き", range });
  a.bind(address, "opencode", "session-b");
  assert.equal(a.draft(address), null);
  assert.deepEqual(a.answers(address), []);
  a.saveDraft(address, "second draft", null);
  a.bind(address, "claude", "session-b");
  assert.equal(a.draft(address), null);
  a.bind(address, "opencode", "session-a");
  assert.equal(a.draft(address)?.value, "🌿下書き");
  const restarted = new ComposerState(disk);
  assert.equal(restarted.draft(address), null);
  restarted.bind(address, "opencode", "session-b");
  assert.equal(restarted.draft(address)?.value, "second draft");
  restarted.bind(address, "opencode", "session-a");
  assert.deepEqual(restarted.draft(address), { value: "🌿下書き", range });
  assert.equal(restarted.answers(address)[0]?.value, "first answer");
  restarted.bind("t1", "opencode", "session-a");
  assert.equal(restarted.draft("t1"), null);
});

await test("a new chat owns its unsent follow-up until its own first turn identifies the session", () => {
  const disk = storage();
  const state = new ComposerState(disk);
  const a = "t1";
  state.bind(a, "pi", "first");
  state.saveDraft(a, "already here", null);
  state.bind(a, "pi", null);
  assert.equal(state.draft(a), null);
  state.saveDraft(a, "new only", null);
  state.bind(a, "pi", "first");
  assert.equal(state.draft(a)?.value, "already here");
  state.bind(a, "pi", null);
  assert.equal(state.draft(a)?.value, "new only");
  state.bind(a, "pi", "second", true);
  assert.equal(state.draft(a)?.value, "new only");
  state.bind(a, "pi", null);
  assert.equal(state.draft(a), null);
  state.bind(a, "pi", "second");
  assert.equal(state.draft(a)?.value, "new only");
  const reloaded = new ComposerState(disk);
  reloaded.bind(a, "pi", "first");
  assert.equal(reloaded.draft(a)?.value, "already here");
});

await test("layout and dialog edits synchronize only for the same terminal and session", () => {
  const channel = new Map<string, DraftUpdate>();
  const layout = new ComposerState(storage(), channel);
  const dialog = new ComposerState(storage(), channel);
  layout.bind("t1", "opencode", "A");
  dialog.bind("t1", "opencode", "B");
  layout.saveDraft("t1", "first", null);
  assert.equal(dialog.changed("t1"), false);
  assert.equal(dialog.draft("t1"), null);
  dialog.saveDraft("t1", "second", null);
  assert.equal(layout.changed("t1"), false);
  dialog.bind("t1", "opencode", "A");
  assert.equal(dialog.draft("t1")?.value, "first");
  dialog.saveDraft("t1", "edited", null);
  assert.equal(layout.changed("t1"), true);
  assert.equal(layout.draft("t1")?.value, "edited");
  layout.bind("t1", "opencode", "B");
  assert.equal(layout.draft("t1")?.value, "second");
});

await test("two independent legacy drafts are not concatenated when their session is identified", () => {
  const channel = new Map<string, DraftUpdate>();
  const legacy = (value: string) => {
    const disk = storage();
    disk.setItem("composer.v1.draft.t1", JSON.stringify({ value }));
    const state = new ComposerState(disk, channel);
    state.bind("t1", "pi", "known");
    return state;
  };
  const a = legacy("layout draft");
  const b = legacy("different dialog text");
  assert.equal(a.draft("t1")?.value, "layout draft");
  assert.equal(b.draft("t1")?.value, "different dialog text");
});

await test("a draft typed during a session lookup never changes the text of a send", () => {
  const disk = storage();
  const chat = new ComposerState(disk);
  const id = "t2";
  const selection = { start: 1, end: 3 };
  chat.bind(id, "opencode", "b");
  chat.saveDraft(id, "A🍓B", selection);
  chat.saveAnswer(id, { key: "Q", group: null, page: 1 }, "saved answer", null);
  chat.bind(id, "opencode", "a");
  chat.saveDraft(id, "other session", null);
  chat.bind(id, null, null);
  chat.saveDraft(id, "new", { start: 3, end: 3 });
  chat.bind(id, "opencode", "b");
  assert.equal(chat.draft(id)?.value, "new");
  assert.equal(chat.otherCount(id), 1);
  chat.saveAnswer(id, { key: "Q", group: null, page: 1 }, "changed answer", null);
  chat.saveDraft(id, "new text", { start: 8, end: 8 });
  const reloaded = new ComposerState(disk);
  reloaded.bind(id, "opencode", "b");
  assert.equal(reloaded.draft(id)?.value, "new text");
  assert.equal(reloaded.otherCount(id), 1);
  assert.deepEqual(reloaded.switchDraft(id), { value: "A🍓B", range: selection });
  assert.equal(reloaded.answers(id)[0]?.value, "changed answer");
  assert.equal(reloaded.switchDraft(id)?.value, "new text");
  const dialog = new ComposerState(storage(), reloaded.updates);
  dialog.bind(id, "opencode", "b");
  assert.equal(dialog.draft(id)?.value, "new text");
  assert.equal(dialog.otherCount(id), 1);
  dialog.saveDraft(id, "", null);
  assert.equal(reloaded.draft(id), null);
  assert.equal(reloaded.otherCount(id), 1);
  assert.deepEqual(reloaded.switchDraft(id), { value: "A🍓B", range: selection });
  assert.equal(reloaded.otherCount(id), 0);
  reloaded.bind(id, "opencode", "a");
  assert.equal(reloaded.draft(id)?.value, "other session");
  assert.equal(reloaded.otherCount(id), 0);
});

await test("a click in an empty composer before lookup keeps a late draft out of the active editor", () => {
  const disk = storage();
  const address = "lab/t3";
  const saved = new ComposerState(disk);
  const selection = { start: 2, end: 5 };
  saved.bind(address, "codex", "A");
  saved.saveDraft(address, "🌻元の文", selection);
  saved.bind(address, "codex", "B");
  saved.saveDraft(address, "second", null);
  const chat = new ComposerState(disk);
  chat.beginInput(address);
  chat.bind(address, "codex", "A");
  assert.equal(chat.draft(address), null);
  assert.equal(chat.otherCount(address), 1);
  chat.saveDraft(address, "新しい文", null);
  chat.bind(address, null, null);
  chat.bind(address, "codex", "B");
  assert.equal(chat.draft(address)?.value, "second");
  const again = new ComposerState(disk);
  again.bind(address, "codex", "A");
  assert.equal(again.draft(address)?.value, "新しい文");
  assert.deepEqual(again.switchDraft(address), { value: "🌻元の文", range: selection });
});

await test("a failed storage migration keeps a recoverable draft on disk", () => {
  const disk = storage();
  const key = "composer.v1.draft.t1";
  disk.setItem(key, JSON.stringify({ value: "do not lose" }));
  const quota = {
    ...disk,
    setItem(name: string, value: string) {
      if (name !== key) throw new Error("quota reached");
      disk.setItem(name, value);
    },
  };
  const state = new ComposerState(quota);
  state.bind("t1", "pi", "known");
  assert.equal(state.draft("t1")?.value, "do not lose");
  state.bind("t1", "pi", "other");
  assert.equal(state.draft("t1"), null);
  const after = new ComposerState(disk);
  after.bind("t1", "pi", "known");
  assert.equal(after.draft("t1")?.value, "do not lose");
});

await test("saving an answer after a reload preserves the ordinary draft's revision", () => {
  const disk = storage();
  const address = "lab/t1";
  new ComposerState(disk).saveDraft(address, "first message", null);
  const dialog = new ComposerState(disk);
  dialog.saveAnswer(address, { key: "q", group: null, page: 1 }, "answer", null);
  const moreRecent = new ComposerState(storage(), dialog.updates);
  moreRecent.saveDraft(address, "next message", null);
  assert.equal(dialog.draft(address)?.value, "next message");
  assert.equal(dialog.answers(address)[0]?.value, "answer");
});

await test("layout and dialog copies hand off a terminal's selection, later edits and a cleared draft", () => {
  const channel = new Map<string, DraftUpdate>();
  const layoutDisk = storage();
  const dialogDisk = storage();
  const layout = new ComposerState(layoutDisk, channel);
  const dialog = new ComposerState(dialogDisk, channel);
  const range = { start: 2, end: 5 };
  layout.saveDraft("t1", "🌱 abc", range);
  layout.saveDraft("lab/t1", "remote", null);
  assert.deepEqual(dialog.draft("t1"), { value: "🌱 abc", range });
  assert.equal(dialog.changed("t1"), false);
  dialog.saveDraft("t1", "🌱 変更", null);
  assert.equal(layout.changed("t1"), true);
  assert.equal(layout.draft("t1")?.value, "🌱 変更");
  assert.equal(layout.changed("t1"), false);
  assert.equal(layout.draft("lab/t1")?.value, "remote");
  layout.saveDraft("t1", "", null);
  const restarted = new Map<string, DraftUpdate>();
  assert.equal(new ComposerState(layoutDisk, restarted).draft("t1"), null);
  assert.equal(new ComposerState(dialogDisk, restarted).draft("t1"), null);
  assert.equal(new ComposerState(dialogDisk).draft("t1"), null);
});

await test("distinct drafts from before cross-view synchronization remain separate", () => {
  const channel = new Map<string, DraftUpdate>();
  const layoutDisk = storage();
  const dialogDisk = storage();
  const key = "composer.v1.draft.t1";
  layoutDisk.setItem(key, JSON.stringify({ value: "layout" }));
  dialogDisk.setItem(key, JSON.stringify({ value: "overlay" }));
  const a = new ComposerState(layoutDisk, channel);
  const b = new ComposerState(dialogDisk, channel);
  assert.equal(a.draft("t1")?.value, "layout");
  assert.equal(b.draft("t1")?.value, "overlay");
  b.saveDraft("t1", "dialog edit", null);
  a.saveDraft("t1", "layout edit", null);
  assert.equal(b.changed("t1"), false);
  assert.equal(new ComposerState(dialogDisk, channel).draft("t1")?.value, "dialog edit");
  assert.equal(new ComposerState(layoutDisk, channel).draft("t1")?.value, "layout edit");
});

await test("mirroring a draft keeps each surface's unsent answer separate", () => {
  const channel = new Map<string, DraftUpdate>();
  const a = new ComposerState(storage(), channel);
  const b = new ComposerState(storage(), channel);
  const scope = { key: "q", group: null, page: 1 };
  a.saveDraft("t1", "first", null);
  assert.equal(b.draft("t1")?.value, "first");
  a.saveAnswer("t1", scope, "private note", null);
  b.saveDraft("t1", "new", null);
  assert.equal(a.draft("t1")?.value, "new");
  assert.equal(a.answers("t1")[0]?.value, "private note");
  assert.deepEqual(b.answers("t1"), []);
});
