import assert from "node:assert/strict";
import test from "node:test";
import { terminalEditor } from "../../../shared/terminal-editor.ts";
import { displayColumns } from "../../../shared/text-columns.ts";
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

await test("Claude onboarding owns the editor and never mirrors the API key confirmation", () => {
  const welcome = "Welcome to Claude Code v2.1.339\n\n";
  const style =
    "Choose the text style that looks best with your terminal\nTo change this later, run /theme\n❯ ✔ Auto (match terminal)\nSyntax theme: Monokai Extended (ctrl+t to disable)";
  const key =
    "Detected a custom API key in your environment\nANTHROPIC_API_KEY: sk-ant-...-test-marker\nDo you want to use this API key?\n  Yes\n❯ No (recommended)\nEnter to confirm · Esc to cancel";
  const notes = "Security notes:\n 1. Claude can make mistakes.\n Press Enter to continue";
  for (const screen of [welcome + style, welcome + notes, welcome + key, key]) {
    const result = parseTerminalOutput(screen, { agentKey: "claude", status: null });
    assert.equal(result.meta.picker?.kind, "terminal-only");
    assert.equal(result.meta.picker?.options.length, 0);
    assert.doesNotMatch(JSON.stringify(result), /test-marker/);
    const ready = parse(screen + "\n───────────\n❯\n───────────\n  ? for shortcuts", "claude");
    assert.equal(ready.picker, null);
  }
});

await test("Claude settings distinguishes returning from search from closing the settings panel", () => {
  const settings = [
    "▔▔▔▔▔▔",
    "  Settings  Status   Config   Usage   Stats",
    "  ⌕ Search settings…",
    "  ❯ Auto-compact                                on",
    "",
  ].join("\n");
  const search = parse(settings + "  ↓ to navigate · ↑ to switch tabs · esc to go back", "claude");
  const list = parse(settings + "  ↑/↓ to navigate · space to toggle · / to search · esc to close", "claude");
  assert.equal(search.picker?.cancelLabel, "Go back");
  assert.equal(list.picker?.cancelLabel, "Close");
  assert.equal(promptDismissKey(search, "idle"), "escape");
  assert.equal(promptDismissKey(list, "idle"), "escape");
});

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

await test("Claude model changes retain the cache warning and verify the target model", async () => {
  const raw = [
    "▔▔▔▔▔▔▔▔▔",
    "  Switch model?",
    "  Your next response will be slower and use more tokens",
    "",
    "  This conversation is cached for the current model. Switching to Sonnet",
    "  5.5 means the full history gets re-read.",
    "",
    "  ❯ 1. Yes, switch to Sonnet 5.5",
    "    2. No, go back",
    "",
    "  Enter to confirm · Esc to cancel",
  ].join("\n");
  const prompt = parse(raw, "claude");
  assert.equal(prompt.picker?.kind, "claude-choice");
  assert.match(prompt.picker?.notice ?? "", /Switching to Sonnet 5.5/);
  assert.deepEqual(
    prompt.picker?.options.map((o) => o.text),
    ["Yes, switch to Sonnet 5.5", "No, go back"],
  );
  assert.equal(promptDismissKey(prompt, "idle"), "escape");
  const request = { address: "t1", app: "claude-code", pid: 20, turn: 5, agentKey: "claude", prompt };
  const writes: string[][] = [];
  const core = { foreground: { name: "claude", pid: 20 }, turn: 5, status: { app: "claude-code", state: "idle" } };
  let live = raw.replaceAll("Sonnet", "Haiku");
  const controls = {
    selected: () => true,
    identify: () => "claude",
    hc: async (args: string[]) => {
      if (args[0] === "get") return { code: 0, stdout: JSON.stringify(core) };
      if (args[0] === "read") return { code: 0, stdout: JSON.stringify({ text: live }) };
      writes.push(args);
      return { code: 0, stdout: "" };
    },
  };
  await assert.rejects(sendVerifiedAction(request, { kind: "option", index: 0 }, controls), /changed/);
  assert.deepEqual(writes, []);
  live = raw;
  await sendVerifiedAction(request, { kind: "option", index: 0 }, controls);
  assert.deepEqual(writes, [["keys", "t1", "enter"]]);
  assert.equal(parse(raw.replace("Enter to confirm", "Tab to confirm"), "claude").picker?.options.length, 0);
});

await test("Claude's closing timer keeps Cancel available and only the same live menu accepts a click", async () => {
  const raw = [
    "─────────────────",
    "  Autocompact now defaults to 400k tokens",
    "  Auto will now compact near 400k tokens instead of 1M.",
    "",
    "  ❯ Apply (all models)",
    "    Apply (Haiku 5.5 only)",
    "    Keep 1M",
    "",
    "  Enter to confirm · Esc to close",
  ].join("\n");
  const timed = raw.replace("Enter to confirm", "Closes in 15s · Enter to confirm");
  const prompt = parse(timed, "claude", "blocked");
  assert.equal(prompt.approvalKind, "menu");
  assert.deepEqual(
    requestControls(prompt.approvalKind, prompt.approvalLines).map((row) => row.label),
    ["Apply (all models)", "Apply (Haiku 5.5 only)", "Keep 1M", "Confirm selection", "Cancel"],
  );
  assert.equal(requestIdentity(prompt), requestIdentity(parse(raw, "claude", "blocked")));
  const request = { address: "t1", app: "claude-code", pid: 20, turn: 5, agentKey: "claude", prompt };
  const core = { foreground: { name: "claude", pid: 20 }, turn: 5, status: { app: "claude-code", state: "blocked" } };
  const writes: string[][] = [];
  let live = timed.replace("15s", "14s");
  const controls = {
    selected: () => true,
    identify: () => "claude",
    hc: async (args: string[]) => {
      if (args[0] === "get") return { code: 0, stdout: JSON.stringify(core) };
      if (args[0] === "read") return { code: 0, stdout: JSON.stringify({ text: live }) };
      writes.push(args);
      if (args[2] === "down") live = timed.replace("15s", "13s").replace("❯ Apply", "  Apply").replace("    Keep", "  ❯ Keep");
      return { code: 0, stdout: "" };
    },
  };
  await sendVerifiedAction(request, { kind: "key", key: "escape" }, controls);
  await sendVerifiedAction(request, { kind: "request-option", index: 2 }, controls);
  for (live of [timed.replace("Haiku", "Sonnet"), timed.replace("close", "cancel"), timed.replace("400k", "500k"), "❯ "]) {
    await assert.rejects(sendVerifiedAction(request, { kind: "key", key: "escape" }, controls), /changed/);
  }
  assert.deepEqual(writes, [
    ["keys", "t1", "escape"],
    ["keys", "t1", "down", "down"],
    ["keys", "t1", "enter"],
  ]);
});

function changesPane(rows: string[]) {
  const right = [
    "              ✕",
    "1 file changed         source: Current ▾",
    "no commits yet — showing staged and new files",
    "",
    "header.ts",
  ];
  return [...right.map(() => ""), ...rows].map((row, i) => row.padEnd(80) + "│" + (right[i] || "")).join("\n");
}

await test("Claude's Changes pane cannot conceal composer input or contribute file names to the chat", () => {
  const grid = (value: string) =>
    [
      changesPane(["● Done", ""]).replace("source: Current", "/diff to close  source: Current"),
      "────────────────────",
      "❯ " + value,
      "────────────────────",
      "  ⏸ manual mode on · ? for shortcuts",
    ].join("\n");
  const draft = grid("draft │ 本文");
  assert.equal(terminalEditor(draft.split("\n"), "claude")?.value, "draft │ 本文");
  const meta = parse(draft, "claude");
  assert.equal(meta.picker?.title, "Unsent terminal input");
  assert.doesNotMatch(meta.rawClean, /draft|header\.ts/);
  assert.equal(terminalEditor(grid("").split("\n"), "claude")?.value, "");
  assert.equal(parse(grid(""), "claude").picker, null);
  const ordinary = "────────────────────\n❯ draft │ 1 file changed      source: Current ▾\n────────────────────\n  ⏸ manual mode on";
  assert.match(terminalEditor(ordinary.split("\n"), "claude")?.value ?? "", /source: Current ▾/);
});

await test("Claude's edit prompt keeps diff and scope across a sidebar and a wrapped footer", () => {
  const body = [
    "────────────────────",
    " Edit file",
    " text.txt",
    "",
    "╌╌╌╌╌╌╌",
    " 1 -before",
    " 1 +日本語 │ after",
    "╌╌╌╌╌╌╌",
    "",
    " Do you want to make this edit to",
    " text.txt?",
    " ❯ 1. Yes",
    "   2. Yes, and switch to accept edits",
    "      for this session (shift+tab)",
    "   3. No",
    "",
    " Tab to amend · Esc to",
    " cancel",
  ];
  for (const text of [body.join("\n"), changesPane(body)]) {
    const prompt = parse(text, "claude", "blocked");
    assert.equal(prompt.approvalKind, "claude-permission");
    assert.ok(prompt.approvalLines.includes(" 1 +日本語 │ after"));
    assert.deepEqual(
      requestControls(prompt.approvalKind, prompt.approvalLines).map((r) => r.label),
      ["Yes", "Yes, and switch to accept edits for this session (shift+tab)", "No", "Cancel"],
    );
    assert.notEqual(requestIdentity(prompt), requestIdentity(parse(text.replace("after", "changed"), "claude", "blocked")));
    assert.notEqual(requestIdentity(prompt), requestIdentity(parse(text.replaceAll("text.txt", "main.txt"), "claude", "blocked")));
    assert.notEqual(parse(text.replace("Edit file", ""), "claude", "blocked").approvalKind, "claude-permission");
    assert.notEqual(parse(text.replace("╌╌╌╌╌╌╌", ""), "claude", "blocked").approvalKind, "claude-permission");
  }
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

await test("Claude file creation confirms a rejection only while both filename and content still match", async () => {
  const file = [
    "───────────────",
    " Create file",
    " example.txt",
    "",
    "╌╌╌╌╌╌╌",
    "  1 original",
    "  2 テスト",
    "╌╌╌╌╌╌╌",
    "",
    " Do you want to create example.txt?",
    " ❯ 1. Yes",
    "   2. Yes, and switch to accept edits",
    "      for this session (shift+tab)",
    "   3. No",
    "",
    " Tab to amend · Esc to cancel",
  ].join("\n");
  const prompt = parse(file, "claude", "blocked");
  assert.equal(prompt.approvalKind, "claude-permission");
  assert.deepEqual(
    requestControls(prompt.approvalKind, prompt.approvalLines).map((row) => row.label),
    ["Yes", "Yes, and switch to accept edits for this session (shift+tab)", "No", "Cancel"],
  );
  const selected = file.replace("❯ 1.", "  1.").replace("   3.", " ❯ 3.");
  const request = { address: "t1", app: "claude-code", agentKey: "claude", pid: 7, turn: 1, prompt };
  for (const next of [
    selected,
    selected.replaceAll("example.txt", "other.txt"),
    selected.replace("original", "new content"),
    selected.slice(selected.indexOf(" Do you")),
  ]) {
    let screen = file;
    const writes: string[][] = [];
    const core = { foreground: { name: "claude", pid: 7 }, turn: 1, status: { app: "claude-code", state: "blocked", kind: "permission" } };
    const send = sendVerifiedAction(
      request,
      { kind: "request-option", index: 2 },
      {
        selected: () => true,
        identify: () => "claude",
        core: () => core,
        screen: () => screen,
        hc: async (args) => {
          screen = next;
          writes.push(args);
          return { code: 0, stdout: "" };
        },
      },
    );
    if (next === selected) await send;
    else await assert.rejects(send, /changed/);
    assert.deepEqual(writes, [["keys", "t1", "down", "down"], ...(next === selected ? [["keys", "t1", "enter"]] : [])]);
  }
});

const ask = (page: string) => parseTerminalOutput(page, { agentKey: "claude", status: "blocked", statusKind: "question" }).meta;
const question = "──────────────\n  Ask · Fruit\n\n  Which fruit?\n";
const choose = question + "  ❯ 1. Apple\n       Red\n    2. Type something else\n\n  ↑/↓ to navigate · Enter to select · Esc to cancel";
const other =
  question + "    1. Apple\n       Red\n  ❯ 2. Type something else\n\n  Enter to submit · ctrl+g to edit in Vim · Esc to cancel";
const several =
  question +
  "  ❯ 1. [ ] Apple\n           Red\n    2. [✔] Kiwi\n           Green\n    3. [ ] Type something else\n       Submit\n\n  ↑/↓ to navigate · Space to toggle · Esc to cancel";

function claudeQuestions(initial: string, next = initial) {
  let text = initial;
  const prompt = ask(initial);
  const request = { address: "t1", app: "claude-code", pid: 20, turn: 5, agentKey: "claude", prompt };
  const writes: string[][] = [];
  const core = { foreground: { name: "claude", pid: 20 }, turn: 5, status: { app: "claude-code", state: "blocked", kind: "question" } };
  const send = (action: Parameters<typeof sendVerifiedAction>[1]) =>
    sendVerifiedAction(request, action, {
      selected: () => true,
      identify: () => "claude",
      core: () => core,
      screen: () => text,
      hc: async (args) => {
        writes.push(args);
        text = next;
        return { code: 0, stdout: "" };
      },
    });
  return {
    prompt,
    writes,
    send,
    change: (s: string) => {
      text = s;
    },
  };
}

await test("Claude without a title report handles wrapped questions and keeps native drafts out of chat", () => {
  const parseQuiet = (input: string) => parseTerminalOutput(input, { agentKey: "claude", status: null });
  assert.equal(parseQuiet(choose).meta.approvalKind, "claude-question");
  assert.equal(parseQuiet(several).meta.approvalKind, "claude-question");
  for (const input of [
    other,
    other.replace(" · Esc to cancel", " ·\n  Esc to cancel"),
    other
      .replace("Ask · Fruit", "Ask ·\n  Fruit")
      .replace(
        "Enter to submit · ctrl+g to edit in Vim · Esc to cancel",
        "Enter to\n  submit ·\n  ctrl+g to\n  edit in\n  Vim · Esc\n  to cancel",
      ),
  ]) {
    assert.equal(parseQuiet(input).meta.approvalKind, "claude-answer");
    const draft = input.replace("Type something else", "private note");
    for (const text of [draft, draft.slice(draft.indexOf("Which fruit?"))]) {
      const result = parseQuiet(text);
      assert.equal(result.meta.approvalKind, "claude-input");
      assert.doesNotMatch(JSON.stringify(result), /private note/);
      assert.deepEqual(requestControls("claude-input", result.meta.approvalLines), []);
    }
    const next = parseQuiet(draft + "\n──────────────\n❯ \n──────────────\n  ? for shortcuts");
    assert.ok(!next.meta.approvalKind);
  }
});

await test("Claude opens its free-text field on movement and accepts a separate answer only while the field is empty", async () => {
  const h = claudeQuestions(choose, other);
  await h.send({ kind: "request-option", index: 1 });
  assert.deepEqual(h.writes, [["keys", "t1", "down"]]);
  const field = claudeQuestions(other);
  assert.equal(field.prompt.approvalKind, "claude-answer");
  const busy = other.replace("Type something else", "unfinished");
  assert.equal(ask(busy).approvalKind, "claude-input");
  assert.doesNotMatch(JSON.stringify(ask(busy)), /unfinished/);
  const reply = { kind: "reply" as const, text: "梨 🍐" };
  for (const stale of [busy, choose, other.replace("Which fruit?", "Another question?")]) {
    field.change(stale);
    await assert.rejects(field.send(reply), /changed/);
  }
  field.change(other);
  await field.send(reply);
  assert.deepEqual(field.writes, [["send", "--force", "--", "t1", "梨 🍐"]]);
});

await test("Claude can keep the navigation hint when moving to its free-text answer", async () => {
  const input = other.replace("Enter to submit", "↑/↓ to navigate · Enter to submit");
  const h = claudeQuestions(choose, input);
  await h.send({ kind: "request-option", index: 1 });
  assert.deepEqual(h.writes, [["keys", "t1", "down"]]);
  const field = claudeQuestions(input);
  assert.equal(field.prompt.approvalKind, "claude-answer");
  await field.send({ kind: "reply", text: "Custom" });
  assert.deepEqual(field.writes, [["send", "--force", "--", "t1", "Custom"]]);
  for (const stale of [
    input.replace("Apple", "Orange"),
    input.replace("Type something else", "private"),
    input.replace("submit", "confirm"),
  ]) {
    const mismatch = claudeQuestions(choose, stale);
    await assert.rejects(mismatch.send({ kind: "request-option", index: 1 }), /changed/);
    assert.deepEqual(mismatch.writes, [["keys", "t1", "down"]]);
  }
});

await test("Claude's multiple selections toggle with Space and only the verified Submit row can commit them", async () => {
  const toggle = several.replace("❯ 1.", "  1.").replace("  2.", "❯ 2.");
  const submit = several.replace("❯ 1.", "  1.").replace("       Submit", "  ❯    Submit").replace("Space to toggle", "Enter to confirm");
  for (const [index, after, key] of [
    [1, toggle, "space"],
    [3, submit, "enter"],
  ] as const) {
    const h = claudeQuestions(several, after);
    await h.send({ kind: "request-option", index });
    assert.deepEqual(h.writes, [
      ["keys", "t1", ...Array<string>(index).fill("down")],
      ["keys", "t1", key],
    ]);
    for (const stale of [
      after.replace("[✔]", "[ ]"),
      after.replace("Which fruit?", "Next?"),
      after.replace("Esc to cancel", "Esc to accept"),
    ]) {
      const changed = claudeQuestions(several, stale);
      await assert.rejects(changed.send({ kind: "request-option", index }), /changed/);
      assert.equal(changed.writes.length, 1);
    }
  }
  const pages = choose.replace("Ask · Fruit", "Ask  Fruit   Count   Submit").replace("Enter to select", "←/→ to switch · Enter to select");
  const h = claudeQuestions(pages);
  await h.send({ kind: "key", key: "right" });
  assert.deepEqual(h.writes, [["keys", "t1", "right"]]);
  await assert.rejects(claudeQuestions(choose).send({ kind: "key", key: "right" }), /changed/);
});

await test("Codex fingerprints include turns shown by a daemon-backed client", () => {
  const meta = parse("› LIVE_SWITCH_B\n\n• ACK_LIVE_SWITCH_B\n\nWorked for <1s\n› Ask Codex to do anything", "codex");
  assert.ok(meta.fingerprint.includes("ACK_LIVE_SWITCH_B"));
  assert.ok(meta.fingerprint.includes("LIVE_SWITCH_B"));
  assert.ok(!meta.fingerprint.includes("Ask Codex to do anything"));
});

await test("a pinned Codex prompt above a clipped answer never absorbs the visible answer", () => {
  const prompt = "same message in two tabs";
  const rows = [
    "› " + prompt,
    "  44. Current reply",
    "  45. Still the reply",
    "",
    "  Last line",
    "  └ Tip: Use /fork to branch the current chat into a new one.",
    "",
    "  Worked for <1s • 17:04",
    "",
    "› Ask Codex to do anything",
    "",
    "  gpt-5.4 default · /project",
  ];
  for (const sentPrompts of [[], [prompt]]) {
    const { messages } = parseTerminalOutput(rows.join("\n"), { agentKey: "codex", status: "done", sentPrompts });
    assert.deepEqual(
      messages.map((m) => (m.role === "user" ? m.text : m.markdown)),
      [prompt, "44. Current reply\n45. Still the reply\n\nLast line"],
    );
  }
  const normal = ["› first line", "  second line", "", "• The reply", "", ...rows.slice(6)];
  const { messages } = parseTerminalOutput(normal.join("\n"), { agentKey: "codex", status: "done" });
  assert.deepEqual(
    messages.map((m) => (m.role === "user" ? m.text : m.markdown)),
    ["first line\nsecond line", "The reply"],
  );
});

await test("a clipped Codex command still identifies its saved output after the header scrolls away", () => {
  const output = Array.from({ length: 24 }, (_, i) => "    " + (4073 + i));
  const grid = [
    "    24",
    "    … +4049 lines (^t to view",
    "    transcript)",
    ...output,
    "",
    "  Worked for <1s • 22:49",
    "",
    "› Ask Codex to do anything",
    "",
    "  gpt-5.4 default · /repo",
  ];
  const tail = parse(grid.join("\n"), "codex").fingerprint;
  assert.ok(tail.some((line) => line.endsWith("4094\\n4095\\n4096")));
  const full = parse(
    ["› earlier message 1", "› earlier message 2", "› earlier message 3", "• You ran seq 1 4096", "  └ 1", ...grid].join("\n"),
    "codex",
  );
  assert.equal(full.fingerprint[0], "seq 1 4096");
});

await test("Codex startup tips and repeated list items never displace the user's turn", () => {
  const raw = [
    "  >_ OpenAI Codex (v0.177.3)",
    "     /project",
    "",
    "  Tip: Press ^o to copy the latest agent response as Markdown.",
    "",
    "› after codex branch switch",
    "",
    "• Demo reply for after codex branch switch.",
    "",
    "  One → two → three.",
    "",
    "  • With markup",
    "  • And a second item",
    "",
    "  Worked for <1s • 10:48",
    "",
    "› Ask Codex to do anything",
    "",
    "  gpt-5.4 default · /project",
    "  ← for agents · ? for shortcuts",
  ].join("\n");
  const { meta, messages } = parseTerminalOutput(raw, { agentKey: "codex", status: "idle" });
  assert.equal(meta.fingerprint[0], "after codex branch switch");
  assert.deepEqual(
    messages.map((m) => m.role),
    ["user", "assistant"],
  );
  const assistant = messages[1];
  assert.ok(assistant?.role === "assistant");
  assert.match(assistant.markdown, /^Demo reply/);
  assert.match(assistant.markdown, /- With markup\n- And a second item/);
  assert.doesNotMatch(assistant.markdown, /Worked for/);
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

await test("Codex side chat stays separate with a numbered, compressed, or hidden switching hint", () => {
  const prompt = "› Ask a follow-up question\n\n  gpt-5.4 default · /tmp/chat · Agent\n  ";
  const main = "› Ask Codex to do anything\n\n  gpt-5.4 default · /tmp/chat\n  ← for agents · ? for shortcuts · ^/ for side";
  for (const screen of [
    prompt + "← for agents · ? for shortcuts · Side 1/1 from main thread · ^/ to cycle · ^c to close",
    prompt + "← for agents · Side 1/1 from main thread · ^/ to cycle · ^c to close ⚠ 1",
    prompt + "← for agents · ? for shortcuts  ⚠ 1",
    prompt.replace("Ask a follow-up question", "a private note") + "Side 1/2 from main thread · ^/ to cycle · ^c to close",
    prompt.replace("Ask a follow-up question", "a private note") + "Side 1/2 from main thread · ctrl+/ to cycle · ctrl+c to close",
  ]) {
    const state = parseTerminalOutput(screen, { agentKey: "codex" });
    assert.equal(state.meta.sideChat, true, screen);
    assert.equal(state.meta.picker?.kind, "terminal-only");
    assert.equal(state.meta.rawClean, "");
    assert.deepEqual(state.messages, []);
    assert.ok(!parse(screen + "\n" + main, "codex").sideChat);
  }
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

await test("OpenCode keeps sidebar titles, token counts and MCP state out of the live conversation", () => {
  for (const width of [115, 161]) {
    const row = (left: string, right: string) => left + " ".repeat(width + 2 - displayColumns(left)) + right;
    const question = "他にもうバグは無さそうですか？🌱\n改行 ‘引用’";
    const reply = "確認完了 🌱";
    const raw = [
      row("  ┃", "Not the reply"),
      "  ┃  他にもうバグは無さそうですか？🌱",
      row("  ┃  改行 ‘引用’", "Context"),
      row("  ┃", "133 tokens"),
      row("", "0% used"),
      "     " + reply,
      row("", "MCP"),
      row("     Build · QA Two · 780ms", "• server                Connecting"),
      "",
      "  ┃",
      "  ┃",
      "  ┃",
      "  ┃  Build · QA Two",
      "  ╹" + "▀".repeat(width - 5),
      row("  C:\\work:main      ctrl+p commands", "C:\\work:main"),
    ].join("\n");
    for (const columns of [width + 42, undefined]) {
      const { meta, messages } = parseTerminalOutput(raw, { agentKey: "opencode", status: "idle", columns });
      assert.equal(meta.conversationHint, question);
      assert.deepEqual(
        messages.map((m) => (m.role === "user" ? m.text : m.markdown)),
        [question, reply],
      );
      assert.doesNotMatch(JSON.stringify(meta.fingerprint), /Not the reply|Context|133 tokens|MCP|Connecting/);
      assert.equal(meta.openCodeEnd?.tail, reply);
    }
  }
});

await test("OpenCode matches older turns while the jump button covers the edge of the next question", () => {
  const lines = [
    " ┃",
    " ┃  前の質問",
    " ┃",
    "",
    "    Jump to latest ↓",
    "",
    " ┃",
    " ┃  続きと",
    " ┃  回答",
    " ┃",
    "",
    "    Earlier reply",
    "",
    "    Build · QA Two · 625ms",
    "",
  ];
  const input = [" ┃", " ┃", " ┃", " ┃ QA Two · medium", " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀", " /…/repo"];
  const parse = (middle: string[]) =>
    parseTerminalOutput([...lines, ...middle, ...input].join("\n"), { agentKey: "opencode", status: "idle" });
  for (const label of ["Jump to latest ↓", "Jump to", "Jump", "Loading session history…"]) {
    const { meta, messages } = parse([" ┃", "     " + label]);
    assert.deepEqual(meta.openCodeHistory, ["前の質問", "続きと\n回答"]);
    assert.equal(meta.openCodeEnd, undefined);
    assert.deepEqual(meta.fingerprint, parse([""]).meta.fingerprint);
    assert.deepEqual(
      messages.map((m) => (m.role === "user" ? m.text : m.markdown)),
      ["前の質問", "Jump to latest ↓", "続きと\n回答", "Earlier reply"],
    );
  }
  assert.equal(parse([""]).meta.openCodeHistory, undefined);
  assert.equal(parse([""]).meta.openCodeEnd?.tail, "Earlier reply");
});

await test("OpenCode recognizes an interrupted turn across narrow grid rows and hc wrap flags with a draft", () => {
  for (const [width, answer, footer] of [
    [10, ["Strea", "ming", "15"], ["Build", "· 13.", "1s ·", "inter", "rupte", "d"]],
    [12, ["Streami", "ng 15"], ["Build ·", "13.1s ·", "interru", "pted"]],
    [18, ["Streaming 15"], ["Build · 13.1s", "· interrupted"]],
    [23, ["Streaming 15"], ["Build · 13.1s ·", "interrupted"]],
    [38, ["Streaming 15"], ["Build · QA Two · 13.1s ·", "interrupted"]],
  ] as const) {
    const input = [" ┃", " ┃ unsent", " ┃", " ┃ QA Two", " ╹" + "▀".repeat(width - 3), " /…/repo"];
    const rows = [...answer, "", ...footer].map((row) => row && "    " + row);
    for (const output of [
      rows,
      [
        rows
          .map((line) => line.padEnd(width))
          .join("")
          .trimEnd(),
      ],
    ]) {
      const { meta, messages } = parseTerminalOutput([...output, ...input].join("\n"), { agentKey: "opencode", status: "idle" });
      assert.equal(meta.picker?.terminalInput, true);
      assert.equal(meta.openCodeEnd?.interrupted, true);
      assert.equal(meta.openCodeEnd?.tail.replace(/\s/g, ""), "Streaming15");
      assert.doesNotMatch(JSON.stringify(messages), /interru|Build ·|unsent/);
    }
  }
});

await test("OpenCode keeps the next boxed question after an interrupted answer", () => {
  const raw = [
    "    Reply text",
    "",
    "    Build · 13.1s",
    "    · interrupted",
    "",
    " ┃",
    " ┃  Follow-up",
    " ┃",
    "",
    " ┃",
    " ┃",
    " ┃",
    " ┃ QA Two",
    " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    " /…/repo",
  ];
  const { meta } = parseTerminalOutput(raw.join("\n"), { agentKey: "opencode", status: "working" });
  assert.equal(meta.conversationHint, "Follow-up");
  assert.equal(meta.openCodeEnd, undefined);
});

await test("OpenCode matches the visible question even when different replies end with identical lines", () => {
  for (const indent of [" ", "  "]) {
    const edge = indent + "┃";
    const text = indent + "   ";
    const raw = [
      edge,
      edge + "  前の質問",
      edge,
      "",
      text + "Earlier reply",
      "",
      edge,
      edge + "  QA-882 新規",
      edge + "  セッション",
      edge,
      "",
      text + "First **paragraph**.",
      "",
      text + "- With markup",
      text + "- And a second item",
      "",
      text + "Build · QA Two",
      "",
      edge,
      edge + "  private draft",
      edge,
      edge + indent + (indent.length === 1 ? "QA Two · medium" : "Build · QA Two Local · medium"),
      indent + "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
      indent.length === 1 ? " /…/repo" : "  ctrl+p commands",
    ].join("\n");
    const { meta, messages } = parseTerminalOutput(raw, { agentKey: "opencode", status: "idle" });
    assert.equal(meta.conversationHint, "QA-882 新規\nセッション");
    assert.equal(meta.picker?.title, "Unsent terminal input");
    assert.ok(!JSON.stringify({ meta, messages }).includes("private draft"));
    assert.deepEqual(
      messages.map((m) => [m.role, m.role === "user" ? m.text : m.markdown]),
      [
        ["user", "前の質問"],
        ["assistant", "Earlier reply"],
        ["user", "QA-882 新規\nセッション"],
        ["assistant", "First **paragraph**.\n\n- With markup\n- And a second item"],
      ],
    );
    assert.equal(parse([edge, edge + "  $ printf hello", edge, edge + "  hello", edge].join("\n"), "opencode").conversationHint, null);
  }
});

await test("Codex folds terminal patch rows and command summaries separately from the surrounding reply", () => {
  const lines = [
    "› 修正して",
    "",
    "• Show details と Ran 2 commands の見え方を調べます。",
    "    ▸ Ran 2 commands",
    "",
    "• Edited 2 files (+3 -1)",
    "  └ src/state.ts (+2 -1)",
    "    3804 +    const multi = true",
    "         ⋮",
    "    3877 -    if (selected) send()",
    "",
    "  └ tests/action.ts (+1 -0)",
    "    2025 +test('answer', () => {})",
    "    + Show details",
    "    ▸ 31 more lines · Ran 3 commands",
    "",
    "• 修正しました。",
    "",
    "• Working (1m 12s • esc to interrupt)",
    "  └ Reading files",
  ];
  for (const start of [0, 6, 7, 10, 11]) {
    const { messages } = parseTerminalOutput(lines.slice(start).join("\n"), { agentKey: "codex", status: "working" });
    const answer = messages.at(-1);
    assert.ok(answer?.role === "assistant");
    assert.equal(answer.markdown, start === 0 ? lines[2]?.slice(2) + "\n\n修正しました。" : "修正しました。");
    assert.match(JSON.stringify(answer.activities), /test\('answer'/u);
    assert.equal(answer.activities.at(-1)?.title, "31 more lines · Ran 3 commands");
  }
  const code = ["```text", ...lines.slice(5, 14), "```"].join("\n");
  const fenced = parseTerminalOutput(code, { agentKey: "codex" }).messages[0];
  assert.ok(fenced?.role === "assistant");
  assert.equal(fenced.markdown, code);
});

await test("live status stays out of chat and previews without eating the last sentence of an answer", () => {
  for (const line of ["• Working", "◦ Working…", "• Working (1m 30s)", "• Working (3s • esc to interrupt)", "• Thinking..."]) {
    const { messages, meta } = parseTerminalOutput("› A question\n\n" + line, { agentKey: "codex", status: "working" });
    assert.deepEqual(
      messages.map((m) => m.role),
      ["user"],
      line,
    );
    assert.doesNotMatch(meta.outputPreview ?? "", /Working|Thinking/);
  }
  for (const [agentKey, bullet] of [
    ["claude", "●"],
    ["codex", "•"],
  ] as const) {
    for (const status of ["working", "done"]) {
      for (const text of [
        "Working with files is safe.",
        "Working directory (main)",
        "Reading the parser.",
        "Writing tests.",
        ...(status === "done" ? ["Working"] : []),
      ]) {
        const { messages, meta } = parseTerminalOutput(bullet + " " + text, { agentKey, status });
        assert.equal(meta.activity, null, text);
        assert.ok(meta.outputPreview?.includes(text), text);
        assert.ok(
          messages.some((m) => m.role === "assistant" && m.markdown.includes(text)),
          text,
        );
      }
    }
  }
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
