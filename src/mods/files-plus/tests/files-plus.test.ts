import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LIST_SH,
  PER_FOLDER,
  collectListing,
  entryPath,
  folderMarks,
  parseListing,
  parentOf,
  sortEntries,
} from "../mods/files-plus/listing.ts";
import { iconFor } from "../mods/files-plus/icons.ts";
import { pathKey, under } from "../../../shared/paths.ts";

const MOD = new URL("../mods/files-plus/", import.meta.url).pathname;

await test("Git and terminal paths identify the same Windows files without changing Unix names", () => {
  assert.equal(pathKey(under("C:\\Users\\X\\repo", "A/x")), pathKey("c:/Users/x/repo/A/x"));
  assert.equal(pathKey(under("C:\\", "repo/a")), "c:/repo/a");
  assert.equal(pathKey(under("\\\\SERVER\\share", "a/b")), "//server/share/a/b");
  assert.equal(under("/repo/name\\", "A\\x"), "/repo/name\\/A\\x");
  assert.notEqual(pathKey("/repo/A\\x"), pathKey("/repo/a/x"));
});

function list(root: string, rels: string[], skip = 0) {
  const r = spawnSync("sh", ["-c", LIST_SH, "files", "--skip", String(skip), root, ...rels], { encoding: "utf8" });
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

await test("Git ignores are applied before the display limit, including names that look like pathspecs", async () => {
  const root = mkdtempSync(join(tmpdir(), "files-plus-"));
  try {
    assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
    writeFileSync(join(root, ".gitignore"), "*.log\n");
    writeFileSync(join(root, ":(exclude)x"), "");
    writeFileSync(join(root, "z.log"), "");
    const folder = "冒険 🌴";
    mkdirSync(join(root, folder));
    for (let i = 0; i < PER_FOLDER * 2 + 5; i++) writeFileSync(join(root, folder, "a" + i + ".log"), "");
    for (const name of ["z-last.md", ".env", "x\ny.log"]) writeFileSync(join(root, folder, name), "");
    const calls: [string[], number][] = [];
    const read = async (batch: string[], skip: number) => {
      calls.push([batch, skip]);
      return list(root, batch, skip);
    };
    const all = await collectListing(["", folder], false, read);
    assert.equal(all.folders.get(folder)?.length, PER_FOLDER + 1);
    assert.ok(all.ignored.includes("z.log"));
    assert.equal(calls.length, 1);
    calls.length = 0;
    const visible = await collectListing(["", folder], true, read);
    assert.deepEqual(names(visible, folder), [".env", "z-last.md"]);
    assert.deepEqual(names(visible, "").sort(), [folder + "/", ".gitignore", ":(exclude)x"].sort());
    assert.deepEqual(calls, [
      [["", folder], 0],
      [[folder], PER_FOLDER + 1],
      [[folder], 2 * (PER_FOLDER + 1)],
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("hiding ignored files stops pagination below an already expanded cache", async () => {
  const root = mkdtempSync(join(tmpdir(), "files-plus-"));
  try {
    assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
    writeFileSync(join(root, ".gitignore"), "cache/\n");
    mkdirSync(join(root, "cache", "nested"), { recursive: true });
    mkdirSync(join(root, "cache-src"));
    for (const path of ["cache", "cache/nested"]) {
      for (let i = 0; i <= PER_FOLDER; i++) writeFileSync(join(root, path, "item" + i), "");
    }
    writeFileSync(join(root, "cache-src", "visible"), "");
    const requests: [string[], number][] = [];
    const read = async (batch: string[], skip: number) => {
      requests.push([batch, skip]);
      return list(root, batch, skip);
    };
    const expanded = ["", "cache", "cache/nested", "cache-src"];
    const visible = await collectListing(expanded, true, read);
    assert.deepEqual(names(visible, "").sort(), [".gitignore", "cache-src/"]);
    assert.deepEqual(names(visible, "cache-src"), ["visible"]);
    assert.deepEqual(requests, [[expanded, 0]]);
    assert.equal(visible.folders.has("cache"), false);
    assert.equal(visible.folders.has("cache/nested"), false);
    assert.ok(visible.ignored.includes("cache"));
    requests.length = 0;
    const hidden = new Set(visible.ignored);
    await collectListing(expanded, true, read, undefined, hidden);
    assert.deepEqual(requests, [[["", "cache-src"], 0]]);
    const restored = await collectListing(expanded, false, read);
    assert.equal(restored.folders.get("cache/nested")?.length, PER_FOLDER + 1);
    writeFileSync(join(root, ".gitignore"), "");
    const changed = await collectListing(expanded, true, read, undefined, hidden);
    assert.equal(changed.folders.get("cache/nested")?.length, PER_FOLDER + 1);
    assert.ok(names(changed, "").includes("cache/"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("a long folder prefix travels once and Windows line endings do not create ignored paths", () => {
  const folder = Array.from({ length: 5 }, (_, i) => "depth_" + i + "-長" + "x".repeat(222)).join("/");
  const name = "データ 🌱.txt";
  const input = ["T", "/repo", "D", folder, "d", ".config", "f", name, "./" + name, ""].join("\0");
  const result = parseListing(input + "\r\n", [folder]);
  assert.deepEqual(result.ignored, [entryPath(folder, name)]);
  assert.deepEqual(names(result, folder), [".config/", name]);
  assert.throws(() => parseListing(input.slice(0, -1), [folder]), /Incomplete/);
});

await test("a refresh divides wide trees into bounded batches and stops after a tab switch", async () => {
  const folders = ["", ...Array.from({ length: 51 }, (_, i) => i + "-'" + "a".repeat(i < 25 ? 20 : 1677))];
  const calls: string[][] = [];
  const read = async (batch: string[]) => {
    calls.push(batch);
    return parseListing("T\0/repo\0", batch);
  };
  const tree = await collectListing(folders, true, read);
  assert.deepEqual([...tree.folders.keys()], folders);
  assert.ok(calls.every((batch) => batch.length <= 16 && batch.join(" ").length <= 12000));
  calls.length = 0;
  await collectListing(folders, false, read, () => calls.length === 0);
  assert.equal(calls.length, 1);
});

await test("an ignored first page cannot trap a refresh when a folder disappears or its entries shift", async () => {
  const entries = Array.from({ length: PER_FOLDER + 1 }, (_, i) => ({ name: String(i), dir: false }));
  const first = {
    top: "/repo",
    folders: new Map([
      ["a", entries],
      ["b", entries],
    ]),
    missing: [],
    ignored: ["a/0", "b/0"],
    stamp: "s",
  };
  const result = await collectListing(["a", "b"], true, async (_rels, skip) =>
    skip
      ? {
          top: "/repo",
          folders: new Map([
            [
              "a",
              [
                { name: "1", dir: false },
                { name: "last", dir: true },
              ],
            ],
          ]),
          missing: ["b"],
          ignored: [],
        }
      : first,
  );
  assert.equal(result.stamp, "s");
  assert.equal(result.folders.get("a")?.length, PER_FOLDER + 1);
  assert.equal(result.folders.get("a")?.at(-1)?.name, "last");
  assert.deepEqual(result.missing, ["b"]);
  assert.equal(result.folders.has("b"), false);
});

await test("a polled directory listing reports replacements and deletions of the open preview", () => {
  const root = mkdtempSync(join(tmpdir(), "files-plus-"));
  const file = join(root, "a b.txt");
  const read = () => {
    const r = spawnSync("sh", ["-c", LIST_SH, "files", "--preview", file, root, ""], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return parseListing(r.stdout, [""]);
  };
  try {
    assert.equal(read().stamp, "missing");
    writeFileSync(file, "one");
    const first = read();
    assert.notEqual(first.stamp, "missing");
    assert.deepEqual(names(first, ""), ["a b.txt"]);
    assert.equal(read().stamp, first.stamp);
    writeFileSync(file, "one more");
    assert.notEqual(read().stamp, first.stamp);
    rmSync(file);
    assert.equal(read().stamp, "missing");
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
  assert.equal(icon("__proto__"), "file.svg");
  assert.equal(icon("file.constructor"), "file.svg");
  assert.equal(icon("constructor", { dir: true }), "folder.svg");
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
