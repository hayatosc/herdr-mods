import { exec, readTextFile, type ExecResult } from "herdr";
import { EMPTY_TREE, SNAPSHOT_SH, parseNameStatus, parseNumstat } from "./diff.ts";
import { LOG_FORMAT, PR_FIELDS, THREADS_QUERY, parseGrep, parseLog, parsePr, parseWorktrees, repoOfUrl } from "./parse.ts";

// Reads write nothing under .git but objects: no index refresh, lock or fsmonitor cookie.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

function ok(result: ExecResult, what: string) {
  if (result.code !== 0) throw new Error(`${what}: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}`);
  return result.stdout;
}

export class Repo {
  readonly root: string;
  readonly on: string | null;
  constructor(root: string, on: string | null) {
    this.root = root;
    this.on = on;
  }

  git(args: string[], timeout = 60000) {
    return exec("git", [...READ, ...args], { cwd: this.root, on: this.on, timeout });
  }

  static async open(cwd: string, on: string | null) {
    const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
    if (top.code !== 0) return null;
    return new Repo(top.stdout.trim(), on);
  }

  async branch() {
    const r = await this.git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (r.code === 0) return r.stdout.trim();
    const h = await this.git(["rev-parse", "--short", "HEAD"]);
    return h.code === 0 ? `detached ${h.stdout.trim()}` : "no commits";
  }

  async head() {
    const r = await this.git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  async snapshot() {
    const r = await exec("sh", ["-c", SNAPSHOT_SH], { cwd: this.root, on: this.on, timeout: 120000 });
    return ok(r, "snapshot").trim();
  }

  /** The default branch to compare against: origin's HEAD, else main/master. */
  async defaultBase() {
    const sym = await this.git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    const candidates = [sym.code === 0 ? sym.stdout.trim() : null, "origin/main", "origin/master", "main", "master"];
    for (const ref of candidates.filter(Boolean)) {
      const r = await this.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      if (r.code === 0) return ref;
    }
    return null;
  }

  async mergeBase(ref: string) {
    const r = await this.git(["merge-base", ref, "HEAD"]);
    return ok(r, `merge-base ${ref}`).trim();
  }

  async resolve(ref: string) {
    const r = await this.git(["rev-parse", "--verify", "--quiet", `${ref}^{tree}`]);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /** Changed files between two trees, with line counts. */
  async files(base: string, tree: string) {
    const [names, nums] = await Promise.all([
      this.git(["diff", "--name-status", "-z", "--no-renames", base, tree]),
      this.git(["diff", "--numstat", "-z", "--no-renames", base, tree]),
    ]);
    const stats = parseNumstat(ok(nums, "diff --numstat"));
    return parseNameStatus(ok(names, "diff --name-status")).map((f) => ({ ...f, ...(stats[f.path] ?? { add: 0, del: 0, binary: false }) }));
  }

  async fileDiff(base: string, tree: string, path: string, full: boolean) {
    const r = await this.git([
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      `-U${full ? 1000000 : 3}`,
      base,
      tree,
      "--",
      `:(literal)${path}`,
    ]);
    return ok(r, "diff");
  }

  async log(limit = 300) {
    const r = await this.git(["log", `--format=${LOG_FORMAT}`, "-n", String(limit)]);
    return r.code === 0 ? parseLog(r.stdout) : [];
  }

  /** The tree a commit's diff starts from: its first parent, or the empty tree for a root. */
  async parentOf(hash: string) {
    const r = await this.git(["rev-parse", "--verify", "--quiet", `${hash}^^{commit}`]);
    return r.code === 0 ? r.stdout.trim() : EMPTY_TREE;
  }

  async branches() {
    const r = await this.git(["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads", "refs/remotes"]);
    return r.code === 0 ? r.stdout.split("\n").filter((b) => b && !b.endsWith("/HEAD") && b !== "origin") : [];
  }

  async worktrees() {
    const r = await this.git(["worktree", "list", "--porcelain"]);
    return r.code === 0 ? parseWorktrees(r.stdout) : [];
  }

  /** Every tracked or untracked, non-ignored file. */
  async listFiles(limit = 50000) {
    const r = await this.git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    const files = [...new Set(ok(r, "ls-files").split("\0").filter(Boolean))];
    return { files: files.slice(0, limit), truncated: files.length > limit };
  }

  readFile(path: string) {
    return readTextFile(`${this.root}/${path}`, { on: this.on });
  }

  async grep(query: string) {
    const r = await this.git(["grep", "-n", "-z", "-I", "-i", "-F", "--untracked", "--max-count=20", "-e", query], 15000);
    return r.code === 0 ? parseGrep(r.stdout) : [];
  }

  /** Commits HEAD is ahead and behind `oid`, or null when `oid` isn't here. */
  async aheadBehind(oid: string) {
    const r = await this.git(["rev-list", "--left-right", "--count", `HEAD...${oid}`]);
    if (r.code !== 0) return null;
    const [ahead = 0, behind = 0] = r.stdout.trim().split(/\s+/).map(Number);
    return { ahead, behind };
  }

  /** The branch's pull request through `gh`, or { none } / { error }. */
  async pullRequest() {
    let view;
    try {
      view = await exec("gh", ["pr", "view", "--json", PR_FIELDS], { cwd: this.root, on: this.on, timeout: 30000 });
    } catch (e) {
      return { error: `gh is not available: ${e instanceof Error ? e.message : e}` };
    }
    if (view.code !== 0) {
      const msg = (view.stderr || view.stdout).trim();
      if (/no pull requests? found/i.test(msg)) return { none: true };
      if (/no git remotes|none of the git remotes/i.test(msg)) return { none: true, reason: "This repository has no GitHub remote." };
      if (/gh auth login|not logged/i.test(msg)) return { error: "gh is not logged in: run `gh auth login`." };
      return { error: msg || `gh exited ${view.code}` };
    }
    const data: unknown = JSON.parse(view.stdout);
    const parsed = parsePr(data),
      repo = repoOfUrl(parsed.url);
    let threads: unknown = null;
    if (repo) {
      const t = await exec(
        "gh",
        [
          "api",
          "graphql",
          "-f",
          `query=${THREADS_QUERY}`,
          "-f",
          `owner=${repo.owner}`,
          "-f",
          `name=${repo.name}`,
          "-F",
          `number=${parsed.number}`,
        ],
        { cwd: this.root, on: this.on, timeout: 30000 },
      ).catch(() => null);
      if (t?.code === 0) threads = JSON.parse(t.stdout);
    }
    const pr = threads ? parsePr(data, threads) : parsed;
    const sync = pr.headOid ? await this.aheadBehind(pr.headOid) : null;
    return { pr: { ...pr, sync } };
  }
}
