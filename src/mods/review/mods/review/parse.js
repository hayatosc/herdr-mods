// Parsers for git and gh output, and other pure helpers the view needs.

export const LOG_FORMAT = "%H%x1f%h%x1f%s%x1f%an%x1f%cr%x1e";

/** `git log --format=LOG_FORMAT` → [{ hash, short, subject, author, when }], newest first. */
export function parseLog(out) {
  return out
    .split("\x1e")
    .map((r) => r.replace(/^\n/, ""))
    .filter(Boolean)
    .map((r) => {
      const [hash, short, subject, author, when] = r.split("\x1f");
      return { hash, short, subject, author, when };
    });
}

/** `git worktree list --porcelain` → [{ path, branch, head, bare, detached }]. */
export function parseWorktrees(out) {
  const list = [];
  let cur = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice(9), branch: null, head: null, bare: false, detached: false };
      list.push(cur);
    } else if (!cur) continue;
    else if (line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (line.startsWith("HEAD ")) cur.head = line.slice(5);
    else if (line === "bare") cur.bare = true;
    else if (line === "detached") cur.detached = true;
  }
  return list.filter((w) => !w.bare);
}

/** `git grep -n -z` (path\0line\0text) → [{ path, line, text }]. */
export function parseGrep(out, limit = 200) {
  const hits = [];
  for (const record of out.split("\n")) {
    if (!record) continue;
    const [path, line, ...text] = record.split("\0");
    if (!text.length) continue;
    hits.push({ path, line: Number(line), text: text.join("\0").trim() });
    if (hits.length >= limit) break;
  }
  return hits;
}

/** The commits a pick spans: base (the older one's parent, or null for a root) and the newer tip. */
export function commitRange(log, from, to) {
  const a = log.findIndex((c) => c.hash === from),
    b = log.findIndex((c) => c.hash === to);
  if (a < 0 || b < 0) return null;
  const newer = log[Math.min(a, b)],
    older = log[Math.max(a, b)];
  return {
    tip: newer.hash,
    older: older.hash,
    count: Math.abs(a - b) + 1,
    label: a === b ? newer.short : `${older.short}..${newer.short}`,
  };
}

/** Words of a command template, honouring "double" and 'single' quotes, with {file} and {line} filled. */
export function templateArgv(template, values) {
  const words = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(template))) words.push(m[1] ?? m[2] ?? m[3]);
  return words.map((w) => w.replace(/\{(\w+)\}/g, (all, k) => (k in values ? String(values[k]) : all)));
}

// --- pull requests ----------------------------------------------------------------

export const PR_FIELDS =
  "number,title,url,body,state,isDraft,headRefName,headRefOid,baseRefName,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,comments,reviews,author,isCrossRepository";

export const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(last:100){nodes{isResolved isOutdated path line startLine originalLine originalStartLine diffSide comments(first:50){nodes{author{login} body createdAt diffHunk}}}}}}}`;

function checkStatus(c) {
  if (c.__typename === "StatusContext" || c.state) {
    const s = (c.state ?? "").toUpperCase();
    return s === "SUCCESS" ? "success" : s === "PENDING" || s === "EXPECTED" ? "pending" : "failure";
  }
  const status = (c.status ?? "").toUpperCase(),
    conclusion = (c.conclusion ?? "").toUpperCase();
  if (status && status !== "COMPLETED") return status === "IN_PROGRESS" ? "running" : "pending";
  if (["SUCCESS", "NEUTRAL"].includes(conclusion)) return "success";
  if (["SKIPPED", "STALE"].includes(conclusion)) return "skipped";
  return "failure";
}

/** `{owner, name}` from a PR URL. */
export function repoOfUrl(url) {
  const m = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(url ?? "");
  return m ? { owner: m[1], name: m[2] } : null;
}

/** One view of a PR from `gh pr view --json PR_FIELDS` and (optionally) the threads query's JSON. */
export function parsePr(view, threads = null) {
  const login = (a) => a?.login ?? "ghost";
  const checks = (view.statusCheckRollup ?? []).map((c) => ({ name: c.name ?? c.context ?? "check", status: checkStatus(c) }));
  const cards = [];
  for (const r of view.reviews ?? []) {
    const verdict = { APPROVED: "approved", CHANGES_REQUESTED: "requested changes", DISMISSED: "dismissed" }[r.state];
    if (!r.body?.trim() && !verdict) continue;
    cards.push({
      kind: "review",
      author: login(r.author),
      anchor: verdict ?? "review",
      body: r.body ?? "",
      at: r.submittedAt ?? "",
      replies: [],
    });
  }
  for (const c of view.comments ?? []) {
    cards.push({ kind: "comment", author: login(c.author), anchor: "comment", body: c.body ?? "", at: c.createdAt ?? "", replies: [] });
  }
  const nodes = threads?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
  for (const t of nodes) {
    const [root, ...rest] = t.comments?.nodes ?? [];
    if (!root) continue;
    const end = t.line ?? t.originalLine,
      start = t.startLine ?? t.originalStartLine ?? end;
    const where = end ? (start && start !== end ? `${t.path}:${start}-${end}` : `${t.path}:${end}`) : t.path;
    cards.push({
      kind: "finding",
      author: login(root.author),
      anchor: where + (t.diffSide === "LEFT" ? " (removed)" : ""),
      body: root.body ?? "",
      at: root.createdAt ?? "",
      resolved: Boolean(t.isResolved),
      outdated: Boolean(t.isOutdated),
      snippet: root.diffHunk ?? null,
      path: t.path,
      line: end ?? null,
      replies: rest.map((r) => ({ author: login(r.author), body: r.body ?? "", at: r.createdAt ?? "" })),
    });
  }
  cards.sort((a, b) => (b.at > a.at ? 1 : b.at < a.at ? -1 : 0));
  return {
    number: view.number,
    title: view.title ?? "",
    url: view.url ?? "",
    body: view.body ?? "",
    state: view.state === "MERGED" ? "merged" : view.state === "CLOSED" ? "closed" : "open",
    draft: Boolean(view.isDraft),
    head: view.headRefName ?? "",
    headOid: view.headRefOid ?? "",
    base: view.baseRefName ?? "",
    fork: Boolean(view.isCrossRepository),
    author: login(view.author),
    merge: view.mergeable === "CONFLICTING" ? "conflicting" : view.mergeStateStatus === "BLOCKED" ? "blocked" : "clean",
    decision: view.reviewDecision ?? null,
    checks,
    cards,
  };
}

/** "3 failing · 12 passed · 1 running" for a PR's checks. */
export function checksSummary(checks) {
  const n = (s) => checks.filter((c) => c.status === s).length;
  return [
    [n("failure"), "failing"],
    [n("running") + n("pending"), "running"],
    [n("success"), "passed"],
    [n("skipped"), "skipped"],
  ]
    .filter(([count]) => count)
    .map(([count, word]) => `${count} ${word}`)
    .join(" · ");
}
