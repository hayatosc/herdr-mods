import { MAX_ROWS, untab } from "./diff.ts";
import type { DiffRow as Row } from "./diff.ts";
export function commentExcerpt(lines: string) {
  return lines
    .split("\n", 5)
    .map((line, index) => {
      if (index === 4) return "…";
      return line.length > 160 ? line.slice(0, 160).replace(/[\uD800-\uDBFF]$/u, "") + "…" : line;
    })
    .join("\n");
}

export function contentRows(text: string, partial = false): Row[] {
  if (partial && text) {
    const end = text.lastIndexOf("\n") + 1;
    // A fragment has no line number, so a review cannot quote it as a complete source line.
    if (!end)
      return [
        { kind: "", text: "Line 1 preview · first 512 KiB · read only", raw: "" },
        { kind: " ", text: untab(text) + "…", raw: "" },
      ];
    text = text.slice(0, end);
  }
  const lines = text ? text.replace(/\n$/, "").split("\n", MAX_ROWS + 1) : [];
  const rows: Row[] = lines
    .slice(0, MAX_ROWS)
    .map((line, i) => ({ kind: " ", old: i + 1, new: i + 1, text: untab(line) || " ", raw: " " + line }));
  if (partial || lines.length > MAX_ROWS)
    rows.push({ kind: "", text: `… file truncated at ${lines.length > MAX_ROWS ? MAX_ROWS + " lines" : "512 KiB"}`, raw: "" });
  return rows;
}
export function ago(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!t) return "";
  const s = Math.max(0, (now - t) / 1000);
  for (const [n, unit] of [
    [86400 * 365, "y"],
    [86400 * 30, "mo"],
    [86400, "d"],
    [3600, "h"],
    [60, "m"],
  ] as const) {
    if (s >= n) return `${Math.floor(s / n)}${unit} ago`;
  }
  return "just now";
}
