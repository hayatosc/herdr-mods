import { required } from "./required.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkedAttachmentPath,
  completionEnd,
  localAttachmentPath,
  matchingFiles,
  mentionText,
  panelMention,
  parseFileMention,
  projectFiles,
} from "../mods/agent-chat/chat/files.ts";

await test("native and guest paths stay literal, and malformed source and destination paths are rejected", async () => {
  const noProcess = () => assert.fail("an already usable path started a converter");
  for (const [path, wsl] of [
    ["C:\\Users\\My File.png", false],
    ["/project/a b.png", "Ubuntu"],
  ] satisfies [string, boolean | string][]) {
    assert.equal(await localAttachmentPath(path, wsl, noProcess), path);
  }
  for (const path of ["", null, "/evil\nreply", "/out\x1b", "/DEL\x7f", "/C1\u009b"]) {
    assert.throws(() => checkedAttachmentPath(path), /Invalid attachment path/);
    await assert.rejects(localAttachmentPath(path, true, noProcess), /Invalid attachment path/);
  }
  await assert.rejects(
    localAttachmentPath("C:\\unmounted", true, async () => ({ code: 1, stdout: "" })),
    /WSL/,
  );
  await assert.rejects(
    localAttachmentPath("C:\\bad", true, async () => ({ code: 0, stdout: "relative" })),
    /WSL/,
  );
});

await test("a real file picked through the WSL share resolves to the original guest filename and bytes", async (t) => {
  if (!process.env.WSL_DISTRO_NAME || spawnSync("wslpath", ["-w", "/tmp"]).status !== 0) return t.skip("requires WSL");
  const folder = mkdtempSync(join(tmpdir(), "herdr-attach-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "画像 'v2' 1.png");
  const fixture = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  writeFileSync(file, fixture);
  const windowsPath = spawnSync("wslpath", ["-w", file], { encoding: "utf8" }).stdout.trimEnd();
  assert.match(windowsPath, /^\\\\/u);
  const exec = async (program: string, args: string[]) => {
    const { status, stdout } = spawnSync(program, args, { encoding: "utf8" });
    return { code: status ?? 1, stdout };
  };
  const dest = await localAttachmentPath(windowsPath, true, exec);
  assert.equal(dest, file);
  assert.deepEqual(readFileSync(dest), fixture);
});

await test("a quoted or scoped file reference completes the whole token at the caret", () => {
  const source = '追記 @"release not.txt" を確認';
  const cursor = source.indexOf("ot");
  const token = parseFileMention(source, { start: cursor, end: cursor });
  assert.ok(token);
  assert.equal(token.query, "release n");
  assert.equal(source.slice(token.start, token.end), '@"release not.txt"');
  const scoped = "@packages/@team/app";
  assert.equal(required(parseFileMention(scoped, { start: scoped.length, end: scoped.length })).query, "packages/@team/app");
  assert.equal(parseFileMention("a@b.test", { start: 8, end: 8 }), null);
  assert.equal(parseFileMention(source, { start: 0, end: 4 }), null);
});

await test("file completion recognizes adjacent references without treating punctuation inside names as a boundary", () => {
  const atEnd = (s: string) => parseFileMention(s, { start: s.length, end: s.length });
  for (const lead of ["確認、", "追記 @10-edit.md、", "「", "参照（", "📚。"]) {
    const query = "資料/東京，改訂版";
    const token = required(atEnd(lead + "@" + query));
    assert.equal(token.start, lead.length);
    assert.equal(token.query, query);
    assert.equal(required(atEnd(lead + '@"release @test')).query, "release @test");
  }
  for (const ref of ["@12-write.md:2", "@12-write.md:2-8", "@src/a.ts:2:9。", "@terminal-1:12"]) {
    assert.equal(atEnd(ref), null);
  }
  assert.equal(required(atEnd("@C:/docs/2026")).query, "C:/docs/2026");
});

await test("completion replaces the matching suffix in the draft's original UTF-16 coordinates", () => {
  for (const [query, rest, candidate] of [
    ["が確認", "-駅.md", "docs/か\u3099確認-駅.md"],
    ["Café", "-QA.md", "published/Cafe\u0301-QA.md"],
    ["./dir/Caf", "e\u0301.MD", "dir/Café.md"],
    ["qa-", "named-test.ts", "qa-abc/qa-named-test.ts"],
    ["qaEx", "tra.ts", "qaExtra.TS"],
    ["İNDİGO", "-qa.md", "İNDİGO-qa.md"],
    ["archQA", "🐟.md", "notes/archQA🐟.md"],
  ] as const) {
    const prefix = "例🍐 @" + query;
    const end = prefix.length;
    const text = prefix + rest + "、そのまま";
    const token = required(parseFileMention(text, { start: end, end }));
    assert.equal(completionEnd(text, token, candidate), end + rest.length, query);
  }
});

await test("completion never consumes only part of the emoji or combining sequence after the caret", () => {
  const prefix = "該当 🌟 @archQA";
  const end = prefix.length;
  const token = required(parseFileMention(prefix, { start: end, end }));
  for (const [typed, candidate] of [
    ["🌸", "🌱"],
    ["👩‍💻", "👩‍🔧"],
    ["✍🏾", "✍"],
    ["🇯🇵", "🇯🇲"],
    ["か\u3099", "か"],
  ] as const) {
    const text = prefix + typed + ".mdについて";
    assert.equal(completionEnd(text, token, "archQA" + candidate + ".md"), end, typed);
    assert.equal(completionEnd(text, token, "archQA" + typed + ".md"), end + typed.length + 3, typed);
  }
});

await test("code examples keep decorators literal and completion resumes after their closing marker", () => {
  const atEnd = (s: string) => parseFileMention(s, { start: s.length, end: s.length });
  for (const example of ["```python\n@test", "~~~\n@media", "> ```js\n> @test", "````\n```\n@test", "例 `node @test", "``a ` @test"]) {
    assert.equal(atEnd(example), null, example);
  }
  for (const done of ["```python\n@test\n```\n", "~~~js\n@test\n~~~~\n", "例 `node @x` ", "例 \\` "]) {
    assert.equal(required(atEnd(done + "@test")).query, "test");
  }
});

await test("list and quote containers limit the scope of fenced and indented code", () => {
  const atEnd = (s: string) => parseFileMention(s, { start: s.length, end: s.length });
  for (const [open, indent, close] of [
    ["- ```js", "  ", "```"],
    ["1. ~~~ts", "   ", "~~~~"],
    ["> + ```", ">   ", "```"],
    ["- > ```", "  > ", "```"],
    ["- 1. ```", "     ", "```"],
    ["- outer\n  10) inner\n      ```ts", "      ", "```"],
    ["-\t```", "\t", "```"],
  ] as const) {
    const code = open + "\n" + indent + "@decorator";
    assert.equal(atEnd(code), null, open);
    assert.equal(atEnd(code + "\n" + indent + "\n" + indent + "@example"), null, open);
    assert.equal(required(atEnd(code + "\n" + indent + close + "\n\n@test")).query, "test", open);
    assert.equal(required(atEnd(code + "\n\n@test")).query, "test", open);
  }
  for (const example of ["    @decorator", "説明\n\n\t@test", ">     @test", "- 例\n\n      @test"]) {
    assert.equal(atEnd(example), null, example);
  }
  for (const text of ["説明\n    @test", "例\n\n    @code\n@test", "  @test", "- @test"]) {
    assert.equal(required(atEnd(text)).query, "test", text);
  }
});

await test("a Markdown fence respects the initial BOM, line endings and block quote depth", () => {
  const atEnd = (s: string) => parseFileMention(s, { start: s.length, end: s.length });
  for (const separator of ["\n", "\r", "\r\n", "\u2028", "\u2029", "\u0085"]) {
    const snippet = ["\ufeff```js", "> ```", "@test"].join(separator);
    assert.equal(atEnd(snippet), null);
    assert.equal(required(atEnd(snippet + separator + " ```" + separator + "@test")).query, "test");
  }
  assert.equal(atEnd("> ```\n> > ```\n> @test"), null);
  for (const text of ["> ```py\n> @first\n\n@test", ">> ~~~\n> @test", "```inline``` @test"]) {
    assert.equal(required(atEnd(text)).query, "test");
  }
});

await test("filename and path prefixes precede fuzzy file references", () => {
  const paths = ["packages/relay-node.ts", "rln/index.ts", "release-notes.md", "src/rln.ts"];
  assert.deepEqual(
    matchingFiles(paths, "rln").map((x) => x.name),
    ["src/rln.ts", "rln/index.ts", "release-notes.md", "packages/relay-node.ts"],
  );
  assert.equal(required(matchingFiles(["dir/release notes.md"], "./dir/release")[0]).dispatch, '@"dir/release notes.md"');
  const broad = Array.from({ length: 1000 }, (_, i) => `src/file-${i}-component`);
  const limited = matchingFiles([...broad, "file-"], "file-");
  assert.equal(limited.length, 24);
  assert.equal(required(limited[0]).name, "file-");
});

await test("a plain project and a Git worktree both exclude ignored files", async (t) => {
  if (spawnSync("rg", ["--version"]).status !== 0) return t.skip("ripgrep is not installed");
  const cwd = mkdtempSync(join(tmpdir(), "herdr-files-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "release notes.md"), "test\n");
  writeFileSync(join(cwd, ".gitignore"), "cache.log\nnode_modules/\n");
  writeFileSync(join(cwd, "cache.log"), "test\n");
  mkdirSync(join(cwd, "node_modules"));
  writeFileSync(join(cwd, "node_modules", "a.js"), "test\n");
  const exec: Parameters<typeof projectFiles>[0] = async (name, args, options) => {
    assert.equal(options.on, "fixture");
    const ret = spawnSync(name, args, { cwd: options.cwd, encoding: "utf8" });
    return { stdout: ret.stdout, stderr: ret.stderr, code: ret.status ?? 1 };
  };
  assert.deepEqual(await projectFiles(exec, cwd, "fixture"), ["release notes.md"]);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd }).status, 0);
  assert.deepEqual((await projectFiles(exec, cwd, "fixture")).sort(), [".gitignore", "release notes.md"]);
  assert.equal(spawnSync("git", ["add", "release notes.md"], { cwd }).status, 0);
  renameSync(join(cwd, "release notes.md"), join(cwd, "次のリリース.md"));
  assert.deepEqual((await projectFiles(exec, cwd, "fixture")).sort(), [".gitignore", "次のリリース.md"]);
});

await test("a cut filename is read again from its start, with Git status tags kept out of mentions", async () => {
  const result = await projectFiles(
    async () => ({ code: 0, stdout: "H one\0? 二\0H partial" }),
    "/repo",
    "r",
    async (cmd, cwd, on, skip) => {
      assert.deepEqual([cmd[0], cwd, on, skip], ["git", "/repo", "r", 2]);
      return { code: 0, stdout: "H partial path\0R one\0S sparse\0? bad\u009b.txt\0" };
    },
  );
  assert.deepEqual(result, ["二", "partial path"]);
});

await test("an incomplete project listing cannot become a selectable phantom filename", async () => {
  await assert.rejects(
    projectFiles(async () => ({ code: 0, stdout: "? incomplete" }), "/repo", null),
    /incomplete/i,
  );
});

await test("an oversized first remote listing resumes at record zero in the original project", async () => {
  for (const bin of ["git", "rg"]) {
    const commands: string[] = [];
    const paths = await projectFiles(
      async (cmd) => {
        commands.push(cmd);
        if (bin === "rg" && cmd === "git") return { code: 128, stdout: "" };
        throw new Error("hc exec:");
      },
      "/repo/sub",
      "remote",
      async ([cmd], cwd, on, skip) => {
        assert.deepEqual([cmd, cwd, on, skip], [bin, "/repo/sub", "remote", 0]);
        return { code: 0, stdout: (bin === "git" ? "H " : "") + "末尾.ts\0" };
      },
    );
    assert.deepEqual(paths, ["末尾.ts"]);
    assert.deepEqual(commands, bin === "git" ? ["git"] : ["git", "git", "rg"]);
  }
});

await test("a remote file search explains a missing ripgrep and distinguishes an empty folder from a failed read", async () => {
  const exec = async (name: string) => {
    if (name === "git") return { code: 128, stdout: "" };
    throw new Error("hc exec");
  };
  const list = (code: number, stderr = "") => projectFiles(exec, "/plain", "lab", async () => ({ code, stderr, stdout: "" }));
  await assert.rejects(list(127), /ripgrep/);
  await assert.rejects(list(1, "cannot read folder"), /cannot read folder/);
  assert.deepEqual(await list(1), []);
});

await test("composed and decomposed filenames match while insertion keeps the actual filesystem spelling", () => {
  const path = "資料/がぞう.png".normalize("NFD");
  const [match] = matchingFiles([path], "がぞう");
  assert.ok(match);
  assert.equal(match.name, path);
  assert.equal(match.dispatch, "@" + path);
});

await test("Files panel requests become @ references relative to the conversation's folder", () => {
  const now = 1_000_000;
  const target = { address: "t3", cwd: "/home/me/project/", machine: null };
  const request = (path: string, extra = {}) => ({ id: "x", at: now - 100, address: "t3", on: null, path, ...extra });
  assert.equal(panelMention(request("/home/me/project/src/main.ts"), target, now), "@src/main.ts");
  assert.equal(panelMention(request("/home/me/project/docs/a b.md"), target, now), '@"docs/a b.md"');
  assert.equal(panelMention(request("/home/me/project"), target, now), "@.");
  const windows = { ...target, cwd: "C:\\Project\\" };
  assert.equal(panelMention(request("c:/project/日本語/Src.ts"), windows, now), "@日本語/Src.ts");
  assert.equal(panelMention(request("C:\\Project/main.ts"), windows, now), "@main.ts");
  assert.equal(panelMention(request("C:/projects/other.ts"), windows, now), "@C:/projects/other.ts");
  assert.equal(panelMention(request("C:/PROJECT"), windows, now), "@.");
  assert.equal(panelMention(request("/"), { ...target, cwd: "/" }, now), "@.");
  assert.equal(panelMention(request("/home/me/Project/src.ts"), target, now), "@/home/me/Project/src.ts");
  assert.equal(panelMention(request("/home/me/projectile/x"), target, now), "@/home/me/projectile/x");
  assert.equal(panelMention(request("/home/me/project/x", { address: "t4" }), target, now), null);
  assert.equal(panelMention(request("/home/me/project/x", { at: now - 60_000 }), target, now), null);
  assert.equal(panelMention(request("/home/me/project/x", { on: "vps" }), target, now), null);
  assert.equal(panelMention(request("/home/me/project/bad\nname"), target, now), null);
  assert.equal(panelMention(request("/home/me/project/bad\u2028name"), target, now), null);
  assert.equal(panelMention(request("/work\ntree/sub/file"), { ...target, cwd: "/work\ntree" }, now), "@sub/file");
  assert.equal(
    panelMention({ ...request("/srv/app/x"), on: "vps", address: "vps/t3" }, { address: "vps/t3", machine: "vps", cwd: "/srv/app" }, now),
    "@x",
  );
  assert.equal(mentionText('say "hi".md'), '@"say \\"hi\\".md"');
});
