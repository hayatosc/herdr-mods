import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect, manifest } from "./contracts.ts";

await test("mod boundaries apply to nested files, reexports and dynamic imports", () => {
  const check = (code: string) => inspect("src/mods/a/mods/a/core/file.ts", code);
  assert.deepEqual(check(`import '../local.ts'; import '../../../../../shared/look.ts'; cx.timer.after(0, fn); // setInterval()`), []);
  assert.deepEqual(check(`import { deflateSync } from "zlib"`), []);
  for (const code of [
    `export * from '../../../../b/mods/b/main.ts'`,
    `import('node:path')`,
    `import 'node:zlib'`,
    `import 'fs'`,
    `globalThis.setInterval(fn)`,
    `setTimeout(fn)`,
    `this.context = cx`,
    `require('path')`,
  ])
    assert.ok(check(code).length, code);
});
await test("a plain object is not keyed by a path", () => {
  const check = (code: string) => inspect("src/mods/a/mods/a/core/file.ts", code);
  const keyed = check(`const stats = {}; for (const path of paths) stats[path] = { add: 1, del: 0, binary: false };`);
  assert.equal(keyed.length, 1);
  assert.match(keyed[0] ?? "", /Map or Object\.create\(null\)/);
  for (const code of [
    `const stats = {}; stats["a.js"] = 1`,
    `const stats = Object.create(null); stats[path] = 1`,
    `const stats = new Map(); stats.set(path, 1)`,
    `const next = { ...state() }; next[key] = 1`,
    `const prev = []; prev[i] = 1`,
    `const stats = {}; function inner(stats) { stats[path] = 1 }`,
  ])
    assert.deepEqual(check(code), [], code);
});
await test("manifest agrees with available entry points", () => {
  assert.equal(manifest({ place: "right", size: 200 }, true, false), null);
  const links = { place: "none", link_handlers: [{ kind: "file" }] };
  assert.equal(manifest(links, false, true), null);
  assert.ok(manifest(links, true, false));
  assert.ok(manifest({ place: "center" }, true, false));
  assert.ok(manifest({ place: "none" }, false, false));
});
