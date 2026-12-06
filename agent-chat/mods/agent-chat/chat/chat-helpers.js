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

export function cleanTitle(raw) {
  return (raw ?? "")
    .replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "")
    .replace(/^\[ [!.] \] /, "")
    .trim();
}

export function targetDisplayName(target) {
  if (!target) return "Terminal";
  if (target.pane_name) return target.pane_name;
  if (target.name) return target.name;
  const prog = target.program?.name ?? "";
  const live = cleanTitle(target.title);
  const looksLikePath = /^[~/]|^[A-Za-z]:\\/.test(
    (target.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, "")
  );
  if (
    live &&
    live !== target.address &&
    live !== prog &&
    !looksLikePath &&
    !live.includes("@") &&
    live.toLowerCase() !== (target.program?.key ?? "").toLowerCase()
  ) {
    return live;
  }
  return target.space_name || prog || target.address;
}

export function machineOf(address) {
  if (!address || !address.includes("/")) return null;
  return address.split("/")[0];
}

export function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const ch of node.children ?? []) {
    const found = findNode(ch, id);
    if (found) return found;
  }
  return null;
}

export function terminalReadText(stdout) {
  try {
    const text = JSON.parse(stdout)?.text;
    if (typeof text === "string") return text;
  } catch {
    // Older cores can return plain text.
  }
  return stdout ?? "";
}

export function terminalSignature(target) {
  return JSON.stringify([target.app, target.program?.key, target.cwd, target.processId]);
}

export function controlEpoch(target) {
  return JSON.stringify([target.app || target.program?.key, target.processId, target.status,
    target.reportedAt ?? target.seq, target.turn]);
}

export function pendingBlockedRequest(active, entry) {
  if (active?.status !== "blocked") return false;
  const parsed = entry?.termParsed;
  return !parsed || Boolean(entry.error || parsed.retryControls) ||
    (parsed.controlEpoch != null && parsed.controlEpoch !== controlEpoch(active)) ||
    !(parsed.meta.picker || parsed.meta.approvalLines?.length);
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

export function terminalMessagesToBlocks(parsedMessages) {
  return (parsedMessages ?? []).map((m) => {
    if (m.role === "user") {
      return { id: m.id, role: "user", text: m.text, attachments: 0 };
    }
    const blocks = [];
    if (m.activities?.length) {
      blocks.push({ kind: "activities", items: m.activities });
    }
    if (m.markdown?.trim()) {
      blocks.push({ kind: "markdown", text: m.markdown.trim() });
    }
    return {
      id: m.id,
      role: "assistant",
      duration: m.duration ?? null,
      blocks,
    };
  });
}
