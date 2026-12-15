import assert from "node:assert/strict";
import test from "node:test";
import { parseTerminalOutput, reconcileLiveControls } from "../mods/agent-chat/screen/terminal-parser.ts";
import { promptDismissKey, sendVerifiedAction } from "../mods/agent-chat/screen/terminal-action.ts";
import { requestControls, requestIdentity } from "../mods/agent-chat/screen/terminal-request.ts";

const parse = (raw: string, agentKey: string, status = "idle") =>
  parseTerminalOutput(raw, {
    agentKey,
    status,
    statusKind: status === "blocked" ? "permission" : null,
  }).meta;
const newMenu =
  "Where should the new conversation run?\n\n› 1. Use current Git worktree  Keep using the current working directory\n  2. Create new Git worktree   Create a separate checkout\n\n  enter select · esc back";
const cost = "▔▔▔▔▔▔\n Settings  Status   Config   Usage   Stats\n Session\n Estimated cost: $0.0005\n ←/→ to switch · Esc to close";
const approval =
  "─────────────────\nBash command\nWrite a file\n╌╌╌╌╌╌╌\nprintf fixture > temp.txt\n╌╌╌╌╌╌╌\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and always allow access to this project\n  3. No\n\nEsc to cancel · Tab to amend";

await test("current Claude and Codex command panels own input and expire with the native screen", () => {
  const modal = parse(cost, "claude");
  assert.equal(modal.picker?.kind, "command-panel");
  assert.match(modal.picker?.notice ?? "", /Estimated cost/);
  assert.equal(promptDismissKey(modal, "idle"), "escape");
  assert.equal(parse(cost + "\n❯\n──────────\n", "claude").picker, null);
  const menu = parse(newMenu, "codex").picker;
  assert.ok(menu);
  assert.deepEqual(
    menu.options.map((o) => o.text),
    ["Use current Git worktree", "Create new Git worktree"],
  );
  assert.equal(menu.confirmKey, "enter");
  assert.equal(parse(newMenu + "\n› Ask Codex to do anything", "codex").picker, null);
  assert.equal(parse(newMenu.replace("  2.", "› 2."), "codex").picker, null);
  const mention = "enter/tab insert · esc close · ↑/↓ select · ←/→ filter\n\n› @\n\n gpt-5.4 default · /tmp/test";
  assert.equal(parse(mention, "codex").picker?.kind, "terminal-only");
  assert.equal(parse(mention + "\nmore chat", "codex").picker, null);
  const resume =
    "Resume a previous session\nNo sessions yet\nenter resume   esc exit   ^c exit   tab focus sort/filter   ←/→ change option\n^o comfortable view   ^t transcript   ^e expand   ↑/↓ browse";
  assert.equal(parse(resume, "codex").picker?.kind, "command-panel");
});

await test("Claude Bash permission captures the exact command and commits only a revalidated choice", async () => {
  const prompt = parse(approval, "claude", "blocked");
  assert.equal(prompt.approvalKind, "claude-permission");
  assert.deepEqual(
    requestControls(prompt.approvalKind, prompt.approvalLines).map((row) => row.label),
    ["Yes", "Yes, and always allow access to this project", "No", "Cancel"],
  );
  const changed = approval.replace("temp.txt", "other.txt");
  assert.notEqual(requestIdentity(prompt), requestIdentity(parse(changed, "claude", "blocked")));
  const request = { address: "t1", app: "claude-code", pid: 20, turn: 5, agentKey: "claude", prompt };
  const writes: string[][] = [];
  const core = { foreground: { name: "claude", pid: 20 }, turn: 5, status: { app: "claude-code", state: "blocked", kind: "permission" } };
  let raw = approval;
  const controls = {
    selected: () => true,
    identify: () => "claude",
    pause: async () => {},
    hc: async (args: string[]) => {
      if (args[0] === "get") return { code: 0, stdout: JSON.stringify(core) };
      if (args[0] === "read") return { code: 0, stdout: JSON.stringify({ text: raw }) };
      writes.push(args);
      raw = changed.replace("❯ 1.", "  1.").replace("  3.", "❯ 3.");
      return { code: 0, stdout: "" };
    },
  };
  await assert.rejects(sendVerifiedAction(request, { kind: "request-option", index: 2 }, controls), /changed/);
  assert.deepEqual(writes, [["keys", "t1", "down", "down"]]);
});

await test("Codex fingerprints include turns shown by a daemon-backed client", () => {
  const meta = parse("› LIVE_SWITCH_B\n\n• ACK_LIVE_SWITCH_B\n\nWorked for <1s\n› Ask Codex to do anything", "codex");
  assert.ok(meta.fingerprint.includes("ACK_LIVE_SWITCH_B"));
  assert.ok(meta.fingerprint.includes("LIVE_SWITCH_B"));
  assert.ok(!meta.fingerprint.includes("Ask Codex to do anything"));
});

await test("nested Codex review inputs and the full access confirmation retain their native scope", () => {
  const form = "Custom review instructions\n\n› Type instructions and press Enter\n\nenter submit · esc back";
  assert.equal(parse(form, "codex").approvalKind, "codex-answer");
  assert.equal(parse(form.replace("Type instructions and press Enter", "Already editing"), "codex").picker?.kind, "command-panel");
  const access =
    "      Enable full access?\n\n› _   When Codex runs with full access, it can edit any file.\n\n    › 1. Yes, continue anyway  Apply full access for this session\n      2. Cancel                Go back without enabling full access\n\n      enter select · esc back";
  const picker = parse(access, "codex").picker;
  assert.ok(picker);
  assert.equal(picker.options[1]?.text, "Cancel");
  assert.equal(picker.options[0]?.description, "Apply full access for this session");
  assert.equal(picker.notice, "When Codex runs with full access, it can edit any file.");
  assert.equal(parse(access + "\n\n" + newMenu, "codex").picker?.title, "Where should the new conversation run?");
});

await test("a changed Codex confirmation warning invalidates a named response after moving the cursor", async () => {
  const raw =
    "Enable full access?\nWhen Codex runs with full access, it can edit any file.\n› 1. Yes, continue anyway  Apply full access for this session\n  2. Cancel                Go back without enabling full access\nenter select · esc back";
  let current = raw;
  const writes: string[][] = [];
  const request = { address: "t1", app: "codex", pid: 20, turn: 5, prompt: parse(raw, "codex") };
  const core = { foreground: { name: "codex", pid: 20 }, turn: 5, status: { app: "codex", state: "idle" } };
  const controls = {
    selected: () => true,
    identify: () => "codex",
    pause: async () => {},
    hc: async (args: string[]) => {
      if (args[0] === "get") return { code: 0, stdout: JSON.stringify(core) };
      if (args[0] === "read") return { code: 0, stdout: JSON.stringify({ text: current }) };
      writes.push(args);
      current = raw.replace("it can edit any file", "its permission scope has changed").replace("› 1.", "  1.").replace("  2.", "› 2.");
      return { code: 0, stdout: "" };
    },
  };
  await assert.rejects(sendVerifiedAction(request, { kind: "option", index: 1 }, controls), /changed/);
  assert.deepEqual(writes, [["keys", "t1", "down"]]);
});

await test("native commands outside the catalog retain their own terminal input", () => {
  const add = "▔▔▔▔▔▔\nAdd directory to workspace\nDirectory path\n│ ../other-project │\nEnter to add · Esc to cancel";
  assert.equal(parse(add, "claude").picker?.title, "Add directory to workspace");
  const exp =
    "▔▔▔▔▔▔\nExport conversation\n❯ Copy to clipboard  Copy the conversation\n  Save to file       Save Markdown locally\n↑/↓ to navigate · Enter to select · Esc to cancel";
  assert.deepEqual(
    parse(exp, "claude").picker?.options.map((o) => o.text),
    ["Copy to clipboard", "Save to file"],
  );
  const presets =
    "Presets\nNo presets saved. Press n to create one.\nn · new   s · from settings   e · edit   d · delete   esc · close\n› Ask Codex to do anything\ngpt-5.4 default · /repo";
  assert.equal(parse(presets, "codex").picker?.title, "Presets");
  assert.equal(parse(presets + "\n› hello\n• done\n› Ask Codex to do anything", "codex").picker, null);
  assert.equal(parse("New preset\n› Write a prompt or slash command\nenter choose slot · esc back", "codex").picker?.title, "New preset");
  assert.equal(parse("Name thread\n› Type a name and press Enter\nenter submit · esc back", "codex").approvalKind, "codex-answer");
  assert.equal(parse("Name thread\n› my draft\nenter submit · esc back", "codex").picker?.kind, "command-panel");
  const warning =
    "Include logs and session history?\nprivate-path.json\n› 1. Yes  Include files\n  2. No   Omit files\nenter select · esc back";
  const prompt = parse(warning, "codex");
  assert.equal(prompt.picker?.options.length, 0);
  assert.ok(!prompt.rawClean.includes("private-path"));
});

await test("a Codex side chat cannot accept a message or interrupt meant for the saved main thread", async () => {
  const main = "› In the main thread\n• Main answer\n› Ask Codex to do anything\n← for agents · ? for shortcuts";
  const side =
    "› Ask a follow-up question\n← for agents · ? for shortcuts · Side from main thread · ^/ to switch · ^c to close   ⚠ 1 warning · f2 to view";
  const prompt = parse(main, "codex");
  const parsedSide = parseTerminalOutput(side, { agentKey: "codex" });
  assert.equal(parsedSide.meta.picker?.kind, "terminal-only");
  assert.equal(parsedSide.meta.sideChat, true);
  assert.ok(!reconcileLiveControls(main, parsedSide, main, { agentKey: "codex" }).meta.sideChat);
  const request = { address: "t1", app: "codex", agentKey: "codex", pid: 20, turn: 5, prompt };
  const core = { foreground: { name: "codex", pid: 20 }, turn: 5, status: { app: "codex", state: "idle" } };
  const controls = {
    selected: () => true,
    identify: () => "codex",
    hc: async (args: string[]) => {
      assert.ok(["get", "read"].includes(args[0] ?? ""));
      return { code: 0, stdout: JSON.stringify(args[0] === "get" ? core : { text: side }) };
    },
  };
  await assert.rejects(sendVerifiedAction(request, { kind: "message", text: "Main thread only" }, controls), /changed/);
  core.status.state = "working";
  await assert.rejects(sendVerifiedAction(request, { kind: "interrupt" }, controls), /changed/);
});

await test("Claude Code's spinner line is the working activity whatever verb it picks", () => {
  const screen = (line: string) =>
    `● Reading the parser.\n\n${line}\n  ⎿  Tip: Use /btw to ask a side question without interrupting Claude`;
  assert.equal(
    parse(screen("· Nucleating… (11m 50s · ↓ 48.0k tokens)"), "claude", "working").activity,
    "Nucleating… (11m 50s · ↓ 48.0k tokens)",
  );
  assert.equal(parse(screen("✢ Spelunking… (3s · esc to interrupt)"), "claude", "working").activity, "Spelunking… (3s · esc to interrupt)");
  assert.equal(parse(screen("✻ Thinking… (3s)"), "claude", "working").activity, "Thinking… (3s)");
  // A finished tool line is content, not a spinner.
  assert.equal(parse("● Bash(ls)\n  ⎿  done", "claude", "working").activity, null);
});

await test("OpenCode's composer, status bar and hints are chrome, not conversation", () => {
  const screen = [
    "  ┃",
    "  ┃  Remove the fixture dependency",
    "  ┃",
    "     The harness works; uninstalling the package next.",
    "",
    "     + 4 commands, 3 edits, 1 read",
    "",
    "     Fixing the type errors in the new harness.",
    "",
    "     Build · QA Model · 5m 45s · 303.6 tok/s",
    "",
    "     ⠙ 2 commands, 4 edits",
    "",
    "     Press ctrl+b to move running work to the background",
    "",
    "  ┃",
    "  ┃",
    "  ┃  Build · QA Model OpenCode · xhigh",
    "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "   ⬝⬝⬝⬝⬝⬝⬝⬝ esc interrupt          ↓ 1 shell · 173.5K (17%)  ctrl+p commands    ~/repo:main",
  ].join("\n");
  const meta = parse(screen, "opencode", "working");
  assert.equal(meta.activity, "2 commands, 4 edits");
  assert.deepEqual(meta.fingerprint, [
    "Fixing the type errors in the new harness.",
    "+ 4 commands, 3 edits, 1 read",
    "The harness works; uninstalling the package next.",
  ]);
  assert.doesNotMatch(meta.outputPreview ?? "", /OpenCode · xhigh|esc interrupt|ctrl\+b/);
  assert.equal(meta.fresh, undefined);
});
