import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { deflateSync } from "node:zlib";
import { build } from "tsdown";
import { runtime } from "./runtime.ts";

const [, , stage, ...mods] = process.argv;
if (!stage) throw new Error("Missing staging directory");
const target = "es2022";
const keepNames = { class: true, function: false };

// Separate builds keep each mod self-contained, including shared helpers.
for (const dir of mods) {
  const entry: Record<string, string> = {};
  for (const name of ["main", "link"]) {
    for (const ext of ["ts", "js"]) {
      const file = join(dir, `${name}.${ext}`);
      if (!existsSync(file)) continue;
      if (entry[name]) throw new Error(`Duplicate entry: ${file} and ${entry[name]}`);
      entry[name] = file;
    }
  }
  await build({
    config: false,
    entry,
    outDir: join(stage, basename(dir)),
    format: "esm",
    fixedExtension: false,
    platform: "neutral",
    loader: { ".py": "text" },
    plugins: [
      {
        name: "embedded-python",
        load(id) {
          if (!id.endsWith(".py")) return;
          const source = readFileSync(id);
          if (source.length < 8 * 1024) return;
          const packed = deflateSync(Buffer.from(source.toString("utf8"), "utf16le"), { level: 9 }).toString("base64");
          return {
            moduleType: "js",
            code: `import { inflateSync } from "zlib";
                   export default (() => {
                     const bytes = Uint8Array.from(atob("${packed}"), c => c.charCodeAt(0));
                     const units = new Uint16Array(inflateSync(bytes.buffer).buffer);
                     let source = "";
                     for (let i = 0; i < units.length; i += 4096) source += String.fromCharCode(...units.subarray(i, i + 4096));
                     return source;
                   })();`,
          };
        },
      },
    ],
    outputOptions: {
      comments: { jsdoc: false, annotation: false },
      minify: {
        compress: { target, keepNames },
        mangle: { toplevel: true, keepNames },
        codegen: true,
      },
    },
    target,
    dts: false,
    deps: { neverBundle: runtime, onlyImport: [...runtime, "fs"] },
    failOnWarn: true,
    logLevel: "warn",
  });
}
