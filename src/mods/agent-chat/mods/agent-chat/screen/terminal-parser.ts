import {
  HORIZ_RULE_RE,
  isFooterChromeLine,
  INPUT_PLACEHOLDER_RE,
  externalEditor,
  openCodeGrid,
  terminalEditor,
  piFooterRule,
} from "../../../../../shared/terminal-editor.ts";
import { displayColumns } from "../../../../../shared/text-columns.ts";
import { copilotScreen, copilotSidebar } from "../../../../../shared/copilot-screen.ts";
import { textHash } from "../core/text-hash.ts";
import { commandDraft, copilotCommand } from "./command-draft.ts";
import { terminalPicker } from "./dialog.ts";
import type { Choice, Metadata, ParseOptions, Activity, Assistant, Parsed } from "./types.ts";
import { piQueueStart, piSessionInfo, piShellCommand, piStartupEnd, piStartupOnly } from "./controls-pi.ts";
// Pure terminal-to-chat parser for hc read output across Antigravity, Pi, Claude Code, Codex, and generic shells.
import { activeTerminalContext, activeTerminalModel, nativeModelPicker, piFooterModel } from "./model-picker.ts";
import { menuEscapeLabel, nativeTerminalRequest } from "./terminal-request.ts";
import { detectFirstClassAgent } from "../agents/agent-detect.ts";

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g;

const BRAILLE_SPINNER_RE = /^\s*([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷])\s+(.+)$/;
const GLYPH_ACTIVITY_RE =
  /^\s*[✻✳✶✽✢●⏺•◦]\s+((?:Running|Working|Thinking|Brewing|Crunching|Cooking|Reading|Searching|Editing|Writing)(?:…|\.{3})?(?:\s+\((?:<?\d+[hms]\s*)+(?:[·•].*)?\))?)\s*$/u;
// Claude Code's spinner: a cycling glyph and one word of its own choosing, "· Nucleating… (12s · ↓ 3k tokens)".
const CLAUDE_SPINNER_RE = /^\s*[*·✢✳✶✻✽]\s+([A-Z][\p{L}'-]*…(?:\s*\(.*\))?)\s*$/u;

const BLOCK_ART_RE = /[▄▀█▛▜▐▌░▒▓]/;
const SUB_DETAIL_RE = /^\s+[⎿└]\s+(.*)$/;
const PI_TOOK_RE = /^\s?Took\s+([\d.]+s)\s*$/;
const CODEX_BANNER = /^\s*>_ OpenAI Codex \(v[\d.]+\)\s*$/;
const PI_TOOL_RE = /^\s?(?:\$\s+.+|(?:read|edit|write|grep|find|ls)\s+\S+.*|\.\.\.\s+\(\d+\s+earlier lines.*)$/;
const DIFF_HUNK_RE = /^\s?[+-]\d+\s+/;
const CODEX_FILE_EDIT = /^  └ .+ \(\+\d+ -\d+\)\s*$/u;
const CODEX_EDIT_LINE = /^ {4,}(?:\d+ [+-]|⋮\s*$)/u;
const CODEX_TOOL_SUMMARY = /^    ▸ (.+)$/u;

const APPROVAL_LINE_RE =
  /(?:\b(?:Do you want to|Would you like to|Allow|Approve|Proceed\?|Continue\?|Yes, allow|Yes, and don't ask again|Enter to confirm|Quick safety check|Yes, I trust this folder)\b|\[y\/N\]|\[Y\/n\]|^\s*[❯›>]\s*1\.\s+Yes|^\s*1\.\s+(?:Yes|Allow|Approve))/i;
const PICKER_KEYS_RE =
  /^\s*(?:(?:Use\s+)?↑\s*\/?\s*↓|Enter to (?:select|confirm)\b|Esc(?:ape)? (?:to )?(?:close|go back|back|exit|cancel)\b|Type to filter\b|Search models\b|Tab to switch\b)/i;
const PICKER_FOOTER_RE =
  /^\s*(?:(?:Use\s+)?↑\s*\/?\s*↓|Enter to (?:select|confirm)\b|Esc to (?:close|go back|exit|cancel)\b|s to use this session only\b|enter (?:select|default)\s*·)/i;
const PICKER_TITLE_RE =
  /^\s*(?:Select (?:a )?model|Choose (?:a )?model|Thinking level|Reasoning effort|Select (?:a )?session|Resume (?:a )?session|Select an option|Select \w+ level)\s*[:?]?\s*$/i;
const CURSOR_OPTION_RE = /^\s*[❯›▸▶●]\s+(\S.*)$/;
const NAV_CURSOR_RE = /^\s*[❯›▸▶]\s+\S/;
const hasPickerHint = (line: string) => PICKER_KEYS_RE.test(line) || PICKER_TITLE_RE.test(line);

function pickerHeading(lines: string[], start: number, end: number) {
  for (let i = end - 1; i >= start; i--) {
    if (PICKER_TITLE_RE.test(lines[i] ?? "")) return i;
  }
  return start;
}

function pastPickerFooter(lines: string[]) {
  let sawCursor = false;
  let sawHeading = false;
  let sawOption = false;
  let sawFooter = false;
  for (const line of lines) {
    if (!line.trim() || HORIZ_RULE_RE.test(line) || isFooterChromeLine(line)) continue;
    if ((sawCursor || sawOption) && PICKER_FOOTER_RE.test(line)) {
      sawFooter = true;
    } else if (sawFooter && !PICKER_KEYS_RE.test(line)) {
      // The agent has printed ordinary content after the menu's controls.
      // Both history-inclusive reads and the live screen may still show it.
      return true;
    }
    if (PICKER_TITLE_RE.test(line)) sawHeading = true;
    else if (sawHeading && !PICKER_KEYS_RE.test(line)) sawOption = true;
    if (NAV_CURSOR_RE.test(line) || /^\s*>\s+\d+\./.test(line)) sawCursor = true;
  }
  return false;
}

function stripAnsi(text: string) {
  return String(text ?? "")
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESC_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

function extractModelAndHint(line: string, meta: Metadata, banner = false) {
  if (!meta.model && (banner || isFooterChromeLine(line))) {
    const parenProviderModel = line.match(/\(([a-z0-9._-]+)\)\s+([a-z][a-z0-9._:-]*(?:\s+•\s+[a-z0-9_-]+)?)/i);
    if (parenProviderModel) {
      meta.model = (parenProviderModel[2] ?? "").trim();
    } else {
      const orchMatch = line.match(/\b(Orchestrator\s*\([^)]+\))/);
      const claudeMatch = line.match(/\b(claude-(?:opus|sonnet|haiku)[a-z0-9.\-\[\]]*)/i);
      const claudeShortMatch = line.match(/\b((?:Opus|Sonnet|Haiku|Fable)\s+\d+(?:\.\d+)?)\b/);
      const gptMatch = line.match(/\b(gpt-[a-z0-9.\-]+(?:\s+•\s+[a-z0-9_-]+)?)/i);
      const geminiMatch = line.match(/\b(gemini-[a-z0-9.\-]+(?:\s*\([^)]+\))?)/i);
      if (orchMatch) meta.model = (orchMatch[1] ?? "").trim();
      else if (claudeMatch) meta.model = (claudeMatch[1] ?? "").trim();
      else if (gptMatch) meta.model = (gptMatch[1] ?? "").trim();
      else if (geminiMatch) meta.model = (geminiMatch[1] ?? "").trim();
      else if (claudeShortMatch) meta.model = (claudeShortMatch[1] ?? "").trim();
    }
  }
  if (!meta.conversationHint) {
    const hintMatch = line.match(/󰍪\s+([0-9a-f]{6,12})\b/i);
    if (hintMatch) meta.conversationHint = (hintMatch[1] ?? "").toLowerCase();
  }
}

function buildPickerFromSlice(rawSlice: string[], expectPicker = false, boxed = false) {
  const cleaned = [];
  for (const l of rawSlice) {
    // Strip box borders while keeping inner text when boxed (e.g. Pi /model selector).
    let s = l.trimEnd();
    if (/^\s*[╭╰][─━]+[╮╯]\s*$/.test(s)) continue;
    const boxInner = s.match(/^\s*│(.*)│\s*$/);
    if (boxInner) s = (boxInner[1] ?? "").trimEnd();
    cleaned.push(s);
  }
  while (cleaned.length && !(cleaned[0] ?? "").trim()) cleaned.shift();
  while (cleaned.length && !(cleaned[cleaned.length - 1] ?? "").trim()) cleaned.pop();
  if (!cleaned.length) return null;
  if (pastPickerFooter(cleaned)) return null;

  const hasKeys = cleaned.some((line) => PICKER_KEYS_RE.test(line));
  const hasTitle = cleaned.some((line) => PICKER_TITLE_RE.test(line));
  const hasCursor = cleaned.some((line) => NAV_CURSOR_RE.test(line));
  if (!hasKeys && !(hasCursor && (hasTitle || expectPicker || boxed))) return null;

  let title = null;
  let titleIdx = -1;
  for (let i = 0; i < cleaned.length; i++) {
    const t = (cleaned[i] ?? "").trim();
    if (t && !CURSOR_OPTION_RE.test(cleaned[i] ?? "") && !PICKER_KEYS_RE.test(cleaned[i] ?? "")) {
      title = t;
      titleIdx = i;
      break;
    }
  }

  const cursorIdx = cleaned.findIndex((l) => CURSOR_OPTION_RE.test(l));
  const cursorIndent = cursorIdx >= 0 ? Math.max(0, (cleaned[cursorIdx] ?? "").search(/\S/)) : 0;
  const options: Choice[] = [];
  let selectedOptionIdx = -1;

  for (let i = 0; i < cleaned.length; i++) {
    const l = cleaned[i] ?? "";
    const t = l.trim();
    if (!t || i === titleIdx || HORIZ_RULE_RE.test(l) || isFooterChromeLine(l)) continue;
    if (PICKER_KEYS_RE.test(l)) continue;
    const cm = l.match(CURSOR_OPTION_RE);
    if (cm) {
      selectedOptionIdx = options.length;
      options.push({ lineIndex: i, text: (cm[1] ?? "").trim(), selected: true });
      continue;
    }
    if (cursorIdx >= 0) {
      const inIntroBeforeBlank = i < cursorIdx && cleaned.slice(i + 1, cursorIdx).some((x) => !x.trim()) && !/^\d+\.\s+\S/.test(t);
      if (inIntroBeforeBlank) continue;
      const ind = l.search(/\S/);
      if ((ind >= cursorIndent && ind <= cursorIndent + 4 && !/^(?:Search|Filter|Note:|Hint:|Use )/i.test(t)) || /^\d+\.\s+\S/.test(t)) {
        options.push({ lineIndex: i, text: t, selected: false });
      }
    }
  }

  // An expected slash command can still leave a normal prompt or a status widget on screen.
  if (!hasKeys && options.length < (hasTitle ? 1 : 2)) return null;
  if (hasKeys && !options.length && !hasTitle) return null;

  return {
    title: title || "Select an option",
    lines: cleaned,
    options,
    selectedOptionIdx,
    cancelLabel: selectedOptionIdx >= 0 ? menuEscapeLabel(cleaned.slice((options.at(-1)?.lineIndex ?? -1) + 1)) : null,
  };
}

function beforePanel(lines: string[], start: number) {
  while (start > 0) {
    const line = lines[start - 1] ?? "";
    if (line.trim() && !HORIZ_RULE_RE.test(line)) break;
    start--;
  }
  return start;
}

function stripBottomChrome(lines: string[], meta: Metadata, status: string | null, expectPicker = false, detectRequests = true) {
  let end = lines.length;
  let composerVisible = false;

  // Trim trailing empty lines, status-bar footer lines, and horizontal prompt-box dividers.
  for (;;) {
    let trimmedAny = false;
    let strippedRule = false;
    while (end > 0) {
      const line = lines[end - 1] ?? "";
      extractModelAndHint(line, meta);
      if (HORIZ_RULE_RE.test(line)) {
        end--;
        trimmedAny = true;
        strippedRule = true;
        continue;
      }
      if (isFooterChromeLine(line) || (meta.agentKind === "opencode" && /^\s*\d+\.\d+\.\d+\s*$/.test(line))) {
        end--;
        trimmedAny = true;
        continue;
      }
      break;
    }

    // OpenCode's composer: a column of ┃ rows closed by a ╹▀▀▀ edge.
    if (end > 0 && /^\s*╹▀{6,}\s*$/u.test(lines[end - 1] ?? "")) {
      end--;
      while (end > 0 && /^\s*┃/u.test(lines[end - 1] ?? "")) end--;
      composerVisible = true;
      continue;
    }

    // Strip prompt-only / placeholder line (`>`, `❯`, `›`, or `❯\u00a0Try "..."`) sitting directly above a removed bottom rule.
    if (trimmedAny && end > 0 && INPUT_PLACEHOLDER_RE.test(lines[end - 1] ?? "")) {
      composerVisible = true;
      end--;
      continue;
    }

    // Also handle multi-line wrapped input placeholder sandwiched between two horizontal rules.
    if (strippedRule && end > 0) {
      let matchedBoxStart = -1;
      for (let probe = end - 1; probe >= Math.max(0, end - 4); probe--) {
        if (
          probe > 0 &&
          HORIZ_RULE_RE.test(lines[probe - 1] ?? "") &&
          /^[\s\u00a0]*[>❯›][\s\u00a0]*(?:$|Try\s+"|Message\b)/i.test(lines[probe] ?? "")
        ) {
          matchedBoxStart = probe - 1;
          break;
        }
        if (HORIZ_RULE_RE.test(lines[probe] ?? "")) break;
      }
      if (matchedBoxStart >= 0) {
        composerVisible = true;
        end = matchedBoxStart;
        continue;
      }
    }
    break;
  }

  // Antigravity places dismissible announcements directly above its idle editor.
  if (meta.agentKind === "antigravity" && composerVisible && /^\s*┃\s*esc to dismiss\s*$/i.test(lines[end - 1] ?? "")) {
    while (end > 0 && /^\s*┃/.test(lines[end - 1] ?? "")) end--;
  }

  // Strip or capture Pi/TUI bottom widget box (╭─ ... ─╮ ... ╰─ ... ─╯) if at the bottom.
  if (end > 0 && /^\s*╰[─━]+/.test(lines[end - 1] ?? "")) {
    let boxStart = end - 1;
    while (boxStart > 0 && !/^\s*╭[─━]+/.test(lines[boxStart] ?? "")) {
      boxStart--;
    }
    if (/^\s*╭[─━]+/.test(lines[boxStart] ?? "")) {
      const boxSlice = lines.slice(boxStart, end);
      if (status === "blocked" && detectRequests) {
        // A blocked Pi extension can put the entire question inside a box.
        // Keep its prompt for verification instead of consuming it as chrome.
        const boxed = boxSlice.slice(1, -1).map((line) => line.replace(/^\s*│(.*)│\s*$/u, "$1").trimEnd());
        meta.approvalLines = boxed;
        meta.approvalContext = lines.slice(0, boxStart).join("\n");
        meta.approvalKind = boxed.some((line) => NAV_CURSOR_RE.test(line) || /^\s*→\s+\S/.test(line))
          ? "menu"
          : boxed.some((line) => /\[y\/n\]/i.test(line))
            ? "confirm"
            : "unknown";
        return lines.slice(0, boxStart);
      }
      if (detectRequests && !boxSlice.some((l) => APPROVAL_LINE_RE.test(l))) {
        meta.picker = buildPickerFromSlice(boxSlice, expectPicker, true);
      }
      end = boxStart;
    }
  }

  while (end > 0 && !(lines[end - 1] ?? "").trim()) end--;

  // Extract transient spinner/activity line sitting at the bottom of the transcript
  // (including indented sub-steps like `  ⎿  ✓ ...` beneath an active spinner).
  for (let scan = end - 1; scan >= Math.max(0, end - 14); scan--) {
    const l = lines[scan] ?? "";
    const bm = l.match(BRAILLE_SPINNER_RE);
    if (bm) {
      meta.activity = (bm[2] ?? "").trim();
      end = scan;
      break;
    }
    const gm = l.match(CLAUDE_SPINNER_RE) ?? (status === "working" ? l.match(GLYPH_ACTIVITY_RE) : null);
    if (gm) {
      meta.activity = (gm[1] ?? "").trim();
      end = scan;
      break;
    }
    if (!/^\s+(?:⎿|└|[✓●○·])/.test(l)) break;
  }

  while (end > 0 && !(lines[end - 1] ?? "").trim()) end--;

  if (!detectRequests || (composerVisible && status !== "blocked")) return lines.slice(0, end);

  // A rate-limited Claude process is reported as blocked, but accepts no approval.
  const retryLine = lines.slice(Math.max(0, end - 3), end).find((line) => /^\s*Continuing automatically at .+Esc to cancel/i.test(line));
  if (retryLine && status === "blocked") {
    meta.approvalKind = "retry-wait";
    meta.approvalLines = [retryLine.trim()];
    return lines.slice(0, lines.lastIndexOf(retryLine));
  }

  // Detect approval / blocked / interactive menu prompt block at the bottom (allowing blank lines inside the dialog).
  if (status === "blocked" || (end > 0 && lines.slice(Math.max(0, end - 10), end).some((l) => APPROVAL_LINE_RE.test(l)))) {
    const minIdx = Math.max(0, end - 22);
    let blockStart = end - 1;
    while (blockStart > minIdx) {
      const prev = lines[blockStart - 1] ?? "";
      if (HORIZ_RULE_RE.test(prev) || /^\s*[●⏺○⚠]/.test(prev)) break;
      blockStart--;
    }
    // A blocked menu can immediately follow a conversation without a box or
    // divider. Leave preceding turns in the stream when the menu names itself.
    if (status === "blocked") {
      for (let i = end - 2; i >= blockStart; i--) {
        if (
          /^\s*Select an option\s*[:?]?\s*$/i.test(lines[i] ?? "") &&
          lines.slice(i + 1, end).some((line) => /^\s*[❯›>]\s+\S/.test(line) || /Enter to confirm/i.test(line))
        ) {
          blockStart = i;
          break;
        }
      }
    }
    if (status !== "blocked") blockStart = pickerHeading(lines, blockStart, end);
    const slice = lines.slice(blockStart, end);
    if (status !== "blocked" && pastPickerFooter(slice)) return lines.slice(0, end);
    const candidate: string[] = [];
    for (const raw of slice) {
      const line = raw.trimEnd();
      if (line || candidate.at(-1)) candidate.push(line);
    }
    if (candidate.at(-1) === "") candidate.pop();

    const hasYesNo = /(?:\[y\/n\]|\(y\/n\))\s*[?:]?\s*$/i.test(candidate.at(-1) ?? "");
    const hasMenu =
      candidate.some((l) => /^\s*[❯›>]\s+\S/.test(l)) &&
      candidate.some((l) => PICKER_TITLE_RE.test(l) || /Enter to confirm/i.test(l) || /^\s*(?:[❯›>]\s*)?\d+\.\s+\S/.test(l));
    const isApprovalCandidate =
      status === "blocked" ||
      ((hasYesNo || hasMenu) &&
        candidate.some((l) => APPROVAL_LINE_RE.test(l)) &&
        !candidate.some((l) =>
          /(?:Select (?:a )?model|Choose (?:a )?model|Thinking level|Reasoning effort|Select session|Resume session|Type to filter)/i.test(
            l,
          ),
        ));
    if (isApprovalCandidate) {
      meta.approvalLines = candidate;
      // The visible action labels can be identical for two consecutive
      // requests. Include the command/diff above the compact card when
      // revalidating the user's response against the live grid.
      meta.approvalContext = lines.slice(0, blockStart).join("\n");
      meta.approvalKind = hasMenu ? "menu" : hasYesNo ? "confirm" : "unknown";
      end = beforePanel(lines, blockStart);
    } else {
      const picker = buildPickerFromSlice(candidate, expectPicker);
      if (picker) {
        meta.picker = picker;
        end = beforePanel(lines, blockStart);
      }
    }
  } else if (!meta.picker && end > 0) {
    const tail = lines.slice(Math.max(0, end - 14), end);
    const hasPickerSignal = tail.some(hasPickerHint) || (expectPicker && tail.some((l) => NAV_CURSOR_RE.test(l)));
    if (hasPickerSignal) {
      const minIdx = Math.max(0, end - 26);
      let blockStart = end - 1;
      while (blockStart > minIdx) {
        const prev = lines[blockStart - 1] ?? "";
        if (HORIZ_RULE_RE.test(prev)) break;
        blockStart--;
      }
      blockStart = pickerHeading(lines, blockStart, end);
      const picker = buildPickerFromSlice(lines.slice(blockStart, end), expectPicker);
      if (picker && picker.lines.length >= 2) {
        meta.picker = picker;
        end = beforePanel(lines, blockStart);
      }
    }
  }

  return lines.slice(0, end);
}

function stripTopBanner(lines: string[], meta: Metadata) {
  let start = 0;
  while (start < lines.length && !(lines[start] ?? "").trim()) start++;
  if (meta.agentKind === "pi") start = piStartupEnd(lines, start);
  if (meta.agentKind === "codex" && CODEX_BANNER.test(lines[start] ?? "")) {
    start++;
    while (/^\s{4,}\S/.test(lines[start] ?? "")) start++;
    while (start < lines.length && !lines[start]?.trim()) start++;
    if (/^\s*Tip: /.test(lines[start] ?? "")) {
      start++;
      while (/^\s{2,}\S/.test(lines[start] ?? "")) start++;
    }
    return lines.slice(start);
  }

  // Detect ASCII/Unicode block-art splash banner near the top.
  let sawBanner = false;
  let scan = start;
  while (scan < lines.length && scan < start + 12) {
    const l = lines[scan] ?? "";
    extractModelAndHint(l, meta, sawBanner || BLOCK_ART_RE.test(l));
    if (!l.trim()) {
      if (sawBanner) {
        scan++;
        break;
      }
      scan++;
      continue;
    }
    if (BLOCK_ART_RE.test(l) || /^(?:\s*)(?:Antigravity CLI|Claude Code|OpenAI Codex|pi v\d)/i.test(l)) {
      sawBanner = true;
      scan++;
      continue;
    }
    if (
      sawBanner &&
      (l.includes("@") || l.includes("~/") || l.includes("Orchestrator") || l.includes("model:") || l.includes("directory:"))
    ) {
      scan++;
      continue;
    }
    break;
  }

  if (sawBanner) {
    start = scan;
    while (start < lines.length && (!(lines[start] ?? "").trim() || HORIZ_RULE_RE.test(lines[start] ?? ""))) {
      start++;
    }
    // Skip startup promo / announcement paragraphs or notices directly beneath the banner.
    let promoSkipped = false;
    let skippedCount = 0;
    while (start < lines.length && skippedCount < 8) {
      const t = (lines[start] ?? "").trim();
      if (!t) {
        if (promoSkipped) {
          start++;
          promoSkipped = false;
          skippedCount++;
          continue;
        }
        break;
      }
      if (
        /\bis here for your\b|\bincluded in your plan\b|\bSwitch with \/model\b/i.test(t) ||
        /^⚠\s+.*authentication/i.test(t) ||
        /^\/update to install v[\d.]+$/i.test(t) ||
        isFooterChromeLine(lines[start] ?? "")
      ) {
        promoSkipped = true;
        start++;
        skippedCount++;
        continue;
      }
      if (promoSkipped && !/^[>❯›●⏺•⚠]/.test(t)) {
        start++;
        skippedCount++;
        continue;
      }
      break;
    }
    while (start < lines.length && (!(lines[start] ?? "").trim() || HORIZ_RULE_RE.test(lines[start] ?? ""))) {
      start++;
    }
  }

  return lines.slice(start);
}

function isTableBorder(line: string) {
  return /^\s*[┌├└][─┬┼┴]+[┐┤┘]\s*$/.test(line);
}

function isTableRow(line: string) {
  const t = line.trim();
  return t.startsWith("│") && t.endsWith("│") && t.length >= 2;
}

function splitTableCells(line: string) {
  const t = line.trim();
  return t
    .slice(1, -1)
    .split("│")
    .map((c) => c.trim());
}

function normalizeTables(lines: string[]) {
  const out = [];
  let i = 0;

  while (i < lines.length) {
    if (
      isTableBorder(lines[i] ?? "") ||
      (isTableRow(lines[i] ?? "") && i + 1 < lines.length && (isTableBorder(lines[i + 1] ?? "") || isTableRow(lines[i + 1] ?? "")))
    ) {
      const rows: string[][] = [];
      let inHeader = true;
      let sawHeaderSep = false;

      while (i < lines.length && (isTableBorder(lines[i] ?? "") || isTableRow(lines[i] ?? ""))) {
        const line = lines[i] ?? "";
        if (isTableBorder(line)) {
          if (/^\s*├/.test(line) && rows.length > 0 && !sawHeaderSep) {
            sawHeaderSep = true;
            inHeader = false;
          }
          i++;
          continue;
        }
        const cells = splitTableCells(line);
        // Merge wrapped continuation rows where the first column is empty (common in Pi/Claude tables).
        if (!inHeader && rows.length > 1 && cells.length === (rows[0] ?? []).length && cells[0] === "") {
          const prev = rows[rows.length - 1];
          if (!prev) break;
          for (let c = 1; c < cells.length; c++) {
            const value = cells[c];
            if (value) prev[c] = prev[c] ? `${prev[c]} ${value}` : value;
          }
        } else {
          rows.push(cells);
        }
        i++;
      }

      if (rows.length >= 1 && (rows[0] ?? []).length >= 2) {
        const cols = (rows[0] ?? []).length;
        const escapeCell = (s: string) => (s ?? "").replace(/\|/g, "\\|");
        out.push(`| ${(rows[0] ?? []).map(escapeCell).join(" | ")} |`);
        out.push(`| ${Array(cols).fill("---").join(" | ")} |`);
        for (let r = 1; r < rows.length; r++) {
          const padded = Array.from({ length: cols }, (_, idx) => escapeCell(rows[r]?.[idx] ?? ""));
          out.push(`| ${padded.join(" | ")} |`);
        }
      }
      continue;
    }

    out.push(lines[i] ?? "");
    i++;
  }

  return out;
}

// Pi gives prompts a background color that is absent from the terminal text.
// The grid can wrap a word or render Markdown, while the receipt retains the source.
function piPromptForms(sent: string[]) {
  const counts = new Map<string, number>();
  for (const text of sent) counts.set(text, (counts.get(text) ?? 0) + 1);
  const forms = [];
  for (const [text, remaining] of counts) {
    const prompt = { text, remaining };
    const body = text
      .replace(/\t/gu, "    ")
      .split("\n")
      .map((line) => line.trim())
      .join("\n");
    forms.push({ prompt, body });
    const rendered = body
      .split(/(`[^`\n]+`)/gu)
      .map((part, i) =>
        i % 2
          ? part.slice(1, -1)
          : part
              .replace(/\[([^[\]\n]+)\]\([^()\n]+\)/gu, "$1")
              .replace(/(\*\*|~~|\*)([^*~\n]+)\1/gu, "$2")
              .replace(/(^|[^\p{L}\p{N}_])(__?)([^_\n]+)\2(?![\p{L}\p{N}_])/gu, "$1$3"),
      )
      .join("");
    if (rendered !== body) forms.push({ prompt, body: rendered });
  }
  return forms.sort((a, b) => b.body.length - a.body.length);
}

function piPromptAt(lines: string[], start: number, forms: ReturnType<typeof piPromptForms>, previous?: string, shell = false) {
  for (const { prompt, body } of forms) {
    if (!prompt.remaining || previous === prompt.text) continue;
    let rest = body;
    for (let end = start; rest && end < lines.length; end++) {
      const row = (lines[end] ?? "").trim();
      if ((!row && !rest.startsWith("\n")) || !rest.startsWith(row)) break;
      rest = rest.slice(row.length).replace(/^(?:\n|[ \t]+)/u, "");
      if (!rest && (!lines[end + 1]?.trim() || (shell && /^─+$/u.test(lines[end + 1] ?? "")))) {
        prompt.remaining--;
        return { text: prompt.text, end };
      }
    }
  }
  return null;
}

function piCommandAt(lines: string[], start: number, commands: ReturnType<typeof piPromptForms>, live: Metadata["piShell"]) {
  if (!lines[start]?.startsWith(" $ ") || !/^─+$/u.test(lines[start - 1] ?? "")) return null;
  const echo = piPromptAt(lines, start, commands, undefined, true);
  if (!echo) return null;
  let end = echo.end + 1;
  while (end < lines.length && !/^─+$/u.test(lines[end] ?? "")) end++;
  const output = lines.slice(echo.end + 1, end);
  const spinner = output.findIndex((s) => /^\s*[⠁-⣿] Running\.\.\./u.test(s));
  const running = live && (end === lines.length || spinner >= 0);
  if (running && spinner >= 0) output.splice(spinner);
  const last = output.at(-1)?.trim() ?? "";
  // Pi separates a status from stdout with a blank row. A lone literal in the echoed command can print that same row.
  const marker = !running && output.at(-2) === "" && (output.length > 2 || !echo.text.includes(last));
  const exit = marker && /^\(exit (-?\d+)\)$/u.exec(last);
  const cancelled = marker && last === "(cancelled)";
  if (exit || cancelled) output.pop();
  const status = running ? "running" : cancelled ? "interrupted" : exit ? "failed" : "completed";
  let title = exit ? "Shell command · exit " + exit[1] : "Shell command";
  if (echo.text.startsWith("!!")) title += " · excluded from context";
  const text = output
    .map((s) => s.replace(/^ /u, ""))
    .join("\n")
    .replace(/^\n+|\n+$/gu, "");
  return { text: echo.text, end, activity: { kind: "notice", title, detail: null, result: { status, text } } };
}

function clippedPiPrompt(lines: string[], forms: ReturnType<typeof piPromptForms>, completed?: string[]) {
  // The first grid row can start inside a prompt. Require its entire visible suffix, a separate reply and a confirmed turn.
  if (!completed?.length || !lines[0]?.trim()) return null;
  const done = new Set(completed.map((text) => text.trim()));
  const last = lines.findLastIndex((line) => line.trim());
  let match = null;
  for (const { prompt, body } of forms) {
    if (!done.has(prompt.text)) continue;
    for (let end = 1; end < last - 1; end++) {
      if (lines[end + 1]?.trim() || !lines[end]?.trim()) continue;
      let cursor = body.length;
      let matched = 0;
      for (let i = end; i >= 0; i--) {
        const row = (lines[i] ?? "").trim();
        if (!body.endsWith(row, cursor)) break;
        cursor -= row.length;
        matched += row.length;
        while (cursor && /\s/u.test(body[cursor - 1] ?? "")) cursor--;
        if (i || !cursor || matched < 64) continue;
        if (match && (match.prompt !== prompt || match.end !== end)) return null;
        match = { prompt, end };
      }
    }
  }
  if (!match) return null;
  match.prompt.remaining--;
  return { text: match.prompt.text, end: match.end };
}

type Classification =
  | { kind: "blank" }
  | { kind: "separator" }
  | { kind: "prose" | "detail" | "bullet" | "user"; text: string; rawLine?: string; indent?: number }
  | { kind: "activity"; activityKind: string; title: string }
  | { kind: "duration"; duration: string };
function classifyLine(
  line: string,
  agentKind: string,
  inCodeBlock: boolean,
  prevWasBlankOrStart: boolean,
  sentSet: Set<string>,
): Classification {
  const trimmed = line.trim();
  if (!trimmed) return { kind: "blank" };

  if (inCodeBlock) return { kind: "prose", text: line };

  if (HORIZ_RULE_RE.test(line)) return { kind: "separator" };

  if (agentKind !== "pi" && sentSet.has(trimmed)) {
    return { kind: "user", text: trimmed };
  }

  // Prompt prefix at column 0 (Antigravity `> `, Claude `❯ `, Codex `› `)
  if (prevWasBlankOrStart) {
    const um = line.match(/^(?:>|❯|›)\s+(.+)$/s);
    if (um) return { kind: "user", text: (um[1] ?? "").trimEnd() };
  }

  // Thinking indicators
  if (/^(?:[○▸∴✻]\s*)Thought\b/i.test(trimmed) || /^[∴✻]\s*Thinking\b/i.test(trimmed) || /^Thinking\.{3}/i.test(trimmed)) {
    return { kind: "activity", activityKind: "thinking", title: trimmed.replace(/^[○▸∴✻]\s*/, "") };
  }

  // Notices / warnings
  if (/^⚠\s+/.test(trimmed)) {
    return { kind: "activity", activityKind: "notice", title: trimmed.replace(/^⚠\s*/, "") };
  }

  // Tool & action calls
  if (
    /^[●○]\s+(?:Explored|Ran|Running|Read|Edited|Wrote|Searched|Listed|Created|Deleted|Checked|Called|Fetched|Viewed|Updated|Found|Finished|Used)\b/.test(
      trimmed,
    )
  ) {
    return { kind: "activity", activityKind: "tool", title: trimmed.replace(/^[●○]\s*/, "") };
  }
  if (/^…\s+\d+\s+more actions\b/.test(trimmed)) {
    return { kind: "activity", activityKind: "tool", title: trimmed.replace(/^…\s*/, "") };
  }
  if (
    /^[⏺●]\s+(?:Read|Edit|Write|Bash|Grep|Glob|LS|Task|Agent|WebFetch|WebSearch|Update|Search|MultiEdit|NotebookEdit)\s*\(/.test(trimmed)
  ) {
    return { kind: "activity", activityKind: "tool", title: trimmed.replace(/^[⏺●]\s*/, "") };
  }
  if (/^[•●]\s+(?:Explored|Ran|Edited|Called|Read|Wrote|Updated|Patched)\b/.test(trimmed)) {
    return { kind: "activity", activityKind: "tool", title: trimmed.replace(/^[•●]\s*/, "") };
  }
  if (agentKind === "grok" && grokDuration.test(trimmed)) return { kind: "duration", duration: trimmed };
  if (/^─\s+Worked for\b/.test(trimmed)) {
    return { kind: "duration", duration: trimmed.replace(/^─\s*/, "") };
  }
  if (agentKind === "codex") {
    if (/^Worked for (?:<?\d+[hms]\s*)+(?:• \d{1,2}:\d{2})?$/.test(trimmed))
      return { kind: "duration", duration: trimmed.split(" • ")[0] ?? trimmed };
    if (/^•\s/.test(line)) return { kind: "prose", text: line.slice(2) };
  }

  // Pi bash / tool traces
  if (agentKind === "pi" || agentKind === "generic") {
    const tookMatch = line.match(PI_TOOK_RE);
    if (tookMatch) {
      return { kind: "duration", duration: `Took ${tookMatch[1]}` };
    }
    if (PI_TOOL_RE.test(line)) {
      return { kind: "activity", activityKind: "tool", title: trimmed };
    }
  }

  // Sub-detail line under a tool/notice (e.g. `  ⎿  ...` or `  └ ...`)
  const sub = line.match(SUB_DETAIL_RE);
  if (sub) {
    return { kind: "detail", text: (sub[1] ?? "").trim() };
  }

  // Assistant bullet prefix in Claude / Codex (`⏺ text`)
  const claudeAssistant = line.match(/^⏺\s+(.+)$/);
  if (claudeAssistant) {
    return { kind: "prose", text: claudeAssistant[1] ?? "" };
  }

  // TUI bullet lines (`• item`, `  • item`, `▪ item`) -> real Markdown list items.
  const bulletMatch = line.match(/^\s*[•▪‣]\s+(.+)$/);
  if (bulletMatch) {
    return { kind: "bullet", text: bulletMatch[1] ?? "", indent: line.search(/\S/) };
  }

  // Normalize uniform TUI left padding (1 space in Pi, 2 spaces in Antigravity) so Markdown parses cleanly.
  let dedented = line;
  if (agentKind === "pi" && /^ \S/.test(line)) dedented = line.slice(1);
  else if (agentKind !== "pi" && /^  \S/.test(line)) dedented = line.slice(2);
  return { kind: "prose", text: dedented, rawLine: line };
}

function stripClaudeChanges(lines: string[]) {
  const title = lines.findLastIndex(
    (line, i) => /│\d+ files? changed\s+(?:\/diff to close\s+)?source: .+ ▾$/u.test(line) && /│ +✕$/u.test(lines[i - 1] ?? ""),
  );
  // The editor spans both panes. A permission prompt can stay in the left pane through its last row.
  for (let i = title - 1; i >= 0 && i < lines.length; i++) {
    const line = lines[i] ?? "";
    const edge = line.lastIndexOf("│");
    if (edge < 0) break;
    lines[i] = line.slice(0, edge).trimEnd();
  }
}

function openCodeTranscript(lines: string[], gridWidth?: number) {
  // The prompt border spans the chat pane. The footer below it can span the sidebar too.
  const bottom = lines.findLastIndex((line) => /^ {1,2}╹▀{6,}$/u.test(line));
  const edge = lines[bottom];
  if (!edge) return lines;
  const inset = edge.search(/\S/u);
  const pane = edge.length + inset;
  const sidebar = gridWidth
    ? gridWidth - pane === 42
    : lines.some((line) => line.endsWith("    Context") && displayColumns(line) === pane + 2 + "Context".length);
  const rows = gridWidth ? lines : [...openCodeGrid(lines.slice(0, bottom), sidebar ? pane + 42 : pane), ...lines.slice(bottom)];
  if (!sidebar) return rows;
  const border = rows.lastIndexOf(edge);
  return rows.map((line, index) => {
    if (index >= border || line.length * 2 <= pane) return line;
    // The sidebar has no divider glyph. Look for the gutter in display columns.
    for (const gap of line.matchAll(/ {4,}/gu)) {
      const left = displayColumns(line.slice(0, gap.index));
      if (left > pane) break;
      if (left + gap[0].length >= pane) return line.slice(0, gap.index);
    }
    return line;
  });
}

function joinOpenCodeFooter(lines: string[], margin: string) {
  const end = lines.findLastIndex((line) => Boolean(line.trim()));
  const start = lines.findLastIndex((line) => line.startsWith(margin) && /^(?:Build|Plan)(?: ·|$)/u.test(line.slice(margin.length)));
  if (start < 0 || start >= end || end - start > 8) return lines;
  const block = lines.slice(start, end + 1);
  const footer = block.join("").replace(/\s+/gu, "");
  if (!block.every((line) => line.startsWith(margin)) || !/^(?:Build|Plan)·.+·interrupted$/u.test(footer)) return lines;
  return [...lines.slice(0, start), margin + footer.replaceAll("·", " · ")];
}

function openCodeQuestion(lines: string[], start: number) {
  const edge = lines[start];
  if (!edge || !/^ {1,2}┃$/u.test(edge) || lines[start - 1]?.startsWith(edge)) return null;
  const body: string[] = [];
  let end = start;
  while (lines[end + 1]?.startsWith(edge)) {
    const row = lines[++end] ?? "";
    if (row === edge) body.push("");
    else if (row.startsWith(edge + "  ")) body.push(row.slice(edge.length + 2));
    else return null;
  }
  if (lines[end] !== edge || end <= start + 1) return null;
  const text = body.join("\n").trim();
  if (!text || /^\$ |^[⚙✱→←] /u.test(text)) return null;
  return { text, end };
}

function terminalLines(text: string) {
  return stripAnsi(text)
    .split("\n")
    .map((line) => line.trimEnd());
}

function stripPiViewport(screen: string[], editor: number, width: number) {
  const last = editor - 2;
  if (last < 0 || screen[last + 1]?.trim()) return false;
  // Pi overlays a scrollbar in the final column of every transcript row while scrolling.
  let start = last + 1;
  let blank = false;
  let aligned = 0;
  while (start > 0 && /[│┃]$/u.test(screen[start - 1] ?? "")) {
    const line = screen[--start] ?? "";
    if (line.length === width && /^ +[│┃]$/u.test(line)) blank = true;
    if (aligned < 2 && displayColumns(line) === width) aligned++;
  }
  const track = last - start >= 2 && (blank || (aligned === 2 && screen[last]?.includes("↓ J")));
  if (track) for (let i = start; i <= last; i++) screen[i] = (screen[i] ?? "").slice(0, -1).trimEnd();
  // Pi paints the hint over the last reply row. The scrollbar can fade independently.
  const label = "↓ Jump to latest message · Ctrl+End";
  const left = Math.max(1, Math.floor((width - label.length) / 2));
  const hint = label.slice(0, Math.max(0, width - left - (track ? 1 : 0))).trimEnd();
  const row = screen[last] ?? "";
  const at = row.lastIndexOf(hint);
  if (hint.length < (track ? 3 : 6) || at < 1 || row[at - 1] !== " " || displayColumns(row.slice(0, at)) !== left) return false;
  const tail = row.slice(at + hint.length);
  if (tail && !tail.startsWith(" ")) return false;
  screen[last] = (row.slice(0, at) + tail).trimEnd();
  return true;
}

function piHistoryLimit(lines: string[], completed: string[]) {
  // A full grid can repeat byte for byte as Pi replaces old turns. The reply can even repeat the question.
  let limit = lines.length;
  for (let i = completed.length - 1; i >= 0 && limit > 0; i--) {
    const forms = piPromptForms([(completed[i] ?? "").trim()]);
    let reply = -1;
    let at = limit - 1;
    for (; at >= 0; at--) {
      if (!lines[at]?.trim() || lines[at - 1]?.trim()) continue;
      if (reply === -1) reply = at;
      else {
        const prompt = piPromptAt(lines, at, forms);
        if (prompt && prompt.end < reply) break;
      }
    }
    if (at < 0) break;
    limit = at;
  }
  return limit;
}

function discardPreviousHistory(lines: string[], before: string[], completed?: string[]) {
  const start = lines.findIndex((line) => line.trim());
  if (start === -1) return [];
  const limit = completed?.length ? piHistoryLimit(lines, completed) : lines.length;
  // The captured window can start partway through the old scrollback.
  let overlap = 0;
  for (let i = 0; i < before.length; i++) {
    if (before[i] !== lines[start]) continue;
    let n = 1;
    while (i + n < before.length && start + n < lines.length && before[i + n] === lines[start + n]) n++;
    if (completed && (i + n < before.length || start + n > limit)) continue;
    overlap = Math.max(overlap, n);
  }
  return overlap ? lines.slice(start + overlap) : lines;
}

const grokSession = /^Session([a-f\d-]{36}),use\/(dashboard|resume)toswitchbetweensessions$/iu;
const grokDuration = /^Worked for (?:<?\d+(?:\.\d+)?[hms]\s*)+$/u;
const messageTime = / {2,}\d{1,2}:\d\d(?: [AP]M)?$/u;

function joinGrokInputs(rows: string[], minimal: boolean, sent: string[]) {
  const history = [];
  for (let i = 0; i < rows.length; i++) {
    const line = rows[i] ?? "";
    if (!line.startsWith("❯ ")) {
      history.push(line);
      continue;
    }
    const parts = [line];
    while (i + 1 < rows.length && (minimal || parts.length < 3)) {
      let next = i + 1;
      while (next < rows.length && !rows[next]) next++;
      const part = rows[next];
      if (!part?.startsWith("  ")) break;
      const gap = next - i - 1;
      if (!minimal && parts.length + gap >= 3) break;
      if (minimal && gap) {
        // A blank row can also separate a prompt from an indented assistant reply.
        const shown = parts.join("\n").slice(2);
        const prefix = shown + "\n".repeat(gap + 1) + part.slice(2);
        if (sent.includes(shown)) break;
        if (!sent.some((prompt) => prompt.startsWith(prefix))) {
          const reply = rows[next + 2];
          if (
            parts.length < 2 ||
            !/^  \S/u.test(part) ||
            rows[next + 1] !== "" ||
            !reply ||
            !/^[^\s❯]/u.test(reply) ||
            !grokDuration.test(rows[next + 3] ?? "")
          )
            break;
        }
      }
      for (let n = 0; n < gap; n++) parts.push("");
      parts.push(part.slice(2));
      i = next;
    }
    history.push(parts.join("\n"));
  }
  return history;
}

// The fullscreen preview stops after three rows. Only the displayed bubble
// can use the original text; session matching must use the visible evidence.
function grokPrompt(preview: string, sent: Set<string>) {
  if (!sent.size || !preview.includes("\n") || sent.has(preview)) return preview;
  const rows = preview.split("\n");
  const clipped = rows.length === 3 && preview.endsWith(" …");
  if (clipped) rows[2] = rows[2]?.slice(0, -2) ?? "";
  let found: string | undefined;
  outer: for (const prompt of sent) {
    let tail = prompt;
    for (const row of rows) {
      const part = row.trim();
      if (!tail.startsWith(part)) continue outer;
      tail = tail.slice(part.length).trimStart();
    }
    if (Boolean(tail) !== clipped) continue;
    if (found) return preview;
    found = prompt;
  }
  return found ?? preview;
}

function grokHistory(lines: string[], meta: Metadata) {
  const hint = lines.findLastIndex((row) => row.trim());
  const minimal = lines[hint] === "minimal · /help";
  let header = lines.findLastIndex((line) => /│\s*\[Dashboard\]$/u.test(line));
  if (minimal) {
    lines = lines.slice(0, hint);
    const title = lines.findLastIndex((row) => /^│\s+Grok Build\s+\d+\.\d+\.\d+\s+│$/u.test(row));
    if (title < 0) return lines;
    header = title + 1;
    while (/^│.*│$/u.test(lines[header] ?? "")) header++;
    if (!/^╰─+╯$/u.test(lines[header] ?? "")) return lines;
  } else if (header < 0) return lines;
  const start = lines.findIndex((line, i) => i > header && line.trim());
  if (start < 0) return [];
  let end = start,
    banner = "";
  if (lines[start]?.trimStart().startsWith("Session ")) {
    while (end < start + 10 && lines[end]?.trim() && !banner.endsWith("sessions")) banner += lines[end++]?.replace(/\s/g, "");
  }
  const match = grokSession.exec(banner);
  const id = match?.[2] === (minimal ? "resume" : "dashboard") ? match[1] : null;
  if (id) meta.conversationHint = id;
  if (minimal) return lines.slice(id ? end : start);
  const history = [];
  for (let i = id ? end : start; i < lines.length; i++) {
    const row = lines[i] ?? "";
    if (/^  ┃ +◆ Recap$/u.test(row)) {
      while (lines[i + 1]?.startsWith("  ┃")) i++;
      continue;
    }
    history.push(row.replace(/^ {5}/u, "").replace(messageTime, ""));
  }
  return history;
}

function copilotHistory(lines: string[], meta: Metadata, input: string, width: number) {
  const top = /^ ▄{4,}$/u;
  const boxed = /^  (?:❯ |User message )/u;
  const reader =
    input.startsWith("Start of Prompt Indicator") ||
    (!input && meta.rawClean.includes("Home: current tab:") && !lines.some((row) => /^ ▄{4,}/u.test(row)));
  const plain = reader ? /^ {2}(?=\S)/u : /^ ❯ /u;
  const monochrome = input.startsWith("❯");
  const timestamp = (row: string, inset: number) =>
    /^ {8,}(?:\S.{2,40}[, ] )?\d{1,2}:\d\d:\d\d(?: [AP]M)?(?: \(\d[^)]{0,26}\))?$/u.test(row) && displayColumns(row) === width - inset;
  const scrollbar = / [┃█]$/u;
  const alignedTime = / \d{1,2}:\d\d(?: [AP]M)?$/u;
  const hasTime = (row: string, inset: number) => messageTime.test(row) || (alignedTime.test(row) && displayColumns(row) === width - inset);
  if (
    lines.some(
      (line) =>
        /^ ▄{4,} [┃█]$/u.test(line) ||
        (plain.test(line) && scrollbar.test(line) && (monochrome || hasTime(line.slice(0, -2).trimEnd(), 2))),
    )
  )
    lines = lines.map((line) => (scrollbar.test(line) ? line.slice(0, -2).trimEnd() : line));
  function prefix(i: number) {
    const row = lines[i] ?? "";
    if (top.test(row)) return boxed.exec(lines[i + 1] ?? "")?.[0];
    if (plain.test(row) && (monochrome || hasTime(row, 2))) return plain.exec(row)?.[0];
    return undefined;
  }
  const start = lines.findIndex((_, i) => prefix(i));
  if (start < 0) return lines;
  const rows = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const label = prefix(i);
    if (label) {
      const framed = top.test(line);
      const first = framed ? i + 1 : i;
      const indent = " ".repeat(label.length);
      let end = first + 1;
      if (framed) {
        while (end < lines.length && !/^ ▀{4,}$/u.test(lines[end] ?? "") && !top.test(lines[end] ?? "")) end++;
        if (!/^ ▀{4,}$/u.test(lines[end] ?? "")) continue;
      } else {
        while (end < lines.length && (!lines[end] || (lines[end]?.startsWith(indent) && !prefix(end)))) end++;
        while (end > first + 1 && !lines[end - 1]) end--;
      }
      const last = timestamp(lines[end - 1] ?? "", framed ? 4 : 2) ? end - 1 : end;
      const prompt = lines
        .slice(first, last)
        .map((row, n) => {
          if (!n) {
            const text = row.slice(label.length);
            return hasTime(row, framed ? 4 : 2) ? text.replace(alignedTime, "").trimEnd() : text;
          }
          return row.startsWith(indent) ? row.slice(indent.length) : row;
        })
        .join("\n");
      meta.conversationHint = prompt.length <= 256 ? prompt : null;
      rows.push("", "❯ " + prompt, "");
      i = framed ? end : end - 1;
    } else if (/^ (?:!|Warning:) Model ".+" is not in the built-in catalog\./u.test(line)) {
      while (i + 1 < lines.length && !/configuration details\.$/u.test(lines[i] ?? "") && /^ {3}[^ ]/u.test(lines[i + 1] ?? "")) i++;
    } else if (!timestamp(line, 2) && !/^ (?:(?:● | )MCP Servers reloaded: |(?:\/|~\/|[a-z]:[\\/]).*\[⎇ )/iu.test(line))
      rows.push(line.replace(/^ /u, ""));
  }
  return rows;
}

function emptySession(lines: string[], meta: Metadata) {
  const last = lines.findLast((line) => line.trim())?.trim() ?? "";
  if (meta.agentKind === "pi") return /^0(?:\.0+)?%\//.test(meta.context ?? "") && last === "✓ New session started";
  if (meta.agentKind === "claude") return last === "❯ /clear";
  if (meta.agentKind === "grok") return !grokHistory(lines, meta).some((row) => row.trim()) && Boolean(meta.conversationHint);
  if (meta.agentKind === "copilot") {
    const start = lines.findLastIndex((line) => /^\s*● Started a (?:fresh|new) session\./u.test(line));
    return (
      start >= 0 && last.includes("Run on: ") && !lines.slice(start + 1).some((line) => /^\s*(?:[❯›▄▀]|● (?!MCP Servers))/u.test(line))
    );
  }
  if (meta.agentKind !== "codex") return false;
  const header = lines.findIndex((line) => line.trim());
  return (
    CODEX_BANNER.test(lines[header] ?? "") &&
    lines.slice(header + 1).every((line) => !line.trim() || (/^\s{2,}/.test(line) && !/^\s*[•›■]/u.test(line)))
  );
}

export function parseTerminalOutput(rawText: string, options: ParseOptions = {}): Parsed {
  const { agentKey = "", status = null, sentPrompts = [], expectPicker = false, beforeReset = null } = options;
  const agentKind = detectFirstClassAgent({ app: agentKey }) || "generic";
  const lines = terminalLines(rawText);
  const editing = externalEditor(lines);
  const sidebar = !editing && agentKind === "copilot" ? copilotSidebar(lines) : null;
  const rawLines = editing ? [] : agentKind === "opencode" ? openCodeGrid(lines, options.columns) : (sidebar?.rows ?? lines);
  if (agentKind === "claude") stripClaudeChanges(rawLines);

  // Keep a clean raw snapshot without trailing blank lines or [hc] footer note.
  let rawEnd = rawLines.length;
  while (rawEnd > 0 && (!(rawLines[rawEnd - 1] ?? "").trim() || /^\[hc\]\s+incomplete:/i.test((rawLines[rawEnd - 1] ?? "").trim()))) {
    rawEnd--;
  }
  let screen = rawLines.slice(0, rawEnd);
  if (agentKind === "copilot") screen = copilotScreen(screen, options.copilotStatusLine);
  const rawClean = screen.join("\n");
  const piModel = agentKind === "pi" ? piFooterModel(screen) : null;

  const meta: Metadata = {
    agentKind,
    model: null,
    activeModel: agentKind === "pi" ? (piModel?.model ?? null) : activeTerminalModel(screen, agentKind),
    modelProvider: piModel?.provider ?? null,
    modelClipped: piModel?.clipped ?? false,
    context: activeTerminalContext(screen, agentKind),
    activity: null,
    conversationHint: null,
    fingerprint: [],
    approvalLines: [],
    approvalKind: null,
    statusKind: status === "blocked" ? (options.statusKind ?? null) : null,
    picker: null,
    rawClean,
  };

  if (editing) {
    meta.picker = terminalPicker("Terminal editor", "Open the terminal to edit or close this file.");
    return { messages: [], meta };
  }
  if (meta.statusKind === "auth") {
    meta.approvalKind = "auth";
    meta.rawClean = "";
    return { messages: [], meta };
  }
  if (!rawClean.trim()) {
    if (meta.statusKind === "permission") meta.approvalKind = "permission";
    return { messages: [], meta };
  }

  meta.model = meta.activeModel;
  if (agentKind === "grok") {
    const header = screen.find((line) => line.trim());
    const slot = /(?:^|\s)‹ (\d+)\/\d+ ›\s*│\s*\[Dashboard\]\s*$/u.exec(header ?? "");
    if (slot) meta.sessionSlot = Number(slot[1]);
  }
  if (sidebar && sidebar.slot >= 0) {
    meta.sessionSlot = sidebar.slot;
    meta.copilotTimeline = textHash(screen.slice(0, -1).join("\n"));
  }
  if (sidebar?.selecting) {
    meta.picker = terminalPicker("Select session", "Choose a session or return to the timeline in the terminal.");
    meta.rawClean = "";
    return { messages: [], meta };
  }
  const piDialog = agentKind === "pi" && options.detectRequests !== false ? nativeModelPicker(screen, agentKind, status) : null;
  const request = options.detectRequests === false || piDialog ? null : nativeTerminalRequest(screen, agentKind, status, meta.statusKind);
  const modelMenu =
    agentKind === "pi"
      ? piDialog
      : request || options.detectRequests === false
        ? null
        : nativeModelPicker(screen, agentKind, status, options.columns);
  let withoutBottom;
  let openCodeComposer = false;
  let copilotInput = "";
  let copilotWidth = 0;
  if (request) {
    if (request.kind.endsWith("-input")) meta.rawClean = rawLines.slice(0, request.start).join("\n");
    if (agentKind === "copilot") copilotWidth = screen.slice(request.start).find((row) => /^╭─+╮$/u.test(row))?.length ?? 0;
    meta.approvalKind = request.kind;
    meta.approvalLines = request.lines;
    withoutBottom = screen.slice(0, request.start);
  } else if (modelMenu) {
    meta.picker = modelMenu.picker;
    if (modelMenu.sideChat) meta.sideChat = true;
    if (modelMenu.privateFields) meta.rawClean = rawLines.slice(0, modelMenu.start).join("\n");
    meta.modelProvider ||= modelMenu.picker.options.find((option) => option.current)?.provider ?? null;
    if (modelMenu.picker.kind === "copilot-model") {
      meta.activeModel = meta.model = modelMenu.picker.options.find((option) => option.current)?.text ?? null;
    } else if (
      !meta.activeModel &&
      (["antigravity", "opencode"].includes(modelMenu.picker.kind ?? "") ||
        (modelMenu.picker.kind === "codex" && /model and effort/i.test(modelMenu.picker.title ?? "")))
    ) {
      meta.model = modelMenu.picker.options.find((option) => option.current)?.text || null;
    }
    for (const line of rawLines.slice(modelMenu.start).filter(isFooterChromeLine)) extractModelAndHint(line, meta);
    withoutBottom = rawLines.slice(0, modelMenu.start);
  } else {
    if (agentKind === "opencode") screen = openCodeTranscript(screen, options.columns);
    const footer = agentKind === "pi" ? piFooterRule(screen, screen.length, true) : -1;
    const editor = terminalEditor(screen, agentKind, { failed: status === "error", columns: options.columns });
    if (editor?.claudeInterrupt && status == null) meta.claudeInterrupt = true;
    if (agentKind === "copilot" && editor) {
      copilotInput = screen[editor.start + 1] ?? "";
      copilotWidth = screen[editor.start]?.length ?? 0;
    }
    openCodeComposer = agentKind === "opencode" && Boolean(editor);
    if (footer >= 0 && editor) {
      if (stripPiViewport(screen, editor.start, screen[footer]?.length ?? 0)) meta.piScrolled = true;
      const body = screen.slice(0, editor.start);
      const first = body.findIndex((row) => row.trim());
      meta.rawClean = body.join("\n");
      const start = first < 0 ? body.length : piStartupEnd(body, first);
      if (start > 0) {
        let offset = 0;
        for (let i = 0; i < start; i++) offset += (body[i]?.length ?? 0) + 1;
        meta.piHistoryStart = offset;
      }
      if (status === "idle" && !editor.activity && !meta.piScrolled && /^0(?:\.0+)?%\//u.test(meta.context ?? "") && piStartupOnly(body))
        meta.piStartup = true;
      meta.activity = editor.activity ?? null;
      const shell = !editor.activity && !editor.value.trim() && (status === "idle" || status === "done") && piShellCommand(body);
      if (shell) {
        meta.piShell = { command: shell.command };
        meta.rawClean = body.slice(0, shell.start).concat(body.slice(shell.end)).join("\n");
      }
      const notice = !editor.activity && body.findLast((line) => line.trim())?.trim();
      if (notice === "Resumed session" || notice === "Cloned to new session" || notice === "Forked to new session") meta.piResumed = true;
      if (notice === "Navigated to selected point") meta.piTree = true;
      const session = !editor.activity && !shell && piSessionInfo(body);
      if (session) {
        meta.piInfo = session.info;
        meta.rawClean = body.slice(0, session.start).join("\n");
      }
    }
    if (
      sidebar?.number &&
      editor &&
      !editor.value &&
      !editor.signIn &&
      !editor.partial &&
      /\bRun on: /u.test(screen[editor.start - 1] ?? "") &&
      !screen.slice(0, editor.start).some((row) => /^\s*(?:[❯›▄▀]|● (?!MCP Servers))/u.test(row))
    )
      meta.copilotNew = sidebar.number;
    if (
      editor &&
      !editor.value &&
      status !== "working" &&
      status !== "blocked" &&
      (editor.home || meta.copilotNew || meta.piInfo?.total === 0 || emptySession(screen.slice(0, editor.start), meta))
    )
      meta.fresh = true;
    if ((editor?.signIn || editor?.partial) && options.detectRequests !== false) {
      const loading = agentKind === "copilot" && /^\s*[●◎◉○] Loading:/u.test(screen.at(-1) ?? "");
      meta.picker = terminalPicker(
        loading ? "Loading Copilot" : editor.partial ? "Prompt partly hidden" : "Sign in to Copilot",
        loading
          ? "Wait for the prompt to finish loading."
          : editor.partial
            ? "Enlarge the terminal to see the full prompt."
            : "Run /login in the terminal to continue.",
      );
      meta.rawClean = screen.slice(0, editor.start).join("\n");
    } else if (editor?.value.trim() && options.detectRequests !== false) {
      const command = editor.copilotRows && editor.value.startsWith("/") ? copilotCommand(editor.copilotRows, editor.start) : undefined;
      const draft =
        !editor.shell &&
        !command &&
        ["pi", "codex", "claude", "opencode", "copilot"].includes(agentKind) &&
        commandDraft(editor.value, status);
      meta.picker = draft || {
        ...terminalPicker(
          editor.shell ? "Shell mode is active" : command ? "Copilot command in progress" : "Unsent terminal input",
          editor.shell
            ? agentKind === "opencode" || (agentKind === "copilot" && !screen.at(-1)?.trimStart().startsWith("-- INSERT --"))
              ? "Press Esc in the terminal to exit shell mode."
              : "To exit shell mode, press Backspace at an empty terminal prompt."
            : command
              ? "Finish the command in the terminal or clear it to return to chat."
              : "Finish or clear the text in the terminal before sending from chat.",
          command ? "copilot-command" : "terminal-only",
        ),
        terminalInput: !editor.shell && !command,
        ...((command || editor.value === "/") && { selectedCommand: command, inputHash: textHash(editor.value) }),
        cancelLabel: command ? "Clear command" : null,
      };
      meta.rawClean = screen.slice(0, editor.start).join("\n");
      // On narrow Codex grids, typing hides both the side-chat hint and its placeholder.
      if (agentKind === "codex" && options.sideChatScreen) {
        const before = terminalLines(options.sideChatScreen);
        const previous = terminalEditor(before, agentKind, { columns: options.columns });
        if (previous && before.slice(0, previous.start).join("\n").trim() === meta.rawClean.trim()) {
          meta.sideChat = true;
          meta.rawClean = "";
          return { messages: [], meta };
        }
      }
    }
    if (meta.fresh || meta.piStartup) return { messages: [], meta };
    let end = editor?.start ?? 0;
    if (agentKind === "pi" && editor?.activity) end = piQueueStart(screen, end, options.columns ?? screen[footer]?.length ?? 0);
    // OpenCode reserves the row above the composer for history navigation.
    const navigation = agentKind === "opencode" && end && screen[end - 1]?.trim();
    if (
      navigation &&
      (navigation.length >= 4 || editor?.partial) &&
      ("Jump to latest ↓".startsWith(navigation) || "Loading session history…".startsWith(navigation))
    ) {
      meta.openCodeHistory = [];
      end--;
      const edge = screen[end - 1];
      if (edge && /^ {1,2}┃$/u.test(edge) && !screen[end - 2]?.startsWith(edge)) end--;
      if (meta.picker) meta.rawClean = screen.slice(0, end).join("\n");
    }
    // A live composer makes selector-shaped rows above it part of history.
    withoutBottom = editor
      ? stripBottomChrome(screen.slice(0, end), meta, status, false, false)
      : stripBottomChrome(footer >= 0 ? screen.slice(0, footer + 1) : screen, meta, status, expectPicker, options.detectRequests !== false);
  }
  if (
    meta.statusKind === "permission" &&
    !["pi-choice", "copilot-trust", "copilot-permissions", "codex-choice", "terminal-only"].includes(meta.picker?.kind ?? "") &&
    !["menu", "confirm", "claude-permission", "codex-decision", "opencode-permission", "grok-permission"].includes(meta.approvalKind ?? "")
  ) {
    meta.picker = null;
    meta.approvalKind = "permission";
  }
  const edge = agentKind === "opencode" ? screen.findLast((line) => /^ {1,2}[┃╹]/u.test(line)) : null;
  const margin = edge ? " ".repeat(edge.search(/\S/) + 3) : null;
  const visible = options.piBeforeChat
    ? discardPreviousHistory(withoutBottom, options.piBeforeChat.lines, options.piBeforeChat.completed)
    : beforeReset
      ? discardPreviousHistory(withoutBottom, beforeReset)
      : withoutBottom;
  const sent = sentPrompts.map((p) => (typeof p === "string" ? p : p.text).trim()).filter(Boolean);
  const sentSet = new Set(sent);
  let history = margin && openCodeComposer ? joinOpenCodeFooter(visible, margin) : visible;
  if (agentKind === "copilot" || agentKind === "grok") {
    history =
      agentKind === "copilot"
        ? copilotHistory(visible, meta, copilotInput, copilotWidth)
        : joinGrokInputs(grokHistory(visible, meta), visible.includes("minimal · /help"), sent);
    const last = history.findLastIndex((line) => line.startsWith("❯ "));
    const prompt = history[last]?.slice(2);
    const excerpt = prompt?.split("\n", 1)[0]?.slice(0, 80);
    if (excerpt && excerpt.length >= 12) meta.fingerprint.push(excerpt);
    if (prompt && prompt.length <= 256 && (agentKind === "grok" ? !meta.conversationHint : prompt === meta.conversationHint)) {
      meta.visibleTurn = { prompt };
      const lines = history
        .slice(last + 1)
        .map((row) => row.trim())
        .filter(Boolean);
      if (agentKind === "grok" && grokDuration.test(lines.at(-1) ?? "")) lines.pop();
      const reply = lines[0];
      if (
        lines.length === 1 &&
        reply &&
        reply.length <= 256 &&
        !/^(?:[$✗] Shell |[│┃●○▸⚠❯›>]|! .* · awaiting approval$|Awaiting approval )/u.test(reply)
      )
        meta.visibleTurn.reply = reply;
    }
  }
  if (meta.piShell)
    meta.activity = meta.piShell.command ? "Running $ " + meta.piShell.command.replace(/\n[\s\S]*/u, "…") : "Running shell command";
  if (agentKind === "pi" && (modelMenu || request)) meta.rawClean = history.join("\n");
  if (agentKind === "codex") {
    // The daemon can own all rollout descriptors. Match visible turn text on
    // the client PTY before incidental tips, timestamps and footer chrome.
    for (const prefix of [/^(?:› |• You ran )/u, /^• (?!You ran )/u]) {
      for (let i = history.length - 1; i >= 0 && meta.fingerprint.length < 3; i--) {
        const line = history[i];
        if (!line || !prefix.test(line)) continue;
        const text = line.replace(prefix, "").trim().slice(0, 80);
        if (
          text.length >= 8 &&
          !meta.fingerprint.includes(text) &&
          !/^(?:Ask Codex to do anything|Working\s*\(|Running\s|Tip:|\/)/i.test(text)
        )
          meta.fingerprint.push(text);
      }
    }
    if (meta.fingerprint.length < 3 && history.some((line) => /^    … \+\d+ lines?\b/u.test(line))) {
      const end = history.findLastIndex((line) => /^    \S/u.test(line));
      const tail = history.slice(Math.max(0, end - 7), end + 1);
      if (tail.length >= 3 && tail.every((line) => line.startsWith("    "))) {
        meta.fingerprint.push(
          tail
            .map((line) => line.slice(4))
            .join("\\n")
            .slice(-80),
        );
      }
    }
  }
  const contentLines = normalizeTables(stripTopBanner(history, meta));
  // Codex pins a one-line prompt to the top of a scrolled reply, even if its original text wrapped.
  const pinnedPrompt =
    agentKind === "codex" &&
    rawLines[0]?.startsWith("› ") &&
    rawLines[0] === contentLines[0] &&
    !contentLines.some((row) => /^• /u.test(row)) &&
    (sentSet.has(rawLines[0].slice(2)) || contentLines.some((row) => /^  Worked for <?\d/u.test(row)));
  // OpenCode's home screen, its logo and nothing else, follows a launch or a /new typed anywhere.
  if (agentKind === "opencode" && !contentLines.some((line) => line.trim()) && history.some((line) => BLOCK_ART_RE.test(line))) {
    meta.fresh = true;
  }
  const turnFooter = (lines: string[], i: number) =>
    margin &&
    lines[i]?.startsWith(margin) &&
    /^(?:Build|Plan) · \S/u.test(lines[i]?.slice(margin.length) ?? "") &&
    (!lines[i - 1]?.trim() || / · (?:interrupted|\d+(?:\.\d+)?(?:ms|s)|[\d.]+ tok\/s)\s*$/u.test(lines[i] ?? "")) &&
    !lines[i + 1]?.trim();
  if (margin && !meta.openCodeHistory && (openCodeComposer || !meta.picker) && !meta.approvalLines.length) {
    const last = contentLines.findLastIndex((line) => Boolean(line.trim()));
    if (last > 0 && turnFooter(contentLines, last)) {
      let i = last - 1;
      while (i >= 0 && !contentLines[i]?.trim()) i--;
      let tail = contentLines[i]?.trim() ?? "";
      while (tail.length < 8 && i > 0 && contentLines[i - 1]?.startsWith(margin)) tail = (contentLines[--i] ?? "").trim() + "\n" + tail;
      if (tail)
        meta.openCodeEnd = {
          tail: tail.slice(-160).replace(/^[\uDC00-\uDFFF]/u, ""),
          interrupted: / · interrupted\s*$/u.test(contentLines[last] ?? ""),
        };
    }
  }
  const evidence = meta.piShell || meta.piInfo ? meta.rawClean.split("\n") : agentKind === "antigravity" ? contentLines : history;
  for (let i = evidence.length - 1; i >= 0 && meta.fingerprint.length < 3; i--) {
    const t = (evidence[i] ?? "").trim();
    // OpenCode closes each turn with "Build · model · 5m 45s · 303.6 tok/s", which is not in its history.
    if (
      t.length >= 12 &&
      !(agentKind === "grok" && grokDuration.test(t)) &&
      !(agentKind === "copilot" && /^(?:[$✗] Shell |│ )/u.test(t)) &&
      !turnFooter(evidence, i) &&
      !HORIZ_RULE_RE.test(t) &&
      !isFooterChromeLine(t) &&
      !/^[○●▸⚠❯›>]/.test(t) &&
      !/·\s*[\d.]+\s*tok\/s$/.test(t)
    ) {
      meta.fingerprint.push(t.slice(0, 80));
    }
  }
  if (!meta.picker && !meta.approvalKind) meta.outputPreview = contentLines.slice(-20).join("\n");

  const piPrompts = agentKind === "pi" ? piPromptForms(sent) : [];
  // Pi prints the same $ prompt for ! and !! and omits both from the model's turn count.
  const piCommands =
    agentKind === "pi"
      ? sent
          .filter((text) => /^!!?\S/u.test(text))
          .map((text) => ({
            prompt: { text, remaining: 1 },
            body: "$ " + text.replace(/^!!?/u, ""),
          }))
      : [];

  const messages: Parsed["messages"] = [];
  const draft: { current: Assistant | null } = { current: null };
  let proseLines: string[] = [];
  let inCodeBlock = false;
  let inToolTrace = false;
  let codexEdit: Activity | null = null;
  let prevWasBlankOrStart = true;

  const flushAssistant = () => {
    if (!draft.current) return;
    const md = proseLines.join("\n").replace(/^\n+|\n+$/g, "");
    if (md || draft.current.activities.length > 0) {
      draft.current.markdown = md;
      messages.push(draft.current);
    }
    draft.current = null;
    proseLines = [];
  };

  const ensureAssistant = () => {
    if (!draft.current) {
      draft.current = {
        id: `a-${messages.length}`,
        role: "assistant",
        markdown: "",
        activities: [],
        duration: null,
      };
    }
    return draft.current;
  };

  for (let i = 0; i < contentLines.length; i++) {
    const raw = contentLines[i] ?? "";
    if (margin && !inCodeBlock) {
      const question = openCodeQuestion(contentLines, i);
      if (question) {
        flushAssistant();
        messages.push({ id: "u-" + messages.length, role: "user", text: question.text });
        meta.openCodeTurn = true;
        meta.conversationHint = question.text.length <= 1024 ? question.text : null;
        if (meta.openCodeHistory && meta.conversationHint) {
          meta.openCodeHistory.push(meta.conversationHint);
          while (meta.openCodeHistory.length > 4 || meta.openCodeHistory.join("").length > 1024) meta.openCodeHistory.shift();
        }
        i = question.end;
        prevWasBlankOrStart = true;
        continue;
      }
      if (turnFooter(contentLines, i)) {
        if (draft.current || messages.length) meta.openCodeTurn = true;
        continue;
      }
    }
    const line = margin && raw.startsWith(margin) ? raw.slice(margin.length) : raw;
    const trimmed = line.trim();
    if (agentKind === "codex" && !inCodeBlock) {
      const summary = CODEX_TOOL_SUMMARY.exec(line);
      if (summary) {
        ensureAssistant().activities.push({ kind: "tool", title: summary[1] ?? "", detail: null });
        codexEdit = null;
        prevWasBlankOrStart = true;
        continue;
      }
      if (/^    [+-] (?:Show|Hide) details\s*$/u.test(line)) {
        codexEdit = null;
        continue;
      }
      const header = /^• (?:Edited|Added|Deleted) .+ \(\+\d+ -\d+\)\s*$/u.test(line);
      const file = CODEX_FILE_EDIT.test(line);
      const hunk = CODEX_EDIT_LINE.test(line);
      if (header || file || hunk || (codexEdit && /^ {4,}\d+ +/u.test(line))) {
        if (header || !codexEdit) {
          codexEdit = { kind: "tool", title: header ? line.slice(2) : "Edited files", detail: null };
          ensureAssistant().activities.push(codexEdit);
        }
        if (!header) {
          const detail = file ? line.slice(4) : line.slice(4).trimEnd();
          codexEdit.detail = codexEdit.detail ? codexEdit.detail + "\n" + detail : detail;
        }
        prevWasBlankOrStart = false;
        continue;
      }
      if (trimmed) codexEdit = null;
    }
    if (agentKind === "codex" && !inCodeBlock && /^  └ Tip: /u.test(line) && /^  Worked for <?\d/u.test(contentLines[i + 2] ?? ""))
      continue;

    if (piPrompts.length && trimmed && prevWasBlankOrStart && !inCodeBlock && !inToolTrace) {
      const command = piCommandAt(contentLines, i, piCommands, meta.piShell);
      if (command) {
        flushAssistant();
        messages.push({ id: "u-" + messages.length, role: "user", text: command.text });
        ensureAssistant().activities.push(command.activity);
        flushAssistant();
        i = command.end;
        prevWasBlankOrStart = true;
        continue;
      }
      const previous = messages.at(-1);
      const echo =
        piPromptAt(contentLines, i, piPrompts, !draft.current && previous?.role === "user" ? previous.text : undefined) ??
        (i === 0 ? clippedPiPrompt(contentLines, piPrompts, options.piBeforeChat?.completed) : null);
      if (echo) {
        flushAssistant();
        messages.push({ id: "u-" + messages.length, role: "user", text: echo.text });
        i = echo.end;
        prevWasBlankOrStart = false;
        continue;
      }
    }

    if (/^```/.test(trimmed)) {
      inCodeBlock = !inCodeBlock;
      inToolTrace = false;
      ensureAssistant();
      proseLines.push(line);
      prevWasBlankOrStart = false;
      continue;
    }

    // If inside a Pi bash command trace, absorb command output lines until blank line or Took line.
    if (inToolTrace && !inCodeBlock) {
      const tookMatch = line.match(PI_TOOK_RE);
      if (tookMatch) {
        const a = ensureAssistant();
        a.duration = `Took ${tookMatch[1]}`;
        inToolTrace = false;
        prevWasBlankOrStart = false;
        continue;
      }
      if (!trimmed) {
        inToolTrace = false;
        prevWasBlankOrStart = true;
        continue;
      }
      const a = ensureAssistant();
      const lastAct = a.activities[a.activities.length - 1];
      if (lastAct) {
        lastAct.detail = lastAct.detail ? `${lastAct.detail}\n${trimmed}` : trimmed;
      }
      continue;
    }

    const cls = classifyLine(line, agentKind, inCodeBlock, prevWasBlankOrStart, sentSet);

    if (cls.kind === "blank" || cls.kind === "separator") {
      if (draft.current && proseLines.length > 0 && proseLines[proseLines.length - 1] !== "") {
        proseLines.push("");
      }
      prevWasBlankOrStart = true;
      continue;
    }

    if (cls.kind === "bullet") {
      ensureAssistant();
      const parts = [cls.text];
      // Join wrapped continuation lines belonging to this TUI bullet item.
      while (i + 1 < contentLines.length) {
        const next = contentLines[i + 1] ?? "";
        const nextTrim = next.trim();
        if (!nextTrim) break;
        if (HORIZ_RULE_RE.test(next) || /^\s*(?:[•▪‣○●▸⚠─`]|[-*+]\s|\d+\.\s|#+\s)/.test(next)) break;
        if (PI_TOOL_RE.test(next)) break;
        parts.push(nextTrim);
        i++;
      }
      proseLines.push(`- ${parts.join(" ")}`);
      prevWasBlankOrStart = false;
      continue;
    }

    if (cls.kind === "user") {
      flushAssistant();
      const userParts = [cls.text];
      // Collect wrapped continuation lines belonging to the same user prompt.
      while (!(i === 0 && pinnedPrompt) && i + 1 < contentLines.length) {
        const next = contentLines[i + 1] ?? "";
        const nextTrim = next.trim();
        if (
          agentKind === "antigravity" &&
          userParts.length === 1 &&
          /^\/[\w-]+$/.test(cls.text) &&
          nextTrim === `⎿  Exited ${cls.text} command`
        ) {
          i++;
          break;
        }
        if (agentKind === "antigravity" && userParts.length === 1 && /^\/effort(?:\s|$)/.test(cls.text) && SUB_DETAIL_RE.test(next)) break;
        if (!nextTrim) break;
        if (agentKind === "codex" && (CODEX_FILE_EDIT.test(next) || CODEX_EDIT_LINE.test(next) || CODEX_TOOL_SUMMARY.test(next))) break;
        if (/^(?:○|●|⏺|•|⚠|─|```)/.test(nextTrim)) break;
        if (HORIZ_RULE_RE.test(next)) break;
        if (PI_TOOL_RE.test(next)) break;
        userParts.push(nextTrim);
        i++;
      }
      const text = userParts.join("\n");
      messages.push({
        id: `u-${messages.length}`,
        role: "user",
        text: agentKind === "grok" ? grokPrompt(text, sentSet) : text,
      });
      prevWasBlankOrStart = false;
      continue;
    }

    if (cls.kind === "activity") {
      const a = ensureAssistant();
      a.activities.push({
        kind: cls.activityKind,
        title: cls.title,
        detail: null,
      });
      if (agentKind === "pi" && cls.title.startsWith("$ ")) {
        inToolTrace = true;
      }
      prevWasBlankOrStart = false;
      continue;
    }

    if (cls.kind === "detail") {
      const a = ensureAssistant();
      const lastAct = a.activities[a.activities.length - 1];
      if (lastAct) {
        lastAct.detail = lastAct.detail ? `${lastAct.detail}\n${cls.text}` : cls.text;
      } else {
        proseLines.push(cls.text);
      }
      prevWasBlankOrStart = false;
      continue;
    }

    if (cls.kind === "duration") {
      const a = ensureAssistant();
      a.duration = cls.duration;
      prevWasBlankOrStart = false;
      continue;
    }

    // Diff hunk lines in Pi/Codex without fences: keep as tool detail when immediately following an activity and before prose.
    if (DIFF_HUNK_RE.test(line) && draft.current && proseLines.length === 0 && draft.current.activities.length > 0) {
      const lastAct = draft.current.activities.at(-1);
      if (!lastAct) continue;
      lastAct.detail = lastAct.detail ? `${lastAct.detail}\n${trimmed}` : trimmed;
      prevWasBlankOrStart = false;
      continue;
    }

    ensureAssistant();
    proseLines.push(cls.text);
    prevWasBlankOrStart = false;
  }

  flushAssistant();

  // Fallback: if content remained after chrome stripping but parsed into 0 messages (and no approval dialog took the screen), show the remaining raw text.
  const hasRemainingContent = contentLines.some((l) => l.trim() && !HORIZ_RULE_RE.test(l));
  if (messages.length === 0 && meta.approvalLines.length === 0 && hasRemainingContent) {
    messages.push({
      id: "a-fallback",
      role: "assistant",
      markdown: "```\n" + contentLines.join("\n").trim() + "\n```",
      activities: [],
      duration: null,
    });
  }

  return { messages, meta };
}

// A history-inclusive read can end with an old menu even when the harness has
// cleared its screen. Keep that text as history and use only the current
// terminal grid for buttons and for gating the composer.
export function reconcileLiveControls(history: string, parsed: Parsed, screen: string, options: ParseOptions) {
  const live = parseTerminalOutput(screen, options).meta;
  if (!live.picker && !live.approvalLines.length) {
    const result = parseTerminalOutput(history, { ...options, detectRequests: false });
    if (live.claudeInterrupt) result.meta.claudeInterrupt = true;
    else delete result.meta.claudeInterrupt;
    return result;
  }
  return {
    ...parsed,
    meta: {
      ...parsed.meta,
      claudeInterrupt: Boolean(live.claudeInterrupt),
      picker: live.picker,
      sideChat: Boolean(live.sideChat),
      approvalKind: live.approvalKind,
      approvalLines: live.approvalLines,
      approvalContext: live.approvalContext,
    },
  };
}

export function terminalResetBaseline(rawText: string) {
  return terminalLines(rawText);
}
