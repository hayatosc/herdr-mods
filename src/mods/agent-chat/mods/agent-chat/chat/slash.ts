export const SLASH_COMMAND = /^\/(?:$|(?:[\w-][\w.:-]*|\?)(?:\s|$))/u;

export function isCommandName(value: string) {
  return SLASH_COMMAND.test(value) && !/\s/.test(value);
}

// hc keys folds uppercase and rejects punctuation that terminal.send_key preserves.
export function hcKey(ch: string) {
  if (ch === " ") return "space";
  return /^[a-z0-9/.-]$/.test(ch) ? ch : null;
}

export function editorKey(ch: string) {
  return /^[A-Z_:?]$/.test(ch) ? ch : hcKey(ch);
}

export function editorCommand(value: string) {
  return SLASH_COMMAND.test(value) && [...value].every(editorKey) ? value : "";
}

export function clearCommand(address: string, agent: string | null) {
  // Ctrl+U releases Herdr's draft hold. Pi keeps completion rows until the next edit.
  return ["keys", address, "end", "ctrl+u", ...(agent === "pi" ? ["backspace"] : [])];
}

const grokMenus = "model settings skills plugins resume help";

export function canDismissGrokSuggestion(text: string) {
  return !/^[!/]/u.test(text.trimStart()) || text === "/" || (text.startsWith("/") && grokMenus.split(" ").includes(text.slice(1)));
}

const COPILOT_MODEL = "/config model";

export function menuCommand(text: string, agent: string | null | undefined) {
  return isCommandName(text) || (agent === "copilot" && text === COPILOT_MODEL);
}

// Codex's SlashCommand::available_during_task rejects these even when its menu highlights them.
const CODEX_REQUIRES_IDLE =
  /^\/(?:new|delete|fork|worktree|init|compact|recap|export|keymap|tui|vim|setup-default-sandbox|experimental|memories|import|review|plan|cd|clear|logout|debug-m-drop|debug-m-update|config|theme|pets?)(?=\s|$)/u;
export const CODEX_BUSY = "Wait for Codex to finish before using this command. Your draft is saved.";

export function checkCommandAvailability(agent: string, state: string | null, text: string) {
  if (agent === "codex" && state === "working" && CODEX_REQUIRES_IDLE.test(text)) throw new Error(CODEX_BUSY);
}

const resetCommands: Record<string, string[]> = {
  "/clear": ["claude", "codex", "copilot", "grok", "opencode"],
  "/new": ["claude", "copilot", "grok", "opencode", "pi"],
  "/reset": ["claude", "copilot"],
};

export function resetsConversation(agent: string | null, command: string | null) {
  return !!(agent && command && resetCommands[command]?.includes(agent));
}

export function submittedCommand(text: string, agent: string | null) {
  if (!SLASH_COMMAND.test(text)) return null;
  const name = text.trimEnd();
  return menuCommand(name, agent) ? name : text;
}

export function copilotSubcommand(query: string) {
  return query.startsWith("/config ") && COPILOT_MODEL.startsWith(query);
}
