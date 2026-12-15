import test from "node:test";
import assert from "node:assert/strict";
import { countPrompt, createPromptReceipt, promptsForSession, withOptimisticPrompts } from "../mods/agent-chat/chat/prompt-receipts.js";

test("repeated prompts appear once per send and reconcile with wrapped terminal echoes", () => {
  const msg = { role: "user", text: "Please continue" };
  const base = [msg, { ...msg, text: "Please continue with tests" }];
  const first = { id: "s1", text: msg.text, occurrence: countPrompt(base, msg.text) + 1, at: 100 };
  const pending = withOptimisticPrompts(base, [first], 200);
  assert.equal(pending.length, 3);
  const second = { ...first, id: "s2", occurrence: countPrompt(pending, msg.text) + 1 };
  assert.deepEqual(
    withOptimisticPrompts(pending, [first, second], 200)
      .slice(-2)
      .map((row) => row.id),
    ["s1", "s2"],
  );
  const partial = [...base, { ...msg, text: "Please\ncontinue" }];
  assert.deepEqual(
    withOptimisticPrompts(partial, [first, second], 200)
      .slice(-1)
      .map((row) => row.id),
    ["s2"],
  );
  assert.deepEqual(withOptimisticPrompts([...partial, msg], [first, second], 200), [...partial, msg]);
  assert.deepEqual(withOptimisticPrompts(pending, [first], 60000), base);
});

test("loading older copies of a prompt cannot acknowledge a new send; rolling the window forward can", () => {
  const turn = (id, text) => ({ role: "user", id, text });
  const first = turn("u-5", "continue"),
    anchor = turn("u-7", "check tests");
  const entry = { source: "session", sessionId: "A", sessionMessages: [first, anchor], messages: [first, anchor] };
  const receipt = createPromptReceipt(entry, "continue", "sent-1", 100);
  const merge = (rows) => withOptimisticPrompts(rows, [receipt], 200, "session");
  assert.equal(merge([turn("u-1", "continue"), first, anchor]).at(-1).id, "sent-1");
  const confirmed = turn("u-9", "continue");
  assert.deepEqual(merge([anchor, confirmed]), [anchor, confirmed]);
  assert.deepEqual(merge([anchor]), [anchor]);
});

test("a screen echo and the saved log can acknowledge the same send at different times", () => {
  const msg = { role: "user", id: "u-0", text: "continue" };
  const receipt = createPromptReceipt(null, msg.text, "sent-1", 100);
  const merge = (rows, source) => withOptimisticPrompts(rows, [receipt], 200, source);
  assert.deepEqual(merge([msg], "terminal"), [msg]);
  assert.deepEqual(merge([], "terminal"), []);
  assert.equal(merge([], "session").at(-1).id, "sent-1");
  assert.deepEqual(merge([msg], "session"), [msg]);
  assert.deepEqual(merge([], "session"), []);
});

test("the first identified provider session owns unattributed receipts after a send", () => {
  const receipt = createPromptReceipt(null, "continue", "sent-1", 100);
  assert.deepEqual(promptsForSession([receipt], "A"), [receipt]);
  assert.deepEqual(promptsForSession([receipt], "B"), []);
});
