import { required } from "./required.ts";
import type { Action } from "../mods/agent-chat/screen/terminal-action.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { terminalEditor } from "../../../shared/terminal-editor.ts";
import "./python-source.ts";
import { matchesGrid, sendText } from "../../../shared/terminal-io.ts";
import { agentOwner, terminalLauncher, type Launcher } from "../../../shared/terminal-owner.ts";
import { parseTerminalOutput, reconcileLiveControls } from "../mods/agent-chat/screen/terminal-parser.ts";
import { confirmCommand, promptDismissKey, sendVerifiedAction } from "../mods/agent-chat/screen/terminal-action.ts";
import { hasAnswerField, questionDraftScope, requestControls } from "../mods/agent-chat/screen/terminal-request.ts";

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

function commandScreen(client: string, value: string, choice: string) {
  const horizontal = "─".repeat(46);
  if (client === "claude")
    return [...(choice ? ["  ❯ " + choice + "    Details"] : []), horizontal, "❯ " + value, horizontal, "  ⏸ manual mode on"].join("\n");
  if (client === "pi")
    return [
      horizontal,
      value,
      horizontal,
      ...(choice ? ["→ " + choice.slice(1) + "    Details"] : []),
      "/repo (main)",
      "2.8%/16k (auto)              demo-2",
    ].join("\n");
  if (client === "codex")
    return [
      ...(choice ? ["› " + choice + "    Details", ""] : []),
      "› " + (value || "Ask Codex to do anything"),
      "",
      "  gpt-5.4 default · /repo",
    ].join("\n");
  if (client === "minimal")
    return choice
      ? ["minimal · /help", "❯ " + value, horizontal, "❯ " + choice + "    Details", "↑/↓ navigate · enter confirm · esc cancel"].join("\n")
      : grokMinimal(value);
  return [
    ...(choice ? [horizontal, "    ❯ " + choice + "    Details", horizontal] : []),
    "  ╭────────────────╮",
    "  │ ❯ " + value + "   │",
    "  ╰──────────────── Local QA · auto-review ─╯",
    "  Enter:send  │  Shift+Tab:mode  │  Ctrl+x:shortcuts",
  ].join("\n");
}

function showEditedCommand(h: ReturnType<typeof fixture>, client: string) {
  const hc = h.tools.hc;
  h.tools.hc = async (...args) => {
    if (args[0][0] === "send" && args[1]?.command === "edit") {
      const command = required(args[0].at(-1));
      h.data.text = commandScreen(client, command, command);
    }
    return hc(...args);
  };
}

const ocField = (text: string) =>
  [
    "  ┃",
    "  ┃  " + text,
    "  ┃",
    "  ┃  Build · QA Demo Local test",
    "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "  /repo   shift+tab agents  ctrl+p commands",
  ].join("\n");

await test("OpenCode confirms the exact command after its catalog catches up, never a fuzzy match or a different editor", async () => {
  const stale = "  ┃ /agents   Switch agent  ┃\n";
  const ready = "  ┃ /new   New session  ┃\n" + ocField("/new");
  for (const reason of ["ready", "lag", "changed", "different tab", "new process", "new turn", "working", "fuzzy", "missing", "empty"]) {
    const h = fixture(ocField(""), "idle");
    required(h.core.status).app = h.request.app = h.core.foreground.name = "opencode";
    h.request.prompt = null;
    h.request.state = "idle";
    const hc = h.tools.hc;
    const phases: unknown[] = [];
    let reads = 0;
    h.tools.screen = () => ocField("");
    h.tools.core = () => ({ ...h.core, foreground: { name: "opencode", pid: 34 } });
    h.tools.selected = () => reason !== "different tab" || !phases.length;
    h.tools.pause = async () => {};
    h.tools.hc = async (...args) => {
      const [cmd, recipient] = args;
      if (cmd[0] === "send") {
        phases.push(recipient?.command);
        if (reason === "new process") h.core.foreground.pid++;
        if (reason === "new turn") h.core.turn++;
        if (reason === "working") required(h.core.status).state = "working";
      }
      if (cmd[0] === "read") {
        reads++;
        h.data.text = ready;
        if (reason === "lag" && reads <= 2) h.data.text = stale + ocField(reads === 1 ? "/n" : "/new");
        if (reason === "changed") h.data.text = ready.replace("  /new", "  /newer");
        if (reason === "fuzzy") h.data.text = stale + ready;
        if (reason === "missing") h.data.text = "  ┃ No matching commands   ┃\n" + ocField("/new");
        if (reason === "empty") h.data.text = ocField("");
      }
      return hc(...args);
    };
    const result = h.send({ kind: "message", text: "/new" });
    const confirm = reason === "ready" || reason === "lag";
    if (confirm || reason === "fuzzy" || reason === "missing") {
      const sent = await result;
      assert.equal(sent.code, 0);
      assert.equal(Boolean(sent.commandOpen), !confirm, reason);
    } else await assert.rejects(result, /changed|command/i, reason);
    assert.deepEqual(phases, ["edit"], reason);
    assert.deepEqual(h.writes.slice(1), confirm ? [["keys", "lab/t5", "enter"]] : [], reason);
    if (reason === "lag") assert.ok(reads >= 3);
  }
});

await test("Grid comparison keeps padded row boundaries, empty lines and the last visible cell", () => {
  const rows = ["        ", " A🌱    ", "茶      ", "    /a  ", "        ", "  ┃     ", "        "].join("\n");
  for (const joined of ["\n A🌱    茶\n    /a\n\n  ┃", "         A🌱\n茶\n    /a\n\n  ┃", "\n A🌱\n茶\n    /a\n\n  ┃"]) {
    assert.ok(matchesGrid(rows, joined));
    assert.equal(matchesGrid(rows, joined.replace("/a", "/b")), false);
    assert.equal(matchesGrid(rows, joined.replace("/a", "/\na")), false);
    assert.equal(matchesGrid(rows, joined.replace("\n\n", "\n")), false);
    assert.equal(matchesGrid(rows, joined.slice(0, -1)), false);
    assert.equal(matchesGrid(rows + "x", joined), false);
    assert.equal(matchesGrid(rows, joined + "\n  ┃"), false);
  }
});

await test("OpenCode recovers repainted menu rows only when their logical lines still match the live terminal", async () => {
  const heading = "    受信しました 🍀";
  const items = ["  ┃ /agents   Switch agent           ┃", "  ┃ /init     Project setup          ┃"];
  const field = ocField("/agents");
  const physical = [heading, ...items, field].join("\n");
  const padded = [heading.padEnd(40 - 6), ...items, ...field.split("\n"), ""].map((row, i) => (i ? row.padEnd(40) : row)).join("\n");
  const logical = heading.padEnd(40 - 6) + items.map((row) => row.padEnd(40)).join("") + field;
  for (const mode of ["matched", "attached", "different history", "different candidate", "no view", "changed draft"]) {
    const rewrite = (text: string) => {
      if (mode === "different candidate") return text.replace("/agents ", "/review ");
      if (mode === "changed draft") return text.replace("  /agents", "  /agentsx");
      return text;
    };
    const h = fixture(rewrite(logical), "idle");
    Object.assign(h.core, { cols: 40 });
    required(h.core.status).app = h.request.app = h.core.foreground.name = "opencode";
    h.request.prompt = null;
    h.request.state = "idle";
    h.request.expectPicker = false;
    h.tools.screen = (_, purpose) => {
      if (mode === "no view") return null;
      if (purpose === "padded") return mode === "different history" ? padded.replace("🍀", "🌱") : rewrite(padded);
      return rewrite(physical);
    };
    const keys: string[][] = [];
    h.tools.press = (_, sequence) => !!keys.push(sequence);
    const result = h.send(confirmCommand("/agents", "idle", { attached: mode === "attached" }));
    if (mode === "changed draft") await assert.rejects(result, /changed/);
    else assert.equal(Boolean((await result).commandOpen), !["matched", "attached"].includes(mode), mode);
    assert.deepEqual(keys, mode === "attached" ? [["enter"]] : [], mode);
    assert.deepEqual(h.writes, mode === "matched" ? [["keys", "lab/t5", "enter"]] : [], mode);
  }
});

await test("Copilot confirms only the requested command, distinguishing usage text from a different fuzzy match", async () => {
  const frame = (value: string, menu = "", hint = "/help show help") =>
    [menu, "╻" + "▄".repeat(80), "┃ " + value, "╹" + "▀".repeat(80), " Interactive · Manual Approval · " + hint + "     QA"].join("\n");
  for (const [text, visible, menu, result, hint] of [
    ["/model", "/model", "  ❯ /config     Configuration", "edit"],
    ["/mod", "/mod", "┃ ❯ /autopilot    Toggle autopilot\n┃   /config    Settings", "edit"],
    ["/mo", "/move", "  ❯ /move    Move changes", "edit"],
    ["/agent", "/agent [agent-name]", "┃ ❯ /agent    Browse and select agents\n┃   /agents    Configure", "enter"],
    [
      "/clear",
      "/clear [prompt]",
      "  ❯ /clear     Abandon this session and start fresh\n    /refine     Rewrite a rough prompt\n\n\n\n",
      "enter",
    ],
    ["/help", "/help", "  ❯ /help      Show help\n\n\n\n\n", "enter"],
    ["/new", "/new [worktree|<prompt>]", "  ❯ /new\n    /new worktree    Start an empty session", "enter", "@ files/sessions · # issues"],
    ["/skill", "/skill [list|get] [args...]", "  ❯ /skill\n    /skill list|ls    List all skills", "enter", "@ files/sessions · # issues"],
    ["/config model", "/config model [value]", "┃ ❯ /config model   Default model\n┃   /config plan-model    Plan", "enter"],
    ["/config", "/config [area]", "┃ ❯ /config model   Default model\n┃   /config settings    Settings", "edit"],
    ["/new", "/new now", "  ❯ /new    New session", "reject"],
    ["/new", "/new [prompt]", "  ❯ /new    New session\n  Answer text", "edit"],
    ["/help", "/help", "  ❯ /help    Show help", "enter"],
    ["/missing", "/missing", "", "edit"],
    ["/new", "/different", "  ❯ /new    New session", "reject"],
  ] as const) {
    const h = fixture(frame(""), "done");
    required(h.core.status).app = h.request.app = h.core.foreground.name = "copilot";
    h.request.prompt = null;
    h.request.state = "done";
    const hc = h.tools.hc;
    const phases: unknown[] = [];
    h.tools.hc = async (...args) => {
      if (args[0][0] === "send") {
        phases.push(args[1]?.command);
        h.data.text = frame(visible, menu, hint);
      }
      return hc(...args);
    };
    h.tools.pause = async () => {};
    const delivery = h.send({ kind: "message", text });
    if (result === "reject") await assert.rejects(delivery, /changed|command/i, text);
    else assert.equal(Boolean((await delivery).commandOpen), result === "edit", text);
    assert.deepEqual(phases, ["edit"], text);
    assert.deepEqual(h.writes.slice(1), result === "enter" ? [["keys", "lab/t5", "enter"]] : [], text);
  }
});

await test("Copilot can paint other completions between erasing the shortcut and typing the subcommand", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const frame = (value: string, choice: string) =>
    [
      "┃ ❯ " + choice + "   Details",
      "┃   /config settings    Settings",
      "╻" + "▄".repeat(80),
      "┃ " + value,
      "╹" + "▀".repeat(80),
      " Interactive · Manual Approval · /help show help     QA",
    ].join("\n");
  for (const phase of ["match", "stale", "owner", "blocked", "argument", "other input", "closed"]) {
    const h = fixture(frame("/mod", "/autopilot"), "idle");
    required(h.core.status).app = h.request.app = h.core.foreground.name = "copilot";
    h.request.prompt = null;
    let reads = 0;
    h.tools.selected = () => phase !== "closed" || !reads;
    h.tools.pause = async () => {
      assert.equal(h.writes.length, 0);
      now += 410;
      if (++reads === 1) h.data.text = frame("/move", "/move");
      else if (reads === 2) h.data.text = frame("/mcp", "/mcp");
      else {
        if (phase === "owner") h.core.foreground.pid++;
        if (phase === "blocked") required(h.core.status).state = "blocked";
        if (phase !== "stale")
          h.data.text = frame(
            phase === "argument" ? "/config model other" : phase === "other input" ? "new draft" : "/config model [value]",
            "/config model",
          );
      }
    };
    const send = h.send(confirmCommand("/config model", "idle", { previous: "/mod" }));
    if (phase === "match") await send;
    else await assert.rejects(send, /changed|command/i, phase);
    assert.deepEqual(h.writes, phase === "match" ? [["keys", "lab/t5", "enter"]] : [], phase);
    assert.ok(reads <= 5, phase);
  }
});

await test("short commands use exact keys while messages and arguments outside the key grammar keep the text transport", async () => {
  const ready = "› Ask Codex to do anything\n\n  gpt-5.4 default · /repo\n  ← for agents · ? for shortcuts";
  for (const [text, status, shortcut] of [
    ["/model", "idle", true],
    ["/model gpt-5.4", "done", true],
    ["/model", "working", true],
    ["/clear", "idle", true],
    ["/tmp/a", "idle", false],
    ["// note", "idle", false],
    ["request /model", "idle", false],
    ["/review 日本語", "idle", false],
    ["/skill:review file.ts", "idle", false],
    ["/plan " + "a".repeat(150), "idle", false],
  ] as const) {
    const h = fixture(ready, status);
    const deliveries: Parameters<typeof h.tools.hc>[] = [];
    showEditedCommand(h, "codex");
    const hc = h.tools.hc;
    h.tools.hc = async (...args) => {
      if (args[0][0] === "send") deliveries.push(args);
      return hc(...args);
    };
    await h.send({ kind: "message", text });
    assert.equal(deliveries.length, 1, text);
    const [args, recipient, check] = required(deliveries[0]);
    assert.equal(args.at(-1), text);
    assert.equal(Boolean(recipient?.command), shortcut, text);
    assert.equal(recipient?.state, status);
    assert.equal(recipient?.pid, 34);
    assert.equal(recipient?.turn, 4);
    assert.equal(await check?.(ready), true);
    const changed = ready.replace("Ask Codex to do anything", "another draft");
    if (shortcut) assert.equal(await check?.(changed), false);
    else await assert.rejects(async () => check?.(changed), /changed/);
  }
  const busy = fixture(ready.replace("Ask Codex to do anything", "my draft"), "idle");
  await assert.rejects(busy.send({ kind: "message", text: "/model" }), /changed/);
  assert.deepEqual(busy.writes, []);
});

await test("Claude rechecks a dim suggestion even if accepting it leaves the same plain text", async () => {
  const value = "次の作業を確認して";
  const raw = commandScreen("claude", value, "");
  const h = fixture(raw, "done");
  required(h.core.status).app = h.core.foreground.name = h.request.app = "claude";
  h.request.prompt = null;
  let dim = true;
  h.tools.claudeSuggestion = async (address, input) => dim && address === "lab/t5" && input === value;
  const deliveries: Parameters<typeof h.tools.hc>[] = [];
  const hc = h.tools.hc;
  h.tools.hc = async (...args) => {
    if (args[0][0] === "send") deliveries.push(args);
    return hc(...args);
  };
  const message = { kind: "message", text: "different question" } as const;
  await h.send(message);
  assert.deepEqual(h.writes, [["send", "--", "lab/t5", message.text]]);
  const check = required(required(deliveries[0])[2]);
  assert.equal(await check(raw), true);
  dim = false;
  await assert.rejects(async () => check(raw), /changed/);
  await assert.rejects(h.send(message), /changed/);
  assert.equal(h.writes.length, 1);
});

await test("terminal delivery outlasts Herdr's default draft hold without replaying an uncertain write", async () => {
  const { prepareMessage } = await import("../../../shared/message-delivery.ts");
  const args = ["send", "--if", "idle", "--", "box/t2", "one message"];
  const read = ["read", "--json", "box/t2"];
  const ok = { code: 0, stdout: "", stderr: "" };
  const receipt = { ...ok, stdout: "delivered\n" };
  const recipient = { pid: 6, created_ms: 2, identity: "user", turn: 3, app: "pi" };
  let sends = 0;
  const host: Parameters<typeof prepareMessage>[1] = {
    logger: console,
    pause: async () => {},
    writeTextFile: async () => assert.fail("a short message should not touch disk"),
    hc: async (args) => {
      if (args[0] === "server") return { ...ok, stdout: '{"core":{"id":"qa"}}' };
      assert.deepEqual(args, read);
      return ok;
    },
    exec: async (program, received, { timeout }) => {
      assert.equal(program, "/usr/bin/python3");
      if (received.at(-1)?.includes("sys.version_info")) return { ...ok, stdout: "/tmp" };
      assert.ok(timeout > 60_000);
      assert.deepEqual(received.slice(-6), [
        "qa",
        JSON.stringify(recipient),
        JSON.stringify({ terminal: "box/t2", force: false, if: "idle" }),
        "",
        "0",
        "one message",
      ]);
      if (++sends === 1) return receipt;
      if (sends === 2) return ok;
      throw new Error("lost connection");
    },
  };
  const { send: run } = await prepareMessage("one message", host);
  assert.equal(await run(read), ok);
  assert.equal(await sendText(run, args, recipient), receipt);
  await assert.rejects(sendText(run, args, recipient), /confirm delivery/);
  const next = await prepareMessage("one message", host);
  await assert.rejects(sendText(next.send, args, recipient), /confirm delivery/);
  await assert.rejects(sendText(next.send, args, recipient), /confirm delivery/);
  const lost = await prepareMessage("one message", host);
  await assert.rejects(sendText(lost.send, args, recipient), /confirm delivery/);
  assert.equal(sends, 3);
});

await test("closing a sending view cancels pending writes even if the next screen never arrives", async () => {
  const { prepareMessage, DeliveryScope } = await import("../../../shared/message-delivery.ts");
  const ok = { code: 0, stdout: "", stderr: "" };
  const scope = new DeliveryScope();
  const waiting = Promise.withResolvers<typeof ok>();
  const started = Promise.withResolvers<void>();
  let signal = "",
    attempts = 0,
    cancellations = 0;
  const host: Parameters<typeof prepareMessage>[1] = {
    logger: console,
    scope,
    exec: async (_program, args) => {
      if (args.at(-1)?.includes("sys.version_info")) return { ...ok, stdout: "/tmp" };
      if (signal && args.at(-1) === signal) return ok;
      signal = JSON.parse(required(args.at(-5))).cancel;
      attempts++;
      started.resolve();
      return waiting.promise;
    },
    hc: async () => ({ ...ok, stdout: '{"core":{"id":"qa"}}' }),
    pause: async () => new Promise(() => {}),
    writeTextFile: async (path, value, expected) => {
      assert.deepEqual([path, value, expected], [signal, "", null]);
      cancellations++;
      waiting.resolve({ code: 1, stdout: '{"error":{"kind":"cancelled"}}', stderr: "" });
      return null;
    },
  };
  const args = ["send", "--", "t1", "first"];
  const target = { pid: 1, identity: "app", created_ms: 1, app: "pi", turn: 3 };
  const first = await prepareMessage("first", host);
  const second = await prepareMessage("first", host);
  const result = sendText(first.send, args, target, () => true);
  await started.promise;
  await scope.close();
  await scope.close();
  assert.equal((await result).code, 1);
  await assert.rejects(
    second.send(args, target, () => true),
    /closed/,
  );
  await first.dispose();
  await second.dispose();
  assert.deepEqual([attempts, cancellations], [1, 1]);
});

await test("a failed heartbeat cancels against the last confirmed marker without replaying delivery", async (t) => {
  const { prepareMessage, DeliveryScope } = await import("../../../shared/message-delivery.ts");
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const ok = { code: 0, stdout: "", stderr: "" };
  const target = { pid: 1, identity: "app", created_ms: 1, app: "pi", turn: 3 };
  for (const completed of [0, 1]) {
    const writes: [string, string | null][] = [];
    const waiting = Promise.withResolvers<typeof ok>();
    let attempts = 0;
    now = 0;
    const prepared = await prepareMessage("first", {
      logger: console,
      scope: new DeliveryScope(),
      hc: async () => ({ ...ok, stdout: '{"core":{"id":"qa"}}' }),
      exec: async (_program, args) => {
        if (args.at(-1)?.includes("sys.version_info")) return { ...ok, stdout: "/tmp" };
        if (args.at(-1)?.includes("herdr-cancel-")) return ok;
        attempts++;
        return waiting.promise;
      },
      pause: async () => {
        now += 1500;
      },
      writeTextFile: async (_path, value, expected) => {
        writes.push([value, expected]);
        if (writes.length === completed + 1) {
          waiting.resolve({ ...ok, stdout: "delivered" });
          throw new Error("sharing violation");
        }
        return null;
      },
    });
    const result = await prepared.send(["send", "--", "t1", "first"], target);
    await prepared.dispose();
    assert.equal(result.stdout, "delivered");
    assert.equal(attempts, 1);
    assert.deepEqual(
      writes,
      completed
        ? [
            ["1500", null],
            ["3000", "1500"],
            ["", "1500"],
          ]
        : [
            ["1500", null],
            ["", null],
          ],
    );
  }
});

await test("a held send rechecks the live OpenCode editor and the foreground menu until its receipt", async () => {
  const { prepareMessage } = await import("../../../shared/message-delivery.ts");
  const ready = "  ┃\n  ┃\n  ┃\n  ┃  Build · qa-oc QA\n  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀\n  /project    ctrl+p commands";
  const menu = "     Open                       esc\n\n     query\n\n     No matches · search all sessions with ctrl+x l\n" + ready;
  const draft = ready.replace("  ┃\n  ┃\n", "  ┃\n  ┃  another draft\n");
  for (const [label, frames, cancel] of [
    ["draft", [ready, draft, draft], true],
    ["hidden editor", [ready, menu, menu], true],
    ["partial read", ["", ""], true],
    ["paste echo", [ready, draft, ready], false],
    ["updated transcript", ["a reply\n" + ready, "a new reply\n" + ready], false],
  ] as const) {
    const h = fixture(ready, "idle");
    required(h.core.status).app = h.request.app = h.core.foreground.name = "opencode";
    h.request.expectPicker = false;
    const ok = { code: 0, stdout: "delivered", stderr: "" };
    const pending = Promise.withResolvers<typeof ok>();
    let reads = 0,
      sends = 0,
      marked = 0,
      removed = 0;
    let signal = "";
    const host: Parameters<typeof prepareMessage>[1] = {
      logger: console,
      async pause() {
        if (reads >= frames.length) pending.resolve(ok);
      },
      async exec(_program, args) {
        if (args.at(-1)?.includes("sys.version_info")) return { ...ok, stdout: "/tmp\n" };
        if (signal && args.at(-1) === signal) {
          removed++;
          return ok;
        }
        sends++;
        signal = JSON.parse(required(args.at(-5))).cancel;
        return pending.promise;
      },
      async hc(args) {
        if (args[0] === "server") return { ...ok, stdout: JSON.stringify({ core: { id: "qa" } }) };
        if (args[0] === "read" && sends) {
          assert.deepEqual(args, ["read", "--json", "--lines", "0", "lab/t5"]);
          return { ...ok, stdout: JSON.stringify({ text: frames[reads++] ?? ready }) };
        }
        return { stderr: "", ...(await h.tools.hc(args)) };
      },
      async writeTextFile(path, text, prev) {
        assert.deepEqual([path, text, prev], [signal, "", null]);
        marked++;
        pending.resolve({ code: 1, stdout: JSON.stringify({ error: { kind: "prompt_changed" } }), stderr: "" });
        return null;
      },
    };
    const prepared = await prepareMessage("continue", host);
    const result = await sendVerifiedAction(h.request, { kind: "message", text: "continue" }, { ...h.tools, hc: prepared.send });
    await prepared.dispose();
    assert.equal(result.code, cancel ? 1 : 0, label);
    assert.deepEqual([sends, marked, removed], [1, Number(cancel), Number(cancel)], label);
    if (cancel) assert.match(result.stderr ?? "", /input changed/, label);
  }
});

await test("OpenCode session search owns input over the live composer, even when empty or cropped", async () => {
  const ready = "  ┃\n  ┃\n  ┃\n  ┃  Build · qa-oc QA\n  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀\n  /project    ctrl+p commands";
  const header = "     Open" + " ".repeat(73) + "esc";
  for (const [columns, frame] of [
    [90, [header, "", "     private-query", "", "     No matches · search all sessions with ctrl+x l"]],
    [90, [header, "", "     Search sessions and projects…", "", "     Sessions", " ┃ ▪ private-title"]],
    [90, [header, "", "     private-query", "", "     Projects", " ┃ ● private-path        →", "", "     Sessions"]],
    [
      35,
      [
        "     Open                  esc",
        "",
        "     private-query",
        "",
        "     No matches · search",
        "     all sessions with",
        "     ctrl+x l",
      ],
    ],
    [18, ["     Open esc", "", "     Search s", "", "     Sessions", " ┃ ▪  project ·"]],
    [17, ["     Openesc", "", "     query", "", "     Projects", " ┃ ● folder  →"]],
    [
      16,
      [
        "     Opeesc",
        "     n",
        "",
        "     uery",
        "",
        "     No",
        "     matche",
        "     s ·",
        "     search",
        "     all",
        "     sessio",
        "     ns",
      ],
    ],
    [12, ["     es", "     c", "", "     e", "", "     Projec", "     ts", " ┃ ● →"]],
    [11, ["     e", "     s", "     c", "", "", "", "     Sessi", "     ons", " ┃ ▪  reply"]],
    [104, ["  ┃", "  ┃    " + header, "  ┃", "  ┃  Bui    private-query"]],
  ] as const) {
    const raw = frame.join("\n") + (columns === 104 ? "" : "\n\n" + ready);
    const h = fixture(raw, "idle");
    h.tools.core = () => ({ ...h.core, cols: columns });
    required(h.core.status).app = h.core.foreground.name = h.request.app = "opencode";
    const parsed = parseTerminalOutput(raw, { agentKey: "opencode", status: "idle", columns });
    h.request.prompt = parsed.meta;
    assert.equal(parsed.meta.picker?.cancelLabel, "Cancel search", raw);
    assert.equal(terminalEditor(raw.split("\n"), "opencode", { columns }), null, raw);
    assert.doesNotMatch(JSON.stringify(parsed), /private-/);
    await assert.rejects(h.send({ kind: "message", text: "draft" }), /changed/);
    await assert.rejects(h.send({ kind: "key", key: "enter" }), /changed/);
    await h.send({ kind: "key", key: "escape" });
    h.tools.core = () => ({ ...h.core, cols: 90 });
    h.data.text = "Open     esc\nOrdinary output from a command\n" + ready;
    await assert.rejects(h.send({ kind: "key", key: "escape" }), /changed/);
    assert.deepEqual(h.writes, [["keys", "lab/t5", "escape"]]);
    await h.send({ kind: "message", text: "draft" });
    assert.equal(h.writes.length, 2);
  }
  const tiny = " ┃\n ┃\n ┃ qa-oc\n ╹▀▀▀▀▀▀▀\n /…/dir";
  assert.equal(terminalEditor(tiny.split("\n"), "opencode", { columns: 10 })?.partial, true);
});

await test("searching command history owns input without disclosing the query or candidate", async () => {
  const rule = "─".repeat(28);
  const claude = [
    rule,
    "  Search prompts ·",
    "  everywhere",
    "  ❯ 2h ago private-history",
    "  ⌕ private-query",
    "",
    "  ↑/↓ to navigate · ctrl+s",
    "  to change scope · Enter",
    "  to use · Esc to cancel",
  ].join("\n");
  const codex = "› Ask Codex to do anything\n\n  gpt-5.4 default · /repo";
  const pilot = " Interactive     qa-copilot";
  for (const [agent, screen, ready] of [
    ["codex", codex + "\n  reverse-i-search: private-query  no match", codex],
    ["codex", "! private-history\n\n  gpt-5.4 medium · /project\n  reverse-i-search: private-query   enter accept · esc cancel", codex],
    ["codex", "› Ask\n\n  GPT-\n  5.6-\n  Ter…\n  reve", codex],
    [
      "copilot",
      [rule, "(failed search)`private-query\u0027:", "private-history", rule, pilot].join("\n"),
      [rule, "❯", rule, pilot].join("\n"),
    ],
    ["copilot", [rule, "(reverse-i-search)`\u0027:", rule, pilot].join("\n"), [rule, "❯", rule, pilot].join("\n")],
    ["claude", claude, [rule, "❯", rule, "  ? for shortcuts"].join("\n")],
    [
      "claude",
      [
        "─".repeat(14),
        "  Search",
        "  prompts ·",
        "  everywhere",
        "  ⌕",
        "  private-query",
        "  ctrl+s to",
        "  change",
        "  scope ·",
        "  Esc to",
        "  cancel",
      ].join("\n"),
      [rule, "❯", rule, "  ? for shortcuts"].join("\n"),
    ],
  ] as const) {
    const h = fixture(screen, "idle");
    required(h.core.status).app = h.core.foreground.name = h.request.app = agent;
    const parsed = parseTerminalOutput(screen, { agentKey: agent, status: "idle" });
    h.request.prompt = parsed.meta;
    assert.equal(parsed.meta.picker?.cancelLabel, "Cancel search");
    assert.doesNotMatch(JSON.stringify(parsed), /private-/);
    await assert.rejects(h.send({ kind: "message", text: "new" }), /changed/);
    await assert.rejects(h.send({ kind: "key", key: "enter" }), /changed/);
    await h.send({ kind: "key", key: "escape" });
    h.data.text = screen + "\n\n" + ready;
    await assert.rejects(h.send({ kind: "key", key: "escape" }), /changed/);
    assert.deepEqual(h.writes, [["keys", "lab/t5", agent === "copilot" ? "ctrl+g" : "escape"]]);
    await h.send({ kind: "message", text: "new" });
    assert.equal(h.writes.length, 2);
  }
});

await test("transcript views hide search text, own input and dismiss with their native key only while still open", async () => {
  const codex = "› Ask Codex to do anything\n\n  gpt-5.4 default · /repo";
  const rule = "─".repeat(72);
  const claude = [rule, "❯", rule, "  ? for shortcuts"].join("\n");
  const narrow = "› Ask Codex t\n\n  gpt-5.4\n  default · /\n  tmp/herdr-…";
  for (const [agent, columns, raw, title, key] of [
    [
      "codex",
      203,
      "^space select\n ↑/↓ to scroll · pgup/pgdn to page · home/end to jump\n q close · f3 find · esc browse prompts",
      "Transcript",
      "q",
    ],
    ["codex", 9, "^space se\n ↑/↓ to s\n q close", "Transcript", "q"],
    ["codex", 157, "ctrl+space select\n ↑/↓ to scroll\n q close · f3 find · esc browse prompts", "Transcript", "q"],
    [
      "codex",
      203,
      codex + "\n  Find: private-query\n  enter accept · ^p older · ^n newer · full transcript · esc cancel",
      "Search transcript",
      "escape",
    ],
    ["codex", 28, "Find: private-query\nNo matches · esc cancel", "Search transcript", "escape"],
    ["codex", 9, "› Ask Co\n\n  gpt-5.4\n  defaul…\n  Find:", "Search transcript", "escape"],
    [
      "codex",
      203,
      codex + "\n  Find · ctrl+p older · ctrl+n newer · esc latest · ? shortcuts     ⚠ 1 warning · f2 to view",
      "Transcript match",
      "escape",
    ],
    ["codex", 14, narrow + "\n  esc latest", "Transcript match", "escape"],
    ["codex", 28, "Browsing · esc back", "Browse prompts", "escape"],
    ["codex", 14, narrow + "\n  Browsing", "Browse prompts", "escape"],
    [
      "claude",
      203,
      rule + "\n  Showing detailed transcript · ctrl+o to toggle · n/N to navigate     1 of 1",
      "Detailed transcript",
      "ctrl+o",
    ],
    ["claude", 14, "──────────────\n  Showin…verbo\n            se", "Detailed transcript", "ctrl+o"],
    ["claude", 28, "──────────────\n  q/ctrl+o to exit\n  ? to close\n  ↑/↓/j/k to scroll", "Detailed transcript", "ctrl+o"],
    ["claude", 90, rule + "\n  ⌕ private-query   no matches · esc to cancel", "Search transcript", "escape"],
    ["claude", 27, "───────────────────────────\n  ⌕ private-query    1 of 1", "Search transcript", "escape"],
    ["claude", 9, "─────────\n  ⌕\n  Sea\n  rch\n  tr\n  ans\n  cri\n  pt…", "Search transcript", "escape"],
  ] as const) {
    const h = fixture(raw, "idle");
    h.tools.core = () => ({ ...h.core, cols: columns });
    required(h.core.status).app = h.core.foreground.name = h.request.app = agent;
    const parsed = parseTerminalOutput(raw, { agentKey: agent, status: "idle", columns });
    h.request.prompt = parsed.meta;
    assert.equal(parsed.meta.picker?.title, title, raw);
    assert.equal(terminalEditor(raw.split("\n"), agent, { columns }), null, raw);
    assert.doesNotMatch(JSON.stringify(parsed), /private-/);
    assert.equal(promptDismissKey(parsed.meta, "idle"), "escape");
    await assert.rejects(h.send({ kind: "message", text: "draft", queued: true }), /changed/);
    await assert.rejects(h.send({ kind: "key", key: "enter" }), /changed/);
    await h.send({ kind: "key", key: "escape" });
    h.tools.core = () => ({ ...h.core, cols: 203 });
    h.data.text = raw + "\n" + (agent === "codex" ? codex : claude);
    await assert.rejects(h.send({ kind: "key", key: "escape" }), /changed/);
    assert.deepEqual(h.writes, [["keys", "lab/t5", key]]);
    await h.send({ kind: "message", text: "draft" });
    assert.equal(h.writes.length, 2);
  }
});

await test("the hidden Codex browse hint cannot be mistaken for a ready composer on a nine-column grid", async () => {
  const grid = "› Ask Co\n\n  gpt-5.4\n  default\n  · /tmp…";
  const h = fixture(grid, "idle");
  h.tools.core = () => ({ ...h.core, cols: 9 });
  assert.ok(terminalEditor(grid.split("\n"), "codex", { columns: 9 })?.partial);
  await assert.rejects(h.send({ kind: "message", text: "draft" }), /changed/);
  h.data.text += "\n      ⚠ 1";
  await h.send({ kind: "message", text: "draft" });
  assert.equal(h.writes.length, 1);
});

await test("Codex recognizes branch-only, wrapped and disabled status lines at the live column count", async () => {
  for (const [cols, footer] of [
    [14, "  main"],
    [14, "  gpt-5.4 ·\n  Context 0%\n  used\n           ⚠ 1"],
    [20, "                 ⚠ 1"],
    [28, "  main\n  ← for agents"],
    [203, "  /tmp/work · Context 100% left · main"],
    [203, "           100% context left · ⚠ 1 warning · f2 to view"],
  ] as const) {
    const grid = (value: string) => "› " + value + "\n\n" + footer;
    const draft = grid("元の下書き");
    const h = fixture(draft, "idle");
    Object.assign(h.core, { cols });
    const parse = (raw: string) => parseTerminalOutput(raw, { agentKey: "codex", status: "idle", columns: cols });
    assert.equal(parse(draft).meta.picker?.title, "Unsent terminal input");
    assert.doesNotMatch(JSON.stringify(parse(draft)), /下書き/);
    await assert.rejects(h.send({ kind: "message", text: "new" }), /changed/);
    const label = "› Ask Codex to do anything".slice(0, cols - 1).trimEnd();
    h.data.text = grid(label.slice(2));
    assert.equal(parse(h.data.text).meta.picker, null);
    assert.equal(parse(grid("Ask Codex")).meta.picker?.title, "Unsent terminal input");
    await h.send({ kind: "message", text: "new" });
    assert.equal(h.writes.length, 1);
  }
  for (const footer of ["  main\n", ""]) {
    const raw = "› 元の下書き\n\n" + footer + "  reverse-i-se";
    const result = parseTerminalOutput(raw, { agentKey: "codex", status: "idle", columns: 14 });
    assert.equal(result.meta.picker?.cancelLabel, "Cancel search");
    assert.doesNotMatch(JSON.stringify(result), /下書き/);
  }
});

await test("Claude's custom status lines cannot hide native drafts or shell mode", async () => {
  for (const status of ["⏵⏵ auto", "⏸ manual", "-- INSERT -- ⏵⏵", "-- INSERT\n  --", "-- VISUAL -- ⏸ manual mode on"]) {
    const rule = "─".repeat(14);
    const grid = (input: string, mode = status) => [rule, input, rule, "   Build l…", "   ☘ 質問…", "   01:13 J…", "  " + mode].join("\n");
    const h = fixture(grid("❯\u00a0"), "idle");
    required(h.core.status).app = h.core.foreground.name = h.request.app = "claude";
    for (const raw of [
      grid("❯\u00a0下書き"),
      grid("!\u00a0", "! for\n  shell mode"),
      grid("!\u00a0private", "-- INSERT -- ! for shell mode"),
    ]) {
      h.data.text = raw;
      const parsed = parseTerminalOutput(raw, { agentKey: "claude", status: "idle" });
      assert.equal(parsed.meta.picker?.kind, "terminal-only");
      assert.doesNotMatch(JSON.stringify(parsed), /下書き|private|Build/);
      await assert.rejects(h.send({ kind: "message", text: "new" }), /changed/);
    }
    h.data.text = grid("❯\u00a0");
    await h.send({ kind: "message", text: "new" });
    assert.equal(h.writes.length, 1);
  }
});

await test("an external editor owns input even if Herdr still reports the idle harness", async () => {
  const screens = [
    "  GNU nano 7.2  /tmp/test.md\nprivate\n\n^G Help    ^O Write Out\n^X Exit    ^R Read File",
    "   *\nprivate\n^G H^O Wr\n^X E^R Re",
    "private\nSearch:\n^G Help    M-C Case Sens\n^C Cancel   M-R Reg.exp.",
    "private\nSave modified buffer?\n Y Yes\n N No    ^C Cancel",
    "private\n^L Refresh    ^W Where Is\n^X Close    ^Q Where Was",
    "private\n~\n~\n-- INSERT --       1,8    All",
    "private\n~\n~\n      0,0-1",
    "private\n~\n~\n:q",
    "  1  private\n INS   /tmp/test.md [+]    1 sel  1:8",
    "    ~\n\n N 1 sel  1:1\nLoaded 1 file.",
    "    1  private\n\n┌───────┐\n│ Force │\n└───────┘\nquit!   write-quit!    cquit!\n:q!",
    "    1\n\nquit\nquit!\nopen\nbuffer-\nbuffer-\n:",
    "    ~\n\n┌───────┐\n│ Open  │\n└───────┘\n.git/\ntest.md\n:o",
  ];
  for (const app of ["codex", "claude", "copilot", "pi", "opencode", "grok", "antigravity"]) {
    const h = fixture("ready", "idle");
    required(h.core.status).app = h.core.foreground.name = h.request.app = app;
    for (const raw of screens) {
      h.data.text = raw;
      const parsed = parseTerminalOutput(raw, { agentKey: app, status: "idle" });
      assert.equal(parsed.meta.picker?.title, "Terminal editor", app + " " + raw);
      assert.equal(terminalEditor(raw.split("\n"), app), null);
      assert.doesNotMatch(JSON.stringify(parsed), /private|test\.md/);
      await assert.rejects(h.send({ kind: "message", text: "new" }), /changed/);
    }
    assert.equal(h.writes.length, 0);
  }
  const ready = "› Ask Codex to do anything\n\n  gpt-5.4 default · /repo";
  for (const sample of screens) {
    const raw = sample + "\n\n" + ready;
    assert.equal(parseTerminalOutput(raw, { agentKey: "codex", status: "idle" }).meta.picker, null);
  }
});

await test("Codex status tabs own the idle terminal until the user closes the panel", async () => {
  const header = "  >_ Session status                  v0.177.3\n\n   Overview   Configuration   Session";
  const footer = "  ←/→ tabs · ↑/↓/j/k select · c copy all · esc close";
  const editor = "› Ask Codex to do anything\n\n  gpt-5.4 medium · /project\n  ← for agents · ? for shortcuts";
  for (const content of [
    "Model:  gpt-5.4\nToken usage:   1.09K total",
    "Permissions:   Workspace\nDirectory: private-dir",
    "Session: private-id\nCollaboration mode:   Plan",
  ]) {
    const raw = "› Show me the state\n• Done\n\n" + header + "\n\n  " + content + "\n\n" + footer;
    const h = fixture(raw, "idle");
    assert.equal(h.request.prompt?.picker?.title, "Session status");
    assert.doesNotMatch(JSON.stringify(h.request.prompt), /private-(?:dir|id)/);
    assert.equal(promptDismissKey(h.request.prompt, "idle"), "escape");
    await assert.rejects(h.send({ kind: "message", text: "follow-up" }), /changed/);
    await h.send({ kind: "key", key: "escape" });
    assert.deepEqual(h.writes, [["keys", "lab/t5", "escape"]]);
    h.data.text = raw + "\n" + editor;
    await assert.rejects(h.send({ kind: "key", key: "escape" }), /changed/);
    await h.send({ kind: "message", text: "follow-up" });
    assert.equal(h.writes.length, 2);
  }
  assert.equal(fixture("Explanation\n" + footer, "idle").request.prompt?.picker, null);
  assert.equal(fixture(header + "\nThis is an example\n" + editor, "idle").request.prompt?.picker, null);
});

await test("Codex folder access owns Enter even before the first agent status report", async () => {
  const prompt =
    "  Folder access\n  /repo\n\n  Trust this folder? Codex can read, edit, and run files here.\n\n› 1. Trust and continue\n  2. Back to Agent Command Center\n\n  enter continue · esc back · ^c quit";
  for (const [status, screen] of [
    [null, prompt],
    ["idle", prompt],
    [null, prompt.replace("^c", "ctrl+c")],
    ["idle", prompt.replace("^c", "ctrl+\nc")],
    [null, prompt.replace(" · ^c quit", "").replace("› ", "  ").replace("  2.", "› 2.")],
    [null, "  Fold\n  Tr\n  us\n  t\n  th\n  is\n  fo\n  ld\n  er\n  ?\n  Co\n  de\n  x"],
    [null, "  Folder access\n  Trust this\n  folder? Codex\n  can read,\n  edit, and run\n  files here,\n  subject to\n  your"],
    [
      null,
      "  Folder acce\n  Trust this folder? Codex can read, edit, and run files here.\n› 1. Trust\n     and\n     continue\n  2. Back to",
    ],
    [null, [..."›1.Trustandcontinue2.BacktoAgentComm"].join("\n")],
    [null, [..."1.Trustandcontinue›2.BacktoAgentComm"].join("\n")],
  ] as const) {
    const h = fixture(screen, status);
    const { messages, meta } = parseTerminalOutput(screen, { agentKey: "codex", status });
    assert.equal(meta.picker?.kind, "terminal-only");
    assert.equal(promptDismissKey(meta, status), null);
    assert.deepEqual(messages, []);
    await assert.rejects(h.send({ kind: "message", text: "review" }), /changed/);
    assert.deepEqual(h.writes, []);
    h.data.text += "\n› Ask Codex to do anything\n\n  gpt-5.4 default · /repo\n  ← for agents · ? for shortcuts";
    await h.send({ kind: "message", text: "review" });
    assert.equal(h.writes.length, 1);
  }
});

await test("Windows Codex sandbox setup owns the keyboard even when the agent reports idle", async () => {
  const details = "Set up the Codex agent sandbox to protect your files and control network access.";
  const footer = "  enter select · esc back";
  for (const screen of [
    [
      "  >_ OpenAI Codex (v0.177.3)",
      "     C:\\work",
      details,
      "› 1. Set up default sandbox (requires Administrator permissions)",
      "  2. Use non-admin sandbox (higher risk if prompt injected)",
      "  3. Quit",
      footer,
    ].join("\n"),
    details + "\n› 2. Use non-admin sandbox (higher risk if prompt injected)\n" + footer,
    "  Set up the\n  [… 14 lines\n› 1. Set up\n     default\n     sandbox\n  enter select\n  · esc back",
    "  Set up the Codex agent sandbox\n  [\n› 1. Se\n  enter select · esc back",
    "  Set up the Codex agent sandbox to\n  […13 lines]\n› 3. Quit\n" + footer,
    [..."›1.Setupdefaults↓"].join("\n"),
    [..."↑›2.Usenon-admins↓"].join("\n"),
    [..."↑›3.Quit"].join("\n"),
  ]) {
    const h = fixture(screen, "idle");
    const { messages, meta } = parseTerminalOutput(screen, { agentKey: "codex", status: "idle" });
    assert.equal(meta.picker?.kind, "terminal-only", screen);
    assert.equal(promptDismissKey(meta, "idle"), null);
    assert.deepEqual(messages, []);
    assert.equal(terminalEditor(screen.split("\n"), "codex"), null);
    await assert.rejects(h.send({ kind: "message", text: "review" }), /changed/);
    assert.deepEqual(h.writes, []);
    h.data.text += "\n› Ask Codex to do anything\n\n  gpt-5.4 default · C:\\work\n  ← for agents · ? for shortcuts";
    await h.send({ kind: "message", text: "review" });
    assert.equal(h.writes.length, 1);
  }
});

await test("Pi startup cannot consume a message as a trust decision before its first report", async () => {
  const rule = "─".repeat(46);
  const prompt = [
    rule,
    " Trust project folder?",
    " → Trust",
    "   Do not trust",
    " ↑↓ navigate  enter select  escape/ctrl+c cancel",
    rule,
  ].join("\n");
  for (const status of [null, "idle"]) {
    const h = fixture(prompt, status);
    h.request.app = h.core.foreground.name = "pi";
    if (h.core.status) h.core.status.app = "pi";
    h.request.prompt = null;
    await assert.rejects(h.send({ kind: "message", text: "review" }), /changed/);
    if (!status) {
      h.data.text = "Trust project fold";
      await assert.rejects(h.send({ kind: "message", text: "review" }), /changed/);
    }
    assert.deepEqual(h.writes, []);
    h.data.text = [prompt, rule, "", rule, "/repo", "0.2%/16k (auto)      qa-pi"].join("\n");
    await h.send({ kind: "message", text: "review" });
    assert.equal(h.writes.length, 1);
  }
});

await test("Codex resume owns both Enter and Escape while choosing a working directory", async () => {
  const heading =
    "  Working directory · resume\n  Session = latest cwd recorded in the resumed session\n  Current = your current working directory";
  const choices =
    "› 1. Use session directory (/repo)\n  2. Use current directory (/other)\n  3. Always use session directory\n  4. Always use current directory";
  const footer = "  enter continue · esc use session · ^c quit";
  const full = [heading, choices, footer].join("\n\n");
  for (const screen of [
    "  Folder access\n\n› 1. Trust and continue\n  2. Back to Agent Command Center\n\n" + full,
    full.replaceAll(" ", "\n "),
    full.replace("^c", "ctrl+c"),
    full.replace("^c", "ctrl+\nc"),
    full.replace("use session · ^c", "use\n  session · ^c"),
    heading + "\n" + footer,
    heading + "\n  enter continue · esc",
    heading,
    "›\n1\n.\nU\ns\ne\ns\ne\ns\ns\ni\no\nn\nd\ni\nr\ne\nc\nt\no\nr\ny\n(\n/\nt\nm\np\n/\n↓",
  ]) {
    const h = fixture(screen, "idle");
    const { messages, meta } = parseTerminalOutput(screen, { agentKey: "codex", status: "idle" });
    assert.equal(meta.picker?.title, "Codex working directory", screen);
    assert.equal(meta.picker?.kind, "terminal-only");
    assert.equal(promptDismissKey(meta, "idle"), null);
    assert.deepEqual(messages, []);
    await assert.rejects(h.send({ kind: "message", text: "review" }), /changed/);
    assert.deepEqual(h.writes, []);
    h.data.text += "\n› Ask Codex to do anything\n\n  gpt-5.4 default · /repo\n  ← for agents · ? for shortcuts";
    await h.send({ kind: "message", text: "review" });
    assert.equal(h.writes.length, 1);
  }
});

await test("Claude's queued message hint leaves the input free but typing the same text still protects a draft", async () => {
  const label = "❯\u00a0Press up to edit queued messages";
  for (const [width, queue, hint] of [
    [203, "⎿  Queued · ctrl+enter to send now", " · esc to interrupt"],
    [38, "⎿  Queued · ctrl+enter to send now", " · esc to interrupt"],
    [28, "ctrl+enter to send now", " · esc t…"],
    [22, "ctrl+enter to send …", " ·"],
    [14, "ctrl+enter …", " ·"],
  ] as const) {
    const rule = "─".repeat(width);
    const row = width < label.length ? label.slice(0, width - 1) + "…" : label;
    const mode = width === 14 ? "  ⏵⏵ auto " : "  ⏵⏵ auto mode on";
    const frame = (message: string, footer = mode + hint, note: string = queue) =>
      ["❯ Earlier", "  " + note, "\n".repeat(35), "* Computing…", rule, message, rule, footer].join("\n");
    for (const status of [null, "working"]) {
      const h = fixture(frame(row), status);
      if (h.core.status) h.core.status.app = "claude";
      h.request.app = h.core.foreground.name = "claude";
      h.request.expectPicker = false;
      const prompt = parseTerminalOutput(frame(row), { agentKey: "claude", status }).meta;
      assert.equal(prompt.picker, null);
      await h.send({ kind: "message", text: "second" });
      for (const next of [frame(row, mode), frame(row + "x"), frame(row, mode + hint, "Unrelated"), frame(row + "\n  next", mode)]) {
        h.data.text = next;
        await assert.rejects(h.send({ kind: "message", text: "third" }), /changed/);
      }
      assert.deepEqual(h.writes, [["send", "--", "lab/t5", "second"]]);
    }
  }
  const narrow = "──────────\n❯ Press\n  u…\n──────────\n  ⏵⏵";
  assert.equal(parseTerminalOutput(narrow, { agentKey: "claude" }).meta.picker?.title, "Unsent terminal input");
});

await test("Claude without terminal title updates requires a live interrupt shortcut and the same process", async () => {
  const frame = "* Actioning… (2s)\n\n──────────────\n❯ \n──────────────\n  ⏵⏵ auto mode on · esc to interrupt";
  const h = fixture(frame, null);
  h.request.app = h.core.foreground.name = "claude";
  const options = { agentKey: "claude" };
  const parsed = parseTerminalOutput(frame, options);
  h.request.prompt = parsed.meta;
  assert.equal(parsed.meta.claudeInterrupt, true);
  assert.equal(parsed.meta.activity, "Actioning… (2s)");
  await h.send({ kind: "interrupt" });
  for (const next of [frame.replace(" · esc to interrupt", ""), frame.replace("❯ ", "❯ draft"), ""]) {
    h.data.text = next;
    assert.ok(!reconcileLiveControls(frame, parsed, next, options).meta.claudeInterrupt);
    await assert.rejects(h.send({ kind: "interrupt" }), /changed/);
  }
  h.data.text = frame;
  h.core.foreground.pid++;
  await assert.rejects(h.send({ kind: "interrupt" }), /changed/);
  assert.deepEqual(h.writes, [["keys", "lab/t5", "escape"]]);
});

await test("Claude without a status can confirm only the same workspace trust prompt after moving the selection", async () => {
  const choice = " ❯ No, exit\n   Yes, I trust this folder";
  const screen = "──────────────\n Accessing workspace:\n\n /repo\n\n" + choice + "\n\n Enter to confirm · Esc to cancel";
  for (const change of [false, true]) {
    const h = fixture(screen, null);
    h.request.app = h.core.foreground.name = "claude";
    const prompt = parseTerminalOutput(screen, { agentKey: "claude" }).meta;
    assert.equal(prompt.approvalKind, "claude-trust");
    assert.equal(promptDismissKey(prompt, null), "escape");
    h.request.prompt = prompt;
    const hc = h.tools.hc;
    h.tools.hc = async (args) => {
      if (args[2] === "down") {
        h.data.text = screen.replace(choice, "   No, exit\n ❯ Yes, I trust this folder");
        if (change) h.data.text = h.data.text.replace("/repo", "/another");
      }
      return hc(args);
    };
    const send = h.send({ kind: "request-option", index: 1 });
    if (change) await assert.rejects(send, /changed/);
    else await send;
    assert.deepEqual(
      h.writes.map((args) => args.at(-1)),
      change ? ["down"] : ["down", "enter"],
    );
  }
  for (const other of [screen.replace("Accessing workspace:", "Other"), screen.replace("No, exit", "No"), screen + "\n❯ draft"]) {
    assert.notEqual(parseTerminalOutput(other, { agentKey: "claude" }).meta.approvalKind, "claude-trust");
  }
});

await test("Claude's retry hint can be replaced after a stream error, but similar drafts stay protected", async () => {
  const hint = "❯\u00a0Resend your message to try again";
  for (const width of [203, 34, 31, 23, 13]) {
    const rule = "─".repeat(width);
    const row = width < hint.length ? hint.slice(0, width - 1) + "…" : hint;
    const screen = (input: string) => [rule, input, rule, "  ⏵⏵ auto mode on"].join("\n");
    const h = fixture(screen(row), "error");
    required(h.core.status).app = h.core.foreground.name = h.request.app = "claude";
    h.request.expectPicker = false;
    assert.equal(parseTerminalOutput(screen(row), { agentKey: "claude", status: "error" }).meta.picker, null);
    await h.send({ kind: "message", text: "retry" });
    for (const draft of [row + " x", row.slice(0, -1), "❯\u00a0Resend your…", "❯\u00a0Resend your message\n  to try again"]) {
      h.data.text = screen(draft);
      await assert.rejects(h.send({ kind: "message", text: "next" }), /changed/);
    }
    h.data.text = screen(row);
    required(h.core.status).state = "idle";
    await assert.rejects(h.send({ kind: "message", text: "next" }), /changed/);
    assert.equal(h.writes.length, 1);
  }
});

await test("a pending terminal draft stays out of history and cannot be submitted with a chat message", async () => {
  const rule = "───────────────────────";
  const piFooter = "/repo (main)\n2.8%/16k (auto)              demo-2";
  for (const [agent, screen, empty] of [
    ["opencode", "  ┃ /diff  Open diff viewer   ┃\n" + ocField("/"), ocField("")],
    ["opencode", ocField("unfinished text"), ocField('Ask anything… "What is the tech stack of this project?"') + "\n     2.5.1"],
    ["opencode", ocField("first line\n  ┃  second line"), ocField("")],
    [
      "opencode",
      " ┃\n ┃ メモの続き\n ┃ 二行目\n ┃\n ┃ QA Demo\n ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀\n /…/herd…/sim/oc-tools",
      " ┃\n ┃\n ┃\n ┃ QA Demo\n ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀\n /tmp/notes",
    ],
    [
      "opencode",
      " ┃ /diff  Diff   ┃\n ┃\n ┃ /\n ┃\n ┃ QA Demo\n ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀\n ~/work/another repo",
      " ┃\n ┃\n ┃\n ┃ QA Demo\n ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀\n C:\\work\\folder",
    ],
    [
      "pi",
      `${rule}\n/\n${rule}\n→ settings   Open settings menu\n  model  Select model\n  (1/24)\n${piFooter}`,
      `${rule}\n\n${rule}\n${piFooter}`,
    ],
    ["pi", `${rule}\nunfinished text\n${rule}\n${piFooter}`, `${rule}\n\n${rule}\n${piFooter}`],
    ["pi", `${rule}\n--------\n${rule}\n${piFooter}`, `${rule}\n\n${rule}\n${piFooter}`],
    ["pi", `${rule}\nunfinished text\n${rule}\n${rule}\n${piFooter}`, `${rule}\n\n${rule}\n${piFooter}`],
    ["pi", `── ⠇ Working ──────────\nunfinished text\n${rule}\n${piFooter}`, `── ⠋ Working ──────────\n\n${rule}\n${piFooter}`],
    ["codex", "› /model  choose a model\n\n› /mod\n\n  gpt-5.4 default · /repo", "› Ask Codex to do anything\n\n  gpt-5.4 default · /repo"],
    ["codex", "› unfinished text\n\n  gpt-5.4 default · /repo", "› Ask Codex to do anything\n\n  gpt-5.4 default · /repo"],
    ["codex", "› Message the team\n\n  gpt-5.4 default · /repo", "› Ask Codex to do anything\n\n  gpt-5.4 default · /repo"],
    ["codex", "› QA ここ\n  まで\n\n  gpt-5.4 defa…\n           ⚠ 1", "› Ask Codex to\n\n  gpt-5.4 defa…\n           ⚠ 1"],
    [
      "codex",
      "› Ask Codex\n\n  gpt-5.4 default ·…\n  ^/ for side   ⚠ 1",
      "› Ask Codex to do a\n\n  gpt-5.4 default ·…\n  ^/ for side   ⚠ 1",
    ],
    [
      "codex",
      "› draft\n\n  gpt-5.4 default · /tmp/project…\n           ⚠ 1 warning · f2 to view",
      "› Ask Codex to do anything\n\n  gpt-5.4 default · /repo\n       ⚠ 2 warnings · f2 to view",
    ],
    [
      "codex",
      "› /new  start a new chat\n\n› /ne\n\n  gpt-5.4 default · /repo · release notes\n  fixture",
      "› Ask Codex to do anything\n\n  gpt-5.4 default · /repo",
    ],
    ["claude", `${rule}\n❯ /mod\n${rule}\n  /model   Select model`, `${rule}\n❯\n${rule}\n  ? for shortcuts`],
    ["claude", `${rule}\n❯\u00a0draft\n${rule}\n  ⏸ manual mode on`, `${rule}\n❯\n${rule}\n  ⏸ manual mode on · ? for shortcuts`],
    ["claude", `${rule}\n!\u00a0printf command\n${rule}\n  ! for shell mode`, `${rule}\n❯\n${rule}\n  ? for shortcuts`],
    ["claude", `${rule}\n!\u00a0\n${rule}\n  ! for shell mode`, `${rule}\n❯\n${rule}\n  ? for shortcuts`],
  ] as const) {
    const h = fixture(screen, "idle");
    required(h.core.status).app = h.core.foreground.name = h.request.app = agent;
    h.request.expectPicker = false;
    const { meta, messages } = parseTerminalOutput(screen, { agentKey: agent, status: "idle" });
    assert.equal(meta.picker?.kind, "terminal-only", screen);
    assert.deepEqual(messages, [], screen);
    assert.ok(!JSON.stringify(meta).includes("メモの続き"));
    await assert.rejects(h.send({ kind: "message", text: "continue" }), /changed/);
    assert.deepEqual(h.writes, []);
    h.data.text = screen + "\n\n" + empty;
    await h.send({ kind: "message", text: "continue" });
    assert.equal(h.writes.length, 1);
  }
});

await test("only an explicit clear can remove an unchanged command, without publishing its text", async () => {
  const rule = "─".repeat(16);
  for (const [agent, prompt] of [
    ["codex", "› /private-command\n\n  gpt-5.4 default · /repo"],
    [
      "copilot",
      "╻▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄\n┃ /private-command\n╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀\n Interactive · Manual Approval · /help show help     qa-copilot",
    ],
    ["claude", `${rule}\n❯ /private-command\n${rule}\n  ? for shortcuts`],
    ["pi", `${rule}\n/private-command\n${rule}\n/tmp\n↑3.0k ↓400 0.9%/16k (auto)`],
    ["opencode", " ┃\n ┃ /private-command\n ┃\n ┃ Build · Local\n ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀\n /repo   ctrl+p commands"],
    [
      "opencode",
      " ┃ No matching commands  ┃\n ┃\n ┃  /private-command\n ┃\n ┃ Build · Local\n ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀\n /repo   ctrl+p commands",
    ],
    ["grok", "minimal · /help\n❯ /private-command\nLocal QA · auto-review · 133 / 200k (0%) · ctrl+o transcript"],
  ] as const) {
    const h = fixture(prompt, "idle");
    required(h.core.status).app = h.core.foreground.name = h.request.app = agent;
    const parse = (text: string) => parseTerminalOutput(text, { agentKey: agent, status: "idle" }).meta;
    const shown = parse(prompt);
    assert.equal(shown.picker?.cancelLabel, "Clear command", agent);
    assert.doesNotMatch(JSON.stringify(shown.picker), /private-command/);
    assert.equal(promptDismissKey(shown, "idle"), null);
    h.request.prompt = shown;
    await assert.rejects(h.send({ kind: "key", key: "escape" }), /changed/);
    for (const text of ["/other", "/private-command details", "my draft", "/a/file", ""]) {
      h.data.text = prompt.replace("/private-command", text);
      if (text !== "/other") assert.notEqual(parse(h.data.text).picker?.cancelLabel, "Clear command");
      await assert.rejects(h.send({ kind: "clear-command" }), /changed/);
    }
    assert.deepEqual(h.writes, []);
    h.data.text = prompt;
    await h.send({ kind: "clear-command" });
    assert.deepEqual(h.writes, agent === "pi" ? [["keys", "lab/t5", "end", "ctrl+u", "backspace"]] : [["keys", "lab/t5", "end", "ctrl+u"]]);
    const detached = h.writes.splice(0);
    const pressed: string[][] = [];
    h.tools.press = (address, keys) => {
      pressed.push(["keys", address, ...keys]);
      return true;
    };
    const edited = prompt.replace("/private-command", "/newer");
    for (const changed of ["view", "core"]) {
      h.tools.screen = () => (changed === "view" ? edited : prompt);
      h.data.text = changed === "core" ? edited : prompt;
      await assert.rejects(h.send({ kind: "clear-command" }), /changed/, agent + " " + changed);
      assert.deepEqual(pressed, []);
    }
    h.tools.screen = () => prompt;
    h.data.text = prompt;
    await h.send({ kind: "clear-command" });
    assert.deepEqual(pressed, detached);
    assert.deepEqual(h.writes, []);
  }
});

await test("Pi keeps the native draft separate after a malformed JSON event overwrites the footer", async () => {
  for (const [cols, notice, last] of [
    [203, "Could not parse message into JSON:", "From chunk:"],
    [28, "Could not parse message int:", "From chunk:"],
    [14, "Could not par:", "From chunk:"],
    [9, "Could no:", "From chu:"],
  ] as const) {
    const message = " Error: Error reading\n response: malformed\n server-sent event JSON.";
    const bar = "─".repeat(cols);
    const stats = cols < 28 ? "↑3.1k ↓400 ...".slice(0, cols - 3) + "..." : "↑3.0k ↓400 0.9%/16k (auto)";
    const frame = (value: string, lower = last.padEnd(cols, "─")) => [message, "", bar, value, lower, "/tmp", stats].join("\n");
    const parse = (raw: string, status = "error") => parseTerminalOutput(raw, { agentKey: "pi", status });
    const h = fixture(frame(notice), "error");
    required(h.core.status).app = h.core.foreground.name = h.request.app = "pi";
    h.request.expectPicker = false;
    const first = parse(h.data.text);
    assert.equal(first.meta.picker, null);
    assert.doesNotMatch(JSON.stringify(first), /From chunk|Could not parse/);
    await h.send({ kind: "message", text: "retry" });
    for (const value of ["private", "private\n続き", notice + "n"]) {
      h.data.text = frame(value);
      const draft = parse(h.data.text);
      assert.equal(draft.meta.picker?.title, "Unsent terminal input");
      assert.doesNotMatch(JSON.stringify(draft), /private|続き/);
      await assert.rejects(h.send({ kind: "message", text: "retry" }), /changed/);
    }
    assert.equal(parse(frame(notice, bar)).meta.picker?.title, "Unsent terminal input");
    assert.equal(parse(frame(notice), "done").meta.picker?.title, "Unsent terminal input");
    assert.equal(parse(frame(notice).replace(message, " Other error")).meta.picker?.title, "Unsent terminal input");
    required(h.core.status).state = "done";
    h.data.text = frame("");
    await h.send({ kind: "message", text: "continue" });
    assert.equal(h.writes.length, 2);
  }
});

await test("Pi keeps wrapped drafts private when the terminal clips the usage, auto indicator or token counts", async () => {
  for (const stats of ["30...", "30.6%...", "30.6%/1...", "30.6%/16k...", "30.6%/16k ...", "30.6%/16k (a...", "↑174k ↓13k R3.8M CH99..."]) {
    const line = "─".repeat(stats.length);
    const cwd = "/tmp/example (main)".slice(0, stats.length - 3) + "...";
    const frame = (text: string) => [line, text, line, cwd, stats].join("\n");
    const h = fixture(frame("未送\n信"), "idle");
    required(h.core.status).app = h.core.foreground.name = h.request.app = "pi";
    h.request.expectPicker = false;
    const parsed = parseTerminalOutput(h.data.text, { agentKey: "pi", status: "done" });
    assert.equal(parsed.meta.picker?.title, "Unsent terminal input", stats);
    assert.doesNotMatch(JSON.stringify(parsed), /未送/);
    assert.doesNotMatch(parsed.meta.context ?? "", /\.\.\./);
    await assert.rejects(h.send({ kind: "message", text: "continue" }), /changed/);
    assert.deepEqual(h.writes, []);
    h.data.text = frame("");
    await h.send({ kind: "message", text: "continue" });
    assert.equal(h.writes.length, 1);
    const stale = parseTerminalOutput(frame("last") + "\n A new response", { agentKey: "pi" });
    assert.ok(!stale.meta.picker);
  }
});

await test("Pi's compact streaming spinner still separates pending input from the assistant's reply", async () => {
  for (const header of ["───⠏", "───⠇─", "── ⠇ ─", "── ⠦ ────────", "── ⠋ Working ─", "── ⠹ Working ──"]) {
    const size = header.length;
    const frame = (text: string) =>
      [
        "Last sentence",
        header,
        text,
        "─".repeat(size),
        "/tmp/example".slice(0, size - 3) + "...",
        "31.7%/16k (auto)".slice(0, size - 3) + "...",
      ].join("\n");
    const h = fixture(frame("QA\n手元"), "working");
    required(h.core.status).app = h.core.foreground.name = h.request.app = "pi";
    h.request.expectPicker = false;
    const parsed = parseTerminalOutput(h.data.text, { agentKey: "pi", status: "working" });
    assert.equal(parsed.meta.picker?.title, "Unsent terminal input", header);
    assert.equal(parsed.meta.rawClean, "Last sentence");
    assert.equal(parsed.meta.activity, "Working");
    assert.doesNotMatch(JSON.stringify(parsed), /手元/);
    await assert.rejects(h.send({ kind: "message", text: "continue" }), /changed/);
    assert.deepEqual(h.writes, []);
    h.data.text = frame("");
    await h.send({ kind: "message", text: "continue" });
    assert.equal(h.writes.length, 1);
  }
});

await test("OpenCode session, rename and filtered dialogs own the keyboard over a visible empty composer", async () => {
  const ready = [" ┃", " ┃", " ┃", " ┃ QA Demo", " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀", " /…/repo"].join("\n");
  for (const rows of [
    ["     Search sess  esc", "", "     Today", " ┃ ▪ private", "       pin/unpin ctrl"],
    ["     private    esc", "", "     No", "     sessions", "     found", "       pin/unpin c"],
    ["     private                               esc", "", "     No sessions found", "", "     all projects   pin/unpin ctrl+f"],
    ["     private    esc", "", "     No", "     results", "     found"],
    ["     Search mode  esc", "", "     Recent", " ┃ ▪ private", "       favorite", "       ctrl+f"],
    ["     Search comm  esc", "", "     Suggested", " ┃   Sw ctrl+x l", "     Ne ctrl+x n"],
    ["    Rename esc", "    session", "", "    private", "       Submit"],
    ["           Rename session          esc", "     Bui", "           private", "", "                                Submit"],
  ]) {
    const body = "  ┃\n  ┃  Earlier message\n  ┃\n\n";
    const h = fixture(body + rows.join("\n") + "\n\n" + ready, "idle");
    required(h.core.status).app = h.core.foreground.name = h.request.app = "opencode";
    h.request.expectPicker = false;
    const parsed = parseTerminalOutput(h.data.text, { agentKey: "opencode", status: "idle" });
    assert.equal(parsed.meta.picker?.kind, "terminal-only", rows[0]);
    assert.doesNotMatch(JSON.stringify(parsed), /private/);
    await assert.rejects(h.send({ kind: "message", text: "continue" }), /changed/);
    assert.deepEqual(h.writes, []);
    h.data.text = body + "     To leave, press    esc\n\n     Another reply.\n\n" + ready;
    await h.send({ kind: "message", text: "continue" });
    assert.equal(h.writes.length, 1);
  }
});

await test("OpenCode protects a draft beside the sidebar and after the command shortcut disappears", async () => {
  for (const [columns, footer] of [
    [161, "  /tmp/project:main".padEnd(134) + "136 (0%)  ctrl+p commands    /…/project:main"],
    [48, "  /…/project:main  136 (0%)"],
    [50, "  ~/project  0 (0%)"],
  ] as const) {
    const raw = [
      "     Previous reply",
      "",
      "  ┃",
      "  ┃  private",
      "  ┃",
      "  ┃  Build · QA Local",
      "  ╹" + "▀".repeat(columns - 5),
      footer,
    ].join("\n");
    const h = fixture(raw, "idle");
    required(h.core.status).app = h.core.foreground.name = h.request.app = "opencode";
    const parsed = parseTerminalOutput(raw, { agentKey: "opencode", status: "idle" });
    assert.equal(parsed.meta.picker?.terminalInput, true, footer);
    assert.doesNotMatch(JSON.stringify(parsed), /private/);
    for (const queued of [true, false]) await assert.rejects(h.send({ kind: "message", text: "continue", queued }), /changed/);
    assert.deepEqual(h.writes, []);
    h.data.text = raw.replace("  private", "");
    await h.send({ kind: "message", text: "continue" });
    assert.equal(h.writes.length, 1);
  }
});

await test("OpenCode can show MCP and plugin status beside its version on the fresh screen", async () => {
  const home = (input: string, footer: string) =>
    "        █▀▀█ █▀▀█ █▀▀█ █▀▀▄\n\n" + ocField(input).replace("/repo", "C:\\…\\native-opencode:main") + "\n\n  " + footer;
  const input = 'Ask anything… "Fix a TODO in the codebase"';
  for (const footer of [
    "⊙ 1 MCP failed /mcps                         2.5.1",
    "⊙ 3 MCP /mcps     ⊙ 2 plugins failed /plugins       2.5.1",
    "⊙ 0 MCP  ⊙ 1 plugin failed",
    "⊙ 1 plugin failed      2.5.1",
    "⊙ 2 MCP",
  ]) {
    const raw = home(input, footer);
    const h = fixture(raw, "idle");
    required(h.core.status).app = h.request.app = h.core.foreground.name = "opencode";
    assert.equal(parseTerminalOutput(raw, { agentKey: "opencode", status: "idle" }).meta.fresh, true, footer);
    await h.send({ kind: "message", text: "first" });
    h.data.text = home("/mod", footer);
    await assert.rejects(h.send({ kind: "message", text: "next" }), /changed/);
    assert.equal(h.writes.length, 1);
  }
  for (const footer of ["⊙ 1 MCP failed /mcps  continue?", "1 MCP", "⊙ 1 plugin failed /run", "2.5.1\nConfirm"]) {
    const raw = home(input, footer);
    assert.equal(terminalEditor(raw.split("\n"), "opencode"), null);
    assert.ok(!parseTerminalOutput(raw, { agentKey: "opencode" }).meta.fresh);
  }
});

await test("OpenCode home placeholders are clipped to the prompt width with compact and full padding", async () => {
  const examples = ["Fix broken tests", "What is the tech stack of this project?", "Fix a TODO in the codebase"];
  for (const [padding, width] of [
    [1, 13],
    [1, 28],
    [2, 39],
    [2, 47],
    [2, 67],
  ] as const) {
    const left = " ".repeat(padding);
    const row = left + "┃" + left;
    const screen = (value: string) =>
      [
        "        █▀▀█ █▀▀█ █▀▀█ █▀▀▄",
        "",
        left + "┃",
        row + value,
        left + "┃",
        row + (padding === 1 ? "QA Demo" : "Build · QA Demo Local"),
        left + "╹" + "▀".repeat(width + 2 * padding),
        padding === 1 ? " /…/work" : "  ~/work  ctrl+p commands",
      ].join("\n");
    for (const example of examples) {
      const preview = ('Ask anything… "' + example + '"').slice(0, width).trimEnd();
      const h = fixture(screen(preview), "idle");
      required(h.core.status).app = h.core.foreground.name = h.request.app = "opencode";
      assert.equal(parseTerminalOutput(h.data.text, { agentKey: "opencode", status: "idle" }).meta.picker, null, preview);
      await h.send({ kind: "message", text: "first" });
      for (const draft of ['Ask anything… "real note"', preview.slice(0, -1)]) {
        h.data.text = screen(draft);
        await assert.rejects(h.send({ kind: "message", text: "continue" }), /changed/);
      }
      assert.equal(h.writes.length, 1);
    }
  }
});

await test("OpenCode protects a narrow editor after the model disappears or the effort wraps", async () => {
  const fields = [
    [" ┃    · medium", " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀", " /…/s…/opencode"],
    [" ┃  · mediu", " ╹▀▀▀▀▀▀▀▀", " /…/openc…"],
    [" ┃  · med", " ┃    um", " ╹▀▀▀▀▀▀", " /…/ope…"],
    [" ┃", " ╹▀▀", " /…/"],
    [" ┃", " ╹", " /"],
  ];
  for (const [i, field] of fields.entries()) {
    const raw = ["       Jump to", " ┃", " ┃ private", " ┃ draft", " ┃", ...field].join("\n");
    const h = fixture(raw, "idle");
    required(h.core.status).app = h.core.foreground.name = h.request.app = "opencode";
    const parsed = parseTerminalOutput(raw, { agentKey: "opencode", status: "idle" });
    assert.equal(parsed.meta.picker?.title, i < 2 ? "Unsent terminal input" : "Prompt partly hidden");
    assert.doesNotMatch(JSON.stringify(parsed), /private|Jump to/);
    for (const queued of [true, false]) await assert.rejects(h.send({ kind: "message", text: "review", queued }), /changed/);
    assert.deepEqual(h.writes, []);
    h.data.text = [" ┃", " ┃", " ┃", ...field].join("\n");
    if (i < 2) await h.send({ kind: "message", text: "review" });
    else await assert.rejects(h.send({ kind: "message", text: "review" }), /changed/);
    assert.equal(h.writes.length, i < 2 ? 1 : 0);
  }
});

await test("short OpenCode panes distinguish an empty home from an incomplete prompt", async () => {
  const head = '\n\n ┃\n ┃ Ask anything… "What is the t\n ┃\n ┃ QA Two · medium';
  const full = head + "\n ╹" + "▀".repeat(30) + "\n /…/repo";
  const h = fixture(full, "idle");
  required(h.core.status).app = h.core.foreground.name = h.request.app = "opencode";
  const parse = (raw: string) => parseTerminalOutput(raw, { agentKey: "opencode", status: "idle" });
  assert.equal(parse(full).meta.fresh, true);
  assert.equal(parse(full).meta.picker, null);
  for (const partial of [head, "\n\n ┃\n ┃ name · private", "\n\n ┃\n ┃\n ┃\n ┃ Shell"]) {
    h.data.text = partial;
    const parsed = parse(partial);
    assert.match(parsed.meta.picker?.title ?? "", /hidden|incomplete/i);
    assert.ok(!JSON.stringify(parsed).includes("private"));
    for (const queued of [true, false]) await assert.rejects(h.send({ kind: "message", text: "continue", queued }), /changed/);
  }
  assert.deepEqual(h.writes, []);
  h.data.text = full;
  await h.send({ kind: "message", text: "continue" });
  assert.equal(h.writes.length, 1);
});

await test("Codex protects multiline input above a wrapped directory, title and warning row", async () => {
  for (const [placeholder, footer] of [
    [
      "› Ask Codex to do anything",
      "  gpt-5.4 default · /tmp/project/\n  shared · 共有先を確認します。🌅\n  AAAAAAAAAAAAAA\n  ← for agents                 ⚠ 1 warning · f2 to view",
    ],
    ["› Ask Codex to do anythin", "  gpt-5.4 default · /tmp/\n  folder/\n  project/shared · 共有…\n  ← for agents   ⚠ 1 · f2"],
    ["› Ask Codex t", "  gpt-5.4\n  default · /\n  tmp/herdr-…\n          ⚠ 1"],
    ["› Ask Cod", "  gpt-5.4\n  default\n  · /tmp/…\n      ⚠ 1"],
  ] as const) {
    const view = (text: string) => text + "\n\n" + footer;
    const h = fixture(view(placeholder), "idle");
    assert.equal(h.request.prompt?.picker, null);
    for (const draft of ["› 残す🧩native", "› native\n  › Ask Codex to do anything", "› native\n\n  › 確認"]) {
      h.data.text = view(draft).replace(/← for agents +/u, (match) => " ".repeat(match.length));
      const parsed = parseTerminalOutput(h.data.text, { agentKey: "codex", status: "idle" });
      assert.equal(parsed.meta.picker?.title, "Unsent terminal input");
      assert.doesNotMatch(JSON.stringify(parsed), /native|確認/);
      await assert.rejects(h.send({ kind: "message", text: "new" }), /changed/);
    }
    assert.deepEqual(h.writes, []);
    h.data.text = view(placeholder);
    await h.send({ kind: "message", text: "accepted" });
    assert.equal(h.writes.length, 1);
  }
  const tiny = fixture("› Ask\n\n  gpt-\n  5.4\n  def…\n  ⚠ 1", "idle");
  assert.equal(tiny.request.prompt?.picker?.title, "Prompt partly hidden");
  await assert.rejects(tiny.send({ kind: "message", text: "new" }), /changed/);
});

await test("Codex only treats a clipped placeholder as empty at the observed footer width and keeps side chats separate", async () => {
  for (const footer of ["  gpt-5.4 de…", "  gpt-5.4 default …", "  gpt-5.4 default · /t…"]) {
    const clipped = (prompt: string) => prompt.slice(0, footer.length - 1).trimEnd() + "\n\n" + footer + "\n         ⚠ 1";
    const h = fixture(clipped("› Ask Codex to do anything"), "idle");
    await h.send({ kind: "message", text: "go" });
    for (const line of ["› Ask Codex to do anything".slice(0, footer.length - 3).trimEnd(), "› Ask them", "› Ask a follow-up question"]) {
      h.data.text = clipped(line);
      const { meta } = parseTerminalOutput(h.data.text, { agentKey: "codex", status: "idle" });
      assert.equal(meta.sideChat === true, line.includes("follow-up"));
      assert.equal(meta.picker?.kind, "terminal-only");
      await assert.rejects(h.send({ kind: "message", text: "queued", queued: true }), /changed/);
    }
    assert.equal(h.writes.length, 1);
  }
});

await test("switching to Claude shell mode after rendering blocks even a queued prompt, without exposing the command", async () => {
  const rule = "─".repeat(74);
  const h = fixture(`${rule}\n❯\n${rule}\n  ? for shortcuts`, "idle");
  required(h.core.status).app = h.core.foreground.name = h.request.app = "claude";
  for (const line of ["!", "!\u00a0", "! printf QA\n  private", "!\u00a0printf QA"]) {
    h.data.text = `Earlier answer\n${rule}\n${line}\n${rule}\n  ! for shell mode`;
    const parsed = parseTerminalOutput(h.data.text, { agentKey: "claude", status: "idle" });
    assert.match(parsed.meta.picker?.title ?? "", /shell mode/i);
    assert.equal(parsed.meta.rawClean, "Earlier answer");
    assert.ok(!JSON.stringify(parsed).includes("private"));
    await assert.rejects(h.send({ kind: "message", text: "continue", queued: true }), /changed/);
  }
  for (const clipped of [rule + "\n  ! for shell mode", rule + "\n!\n" + rule]) {
    h.data.text = clipped;
    await assert.rejects(h.send({ kind: "message", text: "continue" }), /changed/);
  }
  assert.deepEqual(h.writes, []);
});

await test("a native shell editor blocks messages and queued writes even after clearing the command", async () => {
  const rule = "─".repeat(40);
  for (const [agent, input, empty] of [
    [
      "codex",
      "!\n\n  gpt-5.4 default · /repo\n              Shell mode · ⚠ 1 · f2",
      "› Ask Codex to do anything\n\n  gpt-5.4 default · /repo",
    ],
    ["codex", "! printf private\n  wrapped\n\n  gpt-5.4 def…\n       Shell mode", "›\n\n  gpt-5.4 default · /repo"],
    ["codex", "  private\n\n  gpt-5.4 default · /repo\n  Shell mode", "›\n\n  gpt-5.4 default · /repo"],
    ["opencode", " ┃\n ┃\n ┃\n ┃ Shell\n ╹▀▀▀▀▀▀▀▀\n   esc shel", " ┃\n ┃\n ┃\n ┃  · mediu\n ╹▀▀▀▀▀▀▀▀\n /…/openc…"],
    ["opencode", " ┃\n ┃\n ┃\n ┃ Shell\n ╹▀▀▀▀▀▀▀\n /  esc\n    shell", " ┃\n ┃\n ┃\n ┃ QA\n ╹▀▀▀▀▀▀▀\n /…/open…"],
    [
      "opencode",
      "  ┃\n  ┃\n  ┃\n  ┃  Shell\n  ╹▀▀▀▀▀▀▀▀\n  /repo                 esc exit shell mode",
      "  ┃\n  ┃\n  ┃  Build · QA Demo\n  ╹▀▀▀▀▀▀▀▀\n  ctrl+p commands",
    ],
    [
      "opencode",
      " ┃\n ┃ printf private\n ┃\n ┃ Shell\n ╹▀▀▀▀▀▀▀▀\n /…/repo  esc shell",
      " ┃\n ┃\n ┃ Build · QA Demo\n ╹▀▀▀▀▀▀▀▀\n ctrl+p commands",
    ],
    [
      "copilot",
      `${rule}\n! Execute shell command\n${rule}\n Shell · Manual Approval · / commands · esc exit shell mode`,
      `${rule}\n❯\n${rule}\n Interactive · Manual Approval`,
    ],
    ["copilot", `${rule}\n! printf private\n${rule}\n Shell · Manual Approval`, `${rule}\n❯\n${rule}\n Interactive · Manual Approval`],
  ] as const) {
    const h = fixture("Earlier answer\n" + input, "idle");
    required(h.core.status).app = h.core.foreground.name = h.request.app = agent;
    h.request.expectPicker = false;
    const { meta } = parseTerminalOutput(h.data.text, { agentKey: agent, status: "idle" });
    assert.equal(meta.picker?.kind, "terminal-only", input);
    assert.match(meta.picker.title ?? "", /shell mode/i);
    assert.ok(!JSON.stringify(meta).includes("private"));
    for (const queued of [true, false]) await assert.rejects(h.send({ kind: "message", text: "continue", queued }), /changed/);
    assert.deepEqual(h.writes, []);
    h.data.text += "\n\n" + empty;
    await h.send({ kind: "message", text: "continue" });
    assert.equal(h.writes.length, 1);
  }
});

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

await test("OpenCode protects a live draft and interrupts through full and truncated Escape hints", async () => {
  const prompt = (line: string) =>
    [" ┃", " ┃ unfinished", " ┃ draft", " ┃", " ┃ QA Two · medium", " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀", "  " + line].join("\n");
  for (const [before, after] of [
    ["■■⬝⬝⬝⬝⬝⬝ esc interrupt", "■■■■⬝⬝⬝⬝ esc again...interrupt"],
    ["⬝⬝⬝⬝⬝⬝⬝⬝ esc interrupt", "⬝⬝⬝⬝⬝⬝⬝esc ag...errupt"],
    ["■■■■■■⬝shift+tab agents  ctrl+p commands", "⬝⬝⬝⬝⬝⬝⬝⬝ esc again to interrupt"],
    ["⬝⬝⬝⬝⬝⬝⬝esc ...rupt", "⬝⬝⬝⬝⬝⬝esc a...rrupt"],
    ["⬝⬝⬝⬝⬝⬝es...pt", "■■■⬝⬝es...pt"],
    ["⬝⬝⬝⬝⬝...t", "⬝⬝⬝⬝⬝...t"],
  ] as const) {
    const h = fixture(prompt(before), "working");
    required(h.core.status).app = h.core.foreground.name = h.request.app = "opencode";
    const current = parseTerminalOutput(h.data.text, { agentKey: "opencode", status: "working" });
    assert.equal(current.meta.picker?.title, "Unsent terminal input");
    assert.doesNotMatch(JSON.stringify(current), /unfinished|draft/);
    await assert.rejects(h.send({ kind: "message", text: "different" }), /changed/);
    h.tools.pause = async () => {
      h.data.text = prompt(after);
    };
    await h.send({ kind: "interrupt" });
    assert.deepEqual(h.writes, Array(2).fill(["keys", "lab/t5", "escape"]));
  }
  for (const next of ["question", "permission", "shell", "dialog", "new turn"]) {
    const h = fixture(prompt("■■⬝⬝⬝⬝es...pt"), "working");
    required(h.core.status).app = h.core.foreground.name = h.request.app = "opencode";
    h.tools.pause = async () => {
      if (next === "new turn") h.core.turn++;
      else if (next === "shell") h.data.text = h.data.text.replace("QA Two · medium", "Shell");
      else if (next === "dialog") h.data.text = "     Search agents                esc\n\n ┃ ▪ build  Default agent\n" + h.data.text;
      else Object.assign(required(h.core.status), { state: "blocked", kind: next });
    };
    await assert.rejects(h.send({ kind: "interrupt" }), /changed/);
    assert.deepEqual(h.writes, [["keys", "lab/t5", "escape"]], next);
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

await test("Codex rename keeps Chat messages out of the thread title and binds Escape to the displayed value", async () => {
  const title = "QA 001 日本語・空白 o'k 🌱";
  const form = "  Rename thread\n\n› " + title + "\n\n  enter submit · esc back";
  const h = fixture(form, "idle");
  assert.equal(h.request.prompt?.picker?.kind, "command-panel");
  assert.equal(h.request.prompt?.picker?.title, "Rename thread");
  assert.equal(promptDismissKey(h.request.prompt, "idle"), "escape");
  assert.equal(parseTerminalOutput(form, { agentKey: "codex" }).meta.rawClean.includes(title), false);
  for (const text of ["next message", "/model"]) await assert.rejects(h.send({ kind: "message", text }), /changed/);
  await h.send({ kind: "key", key: "escape" });
  h.data.text = form.replace(title, title + " edit");
  await assert.rejects(h.send({ kind: "key", key: "escape" }), /changed/);
  assert.deepEqual(h.writes, [["keys", "lab/t5", "escape"]]);
  const stale = fixture("› Ask Codex to do anything\n\n  gpt-5.4 default · /repo", "idle");
  stale.request.prompt = null;
  stale.request.expectPicker = false;
  for (const live of [form, form.replace("Rename thread", "New input"), form.slice(form.indexOf("›"))]) {
    stale.data.text = live;
    await assert.rejects(stale.send({ kind: "message", text: "next" }), /changed/);
  }
  assert.deepEqual(stale.writes, []);
});

await test("Escape follows Go back on an idle Codex command form and cannot dismiss its replacement", async () => {
  for (const [title, text] of [
    ["Custom review instructions", "Type instructions and press Enter"],
    ["Name thread", "Type a name and press Enter"],
    ["Rename thread", "Type a name and press Enter"],
  ] as const) {
    const screen = ["  " + title, "", "› " + text, "", "  enter submit · esc back"].join("\n");
    const h = fixture(screen, "idle");
    assert.equal(h.request.prompt?.approvalKind, "codex-answer");
    assert.equal(promptDismissKey(h.request.prompt, "idle"), "escape");
    assert.ok(questionDraftScope({ app: "codex", processId: 34, turn: 4 }, h.request.prompt));
    await assert.rejects(h.send({ kind: "message", text: "ordinary draft" }), /changed/);
    await h.send({ kind: "key", key: "escape" });
    h.data.text = screen.replace(text, "Draft in the terminal");
    await assert.rejects(h.send({ kind: "key", key: "escape" }), /changed/);
    assert.deepEqual(h.writes, [["keys", "lab/t5", "escape"]]);
  }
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
  assert.equal(promptDismissKey(answer.request.prompt, "working"), null);
  assert.equal(promptDismissKey(answer.request.prompt, "idle"), null);
  await answer.send({ kind: "reply", text: "release" });
  assert.deepEqual(answer.writes, [["send", "--force", "--", "lab/t5", "release"]]);
  answer.data.text = freeform.replace("enter to submit", "⌃j to submit");
  await assert.rejects(answer.send({ kind: "reply", text: "main" }), /changed/);
  const mapped = fixture(answer.data.text, "working");
  await mapped.send({ kind: "key", key: "ctrl+j" });
  await assert.rejects(mapped.send({ kind: "key", key: "enter" }), /changed/);
});

const openCodePrompt = (body: string, footer: string) =>
  ["Questions", "", ...body.split("\n"), "", footer, ""].map((line) => (line ? "  ┃  " + line : "  ┃")).join("\n");

await test("Copilot rechecks the narrow editor above a configured multi-line status before sending", async () => {
  for (const footer of [
    " Interactive     qa-copilot",
    " Interactive · Manual Approval qa-copilot",
    " Interactive · Manual Approval · /… qa-copilot",
    " Interactive · Manual Approval · / co…  qa-copilot",
    " -- INSERT -- ·  qa-copilot",
    " ← use sideb… qa-copilot",
  ]) {
    const grid = (value: string) =>
      ["Reply", "╻" + "▄".repeat(27), "┃" + value, "╹" + "▀".repeat(27), footer, " first", " next", " last"].join("\n");
    const h = fixture(grid(""), "idle");
    required(h.core.status).app = h.core.foreground.name = h.request.app = "copilot";
    h.request.expectPicker = false;
    h.request.copilotStatusLine = true;
    const { meta } = parseTerminalOutput(h.data.text, { agentKey: "copilot", status: "idle", copilotStatusLine: true });
    h.request.prompt = meta;
    assert.equal(meta.picker, null);
    if (!footer.includes("INSERT")) assert.equal(meta.activeModel, "qa-copilot");
    assert.doesNotMatch(meta.rawClean, /first|next|last/);
    for (const text of [
      grid(" private"),
      grid(" Execute shell command"),
      grid("").replace(footer, " -- NORMAL -- ·  qa-copilot"),
      grid("").replace(footer, " ↑/↓ navigate · esc close"),
    ]) {
      h.data.text = text;
      await assert.rejects(h.send({ kind: "message", text: "再送" }), /changed/);
    }
    assert.deepEqual(h.writes, []);
    h.data.text = grid("");
    await h.send({ kind: "message", text: "再送" });
    assert.deepEqual(h.writes, [["send", "--if", "idle", "--", "lab/t5", "再送"]]);
  }
});

await test("Copilot rechecks the command and all scopes when a screen reader wraps the selected denial", async () => {
  const grid = (no: boolean, path = "fixture.txt") =>
    [
      " Reply from an earlier turn",
      "",
      "Write fixture",
      "╭──────────────────────────╮",
      "│ printf ok                │",
      "│ > " + path + "            │",
      "╰──────────────────────────╯",
      "",
      "Do you want to run this",
      "command?",
      "",
      (no ? "  " : "Current selection: ") + "1. Yes",
      "  2. Yes, and don't ask",
      "  again for this command",
      ...(no
        ? [
            "Current selection: 3. No,",
            "                      and tell C",
            "                      opilot what to",
            "                      do differently",
            "                      (Esc to stop)",
          ]
        : ["  3. No, and tell Copilot", "  what to do differently", "  (Esc to stop)"]),
      "",
      "↑/↓ to navigate · enter to",
      "select · esc to cancel",
    ].join("\n");
  const parse = (text: string) =>
    parseTerminalOutput(text, { agentKey: "copilot", status: "blocked", statusKind: "permission", copilotStatusLine: true }).meta;
  const shown = parse(grid(false));
  assert.equal(shown.approvalKind, "menu");
  assert.doesNotMatch(shown.approvalLines.join("\n"), /earlier turn/);
  assert.deepEqual(
    requestControls("menu", shown.approvalLines)
      .filter((c) => c.index != null)
      .map((c) => c.label),
    ["Yes", "Yes, and don't ask again for this command", "No, and tell Copilot what to do differently (Esc to stop)"],
  );
  for (const next of [
    grid(true),
    grid(true, "changed.txt"),
    grid(true).replace("No,", "Proceed,"),
    grid(true).replace("again for this command", "again for all commands"),
    grid(true).replace("select · esc to cancel", ""),
    grid(true).replace("Current selection: ", "  "),
  ]) {
    const h = questionRequest(grid(false), "copilot");
    required(h.core.status).kind = "permission";
    Object.assign(h.request, { prompt: shown, copilotStatusLine: true });
    const hc = h.tools.hc;
    h.tools.hc = async (args) => {
      if (args[2] === "down") h.data.text = next;
      return hc(args);
    };
    const send = h.send({ kind: "request-option", index: 2 });
    if (next === grid(true)) await send;
    else await assert.rejects(send, /changed/);
    assert.deepEqual(h.writes, [["keys", "lab/t5", "down", "down"], ...(next === grid(true) ? [["keys", "lab/t5", "enter"]] : [])]);
  }
});

function questionRequest(raw: string, agentKey: string) {
  const h = fixture(raw);
  required(h.core.status).app = h.core.foreground.name = h.request.app = agentKey;
  required(h.core.status).kind = "question";
  h.request.prompt = parseTerminalOutput(raw, { agentKey, status: "blocked", statusKind: "question" }).meta;
  return h;
}

function openCodeRequest(raw: string) {
  return questionRequest(raw, "opencode");
}

const copilotForm = (cursor: number, value = "") => {
  const rule = "─".repeat(60);
  const choices = ["Light", "Dark", cursor === 2 ? "Other (type your answer below)" : "Other (type your answer)"];
  return [
    rule,
    " Copilot needs information.",
    " Which theme?",
    "",
    " theme:",
    " Theme",
    ...choices.map((text, i) => (i === cursor ? " ❯ " : "   ") + text),
    "",
    " ↑/↓ select · enter accept · ctrl+d decline · esc cancel",
    rule,
    ...(cursor === 2 ? ["╻" + "▄".repeat(59), "┃ " + (value || "Type your answer..."), "╹" + "▀".repeat(59)] : []),
  ].join("\n");
};

await test("Copilot rechecks each choice and does not press Enter when Other opens its editor", async () => {
  for (const cursor of [1, 2]) {
    const h = questionRequest(copilotForm(0), "copilot");
    assert.equal(h.request.prompt?.approvalKind, "copilot-question");
    const hc = h.tools.hc;
    h.tools.hc = async (args) => {
      if (args[2] === "down") h.data.text = copilotForm(cursor);
      return hc(args);
    };
    await h.send({ kind: "request-option", index: cursor });
    assert.deepEqual(
      h.writes,
      cursor === 2
        ? [["keys", "lab/t5", "down", "down"]]
        : [
            ["keys", "lab/t5", "down"],
            ["keys", "lab/t5", "enter"],
          ],
    );
  }
  const field = questionRequest(copilotForm(2), "copilot");
  assert.ok(hasAnswerField(field.request.prompt));
  assert.ok(
    questionDraftScope(
      { app: field.request.app, processId: field.core.foreground.pid, turn: field.core.turn },
      required(field.request.prompt),
    ),
  );
  await field.send({ kind: "reply", text: "桜" });
  assert.deepEqual(field.writes, [["send", "--force", "--", "lab/t5", "桜"]]);
  field.data.text = copilotForm(2, "private-draft");
  await assert.rejects(field.send({ kind: "reply", text: "more" }), /changed/);
  assert.equal(field.writes.length, 1);
});

await test("Copilot multi-select toggles a verified choice and waits for a separate submit", async () => {
  const options = (cursor: number, checked = false) =>
    copilotForm(cursor)
      .replace(" Light", " " + (checked ? "✓" : "•") + " Light")
      .replace(" Dark", " • Dark")
      .replace(" Other (", " • Other (")
      .replace("select · enter accept", "select · space toggle · enter accept · tab next");
  const h = questionRequest(options(0, true), "copilot");
  assert.equal(h.request.prompt?.approvalKind, "copilot-question");
  const buttons = requestControls("copilot-question", required(h.request.prompt).approvalLines);
  assert.deepEqual(
    buttons.filter((b) => b.index != null).map((b) => b.label),
    ["✓ Light", "• Dark", "• Other (type your answer)"],
  );
  assert.deepEqual(
    buttons.flatMap((b) => b.key ?? []),
    ["enter", "tab", "ctrl+d", "escape"],
  );
  const hc = h.tools.hc;
  h.tools.hc = async (args) => {
    if (args[2] === "down") h.data.text = options(1, true);
    return hc(args);
  };
  await h.send({ kind: "request-option", index: 1 });
  assert.deepEqual(h.writes, [
    ["keys", "lab/t5", "down"],
    ["keys", "lab/t5", "space"],
  ]);
  h.writes.length = 0;
  await assert.rejects(h.send({ kind: "key", key: "enter" }), /changed/);
  h.data.text = options(0, true);
  await h.send({ kind: "key", key: "enter" });
  assert.deepEqual(h.writes, [["keys", "lab/t5", "enter"]]);
  const free = questionRequest(options(2), "copilot");
  assert.equal(free.request.prompt?.approvalKind, "copilot-answer");
  await free.send({ kind: "reply", text: "Custom" });
  assert.deepEqual(free.writes, [["send", "--force", "--", "lab/t5", "Custom"]]);
  for (const bad of [options(0).replace("• Dark", "Dark"), options(0).replace("space toggle", "space select")]) {
    const unsafe = questionRequest(bad, "copilot");
    assert.equal(unsafe.request.prompt?.approvalKind, "copilot-input");
    await assert.rejects(unsafe.send({ kind: "request-option", index: 1 }), /changed/);
    assert.deepEqual(unsafe.writes, []);
  }
});

await test("Copilot moves into Other without submitting or appending to a draft in each terminal layout", async () => {
  const rule = "─".repeat(60);
  const top = "╻" + "▄".repeat(59);
  const bottom = "╹" + "▀".repeat(59);
  for (const [first, marker, last, status] of [
    [top, "┃", bottom, ""],
    [top, "┃ Type your answer...", bottom, "\nOne\nTwo\nThree"],
    [rule, "❯ Type your answer...", rule, ""],
    [rule, "Start of Prompt Indicator", rule, ""],
  ] as const) {
    const flag = Boolean(status);
    const initial = copilotForm(0) + status;
    const moved = copilotForm(2).split("\n").slice(0, -3).concat(first, marker, last).join("\n") + status;
    const parse = (text: string) =>
      parseTerminalOutput(text, { agentKey: "copilot", status: "blocked", statusKind: "question", copilotStatusLine: flag }).meta;
    const h = questionRequest(initial, "copilot");
    Object.assign(h.request, { copilotStatusLine: flag, prompt: parse(initial) });
    const hc = h.tools.hc;
    h.tools.hc = async (args) => {
      if (args[2] === "down") h.data.text = moved;
      return hc(args);
    };
    await h.send({ kind: "request-option", index: 2 });
    assert.deepEqual(h.writes, [["keys", "lab/t5", "down", "down"]]);
    h.request.prompt = parse(moved);
    assert.equal(h.request.prompt.approvalKind, "copilot-answer");
    await h.send({ kind: "reply", text: "本文" });
    assert.deepEqual(h.writes.at(-1), ["send", "--force", "--", "lab/t5", "本文"]);
    for (const replacement of [marker + " private", marker + "\ncontinued", "unrecognized"]) {
      h.data.text = moved.replace("\n" + marker + "\n", "\n" + replacement + "\n");
      assert.equal(parse(h.data.text).approvalKind, "copilot-input");
      assert.doesNotMatch(JSON.stringify(parse(h.data.text)), /private|continued|unrecognized/);
      await assert.rejects(h.send({ kind: "reply", text: "append" }), /changed/);
    }
    assert.equal(h.writes.length, 2);
  }
});

await test("Copilot distinguishes direct questions from filled or truncated native editors", async () => {
  const raw = [
    "─".repeat(60),
    " Copilot needs information.",
    " Theme?",
    "",
    " theme",
    " Theme",
    " " + "▄".repeat(58),
    "  ❯",
    " " + "▀".repeat(58),
    "",
    " enter accept · shift+tab prev · ctrl+d decline · esc cancel",
    "─".repeat(60),
  ].join("\n");
  const h = questionRequest(raw, "copilot");
  assert.equal(h.request.prompt?.approvalKind, "copilot-answer");
  assert.doesNotMatch(required(h.request.prompt).approvalLines.join("\n"), /[─▀▄]/u);
  const mono = raw.replace(/[▀▄]/gu, "─").replace("  ❯", " ❯");
  const field = questionRequest(mono, "copilot");
  assert.equal(field.request.prompt?.approvalKind, "copilot-answer");
  await field.send({ kind: "reply", text: "百合の白🌼\n二行目" });
  assert.deepEqual(field.writes, [["send", "--force", "--", "lab/t5", "百合の白🌼\n二行目"]]);
  await h.send({ kind: "key", key: "shift+tab" });
  assert.deepEqual(h.writes, [["keys", "lab/t5", "shift+tab"]]);
  for (const text of [
    mono.replace("❯", "❯ private-draft"),
    mono.replace(" ❯", "  ❯"),
    raw.replace("❯", "❯ private-draft").replace("esc cancel", "esc clear"),
    copilotForm(2, "private-draft"),
    copilotForm(0).replace("   Dark", " ❯ Dark"),
    copilotForm(2).split("\n").slice(0, -3).join("\n"),
    raw.slice(raw.indexOf(" Theme?")),
  ]) {
    const view = parseTerminalOutput(text, { agentKey: "copilot", status: "blocked", statusKind: "question" });
    assert.equal(view.meta.approvalKind, "copilot-input");
    assert.doesNotMatch(JSON.stringify(view), /private-draft/);
    const blocked = questionRequest(text, "copilot");
    await assert.rejects(blocked.send({ kind: "reply", text: "more" }), /changed/);
    assert.deepEqual(blocked.writes, []);
  }
});

const grokForm = (footer = "Enter:submit", custom = "z (○) Type your answer here", multi = false) =>
  [
    "",
    "Which theme?",
    "",
    "",
    ...(multi ? ["1 [x] Light", "2 [ ] Dark"] : ["1 (○) Light", "2 (○) Dark"]),
    custom,
    "",
    "↑/↓ navigate · y copy   " + footer,
    "",
  ]
    .map((s) => (s ? "  ┃  " + s : "  ┃"))
    .join("\n") +
  "\n\n  " +
  (custom.includes("❯")
    ? "Enter:submit  │  Esc:back"
    : "Tab:next answer  │  Esc:" + (multi ? "unselect" : "scrollback") + "  │  Shift+x:dismiss");

await test("Grok numbers submit a single choice or toggle multiple answers without a second key", async () => {
  const one = questionRequest(grokForm(), "grok");
  assert.equal(one.request.prompt?.approvalKind, "grok-question");
  await one.send({ kind: "key", key: "2" });
  await assert.rejects(one.send({ kind: "key", key: "enter" }), /changed/);
  assert.deepEqual(one.writes, [["keys", "lab/t5", "2"]]);
  const many = questionRequest(grokForm("Enter:submit", "z [ ] Type your answer here", true), "grok");
  await many.send({ kind: "key", key: "2" });
  await many.send({ kind: "key", key: "enter" });
  assert.deepEqual(many.writes, [
    ["keys", "lab/t5", "2"],
    ["keys", "lab/t5", "enter"],
  ]);
  const page = grokForm("Enter:select").replace("↑/↓ navigate", "[1/2] ↑/↓ navigate · ←/→ question");
  const pair = questionRequest(page, "grok");
  await pair.send({ kind: "key", key: "right" });
  pair.data.text = page.replace("[1/2]", "[2/2]");
  await assert.rejects(pair.send({ kind: "key", key: "1" }), /changed/);
  assert.deepEqual(pair.writes, [["keys", "lab/t5", "right"]]);
});

await test("Grok advances a checked page without submitting the remaining questions", async () => {
  const page = (index: number, action: string) =>
    grokForm("Enter:" + action, "z [ ] Type your answer here", true).replace(
      "↑/↓ navigate",
      "[" + index + "/2] ↑/↓ navigate · ←/→ question",
    );
  const h = questionRequest(page(1, "next"), "grok");
  const prompt = required(h.request.prompt);
  assert.equal(prompt.approvalKind, "grok-question");
  assert.ok(prompt.approvalLines.slice(0, -1).some((line) => line.includes("[1/2]")));
  const controls = requestControls("grok-question", prompt.approvalLines);
  assert.equal(controls.find((c) => c.key === "enter")?.label, "Next question");
  assert.equal(controls.filter((c) => c.label === "Next question").length, 1);
  assert.ok(!controls.some((c) => c.label === "Submit answers"));
  await h.send({ kind: "key", key: "2" });
  await h.send({ kind: "key", key: "enter" });
  h.data.text = page(2, "submit");
  await assert.rejects(h.send({ kind: "key", key: "enter" }), /changed/);
  assert.deepEqual(h.writes, [
    ["keys", "lab/t5", "2"],
    ["keys", "lab/t5", "enter"],
  ]);
  const next = questionRequest(page(2, "submit"), "grok");
  assert.equal(
    requestControls("grok-question", required(next.request.prompt).approvalLines).find((c) => c.key === "enter")?.label,
    "Submit answers",
  );
  await next.send({ kind: "key", key: "enter" });
  assert.deepEqual(next.writes, [["keys", "lab/t5", "enter"]]);
});

await test("Grok protects the native answer and the edit cursor left behind by Escape", async () => {
  const start = questionRequest(grokForm(), "grok");
  await start.send({ kind: "key", key: "z" });
  const answer = grokForm("Enter:edit", "z (●) ❯");
  const field = questionRequest(answer, "grok");
  assert.ok(hasAnswerField(field.request.prompt));
  assert.ok(
    questionDraftScope(
      { app: field.request.app, processId: field.core.foreground.pid, turn: field.core.turn },
      required(field.request.prompt),
    ),
  );
  await field.send({ kind: "reply", text: "自由" });
  assert.deepEqual(field.writes, [["send", "--force", "--", "lab/t5", "自由"]]);
  const back = questionRequest(grokForm("Enter:edit"), "grok");
  await assert.rejects(back.send({ kind: "key", key: "1" }), /changed/);
  await back.send({ kind: "key", key: "up" });
  assert.deepEqual(back.writes, [["keys", "lab/t5", "up"]]);
  for (const raw of [
    answer.replace("❯", "❯ private-draft"),
    grokForm().replace("2 (○)", "1 (○)"),
    grokForm().replace("Enter:submit", "Enter:other"),
  ]) {
    const view = parseTerminalOutput(raw, { agentKey: "grok", status: "blocked", statusKind: "question" });
    assert.equal(view.meta.approvalKind, "grok-input");
    assert.doesNotMatch(JSON.stringify(view), /private-draft/);
    const h = questionRequest(raw, "grok");
    await assert.rejects(h.send({ kind: "key", key: "1" }), /changed/);
    await assert.rejects(h.send({ kind: "reply", text: "more" }), /changed/);
    assert.deepEqual(h.writes, []);
  }
});

await test("OpenCode keeps a question active when the sidebar path shares its final blank row", async () => {
  const body = "Theme?\n\n1. Light\n   Try the light theme\n2. Dark\n   Try the dark theme\n3. Type your own answer";
  const wide = (footer: string) => openCodePrompt(body, footer) + " ".repeat(160) + "/…/project:main";
  const choices = wide("↑↓ select  enter submit  esc dismiss");
  const h = openCodeRequest(choices);
  assert.equal(h.request.prompt?.approvalKind, "opencode-question");
  await h.send({ kind: "key", key: "2" });
  assert.deepEqual(h.writes, [["keys", "lab/t5", "right", "left", "2"]]);
  const field = openCodeRequest(wide("enter submit  esc close"));
  assert.equal(field.request.prompt?.approvalKind, "opencode-answer");
  for (const late of [choices, choices.replace("Type your own answer", "Private"), choices.replace("/…/project:main", "draft")]) {
    field.data.text = late;
    await assert.rejects(field.send({ kind: "reply", text: "another" }), /changed/);
  }
  assert.deepEqual(field.writes, []);
});

await test("OpenCode verifies numbered choices, toggles and the separate submission page", async () => {
  const body =
    "Color  Time  Submit\n\n好きな色は？\n\n1. [✓] あお\n       空の色\n2. [ ] 赤\n       トマトの色\n3. [ ] Type your own answer";
  const screen = openCodePrompt(body, "⇆ tab  ↑↓ select  enter toggle  esc dismiss");
  const h = openCodeRequest(screen);
  assert.equal(h.request.prompt?.approvalKind, "opencode-question");
  const rows = requestControls("opencode-question", required(h.request.prompt).approvalLines);
  assert.equal(rows[0]?.label, "[✓] あお · 空の色");
  assert.deepEqual(
    rows.map((row) => row.key),
    ["1", "2", "3", "left", "right", "escape"],
  );
  await assert.rejects(h.send({ kind: "reply", text: "draft" }), /changed/);
  await assert.rejects(h.send({ kind: "key", key: "enter" }), /changed/);
  await h.send({ kind: "key", key: "2" });
  h.data.text = screen.replace("[ ] 赤", "[✓] 赤");
  await assert.rejects(h.send({ kind: "key", key: "2" }), /changed/);
  assert.deepEqual(h.writes, [["keys", "lab/t5", "right", "left", "2"]]);
  const summary = openCodeRequest(openCodePrompt("Color  Time  Submit\n\nColor: Green\nTime: Morning", "⇆ tab  enter submit  esc dismiss"));
  await summary.send({ kind: "key", key: "enter" });
  assert.deepEqual(summary.writes, [["keys", "lab/t5", "enter"]]);
  const inactive = parseTerminalOutput(screen, { agentKey: "opencode", status: "idle" });
  assert.equal(inactive.meta.approvalKind, null);
});

await test("OpenCode distinguishes empty custom fields from saved answers on multi-page forms", async () => {
  const rows = "Color  Submit\n\nColor?\n\n1. [ ] Blue\n2. [✓] Type your own answer";
  const form = openCodeRequest(openCodePrompt(rows, "⇆ tab  enter done  esc close"));
  assert.equal(form.request.prompt?.approvalKind, "opencode-answer");
  await assert.rejects(form.send({ kind: "key", key: "right" }), /changed/);
  await form.send({ kind: "reply", text: "薄緑 🌿" });
  assert.deepEqual(form.writes, [["send", "--force", "--", "lab/t5", "薄緑 🌿"]]);
  const saved = rows.replace("Type your own answer", "薄緑 🌿");
  const toggles = openCodeRequest(openCodePrompt(saved, "⇆ tab  ↑↓ select  enter toggle  esc dismiss"));
  await toggles.send({ kind: "key", key: "1" });
  assert.deepEqual(toggles.writes, [["keys", "lab/t5", "right", "left", "1"]]);
  const halfTyped = openCodeRequest(openCodePrompt(saved, "⇆ tab  enter done  esc close"));
  assert.equal(halfTyped.request.prompt?.approvalKind, "opencode-input");
  assert.ok(!JSON.stringify(halfTyped.request.prompt).includes("薄緑"));
  const previous = openCodeRequest(
    openCodePrompt("Color  Time  Submit\n\nWhen?\n\n1. Morning\n   AM\n2. お昼ごろ✓", "⇆ tab  ↑↓ select  enter confirm  esc dismiss"),
  );
  await assert.rejects(previous.send({ kind: "key", key: "1" }), /changed/);
  await assert.rejects(previous.send({ kind: "reply", text: "unrelated" }), /changed/);
  await previous.send({ kind: "key", key: "right" });
  assert.deepEqual(previous.writes, [["keys", "lab/t5", "right"]]);
});

await test("OpenCode never appends to a native custom answer or types digits into it after Escape", async () => {
  const body = "Which color?\n\n1. Blue\n   Sky\n2. Type your own answer";
  const choice = openCodePrompt(body, "↑↓ select  enter submit  esc dismiss");
  const editor = openCodePrompt(body, "enter submit  esc close");
  const select = openCodeRequest(choice);
  await select.send({ kind: "key", key: "2" });
  assert.deepEqual(select.writes, [["keys", "lab/t5", "right", "left", "2"]]);
  const empty = openCodeRequest(editor);
  assert.equal(empty.request.prompt?.approvalKind, "opencode-answer");
  await empty.send({ kind: "reply", text: "青紫" });
  assert.deepEqual(empty.writes, [["send", "--force", "--", "lab/t5", "青紫"]]);
  for (const raw of [
    editor.replace("Type your own answer", "private draft"),
    choice.replace("Type your own answer", "private draft✓"),
    choice.replace("2. ", "1. "),
    choice.replace("Questions", ""),
    choice.replace("esc dismiss", "esc dis"),
  ]) {
    const h = openCodeRequest(raw);
    assert.equal(h.request.prompt?.approvalKind, "opencode-input");
    assert.ok(!JSON.stringify(h.request.prompt).includes("private draft"));
    await assert.rejects(h.send({ kind: "reply", text: "continue" }), /changed/);
    await assert.rejects(h.send({ kind: "key", key: "1" }), /changed/);
    await assert.rejects(h.send({ kind: "message", text: "continue" }), /changed/);
    assert.deepEqual(h.writes, []);
    empty.data.text = raw;
    await assert.rejects(empty.send({ kind: "reply", text: "late" }), /changed/);
  }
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
  assert.equal(h.request.prompt?.approvalLines[2], "");
  await assert.rejects(h.send({ kind: "key", key: "enter" }), /changed/);
  await assert.rejects(h.send({ kind: "message", text: "draft" }), /changed/);
  await h.send({ kind: "key", key: "escape" });
  assert.deepEqual(h.writes, [["keys", "lab/t5", "escape"]]);
  h.data.text = text.replace("fullscreen", "minimize");
  await assert.rejects(h.send({ kind: "key", key: "escape" }), /changed/);
});

await test("OpenCode's sidebar footer does not mask a complete permission card or authorize a different command", async () => {
  const text = [
    "  ┃  △ Permission required",
    "  ┃",
    "  ┃  $ printf qa > sample.txt",
    "  ┃",
    "  ┃   Allow once   Always allow   Reject                   ctrl+f fullscreen  ⇆ select  enter confirm",
    "  ┃" + " ".repeat(160) + "/…/project:main",
  ].join("\n");
  const h = fixture(text);
  const status = required(h.core.status);
  h.core.foreground.name = status.app = h.request.app = "opencode";
  status.kind = "permission";
  h.request.prompt = parseTerminalOutput(text, { agentKey: "opencode", status: "blocked", statusKind: status.kind }).meta;
  assert.equal(h.request.prompt.approvalKind, "opencode-permission");
  assert.ok(h.request.prompt.approvalLines.includes("$ printf qa > sample.txt"));
  assert.deepEqual(
    requestControls("opencode-permission", h.request.prompt.approvalLines).map((row) => row.key),
    ["escape"],
  );
  await h.send({ kind: "key", key: "escape" });
  await assert.rejects(h.send({ kind: "key", key: "enter" }), /changed/);
  for (h.data.text of [
    text.replace("sample.txt", "different.txt"),
    text.replace("project:main", "other:main"),
    text + "\n  ┃  Additional question",
  ]) {
    await assert.rejects(h.send({ kind: "key", key: "escape" }), /changed/);
  }
  assert.deepEqual(h.writes, [["keys", "lab/t5", "escape"]]);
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

await test("Windows Codex uses the attached terminal for Escape, including Stop, only for the verified screen", async () => {
  const rename = "  Rename thread\n\n› saved name\n\n  enter submit · esc back";
  for (const name of ["codex.exe", "C:\\Apps\\CodeX.EXE", "/opt/codex.exe", "codex"]) {
    const windows = name === "codex.exe" || name.startsWith("C:");
    for (const stopping of [true, false]) {
      const h = fixture(stopping ? "• Working (3s • esc to interrupt)" : rename, stopping ? "working" : "idle");
      h.core.foreground.name = name;
      h.tools.identify = () => "codex";
      const presses: string[][] = [];
      h.tools.press = (address, keys) => {
        presses.push([address, ...keys]);
        return true;
      };
      const action: Action = stopping ? { kind: "interrupt" } : { kind: "key", key: "escape" };
      await h.send(action);
      if (windows) {
        h.tools.screen = (_address, purpose) => (purpose === "compare" ? rename.replace("saved name", "changed") : null);
        await assert.rejects(h.send(action), /changed/);
        delete h.tools.screen;
        h.tools.press = () => false;
        await assert.rejects(h.send(action), /Open the Codex terminal/);
      }
      h.data.text = rename.replace("saved name", "changed");
      await assert.rejects(h.send(action), /changed/);
      h.tools.selected = () => false;
      await assert.rejects(h.send(action), /changed/);
      assert.deepEqual(presses, windows ? [["lab/t5", "escape"]] : [], name);
      assert.deepEqual(h.writes, windows ? [] : [stopping ? ["interrupt", "lab/t5"] : ["keys", "lab/t5", "escape"]], name);
    }
  }
});

await test("Windows Codex retains a transcript's own close key", async () => {
  const h = fixture("^space select\n ↑/↓ to scroll\n q close · f3 find · esc browse prompts", "idle");
  h.core.foreground.name = "codex.exe";
  h.tools.identify = () => "codex";
  h.tools.press = () => assert.fail("Escape would enter the prompt browser");
  await h.send({ kind: "key", key: "escape" });
  assert.deepEqual(h.writes, [["keys", "lab/t5", "q"]]);
});

await test("interrupt is scoped to the same still-working process and turn", async () => {
  const h = fixture("Working", "working");
  await h.send({ kind: "interrupt" });
  required(h.core.status).state = "blocked";
  await assert.rejects(h.send({ kind: "interrupt" }), /changed/);
  assert.deepEqual(h.writes, [["interrupt", "lab/t5"]]);
});

await test("a newly opened native picker must not receive a stale interrupt", async () => {
  for (const name of ["pi", "claude", "copilot", "codex"]) {
    const h = fixture("Working", "working");
    required(h.core.status).app = h.core.foreground.name = h.request.app = name;
    h.data.text = "Select an option\n❯ Continue\n  Stop\nEnter to select · Esc to close";
    await assert.rejects(h.send({ kind: "interrupt" }), /changed/, name);
    assert.deepEqual(h.writes, []);
  }
});

await test("a missing or incomplete hc reply cannot authorize a write, even when the process is unchanged", async () => {
  for (const command of ["read", "get"]) {
    for (const stdout of ["", '  {"text":"unfinished', '{"text":null}', "{}"]) {
      const h = fixture("ready", "idle");
      h.request.prompt = null;
      const hc = h.tools.hc;
      h.tools.hc = async (args) => (args[0] === command ? { code: 0, stdout } : hc(args));
      await assert.rejects(h.send({ kind: "message", text: "stay here" }), /terminal/i);
      assert.deepEqual(h.writes, []);
    }
  }
});

await test("a blank grid during a harness redraw cannot receive a message or a command", async () => {
  for (const agent of ["codex", "pi", "claude", "opencode", "copilot", "grok", "antigravity"]) {
    const h = fixture("\n  \n", "idle");
    h.request.agentKey = h.request.app = h.core.foreground.name = required(h.core.status).app = agent;
    h.request.prompt = null;
    for (const text of ["Keep here", "/model"]) await assert.rejects(h.send({ kind: "message", text }), /redraw/);
    assert.deepEqual(h.writes, []);
  }
});

await test("an empty local view checks the live terminal before accepting a message after a resize", async () => {
  const h = fixture("› /\n\n  gpt-5.4 default · /project", "idle");
  h.request.prompt = null;
  h.tools.screen = () => "";
  const action: Action = { kind: "message", text: "after resizing" };
  await assert.rejects(h.send(action), /changed/);
  assert.deepEqual(h.writes, []);
  h.data.text = "› Ask Codex to do anything\n\n  gpt-5.4 default · /project";
  await h.send(action);
  assert.deepEqual(h.writes, [["send", "--if", "idle", "--", "lab/t5", action.text]]);
});

await test("immediate prompts and slash commands verify the live agent and use the actual ready state", async () => {
  for (const state of ["idle", "done", null]) {
    const h = fixture("› Ask Codex to do anything\n\n  gpt-5.4 default · /project", state);
    h.request.prompt = null;
    const text = state === "done" ? "/model" : "--literal task";
    showEditedCommand(h, "codex");
    await h.send({ kind: "message", text });
    const expected = [["send", ...(state === "idle" ? ["--if", "idle"] : []), "--", "lab/t5", text]];
    if (state === "done") expected.push(["keys", "lab/t5", "enter"]);
    assert.deepEqual(h.writes, expected);
    for (const name of ["pwsh.exe", "-zsh", "/usr/bin/nvim"]) {
      h.core.foreground.name = name;
      await assert.rejects(h.send({ kind: "message", text }), /changed/);
    }
    assert.deepEqual(h.writes, expected);
  }
});

await test("a Codex turn finishing during the foreground check requires the same owner and a fresh prompt", async () => {
  for (const step of ["same", "different agent", "draft", "different session", "two turns"]) {
    const h = fixture("› Ask Codex to do anything\n\n  gpt-5.4 default · /repo", "working");
    Object.assign(h.request, { foregroundProgram: null, agentKey: "codex", sessionId: "one", state: "working", prompt: null });
    h.tools.core = () => ({ ...h.core, pid: 34, argv: ["sh", "-c", "..."], foreground: null });
    let probes = 0;
    let session = "one";
    h.tools.selected = (r) => r.turn === h.core.turn && r.sessionId === session;
    h.tools.current = () => ({ ...h.request, turn: h.core.turn, state: h.core.status?.state, sessionId: session });
    h.tools.owner = async (_address, launcher) => {
      if (++probes === 1) {
        h.core.turn += step === "two turns" ? 2 : 1;
        h.core.status = initialStatus("done");
        if (step === "different session") session = "two";
      } else if (step === "draft") h.data.text = "› another draft\n\n  gpt-5.4 default · /repo";
      return agentOwner(
        async () => ({ code: 0, stdout: step === "different agent" && probes > 1 ? "" : "135\n", stderr: "" }),
        launcher,
        "lab",
      );
    };
    const sent = h.send({ kind: "message", text: "他にもうバグは無さそうですか？" });
    if (step === "same") {
      await sent;
      assert.equal(probes, 2);
      assert.equal(h.writes.length, 1);
    } else {
      await assert.rejects(sent);
      assert.deepEqual(h.writes, [], step);
    }
  }
});

await test("a missing Codex foreground requires the controlling terminal to still belong to Codex", async () => {
  const h = fixture("› Ask Codex to do anything\n\n  gpt-5.4 default · /repo", "idle");
  h.request.foregroundProgram = null;
  h.request.agentKey = "codex";
  h.tools.core = () => ({ ...h.core, pid: 34, argv: ["sh", "-c", "..."], foreground: null });
  const action: Action = { kind: "message", text: "他にもうバグは無さそうですか？" };
  await assert.rejects(h.send(action), /changed/);
  const owner = async (address: string, launcher: Launcher) => {
    assert.equal(address, "lab/t5");
    assert.deepEqual(launcher, { kind: "tty", pid: 34, app: "codex" });
    return agentOwner(
      async (bin, args, opts) => {
        assert.equal(bin, "awk");
        assert.equal(args?.at(-1), "/proc/34/stat");
        assert.equal(opts?.on, "lab");
        return { code: 0, stdout: "135\n", stderr: "" };
      },
      launcher,
      "lab",
    );
  };
  h.tools.owner = owner;
  await h.send(action);
  assert.deepEqual(h.writes, [["send", "--if", "idle", "--", "lab/t5", action.text]]);
  h.core.status = null;
  await assert.rejects(h.send(action), /changed/);
  h.core.status = initialStatus("idle");
  h.tools.owner = async () => null;
  await assert.rejects(h.send(action), /changed/);
  h.tools.owner = owner;
  h.tools.core = () => ({ ...h.core, pid: 34, foreground: { name: "bash", pid: 34 } });
  await assert.rejects(h.send(action), /changed/);
  h.tools.core = () => ({ ...h.core, pid: 34, foreground: null });
  h.tools.owner = async (address, launcher) => {
    h.data.text = "private\n~\n~\n:q";
    return owner(address, launcher);
  };
  await assert.rejects(h.send(action), /changed/);
  assert.equal(h.writes.length, 1);
});

await test("a Codex shell launcher must still own the same foreground child before writing", async () => {
  const h = fixture("› Ask Codex to do anything\n\n  gpt-5.4 default · /repo", "idle");
  h.request.foregroundProgram = "bash";
  h.request.agentKey = "codex";
  h.core.foreground.name = "bash";
  let child = 135;
  h.tools.owner = async (address, launcher) => {
    assert.equal(address, "lab/t5");
    assert.deepEqual(launcher, { kind: "shell", pid: 34, app: "codex" });
    return child ? { pid: child, name: "codex", argv: [] } : null;
  };
  const action: Action = { kind: "message", text: "他にもうバグは無さそうですか？" };
  await assert.rejects(h.send(action), /changed/);
  h.request.child = { pid: 135, launcher: { kind: "shell", pid: 34, app: "codex" } };
  await h.send(action);
  child = 0;
  await assert.rejects(h.send(action), /changed/);
  child = 136;
  await assert.rejects(h.send(action), /changed/);
  child = 135;
  h.core.foreground.name = "vim";
  await assert.rejects(h.send(action), /changed/);
  h.core.foreground.name = "bash";
  h.core.status = null;
  await assert.rejects(h.send(action), /changed/);
  assert.deepEqual(h.writes, [["send", "--if", "idle", "--", "lab/t5", action.text]]);
});

await test("only a batch launcher with one matching native agent can own a reported Windows terminal", async () => {
  const cmd = "C:\\Windows\\System32\\cmd.exe";
  const batch = [cmd, "/d", "/c", "C:\\Work Files\\launch-pi.cmd"];
  const launcher = terminalLauncher("pi", 34, "cmd.exe", batch);
  assert.ok(launcher);
  assert.equal(launcher.kind, "cmd");
  assert.deepEqual(terminalLauncher("pi", 34, cmd, [cmd, "/C", "C:\\tools\\pi.BAT"]), launcher);
  for (const argv of [
    [cmd],
    [cmd, "/k", "pi.cmd"],
    [cmd, "/c", "echo broken & pi.cmd"],
    [cmd, "/c", "start", "pi.cmd"],
    [cmd, "/c", "pi.cmd", "&", "echo"],
  ])
    assert.equal(terminalLauncher("pi", 34, "cmd.exe", argv), null);
  assert.equal(terminalLauncher("unknown", 34, "cmd.exe", batch), null);
  assert.equal(terminalLauncher("pi", 34, "pwsh.exe", batch), null);
  let stdout = "5552 PI.EXE\r\n";
  const run = async (bin: string, args: string[], options: { on: string | null }) => {
    assert.equal(bin, "powershell.exe");
    assert.equal(options.on, "lab");
    assert.match(args.at(-1) ?? "", /ParentProcessId=34\b/);
    assert.ok(!args.join(" ").includes("launch-pi"));
    return { code: 0, stdout };
  };
  assert.deepEqual(await agentOwner(run, launcher, "lab"), { name: "pi.exe", pid: 5552, argv: [] });
  for (stdout of [
    "",
    "34 pi.exe",
    "4 node.exe",
    "4 copilot.exe",
    "4 pi.exe\n5 pi.exe",
    "4 pi.exe\n5 cmd.exe",
    "4 pi.exe\nwarning",
    "-1 pi.exe",
  ])
    assert.equal(await agentOwner(run, launcher, "lab"), null);
  assert.equal(
    await agentOwner(
      async () => {
        throw new Error("not available");
      },
      launcher,
      null,
    ),
    null,
  );
});

await test("a batch launcher's child must survive terminal validation with the same process id", async () => {
  const raw =
    "────────────────────────────────────────\n\n────────────────────────────────────────\nC:\\project (main)\n0.0%/66k (auto)               qa-pi";
  const h = fixture(raw, "idle");
  const argv = ["cmd.exe", "/d", "/c", "C:\\tools\\pi.cmd"];
  const launcher = terminalLauncher("pi", 34, "cmd.exe", argv);
  assert.ok(launcher);
  Object.assign(h.request, {
    app: "pi",
    agentKey: "pi",
    foregroundProgram: "cmd",
    prompt: parseTerminalOutput(raw, { agentKey: "pi", status: "idle" }).meta,
    expectPicker: false,
  });
  h.core.status = { app: "pi", state: "idle" };
  Object.assign(h.core.foreground, { name: "cmd.exe", argv });
  let pid = 5552;
  h.tools.owner = async (address, current) => {
    assert.equal(address, "lab/t5");
    assert.deepEqual(current, launcher);
    return pid ? { name: "pi.exe", pid, argv: [] } : null;
  };
  const action: Action = { kind: "message", text: "bat から起動した Pi 🍵" };
  await assert.rejects(h.send(action), /changed/);
  h.request.child = { pid, launcher };
  await h.send(action);
  pid = 999;
  await assert.rejects(h.send(action), /changed/);
  pid = 0;
  await assert.rejects(h.send(action), /changed/);
  pid = 5552;
  argv[2] = "/k";
  await assert.rejects(h.send(action), /changed/);
  argv[2] = "/c";
  h.core.status = null;
  await assert.rejects(h.send(action), /changed/);
  assert.deepEqual(h.writes, [["send", "--if", "idle", "--", "lab/t5", action.text]]);
});

await test("checking a batch launcher's child counts toward the time spent waiting for a completion", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  for (const name of ["/mod", "/model", "/incomplete", "/replaced"]) {
    const h = fixture(commandScreen("pi", "", ""), "idle");
    const argv = ["cmd.exe", "/d", "/c", "C:\\tools\\pi.cmd"];
    const launcher = required(terminalLauncher("pi", 34, "cmd.exe", argv));
    h.request.child = { pid: 55, launcher };
    h.request.app = h.request.agentKey = "pi";
    h.request.foregroundProgram = "cmd";
    h.request.prompt = null;
    h.request.expectPicker = false;
    h.core.status = { state: "idle", app: "pi" };
    Object.assign(h.core.foreground, { name: "cmd.exe", argv });
    let lookups = 0;
    h.tools.owner = async () => {
      now += 700;
      lookups++;
      return { name: "pi.exe", pid: name === "/replaced" && lookups > 1 ? 56 : 55, argv: [] };
    };
    h.tools.pause = async (ms) => {
      now += ms;
    };
    const hc = h.tools.hc;
    h.tools.hc = async (...args) => {
      if (args[0][0] === "send") h.data.text = commandScreen("pi", name === "/incomplete" ? "/inc" : name, "/model");
      return hc(...args);
    };
    const pending = h.send({ kind: "message", text: name });
    if (name === "/incomplete" || name === "/replaced") await assert.rejects(pending, /full command|changed/);
    else assert.equal(Boolean((await pending).commandOpen), name !== "/model", name);
    assert.equal(lookups, 2, name);
    assert.deepEqual(h.writes.slice(1), name === "/model" ? [["keys", "lab/t5", "enter"]] : [], name);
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
    else {
      const prompt = required((await result).selectedQuestion);
      assert.ok(prompt.approvalLines.some((line) => line.includes("› 4. ship")));
      h.request.prompt = prompt;
      h.data.text = screen(3, 3);
      await assert.rejects(h.send({ kind: "key", key: "enter" }), /changed/);
    }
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

  const owner = { app: "pi", processId: 34, turn: 4 };
  h.request.prompt = parse(screen("リリース名を入力 🪷 (13s)"));
  const scope = questionDraftScope(owner, h.request.prompt);
  h.data.text = screen("リリース名を入力 🪷 (11s)");
  assert.ok(scope);
  assert.deepEqual(questionDraftScope(owner, parse(h.data.text)), scope);
  await h.send({ kind: "reply", text: "春🌸晴れ🌞" });
  assert.deepEqual(h.writes.at(-1), ["send", "--force", "--", "lab/t5", "春🌸晴れ🌞"]);
  for (const title of ["別の質問 (10s)", "リリース名を入力 🪷", "リリース名を入力 🪷 (30s)"]) {
    h.data.text = screen(title);
    await assert.rejects(h.send({ kind: "reply", text: "stale" }), /changed/);
  }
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

const grokStream = (draft = "") =>
  [
    "  ╭─────────────────────────────────╮",
    "  │ ❯ " + draft + "     │",
    "  ╰──────────────── Local QA · auto-review ─╯",
    (draft ? "  Enter:queue  │  Shift+Enter/Alt+Enter:newline  │  " : "  ") +
      "Shift+Tab:mode  │  Ctrl+c:cancel  │  " +
      (draft ? "Ctrl+Enter:send now  │  " : "") +
      "Ctrl+x:shortcuts",
  ].join("\n");

await test("Windows Grok takes Alt+Enter for pasted newlines and cannot send every Unicode character as a key", async () => {
  const raw = "minimal · /help\n❯\nLocal QA · auto-review · 1.3k / 200k (1%) · ctrl+o transcript";
  for (const name of ["grok.exe", "C:\\apps\\Grok.EXE", "MainThread", "grok", "/opt/bin/grok.exe"]) {
    const h = fixture(raw, "idle");
    required(h.core.status).app = h.request.app = "grok";
    h.core.foreground.name = name;
    h.request.prompt = parseTerminalOutput(raw, { agentKey: "grok", status: "idle" }).meta;
    const windows = name.toLowerCase() === "grok.exe" || name.startsWith("C:");
    const input = "質問です\n\nline 2\n⚡ 終";
    await h.send({ kind: "message", text: input });
    assert.deepEqual(h.writes.pop(), ["send", "--if", "idle", "--", "lab/t5", windows ? input.replaceAll("\n", "\x1b\n") : input]);
    for (const text of ["他にもうバグは無さそうですか？🌱", "𠮷野家", "two\tcolumns"]) {
      let began = false;
      const writing = h.send({
        kind: "message",
        text,
        beforeSubmit: () => {
          began = true;
        },
      });
      if (windows) {
        await assert.rejects(writing, /Grok.*Windows/);
        assert.equal(began, false);
        assert.deepEqual(h.writes, []);
      } else {
        await writing;
        assert.equal(h.writes.pop()?.at(-1), text);
      }
    }
  }
});

await test("Grok streaming protects terminal drafts from both queued messages and Ctrl+C", async () => {
  const minimal = "❯\nLocal QA · auto-review · 1.3k / 200k (1%) · ctrl+o transcript";
  const queued = minimal.replace("ctrl+o", "1 queued · /queue · ctrl+o");
  for (const [ready, occupied] of [
    [grokStream(), grokStream("private-draft")],
    [minimal, minimal.replace("❯", "❯ private-draft")],
    [minimal, minimal.replace("❯", "❯ private-draft\n  ❯")],
    [queued, queued.replace("❯", "❯ private-draft")],
    [queued.replace("1 queued", "2 queued"), queued.replace("❯", "❯ private-draft\n  ❯")],
    [queued, queued.replace("1 queued · /queue", "other action")],
    [queued, queued.replace("Local QA", "NORMAL · Local QA")],
  ] as const) {
    const h = fixture(ready, "working");
    required(h.core.status).app = h.core.foreground.name = h.request.app = "grok";
    const parse = (text: string) => parseTerminalOutput(text, { agentKey: "grok", status: "working" }).meta;
    const prompt = parse(ready);
    h.request.prompt = prompt;
    assert.equal(prompt.activeModel, "Local QA");
    assert.equal(h.request.prompt.picker, null);
    h.data.text = occupied;
    assert.equal(parse(occupied).picker?.kind, "terminal-only");
    assert.doesNotMatch(JSON.stringify(parse(occupied)), /private-draft/);
    await assert.rejects(h.send({ kind: "message", text: "follow" }), /changed/);
    await assert.rejects(h.send({ kind: "interrupt" }), /changed/);
    assert.deepEqual(h.writes, []);
    h.data.text = ready;
    await h.send({ kind: "message", text: "follow" });
    await h.send({ kind: "interrupt" });
    assert.deepEqual(h.writes, [
      ["send", "--", "lab/t5", "follow"],
      ["keys", "lab/t5", "ctrl+c"],
    ]);
  }
});

const grokMinimal = (text: string) =>
  "minimal · /help\n❯" + (text ? " " + text : "") + "\nLocal QA · auto-review · 136 / 200k (0%) · ctrl+o transcript";

function grokDraft() {
  const h = fixture(grokMinimal("Reply suggested"), "done");
  required(h.core.status).app = h.core.foreground.name = h.request.app = "grok";
  h.request.prompt = null;
  h.request.expectPicker = false;
  h.request.sessionId = "grok-one";
  showEditedCommand(h, "minimal");
  return h;
}

await test("confirm bare commands only when the live CLI highlights the requested name or its visible alias", async () => {
  for (const client of ["grok", "minimal", "claude", "codex", "pi"]) {
    const agent = client === "minimal" ? "grok" : client;
    const cases: [string, string, string, boolean][] = [
      ["/model", "/model", "/model", true],
      ["/mod", agent === "grok" ? "/model" : "/mod", "/model", false],
      ["/sta", "/sta", "/timestamps", false],
      ["/missing", "/missing", "", false],
    ];
    if (agent === "claude")
      cases.push(
        ["/new", "/new", "/clear (new)", true],
        [
          "/reset",
          "/reset",
          "/clear (reset)      Start a new\n                            session\n    /resume      Continue a past chat",
          true,
        ],
        ["/reset", "/reset", "/clear (new)", false],
        ["/review", "/review", "/code-review (review)", true],
      );
    for (const [name, displayed, choice, accept] of cases) {
      const h = fixture(commandScreen(client, "", ""), "idle");
      required(h.core.status).app = h.request.app = h.core.foreground.name = agent;
      h.request.prompt = null;
      h.request.expectPicker = false;
      const hc = h.tools.hc;
      const phases: unknown[] = [];
      h.tools.hc = async (...args) => {
        if (args[0][0] === "send") {
          phases.push(args[1]?.command);
          h.data.text = commandScreen(client, displayed, choice);
        }
        return hc(...args);
      };
      h.tools.pause = async () => {};
      const result = await h.send({ kind: "message", text: name });
      assert.deepEqual(phases, ["edit"], client + " " + name);
      assert.equal(Boolean(result.commandOpen), !accept, client + " " + name);
      assert.deepEqual(h.writes.slice(1), accept ? [["keys", "lab/t5", "enter"]] : [], client + " " + name);
    }
  }
});

await test("Claude and Codex menu searches own input and never copy the query or filtered values into chat", async () => {
  const settings = (query: string, footer: string) =>
    [
      "Previous response",
      "▔".repeat(84),
      "  Settings  Status   Config   Usage   Stats",
      "",
      "  ⌕ " + query,
      "",
      query === "no-result" ? '  No settings match "no-result"' : "  ❯ Use custom API key: example-value   on",
      "",
      "  ↓ to navigate · ↑ to switch tabs · " + footer,
    ].join("\n");
  const skills = (query: string) =>
    ["▔".repeat(72), "  Skills", "  0 of 3 skills", "", "  ⌕ " + query, "", '  No skills match "' + query + '"', "", "  esc to clear"].join(
      "\n",
    );
  const resume = (query: string, key: string) =>
    [
      " Resume a previous session",
      "",
      " Filter:  Cwd  All    Status:  Active  Archived    Sort:  Updated  Created",
      "",
      " Search: " + query,
      "",
      " No results for your search",
      " ────────── 0 / 0 · 100% ─",
      " enter resume   esc clear search   " + key + "c exit   tab focus sort/filter   ←/→ change option",
      " " + key + "o comfortable view   " + key + "t transcript   " + key + "e expand   ↑/↓ browse",
    ].join("\n");
  for (const [agent, draw, query, hint, label] of [
    ["claude", settings, "custom", "esc to clear", "Clear search"],
    ["claude", settings, "no-result", "Esc to clear", "Clear search"],
    ["claude", settings, "custom", "esc to close", "Close"],
    ["claude", skills, "no-result", "", "Clear search"],
    ["codex", resume, "no-result", "^", "Clear search"],
    ["codex", resume, "no-result", "ctrl+", "Clear search"],
  ] as const) {
    const raw = draw(query, hint);
    const h = fixture(raw, "idle");
    required(h.core.status).app = h.request.app = h.core.foreground.name = agent;
    const parse = (s: string) => parseTerminalOutput(s, { agentKey: agent, status: "idle" }).meta;
    const meta = parse(raw);
    assert.equal(meta.picker?.cancelLabel, label);
    assert.equal(meta.rawClean.trim(), draw === settings ? "Previous response" : "");
    assert.doesNotMatch(JSON.stringify(meta.picker), /example-value|custom|no-result/u);
    h.request.prompt = null;
    await assert.rejects(h.send({ kind: "message", text: "keep this draft" }), /changed/);
    h.request.prompt = meta;
    h.data.text = draw("changed", hint);
    await assert.rejects(h.send({ kind: "key", key: "escape" }), /changed/);
    assert.deepEqual(h.writes, []);
    h.data.text = raw;
    await h.send({ kind: "key", key: "escape" });
    assert.deepEqual(h.writes, [["keys", "lab/t5", "escape"]]);
    assert.equal(parse(raw + "\n" + commandScreen(agent, "", "")).picker, null);
  }
});

await test("Copilot replaces the help shortcut when a command menu opens during a reply", async () => {
  const frame = (value: string, rows: string[] = []) =>
    [
      ...rows,
      "╻" + "▄".repeat(80),
      "┃ " + value,
      "╹" + "▀".repeat(80),
      " ◉ Working · 6 B ctrl+c interrupt · ctrl+enter enqueue         local",
    ].join("\n");
  for (const [label, menu, enter] of [
    ["exact", ["  ❯ /clear    Abandon this session", "    /refine    Rewrite", "    /reset-allowed-tools    Reset", "", "", ""], true],
    ["other highlight", ["  ❯ /config    Settings", "    /clear    Abandon this session", "", "", "", ""], false],
    ["history", ["  ❯ /clear    Abandon this session", "  Answer text", "", "", "", ""], false],
    ["short", ["  ❯ /clear    Abandon this session", ""], false],
  ] as const) {
    const h = fixture(frame(""), "working");
    required(h.core.status).app = h.request.app = h.core.foreground.name = "copilot";
    h.request.prompt = null;
    h.request.expectPicker = false;
    const hc = h.tools.hc;
    h.tools.hc = async (...args) => {
      if (args[0][0] === "send") h.data.text = frame("/clear [prompt]", [...menu]);
      return hc(...args);
    };
    const sent = await h.send({ kind: "message", text: "/clear" });
    assert.equal(Boolean(sent.commandOpen), !enter, label);
    assert.deepEqual(h.writes.slice(1), enter ? [["keys", "lab/t5", "enter"]] : [], label);
  }
});

await test("a running Codex turn refuses unavailable slash commands before any edit or reset", async () => {
  for (const text of ["/clear", "/new", "/compact", "/plan 追加確認", "/review", "/config", "/pet"]) {
    const h = fixture(commandScreen("codex", "", ""), "working");
    h.request.prompt = null;
    h.request.expectPicker = false;
    showEditedCommand(h, "codex");
    let submitted = false;
    await assert.rejects(
      h.send({
        kind: "message",
        text,
        beforeSubmit: () => {
          submitted = true;
        },
      }),
      /Wait for Codex to finish/,
      text,
    );
    assert.deepEqual(h.writes, [], text);
    assert.equal(submitted, false, text);
  }
});

await test("an available Codex command, a longer name and a path still reach the working editor", async () => {
  for (const text of ["/status", "/reviewer", "/new/path", "type /clear"]) {
    const h = fixture(commandScreen("codex", "", ""), "working");
    h.request.prompt = null;
    h.request.expectPicker = false;
    showEditedCommand(h, "codex");
    await h.send({ kind: "message", text });
    assert.equal(h.writes[0]?.at(-1), text);
  }
});

await test("a partial name stays in the editor while a reply is streaming or the previous turn failed", async () => {
  for (const status of ["working", "error"]) {
    for (const name of ["/mod", "/model"]) {
      const h = fixture(commandScreen("codex", "", ""), status);
      h.request.prompt = null;
      h.request.expectPicker = false;
      const hc = h.tools.hc;
      const phases: unknown[] = [];
      h.tools.hc = async (...args) => {
        if (args[0][0] === "send") {
          phases.push(args[1]?.command);
          h.data.text = commandScreen("codex", name, "/model");
        }
        return hc(...args);
      };
      const result = await h.send({ kind: "message", text: name });
      assert.deepEqual(phases, ["edit"], status + name);
      assert.equal(Boolean(result.commandOpen), name === "/mod", status + name);
      assert.deepEqual(h.writes.slice(1), name === "/model" ? [["keys", "lab/t5", "enter"]] : [], status + name);
    }
  }
});

await test("special command names reach the attached editor with literal keys before a separate confirmation", async () => {
  for (const name of ["/qaMore", "/qa_call", "/plugin:command", "/?"]) {
    for (const scenario of ["same", "different", "detached", "occupied"]) {
      const h = fixture(ocField(scenario === "occupied" ? "personal draft" : ""), "idle");
      required(h.core.status).app = h.request.app = h.core.foreground.name = "opencode";
      h.tools.screen = () => h.data.text;
      h.request.prompt = null;
      const typed: string[][] = [];
      h.tools.press = (address, keys) => {
        assert.equal(address, "lab/t5");
        if (scenario === "detached") return false;
        typed.push(keys);
        if (keys[0] === "enter") return true;
        const selected = scenario === "different" ? "/agents" : name;
        h.data.text = "  ┃ " + selected + "    Open   ┃\n" + ocField(keys.join(""));
        return true;
      };
      const result = h.send({ kind: "message", text: name });
      if (scenario === "detached" || scenario === "occupied") {
        await assert.rejects(result, /changed|terminal|command/i);
        assert.deepEqual(typed, []);
      } else {
        assert.equal(Boolean((await result).commandOpen), scenario === "different");
        assert.deepEqual(typed, scenario === "same" ? [[...name], ["enter"]] : [[...name]]);
      }
      assert.deepEqual(h.writes, []);
    }
  }
});

await test("confirming a command cannot queue Enter behind another edit on the attached view", async () => {
  for (const change of ["same", "detached", "extra character", "selection", "other draft", "closed", "other process", "redraw"]) {
    const name = "/qa_call";
    const h = fixture(commandScreen("claude", name, name), "idle");
    required(h.core.status).app = h.request.app = h.core.foreground.name = "claude";
    h.request.prompt = null;
    const typed: string[][] = [];
    h.tools.screen = () => {
      if (change === "detached") return null;
      if (change === "redraw") return "";
      if (change === "closed") return commandScreen("claude", "", "");
      if (change === "extra character") return commandScreen("claude", name + "q", name);
      if (change === "other draft") return commandScreen("claude", "private", "");
      return "Earlier output\n" + commandScreen("claude", name, change === "selection" ? "/qa" : name);
    };
    h.tools.press = (_, keys) => {
      if (change === "detached") return false;
      typed.push(keys);
      return true;
    };
    if (change === "other process") h.core.foreground.pid++;
    const result = h.send(confirmCommand(name, "idle", { attached: true }));
    if (change === "same") await result;
    else await assert.rejects(result, /changed|command|terminal/i, change);
    assert.deepEqual(typed, change === "same" ? [["enter"]] : [], change);
    assert.deepEqual(h.writes, [], change);
  }
});

await test("Claude with the terminal title disabled still checks the completion before Enter", async () => {
  for (const name of ["/mod", "/model", "/model local", "question", "stale"]) {
    const h = fixture(commandScreen("claude", "", ""), null);
    h.request.app = h.core.foreground.name = "claude";
    h.request.prompt = null;
    h.request.expectPicker = false;
    const hc = h.tools.hc;
    const phases: unknown[] = [];
    h.tools.hc = async (...args) => {
      if (args[0][0] === "send") {
        phases.push(args[1]?.command);
        h.data.text = commandScreen("claude", required(args[0].at(-1)), "/model");
        if (name === "stale") h.core.status = { app: "claude", state: "working" };
      }
      return hc(...args);
    };
    const result = h.send({ kind: "message", text: name === "stale" ? "/model" : name });
    if (name === "stale") await assert.rejects(result, /changed/);
    else assert.equal(Boolean((await result).commandOpen), name === "/mod", name);
    assert.deepEqual(phases, [name === "/model local" || name === "question" ? undefined : "edit"], name);
    assert.deepEqual(h.writes.slice(1), name === "/model" ? [["keys", "lab/t5", "enter"]] : [], name);
  }
});

await test("an earlier command echo above the editor cannot confirm the current Claude command", async () => {
  const h = fixture(commandScreen("claude", "", ""), "idle");
  required(h.core.status).app = h.request.app = h.core.foreground.name = "claude";
  h.request.prompt = null;
  h.request.expectPicker = false;
  const hc = h.tools.hc;
  h.tools.hc = async (...args) => {
    if (args[0][0] === "send") h.data.text = "❯ /clear\n" + commandScreen("claude", "/clear", "");
    return hc(...args);
  };
  const result = await h.send({ kind: "message", text: "/clear", beforeSubmit: () => assert.fail("no highlighted command") });
  assert.equal(result.commandOpen, true);
  assert.equal(h.writes.length, 1);
});

await test("typing a command can acknowledge a completed turn without changing its destination", async () => {
  for (const change of ["idle", "different turn", "new task", "prompt", "different highlight", "changed owner"]) {
    const h = fixture(commandScreen("codex", "", ""), "done");
    h.request.prompt = null;
    h.request.expectPicker = false;
    const hc = h.tools.hc;
    h.tools.hc = async (...args) => {
      if (args[0][0] === "send") {
        required(h.core.status).state = change === "new task" ? "working" : change === "prompt" ? "blocked" : "idle";
        if (change === "different turn") h.core.turn++;
        if (change === "changed owner") h.tools.selected = () => false;
        h.data.text = commandScreen("codex", "/clear", change === "different highlight" ? "/clean" : "/clear");
      }
      return hc(...args);
    };
    let submitted = false;
    const sent = h.send({
      kind: "message",
      text: "/clear",
      beforeSubmit: () => {
        submitted = true;
      },
    });
    if (change === "idle" || change === "different highlight") assert.equal(!!(await sent).commandOpen, change !== "idle");
    else await assert.rejects(sent, /changed/, change);
    assert.equal(submitted, change === "idle", change);
    assert.deepEqual(h.writes.slice(1), change === "idle" ? [["keys", "lab/t5", "enter"]] : [], change);
  }
});

await test("checking the command selection reads the live turn, owner, process and input again before pressing Enter", async () => {
  for (const change of ["focus", "process", "turn", "status", "replacement", "mismatch", "delayed"]) {
    const h = fixture(commandScreen("codex", "", ""), "idle");
    h.request.prompt = null;
    h.request.expectPicker = false;
    const hc = h.tools.hc;
    h.tools.hc = async (...args) => {
      if (args[0][0] === "send") {
        if (change === "process") h.core.foreground.pid++;
        if (change === "turn") h.core.turn++;
        if (change === "status") required(h.core.status).state = "working";
        if (change === "focus") h.tools.selected = () => false;
        h.data.text = commandScreen(
          "codex",
          change === "replacement" ? "/edited" : "/model",
          change === "mismatch" || change === "delayed" ? "/models" : "/model",
        );
      }
      return hc(...args);
    };
    let paused = 0,
      confirmed = 0;
    h.tools.pause = async () => {
      paused++;
      if (change === "delayed" && paused === 2) h.data.text = commandScreen("codex", "/model", "/model");
    };
    const pending = h.send({
      kind: "message",
      text: "/model",
      beforeSubmit: () => {
        assert.equal(h.writes.length, 1);
        confirmed++;
      },
    });
    if (change === "delayed") {
      assert.ok(!(await pending).commandOpen);
      assert.equal(paused, 2);
    } else if (change === "mismatch") assert.ok((await pending).commandOpen);
    else await assert.rejects(pending, /changed/, change);
    assert.equal(confirmed, change === "delayed" ? 1 : 0, change);
    assert.deepEqual(h.writes.slice(1), change === "delayed" ? [["keys", "lab/t5", "enter"]] : [], change);
  }
});

await test("only native Windows Grok uses the attached terminal for Escape, and still verifies the next edit", async () => {
  for (const mode of ["send", "browse", "dismiss", "typed", "replaced", "switched", "wsl", "detached"]) {
    const h = grokDraft();
    h.core.foreground.name = mode === "wsl" ? "/opt/grok.exe" : "C:\\bin\\grok.exe";
    h.request.windowsGrok = mode !== "wsl" && mode !== "replaced";
    h.tools.identify = () => "grok";
    const keys: string[] = [];
    h.tools.press = (address, pressed) => {
      assert.deepEqual(pressed, ["escape"]);
      if (mode === "detached") return false;
      keys.push(address);
      return true;
    };
    h.tools.selected = () => mode !== "switched";
    h.tools.pause = async () => {
      h.data.text = grokMinimal(mode === "typed" ? "R" : "");
    };
    if (mode === "dismiss") {
      h.request.prompt = parseTerminalOutput(h.data.text, { agentKey: "grok", status: "done" }).meta;
      await h.send({ kind: "key", key: "escape" });
    } else if (mode === "typed" || mode === "switched" || mode === "replaced") {
      await assert.rejects(h.send({ kind: "message", text: "/model" }), /changed|clear the text/);
    } else if (mode === "send") await h.send({ kind: "message", text: "/model" });
    else await h.send({ kind: "grok-command" });
    assert.deepEqual(keys, ["send", "browse", "dismiss", "typed"].includes(mode) ? ["lab/t5"] : [], mode);
    const expected =
      mode === "send"
        ? [
            ["send", "--", "lab/t5", "/model"],
            ["keys", "lab/t5", "enter"],
          ]
        : [];
    if (mode === "detached" || mode === "wsl") expected.push(["keys", "lab/t5", "escape"]);
    assert.deepEqual(h.writes, expected, mode);
  }
});

await test("ordinary Chat sends dismiss the Grok minimal suggestion once and verify the empty editor after repaint", async () => {
  for (const delay of [0, 2]) {
    const h = grokDraft();
    const cached = h.data.text;
    let reads = 0;
    h.tools.screen = () => cached;
    h.tools.pause = async () => {
      if (++reads > delay) h.data.text = grokMinimal("");
    };
    await h.send({ kind: "message", text: "次の質問 🌱" });
    assert.deepEqual(h.writes, [
      ["keys", "lab/t5", "escape"],
      ["send", "--", "lab/t5", "次の質問 🌱"],
    ]);
    assert.equal(reads, delay + 1);
  }
});

await test("Grok keeps both drafts when Escape reveals a typed prefix or the editor does not clear", async () => {
  for (const rest of ["R", "private-draft", "Reply suggested"]) {
    const h = grokDraft();
    h.tools.pause = async () => {
      h.data.text = grokMinimal(rest);
    };
    await assert.rejects(h.send({ kind: "message", text: "follow" }), /clear the text in the Grok terminal/);
    assert.deepEqual(h.writes, [["keys", "lab/t5", "escape"]]);
  }
});

await test("Grok rechecks the editor before browsing commands or opening a known menu over a suggestion", async () => {
  for (const action of [{ kind: "grok-command" }, { kind: "message", text: "/model" }] as const) {
    for (const rest of ["", "R", "/help", "!", "Reply suggested"]) {
      const h = grokDraft();
      const cached = h.data.text;
      h.tools.screen = () => cached;
      let reads = 0;
      h.tools.pause = async () => {
        if (++reads > 1) h.data.text = grokMinimal(rest);
      };
      const send = h.send(action);
      const expected = [["keys", "lab/t5", "escape"]];
      if (rest) await assert.rejects(send, /changed|clear the text in the Grok terminal/, rest);
      else {
        await send;
        if (action.kind === "message") expected.push(["send", "--", "lab/t5", action.text], ["keys", "lab/t5", "enter"]);
      }
      assert.deepEqual(h.writes, expected);
    }
  }
  for (const change of ["turn", "selection", "working", "agent"]) {
    const h = grokDraft();
    h.tools.pause = async () => {
      h.data.text = grokMinimal("");
      if (change === "turn") h.core.turn++;
      if (change === "working") required(h.core.status).state = "working";
      if (change === "selection") h.tools.selected = () => false;
      if (change === "agent") required(h.core.status).app = "codex";
    };
    await assert.rejects(h.send({ kind: "grok-command" }), /changed/);
    assert.deepEqual(h.writes, [["keys", "lab/t5", "escape"]]);
  }
});

await test("Grok rechecks the target and editor around suggestion dismissal", async () => {
  for (const change of ["process", "turn", "menu", "empty", "working", "selection", "cached"]) {
    const h = grokDraft();
    if (change === "cached") {
      const cached = h.data.text;
      h.tools.screen = () => cached;
      h.data.text = grokMinimal("/model");
    }
    h.tools.pause = async () => {
      h.data.text = grokMinimal("");
      if (change === "process") h.core.foreground.pid++;
      if (change === "turn") h.core.turn++;
      if (change === "menu") h.data.text = grokMinimal("/model");
      if (change === "empty") h.data.text = "";
      if (change === "working") required(h.core.status).state = "working";
      if (change === "selection") h.tools.selected = () => false;
    };
    await assert.rejects(h.send({ kind: "message", text: "follow" }), /changed|redrawing/);
    assert.deepEqual(h.writes, change === "cached" ? [] : [["keys", "lab/t5", "escape"]], change);
  }
  for (const action of [
    { kind: "message", text: " /clear" },
    { kind: "message", text: "/clear" },
    { kind: "message", text: "/model change" },
    { kind: "message", text: "/other" },
    { kind: "message", text: "!ls" },
    { kind: "message", text: "queued", queued: true },
  ] as const) {
    const h = grokDraft();
    h.tools.pause = async () => {};
    await assert.rejects(h.send(action), /changed/);
    assert.deepEqual(h.writes, []);
  }
});

await test("Grok minimal mode dismisses a suggestion without accepting an invisible typed prefix", async () => {
  const grid = grokMinimal;
  const h = fixture(grid("Reply suggested"), "done");
  required(h.core.status).app = h.core.foreground.name = h.request.app = "grok";
  const parse = (text: string) => parseTerminalOutput(text, { agentKey: "grok", status: "done" }).meta;
  h.request.prompt = parse(h.data.text);
  assert.equal(h.request.prompt.picker?.cancelLabel, "Dismiss suggestion");
  assert.doesNotMatch(JSON.stringify(h.request.prompt), /Reply suggested/);
  await assert.rejects(h.send({ kind: "message", text: "new message" }), /changed/);
  await h.send({ kind: "key", key: "escape" });
  h.data.text = grid("R");
  await assert.rejects(h.send({ kind: "key", key: "escape" }), /changed/);
  await assert.rejects(h.send({ kind: "message", text: "new message" }), /changed/);
  assert.deepEqual(h.writes, [["keys", "lab/t5", "escape"]]);
  h.data.text = grid("");
  await h.send({ kind: "message", text: "new message" });
  assert.deepEqual(h.writes.at(-1), ["send", "--", "lab/t5", "new message"]);
  assert.equal(parse(grid("").replace("Local QA", "NORMAL · Local QA")).picker?.kind, "terminal-only");
});

await test("Grok and Copilot cancel the running turn using their native Ctrl+C shortcut", async () => {
  for (const name of ["grok", "copilot"]) {
    const h = fixture(name === "grok" ? grokStream() : "working", "working");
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
