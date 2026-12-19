import type { Choice, Control, Dialog } from "./types.ts";
import { modelMenu, nativeDialog } from "./dialog.ts";
import { textHash } from "../core/text-hash.ts";
import { commandDraft } from "./command-draft.ts";
import { grokEnd, grokFrame, grokOverlay } from "../../../../../shared/grok-editor.ts";
const rule = /^\s*─{5,}\s*$/u;

export function grokModel(lines: string[]) {
  return grokFrame(lines, grokEnd(lines))?.model ?? null;
}

export function grokContext(lines: string[]) {
  const frame = grokFrame(lines, grokEnd(lines));
  if (!frame) return null;
  if (frame.minimal) return frame.minimal + " tokens";
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /^\s*\S.*\s{2,}(\d+(?:\.\d+)?[kKmM]?\s*\/\s*\d+(?:\.\d+)?[kKmM]?)\s*│\s*(?:‹ \d+\/\d+ ›\s*│\s*)?\[Dashboard\]\s*$/.exec(
      lines[i] ?? "",
    );
    if (match) return match[1] + " tokens";
  }
  return null;
}

const answerRow = /^([1-9z]) (\([○●]\)|\[[ x]\]) (\S.*)$/u;

export function grokQuestionControls(lines: string[], answer: boolean) {
  const actions: Control[] = [];
  if (answer) return [{ key: "escape", label: "Go back" }];
  const guide = lines.at(-1) ?? "";
  if (guide.endsWith("Enter:edit")) {
    // After Esc the custom row still consumes digits as text.
    return [
      { key: "up", label: "Return to choices" },
      { key: "enter", label: "Edit answer" },
    ];
  }
  for (const [lineIndex, line] of lines.entries()) {
    const match = answerRow.exec(line);
    if (match?.[1]) actions.push({ key: match[1], label: line.slice(2), lineIndex });
  }
  if (guide.includes("←/→ question")) {
    actions.push(
      { key: "left", label: "Previous question" },
      { key: guide.endsWith("Enter:next") ? "enter" : "right", label: "Next question" },
    );
  }
  if (guide.endsWith("Enter:submit") && actions.some((action) => action.label.startsWith("[x] ")))
    actions.push({ key: "enter", label: "Submit answers" });
  return actions;
}

export function grokRequest(lines: string[], question: boolean) {
  const end = lines.length;
  const footer = lines[end - 1]?.trim() ?? "";
  const answer = /^Enter:submit +│ +Esc:back$/u.test(footer);
  if (
    question
      ? !answer && !/^Tab:next answer +│ +Esc:(?:scrollback|unselect) +│ +Shift\+x:dismiss$/u.test(footer)
      : !/^[\d/]+:select\s+│\s+Tab:next option\s+│\s+→:scope\s+│\s+Ctrl\+c:cancel\s+│\s+Esc:scrollback$/u.test(footer)
  )
    return null;
  let bottom = end - 2;
  while (bottom >= 0 && !(lines[bottom] ?? "").trim()) bottom--;
  let start = bottom;
  while (start >= 0 && /^\s*┃/.test(lines[start] ?? "")) start--;
  const body = lines.slice(start + 1, bottom + 1).map((line) => line.replace(/^\s*┃\s*/u, ""));
  if (question) {
    const guide = body.at(-2) ?? "";
    if (
      body.at(-1) !== "" ||
      body.at(-3) !== "" ||
      !/^(?:↑\/↓ navigate|\[\d+\/\d+\] ↑\/↓ navigate · ←\/→ question) · y copy +Enter:(?:select|submit|edit|next)$/u.test(guide)
    )
      return null;
    const first = body.findIndex((line) => answerRow.test(line));
    if (first < 2 || !body.slice(0, first).some(Boolean) || body[first - 1] !== "") return null;
    const rows = body.slice(first, -3);
    const multi = rows[0]?.startsWith("1 [");
    if (
      rows.length < 2 ||
      !rows.every((row, i) => {
        const match = answerRow.exec(row);
        return match && match[1] === (i === rows.length - 1 ? "z" : String(i + 1)) && match[2]?.startsWith("[") === multi;
      })
    )
      return null;
    if (answer) {
      if (!guide.endsWith("Enter:edit") || rows.at(-1) !== (multi ? "z [x] ❯" : "z (●) ❯")) return null;
    } else if (rows.at(-1) !== (multi ? "z [ ] Type your answer here" : "z (○) Type your answer here")) return null;
    const page = /^\[\d+\/\d+\]/.exec(guide)?.[0];
    const content = body.slice(0, answer ? -4 : -3);
    if (page) content.unshift(page);
    return { start: start + 1, lines: [...content, guide], kind: answer ? "grok-answer" : "grok-question" };
  }
  const choices = body.findIndex((line) => /^\d\s+\([●○]\)\s/.test(line));
  const scope = body.slice(0, choices);
  if (
    choices < 0 ||
    !scope.some((line) => /^›\s+\S/.test(line)) ||
    !scope.some((line) => /^│\s+\S/.test(line)) ||
    !scope.includes("→ narrow scope") ||
    scope.some((line) => line.includes("…")) ||
    body.filter((line) => /\(●\)/u.test(line)).length !== 1
  )
    return null;
  return { start: start + 1, lines: [...body, footer], kind: "grok-permission" };
}

const modelHint = "/model <model> [window] [effort]";
const effortHint = "/effort <level>";

function grokOptions(lines: string[], start: number, effort: boolean, minimal: boolean): Dialog | null {
  const options: Choice[] = [];
  const pattern = minimal ? /^(❯ | {2})([^\s/].*?)\s*$/u : /^ {4}(❯ | {2})(\S.*?)\s*$/u;
  for (const line of lines) {
    const row = pattern.exec(line);
    if (!row) return null;
    const text = (row[2] ?? "").replace(/ \(current\)$/, "");
    options.push({ text, selected: row[1] === "❯ ", current: text !== row[2], available: !text.includes("…") });
  }
  if (options.filter((row) => row.selected).length !== 1 || (minimal && options.filter((row) => row.current).length !== 1)) return null;
  if (effort) {
    const picker = modelMenu("grok-effort", "Set reasoning effort", options, "enter", null, null);
    picker.currentLabel = "Current level";
    return { start, picker };
  }
  const picker = modelMenu("grok-model", "Choose the Grok model", options, "enter", null, null);
  picker.notice = "Grok also saves the selected model as the default for future sessions.";
  return { start, picker };
}

export function grokPicker(lines: string[], end: number, status: string | null): Dialog | null {
  const overlay = grokOverlay(lines, end);
  if (overlay) {
    const content = lines
      .slice(overlay.start + 1, overlay.bottom)
      .map((line) => line.slice(line.indexOf("│") + 1, line.lastIndexOf("│")).trim());
    const panel = nativeDialog(overlay.start, "Grok dialog", "Open the terminal to use or dismiss this dialog.");
    panel.privateFields = true;
    if (
      content.some((line) => /^Context usage\s+Usage limit\s+Session info$/.test(line)) &&
      content.some((line) => /(?:^|\|)\s*Esc close$/.test(line))
    ) {
      const context = content.filter((line) =>
        /^[\d.]+[kKmM]?\s*\/\s*[\d.]+[kKmM]? tokens \([\d.]+%\)$|^[◆◇◈] \p{L}|^Auto-compact at |^Turns: \d/u.test(line),
      );
      const usage = content.filter((line) => /^(?:(?:Input|Output|Total) tokens|Model calls|Cost):\s+/.test(line));
      const info = content.filter((line) => /^(?:Model|Turn|Context|API Backend): \S/.test(line));
      const details = context.length ? context : usage.length ? usage : info;
      if (details.length) {
        panel.picker.kind = "grok-info";
        panel.picker.title = context.length ? "Grok context usage" : usage.length ? "Grok session usage" : "Grok session information";
        panel.picker.notice = details.join("\n");
        panel.picker.cancelLabel = "Close";
      }
    }
    return panel;
  }
  const last = lines[end - 1]?.trim() ?? "";
  if (/^Enter:(?:create|open)(?:\s+│|$)/u.test(last) && lines.some((line) => /^\s*▏?\+ New Agent\b/u.test(line))) {
    return { ...nativeDialog(0, "Select session", "Open the dashboard in the terminal to choose an agent."), privateFields: true };
  }
  if (last === "ctrl+q  quit" && lines.some((line) => line.trim() === "Connecting…")) {
    return nativeDialog(0, "Connecting to Grok Build", "Open the terminal to check the connection.");
  }
  if (/^Grok Build\s+\d+\.\d+\.\d+$/.test(last) && lines.some((line) => /^\s*Sign in with Grok\s+l\s*$/.test(line))) {
    return { ...nativeDialog(0, "Sign in to Grok Build", null, "sign-in"), privateFields: true };
  }
  if (last === "↑/↓ navigate · enter confirm · esc cancel") {
    const divider = lines.findLastIndex((line) => /^─{5,}$/u.test(line));
    const command = lines[divider - 1];
    const effort = command === "❯ " + effortHint;
    if (lines[divider - 2] === "minimal · /help" && (effort || command === "❯ " + modelHint)) {
      const menu = grokOptions(lines.slice(divider + 1, end - 1), divider - 1, effort, true);
      if (menu) return menu;
    }
  }
  const frame = grokFrame(lines, end);
  if (!frame)
    return {
      ...nativeDialog(0, "Grok terminal", "Open the terminal to continue in the current Grok screen."),
      privateFields: true,
    };
  const { start, input } = frame;
  if (frame.vim && frame.vim !== "INSERT")
    return nativeDialog(start, "Grok Vim mode", "Open the terminal and enter Insert mode to continue writing.");
  let above = start - 1;
  while (above >= 0 && !(lines[above] ?? "").trim()) above--;
  if (frame.ready || frame.shell) return null;
  const argumentHint = frame.minimal && (input === effortHint || input === modelHint || input === "/timestamps <off|minimal|on>");
  const command = commandDraft(input, status, !!argumentHint);
  if (command) return { start, picker: { ...command, title: "Grok terminal input" }, privateFields: true };
  if (
    frame.minimal &&
    input &&
    !frame.vim &&
    !input.startsWith("/") &&
    (status === "done" || status === "idle") &&
    lines[above]?.trim() === "minimal · /help"
  ) {
    const result = nativeDialog(
      start,
      "Grok suggestion or unsent text",
      "Sending dismisses the suggestion. If text remains, finish or clear it in the terminal.",
      "grok-suggestion",
    );
    result.picker.cancelLabel = "Dismiss suggestion";
    result.picker.inputHash = textHash(input);
    result.privateFields = true;
    return result;
  }
  let top = above - 1;
  const fallback = () => ({
    ...nativeDialog(
      rule.test(lines[above] ?? "") ? Math.max(0, top) : start,
      "Grok terminal input",
      "Open the terminal to continue editing or choosing an option.",
    ),
    privateFields: true,
  });
  const effort = input === effortHint;
  if (!rule.test(lines[above] ?? "") || (!effort && input !== modelHint)) return fallback();
  while (top >= 0 && /^\s+\S/.test(lines[top] ?? "") && !/^\s*─/.test(lines[top] ?? "")) top--;
  const count = /^\s*─{5,}(\d+)─\s*$/u.exec(lines[top] ?? "");
  if (!count) return fallback();
  if (above - top - 1 !== Number(count[1])) return fallback();
  return grokOptions(lines.slice(top + 1, above), top, effort, false) ?? fallback();
}
