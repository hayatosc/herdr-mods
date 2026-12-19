import type { Choice, Picker, Dialog } from "./types.ts";
import { textHash } from "../core/text-hash.ts";

export function codexForm(lines: string[], end = lines.length) {
  if (lines[end - 1]?.trim() !== "enter submit · esc back") return null;
  let field = end - 2;
  while (field >= 0 && !/^\s*›(?:\s|$)/u.test(lines[field] ?? "")) field--;
  let start = field - 1;
  while (start > 0 && !lines[start]?.trim()) start--;
  const title = lines[start]?.trim() ?? "";
  const hint =
    title === "Custom review instructions"
      ? "› Type instructions and press Enter"
      : title === "Name thread" || title === "Rename thread"
        ? "› Type a name and press Enter"
        : null;
  const value = lines
    .slice(Math.max(0, field), end - 1)
    .join("\n")
    .trim();
  return { start: Math.max(0, start), title: hint ? title : "", value, empty: value === hint };
}

export function terminalPicker(title: string, notice: string | null, kind = "terminal-only"): Picker {
  return { kind, title, notice, options: [], lines: [], selectedOptionIdx: -1 };
}

export function nativeDialog(start: number, title: string, notice: string | null, kind?: string): Dialog {
  return { start, picker: terminalPicker(title, notice, kind) };
}

export function inputPanel(start: number, title: string, value: string, label: string | null, notice = "") {
  const dialog = nativeDialog(start, title, notice, label ? "command-panel" : "terminal-only");
  dialog.privateFields = true;
  dialog.picker.inputHash = textHash(value);
  dialog.picker.cancelLabel = label;
  return dialog;
}

export function modelMenu(
  kind: string,
  title: string,
  options: Choice[],
  confirmKey: string | null,
  position: number | null,
  total: number | null,
  cancelLabel: string | null = null,
): Picker {
  const lines = [];
  let provider = null;
  for (const opt of options) {
    const heading = opt.group || opt.provider;
    if (heading && heading !== provider) {
      provider = heading;
      lines.push(heading);
    }
    opt.lineIndex = lines.length;
    lines.push(opt.text);
  }
  const selectedOptionIdx = options.findIndex((o) => o.selected);
  return { kind, title, lines, options, selectedOptionIdx, confirmKey, position, total, cancelLabel };
}
