import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { iconFor } from "../mods/review/icons.ts";
import { indexColumns, visibleColumns, wrapPoints, type DiffRow } from "../mods/review/diff.ts";
import { languageOf, sliceSpans, tokenize } from "../mods/review/highlight.ts";
import { checksSummary, commitRange, parseGrep, parseLog, parsePr, parseWorktrees, repoOfUrl, templateArgv } from "../mods/review/parse.ts";
import { buildTree, fuzzyScore, matchingPaths, parentsOf, NavigatorTree } from "../mods/review/tree.ts";

await test("the tree groups files, joins single-child chains and sums changes", async () => {
  const entries = [
    { path: "src/lib/a.js", change: { status: "M", add: 2, del: 1 } },
    { path: "src/lib/b.js" },
    { path: "README.md", change: { status: "A", add: 5, del: 0 } },
    { path: "docs/x/y/z.md" },
  ];
  const rows = await buildTree(entries, async () => {});
  const all = rows(() => true);
  assert.deepEqual(
    all.map((r) => [r.depth, r.name]),
    [
      [0, "docs/x/y"],
      [1, "z.md"],
      [0, "src/lib"],
      [1, "a.js"],
      [1, "b.js"],
      [0, "README.md"],
    ],
  );
  const src = all.find((r) => "dir" in r && r.dir === "src/lib");
  assert.ok(src);
  assert.deepEqual([src.add, src.del, src.changed], [2, 1, true]);
  assert.equal(all.find((r) => "dir" in r && r.dir === "docs/x/y")?.changed, false);

  const closed = rows((_dir, changed) => changed);
  assert.deepEqual(
    closed.map((r) => r.key),
    ["docs/x/y/", "src/lib/", "src/lib/a.js", "src/lib/b.js", "README.md"],
  );
  assert.deepEqual(parentsOf("a/b/c.txt"), ["a", "a/b"]);
  assert.deepEqual(parentsOf("top.txt"), []);
});

await test("large trees yield during indexing and reuse visible rows until a folder or a file changes", async () => {
  const nav = new NavigatorTree();
  const paths = Array.from({ length: 8200 }, (_, i) => "src/test-" + i);
  let pauses = 0;
  const pause = async () => {
    pauses++;
  };
  const changes = [{ path: "src/test-41", add: 5, del: 2, status: "M" }];
  await nav.index(paths, changes, pause);
  assert.ok(pauses >= 4);
  const collapsed = nav.rows(false);
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0]?.add, 5);
  await nav.index(paths, changes, pause);
  assert.equal(nav.rows(false), collapsed);
  nav.set("src", true);
  const expanded = nav.rows(false);
  assert.equal(expanded.length, 8201);
  assert.equal(expanded.find((r) => r.path === "src/test-41")?.del, 2);
  await nav.index(paths, [], pause);
  assert.equal(nav.rows(false)[0]?.changed, false);
  assert.equal(nav.rows(false).length, 8201);
});

await test("fuzzyScore prefers basename substrings, then tight subsequences", () => {
  assert.equal(fuzzyScore("", "anything"), 0);
  assert.equal(fuzzyScore("zz", "src/main.js"), -1);
  assert.ok(fuzzyScore("main", "src/main.js") < fuzzyScore("src", "src/main.js"));
  assert.ok(fuzzyScore("smj", "src/main.js") > fuzzyScore("main", "src/main.js"));
  assert.ok(fuzzyScore("mjs", "m.js") < fuzzyScore("mjs", "my/long/path/js"));
});

await test("file search keeps the best matches across batches and quits for a newer query", async () => {
  const paths = Array.from({ length: 50003 }, (_, i) => `build/notes-${i}.txt`);
  paths.push("notes.md");
  assert.deepEqual(await matchingPaths(paths, "notes", async () => true), ["notes.md", ...paths.slice(0, 11)]);
  let calls = 0;
  assert.deepEqual(await matchingPaths(paths, "notes", async () => ++calls < 2), []);
  assert.equal(calls, 2);
  assert.equal(fuzzyScore("🐱🐟", "🐱1🐟"), fuzzyScore("xy", "x1y"));
});

await test("wrapPoints breaks at a column count and counts wide characters twice", () => {
  assert.deepEqual(wrapPoints("abcdefgh", 3), [0, 3, 6]);
  assert.deepEqual(wrapPoints("short", 80), [0]);
  assert.deepEqual(wrapPoints("", 4), [0]);
  assert.deepEqual(wrapPoints("日本語テキスト", 4), [0, 2, 4, 6]);
});

await test("indexed wrapping keeps UTF-16 boundaries and visual widths at each resize and yields to a file switch", async () => {
  const text = "x🌳あ𝔸𠮷文abc🍀".repeat(3800);
  const row: DiffRow = { kind: " ", text, raw: " " + text, new: 1 };
  assert.equal(await indexColumns([row], async () => false), false);
  assert.equal(row.columnOffsets, undefined);
  let calls = 0;
  assert.equal(await indexColumns([row], async () => ++calls > 0), true);
  assert.ok(calls > 1);
  assert.ok(row.columnOffsets);
  for (const width of [2, 3, 16, 47, 169, 204, Infinity])
    assert.deepEqual(wrapPoints(text, width, row.columnOffsets), wrapPoints(text, width));
});

await test("horizontal scrolling includes whole glyphs at both edges of a very long row", async () => {
  const prefix = "a".repeat(20000);
  const text = prefix + "🌳b桜終点";
  const row: DiffRow = { kind: " ", text, raw: text, new: 1 };
  await indexColumns([row], async () => true);
  assert.deepEqual(visibleColumns(row, -32, 3), { skip: 0, text: "aaa" });
  assert.deepEqual(visibleColumns(row, 20001, 20004), { skip: 20000, text: "🌳b桜" });
  assert.deepEqual(visibleColumns(row, 20005, 20100), { skip: 20005, text: "終点" });
  assert.deepEqual(visibleColumns(row, 20100, 20200), { skip: 0, text: "" });
  const ascii: DiffRow = { kind: " ", text: prefix + "end", raw: prefix, new: 1 };
  assert.deepEqual(visibleColumns(ascii, 20000, 20100), { skip: 20000, text: "end" });
});

await test("tokenize finds keywords, strings, comments, numbers, types and calls", () => {
  const kinds = (text: string, lang: string | null) =>
    tokenize(text, lang)
      .filter((s) => s.kind)
      .map((s) => [s.kind, s.text]);
  assert.deepEqual(kinds('const x = foo("a\\"b", 42); // done', "c"), [
    ["keyword", "const"],
    ["call", "foo"],
    ["string", '"a\\"b"'],
    ["number", "42"],
    ["comment", "// done"],
  ]);
  assert.deepEqual(kinds("def run(self): return None  # hi", "py"), [
    ["keyword", "def"],
    ["call", "run"],
    ["keyword", "self"],
    ["keyword", "return"],
    ["keyword", "None"],
    ["comment", "# hi"],
  ]);
  assert.deepEqual(kinds("let m: Map = a /* note */ + v2", "c"), [
    ["keyword", "let"],
    ["type", "Map"],
    ["comment", "/* note */"],
  ]);
  assert.deepEqual(kinds("SELECT id FROM t", "sql"), [
    ["keyword", "SELECT"],
    ["keyword", "FROM"],
  ]);
  for (const text of ['x = "open', "a + b", ""])
    assert.equal(
      tokenize(text, "c")
        .map((s) => s.text)
        .join(""),
      text,
    );
  assert.deepEqual(tokenize("plain", null), [{ text: "plain", kind: null }]);
  assert.equal(languageOf("src/a.ts"), "c");
  assert.equal(languageOf("Dockerfile"), "sh");
  assert.equal(languageOf("Dockerfile.dockerfile"), "sh");
  assert.equal(languageOf("notes.constructor"), null);
  assert.equal(languageOf("src/file.__proto__"), null);
  assert.equal(languageOf("notes.txt"), null);
});

await test("sliceSpans cuts spans to a character range", () => {
  const spans: ReturnType<typeof tokenize> = [
    { text: "abc", kind: "keyword" },
    { text: "de", kind: null },
    { text: "fgh", kind: "string" },
  ];
  assert.deepEqual(sliceSpans(spans, 2, 6), [
    { text: "c", kind: "keyword" },
    { text: "de", kind: null },
    { text: "f", kind: "string" },
  ]);
  assert.deepEqual(sliceSpans(spans, 3, 5), [{ text: "de", kind: null }]);
});

await test("git output parsers", () => {
  assert.deepEqual(parseGrep("dir/new\nfile.md\u000039\u0000 first match \nsrc/x\u00001\u0000second\n", 1), [
    { path: "dir/new\nfile.md", line: 39, text: "first match" },
  ]);
  const log = parseLog("aaa\x1fa1\x1ffix: one\x1fAda\x1f2 days ago\x1e\nbbb\x1fb1\x1fadd\x1fBo\x1f3 days ago\x1e\n");
  assert.deepEqual(log[1], { hash: "bbb", short: "b1", subject: "add", author: "Bo", when: "3 days ago" });
  assert.equal(log.length, 2);

  const worktrees = parseWorktrees(
    "worktree /r\0HEAD 111\0branch refs/heads/main\0\0worktree /side notes\n日本語\0HEAD 222\0detached\0\0worktree /bare\0bare\0\0",
  );
  assert.deepEqual(worktrees, [
    { path: "/r", branch: "main", head: "111", bare: false, detached: false },
    { path: "/side notes\n日本語", branch: null, head: "222", bare: false, detached: true },
  ]);

  assert.deepEqual(parseGrep("a.js\x0012\x00  let x = 1\nb/c.py\x003\x00x\0y\n", 10), [
    { path: "a.js", line: 12, text: "let x = 1" },
    { path: "b/c.py", line: 3, text: "x\0y" },
  ]);
  assert.equal(parseGrep("a\x001\x00x\na\x002\x00y\n", 1).length, 1);
});

await test("commitRange orders the pick newest first", () => {
  const log = [
    { hash: "c", short: "c1" },
    { hash: "b", short: "b1" },
    { hash: "a", short: "a1" },
  ];
  assert.deepEqual(commitRange(log, "a", "c"), { tip: "c", older: "a", count: 3, label: "a1..c1" });
  assert.deepEqual(commitRange(log, "b", "b"), { tip: "b", older: "b", count: 1, label: "b1" });
  assert.equal(commitRange(log, "x", "b"), null);
});

await test("templateArgv splits on quotes and fills placeholders", () => {
  assert.deepEqual(templateArgv('code -g "{file}:{line}"', { file: "/a b/c.js", line: 7 }), ["code", "-g", "/a b/c.js:7"]);
  assert.deepEqual(templateArgv("nvim +{line} '{file}' {other}", { file: "x", line: 1 }), ["nvim", "+1", "x", "{other}"]);
  const file = '/tmp/a "quote"\n日本語/README.md';
  assert.deepEqual(templateArgv('edit --goto="{file}:{line}" "{file}":{line} --label="one two" "" {constructor}', { file, line: 83 }), [
    "edit",
    "--goto=" + file + ":83",
    file + ":83",
    "--label=one two",
    "",
    "{constructor}",
  ]);
});

await test("parsePr builds cards from reviews, comments and threads", () => {
  const view = {
    number: 9,
    title: "T",
    url: "https://github.com/o/r/pull/9",
    body: "b",
    state: "OPEN",
    isDraft: true,
    headRefName: "feat",
    headRefOid: "abc",
    baseRefName: "main",
    mergeable: "CONFLICTING",
    mergeStateStatus: "DIRTY",
    reviewDecision: "CHANGES_REQUESTED",
    isCrossRepository: false,
    author: { login: "me" },
    statusCheckRollup: [
      { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" },
      { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: "" },
      { __typename: "StatusContext", context: "ci/legacy", state: "SUCCESS" },
      { __typename: "CheckRun", name: "skip", status: "COMPLETED", conclusion: "SKIPPED" },
    ],
    reviews: [
      { author: { login: "rev" }, state: "CHANGES_REQUESTED", body: "", submittedAt: "2026-01-02T00:00:00Z" },
      { author: { login: "rev" }, state: "COMMENTED", body: "", submittedAt: "2026-01-03T00:00:00Z" },
    ],
    comments: [{ author: null, body: "hello", createdAt: "2026-01-01T00:00:00Z" }],
  };
  const threads = {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [
              {
                id: "thread-1",
                isResolved: true,
                isOutdated: false,
                path: "a.js",
                line: 5,
                startLine: 3,
                diffSide: "LEFT",
                comments: {
                  nodes: [
                    { author: { login: "rev" }, body: "why?", createdAt: "2026-01-04T00:00:00Z", diffHunk: "@@\n-x" },
                    { author: { login: "me" }, body: "because", createdAt: "2026-01-05T00:00:00Z" },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };
  assert.throws(() => parsePr({ number: "9" }), /Invalid GitHub/);
  assert.deepEqual(parsePr({ number: 9, reviews: [null, 42], comments: {} }, { data: null }).cards, []);
  const pr = parsePr(view, threads);
  assert.deepEqual([pr.state, pr.draft, pr.merge, pr.head, pr.base], ["open", true, "conflicting", "feat", "main"]);
  assert.deepEqual(
    pr.checks.map((c) => c.status),
    ["failure", "running", "success", "skipped"],
  );
  assert.equal(checksSummary(pr.checks), "1 failing · 1 running · 1 passed · 1 skipped");
  assert.deepEqual(
    pr.cards.map((c) => [c.kind, c.author, c.anchor]),
    [
      ["finding", "rev", "a.js:3-5 (removed)"],
      ["review", "rev", "requested changes"],
      ["comment", "ghost", "comment"],
    ],
  );
  const finding = pr.cards[0];
  assert.ok(finding);
  assert.equal(finding.thread, "thread-1");
  assert.deepEqual([finding.resolved, finding.path, finding.line, finding.replies.length], [true, "a.js", 5, 1]);
  assert.deepEqual(repoOfUrl(pr.url), { owner: "o", name: "r" });
  assert.equal(repoOfUrl("nope"), null);
});

await test("fuzzyScore never scores a match below zero", () => {
  assert.ok(fuzzyScore("tree", "src/mods/review/mods/review/tree.js") >= 0);
  assert.ok(fuzzyScore("tree", "a/tree.js") < fuzzyScore("tree", "tree/a.js"));
});

await test("iconFor points at the review mod's own vendored Material icons", () => {
  const mod = fileURLToPath(new URL("../mods/review/", import.meta.url));
  assert.equal(iconFor("main.ts"), "mods/review/material/typescript.svg");
  assert.equal(iconFor("constructor"), "mods/review/material/file.svg");
  assert.equal(iconFor("note.__proto__"), "mods/review/material/file.svg");
  assert.equal(iconFor("__proto__", { dir: true }), "mods/review/material/folder.svg");
  assert.equal(iconFor("src", { dir: true, open: true }), "mods/review/material/folder-src-open.svg");
  for (const [name, options] of [["package.json"], ["x.zzz"], [".github", { dir: true }]] as const) {
    for (const dark of [true, false]) {
      const path = iconFor(name, { ...options, dark });
      assert.ok(existsSync(mod + path.replace("mods/review/", "")), `${path} is vendored`);
    }
  }
});
