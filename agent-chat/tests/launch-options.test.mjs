import test from "node:test";
import assert from "node:assert/strict";
import { launchSessionOptions } from "../mods/agent-chat/launch/launch-options.js";

test("Codex resume is the first subcommand, including after global options", () => {
  for (const args of [
    ["codex", "-c", "model=x"], ["codex", "-m", "resume"], ["codex", "--profile=resume"],
    ["codex", "exec", "resume"], ["codex", "--", "resume"], ["codex", "fork", "--last"],
  ]) assert.equal(launchSessionOptions("codex", args).isResumed, false, args.join(" "));
  for (const args of [
    ["/bin/codex", "resume", "--last"], ["node.exe", "/bin/codex.js", "-c", "x=y", "resume", "session-id"],
    ["codex", "--search", "--cd=/work", "resume"],
  ]) assert.equal(launchSessionOptions("codex", args).isResumed, true, args.join(" "));
});

test("resume flags belong to the foreground harness and exclude literal prompt arguments", () => {
  for (const agent of ["antigravity", "opencode", "claude"]) {
    assert.equal(launchSessionOptions(agent, [agent, "-c"]).isResumed, true);
    assert.equal(launchSessionOptions(agent, [agent, "--", "-c", "--resume"]).isResumed, false);
    assert.equal(launchSessionOptions(agent, [agent, "--model", "--continue"]).isResumed, false);
  }
  assert.equal(launchSessionOptions("claude", ["claude", "--session-id", "new"]).isResumed, false);
  assert.equal(launchSessionOptions("claude", ["claude", "-r"]).isResumed, true);
  assert.equal(launchSessionOptions("antigravity", ["agy", "--conversation=old"]).isResumed, true);
  assert.equal(launchSessionOptions("antigravity", ["agy", "-r", "--", "message"]).isResumed, false);
  assert.equal(launchSessionOptions("opencode", ["opencode", "-r"]).isResumed, false);
});

test("Pi and OpenCode forward only the selectors used to identify their own session", () => {
  assert.deepEqual(launchSessionOptions("pi", ["pi", "--model", "-c", "--session-dir=archive", "--session", "a",
    "-r", "--", "--session-id", "b"]), { isResumed: false, piSessionArgs: ["--session-dir", "archive", "--session", "a", "-r"] });
  assert.deepEqual(launchSessionOptions("opencode", ["opencode", "-s", "active", "--", "--session=other"]),
    { isResumed: false, openCodeLaunchSession: "active" });
  assert.deepEqual(launchSessionOptions("opencode", ["opencode", "--session=active"]),
    { isResumed: false, openCodeLaunchSession: "active" });
});

test("only a launch command's exact resume UUID becomes a lookup hint", () => {
  const id = "019ae312-52cc-7000-8000-999999999999";
  for (const [agent, args] of [
    ["codex", ["codex", "resume", "--all", "-m", "model", id, "initial prompt"]],
    ["claude", ["claude", "-r", id]], ["claude", ["claude", "--resume=" + id.toUpperCase()]],
    ["antigravity", ["agy", "--conversation", id]],
  ]) assert.equal(launchSessionOptions(agent, args).launchSessionId, id);
  for (const [agent, args] of [
    ["codex", ["codex", "resume", "--last", id]], ["codex", ["codex", "resume", "title", id]],
    ["codex", ["codex", "resume", "--", id]], ["claude", ["claude", "-r", id, "--fork-session"]],
    ["claude", ["claude", "-r", "title"]], ["antigravity", ["agy", "--conversation", "abbreviated"]],
  ]) assert.equal(launchSessionOptions(agent, args).launchSessionId, undefined);
});

test("Copilot scopes legacy profiles and exact session selectors to local launches", () => {
  const id = "00112233-4455-6677-8899-aabbccddeeff";
  assert.deepEqual(launchSessionOptions("copilot", ["copilot", "--config-dir=team", "-r", id.toUpperCase()]),
    { isResumed: true, launchSessionId: id, copilotConfigDir: "team" });
  assert.deepEqual(launchSessionOptions("copilot", ["copilot", "--session-id=" + id]),
    { isResumed: true, launchSessionId: id });
  assert.deepEqual(launchSessionOptions("copilot", ["copilot", "--connect", id]), { isResumed: false, copilotRemote: true });
  assert.deepEqual(launchSessionOptions("copilot", ["copilot", "-r", "named session"]), { isResumed: true });
  assert.deepEqual(launchSessionOptions("copilot", ["copilot", "-c", "--prompt", "--continue", "--", "-r", id]), { isResumed: false });
});

test("Pi command discovery forwards only resource switches before the literal prompt", async () => {
  const { piResourceArgs } = await import("../mods/agent-chat/launch/launch-options.js");
  assert.deepEqual(piResourceArgs(["node", "pi.js", "--system-prompt", "-ns", "--api-key", "private-token",
    "-na", "--skill=one.md", "--prompt-template", "two.md", "-e", "three.ts", "--", "--no-extensions"]),
    ["-na", "--skill", "one.md", "--prompt-template", "two.md", "-e", "three.ts"]);
});
