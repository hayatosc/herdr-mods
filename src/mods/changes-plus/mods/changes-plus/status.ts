type Stat = { add: number; del: number; binary?: boolean };
export type FileChange = Stat & { path: string; fresh: boolean; status: "A" | "D" | "M" | "U" };

// NUL-terminated porcelain and numstat, both with --no-renames. Paths can contain tabs.
export function changes(entries: string[], results: { code: number; stdout: string; stderr: string }[]): FileChange[] {
  const stats = new Map<string, Stat>();
  for (const result of results) {
    if (result.code !== 0) throw new Error(result.stderr);
    for (const entry of result.stdout.split("\0")) {
      const [a, d, ...parts] = entry.split("\t");
      if (!parts.length) continue;
      const path = parts.join("\t"),
        old = stats.get(path) ?? { add: 0, del: 0 };
      stats.set(path, { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" });
    }
  }
  return entries.map((entry) => {
    const xy = entry.slice(0, 2),
      path = entry.slice(3),
      fresh = xy === "??";
    const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
    const status = conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M";
    return { path, status, fresh, ...(stats.get(path) ?? { add: 0, del: 0 }) };
  });
}
