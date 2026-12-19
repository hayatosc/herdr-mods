import { required } from "./required.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { recentOutput, terminalView, userMarkdown, visibleMessageAt } from "../mods/agent-chat/chat/transcript-state.ts";

await test("a multiline user prompt keeps visible line breaks, code indentation and UTF-16 search offsets", () => {
  const text = ["文字😀", "second line", "", "> ~~~sh", "> echo hi", "> ~~~", "", "needle"].join("\n");
  const start = text.indexOf("needle");
  const result = userMarkdown(text, { start, end: start + 6 });
  assert.equal(result.text, text.replace("文字😀\n", "文字😀  \n"));
  assert.equal(result.text.slice(required(result.range).start, required(result.range).end), "needle");
});

await test("list fences keep literal code and end before the next paragraph's search match", () => {
  const code = "- ```js\n  @decorator\n  class X {}\n  ```";
  const text = code + "\n\n次の段落\n確認🌿";
  const result = userMarkdown(text, { start: text.indexOf("確認"), end: text.length });
  assert.equal(result.text, code + "\n\n次の段落  \n確認🌿");
  assert.equal(result.text.slice(required(result.range).start, required(result.range).end), "確認🌿");
});

const tail = [{ id: "reply", role: "assistant", text: "A partial response" }];
const user = { id: "request", role: "user", text: "Question" };
const noSession = { ok: false, noSession: true };

await test("a running turn without a matching log waits for history instead of publishing a partial reply", () => {
  for (const [status, turn] of [
    ["working", 0],
    ["blocked", 0],
    ["done", 0],
    ["idle", 2],
  ] satisfies [string, number][]) {
    assert.deepEqual(terminalView(tail, status, noSession, [], turn), {
      messages: [],
      pendingHistory: true,
    });
  }
  assert.deepEqual(terminalView([], "working", noSession, [], 1), { messages: [], pendingHistory: true });
  assert.deepEqual(terminalView(tail, "idle", noSession, [], 0), { messages: [], pendingHistory: false });
});

await test("a paired request or local send receipt lets a terminal response appear while waiting for a log", () => {
  const paired = [user, ...tail];
  assert.deepEqual(terminalView(paired, "working", noSession, [], 1), {
    messages: paired,
    pendingHistory: false,
  });
  assert.deepEqual(terminalView(tail, "working", noSession, [{ text: "Question" }], 1), {
    messages: tail,
    pendingHistory: false,
  });
  for (const lookup of [null, { ok: false, error: "remote unavailable" }]) {
    assert.deepEqual(terminalView(tail, "working", lookup, [], 1), { messages: tail, pendingHistory: false });
  }
});

await test("a zoomed viewport anchors the visible message across a history prepend", () => {
  const rows = ["a", "b", "c"].map((id) => ({ id }));
  const heights = new Map([
    ["a", 80],
    ["b", 180],
    ["c", 200],
    ["older", 340],
  ]);
  // 12 inset + 80/2 logical units + 18 spacing = the start of b.
  assert.equal(visibleMessageAt(rows, heights, 69, 2, 12), "a");
  assert.equal(visibleMessageAt(rows, heights, 70, 2, 12), "b");
  assert.equal(visibleMessageAt([{ id: "older" }, ...rows], heights, 70 + 340 / 2 + 18, 2, 12), "b");
  assert.equal(visibleMessageAt(rows, heights, 179, 2, 12), "c");
  assert.equal(visibleMessageAt(rows, heights, 10000, 2, 12), "c");
});

await test("a missing height uses the first unmeasured row as the viewport anchor", () => {
  const rows = ["a", "b", "c"].map((id) => ({ id }));
  assert.equal(
    visibleMessageAt(
      rows,
      new Map([
        ["a", 60],
        ["c", 300],
      ]),
      500,
    ),
    "b",
  );
  assert.equal(visibleMessageAt([], new Map(), 0), null);
});

await test("recent terminal output retains twenty lines and truncates before a split Unicode character", () => {
  const lines = Array.from({ length: 23 }, (_, i) => `line ${i}`);
  lines[22] = "x".repeat(418) + "🧭" + "y".repeat(42);
  const recent = recentOutput(lines.join("\n") + "\n").split("\n");
  assert.equal(recent.length, 20);
  assert.equal(recent[0], "line 3");
  assert.equal(recent.at(-1), "x".repeat(418) + "…");
  assert.equal(recentOutput(null), "");
});
