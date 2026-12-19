import type { Range, Lookup } from "../core/types.ts";
// A missing session file and an idle, empty terminal are distinct states.
// In particular, a PTY may contain only the tail of an ongoing response.
export function terminalView<T extends { role: string }>(
  messages: T[],
  status: string | null,
  sessionLookup: (Pick<Lookup, "noSession"> & { ok?: boolean; error?: string }) | null,
  receipts: unknown[],
  turn: number,
) {
  const unpaired = sessionLookup?.noSession && !messages.some((row) => row.role === "user") && !receipts.length;
  if (!unpaired) return { messages, pendingHistory: false };
  return { messages: [], pendingHistory: turn > 0 || status === "working" || status === "blocked" || status === "done" };
}

export function recentOutput(text: string | null) {
  const tail = (text || "").trimEnd().split("\n").slice(-20);
  return tail
    .map((line) => {
      if (line.length <= 420) return line;
      return line.slice(0, 419).replace(/[\uD800-\uDBFF]$/u, "") + "…";
    })
    .join("\n")
    .trim();
}

export function visibleMessageAt(messages: { id: string }[], heights: Map<string, number>, offset: number, zoom = 1, inset = 20) {
  let top = inset;
  for (const row of messages) {
    const height = heights.get(row.id);
    if (height === undefined || !Number.isFinite(height) || top + height / zoom + 18 > offset) return row.id;
    top += height / zoom + 18;
  }
  return messages.at(-1)?.id ?? null;
}

export function messageTop(messages: { id: string }[], heights: Map<string, number>, id: string | null, zoom: number, inset: number) {
  let top = inset;
  for (const row of messages) {
    if (row.id === id) return top;
    const height = heights.get(row.id);
    if (height === undefined || !Number.isFinite(height)) return null;
    top += height / zoom + 18;
  }
  return null;
}

const lineEnding = /\r\n|[\r\n\u0085\u2028\u2029]/u;

class MarkdownBlocks {
  containers: ("quote" | number)[] = [];
  fence = "";
  paragraph = false;

  codeLine(line: string) {
    let extra = 0;
    let body = line.replace(/\t/gu, (_, offset: number) => {
      const width = 4 - ((offset + extra) % 4);
      extra += width - 1;
      return " ".repeat(width);
    });

    // A list continues at its content column. Quotes require a marker on each code line.
    let depth = 0;
    for (const container of this.containers) {
      if (container === "quote") {
        const quote = /^ {0,3}> ?/u.exec(body);
        if (!quote) break;
        body = body.slice(quote[0].length);
      } else {
        if (!body.startsWith(" ".repeat(container)) && /[^ ]/u.test(body)) break;
        body = body.slice(container);
      }
      depth++;
    }
    if (depth !== this.containers.length) {
      this.containers.length = depth;
      this.fence = "";
      this.paragraph = false;
    }
    if (this.fence) {
      if (/^ {0,3}(`{3,}|~{3,}) *$/u.exec(body)?.[1]?.startsWith(this.fence)) this.fence = "";
      return true;
    }
    for (;;) {
      const prefix = /^ {0,3}(?:> ?|(?:[-+*]|\d{1,9}[.)])(?: {1,4}(?! )| ))/u.exec(body)?.[0];
      if (!prefix) break;
      this.containers.push(prefix.includes(">") ? "quote" : prefix.length);
      body = body.slice(prefix.length);
      this.paragraph = false;
    }
    const [, mark, info] = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(body) ?? [];
    if (mark && (mark[0] === "~" || !info?.includes("`"))) {
      this.fence = mark;
      this.paragraph = false;
      return true;
    }
    if (!this.paragraph && body.startsWith("    ")) return true;
    this.paragraph = /[^ ]/u.test(body) && !/^ {0,3}#{1,6}(?: |$)/u.test(body);
    return false;
  }
}

export function insideCode(prefix: string) {
  if (!/`|~~~| {4}|\t/u.test(prefix)) return false;
  const lines = (prefix.replace(/^\ufeff/u, "") + "@").split(lineEnding);
  const blocks = new MarkdownBlocks();
  let code = false;
  for (const line of lines) code = blocks.codeLine(line);
  if (code) return true;
  let inline = "";
  for (const mark of lines.at(-1)?.match(/\\.|`+/gu) ?? []) {
    if (mark.startsWith("`")) inline = inline === mark ? "" : inline || mark;
  }
  return Boolean(inline);
}

// The native Markdown widget folds soft breaks. User prompts preserve typed
// newlines, while code blocks, tables and the source offsets used by find stay intact.
export function userMarkdown(text: string, range: Range | null = null) {
  if (!lineEnding.test(text) && !text.startsWith("\ufeff")) return { text, range };
  return lineBreaks(text, range, true);
}

export function assistantMarkdown(text: string) {
  // Only explicit Unicode separators need the Markdown block context. A regex over every row can exhaust Herdr's render budget.
  if (text.includes("\u0085") || text.includes("\u2028") || text.includes("\u2029")) return lineBreaks(text, null, false).text;
  if (text.startsWith("\ufeff")) text = text.slice(1);
  return text.includes("\r") ? text.replaceAll("\r\n", "\n").replaceAll("\r", "\n") : text;
}

function lineBreaks(text: string, range: Range | null, user: boolean) {
  let sourceEnd = text.startsWith("\ufeff") ? 1 : 0;
  const lines = text.slice(sourceEnd).split(lineEnding);
  const blocks = new MarkdownBlocks();
  let startShift = range?.start ? -sourceEnd : 0;
  let endShift = range?.end ? -sourceEnd : 0;
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i] ?? "";
    sourceEnd += line.length;
    const code = blocks.codeLine(line);
    const crlf = text.startsWith("\r\n", sourceEnd);
    let shift = crlf ? -1 : 0;
    if (
      (user || (text[sourceEnd] !== "\n" && text[sourceEnd] !== "\r")) &&
      !code &&
      line.trim() &&
      lines[i + 1]?.trim() &&
      !/(?: {2}|\\|\|)\s*$/.test(line)
    ) {
      lines[i] += "  ";
      shift += 2;
    }
    if (range && range.start > sourceEnd) startShift += shift;
    if (range && range.end > sourceEnd) endShift += shift;
    sourceEnd += crlf ? 2 : 1;
  }
  return {
    text: lines.join("\n"),
    range: range && { start: range.start + startShift, end: range.end + endShift },
  };
}
