import type { Choice, Picker, Dialog, Telemetry, SessionInfo } from "./types.ts";
import { commandPanel } from "./controls-claude-codex.ts";
import { piCommandDialog } from "./controls-pi.ts";
import { grokContext, grokModel, grokPicker } from "./controls-grok.ts";

// These controls mirror the running TUI's visible rows. Catalogs, saved
// defaults and the highlighted row can all differ from the session model.
const rule = /^\s*[─━═▔-]{6,}\s*$/u;
// Pi's telemetry precedes the window usage on the left. Its model is
// right-aligned after that field. A missing usage sample is printed as ?/128k.
const piStats =
  /^\s*(?:(?:[↑↓RW][\d.]+[kmg]?|CH[\d.]+%|\$[\d.]+(?: \(sub\))?)\s+)*((?:\d+(?:\.\d+)?%|\?%?)\/[\d.]+[kmg]?)(?: \(auto\))?(?: • xp)?(?:\s{2,}(.+?))?\s*$/i;
// Pi's RTK extension renders this status below the native token telemetry.
// An arbitrary line here could instead be a newer response after an old menu.
const piRtkStatus = /^RTK disabled: rtk (?:binary not found in PATH|\d+\.\d+\.\d+ is too old \(need >= 0\.23\.0\))$/;
const piThroughput = /^(?:(.*?)\s+)?⚡\s+~?[\d.]+\s+tok\/s(?:\s+\([\d.,]+t in [\d.]+s\))?(?: · session ~?[\d.]+ tok\/s)?$/u;
function piExtensionStatus(line: string) {
  const speed = line.match(piThroughput);
  return speed ? !speed[1] || piRtkStatus.test(speed[1]) : piRtkStatus.test(line);
}
const codexFooter = /^\s*(GPT-[^·│]+?)\s*[·│]\s*(?:[~\/]|[a-z]:[\\/]|Context\b)/i;
const claudeName = /\b((?:Opus|Sonnet|Haiku|Fable)\s+\d+(?:\.\d+)?)/i;
const agyStatusModel = /^\s*(?:\S+\s+)?(?:READY|WORKING|IDLE|BLOCKED|DONE)\s*│\s*\s+(.+?)(?:\s{2,}|\s*│|$)/i;

function piFooterModel(line: string) {
  const right = line.match(piStats)?.[2];
  if (!right) return null;
  const match = /^(?:\(([^)]+)\)\s+)?(.+)$/.exec(right);
  if (!match) return null;
  return { provider: match[1] || null, model: (match[2] ?? "").split(" → ")[0] };
}

export function activeTerminalContext(lines: string[], agent: string) {
  if (agent === "grok") return grokContext(lines);
  // Stop at conversation text, even when an old footer is still on screen
  // behind a newer response or model-switch confirmation.
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 10); i--) {
    const line = (lines[i] ?? "").trim();
    if (!line || rule.test(line) || /^⚡\s+[\d.]+\s+tok\/s|^\? for shortcuts\b/i.test(line)) continue;
    if (agent === "pi") {
      if (piExtensionStatus(line)) continue;
      return line.match(piStats)?.[1] ?? null;
    }
    if (agent === "codex") {
      if (codexFooter.test(line)) return line.match(/\b(?:Context \d+% used|\d+% context left)\b/i)?.[0] ?? null;
      return line.match(/^(\d+% context left|Context \d+% used)(?:\s*[·│].*)?$/i)?.[1] ?? null;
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
  const model = meta.activeModel || sourceModel || meta.model || null;
  const modelKey = (value: string | null | undefined) => value?.toLowerCase().split(" • ")[0] ?? null;
  const modelProvider =
    meta.modelProvider ||
    (!meta.activeModel || modelKey(meta.activeModel) === modelKey(session?.modelId || sourceModel) ? (sourceProvider ?? null) : null);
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

export function piFooterProvider(lines: string[]) {
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 10); i--) {
    const model = piFooterModel(lines[i] ?? "");
    if (model) return model.provider;
  }
  return null;
}

export function activeTerminalModel(lines: string[], kind: string) {
  if (kind === "grok") return grokModel(lines);
  const tail = lines.filter((line) => line.trim()).slice(-8);
  if (kind === "copilot") {
    // The model at the right of the ready composer is the one Copilot
    // applied. Older "Model changed" messages can belong to another turn.
    return (
      tail
        .at(-1)
        ?.match(
          /^\s*(?:-- (?:INSERT|NORMAL) --\s+·\s+)?← open sidebar\s+·\s+.*\s·\s+(?:\/ commands\s+·\s+)?\? help\s+·\s+tab next tab\s{2,}(.+?)\s*$/u,
        )?.[1] ?? null
    );
  }
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i] ?? "";
    if (kind === "pi") {
      const model = piFooterModel(line);
      if (model) return model.model;
    }
    if (kind === "codex") {
      const footer = line.match(codexFooter);
      if (footer) return (footer[1] ?? "").trim();
    }
  }
  if (kind === "opencode") {
    const status = lines.filter((line) => /^\s*┃\s+\S[^┃]+?\s·\s\S/.test(line)).pop();
    if (status) return status.trim().slice(1).trim().split(" · ").slice(1).join(" · ").trim();
  }
  if (kind === "claude") {
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i] ?? "";
      const confirmation = /^\s*(?:⎿|└)\s+(?:Set model to|Switched to)\s/i.test(line);
      const banner = i > 0 && /Claude Code v[\d.]+/.test(lines[i - 1] ?? "") && /\s·\s/.test(line);
      if (confirmation || banner) {
        const selected = line.match(claudeName);
        if (selected) return selected[1];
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
    if (!/^(?:~(?:[/\\].*)?|\/\S.*|[a-z]:[/\\].*)$/i.test(lines[footer]?.trim() ?? "")) return null;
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
      return {
        start,
        picker: {
          kind: "terminal-only",
          title,
          lines: [],
          options: [],
          selectedOptionIdx: -1,
          notice: "Open the terminal to use this filtered Pi list.",
        },
      };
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
    return {
      start,
      picker: {
        kind: "terminal-only",
        title,
        lines: [],
        options: [],
        selectedOptionIdx: -1,
        notice: clipped
          ? "Open the terminal to answer this Pi question. Its key hints are outside the visible screen."
          : "Open the terminal to answer this Pi question using its configured shortcuts.",
      },
    };
  options.forEach((option, i) => {
    option.ordinal = (position ?? selected + 1) - selected + i;
  });
  return { start, picker: modelMenu("pi-choice", title, options, "enter", position, total, "Cancel") };
}

export function modelMenu(
  kind: string,
  title: string,
  options: Choice[],
  confirmKey: string | null,
  position: number | null,
  total: number | null,
  cancelLabel: string | null = null,
): Picker {
  const lines = [];
  let provider = null;
  for (const opt of options) {
    const heading = opt.group || opt.provider;
    if (heading && heading !== provider) {
      provider = heading;
      lines.push(heading);
    }
    opt.lineIndex = lines.length;
    lines.push(opt.text);
  }
  const selectedOptionIdx = options.findIndex((o) => o.selected);
  return { kind, title, lines, options, selectedOptionIdx, confirmKey, position, total, cancelLabel };
}

function copilotTrustPicker(lines: string[], end: number): Dialog | null {
  // Copilot reports idle even while its first-run trust dialog owns input.
  // Match its live modal frame, including the inner bordered directory.
  if (!/^\s*╰─+╯\s*$/u.test(lines[end - 1] ?? "")) return null;
  let start = end - 2;
  while (start >= 0 && /^\s*│.*│\s*$/u.test(lines[start] ?? "")) start--;
  if (!/^\s*╭─+╮\s*$/u.test(lines[start] ?? "")) return null;
  const body = lines.slice(start + 1, end - 1).map((line) => line.trim().slice(1, -1).trim());
  if (body[0] !== "Confirm folder trust") return null;
  const question = body.findIndex((line) => /^Do you trust\b/.test(line));
  const firstOption = body.findIndex((line) => /^(?:❯\s+)?\d+\.\s+/u.test(line));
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
    const match = /^(?:(❯)\s+)?(\d+)\.\s+(.+)$/u.exec(line);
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
    return {
      start,
      picker: {
        kind: "terminal-only",
        title,
        lines: [],
        options: [],
        selectedOptionIdx: -1,
        notice: "Open the terminal to review Copilot’s folder trust question.",
      },
    };
  }
  const picker = modelMenu("copilot-trust", title, options, "enter", null, null);
  picker.notice = body
    .slice(box + 3, question)
    .filter(Boolean)
    .join(" ");
  return { start, picker };
}

function nativeDialog(start: number, title: string, notice: string | null): Dialog {
  return { start, picker: { kind: "terminal-only", title, notice, options: [], lines: [], selectedOptionIdx: -1 } };
}

function copilotCommandDialog(lines: string[], end: number): Dialog | null {
  // The ready composer and command dialogs can both be idle. A dialog can
  // own keystrokes that would otherwise post to the conversation.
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
      /^\/ search · ↑\/↓ navigate · enter open · ←\/→ change source\b/u.test(footer) ||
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
    const row = /^\s*(❯)?\s*([1-3])\.\s+(Manual Approval|Assisted Permissions|Allow All)(\s+✓)?\s{2,}(.+)$/u.exec(line);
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
    const panel =
      /\b(Search (?:agents|sessions(?: in .+?)?|settings|themes|MCP servers|timeline)|Select variant|Connect an integration|Skills|Help|Status|Usage|Worktrees|Plugins|Fork session|Open)\s{3,}esc(?:\/enter)?\b/i.exec(
        lines[heading] ?? "",
      );
    if (panel) {
      const left = panel.index;
      const body = lines
        .slice(heading + 1, Math.min(end, heading + 22))
        .map((line) => line.slice(Math.max(0, left - 4), left + panel[0].length).trim());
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
      if (
        body.some((line) =>
          /^(?:┃\s+\S|Search(?:$| sessions and projects)|No (?:MCP servers|results found|items available)|\d+ MCP servers?|Sign in to OpenCode Console|Press ctrl\+p to see all available actions|all projects ctrl\+a|ok enter)/i.test(
            line,
          ),
        )
      ) {
        return nativeDialog(heading, panel[1] ?? "", "Open the terminal to use this OpenCode dialog.");
      }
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
          return nativeDialog(i, "OpenCode search", "Open the terminal to use this OpenCode dialog.");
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
      const selected = (raw[left - 4] ?? "") === "┃";
      const current = (raw[left - 2] ?? "") === "▪";
      if (!query && afterBlank && !selected && !current) group = label;
      else options.push({ text: label, provider: group, current, selected });
      afterBlank = false;
    }
    if (placeholder) return nativeDialog(heading, "Select model", "Open the terminal to use this OpenCode dialog.");
    if (options.some((o) => o.selected)) return nativeDialog(heading, "OpenCode menu", "Open the terminal to use this OpenCode dialog.");
  }
  return null;
}

// Pi appends its cwd, usage and sometimes throughput after the dialog's
// closing rule. Never accept a dialog followed by newly printed conversation.
const piFleetSummary = /^(?:(?:\d+ active (?:agents?|jobs?)|Async runs \d+\/(?:\d+|∞)|\d+ panes?)(?: · .*)? · )?↓\/← to inspect$/u;

export function piFooterRule(lines: string[], end: number = lines.length) {
  for (let i = end - 1; i >= Math.max(2, end - 8); i--) {
    if (
      !piStats.test(lines[i] ?? "") ||
      !/^(?:~(?:[/\\]|$)|\/|[a-z]:[/\\]|\\\\)/i.test((lines[i - 1] ?? "").trim()) ||
      !lines.slice(i + 1, end).every((line) => !line.trim() || piExtensionStatus(line.trim()))
    )
      continue;
    // pi-subagents mounts its collapsed fleet widget between the editor and cwd.
    // Its expanded inspector owns the keyboard and must not authorize menu keys.
    const closing = i - (piFleetSummary.test((lines[i - 2] ?? "").trim()) ? 3 : 2);
    if (closing >= 0 && rule.test(lines[closing] ?? "")) return closing;
  }
  return -1;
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
export function nativeModelPicker(lines: string[], kind: string, status: string | null): Dialog | null {
  let end = lines.length;
  while (end && !(lines[end - 1] ?? "").trim()) end--;
  // A CLI can keep its idle report while its external Helix editor has the
  // keyboard. Wrappers (including WSL) can also keep the same foreground PID.
  if (
    ["opencode", "antigravity"].includes(kind) &&
    /^\s*(?:NOR|INS|SEL)\s+.+\s+\d+ sels?\s+\d+:\d+\s*$/u.test(lines[end - 1] ?? "") &&
    lines.some((line) => /^\s*(?:●\s+)?\d+\s{2,}\S/u.test(line))
  ) {
    return { ...nativeDialog(0, "Terminal editor", "Open the terminal to edit or close this file."), privateFields: true };
  }
  if (kind === "grok") return grokPicker(lines, end, modelMenu, status);
  if (kind === "copilot") {
    if (/^\s*-- NORMAL --\s+·\s+← open sidebar\s+·\s+.*\? help\s+·\s+tab next tab\b/u.test(lines[end - 1] ?? "")) {
      return nativeDialog(Math.max(0, end - 4), "Vim normal mode", "Open the terminal and enter Insert mode to continue writing.");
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
  if (kind === "opencode") return openCodePicker(lines, end);
  if (kind === "pi") {
    const framed = piDialogEnd(lines, end);
    if (framed !== null) return piCommandDialog(lines, framed, modelMenu) || piChoicePicker(lines, framed) || piPicker(lines, framed);
    const clipped = piChoicePicker(lines, end, true);
    if (clipped) return clipped;
    while (end && (!(lines[end - 1] ?? "").trim() || rule.test(lines[end - 1] ?? ""))) end--;
    return end ? piPicker(lines, end) : null;
  }
  if (!end || !["claude", "codex"].includes(kind)) return null;
  const panel = commandPanel(lines, end, kind, modelMenu);
  if (panel) return panel;
  let controls = end - 1;
  while (controls > Math.max(0, end - 4) && !/^\s*(?:s to use|enter )/i.test(lines[controls] ?? "") && (lines[controls - 1] ?? "").trim())
    controls--;
  const footer = lines
    .slice(controls, end)
    .map((s) => s.trim())
    .join(" ");
  if (
    !/^(?:s to use this session only\b.*Esc to cancel|Enter to confirm\s*·\s*Esc to (?:cancel|exit)|enter (?:select|default)\s*·\s*(?:s session\s*·\s*)?esc back)$/i.test(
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
  for (const line of lines.slice(heading + 1, controls)) {
    const row = line.match(/^\s*([❯›>])?\s*(\d+)\.\s+(.+?)\s*$/u);
    if (!row) continue;
    const [label = "", ...description] = (row[3] ?? "").split(/\s{2,}/);
    options.push({
      text: label.replace(/\s*(?:✔|\(current\))\s*/u, "").trim(),
      description: description.join(" "),
      ordinal: Number(row[2]),
      selected: Boolean(row[1]),
      current: /✔|\(current\)/u.test(label),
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
  if (kind === "claude") {
    const effort = lines.slice(heading + 1, controls).find((line) => /\beffort\b.*←\/→ to adjust\s*$/i.test(line));
    if (effort) {
      picker.adjustment = "effort";
      picker.details = [effort.trim()];
    }
  }
  picker.notice = lines
    .slice(heading + 1, controls)
    .find((line) => /^\s*⚠/.test(line))
    ?.trim();
  return { start: heading, picker };
}
