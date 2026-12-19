import type { Target, NativeChat } from "./native-types.ts";
import { register } from "node:module";

const moduleUrl = (source: string) => "data:text/javascript," + encodeURIComponent(source);

export async function loadNativeView(host: string): Promise<new () => NativeChat> {
  if (!/\bappHome\b/.test(host)) host += "\nexport const appHome = () => globalThis.fixture?.appHome ?? '/app';";
  if (!/\bwriteTextFile\b/.test(host)) host += "\nexport const writeTextFile = (...args) => globalThis.fixture.writeTextFile(...args);";
  if (!/\bterminalRows\b/.test(host))
    host += "\nexport const terminalRows = (...args) => globalThis.fixture?.terminalRows?.(...args) ?? null;";
  host += "\nexport const Button = { new: id => { globalThis.testNativeButtons?.add(id); return h_flex().id(id); } };";
  host += "\nexport const Popup = { new: (id, trigger) => div().id(id).child(trigger) };";
  if (!/\bopenOverlay\b/.test(host)) host += '\nexport const openOverlay = spec => globalThis.fixture?.openOverlay?.(spec) ?? "o1";';
  if (!/\breadTextFile\b/.test(host))
    host += "\nexport const readTextFile = async (...args) => globalThis.fixture?.readTextFile?.(...args) ?? null;";
  host +=
    "\nexport const shared = key => globalThis.testSharedState?.get(key) ?? null, setShared = (key, value) => globalThis.testSharedState?.set(key, value);";
  register(
    moduleUrl(`
    import { readFile } from "node:fs/promises";
    export async function load(url, context, next) {
      if (!url.endsWith(".py")) return next(url, context);
      const text = await readFile(new URL(url), "utf8");
      return { format: "module", source: "export default " + JSON.stringify(text), shortCircuit: true };
    }
    export function resolve(name, context, next) {
      if (["gpui-kit", "gpui-base", "herdr"].includes(name)) return { url: ${JSON.stringify(moduleUrl(host))}, shortCircuit: true };
      if (name === "fs/promises") return { url: ${JSON.stringify(
        moduleUrl(`
        export const exists = async file => globalThis.fixture.files.has(file);
        export const unlink = async file => { globalThis.fixture.files.delete(file); };
      `),
      )}, shortCircuit: true };
      return next(name, context);
    }
  `),
  );
  const module: { default: new () => NativeChat } = await import(new URL("../mods/agent-chat/main.ts", import.meta.url).href);
  return module.default;
}

/** Binds `target` to a conversation in `view` and gives it `entry` as its current state. */
export function seed(view: NativeChat, target: string | Target, entry: object | null = null, fields: object = {}) {
  const { conv } = view.store.sync(typeof target === "string" ? { address: target } : target);
  if (entry) conv.entry = entry;
  return Object.assign(conv, fields);
}

/** Replaces the current state of the conversation at `address`, creating one when absent. */
export function setEntry(view: NativeChat, address: string, entry: object | null) {
  const conv = view.store.get(address) ?? view.store.sync({ address }).conv;
  conv.entry = entry;
  return conv;
}
