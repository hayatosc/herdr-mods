import { nativeCommandItems } from "./slash-native.js";
import { launchSessionOptions } from "../launch/launch-options.js";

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
