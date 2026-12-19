import type { Choice, Dialog } from "./types.ts";
import { codexForm, inputPanel, modelMenu, nativeDialog } from "./dialog.ts";
import { codexTranscript, terminalEditor } from "../../../../../shared/terminal-editor.ts";
const claudePanelTitles = new Set([
  "Resume session",
  "Switch model?",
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

const compact = (s: string) => s.replace(/\s/gu, "");
const trustWarning = compact(
  "Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. Folder settings can run code automatically, even without a model request. Continue only if you trust these files. Your trust decision will be saved.",
);
const trustOptions = compact("1. Trust and continue 2. Back to Agent Command Center enter continue · esc back · ^c quit");

function codexFolderAccess(setup: string) {
  // Codex drops the key hints first, then clips the options or the warning to the visible rows.
  const first = setup.lastIndexOf("1.Trust");
  if (first >= 0) {
    const options = setup.slice(first).replace("›", "");
    if (options.endsWith("entercontinue·escback·^cquit") && options.includes("1.Trustandcontinue")) return true;
    if (trustOptions.startsWith(options) && (setup.includes("›") || setup.includes("Trustthisfolder?"))) return true;
  }
  const question = setup.lastIndexOf("Trustthisfolder?");
  if (question < 0 || !trustWarning.startsWith(setup.slice(question))) return false;
  const heading = setup.slice(0, question);
  return heading.includes("Folderaccess") || (heading.length >= 2 && "Folderaccess".startsWith(heading));
}

// These panels own the terminal input even while the harness reports idle.
export function commandPanel(lines: string[], end: number, agent: string, columns?: number): Dialog | null {
  if (!end) return null;
  const last = (lines[end - 1] ?? "").trim();
  const panel = (start: number, title: string, notice: string, close = false) => {
    const dialog = nativeDialog(start, title, notice, close ? "command-panel" : "terminal-only");
    dialog.picker.cancelLabel = close ? "Close" : null;
    return dialog;
  };
  const transcript = (title: string, label: string, key?: "ctrl+o" | "q") => {
    const result: Dialog = panel(0, title, "Open the terminal to read or search the transcript.", true);
    result.privateFields = true;
    result.picker.cancelLabel = label;
    if (key) result.picker.cancelKey = key;
    return result;
  };
  if (agent === "claude") {
    const tail = lines.slice(Math.max(0, end - 28), end);
    const rule = tail.findLastIndex((line) => /^─{3,}$/u.test(line));
    if (rule >= 0) {
      const footer = tail
        .slice(rule + 1)
        .join("")
        .replace(/\s/gu, "");
      const hint = "Showingdetailedtranscript·ctrl+ototoggle";
      const prefix = footer.split("…", 1)[0]?.replace(/^ver(?=Sho)/u, "") ?? "";
      if (
        footer.startsWith(hint) ||
        (prefix.length >= 3 && hint.startsWith(prefix) && /…(?:ver)?bose$/u.test(footer)) ||
        (footer.startsWith("q/ctrl+otoexit") && footer.includes("?toclose"))
      )
        return transcript("Detailed transcript", "Close transcript", "ctrl+o");
      if (
        tail[rule + 1]?.startsWith("  ⌕") &&
        (footer.endsWith("esctocancel") ||
          footer === "⌕Searchtranscript…" ||
          (columns && columns <= 40 && !terminalEditor(lines, agent, { columns })))
      )
        return transcript("Search transcript", "Cancel search");
    }
    const setup = (title: string) => ({
      ...panel(0, title, "Finish setting up Claude Code in the terminal."),
      privateFields: true,
    });
    if (
      last === "Enter to confirm · Esc to cancel" &&
      lines.slice(Math.max(0, end - 14), end).some((line) => /^(?:ANTHROPIC_API_KEY:|Do you want to use this API key\?)/.test(line.trim()))
    )
      return setup("Claude Code API key");
    if (
      (/^Syntax theme:/i.test(last) && lines.some((line) => line.includes("To change this later, run /theme"))) ||
      (last === "Press Enter to continue" && lines.some((line) => line.trim() === "Security notes:"))
    )
      return setup("Set up Claude Code");
    const frame = lines.slice(0, end).findLastIndex((line) => /^\s*▔{3,}\s*$/u.test(line));
    if (frame < 0) return null;
    const title = lines[frame + 1]?.trim() ?? "";
    const exit = /\bEsc to (close|cancel|go back|clear)$/i.exec(last)?.[1]?.toLowerCase();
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
    if (!exit) return null;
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
    const search = lines.slice(frame + 2, frame + 5).find((line) => /^\s*⌕ /u.test(line));
    if (search && /^(?:Settings\s|Skills$|Resume session$)/.test(title)) {
      const label = exit === "clear" ? "Clear search" : exit === "go back" ? "Go back" : "Close";
      return inputPanel(frame, title.startsWith("Settings") ? "Claude settings" : title, search, label);
    }
    if (exit === "clear") return null;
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
    if (title === "Switch model?" && last === "Enter to confirm · Esc to cancel") {
      const yes = content.at(-2)?.match(/^(❯\s+)?1\. (Yes, switch to \S.*)$/u);
      const no = content.at(-1)?.match(/^(❯\s+)?2\. (No, go back)$/u);
      if (yes?.[2] && no?.[2] && Boolean(yes[1]) !== Boolean(no[1]) && !content.slice(0, -2).some((line) => /^(?:❯|\d+\.\s)/u.test(line))) {
        const options = [
          { text: yes[2], selected: Boolean(yes[1]) },
          { text: no[2], selected: Boolean(no[1]) },
        ];
        const picker = modelMenu("claude-choice", title, options, "enter", null, null, "Cancel");
        picker.notice = content.slice(0, -2).join(" ");
        return { start: frame, picker };
      }
    }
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
          const picker = modelMenu("claude-effort", title, options, confirm, null, null, "Cancel");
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
        return { start: frame, picker: modelMenu("claude-choice", title, options, "enter", null, null, "Cancel") };
      }
    }
    const dialog = panel(frame, title.replace(/\s{2,}/g, " · "), content.slice(0, 14).join("\n").slice(0, 1400), true);
    if (exit === "go back") dialog.picker.cancelLabel = "Go back";
    return dialog;
  }
  if (agent !== "codex") return null;
  const keys = last.replace(/ctrl\+/giu, "^");
  const view = codexTranscript(lines, end, columns);
  if (view === "details") return transcript("Transcript", "Close transcript", "q");
  if (view === "search") return transcript("Search transcript", "Cancel search");
  if (view === "match") return transcript("Transcript match", "Back to latest");
  if (view === "browse") return transcript("Browse prompts", "Back");
  if (
    /^(?:← for agents · )?(?:\? for shortcuts · )?Side(?: \d+\/\d+)? from main thread · \^\/ to (?:switch|cycle) · \^c to close(?:\s+⚠\s*\d+(?: warnings? · f2 to view)?)?$/iu.test(
      keys,
    ) ||
    terminalEditor(lines, agent, { columns })?.value === "Ask a follow-up question"
  ) {
    return {
      ...panel(0, "Codex side chat", "Open the terminal to continue the side chat or switch back to the main thread."),
      privateFields: true,
      sideChat: true,
    };
  }
  const previousFooter = lines.slice(0, end - 1).findLastIndex((line) => line.trim() === last);
  const find = (re: RegExp) => {
    const index = lines.slice(0, end - 1).findLastIndex((line) => re.test(line.trim()));
    return index > previousFooter ? index : -1;
  };
  if (last === "←/→ tabs · ↑/↓/j/k select · c copy all · esc close") {
    const start = find(/^>_ Session status(?:\s+v\d+\.\d+\.\S+)?$/);
    if (start >= 0 && find(/^Overview\s+Configuration\s+Session$/) > start) {
      const details = lines
        .slice(start + 1, end - 1)
        .map((line) => line.trim().replace(/:\s+/, ": "))
        .filter((line) => /^(?:Model|Token usage|Context window|Limits|Model provider|Permissions|Collaboration mode): /.test(line));
      return {
        ...panel(start, "Session status", details.join("\n") || "Open the terminal to inspect this session.", true),
        privateFields: true,
      };
    }
  }
  const setup = compact(lines.slice(Math.max(0, end - 48), end).join("")).replace(/ctrl\+/giu, "^");
  const directory = compact(
    "Working directory · resume Session = latest cwd recorded in the resumed session Current = your current working directory",
  );
  const footer = compact("enter continue · esc use session · ^c quit");
  const header = setup.lastIndexOf(compact("Working directory · resume Session ="));
  const clipped = header >= 0 && (directory + footer).startsWith(setup.slice(header));
  // Escape accepts the session directory. On small grids Codex clips the choices and even the footer.
  if (
    (setup.endsWith(footer) && (header >= 0 || /[12]\.Use(session|current)directory/u.test(setup))) ||
    clipped ||
    /›[1-4]\.(?:Use|Alwaysuse)(?:session|current)directory[^↓]*↓$/u.test(setup)
  ) {
    return {
      ...panel(0, "Codex working directory", "Open the terminal to choose where to resume this session."),
      privateFields: true,
    };
  }
  if (codexFolderAccess(setup)) {
    return {
      ...panel(0, "Codex folder access", "Open the terminal to review the folder and choose whether to trust it."),
      privateFields: true,
    };
  }
  if (
    (setup.endsWith("enterselect·escback") &&
      (setup.includes("SetuptheCodexagentsandbox") || /[12]\.(?:Setupdefault|Usenon-admin)sandbox/u.test(setup))) ||
    /^(?:›1\.Setupdefault\w*↓|↑›2\.Usenon-admin\w*↓|↑›3\.Quit)$/u.test(setup)
  ) {
    return {
      ...panel(0, "Codex sandbox setup", "Open the terminal to review the Windows sandbox options."),
      privateFields: true,
    };
  }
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
  if (/^k keep & next · esc dismiss & close · \^o copy · ←\/→ warning · ↓ scroll$/.test(keys)) {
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
  const form = codexForm(lines, end);
  if (form)
    return inputPanel(
      form.start,
      form.title || "Codex input",
      form.value,
      form.title ? "Close" : null,
      "Continue editing in the terminal.",
    );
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
      const picker = modelMenu("codex-choice", "Enable full access?", options, "enter", null, null, "Go back");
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
    const picker = modelMenu("codex-choice", (lines[heading] ?? "").trim(), options, "enter", null, null, "Go back");
    if (notes.length) picker.notice = notes.join("\n");
    return { start: heading, picker };
  }
  if (last === "q close" && /↑\/↓ to scroll · pgup\/pgdn to page · home\/end to jump/.test(lines[end - 2] ?? "")) {
    const start = find(/^\/ D I F F \//);
    if (start >= 0) return panel(start, "Git diff", "Open the terminal to scroll through changes. Press q to close.");
  }
  const resume = lines[end - 2] ?? "";
  if (/↑\/↓ browse$/.test(last) && resume.includes("enter resume")) {
    const start = find(/^Resume a previous session$/);
    if (start >= 0) {
      const title = "Resume a previous session";
      if (resume.includes("esc exit")) return inputPanel(start, title, "", "Close");
      const filter = lines.slice(start, end - 2).find((line) => /^\s*Search: /.test(line));
      if (filter && resume.includes("esc clear search")) return inputPanel(start, title, filter, "Clear search");
    }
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
