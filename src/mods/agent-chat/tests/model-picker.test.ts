import { required } from "./required.ts";
import type { Action } from "../mods/agent-chat/screen/terminal-action.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { terminalEditor } from "../../../shared/terminal-editor.ts";
import { displayColumns } from "../../../shared/text-columns.ts";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.ts";
import { sessionTelemetry } from "../mods/agent-chat/screen/model-picker.ts";
import { pickerPageSteps, pickerRowAvailable, promptDismissKey, sendVerifiedAction } from "../mods/agent-chat/screen/terminal-action.ts";

const pi = [
  "Previous conversation",
  "─────────────────────────────",
  "Only showing models from configured providers.",
  ">",
  "  ✓ alpha/v1 (Alpha Lab) [first/provider]",
  "→   beta/v2 (Beta Lab)",
  "[second/provider]",
  "    gamma (Gamma) [second/provider]",
  "  (6/18)",
  "  Model Name: Beta Lab",
  "  Model catalogs refreshed.",
  "  Enter to select · Ctrl+S to",
  "set as default ·",
  "Escape/Ctrl+C to cancel",
  "─────────────────────────────",
  "/tmp/project",
  "0.0%/128k (auto)       (first/provider) alpha/v1",
];
const codex = [
  "Select Model and Effort",
  "  1. GPT-6.2-Sol (current)  Fast, go-to model.",
  "› 2. GPT-6.2-Astra          Another model.",
  "↓",
  "  enter select · esc back",
];
const reasoning = [
  "  Select Reasoning Level for GPT-6.2-Astra",
  "",
  "› 1. Low (default)    Fast responses",
  "  2. Medium           Balances speed and reasoning",
  "  3. High             Greater depth",
  "  enter default · s session · esc back",
];
const claude = [
  "Select model",
  "Your pick is the default for new sessions.",
  "❯ 1. Default (recommended) ✔  Use the default model (currently Opus 5.5)",
  "  2. Fable                    Fable 5.2 · Most capable for your hardest",
  "                              and longest tasks",
  "  3. Sonnet                   Sonnet 5.5 · Efficient for routine tasks",
  "",
  "◐ Medium effort (default) ←/→ to adjust",
  "",
  "s to use this session only · Enter to save · Esc to cancel",
];

const parse = (lines: string[], app: string) => parseTerminalOutput(lines.join("\n"), { agentKey: app }).meta;

await test("window usage comes from the harness's live footer, not percentages in conversation or limits", () => {
  for (const agent of ["pi", "claude", "codex", "antigravity", "opencode", "custom"]) {
    assert.equal(parse(["The suite passed 92% (test data).", "The example uses 23%/128k in the UI."], agent).context, null);
  }
  assert.equal(parse(["6.7K (3%)  ctrl+p commands"], "opencode").context, "6.7K (3%)");
  assert.equal(parse(["Opus 5.5 │ 36% (72k/200k)"], "claude").context, "36% (72k/200k)");
  assert.equal(parse(["GPT-6.2-Astra high · /work · Context 45% used"], "codex").context, "Context 45% used");
  assert.equal(parse(["72% context left · ? for shortcuts"], "codex").context, "72% context left");
  assert.equal(parse(["› test", "", "  main", "  Context 10%", "  used", "           ⚠ 1"], "codex").context, "Context 10% used");
  assert.equal(
    parse(["› test", "", "  /tmp/repo · Context 57% left · main", "  ← for agents · ? for shortcuts"], "codex").context,
    "Context 57% left",
  );
  assert.equal(parse(["› test", "", "             100% context left · ⚠ 1 warning · f2 to view"], "codex").context, "100% context left");
  assert.equal(parse([" /work │ 5h 100% (resets 15:00)"], "agy").context, null);
  assert.equal(parse(["0.0%/128k (auto)    beta/v2", "The next turn has started."], "pi").context, null);
});

await test("Pi's context, cache-hit percentage, cost, routed model and unknown usage stay independent", () => {
  for (const [stats, expected] of [
    ["27.5%/128k (auto)", "27.5%/128k"],
    ["↑4.2k ↓123 R1.2k W3 CH92.0% $0.000 (sub) 3.0%/200k", "3.0%/200k"],
    ["?/128k", "?/128k"],
    ["?/128k (auto) • xp", "?/128k"],
  ]) {
    const visible = parse(["/work", stats + "     (lab) router • medium → served/model", "⚡ 19.2 tok/s"], "pi");
    assert.equal(visible.context, expected);
    assert.equal(visible.activeModel, "router • medium");
    assert.equal(visible.modelProvider, "lab");
  }
});

await test("Pi's cropped model and context do not overwrite the recorded name or invent a context limit", () => {
  for (const text of ["30.6%/16k (auto)  d", "30.6%/16k (auto)  de", "30.6%/16k (auto)  demo-", "30.6%/16..."]) {
    const line = "─".repeat(text.length);
    const meta = parse([line, "", line, "/work", text], "pi");
    const current = sessionTelemetry(meta, { model: "demo-qa", provider: "localdemo" });
    assert.equal(current.model, "demo-qa");
    assert.equal(current.modelProvider, "localdemo");
    assert.equal(current.context, text.endsWith("...") ? null : "30.6%/16k");
  }
});

await test("a live window reading wins over totals and a changed model or provider invalidates older usage", () => {
  const live = { activeModel: "Alpha", modelProvider: "first", context: "12%/128k" };
  const full = sessionTelemetry(live, { model: "alpha", provider: "first", context: "52K tokens total" });
  assert.equal(full.context, live.context);
  assert.equal(sessionTelemetry({ ...live, context: null }, null, full).context, "52K tokens total");
  const switched = sessionTelemetry({ ...live, context: null, activeModel: "Beta" }, null, full);
  assert.equal(switched.context, null);
  assert.equal(sessionTelemetry({}, null, switched).context, null);
  assert.equal(sessionTelemetry({ ...live, context: null, modelProvider: "second" }, null, full).context, null);
  assert.equal(sessionTelemetry({ activeModel: "Beta" }, { model: "Alpha", context: "$0.120" }).context, null);
});

async function dispatch(shown: string[], fresh: string[], app: string, choice: number | Action, moved = fresh) {
  const writes: string[][] = [];
  const hc = async (args: string[]) => {
    if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ foreground: { pid: 1, name: app } }) };
    if (args[0] === "read") return { code: 0, stdout: JSON.stringify({ text: (writes.length ? moved : fresh).join("\n") }) };
    writes.push(args);
    return { code: 0, stdout: "" };
  };
  const request = { address: "fixture/t2", app, pid: 1, prompt: parse(shown, app) };
  const action: Action = typeof choice === "number" ? { kind: "option", index: choice } : choice;
  await sendVerifiedAction(request, action, { hc, selected: () => true, identify: (app: string | null | undefined) => app ?? "" });
  return writes.flatMap((args) => args.slice(2));
}

await test("Pi keeps provider, checked model, viewport cursor and wrapped rows independent", async () => {
  const { picker, activeModel } = parse(pi, "pi");
  assert.equal(parse(pi, "pi").modelProvider, "first/provider");
  assert.equal(activeModel, "alpha/v1");
  assert.deepEqual(
    required(picker).options.map((o) => [o.provider, o.text, o.current]),
    [
      ["first/provider", "alpha/v1", true],
      ["second/provider", "beta/v2", false],
      ["second/provider", "gamma", false],
    ],
  );
  assert.equal(required(picker).selectedOptionIdx, 1);
  assert.deepEqual([required(picker).position, required(picker).total], [6, 18]);
  const moved = pi.map((line) => line.replace("→   beta/v2", "    beta/v2").replace("    gamma", "→   gamma").replace("(6/18)", "(7/18)"));
  assert.deepEqual(await dispatch(pi, pi, "pi", 2, moved), ["down", "enter"]);
  assert.deepEqual(await dispatch(pi, pi, "pi", { kind: "page", key: "down" }), ["down", "down", "down"]);
  const shifted = pi.map((line) => line.replace("gamma (Gamma)", "delta (Delta)"));
  await assert.rejects(dispatch(pi, shifted, "pi", 2), /changed/);
  assert.equal(parse(["0.0%/128k (auto)    beta/v2"], "pi").activeModel, "beta/v2");
});

await test("Codex opens model then effort and applies the choice to this session", async () => {
  assert.equal(parse(codex, "codex").model, "GPT-6.2-Sol");
  assert.deepEqual(await dispatch(codex, codex, "codex", 1), ["enter"]);
  const moved = reasoning.map((line) => line.replace("› 1.", "  1.").replace("  3.", "› 3."));
  assert.deepEqual(await dispatch(reasoning, reasoning, "codex", 2, moved), ["down", "down", "s"]);
  const subpage = reasoning.map((line) => line.replace("High ", "More reasoning… "));
  const movedToSubpage = subpage.map((line) =>
    line.replace("› 1.", "  1.").replace("  3.", "› 3.").replace("enter default · s session", "enter select"),
  );
  assert.deepEqual(await dispatch(subpage, subpage, "codex", 2, movedToSubpage), ["down", "down", "enter"]);
  await assert.rejects(dispatch(reasoning, reasoning, "codex", 2, reasoning), /changed/);
  assert.equal(parse(["GPT-6.2-Astra high · /tmp/project"], "codex").activeModel, "GPT-6.2-Astra high");
});

await test("Codex pages by native arrows and keeps the unnumbered rows after shortcut nine selectable", async () => {
  const last = [
    "  Select Model and Effort",
    "↑",
    "  8. Model eight  An explanation",
    "                  that wraps.",
    "  9. Model nine",
    "      Model ten  Fast",
    "      Model eleven",
    "›     Model twelve",
    "  enter select · esc back",
  ];
  const picker = required(parse(last, "codex").picker);
  assert.deepEqual(
    picker.options.map((o) => o.text),
    ["Model eight", "Model nine", "Model ten", "Model eleven", "Model twelve"],
  );
  assert.equal(picker.selectedOptionIdx, 4);
  assert.equal(pickerPageSteps(picker, "down"), 0);
  assert.deepEqual(await dispatch(codex, codex, "codex", { kind: "page", key: "down" }), ["pagedown"]);
  assert.deepEqual(await dispatch(last, last, "codex", { kind: "page", key: "up" }), ["pageup"]);
  const moved = last.map((row) => row.replace("›     Model twelve", "      Model twelve").replace("      Model ten", "›     Model ten"));
  assert.deepEqual(await dispatch(last, last, "codex", 2, moved), ["up", "up", "enter"]);
  await assert.rejects(dispatch(last, last, "codex", { kind: "page", key: "down" }), /changed/);
  await assert.rejects(dispatch(last, moved, "codex", { kind: "page", key: "up" }), /changed/);
  await assert.rejects(
    dispatch(
      last,
      last.filter((row) => row !== "↑"),
      "codex",
      { kind: "page", key: "up" },
    ),
    /changed/,
  );
});

await test("Claude applies a session-only choice and ignores wrapped option descriptions", async () => {
  const {
    picker,
    approvalLines: [],
  } = parse(claude, "claude");
  assert.equal(required(picker).options.length, 3);
  const moved = claude.map((line) => line.replace("❯ 1.", "  1.").replace("  3.", "❯ 3."));
  assert.deepEqual(await dispatch(claude, claude, "claude", 2, moved), ["down", "down", "s"]);
  assert.equal(required(picker).adjustment, "effort");
  assert.deepEqual(await dispatch(claude, claude, "claude", { kind: "key", key: "right" }), ["right"]);
  const adjusted = claude.map((line) => line.replace("Medium effort", "High effort"));
  await assert.rejects(dispatch(claude, adjusted, "claude", { kind: "key", key: "enter" }), /changed/);
  assert.equal(parse(["⎿  Set model to Sonnet 5.5 for this session only"], "claude").model, "Sonnet 5.5");
  assert.equal(parse(["I considered using gpt-6 or claude-sonnet-4."], "claude").model, null);
});

await test("Claude's newest model confirmation supersedes an older named model, including custom providers", () => {
  const older = "  ⎿  Set model to Haiku 5.5 for this session only with medium effort";
  for (const suffix of [" and saved as your default for new sessions", " for this session only with medium effort", ""]) {
    const model = "qa/claude-local:2";
    const meta = parse([older, "❯ /model " + model, "  ⎿  Set model to " + model + suffix], "claude");
    assert.equal(meta.activeModel, model);
    assert.equal(sessionTelemetry(meta, { model: "Haiku 5.5", context: "8%" }).context, null);
  }
  assert.equal(parse([older, "  ⎿  Switched to plan mode"], "claude").activeModel, "Haiku 5.5");
  assert.equal(parse([older, "  ⎿  Set model to unknown…"], "claude").activeModel, null);
  assert.equal(parse(["● Set model to qa-local"], "claude").activeModel, null);
});

await test("Claude's wide and wrapped model footers keep the session binding and never count effort as a choice", async () => {
  for (const [effort, controls] of [
    ["● High effort (default) ←/→ to adjust", "↑/↓ to navigate · s to use this session only · Enter to save · Esc to cancel"],
    ["● High effort (default) ←/→ to\nadjust", "s to use this session only ·\nEnter to save · Esc to cancel"],
    ["● High effort\n(default) ←/→ to\nadjust", "s to use this session\nonly · Enter to save\n· Esc to cancel"],
  ] as const) {
    const grid = [...claude.slice(0, 7), ...effort.split("\n"), "", ...controls.split("\n")];
    const picker = required(parse(grid, "claude").picker);
    assert.equal(picker.options.length, 3);
    assert.equal(picker.selectedOptionIdx, 0);
    assert.equal(picker.adjustment, "effort");
    assert.equal(picker.cancelLabel, "Cancel");
    assert.deepEqual(await dispatch(grid, grid, "claude", 0), ["s"]);
    const moved = grid.map((line) => line.replace("❯ 1.", "  1.").replace("  3.", "❯ 3."));
    assert.deepEqual(await dispatch(grid, grid, "claude", 2, moved), ["down", "down", "s"]);
    const clipped = grid.map((line) => line.replace("Sonnet   ", "Sonn…    "));
    assert.equal(pickerRowAvailable(parse(clipped, "claude").picker, 2), false);
  }
});

await test("a dismissed native model picker cannot become the next approval", () => {
  const closed = [
    ...claude,
    "Selection cancelled.",
    "Do you want to allow the operation?",
    "❯ 1. Yes",
    "  2. No",
    "Enter to confirm · Esc to cancel",
  ];
  assert.equal(parse(closed, "claude").picker, null);
  assert.equal(parse([...pi, "A later message."], "pi").picker, null);
});

const agy = [
  "Antigravity CLI 1.5.13",
  "Gemini 4 Neon (Medium)",
  "~/project",
  ">",
  "──────────────────────",
  "Switch Model",
  "  Search: ",
  "",
  "  Gemini 4 Neon      (current)",
  "> Orchestrator",
  "  Claude Opus 5.5",
  "",
  "  Planner    [Neon]    Carbon    Argon",
  "",
  "Keyboard: ↑/↓ Navigate   ←/→/tab Planner   enter Select   esc Go Back",
  "                                              Gemini 4 Neon · medium",
];

await test("Antigravity 1.5.25 keeps Planner and Executor fields out of the model list", async () => {
  const live = [
    "    ▄▀▀▄  Antigravity CLI 1.5.25",
    "   ▀▀▀▀▀  account@example.test (Google AI Pro)",
    "  ▀▀▀▀▀▀  Orchestrator (Neon)",
    "  ▄▀  ▀▄  /tmp/project",
    "Switch Model",
    "",
    "  Search:",
    "          ────────────────────",
    "",
    "  Gemini 4 Neon",
    "  Gemini 4 Carbon",
    "  Gemini 4 Hydrogen",
    "> Orchestrator  (current)",
    "  Claude Opus 5.5",
    "  Claude Sonnet 5.5",
    "",
    "▸ Planner   ◂ [Gemini 4 Neon] ▸      1 of 3    Effort    ●━━━━━◉────○    high",
    "  Executor     Gemini 4 Hydrogen     1 of 3    Effort    ●━━━━━◉────○    high",
    "Keyboard: ↑/↓ Navigate  ←/→ Planner  tab Next Field  enter Select  esc Go Back",
    "",
    " READY │  Orchestrator (Neon)                0 │ 󱙺 0 │  0 │ 󰦜 OFF",
    " .../project 󱑀 5h ▰▰▰▰ 100% Resets 12:30pm │ 7d ▰▰▰▰ 100%",
  ];
  const seen = parse(live, "agy");
  assert.equal(seen.model, "Orchestrator (Neon)");
  assert.equal(seen.picker?.options.length, 6);
  assert.equal(seen.picker?.adjustment, "Planner");
  assert.equal(seen.picker?.details?.length, 2);
  assert.deepEqual(await dispatch(live, live, "antigravity", { kind: "key", key: "tab" }), ["tab"]);
});

await test("Antigravity changes the highlighted model and planner before applying its persistent selection", async () => {
  const seen = parse(agy, "antigravity");
  assert.equal(seen.picker?.adjustment, "Planner");
  assert.equal(seen.picker?.selectedOptionIdx, 1);
  assert.deepEqual(
    seen.picker?.options.map((o) => o.text),
    ["Gemini 4 Neon", "Orchestrator", "Claude Opus 5.5"],
  );
  assert.deepEqual(await dispatch(agy, agy, "antigravity", 2), ["down"]);
  assert.deepEqual(await dispatch(agy, agy, "antigravity", { kind: "key", key: "right" }), ["right"]);
  assert.deepEqual(await dispatch(agy, agy, "antigravity", { kind: "key", key: "enter" }), ["enter"]);
  await assert.rejects(
    dispatch(
      agy,
      agy.map((l) => l.replace("[Neon]    Carbon", "Neon    [Carbon]")),
      "antigravity",
      { kind: "key", key: "enter" },
    ),
    /changed/,
  );
  assert.equal(parse(["└  Model set to Orchestrator (Carbon)"], "agy").activeModel, "Orchestrator (Carbon)");
});

await test("Antigravity's signed-out screen blocks chat and offers terminal sign-in", async () => {
  const login = [
    " Welcome to the Antigravity CLI. You are currently not signed in.",
    "",
    "Select login method:",
    "> 1. Google OAuth",
    "  2. Use a Google Cloud project",
    "",
    "↑/↓ Navigate · enter Select",
  ];
  assert.equal(parse(login, "antigravity").picker?.kind, "sign-in");
  await assert.rejects(dispatch(login, login, "antigravity", { kind: "message", text: "/model" }), /changed/);
  await assert.rejects(dispatch(login, login, "antigravity", { kind: "key", key: "enter" }), /changed/);
  assert.equal(parse([...login, "Signed in.", ">"], "antigravity").picker, null);
});

await test("OpenCode crops the modal against underlying chat and skips non-selectable provider headings", async () => {
  const dialog = [
    "     Search models                esc",
    "",
    "     Loopback QA",
    " ┃   Iris Small",
    "     Iris Large",
    "",
    "     Free",
    "   ▪ Tidepool Alpha Free",
    "┃    Another model",
    "",
    "     favorite ctrl+f",
  ];
  const p = parse(dialog, "opencode").picker;
  assert.equal(required(p).selectedOptionIdx, 0);
  assert.deepEqual(
    required(p).options.map((o) => [o.text, o.provider, o.current]),
    [
      ["Iris Small", "Loopback QA", false],
      ["Iris Large", "Loopback QA", false],
      ["Tidepool Alpha Free", "Free", true],
      ["Another model", "Free", false],
    ],
  );
  const moved = dialog.map((line) => line.replace(" ┃   Iris Small", "     Iris Small").replace("     Iris Large", " ┃   Iris Large"));
  assert.deepEqual(await dispatch(dialog, dialog, "opencode", 1, moved), ["down", "enter"]);
  assert.equal(parse(["  ┃  Build · Iris Large Loopback QA"], "opencode").activeModel, "Iris Large Loopback QA");
});

await test("OpenCode model labels come from the framed status even when the agent and provider names are hidden", () => {
  const input = "draft · private";
  for (const [mode, model] of [
    ["QA Demo", "QA Demo"],
    ["QA Two · medium", "QA Two · medium"],
    ["Shell", null],
  ] as const) {
    const lines = [" ┃", " ┃ " + input, " ┃", " ┃ " + mode, " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀", " /…/sim/test"];
    const meta = parse(lines, "opencode");
    assert.equal(meta.activeModel, model);
    assert.ok(!JSON.stringify(meta).includes("private"));
  }
  const full = ["  ┃", "  ┃  " + input, "  ┃", "  ┃  Plan · QA Two Local · medium", "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀", "  ctrl+p commands"];
  assert.equal(parse(full, "opencode").activeModel, "QA Two Local · medium");
});

await test("OpenCode keeps a filtered dialog private when hc joins the search, results and underlying conversation", () => {
  const columns = 64;
  const footer = ["  ┃", "  ┃", "  ┃  Build · QA Two", "  ╹" + "▀".repeat(columns - 5), "  /repo   shift+tab agents  ctrl+p commands"];
  const panel = ["  ┃  QA 039     private-filter                 esc", "  ┃", "                No results found", ""];
  for (const reply of ["    Prior answer", "    受信しました 🍀"]) {
    const pad = (line: string) => line + " ".repeat(columns - displayColumns(line));
    const painted = [reply, ...panel, "  ┃"];
    const history = ["  ┃", "  ┃  earlier message", "  ┃", "", reply, "", "  ┃"].map(pad).join("").trimEnd();
    for (const value of ["", "my draft"]) {
      const closed = [history, "  ┃  " + value, ...footer.slice(1)];
      assert.equal(terminalEditor(closed, "opencode", { columns })?.value, value);
      const { meta } = parseTerminalOutput(closed.join("\n"), { agentKey: "opencode", columns, status: "idle" });
      assert.equal(Boolean(meta.picker), !!value);
      assert.doesNotMatch(meta.rawClean, /my draft/);
    }
    for (const top of [painted, [painted.map(pad).join("").trimEnd()], [painted.slice(0, 4).map(pad).join("").trimEnd(), "", "  ┃"]]) {
      const lines = [...top, ...footer];
      const parsed = parseTerminalOutput(lines.join("\n"), { agentKey: "opencode", status: "idle", columns });
      assert.equal(parsed.meta.picker?.kind, "terminal-only");
      assert.doesNotMatch(JSON.stringify(parsed), /private-filter/);
      assert.equal(terminalEditor(lines, "opencode", { columns }), null);
    }
  }
});

await test("OpenCode pairing and update panels own input and pairing details stay in the terminal", () => {
  const pad = " ".repeat(20);
  const row = (text: string, right = "") => pad + text.padEnd(50, " ") + right;
  const grid = [
    row("Pair", "esc"),
    row(""),
    row("Open a link to connect   ▀▄█"),
    row("This device"),
    row("local test value"),
    "/repo   shift+tab agents  ctrl+p commands",
  ].join("\n");
  const pair = parseTerminalOutput(grid, { agentKey: "opencode", status: "idle" }).meta;
  assert.equal(pair.picker?.kind, "terminal-only");
  assert.ok(!pair.rawClean.includes("local test value"));
  const update = [row("Update", "esc"), row("A new version of OpenCode is available."), row("Review the update")].join("\n");
  assert.equal(parseTerminalOutput(update, { agentKey: "opencode", status: "idle" }).meta.picker?.title, "Update OpenCode");
  assert.equal(parseTerminalOutput(row("Update", "esc") + "\nordinary output", { agentKey: "opencode" }).meta.picker, null);
});

await test("OpenCode task panes retain the keyboard until both the output and list are closed", () => {
  for (const lines of [
    ["  ┃  Subagents  Shell  Terminals                esc", "  ┃  private", "  ┃  tabs ←/→"],
    [" ┃  Subagent  Shel  Terminaesc", " ┃  s         l     ls", " ┃  private", " ┃  output  kill  tabs", " ┃  enter ctrl+d ←/→"],
    ["    Shell output  Running esc", "    private", "    follow end   copy command c", " ┃", " ┃  output enter  kill ctrl+d  tabs ←/→"],
  ]) {
    const grid = ["Previous reply", ...lines, "  ┃"];
    const pane = parse(grid, "opencode");
    assert.equal(pane.picker?.kind, "terminal-only");
    assert.ok(!pane.rawClean.includes("private"));
    assert.equal(
      parse([...grid, "", "  ┃", "  ┃", "  ┃", "  ┃  Build · QA Demo", "  ╹▀▀▀▀▀▀▀▀", "  ctrl+p commands"], "opencode").picker,
      null,
    );
  }
});

await test("Pi extension paging only moves toward offscreen options from a verified position", async () => {
  const dialog = (start: number, selected: number, total = 7) => [
    "──────────",
    "Choose a branch",
    "",
    ...[0, 1, 2].map((n) => (start + n === selected ? " → " : "   ") + "branch " + (start + n)),
    `  (${selected}/${total})`,
    "",
    " ↑↓ navigate  enter select  escape/ctrl+c cancel",
    "──────────",
    "~",
    "0.0%/0 (auto)       unknown",
  ];
  const middle = dialog(3, 4);
  for (const key of ["up", "down"]) assert.deepEqual(await dispatch(middle, middle, "pi", { kind: "page", key }), Array(3).fill(key));
  const last = dialog(5, 6),
    first = dialog(1, 2);
  for (const [lines, key] of [
    [first, "up"],
    [last, "down"],
  ] satisfies [string[], string][]) {
    assert.equal(pickerPageSteps(parse(lines, "pi").picker, key), 0);
    await assert.rejects(dispatch(lines, lines, "pi", { kind: "page", key }), /changed/);
  }
  const invalid = dialog(3, 4, 4);
  assert.equal(pickerPageSteps(parse(invalid, "pi").picker, "down"), 0);
  await assert.rejects(dispatch(middle, dialog(3, 5), "pi", { kind: "page", key: "up" }), /changed/);
});

await test("duplicate visible OpenCode labels without an ordinal cannot confirm the wrong model", async () => {
  const dialog = [
    "     Search models                esc",
    "",
    "     Hosted models",
    " ┃   Same truncated model",
    "     Same truncated model",
    "",
    "     favorite ctrl+f",
  ];
  const picker = parse(dialog, "opencode").picker;
  assert.ok(picker);
  assert.equal(picker.options.length, 2);
  assert.equal(pickerRowAvailable(picker, 1), false);
  await assert.rejects(dispatch(dialog, dialog, "opencode", 1), /changed/);
});

await test("Claude does not replace a session-only choice with a new persistent confirm binding during navigation", async () => {
  const changed = claude.map((line) => line.replace("s to use this session only · Enter to save", "Enter to confirm"));
  await assert.rejects(dispatch(claude, changed, "claude", 0), /changed/);
  const moved = changed.map((line) => line.replace("❯ 1.", "  1.").replace("  3.", "❯ 3."));
  await assert.rejects(dispatch(claude, claude, "claude", 2, moved), /changed/);
});

await test("the native Cancel or Go back key follows each live footer and refuses a remapped Pi cancel", async () => {
  const esc: Action = { kind: "key", key: "escape" };
  for (const [lines, app] of [
    [pi, "pi"],
    [claude, "claude"],
    [codex, "codex"],
    [agy, "antigravity"],
  ] satisfies [string[], string][]) {
    assert.equal(promptDismissKey(parse(lines, app), "working"), "escape");
    assert.deepEqual(await dispatch(lines, lines, app, esc), ["escape"]);
  }
  const changed = pi.map((line) => line.replace("Escape/Ctrl+C to cancel", "Ctrl+G to cancel"));
  assert.ok(parse(changed, "pi").picker);
  assert.equal(promptDismissKey(parse(changed, "pi"), "working"), null);
  await assert.rejects(dispatch(pi, changed, "pi", esc), /changed/);
  await assert.rejects(dispatch(changed, changed, "pi", esc), /changed/);
});
await test("native slash dialogs block chat input until the command panel closes", () => {
  const meta = (agentKey: string, rows: string[]) => parseTerminalOutput(rows.join("\n"), { agentKey, status: "idle" }).meta;
  const header = (title: string) => "        " + title.padEnd(47) + "esc";
  for (const [title, row] of [
    ["Search agents", "    ┃ ▪ build  Default agent"],
    ["Search sessions in fixture", "        all projects ctrl+a"],
    ["Select variant", "    ┃ ▪ Default"],
    ["Skills", "        Search"],
    ["Connect an integration", "        Search"],
    ["Status", "        No MCP servers"],
    ["Help", "        Press ctrl+p to see all available actions and commands"],
  ] satisfies [string, string][]) {
    const frame = [header(title), "", row];
    assert.equal(meta("opencode", frame).picker?.kind, "terminal-only", title);
    assert.equal(meta("opencode", [title, "Run another task."]).picker, null);
  }
  assert.equal(meta("opencode", [header("typed query"), "", "        No results found"]).picker?.kind, "terminal-only");
  assert.equal(meta("opencode", [header("pla"), "", "    ┃   plan  Read-only agent"]).picker?.kind, "terminal-only");
  const quota = meta("antigravity", [
    "└ Models & Quota",
    "(1–26 of 30 lines)",
    "↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close",
  ]);
  assert.equal(quota.picker?.kind, "terminal-only");
  assert.equal(quota.picker?.title, "Models & Quota");
  const modelStatus = "Gemini 4 Neon · high";
  const category = [
    "Submit Feedback",
    "What happened? Select a category to start your report.",
    "> 1. Code doesn't work",
    "2. Other",
    "esc Cancel · 1-2 Select & Continue · enter Continue",
    modelStatus,
  ];
  const report = ["Submit Feedback", "private report text", "ctrl+s Submit Feedback   esc Back", modelStatus];
  const switcher = [
    "Current / Other (tab to switch)",
    "No conversations available",
    "Keyboard: enter Select  tab Switch Tab  esc Go back / Clear search",
    modelStatus,
  ];
  const rewind = ["Rewind Conversation", "  > Current", "Keyboard: ↑/↓ Navigate  enter Select  esc Cancel", modelStatus];
  const categoryPicker = meta("antigravity", category).picker;
  assert.equal(required(categoryPicker).kind, "antigravity-feedback");
  assert.deepEqual(
    required(categoryPicker).options.map(({ ordinal, text }) => [ordinal, text]),
    [
      [1, "Code doesn't work"],
      [2, "Other"],
    ],
  );
  assert.equal(meta("antigravity", [...category, ">", "? for shortcuts"]).picker, null);
  const cropped = category.filter((line) => !line.startsWith("2."));
  for (const grid of [
    cropped,
    report,
    switcher,
    rewind,
    ["└ Models & Quota", "↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close", modelStatus],
  ]) {
    assert.equal(meta("antigravity", grid).picker?.kind, "terminal-only", grid[0]);
    assert.equal(meta("antigravity", [...grid, ">", "? for shortcuts"]).picker, null, grid[0]);
  }
  assert.doesNotMatch(meta("antigravity", report).rawClean, /private report text/);
  const codeSearchUsage = [
    ">",
    "──────────────",
    "Code Search:",
    "Usage: /codesearch [-F|--literal] <query>",
    "Keyboard: ↑/↓ Navigate  ←/→ Prev/Next File  enter Open File  ctrl+g Open in Editor  esc Close Search",
    "? for shortcuts                                            " + modelStatus,
  ];
  assert.equal(meta("antigravity", codeSearchUsage).picker?.title, "Code search");
  const staleSearch = [...codeSearchUsage.slice(0, -1), ">", codeSearchUsage.at(-1) ?? ""];
  assert.equal(meta("antigravity", staleSearch).picker, null);
  const editor = meta("antigravity", ["  1  {", "  2  private buffer", " NOR   ~/.gemini/keybindings.json [+]    ● 1  1 sel  1:9"]);
  assert.equal(editor.picker?.title, "Terminal editor");
  assert.equal(editor.rawClean, "");
  for (const [title, hint] of [
    ["Skills", "enter View  esc Cancel"],
    ["MCP Servers", "enter Actions  esc Exit"],
    ["Settings", "←/→ Change  enter Select  esc Clear Search/Exit"],
    ["Artifacts", "p preview  enter open  ctrl+g open in editor  esc Dismiss"],
    ["Antigravity CLI   general    commands    shortcuts   (←/→ or tab to cycle)", "←/→ Switch View  esc Close"],
  ] satisfies [string, string][]) {
    assert.equal(meta("antigravity", [title, "Keyboard: ↑/↓ Navigate  " + hint]).picker?.kind, "terminal-only", title);
  }
});

await test("Antigravity command receipts and a dismissible composer announcement stay out of chat history", () => {
  const lines = [
    "> /model",
    "  ⎿  Exited /model command",
    "",
    " ┃ Release news",
    " ┃ esc to dismiss",
    "────────────────",
    ">",
    "────────────────",
  ];
  const { messages, meta } = parseTerminalOutput(lines.join("\n"), { agentKey: "agy" });
  assert.deepEqual(
    messages.map((m) => [m.role, m.role === "user" ? m.text : m.markdown]),
    [["user", "/model"]],
  );
  assert.equal(meta.rawClean, lines.join("\n"));
  const quoted = parseTerminalOutput(["● Example output", " ┃ Release news", " ┃ esc to dismiss"].join("\n"), { agentKey: "agy" });
  const message = required(quoted.messages[0]);
  assert.equal(message.role, "assistant");
  assert.match(message.markdown, /Release news/);
});

await test("Pi recognizes a live model menu above a collapsed subagent fleet, but never behind its inspector", () => {
  const closing = pi.lastIndexOf("─────────────────────────────");
  const menu = [
    ...pi.slice(0, closing + 1),
    "  1 active agent · ↓ 117.8k window · 128.8k spent · ↓/← to inspect",
    "~/project (main)",
    "↑174k ↓13k R3.8M CH99.7% $3.403 (sub) 30.2%/272k (auto)     (openai-codex) alpha/v1 • medium",
    "⚡ 52.5 tok/s (184t in 3.5s) · session 47.0 tok/s",
  ];
  assert.equal(parse(menu, "pi").picker?.kind, "pi");
  assert.equal(parse(menu, "pi").picker?.total, 18);
  for (const text of ["  ↑↓/jk select · enter inspect · esc back", "A newer reply about the menu"]) {
    const stale = [...menu];
    stale[closing + 1] = text;
    assert.equal(parse(stale, "pi").picker, null);
  }
});

await test("effort sliders move horizontally and only confirm the verified level with the native scope", async () => {
  const claudeScreen = [
    "▔".repeat(65),
    " Effort",
    " Faster                              Smarter",
    "  ─▲────────────────────────────────────────",
    "  low     medium     high      xhigh      max",
    " ←/→ to adjust · s to use this session only · Enter to save · Esc to cancel",
  ];
  const agyScreen = [
    "Set Effort",
    "",
    "     ●━━━━━━━━━━◉──────────○",
    "    low       medium      high",
    "",
    " Balanced speed and reasoning (current)",
    "Keyboard: ←/→ Effort  enter Select  esc Go Back",
    " READY │  Gemini 4 Neon",
  ];
  for (const [agent, before, target, moved, key] of [
    ["claude", claudeScreen, 1, claudeScreen.map((l) => l.replace("─▲─────────", "──────────▲")), "s"],
    ["antigravity", agyScreen, 2, agyScreen.map((l) => l.replace("◉──────────○", "●━━━━━━━━━━◉")), "enter"],
  ] satisfies [string, string[], number, string[], string][]) {
    assert.equal(parse(before, agent).picker?.kind, agent + "-effort");
    assert.deepEqual(await dispatch(before, before, agent, target, moved), ["right", key]);
    await assert.rejects(dispatch(before, before, agent, target, before), /changed/);
    const other = moved.map((l) =>
      l.replace("s to use this session only · Enter to save", "Enter to save").replace("enter Select", "enter Open"),
    );
    await assert.rejects(dispatch(before, before, agent, target, other), /changed/);
  }
});

await test("OpenCode effort aliases select the current model's actual variants over a painted conversation", async () => {
  const before = [
    " Earlier background",
    "                 Select variant                   esc",
    " background",
    "             ┃ ▪ Default",
    " Earlier tool    low",
    "                 deep",
    "",
    " unrelated line",
  ];
  const moved = before.map((l) => l.replace("┃ ▪", "  ▪").replace("                 deep", "             ┃   deep"));
  assert.deepEqual(
    parse(before, "opencode").picker?.options.map((o) => o.text),
    ["Default", "low", "deep"],
  );
  assert.deepEqual(await dispatch(before, before, "opencode", 2, moved), ["down", "down", "enter"]);
  await assert.rejects(
    dispatch(
      before,
      before,
      "opencode",
      2,
      moved.map((l) => l.replace("deep", "minimal")),
    ),
    /changed/,
  );
});
