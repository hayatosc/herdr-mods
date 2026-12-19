import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";

registerHooks({
  load(url, context, next) {
    if (!url.endsWith(".py")) return next(url, context);
    return { format: "module", source: "export default " + JSON.stringify(readFileSync(new URL(url), "utf8")), shortCircuit: true };
  },
});
