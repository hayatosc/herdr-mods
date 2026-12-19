export const GROK_PASTE = "Grok on Windows drops tabs and some Unicode characters. Copy the text and paste with Ctrl+V in the terminal.";

export function grokWindowsText(value: string) {
  // Grok reads Windows console key events. A bare LF is ignored and Alt+Enter inserts a newline.
  if (/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f\uD800-\uDFFF]/.test(value)) throw new Error(GROK_PASTE);
  return value.replace(/\r\n?|\n/gu, "\x1b\n");
}

const closing = /^\s*╰─+\s+(.+?)\s*─+╯\s*$/u;
const navigation = /^Ctrl\+\\:dashboard(?:\s+│\s+Ctrl\+\[\/\]:prev\/next agent(?:\s+│\s+Ctrl\+x:archive)?)?(?:\s+│\s+|$)/u;
const shortcuts =
  /(?:^|\s│\s)\s*Shift\+Tab:mode\s+│\s+(?:Ctrl\+c:cancel\s+│\s+(?:(?:Ctrl\+Enter:send now|Ctrl\+;:queue)\s+│\s+)?)?Ctrl\+[x.]:shortcuts\s*$/u;
const opening = /^\s*╭─+(?:\s+.+?\s+─+)?╮\s*$/u;
const minimalHint = /^(?:minimal · \/help$|[⠁-⣿] (?:Responding|Waiting for response)… \d)/u;
const completionKeys = "↑/↓ navigate · enter confirm · esc cancel";
const minimalFooter =
  /^(?:(INSERT|NORMAL|VISUAL) · )?(.+?)(?: · [^·]+)? · ([\d.]+[kKmM]?\s*\/\s*[\d.]+[kKmM]?) \(\d+%\)(?: · [1-9]\d* queued · \/queue)? · ctrl\+o transcript$/u;

export function grokEnd(lines: string[]) {
  let end = lines.length;
  while (end && !(lines[end - 1] ?? "").trim()) end--;
  return end;
}

export function grokOverlay(lines: string[], end: number) {
  // Wide text behind a floating dialog shifts its borders to different string offsets on each row.
  for (let bottom = end - 1; bottom >= Math.max(0, end - 10); bottom--) {
    if (!/└─+┘/u.test(lines[bottom] ?? "")) continue;
    for (let start = bottom - 1; start >= 0; start--) {
      const line = lines[start] ?? "";
      if (start < bottom - 1 && /┌─[^┌┐]* \[✗\] ─┐/u.test(line)) return { start, bottom };
      if (!line.includes("│")) break;
    }
  }
  return null;
}

export function grokFrame(lines: string[], end: number) {
  let bottom = end - 1;
  const last = lines[bottom]?.trim() ?? "";
  if (/^(?:(?:INSERT|NORMAL|VISUAL) · )?Run shell command · ctrl\+o transcript$/u.test(last)) {
    const start = lines.findLastIndex((line) => /^!(?:\s|$)/u.test(line));
    return { start: Math.max(0, start), model: null, shell: true, ready: false };
  }
  if (last.startsWith("↑/↓ navigate · enter") && completionKeys.startsWith(last)) {
    const divider = lines.findLastIndex((line) => /^─+$/u.test(line));
    const start = divider - 1;
    if (!minimalHint.test(lines[start - 1] ?? "") || divider + 1 >= bottom) return null;
    const input = /^❯ (\/.*)$/u.exec(lines[start] ?? "")?.[1];
    const options = lines.slice(divider + 1, bottom);
    if (!input || options.filter((line) => line.startsWith("❯ /")).length !== 1) return null;
    if (!options.every((line, i) => /^(?:❯ |  )\/\S/u.test(line) || (i > 0 && /^ {4,}\S/u.test(line)))) return null;
    return { start, model: null, input, ready: false };
  }
  // Grok truncates the status at the grid edge. A wrapped draft can itself contain a lone prompt marker.
  if (last.endsWith("…") && lines[bottom - 1] === "❯" && minimalHint.test(lines[bottom - 2] ?? "")) {
    const [first = "", second] = last.split(" · ", 2);
    const vim = /^(?:INSERT|NORMAL|VISUAL)$/u.test(first) ? first : undefined;
    const model = vim ? second : first;
    if (second && model && !model.endsWith("…")) return { start: bottom - 1, model, vim, input: "", ready: true };
  }
  const minimal = minimalFooter.exec(last);
  if (minimal) {
    // The minimal prompt starts at column zero. Wrapped input can itself contain a lone ❯.
    let start = bottom - 1;
    while (start > 0 && (!lines[start]?.trim() || lines[start]?.startsWith("  "))) start--;
    const input = /^❯(?: (.*))?$/u.exec(lines[start] ?? "");
    if (!input) return null;
    const value = start === bottom - 1 ? (input[1] ?? "") : null;
    return {
      start,
      model: minimal[2] ?? null,
      vim: minimal[1],
      minimal: minimal[3],
      input: value,
      ready: value === "",
    };
  }
  const keys = last.replace(navigation, "");
  const hints = keys !== last || shortcuts.test(keys) || keys === "Ctrl+x:shortcuts";
  const welcome =
    /^Signed in with API key(?:\s+│\s+\[stable\])?$/u.test(last) &&
    lines.some((line) => /│.*\bGrok Build\s+\d+\.\d+\.\d+\s+│\s*$/u.test(line)) &&
    lines.some((line) => /│.*\bResume session\s+ctrl\+r\s+│\s*$/u.test(line));
  if (hints || welcome) bottom--;
  while (bottom > 0 && !(lines[bottom] ?? "").trim()) bottom--;
  const caption = closing.exec(lines[bottom] ?? "");
  const unnamed = welcome && /^\s*╰─{4,}╯\s*$/u.test(lines[bottom] ?? "");
  if (!caption && !unnamed) return null;
  let start = bottom - 1;
  while (start >= 0 && /^\s*│.*│\s*$/u.test(lines[start] ?? "")) start--;
  if (!opening.test(lines[start] ?? "")) return null;
  const input = /^\s*│\s*❯\s*(.*?)\s*│\s*$/u.exec(lines[start + 1] ?? "");
  const [labels = "", vim] = (caption?.[1] ?? "").split(/\s+─/u);
  const model = labels.split(" · ")[0];
  if (labels === "Run shell command" && !input) return { start, model: null, shell: true, ready: false };
  const value = bottom === start + 2 ? input?.[1] : null;
  // Any typed prefix adds Enter:send to the fullscreen suggestion footer.
  const suggestion = /^Tab\/→:accept suggestion(?:\s+│\s+Shift\+Tab:mode(?:\s+│\s+Ctrl\+[x.]:shortcuts)?)?$/u.test(keys);
  return {
    start,
    model: model && !model.endsWith("…") ? model : null,
    vim: vim?.split(" · ")[0],
    input: value,
    ready: value === "" ? welcome || hints : Boolean(value && suggestion),
  };
}

export function grokEditor(lines: string[]) {
  const end = grokEnd(lines);
  const frame = grokFrame(lines, end);
  if (!frame || (frame.vim && frame.vim !== "INSERT") || grokOverlay(lines, end)) return null;
  if (frame.shell) return { start: frame.start, shell: true, value: "!" };
  if (frame.ready) return { start: frame.start, value: "" };
  return frame.input ? { start: frame.start, value: frame.input } : null;
}
