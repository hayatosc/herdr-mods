import { test } from "node:test";
import assert from "node:assert/strict";
import { contentRows, ago } from "../mods/review/content.ts";
import { MAX_ROWS } from "../mods/review/diff.ts";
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
await test("relative dates handle bad timestamps and minute boundaries", () => {
  const iso = "2025-01-01T00:00:00Z";
  assert.equal(ago("bad"), "");
  assert.equal(ago(iso, Date.parse(iso) + 59999), "just now");
  assert.equal(ago(iso, Date.parse(iso) + 60000), "1m ago");
});
