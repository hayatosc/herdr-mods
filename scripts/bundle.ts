import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { build } from "tsdown";

const [, , stage, ...mods] = process.argv;
if (!stage) throw new Error("Missing staging directory");
const runtime = ["herdr", "gpui-kit", "gpui-base", "fs/promises"];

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
    target: "es2022",
    dts: false,
    deps: { neverBundle: runtime, onlyImport: [...runtime, "fs"] },
    failOnWarn: true,
    logLevel: "warn",
  });
}
