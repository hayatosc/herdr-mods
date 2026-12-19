import {
  codexFooter,
  codexEditorFooter,
  codexHistorySearch,
  openCodeOverlay,
  openCodePanel,
  openCodeSessionSearch,
  openCodeStatus,
  piStats,
  piExtensionStatus,
  piFooterRule,
  terminalEditor,
  rule,
} from "../../../../../shared/terminal-editor.ts";
import { copilotModel } from "../../../../../shared/copilot-screen.ts";
import { inputPanel, modelMenu, nativeDialog } from "./dialog.ts";
import type { Choice, Dialog, Telemetry, SessionInfo } from "./types.ts";
import { commandPanel } from "./controls-claude-codex.ts";
import { piCommandDialog, piStartupTrust } from "./controls-pi.ts";
import { grokContext, grokModel, grokPicker } from "./controls-grok.ts";

// These controls mirror the running TUI's visible rows. Catalogs, saved
// defaults and the highlighted row can all differ from the session model.
const claudeName = /\b((?:Opus|Sonnet|Haiku|Fable)\s+\d+(?:\.\d+)?)/i;
const agyStatusModel = /^\s*(?:\S+\s+)?(?:READY|WORKING|IDLE|BLOCKED|DONE)\s*│\s*\s+(.+?)(?:\s{2,}|\s*│|$)/i;

export function piFooterModel(lines: string[]) {
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 10); i--) {
    const line = (lines[i] ?? "").trim();
    if (!line || piExtensionStatus(line)) continue;
    const right = line.match(piStats)?.[2];
    if (!right) return null;
    const match = /^(?:\(([^)]+)\)\s+)?(.+)$/.exec(right);
    if (!match) return null;
    // Pi truncates the right column without an ellipsis once the gap reaches two cells.
    const clipped = /\S  $/.test(line.slice(0, -right.length)) && lines[piFooterRule(lines, lines.length, true)]?.length === line.length;
    const provider = match[1] || null;
    const model = (match[2] ?? "").split(" → ")[0];
    return { provider, model: clipped && !provider && right.startsWith("(") ? null : model, clipped };
  }
  return null;
}

export function activeTerminalContext(lines: string[], agent: string) {
  if (agent === "grok") return grokContext(lines);
  if (agent === "codex")
    return (
      codexEditorFooter(
        lines,
        lines.findLastIndex((line) => line.trim()),
      )?.context ?? null
    );
  // Stop at conversation text, even when an old footer is still on screen
  // behind a newer response or model-switch confirmation.
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 10); i--) {
    const line = (lines[i] ?? "").trim();
    if (!line || rule.test(line) || /^⚡\s+[\d.]+\s+tok\/s|^\? for shortcuts\b/i.test(line)) continue;
    if (agent === "pi") {
      if (piExtensionStatus(line)) continue;
      return line.match(piStats)?.[1] ?? null;
    }
    if (agent === "opencode") return line.match(/(?:^|\s)([\d.]+[kmg]?\s+\(\d+%\))\s+.*\bctrl\+p commands\s*$/i)?.[1] ?? null;
    if (agent === "claude" || agent === "antigravity") {
      if (!/^(?:(?:Opus|Sonnet|Haiku|Claude|Fable|GPT|Gemini)\b[^│]*│|[\uE000-\uF8FF\u{F0000}-\u{FFFFF}])/u.test(line)) break;
      // A quota/reset percentage is independent of context occupancy.
      const context = line.match(
        /(?:^|│)\s*(?:context\s*[:·]?\s*)?(\d+(?:\.\d+)?%\s*\([\d.,]+[kmg]?\s*\/\s*[\d.,]+[kmg]?\))(?=\s*(?:│|$))/i,
      );
      if (context) return context[1];
      continue;
    }
    break;
  }
  return null;
}

// The JSONL/SQLite reader can report cost or cumulative tokens. These are
// fallbacks only, and a metric from a previous model must not reappear after
// a live switch while we are still reading the old transcript revision.
export function sessionTelemetry(meta: Telemetry, session: SessionInfo | null, previous: Telemetry | null = null) {
  const sourceModel = session ? session.model : previous?.model;
  const sourceProvider = session ? session.provider : previous?.modelProvider;
  const prefix = meta.modelClipped && meta.activeModel && sourceModel?.startsWith(meta.activeModel);
  const model = (prefix ? sourceModel : meta.activeModel) || sourceModel || meta.model || null;
  const modelKey = (value: string | null | undefined) => value?.toLowerCase().split(" • ")[0] ?? null;
  const modelProvider =
    meta.modelProvider ||
    (!meta.activeModel || prefix || modelKey(meta.activeModel) === modelKey(session?.modelId || sourceModel)
      ? (sourceProvider ?? null)
      : null);
  const sessionUsage = session
    ? session.context
      ? {
          value: session.context,
          model: session.model || model,
          provider: session.provider || modelProvider,
        }
      : null
    : previous?.sessionUsage;
  const compatible =
    sessionUsage &&
    (!model || modelKey(model) === modelKey(sessionUsage.model)) &&
    (!modelProvider || !sessionUsage.provider || modelProvider === sessionUsage.provider);
  return { model, modelProvider, sessionUsage: sessionUsage ?? null, context: meta.context || (compatible ? sessionUsage.value : null) };
}

export function activeTerminalModel(lines: string[], kind: string) {
  if (kind === "grok") return grokModel(lines);
  const tail = lines.filter((line) => line.trim()).slice(-8);
  if (kind === "copilot") return copilotModel(tail.at(-1) ?? "");
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i] ?? "";
    if (kind === "codex") {
      const footer = line.match(codexFooter);
      if (footer) return (footer[1] ?? "").trim();
    }
  }
  if (kind === "opencode") return openCodeStatus(lines)?.model ?? null;
  if (kind === "claude") {
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i] ?? "";
      const confirmation = /^\s*(?:⎿|└)\s+(Set model to|Switched to)\s+(.+)$/i.exec(line);
      const banner = i > 0 && /Claude Code v[\d.]+/.test(lines[i - 1] ?? "") && /\s·\s/.test(line);
      if (confirmation || banner) {
        const selected = line.match(claudeName);
        if (selected) return selected[1];
        if (confirmation?.[1]?.toLowerCase() === "set model to") {
          return confirmation[2]?.match(/^([\w./:@+-]+)(?=\s+(?:for this session only|and saved as|with \w+ effort)|$)/)?.[1] ?? null;
        }
      }
    }
  }
  if (kind === "antigravity") {
    for (let i = lines.length - 1; i >= 0; i--) {
      const reported = (lines[i] ?? "").match(agyStatusModel);
      if (reported) return (reported[1] ?? "").trim();
      const confirmed = (lines[i] ?? "").match(/^\s*[└⎿]\s*Model set to\s+(.+?)\s*$/i);
      if (confirmed) return confirmed[1];
      const footer = (lines[i] ?? "").match(/^\s*\? for shortcuts\s{2,}(.+?)\s*$/i);
      if (footer) return footer[1];
      if (lines.slice(Math.max(0, i - 3), i).some((line) => /Antigravity CLI\s+\d+\.\d+/i.test(line))) {
        const banner = (lines[i] ?? "").replace(/^[\s▄▀█]+/, "").trim();
        if (/^(?:Orchestrator|Gemini|Claude|GPT|Llama)\b/i.test(banner) && !banner.includes("@")) return banner;
      }
    }
  }
  return null;
}

function antigravityPicker(lines: string[], end: number): Dialog | null {
  const tail = lines
    .slice(Math.max(0, end - 8), end)
    .map((line) => line.trim())
    .join("\n");
  // Feedback takes over the composer while the CLI continues reporting idle.
  // The second screen contains an editable report and a real submit shortcut.
  let panelEnd = end;
  while (
    panelEnd &&
    (!(lines[panelEnd - 1] ?? "").trim() ||
      agyStatusModel.test(lines[panelEnd - 1] ?? "") ||
      /^\s*(?:auto|plan|accept-edits)\s*·\s*\S/i.test(lines[panelEnd - 1] ?? "") ||
      /^\s*(?:Gemini|Claude|Orchestrator|GPT|Llama)\b[^│·]{1,80}\s·\s(?:low|medium|high|max|auto)\s*$/i.test(lines[panelEnd - 1] ?? ""))
  )
    panelEnd--;
  const panelKeys = lines[panelEnd - 1]?.trim() || "";
  // Code search draws on top of the idle prompt and leaves its shortcut
  // hint visible. Pressing Esc removes the search even with an empty query.
  let searchEnd = panelEnd;
  if (/^\? for shortcuts(?:\s{2,}\S.*)?$/.test(panelKeys)) {
    searchEnd--;
    while (searchEnd && !(lines[searchEnd - 1] ?? "").trim()) searchEnd--;
  }
  if (
    /^\s*Keyboard:\s*↑\/↓ Navigate\s+←\/→ Prev\/Next File\s+enter Open File\s+ctrl\+g Open in Editor\s+esc Close Search\s*$/i.test(
      lines[searchEnd - 1] || "",
    )
  ) {
    const start = lines.slice(0, searchEnd - 1).findLastIndex((line) => /^\s*Code Search:/.test(line));
    return {
      ...nativeDialog(Math.max(0, start), "Code search", "Open the terminal to review or open a matching file."),
      privateFields: true,
    };
  }
  if (/^Keyboard:\s*←\/→ Effort\s+enter Select\s+esc Go Back$/i.test(panelKeys)) {
    const start = lines.slice(0, panelEnd - 1).findLastIndex((line) => line.trim() === "Set Effort");
    if (start >= 0) {
      const body = lines.slice(start + 1, panelEnd - 1);
      const gauge = body.findIndex((line) => /[●○◉][━─]+[●○◉]/u.test(line));
      const nodes = body[gauge]?.match(/[●○◉]/gu) ?? [];
      const labels = body[gauge + 1]?.trim().split(/\s+/) ?? [];
      if (
        nodes.length === labels.length &&
        nodes.filter((n) => n === "◉").length === 1 &&
        labels.every((level) => /^(?:low|medium|high|xhigh|max)$/.test(level))
      ) {
        const options = labels.map((text, i) => ({ text, selected: nodes[i] === "◉" }));
        const picker = modelMenu("antigravity-effort", "Set effort", options, "enter", null, null, "Go back");
        picker.notice = "Antigravity saves the selected effort for future sessions.";
        return { start, picker };
      }
      return nativeDialog(start, "Set effort", "Open the terminal to adjust this model’s effort.");
    }
  }
  const categories = panelKeys.match(/^esc Cancel\s*·\s*1[-–](\d+) Select & Continue\s*·\s*enter Continue$/i);
  if (categories || /^ctrl\+s Submit Feedback\s+(?:·\s*)?esc Back$/i.test(panelKeys)) {
    const start = lines.slice(0, panelEnd - 1).findLastIndex((line) => line.trim() === "Submit Feedback");
    if (categories && start >= 0) {
      const body = lines
        .slice(start + 1, panelEnd - 1)
        .map((line) => line.trim())
        .filter((line) => line && !rule.test(line));
      const first = body.findIndex((line) => /^(?:>\s+)?1\.\s+/.test(line));
      const rows = first < 0 ? [] : body.slice(first).map((line) => line.match(/^(>\s+)?(\d+)\.\s+(.+)$/));
      if (
        rows.length === Number(categories[1]) &&
        rows.every((row) => row !== null) &&
        rows.every((row, i) => Number(row[2]) === i + 1) &&
        rows.filter((row) => row[1]).length === 1
      ) {
        const options = rows.map((row) => ({ text: row[3] ?? "", selected: !!row[1], ordinal: Number(row[2]) }));
        return {
          start,
          picker: modelMenu("antigravity-feedback", "Choose a feedback category", options, "enter", null, rows.length, "Cancel"),
          privateFields: true,
        };
      }
    }
    return {
      ...nativeDialog(Math.max(0, start), "Submit feedback", "Open the terminal to review or dismiss this report."),
      privateFields: true,
    };
  }
  if (/^Keyboard:\s*enter Select\s+tab Switch Tab\s+esc Go back \/ Clear search$/i.test(panelKeys)) {
    const start = lines.slice(0, panelEnd - 1).findLastIndex((line) => /\bOther\b.*\btab to switch\b/i.test(line));
    return {
      ...nativeDialog(Math.max(0, start), "Switch conversation", "Open the terminal to search or switch conversations."),
      privateFields: true,
    };
  }
  if (/^↑\/↓ Scroll\s*·\s*pgup\/pgdown Page\s*·\s*ctrl\+end Bottom\s*·\s*ctrl\+home Top\s*·\s*esc Close$/i.test(panelKeys)) {
    const start = lines.slice(0, panelEnd - 1).findLastIndex((line) => /^\s*└\s+\S/.test(line));
    const title = start < 0 ? "Antigravity output" : (lines[start] ?? "").trim().slice(1).trim();
    return nativeDialog(Math.max(0, start), title, "Open the terminal to scroll or close this output.");
  }
  if (
    /↑\/?↓ Navigate\s*·\s*enter Select\s*$/i.test(tail) &&
    lines.some((line) => /^\s*Select login method:\s*$/i.test(line)) &&
    lines.some((line) => /Welcome to the Antigravity CLI\. You are currently not signed in\./i.test(line))
  ) {
    return {
      start: lines.findIndex((line) => line.includes("Welcome to the Antigravity CLI")),
      picker: { kind: "sign-in", title: "Sign in to Antigravity", lines: [], options: [], selectedOptionIdx: -1 },
    };
  }
  let footer = end - 1;
  while (footer >= Math.max(0, end - 8) && !/^\s*Keyboard:\s*(?:↑\/?↓ Navigate\b|esc Clear search\s*$)/i.test(lines[footer] ?? ""))
    footer--;
  if (footer >= 0 && /^\s*Keyboard:/.test(lines[footer] ?? "")) {
    const panels: [RegExp, RegExp, string][] = [
      [/^Settings$/, /←\/→ Change\s+enter Select\s+esc Clear Search\/Exit/i, "Settings"],
      [/^MCP Servers$/, /enter Actions\s+esc Exit/i, "MCP servers"],
      [/^Artifacts$/, /p preview\s+enter open\s+ctrl\+g open in editor\s+esc Dismiss/i, "Artifacts"],
      [/^Skills$/, /enter View\s+esc Cancel/i, "Skills"],
      [/^Antigravity CLI\s+general\s+commands\s+shortcuts\b/i, /←\/→ Switch View\s+esc Close/i, "Help"],
    ];
    for (const [title, keys, label] of panels) {
      if (!keys.test(lines[footer] ?? "")) continue;
      const start = lines.slice(0, footer).findLastIndex((line) => title.test(line.trim()));
      if (start >= 0) return nativeDialog(start, label, "Open the terminal to use this Antigravity panel.");
    }
    if (
      !/enter Select\s+esc Go Back/i.test(lines[footer] ?? "") &&
      /^\s*Keyboard:\s*↑\/?↓ Navigate\s+.+\besc (?:Close|Go Back|Cancel|Dismiss|Exit)\s*$/i.test(lines[footer] ?? "") &&
      footer === panelEnd - 1
    ) {
      const border = lines.slice(0, footer).findLastIndex((line) => rule.test(line));
      return nativeDialog(border + 1, "Antigravity menu", "Open the terminal to use this Antigravity menu.");
    }
  }
  if (
    footer < 0 ||
    !/^\s*Keyboard:\s*(?:↑\/?↓ Navigate\b.*enter Select\s+esc (?:Go Back|Clear search)|esc Clear search)\s*$/i.test(lines[footer] ?? "")
  )
    return null;
  let start = footer - 1;
  while (start >= 0 && !/^\s*Switch Model\s*$/i.test(lines[start] ?? "")) {
    if ((rule.test(lines[start] ?? "") && !/^\s*Search:/.test(lines[start - 1] ?? "")) || /^\s*Keyboard:/.test(lines[start] ?? ""))
      return null;
    start--;
  }
  if (start < 0) return null;
  const body = lines.slice(start + 1, footer);
  const search = body.findIndex((line) => /^\s*Search:/.test(line));
  if (search < 0) return null;
  const query = (body[search] ?? "").trim().slice("Search:".length).trimStart();
  const options: Choice[] = [];
  let adjustment = null;
  let details: string[] = [];
  for (let i = search + 1; i < body.length; i++) {
    const line = (body[i] ?? "").trim();
    if (!line || /^[_─]+$/.test(line) || (query && line === `No models match "${query}"`)) continue;
    const control = line.match(/^(?:[▸▹>]\s*)?(Effort|Planner|Executor)\b/i);
    if (control) {
      adjustment = control[1];
      details = body
        .slice(i)
        .map((l) => l.trim())
        .filter(Boolean);
      break;
    }
    const selected = /^>\s+/.test(line);
    const current = /\s+\(current\)\s*$/i.test(line);
    options.push({ text: line.replace(/^>\s+/, "").replace(/\s+\(current\)\s*$/i, ""), selected, current });
  }
  if (
    !options.some((option) => option.selected) &&
    (options.length || !query || !body.some((line) => line.trim() === `No models match "${query}"`))
  )
    return null;
  const currentModel = options.find((option) => option.current)?.text;
  if (
    !lines
      .slice(footer + 1, end)
      .every(
        (line) =>
          !line.trim() ||
          agyStatusModel.test(line) ||
          (currentModel && line.trim().startsWith(currentModel)) ||
          /^(?:[󰍪󱑀󱍏]|IDLE\s*│)/u.test(line.trim()),
      )
  )
    return null;
  const picker = modelMenu(
    "antigravity",
    "Switch model",
    options,
    "enter",
    null,
    null,
    /esc Clear search/i.test(lines[footer] ?? "") ? "Clear search" : "Go back",
  );
  picker.searchQuery = query;
  picker.adjustment = (lines[footer] ?? "").match(/←\/→(?:\/tab)?\s+(Effort|Planner|Executor)\b/i)?.[1] || adjustment;
  picker.multipleFields = /\btab Next Field\b/i.test(lines[footer] ?? "");
  picker.details = details;
  picker.notice = "Antigravity saves the selected model for future sessions.";
  return { start, picker };
}

function piPicker(lines: string[], end: number): Dialog | null {
  let controls = end - 1;
  while (controls > Math.max(0, end - 5) && !/^\s*Enter to select\b/i.test(lines[controls] ?? "") && (lines[controls - 1] ?? "").trim())
    controls--;
  const footer = lines
    .slice(controls, end)
    .map((s) => s.trim())
    .join(" ");
  if (!/^Enter to select\b.*\bcancel$/i.test(footer)) return null;
  let start = controls;
  while (start > 0 && !rule.test(lines[start - 1] ?? "")) start--;
  const section = lines.slice(start, controls);
  const options: Choice[] = [];
  let position = null;
  let total = null;
  let modelName = false;
  const queryLine = section.find((line) => /^>($| )/u.test(line));
  for (let i = 0; i < section.length; i++) {
    let line = section[i] ?? "";
    // Pi's Text wraps each catalog entry onto unindented physical lines.
    // Only join continuations of a selectable row, never the next row.
    if (/^(?:→ | {2}✓ | {4}\S)/u.test(line)) {
      while (i + 1 < section.length && /^\S/u.test(section[i + 1] ?? "") && !(section[i + 1] ?? "").startsWith("→ ")) {
        line += " " + (section[++i] ?? "").trim();
      }
    }
    const row = line.match(/^\s*(→)?\s*(✓)?\s*([^\s>]+)(?:\s+\((.+)\))?\s+\[([^\]]+)\](?:\s+·\s+default)?\s*$/u);
    if (row) {
      options.push({
        text: row[3] ?? "",
        description: row[4] || "",
        provider: row[5] ?? "",
        current: Boolean(row[2]),
        selected: Boolean(row[1]),
      });
    }
    const count = line.match(/^\s*\((\d+)\/(\d+)\)\s*$/);
    if (count) {
      position = Number(count[1]);
      total = Number(count[2]);
    }
    if (/^\s*Model Name:/.test(line)) modelName = true;
  }
  const empty = queryLine != null && !options.length && section.some((line) => line.trim() === "No matching models");
  if ((!empty && !options.some((option) => option.selected)) || (!modelName && !/set as default/i.test(footer))) return null;
  const escape = /(?:^|[·•|,]\s*|\s{2,})esc(?:ape)?(?:\/ctrl\+c)? (?:to )?cancel$/i.test(footer);
  const picker = modelMenu("pi", "Select model", options, "enter", position, total, escape ? "Cancel" : null);
  if (queryLine != null) picker.searchQuery = queryLine.replace(/^> ?/, "");
  return { start, picker };
}

// Pi's extension select/confirm dialog has horizontal rules and a padded
// arrow cursor. The model selector uses different rows and different keys.
function piChoicePicker(lines: string[], end: number, clipped = false): Dialog | null {
  let footer = end - 1;
  let knownKeys = false;
  if (clipped) {
    // A tall wrapped list can fill the viewport before Pi draws the key
    // hints and bottom rule. Its list position and final cwd still survive.
    while (footer > 0 && !(lines[footer - 1] ?? "").trim()) footer--;
    if (!/^\s+\(\d+\/\d+\)\s*$/.test(lines[footer - 1] ?? "")) return null;
  } else {
    while (footer > 0 && end - footer < 4 && (lines[footer - 1] ?? "").trim()) footer--;
    const keys = lines
      .slice(footer, end)
      .map((line) => line.trim())
      .join(" ");
    if (!/^↑↓ navigate\s+\S+ select\s+\S+ cancel$/i.test(keys)) return null;
    knownKeys = /^↑↓ navigate\s+enter select\s+escape\/ctrl\+c cancel$/i.test(keys);
  }
  let start = footer - 1;
  while (start >= 0 && !rule.test(lines[start] ?? "")) start--;
  if (start < 0) return null;
  const body = lines.slice(start + 1, footer);
  while (body.length && !(body[0] ?? "").trim()) body.shift();
  const split = body.findIndex((line) => !line.trim());
  if (split < 1) return null;
  // Include the confirm dialog's reason in its identity, even when the two
  // choices and the first line are identical for successive requests.
  const title = body
    .slice(0, split)
    .map((line) => line.trim())
    .join(" ");
  const rows = body.slice(split + 1).filter((line) => line.trim());
  // Searchable extension selectors place their own editor between the title
  // and list. A filter typed directly in the terminal belongs to that editor.
  if (/^>(?:\s|$)/.test(body[split + 1]?.trim() ?? "") && !body[split + 2]?.trim()) {
    if ((rows[0] ?? "").trim() !== ">" || !rows.some((row) => /^ *→ \S/u.test(row))) {
      return nativeDialog(start, title, "Open the terminal to use this filtered Pi list.");
    }
    rows.shift();
  }
  const count = rows.at(-1)?.match(/^\s+\((\d+)\/(\d+)\)$/);
  if (count) rows.pop();
  const cursor = rows.find((line) => /^ *→ \S/u.test(line))?.match(/^( *)→ /u);
  if (!cursor) return null;
  const indent = cursor[1] ?? "";
  const options: Choice[] = [];
  for (const row of rows) {
    const selected = row.startsWith(indent + "→ ");
    if (selected || row.startsWith(indent + "  ")) {
      const text = row.slice(indent.length + 2).trim();
      if (!text) return null;
      options.push({ text, selected });
    } else if (options.length && row.startsWith(indent) && /^\S/.test(row.slice(indent.length))) {
      const last = options.at(-1);
      if (last) last.text += " " + row.trim();
    } else return null;
  }
  const selected = options.findIndex((o) => o.selected);
  if (options.filter((o) => o.selected).length !== 1) return null;
  const position = count ? Number(count[1]) : null,
    total = count ? Number(count[2]) : null;
  if (position !== null && total !== null && (position <= selected || position + options.length - selected - 1 > total)) return null;
  if (clipped && (options.length < 2 || total === null || total <= options.length)) return null;
  if (!knownKeys)
    return nativeDialog(
      start,
      title,
      clipped
        ? "Open the terminal to answer this Pi question. Its key hints are outside the visible screen."
        : "Open the terminal to answer this Pi question using its configured shortcuts.",
    );
  options.forEach((option, i) => {
    option.ordinal = (position ?? selected + 1) - selected + i;
  });
  return { start, picker: modelMenu("pi-choice", title, options, "enter", position, total, "Cancel") };
}

function copilotTrustPicker(lines: string[], end: number): Dialog | null {
  // Copilot reports idle even while its first-run trust dialog owns input.
  // Match its live modal frame, including the inner bordered directory.
  let start;
  let body;
  const reader = lines[end - 1]?.trim() === "↑/↓ to navigate · enter to select · esc to cancel";
  if (reader) {
    start = lines.findLastIndex((line) => line === "Confirm folder trust");
    if (start < 0 || !lines.slice(start, end).some((row) => row.startsWith("Current selection: "))) return null;
    body = lines.slice(start, end).map((line) => line.trim());
  } else {
    if (!/^\s*╰─+╯\s*$/u.test(lines[end - 1] ?? "")) return null;
    start = end - 2;
    while (start >= 0 && /^\s*│.*│\s*$/u.test(lines[start] ?? "")) start--;
    if (!/^\s*╭─+╮\s*$/u.test(lines[start] ?? "")) return null;
    body = lines.slice(start + 1, end - 1).map((line) => line.trim().slice(1, -1).trim());
  }
  if (body[0] !== "Confirm folder trust") return null;
  const question = body.findIndex((line) => /^Do you trust\b/.test(line));
  const firstOption = body.findIndex((line) => /^(?:(?:❯|Current selection:)\s+)?\d+\.\s+/u.test(line));
  const footer = body.findIndex((line) => line.startsWith("↑/↓ to navigate"));
  const box = body.findIndex((line) => /^╭─+╮$/u.test(line));
  const folder =
    box > 0 && /^╰─+╯$/u.test(body[box + 2] ?? "")
      ? (body[box + 1] ?? "").match(/^│\s*((?:\/|[A-Za-z]:[\\/]|\\\\)[^│]*?)\s*│$/u)?.[1]
      : null;
  const title = folder ? "Confirm folder trust · " + folder : body[0];
  const rows = firstOption >= 0 && footer > firstOption ? body.slice(firstOption, footer).filter(Boolean) : [];
  const keys = footer >= 0 ? body.slice(footer).filter(Boolean).join(" ") : "";
  const labels = ["Yes", "Yes, and remember this folder for future sessions", "No (Esc)"];
  const options: Choice[] = [];
  for (const line of rows) {
    const match = /^(?:(❯|Current selection:)\s+)?(\d+)\.\s+(.+)$/u.exec(line);
    if (match?.[1] && match[1] !== (reader ? "Current selection:" : "❯")) return nativeDialog(start, title ?? "Confirm folder trust", null);
    if (match) options.push({ ordinal: Number(match[2]), text: match[3] ?? "", selected: Boolean(match[1]) });
    else if (options.length) {
      const last = options.at(-1);
      if (last) last.text += " " + line;
    }
  }
  if (
    question < 0 ||
    body.slice(question, firstOption).filter(Boolean).join(" ") !== "Do you trust the files in this folder?" ||
    !folder ||
    /…|\.\.\./u.test(folder) ||
    keys !== "↑/↓ to navigate · enter to select · esc to cancel" ||
    options.length !== labels.length ||
    options.filter((row) => row.selected).length !== 1 ||
    !options.every((row, i) => row.ordinal === i + 1 && row.text === labels[i])
  ) {
    return nativeDialog(start, title, "Open the terminal to review Copilot’s folder trust question.");
  }
  const picker = modelMenu("copilot-trust", title, options, "enter", null, null);
  picker.notice = body
    .slice(box + 3, question)
    .filter(Boolean)
    .join(" ");
  return { start, picker };
}

function historySearch(lines: string[], kind: string, end: number, columns?: number) {
  if (kind === "codex") return codexHistorySearch(lines, end, columns);
  if (kind === "claude") {
    const frame = lines.slice(0, end).findLastIndex((line) => /^─{3,}$/u.test(line));
    if (frame < 0 || !lines[frame + 1]?.trimStart().startsWith("Se")) return -1;
    const body = lines.slice(frame + 1, end);
    const query = body.findLastIndex((line) => /^\s*⌕(?:\s|$)/u.test(line));
    if (query < 1 || !body.slice(0, query).join("").replace(/\s/gu, "").startsWith("Searchprompts·")) return -1;
    const hints = body
      .slice(query + 1)
      .join("")
      .replace(/\s/gu, "");
    return /ctrl\+stochangescope·(?:Entertouse·)?Escto(?:cancel)?$/u.test(hints) ? frame : -1;
  }
  if (kind !== "copilot") return -1;
  const border = lines[end - 2] ?? "";
  if (!/^─{3,}$/u.test(border)) return -1;
  const start = lines.lastIndexOf(border, end - 4);
  if (start < 0) return -1;
  const header = lines[start + 1] ?? "";
  if (/^\((?:failed )?(?:reverse-i-)?search\)`/u.test(header)) return start;
  if (!header.endsWith("…") || header.length < 4) return -1;
  return ["(reverse-i-search)", "(search)", "(failed search)", "(failed reverse-i-search)"].some((s) => s.startsWith(header.slice(0, -1)))
    ? start
    : -1;
}
function copilotCommandDialog(lines: string[], end: number): Dialog | null {
  // The ready composer and command dialogs can both be idle. A dialog can
  // own keystrokes that would otherwise post to the conversation.
  const keys = lines
    .slice(Math.max(0, end - 40), end)
    .join("")
    .replace(/\s/g, "");
  if (/Search:.*█$/u.test(keys) || (/\/search·↑\/↓navigate·enter(?:open|select)·/u.test(keys) && !terminalEditor(lines, "copilot"))) {
    return { ...nativeDialog(0, "Select session", "Open the terminal to choose a session or cancel."), privateFields: true };
  }
  const filter = /enterapply·esc(clear|exitsearch)$/u.exec(keys);
  if (filter || keys.endsWith("/search·enteradd·rrefresh·escclose"))
    return inputPanel(
      0,
      filter ? "Copilot search" : "Copilot skills",
      lines.join("\n"),
      !filter ? "Close" : filter[1] === "clear" ? "Clear search" : "Exit search",
    );
  const diff = /bbranchdiff·(?:w(?:hide|show)whitespace·)?ccomment·\/search·escexit$/.test(keys);
  if (diff || /(?:enterdone·escexitsearch|entersave·esccancel)$/.test(keys)) {
    const result = nativeDialog(
      0,
      "Copilot diff",
      diff ? "Open the terminal to review changes." : "Finish editing in the terminal before returning to chat.",
    );
    if (diff) {
      result.picker.kind = "command-panel";
      result.picker.cancelLabel = "Close diff";
    }
    return { ...result, privateFields: true };
  }
  let bottom = end - 1;
  const boxed = /^\s*╰─{4,}╯\s*$/u.test(lines[bottom] ?? "");
  if (boxed || rule.test(lines[bottom] ?? "")) bottom--;
  while (bottom >= 0 && (!(lines[bottom] ?? "").trim() || (boxed && /^\s*│\s*│\s*$/u.test(lines[bottom] ?? "")))) bottom--;
  const footer = (lines[bottom] ?? "")
    .trim()
    .replace(/^│\s*|\s*│$/gu, "")
    .trim();
  if (
    /^search · ↑↓ navigate · esc close(?:\s{2,}\S.*)?$/u.test(footer) &&
    bottom > 2 &&
    /^\s*▀{6,}\s*$/u.test(lines[bottom - 1] ?? "") &&
    /^\s*❯\s/.test(lines[bottom - 2] ?? "") &&
    /^\s*▄{6,}\s*$/u.test(lines[bottom - 3] ?? "")
  ) {
    return nativeDialog(bottom - 3, "Search messages", "Open the terminal to search the session.");
  }
  if (footer === "Press Esc to close" && lines[0]?.trim() === "Custom Instructions") {
    return nativeDialog(0, "Custom Instructions", "Open the terminal to read the instructions or close this panel.");
  }
  if (!/(?:^| · )esc (?:to )?(?:close|cancel|dismiss|go back|back|exit)(?: · |$)/iu.test(footer)) return null;
  let start = bottom - 1;
  const border = boxed ? /^\s*╭─{4,}╮\s*$/u : rule;
  while (start >= 0 && !border.test(lines[start] ?? "")) start--;
  if (!boxed && !footer.includes(" · ")) return null;
  if (start < 0) {
    const nativeKeys =
      /^↑\/↓ (?:to navigate|navigate) · (?:enter (?:(?:to )?select|focus pane)|tab\/←→ switch tab)\b/u.test(footer) ||
      /^(?:←\/→ switch view · )?↑\/↓ select row · \/ search · enter (?:actions|add)\b/u.test(footer) ||
      /^b branch diff · w (?:hide|show) whitespace · esc exit$/iu.test(footer);
    if (boxed || !nativeKeys) return null;
    start = 0;
  }
  const result = nativeDialog(start, "Copilot dialog", "Open the terminal to use or dismiss this dialog.");
  return { ...result, privateFields: true };
}

function copilotModelPicker(lines: string[], end: number): Dialog | null {
  // Copilot draws a half-block search field on truecolor terminals; its
  // low-color variant uses two horizontal rules instead.
  const searchBottom = (line: string) => rule.test(line) || /^\s*▀{6,}\s*$/u.test(line);
  let footer = end - 1;
  while (footer >= Math.max(0, end - 5) && !searchBottom(lines[footer] ?? "")) footer--;
  if (footer < 2 || !searchBottom(lines[footer] ?? "") || !/^\s*❯\s+/.test(lines[footer - 1] ?? "")) return null;
  const matchingTop = rule.test(lines[footer] ?? "") ? rule : /^\s*▄{6,}\s*$/u;
  if (!matchingTop.test(lines[footer - 2] ?? "")) return null;
  const keys = lines
    .slice(footer + 1, end)
    .map((line) => line.trim())
    .join(" ");
  if (!/\bshift\+tab group: .+\besc to cancel$/i.test(keys)) return null;
  const search = footer - 2;
  let start = search - 1;
  while (start >= 0 && !rule.test(lines[start] ?? "")) start--;
  const body = lines.slice(start + 1, search);
  const heading = body.findIndex((line) => /^\s*(?:Session only\.|Choose the default model for future sessions\.)/i.test(line));
  const fallback = () => nativeDialog(Math.max(0, start), "Copilot model selector", "Open the terminal to use this model selector.");
  if (
    start < 0 ||
    heading < 0 ||
    !/^\s*Session only\./.test(body[heading] ?? "") ||
    !/\benter to select · esc to cancel$/i.test(keys) ||
    !/^\s*❯\s+/.test(lines[search + 1] ?? "")
  )
    return fallback();
  const field = (lines[search + 1] ?? "").replace(/^\s*❯\s+/, "");
  const query = field === "Search models…" ? "" : field;
  const listStart = body.findIndex((line, i) => i > heading && !line.trim());
  if (listStart < 0) return fallback();
  const options: Choice[] = [];
  let group = null;
  let hasListContent = false;
  for (const original of body.slice(listStart + 1)) {
    const line = original.replace(/\s*[┃│]\s*$/u, "").trimEnd();
    if (
      !line.trim() ||
      (query && /^No (?:matching models|models (?:found|match(?:ing)?\b.*)|matches(?: found)?|results found)\.?$/i.test(line.trim()))
    ) {
      group = null;
      continue;
    }
    hasListContent = true;
    if (!group) {
      if (!/^ {3}\S/.test(line)) return fallback();
      group = line.trim();
      continue;
    }
    const row = /^ (❯| ) (\S.*)$/u.exec(line);
    if (!row) return fallback();
    const text = (row[2] ?? "").replace(/\s+✓$/u, "");
    options.push({
      text,
      group,
      current: text !== row[2],
      selected: row[1] === "❯",
      available: /^(?:New|Recent|Other) models$/i.test(group) && !/…$/.test(text),
    });
  }
  if ((hasListContent || !query) && options.filter((row) => row.selected).length !== 1) return fallback();
  if (lines.slice(Math.max(0, start - 4), start).some((line) => line.trim() === "This model is not available for the active account.")) {
    const selected = options.find((row) => row.selected);
    if (selected) selected.available = false;
  }
  const picker = modelMenu("copilot-model", "Select model for this session", options, "enter", null, null, "Cancel");
  picker.searchQuery = query;
  return { start, picker };
}

function copilotPermissionMode(lines: string[], end: number): Dialog | null {
  let footer = end - 1;
  while (footer > Math.max(0, end - 5) && !/^\s*1-3 to select\b/.test(lines[footer] ?? "") && (lines[footer - 1] ?? "").trim()) footer--;
  const controls = lines
    .slice(footer, end)
    .map((line) => line.trim())
    .join(" ");
  if (!/^1-3 to select · ↑\/↓ to navigate\b/.test(controls)) return null;
  const start = lines.slice(0, end).findLastIndex((line) => line.trim() === "Select Permission Mode");
  const fallback = () => nativeDialog(Math.max(0, start), "Copilot permissions", "Open the terminal to review this permission mode.");
  if (start < 0 || controls !== "1-3 to select · ↑/↓ to navigate · enter to confirm · esc to cancel") return fallback();
  const content = lines.slice(start + 1, footer);
  while (content.length && !(content[0] ?? "").trim()) content.shift();
  const split = content.findIndex((line) => !line.trim());
  const options: Choice[] = [];
  for (const line of content.slice(0, split < 0 ? content.length : split)) {
    const row =
      /^\s*(❯|Highlighted:)?\s*([1-3])\.\s+(Manual Approval|Assisted Permissions|Allow All)(\s+(?:✓|\(current\)))?\s{2,}(.+)$/u.exec(line);
    if (row)
      options.push({
        text: row[3] ?? "",
        ordinal: Number(row[2]),
        current: Boolean(row[4]),
        selected: Boolean(row[1]),
        description: (row[5] ?? "").trim(),
      });
    else if (/^\s+\S/.test(line) && !/^\s*(?:❯\s*)?\d+\./.test(line) && options.length) {
      const last = options.at(-1);
      if (last) last.description = (last.description ?? "") + " " + line.trim();
    } else return fallback();
  }
  if (
    options.map((row) => row.ordinal + ":" + row.text).join("|") !== "1:Manual Approval|2:Assisted Permissions|3:Allow All" ||
    options.filter((row) => row.selected).length !== 1
  ) {
    return fallback();
  }
  const picker = modelMenu("copilot-permissions", "Select permission mode for this session", options, "enter", null, null, "Cancel");
  picker.notice =
    split < 0
      ? null
      : content
          .slice(split)
          .map((line) => line.trim())
          .filter(Boolean)
          .join(" ");
  return { start, picker };
}

function openCodePicker(lines: string[], end: number): Dialog | null {
  const fallback = (start: number, title: string) => nativeDialog(start, title, "Open the terminal to use this OpenCode dialog.");
  if (/^\s*┃\s*$/u.test(lines[end - 1] ?? "") && /tabs\b[\s\S]*←\/→\s*$/u.test(lines.slice(Math.max(0, end - 3), end - 1).join("\n"))) {
    const heading = lines.findLastIndex((line) => /^\s*(?:┃\s+Subagents?\s+Shel+|Shell output\s+.*\besc\s*$)/u.test(line));
    if (heading >= 0)
      return {
        ...nativeDialog(heading, "OpenCode tasks", "Close the task panel in the terminal to return to chat."),
        privateFields: true,
      };
  }
  if (
    lines[end - 1]?.trim() === "opencode.ai" &&
    lines.some((line) => /^\s*opencode \/ stats\b/i.test(line)) &&
    lines.some((line) => /best streak\s+active days\s+sessions/i.test(line))
  ) {
    return nativeDialog(0, "OpenCode statistics", "Open the terminal to view or close these statistics.");
  }
  // OpenCode paints a modal over the underlying chat; both may occupy the
  // same physical lines. Crop to the dialog before interpreting its rows.
  for (let heading = end - 1; heading >= 0; heading--) {
    if (openCodeSessionSearch(lines, heading, end)) {
      const result = nativeDialog(heading, "Search sessions and projects", "Open the terminal to choose a session or project.");
      result.picker.kind = "command-panel";
      result.picker.cancelLabel = "Cancel search";
      return { ...result, privateFields: true };
    }
    const native = /\b(Pair|Update) {3,}esc\b/.exec(lines[heading] ?? "");
    if (native) {
      const left = native.index,
        right = left + native[0].length;
      const body = lines.slice(heading + 1, Math.min(end, heading + 26)).map((line) => line.slice(left, right).trim());
      if (
        native[1] === "Pair" &&
        body.some((line) => /^Open a link to connect\b/i.test(line)) &&
        (body.some((line) => /^This device\b/i.test(line)) || body.some((line) => /[▀▄█]/u.test(line)))
      ) {
        // A live pairing QR and link belong only in the native terminal.
        return { ...nativeDialog(heading, "Pair a device", "Open the terminal to review pairing options."), privateFields: true };
      }
      if (native[1] === "Update" && body.some((line) => /\bOpenCode\b/i.test(line)) && body.some((line) => /\bupdate\b/i.test(line))) {
        return nativeDialog(heading, "Update OpenCode", "Open the terminal to review the available update.");
      }
    }
    const panel = openCodePanel(lines, heading, end);
    if (panel) {
      const left = panel.index;
      if (panel[1] === "Select variant") {
        const options: Choice[] = [];
        let ended = false;
        for (const raw of lines.slice(heading + 1, end)) {
          const label = raw.slice(left, left + panel[0].length).trim();
          if (!label) {
            if (options.length) {
              ended = true;
              break;
            }
            continue;
          }
          if (!options.length && label !== "Default") break;
          if (!/^[\p{L}\d_.-]+$/u.test(label)) break;
          options.push({ text: label, selected: raw[left - 4] === "┃", current: raw[left - 2] === "▪" });
        }
        if (ended && options.filter((o) => o.selected).length === 1 && options.filter((o) => o.current).length === 1) {
          const picker = modelMenu("opencode-variant", "Select variant", options, "enter", null, null, "Cancel");
          picker.currentLabel = "Current variant";
          return { start: heading, picker };
        }
      }
      return fallback(heading, panel[1] ?? "");
    }
    // After typing, the query replaces "Search models". The model-specific
    // footer distinguishes this dialog from the identically framed agent picker.
    const modelFooter = (label: string) => /(?:un)?favorite\s+ctrl\+f|(?:connect integration|view all integrations)\s+ctrl\+/i.test(label);
    const empty = (lines[heading] ?? "").indexOf("No results found");
    if (
      empty >= 0 &&
      (lines[heading] ?? "").slice(empty).trimEnd() === "No results found" &&
      !lines.slice(heading + 1, heading + 5).some((line) => modelFooter(line.slice(empty)))
    ) {
      for (let i = Math.max(0, heading - 3); i < heading; i++) {
        if (/^\S.*?\s{3,}esc\b/i.test((lines[i] ?? "").slice(empty))) {
          return fallback(i, "OpenCode search");
        }
      }
    }
    const placeholder = /Search models\s+esc\b/i.exec(lines[heading] ?? "");
    const title = placeholder || /(\S+(?: \S+)*) {3,}esc\b/i.exec(lines[heading] ?? "");
    if (!title) continue;
    const left = title.index;
    const right = left + title[0].length;
    const query = placeholder ? "" : title[1];
    const options: Choice[] = [];
    let group = null;
    let afterBlank = true;
    let noMatches = false;
    for (let i = heading + 1; i < end; i++) {
      const raw = lines[i] ?? "";
      const label = raw.slice(left, right).trim();
      if (modelFooter(label)) {
        if (!options.some((o) => o.selected) && !(noMatches && !options.length)) break;
        const picker = modelMenu("opencode", "Select model", options, "enter", null, null, "Cancel");
        picker.searchQuery = query;
        return { start: heading, picker };
      }
      if (label === "No results found") {
        noMatches = true;
        continue;
      }
      if (!label) {
        afterBlank = true;
        continue;
      }
      const selected = /^┃ [▪ ] $/u.test(raw.slice(left - 4, left));
      const current = (raw[left - 2] ?? "") === "▪";
      if (!query && afterBlank && !selected && !current) group = label;
      else options.push({ text: label, provider: group, current, selected });
      afterBlank = false;
    }
    if (placeholder) return fallback(heading, "Select model");
    if (options.some((o) => o.selected)) return fallback(heading, "OpenCode menu");
  }
  return null;
}

export function piDialogEnd(lines: string[], end: number = lines.length) {
  while (end && !(lines[end - 1] ?? "").trim()) end--;
  let closing = end && rule.test(lines[end - 1] ?? "") ? end - 1 : piFooterRule(lines, end);
  if (closing < 0) return null;
  while (closing && !(lines[closing - 1] ?? "").trim()) closing--;
  return closing;
}

// Match the footer first so old menus still present in scrollback cannot
// become controls. Each CLI places its conversation footer below the menu.
export function nativeModelPicker(lines: string[], kind: string, status: string | null, columns?: number): Dialog | null {
  let end = lines.length;
  while (end && !(lines[end - 1] ?? "").trim()) end--;
  if (kind === "grok") return grokPicker(lines, end, status);
  const search = historySearch(lines, kind, end, columns);
  if (search >= 0) {
    const dialog = nativeDialog(search, "Search prompts", "Select a prompt in the terminal or cancel the search.");
    dialog.picker.kind = kind === "copilot" ? "copilot-history" : "command-panel";
    // Escape adopts the highlighted Copilot history entry. Ctrl+G restores the previous input.
    if (kind === "copilot") dialog.picker.cancelKey = "ctrl+g";
    dialog.picker.cancelLabel = "Cancel search";
    return { ...dialog, privateFields: true };
  }
  if (kind === "copilot") {
    const last = lines[end - 1] ?? "";
    if (
      /^\s*-- NORMAL --(?: |$)/u.test(last) &&
      (/^(?:╹▀+|─{3,})$/u.test(lines[end - 2] ?? "") || / · (?:← (?:open|use) side|(?:Interactive|Plan|Autopilot|Shell) · )/u.test(last))
    ) {
      const start = lines.slice(0, end - 2).findLastIndex((line) => /^(?:╻▄+|─{3,})$/u.test(line));
      return {
        ...nativeDialog(Math.max(0, start), "Vim normal mode", "Open the terminal and enter Insert mode to continue writing."),
        privateFields: true,
      };
    }
    if (lines[end - 1]?.trim() === "↑/↓ scroll · esc close" && lines.slice(0, end - 1).some((line) => /┃\s*$/u.test(line))) {
      const rows = lines
        .slice(0, end - 1)
        .map((line) => line.replace(/\s*┃\s*$/u, "").trim())
        .filter(Boolean);
      const result = nativeDialog(0, "Copilot help", "Open the terminal to read and close Copilot’s help.");
      if (
        rows.includes("GLOBAL") &&
        rows.some((line) => /^\/help\s+show full help$/.test(line)) &&
        rows.some((line) => /^\?\s+show quick help$/.test(line))
      ) {
        result.picker.kind = "copilot-help";
        result.picker.cancelLabel = "Close";
        result.picker.notice = rows
          .filter((line) => /^\S+\s{2,}\S/.test(line))
          .slice(0, 12)
          .map((line) => line.replace(/\s{2,}/, "  "))
          .join("\n");
      }
      return result;
    }
    const footer = lines
      .slice(Math.max(0, end - 3), end)
      .map((line) => line.trim())
      .join(" ");
    if (/\benter Add and use · ctrl\+s Add without switching · esc (?:Cancel|Back to models)$/.test(footer)) {
      // Provider setup can display private endpoints and credential fields.
      // A short viewport can crop the heading while a field still has focus.
      const start = lines.slice(0, end).findLastIndex((line) => line.trim() === "Add provider or model");
      const dialog = nativeDialog(Math.max(0, start), "Copilot provider settings", "Open the terminal to configure this provider.");
      return { ...dialog, privateFields: true };
    }
    return (
      copilotTrustPicker(lines, end) ||
      copilotPermissionMode(lines, end) ||
      copilotModelPicker(lines, end) ||
      (status !== "blocked" ? copilotCommandDialog(lines, end) : null)
    );
  }
  if (kind === "antigravity") return antigravityPicker(lines, end);
  if (kind === "opencode") {
    const dialog = openCodePicker(lines, end);
    if (dialog) return dialog.picker.kind === "terminal-only" ? { ...dialog, privateFields: true } : dialog;
    const overlay = openCodeOverlay(lines, end);
    if (overlay)
      return { ...nativeDialog(overlay.start, overlay.title, "Open the terminal to finish or close this dialog."), privateFields: true };
    return null;
  }
  if (kind === "pi") {
    const trust = piStartupTrust(lines, end);
    if (trust) return trust;
    const framed = piDialogEnd(lines, end);
    if (framed !== null) return piCommandDialog(lines, framed) || piChoicePicker(lines, framed) || piPicker(lines, framed);
    const last = piStats.test(lines[end - 1] ?? "") ? end - 1 : end;
    if (/^(?:~(?:[/\\].*)?|\/.*|[a-z]:[/\\].*|\\\\.+)$/i.test(lines[last - 1]?.trim() ?? "")) {
      const clipped = piCommandDialog(lines, last - 1, true) || piChoicePicker(lines, last, true);
      if (clipped) return clipped;
    }
    while (end && (!(lines[end - 1] ?? "").trim() || rule.test(lines[end - 1] ?? ""))) end--;
    return end ? piPicker(lines, end) : null;
  }
  if (!end || !["claude", "codex"].includes(kind)) return null;
  const panel = commandPanel(lines, end, kind, columns);
  if (panel) return panel;
  let controls = end - 1;
  while (
    controls > Math.max(0, end - 5) &&
    !/^\s*(?:↑\/↓ to navigate|s to use|enter (?:to confirm|select|default))/i.test(lines[controls] ?? "") &&
    (lines[controls - 1] ?? "").trim()
  )
    controls--;
  const footer = lines
    .slice(controls, end)
    .map((s) => s.trim())
    .join(" ");
  if (
    !/^(?:(?:↑\/↓ to navigate · )?s to use this session only\b.*Esc to cancel|Enter to confirm\s*·\s*Esc to (?:cancel|exit)|enter (?:select|default)\s*·\s*(?:s session\s*·\s*)?esc back)$/i.test(
      footer,
    )
  )
    return null;
  let heading = controls - 1;
  while (
    heading >= 0 &&
    !/^\s*(?:Select model(?: and effort)?|Select reasoning level(?: for .+)?|Advanced reasoning|More reasoning(?: levels)?|Select reasoning effort)\s*$/i.test(
      lines[heading] ?? "",
    )
  ) {
    if (rule.test(lines[heading] ?? "") || /\b(?:esc back|esc to cancel|enter to confirm|enter to select)\b/i.test(lines[heading] ?? ""))
      return null;
    heading--;
  }
  if (heading < 0) return null;
  const options: Choice[] = [];
  const rows = lines.slice(heading + 1, controls);
  const catalog = kind === "codex" && /select model and effort/i.test(lines[heading] ?? "");
  for (const line of rows) {
    const row = line.match(/^\s*([❯›>])?\s*(\d+)\.\s+(.+?)\s*$/u);
    // Codex leaves the shortcut column empty after 9. Descriptions wrap farther to the right.
    const extra = catalog && !row ? line.match(/^([› ]) {5}(\S.*)$/u) : null;
    const value = row?.[3] ?? extra?.[2];
    if (!value) continue;
    const [label = "", ...description] = value.split(/\s{2,}/);
    options.push({
      text: label.replace(/\s*(?:✔|\(current\))\s*/u, "").trim(),
      description: description.join(" "),
      ...(row ? { ordinal: Number(row[2]) } : {}),
      selected: Boolean(row?.[1]) || extra?.[1] === "›",
      current: /✔|\(current\)/u.test(label),
      ...(kind === "claude" && label.includes("…") ? { available: false } : {}),
    });
  }
  if (!options.some((option) => option.selected)) return null;
  const confirmKey = /\bs (?:session|to use this session only)\b/i.test(footer) ? "s" : "enter";
  const picker = modelMenu(
    kind,
    (lines[heading] ?? "").trim(),
    options,
    confirmKey,
    null,
    null,
    /esc back$/i.test(footer) ? "Go back" : "Cancel",
  );
  if (catalog) picker.pages = { up: rows.some((row) => row.trim() === "↑"), down: rows.some((row) => row.trim() === "↓") };
  if (kind === "claude") {
    const start = rows.findLastIndex((line) => /\beffort\b/i.test(line));
    const effort =
      start < 0
        ? ""
        : rows
            .slice(start)
            .map((line) => line.trim())
            .join(" ")
            .trim();
    if (/←\/→ to adjust$/i.test(effort)) {
      picker.adjustment = "effort";
      picker.details = [effort];
    }
  }
  picker.notice = lines
    .slice(heading + 1, controls)
    .find((line) => /^\s*⚠/.test(line))
    ?.trim();
  return { start: heading, picker };
}
