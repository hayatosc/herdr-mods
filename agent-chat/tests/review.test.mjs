import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  READ_GIT, STATUS_ARGS, LOG_ARGS, changeLabel, commitParent, diffArgs, parseChanges,
  parsePatch, quoteHunk, recentCommits, revisionDiff, revisionFiles,
} from "../mods/agent-chat/review/review-data.js";

function workingTree(t) {
  const cwd = mkdtempSync(join(tmpdir(), "herdr-review-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function git(args, expected = 0) {
    const options = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "core.hooksPath=" + join(cwd, "empty-hooks")];
    const result = spawnSync("git", [...READ_GIT, ...options, ...args], { cwd, encoding: "utf8" });
    assert.equal(result.status, expected, result.stderr || String(result.error));
    return result.stdout;
  }
  git(["init", "-q", "-b", "main"]);
  return { cwd, git };
}

test("a file with staged and unstaged edits has two distinct Git patches", (t) => {
  const { cwd, git } = workingTree(t);
  const tracked = "[a].txt";
  writeFileSync(join(cwd, tracked), "staged\n");
  git(["add", "--", tracked]);
  writeFileSync(join(cwd, tracked), "changed\n");
  writeFileSync(join(cwd, "a.txt"), "other\n");
  const { files } = parseChanges(git(STATUS_ARGS));
  const file = files.find((entry) => entry.path === tracked);
  assert.deepEqual(file.scopes, ["Working tree", "Staged"]);
  const working = parsePatch(git(diffArgs(file, "Working tree")));
  assert.deepEqual(working.hunks[0].rows.map((r) => [r.line, r.old, r.next]), [
    ["-staged", "1", ""], ["+changed", "", "1"],
  ]);
  const staged = parsePatch(git(diffArgs(file, "Staged")));
  assert.equal(staged.hunks[0].rows[0].line, "+staged");
  const untracked = files.find((entry) => entry.path === "a.txt");
  assert.equal(parsePatch(git(diffArgs(untracked, "Working tree"), 1)).hunks[0].rows[0].line, "+other");
});

test("ignoring whitespace reveals substantive changes outside the full patch preview", t => {
  const { cwd, git } = workingTree(t);
  const text = Array.from({ length: 2000 }, (_, i) => "row " + i);
  const file = join(cwd, "large");
  writeFileSync(file, text.join("\n") + "\n");
  git(["add", "large"]); git(["commit", "-qm", "original"]);
  writeFileSync(file, text.map((line, i) => "  " + (i === 1950 ? "real edit" : line)).join("\n") + "\n");
  const working = parseChanges(git(STATUS_ARGS)).files[0];
  const patch = parsePatch(git(diffArgs(working, "Working tree")));
  assert.ok(patch.limited);
  assert.doesNotMatch(JSON.stringify(patch.hunks), /real edit/);
  const filtered = parsePatch(git(diffArgs(working, "Working tree", true)));
  assert.equal(filtered.limited, false);
  assert.equal(filtered.hunks[0].rows.find(row => row.kind === "+").next, "1951");
  git(["add", "large"]);
  assert.deepEqual(parsePatch(git(diffArgs(parseChanges(git(STATUS_ARGS)).files[0], "Staged", true))), filtered);
  git(["commit", "-qm", "format and edit"]);
  const [commit, parent] = recentCommits(git(LOG_ARGS));
  const revision = { ...commit, parent: parent.sha };
  assert.deepEqual(parsePatch(git(revisionDiff(revision, "patch", "large", true))), filtered);
});

test("an unresolved merge can be reviewed against each available index stage with real line numbers", t => {
  const { cwd, git } = workingTree(t);
  const file = join(cwd, "conflict");
  writeFileSync(file, "base\n"); git(["add", "conflict"]); git(["commit", "-qm", "base"]);
  git(["switch", "-qc", "side"]);
  writeFileSync(file, "theirs\n"); git(["commit", "-qam", "theirs"]);
  git(["switch", "-q", "main"]);
  writeFileSync(file, "ours\n"); git(["commit", "-qam", "ours"]);
  git(["merge", "side"], 1);
  const stages = git(["ls-files", "--unmerged", "-z"]);
  const conflict = parseChanges(git(STATUS_ARGS)).files[0];
  assert.deepEqual(conflict.scopes, ["Against ours", "Against theirs", "Against base"]);
  for (const scope of conflict.scopes) {
    const patch = parsePatch(git(diffArgs(conflict, scope)));
    assert.ok(patch.hunks[0].numbered && patch.added > 0);
    const expected = scope.split(" ")[1];
    const origin = patch.hunks[0].rows.find(row => row.old === "1");
    assert.equal(origin.line.slice(1), expected);
  }
  assert.equal(git(["ls-files", "--unmerged", "-z"]), stages);
  assert.deepEqual(parseChanges("DU conflict\0").files[0].scopes, ["Against theirs", "Against base"]);
});

test("recent commits cover unborn, initial, amended worktree and bare repositories", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "herdr-commits-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function git(where, args, expected = 0) {
    const opts = ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "core.hooksPath=" + join(cwd, "empty-hooks")];
    const result = spawnSync("git", [...READ_GIT, ...opts, ...args], { cwd: where, encoding: "utf8" });
    assert.equal(result.status, expected, result.stderr || String(result.error));
    return result.stdout;
  }
  git(cwd, ["init", "-q"]);
  git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], 1);
  const path = process.platform === "win32" ? "draft [1].md" : "draft\n[1].md";
  writeFileSync(join(cwd, path), "initial\n");
  git(cwd, ["add", "--", path]);
  git(cwd, ["commit", "-qm", "Initial draft"]);
  writeFileSync(join(cwd, path), "reviewed\n");
  git(cwd, ["add", "--", path]);
  git(cwd, ["commit", "-qm", "Review draft"]);
  writeFileSync(join(cwd, path), "new working copy\n");
  const bare = join(cwd, "history.git");
  cpSync(join(cwd, ".git"), bare, { recursive: true });
  git(bare, ["config", "core.bare", "true"]);
  assert.equal(git(bare, ["rev-parse", "--is-bare-repository"]).trim(), "true");
  for (const where of [cwd, bare]) {
    const commits = recentCommits(git(where, LOG_ARGS));
    assert.deepEqual(commits.map(c => c.subject), ["Review draft", "Initial draft"]);
    for (const commit of commits) {
      commit.parent = commitParent(git(where, ["cat-file", "-p", commit.sha]));
      const { files } = revisionFiles(git(where, revisionDiff(commit, "files")), commit);
      assert.deepEqual(files.map(f => f.path), [path]);
      assert.equal(changeLabel(files[0]), commit.parent ? "Modified" : "Added");
      const patch = parsePatch(git(where, diffArgs(files[0], files[0].scopes[0])));
      assert.deepEqual(patch.hunks[0].rows.map(row => row.line), commit.parent ? ["-initial", "+reviewed"] : ["+initial"]);
    }
  }
  const [last, first] = recentCommits(git(bare, LOG_ARGS));
  const tree = git(bare, ["rev-parse", last.sha + "^{tree}"]).trim();
  const merge = { sha: git(bare, ["commit-tree", tree, "-p", first.sha, "-p", last.sha, "-m", "Integrate"]).trim() };
  merge.parent = commitParent(git(bare, ["cat-file", "-p", merge.sha]));
  assert.equal(merge.parent, first.sha);
  assert.equal(revisionFiles(git(bare, revisionDiff(merge, "files")), merge).files[0].path, path);
  // Git's log hides ancestry at a shallow boundary. The commit object still
  // records its parent, so a missing object must not turn the commit into a root diff.
  writeFileSync(join(bare, "shallow"), last.sha + "\n");
  assert.equal(git(bare, ["show", "-s", "--format=%P", last.sha]).trim(), "");
  last.parent = commitParent(git(bare, ["cat-file", "-p", last.sha]));
  assert.equal(last.parent, first.sha);
  rmSync(join(bare, "objects", first.sha.slice(0, 2), first.sha.slice(2)));
  git(bare, revisionDiff(last, "files"), 128);
  assert.equal(revisionFiles("D\0tab\tand\nline\0", { sha: "a".repeat(40) }).files[0].path, "tab\tand\nline");
  const large = revisionFiles("M\0x\0".repeat(1001), { sha: "b".repeat(40) });
  assert.equal(large.files.length, 1000);
  assert.equal(large.limited, true);
});

test("names stay literal and quotes select only one hunk", () => {
  const file = parseChanges(" M x\ny\0").files[0];
  assert.equal(file.path, "x\ny");
  const regexLike = parseChanges("?? :(glob)*\0").files[0];
  assert.deepEqual(diffArgs(regexLike, "Working tree").slice(-3), ["--", "/dev/null", "./:(glob)*"]);
  const patch = parsePatch("@@ -1 +1 @@\n-old\n+new\n@@ -20 +20 @@\n-else\n+\u0060\u0060\u0060\n");
  assert.equal(patch.hunks.length, 2);
  const quote = quoteHunk("notes.md", "Staged", patch.hunks[1]);
  assert.ok(quote.includes("    +\u0060\u0060\u0060"));
  assert.ok(!quote.includes("-old"));
  const singleLine = quoteHunk("notes.md", "Staged", patch.hunks[0], [1, 1]);
  assert.ok(singleLine.includes("staged, new 1"));
  assert.ok(singleLine.includes("    +new"));
  assert.ok(!singleLine.includes("-old"));
  assert.equal(parsePatch("Binary files a/x and b/x differ\n").metadata, "Binary files a/x and b/x differ");
  assert.ok(parsePatch("@@ -0,0 +1 @@\n+" + "x".repeat(5000)).limited);
  const longRow = parsePatch("@@ -0,0 +1 @@\n+" + "x".repeat(400000));
  assert.ok(longRow.limited);
  assert.ok(longRow.hunks[0].rows[0].line.endsWith("…"));
});
