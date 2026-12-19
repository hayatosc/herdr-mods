import type { Message, Activity, Overview, Range, Block, Questions } from "../core/types.ts";
import type { Prompt } from "../screen/types.ts";
import { isQuestionReview } from "../screen/terminal-request.ts";
import { assistantMarkdown, transcriptRows, userMarkdown } from "./transcript-state.ts";

const activitySummaryCache = new WeakMap<Activity[], string>();
const userMarkdownCache = new WeakMap<Message, { text: string; value: ReturnType<typeof userMarkdown> }>();
const assistantMarkdownCache = new WeakMap<Block, { text: string; value: string }>();

export function cachedUserMarkdown(msg: Message, range: Range | null = null, text = msg?.text ?? "") {
  if (range) return userMarkdown(text, range);
  const hit = userMarkdownCache.get(msg);
  if (hit && hit.text === text) return hit.value;
  const value = userMarkdown(text, null);
  userMarkdownCache.set(msg, { text, value });
  return value;
}

export function cachedAssistantMarkdown(block: Block & { text: string }) {
  const hit = assistantMarkdownCache.get(block);
  if (hit && hit.text === block.text) return hit.value;
  const value = assistantMarkdown(block.text);
  assistantMarkdownCache.set(block, { text: block.text, value });
  return value;
}

// Herdr can interrupt a render that scans several MiB of text. Prepare the incoming page before publishing it.
export async function prepareMarkdown(messages: Message[], pause: () => Promise<unknown>) {
  let units = 0;
  for (const msg of transcriptRows(messages)) {
    if (msg.role === "user") {
      units += msg.text?.length ?? 0;
      cachedUserMarkdown(msg);
    }
    for (const block of msg.blocks ?? []) {
      if (block.kind !== "markdown") continue;
      units += block.text.length;
      cachedAssistantMarkdown(block);
    }
    if (units >= 256 * 1024) {
      await pause();
      units = 0;
    }
  }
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

export function liveQuestion(block: Questions, prompt?: Prompt | null) {
  if (block.async || !block.pending || !prompt?.approvalLines.length || !prompt.approvalKind) return false;
  if (isQuestionReview(prompt)) return true;
  if (!/-(?:question|answer|input)$/.test(prompt.approvalKind)) return false;
  const text = prompt.approvalLines.join("").replace(/\s/gu, "");
  if (block.prompt && text.includes(block.prompt.replace(/\s/gu, ""))) return true;
  return block.questions.some((q) => text.includes(q.text.replace(/\s/gu, "")));
}

export const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export const STATUS_LABEL: Record<string, string> = {
  working: "Working",
  blocked: "Needs input",
  done: "Done",
  error: "Error",
  idle: "Idle",
};

export function summarizeActivities(items: Activity[], overview?: Overview) {
  const cached = activitySummaryCache.get(items);
  if (cached !== undefined) return cached;
  const thought = overview?.counts.thinking || items.some((a) => a.kind === "thinking");
  const notices = items.filter((a) => a.kind === "notice");
  const notice = notices.findLast((a) => a.result?.status === "failed") ?? notices.at(-1);
  const kinds = new Map(Object.entries(overview?.counts ?? {}));
  kinds.delete("thinking");
  for (const item of items) {
    if (item.kind === "thinking" || item.kind === "notice") continue;
    const kind = item.category || "action";
    kinds.set(kind, (kinds.get(kind) || 0) + 1);
  }
  const parts = [];
  if (notice) {
    parts.push(notice.title || "Notice");
    if (notices.length > 1) parts.push(String(notices.length - 1) + (notices.length === 2 ? " more notice" : " more notices"));
  }
  if (thought) parts.push("Thought");
  for (const [kind, count] of kinds) {
    const plural = kind === "search" ? "searches" : kind + "s";
    parts.push(`${count} ${count === 1 ? kind : plural}`);
  }
  for (const status of ["failed", "rejected"] as const) {
    const count = overview?.[status] ?? items.filter((a) => a.kind !== "notice" && a.result?.status === status).length;
    if (count) parts.push(`${count} ${status}`);
  }
  const summary = parts.join(" · ") || `${items.length} steps`;
  activitySummaryCache.set(items, summary);
  return summary;
}

export const messageViewKey = (addr: string, session: string | null | undefined, id: string) => `tv-${addr}-${session ?? "live"}-${id}`;
export const planStartsOpen = (steps: unknown[]) => steps.length > 0 && steps.length <= 5;
