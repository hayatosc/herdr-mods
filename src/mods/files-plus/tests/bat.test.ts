import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BAT_SH, longestLine, parseAnsi } from "../mods/files-plus/bat.ts";
import { wantsBat } from "../mods/files-plus/languages.ts";

const E = "\x1b[";

await test("parseAnsi maps base16 colors to theme keys and merges runs", () => {
  const out = `${E}35mconst${E}0m${E}37m x ${E}0m${E}37m=${E}0m ${E}38;5;9m1${E}0m;\r\n${E}38;5;8m// c${E}0m\n\n${E}91mbright${E}0m`;
  const { lines, colored } = parseAnsi(out);
  assert.equal(colored, true);
  assert.deepEqual(lines, [
    [
      ["ansi5", "const"],
      [null, " x = "],
      ["ansi6", "1"],
      [null, ";"],
    ],
    [["dim", "// c"]],
    [],
    [["ansi6", "bright"]],
  ]);
});

await test("parseAnsi reports plain output and keeps a trailing empty line out", () => {
  assert.deepEqual(parseAnsi("a\nb\n"), { lines: [[[null, "a"]], [[null, "b"]]], colored: false });
  assert.deepEqual(parseAnsi(`${E}37mx${E}0m`).colored, false);
  assert.deepEqual(parseAnsi(`${E}38;2;1;2;3mx${E}0m`).colored, false);
});

await test("longestLine counts wide glyphs twice", () => {
  assert.equal(
    longestLine([
      [
        [null, "ab"],
        ["ansi1", "漢字"],
      ],
      [],
    ]),
    6,
  );
});

await test("wantsBat picks files Herdr's syntaxes get wrong", () => {
  for (const name of [
    "App.tsx",
    "a.ts",
    "a.js",
    "Counter.vue",
    "A.svelte",
    "index.html",
    "icon.svg",
    "Cargo.toml",
    "Main.kt",
    "Dockerfile",
    ".env.local",
  ]) {
    assert.equal(wantsBat(name), true, name);
  }
  for (const name of ["main.rs", "app.py", "main.go", "README.md", "notes.txt", "LICENSE", "style.css"]) {
    assert.equal(wantsBat(name), false, name);
  }
});

const bat = spawnSync("sh", ["-c", "command -v bat || command -v batcat"], { encoding: "utf8" }).stdout.trim();

await test("BAT_SH colors TSX and Vue with bat", { skip: !bat && "bat is not installed" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "files-plus-bat-"));
  const tsx = join(dir, "Card.tsx"),
    vue = join(dir, "Counter.vue");
  writeFileSync(tsx, '// c\nexport function Card() {\n  return <section className="card">{1}</section>;\n}\n');
  writeFileSync(vue, '<template>\n  <div class="a">{{ n }}</div>\n</template>\n');
  const run = (file: string, bytes: number) =>
    parseAnsi(execFileSync("sh", ["-c", BAT_SH, "bat", file, String(bytes)], { encoding: "utf8" }));

  const card = run(tsx, 1 << 20);
  assert.equal(card.colored, true);
  assert.equal(card.lines.length, 4);
  const runOf = (lines: typeof card.lines, line: number, text: string) => lines[line]?.find(([, value]) => value.trim() === text)?.[0];
  assert.equal(runOf(card.lines, 0, "// c"), "dim");
  assert.equal(runOf(card.lines, 1, "export"), "ansi5");
  assert.equal(runOf(card.lines, 2, "section"), "ansi1");
  assert.equal(runOf(card.lines, 2, "className"), "ansi6");
  assert.equal(runOf(run(vue, 1 << 20).lines, 1, "div"), "ansi1");
  assert.equal(
    run(tsx, 5)
      .lines.map((line) => line.map(([, value]) => value).join(""))
      .join("\n"),
    "// c",
  );
});

await test("BAT_SH exits 127 when bat cannot be found", () => {
  const r = spawnSync("/bin/sh", ["-c", BAT_SH, "bat", "/dev/null", "10"], {
    env: { PATH: "/nonexistent", HOME: "/nonexistent", SHELL: "/bin/false" },
  });
  assert.equal(r.status, 127);
});
