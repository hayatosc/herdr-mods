// The navigator's tree: entries grouped into collapsible directories, flattened to rows.

/**
 * entries: [{ path, change? }] where change is { status, add, del, binary }.
 * open(dirPath) says whether a directory is expanded.
 * Returns rows: { key, depth, name, dir?: path, path?: file path, open?, change?, add, del, changed }.
 * A directory with a single child directory is shown as one row, "a/b".
 */
export function treeRows(entries, open) {
  const root = { dirs: new Map(), files: [] };
  for (const entry of entries) {
    const parts = entry.path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
      node = node.dirs.get(part);
    }
    node.files.push({ name: parts[parts.length - 1], entry });
  }
  const sums = new Map();
  const sum = (node) => {
    if (sums.has(node)) return sums.get(node);
    let add = 0, del = 0, changed = false;
    for (const d of node.dirs.values()) { const s = sum(d); add += s.add; del += s.del; changed ||= s.changed; }
    for (const f of node.files) {
      if (!f.entry.change) continue;
      add += f.entry.change.add; del += f.entry.change.del; changed = true;
    }
    const s = { add, del, changed };
    sums.set(node, s);
    return s;
  };
  const rows = [];
  const walk = (node, prefix, depth) => {
    const dirs = [...node.dirs.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (let [name, child] of dirs) {
      let path = prefix + name;
      while (child.dirs.size === 1 && !child.files.length) {
        const [[next, grand]] = child.dirs.entries();
        name += "/" + next; path += "/" + next; child = grand;
      }
      const s = sum(child), expanded = open(path, s.changed);
      rows.push({ key: `d:${path}`, depth, name, dir: path, open: expanded, ...s });
      if (expanded) walk(child, path + "/", depth + 1);
    }
    for (const f of [...node.files].sort((a, b) => a.name.localeCompare(b.name))) {
      const c = f.entry.change;
      rows.push({ key: `f:${f.entry.path}`, depth, name: f.name, path: f.entry.path, change: c ?? null,
        add: c?.add ?? 0, del: c?.del ?? 0, changed: Boolean(c) });
    }
  };
  walk(root, "", 0);
  return rows;
}

/** Directories that contain `path`, outermost first ("a", "a/b"). */
export function parentsOf(path) {
  const parts = path.split("/").slice(0, -1), out = [];
  for (let i = 1; i <= parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

/** Subsequence fuzzy score of `query` in `text` (lower is better), or -1 when absent. */
export function fuzzyScore(query, text) {
  const q = query.toLowerCase(), s = text.toLowerCase();
  if (!q) return 0;
  const direct = s.indexOf(q);
  if (direct >= 0) return direct + (s.lastIndexOf("/") < direct ? 0 : 10000);
  let at = 0, gaps = 0, last = -1;
  for (const ch of q) {
    const i = s.indexOf(ch, at);
    if (i < 0) return -1;
    if (last >= 0) gaps += i - last - 1;
    last = i; at = i + 1;
  }
  return 100000 + gaps;
}
