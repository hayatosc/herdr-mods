import { required } from "./required.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { detectFirstClassAgent, foregroundProgram } from "../mods/agent-chat/agents/agent-detect.ts";
import { launchSessionOptions } from "../mods/agent-chat/agents/launch-options.ts";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.ts";
import { promptDismissKey, sendVerifiedAction } from "../mods/agent-chat/screen/terminal-action.ts";
import { requestControls } from "../mods/agent-chat/screen/terminal-request.ts";
import { grokEditor } from "../../../shared/grok-editor.ts";

// Grok Build 1.0.94, captured with two locally served catalog entries. Its
// completion popup and /context dialog have different footer owners.
const rule = "─".repeat(32);
const input = " /model <model> [window] [effort]";
const shortcuts = " Shift+Tab:mode  │  Ctrl+x:shortcuts";
const meter = " /project                           1.3k / 256k │ [Dashboard]";
const frame = (text = "", title = "") => [
  "  ╭" + rule + title + "╮",
  "  │ ❯" + text + "     │",
  "  ╰" + rule + " qa-first · auto-review ─╯",
];
const parse = (text: string, extra = {}) => parseTerminalOutput(text, { agentKey: "grok", status: "idle", ...extra }).meta;
await test("Grok distinguishes a session banner from a quoted ID and retains visible message text when the banner scrolls away", () => {
  const id = "01a281d6-a131-76b1-82d7-38794dfcd9d5";
  const banner = "     Session " + id + ", use /dashboard to switch between sessions";
  const question = "A new question 🌸";
  const answer = "A distinct answer 🍁";
  const prompt = "     ❯ " + question + "              11:31 AM";
  const grid = (lines: string[]) => [meter, "", ...lines, "", ...frame(), shortcuts].join("\n");
  assert.equal(parse(grid([banner])).fresh, true);
  for (const visible of [true, false]) {
    const rows = [visible ? banner : "", prompt, "", "     " + answer + "           11:32 AM", "", "     Worked for 0.6s"];
    const { meta, messages } = parseTerminalOutput(grid(rows), { agentKey: "grok", status: "idle" });
    assert.equal(meta.conversationHint, visible ? id : null);
    assert.ok(!meta.fresh);
    assert.ok(meta.fingerprint.includes(question));
    assert.ok(meta.fingerprint.includes(answer));
    assert.equal(messages[0]?.role, "user");
    assert.equal(messages[0]?.text, question);
    assert.doesNotMatch(JSON.stringify(messages), /Dashboard|11:3|     /);
  }
  assert.ok(!parse(grid([prompt, banner])).fresh);
  assert.equal(parse(grid([prompt, banner])).conversationHint, null);
});

await test("Grok uses the prompt and its answer for session matching when an automatic recap appears", () => {
  const answer = "Reply f83ac / qa-grok 確認完了 🌱";
  const prompt = "はい";
  const raw = [
    meter,
    "",
    "     ❯ " + prompt + "      5:14 PM",
    "",
    "     " + answer + "      5:14 PM",
    "",
    "     Worked for 0.5s",
    "",
    "  ┃  ◆ Recap",
    "  ┃",
    "  ┃  A private summary from the host",
    "",
    ...frame(),
    shortcuts,
  ].join("\n");
  const { meta, messages } = parseTerminalOutput(raw, { agentKey: "grok", status: "done" });
  assert.deepEqual(meta.visibleTurn, { prompt, reply: answer });
  assert.equal(meta.conversationHint, null);
  assert.deepEqual(meta.fingerprint, [answer]);
  assert.doesNotMatch(JSON.stringify(messages), /private summary|◆ Recap/);
});

await test("Grok preserves both short replies and their Japanese prompts when the session banner scrolls off screen", () => {
  const raw = [
    meter,
    "",
    "     ❯ はい       5:22 PM",
    "",
    "     了解       5:22 PM",
    "",
    "     Worked for 0.5s",
    "",
    ...frame(),
    shortcuts,
  ].join("\n");
  const { meta, messages } = parseTerminalOutput(raw, { agentKey: "grok", status: "done" });
  assert.deepEqual(meta.visibleTurn, { prompt: "はい", reply: "了解" });
  assert.deepEqual(meta.fingerprint, []);
  assert.equal(messages[1]?.role, "assistant");
  assert.equal(messages[1].markdown, "了解");
  assert.equal(parse(raw.replace("     了解", "     了解\n     続き")).visibleTurn?.reply, undefined);
});

await test("Grok's three-row prompt preview preserves blank lines and does not mix an answer into the receipt", () => {
  const read = (rows: string[], sentPrompts: string[] = []) => {
    const raw = [
      meter,
      "",
      "     ❯ 見出し        5:20 AM",
      ...rows,
      "",
      "",
      "     答え       5:20 AM",
      "",
      "     Worked for 0.3s",
      ...frame(),
      shortcuts,
    ];
    const { messages, meta } = parseTerminalOutput(raw.join("\n"), { agentKey: "grok", status: "done", sentPrompts });
    assert.equal(messages.length, 2);
    assert.equal(messages[0]?.role, "user");
    assert.equal(messages[1]?.role, "assistant");
    assert.equal(messages[1].markdown, "答え");
    return { text: messages[0].text, turn: meta.visibleTurn };
  };
  assert.deepEqual(read(["", "       続き"]), { text: "見出し\n\n続き", turn: { prompt: "見出し\n\n続き", reply: "答え" } });
  const sent = "見出し\n二行目\n\n末尾";
  const screen = ["       二行目", "        …"];
  const restored = read(screen, [sent]);
  assert.equal(restored.text, sent);
  assert.doesNotMatch(JSON.stringify(restored.turn), /末尾/);
  for (const other of ["見出し\n二行目\n\n別の会話", "見出し\n二行目\n …"]) {
    assert.doesNotMatch(read(screen, [sent, other]).text ?? "", /末尾|別の会話/);
  }
  assert.equal(read(["       の途中", "       で折 …"], ["見出しの途中で折り返した質問"]).text, "見出しの途中で折り返した質問");
  assert.equal(read(["       疑問", "       です"]).text, "見出し\n疑問\nです");
});

await test("Grok dashboard previews are private and switching agents changes editor shortcuts and the session meter", () => {
  const list = ["  + New Agent   Resume Session /resume │ Enable Worktree", "  ▏ ◇ private session", ...frame(" private")];
  for (const keys of [
    "Enter:create  │  Tab:input  │  Esc:back  │  ?:shortcuts",
    "Enter:open  │  Tab:list  │  Esc:new agent  │  Ctrl+x:archive  │  ?:shortcuts",
    "Enter:open",
  ]) {
    const meta = parse([...list, keys].join("\n"));
    assert.equal(meta.picker?.title, "Select session");
    assert.doesNotMatch(JSON.stringify(meta), /private/);
  }
  const id = "01a281dd-afba-7bd2-867b-f9f96f9f0683";
  const header = meter.replace("[Dashboard]", "‹ 2/8 › │ [Dashboard]");
  const banner = "     Session 01a281dd-afba-7bd2-867b-\n     f9f96f9f0683, use /dashboard to switch\n     between sessions";
  const nav = "Ctrl+\\:dashboard";
  const multi = nav + "  │  Ctrl+[/]:prev/next agent  │  Ctrl+x:archive";
  const hint = multi + "  │  Tab/→:accept suggestion";
  const grid = (text: string, keys: string) => [header, "", banner, "", "     ❯ Hello", "", ...frame(text), keys].join("\n");
  for (const keys of [hint, hint + "  │  Shift+Tab:mode  │  Ctrl+.:shortcuts"]) {
    const meta = parse(grid(" suggestion", keys));
    assert.equal(meta.picker, null);
    assert.equal(meta.sessionSlot, 2);
    assert.equal(meta.conversationHint, id);
    assert.equal(meta.context, "1.3k / 256k tokens");
    assert.equal(meta.activeModel, "qa-first");
  }
  for (const keys of [nav, multi, multi + "  │  Shift+Tab:mode  │  Ctrl+.:shortcuts"]) {
    assert.equal(parse(grid("", keys)).picker, null);
    assert.equal(parse(grid(" unsent", keys)).picker?.kind, "terminal-only");
  }
  for (const keys of [
    multi + "  │  Enter:send",
    multi + "  │  Enter:send  │  Tab/→:accept suggestion  │  Shift+Tab:mode  │  Ctrl+.:shortcuts",
  ]) {
    assert.equal(parse(grid(" unsent", keys)).picker?.kind, "terminal-only");
  }
});

await test("Grok single-shortcut and minimal insert-mode composers preserve the active model", () => {
  const insert = frame().map((line) => line.replace(" · auto-review", " ─INSERT"));
  const grid = [meter, ...insert, "Ctrl+x:shortcuts"].join("\n");
  assert.equal(parse(grid).picker, null);
  assert.equal(parse(grid).activeModel, "qa-first");
  assert.equal(parse(grid.replace("INSERT", "NORMAL")).picker?.kind, "terminal-only");
  assert.equal(parse(grid.replace("│ ❯ ", "│ ❯ unsent ")).picker?.kind, "terminal-only");
  const minimal = "minimal · /fullscreen to go back · /help\n❯\nINSERT · qa-first · 1.3k / 256k (1%) · ctrl+o transcript";
  assert.equal(parse(minimal).picker, null);
  assert.equal(parse(minimal).activeModel, "qa-first");
  assert.equal(parse(minimal.replace("❯", "❯ draft")).picker?.kind, "terminal-only");
});
await test("Grok keeps a shell command out of model names and conversation history until the shell editor closes", () => {
  for (const draft of ["", " printf shellinput"]) {
    const shell = ["  ╭" + rule + "╮", "  │ !" + draft + "   │", "  ╰" + rule + " Run shell command ─╯"];
    for (const rows of [
      [...shell, shortcuts],
      [...shell.slice(0, 2), "  ╰─ Run shell command─╯", "  Ctrl+\\:dashboard"],
      [...shell, "  Ctrl+\\:dashboard  │  Enter:send  │  Shift+Enter/Alt+Enter:newline  │  Ctrl+.:shortcuts"],
      ["minimal · /help", "!" + draft, "Run shell command · ctrl+o transcript"],
    ]) {
      const result = parseTerminalOutput(["Earlier answer", ...rows].join("\n"), { agentKey: "grok", status: "idle" });
      assert.equal(result.meta.picker?.title, "Shell mode is active");
      assert.match(result.meta.picker?.notice ?? "", /Backspace/);
      assert.equal(result.meta.activeModel, null);
      assert.match(result.meta.rawClean, /Earlier answer/);
      assert.doesNotMatch(JSON.stringify(result), /shellinput|Run shell command/);
    }
  }
});

await test("minimal Grok keeps the startup banner and editor hint out of a completed turn", () => {
  const banner = ["╭" + rule + "╮", "│ Grok Build  1.0.112       │", "│ /help for commands        │", "╰" + rule + "╯"];
  const footer = "Local QA · auto-review · 133 / 200k (0%) · ctrl+o transcript";
  for (const prompt of ["❯", "❯ Suggested reply"]) {
    const raw = [...banner, "", "❯ First message", "", "Answer", "Worked for 0.4s", "minimal · /help", prompt, footer];
    const { messages, meta } = parseTerminalOutput(raw.join("\n"), { agentKey: "grok", status: "done" });
    assert.deepEqual(
      messages.map((row) => (row.role === "user" ? row.text : row.markdown)),
      ["First message", "Answer"],
    );
    assert.equal(meta.visibleTurn?.reply, "Answer");
    assert.equal(meta.picker?.kind, prompt === "❯" ? undefined : "grok-suggestion");
  }
});

await test("minimal Grok starts at its last welcome frame and accepts a wrapped /resume banner only at that boundary", () => {
  const title = ["╭" + rule + "╮", "│ Grok Build  1.0.112       │", "│ /help for commands        │", "╰" + rule + "╯"];
  const id = "01a28751-edc6-7d21-9c61-15820d168bbf";
  const banner = "Session " + id + ", use /resume to switch between sessions";
  const before = ["❯ Older message", "Older reply", ...title, "❯ Unrelated prompt", "Previous reply"];
  const grid = (rows: string[]) =>
    [...rows, "minimal · /help", "❯", "Local QA · auto-review · 1.3k / 200k (1%) · ctrl+o transcript"].join("\n");
  for (const line of [banner, banner.replace("7d21-", "7d21-\n").replace("switch between", "switch\nbetween")]) {
    const { messages, meta } = parseTerminalOutput(grid([...before, ...title, line]), { agentKey: "grok", status: "idle" });
    assert.equal(meta.fresh, true);
    assert.equal(meta.conversationHint, id);
    assert.deepEqual(messages, []);
  }
  const resumed = [...before, ...title, banner, "❯ Another question", "", "Current answer", "Worked for 0.3s"];
  const result = parseTerminalOutput(grid(resumed), { agentKey: "grok", status: "done" });
  assert.equal(result.meta.conversationHint, id);
  assert.ok(!result.meta.fresh);
  assert.equal(result.messages[0]?.role, "user");
  assert.equal(result.messages[0]?.text, "Another question");
  assert.equal(result.messages[1]?.role, "assistant");
  assert.equal(result.messages[1]?.markdown, "Current answer");
  assert.doesNotMatch(JSON.stringify(result.messages), /Grok Build|Previous reply|use \/resume/);
  for (const rows of [[banner], [...before, banner], [...title, "❯ What is the session?", banner], ["╰" + rule + "╯", banner]]) {
    const quoted = parse(grid(rows));
    assert.ok(!quoted.fresh);
    assert.equal(quoted.conversationHint, null);
  }
});

await test("minimal Grok follows blank lines within a sent prompt but stops before indented replies", () => {
  const prompt = "First line\n次の行\n\n最後";
  const raw = [
    "❯ First line",
    "  次の行",
    "",
    "  最後",
    "",
    "  A separate reply",
    "Worked for 0.3s",
    "minimal · /help",
    "❯",
    "Local QA · auto-review · 133 / 200k (0%) · ctrl+o transcript",
  ];
  const { messages, meta } = parseTerminalOutput(raw.join("\n"), { agentKey: "grok", status: "done", sentPrompts: [prompt] });
  assert.deepEqual(
    messages.map((row) => (row.role === "user" ? row.text : row.markdown.trim())),
    [prompt, "A separate reply"],
  );
  assert.deepEqual(meta.visibleTurn, { prompt, reply: "A separate reply" });
});

await test("a restored minimal Grok screen keeps the end of a multi-line prompt with its first two lines", () => {
  const raw = [
    "❯ First question",
    "  二行目",
    "",
    "  最後も質問です。",
    "",
    "Reply",
    "Worked for 0.3s",
    "",
    "❯ Next question",
    "  続き",
    "",
    "  Indented reply",
    "Worked for 0.4s",
    "minimal · /help",
    "❯ Suggested reply",
    "Local QA · auto-review · 133 / 200k (0%) · ctrl+o transcript",
  ];
  const read = (sentPrompts: string[]) =>
    parseTerminalOutput(raw.join("\n"), { agentKey: "grok", status: "done", sentPrompts }).messages.map((m) =>
      m.role === "user" ? m.text : m.markdown.trim(),
    );
  const prompt = "First question\n二行目";
  assert.deepEqual(read([]), [prompt + "\n\n最後も質問です。", "Reply", "Next question\n続き", "Indented reply"]);
  assert.deepEqual(read([prompt]), [prompt, "最後も質問です。\n\nReply", "Next question\n続き", "Indented reply"]);
});

await test("a clipped Grok status needs an empty minimal editor directly below its prompt label", () => {
  for (const footer of [
    "Grok 4.6 (high) · auto-review · 1.3k / 500k (0%) · ctrl+o transc…",
    "Grok 4.6 (high) · auto-review · 1.3k…",
    "Grok 4.6 (high) · auto-revie…",
  ]) {
    const rows = ["Earlier answer", "minimal · /help", "❯", footer];
    const read = (grid: string[]) => parseTerminalOutput(grid.join("\n"), { agentKey: "grok", status: "idle" });
    const parsed = read(rows);
    assert.equal(grokEditor(rows)?.value, "");
    assert.ok(!parsed.meta.picker);
    assert.equal(parsed.meta.activeModel, "Grok 4.6 (high)");
    assert.ok(!parsed.meta.context);
    for (const other of [
      ["Reply", "❯", footer],
      ["minimal · /help", "❯ draft", footer],
      ["minimal · /help", "❯ draft", "  ❯", footer],
      ["minimal · /help", "❯", "NORMAL · " + footer],
      ["minimal · /help", "❯", "Grok terminal…"],
    ]) {
      assert.equal(grokEditor(other), null);
      assert.ok(read(other).meta.picker);
      assert.doesNotMatch(JSON.stringify(read(other)), /❯ draft/);
    }
  }
});

await test("wrapped Grok command descriptions and a truncated navigation hint preserve the actual input", () => {
  const options = [
    "❯ /settings           Open the",
    "                      settings",
    "                      modal",
    "  /workflows          Browse",
    "                      installed",
    "                      workflows",
  ];
  const menu = (input: string, choices = options, hint = " ↑/↓ navigate · enter confirm · esc c") => [
    "minimal · /help",
    "❯ " + input,
    rule,
    ...choices,
    hint,
  ];
  for (const input of ["/", "/s", "/settings"]) {
    const rows = menu(input);
    assert.equal(grokEditor(rows)?.value, input);
    assert.equal(grokEditor(menu(input, options, " ↑/↓ navigate · enter confirm · esc cancel"))?.value, input);
    const parsed = parseTerminalOutput(rows.join("\n"), { agentKey: "grok", status: "idle" });
    assert.ok(parsed.meta.picker);
    assert.doesNotMatch(JSON.stringify([parsed.messages, parsed.meta.rawClean]), /Open the|workflows/);
  }
  for (const other of [
    menu("/", ["❯ /one", "❯ /two"]),
    menu("/", ["  /one", "  /two"]),
    menu("/", ["             earlier", "❯ /one"]),
    menu("/", ["❯ /one", "Another prompt"]),
    menu("/", options, " ↑/↓ navigate · enter submit"),
  ])
    assert.equal(grokEditor(other), null);
});

await test("minimal Grok completions belong to the current editor and stay out of the transcript", () => {
  const rows = [
    "Earlier answer",
    "minimal · /help",
    "❯ /private-command",
    rule,
    "❯ /model   Switch model",
    "  /new   New session",
    " ↑/↓ navigate · enter confirm · esc cancel",
  ];
  const result = parseTerminalOutput(rows.join("\n"), { agentKey: "grok", status: "idle" });
  assert.equal(result.meta.picker?.title, "Grok terminal input");
  assert.match(result.meta.rawClean, /Earlier answer/);
  assert.doesNotMatch(JSON.stringify(result), /private-command|Switch model/);
});

await test("Grok minimal continuation rows and clipped editors never become conversation history", () => {
  const footer = "Local QA · auto-review · 136 / 200k (0%) · ctrl+o transcript";
  const minimal = ["Earlier answer", "minimal · /help", "❯ private-draft"];
  for (const rows of [
    [...minimal, "  continued", footer],
    [...minimal, "  ❯", footer],
    [...minimal, "", "  ❯ continued", footer],
    [...minimal, "  continued", "Local QA · auto-review · …"],
    ["  private-draft", "  continued", "Loca…"],
    ["  ╭──────────╮", "  │ ❯ private-draft │", "  ╰─ Local…─╯", "  Enter:send"],
  ]) {
    const result = parseTerminalOutput(rows.join("\n"), { agentKey: "grok", status: "idle" });
    assert.equal(result.meta.picker?.kind, "terminal-only");
    assert.doesNotMatch(JSON.stringify(result), /private-draft|continued/);
    if (rows.at(-1) === footer) {
      assert.match(result.meta.rawClean, /Earlier answer/);
      assert.equal(result.meta.activeModel, "Local QA");
    }
  }
});

await test("a floating Grok dialog owns input even when the composer is painted underneath it", () => {
  const top = "┌──────────────────────── [✗] ─┐";
  const body = (s: string) => "│" + s.padEnd(top.length - 2) + "│";
  const grid = [
    meter,
    top,
    body(" Hooks  Plugins  Workflows"),
    body(" Tab tabs | Esc close"),
    "└" + "─".repeat(top.length - 2) + "┘",
    ...frame(),
    shortcuts,
  ].join("\n");
  assert.equal(parse(grid).picker?.kind, "terminal-only");
  const shifted = [
    "    " + top,
    "確認" + body(" Hooks  Plugins  Workflows"),
    "    " + body(" search: private-entry"),
    "    " + body(" Tab tabs | Esc close"),
    "    └" + "─".repeat(top.length - 2) + "┘",
    ...frame(" Reply"),
    "Tab/→:accept suggestion  │  Shift+Tab:mode  │  Ctrl+x:shortcuts",
  ];
  const dialog = parse(shifted.join("\n"));
  assert.equal(dialog.picker?.kind, "terminal-only");
  assert.doesNotMatch(JSON.stringify(dialog), /private-entry/);
  assert.equal(parse(shifted.join("\n").replace("確認│", "確認完")).picker?.kind, "terminal-only");
  assert.equal(parse([meter, ...frame(), shortcuts].join("\n")).picker, null);
});

await test("Grok context tabs can overlap history and only expose the active tab's summary", () => {
  const top = "┌" + "─".repeat(58) + " [✗] ─┐";
  const body = (s: string, prefix = "    ") => prefix + "│" + s.padEnd(top.length - 2) + "│";
  const sheet = (data: string[]) =>
    [
      "    " + top,
      body(" Context usage  Usage limit  Session info", "完了"),
      ...data.map((s) => body(s)),
      body(" Tab switch  |  c copy session ID  |  Esc close"),
      "    └" + "─".repeat(top.length - 2) + "┘",
      ...frame(),
    ].join("\n");
  for (const [label, value] of [
    ["Grok context usage", "136 / 200k tokens (0.07%)"],
    ["Grok session usage", "Total tokens:   4,080"],
    ["Grok session information", "Model: Local QA"],
  ] as const) {
    const raw = sheet(["Session ID:", "private-session", value]);
    const parsed = parse(raw);
    assert.equal(parsed.picker?.title, label);
    assert.equal(parsed.picker?.notice, value);
    assert.equal(promptDismissKey(parsed, "idle"), "escape");
    assert.doesNotMatch(JSON.stringify(parsed), /private-session/);
    assert.equal(promptDismissKey(parse(raw.replace("Esc close", "Esc back")), "idle"), null);
  }
});
const menu = (selected = 0) =>
  [
    meter,
    "  " + rule + "2─",
    ...["qa-first (current)", "qa-second"].map((name, i) => (i === selected ? "    ❯ " : "      ") + name),
    "  " + rule,
    ...frame(input),
    "  Enter:send  │  Alt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+x:shortcuts",
  ].join("\n");

await test("Grok CLI names and session selectors distinguish a new conversation, a resume, and a fork", () => {
  assert.equal(detectFirstClassAgent({ app: "Grok Build" }), "grok");
  assert.equal(detectFirstClassAgent({}, { fgName: "MainThread", fgArgv: ["node", "/node_modules/@xai-official/grok/bin/grok"] }), "grok");
  assert.equal(detectFirstClassAgent({ app: "agent" }), null);
  const id = "b01db885-e4b0-43b9-a64e-37d9398c4a8a",
    child = "f1859c37-617f-435e-bc42-01fa58feb78d";
  const flags = (...args: string[]) => launchSessionOptions("grok", ["grok", ...args]);
  assert.deepEqual(flags("-s", id), { isResumed: false, launchSessionId: id });
  assert.deepEqual(flags("--resume=" + id), { isResumed: true, launchSessionId: id });
  assert.deepEqual(flags("-r", "title"), { isResumed: true });
  assert.deepEqual(flags("--continue"), { isResumed: true });
  assert.deepEqual(flags("-r", id, "--fork-session"), { isResumed: false });
  assert.deepEqual(flags("-s", child, "--fork-session", "-r", id), { isResumed: false, launchSessionId: child });
  assert.deepEqual(flags("--model", "-r", "--", "-s", id), { isResumed: false });
});

await test("minimal Grok distinguishes idle argument hints from entered values and active menus", () => {
  const line = (command: string) =>
    ["minimal · /help", "❯ " + command, "Local QA · auto-review · 133 / 200k (0%) · ctrl+o transcript"].join("\n");
  const hint = required(parse(line("/effort <level>")).picker);
  assert.equal(hint.cancelLabel, "Clear command");
  assert.equal(hint.cancelKey, "ctrl+u");
  assert.notEqual(hint.inputHash, parse(line("/effort")).picker?.inputHash);
  assert.equal(parse(line("/effort <level>"), { status: "working" }).picker?.cancelKey, undefined);
  for (const value of ["/effort high", "/review <level>", "/effort <level> extra"]) {
    assert.equal(parse(line(value)).picker?.cancelKey, undefined, value);
  }
});

await test("minimal Grok places the model list below the command and keeps partial lists in the terminal", () => {
  const footer = " ↑/↓ navigate · enter confirm · esc cancel";
  const grid = [
    "minimal · /help",
    "❯" + input,
    rule,
    "❯ Grok 4.6           Model description",
    "  Grok 4.5",
    "  Local QA (current)",
    footer,
  ].join("\n");
  const picker = required(parse(grid).picker);
  assert.equal(picker.kind, "grok-model");
  assert.deepEqual(
    picker.options.map((o) => [o.text, o.selected, o.current]),
    [
      ["Grok 4.6           Model description", true, false],
      ["Grok 4.5", false, false],
      ["Local QA", false, true],
    ],
  );
  assert.ok(picker.notice?.includes("default"));
  assert.equal(picker.cancelLabel, null);
  for (const line of [
    grid.replace("minimal · /help", ""),
    grid.replace(footer, ""),
    grid.replace("<model>", "chosen"),
    grid.replace("  Local QA (current)", ""),
    grid.replace("  Grok 4.5", "❯ Grok 4.5"),
    grid.replace("❯ Grok", "  Grok"),
    grid.replace("  Grok 4.5", "  /help"),
  ])
    assert.equal(parse(line).picker?.kind, "terminal-only", line);
});

await test("Grok model choices disclose the saved default and never infer rows in clipped or later stages", () => {
  const grid = menu();
  const { picker, activeModel, context } = parse(grid);
  assert.equal(required(picker).kind, "grok-model");
  assert.deepEqual(
    required(picker).options.map((o) => [o.text, o.current, o.selected]),
    [
      ["qa-first", true, true],
      ["qa-second", false, false],
    ],
  );
  assert.match(required(picker).notice ?? "", /default for future sessions/);
  assert.equal(required(picker).cancelLabel, null); // Native Escape leaves an unsent /model in the editor.
  assert.equal(activeModel, "qa-first");
  assert.equal(context, "1.3k / 256k tokens");
  assert.equal(parse([meter, ...frame("", " Named session ─"), shortcuts].join("\n")).picker, null);
  for (const incomplete of [
    grid.replace("2─", "10─"),
    grid.replace("<model>", "qa-first"),
    grid.replace("    ❯ qa-first", "      qa-first"),
    grid.replace("      qa-second", "    ❯ qa-second"),
    [...frame(" /model"), shortcuts].join("\n"),
  ]) {
    assert.equal(parse(incomplete).picker?.kind, "terminal-only");
  }
  const editor = [...frame(), shortcuts].join("\n");
  assert.equal(parse(grid + "\n" + editor).picker, null);
  assert.equal(parse("someone used 4k / 8k │ [Dashboard]\nmodel: fake").activeModel, null);
});

await test("Grok changes model only after its fresh completion cursor reaches the requested row", async () => {
  let screen = menu(),
    moved = menu(1);
  const sent: string[][] = [];
  const request = { app: "grok", pid: 42, address: "t2", prompt: parse(screen) };
  const controls = {
    selected: () => true,
    identify: (name: string | null | undefined) => name ?? "",
    hc: async ([op, , ...args]: string[]) => {
      if (op === "get")
        return { code: 0, stdout: JSON.stringify({ status: { app: "grok", state: "idle" }, foreground: { name: "grok", pid: 42 } }) };
      if (op === "read") return { code: 0, stdout: JSON.stringify({ text: screen }) };
      assert.equal(op, "keys");
      sent.push(args);
      if (args[0] === "down") screen = moved;
      return { code: 0, stdout: "" };
    },
  };
  await sendVerifiedAction(request, { kind: "option", index: 1 }, controls);
  assert.deepEqual(sent, [["down"], ["enter"]]);
  screen = menu();
  moved = menu(1).replace("qa-second", "another-model");
  await assert.rejects(sendVerifiedAction(request, { kind: "option", index: 1 }, controls), /changed/);
  assert.deepEqual(sent, [["down"], ["enter"], ["down"]]);
  for (screen of ["", "Awaiting login", [...frame(" draft in terminal"), shortcuts].join("\n"), menu()]) {
    await assert.rejects(sendVerifiedAction(request, { kind: "message", text: "Hello" }, controls), screen ? /changed/ : /redrawing/);
  }
});

await test("Grok verifies the displayed agent again even when the foreground PID and turn match", async () => {
  const grid = (label: string) => [label + " │ [Dashboard]", "", "     ❯ はい", "     了解", "", ...frame(), shortcuts].join("\n");
  const request = { app: "grok", pid: 42, turn: 4, address: "t2", sessionSlot: 2 };
  let raw = grid("‹ 1/10 ›");
  const writes: string[][] = [];
  const send = () =>
    sendVerifiedAction(
      request,
      { kind: "message", text: "次" },
      {
        selected: () => true,
        identify: (app) => app || "",
        core: () => ({ turn: 4, status: { app: "grok", state: "idle" }, foreground: { name: "grok", pid: 42 } }),
        screen: () => raw,
        hc: async (args) => {
          writes.push(args);
          return { code: 0, stdout: "" };
        },
      },
    );
  assert.equal(parse(raw).sessionSlot, 1);
  assert.equal(parse(grid("Title /repo  136 / 200k │ ‹ 10/10 ›")).sessionSlot, 10);
  assert.equal(parse(grid("Title /repo  136 / 200k")).sessionSlot, undefined);
  await assert.rejects(send(), /changed/);
  const earlier = "01a281eb-13f2-7483-8fb7-c322bb013381";
  const current = "01a281f3-4c06-7303-ab20-9e0e835525df";
  Object.assign(request, { sessionId: earlier });
  raw = grid("‹ 2/10 ›").replace("     ❯ はい", "     Session " + current + ", use /dashboard to switch between sessions");
  await assert.rejects(send(), /changed/);
  raw = grid("Title /repo  136 / 200k │ ‹ 2/11 ›");
  await send();
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.at(-1), "次");
});

await test("a generic launcher resolves its actual harness again before sending a control or a message", async () => {
  const script = "/node_modules/@xai-official/grok/bin/grok";
  const core = { status: { app: "node", state: "idle" }, foreground: { name: "MainThread", pid: 42, argv: ["node", script] } };
  const request = {
    app: "node",
    agentKey: "grok",
    foregroundProgram: foregroundProgram("MainThread", core.foreground.argv),
    pid: 42,
    address: "t2",
    prompt: parse(menu()),
  };
  const writes: string[][] = [];
  const controls = {
    selected: () => true,
    identify: (app: string | null | undefined, argv?: string[]) => detectFirstClassAgent({ app }, { fgArgv: argv }) || app || "",
    hc: async (args: string[]) => {
      if (args[0] === "get") return { code: 0, stdout: JSON.stringify(core) };
      if (args[0] === "read") return { code: 0, stdout: JSON.stringify({ text: menu() }) };
      writes.push(args);
      return { code: 0, stdout: "" };
    },
  };
  await sendVerifiedAction(request, { kind: "option", index: 0 }, controls);
  await assert.rejects(sendVerifiedAction(request, { kind: "message", text: "next" }, controls), /changed/);
  for (const argv of [["node", "/another-script.js"], ["node", "/other/grok"], ["pi"]]) {
    core.foreground.argv = argv;
    await assert.rejects(sendVerifiedAction(request, { kind: "option", index: 0 }, controls), /changed/);
  }
  core.foreground.argv = ["node", script];
  core.status.app = "codex";
  await assert.rejects(sendVerifiedAction(request, { kind: "option", index: 0 }, controls), /changed/);
  assert.deepEqual(writes, [["keys", "t2", "enter"]]);
});

await test("Grok sign-in stays native and an information panel closes only while its visible binding still matches", async () => {
  const login = ["Sign in with Grok      l", "Quit      q", ...frame(" Type a message…"), "Grok Build  1.0.94"].join("\n");
  assert.equal(parse(login).picker?.kind, "sign-in");
  assert.equal(parse(login).rawClean, "");
  assert.equal(parse("Connecting…\n\nctrl+q  quit").picker?.kind, "terminal-only");
  const content = [
    meter,
    " ┌───── [✗] ─┐",
    " │ Context usage  Usage limit  Session info │",
    " │ 1.3k / 256k tokens (0.52%) │",
    " │ Esc close │",
    " └──────┘",
    ...frame(),
  ].join("\n");
  const picker = parse(content).picker;
  assert.ok(picker);
  assert.equal(picker.kind, "grok-info");
  assert.equal(picker.notice, "1.3k / 256k tokens (0.52%)");
  assert.equal(promptDismissKey({ picker, approvalLines: [] }, "idle"), "escape");
  assert.equal(parse(content.replace("Esc close", "Ctrl+X close")).picker?.kind, "terminal-only");
  let screen = content;
  const sent: string[][] = [];
  const request = { app: "grok", pid: 42, address: "t2", prompt: { picker, approvalLines: [] } };
  const controls = {
    selected: () => true,
    identify: (name: string | null | undefined) => name ?? "",
    hc: async ([op, , ...keys]: string[]) => {
      if (op === "get")
        return { code: 0, stdout: JSON.stringify({ status: { app: "grok", state: "idle" }, foreground: { pid: 42, name: "grok" } }) };
      if (op === "read") return { code: 0, stdout: JSON.stringify({ text: screen }) };
      sent.push(keys);
      return { code: 0, stdout: "" };
    },
  };
  await sendVerifiedAction(request, { kind: "key", key: "escape" }, controls);
  for (screen of [content.replace("Esc close", "Ctrl+X close"), menu(), login]) {
    await assert.rejects(sendVerifiedAction(request, { kind: "key", key: "escape" }, controls), /changed/);
  }
  assert.deepEqual(sent, [["escape"]]);
});

await test("Grok accepts the first prompt on its signed-in welcome and the next prompt over an empty ghost suggestion", () => {
  const banner = ["│ Grok Build 1.0.94         │", "│ Resume session       ctrl+r │"];
  const welcome = [...banner, ...frame(), "Signed in with API key"].join("\n");
  assert.equal(parse(welcome).picker, null);
  const offline = welcome.replace(" qa-first · auto-review ", "");
  assert.equal(parse(offline).picker, null);
  assert.equal(parse(offline).activeModel, null);
  assert.equal(parse(welcome.replace("Resume session", "Other screen")).picker?.kind, "terminal-only");
  const hint = "Tab/→:accept suggestion  │  Shift+Tab:mode  │  Ctrl+x:shortcuts";
  const ghost = [...frame(" Suggested next prompt"), hint].join("\n");
  assert.equal(parse(ghost).picker, null);
  assert.equal(parse(ghost.replace(hint, "Enter:send  │  Shift+Enter/Alt+Enter:newline  │  " + hint)).picker?.kind, "terminal-only");
});

await test("Grok's stable channel badge leaves the signed-in command editor available only on its welcome screen", () => {
  const banner = ["│ Grok Build  1.0.116   │", "│ Resume session       ctrl+r  │"];
  const footer = "        Signed in with API key  │  [stable]";
  const welcome = [...banner, ...frame(), "", footer].join("\n");
  assert.equal(parse(welcome).picker, null);
  assert.equal(parse(welcome).activeModel, "qa-first");
  for (const other of [
    welcome.replace("Resume session", "Account"),
    welcome.replace("Grok Build", "Version"),
    welcome.replace("Signed in with API key", "Sign in to continue"),
    welcome + "   Confirm",
    welcome.replace("❯", "❯ draft"),
  ])
    assert.equal(parse(other).picker?.kind, "terminal-only");
});

await test("Grok's scoped shell approval binds one-time decisions to their exact command", async () => {
  const grid = [
    " ┃",
    " ┃  › Write a marker",
    " ┃  │ printf approved > marker.txt",
    " ┃  → narrow scope",
    " ┃",
    " ┃  2 (●) Yes, proceed",
    " ┃  3 (○) No, reject (type to add feedback)",
    " ┃  4 (○) Never allow: printf",
    " ┃    (○) Yes, and don't ask again for anything (always-approve mode)",
    " ┃",
    "",
    "  2/4:select  │  Tab:next option  │  →:scope  │  Ctrl+c:cancel  │  Esc:scrollback",
  ].join("\n");
  let screen = grid;
  const options = { status: "blocked", statusKind: "permission" };
  const prompt = parse(screen, options);
  assert.equal(prompt.approvalKind, "grok-permission");
  assert.deepEqual(
    requestControls(prompt.approvalKind, prompt.approvalLines).map((row) => row.key),
    ["2", "3"],
  );
  const request = { app: "grok", address: "t2", pid: 42, prompt };
  const sent: string[][] = [];
  const controls = {
    selected: () => true,
    identify: (name: string | null | undefined) => name ?? "",
    hc: async ([op, , ...keys]: string[]) => {
      if (op === "get")
        return {
          code: 0,
          stdout: JSON.stringify({ status: { app: "grok", state: "blocked", kind: "permission" }, foreground: { name: "grok", pid: 42 } }),
        };
      if (op === "read") return { code: 0, stdout: JSON.stringify({ text: screen }) };
      sent.push(keys);
      return { code: 0, stdout: "" };
    },
  };
  for (const key of ["4", "escape", "enter"]) await assert.rejects(sendVerifiedAction(request, { kind: "key", key }, controls), /changed/);
  await sendVerifiedAction(request, { kind: "key", key: "2" }, controls);
  for (screen of [
    grid.replace("marker.txt", "other.txt"),
    grid.replace("marker.txt", "marker…"),
    grid.replace("narrow scope", "wide scope"),
    grid + "\nGrok finished",
  ]) {
    await assert.rejects(sendVerifiedAction(request, { kind: "key", key: "2" }, controls), /changed/);
  }
  assert.deepEqual(sent, [["2"]]);
});

await test("Grok effort uses the exact argument picker including model-specific level names", () => {
  const screen = menu().replace(input, " /effort <level>").replace("qa-first (current)", "deep (current)").replace("qa-second", "normal");
  const picker = parse(screen).picker;
  assert.ok(picker);
  assert.equal(picker.kind, "grok-effort");
  assert.deepEqual(
    picker.options.map((o) => o.text),
    ["deep", "normal"],
  );
  assert.equal(parse(screen.replace("<level>", "deep")).picker?.kind, "terminal-only");
});
