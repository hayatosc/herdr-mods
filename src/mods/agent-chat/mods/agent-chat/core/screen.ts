import type { terminalRows as readRows } from "herdr";
import { normalizeScreen } from "../../../../../shared/terminal-io.ts";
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

/**
 * The last `rows + history` view rows as normalized text, or null without an
 * attached view. A logical line cut by the first row read starts mid-line.
 */
export function* readViewPages(
  terminalRows: typeof readRows,
  address: string,
  rows: number | null,
  { history = 0, physical = false, padded = false } = {},
): Generator<void, string | null> {
  if (!terminalRows || !rows) return null;
  try {
    const probe = terminalRows(address, 0, 0);
    if (!probe || !Number.isSafeInteger(probe.total)) return null;
    const from = Math.max(0, probe.total - rows - history);
    const lines = [];
    let line = "";
    for (let at = from; at < probe.total; at += ROWS_PER_CALL) {
      if (at > from) yield;
      const count = Math.min(ROWS_PER_CALL, probe.total - at);
      const part = terminalRows(address, at, count);
      if (!part || part.total !== probe.total || part.rows.length !== count) return null;
      for (const row of part.rows) {
        for (const cell of row.cells) line += cell.text || " ";
        // After resizing, a full-screen TUI can repaint independent rows that still carry wrap flags.
        if (physical || padded || !row.wrapped) {
          lines.push(line);
          line = "";
        }
      }
    }
    if (line) lines.push(line);
    const text = lines.join("\n");
    return padded ? text : normalizeScreen(text);
  } catch {
    return null;
  }
}

export function readView(...args: Parameters<typeof readViewPages>) {
  const pages = readViewPages(...args);
  for (;;) {
    const page = pages.next();
    if (page.done) return page.value;
  }
}

export class ViewTrust {
  mismatches = 0;
  distrustUntil = 0;
  checkedAt = 0;
  checking = false;

  usable(now = Date.now()) {
    return now >= this.distrustUntil;
  }

  due(now = Date.now()) {
    return !this.checking && now - this.checkedAt >= REVALIDATE_MS;
  }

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
