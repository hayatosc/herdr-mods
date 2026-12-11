import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);

test("every mod's look.js is the template's", () => {
  const original = readFileSync(new URL("templates/look.js", root), "utf8");
  const mods = readdirSync(new URL("src/mods/", root));
  assert.ok(mods.length > 0);
  for (const name of mods) {
    const copy = new URL(`src/mods/${name}/mods/${name}/look.js`, root);
    assert.ok(existsSync(copy), `${name} has no look.js`);
    assert.equal(readFileSync(copy, "utf8"), original, `${name}/look.js differs from templates/look.js`);
  }
});
