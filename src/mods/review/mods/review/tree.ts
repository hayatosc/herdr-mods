// The navigator's tree: entries grouped into collapsible directories, flattened to rows.

/**
 * entries: [{ path, change? }] where change is { status, add, del, binary }.
 * open(dirPath) says whether a directory is expanded.
 * Returns rows: { key, depth, name, dir?: path, path?: file path, open?, change?, add, del, changed }.
 * A directory with a single child directory is shown as one row, "a/b".
 */
type Change = { add: number; del: number; status: string; binary?: boolean };
type Entry = { path: string; change?: Change | null };
type Folder = { dirs: Map<string, Folder>; files: { name: string; entry: Entry }[] };
type Totals = { add: number; del: number; changed: boolean };
type Row = Totals & { key: string; depth: number; name: string } & (
    | { dir: string; open: boolean; path?: never; change?: never }
    | { path: string; change: Change | null; dir?: never; open?: never }
  );

export function treeRows(entries: Entry[], open: (path: string, changed: boolean) => boolean): Row[] {
  const root: Folder = { dirs: new Map(), files: [] };
  for (const entry of entries) {
    const parts = entry.path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let child = node.dirs.get(part);
      if (!child) {
        child = { dirs: new Map(), files: [] };
        node.dirs.set(part, child);
      }
      node = child;
    }
    node.files.push({ name: parts.at(-1) ?? "", entry });
  }
  const sums = new Map<Folder, Totals>();
  const sum = (node: Folder): Totals => {
    const cached = sums.get(node);
    if (cached) return cached;
    let add = 0,
      del = 0,
      changed = false;
    for (const d of node.dirs.values()) {
      const s = sum(d);
      add += s.add;
      del += s.del;
      changed ||= s.changed;
    }
    for (const f of node.files) {
      if (!f.entry.change) continue;
      add += f.entry.change.add;
      del += f.entry.change.del;
      changed = true;
    }
    const s = { add, del, changed };
    sums.set(node, s);
    return s;
  };
  const rows: Row[] = [];
  const walk = (node: Folder, prefix: string, depth: number): void => {
    const dirs = [...node.dirs.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (let [name, child] of dirs) {
      let path = prefix + name;
      while (child.dirs.size === 1 && !child.files.length) {
        const first = child.dirs.entries().next();
        if (first.done) break;
        const [next, grand] = first.value;
        name += "/" + next;
        path += "/" + next;
        child = grand;
      }
      const s = sum(child),
        expanded = open(path, s.changed);
      rows.push({ key: `d:${path}`, depth, name, dir: path, open: expanded, ...s });
      if (expanded) walk(child, path + "/", depth + 1);
    }
    for (const f of [...node.files].sort((a, b) => a.name.localeCompare(b.name))) {
      const c = f.entry.change;
      rows.push({
        key: `f:${f.entry.path}`,
        depth,
        name: f.name,
        path: f.entry.path,
        change: c ?? null,
        add: c?.add ?? 0,
        del: c?.del ?? 0,
        changed: Boolean(c),
      });
    }
  };
  walk(root, "", 0);
  return rows;
}

/** Directories that contain `path`, outermost first ("a", "a/b"). */
export function parentsOf(path: string): string[] {
  const parts = path.split("/").slice(0, -1),
    out = [];
  for (let i = 1; i <= parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

/** Subsequence fuzzy score of `query` in `text` (lower is better), or -1 when absent. */
export function fuzzyScore(query: string, text: string): number {
  const q = query.toLowerCase(),
    s = text.toLowerCase();
  if (!q) return 0;
  const direct = s.indexOf(q);
  if (direct >= 0) return direct + (s.lastIndexOf("/") < direct ? 0 : 10000);
  let at = 0,
    gaps = 0,
    last = -1;
  for (const ch of q) {
    const i = s.indexOf(ch, at);
    if (i < 0) return -1;
    if (last >= 0) gaps += i - last - 1;
    last = i;
    at = i + 1;
  }
  return 100000 + gaps;
}
