// The core's grid (`hc read`) is the only faithful screen text: an attached
// view can hold a different width than the core, so its rows wrap elsewhere.
// terminalRows() is still exact enough to tell that nothing changed, which
// lets an idle conversation skip the process spawn.

const ROWS_PER_CALL = 128;
const REVALIDATE_MS = 3000;

export const HISTORY_LINES = 400;

export function hcReadText(stdout) {
  try {
    const text = JSON.parse(stdout)?.text;
    if (typeof text === "string") return text;
  } catch {
    // Older cores print plain text.
  }
  return stdout ?? "";
}

/** A cheap signature of the view's visible rows, or null without an attached view. */
export function viewFingerprint(terminalRows, address, screenRows) {
  if (!terminalRows || !screenRows) return null;
  try {
    const probe = terminalRows(address, 0, 0);
    if (!probe || !Number.isSafeInteger(probe.total)) return null;
    const from = Math.max(0, probe.total - screenRows);
    let text = String(probe.total);
    for (let at = from; at < probe.total; at += ROWS_PER_CALL) {
      const part = terminalRows(address, at, Math.min(ROWS_PER_CALL, probe.total - at));
      if (!part) return null;
      for (const row of part.rows) {
        text += "\n";
        for (const cell of row.cells) text += cell.text;
      }
    }
    return text;
  } catch {
    return null;
  }
}

/** Whether a read can be skipped: the view shows the same rows and the last read is recent. */
export function screenUnchanged(previous, fingerprint, now = Date.now()) {
  return Boolean(previous && fingerprint != null && previous.fingerprint === fingerprint && now - previous.at < REVALIDATE_MS);
}

/** Resolves to { text } or { error }. */
export async function readScreen(hc, address, history = 0) {
  try {
    const res = await hc(["read", "--json", "--lines", String(history), address]);
    if (res.code === 0) return { text: hcReadText(res.stdout) };
    return { error: (res.stderr || res.stdout || "hc read failed").trim() };
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}
