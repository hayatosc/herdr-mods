// Folder listing for the Files panel, with no herdr imports so tests can run it.

export const PER_FOLDER = 500;

export const entryPath = (folder: string, name: string) => (folder ? [folder, name].join("/") : name);

// Each folder prefix crosses the hc exec output boundary only once.
export const LIST_SH = `if [ "$1" = --preview ]; then
  stamp=$(stat -Lc '%y %s %i' -- "$2" 2>/dev/null || stat -Lf '%m %z %i' "$2" 2>/dev/null) || stamp=missing
  printf 'P\\0%s\\0' "$stamp"
  shift 2
fi
skip=0
if [ "$1" = --skip ]; then skip=$2; shift 2; fi
root=$1; shift
top=$(git -C "$root" rev-parse --show-toplevel 2>/dev/null) || top=
printf 'T\\0%s\\0' "$top"
each() {
  d=$root\${rel:+/$rel}
  if [ ! -d "$d" ]; then printf 'X\\0%s\\0' "$rel"; return; fi
  printf 'D\\0%s\\0' "$rel"
  n=0
  for p in "$d"/* "$d"/.[!.]* "$d"/..?*; do
    [ -e "$p" ] || [ -L "$p" ] || continue
    name=\${p##*/}
    [ "$name" = .git ] && continue
    n=$((n+1))
    [ "$n" -le "$skip" ] && continue
    if [ -d "$p" ]; then k=d; else k=f; fi
    printf '%s\\0%s\\0' "$k" "$name"
    [ -z "$top" ] || set -- "$@" "./$name"
    [ "$n" -gt "$((skip+${PER_FOLDER}))" ] && break
  done
  if [ "$#" -gt 0 ]; then
    printf '%s\\0' "$@" | git -C "$d" check-ignore -z --stdin 2>/dev/null
  fi
}
for rel in "$@"; do each; done
exit 0`;

type Entry = { name: string; dir: boolean };
export type Listing = {
  top: string | null;
  folders: Map<string, Entry[]>;
  missing: string[];
  ignored: string[];
  stamp?: string | undefined;
};

/**
 * Parses LIST_SH output. `folders` maps each listed folder to its entries,
 * `missing` lists folders that are gone, and `ignored` holds paths relative to
 * the root that Git ignores.
 */
export function parseListing(stdout: string, requested: Iterable<string>): Listing {
  const fields = stdout.replace(/\r?\n$/, "").split("\0"),
    folders = new Map<string, Entry[]>(),
    ignored: string[] = [],
    missing: string[] = [];
  let stamp: string | undefined,
    top = null,
    folder = "";
  for (const rel of requested) folders.set(rel, []);
  if (fields.pop() !== "") throw new Error("Incomplete directory listing");
  for (let i = 0; i < fields.length;) {
    const tag = fields[i++];
    if (tag?.startsWith("./")) {
      ignored.push(entryPath(folder, tag.slice(2)));
      continue;
    }
    const value = fields[i++];
    if (value === undefined) throw new Error("Incomplete directory listing");
    if (tag === "P") stamp = value;
    else if (tag === "T") top = value || null;
    else if (tag === "D") folder = value;
    else if (tag === "X") {
      missing.push(value);
      folders.delete(value);
    } else if (tag === "d" || tag === "f") folders.get(folder)?.push({ name: value, dir: tag === "d" });
    else throw new Error("Invalid directory listing");
  }
  return { top, folders, missing, ignored, stamp };
}

export const parentOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

function hidden(folder: string, ignored: ReadonlySet<string>) {
  for (let path = folder; path; path = parentOf(path)) if (ignored.has(path)) return true;
  return false;
}

// hc exec carries a bounded reply, and a WSL launch also has to fit the Windows command line.
function* batches(folders: string[], previous?: ReadonlySet<string>): Generator<string[]> {
  if (previous?.size) {
    // The previous ignore list determines read order only. A changed .gitignore must take effect on this refresh.
    const first: string[] = [],
      deferred: string[] = [];
    for (const folder of folders) (hidden(folder, previous) ? deferred : first).push(folder);
    yield* batches(first);
    yield* batches(deferred);
    return;
  }
  let batch: string[] = [];
  let length = 0;
  for (const folder of folders) {
    const size = folder.length + (folder.match(/'/g)?.length ?? 0) * 4 + 3;
    if (batch.length && (batch.length >= 16 || length + size > 12000)) {
      yield batch;
      batch = [];
      length = 0;
    }
    batch.push(folder);
    length += size;
  }
  if (batch.length) yield batch;
}

export async function collectListing(
  folders: string[],
  hideIgnored: boolean,
  read: (batch: string[], skip: number) => Promise<Listing>,
  current: () => boolean = () => true,
  previous?: ReadonlySet<string>,
): Promise<Listing> {
  const result: Listing = { top: null, folders: new Map(), missing: [], ignored: [] };
  const expanded = new Set(folders);
  const excluded = new Set<string>();
  let pending = folders;
  for (let skip = 0; pending.length; skip += PER_FOLDER + 1) {
    const more: string[] = [];
    for (const group of batches(pending, hideIgnored && !skip ? previous : undefined)) {
      const batch = group.filter((folder) => !hidden(folder, excluded));
      if (!batch.length) continue;
      const page = await read(batch, skip);
      if (!current()) return result;
      result.top ??= page.top;
      result.stamp ??= page.stamp;
      for (const path of page.missing) {
        result.missing.push(path);
        result.folders.delete(path);
      }
      if (!skip) result.ignored.push(...page.ignored);
      if (hideIgnored && page.top) {
        for (const path of page.ignored) if (expanded.has(path)) excluded.add(path);
      }
      const ignored = new Set(page.ignored);
      for (const [folder, entries] of page.folders) {
        if (hidden(folder, excluded)) continue;
        if (!hideIgnored || !page.top) {
          result.folders.set(folder, entries);
          continue;
        }
        const visible = result.folders.get(folder) ?? [];
        const seen = new Set(visible.map((entry) => entry.name));
        for (const entry of entries) {
          if (seen.has(entry.name) || ignored.has(entryPath(folder, entry.name))) continue;
          visible.push(entry);
          if (visible.length > PER_FOLDER) break;
        }
        result.folders.set(folder, visible);
        if (entries.length > PER_FOLDER && visible.length <= PER_FOLDER) more.push(folder);
      }
    }
    pending = more;
  }
  for (const folder of result.folders.keys()) if (hidden(folder, excluded)) result.folders.delete(folder);
  return result;
}

export function sortEntries<T extends Entry>(entries: T[]): T[] {
  return entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

/** Folders that hold changes, up to the repository root: a conflict wins, then one kind, else modified. */
export function folderMarks(marks: Record<string, string>, top: string): Record<string, string> {
  const stop = top.replace(/\/+$/, "");
  const out: Record<string, string> = Object.create(null);
  for (const [path, mark] of Object.entries(marks)) {
    for (let dir = path.slice(0, path.lastIndexOf("/")); dir.length > stop.length; dir = dir.slice(0, dir.lastIndexOf("/"))) {
      const seen = out[dir];
      out[dir] = !seen || seen === mark ? mark : seen === "U" || mark === "U" ? "U" : "M";
    }
  }
  return out;
}
