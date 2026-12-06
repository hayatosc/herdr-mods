import assert from "node:assert/strict";
import test from "node:test";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.js";
import { sessionTelemetry } from "../mods/agent-chat/screen/model-picker.js";
import { pickerPageSteps, pickerRowAvailable, promptDismissKey, sendVerifiedAction } from "../mods/agent-chat/screen/terminal-action.js";

const pi = [
  "Previous conversation", "─────────────────────────────", "Only showing models from configured providers.", ">",
  "  ✓ alpha/v1 (Alpha Lab) [first/provider]", "→   beta/v2 (Beta Lab)", "[second/provider]",
  "    gamma (Gamma) [second/provider]", "  (6/18)", "  Model Name: Beta Lab", "  Model catalogs refreshed.",
  "  Enter to select · Ctrl+S to", "set as default ·", "Escape/Ctrl+C to cancel",
  "─────────────────────────────", "/tmp/project", "0.0%/128k (auto)       (first/provider) alpha/v1",
];
const codex = [
  "Select Model and Effort", "  1. GPT-6.2-Sol (current)  Fast, go-to model.",
  "› 2. GPT-6.2-Astra          Another model.", "↓", "  enter select · esc back",
];
const reasoning = [
  "  Select Reasoning Level for GPT-6.2-Astra", "", "› 1. Low (default)    Fast responses",
  "  2. Medium           Balances speed and reasoning", "  3. High             Greater depth",
  "  enter default · s session · esc back",
];
const claude = [
  "Select model", "Your pick is the default for new sessions.",
  "❯ 1. Default (recommended) ✔  Use the default model (currently Opus 5.5)",
  "  2. Fable                    Fable 5.2 · Most capable for your hardest", "                              and longest tasks",
  "  3. Sonnet                   Sonnet 5.5 · Efficient for routine tasks", "",
  "◐ Medium effort (default) ←/→ to adjust", "", "s to use this session only · Enter to save · Esc to cancel",
];

const parse = (lines, app) => parseTerminalOutput(lines.join("\n"), { agentKey: app }).meta;

test("window usage comes from the harness's live footer, not percentages in conversation or limits", () => {
  for (const agent of ["pi", "claude", "codex", "antigravity", "opencode", "custom"]) {
    assert.equal(parse(["The suite passed 92% (test data).", "The example uses 23%/128k in the UI."], agent).context, null);
  }
  assert.equal(parse(["6.7K (3%)  ctrl+p commands"], "opencode").context, "6.7K (3%)");
  assert.equal(parse(["Opus 5.5 │ 36% (72k/200k)"], "claude").context, "36% (72k/200k)");
  assert.equal(parse(["GPT-6.2-Astra high · /work · Context 45% used"], "codex").context, "Context 45% used");
  assert.equal(parse(["72% context left · ? for shortcuts"], "codex").context, "72% context left");
  assert.equal(parse([" /work │ 5h 100% (resets 15:00)"], "agy").context, null);
  assert.equal(parse(["0.0%/128k (auto)    beta/v2", "The next turn has started."], "pi").context, null);
});

test("Pi's context, cache-hit percentage, cost, routed model and unknown usage stay independent", () => {
  for (const [stats, expected] of [
    ["27.5%/128k (auto)", "27.5%/128k"], ["↑4.2k ↓123 R1.2k W3 CH92.0% $0.000 (sub) 3.0%/200k", "3.0%/200k"],
    ["?/128k", "?/128k"], ["?/128k (auto) • xp", "?/128k"],
  ]) {
    const visible = parse(["/work", stats + "     (lab) router • medium → served/model", "⚡ 19.2 tok/s"], "pi");
    assert.equal(visible.context, expected);
    assert.equal(visible.activeModel, "router • medium");
    assert.equal(visible.modelProvider, "lab");
  }
});

test("a live window reading wins over totals and a changed model or provider invalidates older usage", () => {
  const live = { activeModel: "Alpha", modelProvider: "first", context: "12%/128k" };
  const full = sessionTelemetry(live, { model: "alpha", provider: "first", context: "52K tokens total" });
  assert.equal(full.context, live.context);
  assert.equal(sessionTelemetry({ ...live, context: null }, null, full).context, "52K tokens total");
  const switched = sessionTelemetry({ ...live, context: null, activeModel: "Beta" }, null, full);
  assert.equal(switched.context, null);
  assert.equal(sessionTelemetry({}, null, switched).context, null);
  assert.equal(sessionTelemetry({ ...live, context: null, modelProvider: "second" }, null, full).context, null);
  assert.equal(sessionTelemetry({ activeModel:"Beta" }, { model:"Alpha", context:"$0.120" }).context, null);
});

async function dispatch(shown, fresh, app, choice, moved = fresh) {
  const writes = [];
  const hc = async args => {
    if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ foreground: { pid: 1, name: app } }) };
    if (args[0] === "read") return { code: 0, stdout: JSON.stringify({ text: (writes.length ? moved : fresh).join("\n") }) };
    writes.push(args);
    return { code: 0 };
  };
  const request = { address: "fixture/t2", app, pid: 1, prompt: parse(shown, app) };
  const action = typeof choice === "number" ? { kind: "option", index: choice } : choice;
  await sendVerifiedAction(request, action, { hc, selected: () => true, identify: app => app });
  return writes.flatMap(args => args.slice(2));
}

test("Pi keeps provider, checked model, viewport cursor and wrapped rows independent", async () => {
  const { picker, activeModel } = parse(pi, "pi");
  assert.equal(parse(pi, "pi").modelProvider, "first/provider");
  assert.equal(activeModel, "alpha/v1");
  assert.deepEqual(picker.options.map(o => [o.provider, o.text, o.current]), [
    ["first/provider", "alpha/v1", true], ["second/provider", "beta/v2", false], ["second/provider", "gamma", false],
  ]);
  assert.equal(picker.selectedOptionIdx, 1);
  assert.deepEqual([picker.position, picker.total], [6, 18]);
  const moved = pi.map(line => line.replace("→   beta/v2", "    beta/v2").replace("    gamma", "→   gamma").replace("(6/18)", "(7/18)"));
  assert.deepEqual(await dispatch(pi, pi, "pi", 2, moved), ["down", "enter"]);
  assert.deepEqual(await dispatch(pi, pi, "pi", { kind: "page", key: "down" }), ["down", "down", "down"]);
  const shifted = pi.map(line => line.replace("gamma (Gamma)", "delta (Delta)"));
  await assert.rejects(dispatch(pi, shifted, "pi", 2), /changed/);
  assert.equal(parse(["0.0%/128k (auto)    beta/v2"], "pi").activeModel, "beta/v2");
});

test("Codex opens model then effort and applies the choice to this session", async () => {
  assert.equal(parse(codex, "codex").model, "GPT-6.2-Sol");
  assert.deepEqual(await dispatch(codex, codex, "codex", 1), ["enter"]);
  const moved = reasoning.map(line => line.replace("› 1.", "  1.").replace("  3.", "› 3."));
  assert.deepEqual(await dispatch(reasoning, reasoning, "codex", 2, moved), ["down", "down", "s"]);
  const subpage = reasoning.map(line => line.replace("High ", "More reasoning… "));
  const movedToSubpage = subpage.map(line => line.replace("› 1.", "  1.").replace("  3.", "› 3.")
    .replace("enter default · s session", "enter select"));
  assert.deepEqual(await dispatch(subpage, subpage, "codex", 2, movedToSubpage), ["down", "down", "enter"]);
  await assert.rejects(dispatch(reasoning, reasoning, "codex", 2, reasoning), /changed/);
  assert.equal(parse(["GPT-6.2-Astra high · /tmp/project"], "codex").activeModel, "GPT-6.2-Astra high");
});

test("Claude applies a session-only choice and ignores wrapped option descriptions", async () => {
  const { picker } = parse(claude, "claude");
  assert.equal(picker.options.length, 3);
  const moved = claude.map(line => line.replace("❯ 1.", "  1.").replace("  3.", "❯ 3."));
  assert.deepEqual(await dispatch(claude, claude, "claude", 2, moved), ["down", "down", "s"]);
  assert.equal(picker.adjustment, "effort");
  assert.deepEqual(await dispatch(claude, claude, "claude", { kind: "key", key: "right" }), ["right"]);
  const adjusted = claude.map(line => line.replace("Medium effort", "High effort"));
  await assert.rejects(dispatch(claude, adjusted, "claude", { kind: "key", key: "enter" }), /changed/);
  assert.equal(parse(["⎿  Set model to Sonnet 5.5 for this session only"], "claude").model, "Sonnet 5.5");
  assert.equal(parse(["I considered using gpt-6 or claude-sonnet-4."], "claude").model, null);
});

test("a dismissed native model picker cannot become the next approval", () => {
  const closed = [...claude, "Selection cancelled.", "Do you want to allow the operation?",
    "❯ 1. Yes", "  2. No", "Enter to confirm · Esc to cancel"];
  assert.equal(parse(closed, "claude").picker, null);
  assert.equal(parse([...pi, "A later message."], "pi").picker, null);
});

const agy = [
  "Antigravity CLI 1.5.13", "Gemini 4 Neon (Medium)", "~/project", ">", "──────────────────────",
  "Switch Model", "  Search: ", "", "  Gemini 4 Neon      (current)", "> Orchestrator", "  Claude Opus 5.5",
  "", "  Planner    [Neon]    Carbon    Argon", "", "Keyboard: ↑/↓ Navigate   ←/→/tab Planner   enter Select   esc Go Back",
  "                                              Gemini 4 Neon · medium",
];

test("Antigravity 1.5.25 keeps Planner and Executor fields out of the model list", async () => {
  const live = ["    ▄▀▀▄  Antigravity CLI 1.5.25", "   ▀▀▀▀▀  account@example.test (Google AI Pro)",
    "  ▀▀▀▀▀▀  Orchestrator (Neon)", "  ▄▀  ▀▄  /tmp/project", "Switch Model", "", "  Search:", "          ────────────────────", "",
    "  Gemini 4 Neon", "  Gemini 4 Carbon", "  Gemini 4 Hydrogen", "> Orchestrator  (current)", "  Claude Opus 5.5", "  Claude Sonnet 5.5", "",
    "▸ Planner   ◂ [Gemini 4 Neon] ▸      1 of 3    Effort    ●━━━━━◉────○    high",
    "  Executor     Gemini 4 Hydrogen     1 of 3    Effort    ●━━━━━◉────○    high",
    "Keyboard: ↑/↓ Navigate  ←/→ Planner  tab Next Field  enter Select  esc Go Back", "",
    " READY │  Orchestrator (Neon)                0 │ 󱙺 0 │  0 │ 󰦜 OFF",
    " .../project 󱑀 5h ▰▰▰▰ 100% Resets 12:30pm │ 7d ▰▰▰▰ 100%"];
  const seen = parse(live, "agy");
  assert.equal(seen.model, "Orchestrator (Neon)");
  assert.equal(seen.picker.options.length, 6);
  assert.equal(seen.picker.adjustment, "Planner");
  assert.equal(seen.picker.details.length, 2);
  assert.deepEqual(await dispatch(live, live, "antigravity", { kind: "key", key: "tab" }), ["tab"]);
});

test("Antigravity changes the highlighted model and planner before applying its persistent selection", async () => {
  const seen = parse(agy, "antigravity");
  assert.equal(seen.picker.adjustment, "Planner");
  assert.equal(seen.picker.selectedOptionIdx, 1);
  assert.deepEqual(seen.picker.options.map(o => o.text), ["Gemini 4 Neon", "Orchestrator", "Claude Opus 5.5"]);
  assert.deepEqual(await dispatch(agy, agy, "antigravity", 2), ["down"]);
  assert.deepEqual(await dispatch(agy, agy, "antigravity", { kind: "key", key: "right" }), ["right"]);
  assert.deepEqual(await dispatch(agy, agy, "antigravity", { kind: "key", key: "enter" }), ["enter"]);
  await assert.rejects(dispatch(agy, agy.map(l => l.replace("[Neon]    Carbon", "Neon    [Carbon]")), "antigravity",
    { kind: "key", key: "enter" }), /changed/);
  assert.equal(parse(["└  Model set to Orchestrator (Carbon)"], "agy").activeModel, "Orchestrator (Carbon)");
});

test("Antigravity's signed-out screen blocks chat and offers terminal sign-in", async () => {
  const login = [" Welcome to the Antigravity CLI. You are currently not signed in.", "", "Select login method:",
    "> 1. Google OAuth", "  2. Use a Google Cloud project", "", "↑/↓ Navigate · enter Select"];
  assert.equal(parse(login, "antigravity").picker.kind, "sign-in");
  await assert.rejects(dispatch(login, login, "antigravity", { kind: "message", text: "/model" }), /changed/);
  await assert.rejects(dispatch(login, login, "antigravity", { kind: "key", key: "enter" }), /changed/);
  assert.equal(parse([...login, "Signed in.", ">"], "antigravity").picker, null);
});

test("OpenCode crops the modal against underlying chat and skips non-selectable provider headings", async () => {
  const dialog = ["     Search models                esc", "", "     Loopback QA", " ┃   Iris Small", "     Iris Large",
    "", "     Free", "   ▪ Tidepool Alpha Free", "┃    Another model", "", "     favorite ctrl+f"];
  const p = parse(dialog, "opencode").picker;
  assert.equal(p.selectedOptionIdx, 0);
  assert.deepEqual(p.options.map(o => [o.text, o.provider, o.current]), [
    ["Iris Small", "Loopback QA", false], ["Iris Large", "Loopback QA", false],
    ["Tidepool Alpha Free", "Free", true], ["Another model", "Free", false],
  ]);
  const moved = dialog.map(line => line.replace(" ┃   Iris Small", "     Iris Small").replace("     Iris Large", " ┃   Iris Large"));
  assert.deepEqual(await dispatch(dialog, dialog, "opencode", 1, moved), ["down", "enter"]);
  assert.equal(parse(["  ┃  Build · Iris Large Loopback QA"], "opencode").activeModel, "Iris Large Loopback QA");
});

test("OpenCode pairing and update panels own input and pairing details stay in the terminal", () => {
  const pad = " ".repeat(20);
  const row = (text, right = "") => pad + text.padEnd(50, " ") + right;
  const grid = [row("Pair", "esc"), row(""), row("Open a link to connect   ▀▄█"), row("This device"),
    row("local test value"), "/repo   shift+tab agents  ctrl+p commands"].join("\n");
  const pair = parseTerminalOutput(grid, { agentKey: "opencode", status: "idle" }).meta;
  assert.equal(pair.picker.kind, "terminal-only");
  assert.ok(!pair.rawClean.includes("local test value"));
  const update = [row("Update", "esc"), row("A new version of OpenCode is available."), row("Review the update")].join("\n");
  assert.equal(parseTerminalOutput(update, { agentKey: "opencode", status: "idle" }).meta.picker.title, "Update OpenCode");
  assert.equal(parseTerminalOutput(row("Update", "esc") + "\nordinary output", { agentKey: "opencode" }).meta.picker, null);
});

test("Pi extension paging only moves toward offscreen options from a verified position", async () => {
  const dialog = (start, selected, total = 7) => ["──────────", "Choose a branch", "",
    ...[0, 1, 2].map(n => (start + n === selected ? " → " : "   ") + "branch " + (start + n)),
    `  (${selected}/${total})`, "", " ↑↓ navigate  enter select  escape/ctrl+c cancel",
    "──────────", "~", "0.0%/0 (auto)       unknown"];
  const middle = dialog(3, 4);
  for (const key of ["up", "down"]) assert.deepEqual(await dispatch(middle, middle, "pi", { kind:"page", key }), Array(3).fill(key));
  const last = dialog(5, 6), first = dialog(1, 2);
  for (const [lines, key] of [[first, "up"], [last, "down"]]) {
    assert.equal(pickerPageSteps(parse(lines, "pi").picker, key), 0);
    await assert.rejects(dispatch(lines, lines, "pi", { kind: "page", key }), /changed/);
  }
  const invalid = dialog(3, 4, 4);
  assert.equal(pickerPageSteps(parse(invalid, "pi").picker, "down"), 0);
  await assert.rejects(dispatch(middle, dialog(3, 5), "pi", { kind: "page", key: "up" }), /changed/);
});

test("duplicate visible OpenCode labels without an ordinal cannot confirm the wrong model", async () => {
  const dialog = ["     Search models                esc", "", "     Hosted models", " ┃   Same truncated model",
    "     Same truncated model", "", "     favorite ctrl+f"];
  const picker = parse(dialog, "opencode").picker;
  assert.equal(picker.options.length, 2);
  assert.equal(pickerRowAvailable(picker, 1), false);
  await assert.rejects(dispatch(dialog, dialog, "opencode", 1), /changed/);
});

test("Claude does not replace a session-only choice with a new persistent confirm binding during navigation", async () => {
  const changed = claude.map(line => line.replace("s to use this session only · Enter to save", "Enter to confirm"));
  await assert.rejects(dispatch(claude, changed, "claude", 0), /changed/);
  const moved = changed.map(line => line.replace("❯ 1.", "  1.").replace("  3.", "❯ 3."));
  await assert.rejects(dispatch(claude, claude, "claude", 2, moved), /changed/);
});

test("the native Cancel or Go back key follows each live footer and refuses a remapped Pi cancel", async () => {
  const esc = { kind: "key", key: "escape" };
  for (const [lines, app] of [[pi, "pi"], [claude, "claude"], [codex, "codex"], [agy, "antigravity"]]) {
    assert.equal(promptDismissKey(parse(lines, app), "working"), "escape");
    assert.deepEqual(await dispatch(lines, lines, app, esc), ["escape"]);
  }
  const changed = pi.map(line => line.replace("Escape/Ctrl+C to cancel", "Ctrl+G to cancel"));
  assert.ok(parse(changed, "pi").picker);
  assert.equal(promptDismissKey(parse(changed, "pi"), "working"), null);
  await assert.rejects(dispatch(pi, changed, "pi", esc), /changed/);
  await assert.rejects(dispatch(changed, changed, "pi", esc), /changed/);
});
test("native slash dialogs block chat input until the command panel closes", () => {
  const meta = (agentKey, rows) => parseTerminalOutput(rows.join("\n"), { agentKey, status: "idle" }).meta;
  const header = title => "        " + title.padEnd(47) + "esc";
  for (const [title, row] of [
    ["Search agents", "    ┃ ▪ build  Default agent"], ["Search sessions in fixture", "        all projects ctrl+a"],
    ["Select variant", "    ┃ ▪ Default"], ["Skills", "        Search"],
    ["Connect an integration", "        Search"], ["Status", "        No MCP servers"],
    ["Help", "        Press ctrl+p to see all available actions and commands"],
  ]) {
    const frame = [header(title), "", row];
    assert.equal(meta("opencode", frame).picker?.kind, "terminal-only", title);
    assert.equal(meta("opencode", [title, "Run another task."]).picker, null);
  }
  assert.equal(meta("opencode", [header("typed query"), "", "        No results found"]).picker?.kind, "terminal-only");
  assert.equal(meta("opencode", [header("pla"), "", "    ┃   plan  Read-only agent"]).picker?.kind, "terminal-only");
  const quota = meta("antigravity", ["└ Models & Quota", "(1–26 of 30 lines)",
    "↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close"]);
  assert.equal(quota.picker.kind, "terminal-only");
  assert.equal(quota.picker.title, "Models & Quota");
  const modelStatus = "Gemini 4 Neon · high";
  const category = ["Submit Feedback", "What happened? Select a category to start your report.",
    "> 1. Code doesn't work", "2. Other", "esc Cancel · 1-2 Select & Continue · enter Continue", modelStatus];
  const report = ["Submit Feedback", "private report text", "ctrl+s Submit Feedback   esc Back", modelStatus];
  const switcher = ["Current / Other (tab to switch)", "No conversations available",
    "Keyboard: enter Select  tab Switch Tab  esc Go back / Clear search", modelStatus];
  const rewind = ["Rewind Conversation", "  > Current", "Keyboard: ↑/↓ Navigate  enter Select  esc Cancel", modelStatus];
  const categoryPicker = meta("antigravity", category).picker;
  assert.equal(categoryPicker.kind, "antigravity-feedback");
  assert.deepEqual(categoryPicker.options.map(({ ordinal, text }) => [ordinal, text]), [[1, "Code doesn't work"], [2, "Other"]]);
  assert.equal(meta("antigravity", [...category, ">", "? for shortcuts"]).picker, null);
  const cropped = category.filter(line => !line.startsWith("2."));
  for (const grid of [cropped, report, switcher, rewind,
    ["└ Models & Quota", "↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close", modelStatus]]) {
    assert.equal(meta("antigravity", grid).picker?.kind, "terminal-only", grid[0]);
    assert.equal(meta("antigravity", [...grid, ">", "? for shortcuts"]).picker, null, grid[0]);
  }
  assert.doesNotMatch(meta("antigravity", report).rawClean, /private report text/);
  const codeSearchUsage = [">", "──────────────", "Code Search:", "Usage: /codesearch [-F|--literal] <query>",
    "Keyboard: ↑/↓ Navigate  ←/→ Prev/Next File  enter Open File  ctrl+g Open in Editor  esc Close Search",
    "? for shortcuts                                            " + modelStatus];
  assert.equal(meta("antigravity", codeSearchUsage).picker?.title, "Code search");
  const staleSearch = [...codeSearchUsage.slice(0, -1), ">", codeSearchUsage.at(-1)];
  assert.equal(meta("antigravity", staleSearch).picker, null);
  const editor = meta("antigravity", ["  1  {", "  2  private buffer", " NOR   ~/.gemini/keybindings.json [+]    ● 1  1 sel  1:9"]);
  assert.equal(editor.picker?.title, "Terminal editor");
  assert.equal(editor.rawClean, "");
  for (const [title, hint] of [
    ["Skills", "enter View  esc Cancel"], ["MCP Servers", "enter Actions  esc Exit"],
    ["Settings", "←/→ Change  enter Select  esc Clear Search/Exit"],
    ["Artifacts", "p preview  enter open  ctrl+g open in editor  esc Dismiss"],
    ["Antigravity CLI   general    commands    shortcuts   (←/→ or tab to cycle)", "←/→ Switch View  esc Close"],
  ]) {
    assert.equal(meta("antigravity", [title, "Keyboard: ↑/↓ Navigate  " + hint]).picker?.kind, "terminal-only", title);
  }
});

test("Antigravity command receipts and a dismissible composer announcement stay out of chat history", () => {
  const lines = ["> /model", "  ⎿  Exited /model command", "", " ┃ Release news", " ┃ esc to dismiss",
    "────────────────", ">", "────────────────"];
  const { messages, meta } = parseTerminalOutput(lines.join("\n"), { agentKey: "agy" });
  assert.deepEqual(messages.map(m => [m.role, m.text ?? m.markdown]), [["user", "/model"]]);
  assert.equal(meta.rawClean, lines.join("\n"));
  const quoted = parseTerminalOutput(["● Example output", " ┃ Release news", " ┃ esc to dismiss"].join("\n"), { agentKey: "agy" });
  assert.match(quoted.messages[0].markdown, /Release news/);
});

test("Pi recognizes a live model menu above a collapsed subagent fleet, but never behind its inspector", () => {
  const closing = pi.lastIndexOf("─────────────────────────────");
  const menu = [...pi.slice(0, closing + 1),
    "  1 active agent · ↓ 117.8k window · 128.8k spent · ↓/← to inspect",
    "~/project (main)", "↑174k ↓13k R3.8M CH99.7% $3.403 (sub) 30.2%/272k (auto)     (openai-codex) alpha/v1 • medium",
    "⚡ 52.5 tok/s (184t in 3.5s) · session 47.0 tok/s"];
  assert.equal(parse(menu, "pi").picker?.kind, "pi");
  assert.equal(parse(menu, "pi").picker?.total, 18);
  for (const text of ["  ↑↓/jk select · enter inspect · esc back", "A newer reply about the menu"]) {
    const stale = [...menu];
    stale[closing + 1] = text;
    assert.equal(parse(stale, "pi").picker, null);
  }
});

test("Pi searches the live provider catalog without submitting and can edit an empty result", async () => {
  const empty = ["──────────────────", "Only showing models from configured providers.", "", "> opusx", "",
    "  No matching models", "", "  Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel",
    "──────────────────", "~/project", "30.2%/272k (auto)     (example) previous"];
  const p = parse(empty, "pi").picker;
  assert.deepEqual([p.searchQuery, p.selectedOptionIdx, p.options.length], ["opusx", -1, 0]);
  assert.equal(promptDismissKey({ picker: p }, "done"), "escape");
  assert.deepEqual(await dispatch(empty, empty, "pi", { kind: "model-search", query: "opus 5" }),
    ["fixture/t2", "end", "backspace", "space", "5"]);
  const fresh = pi.map(l => l === ">" ? "> other" : l);
  await assert.rejects(dispatch(pi, fresh, "pi", { kind: "model-search", query: "opus" }), /changed/);
  await assert.rejects(dispatch(pi, fresh, "pi", 0), /changed/);
  await assert.rejects(dispatch(pi, pi, "pi", { kind: "model-search", query: "opus\n" }), /single-line/);
  await assert.rejects(dispatch(empty, ["regular chat"], "pi", { kind: "model-search", query: "" }), /changed/);
});

test("model filter results stay searchable in Antigravity and identifiable OpenCode dialogs", async () => {
  const noAgy = ["Switch Model", "  Search: none", "       ─────────────────", "",
    '  No models match "none"', "", "Keyboard: esc Clear search", "", " READY │  Orchestrator"];
  assert.deepEqual([parse(noAgy,"agy").picker.searchQuery, parse(noAgy,"agy").picker.cancelLabel], ["none","Clear search"]);
  const header = text => "     " + text.padEnd(37) + "esc";
  const open = [header("opus"), " ┃   Claude Opus", "     Another Opus", "", "     favorite ctrl+f"];
  assert.equal(parse(open, "opencode").picker.searchQuery, "opus");
  assert.equal(parse(open, "opencode").picker.options.length, 2);
  const empty = [header("zzz"), "", "     No results found", "", "     connect integration ctrl+a"];
  assert.equal(parse(empty, "opencode").picker.options.length, 0);
  assert.equal(parse(empty, "opencode").picker.searchQuery, "zzz");
  assert.equal(parse(empty.slice(0, 3), "opencode").picker.kind, "terminal-only");
  assert.deepEqual(await dispatch(empty, empty, "opencode", { kind: "model-search", query: "z" }),
    ["fixture/t2", "end", "backspace", "backspace"]);
  await assert.rejects(dispatch(empty, empty.slice(0, 3), "opencode", { kind: "model-search", query: "" }), /changed/);
});

test("effort sliders move horizontally and only confirm the verified level with the native scope", async () => {
  const claudeScreen = [
    "▔".repeat(65), " Effort", " Faster                              Smarter",
    "  ─▲────────────────────────────────────────", "  low     medium     high      xhigh      max",
    " ←/→ to adjust · s to use this session only · Enter to save · Esc to cancel",
  ];
  const agyScreen = ["Set Effort", "", "     ●━━━━━━━━━━◉──────────○", "    low       medium      high", "",
    " Balanced speed and reasoning (current)", "Keyboard: ←/→ Effort  enter Select  esc Go Back",
    " READY │  Gemini 4 Neon"];
  for (const [agent, before, target, moved, key] of [
    ["claude", claudeScreen, 1, claudeScreen.map(l => l.replace("─▲─────────", "──────────▲")), "s"],
    ["antigravity", agyScreen, 2, agyScreen.map(l => l.replace("◉──────────○", "●━━━━━━━━━━◉")), "enter"],
  ]) {
    assert.equal(parse(before, agent).picker.kind, agent + "-effort");
    assert.deepEqual(await dispatch(before, before, agent, target, moved), ["right", key]);
    await assert.rejects(dispatch(before, before, agent, target, before), /changed/);
    const other = moved.map(l => l.replace("s to use this session only · Enter to save", "Enter to save")
      .replace("enter Select", "enter Open"));
    await assert.rejects(dispatch(before, before, agent, target, other), /changed/);
  }
});

test("OpenCode effort aliases select the current model's actual variants over a painted conversation", async () => {
  const before = [" Earlier background", "                 Select variant                   esc",
    " background", "             ┃ ▪ Default", " Earlier tool    low", "                 deep", "", " unrelated line"];
  const moved = before.map(l => l.replace("┃ ▪", "  ▪").replace("                 deep", "             ┃   deep"));
  assert.deepEqual(parse(before, "opencode").picker.options.map(o => o.text), ["Default", "low", "deep"]);
  assert.deepEqual(await dispatch(before, before, "opencode", 2, moved), ["down", "down", "enter"]);
  await assert.rejects(dispatch(before, before, "opencode", 2, moved.map(l => l.replace("deep", "minimal"))), /changed/);
});

test("Pi's filtered thinking menu keeps its native search editable with zero matches", async () => {
  const frame = ["────────────────────", "Thinking Level", "Shift+Tab cycles thinking levels in-session", "> zzz",
    "", "  No matching commands", "", "  Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel",
    "────────────────────", "~/project", "33.9%/272k (auto)    (openai-codex) model • high"];
  const picker = parse(frame, "pi").picker;
  assert.equal(picker.kind, "pi-thinking");
  assert.equal(picker.searchQuery, "zzz");
  assert.equal(picker.options.length, 0);
  assert.deepEqual(await dispatch(frame, frame, "pi", { kind: "model-search", query: "hi" }),
    ["fixture/t2", "end", "backspace", "backspace", "backspace", "h", "i"]);
  await assert.rejects(dispatch(frame, pi, "pi", { kind: "model-search", query: "high" }), /changed/);
});

test("a fixed-budget Antigravity model reports its refusal separately even for a repeated /effort", async () => {
  const { extractSlashOutputDelta } = await import("../mods/agent-chat/screen/terminal-parser.js");
  const result = "Effort isn't adjustable for Orchestrator (Neon).";
  const receipt = ["> /effort", "  ⎿  " + result, ""];
  const chrome = ["────────────────", ">", "────────────────", " READY │  Orchestrator"];
  const before = [...receipt, ...chrome].join("\n"), after = [...receipt, ...receipt, ...chrome].join("\n");
  const { messages } = parseTerminalOutput(after, { agentKey: "antigravity", status: "idle" });
  assert.deepEqual(messages.filter(m => m.role === "user").map(m => m.text), ["/effort", "/effort"]);
  assert.equal(extractSlashOutputDelta(before, after, "/effort", "antigravity"), result);
  assert.equal(extractSlashOutputDelta(after, after, "/effort", "antigravity"), null);
});
