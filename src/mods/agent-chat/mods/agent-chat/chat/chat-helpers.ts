import type { Message, Activity, Range } from "../core/types.ts";
import { userMarkdown } from "./transcript-state.ts";

const activitySummaryCache = new WeakMap<Activity[], string>();
const userMarkdownCache = new WeakMap<Message, { text: string; value: ReturnType<typeof userMarkdown> }>();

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
  return (msg.blocks ?? [])
    .flatMap((b) => {
      if (b.kind === "markdown") return [b.text];
      if (b.kind === "questions")
        return [
          ...(b.prompt ? [b.prompt] : []),
          ...b.questions.map((q) =>
            [q.text, q.description, ...(q.answers ?? q.options.map((opt) => "- " + opt.label))].filter(Boolean).join("\n"),
          ),
        ];
      return [];
    })
    .join("\n\n");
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
