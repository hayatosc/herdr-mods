import { isRecord } from "../../../../../shared/decode.ts";
import { mentionPath, singleLinePath } from "../../../../../shared/paths.ts";
import { insideCode } from "./transcript-state.ts";
type Result = { code: number; stdout: string; stderr?: string };
export type Exec = (command: string, args: string[], opts: { cwd?: string; on?: string | null; timeout: number }) => Promise<Result>;
type More = (cmd: string[], cwd: string, on: string | null, skip: number) => Promise<Result>;
type Match = { path: string; rank: number };
export function checkedAttachmentPath(path: unknown) {
  if (typeof path !== "string" || !singleLinePath(path)) {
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
export async function projectFiles(exec: Exec, cwd: string, on: string | null, more?: More, pause?: () => Promise<unknown>) {
  const options = { cwd, on, timeout: 8000 };
  async function listing(bin: string, args: string[]) {
    try {
      return await exec(bin, args, options);
    } catch (error) {
      // A remote exec rejects an oversized response before providing any records.
      if (!on || !more) throw error;
      return more([bin, ...args], cwd, on, 0);
    }
  }
  let args = ["ls-files", "-z", "-t", "--cached", "--deleted", "--others", "--exclude-standard", "--", "."];
  let git;
  try {
    git = await listing("git", args);
  } catch {
    // git is optional for projects that use another VCS.
  }
  let output = git?.stdout || "";
  const tagged = git?.code === 0;
  if (!tagged) {
    if (git?.code === 128 && (await exec("git", ["rev-parse", "--is-inside-work-tree"], options)).code === 0) {
      throw new Error(git.stderr?.trim() || "Cannot list Git files");
    }
    args = ["--files", "--null", "--sort", "path", "--no-require-git", "--path-separator", "/", "--glob", "!**/node_modules/**", "--"];
    const files = await listing("rg", args).catch(() => null);
    if (!files || files.code === 127) throw new Error("File search outside a Git repository requires ripgrep.");
    if (files.code && (files.code !== 1 || files.stderr?.trim())) throw new Error(files.stderr?.trim() || "Cannot list project files");
    output = files.stdout || "";
  }
  const paths = new Set<string>();
  let skip = 0;
  while (output) {
    const rows = output.split("\0");
    rows.pop();
    for (const row of rows) {
      if (++skip % 4096 === 0 && pause) await pause();
      const path = tagged ? row.slice(2) : row;
      // --deleted emits an R record after the ordinary cached entry.
      if (tagged && (row[0] === "R" || row[0] === "S")) paths.delete(path);
      else if (singleLinePath(path)) paths.add(path);
    }
    // exec can stop at 8 MiB even on a record boundary. One UTF-16 unit takes at most three UTF-8 bytes.
    if (output.endsWith("\0") && output.length * 3 < 8388608) break;
    if (!more || !rows.length) throw new Error("Incomplete project file list");
    const next = await more([tagged ? "git" : "rg", ...args], cwd, on, skip);
    if (next.code) throw new Error(next.stderr?.trim() || "Cannot continue file search");
    output = next.stdout;
  }
  return [...paths];
}

const boundary = /[\s\u0085、。，．！？：；「」『』（）［］【】〈〉《》…([{]/u;

// Keep mention offsets in the UTF-16 coordinates used by TextareaState.
export function parseFileMention(text: string, selection: { start: number; end: number }) {
  if (selection.start !== selection.end) return null;
  const cursor = selection.end;
  const before = text.slice(0, cursor);
  let start = before.lastIndexOf("@");
  if (start < 0) return null;
  const quoted = before.match(/@"((?:[^"\\\r\n\u0085\u2028\u2029]|\\.)*)$/u);
  if (quoted?.index !== undefined) start = quoted.index;
  while (start > 0 && !boundary.test(before.charAt(start - 1))) start = before.lastIndexOf("@", start - 1);
  if (start < 0) return null;
  const query = before.slice(start + 1);
  if (quoted?.index !== start && (/[\s\u0085"]/u.test(query) || /[^:]:\d+(?:-\d+)?[^\w/\\]*$/u.test(query))) return null;
  if (insideCode(before.slice(0, start))) return null;
  if (quoted?.index === start) {
    const rest = text.slice(cursor).match(/^(?:[^"\\\r\n\u0085\u2028\u2029]|\\.)*"/u)?.[0] ?? "";
    return { query: (quoted[1] ?? "").replace(/\\(["\\])/gu, "$1"), start, end: cursor + rest.length };
  }
  return { query, start, end: cursor };
}

function searchKey(path: string) {
  return path.normalize("NFC").toLowerCase();
}

export function completionEnd(text: string, token: NonNullable<ReturnType<typeof parseFileMention>>, path: string) {
  const { query, end } = token;
  if (!query || end >= text.length || text.charAt(end - 1) === '"') return end;
  const full = searchKey(path);
  let part = searchKey(query).replace(/^\.\//u, "");
  const cluster = /\p{Regional_Indicator}{2}|\S(?:[\p{M}\p{Emoji_Modifier}]|\u200d\S)*/uy;
  cluster.lastIndex = end;
  let matched = end;
  while (part.length < full.length) {
    const next = cluster.exec(text)?.[0];
    if (!next) break;
    part += searchKey(next);
    if (!full.includes(part)) break;
    matched = cluster.lastIndex;
  }
  return end + text.slice(end, matched).replace(/\p{P}+$/u, "").length;
}

export function matchingFiles(paths: string[], query: string) {
  const needle = searchKey(query).replace(/^\.\//u, "");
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
    const full = needle ? searchKey(path) : "";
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

export function panelMention(
  request: unknown,
  target: { address: string; machine: string | null; cwd: string | null } | null,
  now: number,
) {
  if (!isRecord(request) || typeof request.at !== "number") return null;
  if (typeof request?.path !== "string" || !target?.address || request.address !== target.address) return null;
  if (!(Math.abs(now - request.at) < MENTION_FRESH_MS) || (request.on ?? null) !== target.machine) return null;
  const path = mentionPath(request.path, target.cwd);
  return path && mentionText(path);
}
