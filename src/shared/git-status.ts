export function changeStatus(xy: string) {
  if (xy.includes("U") || xy === "AA" || xy === "DD") return "U";
  if (xy.includes("D")) return "D";
  return xy === "??" || xy.includes("A") ? "A" : "M";
}

export function worktreeEntries(output: string, limit: number) {
  const rows = new Map<string, string>();
  let untracked = false;
  let limited = false;
  for (let start = 0; start < output.length;) {
    const end = output.indexOf("\0", start);
    if (end < 0) {
      limited = true;
      break;
    }
    const path = output.slice(start + 3, end);
    const xy = output.slice(start, start + 2);
    start = end + 1;
    if (!path) continue;
    const previous = rows.has(path);
    if (!previous && rows.size >= limit) {
      limited = true;
      continue;
    }
    untracked ||= xy === "??";
    // Git reports a staged deletion and a separate untracked row for a replacement.
    rows.set(path, previous ? " M" : xy);
  }
  return { rows, untracked, limited };
}
