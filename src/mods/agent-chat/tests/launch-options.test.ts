import test from "node:test";
import assert from "node:assert/strict";
import { launchSessionOptions } from "../mods/agent-chat/agents/launch-options.ts";
import { agentOwner, terminalLauncher } from "../../../shared/terminal-owner.ts";

await test("a Windows batch launcher forwards only the actual child's session selectors to history", async () => {
  const launcher = terminalLauncher("pi", 40776, "cmd.exe", ["cmd.exe", "/d", "/c", "C:\\tools\\run.cmd"]);
  assert.ok(launcher);
  const dir = "C:\\Work Files\\検証🍀\\sessions";
  const lines = [
    ['"C:\\Work Files\\pi.exe" --provider test --model qa-pi --session-dir "' + dir + '" -- "--no-session"', ["--session-dir", dir]],
    ['pi.exe --session-dir="' + dir + '\\\\" --no-extensions', ["--session-dir", dir + "\\"]],
    ['pi.exe --session-dir "" --no-session', ["--no-session"]],
    ['pi.exe "use \\"--no-session\\" in the demo"', []],
    ['pi.exe --session-dir C:\\logs\\pi -- "some text" --session other.jsonl', ["--session-dir", "C:\\logs\\pi"]],
  ] satisfies [string, string[]][];
  for (const [command, expected] of lines) {
    const child = await agentOwner(
      async (_, args) => {
        assert.match(args.at(-1) ?? "", /CommandLine/);
        assert.doesNotMatch(args.at(-1) ?? "", /C:\\tools|--session-dir/);
        return { code: 0, stdout: "5552 pi.exe\r\n" + command };
      },
      launcher,
      null,
      true,
    );
    assert.ok(child);
    assert.deepEqual(launchSessionOptions("pi", child.argv).piSessionArgs, expected, command);
  }
  assert.equal(
    await agentOwner(async () => ({ code: 0, stdout: "5552 pi.exe\r\nnot-pi.exe --session-dir other" }), launcher, null, true),
    null,
  );
  await agentOwner(
    async (_, args) => {
      assert.doesNotMatch(args.at(-1) ?? "", /CommandLine/);
      return { code: 0, stdout: "5552 pi.exe\r\n" };
    },
    launcher,
    null,
  );
});

await test("Codex resume is the first subcommand, including after global options", () => {
  for (const args of [
    ["codex", "-c", "model=x"],
    ["codex", "-m", "resume"],
    ["codex", "--profile=resume"],
    ["codex", "exec", "resume"],
    ["codex", "--", "resume"],
    ["codex", "fork", "--last"],
  ])
    assert.equal(launchSessionOptions("codex", args).isResumed, false, args.join(" "));
  for (const args of [
    ["/bin/codex", "resume", "--last"],
    ["node.exe", "/bin/codex.js", "-c", "x=y", "resume", "session-id"],
    ["codex", "--search", "--cd=/work", "resume"],
  ])
    assert.equal(launchSessionOptions("codex", args).isResumed, true, args.join(" "));
});

await test("resume flags belong to the foreground harness and exclude literal prompt arguments", () => {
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

await test("Pi and OpenCode forward only the selectors used to identify their own session", () => {
  assert.deepEqual(
    launchSessionOptions("pi", ["pi", "--model", "-c", "--session-dir=archive", "--session", "a", "-r", "--", "--session-id", "b"]),
    { isResumed: false, piSessionArgs: ["--session-dir", "archive", "--session", "a", "-r"] },
  );
  assert.deepEqual(launchSessionOptions("opencode", ["opencode", "-s", "active", "--", "--session=other"]), {
    isResumed: false,
    openCodeLaunchSession: "active",
  });
  assert.deepEqual(launchSessionOptions("opencode", ["opencode", "--session=active"]), {
    isResumed: false,
    openCodeLaunchSession: "active",
  });
});

await test("only a launch command's exact resume UUID becomes a lookup hint", () => {
  const id = "019ae312-52cc-7000-8000-999999999999";
  for (const [agent, args] of [
    ["codex", ["codex", "resume", "--all", "-m", "model", id, "initial prompt"]],
    ["claude", ["claude", "-r", id]],
    ["claude", ["claude", "--resume=" + id.toUpperCase()]],
    ["antigravity", ["agy", "--conversation", id]],
  ] satisfies [string, string[]][])
    assert.equal(launchSessionOptions(agent, args).launchSessionId, id);
  for (const [agent, args] of [
    ["codex", ["codex", "resume", "--last", id]],
    ["codex", ["codex", "resume", "title", id]],
    ["codex", ["codex", "resume", "--", id]],
    ["claude", ["claude", "-r", id, "--fork-session"]],
    ["claude", ["claude", "-r", "title"]],
    ["antigravity", ["agy", "--conversation", "abbreviated"]],
  ] satisfies [string, string[]][])
    assert.equal(launchSessionOptions(agent, args).launchSessionId, undefined);
});

await test("Copilot scopes legacy profiles and exact session selectors to local launches", () => {
  const id = "00112233-4455-6677-8899-aabbccddeeff";
  assert.deepEqual(launchSessionOptions("copilot", ["copilot", "--config-dir=team", "-r", id.toUpperCase()]), {
    isResumed: true,
    launchSessionId: id,
    copilotConfigDir: "team",
  });
  assert.deepEqual(launchSessionOptions("copilot", ["copilot", "--session-id=" + id]), { isResumed: true, launchSessionId: id });
  assert.deepEqual(launchSessionOptions("copilot", ["copilot", "--connect", id]), { isResumed: false, copilotRemote: true });
  assert.deepEqual(launchSessionOptions("copilot", ["copilot", "-r", "named session"]), { isResumed: true });
  assert.deepEqual(launchSessionOptions("copilot", ["copilot", "-c", "--prompt", "--continue", "--", "-r", id]), { isResumed: false });
});
