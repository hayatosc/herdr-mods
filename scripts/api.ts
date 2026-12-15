// Typecheck named host imports in legacy JS without checking all its local inference.
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { parseSync } from "oxc-parser";
const imports = new Set<string>();
for (const file of globSync(["src/mods/*/mods/*/**/*.js", "src/shared/**/*.js"], { exclude: ["**/node_modules/**"] })) {
  const { program } = parseSync(file, readFileSync(file, "utf8"));
  for (const node of program.body) {
    if (node.type !== "ImportDeclaration" || !["herdr", "gpui-kit", "gpui-base"].includes(node.source.value)) continue;
    for (const item of node.specifiers) {
      if (item.type === "ImportSpecifier" && item.imported.type === "Identifier")
        imports.add(`(typeof import(${JSON.stringify(node.source.value)}))[${JSON.stringify(item.imported.name)}]`);
    }
  }
}
writeFileSync(".herdr-types/used.ts", Array.from(imports, (name, i) => `type Host${i} = ${name};`).join("\n"));
