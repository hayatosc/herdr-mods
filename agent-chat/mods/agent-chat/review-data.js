// Git porcelain -z and --no-renames keep each entry independent of quoting,
// configuration and the terminal's current subdirectory.
const FILE_LIMIT = 1000;
const PATCH_CHARS = 320000;
const PATCH_LINES = 1600;
const LINE_CHARS = 2000;
const QUOTE_CHARS = 3200;

export const READ_GIT = [
  "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false",
  "-c", "diff.autoRefreshIndex=false", "-c", "color.ui=false",
];
export const STATUS_ARGS = ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"];
export const LOG_ARGS = ["log", "-32", "--first-parent", "--no-show-signature", "--no-notes", "-z",
  "--format=%H%x00%s", "HEAD", "--"];

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
// Git index stages present for each unmerged porcelain status.
const mergeScopes = {
  DD: ["Against base"], AU: ["Against ours"], UD: ["Against ours", "Against base"],
  UA: ["Against theirs"], DU: ["Against theirs", "Against base"], AA: ["Against ours", "Against theirs"],
  UU: ["Against ours", "Against theirs", "Against base"],
};
const mergeStage = { "Against base": "--base", "Against ours": "--ours", "Against theirs": "--theirs" };

export function recentCommits(output) {
  const fields = output.split("\0");
  const commits = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (!objectId.test(fields[i])) throw new Error("Git returned an invalid commit ID.");
    commits.push({ sha: fields[i], subject: fields[i + 1] || "(no subject)" });
  }
  return commits;
}

// Read the parent from the real commit header. In a shallow checkout a missing
// parent must surface as unavailable, not as an initial commit adding every file.
export function commitParent(object) {
  const headers = object.split("\n\n", 1)[0];
  const match = /^parent (\w+)$/m.exec(headers);
  if (match && !objectId.test(match[1])) throw new Error("Git returned an invalid parent ID.");
  return match?.[1] ?? null;
}

export function revisionDiff(commit, output, path, ignoreWhitespace = false) {
  if (!objectId.test(commit.sha) || (commit.parent && !objectId.test(commit.parent))) {
    throw new Error("Invalid commit selection.");
  }
  const targets = commit.parent ? ["diff", commit.parent, commit.sha] : ["show", "--root", "--format=", "--no-show-signature", commit.sha];
  return [...targets, "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
    ...(output === "files" ? ["--name-status", "-z"] :
      ["--unified=3", "--submodule=short", ...(ignoreWhitespace ? ["--ignore-all-space"] : [])]),
    "--", ...(path === undefined ? [] : [path])];
}

export function revisionFiles(output, commit) {
  const files = [];
  let start = 0;
  while (start < output.length) {
    if (files.length === FILE_LIMIT) return { files, limited: true };
    const codeEnd = output.indexOf("\0", start);
    const pathEnd = output.indexOf("\0", codeEnd + 1);
    if (codeEnd < 0 || pathEnd < 0) throw new Error("Git returned an incomplete commit file list.");
    const index = output.slice(start, codeEnd);
    const path = output.slice(codeEnd + 1, pathEnd);
    files.push({ path, index, tree: " ", commit, scopes: [`Commit ${commit.sha.slice(0, 9)}`] });
    start = pathEnd + 1;
  }
  return { files, limited: false };
}

export function parseChanges(output) {
  const files = [];
  let start = 0;
  while (start < output.length) {
    const end = output.indexOf("\0", start);
    if (end < 0) throw new Error("Git returned an incomplete file list.");
    if (files.length === FILE_LIMIT) return { files, limited: true };
    const record = output.slice(start, end);
    start = end + 1;
    if (record.length < 4) continue;
    const [index, tree] = record;
    const untracked = index === "?" && tree === "?";
    const parents = mergeScopes[index + tree];
    const conflict = Boolean(parents);
    const scopes = parents ?? [];
    if (!conflict) {
      if (tree !== " ") scopes.push("Working tree");
      if (index !== " " && !untracked) scopes.push("Staged");
    }
    if (scopes.length) files.push({ path: record.slice(3), index, tree, untracked, conflict, scopes });
  }
  return { files, limited: false };
}

export function changeLabel(file) {
  if (file.conflict) return "Conflict";
  if (file.untracked) return "Untracked";
  if (file.scopes.length === 2) return "Staged + modified";
  const status = file.commit || file.scopes[0] === "Staged" ? file.index : file.tree;
  return ({ M: "Modified", A: "Added", D: "Deleted", T: "Type changed" })[status] || "Changed";
}

export function diffArgs(file, scope, ignoreWhitespace = false) {
  if (file.commit) return revisionDiff(file.commit, "patch", file.path, ignoreWhitespace);
  const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
    "--unified=3", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short"];
  if (ignoreWhitespace) args.push("--ignore-all-space");
  if (file.untracked) return [...args, "--no-index", "--", "/dev/null", "./" + file.path];
  if (scope === "Staged") args.push("--cached");
  if (file.conflict && mergeStage[scope]) args.push(mergeStage[scope]);
  return [...args, "--", file.path];
}

export function parsePatch(text) {
  const source = text.slice(0, PATCH_CHARS);
  let limited = source.length < text.length;
  const lines = source.replace(/\n$/, "").split("\n");
  if (limited && !source.endsWith("\n")) lines[lines.length - 1] += "…";
  limited ||= lines.length > PATCH_LINES;
  const hunks = [];
  const metadata = [];
  let hunk = null;
  let oldLine = 0;
  let newLine = 0;
  let added = 0;
  let removed = 0;
  for (const original of lines.slice(0, PATCH_LINES)) {
    let line = original.replace(/\r$/, "");
    if (line.length > LINE_CHARS) {
      line = line.slice(0, LINE_CHARS) + "…";
      limited = true;
    }
    if (line.startsWith("@@")) {
      const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      oldLine = range ? Number(range[1]) : 0;
      newLine = range ? Number(range[2]) : 0;
      hunk = { header: line, rows: [], numbered: Boolean(range), columns: 0 };
      hunks.push(hunk);
    } else if (!hunk) {
      if (line && !/^(diff --|index |--- |\+\+\+ )/.test(line)) metadata.push(line);
    } else {
      const kind = line[0];
      const row = { line, old: "", next: "", kind: "" };
      if (hunk.numbered && (kind === "+" || kind === "-" || kind === " ")) {
        row.kind = kind;
        if (kind !== "+") row.old = String(oldLine++);
        if (kind !== "-") row.next = String(newLine++);
        if (kind === "+") added++;
        if (kind === "-") removed++;
      }
      hunk.rows.push(row);
      hunk.columns = Math.max(hunk.columns, line.replace(/\t/g, "    ").length);
    }
  }
  return { hunks, added, removed, limited, metadata: metadata.join("\n") };
}

export function quoteHunk(path, scope, hunk, range = null) {
  const rows = range ? hunk.rows.slice(range[0], range[1] + 1) : hunk.rows;
  const numbers = (key) => {
    const numbered = rows.filter((row) => row[key]);
    if (!numbered.length) return "";
    const first = numbered[0][key], last = numbered[numbered.length - 1][key];
    return first === last ? first : first + "–" + last;
  };
  const location = range && hunk.numbered ? [["old", numbers("old")], ["new", numbers("next")]]
    .filter(([, value]) => value).map(([key, value]) => key + " " + value).join(", ") : "";
  const content = [hunk.header, ...rows.map((row) => row.line)].join("\n");
  const preview = content.length <= QUOTE_CHARS ? content : content.slice(0, QUOTE_CHARS) + "\n…";
  // Indented Markdown keeps even files containing fences inside the excerpt.
  return `${path} (${[scope.toLowerCase(), location].filter(Boolean).join(", ")})\n\n${preview.split("\n").map((line) => "    " + line).join("\n")}`;
}
