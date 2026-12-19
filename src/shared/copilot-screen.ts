import { displayColumns } from "./text-columns.ts";

export const copilotSidebarFooter =
  /^← use(?:…| (?:s|si|sid|side|sideb|sideba)…| sidebar(?: · → close sidebar(?: · \? sidebar help)?)?)(?:\s+([^·].*))?$/u;
export const copilotMainFooter =
  /^(?:← open sidebar · )?(?:Interactive|Plan|Autopilot|Shell) · .+ · (?:tab next tab|# issues|\/help show help|\? help)(?:\s{2,}(.+))?$/u;
const compactFooter =
  /^(?:Interactive|Plan|Autopilot|Shell)(?: · (?:Manual Approval|Assisted Permissions|Allow All)(?: · [^·]*…)? +| {2,})([^ ·].*)$/u;
const vimMode = /^-- (?:INSERT|NORMAL) -- · /u;
const editorBorder = /^(?:╹▀+|─{8,})$/u;
export const copilotModeFooter = /^(?:← open sidebar · )?(?:(?:Interactive|Plan|Autopilot|Shell)(?: · |$| {2,})|(?:Int\w*|Auto\w*)…)/u;

export function copilotEditorFooter(status: string) {
  return /^-- INSERT --(?: |$)/u.test(status) || copilotSidebarFooter.test(status) || copilotModeFooter.test(status);
}

export function copilotModel(line: string) {
  const status = line.trim().replace(vimMode, "");
  return copilotSidebarFooter.exec(status)?.[1] ?? copilotMainFooter.exec(status)?.[1] ?? compactFooter.exec(status)?.[1] ?? null;
}

function dialogEnd(lines: string[], end: number) {
  let i = end - 1;
  while (i > 0 && /^│\s*│$/u.test(lines[i] ?? "")) i--;
  return /^│ .*(?:cancel|close)\s+│$/u.test(lines[i] ?? "");
}

export function copilotScreen(lines: string[], statusLine = false) {
  // The status command can print several rows below the native footer. Dialogs have no editor frame.
  for (let i = lines.length - 1; i > 0; i--) {
    const row = lines[i] ?? "";
    const footer = row.trim().replace(vimMode, "");
    const editor = editorBorder.test(lines[i - 1] ?? "");
    if (
      statusLine &&
      editorBorder.test(row) &&
      (lines[i - 1]?.endsWith(" · ctrl+d decline · esc cancel") || lines[i - 4]?.endsWith(" · ctrl+d decline · esc cancel"))
    )
      return lines.slice(0, i + 1);
    if (
      editor &&
      (copilotSidebarFooter.test(footer) ||
        copilotMainFooter.test(footer) ||
        (statusLine && (copilotModeFooter.test(footer) || /^\s*-- (?:INSERT|NORMAL) --(?: |$)/u.test(row))) ||
        /ctrl\+c interrupt · ctrl\+enter enqueue\b/u.test(footer))
    )
      return i === lines.length - 1 ? lines : lines.slice(0, i + 1);
    if (
      statusLine &&
      ((/^╰─+╯$/u.test(footer) && dialogEnd(lines, i)) ||
        /^(?:↑\/↓ |1-3 to select · |ctrl\+x → ).+ · esc (?:to )?(?:cancel|close|back)$/u.test(footer))
    )
      return i === lines.length - 1 ? lines : lines.slice(0, i + 1);
    if (editorBorder.test(row) || /^(?:╻▄+|╭─+╮|╰─+╯|.* · esc (?:to )?(?:cancel|close|exit))$/u.test(footer)) break;
  }
  return lines;
}

export function copilotSidebar(lines: string[]) {
  const sorted = lines.findLastIndex((row) => /^ +Sorted: [^│]+ │/u.test(row));
  if (sorted < 0) return null;
  const width = lines[sorted]?.indexOf("│") ?? 0;
  const sort = lines[sorted]?.slice(0, width).trim() ?? "";
  const header = lines[sorted - 1]?.slice(0, width).trim() ?? "";
  const start = /^←\s+\+$/u.test(header)
    ? sorted - 1
    : header === "New session" && lines[sorted - 2]?.slice(0, width).trim() === "Collapse sidebar"
      ? sorted - 2
      : sorted;
  const left = [];
  const rows = [];
  for (const row of lines.slice(start)) {
    let divider = row.indexOf("│");
    if (divider < 0) {
      if (row.trim()) return null;
      continue;
    }
    // A title can contain the divider or wide glyphs. The column is fixed, its string offset is not.
    while (divider < width && displayColumns(row.slice(0, divider)) < width) {
      const next = row.indexOf("│", divider + 1);
      if (next < 0 || next > width) break;
      divider = next;
    }
    left.push(row.slice(0, divider).trim());
    rows.push(row.slice(divider + 1).trimEnd());
  }
  const footer = copilotScreen(rows).at(-1)?.trim().replace(vimMode, "") ?? "";
  const slot = left.findIndex((row) => /^(?:▄{4,}$|(?:Current item, )?Active item: Current session\b)/u.test(row));
  if (
    start === sorted &&
    !/^\s*(?:\[?Current\]?\s+Sessions|Home: current tab: )/u.test(rows[0] ?? "") &&
    slot < 0 &&
    !left.some((row) => /^❯?●\s+\S/u.test(row)) &&
    !/← use side|→ focus timeline/u.test(footer)
  )
    return null;
  const selecting =
    / · s change$/u.test(sort) ||
    /(?:^| · )x close · n new$/u.test(left.at(-1) ?? "") ||
    /^(?:→ focus |any key |[●◎◉○] Loading:)/u.test(footer);
  // The monochrome list has no active highlight once focus returns to the timeline.
  const blanks = slot < 0 ? left.filter((row) => /^●\s+Session \d+$/u.test(row)) : [];
  const title =
    slot < 0
      ? blanks.length === 1
        ? blanks[0]
        : ""
      : left[slot]?.startsWith("▄")
        ? (left[slot + 1] ?? "")
        : left.slice(slot, slot + 2).join(" ");
  const numbered = /^(?:●\s+|(?:Current item, )?Active item: Current session )Session (\d+)(?:, |$)/u.exec(title ?? "");
  return { rows, selecting, slot, number: numbered ? Number(numbered[1]) : null };
}
