import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { parseSync, Visitor } from "oxc-parser";

const modules = new Set(["herdr", "gpui-kit", "gpui-base", "fs/promises"]);
export function inspect(file: string, code: string) {
  const { program, errors } = parseSync(file, code);
  const issues = errors.map((e) => e.message);
  const root = resolve(file.match(/^src\/mods\/[^/]+\/mods\/[^/]+/)?.[0] ?? dirname(file));
  function checkImport(name: string) {
    if (modules.has(name)) return;
    if (name.startsWith(".")) {
      const target = resolve(dirname(file), name);
      if ([root, resolve("src/shared")].some((dir) => target.startsWith(dir + sep))) return;
    }
    issues.push(`unsupported mod import: ${name}`);
  }
  new Visitor({
    ImportDeclaration(node) {
      checkImport(node.source.value);
    },
    ExportNamedDeclaration(node) {
      if (node.source) checkImport(node.source.value);
    },
    ExportAllDeclaration(node) {
      checkImport(node.source.value);
    },
    ImportExpression(node) {
      if (node.source.type === "Literal" && typeof node.source.value === "string") checkImport(node.source.value);
      else issues.push("nonliteral dynamic import");
    },
    CallExpression({ callee }) {
      const name =
        callee.type === "Identifier" ? callee.name : callee.type === "MemberExpression" && !callee.computed ? callee.property.name : null;
      if (name && ["setTimeout", "setInterval", "require"].includes(name)) issues.push(`unsupported call: ${name}`);
    },
    AssignmentExpression({ left, right }) {
      if (left.type === "MemberExpression" && right.type === "Identifier" && right.name === "cx") issues.push("do not retain cx");
    },
  }).visit(program);
  return issues;
}
export function manifest(value: unknown, main: boolean, link: boolean) {
  if (
    !value ||
    typeof value !== "object" ||
    !("place" in value) ||
    typeof value.place !== "string" ||
    !["none", "left", "right", "top", "bottom"].includes(value.place)
  )
    return "invalid place";
  if ("focusable" in value && typeof value.focusable !== "boolean") return "invalid focusable";
  if ("size" in value && (typeof value.size !== "number" || value.size <= 0)) return "invalid size";
  if ("link_handlers" in value && (!link || !Array.isArray(value.link_handlers) || !value.link_handlers.length))
    return "invalid link_handlers";
  if (link && !("link_handlers" in value)) return "missing link_handlers";
  if (!main && (!link || value.place !== "none")) return "missing panel";
  return null;
}
if (import.meta.main) {
  for (const file of globSync(["src/mods/*/mods/*/**/*.{js,ts}", "src/shared/**/*.{js,ts}", "templates/*.ts"], {
    exclude: ["**/node_modules/**", "**/*.d.ts"],
  })) {
    for (const issue of inspect(file, readFileSync(file, "utf8"))) {
      console.error(`${file}: ${issue}`);
      process.exitCode = 1;
    }
  }
  for (const dir of globSync("src/mods/*/mods/*")) {
    const has = (entry: string) => ["js", "ts"].some((ext) => existsSync(`${dir}/${entry}.${ext}`));
    const issue = manifest(JSON.parse(readFileSync(`${dir}/mod.json`, "utf8")), has("main"), has("link"));
    if (issue) throw new Error(`${dir}: ${issue}`);
  }
}
