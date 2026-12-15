import { test } from "node:test";
import assert from "node:assert/strict";
import { paneFolder } from "../../../shared/pane.ts";
await test("only valid pane folders override the focused location", () => {
  assert.equal(paneFolder({ 1: { cwd: 1 } }, 1), null);
  assert.deepEqual(paneFolder({ 1: { cwd: "dir", on: false } }, "1"), { cwd: "dir", on: null });
  assert.deepEqual(paneFolder({ p: { cwd: "dir", on: "box" } }, "p"), { cwd: "dir", on: "box" });
});
