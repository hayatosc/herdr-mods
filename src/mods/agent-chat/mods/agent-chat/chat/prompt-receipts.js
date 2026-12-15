const normalized = (text) => (text || "").trim().replace(/\s+/gu, " ");

export function countPrompt(messages, text) {
  const query = normalized(text);
  return messages.filter((msg) => msg.role === "user" && normalized(msg.text) === query).length;
}

export function createPromptReceipt(entry, text, id, at = Date.now()) {
  const displayed = entry?.messages ?? [];
  const receipt = { id, at, text, occurrence: countPrompt(displayed, text) + 1, sessionId: entry?.sessionId };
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

export function promptsForSession(receipts, sessionId) {
  if (!sessionId) return receipts;
  const matching = receipts.filter((receipt) => !receipt.sessionId || receipt.sessionId === sessionId);
  for (const receipt of matching) receipt.sessionId = sessionId;
  return matching;
}

function echoed(rows, receipt, source) {
  if (source === "session" && receipt.after) {
    const anchor = receipt.after;
    const index = rows.findIndex(
      (row) => row.role === "user" && row.id === anchor.id && row.timestamp === anchor.timestamp && row.text === anchor.text,
    );
    if (index >= 0) return countPrompt(rows.slice(index + 1), receipt.text) >= receipt.afterOccurrence;
  }
  return countPrompt(rows, receipt.text) >= receipt.occurrence;
}

export function withOptimisticPrompts(messages, receipts, now = Date.now(), source = "terminal") {
  const rows = (messages || []).filter((message) => !message.optimistic);
  const pending = [];
  for (const receipt of receipts || []) {
    const expires = receipt.at + 45000;
    if (now > expires || receipt.echoedIn === "session" || receipt.echoedIn === source) continue;
    // A socket/screen echo can precede the saved log. Only a structured
    // acknowledgement retires the message for both sources.
    if (echoed(rows, receipt, source)) {
      receipt.echoedIn = source;
    } else {
      pending.push({ id: receipt.id, role: "user", text: receipt.text, attachments: 0, optimistic: true, expires });
    }
  }
  return rows.concat(pending);
}
