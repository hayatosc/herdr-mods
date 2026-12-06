// A handoff is one editable first prompt for a new terminal. Keep enough room
// for both sides of the latest exchange even if older turns contain large files.
export const HANDOFF_LIMIT = 8000;
const MESSAGE_LIMIT = 2200;
const OMITTED = "[Earlier messages omitted]";
const CLIPPED = "\n[… text omitted …]\n";
const turnStatuses = new Set(["Turn interrupted", "Turn stopped", "Provider error", "Task complete", "Task failed", "Compaction failed"]);

function excerpt(text, limit) {
  if (text.length <= limit) return text;
  const space = limit - CLIPPED.length;
  let end = Math.floor(space * 0.52);
  let start = text.length - (space - end);
  // Slice only between Unicode code points.
  if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  if (/[\uDC00-\uDFFF]/.test(text[start])) start++;
  return text.slice(0, end) + CLIPPED + text.slice(start);
}

// Antigravity also recognizes slash commands embedded in a first prompt.
// Protect historical command words before budgeting the editable handoff.
function quotedHistory(text) {
  return text.replace(/(^|\s)\/(?=[\p{L}][\p{L}\d:_-]*(?:\s|$))/gu, "$1/\u2060");
}

function headingPart(text, max) {
  if (typeof text !== "string") return "";
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  return line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function userText(message) {
  const count = Array.isArray(message.attachments) ? message.attachments.length : message.attachments;
  const body = typeof message.text === "string" ? message.text.trim() : "";
  if (!(count > 0)) return body;
  const note = `[${count} attachment${count === 1 ? "" : "s"} in the original chat]`;
  return body ? body + "\n\n" + note : note;
}

function planText(steps) {
  const lines = [];
  for (const step of steps || []) {
    if (typeof step.label !== "string" || !step.label.trim()) continue;
    const suffix = { in_progress: " (in progress)", cancelled: " (cancelled)" }[step.status] || "";
    lines.push(`- [${step.status === "completed" ? "x" : " "}] ${step.label.trim()}${suffix}`);
  }
  return lines.length ? excerpt(lines.join("\n"), 900) : "";
}

function* activityRecords(items) {
  const outcomes = [];
  for (const item of items || []) {
    if (item.kind === "tool" && item.title && item.result?.status) {
      outcomes.push(`- ${headingPart(item.title, 100)} (${item.result.status})`);
    } else if (item.kind === "notice" && turnStatuses.has(item.title)) {
      if (outcomes.length) yield ["Tool results", excerpt(outcomes.join("\n"), 350)];
      outcomes.length = 0;
      yield ["Turn status", item.title];
    }
  }
  if (outcomes.length) yield ["Tool results", excerpt(outcomes.join("\n"), 350)];
}

function* assistantRecords(message, lastPlan) {
  if (!message.blocks?.length) {
    yield ["Assistant", (message.markdown || message.text || "").trim()];
    return;
  }
  const parts = [];
  for (const block of message.blocks || []) {
    if (block === lastPlan) {
      const plan = planText(block.steps);
      if (plan) {
        if (parts.length) yield ["Assistant", parts.join("\n\n")];
        parts.length = 0;
        yield ["Plan", plan];
      }
    } else if ((block.kind === "markdown" || block.kind === "proposal") && block.text?.trim()) {
      const text = excerpt(block.text.trim(), MESSAGE_LIMIT);
      parts.push(block.kind === "proposal" ? "Proposed plan\n" + text : text);
    } else if (block.kind === "activities") {
      for (const record of activityRecords(block.items)) {
        if (parts.length) yield ["Assistant", parts.join("\n\n")];
        parts.length = 0;
        yield record;
      }
    }
  }
  if (parts.length) yield ["Assistant", parts.join("\n\n")];
}

export function buildHandoff({ title, messages = [], firstUser, provider, hasEarlier = false }) {
  const name = headingPart(title, 110);
  const source = headingPart(provider, 48);
  const header = ["Continue the conversation below in this workspace.",
    quotedHistory([name, source].filter(Boolean).join(" · "))].filter(Boolean).join("\n\n");
  let lastPlan;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const block of message.blocks || []) if (block.kind === "plan") lastPlan = block;
  }
  const records = [];
  const latest = new Map();
  const addOriginal = hasEarlier && firstUser?.role === "user" && firstUser.id != null &&
    !messages.some(m => m.id === firstUser.id) && Boolean(userText(firstUser));
  const history = addOriginal ? [firstUser, ...messages] : messages;
  const original = hasEarlier
    ? history.find(m => m.role === "user" && firstUser?.id != null && m.id === firstUser.id)
    : history.find(m => m.role === "user" && userText(m));
  let originalIndex;
  for (const message of history) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (message.role === "user") latest.delete("Turn status");
    const parts = message.role === "user" ? [["User", userText(message)]] : assistantRecords(message, lastPlan);
    for (const [role, text] of parts) {
      if (!text) continue;
      if (message === original) originalIndex = records.length;
      latest.set(role, records.length);
      records.push(`### ${role}\n${excerpt(quotedHistory(text), MESSAGE_LIMIT)}`);
    }
  }
  if (!records.length) return "";
  // Keep all per-message excerpts if they fit together.
  const gap = hasEarlier ? [OMITTED] : [];
  const full = addOriginal ? [header, records[0], ...gap, ...records.slice(1)] : [header, ...gap, ...records];
  if (full.reduce((length, part) => length + part.length + 2, -2) <= HANDOFF_LIMIT) return full.join("\n\n");

  // Pin the last user request, response and current checklist independently.
  // Each can start a discontinuous range and need its own omission notice.
  const selected = new Set(latest.values());
  if (originalIndex != null && !selected.has(originalIndex)) {
    records[originalIndex] = excerpt(records[originalIndex], 1200);
    selected.add(originalIndex);
  }
  // The extracted original prompt can precede an unloaded gap, even if every
  // record in the loaded page fits in the handoff.
  let remaining = HANDOFF_LIMIT - header.length - (selected.size + 1) * (OMITTED.length + 2);
  for (const index of selected) remaining -= records[index].length + 2;
  for (let index = records.length - 1; index >= 0; index--) {
    if (selected.has(index)) continue;
    const cost = records[index].length + 2;
    if (cost > remaining) break;
    remaining -= cost;
    selected.add(index);
  }
  const sections = [header];
  let previous = -1;
  for (const index of [...selected].sort((a, b) => a - b)) {
    if (index > previous + 1 || (hasEarlier && (addOriginal ? previous === 0 : previous === -1))) sections.push(OMITTED);
    sections.push(records[index]);
    previous = index;
  }
  return sections.join("\n\n");
}
