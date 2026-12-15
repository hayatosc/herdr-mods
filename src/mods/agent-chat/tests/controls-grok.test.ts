import { required } from "./required.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { detectFirstClassAgent, foregroundProgram } from "../mods/agent-chat/agents/agent-detect.ts";
import { launchSessionOptions } from "../mods/agent-chat/agents/launch-options.ts";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.ts";
import { promptDismissKey, sendVerifiedAction } from "../mods/agent-chat/screen/terminal-action.ts";
import { requestControls } from "../mods/agent-chat/screen/terminal-request.ts";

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
  assert.equal(parse([meter, ...frame(), shortcuts].join("\n")).picker, null);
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
    await assert.rejects(sendVerifiedAction(request, { kind: "message", text: "Hello" }, controls), /changed/);
  }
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
