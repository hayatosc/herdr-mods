import { foregroundProgram } from "../agents/agent-detect.js";

// Find returns every occurrence in each loaded message, newest message first. Keep the original
// Markdown offsets so a caller can reveal a match inside an expanded block.
const SNIPPET_LENGTH = 156;
export const HISTORY_PAGE_SIZE = 24;

const snippetSegmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

function snippetBoundary(value, at, side) {
  if (!at || at >= value.length || (value.charCodeAt(at - 1) < 128 && value.charCodeAt(at) < 128)) return at;
  // Inspect only the neighbourhood of the cut, including in a single very long log line.
  const from = Math.max(0, at - 64);
  const sample = value.slice(from, at + 64);
  let segment = snippetSegmenter?.segment(sample).containing(at - from);
  if (!segment) {
    // Hosts without Intl still keep kana marks, emoji modifiers, flags and joined emoji together.
    const clusters = /\p{Regional_Indicator}{2}|.(?:[\p{M}\u{1f3fb}-\u{1f3ff}]|\u200d.)*/gsu;
    for (const match of sample.matchAll(clusters)) {
      if (from + match.index + match[0].length > at) {
        segment = { index: match.index, segment: match[0] };
        break;
      }
    }
  }
  if (!segment || from + segment.index === at) return at;
  return from + segment.index + (side === "end" ? segment.segment.length : 0);
}

function preview(value, start = null, end = start) {
  let from = Math.max(0, (start ?? 0) - 38);
  let to = Math.min(value.length, from + SNIPPET_LENGTH);
  let leading = from > 0, trailing = to < value.length;
  if (start !== null) {
    // A matching line of tool output should identify itself in the results.
    // Adjacent hits often differ only near the end of their respective lines.
    const before = value.slice(from, start).lastIndexOf("\n");
    if (before >= 0) { from += before + 1; leading = false; }
    const after = value.slice(end, to).indexOf("\n");
    if (after >= 0) { to = end + after; trailing = false; }
  }
  from = snippetBoundary(value, from, "start");
  to = snippetBoundary(value, to, "end");
  return (leading && from > 0 ? "…" : "") + value.slice(from, to).replace(/\s+/g, " ").trim() +
    (trailing && to < value.length ? "…" : "");
}

function* searchableFields(message) {
  if (message.text) yield { field: "text", label: message.role === "user" ? "You" : "Reply", value: message.text };
  const attachments = message.attachments;
  if (attachments) {
    const count = Array.isArray(attachments) ? attachments.length : attachments;
    if (count > 0) yield { field: "attachments", label: "Attachment", value: `${count} attachment${count === 1 ? "" : "s"}` };
    if (Array.isArray(attachments)) {
      for (const [attachmentIndex, file] of attachments.entries()) {
        const value = typeof file === "string" ? file : file?.name || file?.path;
        if (value) yield { field: "attachments", attachmentIndex, label: "Attachment", value };
      }
    }
  }
  for (const [blockIndex, block] of (message.blocks || []).entries()) {
    if (block.text) yield { blockIndex, field: "text", label: block.kind === "proposal" ? "Proposal" : "Reply", value: block.text };
    for (const [stepIndex, step] of (block.steps || []).entries()) {
      yield { blockIndex, stepIndex, field: "steps", label: "Plan", value: [step.label, step.status?.replace(/_/g, " ")].filter(Boolean).join(" · ") };
    }
    for (const [activityIndex, act] of (block.items || []).entries()) {
      const location = { blockIndex, activityIndex };
      for (const [field, value, label] of [
        ["title", act.title, "Activity"], ["detail", act.detail, "Detail"],
        ["result", act.result?.text, "Output"], ["status", act.result?.status, "Status"],
        ["patch", act.patch?.file, "Edit"],
      ]) {
        if (value) yield { ...location, field, label, value };
      }
      for (const [patchIndex, line] of (act.patch?.lines || []).entries()) yield { ...location, patchIndex, field: "patch", label: "Edit", value: line };
      for (const [stepIndex, step] of (act.steps || []).entries()) yield { ...location, stepIndex, field: "steps", label: "Plan", value: step.label };
    }
  }
}

export function historyHitKey(rowKey, hit) {
  if (hit.field === "attachments") return rowKey + ":files" + (hit.attachmentIndex == null ? "" : ":" + hit.attachmentIndex);
  const block = hit.blockIndex == null ? rowKey : rowKey + "-b" + hit.blockIndex;
  if (hit.field === "text") return block;
  const item = hit.activityIndex == null ? block : block + ":i" + hit.activityIndex;
  if (hit.field === "steps") return (hit.activityIndex == null ? item : item + "-steps") + ":step" + hit.stepIndex;
  if (hit.field === "patch") return item + (hit.patchIndex == null ? ":file" : ":patch" + hit.patchIndex);
  return item + ":" + hit.field;
}

export function historyHitStillMatches(message, hit) {
  if (hit?.source == null) return true;
  const key = historyHitKey("", hit);
  for (const field of searchableFields(message)) {
    if (historyHitKey("", field) === key) return field.value === hit.source;
  }
  return false;
}

// Native plain-text nodes have no range styling. Retain the exact occurrence
// in a short literal excerpt, and mark the corresponding lines in the field.
export function literalMatch(hit) {
  if (typeof hit?.source !== "string" || !hit.range || hit.field === "text") return null;
  const { start, end } = hit.range, value = hit.source;
  if (start < 0 || end <= start || end > value.length) return null;
  const first = start ? value.lastIndexOf("\n", start - 1) + 1 : 0;
  const next = value.indexOf("\n", end - 1);
  const last = next < 0 ? value.length : next;
  // Bound excerpt allocations even for minified output on one very long line.
  const prefix = Array.from(value.slice(Math.max(first, start - 74), start));
  const suffix = Array.from(value.slice(end, Math.min(last, end + 98)));
  let column = start - first + 1;
  for (let i = first; i < start; i++) {
    if (value.charCodeAt(i) >= 0xd800 && value.charCodeAt(i) <= 0xdbff &&
        value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) { column--; i++; }
  }
  const line = 1 + (value.slice(0, first).match(/\n/g)?.length ?? 0);
  const location = [hit.activityIndex == null ? null : "Activity " + (hit.activityIndex + 1),
    hit.stepIndex != null ? "Step " + (hit.stepIndex + 1) : hit.patchIndex != null ? "Diff line " + (hit.patchIndex + 1) :
    hit.attachmentIndex != null ? "Attachment " + (hit.attachmentIndex + 1) : hit.label,
    "Line " + line + ", column " + column].filter(Boolean).join(" · ");
  return { location, first, last, before: (prefix.length > 36 ? "…" : "") + prefix.slice(-36).join(""),
    match: value.slice(start, end), after: suffix.slice(0, 48).join("") + (suffix.length > 48 ? "…" : "") };
}

// Keep a count per matching field. Paging a common character in a long log
// should allocate excerpts only for rows the search panel actually displays.
export function indexHistory(messages, query) {
  const phrase = query.trim();
  const tooLong = phrase.length > 256;
  const pattern = !phrase || tooLong ? null : new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const fields = [];
  let total = 0;
  for (let i = tooLong ? -1 : messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!phrase) {
      if (message.role === "user") fields.push({ messageId: message.id, start: total++, value: message.text || "Attachment" });
      continue;
    }
    let fieldIndex = 0;
    for (const { value, ...location } of searchableFields(message)) {
      fieldIndex++;
      if (typeof value !== "string") continue;
      const start = total;
      pattern.lastIndex = 0;
      while (pattern.test(value)) total++;
      if (total > start) fields.push({ messageId: message.id, fieldIndex, location, value, start });
    }
  }
  function page(pageIndex) {
    const skip = pageIndex * HISTORY_PAGE_SIZE;
    const end = Math.min(total, skip + HISTORY_PAGE_SIZE);
    const rows = [];
    for (let i = 0; i < fields.length && fields[i].start < end; i++) {
      if ((fields[i + 1]?.start ?? total) <= skip) continue;
      const { messageId, fieldIndex, location, value, start } = fields[i];
      if (!pattern) {
        rows.push({ id: messageId, messageId, field: "text", label: "You", snippet: preview(value) });
        continue;
      }
      pattern.lastIndex = 0;
      let match;
      for (let at = start; at < end && (match = pattern.exec(value)); at++) {
        if (at < skip) continue;
        rows.push({ id: JSON.stringify([messageId, fieldIndex, match.index]), messageId, fieldIndex, ...location,
          snippet: preview(value, match.index, pattern.lastIndex), source: value, range: { start: match.index, end: pattern.lastIndex } });
      }
    }
    return { rows, total, more: end < total, tooLong };
  }
  function positionOf(row) {
    if (!row) return -1;
    if (!pattern) return fields.find(field => field.messageId === row.messageId)?.start ?? -1;
    const field = fields.find(f => f.messageId === row.messageId && f.fieldIndex === row.fieldIndex);
    if (!field || !row.range) return -1;
    pattern.lastIndex = 0;
    let position = field.start, match;
    while ((match = pattern.exec(field.value)) && match.index <= row.range.start) {
      if (match.index === row.range.start) return position;
      position++;
    }
    return -1;
  }
  return { total, page, positionOf };
}

export function findHistoryPage(messages, query, page = 0) {
  return indexHistory(messages, query).page(page);
}

// Only use an already visited, still open pane with authoritative history.
// The path comes from the machine where the CLI runs. Identical local and
// remote paths, or two nested Git worktrees, are separate search scopes.
export function visitedProjectChats(current, cache, panes, terminals, spaces) {
  const entry = cache.get(current);
  const currentPane = panes.find(p => p.terminal === current && p.pane === entry?.historyPane);
  const machine = address => address.includes("/") ? address.split("/")[0] : null;
  const space = spaces.find(s => (s.machine ?? null) === machine(current) && s.tabs.some(t => t.id === currentPane?.tab));
  if (!space || !entry?.worktreeRoot) return [];
  const tabs = new Set(space.tabs.map(t => t.id));
  const live = new Map(terminals.map(term => [term.address, term]));
  const chats = [], sessions = new Set();
  for (const pane of [currentPane, ...panes.filter(p => p !== currentPane)]) {
    const address = pane?.terminal;
    if (!address || !tabs.has(pane.tab) || machine(address) !== machine(current)) continue;
    const row = cache.get(address), term = live.get(address), lookup = row?.sessionLookup;
    if (row?.source !== "session" || !row.sessionId || !lookup?.agent || !row.processId ||
        !row.sessionMessages?.length || row.error || row.sessionError || row.termParsed?.meta?.sideChat ||
        row.worktreeRoot !== entry.worktreeRoot || pane.pane !== row.historyPane ||
        !term || row.processId !== (term.foreground?.pid ?? term.pid) ||
        (lookup.termMeta?.fgName && foregroundProgram(lookup.termMeta.fgName, lookup.termMeta.fgArgv) !==
          foregroundProgram(term.foreground?.name ?? term.name, term.foreground?.argv ?? term.argv)) ||
        (lookup.createdMs != null && term.created_ms != null && lookup.createdMs !== term.created_ms) ||
        (term.foreground?.cwd || pane.cwd || term.cwd) !== lookup.cwd) continue;
    const session = JSON.stringify([lookup.agent, row.sessionId]);
    if (sessions.has(session)) continue;
    sessions.add(session);
    const key = JSON.stringify([space.id, row.worktreeRoot, pane.pane, address, row.processId, lookup.createdMs, session]);
    chats.push({ key, address, paneId: pane.pane, sessionId: row.sessionId, messages: row.sessionMessages,
      label: pane.name || row.sessionTitle || pane.title || address });
  }
  if (chats[0]?.address !== current || chats.length < 2) return [];
  const labels = new Set(), repeated = new Set();
  for (const chat of chats) {
    if (labels.has(chat.label)) repeated.add(chat.label);
    labels.add(chat.label);
  }
  return chats.map(chat => repeated.has(chat.label) ? { ...chat, label: chat.label + " · " + chat.address } : chat);
}

export function indexProjectHistory(chats, query) {
  const owners = new Map(), messages = [];
  for (const chat of [...chats].reverse()) {
    for (const message of chat.messages) {
      const id = JSON.stringify([chat.key, message.id]);
      owners.set(id, { chat, messageId: message.id });
      messages.push({ ...message, id });
    }
  }
  const index = indexHistory(messages, query);
  return {
    total: index.total,
    positionOf: row => index.positionOf(row && { ...row, messageId: row.projectMessageId }),
    page(n) {
      const page = index.page(n);
      return { ...page, rows: page.rows.map(hit => {
        const { chat, messageId } = owners.get(hit.messageId);
        return { ...hit, projectMessageId: hit.messageId, messageId, chatKey: chat.key,
          chatAddress: chat.address, chatLabel: chat.label };
      }) };
    },
  };
}
