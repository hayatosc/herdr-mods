import { MAX_ROWS, untab } from "./diff.ts";
type Row = { kind: string; old?: number; new?: number; text: string; raw: string };
export function contentRows(text: string): Row[] {
  const lines = text.replace(/\n$/, "").split("\n");
  const rows: Row[] = lines
    .slice(0, MAX_ROWS)
    .map((line, i) => ({ kind: " ", old: i + 1, new: i + 1, text: untab(line) || " ", raw: " " + line }));
  if (lines.length > MAX_ROWS) rows.push({ kind: "", text: `… file truncated at ${MAX_ROWS} lines`, raw: "" });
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
