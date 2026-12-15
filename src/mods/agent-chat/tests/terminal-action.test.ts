import { required } from "./required.ts";
import type { Action } from "../mods/agent-chat/screen/terminal-action.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { parseTerminalOutput, reconcileLiveControls } from "../mods/agent-chat/screen/terminal-parser.ts";
import { promptDismissKey, sendVerifiedAction } from "../mods/agent-chat/screen/terminal-action.ts";
import { requestControls } from "../mods/agent-chat/screen/terminal-request.ts";

function initialStatus(state: string | null): { state: string; app: string; kind?: string } | null {
  return state ? { state, app: "codex" } : null;
}
function fixture(raw: string, status: string | null = "blocked") {
  const core = { turn: 4, created_ms: 12, status: initialStatus(status), foreground: { name: "codex", pid: 34 } };
  const data = { text: raw };
  const writes: string[][] = [];
  const request: Parameters<typeof sendVerifiedAction>[0] & { app: string } = {
    app: "codex",
    address: "lab/t5",
    pid: 34,
    turn: 4,
    createdMs: 12,
    expectPicker: true,
    prompt: parseTerminalOutput(raw, { agentKey: "codex", status, expectPicker: true }).meta,
  };
  const tools: Parameters<typeof sendVerifiedAction>[2] = {
    identify: (app: string | null | undefined) => app ?? "",
    selected: () => true,
    hc: async (args: string[]) => {
      if (args[0] === "read") {
        assert.deepEqual(args, ["read", "--json", "--lines", "0", "lab/t5"]);
        return { code: 0, stdout: JSON.stringify(data) };
      }
      if (args[0] === "get") return { code: 0, stdout: JSON.stringify(core) };
      writes.push(args);
      return { code: 0, stdout: "" };
    },
  };
  return { core, data, request, tools, writes, send: (action: Action) => sendVerifiedAction(request, action, tools) };
}

await test("OpenCode confirms an interrupt only on the same live turn's armed Escape footer", async () => {
  const first = "┃ Build · QA Model\n  ■⬝⬝⬝ esc interrupt      shift+tab agents  ctrl+p commands";
  const armed = first.replace("esc interrupt", "esc again to interrupt");
  for (const next of ["armed", "permission", "other pane", "new turn", "stale footer"]) {
    const h = fixture(first, "working");
    required(h.core.status).app = h.core.foreground.name = h.request.app = "opencode";
    let selected = true;
    h.tools.selected = () => selected;
    h.tools.pause = async () => {
      h.data.text = next === "stale footer" ? first : armed;
      if (next === "permission") required(h.core.status).state = "blocked";
      if (next === "other pane") selected = false;
      if (next === "new turn") h.core.turn++;
    };
    const send = h.send({ kind: "interrupt" });
    if (next === "armed") await send;
    else await assert.rejects(send, /changed/);
    assert.deepEqual(h.writes, Array(next === "armed" ? 2 : 1).fill(["keys", "lab/t5", "escape"]));
  }
});

await test("OpenCode keeps normal and queued messages out of an idle agent selector", async () => {
  const h = fixture("        Search agents                                      esc\n\n    ┃ ▪ build  Default agent", "idle");
  required(h.core.status).app = h.core.foreground.name = h.request.app = "opencode";
  h.request.expectPicker = false;
  for (const queued of [false, true]) {
    await assert.rejects(h.send({ kind: "message", text: "My task", queued }), /changed/);
  }
  assert.deepEqual(h.writes, []);
});

await test("a confirmation sends only the visible key to its exact split", async () => {
  const h = fixture("Allow editing app.js? [y/N]");
  await h.send({ kind: "key", key: "y" });
  assert.deepEqual(h.writes, [["keys", "lab/t5", "y"]]);
});

await test("the blocked menu starts at its heading and leaves preceding turns in the transcript", () => {
  const screen = "› Compare the branches\n\nChanges reviewed.\n\nSelect an option\n❯ Continue\n  Cancel\nEnter to confirm";
  const parsed = parseTerminalOutput(screen, { agentKey: "codex", status: "blocked" });
  assert.equal(parsed.meta.approvalKind, "menu");
  assert.deepEqual(parsed.meta.approvalLines, ["Select an option", "❯ Continue", "  Cancel", "Enter to confirm"]);
  assert.match(JSON.stringify(parsed.messages), /Compare the branches/);
  assert.match(JSON.stringify(parsed.messages), /Changes reviewed/);
});

await test("a menu footer followed by terminal output is history, even while a slash picker is expected", () => {
  const menu = ["The earlier conversation.", "Select an option", "❯ Continue", "  Cancel", "Enter to select · Esc to close"];
  const closed = [...menu, "Selection cancelled. Returned to the conversation.", "Ready for a new message."].join("\n");
  for (const expectPicker of [true, false]) {
    const parsed = parseTerminalOutput(closed, { agentKey: "fixture", status: "idle", expectPicker });
    assert.equal(parsed.meta.picker, null);
    assert.deepEqual(parsed.meta.approvalLines, []);
    assert.match(JSON.stringify(parsed.messages), /Ready for a new message/);
  }
  const open = parseTerminalOutput(menu.join("\n"), { status: "idle", expectPicker: true });
  assert.equal(open.meta.picker?.title, "Select an option");
  assert.deepEqual(
    open.meta.picker?.options.map((o) => o.text),
    ["Continue", "Cancel"],
  );
  assert.match(JSON.stringify(open.messages), /The earlier conversation/);
});

await test("a picker that exists only in scrollback cannot disable the composer", () => {
  const history = "Previous turn\nSelect an option\n❯ Continue\n  Cancel\nEnter to select · Esc to close";
  const options = { status: "idle", expectPicker: true };
  const candidate = parseTerminalOutput(history, options);
  assert.ok(candidate.meta.picker);
  const result = reconcileLiveControls(history, candidate, "Ready for your next task.", options);
  assert.equal(result.meta.picker, null);
  assert.match(JSON.stringify(result.messages), /Previous turn/);
  assert.match(JSON.stringify(result.messages), /Continue/);
});

await test("a changed question, turn, PID, shell, status, harness or split invalidates the click", async () => {
  for (const modify of [
    (h: ReturnType<typeof fixture>) => {
      h.data.text = "Allow editing index.js? [y/N]";
    },
    (h: ReturnType<typeof fixture>) => {
      h.core.turn++;
    },
    (h: ReturnType<typeof fixture>) => {
      h.core.foreground.pid++;
    },
    (h: ReturnType<typeof fixture>) => {
      h.core.foreground.name = "/bin/zsh";
    },
    (h: ReturnType<typeof fixture>) => {
      required(h.core.status).state = "idle";
    },
    (h: ReturnType<typeof fixture>) => {
      required(h.core.status).app = "another-agent";
    },
    (h: ReturnType<typeof fixture>) => {
      let calls = 0;
      h.tools.selected = () => ++calls === 1;
    },
  ]) {
    const h = fixture("Allow editing app.js? [y/N]");
    modify(h);
    await assert.rejects(h.send({ kind: "key", key: "enter" }), /changed/);
    assert.deepEqual(h.writes, []);
  }
});

await test("identical menu labels cannot authorize a different command above the menu", async () => {
  const prompt = "Select an option\n❯ Continue\n  Cancel\nEnter to confirm";
  const h = fixture("Command: write notes.md\n\n" + prompt);
  h.data.text = "Command: write index.js\n\n" + prompt;
  await assert.rejects(h.send({ kind: "key", key: "enter" }), /changed/);
  assert.deepEqual(h.writes, []);
});

await test("free text only answers the original open question and retains literal leading hyphens", async () => {
  const h = fixture("Which filename should I use?");
  await h.send({ kind: "reply", text: "--notes.md" });
  assert.deepEqual(h.writes, [["send", "--force", "--", "lab/t5", "--notes.md"]]);
  h.data.text = "Choose a directory instead";
  await assert.rejects(h.send({ kind: "reply", text: "text" }), /changed/);
  assert.equal(h.writes.length, 1);
});

await test("a status-free slash picker targets the clicked row, even beyond twenty options", async () => {
  const screen = (cursor: number) =>
    [
      "╭────────────────────────╮",
      "│Select model│",
      ...Array.from({ length: 46 }, (_, i) => `│${i === cursor ? "❯ " : "  "}Model ${i}│`),
      "│Enter to select│",
      "╰────────────────────────╯",
    ].join("\n");
  const h = fixture(screen(0), null);
  h.data.text = screen(2);
  await assert.rejects(h.send({ kind: "key", key: "enter" }), /changed/);
  await assert.rejects(h.send({ kind: "option", index: 45 }), /changed/);
  assert.deepEqual(h.writes, [["keys", "lab/t5", ...Array(43).fill("down")]]);
  h.writes.length = 0;
  const hc = h.tools.hc;
  h.tools.hc = async (args: string[]) => {
    if (args[0] === "keys" && args[2] === "down") h.data.text = screen(45);
    return hc(args);
  };
  await h.send({ kind: "option", index: 45 });
  assert.deepEqual(h.writes, [
    ["keys", "lab/t5", ...Array(43).fill("down")],
    ["keys", "lab/t5", "enter"],
  ]);
  h.data.text = screen(2).replace("Model 45", "Model X");
  await assert.rejects(h.send({ kind: "option", index: 45 }), /changed/);
});

await test("Codex distinguishes a one-time approval from a persistent approval and keeps the requesting thread in view", async () => {
  const text = [
    "Would you like to run the following command?",
    "",
    "  Thread: Reader [explorer]",
    "  $ git status",
    "  1. Example in command text (z)",
    "",
    "› 1. Yes, proceed (y)",
    "  2. Yes, and don't ask again for this command (p)",
    "  3. No, and tell Codex what to do differently (esc)",
    "",
    "  Press enter to confirm or esc to cancel or o to open thread",
  ].join("\n");
  const h = fixture(text, "working");
  assert.equal(h.request.prompt?.approvalKind, "codex-decision");
  assert.equal(
    required(requestControls("codex-decision", h.request.prompt?.approvalLines ?? []).find((item) => item.key === "p")).label,
    "Yes, and don't ask again for this command",
  );
  assert.ok(!requestControls("codex-decision", h.request.prompt?.approvalLines ?? []).some((item) => item.key === "z"));
  await h.send({ kind: "key", key: "p" });
  assert.deepEqual(h.writes, [["keys", "lab/t5", "p"]]);
  h.data.text = text.replace("Reader [explorer]", "Other [explorer]");
  await assert.rejects(h.send({ kind: "key", key: "p" }), /changed/);
});

await test("Codex questions honor navigation, countdown refresh, remapped keys and editable fields", async () => {
  const text = [
    "Prior conversation",
    "  Question 1/2 (2 unanswered) · auto-resolves in 1m 00s",
    "  Choose a branch.",
    "",
    "  › 1. main",
    "    2. release",
    "",
    "  tab to add notes | enter to submit answer",
    "  ←/→ to navigate questions | f12 to interrupt",
  ].join("\n");
  const h = fixture(text, "working");
  assert.equal(h.request.prompt?.approvalKind, "codex-question");
  assert.notEqual(parseTerminalOutput(text, { agentKey: "my-codex-helper", status: "working" }).meta.approvalKind, "codex-question");
  h.data.text = text.replace("1m 00s", "59s");
  await h.send({ kind: "key", key: "right" });
  await assert.rejects(h.send({ kind: "key", key: "escape" }), /changed/);
  h.data.text = text.replace("› 1. main", "  1. main").replace("  2. release", "› 2. release");
  await assert.rejects(h.send({ kind: "key", key: "enter" }), /changed/);
  assert.deepEqual(h.writes, [["keys", "lab/t5", "right"]]);
  const freeform = "Question 2/2 (1 unanswered)\nWhich branch?\n\n› Type your answer (optional)\n\nenter to submit all | esc to interrupt";
  const answer = fixture(freeform, "working");
  assert.equal(answer.request.prompt?.approvalKind, "codex-answer");
  await answer.send({ kind: "reply", text: "release" });
  assert.deepEqual(answer.writes, [["send", "--force", "--", "lab/t5", "release"]]);
  answer.data.text = freeform.replace("enter to submit", "⌃j to submit");
  await assert.rejects(answer.send({ kind: "reply", text: "main" }), /changed/);
  const mapped = fixture(answer.data.text, "working");
  await mapped.send({ kind: "key", key: "ctrl+j" });
  await assert.rejects(mapped.send({ kind: "key", key: "enter" }), /changed/);
});

await test("OpenCode's color-only permission selection cannot be accepted by a guessed key", async () => {
  const text = [
    "┃  △ Permission required",
    "┃    $ git status",
    "┃",
    "┃  Allow once   Always allow   Reject",
    "┃  ctrl+f fullscreen  ⇆ select  enter confirm",
  ].join("\n");
  const h = fixture(text, "idle");
  h.core.foreground.name = required(h.core.status).app = h.request.app = "opencode";
  h.request.prompt = parseTerminalOutput(text, { agentKey: "opencode", status: "idle" }).meta;
  assert.equal(h.request.prompt?.approvalKind, "opencode-permission");
  await assert.rejects(h.send({ kind: "key", key: "enter" }), /changed/);
  await assert.rejects(h.send({ kind: "message", text: "draft" }), /changed/);
  await h.send({ kind: "key", key: "escape" });
  assert.deepEqual(h.writes, [["keys", "lab/t5", "escape"]]);
  h.data.text = text.replace("fullscreen", "minimize");
  await assert.rejects(h.send({ kind: "key", key: "escape" }), /changed/);
});

await test("ordinary output about approval stays in the conversation and all sends check for newly opened controls", async () => {
  const h = fixture("Allow editing by setting the project option.", "idle");
  assert.equal(h.request.prompt?.approvalKind, null);
  await h.send({ kind: "message", text: "continue" });
  h.data.text = "Select an option\n❯ Continue\n  Cancel\nEnter to select · Esc to close";
  await assert.rejects(h.send({ kind: "message", text: "continue" }), /changed/);
  assert.equal(h.writes.length, 1);
});

await test("a completed prompt above the ready composer cannot keep chat blocked", async () => {
  const text = "Use the prompt: Allow editing? [y/N]\n──────────────\n›\n──────────────\n? for shortcuts";
  const h = fixture(text, "idle");
  assert.equal(h.request.prompt?.approvalKind, null);
  await h.send({ kind: "message", text: "continue" });
  assert.equal(h.writes.length, 1);
});

await test("OSC auth and permission kinds supersede a stale free-text prompt; old question-only cores still accept replies", async () => {
  for (const kind of ["auth", "permission"]) {
    const text = "Which filename should I use?";
    const h = fixture(text);
    required(h.core.status).kind = kind;
    const parsed = parseTerminalOutput(text, { agentKey: "codex", status: "blocked", statusKind: kind });
    assert.equal(parsed.meta.approvalKind, kind);
    if (kind === "auth") {
      assert.deepEqual(parsed.messages, []);
      assert.equal(parsed.meta.rawClean, "");
    }
    await assert.rejects(h.send({ kind: "reply", text: "answer" }), /changed/);
    await assert.rejects(h.send({ kind: "key", key: "y" }), /changed/);
    assert.deepEqual(h.writes, []);
  }
  const binary = fixture("Allow editing app.js? [y/N]");
  required(binary.core.status).kind = "auth";
  await assert.rejects(binary.send({ kind: "key", key: "y" }), /changed/);
  required(binary.core.status).kind = "permission";
  await binary.send({ kind: "key", key: "n" });
  assert.deepEqual(binary.writes, [["keys", "lab/t5", "n"]]);
});

await test("a boxed Pi extension question survives bottom chrome removal without guessing a row's confirmation binding", async () => {
  const text = "Previous turn\n╭────────────────╮\n│Choose a branch │\n│→ main          │\n│  test          │\n╰────────────────╯";
  const parsed = parseTerminalOutput(text, { agentKey: "pi", status: "blocked" });
  assert.equal(parsed.meta.approvalKind, "menu");
  assert.deepEqual(parsed.meta.approvalLines, ["Choose a branch", "→ main", "  test"]);
  assert.match(JSON.stringify(parsed.messages), /Previous turn/);
  const h = fixture(text);
  h.core.foreground.name = required(h.core.status).app = h.request.app = "pi";
  h.request.prompt = parsed.meta;
  redrawOnMove(h, () => {
    h.data.text = text.replace("→ main", "  main").replace("  test", "→ test");
  });
  await h.send({ kind: "request-option", index: 1 });
  assert.deepEqual(h.writes, [["keys", "lab/t5", "down"]]);
});

await test("interrupt is scoped to the same still-working process and turn", async () => {
  const h = fixture("Working", "working");
  await h.send({ kind: "interrupt" });
  required(h.core.status).state = "blocked";
  await assert.rejects(h.send({ kind: "interrupt" }), /changed/);
  assert.deepEqual(h.writes, [["interrupt", "lab/t5"]]);
});

await test("immediate prompts and slash commands verify the live agent and use the actual ready state", async () => {
  for (const state of ["idle", "done", null]) {
    const h = fixture("", state);
    h.request.prompt = null;
    const text = state === "done" ? "/model" : "--literal task";
    await h.send({ kind: "message", text });
    assert.deepEqual(h.writes, [["send", ...(state === "idle" ? ["--if", "idle"] : []), "--", "lab/t5", text]]);
    h.core.foreground.name = "pwsh.exe";
    await assert.rejects(h.send({ kind: "message", text }), /changed/);
    assert.equal(h.writes.length, 1);
  }
});

await test("an OSC-reported custom provider works but a replaced or newly blocked process receives no message", async () => {
  const h = fixture("", "done");
  h.request.app = "custom-agent";
  h.request.prompt = null;
  required(h.core.status).app = "custom-agent";
  h.core.foreground.name = "python3";
  const action: Action = { kind: "message", text: "hi" };
  await h.send(action);
  h.core.status = null;
  await assert.rejects(h.send(action), /changed/);
  h.core.status = { state: "blocked", app: "custom-agent" };
  await assert.rejects(h.send(action), /changed/);
  assert.equal(h.writes.length, 1);
});

function redrawOnMove(h: ReturnType<typeof fixture>, redraw: () => void) {
  const hc = h.tools.hc;
  h.tools.hc = async (args: string[]) => {
    if (args[0] === "keys" && ["up", "down"].includes(args[2] ?? "")) redraw();
    return hc(args);
  };
}

await test("named permission rows recheck the cursor, request body and process before confirming", async () => {
  const menu = (selected: number, filename = "notes.md") =>
    [
      `Allow editing ${filename}?`,
      "Select an option",
      ...["Allow once", "Always allow", "Reject"].map((label, i) => (i === selected ? "❯ " : "  ") + label),
      "Enter to confirm · Esc to cancel",
    ].join("\n");
  for (const result of ["correct", "unchanged", "different command", "different process"]) {
    const h = fixture(menu(0));
    const controls = requestControls("menu", h.request.prompt?.approvalLines ?? []);
    assert.deepEqual(
      controls.filter((item) => item.index != null).map((item) => item.label),
      ["Allow once", "Always allow", "Reject"],
    );
    assert.ok(!controls.some((item) => item.key === "up" || item.key === "down"));
    redrawOnMove(h, () => {
      if (result === "different process") h.core.foreground.pid++;
      h.data.text = menu(result === "unchanged" ? 0 : 2, result === "different command" ? "private.md" : "notes.md");
    });
    const send = h.send({ kind: "request-option", index: 2 });
    if (result === "correct") await send;
    else await assert.rejects(send, /changed/);
    assert.deepEqual(h.writes, [["keys", "lab/t5", "down", "down"], ...(result === "correct" ? [["keys", "lab/t5", "enter"]] : [])]);
  }
});

await test("Codex question rows move without submission across a scrolling multi-page native question", async () => {
  const screen = (cursor: number, first: number, label = "ship") =>
    [
      "  Question 1/2 (2 unanswered)",
      "  Choose the next step.",
      "",
      ...["discuss", "build", "test", label, "review"]
        .slice(first - 1, first + 2)
        .map((text, i) => (first + i === cursor ? "  › " : "    ") + (first + i) + ". " + text),
      "",
      `  option ${cursor}/5 | tab to add notes | enter to submit answer | ←/→ to navigate questions | esc to interrupt`,
    ].join("\n");
  for (const changed of [false, true]) {
    const h = fixture(screen(2, 2), "working");
    const controls = requestControls("codex-question", h.request.prompt?.approvalLines ?? []);
    assert.deepEqual(
      controls.find((row) => row.label === "ship"),
      { lineIndex: 5, label: "ship", index: 2 },
    );
    assert.equal(
      controls.some((row) => ["up", "down"].includes(row.key ?? "")),
      false,
    );
    redrawOnMove(h, () => {
      h.data.text = screen(4, 3, changed ? "delete" : "ship");
    });
    const result = h.send({ kind: "request-option", index: 2 });
    if (changed) await assert.rejects(result, /changed/);
    else await result;
    assert.deepEqual(h.writes, [["keys", "lab/t5", "down", "down"]]);
  }
});

await test("a shortcut-free Codex confirmation uses the displayed key only after the named row is highlighted", async () => {
  const menu = (active: boolean) =>
    [
      "Submit with unanswered questions?",
      "2 unanswered questions",
      "",
      (active ? "    " : "  › ") + "1. Proceed  Submit with 2 unanswered questions",
      (active ? "  › " : "    ") + "2. Go back  Return to the first unanswered question",
      "",
      "Press f2 to confirm or esc to go back",
    ].join("\n");
  const h = fixture(menu(false), "working");
  redrawOnMove(h, () => {
    h.data.text = menu(true);
  });
  await h.send({ kind: "request-option", index: 1 });
  assert.deepEqual(h.writes, [
    ["keys", "lab/t5", "down"],
    ["keys", "lab/t5", "f2"],
  ]);
});

await test("wrapped Codex decision labels include their full permission scope and native shortcut", async () => {
  const screen = [
    "Would you like to run the following command?",
    "",
    "  $ git status",
    "",
    "› 1. Yes, proceed (y)",
    "  2. Yes, and don't ask again for commands",
    "     that begin with git status (p)",
    "  3. No (esc)",
    "",
    "Press enter to confirm or esc to cancel",
  ].join("\n");
  const h = fixture(screen, "working");
  assert.deepEqual(
    requestControls("codex-decision", h.request.prompt?.approvalLines ?? []).find((row) => row.key === "p"),
    {
      key: "p",
      lineIndex: 5,
      endLineIndex: 6,
      label: "Yes, and don't ask again for commands that begin with git status",
    },
  );
  h.data.text = screen.replace("begin with git status", "run in this project");
  await assert.rejects(h.send({ kind: "key", key: "p" }), /changed/);
  assert.deepEqual(h.writes, []);
  h.data.text = screen.replace("to confirm or esc to cancel", "to confirm or\nesc to cancel");
  await h.send({ kind: "key", key: "p" });
  assert.deepEqual(h.writes, [["keys", "lab/t5", "p"]]);
});

await test("ambiguous cursors, multiselect and editable notes offer no inferred direct rows", () => {
  for (const lines of [
    ["Select a branch", "❯ main", "❯ test", "Enter to confirm"],
    ["Select a branch", "❯ [ ] main", "  [ ] test", "Space to toggle", "Enter to confirm"],
    ["Select a branch", "❯ 1. main", "  3. test", "Enter to confirm"],
  ])
    assert.ok(!requestControls("menu", lines).some((row) => row.index != null || ["up", "down"].includes(row.key ?? "")));
  const notes = [
    "Question 1/2 (1 unanswered)",
    "Choose one",
    "",
    "  › 1. main",
    "    2. release",
    "",
    "  › Add notes",
    "",
    "  tab or esc to clear notes | enter to submit answer",
  ];
  assert.ok(!requestControls("codex-answer", notes).some((row) => row.index != null || ["up", "down"].includes(row.key ?? "")));
});

await test("a live Pi extension field accepts answers only while its same empty native editor is open", async () => {
  const screen = (title: string, input = "") =>
    [
      "Earlier turn",
      "────────────────────",
      "",
      " " + title,
      "",
      "> " + input,
      "",
      " enter submit  escape/ctrl+c cancel",
      "",
      "────────────────────",
      "~",
      "0.0%/0 (auto)                                      unknown",
    ].join("\n");
  const h = fixture(screen("Task name?"), "working");
  h.core.foreground.name = required(h.core.status).app = h.request.app = "pi";
  const parse = (text: string) => parseTerminalOutput(text, { agentKey: "pi", status: "working" }).meta;
  h.request.prompt = parse(h.data.text);
  assert.equal(h.request.prompt?.approvalKind, "pi-answer");
  await h.send({ kind: "reply", text: "--my task" });
  assert.deepEqual(h.writes, [["send", "--force", "--", "lab/t5", "--my task"]]);
  for (const replacement of [
    screen("Repository?"),
    screen("Task name?", "already typed"),
    screen("Task name?") + "\nThe extension exited.",
  ]) {
    h.data.text = replacement;
    await assert.rejects(h.send({ kind: "reply", text: "new task" }), /changed/);
  }
  h.data.text = screen("Task name?", "already typed");
  h.request.prompt = parse(h.data.text);
  assert.equal(h.request.prompt?.approvalKind, "pi-input");
  await assert.rejects(h.send({ kind: "message", text: "new task" }), /changed/);
  await h.send({ kind: "key", key: "escape" });
  assert.deepEqual(h.writes.at(-1), ["keys", "lab/t5", "escape"]);
});

await test("a generic dismissal must come from the live key footer and never from a choice or its preamble", async () => {
  for (const state of ["blocked", "idle"]) {
    const h = fixture("Select an option\n❯ Continue\n  Stop\nEnter to select · Esc to close", state);
    assert.equal(promptDismissKey(h.request.prompt, state), "escape");
    await h.send({ kind: "key", key: "escape" });
    for (const text of [
      "Esc to cancel\nSelect an option\n❯ Continue\n  Stop\nEnter to select",
      "Select an option\n❯ Print Esc to cancel instructions\n  Stop\nEnter to select",
      "Select an option\n❯ Continue\n  Stop\nEnter to select\nThe returned text says Esc to cancel",
    ]) {
      h.data.text = text;
      const fresh = parseTerminalOutput(text, { agentKey: "codex", status: state, expectPicker: true }).meta;
      assert.equal(promptDismissKey(fresh, state), null);
      await assert.rejects(h.send({ kind: "key", key: "escape" }), /changed/);
    }
    assert.deepEqual(h.writes, [["keys", "lab/t5", "escape"]]);
  }
});

await test("Grok and Copilot cancel the running turn using their native Ctrl+C shortcut", async () => {
  for (const name of ["grok", "copilot"]) {
    const h = fixture("working", "working");
    required(h.core.status).app = h.core.foreground.name = h.request.app = name;
    await h.send({ kind: "interrupt" });
    required(h.core.status).state = "idle";
    await assert.rejects(h.send({ kind: "interrupt" }), /changed/);
    assert.deepEqual(h.writes, [["keys", "lab/t5", "ctrl+c"]]);
  }
});

await test("reports an interrupt that the core acknowledges without stopping the agent", async () => {
  const h = fixture("working", "working");
  const hc = h.tools.hc;
  h.tools.hc = async (args) => (args[0] === "interrupt" ? { code: 0, stdout: '{"outcome":"still_working"}' } : hc(args));
  await assert.rejects(h.send({ kind: "interrupt" }), /still working/);
});
