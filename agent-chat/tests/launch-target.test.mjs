import assert from "node:assert/strict";
import test from "node:test";
import { launchProject, resumeLaunch } from "../mods/agent-chat/launch/launch-target.js";

const spaces = [
  { id: "here", active: true, folder: "/local", tabs: [{ id: "tab", active: true }] },
  { id: "remote/there", machine: "remote", folder: "/remote", tabs: [{ id: "remote/tab" }] },
];
const panes = [
  { terminal: "t1", tab: "tab", focused: true, cwd: "/local/src" },
  { terminal: "remote/t1", tab: "remote/tab", cwd: "/remote/lib" },
];

test("handoff uses the addressed checkout even while another machine has focus", () => {
  const target = launchProject({ address: "remote/t1" }, spaces, panes);
  assert.deepEqual([target.machine, target.space, target.folder], ["remote", "remote/there", "/remote/lib"]);
  const child = launchProject({ address: "remote/t3", space_id: "remote/there", cwd: "/remote/worktree" }, spaces, panes);
  assert.deepEqual([child.machine, child.space, child.folder], ["remote", "remote/there", "/remote/worktree"]);
  const unplaced = launchProject({ address: "remote/t4", cwd: "/tmp/scratch" }, spaces, panes);
  assert.deepEqual([unplaced.machine, unplaced.space, unplaced.folder], ["remote", undefined, "/tmp/scratch"]);
  const stale = launchProject({ address: "remote/t1", space_id: "here" }, spaces, panes);
  assert.deepEqual([stale.machine, stale.space, stale.folder], ["remote", "remote/there", "/remote/lib"]);
  const childWithRawLabel = launchProject({ address: "remote/t3", space_id: "here", cwd: "/src" }, spaces, panes);
  assert.deepEqual([childWithRawLabel.machine, childWithRawLabel.space], ["remote", undefined]);
  assert.equal(launchProject(null, spaces, panes).folder, "/local/src");
});

test("resume uses the CLI's directory-scoped interactive command", () => {
  for (const [key, run, expected] of [
    ["claude", ["/opt/bin/claude"], ["/opt/bin/claude", "--continue"]],
    ["pi", ["C:\\cli\\pi.cmd"], ["C:\\cli\\pi.cmd", "--continue"]],
    ["grok", ["grok"], ["grok", "--continue"]],
    ["opencode", ["/opt/bin/opencode"], ["/opt/bin/opencode", "--continue"]],
    ["antigravity", ["C:\\cli\\agy.exe"], ["C:\\cli\\agy.exe", "--continue"]],
    ["agy", ["agy"], ["agy", "--continue"]],
    ["codex", ["codex", "--no-daemon"], ["codex", "--no-daemon", "resume", "--last"]],
  ]) {
    assert.deepEqual(resumeLaunch({ key, run }, "/repo"), expected);
    assert.equal(resumeLaunch({ key, run }, ""), null);
  }
  for (const [key, run] of [
    ["copilot", ["copilot"]], ["custom", ["pi"]], ["antigravity", ["custom"]],
    ["opencode", ["opencode", "attach", "http://localhost"]], ["antigravity", ["agy", "--print"]],
    ["pi", ["env", "pi"]], ["codex", ["codex", "exec"]], ["claude", ["claude", "--print"]],
  ]) assert.equal(resumeLaunch({ key, run }, "/repo"), null);
});
