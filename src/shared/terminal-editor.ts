import { grokEditor } from "./grok-editor.ts";
import { displayColumns, wideGlyph } from "./text-columns.ts";
import { copilotEditorFooter, copilotScreen, copilotSidebar } from "./copilot-screen.ts";

export const HORIZ_RULE_RE = /^\s*[─━═\-]{8,}\s*$/;
export const rule = /^\s*[─━═▔-]{6,}\s*$/u;
// Pi's telemetry precedes the window usage on the left. Its model is
// right-aligned after that field. A missing usage sample is printed as ?/128k.
export const piStats =
  /^\s*(?:(?:[↑↓RW][\d.]+[kmg]?|CH[\d.]+%|\$[\d.]+(?: \(sub\))?)\s+)*((?:\d+(?:\.\d+)?%|\?%?)\/\d+(?:\.\d+)?[kmg]?)(?: \(auto\))?(?: • xp)?(?:\s{2,}(.+?))?\s*$/i;
const clippedPiStats = /^(?:[↑↓RW$?]|\d|CH).*\.\.\.$/u;
const shortPiRule = /^─{3,7}$/u;
// Pi's RTK extension renders this status below the native token telemetry.
// An arbitrary line here could instead be a newer response after an old menu.
const piRtkRows = ["RTK disabled: rtk binary not found in PATH", "RTK disabled: rtk 0 is too old (need >= 0)"];
const piMeters = ["⚡ streaming...", "⚡ 0 tok/s", "⚡ 0 tok/s (0t in 0s)", "⚡ 0 tok/s · avg 0 tok/s (0 tok)"].flatMap((row) => [
  row,
  row + " · session 0 tok/s",
]);
export function piExtensionStatus(line: string, columns?: number) {
  if (!line.startsWith("⚡") && !line.startsWith("RTK ")) return false;
  const bolt = line.indexOf("⚡");
  const numbers = (value: string) => value.replace(/~?\d[\d.,]*/gu, "0");
  if (bolt > 0 && !piRtkRows.includes(numbers(line.slice(0, bolt).trimEnd()))) return false;
  const status = line.slice(Math.max(0, bolt));
  const known = bolt < 0 ? piRtkRows : piMeters;
  if (known.includes(numbers(status))) return true;
  // Pi clips the entire status row to the grid. The lightning glyph occupies two cells.
  if (!status.endsWith("...") || (columns != null && line.length + Number(bolt >= 0) !== columns)) return false;
  const prefix = numbers(status.slice(0, -3)).replace(/~$/u, "");
  return known.some((row) => row.startsWith(prefix));
}
export const codexFooter = /^\s*(GPT-[^·│]+?)\s*[·│]\s*(?:[~\/]|[a-z]:[\\/]|Context\b)/i;
const codexHint = /^\s*(?:← for agents\b|\^\/ for side\b|\? for shortcuts\b|⚠\s*\d+|\d+% context left\b|Plan mode\b)/iu;
const codexUsage = /\b(?:Context \d+% (?:used|left)|\d+% context left)\b/iu;
export function codexEditorFooter(lines: string[], end: number) {
  // Codex wraps model, directory and thread name over up to three rows above the shortcuts.
  const hint = lines[end] ?? "";
  const hasHint = codexHint.test(hint);
  const right = hasHint && /⚠|% context left\b/u.test(hint) ? displayColumns(hint) : 0;
  if (hasHint) end--;
  if (hasHint && !lines[end]?.trim()) return { start: end + 1, width: right, context: hint.match(codexUsage)?.[0] ?? null };
  let start = end;
  while (start >= 0 && end - start < 3) {
    const line = lines[start] ?? "";
    if (/^\s*gpt-/iu.test(line) || !lines[start - 1]?.trim()) break;
    if (!/^ {2,}\S/u.test(line)) return null;
    start--;
  }
  if (start < 0 || end - start >= 3) return null;
  const rows = lines.slice(start, end + 1);
  const footer = rows
    .map((row, index) => (index ? row.trimStart() : row))
    .join(" ")
    .replace(/^(\s*gpt-) +/iu, "$1");
  // The user's entire status line may consist of a branch name or thread title.
  const configured =
    start >= 2 &&
    !lines[start - 1]?.trim() &&
    rows.every((row) => /^ {2,}\S/u.test(row)) &&
    !/\besc (?:back|cancel|close)\b/iu.test(footer) &&
    lines.slice(0, start - 1).some((line) => /^[›!](?:\s|$)/u.test(line));
  if (!configured && !codexFooter.test(footer) && !/^  gpt-[\w.-]+(?: [^…]*)?…$/iu.test(footer)) return null;
  const width = footer.endsWith("…") ? Math.max(...rows.map(displayColumns), right) : 0;
  return { start, width, context: footer.match(codexUsage)?.[0] ?? null };
}

function codexInput(row: string, width: number) {
  if (INPUT_PLACEHOLDER_RE.test(row)) return "";
  // Codex clips the placeholder one cell before the status line's ellipsis.
  if (width && row.startsWith("› Ask ")) {
    const clip = (label: string) => label.slice(0, width - 1).trimEnd();
    if (row === clip("› Ask Codex to do anything")) return "";
    if (row === clip("› Ask a follow-up question")) return "Ask a follow-up question";
  }
  return row.replace(/^\s*›\s?/u, "");
}

export function codexHistorySearch(lines: string[], end: number, columns?: number) {
  const label = "reverse-i-search:";
  const last = lines[end - 1] ?? "";
  if (!last.startsWith("  ")) return -1;
  const hint = last.slice(2);
  const complete = hint.startsWith(label);
  if (!complete && (hint.length < 4 || !label.startsWith(hint) || (last.length !== columns && !lines[end - 2]?.endsWith("…")))) return -1;
  const footer = codexEditorFooter(lines, end - 2);
  if (!footer && !complete && lines[end - 2]?.trim()) return -1;
  return lines.slice(0, footer?.start ?? end - 1).findLastIndex((line) => /^[›!](?:\s|$)/u.test(line));
}

// In fullscreen mode Codex keeps the composer visible while the transcript owns input.
export function codexTranscript(lines: string[], end: number, columns?: number) {
  const row = lines[end - 1] ?? "";
  const last = row.trim();
  const previous = lines[end - 2]?.trim() ?? "";
  if (last.startsWith("q c") && previous.startsWith("↑/↓") && /^(?:\^spa|ctrl\+sp)/iu.test(lines[end - 3] ?? "")) return "details";
  const find = /^Find:(?:\s|$)/u;
  if (find.test(previous) && /(?:^| · )esc cancel$/u.test(last)) return "search";
  if (
    columns &&
    columns < (row.startsWith("  ") ? 12 : 10) &&
    (find.test(last) || (last.startsWith("F") && "Find:".startsWith(last) && row.length === columns - 1))
  )
    return "search";
  const hint = last.replace(/\s+⚠\s*\d+(?: warnings? · f2 to view| · f2)?$/u, "");
  if (
    /^Find · ctrl\+p older · ctrl\+n newer · esc latest(?: · \? shortcuts)?$/u.test(hint) ||
    (hint === "esc latest" && (!previous || row.startsWith("  ")))
  )
    return "match";
  if (/^Browsing(?: transcript)? · (?:↑↓\/jk|esc back)/u.test(hint) || (hint === "Browsing" && columns && columns <= 20)) return "browse";
  return null;
}

// Pi appends its cwd, usage and sometimes throughput after the dialog's
// closing rule. Never accept a dialog followed by newly printed conversation.
const piFleetSummary = /^(?:(?:\d+ active (?:agents?|jobs?)|Async runs \d+\/(?:\d+|∞)|\d+ panes?)(?: · .*)? · )?↓\/← to inspect$/u;

// A failed SSE decoder writes to stderr over the input and the start of its bottom rule.
// With autowrap off, the last printed character stays in the final column.
function piDiagnostic(text: string, width: number) {
  return text.length > width ? text.slice(0, width - 1) + ":" : text;
}
function piClosingRule(line: string) {
  if (line.length < 4 || !line.startsWith("F")) return line;
  const label = piDiagnostic("From chunk:", line.length);
  return line === label.padEnd(line.length, "─") ? "─".repeat(line.length) : line;
}

export function piFooterRule(lines: string[], end: number = lines.length, editor = false) {
  for (let i = end - 1; i >= Math.max(2, end - 8); i--) {
    const stats = lines[i] ?? "";
    const clipped = clippedPiStats.test(stats);
    if ((!clipped && !piStats.test(stats)) || !/^(?:~(?:[/\\]|$)|\/|[a-z]:[/\\]|\\\\)/i.test((lines[i - 1] ?? "").trim())) continue;
    const status = lines
      .slice(i + 1, end)
      .map((line) => line.trim())
      .filter(Boolean);
    // pi-subagents mounts its collapsed fleet widget between the editor and cwd.
    // Its expanded inspector owns the keyboard and must not authorize menu keys.
    const closing = i - (piFleetSummary.test((lines[i - 2] ?? "").trim()) ? 3 : 2);
    // Pi cuts telemetry anywhere, even in the middle of a number, and fills the grid width with three final dots.
    const matches = (line: string) =>
      (!clipped || line.length === stats.length) &&
      (rule.test(line) || shortPiRule.test(line)) &&
      status.every((row) => piExtensionStatus(row, line.length));
    const bottom = lines[closing] ?? "";
    if (closing >= 0 && matches(editor ? piClosingRule(bottom) : bottom)) return closing;
    if (editor) {
      const start = lines.slice(0, closing).findLastIndex(matches);
      if (start >= 0 && lines.slice(start + 1, closing + 1).some((line) => /^\s*→\s+\S/u.test(line))) return start;
    }
  }
  return -1;
}

export function isFooterChromeLine(line: string) {
  const t = line.trim();
  if (!t) return true;
  if (/^\[hc\]\s+incomplete:/i.test(t)) return true;
  // Antigravity status bar & tip
  if (/^(?:||󰍪|󱑀|󱍏)\s*/.test(t) && (t.includes("│") || t.includes("Resets "))) return true;
  if (/^(?:WORKING|IDLE|BLOCKED|DONE)\s*│/.test(t)) return true;
  if (/^└\s*Tip:\s*/.test(t)) return true;
  // Pi telemetry footer
  if (/^↑\S+\s+↓\S+/.test(t) || piExtensionStatus(t)) return true;
  if (/^(?:~|\/|[A-Za-z]:\\).+\([^)]+\)$/.test(t)) return true;
  if (codexFooter.test(t) || /^← for agents\s*·/i.test(t) || /^\d+%\s+context\s+left\b/i.test(t)) return true;
  return isClaudeFooter(t) || isOpenCodeFooter(t);
}

function isClaudeFooter(t: string) {
  if (/\?\s+for\s+shortcuts\b/i.test(t)) return true;
  if (/\b(?:shift\+tab|ctrl\+c to interrupt|esc to interrupt|ctrl\+o to expand|auto mode on)\b/i.test(t) && t.length < 160) return true;
  if (/^(?:⏵+(?:\s+|$)|⏸\s+manual mode on\b)/.test(t)) return true;
  if (/^(?:Opus|Sonnet|Haiku|Claude|Fable|GPT|Gemini)\b[^│]*│\s*\d+%/i.test(t)) return true;
  if (/^[\uE000-\uF8FF\u{F0000}-\u{FFFFF}]/u.test(t) && (/[│%▱▰]/.test(t) || /\b(?:5h|7d|Resets)\b/i.test(t))) return true;
  if (
    t.length < 160 &&
    (/^(?:Not logged in\b|◐\s*\w+\s*·\s*\/effort|✔\s*Update installed)/i.test(t) ||
      /(?:·\s*Run \/login\b|·\s*✔\s*Update installed|·\s*Restart to update\b|·\s*\/effort\b)/i.test(t))
  )
    return true;
  return /^(?:Bypass permissions|auto-accept edits|plan mode on)/i.test(t);
}

function claudeQueueHint(lines: string[], start: number, end: number, input: string, footer: string) {
  const label = "❯\u00a0Press up to edit queued messages";
  const width = lines[end]?.length ?? 0;
  if (input !== (width < label.length ? label.slice(0, width - 1) + "…" : label)) return false;
  // Typing the exact placeholder removes the interrupt shortcut from the mode line.
  const tail = footer.split(" ·").at(-1)?.trim() ?? "";
  const clipped = !tail || (tail.endsWith("…") && "esc to interrupt".startsWith(tail.slice(0, -1)));
  if (!/\besc to interrupt\b/iu.test(footer) && !(width < label.length && footer.includes(" ·") && clipped)) return false;
  for (let i = start - 1; i >= 0; i--) {
    const hint = lines[i]?.trim().replace(/^⎿\s+Queued · /u, "") ?? "";
    if (hint.startsWith("❯") || HORIZ_RULE_RE.test(hint)) break;
    if (
      hint === "ctrl+enter to send now" ||
      (hint.startsWith("ctrl+enter") && hint.endsWith("…") && "ctrl+enter to send now".startsWith(hint.slice(0, -1)))
    )
      return true;
  }
  return false;
}

function claudeStatus(lines: string[], end: number) {
  const rows = lines.slice(end + 1).filter((row) => row.trim());
  if (rows.every((row) => isClaudeFooter(row.trim()) || /^\/\S+/.test(row.trim()))) return true;
  // Claude prints custom statusLine output above its own mode indicator.
  if (rows.some((row) => !row.startsWith("  "))) return false;
  const mode = (text: string) => isClaudeFooter(text) || /^(?:-- (?:INSERT|VISUAL(?: LINE)?) --(?: |$)|⏸(?: |$))/u.test(text);
  return (
    mode(rows.at(-1)?.trim() ?? "") ||
    mode(
      rows
        .slice(-2)
        .map((line) => line.trim())
        .join(" "),
    )
  );
}

function isOpenCodeFooter(t: string) {
  return (
    (/\bctrl\+p commands\b/i.test(t) && t.length < 240) ||
    /^Press ctrl\+b to move running work to the background$/i.test(t) ||
    (/\b(?:shift\+tab|esc to interrupt)\b/i.test(t) && t.length < 160)
  );
}

export function openCodeInterruptHint(footer: string) {
  const match = /^\s*([■⬝▪▫·⠁-⣿]+)(.*)$/u.exec(footer);
  if (!match) return null;
  const hint =
    (match[2] ?? "")
      .trim()
      .toLowerCase()
      .split(/\s{2,}|shift\+tab agents|ctrl\+p commands/u, 1)[0]
      ?.trim() ?? "";
  if (!hint) return /[■⬝]/u.test(match[1] ?? "") ? "clipped" : null;
  const clipped = /^(.*?)\.{3}(.*)$/u.exec(hint);
  const fits = (label: string) => (clipped ? label.startsWith(clipped[1] ?? "") && label.endsWith(clipped[2] ?? "") : label === hint);
  const ready = fits("esc interrupt");
  const armed = fits("esc again to interrupt");
  if (ready && armed) return "clipped";
  return ready ? "ready" : armed ? "armed" : null;
}

export const INPUT_PLACEHOLDER_RE =
  /^[\s\u00a0]*[>❯›][\s\u00a0]*(?:Try\s+".*"|Ask Codex to do anything|Message (?:Claude|Codex)(?:…|\.\.\.)?)?$/i;

const piActivity = /^(?:\s*─{2,} [⠁-⣿] (?:([^─]+?) )?─+\s*|───[⠁-⣿]─?)$/u;

// Clearing a command can leave the terminal in shell mode, ready to execute the next paste.
function shellEditor(start: number, value = "!") {
  return { start: Math.max(0, start), value, shell: true };
}

const openCodeExamples = ["Fix broken tests", "What is the tech stack of this project?", "Fix a TODO in the codebase"].map(
  (example) => 'Ask anything… "' + example + '"',
);

// After a resize hc can join padded OpenCode rows across a dialog and its backdrop.
export function openCodeGrid(lines: string[], columns?: number) {
  if (!columns) return lines;
  return lines.flatMap((line) => {
    if (line.length * 2 <= columns || !line.startsWith(" ") || displayColumns(line) <= columns) return line;
    const rows = [];
    let start = 0;
    let offset = 0;
    let width = 0;
    for (const glyph of line) {
      if (width >= columns) {
        if (width !== columns || !line.startsWith("  ", offset - 1)) return line;
        rows.push(line.slice(start, offset).trimEnd());
        start = offset;
        width = 0;
      }
      width += wideGlyph.test(glyph) ? 2 : glyph.length;
      offset += glyph.length;
    }
    rows.push(line.slice(start));
    return rows;
  });
}

export function openCodeStatus(lines: string[]) {
  let start = lines.length;
  while (start > 0 && /^\s*┃/u.test(lines[start - 1] ?? "")) start--;
  if (lines.length - start >= 2) return { partial: start, model: null };
  const end = lines.findLastIndex((line) => /^\s*╹▀*\s*$/u.test(line));
  start = end;
  while (start > 0 && /^\s*┃/u.test(lines[start - 1] ?? "")) start--;
  const partial = end - start >= 2 ? { partial: start, model: null } : null;
  const mode = end < 0 ? lines.at(-1) : lines[end - 1];
  const label = /^\s*┃\s+(\S.*)$/u.exec(mode ?? "")?.[1]?.trimEnd();
  if (!label || (end >= 0 && (lines[end]?.trim().length ?? 0) < 7)) return partial;
  // When the model no longer fits, OpenCode can show only the effort after the dot.
  const compact = /^ ┃ (?:\S| +· )/u.test(mode ?? "") && /^ ┃\s*$/u.test(lines[end - 2] ?? "");
  const shell = label === "Shell";
  const effortOnly = compact && label.startsWith("· ");
  const model = shell || effortOnly ? null : compact ? label : label.split(" · ").slice(1).join(" · ");
  if (!shell && !effortOnly && !model) return partial;
  return { end, compact, shell, model };
}

export function openCodeSessionSearch(lines: string[], start: number, end: number) {
  const line = lines[start] ?? "";
  const title = /\bOpen *esc\b/u.exec(line);
  // OpenCode reserves five columns on each side. The heading loses letters
  // before the Esc hint wraps, while the result headings use the wider list.
  if (!title && !/^ {5}(?:O(?:p(?:e)?)?esc|esc|es|e)$/u.test(line)) return false;
  const left = title?.index ?? 5;
  const right = title ? left + title[0].length + 4 : undefined;
  const rows = lines.slice(start + 1, Math.min(end, start + 31)).map((row) => row.slice(Math.max(0, left - 4), right).trim());
  const body = rows.join("").replace(/\s/gu, "");
  if (/Nomatches·searchall|Searchsessionsandprojects…/u.test(body)) return true;
  if (/(?:Sessions|Projects)┃[●▪]/u.test(body)) return true;
  return Boolean(title && (left === 5 || (left > 5 && title[0].length === 80)) && rows.length < 8 && !rows[0] && !rows[2]);
}

export function openCodePanel(lines: string[], start: number, end: number) {
  const panel =
    /\b(Search (?:agents|sessions(?: in .+?)?|settings|themes|MCP servers|timeline)|Select variant|Connect an integration|Skills|Help|Status|Usage|Worktrees|Plugins|Fork session)\s{3,}esc(?:\/enter)?\b/i.exec(
      lines[start] ?? "",
    );
  if (!panel) return null;
  const left = panel.index;
  const visible = lines
    .slice(start + 1, Math.min(end, start + 22))
    .some((row) =>
      /^(?:┃\s+\S|Search(?:$| sessions and projects)|No (?:MCP servers|results found|items available)|\d+ MCP servers?|Sign in to OpenCode Console|Press ctrl\+p to see all available actions|all projects ctrl\+a|ok enter)/i.test(
        row.slice(Math.max(0, left - 4), left + panel[0].length).trim(),
      ),
    );
  return visible ? panel : null;
}

// OpenCode paints dialogs over the still-visible composer. The query replaces the heading and the footer can wrap.
export function openCodeOverlay(lines: string[], end = lines.length) {
  for (let start = end - 1; start >= 0; start--) {
    const line = lines[start] ?? "";
    if (openCodeSessionSearch(lines, start, end)) return { start, title: "Search sessions and projects" };
    const escape = / +esc(?:\/enter)?\b/u.exec(line);
    if (!escape) continue;
    const panel = openCodePanel(lines, start, end);
    if (panel) return { start, title: panel[1] ?? "OpenCode menu" };
    const heading = line.slice(0, escape.index).trimEnd();
    const right = escape.index + escape[0].length;
    const rows = lines.slice(start + 1, Math.min(end, start + 24)).map((row) => row.slice(0, right));
    const body = rows.join(" ").replace(/\s+/gu, " ");
    if (/\bRename(?: session)?$/u.test(heading) && /\bSubmit\b/u.test(body)) return { start, title: "Rename session" };
    if (!escape[0].startsWith("  ")) continue;
    if (/\b(?:pin\/unpin|all projects ctrl\+a|No sessions found)\b/u.test(body)) return { start, title: "Search sessions" };
    if (
      /\b(?:No results found|No items available|(?:un)?favorite ctrl\+f|connect integration ctrl\+a)\b/u.test(body) ||
      rows.some((row) => /(?:^| )┃ (?:▪ |  )\S/u.test(row))
    )
      return { start, title: "OpenCode menu" };
  }
  return null;
}

// WSL can keep the harness PID and idle report while its external editor owns the grid.
export function externalEditor(lines: string[]) {
  let end = lines.length;
  while (end && !lines[end - 1]?.trim()) end--;
  const last = lines[end - 1] ?? "";
  const previous = lines[end - 2] ?? "";
  // Nano drops the title before its two rows of shortcuts.
  if (/^\^G\s/u.test(previous) && /^\^(?:X|C)\s/u.test(last)) return true;
  if (/^\^L Refresh\b/u.test(previous) && /^\^X Close\b/u.test(last)) return true;
  if (/^\s*Y Yes\b/u.test(previous) && /^\s*N No\b.*\^C Cancel\b/u.test(last)) return true;
  const helix = /^\s*(?:N(?:OR)?|I(?:NS)?|S(?:EL)?)\s+.*?\b\d+ sels?\s+\d+:\d+\s*$/u;
  const completions =
    last.startsWith(":") &&
    lines.slice(Math.max(0, end - 12), end - 1).some((line) => /^└─+┘$|^(?:quit!?|buffer-close!?|write-quit!?)(?:\s{2,}|$)/u.test(line));
  if (
    (helix.test(last) || helix.test(previous) || completions) &&
    lines.some((line) => /^\s+(?:~$|(?:●\s+)?\d+(?:\s{2,}\S|$))/u.test(line))
  )
    return true;
  const filler = previous === "~" && lines[end - 3] === "~";
  if (filler && /^(?:~|[:/?]|-- (?:INSERT|VISUAL|REPLACE)|\s*\d+,\d+)/u.test(last)) return true;
  return (
    /(?:^|\s{2,})\d+,\d+(?:-\d+)?\s+(?:All|Top|Bot|\d+%)$/u.test(last) &&
    (previous === "~" || /^(?:\s+|-- (?:INSERT|VISUAL|REPLACE)|".*"\s+\d+L, )/u.test(last))
  );
}

export function terminalEditor(
  lines: string[],
  agent: string,
  {
    failed = false,
    copilotStatusLine = false,
    columns,
  }: { failed?: boolean; copilotStatusLine?: boolean | undefined; columns?: number | undefined } = {},
): {
  start: number;
  value: string;
  signIn?: boolean;
  shell?: boolean;
  activity?: string;
  partial?: boolean;
  home?: boolean;
  claudeInterrupt?: boolean;
  copilotRows?: string[];
  reflowed?: boolean;
} | null {
  if (externalEditor(lines)) return null;
  if (agent === "grok") return grokEditor(lines);
  if (agent === "opencode") {
    const count = lines.length;
    lines = openCodeGrid(lines, columns);
    if (openCodeOverlay(lines)) return null;
    const status = openCodeStatus(lines);
    // At ten columns even a focused OpenCode search can be completely invisible.
    if (columns && columns <= 10 && status) return { start: 0, value: "", partial: true };
    if (status?.partial !== undefined) return { start: status.partial, value: "", partial: true };
    if (!status || status.end < 1) return null;
    const { end, compact, shell } = status;
    const completion = /^\s*┃ (?:\/\S+ .+|No matching commands +)┃\s*$/u;
    let start = end - 1;
    while (start && /^\s*┃/u.test(lines[start - 1] ?? "") && !completion.test(lines[start - 1] ?? "")) start--;
    if (shell) return shellEditor(start);
    if (
      lines
        .slice(end + 1)
        .some(
          (line, i) =>
            line.trim() &&
            !(i === 0 && openCodeInterruptHint(line)) &&
            !(i === 0 && /^\s*(?:~(?:[/\\]|$)|[/\\]|[a-z]:[/\\])/i.test(line)) &&
            !isOpenCodeFooter(line.trim()) &&
            !/^(?:⊙ \d+ MCP(?: failed)?(?: \/mcps)? *)?(?:⊙ \d+ plugins? failed(?: \/plugins)? *)?(?:\d+\.\d+\.\d+)?$/u.test(line.trim()),
        )
    )
      return null;
    if (start === end - 1) return null;
    const value = lines
      .slice(start, end - 1)
      .map((line) => line.replace(/^\s*┃ {0,2}/u, ""))
      .join("\n")
      .trim();
    while (start && completion.test(lines[start - 1] ?? "")) start--;
    const width = (lines[end]?.trim().length ?? 0) - (compact ? 3 : 5);
    if (value.startsWith("Ask ")) {
      const before = lines.slice(0, start);
      const home = before.every((line) => !line.trim()) || before.some((line) => /█▀▀[█▄]/u.test(line));
      if (openCodeExamples.some((sample) => value === sample || (home && value === sample.slice(0, width).trimEnd())))
        return { start, value: "", home };
    }
    return { start, value, reflowed: lines.length !== count };
  }
  if (agent === "codex") {
    let end = lines.length - 1;
    while (end >= 0 && !lines[end]?.trim()) end--;
    if (codexHistorySearch(lines, end + 1, columns) >= 0 || codexTranscript(lines, end + 1, columns)) return null;
    if (/^\s*Shell mode(?:\s*·|\s*$)/u.test(lines[end] ?? "")) return shellEditor(lines.findLastIndex((line) => /^!(?:\s|$)/u.test(line)));
    const footer = codexEditorFooter(lines, end);
    if (!footer) return null;
    const hasHint = codexHint.test(lines[end] ?? "");
    end = footer.start;
    while (end && !lines[end - 1]?.trim()) end--;
    const prompt = lines.slice(0, end).findLastIndex((line) => /^›(?:\s|$)/u.test(line));
    if (prompt < 0 || lines.slice(prompt + 1, end).some((line) => line.trim() && !/^ {2}/.test(line))) return null;
    const row = lines.slice(prompt, end).join("\n");
    const width = columns || footer.width;
    // Below ten columns even the "Browsing" indicator disappears from a fullscreen transcript.
    if (width && ((width <= 7 && row === "› Ask") || (width < 10 && !hasHint))) return { start: prompt, value: "", partial: true };
    const value = codexInput(row, width);
    let start = prompt;
    if (value.startsWith("/")) {
      let menu = prompt - 1;
      while (menu >= 0 && !lines[menu]?.trim()) menu--;
      while (menu >= 0 && /^(?:›\s+|\s{2,})(?:\/\S+\s{2,}|\s{4,})/u.test(lines[menu] ?? "")) menu--;
      if (lines.slice(menu + 1, prompt).some((line) => /^›\s+\//u.test(line))) start = menu + 1;
    }
    return { start, value };
  }
  if (agent !== "pi" && agent !== "claude" && agent !== "copilot") return null;
  const copilot = agent === "copilot";
  if (copilot) {
    const sidebar = copilotSidebar(lines);
    if (sidebar?.selecting) return null;
    lines = copilotScreen(sidebar?.rows ?? lines, copilotStatusLine);
  }
  const inputRule = (line: string) => HORIZ_RULE_RE.test(line) || (copilot && /^─{3,7}$/u.test(line));
  const end =
    agent === "pi"
      ? piFooterRule(lines, lines.length, true)
      : lines.findLastIndex((line) => inputRule(line) || (copilot && /^╹▀+$/u.test(line)));
  if (end < 0) return null;
  const framed = copilot && lines[end]?.startsWith("╹");
  const bottom = lines[end] ?? "";
  const closing = agent === "pi" ? piClosingRule(bottom) : bottom;
  // Pi always paints at least one input row between its two full-width rules.
  const start = lines
    .slice(0, Math.max(0, end - 1))
    .findLastIndex((line) => (agent === "pi" ? line === closing || piActivity.test(line) : framed ? /^╻▄+$/u.test(line) : inputRule(line)));
  if (agent === "claude") {
    if (start >= 0 && /^\s*!(?:\s|$)/u.test(lines[start + 1] ?? ""))
      return shellEditor(
        start,
        lines
          .slice(start + 1, end)
          .join("\n")
          .replace(/^\s*!\s*/u, "!"),
      );
    if (/^\s*!\s+for shell mode\b/u.test(lines[end + 1] ?? "")) return shellEditor(start);
  }
  if (copilot && /^\s*(?:-- INSERT -- · )?(?:← open sidebar · )?Shell(?:\s*·|\s*$|\s{2,})/u.test(lines[end + 1] ?? ""))
    return shellEditor(start);
  if (
    framed &&
    (start < 0 || lines[start]?.length !== lines[end]?.length || lines.slice(start + 1, end).some((line) => !line.startsWith("┃")))
  )
    return { start: Math.max(0, start), value: "", partial: true };
  if (start < 0) return null;
  const row = lines.slice(start + 1, end).join("\n");
  if (copilot && ((!framed && /^!(?: |$)/u.test(row)) || row === "┃ Execute shell command")) return shellEditor(start);
  if (agent === "pi") {
    if (/↑↓ navigate\s+enter select\s+escape\/ctrl\+c cancel\s*$/u.test(row)) return null;
    if (
      failed &&
      bottom !== closing &&
      row === piDiagnostic("Could not parse message into JSON:", bottom.length) &&
      lines
        .slice(Math.max(0, start - 24), start)
        .join("")
        .replace(/\s/gu, "")
        .includes("Error:Errorreadingresponse:malformedserver-senteventJSON.")
    )
      return { start, value: "" };
    const spinner = piActivity.exec(lines[start] ?? "");
    return spinner ? { start, value: row, activity: spinner[1] ?? "Working" } : { start, value: row };
  }
  const marker = copilot && row.startsWith("Start of Prompt Indicator") ? /^Start of Prompt Indicator(?=\s|$)\s?/u : /^\s*❯(?=\s|$)\s?/u;
  if (!framed && !marker.test(row)) return null;
  if (copilot) {
    const footer = lines
      .slice(end + 1)
      .map((line) => line.trim())
      .filter(Boolean);
    const status = footer[0] ?? "";
    if (status.startsWith("-- NORMAL --")) return null;
    const ready = copilotEditorFooter(status);
    // Copilot drops the progress label first, then clips the interrupt shortcut from the right.
    const working = /^(?:[◎◉●○]\s+.*?)?ctrl\+c(?:\s|$)/u.test(status);
    if (footer.length !== 1 || (!ready && !working)) {
      if ((framed || (lines[end]?.length ?? 0) < 12) && footer.length <= 1) return { start, value: "", partial: true };
      return null;
    }
    const location = lines[start - 1] ?? "";
    const noticeEnd = Math.max(0, start - (/^\s*Run on: /.test(location) ? 2 : 1));
    const signIn =
      /\bRun on: /.test(location) &&
      lines
        .slice(Math.max(0, noticeEnd - 3), noticeEnd)
        .join(" ")
        .replace(/\s+/g, " ")
        .trimEnd()
        .endsWith("Please use /login to sign in to use Copilot");
    return { start, value: row.replace(framed ? /^┃ ?/gmu : marker, ""), signIn, copilotRows: lines };
  }
  if (!claudeStatus(lines, end)) return null;
  if (failed) {
    const hint = "❯\u00a0Resend your message to try again";
    const width = lines[end]?.length ?? 0;
    if (row === (width < hint.length ? hint.slice(0, width - 1) + "…" : hint)) return { start, value: "" };
  }
  const footer = lines
    .slice(end + 1)
    .join(" ")
    .trim();
  const value = INPUT_PLACEHOLDER_RE.test(row) || claudeQueueHint(lines, start, end, row, footer) ? "" : row.replace(/^\s*❯\s?/u, "");
  if (!value && /\besc to interrupt\b/iu.test(footer)) return { start, value, claudeInterrupt: true };
  return { start, value };
}
