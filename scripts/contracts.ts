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
  // A plain `{}` inherits Object.prototype. Assigning a path named __proto__
  // sets that prototype, and a later lookup of constructor or toString returns
  // the inherited value instead of a missing key.
  const scopes: Map<string, boolean>[] = [new Map()];
  const bind = (name: string, plain: boolean) => scopes.at(-1)?.set(name, plain);
  const plainObject = (name: string) => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const scope = scopes[i];
      if (scope?.has(name)) return scope.get(name) === true;
    }
    return false;
  };
  const markPlain = (name: string) => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const scope = scopes[i];
      if (scope?.has(name)) return scope.set(name, true);
    }
  };
  const bindId = (id: {
    type: string;
    name?: string;
    left?: { type: string; name?: string };
    argument?: { type: string; name?: string };
  }) => {
    if (id.type === "Identifier" && id.name) bind(id.name, false);
    else if (id.type === "AssignmentPattern" && id.left?.type === "Identifier" && id.left.name) bind(id.left.name, false);
    else if (id.type === "RestElement" && id.argument?.type === "Identifier" && id.argument.name) bind(id.argument.name, false);
  };
  const open = (
    params?: { type: string; name?: string; left?: { type: string; name?: string }; argument?: { type: string; name?: string } }[],
  ) => {
    scopes.push(new Map());
    for (const param of params ?? []) bindId(param);
  };
  const dynamicKey = (property: { type: string; expressions?: unknown[] }) =>
    property.type !== "Literal" && !(property.type === "TemplateLiteral" && !property.expressions?.length);
  const flagKeyedObject = (
    object: { type: string; name?: unknown },
    computed: boolean,
    property: { type: string; expressions?: unknown[] },
  ) => {
    if (computed && object.type === "Identifier" && typeof object.name === "string" && plainObject(object.name) && dynamicKey(property))
      issues.push(
        `plain object ${object.name} is keyed by a value: use a Map or Object.create(null) so __proto__ is stored and constructor/toString are not inherited`,
      );
  };
  new Visitor({
    FunctionDeclaration: (node) => open(node.params),
    "FunctionDeclaration:exit": () => scopes.pop(),
    FunctionExpression: (node) => open(node.params),
    "FunctionExpression:exit": () => scopes.pop(),
    ArrowFunctionExpression: (node) => open(node.params),
    "ArrowFunctionExpression:exit": () => scopes.pop(),
    BlockStatement: () => scopes.push(new Map()),
    "BlockStatement:exit": () => scopes.pop(),
    StaticBlock: () => scopes.push(new Map()),
    "StaticBlock:exit": () => scopes.pop(),
    CatchClause: (node) => open(node.param ? [node.param] : []),
    "CatchClause:exit": () => scopes.pop(),
    ForStatement: () => scopes.push(new Map()),
    "ForStatement:exit": () => scopes.pop(),
    ForInStatement: () => scopes.push(new Map()),
    "ForInStatement:exit": () => scopes.pop(),
    ForOfStatement: () => scopes.push(new Map()),
    "ForOfStatement:exit": () => scopes.pop(),
    SwitchStatement: () => scopes.push(new Map()),
    "SwitchStatement:exit": () => scopes.pop(),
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
    VariableDeclarator(node) {
      if (node.id.type !== "Identifier") return;
      bind(node.id.name, node.init?.type === "ObjectExpression" && node.init.properties.length === 0);
    },
    CallExpression({ callee }) {
      const name =
        callee.type === "Identifier" ? callee.name : callee.type === "MemberExpression" && !callee.computed ? callee.property.name : null;
      if (name && ["setTimeout", "setInterval", "require"].includes(name)) issues.push(`unsupported call: ${name}`);
    },
    AssignmentExpression({ left, right }) {
      if (left.type === "MemberExpression" && right.type === "Identifier" && right.name === "cx") issues.push("do not retain cx");
      if (left.type === "Identifier" && right.type === "ObjectExpression" && right.properties.length === 0) markPlain(left.name);
      if (left.type === "MemberExpression") flagKeyedObject(left.object, left.computed, left.property);
    },
    UpdateExpression({ argument }) {
      if (argument.type === "MemberExpression") flagKeyedObject(argument.object, argument.computed, argument.property);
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
