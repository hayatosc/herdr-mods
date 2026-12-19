import { exec, readTextFile, type ExecResult } from "herdr";
import { gitRoot } from "../../../../shared/git-root.ts";
import { gitPage } from "../../../../shared/git-page.ts";
import { HEAD_SH, parseHead } from "../../../../shared/text-head.ts";
import { field, parseResponse } from "../../../../shared/decode.ts";
import { diffPages, parseNumstat, type FileFormat } from "../../../../shared/git-diff.ts";
import { parseNameStatus, snapshotArgs } from "./diff.ts";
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
  empty: string | null = null;
  constructor(root: string, on: string | null) {
    this.root = root;
    this.on = on;
  }

  git(args: string[], timeout = 60000) {
    return exec("git", [...READ, ...args], { cwd: this.root, on: this.on, timeout });
  }

  static async open(cwd: string, on: string | null) {
    const root = await gitRoot(exec, cwd, on);
    return root ? new Repo(root, on) : null;
  }

  async branch() {
    const r = await this.git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (r.code === 0) return r.stdout.trim();
    const h = await this.git(["rev-parse", "--short", "HEAD"]);
    return h.code === 0 ? `detached ${h.stdout.trim()}` : "no commits";
  }

  async resolve(ref = "HEAD") {
    const r = await this.git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  async snapshot() {
    const r = await this.git(snapshotArgs, 120000);
    return ok(r, "snapshot").trim();
  }

  async emptyTree() {
    return (this.empty ??= ok(await this.git(["hash-object", "-t", "tree", "--stdin"]), "empty tree").trim());
  }

  async defaultBase() {
    const sym = await this.git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    const candidates = [sym.code === 0 ? sym.stdout.trim() : null, "origin/main", "origin/master", "main", "master"];
    for (const ref of candidates.filter(Boolean)) {
      if (ref && (await this.resolve(ref))) return ref;
    }
    return null;
  }

  async mergeBase(ref: string) {
    const r = await this.git(["merge-base", "--", ref, "HEAD"]);
    return ok(r, `merge-base ${ref}`).trim();
  }

  diff(base: string, tree: string, format: FileFormat, consume: (chunk: string) => void, pause: () => Promise<unknown>) {
    return diffPages(
      format,
      async (from) => {
        const cursor = from ? ["--skip-to=" + from] : [];
        const args = ["diff", format, "-z", "--no-renames", ...cursor, base, tree, "--"];
        return ok(await this.git(gitPage(args, this.on)), "diff " + format);
      },
      consume,
      pause,
    );
  }

  async files(base: string, tree: string, pause: () => Promise<unknown>) {
    const files = new Map<string, { path: string; status: string; add: number; del: number; binary: boolean }>();
    const file = (path: string) => {
      let item = files.get(path);
      if (!item) {
        item = { path, status: "", add: 0, del: 0, binary: false };
        files.set(path, item);
      }
      return item;
    };
    await Promise.all([
      this.diff(
        base,
        tree,
        "--name-status",
        (chunk) => {
          for (const { path, status } of parseNameStatus(chunk)) file(path).status = status;
        },
        pause,
      ),
      this.diff(
        base,
        tree,
        "--numstat",
        (chunk) => {
          for (const [path, stats] of Object.entries(parseNumstat(chunk))) Object.assign(file(path), stats);
        },
        pause,
      ),
    ]);
    return [...files.values()];
  }

  async fileDiff(base: string, tree: string, path: string, full: boolean) {
    const r = await this.git(
      gitPage(
        [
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
        ],
        this.on,
        true,
      ),
    );
    return ok(r, "diff");
  }

  async log(limit = 300) {
    const r = await this.git(["log", `--format=${LOG_FORMAT}`, "-n", String(limit)]);
    return r.code === 0 ? parseLog(r.stdout) : [];
  }

  async parentOf(hash: string) {
    return (await this.resolve(hash + "^")) ?? this.emptyTree();
  }

  async branches() {
    const r = await this.git(["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads", "refs/remotes"]);
    return r.code === 0 ? r.stdout.split("\n").filter((b) => b && !b.endsWith("/HEAD") && b !== "origin") : [];
  }

  async worktrees() {
    const r = await this.git(["worktree", "list", "--porcelain", "-z"]);
    return r.code === 0 ? parseWorktrees(r.stdout) : [];
  }

  async listFiles(tree: string | null | undefined, pause: () => Promise<unknown>) {
    const files: string[] = [];
    await this.diff(
      await this.emptyTree(),
      tree ?? (await this.snapshot()),
      "--name-only",
      (chunk) => files.push(...chunk.slice(0, -1).split("\0")),
      pause,
    );
    return files;
  }

  async readFile(path: string, revision?: string) {
    if (!revision) {
      try {
        return await readTextFile(`${this.root}/${path}`, { on: this.on });
      } catch (error) {
        if (!String(error).includes("exceeds 1 MiB")) throw error;
        const reply = await this.git(["-c", `alias.herdr-preview=!f() {\n${HEAD_SH}\n}; f`, "herdr-preview", "./" + path]);
        const head = parseHead(ok(reply, "preview")).text;
        return head.includes("\0") ? "\0" : { prefix: head };
      }
    }
    const blob = revision + ":" + path;
    const size = await this.git(["cat-file", "-s", blob]);
    if (size.code || Number(size.stdout) > 1_048_576) return null;
    const file = await this.git(["cat-file", "blob", blob]);
    return file.code ? null : file.stdout;
  }

  async grep(query: string) {
    const r = await this.git(gitPage(["grep", "-n", "-z", "-I", "-i", "-F", "--untracked", "--max-count=20", "-e", query], this.on), 15000);
    return r.code === 1 ? [] : parseGrep(ok(r, "grep"));
  }

  async aheadBehind(oid: string) {
    const r = await this.git(["rev-list", "--left-right", "--count", `HEAD...${oid}`]);
    if (r.code !== 0) return null;
    const [ahead = 0, behind = 0] = r.stdout.trim().split(/\s+/).map(Number);
    return { ahead, behind };
  }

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
    const data = parseResponse(view.stdout, "pull request");
    const parsed = parsePr(data),
      repo = repoOfUrl(parsed.url);
    let pr = parsed,
      threadError: string | null = null;
    if (repo) {
      try {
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
        );
        const threads = parseResponse(ok(t, "gh api"), "review threads");
        if (!Array.isArray(field(threads, "data", "repository", "pullRequest", "reviewThreads", "nodes")))
          throw new Error("Missing review threads in GitHub response");
        pr = parsePr(data, threads);
      } catch (e) {
        threadError = e instanceof Error ? e.message : String(e);
      }
    }
    const sync = pr.headOid ? await this.aheadBehind(pr.headOid) : null;
    return { pr: { ...pr, sync, threadError } };
  }
}
