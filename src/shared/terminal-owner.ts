export type Launcher = { kind: "tty" | "shell" | "cmd"; pid: number; app: string; unreported?: true };

const batch = /^(?:[A-Za-z]:[\\/][^"&|<>^%\r\n]+|[\p{L}\p{N}_.-]+)\.(?:cmd|bat)$/iu;
const cmd = /^(?:[A-Za-z]:[\\/](?:[^\\/]+[\\/])*)?cmd\.exe$/iu;
const agents = new Set(["claude", "codex", "copilot", "grok", "opencode", "pi"]);

export function windowsAgent(agent: "codex" | "grok", name?: string | null, program?: string | null) {
  return [name, program].some((path) => path && !path.startsWith("/") && path.split(/[\\/]/u).at(-1)?.toLowerCase() === agent + ".exe");
}

export function terminalLauncher(app: unknown, pid: unknown, name?: unknown, argv?: unknown): Launcher | null {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  // Claude Code can disable the terminal title and leave Herdr without a report.
  const silent = app == null || app === "";
  const key = silent || app === "claude-code" ? "claude" : app;
  if (typeof key !== "string") return null;
  if (!agents.has(key)) return null;
  if (key === "codex" && !name && !argv) return { kind: "tty", pid, app: key };
  const agent = silent ? { pid, app: key, unreported: true as const } : { pid, app: key };
  if (typeof name === "string" && /(?:^|\/)-?(?:sh|bash|dash|zsh|ksh|fish)$/u.test(name)) {
    if (
      silent &&
      !(
        Array.isArray(argv) &&
        argv.slice(1).some((arg) => typeof arg === "string" && /^(?:[^-+]|--(?:rcfile|init-file|commands?)(?:=|$)|-[a-zA-Z]*c)/u.test(arg))
      )
    )
      return null;
    return { kind: "shell", ...agent };
  }
  if (typeof name !== "string" || !cmd.test(name) || !Array.isArray(argv) || !argv.every((s: unknown) => typeof s === "string"))
    return null;
  if (!cmd.test(argv[0] ?? "") || (argv.length !== 3 && !(argv.length === 4 && /^\/d$/iu.test(argv[1] ?? "")))) return null;
  if (!/^\/c$/iu.test(argv.at(-2) ?? "") || !batch.test(argv.at(-1) ?? "")) return null;
  return { kind: "cmd", ...agent };
}

function windowsArgs(line: string) {
  const argv: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === " " || line[i] === "\t") i++;
    if (i >= line.length) break;
    let arg = "",
      quoted = false;
    while (i < line.length && (quoted || !/[ \t]/u.test(line[i] ?? ""))) {
      const start = i;
      while (line[i] === "\\") i++;
      const count = i - start;
      if (line[i] !== '"') {
        arg += line.slice(start, i);
        if (!count) arg += line[i++];
        continue;
      }
      // In Windows arguments a run before a quote emits one slash per pair. An odd remainder escapes the quote.
      arg += "\\".repeat(Math.floor(count / 2));
      i++;
      if (count % 2) arg += '"';
      else if (quoted && line[i] === '"') {
        arg += '"';
        i++;
      } else quoted = !quoted;
    }
    if (quoted) return [];
    argv.push(arg);
  }
  return argv;
}

// An unreadable /proc/<pid>/cwd can hide Codex from Herdr. A shell without job
// control can remain the foreground group leader while waiting for an agent.
const POSIX_OWNER = `
function only_child(parent, kids, child) {
  if ((getline kids < ("/proc/" parent "/task/" parent "/children")) != 1 || split(kids, child, " ") != 1) exit 1
  if (child[1] !~ /^[1-9][0-9]*$/) exit 1
  check(child[1], parent)
  return child[1]
}
function check(who, parent) {
  if ((getline < ("/proc/" who "/stat")) != 1) exit 1
  if ($1 != who || $3 !~ /^[SRD]$/ || (parent && $4 != parent)) exit 1
  if ($5 != group || $6 != session || $7 != tty || $8 != group) exit 1
}
{
  pid=$1; name=$2
  sub(/^.*[)] /, "")
  session=$4; tty=$5; group=$6
  if (!tty || group <= 0) exit 1
  owner=group
  if (shell) {
    if (name !~ /^[(](sh|bash|dash|zsh|ksh|fish)[)]$/ || $1 != "S" || pid != group || $3 != group) exit 1
    owner=only_child(pid)
  } else check(owner, 0)
  if (app == "grok" && ($2 == "(MainThread)" || $2 == "(node)")) {
    launcher="/proc/" owner "/cmdline"
    RS="\\0"
    if ((getline bin < launcher) != 1 || bin !~ /(^|\\/)node$/) exit 1
    if ((getline file < launcher) != 1 || file !~ /(^|\\/)grok$/) exit 1
    RS="\\n"
    owner=only_child(owner)
    if ($2 == "(bwrap)") owner=only_child(owner)
  }
  if ((app == "copilot" && $2 == "(MainThread)") || (app == "grok" && $2 ~ /^[(]grok-/)) {
    cmd="readlink /proc/" owner "/exe"
    if ((cmd | getline bin) != 1) exit 1
    close(cmd)
    if (app == "copilot" ? bin !~ /\\/copilot$/ : bin !~ /\\/grok-[0-9]+([.][0-9]+)+(-[[:alnum:]_.-]+)?$/) exit 1
  } else if ($2 != "(" app ")" && !(app == "opencode" && $2 == "(opencode.exe)")) exit 1
  print owner
  if (launch) {
    RS="\\0"
    while ((getline arg < ("/proc/" owner "/cmdline")) == 1) printf "%s%c", arg, 0
  }
}`;

type Run = (command: string, args: string[], options: { on: string | null; timeout: number }) => Promise<{ code: number; stdout: string }>;

// During reflow, codex-main can spend a minute painting an old slash while
// later keystrokes are already queued. The process leader itself stays asleep.
const CODEX_WAITING = `[ -d /proc/self/task ] || exit 0
seen=
for stat in /proc/"$1"/task/*/stat; do
  read -r id name state rest < "$stat" || continue
  case "$name" in
    '(codex-main)'|'(codex)')
      [ "$state" = S ] || exit 2
      seen=1 ;;
  esac
done
[ -n "$seen" ]`;

export async function codexWaiting(run: Run, pid: number, on: string | null) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const result = await run("sh", ["-c", CODEX_WAITING, "codex", String(pid)], { on, timeout: 2000 });
  return result.code === 0;
}

async function readOwner(run: Run, { pid, kind, app }: Launcher, on: string | null, readLaunch: boolean) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !agents.has(app)) return null;
  if (kind === "cmd") {
    // Herdr reports the batch interpreter even while its child owns the console.
    const fields = readLaunch ? "ProcessId,Name,CommandLine" : "ProcessId,Name";
    const query = [
      '$ErrorActionPreference="Stop"',
      '$c=@(([wmisearcher]"select ' + fields + " from Win32_Process where ParentProcessId=" + pid + '").Get())',
      'if ($c.Count -ne 1 -or $c[0].Name -ine "' + app + '.exe") {exit 1}',
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
      '[string]$c[0].ProcessId+" "+$c[0].Name',
      ...(readLaunch ? ["[Console]::Write([string]$c[0].CommandLine)"] : []),
    ].join("\n");
    const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query], { on, timeout: 3500 }).catch(() => null);
    if (r?.code !== 0) return null;
    const split = readLaunch ? r.stdout.indexOf("\n") : -1;
    const header = split < 0 ? r.stdout : r.stdout.slice(0, split);
    const child = /^([1-9]\d*) ([a-z]+\.exe)$/iu.exec(header.trim());
    if (!child || child[2]?.toLowerCase() !== app + ".exe") return null;
    const owner = Number(child[1]);
    if (!Number.isSafeInteger(owner) || owner === pid) return null;
    return { name: app + ".exe", pid: owner, args: split < 0 ? "" : r.stdout.slice(split + 1) };
  }
  if (kind === "tty" && app !== "codex") return null;
  const shell = kind === "shell";
  const args = [
    "-v",
    "shell=" + Number(shell),
    "-v",
    "app=" + app,
    "-v",
    "launch=" + Number(readLaunch),
    POSIX_OWNER,
    "/proc/" + pid + "/stat",
  ];
  const r = await run("awk", args, { on, timeout: 2000 }).catch(() => null);
  if (r?.code !== 0) return null;
  const end = readLaunch ? r.stdout.indexOf("\n") : -1;
  const header = (end < 0 ? r.stdout : r.stdout.slice(0, end)).trim();
  if (!/^[1-9]\d*$/u.test(header)) return null;
  const owner = Number(header);
  if (!Number.isSafeInteger(owner) || (shell && owner === pid)) return null;
  return { name: app, pid: owner, args: end < 0 ? "" : r.stdout.slice(end + 1) };
}

export async function agentPid(run: Run, launcher: Launcher, on: string | null) {
  return (await readOwner(run, launcher, on, false))?.pid;
}

export async function agentOwner(run: Run, launcher: Launcher, on: string | null, readLaunch = false) {
  const owner = await readOwner(run, launcher, on, readLaunch);
  if (!owner) return null;
  const { name, pid, args } = owner;
  if (launcher.kind === "cmd") {
    const argv = windowsArgs(args);
    if (
      argv.length &&
      argv[0]
        ?.split(/[\\/]/u)
        .at(-1)
        ?.toLowerCase()
        .replace(/\.exe$/u, "") !== launcher.app
    )
      return null;
    return { name, pid, argv };
  }
  return { name, pid, argv: args.endsWith("\0") ? args.slice(0, -1).split("\0") : [] };
}
