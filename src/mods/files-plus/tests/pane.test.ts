import { test } from "node:test";
import assert from "node:assert/strict";
import { panelLocation, paneFolder } from "../../../shared/pane.ts";
await test("only valid pane folders override the focused location", () => {
  assert.equal(paneFolder({ 1: { cwd: 1 } }, 1), null);
  assert.deepEqual(paneFolder({ 1: { cwd: "dir", on: false } }, "1"), { cwd: "dir", on: null });
  assert.deepEqual(paneFolder({ p: { cwd: "dir", on: "box" } }, "p"), { cwd: "dir", on: "box" });
});

await test("Review waits for a known worktree and other mods retain the space folder", () => {
  const pane = { pane: "p", mod: "review", cwd: null };
  const folders: Record<string, unknown> = {};
  const host = {
    focused: () => ({ pane: "p", cwd: "/old", terminal: null }),
    spaces: () => [{ active: true, id: "space", machine: "box", folder: "/space" }],
    panes: () => [pane],
    shared: () => folders,
  };
  assert.deepEqual(panelLocation(host), { cwd: null, on: null, space: "space", pendingReview: true });
  folders.p = { cwd: "/worktree", on: "second" };
  assert.deepEqual(panelLocation(host), { cwd: "/worktree", on: "second", space: "space" });
  delete folders.p;
  pane.mod = "notes";
  assert.deepEqual(panelLocation({ ...host, focused: () => ({ ...host.focused(), cwd: null }) }), {
    cwd: "/space",
    on: "box",
    space: "space",
  });
  assert.deepEqual(panelLocation({ ...host, focused: () => ({ pane: null, terminal: "third/t1", cwd: "/term" }) }), {
    cwd: "/term",
    on: "third",
    space: "space",
  });
});
