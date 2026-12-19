import type { Entry, Message, Receipt } from "../core/types.ts";
const normalized = (text?: string) => (text || "").normalize("NFC").trim().replace(/\s+/gu, " ");

export function countPrompt(messages: Message[], text: string) {
  const query = normalized(text);
  return messages.filter((msg) => msg.role === "user" && normalized(msg.text) === query).length;
}

export function createPromptReceipt(
  entry: Pick<Entry, "messages" | "sessionMessages" | "sessionId" | "source"> | null,
  text: string,
  id: string,
  at = Date.now(),
) {
  const displayed = entry?.messages ?? [];
  const receipt: Receipt = { id, at, text, occurrence: countPrompt(displayed, text) + 1, sessionId: entry?.sessionId };
  if (entry?.source === "session") {
    // Loading an earlier page can add old copies of "continue"; paging
    // forward can remove them. Only rows after the pre-send user belong here.
    receipt.after = entry.sessionMessages.findLast((message) => message.role === "user");
    receipt.afterOccurrence =
      countPrompt(
        displayed.filter((message) => message.optimistic),
        text,
      ) + 1;
  }
  return receipt;
}

export function promptsForSession(receipts: Receipt[], sessionId: string | null) {
  if (!sessionId) return receipts;
  const matching = receipts.filter((receipt) => !receipt.sessionId || receipt.sessionId === sessionId);
  for (const receipt of matching) receipt.sessionId = sessionId;
  return matching;
}

function sameAnchor(row: Message, anchor: Message | undefined) {
  return row.role === "user" && row.id === anchor?.id && row.timestamp === anchor.timestamp && row.text === anchor.text;
}

// Copilot persists several queued submissions as one user.message separated by blank lines.
function acknowledgeQueue(rows: Message[], receipts: Receipt[], now: number) {
  let previous: Message | undefined;
  for (const row of rows) {
    if (row.role !== "user") continue;
    const anchor = previous;
    previous = row;
    if (!anchor || !row.queued || !row.text?.includes("\n\n")) continue;
    const content = row.text.normalize("NFC").trim();
    const group: Receipt[] = [];
    let combined = "";
    for (const r of receipts) {
      if (r.echoedIn === "session" || now > r.at + 45000 || !sameAnchor(anchor, r.after)) continue;
      combined += (group.length ? "\n\n" : "") + r.text.replace(/\r\n?/gu, "\n").normalize("NFC").trim();
      if (!content.startsWith(combined)) break;
      group.push(r);
      if (content === combined) {
        if (group.length > 1) for (const part of group) part.echoedIn = "session";
        break;
      }
    }
  }
}

function echoed(rows: Message[], receipt: Receipt, source: string, turn?: number | null) {
  // The oldest copy can scroll off the grid as an identical prompt arrives, leaving the count unchanged.
  if (
    source === "terminal" &&
    turn != null &&
    receipt.terminalTurn != null &&
    turn > receipt.terminalTurn &&
    normalized(rows.findLast((row) => row.role === "user")?.text) === normalized(receipt.text)
  )
    return true;
  if (source === "session" && receipt.after) {
    const anchor = receipt.after;
    const index = rows.findIndex((row) => sameAnchor(row, anchor));
    if (index >= 0) return countPrompt(rows.slice(index + 1), receipt.text) >= (receipt.afterOccurrence ?? receipt.occurrence);
  }
  return countPrompt(rows, receipt.text) >= receipt.occurrence;
}

function commandMatches(text: string, command: string) {
  let tail = text.trim();
  for (const row of command.split("\n")) {
    const line = row.trim();
    if (!tail.startsWith(line)) return false;
    tail = tail.slice(line.length).trimStart();
  }
  return !tail;
}

export function retireReturnedCommand(receipts: Receipt[], value: string) {
  if (value === "!") return;
  const index = receipts.findLastIndex(
    (r) => r.echoedIn !== "session" && r.text.startsWith("!") && commandMatches(r.text.slice(1), value.slice(1)),
  );
  if (index >= 0) receipts.splice(index, 1);
}

export function withOptimisticPrompts(
  messages: Message[],
  receipts: Receipt[],
  now = Date.now(),
  source = "terminal",
  shell?: string | null,
  turn?: number | null,
) {
  const rows = (messages || []).filter((message) => !message.optimistic);
  if (source === "session" && receipts.length > 1) acknowledgeQueue(rows, receipts, now);
  const running = shell && receipts.findLast((r) => r.text.startsWith("!") && commandMatches(r.text.replace(/^!!?/u, ""), shell));
  const pending: Message[] = [];
  for (const receipt of receipts || []) {
    const expires = receipt.at + 45000;
    if ((now > expires && receipt !== running) || receipt.echoedIn === "session" || receipt.echoedIn === source) continue;
    // A socket/screen echo can precede the saved log. Only a structured
    // acknowledgement retires the message for both sources.
    if (echoed(rows, receipt, source, turn)) {
      receipt.echoedIn = source;
    } else {
      pending.push({ id: receipt.id, role: "user", text: receipt.text, attachments: 0, optimistic: true, expires });
    }
  }
  return rows.concat(pending);
}
