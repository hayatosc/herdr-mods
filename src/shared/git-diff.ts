import { REMOTE_PAGE_BYTES } from "./git-page.ts";

export function parseNumstat(out: string) {
  const stats: Record<string, { add: number; del: number; binary: boolean }> = Object.create(null);
  for (const entry of out.split("\0")) {
    const [a, d, ...parts] = entry.split("\t");
    if (!parts.length) continue;
    stats[parts.join("\t")] = { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" };
  }
  return stats;
}

export type FileFormat = "--name-status" | "--numstat" | "--name-only";

export async function diffPages(
  format: FileFormat,
  read: (from: string | null) => Promise<string>,
  consume: (chunk: string) => void,
  pause: () => Promise<unknown>,
) {
  function pathOf(record: string) {
    if (format === "--numstat") return record.slice(record.indexOf("\t", record.indexOf("\t") + 1) + 1);
    return format === "--name-status" ? record.slice(record.indexOf("\0") + 1) : record;
  }
  let from: string | null = null;
  for (;;) {
    const page = await read(from);
    if (from && !page) throw new Error("Git returned no starting path");
    let offset = 0,
      start = 0,
      last = 0,
      count = 0;
    for (;;) {
      let end = page.indexOf("\0", offset);
      if (format === "--name-status" && end >= 0) end = page.indexOf("\0", end + 1);
      if (end < 0) break;
      last = offset;
      offset = end + 1;
      // --skip-to includes the last path of the previous page.
      if (!last && from) {
        if (pathOf(page.slice(0, end)) !== from) throw new Error("Git returned a different starting path");
        start = offset;
      } else if (++count % 2048 === 0) {
        consume(page.slice(start, offset));
        start = offset;
        await pause();
      }
    }
    if (start < offset) consume(page.slice(start, offset));
    // A page can end on a complete record. A UTF-16 unit occupies at most three UTF-8 bytes.
    if (offset === page.length && page.length * 3 < REMOTE_PAGE_BYTES) return;
    const next = pathOf(page.slice(last, offset - 1));
    if (!offset || !next || next === from) throw new Error("Incomplete Git file list");
    from = next;
  }
}
