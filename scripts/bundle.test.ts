import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { deflateSync, inflateSync } from "node:zlib";
import { parseSync, Visitor } from "oxc-parser";
import { runtime } from "./runtime.ts";

function inspectBundle(file: string, code: string) {
  const { program, errors, module } = parseSync(file, code);
  assert.deepEqual(errors, []);
  const imports = module.staticImports.map((item) => item.moduleRequest.value);
  assert.ok(imports.includes("herdr"));
  for (const { entries } of module.staticExports)
    for (const { moduleRequest } of entries) if (moduleRequest) imports.push(moduleRequest.value);
  assert.equal(module.dynamicImports.length, 0, "Herdr mods must be self-contained");
  for (const source of imports) assert.ok(runtime.includes(source), source);
  const strings = new Set<string>();
  new Visitor({
    Literal(node) {
      if (typeof node.value === "string") strings.add(node.value);
    },
    TemplateLiteral(node) {
      const value = node.quasis[0]?.value.cooked;
      if (!node.expressions.length && value != null) strings.add(value);
    },
  }).visit(program);
  return strings;
}

async function checkEmbeddedPython(strings: Set<string>, path: string) {
  const source = await readFile(path, "utf8");
  if (strings.has(source)) return;
  const packed = deflateSync(Buffer.from(source, "utf16le"), { level: 9 }).toString("base64");
  assert.ok(strings.has(packed), `${path} must be embedded in full`);
  assert.equal(inflateSync(Buffer.from(packed, "base64")).toString("utf16le"), source);
}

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
    assert.equal(code.indexOf("\0"), -1, `${name}: Herdr rejects embedded null bytes in JavaScript source`);
    const strings = inspectBundle(`${output}/main.js`, code);
    if (name === "agent-chat" || name === "review") await checkEmbeddedPython(strings, "src/shared/message_delivery.py");
    for (const asset of await readdir(source, { recursive: true })) {
      if (asset.endsWith(".py") && !asset.includes("node_modules")) {
        await checkEmbeddedPython(strings, `${source}/${asset}`);
        await assert.rejects(readFile(`${output}/${asset}`), { code: "ENOENT" });
      }
      if (!/\.(svg|json)$/.test(asset) || /jsconfig|node_modules/.test(asset)) continue;
      assert.deepEqual(await readFile(`${output}/${asset}`), await readFile(`${source}/${asset}`));
    }
  });
}
