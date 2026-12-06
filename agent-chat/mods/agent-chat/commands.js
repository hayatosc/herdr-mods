import { nativeCommandItems } from "./native-commands.js";
import { launchSessionOptions, piResourceArgs } from "./launch-options.js";
import { pythonHelper } from "./python-helper.js";

export const AGENT_LABELS = {
  claude: "Claude Code",
  codex: "Codex",
  copilot: "GitHub Copilot",
  grok: "Grok Build",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  pi: "Pi",
  generic: "Terminal",
};

const COMMAND_ALIASES = {
  "/clear": "new clear reset fresh restart context",
  "/compact": "compact summarize shrink compress context",
  "/model": "model llm switch change thinking reasoning effort depth level",
  "/effort": "thinking reasoning effort depth level",
  "/plan": "plan design architecture spec",
  "/review": "review diff pr code audit",
  "/resume": "resume history sessions switch load",
  "/status": "status cost usage info stats session",
  "/new": "new clear reset fresh restart context",
  "/thinking": "thinking reasoning effort depth level",
  "/sessions": "resume history sessions switch load",
  "/session": "status cost usage info stats session",
};

const BUILTIN_DEFS = {
  grok: [
    ["/model", "interactive", null, "Select the current and default Grok model"],
    ["/context", "interactive", null, "Inspect context-window usage"],
    ["/session-info", "interactive", null, "Inspect the current Grok session"],
  ],
  copilot: [
    ["/model", "interactive", null, "Select the model for this session"],
    ["/permissions", "interactive", null, "Review this session’s permission mode"],
    ["/context", "immediate", null, "Inspect context-window usage"],
    ["/usage", "immediate", null, "Show local CLI activity and session usage"],
    ["/help", "interactive", null, "Open Copilot’s keyboard reference"],
  ],
  claude: [
    ["/clear", "immediate", null, "Clear conversation history and start a fresh session", true],
    ["/compact", "immediate", "<instructions>", "Compact conversation context with optional focus instructions"],
    ["/model", "interactive", "<model>", "Select or switch the active Claude model"],
    ["/effort", "interactive", "<level>", "Adjust reasoning effort level"],
    ["/plan", "immediate", "<task>", "Enter plan mode or request a step-by-step plan"],
    ["/cost", "interactive", null, "Show token usage and session cost"],
    ["/context", "immediate", null, "Inspect current context window breakdown"],
    ["/review", "immediate", "<pr|target>", "Review code changes or a pull request"],
    ["/mcp", "interactive", null, "Manage and inspect MCP server connections"],
    ["/login", "interactive", null, "Authenticate or switch Claude account"],
    ["/help", "interactive", null, "Show available commands and shortcuts"],
    ["/status", "interactive", null, "Show version, model, account, and session status"],
    ["/permissions", "interactive", null, "View or update tool permission rules"],
    ["/resume", "interactive", "<session>", "Resume a previous Claude Code session"],
    ["/rename", "args", "<name>", "Rename the current session", false, true],
    ["/diff", "immediate", null, "View current git diff"],
    ["/memory", "interactive", null, "Edit CLAUDE.md memory files"],
    ["/init", "immediate", null, "Initialize project CLAUDE.md guide"],
    ["/doctor", "immediate", null, "Diagnose Claude Code environment health"],
    ["/fast", "interactive", null, "Review fast mode and its usage charges"],
    ["/config", "interactive", null, "Open Claude Code configuration"],
    ["/list-agents", "immediate", null, "List available subagents"],
    ["/hooks", "interactive", null, "Inspect configured hooks"],
  ],
  codex: [
    ["/new", "interactive", null, "Choose where to start a new Codex conversation"],
    ["/clear", "immediate", null, "Clear chat history and start fresh", true],
    ["/compact", "immediate", null, "Summarize and compact the current thread"],
    ["/model", "interactive", "<model>", "Choose model and reasoning effort"],
    ["/plan", "immediate", "<task>", "Switch to plan mode"],
    ["/review", "interactive", "<instructions>", "Choose a review preset or provide review instructions"],
    ["/diff", "interactive", null, "Show git diff of workspace changes"],
    ["/permissions", "interactive", null, "Configure workspace sandbox permissions"],
    ["/status", "immediate", null, "Display session status, model, and usage limits"],
    ["/mcp", "immediate", null, "List and inspect connected MCP servers"],
    ["/init", "immediate", null, "Create an AGENTS.md file in the workspace"],
    ["/resume", "interactive", "<session>", "Resume a previous Codex session"],
    ["/mention", "interactive", null, "Open Codex’s native mention picker"],
    ["/subagents", "interactive", null, "Switch or inspect active subagents"],
    ["/copy", "immediate", null, "Copy last assistant response"],
  ],
  antigravity: [
    ["/plan", "immediate", "<task>", "Complex task planning mode before execution"],
    ["/compact", "immediate", null, "Compact and summarize conversation context"],
    ["/goal", "args", "<goal>", "Run thoroughly until the full goal is achieved", false, true],
    ["/schedule", "args", "<spec>", "Schedule a recurring cron job or one-shot timer", false, true],
    ["/browser", "args", "<task>", "Web browsing and interactive app automation", false, true],
    ["/effort", "interactive", "<level>", "Select a reasoning effort level for the current model"],
    ["/grill-me", "immediate", "<topic>", "Interactive interview to resolve design decisions"],
    ["/teamwork", "args", "<task>", "Coordinate multiple autonomous agents in parallel", false, true],
    ["/learn", "immediate", null, "Persist learned setup/correction for future tasks"],
    ["/boost", "args", "<task>", "Deep thinking, multiple perspectives, and strict verification", false, true],
    ["/model", "interactive", "<model>", "Enter a model name or browse available models"],
    ["/new", "immediate", null, "Start a fresh conversation", true],
    ["/clear", "immediate", null, "Clear conversation history", true],
    ["/help", "interactive", null, "Show available commands and shortcuts"],
    ["/usage", "interactive", null, "Show model quota usage"],
    ["/skills", "interactive", null, "Browse the skills available in this session"],
    ["/settings", "interactive", null, "Open Antigravity settings"],
    ["/mcp", "interactive", null, "Manage MCP tools and servers"],
    ["/swarm", "immediate", "<task>", "Manage or start an agent swarm"],
    ["/artifact", "interactive", null, "Browse conversation artifacts"],
  ],
  opencode: [
    ["/new", "immediate", null, "Start a new OpenCode session", true],
    ["/clear", "immediate", null, "Clear session and start fresh", true],
    ["/compact", "immediate", null, "Compact conversation context"],
    ["/model", "interactive", null, "Browse available models"],
    ["/models", "interactive", null, "Browse available models"],
    ["/agents", "interactive", null, "Switch agent profile"],
    ["/skills", "interactive", null, "Select a skill to add to the prompt"],
    ["/sessions", "interactive", null, "List and resume sessions"],
    ["/undo", "immediate", null, "Undo the last turn and file edits"],
    ["/redo", "immediate", null, "Redo previously undone turn"],
    ["/init", "immediate", null, "Generate AGENTS.md for project"],
    ["/help", "interactive", null, "Show OpenCode help and keybindings"],
    ["/review", "immediate", "<target>", "Review current changes"],
    ["/thinking", "interactive", null, "Select a reasoning variant for the current model"],
    ["/effort", "interactive", null, "Select a reasoning variant for the current model"],
    ["/variants", "interactive", null, "Select a variant for the current model"],
    ["/connect", "interactive", null, "Connect an API provider"],
    ["/editor", "interactive", null, "Open prompt in external editor"],
    ["/status", "interactive", null, "Show session and provider status"],
  ],
  pi: [
    ["/model", "interactive", "<model>", "Enter a model ID or browse available models"],
    ["/thinking", "interactive", "<level>", "Select the thinking level for this session"],
    ["/compact", "immediate", "<focus>", "Compact conversation history"],
    ["/new", "immediate", null, "Start a new Pi session", true],
    ["/resume", "interactive", null, "Resume a saved session"],
    ["/tree", "interactive", null, "Navigate conversation tree and branches"],
    ["/fork", "interactive", null, "Choose a previous message to fork from"],
    ["/session", "immediate", null, "Inspect current session details and tokens"],
    ["/settings", "interactive", null, "Configure Pi agent settings"],
    ["/name", "args", "<name>", "Show or set the session name"],
    ["/export", "immediate", "<path>", "Export the session as HTML or JSONL"],
    ["/copy", "immediate", null, "Copy last message to clipboard"],
    ["/reload", "immediate", null, "Reload extensions, skills, and prompts"],
    ["/hotkeys", "immediate", null, "Show keyboard shortcuts"],
    ["/login", "interactive", null, "Log in to provider account"],
    ["/logout", "interactive", null, "Choose a stored provider login to remove"],
    ["/clone", "immediate", null, "Duplicate the current conversation"],
    ["/import", "args", "<path>", "Import a saved Pi session", false, true],
    ["/mcp", "interactive", null, "Inspect and configure MCP servers"],
    ["/trust", "interactive", null, "Review or change this folder’s saved trust setting"],
    ["/changelog", "immediate", null, "Show Pi release notes"],
    ["/bug", "interactive", "<description>", "Open a private bug report for the Pi developers"],
    ["/scoped-models", "interactive", null, "Enable or disable scoped models"],
    ["/quit", "immediate", null, "Exit Pi"],
  ],
  // An OSC status identifies a custom agent but says nothing about its slash
  // commands. Typed input still reaches it; do not reset local history on a
  // guessed /new or /clear.
  generic: [],
};

export function slashCommandsDisabled(agent, argv) {
  return agent === "claude" && Boolean(launchSessionOptions(agent, argv).slashCommandsDisabled);
}

export function getStaticCommands(agent) {
  const key = AGENT_LABELS[agent] ? agent : "generic";
  const defs = BUILTIN_DEFS[key] ?? BUILTIN_DEFS.generic;
  const commands = defs.map((d) => {
    const [name, mode, argHint, description, resetsSession = false, requiresArgs = false] = d;
    return {
      id: `builtin:${name}`,
      name,
      dispatch: name,
      ...(key === "opencode" && name === "/model" ? { nativeCommand: "/models" } : {}),
      ...(key === "pi" && name === "/thinking" ? { alias: "/effort" } : {}),
      ...(key === "claude" && name === "/effort" ? { alias: "/thinking" } : {}),
      category: "builtin",
      mode,
      requiresArgs: Boolean(requiresArgs),
      argHint: argHint ?? null,
      description,
      keywords: COMMAND_ALIASES[name] ?? "",
      resetsSession: Boolean(resetsSession),
      badge: mode === "interactive" ? "interactive" : null,
    };
  });
  return commands.concat(nativeCommandItems(key));
}

export function discoversCommands(agent) {
  return Boolean(AGENT_LABELS[agent] && !["generic", "copilot", "grok"].includes(agent));
}

export function parseSlashDraft(text, selection) {
  if (selection.start !== selection.end) return null;
  const cursor = selection.end;
  const before = text.slice(0, cursor);
  const token = before.match(/(?:^|\s)([/$])([^\s/\\]*)$/u);
  if (!token) return null;
  const [, prefix, query] = token;
  const tail = text.slice(cursor).match(/^\S*/u)[0];
  if (/[/\\]/.test(tail) || (prefix === "$" && /^\d/.test(query + tail))) return null;
  const start = cursor - query.length - 1;
  const inline = Boolean(text.slice(0, start).trim());
  return {
    prefix, query, start, end: cursor + tail.length,
    skillsOnly: prefix === "$" || inline,
    inline,
  };
}

export function matchArmedCommand(text, catalog) {
  const head = text.trimStart().split(/\s/, 1)[0];
  const exact = catalog.find(item => item.dispatch === head);
  if (exact) return exact;
  const alias = catalog.find(item => item.alias === head);
  return alias ? { ...alias, dispatch: head, nativeCommand: alias.dispatch } : null;
}

export function terminalCommandText(item, text) {
  return item.nativeCommand ? item.nativeCommand + text.slice(item.dispatch.length) : text;
}

function commandRank(item, query) {
  const name = item.name.replace(/^[/$]/, "").normalize("NFC").toLowerCase();
  if (name === query) return 0;
  if (item.alias === "/" + query) return 0.5;
  if (name.startsWith(query)) return 1;
  if (name.split(/[-_:]/).some((word) => word.startsWith(query))) return 2;
  if (name.includes(query)) return 3;
  if (`${item.description} ${item.keywords ?? ""}`.toLowerCase().includes(query)) return 4;
  let at = 0;
  for (const char of name) {
    if (char === query[at]) at++;
  }
  return at === query.length ? 5 : Infinity;
}

export function filterCommands(catalog, draft) {
  const items = draft.skillsOnly
    ? catalog.filter((item) => item.category === "skill" && (!draft.inline || item.dispatch.startsWith("$")))
    : catalog;
  const query = draft.query.normalize("NFC").toLowerCase();
  if (!query) return items;
  return items.map((item) => ({ item, rank: commandRank(item, query) }))
    .filter((row) => Number.isFinite(row.rank))
    .sort((a, b) => a.rank - b.rank || a.item.name.localeCompare(b.item.name))
    .map((row) => row.item);
}

export const DISCOVERY_PY = String.raw`import fnmatch, glob, json, os, re, sys

REQ = json.loads(sys.argv[1])
AGENT = REQ.get("agent") or "generic"
CWD = REQ.get("cwd") or ""
CONFIG_KEYS = ("HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "PI_SUBAGENT_CHILD", "PI_SUBAGENT_DEPTH", "PI_SUBAGENTS_HERDR_BRIDGE",
               "PI_GOAL_GLOBAL_SETTINGS_FILE", "PI_GOAL_SETTINGS_FILE", "BILI_CONFIG_FILE")
config = {k: os.environ.get(k, "") for k in CONFIG_KEYS}
argv = REQ.get("argv") or []
pid = REQ.get("pid")
if isinstance(pid, int) and pid > 0:
    try:
        with open(f"/proc/{pid}/environ", "rb") as stream:
            # Missing values in the process environment must not inherit an override from hc.
            fields = dict(entry.split(b"=", 1) for entry in stream.read().split(b"\0") if b"=" in entry)
            config = {key: os.fsdecode(fields.get(os.fsencode(key), b"")) for key in CONFIG_KEYS}
    except OSError:
        pass
home = config["HOME"] or config["USERPROFILE"] or os.path.expanduser("~")

def home_path(path):
    return os.path.join(home, path[2:]) if path.startswith("~/") else path

def configured(key, fallback):
    return os.path.abspath(os.path.join(CWD, home_path(config.get(key) or fallback)))

pi_dir = configured("PI_CODING_AGENT_DIR", "~/.pi/agent")
codex_dir = configured("CODEX_HOME", "~/.codex")
claude_dir = configured("CLAUDE_CONFIG_DIR", "~/.claude")
opencode_dir = os.path.join(configured("XDG_CONFIG_HOME", "~/.config"), "opencode")

def read_head(path, limit=8192):
    try:
        with open(path, "r", errors="replace") as f:
            return f.read(limit)
    except Exception:
        return ""

def parse_frontmatter(text):
    name, desc = None, ""
    if not text.startswith("---"):
        lines = [l.strip() for l in text.splitlines() if l.strip() and not l.strip().startswith("#")]
        return None, (lines[0][:140] if lines else "")
    m = re.match(r"^---\s*\n([\s\S]*?)\n---", text)
    if not m:
        return None, ""
    fm = m.group(1)
    lines = fm.splitlines()
    i = 0
    while i < len(lines):
        line = lines[i]
        mn = re.match(r"^name:\s*(.+?)\s*$", line)
        if mn:
            name = mn.group(1).strip().strip("'\"")
            i += 1
            continue
        md = re.match(r"^description:\s*(.*)$", line)
        if md:
            val = md.group(1).strip()
            if val in (">", ">-", "|", "|-"):
                parts = []
                i += 1
                while i < len(lines) and (lines[i].startswith((" ", "\t")) or not lines[i].strip()):
                    if lines[i].strip():
                        parts.append(lines[i].strip())
                    i += 1
                desc = " ".join(parts)
                continue
            desc = val.strip("'\"")
            i += 1
            continue
        i += 1
    return name, re.sub(r"\s+", " ", desc).strip()[:160]

def is_excluded(path, excludes):
    path = os.path.abspath(path).replace("\\", "/")
    folder = path.rsplit("/", 1)[0]
    excluded = False
    for prefix, pattern in excludes:
        if prefix == "!":
            if any(fnmatch.fnmatchcase(value, pattern) for value in (path, folder, folder + "/")):
                excluded = True
        elif path == pattern or path.startswith(pattern.rstrip("/") + "/"):
            excluded = prefix == "-"
    return excluded

def pi_settings(directory):
    try:
        with open(os.path.join(directory, "settings.json"), encoding="utf8") as stream:
            data = json.load(stream)
            return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}

def pi_skill_paths(directory, settings):
    paths, rules = [], []
    for spec in settings.get("skills") or []:
        if not isinstance(spec, str) or not spec:
            continue
        prefix = spec[0] if spec[0] in ("!", "-", "+") else ""
        value = spec[1:] if prefix else spec
        path = os.path.abspath(os.path.join(directory, home_path(value))).replace("\\", "/")
        if prefix in ("!", "-", "+"):
            rules.append((prefix, path))
        if prefix in ("", "+"):
            paths.extend([path] if prefix == "+" else glob.glob(path, recursive=True))
    return paths, rules

def scan_skills(dirs, dispatch_prefix="/", excludes=None, badge="skill"):
    excludes = excludes or []
    seen = set()
    out = []
    for base in dirs:
        base = home_path(base)
        if os.path.isfile(base) and base.lower().endswith(".md"):
            markdown = [base]
        elif os.path.isfile(os.path.join(base, "SKILL.md")):
            markdown = [os.path.join(base, "SKILL.md")]
        else:
            markdown = sorted(glob.glob(os.path.join(base, "*", "SKILL.md")))
        for md in markdown:
            if is_excluded(md, excludes):
                continue
            folder = os.path.basename(os.path.dirname(md))
            source = read_head(md)
            if AGENT == "antigravity" and source.startswith("---"):
                header = source.split("\n---", 1)[0]
                if re.search(r"^disable-slash-command:\s*true\s*$", header, re.M | re.I):
                    continue
            fm_name, desc = parse_frontmatter(source)
            sname = fm_name or folder
            dispatch = dispatch_prefix + sname
            if dispatch in seen:
                continue
            seen.add(dispatch)
            display = ("/" + sname) if dispatch_prefix == "$" else dispatch
            row = {
                "id": f"skill:{dispatch}",
                "name": display,
                "dispatch": dispatch,
                "category": "skill",
                "mode": "args",
                "requiresArgs": True,
                "argHint": "<prompt>",
                "description": desc or f"Skill ({sname})",
                "keywords": f"skill {sname} {dispatch}",
                "badge": ("→ " + dispatch) if dispatch_prefix == "$" else badge,
            }
            out.append(row)
    return out

def scan_markdown_prompts(dirs, dispatch_prefix="/", recursive=False):
    seen = set()
    out = []
    for base in dirs:
        base = home_path(base)
        if AGENT == "pi" and os.path.isfile(base) and base.lower().endswith(".md"):
            paths, base = [base], os.path.dirname(base)
        else:
            pattern = os.path.join(base, "**", "*.md") if recursive else os.path.join(base, "*.md")
            paths = sorted(glob.glob(pattern, recursive=recursive))
        for md in paths:
            rel = os.path.relpath(md, base).replace("\\", "/")
            stem = rel[:-3] if rel.endswith(".md") else rel
            if stem.upper() == "README":
                continue
            cname = stem.replace("/", ":")
            fm_name, desc = parse_frontmatter(read_head(md))
            if AGENT != "pi" and not recursive and fm_name and ":" not in cname:
                cname = fm_name
            dispatch = dispatch_prefix + cname
            if dispatch in seen:
                continue
            seen.add(dispatch)
            out.append({
                "id": f"prompt:{dispatch}",
                "name": dispatch,
                "dispatch": dispatch,
                "category": "prompt",
                "mode": "args",
                "requiresArgs": False,
                "argHint": "<args>",
                "description": desc or f"Custom command ({cname})",
                "keywords": f"prompt command {cname} {dispatch}",
                "badge": "→ " + dispatch if dispatch_prefix != "/" else "prompt",
            })
    return out

def pi_extension_files(path):
    if os.path.isfile(path):
        return [path] if path.endswith((".ts", ".js", ".mjs", ".cjs")) else []
    return sorted(f for ext in ("ts", "js", "mjs", "cjs") for name in ("*.", "*/index.")
                  for f in glob.glob(os.path.join(path, name + ext)))

def package_resources(scopes):
    packages = {}
    for directory, settings in scopes:
        for spec in settings.get("packages") or []:
            options = spec if isinstance(spec, dict) else {}
            source = options.get("source", spec)
            if not isinstance(source, str):
                continue
            if source.startswith("npm:"):
                match = re.fullmatch(r"npm:((?:@[\w.-]+/)?[\w.-]+)(?:@[^/]+)?", source)
                if not match:
                    continue
                ident = "npm:" + match[1]
                base = os.path.join(directory, "npm", "node_modules", match[1])
            elif re.match(r"(?:git:|https?://|git@)", source):
                continue
            else:
                base = os.path.realpath(os.path.join(directory, home_path(source)))
                ident = base
            if options.get("autoload") is False:
                if ident in packages:
                    packages[ident][1].append(options)
            else:
                packages[ident] = (base, [options])
    resources = {"extensions": [], "skills": [], "prompts": []}
    for base, filters in packages.values():
        if os.path.isfile(base):
            resources["extensions"].append((base, os.path.dirname(base)))
            continue
        try:
            manifest = json.loads(read_head(os.path.join(base, "package.json"), 262144)).get("pi")
        except (TypeError, ValueError, AttributeError):
            manifest = None
        for kind in resources:
            patterns = manifest.get(kind, []) if isinstance(manifest, dict) else [kind]
            if not isinstance(patterns, list):
                continue
            files = {}
            for pattern in patterns:
                if not isinstance(pattern, str) or not pattern or pattern[0] in "!-":
                    continue
                for path in glob.glob(os.path.join(base, pattern.removeprefix("+")), recursive=True):
                    if kind == "extensions":
                        paths = pi_extension_files(path)
                    elif os.path.isfile(path):
                        paths = [path] if path.endswith(".md") else []
                    elif kind == "skills":
                        paths = glob.glob(os.path.join(path, "**", "SKILL.md"), recursive=True)
                    else:
                        paths = glob.glob(os.path.join(path, "*.md"))
                    for file in paths:
                        rel = os.path.relpath(file, base).replace(os.sep, "/")
                        files[rel] = file
            def permitted(relative, rules):
                if not isinstance(rules, list) or not rules:
                    return False
                parts = relative.split("/")
                paths = ["/".join(parts[:i]) for i in range(1, len(parts)+1)]
                allowed = not any(isinstance(r, str) and r and r[0] not in ("!", "-") for r in rules)
                for rule in rules:
                    if not isinstance(rule, str) or not rule:
                        continue
                    sign = rule[0] if rule[0] in "!+-" else ""
                    value = (rule[1:] if sign else rule).removeprefix("./").rstrip("/")
                    if any(path == value if sign in ("+", "-") else fnmatch.fnmatchcase(path, value) for path in paths):
                        allowed = sign not in ("!", "-")
                return allowed
            for relative, file in files.items():
                if permitted(relative, patterns) and all(kind not in group or permitted(relative, group[kind]) for group in filters):
                    resources[kind].append((file, base) if kind == "extensions" else file)
    return resources

def pi_module(entry, base):
    # Follow local imports from installed entry points only. An unrelated JS
    # file in the same package can be an example, a test or another agent.
    todo, visited = [entry], set()
    boundary = os.path.realpath(base)
    while todo and len(visited) < 128:
        path = os.path.realpath(todo.pop())
        if path in visited or os.path.commonpath([path, boundary]) != boundary:
            continue
        visited.add(path)
        try:
            if os.path.getsize(path) > 1024*1024:
                continue
        except OSError:
            continue
        source = read_head(path, 1024*1024)
        yield source
        refs = re.findall(r"""(?:\bfrom\s*|\bimport\s*)["'](\.\.?/[^"']+)["']""", source)
        # pi-subagents exposes separate host-bridge, child and interactive
        # entry points. Its bundle hashes change on every release.
        if (os.path.basename(boundary) == "pi-subagents" and path == os.path.realpath(entry)
                and "process.env[HERDR_PI_MODE_ENV]" in source and "process.env.PI_SUBAGENT_CHILD" in source):
            if config["PI_SUBAGENTS_HERDR_BRIDGE"] != "1" and config["PI_SUBAGENT_CHILD"] != "1":
                target = re.search(r"""process\.env\.PI_SUBAGENT_CHILD\s*===\s*"1"\s*\?\s*void 0\s*:\s*\(await import\(["'](\./[^"']+)["']\)""", source)
                if target:
                    refs.append(target[1])
        for ref in refs:
            local = os.path.join(os.path.dirname(path), ref)
            if not os.path.isfile(local) and local.endswith(".js") and os.path.isfile(local[:-3] + ".ts"):
                local = local[:-3] + ".ts"
            if os.path.isfile(local) and local.endswith((".js", ".ts", ".mjs", ".cjs")):
                todo.append(local)

def pi_package_commands(name, entry):
    # These packages register commands from declarative tables and local
    # configuration. Never import an extension into a second Pi process.
    if name == "pi-goal-x" and "registerGoalCommands(core)" in read_head(entry):
        if config["PI_SUBAGENT_CHILD"] == "1" or (config["PI_SUBAGENT_DEPTH"].isdigit() and int(config["PI_SUBAGENT_DEPTH"]) > 0):
            return
        source = read_head(os.path.join(os.path.dirname(entry), "goal-controls.ts"), 65536)
        table = re.search(r"export const GOAL_COMMANDS = (\[.*?\]) as const", source, re.S)
        reserved = re.search(r'PI_COMMAND_ROOTS = new Set\("([^"]+)"', source)
        if not table or not reserved:
            return
        try:
            rows = json.loads(re.sub(r",\s*\]$", "]", table[1]))
            aliases = {}
            for file in (os.path.join(home, config["PI_GOAL_GLOBAL_SETTINGS_FILE"] or os.path.join(pi_dir, "pi-goal-x-settings.json")),
                         os.path.join(CWD, config["PI_GOAL_SETTINGS_FILE"] or ".pi/pi-goal-x-settings.json")):
                if os.path.isfile(file):
                    aliases.update(json.loads(read_head(file, 262144)).get("commands", {}))
            routes = {}
            for ident, _, desc in rows:
                paths = aliases.get(ident, [ident])
                if not isinstance(paths, list) or len(paths) > 16:
                    return
                for path in paths:
                    path = " ".join(path.strip().removeprefix("/").split())
                    if not re.fullmatch(r"[a-z][a-z0-9_-]*(?: [a-z][a-z0-9_-]*)*", path):
                        return
                    root = path.split()[0]
                    if root in reserved[1].split() or (root == "goal-settings" and ident != root) or (path in routes and routes[path][0] != ident):
                        break
                    routes[path] = (ident, desc)
                else:
                    continue
                # Conflicting control settings cause the package to use its defaults.
                routes = {ident: (ident, desc) for ident, _, desc in rows}
                break
            routes.setdefault("goal-settings", ("goal-settings", "Open goal settings"))
            for path, (_, desc) in sorted(routes.items(), key=lambda item: " " in item[0]):
                yield path.split()[0], desc
        except (TypeError, ValueError, AttributeError):
            return
    elif name == "billion-context" and 'from "./pi-native.js"' in read_head(entry):
        import mmap
        config_dir = os.path.join(configured("XDG_CONFIG_HOME", "~/.config"), "billion-context")
        ref = config["BILI_CONFIG_FILE"]
        file = os.path.join(config_dir, "billion-context.json")
        if ref:
            file = os.path.join(CWD, ref) if "/" in ref or chr(92) in ref or os.path.isfile(os.path.join(CWD, ref)) else os.path.join(config_dir, ref + ".json")
        try:
            options = json.loads(read_head(file, 262144)).get("pi", {}).get("commands") if os.path.isfile(file) else None
            with open(os.path.join(os.path.dirname(entry), "pi-native.js"), "rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as bundle:
                names = re.search(rb"PI_COMMAND_NAMES=(\[[^\]]{1,500}\]);var DEFAULT_PI_COMMANDS=(\[[^\]]{1,500}\])", bundle)
                if not names:
                    return
                allowed, defaults = (json.loads(group) for group in names.groups())
                selected = allowed if options is True else [] if options is False else options if isinstance(options, list) else defaults
                for command in selected:
                    if command not in allowed or not isinstance(command, str):
                        continue
                    lit = re.escape(command.encode())
                    call = re.search(rb'\.has\("' + lit + rb'"\)\)\{.{0,100}?\.registerCommand\("' + lit + rb'",\{description:"([^"\n]{1,240})"', bundle)
                    if call:
                        yield command, call[1].decode(errors="replace")
        except (OSError, ValueError, AttributeError):
            return

def scan_pi_extensions(entries):
    seen = set()
    cmds = []
    immediate_cmds = {"clear", "c", "exit", "tok", "fast", "agy-tools", "agy-models", "agy-agents", "agy-doctor", "agy-tasks", "agy-artifacts", "agy-subagents", "agy-usage"}
    pat = re.compile(r"""\bregisterCommand\s*\(\s*["']([a-zA-Z0-9_:-]+)["']\s*,\s*\{""")
    def registered():
        for entry, base in entries:
            try:
                package = json.loads(read_head(os.path.join(base, "package.json"), 262144)).get("name")
            except (ValueError, AttributeError):
                package = None
            if package in ("pi-goal-x", "billion-context"):
                yield from pi_package_commands(package, entry)
                continue
            for txt in pi_module(entry, base):
                for m in pat.finditer(txt):
                    body = txt[m.end():m.end()+360]
                    dm = re.search(r'description\s*:\s*["\']([^"\'\n]+)["\']', body)
                    yield m.group(1), dm.group(1).strip() if dm else ""
    for cname, description in registered():
        if cname in seen or cname.endswith("-bridge"):
            continue
        seen.add(cname)
        desc = description or f"Extension command ({cname})"
        is_imm = cname in immediate_cmds
        cmds.append({
            "id": f"ext:{cname}",
            "name": f"/{cname}",
            "dispatch": f"/{cname}",
            "category": "extension",
            "mode": "immediate" if is_imm else "args",
            "requiresArgs": False,
            "argHint": None if is_imm else "<args>",
            "description": desc[:160],
            "keywords": f"extension {cname}",
            "resetsSession": False,
            "badge": "ext",
        })
    return cmds

results = []
if AGENT == "claude":
    prompt_dirs = [d for d in [os.path.join(CWD, ".claude/commands") if CWD else "", os.path.join(claude_dir, "commands")] if d]
    skill_dirs = [d for d in [
        os.path.join(CWD, ".claude/skills") if CWD else "",
        os.path.join(CWD, ".agents/skills") if CWD else "",
        os.path.join(claude_dir, "skills"),
        "~/.agents/skills",
    ] if d]
    results.extend(scan_markdown_prompts(prompt_dirs, "/", recursive=True))
    results.extend(scan_skills(skill_dirs, "/"))
elif AGENT == "codex":
    prompt_dirs = [os.path.join(codex_dir, "prompts")]
    skill_dirs = [d for d in [
        os.path.join(CWD, ".agents/skills") if CWD else "",
        os.path.join(codex_dir, "skills"),
        "~/.agents/skills",
    ] if d]
    results.extend(scan_markdown_prompts(prompt_dirs, "/prompts:", recursive=False))
    results.extend(scan_skills(skill_dirs, "$"))
elif AGENT == "antigravity":
    skill_dirs = [d for d in [
        os.path.join(CWD, ".agents/skills") if CWD else "",
        "~/.gemini/antigravity-cli/skills",
        "~/.gemini/skills",
        "~/.agents/skills",
    ] if d]
    # The bundled /skills browser also lists internal skills that the native
    # slash menu omits. Retain its directly invocable built-ins when installed.
    skill_dirs.extend("~/.gemini/antigravity-cli/builtin/skills/" + name
                      for name in ("agy-customizations", "antigravity_guide", "run-workflow"))
    results.extend(scan_skills(skill_dirs, "/"))
elif AGENT == "opencode":
    prompt_dirs = [d for d in [
        os.path.join(CWD, ".opencode/commands") if CWD else "",
        os.path.join(CWD, ".opencode/command") if CWD else "",
        os.path.join(opencode_dir, "commands"),
        os.path.join(opencode_dir, "command"),
    ] if d]
    # OpenCode inserts skills as @mentions via /skills. Only actual commands
    # participate in its slash autocomplete.
    results.extend(scan_markdown_prompts(prompt_dirs, "/", recursive=False))
elif AGENT == "pi":
    user_settings = pi_settings(pi_dir)
    project_dir = os.path.join(CWD, ".pi")
    project_allowed = bool(CWD)
    trust_flags = [flag for flag in argv if flag in ("--approve", "-a", "--no-approve", "-na")]
    if trust_flags:
        project_allowed = trust_flags[-1] in ("--approve", "-a")
    elif CWD:
        try:
            with open(os.path.join(pi_dir, "trust.json"), encoding="utf8") as stream:
                trust = json.load(stream)
        except (ValueError, OSError):
            trust = {}
        folder = os.path.realpath(CWD)
        while isinstance(trust, dict) and folder not in trust and os.path.dirname(folder) != folder:
            folder = os.path.dirname(folder)
        decision = trust.get(folder) if isinstance(trust, dict) else None
        project_allowed = decision if isinstance(decision, bool) else user_settings.get("defaultProjectTrust") != "never"
    project_settings = pi_settings(project_dir) if project_allowed else {}
    def explicit(*keys):
        return [os.path.join(CWD, home_path(value)) for key, value in zip(argv, argv[1:]) if key in keys]
    user_skills, user_filters = pi_skill_paths(pi_dir, user_settings)
    project_skills, project_filters = pi_skill_paths(project_dir, project_settings)
    ext_roots = explicit("--extension", "-e")
    discover_ext = "--no-extensions" not in argv and "-ne" not in argv
    if discover_ext:
        if project_allowed:
            ext_roots.append(os.path.join(project_dir, "extensions"))
        ext_roots.append(os.path.join(pi_dir, "extensions"))
    resources = package_resources([(pi_dir, user_settings), (project_dir, project_settings)])
    entries = [(file, os.path.dirname(file)) for root in ext_roots for file in pi_extension_files(root)]
    if discover_ext:
        entries.extend(resources["extensions"])
    ext_cmds = scan_pi_extensions(entries)
    llama = True
    for settings in (user_settings, project_settings):
        for spec in settings.get("extensions") or []:
            if spec in ("builtin:llama.cpp", "+builtin:llama.cpp", "-builtin:llama.cpp"):
                llama = not spec.startswith("-")
    explicit_llama = any(key in ("--extension", "-e") and value == "builtin:llama.cpp" for key, value in zip(argv, argv[1:]))
    if (llama and discover_ext) or explicit_llama:
        ext_cmds.append({"id": "ext:llama", "name": "/llama", "dispatch": "/llama", "category": "extension",
                         "mode": "args", "requiresArgs": False, "argHint": "<args>",
                         "description": "Manage llama.cpp router models", "badge": "ext", "keywords": "llama.cpp model"})
    prompt_dirs = [d for d in [
        os.path.join(CWD, ".pi/prompts") if project_allowed else "",
        os.path.join(pi_dir, "prompts"),
    ] if d]
    skill_dirs = [d for d in [
        os.path.join(CWD, ".pi/skills") if project_allowed else "",
        os.path.join(CWD, ".agents/skills") if project_allowed else "",
        os.path.join(pi_dir, "skills"),
        "~/.agents/skills",
    ] if d]
    results.extend(ext_cmds)
    prompts = explicit("--prompt-template")
    if "--no-prompt-templates" not in argv and "-np" not in argv:
        prompts.extend(prompt_dirs + resources["prompts"])
    results.extend(scan_markdown_prompts(prompts, "/", recursive=False))
    enabled = project_settings.get("enableSkillCommands", user_settings.get("enableSkillCommands", True))
    if enabled:
        skills = explicit("--skill")
        if "--no-skills" not in argv and "-ns" not in argv:
            skills.extend(project_skills + skill_dirs + user_skills + resources["skills"])
        results.extend(scan_skills(skills, "/skill:", excludes=user_filters + project_filters))

print(json.dumps({"ok": True, "commands": results}, ensure_ascii=False))
`;

const runDiscovery = pythonHelper("commands", DISCOVERY_PY, 6000);


export async function discoverAgentCommands(target, opts = {}) {
  const agent = opts.agent ?? "generic";
  const cwd = opts.cwd || target?.cwd || "";
  if (slashCommandsDisabled(agent, opts.argv)) return { ok: true, agent, items: [], disabled: true };
  const staticItems = getStaticCommands(agent);
  if (!discoversCommands(agent)) {
    return { ok: true, agent, items: staticItems };
  }

  const machine = target?.address?.includes("/") ? target.address.split("/")[0] : null;
  try {
    const argv = agent === "pi" ? piResourceArgs(opts.argv) : [];
    const res = await runDiscovery({ agent, cwd, pid: opts.pid ?? null, argv }, machine);
    if (res.code !== 0) {
      return { ok: false, agent, items: staticItems, error: (res.stderr || res.stdout || "command discovery failed").trim() };
    }
    const parsed = JSON.parse(res.stdout);
    const dynamic = Array.isArray(parsed?.commands) ? parsed.commands : [];
    // A discovered project command carries its own dispatch semantics and
    // description. Prefer it to a name observed only in the native palette.
    const merged = staticItems.filter(item => item.mode !== "passthrough");
    const seenDispatch = new Set(merged.map(item => item.dispatch));
    for (const item of [...dynamic, ...staticItems.filter(item => item.mode === "passthrough")]) {
      if (!item?.dispatch || seenDispatch.has(item.dispatch)) continue;
      seenDispatch.add(item.dispatch);
      merged.push(item);
    }
    return { ok: true, agent, items: merged };
  } catch (e) {
    return { ok: false, agent, items: staticItems, error: String(e?.message ?? e) };
  }
}
