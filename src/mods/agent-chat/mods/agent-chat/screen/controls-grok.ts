import type { Choice, Dialog, MenuBuilder } from "./types.ts";
// Grok Build 1.0 fullscreen TUI. Completion menus sit above the native
// editor. A highlighted row and its editor must belong to the same frame.
const closing = /^\s*╰─+\s+(.+?)\s+─+╯\s*$/u;
const shortcuts = /(?:^|\s│\s)\s*Shift\+Tab:mode\s+│\s+Ctrl\+x:shortcuts\s*$/;
const opening = /^\s*╭─+(?:\s+.+?\s+─+)?╮\s*$/u;
const rule = /^\s*─{5,}\s*$/u;
const minimalFooter = /^\s*INSERT · (\S+) · ([\d.]+[kKmM]?\s*\/\s*[\d.]+[kKmM]?) \(\d+%\) · ctrl\+o transcript\s*$/u;

function endOf(lines: string[]) {
  let end = lines.length;
  while (end && !(lines[end - 1] ?? "").trim()) end--;
  return end;
}

function composer(lines: string[], end: number) {
  let bottom = end - 1;
  const last = lines[bottom]?.trim() ?? "";
  const welcome =
    last === "Signed in with API key" &&
    lines.some((line) => /│.*\bGrok Build\s+\d+\.\d+\.\d+\s+│\s*$/u.test(line)) &&
    lines.some((line) => /│.*\bResume session\s+ctrl\+r\s+│\s*$/u.test(line));
  if (shortcuts.test(last) || last === "Ctrl+x:shortcuts" || welcome) bottom--;
  while (bottom > 0 && !(lines[bottom] ?? "").trim()) bottom--;
  const caption = closing.exec(lines[bottom] ?? "");
  const unnamed = welcome && /^\s*╰─{4,}╯\s*$/u.test(lines[bottom] ?? "");
  if (!caption && !unnamed) return null;
  let start = bottom - 1;
  while (start >= 0 && /^\s*│.*│\s*$/u.test(lines[start] ?? "")) start--;
  if (!opening.test(lines[start] ?? "")) return null;
  const input = /^\s*│\s*❯\s*(.*?)\s*│\s*$/u.exec(lines[start + 1] ?? "");
  const [labels = "", vim] = (caption?.[1] ?? "").split(/\s+─/u);
  return {
    start,
    model: labels.split(" · ")[0] || null,
    vim: vim?.split(" · ")[0],
    welcome,
    input: bottom === start + 2 ? input?.[1] : null,
  };
}

export function grokModel(lines: string[]) {
  const end = endOf(lines);
  return composer(lines, end)?.model ?? minimalFooter.exec(lines[end - 1] ?? "")?.[1] ?? null;
}

export function grokContext(lines: string[]) {
  const end = endOf(lines),
    minimal = minimalFooter.exec(lines[end - 1] ?? "");
  if (minimal) return minimal[2] + " tokens";
  if (!composer(lines, end)) return null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /^\s*\S.*\s{2,}(\d+(?:\.\d+)?[kKmM]?\s*\/\s*\d+(?:\.\d+)?[kKmM]?)\s*│\s*\[Dashboard\]\s*$/.exec(lines[i] ?? "");
    if (match) return match[1] + " tokens";
  }
  return null;
}

function nativeOnly(start: number, title: string, notice: string | null, kind: string = "terminal-only"): Dialog {
  return { start, picker: { kind, title, notice, options: [], lines: [], selectedOptionIdx: -1 } };
}

export function grokPermission(lines: string[]) {
  const end = endOf(lines);
  if (!/^\s*[\d/]+:select\s+│\s+Tab:next option\s+│\s+→:scope\s+│\s+Ctrl\+c:cancel\s+│\s+Esc:scrollback\s*$/u.test(lines[end - 1] ?? ""))
    return null;
  let bottom = end - 2;
  while (bottom >= 0 && !(lines[bottom] ?? "").trim()) bottom--;
  let start = bottom;
  while (start >= 0 && /^\s*┃/.test(lines[start] ?? "")) start--;
  const body = lines.slice(start + 1, bottom + 1).map((line) => line.replace(/^\s*┃\s*/u, ""));
  const choices = body.findIndex((line) => /^\d\s+\([●○]\)\s/.test(line));
  const scope = body.slice(0, choices);
  if (
    choices < 0 ||
    !scope.some((line) => /^›\s+\S/.test(line)) ||
    !scope.some((line) => /^│\s+\S/.test(line)) ||
    !scope.includes("→ narrow scope") ||
    scope.some((line) => line.includes("…")) ||
    body.filter((line) => /\(●\)/u.test(line)).length !== 1
  )
    return null;
  return { start: start + 1, lines: [...body, (lines[end - 1] ?? "").trim()], kind: "grok-permission" };
}

export function grokPicker(lines: string[], end: number, modelMenu: MenuBuilder, status: string | null): Dialog | null {
  // Grok also paints floating windows over its still-visible ready composer.
  // Both the close glyph and the lower border belong to the same window.
  for (let i = end - 2; i >= 0; i--) {
    const frame = /┌─[^┌┐]* \[✗\] ─┐/u.exec(lines[i] ?? "");
    if (!frame) continue;
    const left = frame.index,
      right = left + frame[0].length - 1;
    const bottom = lines.findIndex((line, index) => index > i && line[left] === "└" && line[right] === "┘");
    if (bottom <= i || end - bottom > 10 || !lines.slice(i + 1, bottom).every((line) => line[left] === "│" && line[right] === "│"))
      continue;
    return nativeOnly(i, "Grok dialog", "Open the terminal to use or dismiss this dialog.");
  }
  const last = lines[end - 1]?.trim() ?? "";
  if (last === "ctrl+q  quit" && lines.some((line) => line.trim() === "Connecting…")) {
    return nativeOnly(0, "Connecting to Grok Build", "Open the terminal to check the connection.");
  }
  if (/^Grok Build\s+\d+\.\d+\.\d+$/.test(last) && lines.some((line) => /^\s*Sign in with Grok\s+l\s*$/.test(line))) {
    return { ...nativeOnly(0, "Sign in to Grok Build", null, "sign-in"), privateFields: true };
  }
  const frame = composer(lines, end);
  if (!frame && minimalFooter.test(last ?? "") && lines[end - 2]?.trim() === "❯") return null;
  if (!frame)
    return status === "working" ? null : nativeOnly(end, "Grok terminal", "Open the terminal to continue in the current Grok screen.");
  const { start, input } = frame;
  if (frame.vim && frame.vim !== "INSERT")
    return nativeOnly(start, "Grok Vim mode", "Open the terminal and enter Insert mode to continue writing.");
  let above = start - 1;
  while (above >= 0 && !(lines[above] ?? "").trim()) above--;
  if (!shortcuts.test(last ?? "") && /^\s*└─+┘\s*$/u.test(lines[above] ?? "")) {
    let top = above - 1;
    while (top >= 0 && /^\s*│.*│\s*$/u.test(lines[top] ?? "")) top--;
    if (top >= 0 && /^\s*┌─/.test(lines[top] ?? "")) {
      const dialog = lines.slice(top, above);
      if (dialog.some((line) => /│\s+Context usage\s+Usage limit\s+Session info\s+│/.test(line))) {
        const content = dialog
          .slice(1)
          .map((line) => line.trim().slice(1, -1).trim())
          .filter(Boolean);
        const usage = content.filter((line) =>
          /^[\d.]+[kKmM]?\s*\/\s*[\d.]+[kKmM]? tokens \([\d.]+%\)$|^[◆◇◈] \p{L}|^Auto-compact at |^Turns: \d/u.test(line),
        );
        const info = content.filter((line) => /^(?:Model|Turn|Context|API Backend): \S/.test(line));
        const details = usage.length ? usage : info;
        if (details.length && content.some((line) => /(?:^|\|)\s*Esc close$/.test(line))) {
          const result = nativeOnly(top, usage.length ? "Grok context usage" : "Grok session information", details.join("\n"), "grok-info");
          result.picker.cancelLabel = "Close";
          return result;
        }
        return nativeOnly(top, "Grok session information", "Open the terminal to inspect the current session.");
      }
      return nativeOnly(top, "Grok dialog", "Open the terminal to review this dialog.");
    }
  }
  if (input === "" && (frame.welcome || shortcuts.test(last ?? "") || last === "Ctrl+x:shortcuts")) return null;
  // The next-prompt suggestion can look identical to a partly typed draft
  // in plain PTY text. Grok adds Enter:send as soon as any prefix is typed.
  if (input && /^Tab\/→:accept suggestion\s+│\s+Shift\+Tab:mode\s+│\s+Ctrl\+x:shortcuts$/.test(last ?? "")) return null;
  let top = above - 1;
  const fallback = () =>
    nativeOnly(
      rule.test(lines[above] ?? "") ? Math.max(0, top) : start,
      "Grok terminal input",
      "Open the terminal to continue editing or choosing an option.",
    );
  const effort = input === "/effort <level>";
  if (!rule.test(lines[above] ?? "") || (!effort && input !== "/model <model> [window] [effort]")) return fallback();
  while (top >= 0 && /^\s+\S/.test(lines[top] ?? "") && !/^\s*─/.test(lines[top] ?? "")) top--;
  const count = /^\s*─{5,}(\d+)─\s*$/u.exec(lines[top] ?? "");
  if (!count) return fallback();
  const options: Choice[] = [];
  for (const line of lines.slice(top + 1, above)) {
    const row = /^ {4}(❯ | {2})(\S.*?)\s*$/u.exec(line);
    if (!row) return fallback();
    const text = (row[2] ?? "").replace(/ \(current\)$/, "");
    options.push({ text, selected: row[1] === "❯ ", current: text !== row[2], available: !text.includes("…") });
  }
  if (options.length !== Number(count[1]) || options.filter((row) => row.selected).length !== 1) return fallback();
  if (effort) {
    const picker = modelMenu("grok-effort", "Set reasoning effort", options, "enter", null, null);
    picker.currentLabel = "Current level";
    return { start: top, picker };
  }
  const picker = modelMenu("grok-model", "Choose the Grok model", options, "enter", null, null);
  picker.notice = "Grok also saves the selected model as the default for future sessions.";
  return { start: top, picker };
}
