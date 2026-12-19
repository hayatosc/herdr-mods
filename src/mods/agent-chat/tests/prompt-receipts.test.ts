import { required } from "./required.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { countPrompt, createPromptReceipt, promptsForSession, withOptimisticPrompts } from "../mods/agent-chat/chat/prompt-receipts.ts";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.ts";

await test("Claude's NFC echo retires one receipt without folding distinct text", () => {
  const input = "か\u3099くせい\ncafe\u0301 Ａ";
  const echoed = { id: "one", role: "user" as const, text: "がくせい\ncafé Ａ", attachments: 0 };
  const sent = createPromptReceipt(null, input, "sent", 100);
  assert.deepEqual(withOptimisticPrompts([echoed], [sent], 200), [echoed]);
  assert.equal(sent.text, input);
  assert.equal(countPrompt([echoed], input.replace("Ａ", "A")), 0);
  const again = createPromptReceipt(
    { messages: [echoed], sessionMessages: [echoed], sessionId: "s", source: "session" },
    input,
    "again",
    300,
  );
  assert.equal(again.occurrence, 2);
  assert.equal(withOptimisticPrompts([echoed], [again], 400, "session").length, 2);
  const later = { ...echoed, id: "two" };
  assert.deepEqual(withOptimisticPrompts([echoed, later], [again], 500, "session"), [echoed, later]);
});

await test("one Copilot queue entry acknowledges exactly the consecutive sends it combined", () => {
  const anchor = { id: "old", role: "user", text: "initial", timestamp: 10 };
  const assistant = { id: "reply", role: "assistant" };
  const entry = { messages: [anchor], sessionMessages: [anchor], sessionId: "s", source: "session" as const };
  const queue = { id: "q", role: "user", text: "続けて\n\n続けて", queued: true, timestamp: 310 };
  const send = (text: string, id: string) => createPromptReceipt(entry, text, id, 100);
  for (const pair of [
    ["続けて", "続けて"],
    ["first\n\nparagraph", "second 🍃"],
    ["a", "b", "c"],
  ]) {
    const pending = pair.map((text, i) => send(text, String(i)));
    const joined = { ...queue, text: pair.join("\n\n") };
    const rows = [anchor, assistant, joined];
    const next = send("a separate question", "new");
    assert.deepEqual(
      withOptimisticPrompts(rows, [...pending, next], 400, "session").map((r) => r.id),
      ["old", "reply", "q", "new"],
    );
    assert.ok(pending.every((r) => r.echoedIn === "session"));
    assert.equal(next.echoedIn, undefined);
    assert.deepEqual(withOptimisticPrompts([], pending, 500, "terminal"), []);
  }
  for (const rows of [
    [queue, anchor],
    [anchor, { ...queue, queued: false }],
    [anchor, { ...queue, text: "続けて 続けて" }],
    [anchor, { ...queue, text: "続けて\n\n続けて\n\nmore" }],
    [{ ...anchor, timestamp: 20 }, queue],
  ]) {
    const pending = [send("続けて", "one"), send("続けて", "two")];
    assert.equal(withOptimisticPrompts(rows, pending, 400, "session").filter((r) => r.optimistic).length, 2);
  }
});

await test("Pi matches a whole displayed prompt to one original message before its answer", () => {
  for (const [text, echo] of [
    ["最初の指示🌸\n二つめの指示\n\n最後の段落", " 最初の指示🌸\n 二つめの指示\n\n 最後の段落"],
    ["長いメッセージの折り返し", " 長いメッ\n セージの折り返し"],
    ["Words on one long line", " Words on one\n long line"],
    ["この `my_test_module` と src/foo_bar_qux を直して", " この my_test_module と src/foo_bar_qux を直して"],
    ["`_foo_` and _bar_ with `a * b`", " _foo_ and bar with a * b"],
    ["Code\n\n```ts\n  return 1;\n```", " Code\n\n ```ts\n     return 1;\n ```"],
    ["**太字** と `important`\n- _C_\n\n[示例](https://example.invalid)", " 太字 と important\n - C\n\n 示例"],
  ] satisfies [string, string][]) {
    const screen = " Previous answer\n\n\n" + echo + "\n\n\n New answer";
    const receipt = createPromptReceipt(null, text, "sent", 100);
    const { messages } = parseTerminalOutput(screen, { agentKey: "pi", sentPrompts: [receipt] });
    assert.deepEqual(
      messages.map((row) => (row.role === "user" ? row.text : row.markdown)),
      ["Previous answer", text, "New answer"],
    );
    assert.deepEqual(
      messages.map((row) => row.role),
      ["assistant", "user", "assistant"],
    );
    assert.equal(withOptimisticPrompts(messages, [receipt], 200).length, 3);
  }
});

await test("Pi can truncate a queued label before the colon on a narrow terminal", () => {
  for (const [width, label, hint] of [
    [10, " Steer...", " ↳ Alt..."],
    [11, " Steeri...", " ↳ Alt+..."],
    [12, " Steerin...", " ↳ Alt+U..."],
    [13, " Follow-u...", " ↳ Alt+Up..."],
    [14, " Follow-up...", " ↳ Alt+Up ..."],
    [15, " Follow-up:...", " ↳ Alt+Up t..."],
    [16, " Follow-up: ...", " ↳ Alt+Up to..."],
    [13, " Steering...", " ↳ Alt+Up..."],
    [14, " Steering:...", " ↳ Alt+Up ..."],
  ] as const) {
    const rule = "─".repeat(width);
    const spinner = (width < 14 ? "── ⠏ " : "── ⠏ Working ").padEnd(width, "─");
    const body = [" First", "", "", " Reply", "", label, hint, "", spinner, "", rule, "/project", "0.0%/66k"];
    const read = (lines: string[]) =>
      parseTerminalOutput(lines.join("\n"), { agentKey: "pi", sentPrompts: ["First"], status: "working", columns: width });
    assert.deepEqual(
      read(body).messages.map((m) => (m.role === "user" ? m.text : m.markdown)),
      ["First", "Reply"],
    );
    assert.ok(JSON.stringify(read(body.filter((line) => line !== hint)).messages).includes(label.trim()));
  }
});

await test("Pi's queue and dependency checks do not become parts of the assistant's reply", () => {
  const body =
    " fd not found. Downloading...\n ripgrep not found. Downloading...\n Warning: Failed to download fd: ECONNREFUSED\n Warning: Failed to download ripgrep: ECONNREFUSED\n\n\n 質問\n\n\n Reply";
  const queue = " Steering: 質問2\n Steering: 質問3";
  for (const width of [23, 40, 67, 203]) {
    const hint = width === 23 ? " ↳ Alt+Up to edit a..." : " ↳ Alt+Up to edit all queued messages";
    const footer = ["── ⠋ Working ".padEnd(width, "─"), "", "─".repeat(width), "/project (main)", "0.0%/66k (auto)   qa-pi"].join("\n");
    const read = (text: string) =>
      parseTerminalOutput(text + "\n\n" + footer, {
        agentKey: "pi",
        sentPrompts: ["質問", "質問2", "質問3"],
        status: "working",
        columns: width,
      });
    const { messages, meta } = read([body, "", queue, hint].join("\n"));
    assert.deepEqual(
      messages.map((m) => (m.role === "user" ? m.text : m.markdown)),
      ["質問", "Reply"],
    );
    assert.ok(meta.activity);
    assert.match(meta.rawClean, /ECONNREFUSED/);
    assert.match(JSON.stringify(read([body, "", queue].join("\n")).messages), /Steering/);
    assert.match(JSON.stringify(read([body, "", hint].join("\n")).messages), /Alt\+Up/);
    assert.match(JSON.stringify(read([body, "", " Warning: Failed to download fd: custom text"].join("\n")).messages), /custom text/);
  }
});

await test("Pi can show only the last wrapped rows of a completed long prompt above its reply", () => {
  const tail = ["Long words and 空白 with a tab    then the next line", "emoji🌸inaword", "Last line here!"];
  const text = "Intro\n" + "長い質問🌸".repeat(7200) + tail.join("\n").replace("    ", "\t");
  const screen = tail.map((s) => " " + s).join("\n") + "\n\n\n New response";
  const parse = (raw: string, completed: string[], sent = [text]) =>
    parseTerminalOutput(raw, { agentKey: "pi", sentPrompts: sent, piBeforeChat: { lines: [" Old answer"], completed } }).messages;
  const messages = parse(screen, [text]);
  assert.deepEqual(
    messages.map((row) => row.role),
    ["user", "assistant"],
  );
  assert.deepEqual(
    messages.map((row) => (row.role === "user" ? row.text : row.markdown)),
    [text, "New response"],
  );
  const receipt = createPromptReceipt(null, text, "sent", 100);
  assert.equal(withOptimisticPrompts(messages, [receipt], 200).length, 2);
  for (const other of [
    parse(screen, []),
    parse(screen.replace("Long", "Wrong"), [text]),
    parse(" quoted text\n\n" + screen, [text]),
    parse(" Last line here!\n\n\n New response", [text]),
    parse(screen, [text, "Another " + text], [text, "Another " + text]),
  ]) {
    assert.ok(other.every((row) => row.role !== "user"));
  }
});

await test("Pi keeps an answer identical to the question on the assistant side, even across repeated turns", () => {
  const text = "QA 繰り返し";
  for (const count of [1, 2, 4]) {
    const screen = Array(2 * count)
      .fill(" " + text)
      .join("\n\n\n");
    const { messages } = parseTerminalOutput(screen, { agentKey: "pi", sentPrompts: Array(count).fill(text) });
    assert.deepEqual(
      messages.map((row) => row.role),
      Array.from({ length: count }, () => ["user", "assistant"]).flat(),
    );
    assert.ok(messages.every((row) => (row.role === "user" ? row.text : row.markdown) === text));
  }
  const screen = [" Answer", "", " yes", "", "", " That is the first answer.", "", " yes"].join("\n");
  const { messages } = parseTerminalOutput(screen, { agentKey: "pi", sentPrompts: ["yes"] });
  assert.equal(messages.filter((row) => row.role === "user").length, 1);
});

await test("Pi does not label an incomplete prompt, a quoted snippet or a prefix of a longer paragraph as user input", () => {
  for (const screen of [" Start\n nex", " Start\n next\n extra", " ```\n Start\n next\n ```", " Start\n\n\n next"]) {
    const { messages } = parseTerminalOutput(screen, { agentKey: "pi", sentPrompts: ["Start\nnext\nlast", "Start next"] });
    assert.ok(
      messages.every((row) => row.role === "assistant"),
      screen,
    );
  }
});

await test("repeated prompts appear once per send and reconcile with wrapped terminal echoes", () => {
  const msg = { id: "u", role: "user", text: "Please continue" };
  const base = [msg, { ...msg, text: "Please continue with tests" }];
  const first = { id: "s1", text: msg.text, occurrence: countPrompt(base, msg.text) + 1, at: 100 };
  const pending = withOptimisticPrompts(base, [first], 200);
  assert.equal(pending.length, 3);
  const second = { ...first, id: "s2", occurrence: countPrompt(pending, msg.text) + 1 };
  assert.deepEqual(
    withOptimisticPrompts(pending, [first, second], 200)
      .slice(-2)
      .map((row) => row.id),
    ["s1", "s2"],
  );
  const partial = [...base, { ...msg, text: "Please\ncontinue" }];
  assert.deepEqual(
    withOptimisticPrompts(partial, [first, second], 200)
      .slice(-1)
      .map((row) => row.id),
    ["s2"],
  );
  assert.deepEqual(withOptimisticPrompts([...partial, msg], [first, second], 200), [...partial, msg]);
  assert.deepEqual(withOptimisticPrompts(pending, [first], 60000), base);
});

await test("loading older copies of a prompt cannot acknowledge a new send; rolling the window forward can", () => {
  const turn = (id: string, text: string) => ({ role: "user", id, text });
  const first = turn("u-5", "continue"),
    anchor = turn("u-7", "check tests");
  const entry = { source: "session", sessionId: "A", sessionMessages: [first, anchor], messages: [first, anchor] };
  const receipt = createPromptReceipt(entry, "continue", "sent-1", 100);
  const merge = (rows: ReturnType<typeof turn>[]) => withOptimisticPrompts(rows, [receipt], 200, "session");
  assert.equal(required(merge([turn("u-1", "continue"), first, anchor]).at(-1)).id, "sent-1");
  const confirmed = turn("u-9", "continue");
  assert.deepEqual(merge([anchor, confirmed]), [anchor, confirmed]);
  assert.deepEqual(merge([anchor]), [anchor]);
});

await test("a screen echo and the saved log can acknowledge the same send at different times", () => {
  const msg = { role: "user", id: "u-0", text: "continue" };
  const receipt = createPromptReceipt(null, msg.text, "sent-1", 100);
  const merge = (rows: (typeof msg)[], source: string) => withOptimisticPrompts(rows, [receipt], 200, source);
  assert.deepEqual(merge([msg], "terminal"), [msg]);
  assert.deepEqual(merge([], "terminal"), []);
  assert.equal(required(merge([], "session").at(-1)).id, "sent-1");
  assert.deepEqual(merge([msg], "session"), [msg]);
  assert.deepEqual(merge([], "session"), []);
});

await test("the first identified provider session owns unattributed receipts after a send", () => {
  const receipt = createPromptReceipt(null, "continue", "sent-1", 100);
  assert.deepEqual(promptsForSession([receipt], "A"), [receipt]);
  assert.deepEqual(promptsForSession([receipt], "B"), []);
});

await test("Pi without a log keeps each submitted shell command next to its output instead of appending it after the next reply", () => {
  const rule = "─".repeat(62);
  const cmds = ["!printf test", "!!printf test", "!sleep 18", "!printf no; false", "!!true", "next message"];
  const receipts = cmds.map((s, i) => createPromptReceipt(null, s, "sent-" + i, 100));
  const raw = [
    rule,
    " $ printf test",
    "",
    " test",
    rule,
    "",
    rule,
    " $ printf test",
    "",
    " test",
    rule,
    "",
    rule,
    " $ sleep 18",
    "",
    " (cancelled)",
    rule,
    "",
    rule,
    " $ printf no;",
    " false",
    "",
    " no",
    "",
    " (exit 1)",
    rule,
    "",
    rule,
    " $ true",
    rule,
    "",
    "",
    " next message",
    "",
    "",
    " New answer",
  ].join("\n");
  const { messages } = parseTerminalOutput(raw, { agentKey: "pi", status: "done", sentPrompts: receipts });
  assert.deepEqual(
    messages.map((m) => m.role),
    cmds.flatMap(() => ["user", "assistant"]),
  );
  assert.deepEqual(
    messages.filter((m) => m.role === "user").map((m) => m.text),
    cmds,
  );
  const activities = messages.flatMap((m) => (m.role === "assistant" ? m.activities : []));
  assert.deepEqual(
    activities.map((a) => a.title),
    [
      "Shell command",
      "Shell command · excluded from context",
      "Shell command",
      "Shell command · exit 1",
      "Shell command · excluded from context",
    ],
  );
  assert.deepEqual(
    activities.map((a) => a.result),
    [
      { status: "completed", text: "test" },
      { status: "completed", text: "test" },
      { status: "interrupted", text: "" },
      { status: "failed", text: "no" },
      { status: "completed", text: "" },
    ],
  );
  assert.deepEqual(withOptimisticPrompts(messages, receipts, 400), messages);
  assert.deepEqual(withOptimisticPrompts(messages, receipts, 46000), messages);
});

await test("Pi leaves literal exit and cancellation text in a user's shell output", () => {
  const rule = "─".repeat(62);
  function result(cmd: string, rows: string[]) {
    const grid = [rule, " $ " + cmd, "", ...rows, rule, "", rule, "", rule, "/project", "?/16k (auto)      demo"].join("\n");
    const { messages } = parseTerminalOutput(grid, { agentKey: "pi", status: "done", sentPrompts: ["!" + cmd] });
    const last = messages.at(-1);
    assert.equal(last?.role, "assistant");
    return last.activities[0]?.result;
  }
  for (const literal of ["(exit 1)", "(cancelled)"]) {
    assert.deepEqual(result("printf '" + literal + "'", [" " + literal]), { status: "completed", text: literal });
    assert.deepEqual(result("cat sample", [" first", " " + literal]), { status: "completed", text: "first\n" + literal });
  }
  assert.deepEqual(result("false", [" (exit 1)"]), { status: "failed", text: "" });
  assert.deepEqual(result("printf '(exit 1)'; false", [" (exit 1)", "", " (exit 1)"]), { status: "failed", text: "(exit 1)" });
});

await test("Pi's running shell echo requires a matching receipt and a framed command", () => {
  const rule = "─".repeat(54);
  const body = [
    " Previous",
    rule,
    " $ sleep 9",
    "",
    " partial",
    "",
    " ⠼ Running... (escape/ctrl+c to cancel)",
    rule,
    "",
    rule,
    "",
    rule,
    "/project",
    "?/16k (auto)      demo",
  ];
  const parse = (lines: string[], text = "!sleep 9") =>
    parseTerminalOutput(lines.join("\n"), { agentKey: "pi", status: "done", sentPrompts: [text] }).messages;
  const rows = parse(body);
  assert.deepEqual(
    rows.map((m) => m.role),
    ["assistant", "user", "assistant"],
  );
  const last = rows.at(-1);
  assert.deepEqual(last?.role === "assistant" && last.activities[0]?.result, { status: "running", text: "partial" });
  assert.ok(parse(body, "!sleep 90").every((m) => m.role !== "user"));
  assert.ok(parse(["Quoted example", "", " $ sleep 9", "", " sample"]).every((m) => m.role !== "user"));
});

await test("only the matching live Pi command can outlast the pending message timeout", () => {
  const first = createPromptReceipt(null, "!sleep 31", "first", 200);
  const command = createPromptReceipt(null, "!!printf QA-桜---xyz; sleep 42", "live", 300);
  const chat = createPromptReceipt(null, "another", "chat", 400);
  const logs = [first, command, chat];
  const wrapped = "printf QA-桜\n---xyz;\nsleep 42";
  for (const source of ["terminal", "session"]) {
    const visible = withOptimisticPrompts([], logs, 61000, source, wrapped);
    assert.deepEqual(
      visible.map((m) => m.id),
      ["live"],
    );
    assert.deepEqual(withOptimisticPrompts(visible, logs, 61000, source, "sleep 32"), []);
    assert.deepEqual(withOptimisticPrompts(visible, logs, 61000, source), []);
  }
  const saved = { role: "user", id: "actual", text: command.text };
  assert.deepEqual(withOptimisticPrompts([saved], logs, 62000, "session", wrapped), [saved]);
  assert.deepEqual(withOptimisticPrompts([], logs, 65000, "session", wrapped), []);
});
