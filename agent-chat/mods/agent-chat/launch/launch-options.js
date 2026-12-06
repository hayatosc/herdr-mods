// CMD, node and native launchers pass the executable or script before the
// harness options. A prompt following -- is literal, even when it names a flag.
const CODEX_VALUE_OPTIONS = new Set([
  "-c", "--config", "--enable", "--disable", "--remote", "--remote-auth-token-env",
  "-i", "--image", "-m", "--model", "--local-provider", "-p", "--profile", "-s",
  "--sandbox", "-C", "--cd", "--add-dir", "-a", "--ask-for-approval",
]);

const VALUE_OPTIONS = {
  claude: new Set(["--model", "--permission-mode", "--system-prompt", "--append-system-prompt", "--session-id", "--settings"]),
  copilot: new Set(["-p", "--prompt", "-i", "--interactive", "-n", "--name", "-C", "--model", "--agent", "--add-dir",
    "--attachment", "--context", "--reasoning-effort", "--mode", "--log-dir", "--log-level", "--additional-mcp-config"]),
  grok: new Set(["-m", "--model", "--cwd", "--agent", "--agents", "--add-dir", "--allow", "--deny", "--disallowed-tools",
    "--tools", "--debug-file", "--leader-socket", "--json-schema", "--max-turns", "--output-format", "--prompt-file",
    "--prompt-json", "--permission-mode", "--reasoning-effort", "--effort", "--rules", "--sandbox", "--system-prompt-file",
    "--system-prompt-override", "--system-prompt", "--worktree-ref", "--ref"]),
  antigravity: new Set(["--model", "--agent", "--effort", "--settings", "--add-dir", "--project", "--mode", "--prompt", "--prompt-interactive", "-i"]),
  opencode: new Set(["--model", "-m", "--agent", "--prompt", "--port", "--hostname", "--variant"]),
  pi: new Set(["--provider", "--model", "--api-key", "--system-prompt", "--append-system-prompt", "--mode", "--tools", "-t", "--name", "-n", "--models", "--thinking", "--extension", "-e", "--skill", "--theme", "--prompt-template"]),
};

// Send only resource switches to command discovery. Positional prompts and
// values of unrelated options (including credentials) stay in the terminal.
export function piResourceArgs(argv) {
  if (!Array.isArray(argv) || !argv.length) return [];
  const switches = new Set(["--no-extensions", "-ne", "--no-prompt-templates", "-np", "--no-skills", "-ns",
    "--no-approve", "-na", "--approve", "-a", "--no-mcp"]);
  const resources = new Set(["--extension", "-e", "--prompt-template", "--skill"]);
  const values = new Set([...VALUE_OPTIONS.pi, "--session", "--session-id", "--session-dir", "--fork", "--exclude-tools", "-xt", "--use-theme", "--tui-mode"]);
  const start = /(?:^|[/\\])(?:node|bun|deno)(?:\.exe)?$/i.test(argv[0]) ? 2 : 1;
  const args = [];
  for (let i = start; i < argv.length && argv[i] !== "--"; i++) {
    if (typeof argv[i] !== "string") continue;
    const eq = argv[i].indexOf("=");
    const key = eq < 0 ? argv[i] : argv[i].slice(0, eq);
    if (switches.has(key)) args.push(key);
    if (!values.has(key)) continue;
    const value = eq >= 0 ? argv[i].slice(eq + 1) : argv[++i];
    if (resources.has(key) && typeof value === "string" && value) args.push(key, value);
  }
  return args;
}

const SESSION_UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export function launchSessionOptions(agent, argv) {
  const options = { isResumed: false };
  if (!Array.isArray(argv) || !argv.length) return options;
  const stop = argv.indexOf("--");
  const end = stop < 0 ? argv.length : stop;
  const runtime = /(?:^|[/\\])(?:node|bun|deno)(?:\.exe)?$/i.test(argv[0]);
  const start = runtime ? 2 : 1;
  const pi = [];
  let grokNewId;
  for (let i = start; i < end; i++) {
    const arg = argv[i];
    if (typeof arg !== "string") continue;
    const equals = arg.indexOf("=");
    const key = equals < 0 ? arg : arg.slice(0, equals);
    const value = () => equals < 0 ? (i + 1 < end ? argv[++i] : null) : arg.slice(equals + 1);
    if (agent === "codex") {
      if (CODEX_VALUE_OPTIONS.has(key)) {
        value();
      } else if (!arg.startsWith("-")) {
        if (options.isResumed) {
          if (SESSION_UUID.test(arg)) options.launchSessionId = arg.toLowerCase();
          break;
        }
        if (arg !== "resume") break;
        options.isResumed = true;
      } else if (options.isResumed && key === "--last") {
        break; // A following positional value is the prompt for the latest session.
      }
      continue;
    }
    if (!VALUE_OPTIONS[agent]) break;
    if (VALUE_OPTIONS[agent].has(key)) {
      value();
      continue;
    }
    if (agent === "grok") {
      if (key === "--session-id" || key === "-s") {
        const id = value();
        if (SESSION_UUID.test(id)) grokNewId = id.toLowerCase();
      } else if (["--resume", "-r", "--continue", "-c"].includes(key)) {
        options.isResumed = true;
        const id = equals >= 0 ? arg.slice(equals + 1) : argv[i + 1];
        if (["--resume", "-r"].includes(key) && i + (equals < 0 ? 1 : 0) < end && SESSION_UUID.test(id)) {
          options.launchSessionId = id.toLowerCase();
        }
      }
    } else if (agent === "copilot") {
      if (key === "--config-dir") options.copilotConfigDir = value();
      else if (key === "--connect") options.copilotRemote = true;
      else if (arg === "--continue") options.isResumed = true;
      else if (["--resume", "-r", "--session-id"].includes(key)) {
        const id = equals < 0 ? (i + 1 < end ? argv[i + 1] : null) : arg.slice(equals + 1);
        options.isResumed = true;
        if (SESSION_UUID.test(id)) options.launchSessionId = id.toLowerCase();
      }
    } else if (agent === "pi") {
      if (["--session", "--session-id", "--session-dir"].includes(key)) {
        const selected = value();
        if (selected) pi.push(key, selected);
      } else if (["--no-session", "--continue", "-c", "--resume", "-r"].includes(arg)) pi.push(arg);
    } else if (agent === "claude" && arg === "--disable-slash-commands") {
      options.slashCommandsDisabled = true;
    } else if (agent === "opencode" && (key === "--session" || key === "-s")) {
      options.openCodeLaunchSession = value() || null;
    } else if (arg === "--continue" || arg === "-c") {
      options.isResumed = true;
    } else if (agent === "claude" && (key === "--resume" || key === "-r")) {
      options.isResumed = true;  // Claude accepts a bare flag to open its picker.
      const id = equals < 0 ? (i + 1 < end ? argv[i + 1] : null) : arg.slice(equals + 1);
      if (SESSION_UUID.test(id)) options.launchSessionId = id.toLowerCase();
    } else if (agent === "antigravity" && ["--conversation", "--resume", "-r"].includes(key)) {
      const id = value();
      options.isResumed = Boolean(id);
      if (SESSION_UUID.test(id)) options.launchSessionId = id.toLowerCase();
    }
  }
  if (agent === "pi") options.piSessionArgs = pi;
  if (agent === "grok") {
    if (argv.slice(start, end).includes("--fork-session")) {
      delete options.launchSessionId;
      options.isResumed = false;
    }
    if (grokNewId) options.launchSessionId = grokNewId;
  }
  // A Claude fork starts a different conversation from the --resume source.
  if (agent === "claude" && argv.slice(start, end).includes("--fork-session")) {
    delete options.launchSessionId;
    options.isResumed = false;
  }
  // The readers handle scoped Pi/OpenCode selectors. An explicit selector
  // must not waive freshness for an unrelated session in the same directory.
  return options;
}
