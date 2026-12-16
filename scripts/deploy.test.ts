import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function fixture(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "herdr test ")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const file of ["scripts/lib.sh", "mise-tasks/status", "mise-tasks/deploy", "mise-tasks/check", "mise-tasks/undeploy"])
    cpSync(file, join(cwd, file));
  const bin = (name: string, body: string) => writeFileSync(join(cwd, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
  bin("mise-tasks/build", "mkdir -p dist/mods/demo; echo built >dist/mods/demo/main.js");
  bin("mise-tasks/typecheck", ":");
  bin("herdr-app", 'echo native "$@"');
  mkdirSync(join(cwd, "src/mods/demo/mods/demo"), { recursive: true });
  writeFileSync(join(cwd, "src/mods/demo/mods/demo/main.js"), "");
  const env: NodeJS.ProcessEnv = { HOME: cwd, PATH: `${cwd}:/usr/bin:/bin` };
  const run = (task: string, ...args: string[]) =>
    execFileSync(`./mise-tasks/${task}`, args, { cwd, env, encoding: "utf8", stdio: "pipe" });
  return { cwd, env, bin, run, mods: join(cwd, ".config/herdr-app/mods") };
}
await test("native and WSL select CLI independently of install mode", (t) => {
  const { cwd, env, bin, run } = fixture(t);
  assert.match(run("status"), /\.config\/herdr-app \(link\)/);
  env.XDG_CONFIG_HOME = join(cwd, "xdg");
  assert.match(run("status"), /xdg\/herdr-app \(link\)/);
  env.HERDR_MODS_MODE = "copy";
  assert.match(run("check"), /native check .*xdg\/herdr-app\/mods\/demo/);
  delete env.HERDR_MODS_MODE;
  env.WSL_DISTRO_NAME = "Ubuntu";
  bin("cmd.exe", "echo profile");
  bin("wslpath", 'case "$1" in -u) echo "$HOME/windows";; -w) echo "win:$2";; esac');
  bin("herdr-app.exe", 'echo windows "$@"');
  assert.match(run("status"), /windows\/.config\/herdr-app \(copy\)/);
  env.HERDR_MODS_MODE = "link";
  env.HERDR_APP_HOME = join(cwd, "custom");
  assert.match(run("check"), /windows check win:.*custom\/mods\/demo/);
});
await test("copy deploy ignores timestamp-only differences but detects edits and deletions", (t) => {
  const { env, bin, run, mods } = fixture(t);
  env.HERDR_MODS_MODE = "copy";
  run("deploy");
  const dest = join(mods, "demo/main.js");
  utimesSync(dest, 1, 1);
  assert.equal(run("deploy"), "");

  // Exercise Apple's openrsync output on runners where rsync omits time-only differences.
  bin("rsync", 'case " $* " in *" --dry-run "*) echo ".f..T.... main.js";; esac\nexec /usr/bin/rsync "$@"');
  assert.equal(run("deploy"), "");
  writeFileSync(dest, "other\n");
  assert.equal(run("deploy"), "updated  demo\n");
  assert.equal(readFileSync(dest, "utf8"), "built\n");
  const obsolete = join(mods, "demo/obsolete.js");
  writeFileSync(obsolete, "");
  assert.equal(run("deploy"), "updated  demo\n");
  assert.ok(!existsSync(obsolete));
});
await test("deploy and undeploy are repeatable and only prune owned installs", (t) => {
  const { cwd, env, run, mods } = fixture(t);
  const dest = join(mods, "demo");
  for (const mode of ["link", "copy", "link"]) {
    env.HERDR_MODS_MODE = mode;
    run("deploy");
    assert.equal(run("deploy"), "");
    assert.equal(lstatSync(dest).isSymbolicLink(), mode === "link");
    assert.equal(readFileSync(join(dest, "main.js"), "utf8"), "built\n");
  }
  symlinkSync(join(cwd, "dist/mods/demo"), join(mods, "old"));
  mkdirSync(join(mods, "foreign"));
  writeFileSync(join(mods, "foreign/.herdr-mods"), "/another/repo");
  run("deploy", "demo");
  assert.ok(existsSync(join(mods, "old")));
  run("deploy");
  assert.ok(!existsSync(join(mods, "old")));
  run("undeploy");
  run("undeploy");
  assert.ok(!existsSync(dest));
  assert.ok(existsSync(join(mods, "foreign")));
  mkdirSync(dest);
  assert.throws(() => run("deploy"), /not ours/);
  writeFileSync(join(dest, ".herdr-mods"), "/another/repo");
  assert.throws(() => run("deploy"), /came from/);
  run("undeploy");
  assert.ok(existsSync(dest));
});
