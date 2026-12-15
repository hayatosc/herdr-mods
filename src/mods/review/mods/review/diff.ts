// Pure diff and review helpers: no herdr imports, so Node tests can load them.

export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const MAX_ROWS = 6000;
const MAX_LINE = 4000;

// The worktree as a tree object, staged into a private copy of the index so the real one
// stays untouched; untracked files are included, ignored ones are not.
export const SNAPSHOT_SH = `set -e
idx=$(git rev-parse --git-path index)
tmp=$(mktemp "\${TMPDIR:-/tmp}/herdr-review-index.XXXXXX")
trap 'rm -f "$tmp" "$tmp.lock"' EXIT
if [ -f "$idx" ]; then cp "$idx" "$tmp"; else rm -f "$tmp"; fi
GIT_INDEX_FILE=$tmp git -c core.fsmonitor=false add -A
GIT_INDEX_FILE=$tmp git write-tree`;

const wideGlyph =
  /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

export type Side = "old" | "new";
export type DiffRow = { kind: "@" | "+" | "-" | " " | ""; old?: number; new?: number; text: string; raw: string };
type Pair<T extends DiffRow> = { left: T | null; right: T | null; hunk?: never } | { hunk: T; left?: never; right?: never };
export interface Anchor {
  file: string;
  side: Side;
  start: number;
  end: number;
  lines: string;
}
export function displayColumns(text: string) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) if (glyph.length === 1) columns++;
  return columns;
}

const wide = new RegExp(wideGlyph.source, "u");

/** Character offsets where `text` breaks into lines of at most `columns` display columns. */
export function wrapPoints(text: string, columns: number) {
  const points = [0];
  if (columns < 2) return points;
  let width = 0,
    i = 0;
  for (const ch of text) {
    const w = wide.test(ch) ? 2 : 1;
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
export const untab = (text: string) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd(s.length - 1 - ((s.length - 1) % 4) + 4));

/** `git diff --numstat -z` → { path: { add, del, binary } }. */
export function parseNumstat(out: string) {
  const stats: Record<string, { add: number; del: number; binary: boolean }> = Object.create(null);
  for (const entry of out.split("\0")) {
    const [a, d, ...parts] = entry.split("\t");
    if (!parts.length) continue;
    stats[parts.join("\t")] = { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" };
  }
  return stats;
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

/**
 * Unified rows from a `git diff` of one file. Each row: { kind, old?, new?, text, raw }.
 * kind is "@" (hunk header), "+", "-", " " or "" (other text such as "\ No newline").
 */
export function diffRows(text: string): DiffRow[] {
  const lines = text.replace(/\n$/, "").split("\n");
  const first = lines.findIndex((l) => l.startsWith("@@"));
  if (first < 0) return [];
  let old = 0,
    next = 0;
  const rows: DiffRow[] = [];
  for (const line of lines.slice(first)) {
    if (rows.length >= MAX_ROWS) {
      rows.push({ kind: "", text: `… diff truncated at ${MAX_ROWS} lines`, raw: "" });
      break;
    }
    const raw = line.length > MAX_LINE ? line.slice(0, MAX_LINE) + "…" : line;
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

/**
 * Side-by-side rows: each { left, right, hunk } where left/right are unified rows (or null).
 * Removals pair with the additions that follow them, line by line.
 */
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

/** The line a comment on this unified row anchors to, on the given side. */
export function lineOf(row: DiffRow | null | undefined, side: Side) {
  return side === "old" ? row?.old : row?.new;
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

/** `path:start-end`, with " (removed)" for the old side. */
export function location(c: Omit<Anchor, "lines">) {
  const range = c.start === c.end ? `${c.file}:${c.start}` : `${c.file}:${c.start}-${c.end}`;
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

/** The review as one message: optional prefix, the worktree, then each comment by file and line. */
export function formatReview(root: string, comments: (Anchor & { text: string })[], prefix = "") {
  const sorted = [...comments].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.start - b.start));
  const head = prefix.replace(/\r/g, "").trimEnd();
  return [...(head ? [head] : []), `Worktree: ${root}`, ...sorted.map((c) => `${location(c)}\n${c.lines}\n${normalize(c.text)}`)].join(
    "\n\n",
  );
}

/** Index of the unified row a comment ends on, or -1 when its line is not in this diff. */
export function rowOfComment(rows: DiffRow[], c: Pick<Anchor, "side" | "end">) {
  return rows.findIndex(
    (r) => r.kind !== "@" && r.kind !== "" && lineOf(r, c.side) === c.end && (c.side === "new" ? r.kind !== "-" : r.kind !== "+"),
  );
}

/** Indexes of hunk headers, for next/previous change. */
export function hunkStarts(rows: DiffRow[]) {
  const out: number[] = [];
  rows.forEach((r, i) => {
    if (r.kind === "@") out.push(i);
  });
  return out;
}

/** Agents' statuses folded the way a worktree works: any working wins; blocked holds a turn open. */
export function foldStatuses(statuses: Iterable<string>) {
  let held = false;
  for (const s of statuses) {
    if (s === "working") return "working";
    if (s !== "idle" && s !== "done") held = true;
  }
  return held ? "neither" : "resting";
}

/** True when `path` is `root` or inside it (both absolute, "/"-separated). */
export function within(root: string | null | undefined, path: string | null | undefined) {
  if (!root || !path) return false;
  const r = root.replace(/\/+$/, "");
  return path === r || path.startsWith(r + "/");
}

/** A changed path the watch reports that is not Git's own bookkeeping. */
export function worktreeChange(root: string, path: string) {
  const rel = path.startsWith(root) ? path.slice(root.length).replace(/^\/+/, "") : path;
  return rel !== ".git" && !rel.startsWith(".git/");
}
