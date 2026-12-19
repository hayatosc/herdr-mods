import { required } from "./required.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { ActivityReader, ACTIVITY_PAGE_SIZE } from "../mods/agent-chat/chat/activity-reader.ts";
import {
  assistantMarkdown,
  locateMessage,
  offsetWithinMessage,
  recentOutput,
  terminalView,
  transcriptRows,
  transcriptWindow,
  userMarkdown,
} from "../mods/agent-chat/chat/transcript-state.ts";
import {
  assistantCopyText,
  cachedAssistantMarkdown,
  cachedUserMarkdown,
  liveQuestion,
  prepareMarkdown,
  summarizeActivities,
} from "../mods/agent-chat/chat/chat-helpers.ts";

await test("native question pages replace their own pending transcript card until the answer is recorded", () => {
  const block = {
    kind: "questions" as const,
    pending: true,
    async: false,
    questions: [
      {
        id: "one",
        text: "Which colour?",
        options: [
          { label: "Blue", description: "Calm" },
          { label: "Red", description: "Bold" },
        ],
      },
      { id: "two", text: "見出しは何にしますか？", options: [] },
    ],
  };
  for (const prompt of [
    { approvalKind: "codex-question", approvalLines: ["Question 1/2", "Which", "colour?", "1. Blue"] },
    { approvalKind: "pi-answer", approvalLines: ["見出しは何に", "しますか？"] },
    { approvalKind: "pi-submit", approvalLines: ["Ready to submit", "Colour: Blue"] },
    {
      approvalKind: "opencode-question",
      approvalLines: [
        "Questions",
        "",
        "Colour  Heading  Submit",
        "",
        "Colour: Blue",
        "Heading: Home",
        "",
        "⇆ tab  enter submit  esc dismiss",
      ],
    },
  ]) {
    assert.ok(liveQuestion(block, prompt));
    assert.equal(liveQuestion({ ...block, pending: false }, prompt), false);
    assert.equal(liveQuestion({ ...block, async: true }, prompt), false);
  }
  assert.equal(liveQuestion(block, { approvalKind: "codex-question", approvalLines: ["Another question?"] }), false);
  assert.equal(liveQuestion(block, { approvalKind: "claude-permission", approvalLines: ["Which colour?"] }), false);
  const message = { id: "a", role: "assistant", blocks: [block] };
  assert.equal(assistantCopyText(message), "Which colour?\n- Blue\n- Red\n\n見出しは何にしますか？");
});

await test("short activity summaries in a long turn only build interactive controls near the viewport", () => {
  const overview = { ref: "test", length: 79, counts: { read: 78, search: 1 }, failed: 1, rejected: 2 };
  assert.equal(summarizeActivities([], overview), "78 reads · 1 search · 1 failed · 2 rejected");
  const group = { kind: "activities" as const, items: [], overview };
  const source = { id: "m", role: "assistant", blocks: Array.from({ length: 1900 }, () => group) };
  const rows = transcriptRows([source]);
  assert.ok(rows.length > 2);
  assert.equal(rows.flatMap((m) => m.blocks).length, source.blocks.length);
  const window = transcriptWindow(rows, new Map(), {
    width: 740,
    height: 600,
    zoom: 1,
    layoutRevision: 1,
    earlier: false,
    follow: true,
    offset: 0,
    anchor: null,
  });
  assert.ok(window);
  assert.ok(window.hidden.size > rows.length / 2);
  assert.ok(window.hidden.has(source.id));
  assert.ok(!window.hidden.has(required(rows.at(-1)).id));
  assert.ok(rows.every((m) => m.part?.source === source));
});

await test("one continuously scrolling activity list reclaims distant data while keeping measured heights and absolute item indices", () => {
  const group = {
    kind: "activities" as const,
    items: [],
    overview: { ref: "ref", length: 16614, counts: { read: 16614 }, failed: 0, rejected: 0 },
  };
  const reader = new ActivityReader("s", "a", 3, group, 5);
  const size = ACTIVITY_PAGE_SIZE;
  const page = (offset: number) => ({
    offset,
    size,
    ref: "ref",
    length: reader.length,
    items: Array.from({ length: Math.min(size, reader.length - offset) }, (_, i) => ({ kind: "tool", title: "step " + (offset + i) })),
  });
  const start = reader.window(0, 810);
  assert.equal(start.before, 0);
  assert.deepEqual(
    start.chunks.map((c) => c.offset),
    [0, size],
  );
  for (const chunk of start.chunks) reader.accept(chunk.offset, page(chunk.offset));
  assert.equal(reader.item(45)?.title, "step 45");
  assert.equal(reader.item(size)?.title, "step " + size);
  reader.heights.set(0, 5400);
  const detail = reader.window(4900, 810);
  assert.equal(detail.chunks[0]?.offset, 0);
  assert.equal(detail.chunks[0]?.size, 5400);
  const total = 5400 + (reader.length - size) * 22;
  for (let offset = 0; offset < total - 800; offset += 607) {
    const { before, after, chunks } = reader.window(offset, 800);
    assert.ok(before <= offset && total - after >= offset + 800);
    assert.equal(before + after + chunks.reduce((sum, c) => sum + c.size, 0), total);
    for (const chunk of chunks) if (!reader.pages.has(chunk.offset)) reader.accept(chunk.offset, page(chunk.offset));
    assert.ok(reader.pages.size <= 3);
  }
  assert.equal(reader.item(reader.length - 1)?.title, "step 16613");
  assert.equal(reader.item(0), undefined);
  reader.accept(0, page(0));
  assert.equal(reader.item(0), undefined);
  assert.equal(reader.window(0, 800).after, total - 5400);
  reader.accept(0, { ...page(0), ref: "wrong" });
  assert.ok(reader.failed.has(0));
  assert.equal(reader.item(0), undefined);
  assert.equal(reader.refresh(group), reader);
  const last = Math.floor(reader.length / size) * size;
  reader.heights.set(last, 1300);
  reader.pending.add(last);
  const changed = reader.refresh({ ...group, overview: { ...group.overview, ref: "new result", length: reader.length + 3 } });
  assert.equal(changed.heights.get(0), 5400);
  assert.equal(changed.heights.get(last), 1366);
  assert.equal(changed.failed.size, 0);
  assert.equal(changed.pending.size, 0);
  assert.equal(changed.pages.size, 0);
  reader.release();
  assert.equal(reader.pages.size, 0);
  assert.equal(reader.visible.size, 0);
  assert.equal(reader.heights.get(0), 5400);
});

await test("a collapsed activity group names the interruption or provider error without exposing its details", () => {
  const interrupted = { kind: "notice", title: "Turn interrupted" };
  const failure = { kind: "notice", title: "Provider error", detail: "private details", result: { status: "failed" } };
  assert.equal(summarizeActivities([interrupted]), "Turn interrupted");
  assert.equal(summarizeActivities([{ kind: "tool", title: "Read" }, failure]), "Provider error · 1 action");
  assert.equal(summarizeActivities([failure, interrupted]), "Provider error · 1 more notice");
  assert.equal(
    summarizeActivities([
      { kind: "tool", title: "Patch", category: "edit", result: { status: "rejected" } },
      { kind: "tool", title: "Patch", category: "edit", result: { status: "failed" } },
    ]),
    "2 edits · 1 failed · 1 rejected",
  );
});

await test("a multiline user prompt keeps visible line breaks, code indentation and UTF-16 search offsets", () => {
  const text = ["文字😀", "second line", "", "> ~~~sh", "> echo hi", "> ~~~", "", "needle"].join("\n");
  const start = text.indexOf("needle");
  const result = userMarkdown(text, { start, end: start + 6 });
  assert.equal(result.text, text.replace("文字😀\n", "文字😀  \n"));
  assert.equal(result.text.slice(required(result.range).start, required(result.range).end), "needle");
});

await test("list fences keep literal code and end before the next paragraph's search match", () => {
  const code = "- ```js\n  @decorator\n  class X {}\n  ```";
  const text = code + "\n\n次の段落\n確認🌿";
  const result = userMarkdown(text, { start: text.indexOf("確認"), end: text.length });
  assert.equal(result.text, code + "\n\n次の段落  \n確認🌿");
  assert.equal(result.text.slice(required(result.range).start, required(result.range).end), "確認🌿");
});

await test("long assistant replies keep soft breaks and every character across LF, CRLF and CR", () => {
  const line = "日本語の長文🌅 qa/agent-chat_38";
  const block = (line + "\n").repeat(2470);
  const source = block + "\n~~~text\n  " + line + "\n~~~\n\n終";
  for (const separator of ["\n", "\r\n", "\r"]) {
    const raw = source.replaceAll("\n", separator);
    assert.ok(assistantMarkdown(raw) === source);
    assert.ok(assistantMarkdown("\ufeff" + raw) === source);
  }
  assert.ok(assistantMarkdown(block + "明示\u2028最終行") === block + "明示  \n最終行");
});

await test("preparing large pages yields between rows while preserving source for copy and refreshing streamed text", async () => {
  const first = { id: "first", role: "user", text: "最初\n次" };
  const rows = Array.from({ length: 12 }, (_, i) => {
    const block = { kind: "markdown" as const, text: "テスト🌸".repeat(21000) + "\r\n" + i };
    return { id: String(i), role: "assistant", blocks: [block] };
  });
  let pauses = 0;
  await prepareMarkdown([first, ...rows], async () => pauses++);
  assert.ok(pauses > 1 && pauses < rows.length);
  assert.equal(cachedUserMarkdown(first).text, "最初  \n次");
  for (const row of rows) {
    const block = required(row.blocks[0]);
    assert.ok(cachedAssistantMarkdown(block) === block.text.replace("\r\n", "\n"));
    assert.ok(assistantCopyText(row) === block.text);
    block.text = "続き\u2028終";
    assert.equal(cachedAssistantMarkdown(block), "続き  \n終");
    assert.ok(assistantCopyText(row) === block.text);
  }
});

await test("explicit Unicode separators remain visible in saved messages and preserve Markdown code", () => {
  const text = "回答\u2028次の行\u2029最終行\u0085終\nsoft\n~~~js\nlet a\u2028let b\n~~~";
  const start = text.indexOf("最終行");
  const result = userMarkdown(text, { start, end: start + 3 });
  assert.equal(result.text.slice(required(result.range).start, required(result.range).end), "最終行");
  assert.ok(result.text.startsWith("回答  \n次の行  \n最終行  \n終  \nsoft"));
  assert.equal(assistantMarkdown(text), "回答  \n次の行  \n最終行  \n終\nsoft\n~~~js\nlet a\nlet b\n~~~");
});

await test("pasted Markdown normalizes mixed CRLF and CR without shifting the search highlight into code", () => {
  const text = "\ufeff```js\r\n> ```\r\n@test\r\n```\r\n説明😀\r次の行\r\nend";
  const start = text.indexOf("次の行");
  const result = userMarkdown(text, { start, end: start + 3 });
  assert.equal(result.text, "```js\n> ```\n@test\n```\n説明😀  \n次の行  \nend");
  assert.equal(result.text.slice(required(result.range).start, required(result.range).end), "次の行");
  assert.equal(assistantMarkdown(text), "```js\n> ```\n@test\n```\n説明😀\n次の行\nend");
});

const tail = [{ id: "reply", role: "assistant", text: "A partial response" }];
const user = { id: "request", role: "user", text: "Question" };
const noSession = { ok: false, noSession: true };

await test("a running turn without a matching log waits for history instead of publishing a partial reply", () => {
  for (const [status, turn] of [
    ["working", 0],
    ["blocked", 0],
    ["done", 0],
    ["idle", 2],
  ] satisfies [string, number][]) {
    assert.deepEqual(terminalView(tail, status, noSession, [], turn), {
      messages: [],
      pendingHistory: true,
    });
  }
  assert.deepEqual(terminalView([], "working", noSession, [], 1), { messages: [], pendingHistory: true });
  assert.deepEqual(terminalView(tail, "idle", noSession, [], 0), { messages: [], pendingHistory: false });
});

await test("a paired request or local send receipt lets a terminal response appear while waiting for a log", () => {
  const paired = [user, ...tail];
  assert.deepEqual(terminalView(paired, "working", noSession, [], 1), {
    messages: paired,
    pendingHistory: false,
  });
  assert.deepEqual(terminalView(tail, "working", noSession, [{ text: "Question" }], 1), {
    messages: tail,
    pendingHistory: false,
  });
  for (const lookup of [null, { ok: false, error: "remote unavailable" }]) {
    assert.deepEqual(terminalView(tail, "working", lookup, [], 1), { messages: tail, pendingHistory: false });
  }
});

await test("a zoomed viewport anchors the visible message across a history prepend", () => {
  const rows = ["a", "b", "c"].map((id) => ({ id }));
  const heights = new Map([
    ["a", 80],
    ["b", 180],
    ["c", 200],
    ["older", 340],
  ]);
  assert.equal(locateMessage(rows, heights, 77, 2)?.id, "a");
  assert.deepEqual(locateMessage(rows, heights, 78, 2), { id: "b", top: 78 });
  assert.equal(locateMessage([{ id: "older" }, ...rows], heights, 78 + 340 / 2 + 18, 2)?.id, "b");
  assert.equal(locateMessage(rows, heights, 187, 2)?.id, "c");
  assert.equal(locateMessage(rows, heights, 10000, 2)?.id, "c");
});

await test("long rows reserve their measured height in logical pixels while distant, then become interactive near the viewport", () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    id: String(i),
    role: "assistant",
    blocks: [{ kind: "markdown" as const, text: "長文🌸".repeat(1200) }],
  }));
  const heights = new Map(rows.map(({ id }) => [id, 1250]));
  const viewport = { layoutRevision: 1, width: 660, height: 480, zoom: 1.25, earlier: true, follow: false, offset: 0, anchor: null };
  assert.equal(transcriptWindow(rows.slice(0, 3), heights, viewport), null);
  const first = required(transcriptWindow(rows, heights, viewport));
  assert.equal(first.hidden.has("0"), false);
  assert.equal(first.hidden.get("1"), 1000);
  assert.equal(first.below, locateMessage(rows, heights, "1", 1.25, true)?.top);
  const middle = required(locateMessage(rows, heights, "19", 1.25, true));
  const visible = required(transcriptWindow(rows, heights, { ...viewport, offset: middle.top + 100 }));
  assert.equal(visible.hidden.has("18"), false);
  assert.equal(visible.hidden.has("19"), false);
  assert.equal(visible.hidden.has("20"), false);
  assert.equal(visible.hidden.get("21"), 1000);
  assert.equal(visible.above, required(locateMessage(rows, heights, "17", 1.25, true)).top + 1000);
  const anchor = { layoutRevision: 1, messageId: "19", sessionId: "demo", within: 100, height: 1000, viewport: viewport.height };
  assert.deepEqual(transcriptWindow(rows, heights, { ...viewport, anchor }), visible);
  const latest = required(transcriptWindow(rows, heights, { ...viewport, follow: true }));
  assert.equal(latest.hidden.get("0"), 1000);
  assert.equal(latest.hidden.has("39"), false);
});

await test("a single large turn only mounts nearby text and keeps the original copy, activity and scroll targets", () => {
  const text = "日本語𝄞👩‍💻が🪷".repeat(32000) + "FINAL";
  const middle = { kind: "markdown" as const, text };
  const last = { kind: "activities" as const, items: [{ kind: "tool", title: "Read" }] };
  const source = { role: "assistant", id: "a", blocks: [{ kind: "markdown" as const, text: "Hello" }, middle, last] };
  const rows = transcriptRows([source]);
  assert.ok(rows.length > 10);
  assert.equal(rows[0]?.id, source.id);
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length);
  const end = required(rows.at(-1));
  assert.ok(end.part?.last);
  assert.equal(end.part.source, source);
  assert.equal(assistantCopyText(end.part.source), "Hello\n\n" + text);
  let assembled = "";
  for (const row of rows) {
    const part = required(row.part);
    for (const [index, block] of (row.blocks ?? []).entries()) {
      if (block.kind === "activities") {
        assert.equal(source.blocks[part.block + index], last);
        continue;
      }
      assert.ok(block.kind === "markdown" && block.text.length <= 16384);
      assert.ok(!/^[\uDC00-\uDFFF\u200D\p{M}]|[\uD800-\uDBFF\u200D]$/u.test(block.text));
      if (part.block + index === 1) assembled += block.text;
    }
  }
  assert.ok(assembled === text);
  const viewport = { layoutRevision: 1, width: 670, height: 650, zoom: 1, offset: 0, earlier: false, anchor: null, follow: true };
  const page = required(transcriptWindow(rows, new Map(), viewport));
  assert.ok(page.hidden.size > rows.length / 2);
  assert.equal(page.hidden.has(end.id), false);
  const heights = new Map(rows.map(({ id }) => [id, 1350]));
  const row = required(locateMessage(rows, heights, end.id));
  assert.equal(row.sourceId, source.id);
  assert.equal(locateMessage(rows, heights, row.top + 120)?.id, end.id);
  assert.equal(transcriptRows([source]).at(-1), end);
  middle.text = "shorter";
  assert.deepEqual(transcriptRows([source]), [source]);
  assert.ok(assistantCopyText(source) === "Hello\n\nshorter");
});

await test("an assistant fallback with only plain terminal text keeps its row and scroll target", () => {
  const source = { id: "tail", role: "assistant", text: "端末".repeat(20000) };
  assert.ok(transcriptRows([source])[0] === source);
});

await test("user attachments stay on the first fragment and code stays fenced across display rows", () => {
  const code = "  const value = '🌿';\r\n".repeat(3900);
  const text = "Intro\n\n~~~ts\n" + code + "~~~\n\nAfter";
  const source = { role: "user", id: "u", attachments: 2, text };
  const rows = transcriptRows([source]);
  assert.ok(rows.length > 3);
  assert.equal(rows[0]?.attachments, 2);
  assert.ok(rows.slice(1).every((row) => !row.attachments));
  assert.equal(rows.at(-1)?.part?.source.text, text);
  assert.ok(rows[1]?.text?.startsWith("~~~ts\n"));
  assert.ok(!cachedUserMarkdown(required(rows[1])).text.includes(";  \n"));
  assert.ok(rows.map((row, i) => (i ? row.text?.replace(/^~~~ts\n/, "") : row.text)).join("") === text);
  assert.ok(rows.at(-1)?.text?.endsWith("After"));
  assert.equal(transcriptRows([{ role: "user", id: "short", text: "short" }]).length, 1);
});

await test("continuation fences truncate language hints on complete code points", () => {
  const info = "a".repeat(79);
  const text = "~~~" + info + "🌸\n" + "code\n".repeat(8000) + "~~~";
  const rows = transcriptRows([{ role: "user", id: "u", text }]);
  assert.ok(rows.length > 1);
  assert.ok(rows.slice(1).every((row) => row.text?.startsWith("~~~" + info + "\n")));
  assert.equal(rows.at(-1)?.part?.source.text, text);
});

await test("a pending jump to a large user prompt keeps its text mounted before any measurements exist", () => {
  const rows = Array.from({ length: 6 }, (_, i) => ({ id: String(i), role: "user", text: "文".repeat(30000) }));
  rows.push({ id: "short", role: "user", text: "latest" });
  const anchor = { layoutRevision: 1, sessionId: "demo", messageId: "3", within: 450, height: 2400, viewport: 500 };
  const page = required(
    transcriptWindow(rows, new Map(), {
      layoutRevision: 1,
      width: 700,
      height: 500,
      zoom: 1,
      earlier: false,
      follow: false,
      offset: 0,
      anchor,
    }),
  );
  assert.ok(required(page.hidden.get("0")) > 500);
  assert.equal(page.hidden.has("3"), false);
  assert.equal(page.hidden.has("short"), false);
});

await test("long transcripts round each message gap in window pixels at fractional zoom", () => {
  const rows = Array.from({ length: 180 }, (_, i) => ({ id: String(i) }));
  const heights = new Map(rows.map(({ id }) => [id, 83]));
  for (const [zoom, gap] of [
    [1.2, 22],
    [1.1, 20],
    [0.9, 16],
  ] as const) {
    const position = Math.round(20 * zoom) + 168 * (83 + gap);
    const top = locateMessage(rows, heights, "168", zoom)?.top;
    assert.ok(top != null && Math.abs(top * zoom - position) < 0.01);
    assert.equal(locateMessage(rows, heights, (position - 1) / zoom, zoom)?.id, "167");
    assert.equal(locateMessage(rows, heights, position / zoom, zoom)?.id, "168");
    const withButton = position + Math.round(28 * zoom) + gap;
    assert.deepEqual(locateMessage(rows, heights, withButton / zoom, zoom, true), { id: "168", top: withButton / zoom });
  }
});

await test("a reflow cannot spill a long message's reading position into another turn", () => {
  const anchor = { layoutRevision: 1, within: 1585, height: 1690, viewport: 365 };
  assert.equal(offsetWithinMessage(anchor, 550, 2), 445);
  assert.equal(offsetWithinMessage(anchor, 1690, 2), 1585);
  assert.equal(offsetWithinMessage({ ...anchor, within: 220 }, 550, 2), 220);
  assert.equal(offsetWithinMessage({ ...anchor, within: 845 }, 550, 2), 275);
  assert.equal(offsetWithinMessage({ ...anchor, within: -20 }, 550, 2), -20);
  assert.equal(offsetWithinMessage({ ...anchor, within: 1698 }, 550, 2), 558);
  assert.equal(offsetWithinMessage(anchor, 80, 2), 0);
});

await test("expansion keeps the visible line at its offset when the surrounding text has not reflowed", () => {
  const anchor = { within: 1710, height: 2300, viewport: 600, layoutRevision: 1 };
  assert.equal(offsetWithinMessage(anchor, 2580, 1), 1710);
  assert.equal(offsetWithinMessage({ ...anchor, height: 2580 }, 2300, 1), 1710);
  assert.equal(offsetWithinMessage(anchor, 2580, 2), 1990);
  assert.equal(offsetWithinMessage(anchor, 1010, 1), 420);
});

await test("a missing height uses the first unmeasured row as the viewport anchor", () => {
  const rows = ["a", "b", "c"].map((id) => ({ id }));
  assert.equal(
    locateMessage(
      rows,
      new Map([
        ["a", 60],
        ["c", 300],
      ]),
      500,
    )?.id,
    "b",
  );
  assert.equal(locateMessage(rows, new Map(), "c"), null);
  assert.equal(locateMessage([], new Map(), 0), null);
});

await test("recent terminal output retains twenty lines and truncates before a split Unicode character", () => {
  const lines = Array.from({ length: 23 }, (_, i) => `line ${i}`);
  lines[22] = "x".repeat(418) + "🧭" + "y".repeat(42);
  const recent = recentOutput(lines.join("\n") + "\n").split("\n");
  assert.equal(recent.length, 20);
  assert.equal(recent[0], "line 3");
  assert.equal(recent.at(-1), "x".repeat(418) + "…");
  assert.equal(recentOutput(null), "");
});
