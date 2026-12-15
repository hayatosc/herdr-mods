import type { Message } from "../core/types.ts";
const FAMILY = /^(?:claude-)?(opus|sonnet|haiku|fable)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/i;

/** A readable model name: `claude-opus-5-5` becomes `Opus 5.5`; unknown ids stay as given. */
export function modelLabel(model: string | null | undefined) {
  if (!model) return "";
  const match = String(model).trim().match(FAMILY);
  if (!match?.[1]) return String(model);
  const family = match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
  return `${family} ${match[2]}${match[3] ? "." + match[3] : ""}`;
}

/** Compact elapsed time for a running status: 45s, 3m 05s, 1h 12m. */
export function elapsedLabel(sinceMs: number | null | undefined, now = Date.now()) {
  if (sinceMs == null || !Number.isFinite(sinceMs) || sinceMs <= 0 || now < sinceMs) return "";
  const s = Math.floor((now - sinceMs) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/**
 * How long each finished assistant turn worked, keyed by message id: from the
 * prompt that started it to its last recorded event. The newest turn is left
 * out while the agent still works on it.
 */
export function turnDurations(messages: Message[], working: boolean) {
  const out = new Map<string, string>();
  let started = null;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;
    if (msg.role === "user") {
      started = Date.parse(msg.timestamp ?? "");
      continue;
    }
    if (working && i === messages.length - 1) break;
    const ended = Date.parse(msg.timestamp ?? "");
    if (msg.duration) out.set(msg.id, msg.duration);
    else if (started !== null && Number.isFinite(started) && Number.isFinite(ended) && ended >= started)
      out.set(msg.id, elapsedLabel(started, ended + 1) || "<1s");
    started = null;
  }
  return out;
}
