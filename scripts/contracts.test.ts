import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect, manifest } from "./contracts.ts";

await test("mod boundaries apply to nested files, reexports and dynamic imports", () => {
  const check = (code: string) => inspect("src/mods/a/mods/a/core/file.ts", code);
  assert.deepEqual(check(`import '../local.ts'; import '../../../../../shared/look.ts'; cx.timer.after(0, fn); // setInterval()`), []);
  for (const code of [
    `export * from '../../../../b/mods/b/main.ts'`,
    `import('node:path')`,
    `import 'fs'`,
    `globalThis.setInterval(fn)`,
    `setTimeout(fn)`,
    `this.context = cx`,
    `require('path')`,
  ])
    assert.ok(check(code).length, code);
});
await test("manifest agrees with available entry points", () => {
  assert.equal(manifest({ place: "right", size: 200 }, true, false), null);
  const links = { place: "none", link_handlers: [{ kind: "file" }] };
  assert.equal(manifest(links, false, true), null);
  assert.ok(manifest(links, true, false));
  assert.ok(manifest({ place: "center" }, true, false));
  assert.ok(manifest({ place: "none" }, false, false));
});
