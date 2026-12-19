import { required } from "./required.ts";
import type { Action } from "../mods/agent-chat/screen/terminal-action.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.ts";
import { confirmCommand, pickerRowAvailable, sendVerifiedAction } from "../mods/agent-chat/screen/terminal-action.ts";
import { copilotCommandBox, copilotPermissionLines, requestControls } from "../mods/agent-chat/screen/terminal-request.ts";
import { terminalEditor } from "../../../shared/terminal-editor.ts";

// Reduced from Copilot CLI 1.0.117 with two models on a local test provider.
const rule = "─".repeat(64);
const ready = " ← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab      QA Third";
const parse = (screen: string, extra = {}) => parseTerminalOutput(screen, { agentKey: "copilot", status: "idle", ...extra }).meta;
const compact = " Interactive · Manual Approval · / commands · tab next tab         demo-qa";
const editor = (value: string, footer = compact) => [rule, "❯ " + value, rule, footer].join("\n");
const timeline = " ← use sidebar · → close sidebar · ? sidebar help           QA Third";
const sideFrame = (input = "", footer = timeline) => ["╻" + "▄".repeat(48), "┃" + input, "╹" + "▀".repeat(48), footer];

await test("Copilot can report a fresh conversation before its command editor is ready", () => {
  const top = [" ● Started a fresh session. Execution mode carried forward: Interactive.", "", " /repo     Run on: This computer"];
  for (const status of [" ● Loading: 3 skills", " ◉ Loading: 1 skill"]) {
    const meta = parse([...top, ...sideFrame("", status)].join("\n"));
    assert.ok(meta.fresh);
    assert.equal(meta.picker?.kind, "terminal-only");
    assert.equal(meta.picker?.title, "Loading Copilot");
  }
  const done = parse([...top, ...sideFrame("", compact)].join("\n"));
  assert.ok(done.fresh);
  assert.equal(done.picker, null);
});

function sidebar(rows: string[], focus = false, position = 0, label = "未送信│秘密") {
  const left = ["  ←   +", " Sorted: Recent" + (focus ? " · s change" : ""), ...Array<string>(rows.length).fill("")];
  left[2 + position] = " " + "▄".repeat(30);
  left[3 + position] = "  ●  " + label;
  left[5 + position] = " " + "▀".repeat(30);
  if (focus) left[rows.length + 1] = " enter · x close · n new";
  return ["  Current   Sessions   Issues", "", ...rows]
    .map((row, i) => {
      const entry = left[i] ?? "";
      return entry.padEnd(32 - (entry.match(/[未送信秘密]/gu)?.length ?? 0)) + "│" + row;
    })
    .join("\n");
}

await test("Copilot separates the active timeline from the sidebar even with wide names and a separator inside a title", async () => {
  const body = [" ▄▄▄▄▄▄▄▄", "  ❯ 修正して       12:04", " ▀▀▀▀▀▀▀▀", " Reply 970ac / qa-copilot 確認完了 🌱", "", " /repo [⎇ main%]"];
  for (const footer of [
    timeline,
    " ← use sidebar · → close sidebar    QA Third",
    " ← use sidebar      QA Third",
    " ← use side… QA Third",
  ]) {
    const raw = sidebar([...body, ...sideFrame("", footer)]);
    const meta = parse(raw);
    assert.equal(meta.picker, null);
    assert.deepEqual(meta.approvalLines, []);
    assert.equal(meta.sessionSlot, 2);
    assert.deepEqual(meta.visibleTurn, { prompt: "修正して", reply: "Reply 970ac / qa-copilot 確認完了 🌱" });
    assert.doesNotMatch(JSON.stringify(meta), /未送信|秘密|Sorted/);
    assert.equal(terminalEditor(raw.split("\n"), "copilot")?.value, "");
  }
  assert.equal(parse(sidebar([...body, ...sideFrame()])).activeModel, "QA Third");
  const focused = sidebar([...body, ...sideFrame("", " → focus timeline · ? sidebar help     QA Third")], true);
  assert.equal(parse(focused).picker?.title, "Select session");
  assert.doesNotMatch(JSON.stringify(parse(focused)), /未送信|秘密|修正して/);
  assert.equal(terminalEditor(focused.split("\n"), "copilot"), null);
  const draft = sidebar([...body, ...sideFrame(" native draft", " Interactive · Manual Approval · # issues   QA Third")]);
  const shell = sidebar([...body, ...sideFrame(" Execute shell command", " Shell · Manual Approval   QA Third")]);
  assert.equal(parse(draft).picker?.title, "Unsent terminal input");
  assert.doesNotMatch(parse(draft).rawClean, /native draft/);
  assert.equal(parse(shell).picker?.title, "Shell mode is active");
  const help = focused.replace("→ focus timeline · ? sidebar help", "any key close help");
  const blank = sidebar(["", "", "", "", " /repo [⎇ main]  Run on: This computer", ...sideFrame()], false, 0, "Session 16");
  assert.equal(parse(blank).fresh, true);
  assert.equal(parse(blank).copilotNew, 16);
  for (const raw of [focused, help, draft, shell]) {
    const t = terminal(raw);
    await assert.rejects(t.run({ kind: "message", text: "separate" }), /changed/);
    assert.deepEqual(t.sent, []);
  }
});

await test("Copilot preserves paragraphs across monochrome, screen reader, and Vim sidebar layouts", async () => {
  const value = "今日 🌼\n本文\n\n123";
  const rows = [
    [" ❯ 今日 🌼          10:33", "   本文", "", "   123", ""],
    [" ▄▄▄▄▄▄▄▄", "  User message 今日 🌼          10:33", "               本文", "", "               123", " ▀▀▀▀▀▀▀▀"],
  ];
  for (const prompt of rows) {
    const parts = [...prompt, " Reply OK", "", " /tmp/repo [⎇ main]"];
    const mono = sidebar([...parts, rule, "❯", rule, timeline])
      .replaceAll("▄", " ")
      .replaceAll("▀", " ");
    const hidden = sidebar([...parts, ...sideFrame("", timeline)])
      .split("\n")
      .slice(1)
      .join("\n")
      .replace("│", "│  Current  Sessions");
    const reader = sidebar([...parts, ...sideFrame()])
      .replace("  ←   +".padEnd(32) + "│", " Collapse sidebar".padEnd(32) + "│")
      .replace("\n Sorted: Recent", "\n New session".padEnd(33) + "│\n Sorted: Recent");
    const vim = sidebar([...parts, ...sideFrame("", " -- INSERT -- ·" + timeline)]);
    const sample = prompt === rows[0] ? mono : reader;
    for (const grid of [sample, hidden, vim, vim + "\n" + " ".repeat(32) + "│status 日本語 ☕"]) {
      const meta = parse(grid);
      assert.equal(meta.picker, null);
      assert.equal(meta.activeModel, "QA Third", grid);
      assert.deepEqual(meta.visibleTurn, { prompt: value, reply: "Reply OK" });
      assert.doesNotMatch(meta.rawClean, /status 日本語|Sorted:|collapse sidebar/iu);
      assert.equal(terminalEditor(grid.split("\n"), "copilot")?.value, "");
    }
    const normal = vim.replace("-- INSERT --", "-- NORMAL --");
    assert.equal(parse(normal).picker?.title, "Vim normal mode");
    const t = terminal(normal);
    await assert.rejects(t.run({ kind: "message", text: "new" }), /changed/);
    assert.deepEqual(t.sent, []);
  }
});

await test("Copilot keeps Vim input, shell and navigation separate when the mode label no longer fits", () => {
  for (const color of [true, false]) {
    for (const status of ["-- INSERT -- ·  qa-copilot", "-- INSERT -- · Intera qa-copilot", "-- INSERT -- qa-copilot"]) {
      const frame = (row: string) =>
        color
          ? ["╻" + "▄".repeat(27), "┃" + row, "╹" + "▀".repeat(27)]
          : ["─".repeat(28), row.startsWith("!") ? row : "❯" + row, "─".repeat(28)];
      const raw = (row: string) => [...frame(row), " " + status].join("\n");
      assert.equal(terminalEditor(raw("").split("\n"), "copilot")?.value, "");
      assert.equal(parse(raw("")).picker, null);
      const draft = raw(" QA-入力保持");
      assert.equal(parse(draft).picker?.terminalInput, true);
      assert.doesNotMatch(JSON.stringify(parse(draft)), /QA-入力保持/);
      const normal = draft.replace("INSERT", "NORMAL");
      assert.equal(parse(normal).picker?.title, "Vim normal mode");
      assert.doesNotMatch(JSON.stringify(parse(normal)), /QA-入力保持/);
      const shell = raw(color ? " Execute shell command" : "! Execute shell command");
      assert.ok(terminalEditor(shell.split("\n"), "copilot")?.shell);
      assert.match(parse(shell).picker?.notice ?? "", /Backspace/);
    }
  }
});

await test("Copilot's monochrome screen reader uses a text prompt marker and a two-column history indent", async () => {
  const raw = [
    " Home: current tab: Current, Sessions, Issues",
    "  MCP Servers reloaded: 0 servers connected",
    "  差分 🕊️              10:20",
    "  次の行",
    "",
    "    本文",
    "",
    " Reply OK",
    "",
    rule,
    "Start of Prompt Indicator",
    rule,
    ready,
  ].join("\n");
  assert.deepEqual(parse(raw).visibleTurn, { prompt: "差分 🕊️\n次の行\n\n  本文", reply: "Reply OK" });
  assert.equal(terminalEditor(raw.split("\n"), "copilot")?.value, "");
  const partial = raw.replace("Indicator", "Indicator private");
  assert.equal(parse(partial).picker?.terminalInput, true);
  assert.doesNotMatch(JSON.stringify(parse(partial)), /private/);
  const t = terminal(partial);
  await assert.rejects(t.run({ kind: "message", text: "new" }), /changed/);
  assert.deepEqual(t.sent, []);
});

await test("Copilot distinguishes independent timeline timestamps from dates in a prompt and keeps the model with tabs hidden", () => {
  const stamp = "Dec 17, 2026, 6:50:40 PM";
  const timing = "6:50:40 PM (140ms)";
  const missingTabs = ready.replace(" · tab next tab", "");
  for (const framed of [true, false]) {
    const prefix = framed ? "  ❯ " : " ❯ ";
    const indent = " ".repeat(prefix.length);
    const prompt = [prefix + "Report", indent + stamp, "", indent + "    " + timing, indent + "    18:00:20"];
    const input = framed ? sideFrame("", missingTabs) : [rule, "❯", rule, missingTabs];
    const width = required(input[0]).length;
    for (const timed of [true, false]) {
      const turn = timed ? [...prompt, stamp.padStart(width - (framed ? 4 : 2))] : prompt;
      const body = framed ? [" ▄▄▄▄▄▄▄▄", ...turn, " ▀▀▀▀▀▀▀▀"] : [...turn, ""];
      const grid = [...body, " Reply OK", "", timed ? timing.padStart(width - 2) : "", ...input, "  first", "  second", "  last"].join(
        "\n",
      );
      const meta = parse(grid, { copilotStatusLine: true });
      assert.deepEqual(meta.visibleTurn, { prompt: "Report\n" + stamp + "\n\n    " + timing + "\n    18:00:20", reply: "Reply OK" });
      assert.equal(meta.activeModel, "QA Third");
      assert.doesNotMatch(meta.rawClean, /first|second|last/);
    }
  }
});

await test("Copilot's submitted prompt and response identify its visible sidebar session without box or time labels", () => {
  const question = "A new Japanese question 🌸";
  const answer = "A response in this tab";
  const grid = [
    " Current   Sessions   Issues",
    " ● Started a new session. Execution mode carried forward: Interactive.",
    " ● MCP Servers reloaded: 0 servers connected",
    " " + "▄".repeat(62),
    "  ❯ " + question + "         11:24",
    "    more lines",
    "",
    "    last line",
    " " + "▀".repeat(62),
    " " + answer,
    "",
    " /tmp/my repo [⎇ main%]",
    "╻" + "▄".repeat(63),
    "┃",
    "╹" + "▀".repeat(63),
    ready,
  ].join("\n");
  const { meta, messages } = parseTerminalOutput(grid, { agentKey: "copilot", status: "done" });
  assert.deepEqual(
    messages.map((m) => [m.role, m.role === "user" ? m.text : m.markdown]),
    [
      ["user", question + "\nmore lines\n\nlast line"],
      ["assistant", answer],
    ],
  );
  assert.ok(meta.fingerprint.includes(question));
  assert.ok(meta.fingerprint.includes(answer));
  assert.ok(!meta.fresh);
});

await test("Copilot identifies both halves of a short exchange but never uses shell output as the answer", () => {
  const frame = (reply: string) => [" ▄▄▄▄▄▄▄▄▄", "  ❯ はい       11:56", " ▀▀▀▀▀▀▀▀▀", " " + reply, "", editor("")].join("\n");
  assert.deepEqual(parse(frame("了解")).visibleTurn, { prompt: "はい", reply: "了解" });
  assert.equal(parse(frame("$ Shell true No Content")).visibleTurn?.reply, undefined);
  assert.equal(parse(frame("│ 了解")).visibleTurn?.reply, undefined);
});

await test("Copilot's scrollbar and local shell output leave the visible prompt and root reply identifiable", () => {
  const question = "A prompt before a command";
  const answer = "An answer before a command 🌸";
  const rows = [
    " " + "▄".repeat(61),
    "  ❯ " + question + "       16:41",
    " " + "▀".repeat(61),
    " " + answer,
    "",
    " $ Shell printf hello-one 1 line",
    " │ hello-one",
    " ✗ Shell printf hello-two; false 1 line",
    " │ hello-two",
    " $ Shell true No Content",
    "",
  ];
  const screen = [
    ...rows.map((line) => line.padEnd(63) + "┃"),
    " /tmp/my repo [⎇ main%]",
    "╻" + "▄".repeat(63),
    "┃",
    "╹" + "▀".repeat(63),
    ready,
  ];
  const { meta, messages } = parseTerminalOutput(screen.join("\n"), { agentKey: "copilot", status: "done" });
  assert.equal(meta.conversationHint, question);
  assert.ok(meta.fingerprint.includes(question));
  assert.ok(meta.fingerprint.includes(answer));
  assert.doesNotMatch(JSON.stringify(messages), /[▀▄┃]|16:41/);
});

await test("Copilot's monochrome scrollbar and pending approval stay out of the conversation fingerprint", () => {
  const content = [
    " ❯ A previous message        11:01",
    "",
    " First answer",
    "",
    " ❯ Which command?      11:02",
    "",
    " ! Write fixture · awaiting approval",
  ];
  const raw = [
    ...content.map((row, i) => row.padEnd(63) + (i < 1 ? "┃" : "█")),
    "",
    "╭──────────────╮",
    "│ Allow this?  │",
    "│ ❯ 1. Yes     │",
    "│   2. No      │",
    "╰──────────────╯",
  ].join("\n");
  const { meta, messages } = parseTerminalOutput(raw, { agentKey: "copilot", status: "blocked", statusKind: "permission" });
  assert.deepEqual(meta.visibleTurn, { prompt: "Which command?" });
  assert.doesNotMatch(JSON.stringify(messages), /[┃█]|11:02/u);
});

await test("a 28-column Copilot permission has one space before the clock on the wrapped prompt", () => {
  const border = "─".repeat(26);
  const body = [
    "Write a file",
    "╭" + "─".repeat(22) + "╮",
    "│ printf '確認'       │",
    "│ > file.txt           │",
    "╰" + "─".repeat(22) + "╯",
    "",
    "Do you want to run this",
    "command?",
    "❯ 1. Yes",
    "  2. Yes, and don't ask again for 'printf'",
    "  3. No, and tell Copilot what to do differently (Esc to stop)",
    "↑/↓ to navigate · enter to select · esc to cancel",
  ];
  const request = ["╭" + border + "╮", ...body.map((line) => "│ " + line + " │"), "╰" + border + "╯"];
  for (const timeline of [
    [" [Current]  Sessions  →", "", " ❯ QA-permission-pmo 19:28 ┃", "   no-PVDeny4".padEnd(27) + "█"],
    [
      " Current  Sessions  →",
      "",
      " " + "▄".repeat(25) + " ┃",
      "  ❯ QA-permission- 19:28   ┃",
      "    pmono-PVDeny4".padEnd(27) + "█",
      " " + "▀".repeat(25) + " ┃",
    ],
  ]) {
    const meta = parse([...timeline, "", ...request].join("\n"), { status: "blocked", statusKind: "permission" });
    assert.equal(meta.visibleTurn?.prompt.replace("\n", ""), "QA-permission-pmono-PVDeny4");
    assert.doesNotMatch(JSON.stringify(meta.fingerprint), /19:28|[┃█]/u);
    assert.deepEqual(copilotCommandBox(meta.approvalLines)?.command, ["printf '確認'", "> file.txt"]);
  }
  assert.equal(parse([" ❯ typed 19:28", "", " Fine", editor("")].join("\n")).visibleTurn?.prompt, "typed 19:28");
});

await test("a short Copilot prompt is identifiable after a resume even when a model warning follows the reply", () => {
  const prompt = [" ▄▄▄▄▄▄▄▄▄", "  ❯ 修正して       11:56", " ▀▀▀▀▀▀▀▀▀"];
  const response = "A short response";
  const warning = [
    ' ! Model "custom" is not in the built-in catalog. Using defaults for: prompt tokens (COPILOT_PROVIDER_MAX_PROMPT_TOKENS). Run copilot help',
    "   providers for configuration details.",
  ];
  const grid = [...prompt, response, ...warning, " ● MCP Servers reloaded: 0 servers connected", editor("")].join("\n");
  const { meta, messages } = parseTerminalOutput(grid, { agentKey: "copilot", status: "done" });
  assert.equal(meta.conversationHint, "修正して");
  assert.ok(meta.fingerprint.includes(response));
  assert.equal(messages[1]?.role, "assistant");
  assert.equal(messages[1].markdown, response);
  const truncated = prompt.slice(0, -1).concat(" This is not part of the question", editor("")).join("\n");
  assert.equal(parse(truncated).conversationHint, null);
});

function modelScreen(selected = 0, scope = "Session only. Copilot Fusion chooses a model; it does not change Autopilot") {
  const row = (idx: number, label: string) => ((selected === idx ? " ❯ " : "   ") + label).padEnd(63) + "┃";
  return [
    rule,
    " " + scope,
    " or Assisted Permissions. Use `/config model` for future sessions.",
    "",
    "   Recent models         ┃",
    row(0, "QA Third ✓"),
    "                         ┃",
    "   New models            ┃",
    row(1, "QA Second"),
    "                         ┃",
    "   Unavailable models    ┃",
    row(2, "claude-sonnet-5"),
    "",
    rule,
    " ❯  Search models…",
    rule,
    " ↑/↓ to navigate · shift+tab group: recommended · ctrl+r rescan providers ·",
    " ctrl+x → a add · ctrl+x → m manage · enter to select · esc to cancel",
  ].join("\n");
}
const permission = [
  "Select Permission Mode",
  "",
  "❯ 1. Manual Approval ✓         Require approval for each request",
  "  2. Assisted Permissions      Approve requests an LLM safety check deems safe; handle others according to the",
  "                               execution mode",
  "  3. Allow All                 Auto-approve all tool, path, and URL requests",
  "",
  "Assisted Permissions use a probabilistic LLM review to reduce approval prompts.",
  "",
  "1-3 to select · ↑/↓ to navigate · enter to confirm · esc to cancel",
].join("\n");

await test("Copilot highlights the selected permission scope separately from the current scope", () => {
  const screen = permission.replace("❯ 1.", "  1.").replace(" ✓", " (current)").replace("  2.", "Highlighted: 2.");
  const picker = parse(screen).picker;
  assert.equal(picker?.kind, "copilot-permissions");
  assert.equal(picker?.selectedOptionIdx, 1);
  assert.equal(picker?.options[0]?.current, true);
  assert.equal(parse(permission + "\ncustom status", { copilotStatusLine: true }).picker?.kind, "copilot-permissions");
  const config =
    " Configuration ❯ Theme\nMAINTENANCE     │ / search · enter edit · esc back\n ↑/↓ navigate · enter focus pane · / search · esc close";
  assert.equal(parse(config, { copilotStatusLine: true }).picker?.title, "Copilot dialog");
});

function terminal(initial: string, move = () => initial) {
  let screen = initial;
  const sent: string[][] = [];
  const controls = {
    selected: () => true,
    identify: (name: string | null | undefined) => name ?? "",
    hc: async ([op, , ...keys]: string[]) => {
      if (op === "get")
        return {
          code: 0,
          stdout: JSON.stringify({
            status: { state: "idle", app: "copilot" },
            foreground: { name: "MainThread", pid: 42 },
          }),
        };
      if (op === "read") return { code: 0, stdout: JSON.stringify({ text: screen }) };
      assert.equal(op, "keys");
      sent.push(keys);
      if (keys[0] === "down") screen = move();
      return { code: 0, stdout: "" };
    },
  };
  const request = { app: "copilot", address: "t1", pid: 42, prompt: parse(initial) };
  return {
    sent,
    set: (value: string) => {
      screen = value;
    },
    run: (action: Action) => sendVerifiedAction(request, action, controls),
  };
}

await test("Copilot /model exposes session-scoped choices, explicit current and unavailable rows", () => {
  const grid = modelScreen();
  const { picker, activeModel } = parse(grid);
  assert.equal(activeModel, "QA Third");
  assert.equal(required(picker).kind, "copilot-model");
  assert.deepEqual(
    required(picker).options.map((row) => [row.group, row.text, row.available]),
    [
      ["Recent models", "QA Third", true],
      ["New models", "QA Second", true],
      ["Unavailable models", "claude-sonnet-5", false],
    ],
  );
  assert.equal(required(picker).cancelLabel, "Cancel");
  const truecolor = grid.replace(rule + "\n ❯  Search models…\n" + rule, "▄".repeat(64) + "\n  ❯  Search models…\n" + "▀".repeat(64));
  assert.equal(parse(truecolor).picker?.kind, "copilot-model");
  assert.notEqual(parse(truecolor.replace("▀".repeat(64), rule)).picker?.kind, "copilot-model");
  assert.equal(parse(grid.replace("Search models…", "QA Second")).picker?.searchQuery, "QA Second");
  for (const screen of [
    modelScreen(0, "Choose the default model for future sessions."),
    grid.slice(grid.indexOf("   New models")),
    grid.replace(" ❯ QA Third", "   QA Third"),
  ]) {
    assert.equal(parse(screen).picker?.kind, "terminal-only");
  }
  assert.equal(pickerRowAvailable(parse(grid.replace("New models", "Local and self-hosted")).picker, 1), false);
  assert.equal(pickerRowAvailable(parse(grid.replace("QA Second", "QA Secon…")).picker, 1), false);
  assert.equal(pickerRowAvailable(parse("This model is not available for the active account.\n\n" + grid).picker, 0), false);
  assert.equal(parse(grid + "\n" + ready).picker, null);
  assert.equal(parse(ready).activeModel, "QA Third");
  assert.equal(parse(ready + "\nQA Fake").activeModel, null);
  assert.notEqual(parse(grid, { agentKey: "shell" }).picker?.kind, "copilot-model");
});

await test("Copilot rechecks the chosen model after moving and never selects unavailable or persistent settings", async () => {
  const good = terminal(modelScreen(), () => modelScreen(1));
  await good.run({ kind: "option", index: 1 });
  assert.deepEqual(good.sent, [["down"], ["enter"]]);
  for (const changed of [
    modelScreen(),
    modelScreen(1).replace("QA Second", "Different"),
    modelScreen(1).replace("New models", "Other models"),
    modelScreen(1, "Choose the default model for future sessions."),
    modelScreen(1).replace("Search models…", "some query"),
    ready,
  ]) {
    const t = terminal(modelScreen(), () => changed);
    await assert.rejects(t.run({ kind: "option", index: 1 }), /changed/);
    assert.deepEqual(t.sent, [["down"]]);
  }
  const t = terminal(modelScreen());
  await assert.rejects(t.run({ kind: "option", index: 2 }), /changed/);
  await assert.rejects(t.run({ kind: "message", text: "new question" }), /changed/);
  assert.deepEqual(t.sent, []);
});

await test("Copilot's nested command border stays out of the choice list without changing the verified input", () => {
  const edge = "─".repeat(196);
  const lines = [
    " Write QA",
    " " + edge,
    " ╭" + edge + "╮",
    " │ printf 'hello │ 確認' > file.txt   │",
    " │   continued   │",
    " ╰" + edge + "╯",
    "",
    " Do you want to run this command?",
    "",
    " ❯ 1. Yes",
    "   2. Yes, and don't ask again",
    "   3. No, and tell Copilot what to do differently",
    "",
    " ↑/↓ to navigate · enter to select · esc to cancel",
  ];
  const raw = ["╭" + edge + "╮", ...lines.map((s) => "│" + s + " │"), "╰" + edge + "╯"].join("\n");
  const prompt = parse(raw, { status: "blocked", statusKind: "permission" });
  assert.equal(prompt.approvalKind, "menu");
  const display = copilotPermissionLines(prompt.approvalLines);
  assert.deepEqual(display.slice(1, 6), ["", "", "printf 'hello │ 確認' > file.txt", "  continued", ""]);
  assert.deepEqual(prompt.approvalLines, lines);
  for (const button of requestControls(prompt.approvalKind, prompt.approvalLines)) {
    if (button.lineIndex != null) assert.equal(display[button.lineIndex], lines[button.lineIndex]);
  }
  const incomplete = lines.filter((line) => !line.startsWith(" ╰"));
  assert.deepEqual(copilotPermissionLines(incomplete), incomplete);
  assert.equal(copilotCommandBox(incomplete), null);
  const other = lines.map((line) => line.replace("Do you want to run this command?", "Explanation only"));
  assert.deepEqual(copilotPermissionLines(other), other);
});

await test("Copilot /permissions preserves choice consequences and sends only the live matching digit", async () => {
  const picker = parse(permission, { status: "blocked", statusKind: "permission" }).picker;
  assert.ok(picker);
  assert.equal(picker.kind, "copilot-permissions");
  assert.equal(
    picker.options[1]?.description,
    "Approve requests an LLM safety check deems safe; handle others according to the execution mode",
  );
  assert.match(picker.notice ?? "", /probabilistic LLM review/);
  assert.equal(parse(permission.replace("navigate · enter", "navigate ·\n enter")).picker?.kind, picker.kind);
  assert.equal(parse(permission.slice(permission.indexOf("  2."))).picker?.kind, "terminal-only");
  assert.equal(parse(permission).activeModel, null);
  for (let i = 0; i < 3; i++) {
    const t = terminal(permission);
    await t.run({ kind: "option", index: i });
    assert.deepEqual(t.sent, [[String(i + 1)]]);
  }
  const t = terminal(permission);
  for (const changed of [
    permission.replace("each request", "each session"),
    permission.replace("3. Allow All", "3. Another mode"),
    permission.replace("reduce approval prompts", "change defaults"),
    permission + "\n" + ready,
  ]) {
    t.set(changed);
    await assert.rejects(t.run({ kind: "option", index: 2 }), /changed/);
    assert.deepEqual(t.sent, []);
  }
});

await test("Copilot keyboard help and provider credentials stay in the native terminal", async () => {
  const form = [
    "Add provider or model",
    " › Provider name",
    "private-qa-endpoint",
    "   API key (optional)",
    "private-value",
    " enter Add and use · ctrl+s Add without switching · esc Cancel",
  ].join("\n");
  for (const screen of [
    form,
    form.slice(form.indexOf("private-qa-endpoint")),
    "  TIMELINE   ┃\n    ctrl+x      something   ┃\n↑/↓ scroll · esc close",
  ]) {
    const meta = parse(screen);
    assert.equal(meta.picker?.kind, "terminal-only");
    assert.doesNotMatch(meta.rawClean, /private-qa-endpoint|private-value/);
    const t = terminal(screen);
    await assert.rejects(t.run({ kind: "message", text: "my next message" }), /changed/);
    assert.deepEqual(t.sent, []);
  }
});

await test("Copilot's full keyboard reference can close only while the same help is visible", async () => {
  const help =
    " GLOBAL       ┃\n   /help         show full help    ┃\n   ?          show quick help  ┃\n   ctrl+c     cancel      ┃\n↑/↓ scroll · esc close";
  const picker = parse(help).picker;
  assert.ok(picker);
  assert.equal(picker.kind, "copilot-help");
  assert.match(picker.notice ?? "", /ctrl\+c  cancel/);
  assert.equal(picker.cancelLabel, "Close");
  const t = terminal(help);
  await t.run({ kind: "key", key: "escape" });
  for (const screen of [help.replace("show full help", "different help"), modelScreen(), ready]) {
    t.set(screen);
    await assert.rejects(t.run({ kind: "key", key: "escape" }), /changed/);
  }
  assert.deepEqual(t.sent, [["escape"]]);
});

await test("manual Copilot commands can put an idle terminal into a native dialog", async () => {
  const screens = [
    "╭─────────────╮\n│ Scheduled prompts │\n│ esc close   │\n╰─────────────╯",
    "╭─────────────╮\n│ Manage IDE Connection │\n│ ↑/↓ to navigate · enter/space to toggle · esc to cancel │\n│      │\n╰─────────────╯",
    rule + "\nCustom Agents\nNo custom agents found.\nn new agent · ? learn more · esc cancel\n" + rule,
    "Configuration ❯ Theme\n/ Search all configuration\n↑/↓ navigate · enter focus pane · / search · esc close",
    "No unstaged changes in your working directory.\nb branch diff · w hide whitespace · esc exit",
  ];
  for (const screen of screens) {
    assert.equal(parse(screen).picker?.kind, "terminal-only");
    const t = terminal(screen);
    await assert.rejects(t.run({ kind: "message", text: "user draft" }), /changed/);
    assert.deepEqual(t.sent, []);
    assert.equal(parse(screen + "\n" + ready).picker, null);
  }
});

await test("Copilot session lists own Enter on open and closed rows, in search, and with wrapped hints", async () => {
  const body = " Current   Sessions   Issues\n Source: All  Local  Remote\n ❯ ○ another private session\n";
  const hints =
    "/ search · ↑/↓ navigate · enter open · ←/→ change source · r refresh · x close · s sort:relevance · n new session · e environments · esc cancel";
  for (const footer of [
    hints,
    hints.replace("enter open", "enter select").replace("x close", "x delete"),
    "/ search · ↑/↓ navigate\n· enter select · r\nrefresh · x delete · s\nsort:relevance · n new\nsession · e environments\n· esc cancel",
    "Search: private query█",
    "Sea\nrch\n:\nqa█",
  ]) {
    const grid = body + footer;
    const meta = parse(grid);
    assert.equal(meta.picker?.title, "Select session", footer);
    assert.doesNotMatch(JSON.stringify(meta), /private/);
    const t = terminal(editor(""));
    t.set(grid);
    await assert.rejects(t.run({ kind: "message", text: "確認🌸" }), /changed/);
    assert.deepEqual(t.sent, []);
    assert.equal(parse(grid + "\n" + editor("")).picker, null);
  }
  const t = terminal(editor(""));
  for (const raw of ["", "Unknown panel", " / s\near\nch\n·\n↑/↓\nnav\niga\nte\n· e\nnte\nr s\nele\nct"]) {
    t.set(raw);
    await assert.rejects(t.run({ kind: "message", text: "keep this draft" }), raw ? /changed/ : /redrawing/);
  }
  assert.deepEqual(t.sent, []);
});

await test("Copilot skills keeps the search private and uses the current Escape action", async () => {
  const footer = "↑/↓ select row · / search · enter add · r refresh · esc close";
  for (const [keys, label, value] of [
    [footer, "Close", ""],
    ["enter apply · esc exit search", "Exit search", ""],
    ["enter apply · esc clear", "Clear search", "private"],
    ["enter apply ·\nesc clear", "Clear search", "private query"],
    ["enter\napply\n· esc\nexit\nsearch", "Exit search", ""],
  ] as const) {
    const grid = [
      " Skills          3/3 enabled",
      " / " + (value || "Filter by name, description, or source…"),
      " Skills list",
      ' No skills match "private".',
      "",
      " " + keys,
    ].join("\n");
    const meta = parse(grid);
    assert.equal(meta.picker?.kind, "command-panel", keys);
    assert.equal(meta.picker.cancelLabel, label);
    assert.doesNotMatch(JSON.stringify(meta), /private/);
    const t = terminal(grid);
    await assert.rejects(t.run({ kind: "message", text: "保留" }), /changed/);
    await t.run({ kind: "key", key: "escape" });
    assert.deepEqual(t.sent, [["escape"]]);
    t.set(grid.replace(" / ", " / updated "));
    await assert.rejects(t.run({ kind: "key", key: "escape" }), /changed/);
    assert.deepEqual(t.sent, [["escape"]]);
    assert.equal(parse(grid + "\n" + editor("")).picker, null);
  }
});

await test("Copilot diff, search, and comment editors keep the chat draft even at five columns", async () => {
  const commands =
    "↑/↓ navigate lines · ←/→ switch pane · t hide tree · b branch diff · w show whitespace · c comment · / search · esc exit";
  const body = "Files (3) │ test.txt\n❯ @@ -0,0 +1,2 @@\nprivate text\n";
  for (const hint of [
    commands,
    commands.replace("switch pane · t hide tree", "switch file · t show tree").replace("show whitespace", "hide whitespace"),
    "↑/↓ navigate lines · ←/→\nswitch file · b branch diff\n· c comment · / search ·\nesc exit",
    "· b b\nranch\ndiff\n· c c\nommen\nt · /\nsearc\nh ·\nesc\nexit",
    "Search: █\nenter done · esc exit search",
    "enter\ndone\n· esc\nexit\nsearc\nh",
    "enter save · esc cancel",
    "enter\nsave\n· esc\ncance\nl",
  ]) {
    const raw = body + hint;
    const meta = parse(raw, { status: "done" });
    assert.ok(meta.picker, hint);
    assert.doesNotMatch(JSON.stringify(meta), /private text/);
    const h = terminal(raw);
    await assert.rejects(h.run({ kind: "message", text: "keep this draft" }), /changed/);
    assert.deepEqual(h.sent, []);
    assert.equal(parse(raw + "\n" + editor("")).picker, null);
  }
  const diff = terminal(body + commands);
  await diff.run({ kind: "key", key: "escape" });
  for (const footer of ["enter save · esc cancel", "enter done · esc exit search", editor("")]) {
    diff.set(body + footer);
    await assert.rejects(diff.run({ kind: "key", key: "escape" }), /changed/);
  }
  assert.deepEqual(diff.sent, [["escape"]]);
});

await test("Copilot compact editors distinguish sign-in, a native draft, and an error ready for retry", async () => {
  const login =
    "Please use /login to sign in to use Copilot\n /tmp/local   Run on: This computer ctrl+e change environment\n" +
    editor("", " Interactive · Manual Approval · / commands · ? help · tab next tab");
  const draft = editor("未送信\ncontinued", " Interactive · Manual Approval · @ files/sessions · # issues       demo-qa");
  const narrow =
    "Please use /login to sign in to use Copilot\n /tmp/project\n  Run on: This computer ctrl+e change env…\n" +
    editor("", " Interactive · Manual Approval · / comma…");
  const tiny =
    "Please use /login to sign in\nto use Copilot\n /tmp/.../copilot\n  Run on: This computer ct…\n" + editor("", " Interactive");
  const minimal = "Please use /login to\nsign in to use\nCopilot\n /tmp/.../copilot\n  Run on: This com…\n" + editor("", " Interactive");
  const cropped = editor("draft", " Interacti… demo-qa");
  assert.equal(parse(login).picker?.title, "Sign in to Copilot");
  assert.equal(parse(narrow).picker?.title, "Sign in to Copilot");
  assert.equal(parse(tiny).picker?.title, "Sign in to Copilot");
  assert.equal(parse(minimal).picker?.title, "Sign in to Copilot");
  assert.equal(parse(cropped).picker?.title, "Unsent terminal input");
  assert.equal(parse(draft).picker?.title, "Unsent terminal input");
  assert.doesNotMatch(parse(draft).rawClean, /未送信/);
  for (const screen of [login, draft, narrow, tiny, minimal, cropped]) {
    const t = terminal(screen);
    await assert.rejects(t.run({ kind: "message", text: "new draft" }), /changed/);
    assert.deepEqual(t.sent, []);
  }
  const next = parse(login + "\n ✗ Provider error\n /tmp/test\n" + editor(""), { status: "error" });
  assert.equal(next.activeModel, "demo-qa");
  assert.equal(next.picker, null);
  assert.deepEqual(next.approvalLines, []);
});

await test("Copilot's truecolor editor keeps drafts, shell input and completions out of chat sends", async () => {
  const framed = (rows: string[], status = ready) =>
    ["╻" + "▄".repeat(72), ...rows.map((s) => (s ? "┃ " + s : "┃")), "╹" + "▀".repeat(72), status].join("\n");
  const shell = framed(["Execute shell command"], " ← open sidebar · Shell · Manual Approval · / commands · esc exit shell mode");
  const typed = framed(["pwd"], " Shell · Manual Approval        QA Third");
  const login =
    "Please use /login to sign in to use Copilot\n /tmp/test   Run on: This computer ctrl+e change environment\n" + framed([""]);
  const draft = framed(["private", "続き"], " Interactive · Manual Approval · @ files/sessions · # issues   QA Third");
  const partial = framed(["", "private", ""]);
  const streaming = framed(["private"], " ● Working · 181 B ctrl+c interrupt · ctrl+enter enqueue   QA Third");
  const command =
    "┃ ❯ /add-dir    Allow file access\n" + framed(["/add-dir"], " Interactive · Manual Approval · /help show help     QA Third");
  assert.equal(parse(framed([""])).picker, null);
  assert.equal(parse(shell).picker?.title, "Shell mode is active");
  assert.equal(parse(typed).picker?.title, "Shell mode is active");
  assert.equal(parse(login).picker?.title, "Sign in to Copilot");
  assert.equal(parse(command).picker?.kind, "copilot-command");
  const unmatched = framed(["/Review:qa_call"], " Interactive · Manual Approval · /help show help     QA Third");
  const shown = parse(unmatched, { status: "idle" });
  assert.equal(shown.picker?.cancelLabel, "Clear command");
  assert.doesNotMatch(JSON.stringify(shown), /Review:qa_call/);
  for (const sample of [unmatched.replace("/Review:qa_call", "/Review:qa_call arguments"), typed.replace("pwd", "/Review:qa_call")]) {
    assert.notEqual(parse(sample, { status: "idle" }).picker?.cancelLabel, "Clear command");
  }
  assert.notEqual(parse(unmatched, { status: "working" }).picker?.cancelLabel, "Clear command");
  for (const raw of [draft, partial, streaming]) {
    const meta = parse(raw, { status: raw === streaming ? "working" : "done" });
    assert.equal(meta.picker?.terminalInput, true);
    assert.doesNotMatch(JSON.stringify(meta), /private|続き/);
  }
  const tiny = "╻▄▄▄▄\n┃ 入\n┃ 力\n┃ 🌸\n┃\n╹▀▀▀▀\n   …";
  const cut = "┃ hidden draft\n╹▀▀▀▀▀▀▀▀\n Interactive";
  for (const raw of [tiny, cut]) {
    assert.equal(parse(raw).picker?.title, "Prompt partly hidden");
    assert.doesNotMatch(parse(raw).rawClean, /hidden draft|🌸/);
  }
  for (const raw of [draft, partial, streaming, shell, typed, login, command, unmatched, tiny, cut]) {
    const t = terminal(raw);
    await assert.rejects(t.run({ kind: "message", text: "separate" }), /changed/);
    assert.deepEqual(t.sent, []);
  }
});

await test("Copilot protects native text while streaming even when the footer loses the progress label", async () => {
  for (const footer of [
    " ● Working · 181 B ctrl+c interrupt · ctrl+enter enqueue           demo-qa",
    " ◎ Working · 1.4 KiB ctrl+c interrupt · ctrl+enter enqueue",
    " ◉ Wor ctrl+c interrupt · ctrl+enter enqueue",
    " ◎  ctrl+c interrupt · ctrl+enter enqueue",
    "  ctrl+c interrupt · ctrl+ent",
    "  ctrl+c     · c",
    "  ctrl+c",
  ]) {
    const raw = editor("unsent\n  改行", footer);
    const meta = parse(raw, { status: "working" });
    assert.equal(meta.picker?.terminalInput, true, footer);
    assert.doesNotMatch(JSON.stringify(meta), /unsent|改行/);
    assert.equal(parse(editor("", footer), { status: "working" }).picker, null);
    const t = terminal(raw);
    await assert.rejects(t.run({ kind: "message", text: "separate" }), /changed/);
    assert.deepEqual(t.sent, []);
  }
  for (const [width, footer] of [
    [9, " In… de…"],
    [7, " I… d…"],
    [7, "  ctrl"],
    [5, "  ct"],
    [4, ""],
  ] as const) {
    const raw = editor("Q\n  A", footer).replaceAll(rule, "─".repeat(width));
    const meta = parse(raw);
    assert.equal(meta.picker?.kind, "terminal-only", footer);
    assert.doesNotMatch(meta.rawClean, /❯ Q/);
    await assert.rejects(terminal(raw).run({ kind: "message", text: "separate" }), /changed/);
  }
});

await test("monochrome and screen reader command rows identify the active Copilot selection", async () => {
  for (const [mark, input, next] of [
    ["█ ❯ ", "❯ ", "┃   "],
    ["Current selection: ", "Start of Prompt Indicator ", "  "],
  ] as const) {
    const screen = [
      mark + "/add-dir    Allow file access",
      next + "/after      Schedule a prompt",
      rule,
      input + "/add-dir",
      rule,
      " Interactive · Manual Approval · /help show help      QA",
    ].join("\n");
    const picker = required(parse(screen).picker);
    assert.equal(picker.kind, "copilot-command");
    assert.equal(picker.selectedCommand, "/add-dir");
    const t = terminal(screen);
    t.set(screen.replace(mark + "/add-dir", mark + "/agent"));
    await assert.rejects(t.run({ kind: "key", key: "escape" }), /changed/);
    assert.deepEqual(t.sent, []);
  }
});

await test("Copilot configuration rows retain the highlighted subcommand without the slash help hint", async () => {
  for (const mode of ["color", "mono", "reader"]) {
    const choices = ["model", "plan-model", "model", "modelProviderId", "footer.showModelEffort", "planModel"];
    const menu = (selected: number, sparse = false) => {
      const items = sparse ? ["modelProviderId", "planModelProviderId"] : choices;
      const rows = items.map((name, i) => {
        const border = sparse ? " " : mode === "mono" && i !== 5 ? "█" : "┃";
        const marker = mode === "reader" ? (i === selected ? "Current selection: " : "  ") : border + (i === selected ? " ❯ " : "   ");
        return marker + "/config " + name + "  Model setting";
      });
      while (rows.length < 6) rows.push("");
      const prompt = mode === "reader" ? "Start of Prompt Indicator " : "❯ ";
      return [
        ...rows,
        rule,
        prompt + (sparse ? "/config modelprovid" : "/config model [value]"),
        rule,
        " Interactive · Manual Approval · @ files/sessions · # issues    QA",
      ].join("\n");
    };
    for (const [i, name] of choices.entries()) {
      const screen = menu(i);
      const picker = required(parse(screen).picker);
      assert.equal(picker.kind, "copilot-command", mode + i);
      assert.equal(picker.selectedCommand, "/config " + name);
      const clipped = screen.replace("@ files/sessions · # issues    QA", "@ fil… qa-model");
      assert.equal(parse(clipped).picker?.selectedCommand, picker.selectedCommand);
      const t = terminal(screen);
      await t.run(confirmCommand("/config model", "idle"));
      assert.deepEqual(t.sent, name === "model" ? [["enter"]] : [], mode + i);
      t.set(menu(i === 1 ? 0 : 1));
      await assert.rejects(t.run({ kind: "key", key: "escape" }), /changed/);
    }
    const partial = menu(0, true);
    assert.equal(parse(partial).picker?.selectedCommand, "/config modelProviderId");
    assert.equal(
      parse(partial.replace("@ files/sessions · # issues    QA", "@ fil… qa-model")).picker?.selectedCommand,
      "/config modelProviderId",
    );
    const t = terminal(partial);
    await t.run({ kind: "key", key: "escape" });
    assert.deepEqual(t.sent, [["end", "ctrl+u"]]);
    const output = partial.replace(/^.*\/config planModelProviderId .*$/mu, "  Previous response");
    assert.equal(parse(output).picker?.kind, "terminal-only");
    const conflict = menu(0).replace(/^.*(\/config plan-model  .*)$/mu, (mode === "reader" ? "Current selection: " : "█ ❯ ") + "$1");
    assert.equal(parse(conflict).picker?.kind, "terminal-only");
  }
});

await test("a wrapped Copilot screen reader selection occupies one completion slot", () => {
  const rows = ["/add-dir", "/after", "/agent", "/ahp", "/allow-all", "/app"];
  for (const [selected, name] of rows.entries()) {
    const menu = [
      ...rows.map((command, i) => (selected === i ? "Current          " + command + "\nselection:" : "  " + command)),
      rule,
      "Start of Prompt Indicator " + name,
      rule,
      " Interactive · Manual Approval · /help… qa-model",
    ].join("\n");
    assert.equal(parse(menu).picker?.selectedCommand, name);
    assert.equal(parse(menu.replace("selection:", "other")).picker?.selectedCommand, undefined);
  }
});

await test("Copilot inline completions need an explicit cancellation of the same command menu", async () => {
  const narrow = [
    "┃ ❯/add-dir",
    "┃  /after",
    "┃  /agent",
    "╻" + "▄".repeat(27),
    "┃ /add-dir",
    "╹" + "▀".repeat(27),
    " Interactive     qa-copilot",
  ].join("\n");
  const inline = terminal(narrow);
  assert.equal(parse(narrow).picker?.cancelLabel, "Clear command");
  assert.equal(parse(narrow.replace("┃ ❯/add-dir", "")).picker?.kind, "terminal-only");
  await inline.run({ kind: "key", key: "escape" });
  assert.deepEqual(inline.sent, [["end", "ctrl+u"]]);
  const screen =
    "┃ ❯ /add-dir       Allow file access\n┃   /after       Schedule\n" +
    editor("/add-dir", " Interactive · Manual Approval · /help show help                   demo-qa");
  const t = terminal(screen);
  assert.equal(parse(screen).picker?.cancelLabel, "Clear command");
  await assert.rejects(t.run({ kind: "key", key: "enter" }), /changed/);
  t.set(screen.replaceAll("/add-dir", "/after"));
  await assert.rejects(t.run({ kind: "key", key: "escape" }), /changed/);
  t.set(editor("note"));
  await assert.rejects(t.run({ kind: "key", key: "escape" }), /changed/);
  assert.deepEqual(t.sent, []);
  t.set(screen);
  await t.run({ kind: "key", key: "escape" });
  assert.deepEqual(t.sent, [["end", "ctrl+u"]]);
});

await test("Copilot Vim normal mode retains the model and does not receive a chat draft", async () => {
  const normal = "-- NORMAL -- · " + ready.trim().replace("/ commands · ", "");
  const insert = "-- INSERT -- · " + ready.trim();
  assert.equal(parse(normal).picker?.kind, "terminal-only");
  assert.equal(parse(normal).activeModel, "QA Third");
  assert.equal(parse(insert).picker, null);
  assert.equal(parse(insert).activeModel, "QA Third");
  const t = terminal(normal);
  await assert.rejects(t.run({ kind: "message", text: "user draft" }), /changed/);
  assert.deepEqual(t.sent, []);
});
