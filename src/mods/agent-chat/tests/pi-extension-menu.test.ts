import { required } from "./required.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.ts";
import { sendVerifiedAction } from "../mods/agent-chat/screen/terminal-action.ts";

const rule = "─".repeat(86);
function dialog(title: string[], rows: string[], footer = " ↑↓ navigate  enter select  escape/ctrl+c cancel") {
  return [
    "Previous conversation",
    rule,
    "",
    ...title,
    "",
    ...rows,
    "",
    footer,
    "",
    rule,
    "~",
    "0.0%/0 (auto)                                                                  unknown",
  ].join("\n");
}
const keep = dialog([" Which branch?"], [" → Keep the current branch", "   Start a new branch", "   Cancel review"]);
const start = dialog([" Which branch?"], ["   Keep the current branch", " → Start a new branch", "   Cancel review"]);
const parse = (screen: string, status = "idle") => parseTerminalOutput(screen, { agentKey: "pi", status });

await test("Pi's native extension selector stays actionable while the agent is working", () => {
  for (const state of ["idle", "working", "blocked"]) {
    const parsed = parse(keep, state);
    const picker = parsed.meta.picker;
    assert.ok(picker);
    assert.equal(picker.kind, "pi-choice");
    assert.equal(picker.title, "Which branch?");
    assert.equal(picker.selectedOptionIdx, 0);
    assert.deepEqual(
      picker.options.map((o) => o.text),
      ["Keep the current branch", "Start a new branch", "Cancel review"],
    );
    assert.doesNotMatch(JSON.stringify(parsed.messages), /Keep the current branch|enter select/);
  }
  const confirm = parse(dialog([" Confirm release?", " Publish the note?"], [" → Yes", "   No"]), "working");
  assert.equal(confirm.meta.picker?.title, "Confirm release? Publish the note?");
});

await test("Pi choices track wrapped labels, scrolling, cancellation and the live footer", () => {
  const page = dialog(
    [" Which branch?"],
    ["   Branch 4", " with long label", " → Branch 5", "   Branch 6", "  (6/25)"],
    " ↑↓ navigate  enter select\n escape/ctrl+c cancel",
  );
  const picker = parse(page, "working").meta.picker;
  assert.ok(picker);
  assert.deepEqual(
    picker.options.map((o) => [o.text, o.ordinal]),
    [
      ["Branch 4 with long label", 5],
      ["Branch 5", 6],
      ["Branch 6", 7],
    ],
  );
  assert.equal(picker.position, 6);
  assert.equal(picker.total, 25);
  assert.equal(parse(keep + "\nReturned to the chat.", "idle").meta.picker, null);
  assert.equal(parse(keep.replace(" → ", "   "), "idle").meta.picker, null);
});

await test("Pi's searchable subagent selector survives an extension status below its token meter", () => {
  const status = "RTK disabled: rtk binary not found in PATH";
  const screen = dialog(["Select subagent"], [">", "", "→ researcher [builtin]", "  scout [builtin]", "  (1/13)"]) + "\n" + status;
  const { meta } = parse(screen, "idle");
  assert.equal(meta.context, "0.0%/0");
  assert.equal(meta.picker?.kind, "pi-choice");
  assert.deepEqual(
    meta.picker?.options.map((row) => [row.text, row.ordinal]),
    [
      ["researcher [builtin]", 1],
      ["scout [builtin]", 2],
    ],
  );
  assert.equal(parse(screen.replace("\n>\n", "\n> sc\n"), "idle").meta.picker?.kind, "terminal-only");
  const literal = parse(dialog(["Choose"], ["  > compare", "→ other"]), "idle").meta.picker;
  assert.ok(literal);
  assert.deepEqual(
    literal.options.map((row) => row.text),
    ["> compare", "other"],
  );
  assert.equal(parse(screen + "\nThe next answer follows.", "idle").meta.picker, null);
  assert.equal(parse(screen.replace(status, "A previous menu was quoted above."), "idle").meta.picker, null);
  assert.equal(parse(screen.replace("\n~\n", "\nA quoted worksheet:\n"), "idle").meta.picker, null);
  const restored =
    screen +
    "\nAssistant: the selector is closed.\n" +
    [rule, "", rule, "/project", "0.8%/128k (auto)     test-model", status + " ⚡ ~40.0 tok/s (4t in 0.1s) · session ~40.0 tok/s"].join(
      "\n",
    );
  const reply = parseTerminalOutput(restored, { agentKey: "pi", status: "idle", expectPicker: true });
  assert.equal(reply.meta.picker, null);
  assert.equal(reply.meta.context, "0.8%/128k");
  const message = required(reply.messages.at(-1));
  assert.equal(message.role, "assistant");
  assert.match(message.markdown, /the selector is closed\.$/);
});

await test("Pi submits the clicked extension label only after seeing its cursor on the live grid", async () => {
  let screen = keep;
  const sent: string[][] = [];
  const request = { address: "local-pi", app: "pi", pid: 34, prompt: parse(keep, "working").meta };
  const controls = {
    selected: () => true,
    identify: (name: string | null | undefined) => name ?? "",
    hc: async (args: string[]) => {
      if (args[0] === "get")
        return { code: 0, stdout: JSON.stringify({ status: { state: "working", app: "pi" }, foreground: { pid: 34, name: "pi" } }) };
      if (args[0] === "read") return { code: 0, stdout: JSON.stringify({ text: screen }) };
      sent.push(args);
      if (args.at(-1) === "down") screen = start;
      return { code: 0, stdout: "" };
    },
  };
  await sendVerifiedAction(request, { kind: "option", index: 1 }, controls);
  assert.deepEqual(sent, [
    ["keys", "local-pi", "down"],
    ["keys", "local-pi", "enter"],
  ]);
  screen = keep.replace("Which branch?", "A later question?");
  await assert.rejects(sendVerifiedAction(request, { kind: "key", key: "enter" }, controls), /changed/);
  assert.equal(sent.length, 2);
});

await test("clipped Pi choices and remapped shortcuts require the native terminal", () => {
  // Pi 1.5.2 at 37 columns x 28 rows. The list position and cwd are the
  // last painted lines; no confirm/cancel binding can be established.
  const clipped = [
    "Earlier conversation",
    "─".repeat(37),
    "",
    " Select the next branch to start",
    "",
    ...Array.from({ length: 10 }, (_, i) => [(i ? "   " : " → ") + "Branch " + i + " with a longer", " description for the test"]).flat(),
    "  (1/25)",
    "",
    "~",
    "",
  ].join("\n");
  for (const screen of [clipped, keep.replace("enter select  escape/ctrl+c cancel", "ctrl+x select  f7 cancel")]) {
    const prompt = parse(screen, "working").meta.picker;
    assert.equal(required(prompt).kind, "terminal-only");
    assert.deepEqual(required(prompt).options, []);
    assert.equal(required(prompt).selectedOptionIdx, -1);
    assert.match(required(prompt).notice ?? "", /Open the terminal/);
  }
  assert.equal(parse(clipped + "\nA new reply", "idle").meta.picker, null);
  assert.equal(parse(clipped.replace("(1/25)", "Finished."), "idle").meta.picker, null);
  assert.equal(parse(clipped.replace(" → ", "   "), "idle").meta.picker, null);
});

await test("Pi command screens claim the composer even when the CLI still reports done", () => {
  const rule = "─".repeat(60);
  const frame = (rows: string[]) => ["A previous reply", rule, ...rows, rule, "/project", "0.3%/128k (auto)           model"].join("\n");
  const thinking = parse(
    frame([
      "Thinking Level",
      "Shift+Tab cycles thinking levels in-session",
      ">",
      "→ ✓ off       No reasoning",
      "    high      High reasoning",
      "Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel",
    ]),
    "done",
  ).meta.picker;
  assert.equal(required(thinking).kind, "pi-thinking");
  assert.deepEqual(
    required(thinking).options.map((x) => x.text),
    ["off", "high"],
  );
  assert.equal(required(thinking).currentLabel, "Current level");
  for (const rows of [
    [">", "→ Auto-compact      true", "(1/35)", "Type to search · Enter/Space to change · Esc to cancel"],
    ["Resume Session (Current Folder)", 'tab scope · re:<pattern> regex · "phrase" exact', ">", "› first session"],
    ["Model Configuration", ">", "→ ✓ model [localtest]", "Enter toggle · Ctrl+A all · Ctrl+S save · all enabled"],
    ["Session Tree", "↑/↓ move · ←/→ page", "Type to search:", rule, "› • assistant: Result", "(3/3)"],
    [
      "Fork from Message",
      "Select a user message to copy the active path up to that point into a new session",
      rule,
      "› hello",
      " Message 1 of 1",
    ],
  ]) {
    assert.equal(parse(frame(rows), "done").meta.picker?.kind, "terminal-only");
    assert.equal(parse(frame([...rows, rule, ""]), "done").meta.picker, null);
  }
  const auth = parse(
    frame(["Login to Radius", "Enter Radius API key", "> test-input-marker", "(escape/ctrl+c to cancel, enter to submit)"]),
    "done",
  );
  assert.equal(auth.meta.picker?.kind, "sign-in");
  assert.equal(auth.meta.approvalKind, null);
  assert.ok(!JSON.stringify(auth).includes("test-input-marker"));
});
