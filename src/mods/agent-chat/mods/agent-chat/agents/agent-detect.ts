const FIRST_CLASS_MAP: [string, string[]][] = [
  ["antigravity", ["antigravity", "antigravity-cli", "agy"]],
  ["claude", ["claude-code", "claude code", "claude"]],
  ["codex", ["codex"]],
  ["copilot", ["copilot", "github copilot", "github copilot cli"]],
  ["grok", ["grok", "grok build"]],
  ["opencode", ["opencode"]],
  ["pi", ["pi", "pi-agent", "pi-coding-agent"]],
];

// A Node process can exec a different entry point without changing the pane
// or PID. Bind a pending terminal write to its observed launcher and script.
export function foregroundProgram(name: string | null | undefined, argv: string[] | null | undefined) {
  const binary = String(argv?.[0] || name || "")
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    ?.toLowerCase()
    .replace(/\.exe$/, "");
  if (!binary) return null;
  if (!["node", "bun", "deno"].includes(binary) || !argv?.[1]) return binary;
  const args = argv[1].startsWith("-") ? argv.slice(1) : [argv[1]];
  return JSON.stringify([binary, ...args]);
}

/** Maps Herdr and foreground identities to a supported session reader. */
export function detectFirstClassAgent(
  target: { app?: string | null | undefined; program?: { key?: string } | null } | null,
  termMeta: { fgArgv?: string[] | null | undefined; fgName?: string | null | undefined } | null = null,
) {
  const argv = Array.isArray(termMeta?.fgArgv) ? termMeta.fgArgv : [];
  const script = /(?:^|[/\\])(?:node|bun|deno)(?:\.exe)?$/i.test(argv[0] ?? "") ? argv[1] : null;
  const candidates = [target?.app, target?.program?.key, termMeta?.fgName, argv[0], script]
    .filter(Boolean)
    .map((s) => String(s).toLowerCase());

  for (const raw of candidates) {
    const path = raw.trim().replace(/\\/g, "/");
    const base = path
      .split("/")
      .pop()
      ?.replace(/\.(exe|cmd|js|mjs|cjs)$/, "");
    for (const [agent, needles] of FIRST_CLASS_MAP) {
      if (base && needles.includes(base)) {
        return agent;
      }
    }
    // Some npm launchers expose only node and a generic cli.js entry point.
    if (/\/node_modules\/@anthropic-ai\/claude-code\/(?:.*\/)?cli\.[cm]?js$/.test(path)) return "claude";
    if (/\/node_modules\/@(?:earendil-works|mariozechner)\/pi-coding-agent\/(?:.*\/)?cli\.[cm]?js$/.test(path)) return "pi";
  }
  return null;
}
