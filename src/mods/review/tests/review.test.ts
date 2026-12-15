import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SNAPSHOT_SH,
  anchorFor,
  diffRows,
  foldStatuses,
  formatReview,
  hunkStarts,
  location,
  parseNameStatus,
  parseNumstat,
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
  assert.deepEqual(hunkStarts(rows), [0, 6]);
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
  assert.ok(!worktreeChange("/r/app", "/r/app/.git/objects/ab"));
  assert.ok(worktreeChange("/r/app", "/r/app/src/x.js"));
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
    const snap = spawnSync("sh", ["-c", SNAPSHOT_SH], { cwd: dir, encoding: "utf8" });
    assert.equal(snap.status, 0, snap.stderr);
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
