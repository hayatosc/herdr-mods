import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changes, worktreeStats } from "../mods/changes-plus/status.ts";
import { worktreeEntries } from "../../../shared/git-status.ts";
import { gitPage, REMOTE_PAGE_BYTES } from "../../../shared/git-page.ts";
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
const pause = async () => {};
await test("remote Git reads fit the hc envelope, keep filenames literal and preserve Git failures", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "changes-page-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, maxBuffer: 8 * 1024 * 1024 });
  git("init", "-q");
  const path = "日本語 ' a $(echo no).txt";
  writeFileSync(join(cwd, path), "hello\n");
  git("add", "--", path);
  const numstat = [...worktreeStats, "--skip-to=" + path, "--"];
  assert.equal(gitPage(numstat, null), numstat);
  assert.equal(git(...gitPage(numstat, "test")).toString(), "1\t0\t" + path + "\0");
  const large = Buffer.alloc(REMOTE_PAGE_BYTES + 3000, 97);
  const id = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd, input: large, encoding: "utf8" }).trim();
  const page = git(...gitPage(["cat-file", "blob", id], "test"));
  assert.equal(page.length, REMOTE_PAGE_BYTES);
  assert.ok(page.equals(large.subarray(0, page.length)));
  assert.ok(page.toString("base64").length + 1024 < 8 * 1024 * 1024);
  const missing = spawnSync("git", gitPage(["rev-parse", "--verify", "HEAD"], "test"), { cwd });
  assert.notEqual(missing.status, 0);
  assert.ok(missing.stderr.length);
});
await test("a tracked path recreated after a staged deletion contributes only once to worktree counts", async () => {
  for (const entries of ["D  README.md\0?? README.md\0", "?? README.md\0D  README.md\0"]) {
    const { rows, untracked, limited } = worktreeEntries(entries, 1);
    assert.equal(untracked, true);
    assert.equal(limited, false);
    assert.deepEqual([...rows], [["README.md", " M"]]);
    assert.deepEqual((await changes(entries, async () => ok("2\t0\tREADME.md\0"), pause)).files, [
      { path: "README.md", status: "M", fresh: false, add: 2, del: 0, binary: false },
    ]);
  }
  const { rows, untracked, limited } = worktreeEntries("D  a\0 M b\0?? a\0", 1);
  assert.deepEqual({ rows: [...rows], untracked, limited }, { rows: [["a", " M"]], untracked: true, limited: true });
});

await test("an incomplete status record cannot add a phantom file or replace an earlier deletion", () => {
  const { rows, limited } = worktreeEntries("D  README\0?? README", 8);
  assert.deepEqual([...rows], [["README", "D "]]);
  assert.equal(limited, true);
  assert.equal(worktreeEntries("?? 途", 8).rows.size, 0);
});

await test("porcelain conflicts take precedence over deletion and addition", async () => {
  const status = ["UD", "AA", "DD", "??", " D", "A ", " M"].map((x, i) => x + " name" + i + "\0").join("");
  const { files } = await changes(status, async () => ok(""), pause);
  assert.deepEqual(
    files.map((f) => f.status),
    ["U", "U", "U", "A", "D", "A", "M"],
  );
  assert.equal(files.filter((f) => f.fresh).length, 1);
});
await test("combined staged and unstaged counts preserve special filenames and binary stats", async () => {
  const {
    files: [text, image],
  } = await changes("AM a\tb\nc\0 M __proto__\0", async () => ok("5\t1\ta\tb\nc\0-\t-\t__proto__\0"), pause);
  assert.ok(text && image);
  assert.deepEqual([text.add, text.del], [5, 1]);
  assert.equal(image.binary, true);
});
await test("Git failures do not produce partial counts", async () =>
  assert.rejects(
    changes("?? file\0", async () => ({ code: 1, stdout: "", stderr: "bad revision" }), pause),
    /bad revision/,
  ));

await test("a staged file shown first can have its numstat beyond the truncated first page", async () => {
  const output = "A  末尾.md\0" + Array.from({ length: 1000 }, (_, i) => "?? file-" + i + "\0").join("");
  const pages = ["1\t0\tfile-0\0" + "3\t1\tfi", "1\t0\tfile-0\0" + "8\t0\tfile-999\0" + "45\t0\t末尾.md\0"];
  const { files, limited } = await changes(
    output,
    async (args) => {
      assert.deepEqual(args, [...worktreeStats, ...(pages.length === 1 ? ["--skip-to=file-0"] : []), "--"]);
      return ok(pages.shift() ?? "");
    },
    pause,
  );
  assert.equal(limited, true);
  assert.equal(files.length, 1000);
  assert.equal(files[0]?.add, 45);
  assert.equal(files[1]?.add, 1);
  assert.equal(
    files.some((f) => f.path === "file-999"),
    false,
  );
});

await test("worktree totals include new text files, keep binary counts empty and leave the staged index untouched before HEAD", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "changes-plus-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  try {
    git("init", "-q");
    writeFileSync(join(cwd, "staged"), "first\n");
    git("add", "staged");
    writeFileSync(join(cwd, "staged"), "first\nsecond\n");
    writeFileSync(join(cwd, "新しい file.txt"), "one\ntwo\nthree");
    writeFileSync(join(cwd, "binary"), "a\0b");
    writeFileSync(join(cwd, ".git/info/exclude"), "ignored\n");
    writeFileSync(join(cwd, "ignored"), "extra\n");
    const index = join(cwd, ".git/index");
    const entries = git("status", "--porcelain", "-z", "--untracked-files=all");
    const before = readFileSync(index);
    git("config", "core.hooksPath", ".git/hooks");
    writeFileSync(join(cwd, ".git/hooks/post-index-change"), "#!/bin/sh\necho hook > .git/ran-hook\n", { mode: 0o755 });
    const { files } = await changes(entries, async (args) => ok(git(...args)), pause);
    assert.equal(git(...worktreeStats, "--skip-to=新しい file.txt", "--"), "3\t0\t新しい file.txt\0");
    assert.equal(existsSync(join(cwd, ".git/ran-hook")), false);
    assert.deepEqual(readFileSync(index), before);
    assert.equal(files.length, 3);
    assert.equal(files.find((f) => f.path === "staged")?.add, 2);
    assert.equal(files.find((f) => f.path === "新しい file.txt")?.add, 3);
    assert.ok(files.find((f) => f.path === "binary")?.binary);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
