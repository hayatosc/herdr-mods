// Pure terminal-to-chat parser for hc read output across Antigravity, Pi, Claude Code, Codex, and generic shells.
import { activeTerminalContext, activeTerminalModel, nativeModelPicker, piFooterProvider, piFooterRule } from "./model-picker.js";
import { menuEscapeLabel, nativeTerminalRequest } from "./terminal-request.js";
import { detectFirstClassAgent } from "../agents/agent-detect.js";

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g;

const HORIZ_RULE_RE = /^\s*[─━═\-]{8,}\s*$/;
const BRAILLE_SPINNER_RE = /^\s*([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷])\s+(.+)$/;
const GLYPH_ACTIVITY_RE = /^\s*[✻✳✶✽✢●⏺•]\s+((?:Running|Working|Thinking|Brewing|Crunching|Cooking|Reading|Searching|Editing|Writing)\b.+)$/i;

const BLOCK_ART_RE = /[▄▀█▛▜▐▌░▒▓]/;
const SUB_DETAIL_RE = /^\s+[⎿└]\s+(.*)$/;
const PI_TOOK_RE = /^\s?Took\s+([\d.]+s)\s*$/;
const PI_TOOL_RE = /^\s?(?:\$\s+.+|(?:read|edit|write|grep|find|ls)\s+\S+.*|\.\.\.\s+\(\d+\s+earlier lines.*)$/;
const DIFF_HUNK_RE = /^\s?[+-]\d+\s+/;

const APPROVAL_LINE_RE = /(?:\b(?:Do you want to|Would you like to|Allow|Approve|Proceed\?|Continue\?|Yes, allow|Yes, and don't ask again|Enter to confirm|Quick safety check|Yes, I trust this folder)\b|\[y\/N\]|\[Y\/n\]|^\s*[❯›>]\s*1\.\s+Yes|^\s*1\.\s+(?:Yes|Allow|Approve))/i;
const PICKER_KEYS_RE = /^\s*(?:(?:Use\s+)?↑\s*\/?\s*↓|Enter to (?:select|confirm)\b|Esc(?:ape)? (?:to )?(?:close|go back|back|exit|cancel)\b|Type to filter\b|Search models\b|Tab to switch\b)/i;
const PICKER_FOOTER_RE = /^\s*(?:(?:Use\s+)?↑\s*\/?\s*↓|Enter to (?:select|confirm)\b|Esc to (?:close|go back|exit|cancel)\b|s to use this session only\b|enter (?:select|default)\s*·)/i;
const PICKER_TITLE_RE = /^\s*(?:Select (?:a )?model|Choose (?:a )?model|Thinking level|Reasoning effort|Select (?:a )?session|Resume (?:a )?session|Select an option|Select \w+ level)\s*[:?]?\s*$/i;
const CURSOR_OPTION_RE = /^\s*[❯›▸▶●]\s+(\S.*)$/;
const NAV_CURSOR_RE = /^\s*[❯›▸▶]\s+\S/;
const hasPickerHint = (line) => PICKER_KEYS_RE.test(line) || PICKER_TITLE_RE.test(line);

function pickerHeading(lines, start, end) {
  for (let i = end - 1; i >= start; i--) {
    if (PICKER_TITLE_RE.test(lines[i])) return i;
  }
  return start;
}

function pastPickerFooter(lines) {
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

function stripAnsi(text) {
  return String(text ?? "")
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESC_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

function extractModelAndHint(line, meta, banner = false) {
  if (!meta.model && (banner || isFooterChromeLine(line))) {
    const parenProviderModel = line.match(/\(([a-z0-9._-]+)\)\s+([a-z][a-z0-9._:-]*(?:\s+•\s+[a-z0-9_-]+)?)/i);
    if (parenProviderModel) {
      meta.model = parenProviderModel[2].trim();
    } else {
      const orchMatch = line.match(/\b(Orchestrator\s*\([^)]+\))/);
      const claudeMatch = line.match(/\b(claude-(?:opus|sonnet|haiku)[a-z0-9.\-\[\]]*)/i);
      const claudeShortMatch = line.match(/\b((?:Opus|Sonnet|Haiku|Fable)\s+\d+(?:\.\d+)?)\b/);
      const gptMatch = line.match(/\b(gpt-[a-z0-9.\-]+(?:\s+•\s+[a-z0-9_-]+)?)/i);
      const geminiMatch = line.match(/\b(gemini-[a-z0-9.\-]+(?:\s*\([^)]+\))?)/i);
      if (orchMatch) meta.model = orchMatch[1].trim();
      else if (claudeMatch) meta.model = claudeMatch[1].trim();
      else if (gptMatch) meta.model = gptMatch[1].trim();
      else if (geminiMatch) meta.model = geminiMatch[1].trim();
      else if (claudeShortMatch) meta.model = claudeShortMatch[1].trim();
    }
  }
  if (!meta.conversationHint) {
    const hintMatch = line.match(/󰍪\s+([0-9a-f]{6,12})\b/i);
    if (hintMatch) meta.conversationHint = hintMatch[1].toLowerCase();
  }
}

function isFooterChromeLine(line) {
  const t = line.trim();
  if (!t) return true;
  if (/^\[hc\]\s+incomplete:/i.test(t)) return true;
  // Antigravity status bar & tip
  if (/^(?:||󰍪|󱑀|󱍏)\s*/.test(t) && (t.includes("│") || t.includes("Resets "))) return true;
  if (/^(?:WORKING|IDLE|BLOCKED|DONE)\s*│/.test(t)) return true;
  if (/^└\s*Tip:\s*/.test(t)) return true;
  // Pi telemetry footer
  if (/^↑\S+\s+↓\S+/.test(t) || /^⚡\s+[\d.]+\s+tok\/s/.test(t)) return true;
  if (/^(?:~|\/|[A-Za-z]:\\).+\([^)]+\)$/.test(t)) return true;
  // Claude / Codex footer hints & custom statusline
  if (/\?\s+for\s+shortcuts\b/i.test(t)) return true;
  if (/\b(?:shift\+tab|ctrl\+c to interrupt|esc to interrupt|ctrl\+o to expand|auto mode on)\b/i.test(t) && t.length < 160) return true;
  if (/^⏵+\s+/.test(t)) return true;
  if (/^(?:Opus|Sonnet|Haiku|Claude|Fable|GPT|Gemini)\b[^│]*│\s*\d+%/i.test(t)) return true;
  if (/^[\uE000-\uF8FF\u{F0000}-\u{FFFFF}]/u.test(t) && (/[│%▱▰]/.test(t) || /\b(?:5h|7d|Resets)\b/i.test(t))) return true;
  if (t.length < 160 && (/^(?:Not logged in\b|◐\s*\w+\s*·\s*\/effort|✔\s*Update installed)/i.test(t) || /(?:·\s*Run \/login\b|·\s*✔\s*Update installed|·\s*Restart to update\b|·\s*\/effort\b)/i.test(t))) return true;
  if (/^(?:Bypass permissions|auto-accept edits|plan mode on)/i.test(t)) return true;
  if (/^GPT-\S+.*[·│].*\bContext \d+% used/i.test(t) || /^← for agents\s*·/i.test(t)) return true;
  if (/^\d+%\s+context\s+left\b/i.test(t)) return true;
  return false;
}

const INPUT_PLACEHOLDER_RE = /^[\s\u00a0]*[>❯›][\s\u00a0]*(?:Try\s+".*"|Ask Codex to do anything|Message\b.*)?$/i;

function buildPickerFromSlice(rawSlice, expectPicker = false, boxed = false) {
  const cleaned = [];
  for (const l of rawSlice) {
    // Strip box borders while keeping inner text when boxed (e.g. Pi /model selector).
    let s = l.trimEnd();
    if (/^\s*[╭╰][─━]+[╮╯]\s*$/.test(s)) continue;
    const boxInner = s.match(/^\s*│(.*)│\s*$/);
    if (boxInner) s = boxInner[1].trimEnd();
    cleaned.push(s);
  }
  while (cleaned.length && !cleaned[0].trim()) cleaned.shift();
  while (cleaned.length && !cleaned[cleaned.length - 1].trim()) cleaned.pop();
  if (!cleaned.length) return null;
  if (pastPickerFooter(cleaned)) return null;

  const hasKeys = cleaned.some((line) => PICKER_KEYS_RE.test(line));
  const hasTitle = cleaned.some((line) => PICKER_TITLE_RE.test(line));
  const hasCursor = cleaned.some((line) => NAV_CURSOR_RE.test(line));
  if (!hasKeys && !(hasCursor && (hasTitle || expectPicker || boxed))) return null;

  let title = null;
  let titleIdx = -1;
  for (let i = 0; i < cleaned.length; i++) {
    const t = cleaned[i].trim();
    if (t && !CURSOR_OPTION_RE.test(cleaned[i]) && !PICKER_KEYS_RE.test(cleaned[i])) {
      title = t;
      titleIdx = i;
      break;
    }
  }

  const cursorIdx = cleaned.findIndex((l) => CURSOR_OPTION_RE.test(l));
  const cursorIndent = cursorIdx >= 0 ? Math.max(0, cleaned[cursorIdx].search(/\S/)) : 0;
  const options = [];
  let selectedOptionIdx = -1;

  for (let i = 0; i < cleaned.length; i++) {
    const l = cleaned[i];
    const t = l.trim();
    if (!t || i === titleIdx || HORIZ_RULE_RE.test(l) || isFooterChromeLine(l)) continue;
    if (PICKER_KEYS_RE.test(l)) continue;
    const cm = l.match(CURSOR_OPTION_RE);
    if (cm) {
      selectedOptionIdx = options.length;
      options.push({ lineIndex: i, text: cm[1].trim(), selected: true });
      continue;
    }
    if (cursorIdx >= 0) {
      const inIntroBeforeBlank =
        i < cursorIdx &&
        cleaned.slice(i + 1, cursorIdx).some((x) => !x.trim()) &&
        !/^\d+\.\s+\S/.test(t);
      if (inIntroBeforeBlank) continue;
      const ind = l.search(/\S/);
      if (
        (ind >= cursorIndent && ind <= cursorIndent + 4 && !/^(?:Search|Filter|Note:|Hint:|Use )/i.test(t)) ||
        /^\d+\.\s+\S/.test(t)
      ) {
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
    cancelLabel: selectedOptionIdx >= 0 ? menuEscapeLabel(cleaned.slice(options.at(-1).lineIndex + 1)) : null,
  };
}

function piEmptyEditor(lines, footer) {
  let opening = footer - 1;
  while (opening >= 0 && !lines[opening].trim()) opening--;
  return opening >= 0 && HORIZ_RULE_RE.test(lines[opening]) ? opening : -1;
}

function stripBottomChrome(lines, meta, status, expectPicker = false, detectRequests = true) {
  let end = lines.length;
  let composerVisible = false;

  // Trim trailing empty lines, status-bar footer lines, and horizontal prompt-box dividers.
  for (;;) {
    let trimmedAny = false;
    let strippedRule = false;
    while (end > 0) {
      const line = lines[end - 1];
      extractModelAndHint(line, meta);
      if (HORIZ_RULE_RE.test(line)) {
        end--;
        trimmedAny = true;
        strippedRule = true;
        continue;
      }
      if (isFooterChromeLine(line)) {
        end--;
        trimmedAny = true;
        continue;
      }
      break;
    }

    // Strip prompt-only / placeholder line (`>`, `❯`, `›`, or `❯\u00a0Try "..."`) sitting directly above a removed bottom rule.
    if (trimmedAny && end > 0 && INPUT_PLACEHOLDER_RE.test(lines[end - 1])) {
      composerVisible = true;
      end--;
      continue;
    }

    // Also handle multi-line wrapped input placeholder sandwiched between two horizontal rules.
    if (strippedRule && end > 0) {
      let matchedBoxStart = -1;
      for (let probe = end - 1; probe >= Math.max(0, end - 4); probe--) {
        if (probe > 0 && HORIZ_RULE_RE.test(lines[probe - 1]) && /^[\s\u00a0]*[>❯›][\s\u00a0]*(?:$|Try\s+"|Message\b)/i.test(lines[probe])) {
          matchedBoxStart = probe - 1;
          break;
        }
        if (HORIZ_RULE_RE.test(lines[probe])) break;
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
  if (meta.agentKind === "antigravity" && composerVisible && /^\s*┃\s*esc to dismiss\s*$/i.test(lines[end - 1])) {
    while (end > 0 && /^\s*┃/.test(lines[end - 1])) end--;
  }

  // Strip or capture Pi/TUI bottom widget box (╭─ ... ─╮ ... ╰─ ... ─╯) if at the bottom.
  if (end > 0 && /^\s*╰[─━]+/.test(lines[end - 1])) {
    let boxStart = end - 1;
    while (boxStart > 0 && !/^\s*╭[─━]+/.test(lines[boxStart])) {
      boxStart--;
    }
    if (/^\s*╭[─━]+/.test(lines[boxStart])) {
      const boxSlice = lines.slice(boxStart, end);
      if (status === "blocked" && detectRequests) {
        // A blocked Pi extension can put the entire question inside a box.
        // Keep its prompt for verification instead of consuming it as chrome.
        const boxed = boxSlice.slice(1, -1).map(line => line.replace(/^\s*│(.*)│\s*$/u, "$1").trimEnd());
        meta.approvalLines = boxed;
        meta.approvalContext = lines.slice(0, boxStart).join("\n");
        meta.approvalKind = boxed.some(line => NAV_CURSOR_RE.test(line) || /^\s*→\s+\S/.test(line)) ? "menu" :
          boxed.some(line => /\[y\/n\]/i.test(line)) ? "confirm" : "unknown";
        return lines.slice(0, boxStart);
      }
      if (detectRequests && !boxSlice.some((l) => APPROVAL_LINE_RE.test(l))) {
        meta.picker = buildPickerFromSlice(boxSlice, expectPicker, true);
      }
      end = boxStart;
    }
  }

  while (end > 0 && !lines[end - 1].trim()) end--;

  // Extract transient spinner/activity line sitting at the bottom of the transcript
  // (including indented sub-steps like `  ⎿  ✓ ...` beneath an active spinner).
  for (let scan = end - 1; scan >= Math.max(0, end - 14); scan--) {
    const l = lines[scan];
    const bm = l.match(BRAILLE_SPINNER_RE);
    if (bm) {
      meta.activity = bm[2].trim();
      end = scan;
      break;
    }
    const gm = l.match(GLYPH_ACTIVITY_RE);
    if (gm) {
      meta.activity = gm[1].trim();
      end = scan;
      break;
    }
    if (!/^\s+(?:⎿|└|[✓●○·])/.test(l)) break;
  }

  while (end > 0 && !lines[end - 1].trim()) end--;

  if (!detectRequests || (composerVisible && status !== "blocked")) return lines.slice(0, end);

  // A rate-limited Claude process is reported as blocked, but accepts no approval.
  const retryLine = lines.slice(Math.max(0, end - 3), end).find((line) =>
    /^\s*Continuing automatically at .+Esc to cancel/i.test(line));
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
      const prev = lines[blockStart - 1];
      if (HORIZ_RULE_RE.test(prev) || /^\s*[●⏺○⚠]/.test(prev)) break;
      blockStart--;
    }
    // A blocked menu can immediately follow a conversation without a box or
    // divider. Leave preceding turns in the stream when the menu names itself.
    if (status === "blocked") {
      for (let i = end - 2; i >= blockStart; i--) {
        if (/^\s*Select an option\s*[:?]?\s*$/i.test(lines[i]) &&
            lines.slice(i + 1, end).some(line => /^\s*[❯›>]\s+\S/.test(line) || /Enter to confirm/i.test(line))) {
          blockStart = i;
          break;
        }
      }
    }
    if (status !== "blocked") blockStart = pickerHeading(lines, blockStart, end);
    const slice = lines.slice(blockStart, end);
    if (status !== "blocked" && pastPickerFooter(slice)) return lines.slice(0, end);
    let s = 0;
    while (s < slice.length && !slice[s].trim()) s++;
    let e = slice.length;
    while (e > s && !slice[e - 1].trim()) e--;

    const candidate = [];
    let prevBlank = false;
    for (let k = s; k < e; k++) {
      const line = slice[k].trimEnd();
      if (!line.trim()) {
        if (!prevBlank) candidate.push("");
        prevBlank = true;
      } else {
        candidate.push(line);
        prevBlank = false;
      }
    }

    const hasYesNo = /(?:\[y\/n\]|\(y\/n\))\s*[?:]?\s*$/i.test(candidate.at(-1) ?? "");
    const hasMenu = candidate.some((l) => /^\s*[❯›>]\s+\S/.test(l)) &&
      candidate.some((l) => PICKER_TITLE_RE.test(l) || /Enter to confirm/i.test(l) || /^\s*(?:[❯›>]\s*)?\d+\.\s+\S/.test(l));
    const isApprovalCandidate =
      status === "blocked" ||
      ((hasYesNo || hasMenu) && candidate.some((l) => APPROVAL_LINE_RE.test(l)) &&
        !candidate.some((l) => /(?:Select (?:a )?model|Choose (?:a )?model|Thinking level|Reasoning effort|Select session|Resume session|Type to filter)/i.test(l)));
    if (isApprovalCandidate) {
      meta.approvalLines = candidate;
      // The visible action labels can be identical for two consecutive
      // requests. Include the command/diff above the compact card when
      // revalidating the user's response against the live grid.
      meta.approvalContext = lines.slice(0, blockStart).join("\n");
      meta.approvalKind = hasMenu ? "menu" : hasYesNo ? "confirm" : "unknown";
      end = blockStart;
      while (end > 0 && (!lines[end - 1].trim() || HORIZ_RULE_RE.test(lines[end - 1]))) {
        end--;
      }
    } else {
      const picker = buildPickerFromSlice(candidate, expectPicker);
      if (picker) {
        meta.picker = picker;
        end = blockStart;
        while (end > 0 && (!lines[end - 1].trim() || HORIZ_RULE_RE.test(lines[end - 1]))) {
          end--;
        }
      }
    }
  } else if (!meta.picker && end > 0) {
    const tail = lines.slice(Math.max(0, end - 14), end);
    const hasPickerSignal =
      tail.some(hasPickerHint) || (expectPicker && tail.some((l) => NAV_CURSOR_RE.test(l)));
    if (hasPickerSignal) {
      const minIdx = Math.max(0, end - 26);
      let blockStart = end - 1;
      while (blockStart > minIdx) {
        const prev = lines[blockStart - 1];
        if (HORIZ_RULE_RE.test(prev)) break;
        blockStart--;
      }
      blockStart = pickerHeading(lines, blockStart, end);
      const picker = buildPickerFromSlice(lines.slice(blockStart, end), expectPicker);
      if (picker && picker.lines.length >= 2) {
        meta.picker = picker;
        end = blockStart;
        while (end > 0 && (!lines[end - 1].trim() || HORIZ_RULE_RE.test(lines[end - 1]))) {
          end--;
        }
      }
    }
  }

  return lines.slice(0, end);
}

function stripTopBanner(lines, meta) {
  let start = 0;
  while (start < lines.length && !lines[start].trim()) start++;

  // Detect ASCII/Unicode block-art splash banner near the top.
  let sawBanner = false;
  let scan = start;
  while (scan < lines.length && scan < start + 12) {
    const l = lines[scan];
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
    if (sawBanner && (l.includes("@") || l.includes("~/") || l.includes("Orchestrator") || l.includes("model:") || l.includes("directory:"))) {
      scan++;
      continue;
    }
    break;
  }

  if (sawBanner) {
    start = scan;
    while (start < lines.length && (!lines[start].trim() || HORIZ_RULE_RE.test(lines[start]))) {
      start++;
    }
    // Skip startup promo / announcement paragraphs or notices directly beneath the banner.
    let promoSkipped = false;
    let skippedCount = 0;
    while (start < lines.length && skippedCount < 8) {
      const t = lines[start].trim();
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
        isFooterChromeLine(lines[start])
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
    while (start < lines.length && (!lines[start].trim() || HORIZ_RULE_RE.test(lines[start]))) {
      start++;
    }
  }

  return lines.slice(start);
}

function isTableBorder(line) {
  return /^\s*[┌├└][─┬┼┴]+[┐┤┘]\s*$/.test(line);
}

function isTableRow(line) {
  const t = line.trim();
  return t.startsWith("│") && t.endsWith("│") && t.length >= 2;
}

function splitTableCells(line) {
  const t = line.trim();
  return t
    .slice(1, -1)
    .split("│")
    .map((c) => c.trim());
}

/** Converts Unicode box-drawing tables into standard Markdown pipe tables. */
function normalizeTables(lines) {
  const out = [];
  let i = 0;

  while (i < lines.length) {
    if (isTableBorder(lines[i]) || (isTableRow(lines[i]) && i + 1 < lines.length && (isTableBorder(lines[i + 1]) || isTableRow(lines[i + 1])))) {
      const rows = [];
      let inHeader = true;
      let sawHeaderSep = false;

      while (i < lines.length && (isTableBorder(lines[i]) || isTableRow(lines[i]))) {
        const line = lines[i];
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
        if (!inHeader && rows.length > 1 && cells.length === rows[0].length && cells[0] === "") {
          const prev = rows[rows.length - 1];
          for (let c = 1; c < cells.length; c++) {
            if (cells[c]) prev[c] = prev[c] ? `${prev[c]} ${cells[c]}` : cells[c];
          }
        } else {
          rows.push(cells);
        }
        i++;
      }

      if (rows.length >= 1 && rows[0].length >= 2) {
        const cols = rows[0].length;
        const escapeCell = (s) => (s ?? "").replace(/\|/g, "\\|");
        out.push(`| ${rows[0].map(escapeCell).join(" | ")} |`);
        out.push(`| ${Array(cols).fill("---").join(" | ")} |`);
        for (let r = 1; r < rows.length; r++) {
          const padded = Array.from({ length: cols }, (_, idx) => escapeCell(rows[r][idx] ?? ""));
          out.push(`| ${padded.join(" | ")} |`);
        }
      }
      continue;
    }

    out.push(lines[i]);
    i++;
  }

  return out;
}

function classifyLine(line, agentKind, inCodeBlock, prevWasBlankOrStart, sentSet) {
  const trimmed = line.trim();
  if (!trimmed) return { kind: "blank" };

  if (inCodeBlock) return { kind: "prose", text: line };

  if (HORIZ_RULE_RE.test(line)) return { kind: "separator" };

  // User prompt explicitly echoed in sentPrompts (helps Pi & generic shells where bg color isn't in plain text).
  if (sentSet.has(trimmed)) {
    return { kind: "user", text: trimmed };
  }

  // Prompt prefix at column 0 (Antigravity `> `, Claude `❯ `, Codex `› `)
  if (prevWasBlankOrStart) {
    const um = line.match(/^(?:>|❯|›)\s+(.+)$/);
    if (um) return { kind: "user", text: um[1].trimEnd() };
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
  if (/^[●○]\s+(?:Explored|Ran|Running|Read|Edited|Wrote|Searched|Listed|Created|Deleted|Checked|Called|Fetched|Viewed|Updated|Found|Finished|Used)\b/.test(trimmed)) {
    return { kind: "activity", activityKind: "tool", title: trimmed.replace(/^[●○]\s*/, "") };
  }
  if (/^…\s+\d+\s+more actions\b/.test(trimmed)) {
    return { kind: "activity", activityKind: "tool", title: trimmed.replace(/^…\s*/, "") };
  }
  if (/^[⏺●]\s+(?:Read|Edit|Write|Bash|Grep|Glob|LS|Task|Agent|WebFetch|WebSearch|Update|Search|MultiEdit|NotebookEdit)\s*\(/.test(trimmed)) {
    return { kind: "activity", activityKind: "tool", title: trimmed.replace(/^[⏺●]\s*/, "") };
  }
  if (/^[•●]\s+(?:Explored|Ran|Edited|Called|Read|Wrote|Updated|Patched)\b/.test(trimmed)) {
    return { kind: "activity", activityKind: "tool", title: trimmed.replace(/^[•●]\s*/, "") };
  }
  if (/^─\s+Worked for\b/.test(trimmed)) {
    return { kind: "duration", duration: trimmed.replace(/^─\s*/, "") };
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
    return { kind: "detail", text: sub[1].trim() };
  }

  // Assistant bullet prefix in Claude / Codex (`⏺ text`)
  const claudeAssistant = line.match(/^⏺\s+(.+)$/);
  if (claudeAssistant) {
    return { kind: "prose", text: claudeAssistant[1] };
  }

  // TUI bullet lines (`• item`, `  • item`, `▪ item`) -> real Markdown list items.
  const bulletMatch = line.match(/^\s*[•▪‣]\s+(.+)$/);
  if (bulletMatch) {
    return { kind: "bullet", text: bulletMatch[1], indent: line.search(/\S/) };
  }

  // Normalize uniform TUI left padding (1 space in Pi, 2 spaces in Antigravity) so Markdown parses cleanly.
  let dedented = line;
  if (agentKind === "pi" && /^ \S/.test(line)) dedented = line.slice(1);
  else if (agentKind !== "pi" && /^  \S/.test(line)) dedented = line.slice(2);
  return { kind: "prose", text: dedented, rawLine: line };
}

function terminalLines(text) {
  return stripAnsi(text).split("\n").map((line) => line.trimEnd());
}

function discardPreviousHistory(lines, before) {
  const start = lines.findIndex((line) => line.trim());
  if (start === -1) return [];
  // The captured window can start partway through the old scrollback.
  let overlap = 0;
  for (let i = 0; i < before.length; i++) {
    if (before[i] !== lines[start]) continue;
    let n = 1;
    while (i + n < before.length && start + n < lines.length && before[i + n] === lines[start + n]) n++;
    overlap = Math.max(overlap, n);
  }
  return overlap ? lines.slice(start + overlap) : lines;
}

export function parseTerminalOutput(rawText, options = {}) {
  const { agentKey = "", status = null, sentPrompts = [], expectPicker = false, beforeReset = null } = options;
  const agentKind = detectFirstClassAgent({ app: agentKey }) || "generic";
  const rawLines = terminalLines(rawText);

  // Keep a clean raw snapshot without trailing blank lines or [hc] footer note.
  let rawEnd = rawLines.length;
  while (rawEnd > 0 && (!rawLines[rawEnd - 1].trim() || /^\[hc\]\s+incomplete:/i.test(rawLines[rawEnd - 1].trim()))) {
    rawEnd--;
  }
  const rawClean = rawLines.slice(0, rawEnd).join("\n");

  const meta = {
    agentKind,
    model: null,
    activeModel: activeTerminalModel(rawLines.slice(0, rawEnd), agentKind),
    modelProvider: agentKind === "pi" ? piFooterProvider(rawLines.slice(0, rawEnd)) : null,
    context: activeTerminalContext(rawLines.slice(0, rawEnd), agentKind),
    activity: null,
    conversationHint: null,
    fingerprint: [],
    approvalLines: [],
    approvalKind: null,
    statusKind: status === "blocked" ? options.statusKind ?? null : null,
    picker: null,
    rawClean,
  };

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
  const screen = rawLines.slice(0, rawEnd);
  const piDialog = agentKind === "pi" && options.detectRequests !== false ? nativeModelPicker(screen, agentKind, status) : null;
  const request = options.detectRequests === false || piDialog ? null : nativeTerminalRequest(screen, agentKind, status);
  const modelMenu = agentKind === "pi" ? piDialog :
    request || options.detectRequests === false ? null : nativeModelPicker(screen, agentKind, status);
  let withoutBottom;
  if (request) {
    meta.approvalKind = request.kind;
    meta.approvalLines = request.lines;
    withoutBottom = screen.slice(0, request.start);
  } else if (modelMenu) {
    meta.picker = modelMenu.picker;
    if (modelMenu.sideChat) meta.sideChat = true;
    if (modelMenu.privateFields) meta.rawClean = rawLines.slice(0, modelMenu.start).join("\n");
    meta.modelProvider ||= modelMenu.picker.options.find(option => option.current)?.provider ?? null;
    if (modelMenu.picker.kind === "copilot-model") {
      meta.activeModel = meta.model = modelMenu.picker.options.find(option => option.current)?.text ?? null;
    } else if (!meta.activeModel && (["antigravity", "opencode"].includes(modelMenu.picker.kind) ||
        (modelMenu.picker.kind === "codex" && /model and effort/i.test(modelMenu.picker.title)))) {
      meta.model = modelMenu.picker.options.find(option => option.current)?.text || null;
    }
    for (const line of rawLines.slice(modelMenu.start).filter(isFooterChromeLine)) extractModelAndHint(line, meta);
    withoutBottom = rawLines.slice(0, modelMenu.start);
  } else {
    const footer = agentKind === "pi" ? piFooterRule(screen) : -1;
    const editor = piEmptyEditor(screen, footer);
    // Two framing rules around an empty Pi editor mark a live ordinary
    // composer. Selector-shaped rows above that editor are now conversation.
    withoutBottom = editor >= 0 ? screen.slice(0, editor) :
      stripBottomChrome(footer >= 0 ? screen.slice(0, footer + 1) : screen, meta, status, expectPicker, options.detectRequests !== false);
  }
  if (meta.statusKind === "permission" && !["pi-choice", "copilot-trust", "copilot-permissions", "codex-choice", "terminal-only"].includes(meta.picker?.kind) &&
      !["menu", "confirm", "claude-permission", "codex-decision", "opencode-permission", "grok-permission"].includes(meta.approvalKind)) {
    meta.picker = null;
    meta.approvalKind = "permission";
  }
  const history = beforeReset ? discardPreviousHistory(withoutBottom, beforeReset) : withoutBottom;
  if (agentKind === "codex") {
    // The daemon can own all rollout descriptors. Match visible turn text on
    // the client PTY before incidental tips, timestamps and footer chrome.
    for (let i = history.length - 1; i >= 0 && meta.fingerprint.length < 3; i--) {
      const text = /^\s*[›•]\s+(.+)$/u.exec(history[i])?.[1].trim();
      if (text?.length >= 8 && !/^(?:Ask Codex to do anything|Working\s*\(|Running\s|Tip:|\/)/i.test(text)) {
        meta.fingerprint.push(text.slice(0, 80));
      }
    }
  }
  const contentLines = normalizeTables(stripTopBanner(history, meta));
  const evidence = agentKind === "antigravity" ? contentLines : history;
  for (let i = evidence.length - 1; i >= 0 && meta.fingerprint.length < 3; i--) {
    const t = evidence[i].trim();
    if (t.length >= 12 && !HORIZ_RULE_RE.test(t) && !isFooterChromeLine(t) && !/^[○●▸⚠❯›>]/.test(t)) {
      meta.fingerprint.push(t.slice(0, 80));
    }
  }
  if (!meta.picker && !meta.approvalKind) meta.outputPreview = contentLines.slice(-20).join("\n");

  const sentSet = new Set(
    (sentPrompts ?? [])
      .map((p) => (typeof p === "string" ? p : p?.text ?? "").trim())
      .filter(Boolean)
  );

  const messages = [];
  let currentAssistant = null;
  let proseLines = [];
  let inCodeBlock = false;
  let inToolTrace = false;
  let prevWasBlankOrStart = true;

  const flushAssistant = () => {
    if (!currentAssistant) return;
    const md = proseLines.join("\n").replace(/^\n+|\n+$/g, "");
    if (md || currentAssistant.activities.length > 0) {
      currentAssistant.markdown = md;
      messages.push(currentAssistant);
    }
    currentAssistant = null;
    proseLines = [];
  };

  const ensureAssistant = () => {
    if (!currentAssistant) {
      currentAssistant = {
        id: `a-${messages.length}`,
        role: "assistant",
        markdown: "",
        activities: [],
        duration: null,
      };
    }
    return currentAssistant;
  };

  for (let i = 0; i < contentLines.length; i++) {
    const line = contentLines[i];
    const trimmed = line.trim();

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
      if (currentAssistant && proseLines.length > 0 && proseLines[proseLines.length - 1] !== "") {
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
        const next = contentLines[i + 1];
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
      while (i + 1 < contentLines.length) {
        const next = contentLines[i + 1];
        const nextTrim = next.trim();
        if (agentKind === "antigravity" && userParts.length === 1 &&
            /^\/[\w-]+$/.test(cls.text) && nextTrim === `⎿  Exited ${cls.text} command`) {
          i++;
          break;
        }
        if (agentKind === "antigravity" && userParts.length === 1 && /^\/effort(?:\s|$)/.test(cls.text) &&
            SUB_DETAIL_RE.test(next)) break;
        if (!nextTrim) break;
        if (/^(?:○|●|⏺|•|⚠|─|```)/.test(nextTrim)) break;
        if (HORIZ_RULE_RE.test(next)) break;
        if (PI_TOOL_RE.test(next)) break;
        userParts.push(nextTrim);
        i++;
      }
      messages.push({
        id: `u-${messages.length}`,
        role: "user",
        text: userParts.join("\n"),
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
    if (DIFF_HUNK_RE.test(line) && currentAssistant && proseLines.length === 0 && currentAssistant.activities.length > 0) {
      const lastAct = currentAssistant.activities[currentAssistant.activities.length - 1];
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
export function reconcileLiveControls(history, parsed, screen, options) {
  const live = parseTerminalOutput(screen, options).meta;
  if (!live.picker && !live.approvalLines.length) {
    return parseTerminalOutput(history, { ...options, detectRequests: false });
  }
  return { ...parsed, meta: { ...parsed.meta, picker: live.picker, sideChat: Boolean(live.sideChat),
    approvalKind: live.approvalKind, approvalLines: live.approvalLines, approvalContext: live.approvalContext } };
}

export function terminalResetBaseline(rawText) {
  return terminalLines(rawText);
}

/** Extracts newly appended non-chrome output lines produced by a CLI slash command. */
export function extractSlashOutputDelta(beforeRaw, afterRaw, submitted = "", agentKey = null) {
  if (beforeRaw == null || !afterRaw || beforeRaw === afterRaw) return null;
  if (agentKey === "antigravity" && /^\/effort(?:\s|$)/.test(submitted.trim())) {
    // The native receipt may be identical on repeated calls. Only accept
    // a new command echo immediately followed by its result.
    const receipts = raw => {
      const lines = terminalLines(raw);
      return lines.flatMap((line, i) => line.trim() === "> " + submitted.trim() ?
        [lines[i + 1]?.trim().match(/^[⎿└]\s+(.+)$/u)?.[1]].filter(Boolean) : []);
    };
    const before = receipts(beforeRaw), after = receipts(afterRaw);
    if (after.length && (after.length > before.length || after.at(-1) !== before.at(-1))) return after.at(-1);
  }
  const copilotTitle = agentKey === "copilot" && ({ "/context": "● Context Usage",
    "/usage": "● Local CLI activity · this device" })[submitted.trim()];
  const cleanSnapshot = (txt) => {
    const rawLines = stripAnsi(txt ?? "")
      .split("\n")
      .map((l) => l.replace(/\s+$/, ""));
    let rawEnd = rawLines.length;
    while (
      rawEnd > 0 &&
      (!rawLines[rawEnd - 1].trim() || /^\[hc\]\s+incomplete:/i.test(rawLines[rawEnd - 1].trim()))
    ) {
      rawEnd--;
    }
    if (agentKey === "pi") {
      // A native command inserts output above Pi's fixed editor, usage and
      // extension status lines. Compare only the content above that editor.
      const editor = piEmptyEditor(rawLines, piFooterRule(rawLines, rawEnd));
      if (editor >= 0) rawEnd = editor;
    }
    // Copilot appends these reports above a fixed composer. Its scrollbar
    // can also appear on every old row when the new report fills the grid.
    if (copilotTitle && rawEnd >= 5 && activeTerminalModel(rawLines.slice(0, rawEnd), "copilot") &&
        /^\s*╻▄{6,}\s*$/u.test(rawLines[rawEnd - 4]) && /^\s*┃\s*$/u.test(rawLines[rawEnd - 3]) &&
        /^\s*╹▀{6,}\s*$/u.test(rawLines[rawEnd - 2]) && /^\s*(?:[~/]|[A-Za-z]:[\\/])/u.test(rawLines[rawEnd - 5])) {
      rawEnd -= 5;
      for (let i = 0; i < rawEnd; i++) rawLines[i] = rawLines[i].replace(/\s+┃$/u, "");
    }
    const dummyMeta = { model: null, context: null, activity: null, conversationHint: null, approvalLines: [], approvalKind: null, picker: null };
    const trimmed = stripBottomChrome(rawLines.slice(0, rawEnd), dummyMeta, null, false, false);
    return trimmed
      .map((l) => l.trimEnd())
      .filter((l) => {
        const t = l.trim();
        return t && !HORIZ_RULE_RE.test(t) && !isFooterChromeLine(t) &&
          !/^[┃│╹▀─\s]+$/u.test(t) && !BRAILLE_SPINNER_RE.test(t) && !GLYPH_ACTIVITY_RE.test(t) &&
          !/^┃\s*(?:Build|Plan)\s*·|\bctrl\+p commands\s*$/i.test(t) &&
          !INPUT_PLACEHOLDER_RE.test(t);
      });
  };

  const afterLines = cleanSnapshot(afterRaw);
  if (!afterLines.length) return null;
  const normalize = line => line.trim().replace(/^[>❯›┃│]\s*/u, "").replace(/\s+/gu, " ");
  const before = cleanSnapshot(beforeRaw).map(normalize);
  const after = afterLines.map(normalize);
  const command = normalize(submitted);
  let start = 0;
  if (!before.length && command) {
    // A blank or chrome-only first grid can precede the TUI's initial
    // history repaint. Only attribute text below this command's echo.
    const echo = after.lastIndexOf(command);
    if (echo < 0) return null;
    start = echo + 1;
  } else if (before.length) {
    // Scrolling may have evicted the beginning of the old transcript. A
    // contiguous suffix still establishes where appended output starts.
    let overlap = Math.min(before.length, after.length);
    while (overlap && !before.slice(-overlap).every((line, i) => after[i] === line)) overlap--;
    start = overlap;
    if (!overlap) {
      // A full-screen redraw has no append boundary. Only use output below
      // an identifiable new command echo; other differences could be reflow.
      const echo = command && !before.includes(command) ? after.lastIndexOf(command) : -1;
      if (echo < 0) return null;
      start = echo + 1;
    }
  }
  // The PTY can wrap the posted command at any column, including mid-word.
  // A partial echo may stop at the bottom edge of the visible snapshot.
  const pending = [];
  const submittedText = command.replace(/\s/gu, "");
  for (let i = start; i < after.length; i++) {
    const line = after[i];
    let echo = line.replace(/\s/gu, "");
    if (echo.startsWith("/") && submittedText.startsWith(echo)) {
      while (i + 1 < after.length && echo !== submittedText) {
        const next = echo + after[i + 1].replace(/\s/gu, "");
        if (!submittedText.startsWith(next)) break;
        echo = next;
        i++;
      }
    } else pending.push(line);
  }
  // Ignore redraws of the command echo and preceding text rewrapped by the TUI.
  if (copilotTitle && pending[0] === copilotTitle) {
    // A repeated invocation may legitimately append an identical set of
    // statistics. The overlap above establishes that these rows are new.
    return pending.slice(0, 32).join("\n");
  }
  const oldText = before.join("").replace(/\s/gu, "");
  const delta = pending.filter(line => line && line !== command && !/^\/\S/.test(line) &&
    !oldText.includes(line.replace(/\s/gu, "")));
  const visible = delta.length > 96 ? [...delta.slice(0, 90), "…", ...delta.slice(-6)] : delta;
  const clean = visible.map(line => line.replace(/^[⎿└]\s*/u, "")).join("\n").trim();
  return clean || null;
}
