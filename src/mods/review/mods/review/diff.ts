// Pure diff and review helpers: no herdr imports, so Node tests can load them.
import { pathKey, pathLabel } from "../../../../shared/paths.ts";
import { displayColumns, wideGlyph } from "../../../../shared/text-columns.ts";

export const MAX_ROWS = 6000;
const MAX_LINE = 4000;

// Git for Windows supplies its shell to aliases even when sh is absent from PATH.
export const snapshotArgs = [
  "-c",
  `alias.herdr-snapshot=!set -e
idx=$(git rev-parse --git-path index)
tmp=$(mktemp "\${TMPDIR:-/tmp}/herdr-review-index.XXXXXX")
trap 'rm -f "$tmp" "$tmp.lock"' EXIT
if [ -f "$idx" ]; then cp "$idx" "$tmp"; else rm -f "$tmp"; fi
GIT_INDEX_FILE=$tmp git -c core.hooksPath=/dev/null -c core.fsmonitor=false add -A
GIT_INDEX_FILE=$tmp git -c core.hooksPath=/dev/null -c core.fsmonitor=false write-tree`,
  "herdr-snapshot",
];

export type Side = "old" | "new";
export type DiffRow = {
  kind: "@" | "+" | "-" | " " | "";
  old?: number;
  new?: number;
  text: string;
  raw: string;
  columnOffsets?: Uint32Array;
};
type Pair<T extends DiffRow> = { left: T | null; right: T | null; hunk?: never } | { hunk: T; left?: never; right?: never };
export interface Anchor {
  file: string;
  side: Side;
  start: number;
  end: number;
  lines: string;
}

export const COLUMN_INDEX_THRESHOLD = 16384;
export async function indexColumns(rows: DiffRow[], resume: () => Promise<boolean>) {
  if (rows.reduce((n, row) => n + row.text.length, 0) <= COLUMN_INDEX_THRESHOLD) return true;
  let budget = 16384;
  for (const row of rows) {
    const { text } = row;
    if (!/[^\x00-\x7f]/.test(text)) continue;
    // Both cells of a wide glyph point to its first UTF-16 unit.
    const offsets = new Uint32Array(text.length * 2 + 1);
    let column = 0,
      offset = 0;
    for (const ch of text) {
      if (--budget <= 0) {
        if (!(await resume())) return false;
        budget = 16384;
      }
      offsets[column++] = offset;
      if (ch.charCodeAt(0) >= 128 && wideGlyph.test(ch)) offsets[column++] = offset;
      offset += ch.length;
    }
    offsets[column] = text.length;
    row.columnOffsets = offsets.subarray(0, column + 1);
  }
  return true;
}

export function visibleColumns(row: DiffRow, first: number, end: number) {
  const offsets = row.columnOffsets;
  const width = offsets ? offsets.length - 1 : row.text.length;
  if (first >= width) return { skip: 0, text: "" };
  let skip = Math.max(0, first);
  let stop = Math.min(width, end);
  if (offsets) {
    if (skip && offsets[skip] === offsets[skip - 1]) skip--;
    if (stop < width && offsets[stop] === offsets[stop - 1]) stop++;
  }
  return { skip, text: row.text.slice(offsets?.[skip] ?? skip, offsets?.[stop] ?? stop) };
}

export function wrapPoints(text: string, columns: number, offsets?: Uint32Array) {
  const points = [0];
  if (columns < 2 || text.length * 2 <= columns) return points;
  if (offsets) {
    for (let i = columns; i < offsets.length - 1; i += columns) {
      if (offsets[i] === offsets[i - 1]) i--;
      points.push(offsets[i] ?? 0);
    }
    return points;
  }
  if (!/[^\x00-\x7f]/.test(text)) {
    for (let i = columns; i < text.length; i += columns) points.push(i);
    return points;
  }
  let width = 0,
    i = 0;
  for (const ch of text) {
    const w = wideGlyph.test(ch) ? 2 : 1;
    if (width + w > columns) {
      points.push(i);
      width = 0;
    }
    width += w;
    i += ch.length;
  }
  return points;
}

// GPUI draws a tab as nothing: pad each to the next 4-column stop.
export function untab(text: string) {
  if (!text.includes("\t")) return text;
  let start = 0;
  return text.replace(/\t/g, (_, at: number) => {
    const width = 4 - (displayColumns(text.slice(start, at)) % 4);
    start = at + 1;
    return " ".repeat(width);
  });
}

/** `git diff --name-status -z --no-renames` → [{ path, status }]. */
export function parseNameStatus(out: string) {
  const parts = out.split("\0"),
    files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i]?.[0],
      path = parts[i + 1];
    if (!status || !path) break;
    files.push({ status, path });
  }
  return files;
}

export function diffRows(text: string): DiffRow[] {
  const first = text.search(/^@@/m);
  if (first < 0) return [];
  let old = 0,
    next = 0;
  const rows: DiffRow[] = [];
  for (const line of text
    .slice(first)
    .replace(/\n$/, "")
    .split("\n", MAX_ROWS + 1)) {
    if (rows.length >= MAX_ROWS) {
      rows.push({ kind: "", text: `… diff truncated at ${MAX_ROWS} lines`, raw: "" });
      break;
    }
    const raw = line.length > MAX_LINE ? line.slice(0, MAX_LINE).replace(/[\uD800-\uDBFF]$/, "") + "…" : line;
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (match) {
      old = Number(match[1]);
      next = Number(match[2]);
      rows.push({ kind: "@", text: line, raw: line, old, new: next });
      continue;
    }
    const kind = line[0],
      body = untab(raw.slice(1)) || " ";
    if (kind === "-") rows.push({ kind, old: old++, text: body, raw });
    else if (kind === "+") rows.push({ kind, new: next++, text: body, raw });
    else if (kind === " ") rows.push({ kind, old: old++, new: next++, text: body, raw });
    else if (line) rows.push({ kind: "", text: line, raw: line });
  }
  return rows;
}

export function splitRows<T extends DiffRow>(rows: T[]) {
  const out: Pair<T>[] = [];
  let dels: T[] = [],
    adds: T[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) out.push({ left: dels[i] ?? null, right: adds[i] ?? null });
    dels = [];
    adds = [];
  };
  for (const row of rows) {
    if (row.kind === "-") {
      if (adds.length) flush();
      dels.push(row);
    } else if (row.kind === "+") adds.push(row);
    else {
      flush();
      if (row.kind === " ") out.push({ left: row, right: row });
      else out.push({ hunk: row });
    }
  }
  flush();
  return out;
}

export function lineOf(row: DiffRow | null | undefined, side: Side) {
  if (row?.kind === " " || row?.kind === (side === "old" ? "-" : "+")) return row[side];
  return undefined;
}

/**
 * A comment anchor for the unified rows from..to (inclusive, any order).
 * New-side unless every selected line is a removal. Null when nothing commentable is selected.
 */
export function anchorFor(rows: DiffRow[], from: number, to: number, file: string, prefer: Side | null = null): Anchor | null {
  const [a, b] = from <= to ? [from, to] : [to, from];
  const sides = prefer === "old" ? "- " : prefer === "new" ? "+ " : "+- ";
  const picked = rows.slice(a, b + 1).filter((r) => r.kind && sides.includes(r.kind));
  if (!picked.length) return null;
  const side = prefer ?? (picked.every((r) => r.kind === "-") ? "old" : "new");
  const numbers = picked.map((r) => lineOf(r, side)).filter((n) => n !== undefined);
  if (!numbers.length) return null;
  return {
    file,
    side,
    start: Math.min(...numbers),
    end: Math.max(...numbers),
    lines: picked.map((r) => r.raw).join("\n"),
  };
}

export function location(c: Omit<Anchor, "lines">) {
  const range = `${pathLabel(c.file)}:${c.start}${c.start === c.end ? "" : "-" + c.end}`;
  return c.side === "old" ? `${range} (removed)` : range;
}

// Blank lines inside a comment would read as the separator between comments.
const normalize = (text: string) =>
  text
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .join("\n");

export const byPlace = (a: Anchor, b: Anchor) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.start - b.start);

export function formatReview(root: string, comments: (Anchor & { text: string })[], prefix = "") {
  const sorted = [...comments].sort(byPlace);
  const head = prefix.replace(/\r/g, "").trimEnd();
  return [
    ...(head ? [head] : []),
    `Worktree: ${pathLabel(root)}`,
    ...sorted.map((c) => `${location(c)}\n${c.lines}\n${normalize(c.text)}`),
  ].join("\n\n");
}

export function rowOfComment(rows: DiffRow[], c: Pick<Anchor, "side" | "end">) {
  return rows.findIndex((r) => lineOf(r, c.side) === c.end);
}

export function commentRange(rows: DiffRow[], c: Anchor) {
  const i = rowOfComment(rows, c);
  let first = c.start === c.end ? i : rowOfComment(rows, { side: c.side, end: c.start });
  if (first < 0 || i < first) return { first, i, stale: true };
  const saved = c.lines.split("\n");
  const mixed = c.side === "new" && saved.some((line) => line.startsWith("-"));
  let last = i;
  if (mixed) {
    // Unified selections can include removals outside the numbered range on the new side.
    for (let p = 0; saved[p]?.startsWith("-") && rows[first - 1]?.kind === "-"; p++) first--;
    for (let p = saved.length - 1; saved[p]?.startsWith("-") && rows[last + 1]?.kind === "-"; p--) last++;
  }
  let n = 0;
  for (let index = first; index <= last; index++) {
    const row = rows[index];
    if (!row || (lineOf(row, c.side) === undefined && !(mixed && row.kind === "-"))) continue;
    const line = saved[n++];
    if (line?.slice(1) !== row.raw.slice(1) || (mixed && line.startsWith("-") !== (row.kind === "-"))) return { first, i, stale: true };
  }
  return { first, i, stale: n !== saved.length };
}

export function changeStarts(rows: DiffRow[]) {
  const out: number[] = [];
  let changing = false;
  rows.forEach((r, i) => {
    const change = r.kind === "+" || r.kind === "-";
    if (change && !changing) out.push(i);
    changing = change;
  });
  return out;
}

export function foldStatuses(statuses: Iterable<string>) {
  let held = false;
  for (const s of statuses) {
    if (s === "working") return "working";
    if (s !== "idle" && s !== "done") held = true;
  }
  return held ? "neither" : "resting";
}

export function within(root: string | null | undefined, path: string | null | undefined) {
  if (!root || !path) return false;
  const r = pathKey(root).replace(/\/+$/, "");
  const p = pathKey(path);
  return p === r || p.startsWith(r + "/");
}

export function worktreeChange(root: string, path: string) {
  const prefix = pathKey(root).replace(/\/+$/, "") + "/";
  const changed = pathKey(path, root);
  const rel = changed.startsWith(prefix) ? changed.slice(prefix.length) : changed;
  return rel !== ".git" && !rel.startsWith(".git/");
}
