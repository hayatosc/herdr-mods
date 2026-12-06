// These names can be typed directly in the native editors even when the mod
// has no dedicated command control. Keep their input out of the follow-up queue
// and observe the CLI's response before adding anything to the conversation.
const nativeCommands = {
  claude: new Set((
    "add-dir auto-mode-setup autocompact background branch btw bug cd color copy exit export feedback " +
    "focus fork goal ide keybindings logout mobile output-style plugin powerup radio recap " +
    "release-notes reload-plugins reload-skills rewind sandbox scroll-speed skills stickers subtask " +
    "tasks terminal-setup theme tui usage workflows"
  ).split(" ")),
  codex: new Set((
    "agents approve archive cd config daemon delete exit experimental export feedback fork goal hooks " +
    "ide import keymap logout memories pets plugins presets ps pwd raw rc recap rename side skills " +
    "statusline stop theme title tui vim voice warnings worktree"
  ).split(" ")),
  copilot: new Set((
    "add-dir after agent ahp allow-all app ask autopilot changelog chronicle clear collect-debug-logs " +
    "compact computer config copy cwd diagnose diff env environments every exit experimental feedback " +
    "fleet fork ide index init instructions keep-alive limits list-dirs lsp mcp memory move new plan " +
    "plugin pr refine remote rename research reset-allowed-tools restart resume review sandbox search " +
    "security-review session settings share skills statusline subagents tasks terminal-setup theme " +
    "undo update user version vim voice worktree"
  ).split(" ")),
  grok: new Set((
    "always-approve auto-review btw compact compact-mode config-agents copy dashboard deep-research " +
    "delete density docs doctor edit-prompt effort export feedback find fork goal help history home " +
    "hooks import-claude jump login logout loop marketplace mcps minimal models multiline new personas " +
    "plan plugins privacy queue quit recap release-notes remember rename resume rewind settings skills " +
    "tasks theme timeline timestamps transcript tutorial usage view-plan vim-mode voice workflows"
  ).split(" ")),
  pi: new Set(["share"]),
  opencode: new Set((
    "auth automation btw cd continue copy debug diff exit export fork goal highlights login " +
    "mcps open pair plugins project projects q quit reload rename resume settings stats terminal " +
    "themes timeline update usage web worktrees"
  ).split(" ")),
  antigravity: new Set((
    "add-dir agents agy-customizations antigravity-guide branch btw changelog codesearch config " +
    "context copy credits cs diff exit feedback fork hooks keybindings logout open permissions " +
    "plugin projects quit quota record remote-control rename resume rewind run-workflow statusline " +
    "switch tasks theme thinking title undo voice"
  ).split(" ")),
};

const descriptions = {
  grok: { effort: "Select the reasoning effort for the current model" },
  pi: { share: "Upload this session to Radius or a GitHub gist and get a viewer link" },
  codex: { side: "Open a side chat alongside the main conversation" },
  copilot: {
    "collect-debug-logs": "Save a diagnostic bundle to the project folder",
    share: "Choose how to share this session",
    ide: "Select an IDE connection",
  },
  opencode: { pair: "Pair another device", web: "Pair another device", update: "Check for an OpenCode update" },
  antigravity: {
    thinking: "Toggle streaming thinking in the transcript",
    feedback: "Send feedback to the Antigravity team",
    logout: "Sign out of Antigravity",
    record: "Use the microphone to dictate a prompt",
    "remote-control": "Allow remote access to this session",
    statusline: "Configure the command used for the status line",
    voice: "Start voice input or a voice conversation",
  },
};

export function nativeCommandItems(agent) {
  return Array.from(nativeCommands[agent] ?? [], name => {
    const dispatch = "/" + name;
    return { id: "builtin:" + dispatch, name: dispatch, dispatch, category: "builtin",
      mode: "passthrough", badge: "CLI", description: descriptions[agent]?.[name] ?? "" };
  });
}

export function slashCommandHead(text) {
  return /^\s*(\/[\p{L}\p{N}_-][\p{L}\p{N}_.:-]*)(?=\s|$)/u.exec(text)?.[1] ?? null;
}
