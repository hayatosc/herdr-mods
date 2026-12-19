import { test } from "node:test";
import assert from "node:assert/strict";
import { contentRows, ago, commentExcerpt } from "../mods/review/content.ts";
import { MAX_ROWS, formatReview } from "../mods/review/diff.ts";
await test("full file display retains raw tabs and only numbers real lines", () => {
  const [line, blank] = contentRows("\tx\n\n");
  assert.ok(line && blank);
  assert.equal(line.text, "    x");
  assert.equal(line.raw, " \tx");
  assert.equal(blank.new, 2);
  const rows = contentRows("x\n".repeat(MAX_ROWS + 1));
  assert.equal(rows.length, MAX_ROWS + 1);
  assert.equal(rows.at(-1)?.new, undefined);
});
await test("one long line keeps its tail and tabs align after wide characters", () => {
  const text = "x".repeat(30000) + "終";
  const [long, tabs] = contentRows(text + "\n山\t川\tx\t末尾");
  assert.ok(long?.text === text);
  assert.equal(tabs?.text, "山  川  x   末尾");
  assert.equal(tabs?.raw, " 山\t川\tx\t末尾");
});

await test("a comment card limits both rows and line length without cutting the quoted source in the review", () => {
  const lines = "+" + "a".repeat(158) + "🌿" + "日本語".repeat(88000) + "\n another\n third\n fourth\n fifth";
  const excerpt = commentExcerpt(lines);
  assert.equal(excerpt, "+" + "a".repeat(158) + "…\n another\n third\n fourth\n…");
  assert.equal(commentExcerpt("-a\n+b\n x\n y"), "-a\n+b\n x\n y");
  const review = formatReview("/repo", [{ file: "test.json", side: "new", start: 1, end: 5, lines, text: "Review this line" }]);
  assert.ok(review.includes("日本語".repeat(88000)));
});

await test("relative dates handle bad timestamps and minute boundaries", () => {
  const iso = "2025-01-01T00:00:00Z";
  assert.equal(ago("bad"), "");
  assert.equal(ago(iso, Date.parse(iso) + 59999), "just now");
  assert.equal(ago(iso, Date.parse(iso) + 60000), "1m ago");
});
