import { required } from "./required.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkedAttachmentPath,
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
  assert.equal(panelMention(request("/home/me/projectile/x"), target, now), "@/home/me/projectile/x");
  assert.equal(panelMention(request("/home/me/project/x", { address: "t4" }), target, now), null);
  assert.equal(panelMention(request("/home/me/project/x", { at: now - 60_000 }), target, now), null);
  assert.equal(panelMention(request("/home/me/project/x", { on: "vps" }), target, now), null);
  assert.equal(panelMention(request("/home/me/project/bad\nname"), target, now), null);
  assert.equal(
    panelMention({ ...request("/srv/app/x"), on: "vps", address: "vps/t3" }, { address: "vps/t3", machine: "vps", cwd: "/srv/app" }, now),
    "@x",
  );
  assert.equal(mentionText('say "hi".md'), '@"say \\"hi\\".md"');
});
