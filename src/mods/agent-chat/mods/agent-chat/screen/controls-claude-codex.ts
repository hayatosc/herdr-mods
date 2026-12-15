import type { Choice, Dialog, MenuBuilder } from "./types.ts";
const claudePanelTitles = new Set([
  "Resume session",
  "Memory",
  "Hooks",
  "Effort",
  "↯ Fast mode",
  "Login",
  "Add directory to workspace",
  "Teach auto mode about your environment?",
  "Auto-compact window",
  "Goal",
  "Connect to an IDE",
  "Export conversation",
  "Power-ups",
  "Rewind",
  "Scroll speed",
  "Skills",
  "Background",
  "Theme",
  "Dynamic workflows",
  "Submit feedback / bug report",
]);
const codexChoiceTitles = new Set([
  "Where should the new conversation run?",
  "Where should the forked conversation run?",
  "Select a review preset",
  "Update Model Permissions",
  "Subagents",
  "Skills",
  "Worktrees",
  "Export conversation",
  "Enable memories?",
  "Daemon",
  "Remote control",
  "TUI mode for next launch",
  "Select Pet",
  "How was this?",
]);

// These panels own the terminal input even while the harness reports idle.
// Match both the native title and its last key hint before exposing controls.
export function commandPanel(lines: string[], end: number, agent: string, menu: MenuBuilder): Dialog | null {
  if (!end) return null;
  const last = (lines[end - 1] ?? "").trim();
  const panel = (start: number, title: string, notice: string, close = false) => ({
    start,
    picker: {
      kind: close ? "command-panel" : "terminal-only",
      title,
      notice,
      options: [],
      lines: [],
      selectedOptionIdx: -1,
      cancelLabel: close ? "Close" : null,
    },
  });
  if (agent === "claude") {
    const frame = lines.slice(0, end).findLastIndex((line) => /^\s*▔{3,}\s*$/u.test(line));
    if (frame < 0) return null;
    const title = lines[frame + 1]?.trim() ?? "";
    if (title === "Get the Claude app on your phone") {
      const hints = lines
        .slice(frame + 2, end)
        .map((line) => line.trim())
        .filter(Boolean);
      const qr = hints.indexOf("Esc to close");
      if (
        qr > 0 &&
        hints[qr - 1] === "Scan the QR code, or visit claude.ai/mobile" &&
        hints.slice(qr + 1).length >= 3 &&
        hints.slice(qr + 1).every((s) => /^[▀▄█ ]+$/.test(s))
      ) {
        return panel(frame, title, "Open the terminal to scan the QR code.", true);
      }
    }
    if (!/\bEsc to (?:close|cancel|go back)$/i.test(last)) return null;
    if (/^\/btw\s+\S/.test(title) && last === "c to copy · f to fork · Esc to close") {
      const answer = lines
        .slice(frame + 2, end - 1)
        .map((line) => line.trim())
        .filter(Boolean)
        .join("\n")
        .slice(0, 1400);
      return panel(frame, title, answer, true);
    }
    const tabs =
      /^(?:Settings\s+Status\s+Config\s+Usage\s+Stats|Help\s+General\s+Commands\s+Custom commands|Permissions\s+Recently blocked\b.*|Plugins\s+Discover\s+Installed\s+Marketplaces\s+Errors|Sandbox\s+Dependencies)$/i;
    if (!claudePanelTitles.has(title) && !tabs.test(title)) return null;
    if (/^Login$/i.test(title)) {
      return { ...panel(frame, "Claude sign-in", "Complete sign-in in the terminal."), privateFields: true };
    }
    if (title === "Submit feedback / bug report") {
      return { ...panel(frame, title, "Describe the issue and review what will be shared in the terminal.", true), privateFields: true };
    }
    const content = lines
      .slice(frame + 2, end - 1)
      .map((line) => line.trim())
      .filter(Boolean);
    if (title === "Effort") {
      const body = lines.slice(frame + 2, end - 1);
      const footer = body
        .concat(last)
        .map((s) => s.trim())
        .join(" ");
      const confirm = /\bs to use this session only · Enter to save · Esc to cancel$/i.test(footer)
        ? "s"
        : /Enter to use this session only · Esc to cancel$/i.test(footer)
          ? "enter"
          : null;
      const rail = body.findIndex((line) => /─▲|▲─/u.test(line));
      const track = body[rail]?.match(/─*▲─*/u);
      const labels = body[rail + 1];
      if (confirm && /←\/→ to adjust/i.test(footer) && track && labels) {
        const column = (track.index ?? 0) + track[0].indexOf("▲");
        const levels = [...labels.matchAll(/\b(?:low|medium|high|xhigh|max)\b/g)].filter(
          (m) => m.index >= (track.index ?? 0) && m.index < (track.index ?? 0) + track[0].length,
        );
        const options = levels.map((m) => ({ text: m[0], selected: column >= m.index && column < m.index + m[0].length }));
        if (options.some((o) => o.selected)) {
          const picker = menu("claude-effort", title, options, confirm, null, null, "Cancel");
          picker.notice = "Applies to this session.";
          return { start: frame, picker };
        }
      }
    }
    if (title === "Export conversation" && last === "↑/↓ to navigate · Enter to select · Esc to cancel") {
      const options: Choice[] = [];
      for (const line of content) {
        const row = /^(❯\s+)?(Copy to clipboard|Save to file)\s{2,}(.+)$/u.exec(line);
        if (row) options.push({ selected: Boolean(row[1]), text: row[2] ?? "", description: row[3] ?? "", ordinal: options.length + 1 });
      }
      if (options.length === 2 && options.filter((o) => o.selected).length === 1) {
        return { start: frame, picker: menu("claude-choice", title, options, "enter", null, null, "Cancel") };
      }
    }
    return panel(frame, title.replace(/\s{2,}/g, " · "), content.slice(0, 14).join("\n").slice(0, 1400), true);
  }
  if (agent !== "codex") return null;
  if (
    /^← for agents · \? for shortcuts · Side from main thread · \^\/ to switch · \^c to close(?:\s+⚠\s*\d+ warnings? · f2 to view)?$/iu.test(
      last,
    )
  ) {
    return {
      ...panel(end - 1, "Codex side chat", "Open the terminal to continue the side chat or switch back to the main thread."),
      sideChat: true,
    };
  }
  const previousFooter = lines.slice(0, end - 1).findLastIndex((line) => line.trim() === last);
  const find = (re: RegExp) => {
    const index = lines.slice(0, end - 1).findLastIndex((line) => re.test(line.trim()));
    return index > previousFooter ? index : -1;
  };
  for (const [title, footer] of [
    ["Keymap", /^(?:left\/right group · ).*\besc close$/],
    ["Experimental features", /^space toggle · enter save · esc cancel$/],
    ["Hooks", /^enter details · esc close$/],
    ["Plugins", /^←\/→ tabs · enter details · tab toggle · esc close$/],
    ["Configuration", /^left\/right group · \/ search · enter open · esc clear search\/close$/],
    ["Configure Status Line", /^space toggle · ←\/→ reorder · enter save · esc cancel$/],
    ["Configure Terminal Title", /^space toggle · ←\/→ reorder · enter save · esc cancel$/],
  ] as const) {
    if (!footer.test(last)) continue;
    const start = lines.slice(previousFooter + 1, end - 1).findLastIndex((line) => line.trim() === title);
    if (start >= 0) return panel(previousFooter + 1 + start, title, "Open the terminal to use this panel.", !last.includes("clear search"));
  }
  if (last === "enter choose slot · esc back") {
    const start = find(/^New preset$/);
    if (start >= 0) return panel(start, "New preset", "Edit the preset prompt in the terminal.", true);
  }
  if (/^k keep & next · esc dismiss & close · \^o copy · ←\/→ warning · ↓ scroll$/.test(last)) {
    const start = find(/^Warnings · \d+ of \d+ · /);
    if (start >= 0) return panel(start, (lines[start] ?? "").trim(), "Open the terminal to read or dismiss warnings.");
  }
  for (let i = end - 1; i >= Math.max(0, end - 8); i--) {
    if (!/^n · new\s+s · from settings\s+e · edit\s+d · delete\s+esc · close$/.test((lines[i] ?? "").trim())) continue;
    const background = lines
      .slice(i + 1, end)
      .map((l) => l.trim())
      .filter(Boolean);
    if (background.every((line) => /^› Ask Codex to do anything$|^[\w.-]+(?:\s+\w+)*\s+·\s+\S|^← for agents\s*·/u.test(line))) {
      const start = find(/^Presets$/);
      if (start >= 0) return panel(start, "Presets", "Open the terminal to manage presets.", true);
    }
  }
  if (last === "enter submit · esc back") {
    const start = find(/^(?:Custom review instructions|Name thread)$/);
    if (start >= 0) return panel(start, (lines[start] ?? "").trim(), "Continue editing in the terminal.", true);
  }
  if (/^enter select · esc back$/i.test(last)) {
    const logs = find(/^Include logs and session history\?$/);
    if (logs >= 0)
      return {
        ...panel(logs, "Include logs and session history?", "Review the files and choose what to include in the terminal.", true),
        privateFields: true,
      };
    const privateChoice = find(/^(?:(?:Delete|Archive) this session\?|Select Syntax Theme)$/);
    if (privateChoice >= 0) {
      // Archive/delete have no thread identifier on confirmation, and theme rows
      // overlap the syntax preview. Keep these choices in the native view.
      return panel(privateChoice, (lines[privateChoice] ?? "").trim(), "Open the terminal to review this selection.", true);
    }
    const access = find(/^Enable full access\?$/);
    if (access >= 0) {
      // Wide terminals paint this panel over the still-visible chat. Crop
      // the underlying composer and preserve the confirmation's native scope.
      const left = (lines[access] ?? "").indexOf("Enable");
      const body = lines.slice(access + 1, end - 1);
      const options: Choice[] = [];
      for (const line of body) {
        const row = /^\s*(›)?\s*([12])\.\s+(Yes, continue anyway|Cancel)\s{2,}(.+)$/u.exec(line);
        if (row)
          options.push({ selected: Boolean(row[1]), ordinal: Number(row[2]), text: row[3] ?? "", description: (row[4] ?? "").trim() });
      }
      if (
        options.length !== 2 ||
        options[0]?.ordinal !== 1 ||
        options[0]?.text !== "Yes, continue anyway" ||
        options[1]?.ordinal !== 2 ||
        options[1]?.text !== "Cancel" ||
        options.filter((o) => o.selected).length !== 1
      ) {
        return panel(access, "Enable full access?", "Review the permission scope in the terminal.");
      }
      const picker = menu("codex-choice", "Enable full access?", options, "enter", null, null, "Go back");
      picker.notice = body
        .slice(
          0,
          body.findIndex((line) => /^\s*(?:›\s*)?1\.\s/u.test(line)),
        )
        .map((line) => line.slice(left).trim())
        .filter(Boolean)
        .join(" ");
      return { start: access, picker };
    }
    const branch = find(/^Select a base branch$/);
    if (branch >= 0 && lines.slice(branch + 1, end - 1).some((s) => s.trim() === "Type to search branches")) {
      return panel(branch, "Select a base branch", "Search and select the branch in the terminal.", true);
    }
    const heading = lines.slice(0, end - 1).findLastIndex((line) => codexChoiceTitles.has(line.trim()));
    if (heading <= previousFooter) return null;
    const options: Choice[] = [];
    const section = lines.slice(heading + 1, end - 1);
    const firstRow = section.findIndex((line) => /^\s*(?:›\s*)?\d+\.\s/u.test(line));
    const handoff = () => panel(heading, (lines[heading] ?? "").trim(), "Open the terminal to review and select an option.", true);
    if (firstRow < 0) return handoff();
    const left = (lines[heading] ?? "").search(/\S/u);
    const notes = section
      .slice(0, firstRow)
      .map((line) => line.slice(left).trim())
      .filter(Boolean);
    for (const line of section.slice(firstRow)) {
      if (!line.trim()) continue;
      const row = /^\s*(›)?\s*(\d+)\.\s+(.+?)\s*$/u.exec(line);
      if (!row) {
        if (/^\s*Learn more: https:\/\//.test(line)) {
          notes.push(line.trim());
          continue;
        }
        if (options.length && line.search(/\S/u) > left + 3) {
          const previous = options.at(-1);
          if (!previous) return null;
          previous.description = (previous.description ?? "") + " " + line.trim();
          continue;
        }
        return handoff();
      }
      const [text = "", ...detail] = (row[3] ?? "").split(/\s{2,}/u);
      const ordinal = Number(row[2]);
      if (options.length && ordinal !== (options.at(-1)?.ordinal ?? 0) + 1) return null;
      options.push({ text, description: detail.join(" "), ordinal, selected: Boolean(row[1]), current: /\(current\)$/.test(text) });
    }
    if (options.filter((row) => row.selected).length !== 1) return null;
    const picker = menu("codex-choice", (lines[heading] ?? "").trim(), options, "enter", null, null, "Go back");
    if (notes.length) picker.notice = notes.join("\n");
    return { start: heading, picker };
  }
  if (last === "q close" && /↑\/↓ to scroll · pgup\/pgdn to page · home\/end to jump/.test(lines[end - 2] ?? "")) {
    const start = find(/^\/ D I F F \//);
    if (start >= 0) return panel(start, "Git diff", "Open the terminal to scroll through changes. Press q to close.");
  }
  if (/↑\/↓ browse$/.test(last) && lines[end - 2]?.includes("enter resume") && lines[end - 2]?.includes("esc exit")) {
    const start = find(/^Resume a previous session$/);
    if (start >= 0) return panel(start, "Resume a previous session", "Open the terminal to browse and resume a session.", true);
  }
  if (last === "? help  esc back  ↑/↓ move  enter open  n new") {
    const start = find(/^Agent command center\s+Group:/i);
    if (start >= 0) return panel(start, "Agent command center", "Open the terminal to manage agents.", true);
  }
  for (let i = end - 2; i >= Math.max(0, end - 8); i--) {
    const rest = lines
      .slice(i + 1, end)
      .map((line) => line.trim())
      .filter(Boolean);
    if (
      (lines[i] ?? "").trim() === "enter/tab insert · esc close · ↑/↓ select · ←/→ filter" &&
      /^›\s+@\S*$/u.test(rest[0] ?? "") &&
      rest.length <= 3 &&
      rest.slice(1).every((line) => /^[\w.-]+(?:\s+\w+)*\s+·\s+\S|^← for agents\s*·/u.test(line))
    ) {
      return panel(i, "Choose a mention", "Open the terminal to insert a mention into the native composer.");
    }
  }
  return null;
}
