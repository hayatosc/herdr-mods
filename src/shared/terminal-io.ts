import { field, isRecord, parseResponse, text } from "./decode.ts";

export type Recipient = ReturnType<typeof messageRecipient> & { command?: true | "edit" };
export class TurnCompletedBeforeSend extends Error {
  constructor() {
    super("The previous turn finished before delivery. Check the conversation and try again.");
  }
}

export type CheckInput = (screen: string) => boolean | Promise<boolean>;
export type TerminalCommand = (
  args: string[],
  recipient?: Recipient,
  check?: CheckInput,
) => Promise<{ code: number; stdout: string; stderr?: string }>;

export function messageRecipient(term: unknown, owner?: number, windows = false) {
  const pid = field(term, "foreground", "pid") ?? field(term, "pid");
  const name = field(term, "foreground", "name");
  const state = field(term, "status", "state");
  const kind = field(term, "status", "kind");
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) throw new Error("Cannot identify the receiving process.");
  return {
    pid,
    created_ms: field(term, "created_ms"),
    identity: field(term, "identity"),
    turn: field(term, "turn"),
    app: field(term, "status", "app"),
    ...(typeof name === "string" && name ? { name } : {}),
    ...(typeof state === "string" ? { state } : {}),
    ...(typeof kind === "string" && kind ? { kind } : {}),
    ...(owner ? { owner, windows } : {}),
  };
}

export function machineOf(address: string | null | undefined) {
  if (!address || !address.includes("/")) return null;
  return address.split("/")[0] ?? null;
}

type Turn = { state?: unknown; turn?: unknown };
export function justCompleted(previous: Turn, current: Turn) {
  return (
    previous.state === "working" &&
    typeof previous.turn === "number" &&
    current.turn === previous.turn + 1 &&
    (current.state === "idle" || current.state === "done")
  );
}

// The core's subscription can report completion before the desktop publishes that turn.
export async function waitForCompletedTurn<T extends Turn>(
  previous: Turn,
  current: () => T | null,
  pause: (ms: number) => Promise<unknown>,
) {
  if (previous.state !== "working" || typeof previous.turn !== "number") return null;
  for (const delay of [0, 50, 100, 200, 400, 800]) {
    if (delay) await pause(delay);
    const next = current();
    if (!next) return null;
    if (justCompleted(previous, next)) return next;
    if (next.turn !== previous.turn || (next.state !== "working" && next.state !== "idle" && next.state !== "done")) return null;
  }
  return null;
}

export function isShellOrEditor(name: string | null | undefined) {
  const command = name
    ?.split(/[\\/]/u)
    .pop()
    ?.replace(/^-|\.exe$/gi, "");
  return /^(?:sh|bash|dash|ash|zsh|fish|ksh|tcsh|csh|pwsh|powershell|cmd|nu|nushell|vi|vim(?:\.basic|\.tiny)?|nvim|nano|hx|helix|micro|emacs(?:client)?)$/i.test(
    command ?? "",
  );
}

function decodeScreen(stdout: string): ScreenRead {
  // Older cores can return plain terminal rows even with --json.
  const start = stdout.trimStart();
  if (start && !start.startsWith("{")) return { text: normalizeScreen(stdout), how: "" };
  const reply = parseResponse(stdout, "terminal");
  if (!isRecord(reply) || typeof reply.text !== "string") return { error: "Missing text in terminal response." };
  return { text: normalizeScreen(reply.text), how: text(reply.how) };
}

/** Both sources compare equal once trailing blanks are gone. */
export function normalizeScreen(text: string) {
  const lines = String(text ?? "")
    .split("\n")
    .map((line) => line.replace(/\s+$/u, ""));
  while (lines.length && !lines.at(-1)) lines.pop();
  return lines.join("\n");
}

// hc joins wrapped rows before trimming. Reconstruct its lines from whole rows
// with their original cell padding, even when the view's wrap flags are stale.
export function matchesGrid(padded: string, core: string) {
  const rows = padded.split("\n");
  let at = 0;
  for (const line of core.split("\n")) {
    let row = rows[at++];
    if (row == null) return false;
    while (row.length < line.length && at < rows.length) row += rows[at++];
    if (row.trimEnd() !== line) return false;
  }
  return !rows.slice(at).some((row) => row.trim());
}

type ScreenRead = { text: string; how: string; error?: never } | { error: string; text?: never; how?: never };

export async function readScreen(hc: TerminalCommand, address: string, history = 0): Promise<ScreenRead> {
  try {
    const res = await hc(["read", "--json", "--lines", String(history), address]);
    if (res.code === 0) return decodeScreen(res.stdout);
    return { error: (res.stderr || res.stdout || "hc read failed").trim() };
  } catch (e) {
    return { error: String(e instanceof Error ? e.message : e) };
  }
}

export async function sendText(hc: TerminalCommand, args: string[], recipient: Recipient, check?: CheckInput) {
  let result;
  try {
    result = await hc(args, recipient, check);
  } catch (error) {
    if (error instanceof TurnCompletedBeforeSend) throw error;
    /* The connection can fail after the terminal received the text. */
  }
  if (result?.code === 0) return result;
  let refusal;
  try {
    const value = field(JSON.parse(result?.stderr || result?.stdout || ""), "error");
    if (isRecord(value) && typeof value.kind === "string")
      refusal = { kind: value.kind, hint: text(value.hint), message: text(value.message) };
  } catch {
    /* The bridge may supply plain text. */
  }
  if (result && refusal?.kind === "cancelled")
    return { ...result, stderr: "The receiving agent changed during delivery. Check the conversation before sending again." };
  if (result && refusal?.kind === "prompt_changed")
    return { ...result, stderr: "The terminal input changed while waiting. Check the draft in Terminal before sending again." };
  if (
    result &&
    refusal &&
    ["status_mismatch", "blocked", "finished", "not_found", "machine_unknown", "invalid_params", "usage", "config"].includes(refusal?.kind)
  ) {
    return { ...result, stderr: [refusal.message, refusal.hint].filter(Boolean).join(". ") || refusal.kind };
  }
  const error = new Error("Herdr could not confirm delivery. Check the conversation before sending again.");
  Object.assign(error, { deliveryUnconfirmed: true });
  throw error;
}
