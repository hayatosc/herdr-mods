// A missing session file and an idle, empty terminal are distinct states.
// In particular, a PTY may contain only the tail of an ongoing response.
export function terminalView(messages, status, sessionLookup, receipts, turn) {
  const unpaired = sessionLookup?.noSession && !messages.some((row) => row.role === "user") && !receipts.length;
  if (!unpaired) return { messages, pendingHistory: false };
  return { messages: [], pendingHistory: turn > 0 || status === "working" || status === "blocked" || status === "done" };
}

export function recentOutput(text) {
  const tail = (text || "").trimEnd().split("\n").slice(-20);
  return tail
    .map((line) => {
      if (line.length <= 420) return line;
      return line.slice(0, 419).replace(/[\uD800-\uDBFF]$/u, "") + "…";
    })
    .join("\n")
    .trim();
}

export function visibleMessageAt(messages, heights, offset, zoom = 1, inset = 20) {
  let top = inset;
  for (const row of messages) {
    const height = heights.get(row.id);
    if (!Number.isFinite(height) || top + height / zoom + 18 > offset) return row.id;
    top += height / zoom + 18;
  }
  return messages.at(-1)?.id ?? null;
}

export function messageTop(messages, heights, id, zoom, inset) {
  let top = inset;
  for (const row of messages) {
    if (row.id === id) return top;
    const height = heights.get(row.id);
    if (!Number.isFinite(height)) return null;
    top += height / zoom + 18;
  }
  return null;
}

// The native Markdown widget folds soft breaks. User prompts preserve typed
// newlines, while code blocks, tables and the source offsets used by find stay intact.
export function userMarkdown(text, range = null) {
  if (!text.includes("\n")) return { text, range };
  const lines = text.split("\n");
  const breaks = [];
  let fence = null,
    sourceEnd = 0,
    startShift = 0,
    endShift = 0;
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i];
    sourceEnd += line.length;
    const body = line.replace(/^(?: {0,3}> ?)+/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(body);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
    } else if (!fence && line.trim() && lines[i + 1].trim() && !/^(?: {4}|\t)|(?: {2}|\\|\|)\s*$/.test(body)) {
      breaks.push(sourceEnd + 2 * breaks.length);
      lines[i] += "  ";
      if (range?.start > sourceEnd) startShift += 2;
      if (range?.end > sourceEnd) endShift += 2;
    }
    sourceEnd++;
  }
  function sourceOffset(offset) {
    let shift = 0;
    for (const added of breaks) {
      if (added >= offset) break;
      shift += Math.min(2, offset - added);
    }
    return offset - shift;
  }
  return {
    text: lines.join("\n"),
    range: range && { start: range.start + startShift, end: range.end + endShift },
    selectedText: ({ start, end }) => text.slice(sourceOffset(start), sourceOffset(end)),
  };
}
