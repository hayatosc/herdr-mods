import { register } from "node:module";

const moduleUrl = source => "data:text/javascript," + encodeURIComponent(source);

export async function loadNativeView(host) {
  if (!/\bwatchFolder\b/.test(host)) {
    host += "\nexport const watchFolder = () => { let done; const p = new Promise(r => { done = r; }); p.cancel = () => done([]); return p; };";
  }
  host += "\nexport const Button = { new: id => { globalThis.testNativeButtons?.add(id); return h_flex().id(id); } };";
  host += "\nexport const shared = key => globalThis.testSharedState?.get(key) ?? null, setShared = (key, value) => globalThis.testSharedState?.set(key, value);";
  register(moduleUrl(`
    export function resolve(name, context, next) {
      if (["gpui-kit", "gpui-base", "herdr"].includes(name)) return { url: ${JSON.stringify(moduleUrl(host))}, shortCircuit: true };
      return next(name, context);
    }
  `));
  return (await import("../mods/agent-chat/main.js")).default;
}
