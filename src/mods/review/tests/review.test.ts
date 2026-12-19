import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffPages, parseNumstat } from "../../../shared/git-diff.ts";
import { pathLabel } from "../../../shared/paths.ts";
import {
  snapshotArgs,
  anchorFor,
  diffRows,
  foldStatuses,
  formatReview,
  changeStarts,
  location,
  parseNameStatus,
  rowOfComment,
  splitRows,
  within,
  worktreeChange,
} from "../mods/review/diff.ts";

const DIFF = `diff --git a/a.js b/a.js
index 1..2 100644
--- a/a.js
+++ b/a.js
@@ -1,4 +1,4 @@ top
 one
-two
-three
+TWO
 four
@@ -10,2 +10,3 @@
 ten
+eleven
 twelve
`;

await test("a single-file preview names its row limit and never cuts an emoji in half", () => {
  const patch = "@@ -0,0 +1,85000 @@\n+" + "x".repeat(3998) + "🌿\n" + "+line\n".repeat(84999);
  const rows = diffRows(patch);
  assert.equal(rows.length, 6001);
  assert.ok(rows[1]?.text.endsWith("x…"));
  assert.match(rows.at(-1)?.text ?? "", /truncated at 6000 lines/);
});

await test("diffRows numbers both sides from hunk headers", () => {
  const rows = diffRows(DIFF);
  assert.deepEqual(
    rows.map((r) => [r.kind, r.old, r.new]),
    [
      ["@", 1, 1],
      [" ", 1, 1],
      ["-", 2, undefined],
      ["-", 3, undefined],
      ["+", undefined, 2],
      [" ", 4, 3],
      ["@", 10, 10],
      [" ", 10, 10],
      ["+", undefined, 11],
      [" ", 11, 12],
    ],
  );
  assert.deepEqual(changeStarts(rows), [2, 8]);
  assert.deepEqual(changeStarts(rows.filter((row) => row.kind !== "@")), [1, 6]);
});

await test("splitRows pairs removals with the additions after them", () => {
  const pairs = splitRows(diffRows(DIFF));
  const shape = pairs.map((p) => (p.hunk ? "@" : `${p.left?.kind ?? "_"}${p.right?.kind ?? "_"}`));
  assert.deepEqual(shape, ["@", "  ", "-+", "-_", "  ", "@", "  ", "_+", "  "]);
});

await test("anchorFor prefers the new side and keeps the verbatim lines", () => {
  const rows = diffRows(DIFF);
  assert.deepEqual(anchorFor(rows, 1, 4, "a.js"), {
    file: "a.js",
    side: "new",
    start: 1,
    end: 2,
    lines: " one\n-two\n-three\n+TWO",
  });
  assert.deepEqual(anchorFor(rows, 3, 2, "a.js"), {
    file: "a.js",
    side: "old",
    start: 2,
    end: 3,
    lines: "-two\n-three",
  });
  assert.equal(anchorFor(rows, 0, 0, "a.js"), null);
  assert.deepEqual(anchorFor(rows, 1, 4, "a.js", "old")?.lines, " one\n-two\n-three");
});

await test("comments locate back to their row and format for the agent", () => {
  const rows = diffRows(DIFF);
  const add = anchorFor(rows, 8, 8, "a.js"),
    del = anchorFor(rows, 2, 3, "a.js");
  assert.ok(add && del);
  const added = { ...add, text: "why?\n\n  " };
  const removed = { ...del, text: "keep this" };
  assert.equal(rowOfComment(rows, added), 8);
  assert.equal(rowOfComment(rows, removed), 3);
  assert.equal(location(removed), "a.js:2-3 (removed)");
  assert.equal(
    formatReview("/w", [added, removed], "Fix each comment."),
    "Fix each comment.\n\nWorktree: /w\n\na.js:2-3 (removed)\n-two\n-three\nkeep this\n\na.js:11\n+eleven\nwhy?",
  );
});

await test("review locations keep each path on one line, including the worktree header", () => {
  const removed = { file: "docs/line\nbreak.md", side: "old" as const, start: 4, end: 7, lines: "-a", text: "check" };
  assert.equal(
    formatReview("/tmp/review\t日本語", [removed]),
    'Worktree: "/tmp/review\\t日本語"\n\n"docs/line\\nbreak.md":4-7 (removed)\n-a\ncheck',
  );
  const file = 'a"\u0085b\u2028c\u2029d\u007f.md';
  const label = location({ ...removed, file }).split(":")[0] ?? "";
  assert.doesNotMatch(label, /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u);
  assert.equal(JSON.parse(label), file);
});

await test("labels distinguish literal quoted names, escaped controls and whitespace at component boundaries", () => {
  const files = ["a\nb", '"a\\nb"', "file", "file ", " file", "dir/file", "dir /file", "dir/ file", 'dir/"a\\nb"'];
  assert.equal(new Set(files.map(pathLabel)).size, files.length);
  for (const file of files) {
    const label = pathLabel(file);
    assert.equal(label.startsWith('"') ? JSON.parse(label) : label, file);
    assert.equal(label, label.trim());
    assert.equal(label.startsWith('"'), !["file", "dir/file"].includes(file));
  }
  assert.equal(pathLabel("docs/My file 🌱.md"), "docs/My file 🌱.md");
});

await test("a truncated Git diff continues at the last complete path without repeating it", async () => {
  const paths = ["alpha", "-a\tb\n.md", "日本語のファイル🎏", "last"];
  for (const format of ["--name-only", "--name-status", "--numstat"] as const) {
    const prefix = format === "--name-status" ? "A\0" : format === "--numstat" ? "1\t0\t" : "";
    const records = paths.map((path) => prefix + path + "\0");
    const seen: (string | null)[] = [];
    const chunks: string[] = [];
    await diffPages(
      format,
      async (from) => {
        seen.push(from);
        const i = from ? paths.indexOf(from) : 0;
        return records.slice(i, i + 2).join("") + (i + 2 < records.length ? prefix + "途" : "");
      },
      (chunk) => chunks.push(chunk),
      async () => {},
    );
    assert.deepEqual(seen, [null, paths[1], paths[2]]);
    assert.equal(chunks.join(""), records.join(""));
  }
});

await test("a page ending on a complete record can still be truncated and paths remain unique across pages", async () => {
  const page = ("日".repeat(229) + "\0").repeat(12500) + "cursor\0";
  let count = 0;
  let pauses = 0;
  const consume = (chunk: string) => {
    count += chunk.split("\0").length - 1;
  };
  await diffPages(
    "--name-only",
    async (from) => (from ? "cursor\0extra\0last\0" : page),
    consume,
    async () => {
      pauses++;
    },
  );
  assert.equal(count, 12503);
  assert.ok(pauses > 1);
  for (const missing of ["mistake\0", ""]) {
    await assert.rejects(
      diffPages(
        "--name-only",
        async (from) => (from ? missing : "kept\0cut"),
        consume,
        async () => {},
      ),
      /starting path/,
    );
  }
});

await test("git output parsers", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(parseNumstat("3\t1\ta b.js\0-\t-\timg.png\0"))), {
    "a b.js": { add: 3, del: 1, binary: false },
    "img.png": { add: 0, del: 0, binary: true },
  });
  const reserved = parseNumstat("1\t2\t__proto__\0-\t-\tconstructor\0");
  assert.equal(Object.hasOwn(reserved, "__proto__"), true);
  assert.deepEqual(reserved["__proto__"], { add: 1, del: 2, binary: false });
  assert.deepEqual(reserved.constructor, { add: 0, del: 0, binary: true });
  assert.equal(reserved.toString, undefined);
  assert.equal(reserved.add, undefined);
  assert.deepEqual(parseNameStatus("M\0a.js\0A\0new file.txt\0"), [
    { status: "M", path: "a.js" },
    { status: "A", path: "new file.txt" },
  ]);
});

await test("turn and path helpers", () => {
  assert.equal(foldStatuses(["idle", "done"]), "resting");
  assert.equal(foldStatuses(["blocked", "idle"]), "neither");
  assert.equal(foldStatuses(["blocked", "working"]), "working");
  assert.equal(foldStatuses([]), "resting");
  assert.ok(within("/r/app", "/r/app/src"));
  assert.ok(!within("/r/app", "/r/apple"));
  assert.ok(!within("/r/app", "/R/App/src"));
  assert.ok(!within("/r/app", "/r/app\\src"));
  assert.ok(within("C:/projects/アプリ", "c:\\Projects\\アプリ"));
  assert.ok(within("C:\\Projects\\App\\", "C:/projects/app/src"));
  assert.ok(within("//build/repo/app", "\\\\BUILD\\repo\\App\\src"));
  assert.ok(!within("C:/Projects/app", "C:\\Projects\\apple\\src"));
  assert.ok(!within("C:/Projects/app", "D:\\Projects\\app"));
  assert.ok(within("C:/", "c:\\Projects"));
  assert.ok(!worktreeChange("/r/app", "/r/app/.git/objects/ab"));
  assert.ok(!worktreeChange("C:/Projects/App", "C:\\Projects\\app\\.git\\index.lock"));
  assert.ok(!worktreeChange("C:/Projects/app", ".git\\objects\\ab"));
  assert.ok(worktreeChange("C:/Projects/App", "C:\\Projects\\app\\.github\\FUNDING.yml"));
  assert.ok(worktreeChange("/r/app", "/r/app/.git\\index.lock"));
  assert.ok(worktreeChange("/r/app", "/r/app/src/x.js"));
});

await test("a repository without an initial commit can be reviewed without creating the index", () => {
  const dir = mkdtempSync(join(tmpdir(), "review new repo "));
  try {
    const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    assert.equal(git("init", "-q").status, 0);
    const path = "long & % [テスト] 🔎.md";
    writeFileSync(join(dir, path), "first draft\n");
    const snapshot = git("--no-optional-locks", ...snapshotArgs);
    assert.equal(snapshot.status, 0, snapshot.stderr);
    assert.equal(git("show", snapshot.stdout.trim() + ":" + path).stdout, "first draft\n");
    assert.equal(existsSync(join(dir, ".git/index")), false);
    assert.equal(git("config", "--local", "--get", "alias.herdr-snapshot").status, 1);
    assert.equal(git("add", "--", path).status, 0);
    writeFileSync(join(dir, path), "second draft\n");
    const next = git(...snapshotArgs);
    assert.equal(next.status, 0, next.stderr);
    assert.equal(git("show", next.stdout.trim() + ":" + path).stdout, "second draft\n");
    assert.equal(git("show", ":" + path).stdout, "first draft\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("the snapshot script includes untracked files and leaves the index alone", (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git missing");
  const dir = mkdtempSync(join(tmpdir(), "review-test-"));
  try {
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git("add", "a.txt");
    git("commit", "-qm", "a");
    writeFileSync(join(dir, "a.txt"), "a\nb\n");
    writeFileSync(join(dir, "new.txt"), "new\n");
    writeFileSync(join(dir, ".gitignore"), "*.log\n");
    writeFileSync(join(dir, "x.log"), "ignored\n");
    const before = git("status", "--porcelain").stdout;
    git("config", "core.hooksPath", ".git/hooks");
    writeFileSync(join(dir, ".git/hooks/post-index-change"), "#!/bin/sh\necho hook > .git/ran-hook\n", { mode: 0o755 });
    const snap = git(...snapshotArgs);
    assert.equal(snap.status, 0, snap.stderr);
    assert.equal(existsSync(join(dir, ".git/ran-hook")), false);
    const tree = snap.stdout.trim();
    const names = parseNameStatus(git("diff", "--name-status", "-z", "--no-renames", "HEAD", tree).stdout);
    assert.deepEqual(
      names.map((f) => `${f.status} ${f.path}`),
      ["A .gitignore", "M a.txt", "A new.txt"],
    );
    assert.equal(git("status", "--porcelain").stdout, before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
