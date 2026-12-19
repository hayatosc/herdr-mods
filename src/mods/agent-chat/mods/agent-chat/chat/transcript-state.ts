import type { Block, Range, Lookup, Message, Position } from "../core/types.ts";
import { HEIGHT } from "../../../../../shared/look.ts";
import { markdownParts, TEXT_PART_SIZE as PART_SIZE } from "../../../../../shared/text-parts.ts";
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

export const MESSAGE_GAP = 18;

const SPLIT_SIZE = PART_SIZE * 3;
export type TranscriptRow = Message & { part?: { source: Message; block: number; first: boolean; last: boolean } };
const splitCache = new WeakMap<Message, { text: string | undefined; blocks: Block[]; texts: (string | null)[]; rows: TranscriptRow[] }>();

function blockSize(block: Block) {
  return block.kind === "markdown" || block.kind === "proposal" ? block.text.length : 512;
}

function lengthOf(message: Message) {
  if (message.role === "user") return message.text?.length ?? 0;
  let length = 0;
  for (const block of message.blocks ?? []) length += blockSize(block);
  return length;
}

function splitMessage(source: Message) {
  const blocks = source.blocks ?? [];
  const hit = splitCache.get(source);
  const blockText = (b: Block) => (b.kind === "markdown" ? b.text : null);
  if (
    hit &&
    hit.text === source.text &&
    hit.blocks.length === blocks.length &&
    blocks.every((b, i) => hit.blocks[i] === b && hit.texts[i] === blockText(b))
  )
    return hit.rows;

  const rows: TranscriptRow[] = [];
  const add = (block: number, fields: Pick<Message, "text" | "blocks">) => {
    const first = !rows.length;
    rows.push({
      ...source,
      id: first ? source.id : source.id + ":part:" + rows.length,
      ...fields,
      ...(!first && { attachments: 0 }),
      part: { source, block, first, last: false },
    });
  };
  if (source.role === "user") {
    for (const text of markdownParts(source.text ?? "")) add(0, { text });
  } else {
    let group: Block[] = [];
    let size = 0;
    for (const [i, block] of blocks.entries()) {
      if (block.kind === "markdown" && block.text.length > PART_SIZE) {
        for (const text of markdownParts(block.text)) add(i, { blocks: [{ kind: "markdown", text }] });
        group = [];
        size = 0;
      } else {
        if (!group.length || size + blockSize(block) > PART_SIZE) {
          group = [];
          size = 0;
          add(i, { blocks: group });
        }
        group.push(block);
        size += blockSize(block);
      }
    }
  }
  const last = rows.at(-1)?.part;
  if (last) last.last = true;
  splitCache.set(source, { text: source.text, blocks: blocks.slice(), texts: blocks.map(blockText), rows });
  return rows;
}

export function transcriptRows(messages: Message[]): TranscriptRow[] {
  return messages.flatMap((msg) => (lengthOf(msg) > SPLIT_SIZE ? splitMessage(msg) : [msg]));
}

function firstTop(zoom: number, earlier: boolean) {
  return Math.round(20 * zoom) + (earlier ? Math.round(HEIGHT.row * zoom) + Math.round(MESSAGE_GAP * zoom) : 0);
}

type Viewport = {
  zoom: number;
  layoutRevision: number;
  width: number;
  height: number;
  offset: number;
  earlier: boolean;
  follow: boolean;
  anchor: Position | null;
};

// GPUI's lazy list cannot host selection or button handlers. Keep the native scroll area and reserve offscreen rows at their measured height.
export function transcriptWindow(messages: TranscriptRow[], heights: Map<string, number>, viewport: Viewport) {
  let total = 0;
  const lengths = messages.map((message) => {
    const length = lengthOf(message);
    total += length;
    return length;
  });
  if (total < 128 * 1024 && !messages.some((msg) => msg.part)) return null;
  const { zoom, width, height, earlier, follow, anchor } = viewport;
  const gap = Math.round(MESSAGE_GAP * zoom);
  const columns = width > 0 ? Math.max(10, Math.floor(width / 10)) : 73;
  let position = firstTop(zoom, earlier);
  let offset = viewport.offset;
  const rows = messages.map((message, i) => {
    const top = position / zoom;
    const length = lengths[i] ?? 0;
    const estimate = (message.role === "user" ? 24 : 76) + 22 * Math.max(1, Math.ceil(length / columns));
    const size = heights.get(message.id) ?? Math.round(estimate * zoom);
    position += size + gap;
    if (anchor?.messageId === message.id) offset = top + offsetWithinMessage(anchor, size / zoom, viewport.layoutRevision);
    return { id: message.id, top, height: size / zoom, length };
  });
  if (follow) offset = Math.max(0, position / zoom - height);
  const hidden = new Map<string, number>();
  const visible = new Map<string, number>();
  let above = -Infinity;
  let below = Infinity;
  for (const row of rows) {
    if (row.length < 2048) continue;
    const bottom = row.top + row.height;
    if (row.id === anchor?.messageId || (bottom >= offset - height && row.top <= offset + 2 * height)) {
      visible.set(row.id, row.height);
    } else {
      if (bottom < offset - height) above = bottom;
      else below = Math.min(below, row.top);
      hidden.set(row.id, row.height);
    }
  }
  return hidden.size ? { hidden, visible, above, below } : null;
}

// GPUI rounds each gap and the history button separately, before summing window pixels.
export function locateMessage(
  messages: Pick<TranscriptRow, "id" | "part">[],
  heights: Map<string, number>,
  target: number | string | null,
  zoom = 1,
  earlier = false,
) {
  const gap = Math.round(MESSAGE_GAP * zoom);
  let top = firstTop(zoom, earlier);
  const y = typeof target === "number" ? Math.round(target * zoom) : null;
  for (const row of messages) {
    const height = heights.get(row.id);
    const missing = height === undefined || !Number.isFinite(height);
    if (row.id === target || (y !== null && (missing || top + height + gap > y || row === messages.at(-1))))
      return { id: row.id, top: top / zoom, ...(row.part && { sourceId: row.part.source.id }) };
    if (missing) return null;
    top += height + gap;
  }
  return null;
}

export function offsetWithinMessage(
  { within, height, viewport, layoutRevision }: Pick<Position, "within" | "height" | "viewport" | "layoutRevision">,
  next: number,
  currentLayout: number,
) {
  if (layoutRevision === currentLayout && within <= next) return within;
  if (!height || within <= Math.min(viewport, height / 2, next / 2)) return within;
  const end = height - within;
  if (end < within && end <= viewport) return Math.max(0, next - end);
  return (within * next) / height;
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
