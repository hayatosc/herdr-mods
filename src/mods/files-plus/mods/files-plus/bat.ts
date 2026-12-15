// Highlighting by bat (https://github.com/sharkdp/bat), whose syntect build
// adds the syntaxes Herdr's lacks (TypeScript, TSX, Vue, Svelte, TOML, ...).
// Its `base16` theme writes the 16 terminal colors, so the output follows the
// panel's theme.

export const BAT_ARGS = ["--color=always", "--theme=base16", "--style=plain", "--paging=never", "--wrap=never", "--tabs=4"];

// `$1` the file, `$2` the bytes to read. Exits 127 without bat. Herdr runs
// this without the person's shell setup, so look where installers put bat
// before asking a login shell.
export const BAT_SH = `found=
for b in bat batcat "$HOME/.local/share/mise/shims/bat" "$HOME/.cargo/bin/bat" "$HOME/.nix-profile/bin/bat" /opt/homebrew/bin/bat /usr/local/bin/bat; do
  if command -v "$b" >/dev/null 2>&1; then found=$b; break; fi
done
[ -n "$found" ] || found=$("\${SHELL:-sh}" -lc 'command -v bat || command -v batcat' 2>/dev/null | tail -n 1)
[ -n "$found" ] || exit 127
head -c "$2" -- "$1" | "$found" ${BAT_ARGS.join(" ")} --file-name "$1" -`;

// base16 meanings: 8 comments, 9 numbers and attributes, 10-13 and 15 are
// shades of the background and foreground, 14 embedded code.
type Color = `ansi${1 | 2 | 3 | 4 | 5 | 6}` | "dim" | "muted" | null;
type Run = [Color, string];
const EXTENDED: Record<number, Color> = {
  1: "ansi1",
  2: "ansi2",
  3: "ansi3",
  4: "ansi4",
  5: "ansi5",
  6: "ansi6",
  8: "dim",
  9: "ansi6",
  10: "dim",
  11: "dim",
  12: "muted",
  13: null,
  14: "ansi1",
  15: null,
};
const color = (n: number): Color => EXTENDED[n] ?? null;

/**
 * Splits bat's output into lines of `[color, text]` runs, where color is a
 * theme() key ("ansi1".."ansi6", "dim", "muted") or null for the foreground.
 * `colored` says whether bat knew the language (it writes plain text if not).
 */
export function parseAnsi(output: string) {
  let line: Run[] = [];
  const lines = [line];
  let current: Color = null,
    colored = false;
  const push = (text: string) => {
    const tail = line.at(-1);
    if (tail && tail[0] === current) tail[1] += text;
    else line.push([current, text]);
  };
  const re = /\x1b\[([\d;]*)m/g;
  let at = 0;
  const text = (chunk: string) =>
    chunk
      .replace(/\r/g, "")
      .split("\n")
      .forEach((part, i) => {
        if (i > 0) {
          line = [];
          lines.push(line);
        }
        if (part) push(part);
      });
  for (let m; (m = re.exec(output));) {
    text(output.slice(at, m.index));
    at = re.lastIndex;
    const codes = (m[1] ?? "").split(";").map(Number);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i] ?? 0;
      if (c === 0 || c === 39) current = null;
      else if (c >= 30 && c <= 37) current = color(c - 30);
      else if (c >= 90 && c <= 97) current = color(c - 82);
      else if (c === 38 && codes[i + 1] === 5) {
        current = color(codes[i + 2] ?? 0);
        i += 2;
      } else if (c === 38 && codes[i + 1] === 2) i += 4;
      if (current) colored = true;
    }
  }
  text(output.slice(at));
  if (lines.length > 1 && !line.length) lines.pop();
  return { lines, colored };
}

const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}ᄀ-ᅟ⺀-꓏가-힣︐-︙︰-﹯！-｠￠-￦]/gu;

/** The widest line in monospace columns, counting wide glyphs as two. */
export function longestLine(lines: Run[][]): number {
  let longest = 0;
  for (const line of lines) {
    let columns = 0;
    for (const [, text] of line) {
      columns += text.length;
      for (const glyph of text.match(wideGlyph) ?? []) if (glyph.length === 1) columns++;
    }
    if (columns > longest) longest = columns;
  }
  return longest;
}
