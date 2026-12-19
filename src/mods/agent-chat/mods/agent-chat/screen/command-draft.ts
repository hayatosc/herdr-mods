import { copilotEditorFooter } from "../../../../../shared/copilot-screen.ts";
import { isCommandName } from "../chat/slash.ts";
import { terminalPicker } from "./dialog.ts";
import type { Picker } from "./types.ts";
import { textHash } from "../core/text-hash.ts";

export function commandDraft(input: string | null | undefined, status: string | null, hasArgumentHint = false): Picker | null {
  if (!input || input === "/" || (!hasArgumentHint && !isCommandName(input)) || (status && status !== "idle" && status !== "done"))
    return null;
  return {
    ...terminalPicker("Unfinished command", "Resume the command or clear it to send from chat."),
    inputHash: textHash(input),
    cancelLabel: "Clear command",
    cancelKey: "ctrl+u",
  };
}

const copilotOption = /^\s*[┃█]?\s*(❯|Current selection:)?\s*(\/\S+(?: \S+)*)/u;

export function copilotCommand(screen: string[], start: number, preview = false) {
  const footer = screen.at(-1) ?? "";
  const help = / · \/help show help(?:\s{2,}|$)/u.test(footer);
  // Copilot reserves six slots. A narrow screen reader marker can span two lines.
  const menu = screen
    .slice(Math.max(0, start - 7), start)
    .join("\n")
    .replace(/^Current +(\/.+)\nselection:$/mu, "Current selection: $1")
    .split("\n")
    .slice(-6);
  const six = menu.length === 6;
  while (menu.length && !menu.at(-1)?.trim()) menu.pop();
  const rows = menu.map((line) => copilotOption.exec(line));
  const full = six && rows.every(Boolean);
  const native = full && copilotEditorFooter(footer.trim());
  if (preview && (!native || rows.length !== 6)) return;
  const selected = rows.findIndex((row) => row?.[1]);
  const name = rows[selected]?.[2];
  if (!name || rows.slice(selected + 1).some((row) => !row || row[1])) return;
  const next = menu[selected + 1] ?? "";
  if (help || /^┃\s+\/\S+/u.test(next) || next.trimStart().startsWith(name + " ")) return name;
  if (!full) return;
  if (native && (rows.length > 1 || footer.includes(" · @ "))) return name;
  if (selected === 0 && /^    \/\S+/u.test(next) && /ctrl\+c interrupt · ctrl\+enter enqueue/u.test(footer)) return name;
}

export function selectedCommand(agent: string, lines: string[], start: number, name: string) {
  if (agent === "opencode") return /^\s*┃ (\/\S+) /u.exec(lines[start] ?? "")?.[1];
  if (agent === "codex") return /^›\s+(\/\S+)\s{2,}\S/u.exec(lines[start] ?? "")?.[1];
  if (agent === "pi") {
    const item = /^→ (\S+)(?:\s|$)/u.exec(lines[start + 3] ?? "");
    return item ? "/" + item[1] : undefined;
  }
  if (agent !== "grok" && agent !== "claude") return;
  let row = start - 1;
  if (agent === "grok") {
    // Grok minimal draws completions below the editor. Fullscreen draws them above it.
    if (/^─+$/u.test(lines[start + 1] ?? "")) return /^❯ (\/\S+)/u.exec(lines[start + 2] ?? "")?.[1];
    if (!/^\s*─+\s*$/u.test(lines[row] ?? "")) return;
    row--;
  }
  while (row > 0 && (/^\s+\/\S+/u.test(lines[row] ?? "") || (agent === "claude" && /^ {8,}\S/u.test(lines[row] ?? "")))) row--;
  const selected = /^ {2,}❯ (\/\S+)(?: \((\S+)\))?(?:\s|$)/u.exec(lines[row] ?? "");
  return agent === "claude" && selected?.[2] === name.slice(1) ? name : selected?.[1];
}
