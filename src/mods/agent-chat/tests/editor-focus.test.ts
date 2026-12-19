import assert from "node:assert/strict";
import { test } from "node:test";
import { DialogFocus, EditorFocus } from "../../../shared/editor-focus.ts";

await test("a dialog returns the keyboard to the same copy and conversation after blur", () => {
  const chat = new EditorFocus(),
    dialog = new EditorFocus(),
    other = new EditorFocus();
  chat.focus("agent-chat", "t1", "composer");
  dialog.openDialog();
  chat.blur("composer");
  dialog.focus("agent-chat", "t1", "composer");
  const command = dialog.close();
  assert.ok(command && command.startsWith("agent-chat."));
  const name = command.slice("agent-chat.".length);
  assert.equal(other.accepts("agent-chat", name, "t1"), false);
  assert.equal(chat.accepts("agent-chat", name, "t2"), false);
  assert.equal(chat.accepts("agent-chat", name, "t1"), true);
  assert.equal(dialog.close(), undefined);
  chat.close();
});

await test("closing a dialog leaves a newer focus owner alone and preserves the commit field independently", () => {
  const chat = new EditorFocus(),
    changes = new EditorFocus(),
    dialog = new DialogFocus();
  chat.focus("agent-chat", "t1", "answer");
  dialog.openDialog();
  changes.focus("changes-plus", "/project", "message");
  chat.blur("answer");
  assert.equal(dialog.close(), null);
  dialog.openDialog();
  changes.blur("message");
  const command = dialog.close();
  assert.ok(command && command.startsWith("changes-plus."));
  const name = command.slice("changes-plus.".length);
  assert.equal(changes.accepts("changes-plus", name, "/other"), false);
  assert.equal(changes.accepts("changes-plus", name, "/project"), true);
  changes.close();
  chat.close();
});
