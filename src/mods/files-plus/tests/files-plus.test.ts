import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIST_SH, folderMarks, parseListing, parentOf, sortEntries } from "../mods/files-plus/listing.ts";
import { iconFor } from "../mods/files-plus/icons.ts";

const MOD = new URL("../mods/files-plus/", import.meta.url).pathname;

function list(root: string, rels: string[]) {
  const r = spawnSync("sh", ["-c", LIST_SH, "files", root, ...rels], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return parseListing(r.stdout, rels);
}

function names(listing: ReturnType<typeof list>, rel: string) {
  const entries = listing.folders.get(rel);
  assert.ok(entries);
  return sortEntries(entries).map((e) => (e.dir ? e.name + "/" : e.name));
}

await test("one shell lists every requested folder and asks Git which entries are ignored", () => {
  const root = mkdtempSync(join(tmpdir(), "files-plus-"));
  try {
    assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
    writeFileSync(join(root, ".gitignore"), "node_modules/\n*.log\n");
    mkdirSync(join(root, "node_modules", "x"), { recursive: true });
    mkdirSync(join(root, "src", "empty"), { recursive: true });
    mkdirSync(join(root, "with space"));
    for (const file of ["a.log", "src/main.ts", "src/debug.log", 'with space/it\'s "quoted".md', ".env"])
      writeFileSync(join(root, file), "");

    const listing = list(root, ["", "src", "src/empty", "with space", "gone"]);
    assert.equal(listing.top, spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout.trim());
    assert.deepEqual(names(listing, ""), ["node_modules/", "src/", "with space/", ".env", ".gitignore", "a.log"]);
    assert.deepEqual(names(listing, "src"), ["empty/", "debug.log", "main.ts"]);
    assert.deepEqual(names(listing, "src/empty"), []);
    assert.deepEqual(names(listing, "with space"), [`it's "quoted".md`]);
    assert.deepEqual(listing.missing, ["gone"]);
    assert.equal(listing.folders.has("gone"), false);
    assert.deepEqual(listing.ignored.sort(), ["a.log", "node_modules", "src/debug.log"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("outside a repository there is no top and nothing is ignored; a missing root is reported", () => {
  const root = mkdtempSync(join(tmpdir(), "files-plus-plain-"));
  try {
    writeFileSync(join(root, "notes.txt"), "");
    const listing = list(root, [""]);
    assert.equal(listing.top, null);
    assert.deepEqual(listing.ignored, []);
    assert.deepEqual(names(listing, ""), ["notes.txt"]);
    assert.deepEqual(list(join(root, "nope"), [""]).missing, [""]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("parentOf names the folder a relative path is listed in", () => {
  assert.equal(parentOf("a.txt"), "");
  assert.equal(parentOf("src/lib/a.txt"), "src/lib");
});

await test("file and folder icons follow Material Icon Theme's names, extensions and light variants", () => {
  const icon = (name: string, options?: Parameters<typeof iconFor>[1]) => iconFor(name, options).replace("mods/files-plus/material/", "");
  assert.equal(icon("package.json"), "nodejs.svg");
  assert.equal(icon("Dockerfile"), "docker.svg");
  assert.equal(icon("main.ts"), "typescript.svg");
  assert.equal(icon("app.test.ts"), "test-ts.svg");
  assert.equal(icon("types.d.ts"), "typescript-def.svg");
  assert.equal(icon("script.py"), "python.svg");
  assert.equal(icon(".gitignore"), "git.svg");
  assert.equal(icon("unknown.zzz"), "file.svg");
  assert.equal(icon("src", { dir: true }), "folder-src.svg");
  assert.equal(icon("src", { dir: true, open: true }), "folder-src-open.svg");
  assert.equal(icon("whatever", { dir: true }), "folder.svg");
  for (const [name, options] of [["package.json"], ["main.rs"], [".github", { dir: true, open: true }], ["x.zzz"]] as const) {
    for (const dark of [true, false]) {
      const path = iconFor(name, { ...options, dark });
      assert.ok(existsSync(join(MOD, path.replace("mods/files-plus/", ""))), `${path} is vendored`);
    }
  }
});

await test("folders above a change show it, up to the repository root", () => {
  const marks = {
    "/repo/src/a.js": "A",
    "/repo/src/lib/b.js": "M",
    "/repo/docs/c.md": "D",
    "/repo/docs/d.md": "D",
    "/repo/x/y/z.js": "U",
    "/repo/x/w.js": "A",
    "/repo/top.js": "M",
  };
  const marked = (input: Record<string, string>, top: string) => Object.fromEntries(Object.entries(folderMarks(input, top)));
  assert.deepEqual(marked(marks, "/repo/"), {
    "/repo/src": "M",
    "/repo/src/lib": "M",
    "/repo/docs": "D",
    "/repo/x": "U",
    "/repo/x/y": "U",
  });
  assert.deepEqual(marked({ "/repo/new/one.txt": "A", "/repo/new/two.txt": "A" }, "/repo"), { "/repo/new": "A" });
  const reserved = folderMarks({ "__proto__/a.js": "A", "constructor/b.js": "D" }, "");
  assert.equal(Object.hasOwn(reserved, "__proto__"), true);
  assert.equal(reserved["__proto__"], "A");
  assert.equal(reserved.constructor, "D");
  assert.equal(reserved.toString, undefined);
});
