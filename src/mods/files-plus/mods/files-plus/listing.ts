// Folder listing for the Files panel, with no herdr imports so tests can run it.

export const PER_FOLDER = 500;

// Every process the app starts costs 150-250 ms (more under WSL), so one shell
// lists the root and every expanded folder, finds the repository and asks Git
// which listed paths are ignored. `$1` is the root, the rest are folders
// relative to it ("" is the root itself).
export const LIST_SH = `root=$1; shift
top=$(git -C "$root" rev-parse --show-toplevel 2>/dev/null) || top=
printf 'T\\0%s\\0' "$top"
each() {
  d=$root\${1:+/$1}
  n=0
  for p in "$d"/* "$d"/.[!.]* "$d"/..?*; do
    [ -e "$p" ] || [ -L "$p" ] || continue
    name=\${p##*/}
    [ "$name" = .git ] && continue
    "$2" "$1" "$name" "$p"
    n=$((n+1))
    [ "$n" -gt ${PER_FOLDER} ] && break
  done
}
entry() { if [ -d "$3" ]; then k=d; else k=f; fi; printf '%s\\0%s\\0%s\\0' "$k" "$1" "$2"; }
relpath() { printf '%s\\0' "\${1:+$1/}$2"; }
for rel in "$@"; do
  if [ -d "$root\${rel:+/$rel}" ]; then each "$rel" entry; else printf 'X\\0%s\\0' "$rel"; fi
done
[ -n "$top" ] || exit 0
printf 'I\\0'
for rel in "$@"; do
  [ -d "$root\${rel:+/$rel}" ] && each "$rel" relpath
done | git -C "$root" check-ignore -z --stdin 2>/dev/null
exit 0`;

type Entry = { name: string; dir: boolean };
type Listing = { top: string | null; folders: Map<string, Entry[]>; missing: string[]; ignored: string[] };

/**
 * Parses LIST_SH output. `folders` maps each listed folder to its entries,
 * `missing` lists folders that are gone, and `ignored` holds paths relative to
 * the root that Git ignores.
 */
export function parseListing(stdout: string, requested: Iterable<string>): Listing {
  const fields = stdout.split("\0"),
    folders = new Map<string, Entry[]>(),
    missing: string[] = [];
  let top = null,
    ignored: string[] = [];
  for (const rel of requested) folders.set(rel, []);
  for (let i = 0; i < fields.length;) {
    const tag = fields[i],
      folder = fields[i + 1],
      name = fields[i + 2];
    if (tag === "T") {
      top = fields[i + 1] || null;
      i += 2;
    } else if (tag === "X" && folder !== undefined) {
      missing.push(folder);
      folders.delete(folder);
      i += 2;
    } else if (tag === "d" || tag === "f") {
      if (folder === undefined || !name) break;
      folders.get(folder)?.push({ name, dir: tag === "d" });
      i += 3;
    } else if (tag === "I") {
      ignored = fields.slice(i + 1).filter(Boolean);
      break;
    } else i++;
  }
  return { top, folders, missing, ignored };
}

export const parentOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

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
