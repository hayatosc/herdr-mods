import type { Prompt, RequestOption, Control } from "./types.ts";
import { codexForm } from "./dialog.ts";
import { piDialogEnd } from "./model-picker.ts";
import { piQuestion } from "./controls-pi.ts";
import { grokRequest, grokQuestionControls } from "./controls-grok.ts";

// hc's screen is plain text. Use controls the current CLI screen identifies,
// including its actual bindings when the user has remapped them.
const questionHeader = /^Question \d+\/\d+(?: \(\d+ unanswered\))?(?: · auto-resolves in .+)?$/;
const submitHint = /(?:^|\|\s*)(\S+) to submit (answer|all)(?=\s*\||$)/i;
const numbered = /^\s*[›❯>]?\s*\d+\.\s+\S/u;
const decisionFooter = /^Press \S+ to confirm or \S+ to (?:cancel|go back)(?: or \S+ to open thread)?$/i;
const cursorRow = /^(\s*)[›❯>→▸▶](\s+)(\S.*)$/u;
const menuFooter = /(?:\b(?:enter|return) (?:to )?(?:confirm|select)|\besc(?:ape)? (?:to )?(?:cancel|close)|[↑↓] (?:to )?navigate)/i;

const closeTimer = /^(\s*)Closes in \d+s · (?=Enter to confirm · Esc to close$)/u;

export function piCountdown(title?: string | null) {
  const match = /^(.+) \((\d+)s\)$/u.exec(title ?? "");
  return match ? { title: match[1], seconds: Number(match[2]) } : null;
}

// A label or command body can mention "Esc to cancel". Only accept native
// key hints below the last option, with a complete dismissal instruction.
export function menuEscapeLabel(lines: string[]) {
  const hints = lines
    .flatMap((line) =>
      line
        .trim()
        .replace(closeTimer, "")
        .split(/\s*(?:[·•|,]|\bor\b)\s*|\s{2,}/i),
    )
    .filter(Boolean);
  const match = /^(?:press )?esc(?:ape)? (?:to )?(cancel|close|exit|go back|back)$/i.exec(hints.pop() ?? "");
  if (
    !hints.every((hint) =>
      /^(?:(?:use )?(?:↑\/?↓|arrow keys) (?:to )?(?:move|navigate)|(?:enter|return) (?:to )?(?:select|confirm))$/i.test(hint),
    )
  )
    return null;
  return match ? (/back/i.test(match[1] ?? "") ? "Go back" : "Cancel") : null;
}

function codexDecisionFooter(lines: string[]) {
  for (let start = lines.length - 1; start >= Math.max(0, lines.length - 4); start--) {
    if (!(lines[start] ?? "").trim()) break;
    if (!/^\s*Press\s+\S+\b/i.test(lines[start] ?? "")) continue;
    const text = lines
      .slice(start)
      .map((line) => line.trim())
      .join(" ");
    return decisionFooter.test(text) ? { start, text } : null;
  }
  return null;
}

function codexQuestionFooter(lines: string[]) {
  const hints = [];
  for (let i = lines.length - 1; i >= 0 && (lines[i] ?? "").trim(); i--) {
    const line = (lines[i] ?? "").trim();
    if (!/(?:to submit|add notes|clear notes|to interrupt|navigate questions|change question|option \d+\/)/i.test(line)) break;
    hints.unshift(line);
  }
  return hints.join(" | ");
}

function nativeKey(label: string) {
  const key = label.toLowerCase();
  if (key === "esc") return "escape";
  if (/^⌃[a-z]$/.test(key)) return "ctrl+" + key.slice(1);
  return /^(?:[a-z0-9]|f(?:[1-9]|1[0-9]|2[0-4])|enter|tab|escape)$/.test(key) ? key : null;
}

export function requestIdentity(prompt: Prompt | null | undefined) {
  if (!prompt?.approvalKind || !prompt.approvalLines?.some((line) => line.trim())) return null;
  const lines = prompt.approvalLines.map((line, i, all) => {
    if (i === 0 && ["pi-answer", "pi-input"].includes(prompt.approvalKind ?? "")) {
      const timer = piCountdown(line);
      return timer ? [timer.title] : line;
    }
    if (i === 0 && ["codex-question", "codex-answer"].includes(prompt.approvalKind ?? ""))
      return line.replace(/ · auto-resolves in [\dhms ]+$/i, "");
    if (prompt.approvalKind === "menu" && i === all.length - 1) return line.replace(closeTimer, "$1");
    return line;
  });
  return JSON.stringify([prompt.approvalKind, lines, prompt.approvalContext ?? null]);
}

export function hasAnswerField(prompt: Pick<Prompt, "approvalKind"> | null | undefined) {
  return ["codex-answer", "pi-answer", "claude-answer", "opencode-answer", "copilot-answer", "grok-answer"].includes(
    prompt?.approvalKind ?? "",
  );
}

export function isClaudeRequest(kind?: string | null) {
  return kind === "claude-trust" || kind === "claude-permission" || kind === "claude-question" || kind === "claude-answer";
}

export function isPiRequest(kind?: string | null) {
  return kind === "pi-answer" || kind === "pi-input" || kind === "pi-question" || kind === "pi-submit";
}

// Codex's PTY exposes the current page instead of a request ID. Its prompt
// text and page survive option selection, countdown and footer changes.
// Keep unseen sibling pages only when the process and turn are identified.
export function questionDraftScope(
  target: { app?: string; processId?: string | number | null; turn?: number | null } | null,
  prompt: Prompt | null,
) {
  if (target && hasAnswerField(prompt) && (prompt?.approvalKind !== "codex-answer" || codexForm(prompt.approvalLines)?.empty)) {
    return { key: JSON.stringify([target.app, target.processId, target.turn, requestIdentity(prompt)]), page: 1, group: null };
  }
  if (!target || !prompt || !["codex-answer", "codex-question"].includes(prompt?.approvalKind ?? "")) return null;
  const lines = prompt.approvalLines;
  const header = lines?.[0]?.trim().match(/^Question (\d+)\/(\d+)\b/);
  if (!header) return null;
  const page = Number(header[1]),
    total = Number(header[2]);
  const body = [];
  for (const line of lines.slice(1)) {
    if (numbered.test(line) || /^\s*›\s/u.test(line) || submitHint.test(line.trim())) break;
    if (line.trim()) body.push(line.trim());
  }
  const owner = [target.app, target.processId, target.turn, total];
  return {
    key: JSON.stringify([...owner, page, body.join(" ")]),
    page,
    group: total > 1 && target.processId && Number.isSafeInteger(target.turn) ? JSON.stringify(owner) : null,
  };
}

function claudeAskMenu(lines: string[]) {
  const options: RequestOption[] = [];
  let selectedIndex = -1;
  for (const [i, line] of lines.entries()) {
    const row = /^  (❯| ) (?:(\d+)\. (.+)|   (Submit))\s*$/u.exec(line);
    if (!row) {
      const last = options.at(-1);
      if (last && /^ {7,}\S/.test(line)) {
        last.label += " " + line.trim();
        last.endLineIndex = i;
      } else if (last && line.trim() && i !== lines.length - 1) return null;
      continue;
    }
    if (options.at(-1)?.ordinal === null || (row[2] && Number(row[2]) !== options.length + 1)) return null;
    if (row[1] === "❯") {
      if (selectedIndex !== -1) return null;
      selectedIndex = options.length;
    }
    options.push({ label: row[3]?.trim() ?? "Submit", ordinal: row[2] ? Number(row[2]) : null, lineIndex: i, key: null });
  }
  const first = options[0],
    selected = options[selectedIndex];
  if (!first || options.length < 2 || !selected) return null;
  const multi = options.at(-1)?.ordinal === null;
  if (options.some((o) => o.ordinal !== null && /^\[[ ✔]\] /.test(o.label) !== multi)) return null;
  const footer = lines.at(-1)?.trim() ?? "";
  const input = /^(?:↑\/↓ to navigate · )?Enter to (submit|confirm) · ctrl\+g to edit in .+ · Esc to cancel$/u.exec(footer);
  let confirmKey: string | null = null;
  if (input) {
    if (
      input[1] !== (multi ? "confirm" : "submit") ||
      selected !== options.at(multi ? -2 : -1) ||
      selected.label !== (multi ? "[ ] Type something else" : "Type something else")
    )
      return null;
  } else {
    const key = /^↑\/↓ to navigate · (?:←\/→ to switch · )?(Space to toggle|Enter to select|Enter to confirm) · Esc to cancel$/u.exec(
      footer,
    )?.[1];
    if (key !== (!multi ? "Enter to select" : selected.ordinal === null ? "Enter to confirm" : "Space to toggle")) return null;
    confirmKey = key === "Space to toggle" ? "space" : "enter";
  }
  return { options, selectedIndex, confirmKey, start: first.lineIndex, end: lines.length - 1 };
}

const copilotOther = "Other (type your answer)";
function copilotCommandPermission(lines: string[]) {
  let frame = -1;
  if (/^╰─+╯$/u.test(lines.at(-1) ?? "")) {
    frame = lines.findLastIndex((row) => /^╭─+╮$/u.test(row));
    if (frame < 0) return null;
    const body = lines.slice(frame + 1, -1);
    if (!body.every((row) => /^│ .* │$/u.test(row))) return null;
    lines = body.map((row) => row.slice(2, -2).trimEnd());
  }
  const marker = frame >= 0 ? "❯ " : "Current selection: ";
  const selected = lines.findLastIndex((line) => line.startsWith(marker));
  if (selected < 0) return null;
  const bottom = lines.slice(0, selected).findLastIndex((line) => /^╰─+╯$/u.test(line));
  const top = lines.slice(0, bottom).findLastIndex((line) => /^╭─+╮$/u.test(line));
  if (top < 1 || bottom <= top + 1) return null;
  const block = lines.slice(top + 1, bottom);
  if (!block.every((row) => /^│ .* │$/u.test(row))) return null;
  const first = lines.findIndex((row, i) => i > bottom && /^(?:Current selection: |❯ |  )1\. /u.test(row));
  const footer = lines.findLastIndex((row) => row.startsWith("↑/↓ to navigate"));
  if (first < 0 || selected < first || footer <= selected) return null;
  const join = (rows: string[]) =>
    rows
      .map((row) => row.trim())
      .filter(Boolean)
      .join(" ");
  const question = join(lines.slice(bottom + 1, first));
  const keys = join(lines.slice(footer));
  if (question !== "Do you want to run this command?" || keys !== "↑/↓ to navigate · enter to select · esc to cancel") return null;
  const choices: { selected: boolean; label: string }[] = [];
  for (const row of lines.slice(first, footer)) {
    if (!row.trim()) continue;
    const choice = /^(Current selection: |❯ |  )(\d+)\. (.+)$/u.exec(row);
    const previous = choices.at(-1);
    if (choice && (choice[1] === marker || choice[1] === "  ") && Number(choice[2]) === choices.length + 1)
      choices.push({ selected: choice[1] === marker, label: choice[3] ?? "" });
    else if (!choice && previous && /^ {2,}\S/u.test(row)) previous.label += " " + row.trim();
    else return null;
  }
  const no = "No, and tell Copilot what to do differently (Esc to stop)";
  const last = choices.at(-1);
  if (
    choices.length !== 3 ||
    choices.filter((row) => row.selected).length !== 1 ||
    choices[0]?.label !== "Yes" ||
    !choices[1]?.label.startsWith("Yes, and don't ask again for ") ||
    !last ||
    last.label.replace(/\s+/gu, "") !== no.replace(/\s+/gu, "")
  )
    return null;
  last.label = no;
  let start = top;
  while (start > 0 && lines[start - 1]?.trim()) start--;
  const options = choices.map((row, i) => (row.selected ? "❯ " : "  ") + (i + 1) + ". " + row.label);
  const header = lines.slice(start, bottom + 1).filter((row) => !/^─+$/u.test(row));
  return { start: frame >= 0 ? frame : start, kind: "menu", lines: [...header, "", question, "", ...options, "", keys] };
}

export function copilotCommandBox(lines: string[]) {
  const top = lines.findIndex((line) => /^ ?╭─+╮$/u.test(line));
  const bottom = lines.findIndex((line) => /^ ?╰─+╯$/u.test(line));
  const reader = lines[top]?.startsWith("╭");
  if (
    top < (reader ? 0 : 1) ||
    bottom <= top + 1 ||
    (!reader && !/^ ─+$/u.test(lines[top - 1] ?? "")) ||
    !lines.slice(bottom + 1).some((line) => line.trim() === "Do you want to run this command?")
  )
    return null;
  const body = lines.slice(top + 1, bottom);
  const pattern = reader ? /^│ .* │$/u : /^ │ .* │$/u;
  if (!body.every((line) => pattern.test(line))) return null;
  return { top, bottom, reader, command: body.map((line) => line.slice(reader ? 2 : 3, -2).trimEnd()) };
}

export function copilotPermissionLines(lines: string[]) {
  const box = copilotCommandBox(lines);
  if (!box) return lines;
  const { top, bottom, reader, command } = box;
  // The request's option indices and verification still refer to the original grid.
  const header = reader ? lines.slice(0, top) : [...lines.slice(0, top - 1), ""];
  return [...header, "", ...command, "", ...lines.slice(bottom + 1)];
}

function copilotAskMenu(lines: string[]) {
  const end = lines.length - 1;
  const multiple = lines[end]?.startsWith("↑/↓ select · space toggle · ");
  let start = end;
  while (start && /^ [ ❯] \S/u.test(lines[start - 1] ?? "")) start--;
  if (start < 2 || end - start < 2 || lines.slice(0, start).some((line) => cursorRow.test(line))) return null;
  const options: RequestOption[] = lines
    .slice(start, end)
    .map((line, i) => ({ label: line.slice(3), lineIndex: start + i, ordinal: i + 1, key: null }));
  if (multiple && options.some((o) => !/^[✓•] \S/u.test(o.label))) return null;
  const last = options.at(-1)?.label;
  if ((multiple ? last?.slice(2) : last) !== copilotOther) return null;
  const selected = options.filter((o) => lines[o.lineIndex]?.startsWith(" ❯ "));
  if (selected.length !== 1) return null;
  const selectedIndex = options.findIndex((o) => o === selected[0]);
  return { options, selectedIndex, confirmKey: selectedIndex === options.length - 1 ? null : multiple ? "space" : "enter", start, end };
}

function copilotQuestion(tail: string[], start: number) {
  const border = /^─{8,}$/u;
  if (start < 1 || !border.test(tail[start - 1] ?? "")) return null;
  const end = tail.findLastIndex((line) => line.endsWith(" · ctrl+d decline · esc cancel")) + 1;
  if (!border.test(tail[end] ?? "")) return null;
  const footer = tail[end - 1]?.trim() ?? "";
  const hints =
    /^(↑\/↓ select · (?:space toggle · )?)?enter accept · (?:tab next · )?(?:shift\+tab prev · )?ctrl\+d decline · esc cancel$/u.exec(
      footer,
    );
  if (!hints || end < start + 5 || tail[end - 2] !== "") return null;
  const lines = tail.slice(start + 1, end - 2);
  if (!hints[1]) {
    const top = lines.at(-3) ?? "";
    const input = lines.at(-2);
    const bottom = lines.at(-1) ?? "";
    const framed = /^ ▄{8,}$/u.test(top) && input === "  ❯" && /^ ▀{8,}$/u.test(bottom);
    const mono = /^ ─{8,}$/u.test(top) && input === " ❯" && top === bottom;
    if (end !== tail.length - 1 || top.length !== bottom.length || (!framed && !mono)) return null;
    return { start, lines: [...lines.slice(0, -3), footer], kind: "copilot-answer" };
  }
  const field = end !== tail.length - 1;
  if (field) {
    const top = tail[end + 1] ?? "";
    const input = tail[end + 2];
    const bottom = tail[end + 3] ?? "";
    const framed = /^╻▄{8,}$/u.test(top) && /^╹▀{8,}$/u.test(bottom) && (input === "┃ Type your answer..." || input === "┃");
    const mono = border.test(top) && top === bottom && (input === "❯ Type your answer..." || input === "Start of Prompt Indicator");
    const other = footer.includes("space toggle") ? " ❯ • " : " ❯ ";
    if (
      end !== tail.length - 4 ||
      top.length !== bottom.length ||
      (!framed && !mono) ||
      lines.at(-1) !== other + "Other (type your answer below)"
    )
      return null;
    lines[lines.length - 1] = other + copilotOther;
  }
  lines.push(footer);
  const menu = copilotAskMenu(lines);
  if (!menu || field !== (menu.confirmKey === null)) return null;
  return { start, lines, kind: field ? "copilot-answer" : "copilot-question" };
}

const openCodeSidebarPath = /^ {1,2}┃ {32,}(?:~|[/\\]|[a-z]:[/\\])/iu;

export function isQuestionReview(prompt: Prompt) {
  return (
    prompt.approvalKind === "pi-submit" ||
    (prompt.approvalKind === "opencode-question" && openCodeQuestion(prompt.approvalLines)?.submit === true)
  );
}

function openCodeQuestion(lines: string[]) {
  const footer = lines.at(-1) ?? "";
  if (lines[0] !== "Questions" || lines.at(-2) !== "" || lines.length < 6) return null;
  if (/^⇆ tab +enter submit +esc dismiss$/u.test(footer)) return { submit: true, options: [] };
  const answer = /^(?:enter submit|⇆ tab +enter (?:confirm|done)) +esc close$/u.test(footer);
  if (!answer && !/^(?:↑↓ select +enter submit|⇆ tab +↑↓ select +enter (?:toggle|confirm|edit)) +esc dismiss$/u.test(footer)) return null;
  const multi = / enter (?:toggle|edit|done) /.test(footer);
  const last = lines.at(-3) ?? "";
  const saved = !answer && footer.includes("enter confirm") && /^[1-9]\. .+✓$/u.test(last);
  const custom = multi && !answer ? /^[1-9]\. \[[✓ ]\] \S/u : /^[1-9]\. (?:\[✓\] )?Type your own answer$/u;
  if (!saved && !custom.test(last)) return null;
  const options: Control[] = [];
  const start = lines.findIndex((line) => /^\d+\. /.test(line));
  if (start < 3 || lines[start - 1] !== "") return null;
  for (let i = start; i < lines.length - 2; i++) {
    const match = /^([1-9])\. (.+)$/.exec(lines[i] ?? "");
    if (!match?.[1] || Number(match[1]) !== options.length + 1 || multi !== /^\[[✓ ]\] /u.test(match[2] ?? "")) return null;
    const label = [match[2]];
    const lineIndex = i;
    while (/^ +\S/.test(lines[i + 1] ?? "")) label.push(lines[++i]?.trim());
    options.push({ key: match[1], label: label.join(" · "), lineIndex, endLineIndex: i });
  }
  // A saved single-choice custom value regains keyboard focus on page changes.
  return { answer, options: saved ? [] : options, submit: false };
}

export function nativeTerminalRequest(lines: string[], agent: string, status: string | null, statusKind?: string | null) {
  let end = lines.length;
  while (end && !(lines[end - 1] ?? "").trim()) end--;
  const tail = lines.slice(0, end);
  const question = status === "blocked" && statusKind === "question";
  const terminalInput = (start: number) => ({
    start: Math.max(start, 0),
    lines: ["Continue answering this question in the terminal."],
    kind: agent + "-input",
  });
  if (agent === "grok") return grokRequest(tail, question) ?? (question ? terminalInput(0) : null);
  if (agent === "copilot" && status === "blocked" && statusKind === "permission") return copilotCommandPermission(tail);
  if (agent === "copilot" && question) {
    const start = tail.lastIndexOf(" Copilot needs information.");
    return copilotQuestion(tail, start) ?? terminalInput(start);
  }
  // Claude Code can disable terminal title updates, leaving hc without a status report.
  if (agent === "claude" && status == null && tail.at(-1)?.trim() === "Enter to confirm · Esc to cancel") {
    const start = tail.findLastIndex((line) => line.trim() === "Accessing workspace:");
    if (start > 0 && /^\s*─{3,}\s*$/u.test(tail[start - 1] ?? "")) {
      const section = tail.slice(start);
      const menu = requestMenu("menu", section);
      const labels = menu?.options.map((option) => option.label);
      if (labels?.length === 2 && labels.includes("No, exit") && labels.includes("Yes, I trust this folder"))
        return { start, lines: section, kind: "claude-trust" };
    }
  }
  if (agent === "claude" && (question || status == null)) {
    const start = tail.findLastIndex((line) => /^\s*Ask (?:·(?: |$)| .+ +Submit\s*$)/u.test(line));
    const footer = tail.findLastIndex((line) => !line.trim()) + 1;
    const hints = tail
      .slice(footer)
      .map((line) => line.trim())
      .join(" ");
    const editing = /(?:^| · )Enter to (?:submit|confirm) · ctrl\+g to edit in .+ · Esc to cancel$/u.test(hints);
    if (start > 0 && /^\s*─{3,}\s*$/u.test(tail[start - 1] ?? "")) {
      const section =
        footer > start && /^(?:↑\/↓ to navigate|Enter to (?:submit|confirm)) · .+Esc to cancel$/u.test(hints)
          ? [...tail.slice(start, footer), hints]
          : tail.slice(start);
      const menu = claudeAskMenu(section);
      if (menu) return { start, lines: section, kind: menu.confirmKey ? "claude-question" : "claude-answer" };
      if (question || editing) return terminalInput(start);
    }
    if (editing && tail.slice(0, footer).some((line) => /^\s*❯\s+\d+\.\s/u.test(line))) return terminalInput(start);
  }
  if (
    agent === "claude" &&
    (status === "blocked" || status == null) &&
    /(?:^| )(?:Esc to cancel · Tab to amend|Tab to amend · Esc to cancel)$/i.test(
      tail
        .slice(-3)
        .map((line) => line.trim())
        .join(" "),
    )
  ) {
    const start = tail.findLastIndex((line) => /^\s*(?:Bash command|Create file|Edit file)\s*$/.test(line));
    const file = tail[start]?.trim() !== "Bash command";
    const question = tail.findLastIndex((line) => /^\s*Do you want to\b/.test(line));
    const first = tail.findLastIndex((line) => /^\s*(?:❯\s*)?1\.\s+\S/u.test(line));
    const text = tail
      .slice(question, first)
      .map((line) => line.trim())
      .join(" ")
      .trim();
    if (
      start > 0 &&
      /^\s*─{3,}\s*$/u.test(tail[start - 1] ?? "") &&
      question > start &&
      first > question &&
      (file ? /^Do you want to (?:create|make this edit to) .+\?$/.test(text) : text === "Do you want to proceed?") &&
      (!file || tail.slice(start + 1, question).filter((line) => /^\s*╌{3,}\s*$/u.test(line)).length === 2) &&
      tail.slice(question + 1).some((line) => /^\s*❯\s*\d+\.\s+\S/u.test(line))
    ) {
      // Include the actual command, not just the identical numbered responses.
      return { start, lines: tail.slice(start), kind: "claude-permission" };
    }
  }
  if (agent === "pi") {
    const innerEnd = piDialogEnd(lines, end);
    if (innerEnd) {
      const question = piQuestion(lines, innerEnd);
      if (question) return question;
      let footer = innerEnd - 1;
      while (footer > 0 && innerEnd - footer < 4 && lines[footer - 1]?.trim() && !/^\s*enter submit/i.test(lines[footer] ?? "")) footer--;
      const keys = lines
        .slice(footer, innerEnd)
        .map((line) => line.trim())
        .join(" ");
      if (!/^enter submit\s+escape\/ctrl\+c cancel$/i.test(keys)) return null;
      let start = footer - 1;
      while (start >= 0 && !/^\s*[─━]{3,}\s*$/u.test(lines[start] ?? "")) start--;
      if (start >= 0) {
        const section = lines
          .slice(start + 1, footer)
          .map((line) => line.trim())
          .filter(Boolean);
        const field = section.findIndex((line) => /^>(?:\s|$)/.test(line));
        if (field > 0) {
          // hc send appends text. A field already edited in the native TUI
          // must stay there so we cannot accidentally concatenate two answers.
          const empty = section.length === field + 1 && section[field] === ">";
          const title = section.slice(0, field).join(" ");
          return { start, lines: empty ? [title] : [title, ...section.slice(field), keys], kind: empty ? "pi-answer" : "pi-input" };
        }
      }
    }
  }
  if (agent === "codex") {
    const form = codexForm(tail);
    if (form?.empty) return { start: form.start, lines: tail.slice(form.start), kind: "codex-answer" };
    const footer = codexQuestionFooter(tail);
    const submit = footer.match(submitHint);
    for (let i = end - 1; submit && i >= 0; i--) {
      if (!questionHeader.test((lines[i] ?? "").trim())) continue;
      const section = lines.slice(i, end);
      const emptyText = section.some((line) => /^\s*› Type your answer(?: \(optional\))?\s*$/.test(line));
      const emptyNotes = section.some((line) => /^\s*› Add notes\s*$/.test(line));
      const kind = nativeKey(submit[1] ?? "") === "enter" && (emptyText || emptyNotes) ? "codex-answer" : "codex-question";
      return { start: i, lines: section, kind };
    }
    const decision = codexDecisionFooter(tail);
    if (decision) {
      for (let i = decision.start - 1; i >= 0; i--) {
        if (!/^\s*(?:Would you like to\b|Do you (?:want|approve)\b|Submit with unanswered questions\?)/i.test(lines[i] ?? "")) continue;
        const section = [...lines.slice(i, decision.start), decision.text];
        if (section.some((line) => /^\s*›\s*\d+\.\s+\S/u.test(line))) {
          return { start: i, lines: section, kind: "codex-decision" };
        }
        break;
      }
    }
  }
  if (agent === "opencode") {
    if (question) {
      const start = tail.findLastIndex((line) => /^\s*┃  Questions\s*$/u.test(line));
      const section = tail.slice(start);
      if (start >= 0 && section.every((line) => /^\s*┃/u.test(line))) {
        if (openCodeSidebarPath.test(section.at(-1) ?? "")) section.pop();
        const body = section.map((line) => line.replace(/^\s*┃(?:  )?/u, "").trimEnd());
        while (body.at(-1) === "") body.pop();
        const menu = openCodeQuestion(body);
        if (menu) return { start, lines: body, kind: menu.answer ? "opencode-answer" : "opencode-question" };
      }
      return terminalInput(start);
    }
    for (let i = end - 1; i >= 0; i--) {
      if (!/^\s*[┃│]?\s*△\s+Permission required\s*$/u.test(lines[i] ?? "")) continue;
      const section = lines.slice(i, end).map((line) => line.replace(/^\s*[┃│](?:  )?/u, ""));
      const actions = section.findIndex((line) => /\bAllow once\s+(?:Always allow\s+)?Reject\b/.test(line));
      if (actions < 0) return null;
      const sidebar = openCodeSidebarPath.test(lines[end - 1] ?? "") ? section.pop()?.trim() : null;
      // The active choice is indicated by background color only. Enter on
      // this screen could save a project-wide grant; let the TUI display it.
      const footer = section
        .slice(actions)
        .map((line) => line.trim())
        .join(" ")
        .trim();
      if (/⇆\s+select\s+enter\s+confirm\s*$/u.test(footer)) {
        if (sidebar) section.push(sidebar);
        return { start: i, lines: section, kind: "opencode-permission" };
      }
      return null;
    }
  }
  return null;
}

// Only the block containing the unique cursor is actionable. A reason, shell
// command, or patch directly above it may contain its own numbered list.
export function requestMenu(kind: string, lines: string[]) {
  if (kind === "claude-trust") kind = "menu";
  if (kind === "claude-question" || kind === "claude-answer") return claudeAskMenu(lines);
  if ((kind === "copilot-question" || kind === "copilot-answer") && lines.at(-1)?.startsWith("↑/↓ select")) return copilotAskMenu(lines);
  if (!["menu", "claude-permission", "codex-question", "codex-decision", "pi-question"].includes(kind)) return null;
  if (lines.some((line) => /\b(?:space to (?:toggle|select)|select multiple|to clear notes)\b/i.test(line))) return null;
  const cursors = lines.map((line, i) => (cursorRow.test(line) ? i : -1)).filter((i) => i >= 0);
  if (cursors.length !== 1) return null;
  const cursor = cursors[0];
  if (cursor === undefined) return null;
  const match = lines[cursor]?.match(cursorRow);
  if (!match) return null;
  const [, indent = "", space = "", selected = ""] = match;
  const textColumn = indent.length + 1 + space.length;
  const ordered = /^\d+\.\s+\S/.test(selected);
  if (!ordered && kind !== "menu") return null;
  if (
    !ordered &&
    !lines.slice(0, cursor).some((line) => /^\s*(?:select|choose)\b|\?\s*$/i.test(line)) &&
    !lines.slice(cursor + 1).some((line) => menuFooter.test(line))
  )
    return null;
  let start = cursor,
    end = cursor + 1;
  const rowOrContinuation = (line: string) => {
    const column = line.search(/\S/u);
    return column >= textColumn && !menuFooter.test(line) && (column === textColumn || ordered);
  };
  while (start > 0 && rowOrContinuation(lines[start - 1] ?? "")) start--;
  while (end < lines.length && rowOrContinuation(lines[end] ?? "")) end++;
  const options: RequestOption[] = [];
  for (let i = start; i < end; i++) {
    const label = (i === cursor ? selected : (lines[i] ?? "").trim()).trim();
    if (i !== cursor && (lines[i] ?? "").search(/\S/u) > textColumn) {
      if (!options.length) return null;
      const last = options.at(-1);
      if (!last) return null;
      last.label += " " + label;
      last.endLineIndex = i;
      continue;
    }
    const numberedRow = /^(\d+)\.\s+(.+)$/u.exec(label);
    if (Boolean(numberedRow) !== ordered) return null;
    const ordinal = ordered && numberedRow ? Number(numberedRow[1]) : options.length + 1;
    if (options.length && ordinal !== (options.at(-1)?.ordinal ?? 0) + 1) return null;
    const text = numberedRow?.[2] ?? label;
    if (/^(?:\[[ x✓]\]|[☐☑])\s*/iu.test(text)) return null;
    options.push({ label: text, ordinal, lineIndex: i, key: null });
  }
  if (options.length < (kind === "pi-question" ? 1 : 2)) return null;
  if (kind === "codex-decision") {
    for (const option of options) {
      const shortcut = option.label.match(/^(.*?)\s+\((\S+)\)$/u);
      if (shortcut && nativeKey(shortcut[2] ?? "")) {
        option.label = shortcut[1] ?? option.label;
        option.key = nativeKey(shortcut[2] ?? "");
      }
    }
  }
  const selectedIndex = options.findIndex((option) => option.lineIndex === cursor);
  const footer = lines.slice(end).filter((line) => line.trim());
  // Questions keep option selection separate from submitting an answer/page.
  const confirmKey =
    kind === "codex-decision"
      ? nativeKey(
          footer
            .at(-1)
            ?.trim()
            .match(/^Press (\S+) to confirm/i)?.[1] ?? "",
        )
      : kind === "claude-permission" ||
          kind === "pi-question" ||
          (kind === "menu" && footer.some((line) => /\benter (?:to )?(?:select|confirm)\b/i.test(line)))
        ? "enter"
        : null;
  return { options, selectedIndex, confirmKey, start, end };
}

export function requestMenuIdentity(prompt: Prompt, menu: NonNullable<ReturnType<typeof requestMenu>>) {
  if (prompt.approvalKind === "codex-question") {
    // A move can scroll the list or uncommit a previously submitted answer.
    // Keep the page, question text, footer bindings and total option count.
    // The action separately verifies the clicked ordinal and its label.
    const header = prompt.approvalLines.slice(0, menu.start).map((line, i) => (i === 0 ? line.replace(/ \(\d+ unanswered\)/, "") : line));
    const footer = prompt.approvalLines.slice(menu.end).map((line) => line.replace(/\boption \d+\/(\d+)/i, "option */$1"));
    return requestIdentity({ ...prompt, approvalLines: [...header, ...footer] });
  }
  const rows = new Map(menu.options.map((option) => [option.lineIndex, option]));
  const lines = prompt.approvalLines.map((line, i) => {
    const row = rows.get(i);
    if (row) return JSON.stringify([row.ordinal, row.label, row.key]);
    return line;
  });
  if (prompt.approvalKind === "claude-question" || prompt.approvalKind === "claude-answer") {
    // Moving to Claude's free-text or Submit row changes its footer.
    return requestIdentity({ ...prompt, approvalKind: "claude-question", approvalLines: lines.slice(0, -1) });
  }
  if (prompt.approvalKind === "copilot-answer")
    return requestIdentity({ ...prompt, approvalKind: "copilot-question", approvalLines: lines });
  return requestIdentity({ ...prompt, approvalLines: lines });
}

export function pendingCodexSelection(prompt: Prompt | null | undefined, index: number) {
  if (prompt?.approvalKind !== "codex-question") return null;
  const menu = requestMenu(prompt.approvalKind, prompt.approvalLines);
  const option = menu?.options[index];
  if (!menu || menu.confirmKey || option?.ordinal == null) return null;
  const identity = requestMenuIdentity(prompt, menu);
  if (!identity) return null;
  return {
    submit: false,
    indexIn(current: Prompt | null | undefined) {
      if (current?.approvalKind !== "codex-question") return -1;
      if (requestIdentity(current) === requestIdentity(prompt)) return index;
      const moved = requestMenu(current.approvalKind, current.approvalLines);
      if (!moved || requestMenuIdentity(current, moved) !== identity) return -1;
      const selected = moved.options[moved.selectedIndex];
      return selected?.ordinal === option.ordinal && selected.label === option.label ? moved.selectedIndex : -1;
    },
  };
}

export function requestControls(kind: string, lines: string[]) {
  const keys: Control[] = [];
  const add = (key: string | null, label: string, lineIndex?: number, endLineIndex?: number) => {
    if (key && !keys.some((item) => item.key === key)) keys.push({ key, label, lineIndex, ...(endLineIndex ? { endLineIndex } : {}) });
  };
  const menu = requestMenu(kind, lines);
  menu?.options.forEach(({ key, label, lineIndex, endLineIndex }, index) => {
    if (key && menu.options.filter((row) => row.key === key).length === 1) add(key, label, lineIndex, endLineIndex);
    else keys.push({ label, lineIndex, index, ...(endLineIndex ? { endLineIndex } : {}) });
  });
  if (kind === "codex-decision") {
    const footer = lines
      .at(-1)
      ?.trim()
      .match(/^Press (\S+) to confirm or (\S+) to (cancel|go back)(?: or (\S+) to open thread)?$/i);
    if (footer) {
      add(nativeKey(footer[1] ?? ""), "Confirm selection");
      add(nativeKey(footer[2] ?? ""), footer[3] === "cancel" ? "Cancel" : "Go back");
      if (footer[4]) add(nativeKey(footer[4]), "Open requesting thread");
    }
  } else if (kind === "codex-question" || kind === "codex-answer") {
    if (kind === "codex-answer" && codexForm(lines)?.empty) {
      add("escape", "Go back");
      return keys;
    }
    const footer = codexQuestionFooter(lines);
    if (footer.includes("←/→ to navigate questions")) {
      add("left", "Previous question");
      add("right", "Next question");
    }
    if (footer.includes("⌃p / ⌃n change question")) {
      add("ctrl+p", "Previous question");
      add("ctrl+n", "Next question");
    }
    if (footer.includes("tab to add notes")) add("tab", "Add notes");
    if (footer.includes("tab or esc to clear notes")) add("tab", "Clear notes");
    const submit = footer.match(submitHint);
    if (submit) add(nativeKey(submit[1] ?? ""), submit[2] === "all" ? "Submit all answers" : "Submit answer");
    const interrupt = footer.match(/(\S+) to interrupt\b/i);
    if (interrupt) add(nativeKey(interrupt[1] ?? ""), "Interrupt turn");
  } else if ((kind === "claude-question" || kind === "claude-answer") && menu) {
    if (lines.at(-1)?.includes("←/→ to switch")) {
      add("left", "Previous question");
      add("right", "Next question");
    }
    add("escape", "Cancel");
  } else if (kind === "copilot-question" || kind === "copilot-answer") {
    const hints = lines.at(-1) ?? "";
    if (menu?.confirmKey === "space") add("enter", "Submit answer");
    if (hints.includes("shift+tab prev")) add("shift+tab", "Previous question");
    if (hints.includes("tab next")) add("tab", "Next question");
    if (hints.endsWith(" · ctrl+d decline · esc cancel")) add("ctrl+d", "Decline");
    add("escape", "Cancel");
  } else if (kind === "claude-permission" && menu) {
    add("escape", "Cancel");
  } else if (kind === "grok-question" || kind === "grok-answer") {
    return grokQuestionControls(lines, kind === "grok-answer");
  } else if (kind === "grok-permission") {
    for (const [i, line] of lines.entries()) {
      const row = /^(\d)\s+\([●○]\)\s+(Yes, proceed|No, reject \(type to add feedback\))$/u.exec(line);
      if (row && lines.filter((s) => s.startsWith(row[1] + " ")).length === 1) add(row[1] ?? "", row[2] ?? "", i);
    }
  } else if (kind === "opencode-question" || kind === "opencode-answer") {
    const menu = openCodeQuestion(lines);
    if (!menu) return keys;
    if (!menu.answer) keys.push(...menu.options);
    if (!menu.answer && lines.at(-1)?.startsWith("⇆ tab")) {
      add("left", "Previous");
      add("right", "Next");
    }
    if (menu.submit) add("enter", "Submit all answers");
    add("escape", menu.answer ? "Go back" : "Dismiss");
  } else if (kind === "opencode-permission") {
    if (lines.some((line) => /\bfullscreen\s+⇆\s+select\s+enter\s+confirm\s*$/u.test(line))) add("escape", "Reject");
  } else if (isPiRequest(kind)) {
    if (lines.at(-1)?.startsWith("Tab/←→ navigate")) {
      add("left", "Previous question");
      add("right", "Next question");
    }
    if (kind === "pi-submit" && lines.at(-2)?.trim() === "Press Enter to submit") add("enter", "Submit all answers");
    if (kind === "pi-answer") add("enter", "Submit answer");
    add("escape", lines.at(-1)?.startsWith("Enter to submit •") ? "Go back" : "Cancel");
  } else if (kind === "menu" || kind === "claude-trust") {
    if (menu?.confirmKey) add(menu.confirmKey, "Confirm selection");
    const cancel = menu && menuEscapeLabel(lines.slice(menu.end));
    if (cancel) add("escape", cancel);
  } else if (kind === "confirm") {
    add("y", "Yes (y)");
    add("n", "No (n)");
    add("enter", "Press Enter");
  } else if (kind === "retry-wait") add("escape", "Cancel automatic retry");
  return keys;
}
