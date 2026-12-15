import type { Message, Activity, Range, Block } from "../core/types.ts";
import { userMarkdown } from "./transcript-state.ts";

const activitySummaryCache = new WeakMap<Activity[], string>();
const userMarkdownCache = new WeakMap<Message, { text: string; value: ReturnType<typeof userMarkdown> }>();
const assistantCopyCache = new WeakMap<Message, { blocks: Block[]; text: string }>();

export function cachedUserMarkdown(msg: Message, range: Range | null = null) {
  const text = msg?.text ?? "";
  if (range) return userMarkdown(text, range);
  const hit = msg && typeof msg === "object" ? userMarkdownCache.get(msg) : null;
  if (hit && hit.text === text) return hit.value;
  const value = userMarkdown(text, null);
  if (msg && typeof msg === "object") userMarkdownCache.set(msg, { text, value });
  return value;
}

export function assistantCopyText(msg: Message) {
  const blocks = msg?.blocks ?? [];
  const hit = msg && typeof msg === "object" ? assistantCopyCache.get(msg) : null;
  if (hit && hit.blocks === blocks) return hit.text;
  const text = blocks
    .filter((b) => b.kind === "markdown")
    .map((b) => ("text" in b ? b.text : ""))
    .join("\n\n");
  if (msg && typeof msg === "object") assistantCopyCache.set(msg, { blocks, text });
  return text;
}

export const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export const STATUS_LABEL: Record<string, string> = {
  working: "Working",
  blocked: "Needs input",
  done: "Done",
  idle: "Idle",
};

export function hasAnswerField(prompt: { approvalKind?: string | null | undefined } | null | undefined) {
  return prompt?.approvalKind === "codex-answer" || prompt?.approvalKind === "pi-answer";
}

export function summarizeActivities(items: Activity[]) {
  const cached = Array.isArray(items) ? activitySummaryCache.get(items) : null;
  if (cached !== undefined) return cached;
  const thought = items.filter((a) => a.kind === "thinking").length;
  const notices = items.filter((a) => a.kind === "notice").length;
  const kinds = new Map<string, number>();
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

export const messageViewKey = (addr: string, session: string | null | undefined, id: string) => `tv-${addr}-${session ?? "live"}-${id}`;
export const planStartsOpen = (steps: unknown[]) => steps.length > 0 && steps.length <= 5;
