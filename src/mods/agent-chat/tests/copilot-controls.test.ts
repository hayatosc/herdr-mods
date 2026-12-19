import { required } from "./required.ts";
import type { Action } from "../mods/agent-chat/screen/terminal-action.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.ts";
import { pickerRowAvailable, sendVerifiedAction } from "../mods/agent-chat/screen/terminal-action.ts";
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
