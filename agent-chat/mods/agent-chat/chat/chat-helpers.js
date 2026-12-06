import { userMarkdown } from "./transcript-state.js";

const activitySummaryCache = new WeakMap();
const userMarkdownCache = new WeakMap();
const assistantCopyCache = new WeakMap();

export function cachedUserMarkdown(msg, range = null) {
  const text = msg?.text ?? "";
  if (range) return userMarkdown(text, range);
  const hit = msg && typeof msg === "object" ? userMarkdownCache.get(msg) : null;
  if (hit && hit.text === text) return hit.value;
  const value = userMarkdown(text, null);
  if (msg && typeof msg === "object") userMarkdownCache.set(msg, { text, value });
  return value;
}

export function assistantCopyText(msg) {
  const blocks = msg?.blocks ?? [];
  const hit = msg && typeof msg === "object" ? assistantCopyCache.get(msg) : null;
  if (hit && hit.blocks === blocks) return hit.text;
  const text = blocks.filter((b) => b.kind === "markdown").map((b) => b.text).join("\n\n");
  if (msg && typeof msg === "object") assistantCopyCache.set(msg, { blocks, text });
  return text;
}

export const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export const READ_LINES = "400";

export const STATUS_LABEL = {
  working: "Working",
  blocked: "Needs input",
  done: "Done",
  idle: "Idle",
};

export function hasAnswerField(prompt) {
  return prompt?.approvalKind === "codex-answer" || prompt?.approvalKind === "pi-answer";
}

export function summarizeActivities(items) {
  const cached = Array.isArray(items) ? activitySummaryCache.get(items) : null;
  if (cached !== undefined) return cached;
  const thought = items.filter((a) => a.kind === "thinking").length;
  const notices = items.filter((a) => a.kind === "notice").length;
  const kinds = new Map();
  for (const item of items) {
    if (item.kind === "thinking" || item.kind === "notice") continue;
    const kind = item.category || "action";
    kinds.set(kind, (kinds.get(kind) || 0) + 1);
  }
  const parts = [];
  if (thought) parts.push("Thought");
  for (const [kind, count] of kinds) {
    const plural = kind === "search" ? "searches" : kind + "s";
    parts.push(`${count} ${count === 1 ? kind : plural}`);
  }
  if (notices) parts.push(`${notices} ${notices === 1 ? "notice" : "notices"}`);
  const failed = items.filter((a) => a.result?.status === "failed").length;
  if (failed) parts.push(`${failed} failed`);
  const summary = parts.join(" · ") || `${items.length} steps`;
  if (Array.isArray(items)) activitySummaryCache.set(items, summary);
  return summary;
}

export const messageViewKey = (addr, session, id) => `tv-${addr}-${session ?? "live"}-${id}`;
export const planStartsOpen = steps => steps.length > 0 && steps.length <= 5;

