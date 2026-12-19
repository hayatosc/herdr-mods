import { required } from "./required.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.ts";
import { promptDismissKey, sendVerifiedAction } from "../mods/agent-chat/screen/terminal-action.ts";
import { requestControls } from "../mods/agent-chat/screen/terminal-request.ts";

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

const questionRows = ["> 1. 青", "     A cool accent", "  2. 赤", "     A warm accent", "  3. Type something."];
const questionHint = " ↑↓ navigate • Enter to select • Esc to cancel";
const multiHint = " Tab/←→ navigate • ↑↓ select • Enter confirm • Esc cancel";
const single = dialog([" Which color?"], questionRows, questionHint);
const multi = dialog([" ←  □ 色   □ 見出し   ✓ Submit  →", "", " Which color?"], questionRows, multiHint);
const free = dialog(
  [" Which color?"],
  ["  1. 青", "  2. 赤", "> 3. Type something. ✎", "", " Your answer:", " " + rule, "", " " + rule],
  " Enter to submit • Esc to go back",
);

await test("Pi question and questionnaire offer verified choices even while the status is working", async () => {
  for (const frame of [single, multi, multi.replace("↑↓ select • Enter", "↑↓ select •\n Enter")]) {
    let screen = frame;
    const prompt = parse(screen, "working").meta;
    assert.equal(prompt.approvalKind, "pi-question");
    assert.equal(prompt.picker, null);
    assert.equal(prompt.rawClean.trim(), "Previous conversation");
    assert.equal(promptDismissKey(prompt, "working"), "escape");
    const controls = requestControls("pi-question", prompt.approvalLines);
    assert.deepEqual(
      controls.filter((row) => row.index != null).map((row) => row.label),
      ["青 A cool accent", "赤 A warm accent", "Type something."],
    );
    assert.deepEqual(
      controls.flatMap((row) => row.key ?? []),
      frame === single ? ["escape"] : ["left", "right", "escape"],
    );
    const writes: string[][] = [];
    const send = () =>
      sendVerifiedAction(
        { address: "t1", app: "pi", agentKey: "pi", pid: 7, prompt },
        { kind: "request-option", index: 1 },
        {
          selected: () => true,
          identify: (app) => app ?? "",
          core: () => ({ status: { state: "working", app: "pi" }, foreground: { pid: 7, name: "pi" } }),
          screen: () => screen,
          hc: async (args) => {
            writes.push(args);
            if (args.at(-1) === "down") screen = screen.replace("> 1.", "  1.").replace("  2.", "> 2.");
            return { code: 0, stdout: "" };
          },
        },
      );
    await send();
    assert.deepEqual(writes, [
      ["keys", "t1", "down"],
      ["keys", "t1", "enter"],
    ]);
    writes.length = 0;
    screen = frame.replace("Which color?", "Which font?");
    await assert.rejects(send(), /changed/);
    assert.deepEqual(writes, []);
  }
  for (const frame of [single + "\nThe answer.", single.replace("Enter to select", "F2 to select"), single.replace("  2.", "> 2.")])
    assert.notEqual(parse(frame, "working").meta.approvalKind, "pi-question");
});

await test("Pi questionnaire hides an existing custom answer and only offers final submit once all answers are ready", () => {
  const empty = parse(free, "working").meta;
  assert.equal(empty.approvalKind, "pi-answer");
  assert.equal(promptDismissKey(empty, "working"), "escape");
  const typed = parse(free.replace("\n\n " + rule, "\n private answer\n " + rule), "working");
  assert.equal(typed.meta.approvalKind, "pi-input");
  assert.doesNotMatch(JSON.stringify(typed), /private answer/);
  for (const complete of [true, false]) {
    const review = dialog(
      [" ←  ■ 色   ■ 見出し   ✓ Submit  →", "", " Ready to submit"],
      [" 色: 赤", "", complete ? " Press Enter to submit" : " Unanswered: 見出し"],
      multiHint,
    );
    const meta = parse(review, "working").meta;
    assert.equal(meta.approvalKind, "pi-submit");
    assert.equal(
      requestControls("pi-submit", meta.approvalLines).some((row) => row.key === "enter"),
      complete,
    );
  }
});

await test("Pi project trust stays in the terminal even when wrapping scrolls its heading away", () => {
  const hint = "↑↓ navigate  enter select  escape/ctrl+c cancel";
  const title = " Trust project folder?\n /project/private-folder";
  const choices = " → Trust\n   Do not trust (this session only)";
  for (const [width, text] of [
    [203, title + "\n" + choices],
    [47, title + "\n" + choices],
    [15, choices],
    [2, "trust(this session only)"],
  ] as const) {
    const wrap = (s: string) => s.match(new RegExp(".{1," + width + "}", "gu"))?.join("\n");
    const border = rule.slice(0, width);
    const shell = "PS C:\\scratch> $env:VARIABLE='before-launch'; & pi.exe";
    const screen = [width === 203 ? shell : "", border, wrap(text), "", wrap(hint), "", border].join("\n");
    const { messages, meta } = parseTerminalOutput(screen, { agentKey: "pi", status: null });
    assert.equal(meta.picker?.kind, "terminal-only");
    assert.equal(meta.picker?.title, "Pi project trust");
    assert.deepEqual(messages, []);
    assert.doesNotMatch(JSON.stringify(meta), /private-folder|before-launch/);
  }
  assert.notEqual(parse(dialog([title], [choices])).meta.picker?.title, "Pi project trust");
});

await test("Pi's live throughput meter preserves the editor, draft protection and model throughout a response", async () => {
  const footer = (draft: string, speed: string) =>
    ["A partial answer", "── ⠏ Working ─────────────────", draft, rule, "/project", "↑100 ↓24 0.8%/16k (auto)       qa-demo", speed].join(
      "\n",
    );
  const request = { address: "lab/t1", app: "pi", agentKey: "pi", pid: 7 };
  const writes: string[][] = [];
  let screen = "";
  const controls = {
    selected: () => true,
    identify: (app: string | null | undefined) => app ?? "",
    core: () => ({ status: { state: "working", app: "pi" }, foreground: { pid: 7, name: "pi" } }),
    screen: () => screen,
    hc: async (args: string[]) => {
      writes.push(args);
      return { code: 0, stdout: "" };
    },
  };
  for (const speed of [
    "⚡ streaming...",
    "⚡ streaming... · session ~32.0 tok/s",
    "⚡ ~1.0 tok/s · avg ~1.8 tok/s (5 tok) · session ~1.8 tok/s",
    "RTK disabled: rtk binary not found in PATH ⚡ ~4.0 tok/s · avg ~19.2 tok/s (512 tok) · session 84.3 tok/s",
    "⚡ 51.6 tok/s (24t in 0.5s) · session 51.6 tok/s",
  ]) {
    screen = footer("端末の下書き", speed);
    const { meta, messages } = parse(screen, "working");
    assert.equal(meta.picker?.terminalInput, true, speed);
    assert.doesNotMatch(JSON.stringify(messages), /端末の下書き|tok\/s/);
    await assert.rejects(sendVerifiedAction(request, { kind: "message", text: "continue" }, controls), /changed/);
    assert.deepEqual(writes, []);
    screen = footer("", speed);
    const ready = parse(screen, "working").meta;
    assert.equal(ready.picker, null);
    assert.equal(ready.activeModel, "qa-demo");
    assert.equal(ready.context, "0.8%/16k");
    assert.equal(ready.activity, "Working");
    await sendVerifiedAction(request, { kind: "message", text: "continue" }, controls);
    assert.deepEqual(writes.splice(0), [["send", "--", "lab/t1", "continue"]]);
  }
  assert.equal(parse(keep + "\n⚡ streaming... an ordinary message").meta.picker, null);
});

await test("Pi clips its live and final speed rows to the grid without releasing the terminal draft", () => {
  for (const width of [11, 19, 26, 33, 38, 45, 50, 56]) {
    const clip = (line: string, cells = width) => (line.length > cells ? line.slice(0, cells - 3) + "..." : line);
    const bar = "─".repeat(width);
    for (const meter of [
      "⚡ streaming... · session ~22.5 tok/s",
      "⚡ ~1.9 tok/s · avg ~2.1 tok/s (38 tok) · session ~14.6 tok/s",
      "⚡ 85.8 tok/s (24t in 0.3s) · session 20.1 tok/s",
      "RTK disabled: rtk binary not found in PATH ⚡ ~1.9 tok/s · avg ~2.1 tok/s (38 tok)",
    ]) {
      const working = meter.startsWith("⚡ ~") || meter.includes("streaming");
      const spinner = width < 16 ? "── ⠴ " : "── ⠴ Working ";
      const top = working ? spinner.padEnd(width, "─") : bar;
      const telemetry = clip("↑13k ↓3.1k 0.8%/16k (auto)");
      const truncated = clip(meter, meter.indexOf("⚡") < width - 3 ? width - 1 : width);
      const screen = (text: string) => [top, text, bar, "/project", telemetry, truncated].join("\n");
      const status = working ? "working" : "done";
      assert.equal(parse(screen("draft"), status).meta.picker?.terminalInput, true, truncated);
      assert.equal(parse(screen(""), status).meta.picker, null, truncated);
      if (width >= 26) assert.equal(parse(screen(""), status).meta.context, "0.8%/16k", truncated);
    }
  }
  for (const line of ["⚡ ~1.9 tok/s · avg ~2.1 tok/s...", "⚡ the command finished...", "RTK updated the file..."]) {
    assert.equal(parse(keep + "\n" + line).meta.picker, null, line);
  }
});

await test("a short Pi fork menu can lose the cursor and closing rule without becoming a conversation", () => {
  const rows = [
    "Previous reply",
    " Fork from Message",
    " Select a user message to copy the active path up to that point into a new session",
    "",
    rule,
    "",
    "  earlier question",
    "  Message 11 of 20",
    "",
  ];
  for (const suffix of [[], ["› latest question", "  Message 20 of 20", ""]]) {
    const screen = [...rows, ...suffix, "/tmp/example (main)"].join("\n");
    const result = parse(screen, "done");
    assert.equal(result.meta.picker?.kind, "terminal-only");
    assert.equal(result.meta.picker?.title, "Fork from a message");
    assert.equal(result.meta.rawClean.trim(), "Previous reply");
    assert.equal(parse(screen + "\n0.3%/128k (auto)           model", "done").meta.picker?.title, "Fork from a message");
    assert.doesNotMatch(JSON.stringify(result.messages), /earlier question|latest question|Message 11|Fork from/);
    assert.equal(parse(screen + "\nagent resumed").meta.picker, null);
    assert.equal(parse(screen + "\n" + rule + "\n\n" + rule + "\n/project\n0.1%/1k (auto)   m").meta.picker, null);
    assert.equal(parse(screen.replace("Fork from Message", "Example menu")).meta.picker, null);
  }
});

await test("Pi input labels and submit hints can wrap without changing the question", () => {
  const input = (title: string[], field: string[], footer = " enter submit  escape/ctrl+c cancel") =>
    parse(dialog(title, field, footer)).meta;
  const wide = input([" Name a fruit or vegetable."], [">"]);
  const narrow = input([" Name a fruit", " or vegetable."], [">"], " enter submit  escape/ctrl+c\n cancel");
  assert.equal(narrow.approvalKind, "pi-answer");
  assert.deepEqual(narrow.approvalLines, wide.approvalLines);
  const draft = input([" Name a fruit", " or vegetable."], ["> already typed"]);
  assert.equal(draft.approvalKind, "pi-input");
  assert.equal(draft.rawClean.trim(), "Previous conversation");
  assert.equal(input([" Name a fruit", " or vegetable."], [">", "continuation"]).approvalKind, "pi-input");
  assert.notEqual(input([" Name a fruit"], [">"], " f4 submit  escape/ctrl+c cancel").approvalKind, "pi-answer");
});

await test("Pi's multiline extension editor stays in the terminal and out of conversation history", () => {
  const editor = dialog(
    [" Edit the sample"],
    [rule, "First line", "Second line", rule],
    " enter submit  shift+enter/ctrl+j newline  escape/ctrl+c cancel  ctrl+g\n external editor",
  );
  for (const status of ["blocked", "idle"]) {
    const parsed = parse(editor, status);
    assert.equal(parsed.meta.picker?.kind, "terminal-only");
    assert.equal(parsed.meta.picker?.title, "Edit text in Pi");
    assert.doesNotMatch(JSON.stringify(parsed), /First line|Second line/);
    assert.equal(parse(editor + "\n" + rule + "\n\n" + rule + "\n~\n0.0%/0 (auto)    model", status).meta.picker, null);
  }
});

await test("Pi fullscreen scrolling keeps the scrollbar and jump shortcut out of the chat and verifies Ctrl+End", async () => {
  const hint = "↓ Jump to latest message · Ctrl+End";
  const centered = " ".repeat(Math.floor((rule.length - hint.length) / 2)) + hint;
  const body = ["", " question", "", "", " response │", "", centered];
  const frame = (rows: string[], draft = "") => [...rows, "", rule, draft, rule, "/project", "0.8%/16k (auto)      demo"].join("\n");
  const scroll = body.map((row, i) => row.padEnd(rule.length - 1) + (i < 3 ? "┃" : "│"));
  let screen = frame(scroll);
  const shown = parseTerminalOutput(screen, { agentKey: "pi", sentPrompts: ["question"] });
  assert.equal(shown.meta.piScrolled, true);
  assert.deepEqual(
    shown.messages.map((m) => (m.role === "user" ? m.text : m.markdown)),
    ["question", "response │"],
  );
  assert.doesNotMatch(shown.meta.rawClean, /Jump to latest|┃/);
  assert.equal(parse(frame(body)).meta.piScrolled, true);
  for (const rows of [[hint], [centered, "Another line"], [" An answer mentioning " + hint], [centered.replace("Ctrl+End", "Alt+E")]]) {
    const parsed = parse(frame(rows));
    assert.ok(!parsed.meta.piScrolled);
    assert.match(parsed.meta.rawClean, /Jump to latest/);
  }
  const calls: string[][] = [];
  const request = { address: "lab/t1", app: "pi", pid: 42, prompt: shown.meta };
  const controls = {
    selected: () => true,
    identify: (app: string | null | undefined) => app ?? "",
    core: () => ({ status: { state: "done", app: "pi" }, foreground: { name: "pi", pid: 42 } }),
    screen: () => screen,
    hc: async (args: string[]) => {
      calls.push(args);
      return { code: 0, stdout: "" };
    },
  };
  await sendVerifiedAction(request, { kind: "pi-latest" }, controls);
  assert.deepEqual(calls, [["keys", "lab/t1", "ctrl+end"]]);
  screen = frame(body.slice(0, -1));
  await sendVerifiedAction(request, { kind: "pi-latest" }, controls);
  for (screen of [frame(body, "native text"), keep]) {
    await assert.rejects(sendVerifiedAction(request, { kind: "pi-latest" }, controls), /changed/);
  }
  assert.equal(calls.length, 1);
});

await test("sending from Pi's scrolled terminal transcript rechecks the live editor before submitting once", async () => {
  const hint = "↓ Jump to latest message · Ctrl+End";
  const centered = " ".repeat(Math.floor((rule.length - hint.length) / 2)) + hint;
  const frame = (last: string, input = "") => [" history", last, "", rule, input, rule, "/project", "0.8%/16k (auto)      demo"].join("\n");
  for (const next of ["live", "another editor", "stale", "new PID", "session"]) {
    const request = { address: "lab/t1", app: "pi", pid: 42, sessionId: next === "session" ? "already-known" : null };
    const calls: string[][] = [];
    let reads = 0;
    const controls = {
      selected: () => true,
      identify: (app: string | null | undefined) => app ?? "",
      core: () => ({ status: { state: "done", app: "pi" }, foreground: { name: "pi", pid: reads && next === "new PID" ? 11 : 42 } }),
      screen: () => (++reads < 3 || next === "stale" ? frame(centered) : frame(" reply", next === "another editor" ? "unfinished" : "")),
      hc: async (args: string[]) => {
        calls.push(args);
        return { code: 0, stdout: "" };
      },
      pause: async () => {},
    };
    const key = ["keys", "lab/t1", "ctrl+end"];
    const send = ["send", "--", "lab/t1", "続けて🌸"];
    const result = sendVerifiedAction(request, { kind: "message", text: "続けて🌸" }, controls);
    if (next === "live" || next === "session") {
      await result;
      assert.deepEqual(calls, next === "session" ? [send] : [key, send]);
    } else {
      await assert.rejects(result, /changed|scrolled/);
      assert.deepEqual(calls, [key]);
    }
  }
});

await test("Pi centers the jump hint over full rows of wide text, even after the scrollbar fades", () => {
  const hint = "↓ Jump to latest message · Ctrl+End";
  const screen = (width: number, track: boolean, row: string) => {
    const edge = "─".repeat(width);
    const rows = [" 続き🌱", " 次の行", "03", "04", row].map((text, i) => {
      if (!track) return text.trimEnd();
      const extra = text.match(/[続き次の行差分]/gu)?.length ?? 0;
      return text.padEnd(width - extra - 1) + (i < 2 ? "┃" : "│");
    });
    return [...rows, "", edge, "", edge, "/project", "0.8%/16k (auto)      demo"].join("\n");
  };
  for (const track of [false, true]) {
    const prefix = " 54. Example line / 差分 🌱".padEnd(82);
    for (const suffix of ["", " more of the answer"]) {
      const parsed = parse(screen(203, track, prefix + hint + suffix));
      assert.ok(parsed.meta.piScrolled);
      assert.doesNotMatch(parsed.meta.rawClean, /Jump to|[│┃]/u);
      assert.match(parsed.meta.rawClean, /差分 🌱/u);
    }
    for (const width of [10, 16, 26, 33]) {
      const clipped = " " + hint.slice(0, width - (track ? 2 : 1));
      const parsed = parse(screen(width, track, clipped));
      assert.ok(parsed.meta.piScrolled, String(width));
      assert.doesNotMatch(parsed.meta.rawClean, /↓ J|[│┃]/u);
    }
    const normal = parse(screen(203, track, " body " + hint));
    assert.ok(!normal.meta.piScrolled);
    assert.match(normal.meta.rawClean, /body ↓ Jump/u);
  }
});

await test("an idle Pi shell can be interrupted only while its same command owns the cancel hint", async () => {
  const spinner = " ⠼ Running... (escape/ctrl+c to cancel)";
  const shell = (cmd: string, hint = spinner, draft = "") =>
    [
      "Earlier answer",
      rule,
      " $ " + cmd,
      "",
      " partial output",
      "",
      hint,
      rule,
      "",
      rule,
      draft,
      rule,
      "/project",
      "?/16k (auto)      demo",
    ].join("\n");
  let screen = shell("sleep 30");
  const shown = parse(screen).meta;
  assert.equal(shown.piShell?.command, "sleep 30");
  assert.equal(shown.activity, "Running $ sleep 30");
  assert.deepEqual(shown.fingerprint, ["Earlier answer"]);
  const wrapped = shell("printf QA-桜\n ---xyz;\n sleep 42", spinner.replace(" to cancel)", " to\n cancel)"));
  const live = parse(wrapped).meta;
  assert.equal(live.piShell?.command, "printf QA-桜\n---xyz;\nsleep 42");
  assert.equal(live.rawClean.trim(), "Earlier answer");
  assert.deepEqual(live.fingerprint, ["Earlier answer"]);
  assert.equal(live.activity, "Running $ printf QA-桜…");
  assert.equal(parse(wrapped.replace("cancel)", "continue)")).meta.piShell, undefined);
  assert.equal(parse(wrapped.replace("\n\n partial", "\n partial").replace("output\n\n", "output\n")).meta.piShell, undefined);
  assert.equal(shown.picker, null);
  assert.equal(shown.rawClean.trim(), "Earlier answer");
  const concurrent = parse(shell("sleep 30").replace(spinner + "\n" + rule, spinner + "\n" + rule + "\n\nFollow-up answer")).meta;
  assert.equal(concurrent.piShell?.command, "sleep 30");
  assert.equal(concurrent.rawClean.trim(), "Earlier answer\nFollow-up answer");
  const request = { address: "local-pi", app: "pi", pid: 34, prompt: shown };
  const sent: string[][] = [];
  const controls = {
    selected: () => true,
    identify: (name: string | null | undefined) => name ?? "",
    core: () => ({ status: { state: "idle", app: "pi" }, foreground: { pid: 34, name: "pi" } }),
    screen: () => screen,
    hc: async (args: string[]) => {
      sent.push(args);
      return { code: 0, stdout: "" };
    },
  };
  await sendVerifiedAction(request, { kind: "message", text: "follow up" }, controls);
  for (const text of ["!printf hi", "!!echo hello"]) {
    await assert.rejects(sendVerifiedAction(request, { kind: "message", text }, controls), /shell command is already running/);
  }
  screen = shell("sleep 30", spinner.replace("⠼", "⠹"));
  await sendVerifiedAction(request, { kind: "interrupt" }, controls);
  screen = wrapped;
  await sendVerifiedAction({ ...request, prompt: live }, { kind: "interrupt" }, controls);
  screen = wrapped.replace("sleep 42", "sleep 40");
  await assert.rejects(sendVerifiedAction({ ...request, prompt: live }, { kind: "interrupt" }, controls), /changed/);
  const output = Array.from({ length: 19 }, (_, i) => String(30 + i)).join("\n");
  screen = shell("seq 1 48; sleep 68").replace("\n partial output", output + "\n");
  assert.equal(parse(screen).meta.piShell?.command, "seq 1 48; sleep 68");
  screen = screen.slice(screen.indexOf("30\n"));
  const clipped = parse(screen).meta;
  assert.equal(clipped.piShell?.command, null);
  assert.equal(clipped.rawClean, "");
  assert.deepEqual(clipped.fingerprint, []);
  await assert.rejects(sendVerifiedAction(request, { kind: "message", text: "!echo test" }, controls), /shell command is already running/);
  await assert.rejects(sendVerifiedAction({ ...request, prompt: clipped }, { kind: "interrupt" }, controls), /changed/);
  for (screen of [
    shell("sleep 10"),
    shell("sleep 30", "(cancelled)"),
    shell("sleep 30", spinner, "draft"),
    shell("sleep 30", "Running..."),
    shell("sleep 30") + "\nNewer output",
  ]) {
    await assert.rejects(sendVerifiedAction(request, { kind: "interrupt" }, controls), /changed/);
  }
  assert.deepEqual(sent, [
    ["send", "--if", "idle", "--", "local-pi", "follow up"],
    ["keys", "local-pi", "escape"],
    ["keys", "local-pi", "escape"],
  ]);
});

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

await test("Pi choices keep the same question through countdown ticks before and after moving", async () => {
  const menu = (seconds: number, selected = false, reason = "Apply the test profile?") =>
    dialog([" Confirm changes", " " + reason + " (" + seconds + "s)"], selected ? ["   Yes", " → No"] : [" → Yes", "   No"]);
  const request = { address: "t1", app: "pi", pid: 13, prompt: parse(menu(12), "blocked").meta };
  let screen = menu(11),
    moved = menu(10, true);
  const sent: string[][] = [];
  const controls = {
    selected: () => true,
    identify: () => "pi",
    core: () => ({ status: { state: "blocked", app: "pi" }, foreground: { pid: 13, name: "pi" } }),
    screen: () => screen,
    hc: async (args: string[]) => {
      sent.push(args);
      if (args.at(-1) === "down") screen = moved;
      return { code: 0, stdout: "" };
    },
  };
  const choose = () => sendVerifiedAction(request, { kind: "option", index: 1 }, controls);
  await choose();
  assert.deepEqual(sent, [
    ["keys", "t1", "down"],
    ["keys", "t1", "enter"],
  ]);
  for (moved of [menu(10, true, "Apply another profile?"), menu(12, true), menu(10, true).replace(" (10s)", "")]) {
    screen = menu(11);
    await assert.rejects(choose(), /changed/);
    assert.deepEqual(sent.at(-1), ["keys", "t1", "down"]);
  }
  screen = menu(11).replace("No", "Later");
  await assert.rejects(choose(), /changed/);
  assert.equal(sent.length, 5);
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
    [
      "Resume Session (Current Folder)",
      'tab scope · re:<pattern> regex · "phrase" exact',
      "> a prompt from a different project",
      "› first session",
    ],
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
    const menu = parse(frame(rows), "done").meta;
    assert.equal(menu.picker?.kind, "terminal-only");
    assert.equal(menu.rawClean.replace(/─/g, "").trim(), "A previous reply");
    assert.deepEqual(menu.fingerprint, ["A previous reply"]);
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
