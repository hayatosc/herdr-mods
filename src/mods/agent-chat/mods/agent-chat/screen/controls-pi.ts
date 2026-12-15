import type { Choice, Dialog, MenuBuilder } from "./types.ts";
// Native Pi 1.5 command dialogs share the editor's closing rule and footer.
// Work within the current framed widget so text from a preceding turn cannot
// turn into a button. Tree and fork also put a rule inside the widget.
const rule = /^\s*[─━═▔-]{6,}\s*$/u;

export function piCommandDialog(lines: string[], end: number, modelMenu: MenuBuilder): Dialog | null {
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
  // Only inspect immediately above the inner divider when the active list
  // carries its own count or current-row marker.
  if (text.some((s) => /^›\s/.test(s))) {
    const heading = lines.slice(Math.max(0, start - 8), start).map((s) => s.trim());
    if (heading.includes("Fork from Message") && text.some((s) => /^Message \d+ of \d+$/.test(s))) {
      return native("Fork from a message");
    }
    if (heading.includes("Session Tree") && heading.some((s) => /↑\/↓ move/.test(s))) return native("Pi session tree");
  }
  return null;
}
