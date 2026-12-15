import { isRecord } from "../../../../../shared/decode.ts";
type Exec = (
  command: string,
  args: string[],
  opts: { cwd?: string; on?: string | null; timeout: number },
) => Promise<{ code: number; stdout: string; stderr?: string }>;
type Match = { path: string; rank: number };
export function checkedAttachmentPath(path: unknown) {
  if (typeof path !== "string" || !path || /[\x00-\x1f\x7f-\x9f]/u.test(path)) {
    throw new Error("Invalid attachment path.");
  }
  return path;
}

// The picker and OS drops originate on the desktop. hc and local agents run
// inside the selected WSL distribution, whose drive mounts are configurable.
export async function localAttachmentPath(value: unknown, wsl: boolean | string, exec: Exec) {
  const path = checkedAttachmentPath(value);
  if (!wsl || !/^(?:[a-z]:[\\/]|[\\/]{2})/iu.test(path)) return path;
  const result = await exec("wslpath", ["-u", "--", path], { timeout: 5000 });
  const guest = result.stdout?.replace(/\r?\n$/u, "");
  if (result.code !== 0 || !guest?.startsWith("/")) throw new Error("Cannot access this file from WSL.");
  return checkedAttachmentPath(guest);
}

// Git supplies tracked and non-ignored untracked paths. In ordinary folders,
// ripgrep applies .ignore and .gitignore without walking hidden directories.
export async function projectFiles(exec: Exec, cwd: string, on: string | null) {
  const options = { cwd, on, timeout: 8000 };
  let git;
  try {
    git = await exec("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."], options);
  } catch {
    // git is optional for projects that use another VCS.
  }
  let output = git?.stdout || "";
  if (git?.code !== 0) {
    if (git?.code === 128 && (await exec("git", ["rev-parse", "--is-inside-work-tree"], options)).code === 0) {
      throw new Error(git.stderr?.trim() || "Cannot list Git files");
    }
    let files;
    try {
      files = await exec(
        "rg",
        ["--files", "--null", "--no-require-git", "--path-separator", "/", "--glob", "!**/node_modules/**", "--"],
        options,
      );
    } catch {
      throw new Error("File search outside a Git repository requires ripgrep.");
    }
    if (files.code !== 0 && files.code !== 1) throw new Error(files.stderr?.trim() || "Cannot list project files");
    output = files.stdout || "";
  }
  return [...new Set(output.split("\0").filter((path) => path && !/[\x00-\x1f]/u.test(path)))];
}

// Keep mention offsets in the UTF-16 coordinates used by TextareaState.
export function parseFileMention(text: string, selection: { start: number; end: number }) {
  if (selection.start !== selection.end) return null;
  const cursor = selection.end;
  const before = text.slice(0, cursor);
  const quoted = before.match(/(?:^|\s)@"((?:[^"\\\r\n]|\\.)*)$/u);
  if (quoted) {
    const tail = text.slice(cursor).match(/^(?:[^"\\\r\n]|\\.)*"/u)?.[0] ?? text.slice(cursor).match(/^[^\s"]*/u)?.[0] ?? "";
    return {
      prefix: "@",
      query: (quoted[1] ?? "").replace(/\\(["\\])/gu, "$1"),
      start: cursor - (quoted[1] ?? "").length - 2,
      end: cursor + tail.length,
    };
  }
  const match = before.match(/(?:^|\s)@([^\s"]*)$/u);
  if (!match) return null;
  const query = match[1] ?? "";
  const tail = text.slice(cursor).match(/^[^\s"]*/u)?.[0] ?? "";
  return { prefix: "@", query, start: cursor - query.length - 1, end: cursor + tail.length };
}

export function matchingFiles(paths: string[], query: string) {
  const needle = query.normalize("NFC").toLowerCase().replace(/^\.\//u, "");
  const fuzzy = needle.replace(/\s/gu, "");
  const follows = (value: string) => {
    let offset = 0;
    for (const character of fuzzy) {
      const found = value.indexOf(character, offset);
      if (found < 0) return false;
      offset = found + character.length;
    }
    return true;
  };
  const matches: Match[] = [];
  const compare = (a: Match, b: Match | undefined) =>
    !b ? -1 : a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path);
  for (const path of paths) {
    const full = path.normalize("NFC").toLowerCase();
    const name = full.slice(full.lastIndexOf("/") + 1);
    const rank =
      name === needle
        ? 0
        : name.startsWith(needle)
          ? 1
          : full.startsWith(needle)
            ? 2
            : name.includes(needle)
              ? 3
              : full.includes(needle)
                ? 4
                : follows(name)
                  ? 5
                  : follows(full)
                    ? 6
                    : -1;
    if (rank < 0) continue;
    const entry = { path, rank };
    if (matches.length === 24 && compare(entry, matches[23]) >= 0) continue;
    let position = matches.length;
    while (position > 0 && compare(entry, matches[position - 1]) < 0) position--;
    matches.splice(position, 0, entry);
    if (matches.length > 24) matches.pop();
  }
  return matches.map(({ path }) => ({
    id: `file:${path}`,
    name: path,
    category: "file",
    dispatch: mentionText(path),
  }));
}

export function mentionText(path: string) {
  return "@" + (/^[^\s"\\]+$/u.test(path) ? path : JSON.stringify(path));
}

// The files-plus mod (a separate Files panel) and the layout's chat talk through shared
// state: the chat publishes the conversation it shows, the panel posts a path.
// Herdr persists shared state, so a request older than a few seconds is a leftover.
export const CHAT_KEY = "agent-chat.chat";
export const MENTION_KEY = "agent-chat.mention";
const MENTION_FRESH_MS = 5000;

/** The `@` reference for a Files panel request, or null when it is not for `target` now. */
export function panelMention(
  request: unknown,
  target: { address: string; machine: string | null; cwd: string | null } | null,
  now: number,
) {
  if (!isRecord(request) || typeof request.at !== "number") return null;
  if (typeof request?.path !== "string" || !target?.address || request.address !== target.address) return null;
  if (!(Math.abs(now - request.at) < MENTION_FRESH_MS) || (request.on ?? null) !== target.machine) return null;
  const base = target.cwd ? target.cwd.replace(/\/+$/u, "") + "/" : null;
  const path = request.path + "/" === base ? "." : base && request.path.startsWith(base) ? request.path.slice(base.length) : request.path;
  return !path || /[\x00-\x1f\x7f-\x9f]/u.test(path) ? null : mentionText(path);
}
