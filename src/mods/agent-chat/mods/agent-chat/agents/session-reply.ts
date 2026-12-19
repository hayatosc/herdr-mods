import { isRecord, parseResponse, type Fields } from "../../../../../shared/decode.ts";

type Reply = { code: number; stdout: string; stderr: string };
type Continue = (request: { readReply: string; offset?: number }) => Promise<Reply>;

function output(reply: Reply) {
  if (reply.code !== 0) throw new Error((reply.stderr || reply.stdout || "python exited " + reply.code).trim());
  return reply.stdout;
}

export async function readSessionReply(initial: Reply, run: Continue): Promise<unknown> {
  let page = output(initial);
  if (!page.startsWith("\x1e")) return parseResponse(page, "history");
  const parts: string[] = [];
  let metadata: Fields | null = null;
  let records = false;
  const messages: unknown[] = [];
  let token: string | undefined;
  let cursor = 0;
  try {
    for (;;) {
      // Python seeks in UTF-8 bytes. String.length measures UTF-16 code units.
      const header = /^\x1e(reply-[\w-]+\.part) (\d+) (\d+)\n/.exec(page);
      if (!header?.[1] || (token && token !== header[1])) throw new Error("Invalid history response.");
      token = header[1];
      const chunk = page.slice(header[0].length);
      const next = Number(header[2]);
      if (!chunk || chunk.length !== Number(header[3]) || !Number.isSafeInteger(next) || (next && next <= cursor))
        throw new Error("Incomplete history response.");
      if (!next) token = undefined;
      // Paged conversations carry a count followed by one JSON line per message.
      // A transport boundary may fall inside any one of these lines.
      if (!cursor) records = chunk.startsWith("\x1e");
      let start = records && !cursor ? 1 : 0;
      if (records) {
        for (let end = chunk.indexOf("\n", start); end >= 0; end = chunk.indexOf("\n", start)) {
          parts.push(chunk.slice(start, end));
          const record = parseResponse(parts.join(""), "history");
          parts.length = 0;
          start = end + 1;
          if (metadata) messages.push(record);
          else {
            if (!isRecord(record) || !Number.isSafeInteger(record.messages)) throw new Error("Invalid history response.");
            metadata = record;
          }
        }
      }
      if (start < chunk.length) parts.push(chunk.slice(start));
      if (!next) {
        if (!records) return parseResponse(parts.join(""), "history");
        if (parts.length || !metadata || metadata.messages !== messages.length) throw new Error("Incomplete history response.");
        return { ...metadata, messages };
      }
      cursor = next;
      page = output(await run({ readReply: header[1], offset: cursor }));
    }
  } finally {
    if (token) await run({ readReply: token });
  }
}
