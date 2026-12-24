import type { Choice, Dialog } from "./types.ts";
import { modelMenu, nativeDialog } from "./dialog.ts";
import { rule } from "../../../../../shared/terminal-editor.ts";

const queuedHint = " ↳ Alt+Up to edit all queued messages";

export function piQuestion(lines: string[], end: number) {
  let footer = end - 1;
  while (footer > 0 && end - footer < 8 && lines[footer - 1]?.trim()) footer--;
  const keys = lines
    .slice(footer, end)
    .map((line) => line.trim())
    .join(" ");
  const multi = keys === "Tab/←→ navigate • ↑↓ select • Enter confirm • Esc cancel";
  const field = keys === "Enter to submit • Esc to go back" || keys === "Enter to submit • Esc to cancel";
  if (!multi && !field && keys !== "↑↓ navigate • Enter to select • Esc to cancel" && keys !== "↑↓ navigate • Enter select • Esc cancel")
    return null;
  let bottom = footer;
  while (bottom && !lines[bottom - 1]?.trim()) bottom--;
  let typed = false;
  if (field) {
    const label = lines.slice(0, bottom).findLastIndex((line) => line.trim() === "Your answer:");
    const edge = lines[label + 1] ?? "";
    if (label < 2 || !rule.test(edge) || edge !== lines[bottom - 1] || bottom < label + 4) return null;
    typed = lines.slice(label + 2, bottom - 1).some((line) => line.length > 0);
    bottom = label;
    while (bottom && !lines[bottom - 1]?.trim()) bottom--;
    if (!/^>\s+\d+\. .+ ✎$/u.test(lines[bottom - 1] ?? "")) return null;
  }
  let start = bottom - 1;
  while (start >= 0 && !rule.test(lines[start] ?? "")) start--;
  if (start < 0) return null;
  let top = start + 1;
  while (top < bottom && !lines[top]?.trim()) top++;
  const body = lines.slice(top, bottom);
  if (
    multi &&
    (!body[0]?.trim().startsWith("←") || !body.some((line) => line.trim().endsWith("✓ Submit  →") || line.trim().endsWith("✓ Submit →")))
  )
    return null;
  if (
    multi &&
    body.some((line) => line.trim() === "Ready to submit") &&
    /^(?:Press Enter to submit|Unanswered: .+)$/.test(body.at(-1)?.trim() ?? "")
  )
    return { start, lines: [...body, keys], kind: "pi-submit" };
  const first = body.findIndex((line) => /^(?:> |  )1\. \S/.test(line));
  if (first < 2 || body[first - 1]?.trim() || !body[first - 2]?.trim() || body.filter((line) => /^> \d+\. \S/.test(line)).length !== 1)
    return null;
  return { start, lines: [...body, keys], kind: field ? (typed ? "pi-input" : "pi-answer") : "pi-question" };
}

export function piQueueStart(lines: string[], end: number, width: number) {
  // Pi truncates queue rows to the grid width minus one, with an ASCII ellipsis.
  if (width < 9 || end < 3 || lines[end - 1]) return end;
  const clip = (text: string) => text.slice(0, width - 4) + "...";
  if (lines[end - 2] !== (queuedHint.length < width ? queuedHint : clip(queuedHint))) return end;
  const queued = (line: string) =>
    [" Steering: ", " Follow-up: "].some((label) => line.startsWith(label) || (width - 4 < label.length && line === clip(label)));
  let start = end - 2;
  while (start > 0 && queued(lines[start - 1] ?? "")) start--;
  return start === end - 2 ? end : start;
}

const piVersion = /^(?:▀▀█|Pi)\s+v\d+\.\d+\.\d+\S*$/u;
const piResources = /^\[(?:Context|Skills|Prompts|Extensions|Themes|Skill warnings|Prompt conflicts|Extension issues|Theme conflicts)\]$/u;
const piTip = "Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.";

function startupParagraph(lines: string[], start: number) {
  let end = start;
  while (lines[end]?.trim()) end++;
  const text = lines.slice(start, end).join(" ").trim().replace(/\s+/gu, " ");
  while (end < lines.length && !lines[end]?.trim()) end++;
  return { text, end };
}

function piWelcomeEnd(lines: string[], start: number) {
  const row = lines[start] ?? "";
  const version = piVersion.test(row.trim());
  if (!version && (start !== 0 || !/^ \S/u.test(row))) return start;
  const hints = startupParagraph(lines, version ? start + 1 : start);
  const help = hints.text.endsWith("drop files to attach") || /to show full startup help(?: and loaded resources)?\.$/u.test(hints.text);
  if (version && !help) return start;
  const tip = help ? startupParagraph(lines, hints.end) : hints;
  if (tip.text === piTip || (!version && tip.text.endsWith("extend Pi.") && piTip.endsWith(tip.text))) return tip.end;
  return version ? hints.end : start;
}

export function piStartupEnd(lines: string[], start: number) {
  const header = piWelcomeEnd(lines, start);
  let sawStartup = header > start;
  start = header;
  const tools = new Set<string>();
  while (start < lines.length) {
    const row = lines[start] ?? "";
    if (!row.trim()) {
      start++;
      continue;
    }
    // Pi wraps resource lists at the grid edge without repeating the indentation.
    if (piResources.test(row) && lines[start + 1]?.startsWith("  ")) {
      sawStartup = true;
      start++;
      while (lines[start]?.trim()) start++;
      continue;
    }
    if (sawStartup && /^─{6,}$/u.test(row) && /^ (?:Package Updates|Update) Available$/u.test(lines[start + 1] ?? "")) {
      const end = lines.indexOf(row, start + 2);
      if (end < 0) break;
      start = end + 1;
      continue;
    }
    const tool = /^ (fd|ripgrep) not found\. Downloading\.\.\.$/u.exec(row)?.[1];
    if (tool) tools.add(tool);
    else {
      const failed = /^ Warning: Failed to download (fd|ripgrep): /u.exec(row)?.[1];
      if (!failed || !tools.has(failed)) break;
    }
    start++;
  }
  return start;
}

export function piStartupOnly(lines: string[]) {
  const first = lines.findIndex((line) => line.trim());
  if (first < 0) return true;
  let end = piStartupEnd(lines, first);
  // A short Pi viewport can start on the last entry of a resource group, just below its heading.
  if (!end) {
    const { text, end: next } = startupParagraph(lines, 0);
    const wrappedList = /^\S/u.test(lines[0] ?? "") && /^[\w@./:-]+(?:, [\w@./:-]+)*$/u.test(text);
    if ((lines[0]?.startsWith("  ") || wrappedList) && piResources.test(lines[next] ?? "")) end = piStartupEnd(lines, next);
  }
  const body = lines.slice(end).join(" ").trim().replace(/\s+/gu, " ");
  return (
    !body ||
    (piVersion.test(lines[first]?.trim() ?? "") && /^(?:Default model|Model): \S+$/u.test(body)) ||
    body ===
      "This project is not trusted. Project .pi resources and packages are ignored. Use /trust to save a trust decision, then restart pi."
  );
}

export function piStartupTrust(lines: string[], end: number): Dialog | null {
  // The startup prompt precedes both the first OSC report and the normal Pi footer.
  if (!/^─+$/u.test(lines[end - 1]?.trim() ?? "")) return null;
  const start = Math.max(
    0,
    lines.slice(0, end - 1).findLastIndex((line) => rule.test(line)),
  );
  const body = lines
    .slice(start, end - 1)
    .join("")
    .replace(/\s/gu, "");
  if (!body.endsWith("↑↓navigateenterselectescape/ctrl+ccancel")) return null;
  if (!body.includes("Trustprojectfolder?") && !body.includes("(thissessiononly)")) return null;
  return {
    ...nativeDialog(0, "Pi project trust", "Choose whether to trust this project in the terminal."),
    privateFields: true,
  };
}

export function piSessionInfo(body: string[]) {
  const start = body.findLastIndex((line) => line.trim() === "Session Info");
  if (start < 0) return null;
  const sections = body
    .slice(start + 1)
    .join("\n")
    .trim()
    .split(/\n\s*\n/u)
    .map((block) => block.replace(/\s/gu, ""));
  const [file, messages, tokens, warming, cost] = sections;
  const id = /File:.+ID:([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/iu.exec(file ?? "")?.[1];
  const counts = /^MessagesTotal:(\d+)User:(\d+)Assistant:(\d+)Tools:\d+calls,\d+results$/u.exec(messages ?? "");
  if (
    !id ||
    !counts ||
    !tokens?.startsWith("TokensInput:") ||
    !/^CacheWarmingMode:.+Status:.+/u.test(warming ?? "") ||
    (cost && !cost.startsWith("CostTotal:$")) ||
    sections.length > 5
  )
    return null;
  return { start, info: { id, total: Number(counts[1]), users: Number(counts[2]), assistants: Number(counts[3]) } };
}

export function piShellCommand(body: string[]) {
  const spinner = body.findLastIndex((line) => /^\s*[⠁-⣿] Running\.\.\./u.test(line));
  if (spinner < 0) return null;
  const end = body.findIndex((line, i) => i > spinner && rule.test(line));
  if (end < 0 || body[end + 1]?.trim()) return null;
  const hint = body
    .slice(spinner, end)
    .map((line) => line.trim())
    .join(" ");
  if (!/^[⠁-⣿] Running\.\.\. \(escape\/ctrl\+c to cancel\)$/u.test(hint)) return null;
  const start = body.slice(0, spinner).findLastIndex((line) => rule.test(line));
  if (start < 0) return { start: 0, command: null, end: end + 2 };
  if (!/^\s*\$ \S/u.test(body[start + 1] ?? "")) return null;
  const rows = body.slice(start + 1, spinner).map((line) => line.trim());
  const blank = rows.indexOf("");
  if (blank <= 0) return null;
  // Pi truncates a running preview to 20 visual lines plus the loader's spacer.
  // A full preview has no blank line between the command and the output.
  const count = rows.length > 21 ? Math.min(blank, rows.length - 21) : blank;
  return { start, command: rows.slice(0, count).join("\n").slice(2), end: end + 2 };
}

// Native Pi 1.5 command dialogs share the editor's closing rule and footer.
// Tree and fork also put a rule inside the widget.
export function piCommandDialog(lines: string[], end: number, clipped = false): Dialog | null {
  if (!end || rule.test(lines[end - 1] ?? "")) return null;
  let start = end - 1;
  while (start >= 0 && !rule.test(lines[start] ?? "")) start--;
  if (start < 0) return null;
  const body = lines.slice(start + 1, end);
  const text = body.map((s) => s.trim());
  const footer = text.at(-1) ?? "";
  const native = (title: string, privateFields = false) => ({
    start,
    privateFields,
    picker: { kind: privateFields ? "sign-in" : "terminal-only", title, lines: [], options: [], selectedOptionIdx: -1 },
  });
  // Pi can clip a tall fork list above its cursor and closing rule, leaving only the cwd below it.
  const headingStart = Math.max(0, start - 8);
  const heading = lines.slice(headingStart, start).map((s) => s.trim());
  const fork = heading.lastIndexOf("Fork from Message");
  const cursor = text.some((s) => /^›\s/.test(s));
  if (fork >= 0 && text.some((s) => /^Message \d+ of \d+$/.test(s)) && (cursor || heading[fork + 1]?.startsWith("Select a user message"))) {
    const dialog = native("Fork from a message");
    dialog.start = headingStart + fork;
    return cursor
      ? dialog
      : {
          ...dialog,
          picker: { ...dialog.picker, notice: "Enlarge the terminal or zoom out to see the selected message." },
        };
  }
  const tree = heading.lastIndexOf("Session Tree");
  if (cursor && tree >= 0 && heading.some((s) => /↑\/↓ move/.test(s))) return { ...native("Pi session tree"), start: headingStart + tree };
  if (clipped) return null;
  if (/^enter submit\s+\S+ newline\s+escape\/ctrl\+c cancel\s+ctrl\+g external editor$/i.test(text.join(" ").trim())) {
    // Pi frames the text field separately inside the dialog.
    const field = lines.slice(0, start).findLastIndex((line) => rule.test(line));
    const outer = field > 0 ? lines.slice(0, field).findLastIndex((line) => rule.test(line)) : -1;
    return { ...native("Edit text in Pi"), start: Math.max(0, outer), privateFields: true };
  }
  if (
    text.includes("Select authentication method:") ||
    text.includes("Select provider to configure:") ||
    (text.some((s) => /^Login to \S/.test(s)) && text.some((s) => /api key|authorization|sign in|log in|code/i.test(s)))
  ) {
    return native("Sign in to Pi", true);
  }
  if (text.includes("Report a bug") && text.some((s) => /What went wrong\?/.test(s))) return native("Review the Pi bug report");
  if (text.includes("Project trust") && text.some((s) => /enter save.*cancel/i.test(s))) return native("Pi project trust");
  if (text.includes("MCP servers") && text.some((s) => /(?:close|cancel)$/i.test(s))) return native("Pi MCP servers");
  if (/Enter to select.*cancel$/i.test(footer) && text.includes("Thinking Level")) {
    const editor = text.findIndex((s) => /^>(?: |$)/u.test(s));
    if (editor < 0) return native("Pi thinking level");
    const options: Choice[] = [];
    const rows = body.slice(editor + 1, -1).filter((s) => s.trim());
    const query = (text[editor] ?? "").replace(/^> ?/, "");
    const empty = query && rows.length === 1 && (rows[0] ?? "").trim() === "No matching commands";
    for (const line of empty ? [] : rows) {
      const match = /^\s*(→)?\s*(✓)?\s*(off|minimal|low|medium|high|xhigh|max)\s{2,}(.+)$/u.exec(line);
      if (!match) return native("Pi thinking level");
      options.push({ text: match[3] ?? "", description: (match[4] ?? "").trim(), selected: Boolean(match[1]), current: Boolean(match[2]) });
    }
    if (!empty && options.filter((opt) => opt.selected).length !== 1) return native("Pi thinking level");
    const picker = modelMenu(
      "pi-thinking",
      "Thinking level",
      options,
      "enter",
      null,
      null,
      /Escape\/Ctrl\+C to cancel$/i.test(footer) ? "Cancel" : null,
    );
    picker.searchQuery = query;
    picker.currentLabel = "Current level";
    return { start, picker };
  }
  if (text.includes("Model Configuration") && text.some((s) => /Enter toggle.*Ctrl\+S save/i.test(s))) {
    return native("Configure Pi’s enabled models");
  }
  if (/Type to search.*Enter\/Space to change.*Esc to cancel/i.test(footer)) return native("Pi settings");
  if (text.some((s) => /^Resume Session \(/.test(s)) && text.some((s) => /tab scope.*regex/i.test(s))) {
    return native("Resume a Pi session");
  }
  return null;
}
