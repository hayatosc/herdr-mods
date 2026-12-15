import type { terminalRows as readRows, hc as coreCommand } from "herdr";
import { field } from "../../../../../shared/decode.ts";
// Every hc or exec call crosses into herdr-core (about 140 ms on WSL), while
// terminalRows() reads the attached view in-process (a few ms). The view is
// the primary screen; hc read only revalidates it and covers terminals
// without a trustworthy view. A view of another width than the core grid
// wraps rows elsewhere, so wrapped rows are joined back into logical lines.

const ROWS_PER_CALL = 128;

export const HISTORY_LINES = 400;
const REVALIDATE_MS = 3000;
// Consecutive mismatches against hc read before a view is distrusted; one can be a race with new output.
const DISTRUST_AFTER = 2;
const DISTRUST_MS = 30000;

function hcReadText(stdout: string) {
  try {
    const text = field(JSON.parse(stdout), "text");
    if (typeof text === "string") return text;
  } catch {
    // Older cores print plain text.
  }
  return stdout ?? "";
}

/** Both sources compare equal once trailing blanks are gone. */
function normalizeScreen(text: string) {
  const lines = String(text ?? "")
    .split("\n")
    .map((line) => line.replace(/\s+$/u, ""));
  while (lines.length && !lines.at(-1)) lines.pop();
  return lines.join("\n");
}

/**
 * The last `rows + history` view rows as normalized text, or null without an
 * attached view. A logical line cut by the first row read starts mid-line.
 */
export function readView(terminalRows: typeof readRows, address: string, rows: number | null, history = 0) {
  if (!terminalRows || !rows) return null;
  try {
    const probe = terminalRows(address, 0, 0);
    if (!probe || !Number.isSafeInteger(probe.total)) return null;
    const from = Math.max(0, probe.total - rows - history);
    const lines = [];
    let line = "";
    for (let at = from; at < probe.total; at += ROWS_PER_CALL) {
      const part = terminalRows(address, at, Math.min(ROWS_PER_CALL, probe.total - at));
      if (!part) return null;
      for (const row of part.rows) {
        for (const cell of row.cells) line += cell.text || " ";
        if (!row.wrapped) {
          lines.push(line);
          line = "";
        }
      }
    }
    if (line) lines.push(line);
    return normalizeScreen(lines.join("\n"));
  } catch {
    return null;
  }
}

/** Resolves to { text } or { error }. */
export async function readScreen(hc: typeof coreCommand, address: string, history = 0) {
  try {
    const res = await hc(["read", "--json", "--lines", String(history), address]);
    if (res.code === 0) return { text: normalizeScreen(hcReadText(res.stdout)) };
    return { error: (res.stderr || res.stdout || "hc read failed").trim() };
  } catch (e) {
    return { error: String(e instanceof Error ? e.message : e) };
  }
}

/** Per-conversation trust in the view, kept current by comparing it with hc read. */
export class ViewTrust {
  mismatches: number;
  distrustUntil: number;
  checkedAt: number;
  checking: boolean;
  constructor() {
    this.mismatches = 0;
    this.distrustUntil = 0;
    this.checkedAt = 0;
    this.checking = false;
  }

  usable(now = Date.now()) {
    return now >= this.distrustUntil;
  }

  due(now = Date.now()) {
    return !this.checking && now - this.checkedAt >= REVALIDATE_MS;
  }

  /** Records one comparison; returns whether the view still serves as the screen. */
  record(matches: boolean, now = Date.now()) {
    this.checkedAt = now;
    if (matches) {
      this.mismatches = 0;
      this.distrustUntil = 0;
      return true;
    }
    if (++this.mismatches >= DISTRUST_AFTER) this.distrustUntil = now + DISTRUST_MS;
    return this.usable(now);
  }
}
