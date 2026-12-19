type Change = { add: number; del: number; status: string; binary?: boolean };
type Changed = Change & { path: string };
type Entry = { path: string; change?: Change | null };
type Totals = { add: number; del: number; changed: boolean };
type Folder = Totals & { dirs: Map<string, Folder>; files: Row[] };
type Row = Totals & { key: string; depth: number; name: string } & (
    | { dir: string; open: boolean; path?: never; change?: never }
    | { path: string; change: Change | null; dir?: never; open?: never }
  );

function folder(): Folder {
  return { dirs: new Map(), files: [], add: 0, del: 0, changed: false };
}

export async function buildTree(entries: Iterable<Entry | Changed>, pause: () => Promise<unknown>) {
  const root = folder(),
    folders = [root];
  let count = 0;
  for (const entry of entries) {
    if (++count % 2048 === 0) await pause();
    const { path } = entry,
      change = "status" in entry ? entry : entry.change;
    const parts = path.split("/");
    const name = parts.pop() ?? "";
    let node = root;
    for (const part of parts) {
      let child = node.dirs.get(part);
      if (!child) {
        child = folder();
        folders.push(child);
        node.dirs.set(part, child);
      }
      if (change) {
        child.add += change.add;
        child.del += change.del;
        child.changed = true;
      }
      node = child;
    }
    node.files.push({
      key: path,
      path,
      name,
      depth: 0,
      change: change ?? null,
      add: change?.add ?? 0,
      del: change?.del ?? 0,
      changed: Boolean(change),
    });
  }
  for (const dir of folders) {
    dir.files.sort((a, b) => a.name.localeCompare(b.name));
    if (dir.dirs.size > 1) dir.dirs = new Map([...dir.dirs].sort(([a], [b]) => a.localeCompare(b)));
    count += dir.files.length + dir.dirs.size;
    if (count > 4096) {
      await pause();
      count = 0;
    }
  }

  return (open: (path: string, changed: boolean) => boolean) => {
    const rows: Row[] = [];
    const walk = (node: Folder, prefix: string, depth: number): void => {
      for (let [name, child] of node.dirs) {
        while (child.dirs.size === 1 && !child.files.length) {
          const first = child.dirs.entries().next();
          if (first.done) break;
          const [next, grand] = first.value;
          name += "/" + next;
          child = grand;
        }
        const path = prefix + name,
          { add, del, changed } = child;
        const expanded = open(path, changed);
        rows.push({ key: path + "/", depth, name, dir: path, open: expanded, add, del, changed });
        if (expanded) walk(child, path + "/", depth + 1);
      }
      for (const row of node.files) {
        row.depth = depth;
        rows.push(row);
      }
    };
    walk(root, "", 0);
    return rows;
  };
}

export class NavigatorTree {
  expanded = new Map<string, boolean>();
  tree?: Awaited<ReturnType<typeof buildTree>>;
  visible?: Row[] | undefined;
  paths?: string[];
  changes?: Changed[];
  async index(paths: string[], changes: Changed[], pause: () => Promise<unknown>) {
    if (this.paths === paths && this.changes === changes) return;
    function* entries() {
      const byPath = new Map<string, Changed>();
      for (const f of changes) byPath.set(f.path, f);
      for (const path of paths) yield byPath.get(path) ?? { path };
    }
    await this.load(entries(), pause);
    this.paths = paths;
    this.changes = changes;
  }
  set(path: string, value: boolean) {
    if (this.expanded.get(path) === value) return;
    this.expanded.set(path, value);
    this.visible = undefined;
  }
  rows(initial: boolean) {
    return (this.visible ??= this.tree?.((path) => this.expanded.get(path) ?? initial) ?? []);
  }
  async load(entries: Iterable<Entry | Changed>, pause: () => Promise<unknown>) {
    this.tree = await buildTree(entries, pause);
    this.visible = undefined;
  }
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
    last = i + ch.length - 1;
    at = last + 1;
  }
  return 100000 + gaps;
}

export async function matchingPaths(paths: string[], query: string, resume: () => Promise<boolean>, changes: { path: string }[] = []) {
  const limit = query.length >= 2 ? 12 : 40;
  const best: { path: string; score: number }[] = [];
  for (const source of [paths, changes]) {
    const listed = new Set(best.map((item) => item.path));
    for (let i = 0; i < source.length; i += 2048) {
      if (i && !(await resume())) return [];
      for (const item of source.slice(i, i + 2048)) {
        const path = typeof item === "string" ? item : item.path;
        if (listed.has(path)) continue;
        const score = fuzzyScore(query, path);
        if (score >= 0) best.push({ path, score });
      }
      best.sort((a, b) => a.score - b.score);
      if (best.length > limit) best.length = limit;
    }
  }
  return best.map((item) => item.path);
}
