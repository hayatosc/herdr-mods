import assert from "node:assert/strict";
import test from "node:test";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.ts";
import { sendVerifiedAction } from "../mods/agent-chat/screen/terminal-action.ts";

function trustScreen(folder = "/tmp/example work", selected = 0) {
  // GitHub Copilot CLI 1.0.117 as returned by hc read --lines 0.
  const labels = ["Yes", "Yes, and remember this folder for future sessions", "No (Esc)"];
  const body = [
    "Confirm folder trust",
    "─".repeat(62),
    "╭────────────────────────╮",
    "│ " + folder + " │",
    "╰────────────────────────╯",
    "",
    "Copilot can read files in this folder and, with your permission,",
    "edit them or run code and shell commands.",
    "",
    "Git commands run in this folder may use configuration from the enclosing repository",
    "and execute programs configured by that repository.",
    "",
    "Do you trust the files in this folder?",
    "",
    ...labels.map((label, i) => (i === selected ? "❯ " : "  ") + (i + 1) + ". " + label),
    "",
    "↑/↓ to navigate · enter to select · esc to cancel",
  ];
  return [
    "[Current]  Sessions   Issues   Pull requests   Gists",
    "╭" + "─".repeat(86) + "╮",
    ...body.map((line) => "│ " + line.padEnd(84) + " │"),
    "╰" + "─".repeat(86) + "╯",
  ].join("\n");
}
const parse = (screen: string, options = {}) => parseTerminalOutput(screen, { agentKey: "copilot", status: "idle", ...options }).meta;

await test("Copilot's screen reader preserves the exact folder, cursor and scopes without an outer frame", () => {
  const reader = trustScreen("/tmp/demo", 1)
    .split("\n")
    .slice(2, -1)
    .map((line) => line.slice(2, -2).trimEnd().replace(/^❯ /u, "Current selection: "))
    .join("\n");
  const picker = parse(reader).picker;
  assert.equal(picker?.kind, "copilot-trust");
  assert.equal(picker?.title, "Confirm folder trust · /tmp/demo");
  assert.equal(picker?.selectedOptionIdx, 1);
  for (const grid of [
    reader.replace("Current selection: ", ""),
    reader.replace("No (Esc)", "Yes"),
    reader.replace("/tmp/demo", "/tmp/…"),
    reader + "\nDialog closed",
  ])
    assert.notEqual(parse(grid).picker?.kind, "copilot-trust");
});

await test("a custom status row only follows a live folder dialog with the matching profile setting", async () => {
  const line = "\nstatus 日本語 ☕";
  const grid = trustScreen() + line;
  const flag = { copilotStatusLine: true };
  const prompt = parse(grid, flag);
  assert.equal(prompt.picker?.kind, "copilot-trust");
  assert.doesNotMatch(JSON.stringify(prompt), /☕/u);
  assert.notEqual(parse(grid).picker?.kind, "copilot-trust");
  let screen = trustScreen("/tmp/other") + line;
  const request = { app: "copilot", address: "t1", pid: 42, prompt, ...flag };
  const writes: string[][] = [];
  const controls = {
    selected: () => true,
    identify: (name?: string | null) => name ?? "",
    hc: async (args: string[]) => {
      if (args[0] === "get")
        return {
          code: 0,
          stdout: JSON.stringify({ status: { app: "copilot", state: "idle" }, foreground: { pid: 42, name: "MainThread" } }),
        };
      if (args[0] === "read") return { code: 0, stdout: JSON.stringify({ text: screen }) };
      writes.push(args);
      return { code: 0, stdout: "" };
    },
  };
  await assert.rejects(sendVerifiedAction(request, { kind: "option", index: 0 }, controls), /changed/);
  assert.deepEqual(writes, []);
  screen = grid;
  await sendVerifiedAction(request, { kind: "option", index: 0 }, controls);
  assert.deepEqual(writes, [["keys", "t1", "enter"]]);
});

await test("Copilot's live idle trust menu identifies the exact directory and both trust scopes", () => {
  for (const folder of ["/tmp/example work", "C:\\Work Trees\\repo", "\\\\host\\share\\repo"]) {
    const grid = trustScreen(folder);
    for (const options of [{}, { status: "blocked", statusKind: "permission" }]) {
      const picker = parse(grid, options).picker;
      assert.ok(picker);
      assert.equal(picker.kind, "copilot-trust");
      assert.equal(picker.title, "Confirm folder trust · " + folder);
      assert.equal(picker.selectedOptionIdx, 0);
      assert.deepEqual(
        picker.options.map((o) => o.text),
        ["Yes", "Yes, and remember this folder for future sessions", "No (Esc)"],
      );
      assert.match(picker.notice ?? "", /Git commands run in this folder/);
    }
    assert.equal(parse(grid + "\nCopilot has closed the trust dialog.").picker, null);
    assert.equal(parse(grid, { agentKey: "bash", detectRequests: false }).picker, null);
    assert.notEqual(parse(grid, { agentKey: "copilot-other" }).picker?.kind, "copilot-trust");
  }
  for (const grid of [
    trustScreen("/tmp/…"),
    trustScreen().replace("│ /tmp/example work │", "│ folder unavailable │"),
    trustScreen().replace("enter to select", "other key"),
    trustScreen().replace("3. No (Esc)", "3. Changed label"),
    trustScreen().replace("to navigate · enter", "to navigate · pgup/pgdn to scroll · enter"),
  ]) {
    assert.equal(parse(grid).picker?.kind, "terminal-only");
    assert.equal(parse(grid).picker?.options.length, 0);
  }
  const narrow = trustScreen()
    .replace("files in this folder?", "files in this │\n│ folder?")
    .replace("future sessions", "future │\n│ sessions")
    .replace("esc to cancel", "esc to │\n│ cancel");
  assert.equal(parse(narrow).picker?.kind, "copilot-trust");
});

await test("Copilot blocks normal messages and verifies the directory again before selecting the requested label", async () => {
  let screen = trustScreen();
  const request = { app: "copilot", address: "copilot:test", pid: 42, prompt: parse(screen) };
  const sent: string[][] = [];
  let next = trustScreen(undefined, 2);
  const controls = {
    selected: () => true,
    identify: (name: string | null | undefined) => name ?? "",
    hc: async (args: string[]) => {
      if (args[0] === "get")
        return {
          code: 0,
          stdout: JSON.stringify({
            status: { app: "copilot", state: "idle" },
            foreground: { pid: 42, name: "MainThread" },
          }),
        };
      if (args[0] === "read") return { code: 0, stdout: JSON.stringify({ text: screen }) };
      sent.push(args);
      if (args.at(-1) === "down") screen = next;
      return { code: 0, stdout: "" };
    },
  };
  await assert.rejects(sendVerifiedAction(request, { kind: "message", text: "New question" }, controls), /changed/);
  assert.deepEqual(sent, []);
  await sendVerifiedAction(request, { kind: "option", index: 2 }, controls);
  assert.deepEqual(sent, [
    ["keys", request.address, "down", "down"],
    ["keys", request.address, "enter"],
  ]);
  sent.length = 0;
  screen = trustScreen();
  next = trustScreen("/tmp/a different workspace", 2);
  await assert.rejects(sendVerifiedAction(request, { kind: "option", index: 2 }, controls), /changed/);
  assert.deepEqual(sent, [["keys", request.address, "down", "down"]]);
});
