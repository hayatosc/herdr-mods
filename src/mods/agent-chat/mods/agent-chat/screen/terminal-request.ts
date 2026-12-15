import type { Prompt, RequestOption, Control } from "./types.ts";
import { piDialogEnd } from "./model-picker.ts";
import { grokPermission } from "./controls-grok.ts";

// hc's screen is plain text. Use controls the current CLI screen identifies,
// including its actual bindings when the user has remapped them.
const questionHeader = /^Question \d+\/\d+(?: \(\d+ unanswered\))?(?: · auto-resolves in .+)?$/;
const submitHint = /(?:^|\|\s*)(\S+) to submit (answer|all)(?=\s*\||$)/i;
const numbered = /^\s*[›❯>]?\s*\d+\.\s+\S/u;
const decisionFooter = /^Press \S+ to confirm or \S+ to (?:cancel|go back)(?: or \S+ to open thread)?$/i;
const cursorRow = /^(\s*)[›❯>→▸▶](\s+)(\S.*)$/u;
const codexInputPrompts = new Map([
  ["Custom review instructions", "› Type instructions and press Enter"],
  ["Name thread", "› Type a name and press Enter"],
]);
const menuFooter = /(?:\b(?:enter|return) (?:to )?(?:confirm|select)|\besc(?:ape)? (?:to )?(?:cancel|close)|[↑↓] (?:to )?navigate)/i;

// A label or command body can mention "Esc to cancel". Only accept native
// key hints below the last option, with a complete dismissal instruction.
export function menuEscapeLabel(lines: string[]) {
  const hints = lines.flatMap((line) => line.trim().split(/\s*(?:[·•|,]|\bor\b)\s*|\s{2,}/i)).filter(Boolean);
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
  const lines = prompt.approvalLines.map((line, i) =>
    i === 0 && ["codex-question", "codex-answer"].includes(prompt.approvalKind ?? "")
      ? line.replace(/ · auto-resolves in [\dhms ]+$/i, "")
      : line,
  );
  return JSON.stringify([prompt.approvalKind, lines, prompt.approvalContext ?? null]);
}

// Codex's PTY exposes the current page instead of a request ID. Its prompt
// text and page survive option selection, countdown and footer changes.
// Keep unseen sibling pages only when the process and turn are identified.
export function questionDraftScope(
  target: { app?: string; processId?: string | number | null; turn?: number | null } | null,
  prompt: Prompt | null,
) {
  if (
    target &&
    (prompt?.approvalKind === "pi-answer" ||
      (prompt?.approvalKind === "codex-answer" && codexInputPrompts.has(prompt.approvalLines?.[0]?.trim() ?? "")))
  ) {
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

export function nativeTerminalRequest(lines: string[], agent: string, status: string | null) {
  if (agent === "grok") return grokPermission(lines);
  let end = lines.length;
  while (end && !(lines[end - 1] ?? "").trim()) end--;
  const tail = lines.slice(0, end);
  if (agent === "claude" && status === "blocked" && /^Esc to cancel · Tab to amend$/i.test(tail.at(-1)?.trim() ?? "")) {
    const start = tail.findLastIndex((line) => /^\s*Bash command\s*$/.test(line));
    const question = tail.findLastIndex((line) => /^\s*Do you want to proceed\?\s*$/.test(line));
    if (
      start > 0 &&
      /^\s*─{3,}\s*$/u.test(tail[start - 1] ?? "") &&
      question > start &&
      tail.slice(question + 1).some((line) => /^\s*❯\s*\d+\.\s+\S/u.test(line))
    ) {
      // Include the actual command, not just the identical numbered responses.
      return { start, lines: tail.slice(start), kind: "claude-permission" };
    }
  }
  if (agent === "pi") {
    const innerEnd = piDialogEnd(lines, end);
    if (innerEnd && /^enter submit\s+escape\/ctrl\+c cancel$/i.test((lines[innerEnd - 1] ?? "").trim())) {
      let start = innerEnd - 2;
      while (start >= 0 && !/^\s*[─━]{3,}\s*$/u.test(lines[start] ?? "")) start--;
      if (start >= 0) {
        const section = lines.slice(start + 1, innerEnd).filter((line) => line.trim());
        if (section.length >= 3 && /^\s*>(?:\s|$)/.test(section[1] ?? "")) {
          // hc send appends text. A field already edited in the native TUI
          // must stay there so we cannot accidentally concatenate two answers.
          const empty = section.length === 3 && (section[1] ?? "").trim() === ">";
          return { start, lines: section, kind: empty ? "pi-answer" : "pi-input" };
        }
      }
    }
  }
  if (agent === "codex") {
    if (/^enter submit · esc back$/i.test(tail.at(-1)?.trim() ?? "")) {
      const start = tail.findLastIndex((line) => codexInputPrompts.has(line.trim()));
      const content =
        start >= 0
          ? tail
              .slice(start, -1)
              .map((line) => line.trim())
              .filter(Boolean)
          : [];
      if (content.length === 2 && content[1] === codexInputPrompts.get(content[0] ?? "")) {
        return { start, lines: tail.slice(start), kind: "codex-answer" };
      }
    }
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
    for (let i = end - 1; i >= 0; i--) {
      if (!/^\s*[┃│]?\s*△\s+Permission required\s*$/u.test(lines[i] ?? "")) continue;
      const section = lines.slice(i, end);
      const actions = section.findIndex((line) => /\bAllow once\s+(?:Always allow\s+)?Reject\b/.test(line));
      if (actions < 0) return null;
      // The active choice is indicated by background color only. Enter on
      // this screen could save a project-wide grant; let the TUI display it.
      const footer = section
        .slice(actions)
        .map((line) => line.replace(/^\s*[┃│]\s*/u, "").trim())
        .join(" ")
        .trim();
      if (/⇆\s+select\s+enter\s+confirm\s*$/u.test(footer)) {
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
  if (!["menu", "claude-permission", "codex-question", "codex-decision"].includes(kind)) return null;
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
  if (options.length < 2) return null;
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
      : kind === "claude-permission" || (kind === "menu" && footer.some((line) => /\benter (?:to )?(?:select|confirm)\b/i.test(line)))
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
  return requestIdentity({ ...prompt, approvalLines: lines });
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
    if (kind === "codex-answer" && codexInputPrompts.has((lines[0] ?? "")?.trim()) && lines.at(-1)?.trim() === "enter submit · esc back") {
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
  } else if (kind === "claude-permission" && menu) {
    add("escape", "Cancel");
  } else if (kind === "grok-permission") {
    for (const [i, line] of lines.entries()) {
      const row = /^(\d)\s+\([●○]\)\s+(Yes, proceed|No, reject \(type to add feedback\))$/u.exec(line);
      if (row && lines.filter((s) => s.startsWith(row[1] + " ")).length === 1) add(row[1] ?? "", row[2] ?? "", i);
    }
  } else if (kind === "opencode-permission") {
    if (lines.some((line) => /\bfullscreen\s+⇆\s+select\s+enter\s+confirm\s*$/u.test(line))) add("escape", "Reject");
  } else if (kind === "pi-answer" || kind === "pi-input") {
    if (kind === "pi-answer") add("enter", "Submit answer");
    add("escape", "Cancel");
  } else if (kind === "menu") {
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
