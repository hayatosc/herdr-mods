import { required } from "./required.ts";
import type { Action } from "../mods/agent-chat/screen/terminal-action.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.ts";
import { pickerRowAvailable, sendVerifiedAction } from "../mods/agent-chat/screen/terminal-action.ts";

// Reduced from Copilot CLI 1.0.117 with two models on a local test provider.
const rule = "─".repeat(64);
const ready = " ← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab      QA Third";
const parse = (screen: string, extra = {}) => parseTerminalOutput(screen, { agentKey: "copilot", status: "idle", ...extra }).meta;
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
