import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";

const budgets = { "agent-chat": 560000, "changes-plus": 20000, "files-plus": 110000, review: 155000 };
for (const [name, limit] of Object.entries(budgets)) {
  await test(`${name} ships an independent panel and its assets`, async () => {
    const output = `dist/mods/${name}`;
    const source = `src/mods/${name}/mods/${name}`;
    const files = await readdir(output);
    assert.deepEqual(
      files.filter((file) => file.endsWith(".js")),
      ["main.js"],
    );
    const code = await readFile(`${output}/main.js`, "utf8");
    const bytes = Buffer.byteLength(code);
    console.log(`${name}: ${bytes} / ${limit} bytes`);
    assert.ok(bytes <= limit, `${name}: ${bytes} exceeds ${limit} bytes`);
    assert.match(code, /from "herdr"/);
    assert.doesNotMatch(code, /from "\.\.?\//);
    for (const asset of await readdir(source, { recursive: true })) {
      if (asset.endsWith(".py") && !asset.includes("node_modules")) {
        const python = await readFile(`${source}/${asset}`, "utf8");
        assert.ok(code.includes(JSON.stringify(python)), `${asset} must be embedded verbatim`);
        await assert.rejects(readFile(`${output}/${asset}`), { code: "ENOENT" });
      }
      if (!/\.(svg|json)$/.test(asset) || /jsconfig|node_modules/.test(asset)) continue;
      assert.deepEqual(await readFile(`${output}/${asset}`), await readFile(`${source}/${asset}`));
    }
  });
}
