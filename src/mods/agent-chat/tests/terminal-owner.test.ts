import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentOwner, terminalLauncher } from "../../../shared/terminal-owner.ts";

await test("a shell's foreground group must still contain the reported agent, not a second job or editor", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-owner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const proc = (pid: number, name: string, parent: number, children: number[], args: string[], group = "42 77 3216 42") => {
    const root = join(dir, "proc", String(pid));
    const threads = join(root, "task", String(pid));
    mkdirSync(threads, { recursive: true });
    writeFileSync(join(root, "stat"), [pid, "(" + name + ")", "S", parent, group].join(" ") + "\n");
    writeFileSync(join(root, "cmdline"), [...args, ""].join("\0"));
    writeFileSync(join(threads, "children"), children.join(" "));
  };
  const inspect = (app: string, readLaunch = true) => {
    const launcher = terminalLauncher(app, 42, "/bin/bash", ["bash", "--rcfile", "init", "-i"]);
    assert.ok(launcher);
    return agentOwner(
      async (name, args, opts) => {
        assert.equal(name, "awk");
        assert.equal(opts.on, "host");
        const run = spawnSync(
          process.platform === "darwin" ? "gawk" : name,
          args.map((s) => s.replaceAll("/proc/", "proc/")),
          { cwd: dir, encoding: "utf8" },
        );
        if (run.error) throw run.error;
        assert.equal(run.stderr, "");
        return { code: run.status ?? -1, stdout: run.stdout };
      },
      launcher,
      "host",
      readLaunch,
    );
  };
  const shell = (children: number[]) => proc(42, "bash", 15, children, ["bash"]);
  shell([43]);
  const args = ["/opt/pi", "--session-dir", "/日本語 2", "--no-session"];
  proc(43, "pi", 42, [], args);
  assert.deepEqual(await inspect("pi"), { name: "pi", pid: 43, argv: args });
  assert.deepEqual(await inspect("pi", false), { name: "pi", pid: 43, argv: [] });
  assert.equal(await inspect("codex"), null);
  for (const group of ["55 77 3216 42", "42 88 3216 42", "42 77 4321 42", "42 77 3216 55"]) {
    proc(43, "pi", 42, [], args, group);
    assert.equal(await inspect("pi"), null, group);
  }
  proc(43, "pi", 45, [], args);
  assert.equal(await inspect("pi"), null);
  proc(43, "nvim", 42, [], args);
  assert.equal(await inspect("pi"), null);
  proc(43, "claude", 42, [], ["/opt/claude"]);
  assert.equal((await inspect("claude-code"))?.pid, 43);
  shell([43, 44]);
  assert.equal(await inspect("claude-code"), null);
  shell([]);
  assert.equal(await inspect("claude-code"), null);
  shell([43]);
  proc(43, "opencode.exe", 42, [55], ["opencode.exe", "--standalone"]);
  assert.equal((await inspect("opencode"))?.pid, 43);
  proc(43, "MainThread", 42, [], ["/opt/copilot"]);
  symlinkSync("/opt/node", join(dir, "proc/43/exe"));
  assert.equal(await inspect("copilot"), null);
  proc(44, "MainThread", 42, [], ["/opt/copilot"]);
  symlinkSync("/opt/copilot", join(dir, "proc/44/exe"));
  shell([44]);
  assert.equal((await inspect("copilot"))?.pid, 44);
  const grok = ["grok", "--minimal"];
  proc(45, "grok", 44, [], grok);
  proc(44, "MainThread", 42, [45], ["node", "/opt/not-grok"]);
  assert.equal(await inspect("grok"), null);
  proc(44, "MainThread", 42, [45], ["node", "/opt/grok"]);
  assert.deepEqual(await inspect("grok"), { name: "grok", pid: 45, argv: grok });
  proc(44, "MainThread", 42, [45, 46], ["node", "/opt/grok"]);
  assert.equal(await inspect("grok"), null);
  proc(44, "MainThread", 42, [46], ["node", "/opt/grok"]);
  proc(46, "bwrap", 44, [47], ["bwrap"]);
  const native = ["/opt/grok-1.0.112", "--sandbox", "read-only"];
  proc(47, "grok-1.0.112", 46, [], native);
  symlinkSync("/opt/grok-1.0.112", join(dir, "proc/47/exe"));
  assert.deepEqual(await inspect("grok"), { name: "grok", pid: 47, argv: native });
  proc(46, "bwrap", 44, [47, 48], ["bwrap"]);
  assert.equal(await inspect("grok"), null);
  proc(46, "bash", 44, [47], ["bash"]);
  assert.equal(await inspect("grok"), null);
  proc(46, "bwrap", 44, [47], ["bwrap"]);
  proc(47, "grok-1.0.112", 46, [], native, "42 77 3333 42");
  assert.equal(await inspect("grok"), null);
  proc(46, "bwrap", 44, [48], ["bwrap"]);
  proc(48, "grok-1.0.112", 46, [], native);
  symlinkSync("/opt/grok-helper", join(dir, "proc/48/exe"));
  assert.equal(await inspect("grok"), null);
});
