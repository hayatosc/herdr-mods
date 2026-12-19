import type { Message } from "../core/types.ts";
const FAMILY = /^(?:claude-)?(opus|sonnet|haiku|fable)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/i;

export function modelLabel(model: string | null | undefined) {
  if (!model) return "";
  const match = String(model).trim().match(FAMILY);
  if (!match?.[1]) return String(model);
  const family = match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
  return `${family} ${match[2]}${match[3] ? "." + match[3] : ""}`;
}

export function elapsedLabel(sinceMs: number | null | undefined, now = Date.now()) {
  if (sinceMs == null || !Number.isFinite(sinceMs) || sinceMs <= 0 || now < sinceMs) return "";
  return formatDuration(now - sinceMs);
}

function formatDuration(ms: number) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export function turnDurations(messages: Message[], working: boolean) {
  const out = new Map<string, string>();
  let started = null;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;
    const time = typeof msg.timestamp === "number" ? msg.timestamp : Date.parse(msg.timestamp ?? "");
    if (msg.role === "user") {
      started = time;
      continue;
    }
    if (working && i === messages.length - 1) break;
    const ms = msg.durationMs ?? (started === null ? null : time - started);
    if (typeof msg.duration === "string" && msg.duration) out.set(msg.id, msg.duration.replace(/^(?:Worked for|Took)\s+/, ""));
    else if (ms != null && Number.isFinite(ms) && ms >= 0) out.set(msg.id, ms < 1000 ? "<1s" : formatDuration(ms));
    started = null;
  }
  return out;
}
