import { required } from "./required.ts";
import type { Task, Tick, Target, SyncModule, ConversationModule, Payload } from "./native-types.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { inflateSync } from "node:zlib";
import { loadNativeView, seed } from "./native-view.ts";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.ts";
import { ComposerState } from "../mods/agent-chat/chat/composer-state.ts";

const Chat = await loadNativeView(`
  export class View {}
  export const terminals = () => globalThis.fixture.terminals ?? [], agents = () => [], panes = () => [], spaces = () => [];
  export const focused = () => null, props = () => ({}), layout = () => ({}), run = () => {}, pickFiles = () => null;
  export const hc = args => globalThis.fixture.hc(args), exec = (...args) => globalThis.fixture.exec(...args);
  export const settings = () => ({}), checking = () => false, knownAgents = async () => [];
  export const window = () => ({ active: true, visible: true }), theme = () => ({}), closeOverlay = () => {};
  export const nextCommand = () => new Promise(() => {});
  export let div, svg, image, h_flex, v_flex, TextView, Textarea, Input;
  export const TextareaState = { new: () => ({ set_auto_grow() {}, on() {}, value: () => "", selected_range: () => ({ start: 0, end: 0 }) }) };
  export const InputState = { new: () => ({ on() {}, value: () => "" }) };
  export const ScrollHandle = { new: () => ({ offset: () => ({ y: 0 }), viewport_size: () => ({ height: 400 }), content_size: () => ({ height: 400 }), scroll_to_item() {} }) };
`);
type Host = {
  terminalRows?: (addr: string, from: number, count: number) => unknown;
  hc?: (args: string[]) => unknown;
  [key: string]: unknown;
};
const runtime = Object.assign(globalThis, { fixture: emptyHost() });
function emptyHost(): Host {
  return {};
}

const { ConversationSync, pendingBlockedRequest }: SyncModule = await import(
  new URL("../mods/agent-chat/core/sync.ts", import.meta.url).href
);
const { Conversation, liveLineChanged, mergeSessionMessages, visibleControlsChanged }: ConversationModule = await import(
  new URL("../mods/agent-chat/core/conversation.ts", import.meta.url).href
);

// Speaks the helper's upload protocol and answers each `run` with `respond(payload)`.
function python(respond: (payload: Payload) => unknown) {
  let staged = "";
  return async (_bin: string, args: string[]) => {
    const at = args.indexOf("-c");
    if (required(args[at + 1]).includes("sys.version_info")) return { code: 0, stdout: "3.15\n", stderr: "" };
    const action = args[at + 2];
    if (action === "inspect" || action === "begin") {
      staged = args[at + 5] ? JSON.parse(required(args[at + 5])) : "";
      return args[at + 4] === "complete"
        ? { code: 0, stdout: JSON.stringify({ source: staged, digest: "d", token: "t" }), stderr: "" }
        : { code: 0, stdout: JSON.stringify("t"), stderr: "" };
    }
    if (action === "append" || action === "inspect-upload") {
      const block = args[at + 5];
      if (block) staged += block.startsWith("z") ? inflateSync(Buffer.from(block.slice(1), "base64")).toString("utf8") : JSON.parse(block);
      return action === "inspect-upload"
        ? { code: 0, stdout: JSON.stringify({ source: staged, digest: "d" }), stderr: "" }
        : { code: 0, stdout: "", stderr: "" };
    }
    if (action === "publish" || action === "discard") return { code: 0, stdout: "", stderr: "" };
    if (action === "run") return { code: 0, stdout: JSON.stringify(await respond(JSON.parse(required(args[at + 5])))), stderr: "" };
    return { code: 1, stdout: "", stderr: "unexpected exec" };
  };
}

function harness(
  target: Target,
  {
    visible = () => true,
    readTextFile,
  }: { visible?: () => boolean; readTextFile?: (path: string, options: { on: string }) => unknown } = {},
) {
  const conv = new Conversation(target);
  const changes: string[] = [];
  const sync = new ConversationSync(
    {
      terminalRows: (...args) => runtime.fixture.terminalRows?.(...args) ?? null,
      hc: (args) => runtime.fixture.hc?.(args),
      readTextFile,
    },
    {
      target: (c) => (c.alive ? target : null),
      visible,
      changed: (_c, _cx, kind) => changes.push(kind),
    },
  );
  const tasks: Promise<void>[] = [];
  const cx = { spawn: (fn: Task) => tasks.push(fn(cx)), notify() {}, sleep: async () => {} };
  return { conv, sync, changes, tasks, cx };
}

const reply = (id: string, text: string) => ({ id, role: "assistant", blocks: [{ kind: "markdown", text }] });

await test("identical controls must redraw after a failed verification or a new turn", () => {
  const meta = { picker: { title: "Which branch?" } };
  const blocked = (retryControls: boolean, controlEpoch: string) => ({ status: "blocked", parsed: { meta, retryControls, controlEpoch } });
  assert.ok(visibleControlsChanged(blocked(true, "first"), blocked(false, "first")));
  assert.ok(visibleControlsChanged(blocked(false, "first"), blocked(false, "second")));
  assert.equal(visibleControlsChanged(blocked(false, "second"), blocked(false, "second")), false);
});

await test("only a matching Claude suggestion unlocks the current screen", async () => {
  const target = { address: "node/t61", app: "claude-code", status: "idle", processId: 51, turn: 14 };
  const value = "次の作業を確認して";
  const rule = "─".repeat(114);
  const frame = (input: string) => ({ text: [rule, "❯\u00a0" + input, rule, "  ⏵⏵ auto mode on (shift+tab to cycle)"].join("\n") });
  for (const observed of [value, "another suggestion", null]) {
    const { conv, sync, cx, tasks } = harness(target, { visible: () => false });
    runtime.fixture = {
      exec: async (_bin: string, args: string[]) => ({
        code: 0,
        stdout: args.at(-1)?.includes("sys.version_info") ? "3.13" : JSON.stringify(args.at(-1) === "t61" ? observed : null),
      }),
    };
    sync.applyScreen(conv, target, frame(value), null, cx);
    assert.equal(conv.screen.parsed.meta.picker?.title, "Unsent terminal input");
    await Promise.all(tasks);
    assert.equal(Boolean(conv.screen.parsed.meta.picker), observed !== value);
    sync.applyScreen(conv, target, frame("new draft"), null, cx);
    await Promise.all(tasks);
    assert.equal(conv.screen.parsed.meta.picker?.title, "Unsent terminal input");
  }
});

await test("an interrupted Claude shell command returned to the native editor retires only its own pending echo", () => {
  const target = { address: "t1", app: "claude-code", status: "working", processId: 51, turn: 5 };
  const { conv, sync, cx } = harness(target);
  const text = "!printf QA-紫陽花; sleep 60";
  const sent = { at: Date.now(), occurrence: 1, text, id: "returned" };
  const confirmed = { ...sent, id: "logged", echoedIn: "session" };
  const later = { ...sent, id: "next", text: "!printf QA-紫陽花; sleep 61" };
  conv.receipts = [confirmed, sent, later];
  const frame = (input: string, footer = "! for shell mode") => ({
    text: ["Previous answer", "──────────────────", input, "──────────────────", "  " + footer].join("\n"),
  });
  const restored = frame("!\u00a0printf QA-紫\n  陽花; sleep\n  60");
  target.status = "idle";
  sync.applyScreen(conv, target, restored, restored, cx);
  assert.deepEqual(conv.receipts, [confirmed, sent, later]);
  target.status = "working";
  sync.applyScreen(conv, target, frame("❯", "esc to interrupt"), null, cx);
  target.status = "idle";
  sync.applyScreen(conv, target, restored, restored, cx);
  assert.deepEqual(conv.receipts, [confirmed, later]);
  assert.equal(conv.screen.parsed.meta.rawClean, "Previous answer");
  assert.ok(!conv.entry.messages.some((row) => row.id === sent.id));
  assert.ok(conv.entry.messages.some((row) => row.id === later.id));
  sync.applyScreen(conv, target, frame("!"), null, cx);
  assert.deepEqual(conv.receipts, [confirmed, later]);
});

await test("a verified auth or permission report needs no text field and never reuses a previous request", async () => {
  const target = { address: "t1", app: "pi", status: "blocked", statusKind: "auth", processId: 42, turn: 0 };
  const { conv, sync, tasks, cx } = harness(target);
  const payloads: Payload[] = [];
  runtime.fixture = {
    exec: python((payload) => {
      payloads.push(payload);
      return { ok: false, noSession: true };
    }),
  };
  const auth = { text: "Sign in using this private test string" };
  sync.applyScreen(conv, target, auth, auth, cx);
  assert.equal(pendingBlockedRequest(target, conv.entry), false);
  assert.deepEqual(conv.entry.messages, []);
  await tasks[0];
  assert.doesNotMatch(JSON.stringify(payloads), /private test string/);
  target.statusKind = "permission";
  assert.equal(pendingBlockedRequest(target, conv.entry), true);
  sync.applyScreen(conv, target, { text: "" }, { text: "" }, cx);
  assert.equal(pendingBlockedRequest(target, conv.entry), false);
  target.statusKind = "question";
  sync.applyScreen(conv, target, { text: "" }, { text: "" }, cx);
  assert.equal(pendingBlockedRequest(target, conv.entry), true);
  await Promise.all(tasks);
});

await test("an idle terminal's startup notices disappear as soon as the first lookup finds no conversation", async () => {
  const target = { address: "t1", app: "pi", status: "idle", processId: 42, turn: 0 };
  const { conv, sync, changes, tasks, cx } = harness(target);
  runtime.fixture = { exec: python(() => ({ ok: false, noSession: true })) };
  sync.applyScreen(conv, target, { text: "Press ctrl+o to show full startup help and loaded resources." }, null, cx);
  assert.ok(conv.entry.messages.length);
  await tasks[0];
  assert.deepEqual(conv.entry.messages, []);
  assert.deepEqual(changes, ["screen", "session"]);
  await sync.fetchAndApply(conv, cx, false);
  assert.deepEqual(changes, ["screen", "session"]);
});

await test("an empty Pi startup on a reused terminal cannot inherit its turn count or a sibling's only log", async () => {
  const rule = "─".repeat(51);
  const trust =
    " This project is not trusted. Project .pi resources and packages are ignored. Use /trust to save a trust decision, then restart pi.";
  const sources = [
    [],
    [" fd not found. Downloading...", " Warning: Failed to download fd: test error", "", trust],
    [
      " This project is not trusted. Project .pi resources",
      " and packages are ignored. Use /trust to save a",
      " trust decision, then restart pi.",
    ],
  ];
  const footer = ["", rule, "", rule, "C:\\Projects\\demo (main)", "0.0%/66k (auto)      demo"];
  const old = { ok: true, sessionId: "sibling", rev: "r", messages: [reply("answer", "Other session")] };
  const target = { address: "t2", app: "pi", status: "idle", processId: 43, turn: 9, foregroundArgv: ["pi", "--session-dir", "logs"] };
  for (const lines of sources) {
    let reads = 0;
    const { conv, sync, cx } = harness(target, { visible: () => false });
    runtime.fixture = {
      exec: python(() => {
        reads++;
        return old;
      }),
    };
    const screen = { text: ["", ...lines, ...footer].join("\n") };
    sync.applyScreen(conv, target, screen, null, cx);
    await sync.fetchAndApply(conv, cx, false);
    assert.deepEqual(conv.entry.messages, []);
    assert.equal(conv.entry.pendingHistory, false);
    assert.equal(reads, 0);
    const arrived = [...lines, "", " A question", "", "", " Actual reply", ...footer].join("\n");
    sync.applyScreen(conv, target, { text: arrived }, null, cx);
    runtime.fixture = { exec: python(() => ({ ...old, sessionId: "current", messages: [reply("new", "Actual reply")] })) };
    await sync.fetchAndApply(conv, cx, false);
    assert.equal(conv.entry.sessionId, "current");
  }
  for (const selector of [["--session", "original"], ["-c"], ["--resume"]]) {
    const resumed = { ...target, foregroundArgv: ["pi", ...selector] };
    const { conv, sync, cx } = harness(resumed, { visible: () => false });
    runtime.fixture = { exec: python(() => old) };
    sync.applyScreen(conv, resumed, { text: [trust, ...footer].join("\n") }, null, cx);
    await sync.fetchAndApply(conv, cx, false);
    assert.equal(conv.entry.sessionId, "sibling");
  }
  const { conv, sync, cx } = harness(target, { visible: () => false });
  runtime.fixture = { exec: python(() => old) };
  const editor = [trust, ...footer].join("\n").replace(rule + "\n\n", rule + "\nx\n");
  sync.applyScreen(conv, target, { text: editor }, null, cx);
  await sync.fetchAndApply(conv, cx, false);
  assert.equal(conv.screen.parsed.meta.picker?.title, "Unsent terminal input");
  assert.deepEqual(conv.entry.messages, []);
  assert.equal(conv.entry.pendingHistory, false);
});

await test("a continued Pi session whose argv has already collapsed to pi uses only visible conversation evidence", async () => {
  const rule = "─".repeat(78);
  const target = { address: "node/t6", app: "pi", status: "idle", processId: 44, turn: 0, foregroundArgv: ["pi"] };
  const { conv, sync, cx } = harness(target, { visible: () => false });
  const prompt = "Check the first launch reuse";
  const answer = "Ready for the next check.";
  const body = [
    " ▀▀█  v1.10.0",
    " █▀ █ escape interrupt · ctrl+c/ctrl+d clear/exit · / commands",
    " Press ctrl+o to show full startup help and loaded resources.",
    "",
    " Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.",
    "",
    "[Context]",
    "  ~/.pi/agent/AGENTS.md, AGENTS.md",
    "",
    "[Extensions]",
    "  check.ts",
    "",
    " " + prompt,
    "",
    " " + answer,
    "",
    rule,
    "",
    rule,
    "/project",
    "1.2%/131k (auto)       test-image-model",
  ];
  const requests: Payload[] = [];
  runtime.fixture = {
    exec: python((payload) => {
      requests.push(payload);
      return { ok: true, sessionId: "continued", rev: "r", messages: [{ id: "u", role: "user", text: prompt }, reply("a", answer)] };
    }),
  };
  sync.applyScreen(conv, target, { text: body.join("\n") }, null, cx);
  await sync.fetchAndApply(conv, cx, false);
  const request = required(requests.at(-1));
  assert.equal(request.piResumed, true);
  assert.deepEqual(Reflect.get(request, "piRecent"), ["checkthefirstlaunchreuse", "readyforthenextcheck"]);
  assert.equal(conv.entry.sessionId, "continued");
  for (const agent of [
    { ...target, status: "working" },
    { ...target, foregroundArgv: ["pi", "--no-session"] },
  ]) {
    const live = harness(agent, { visible: () => false });
    live.sync.applyScreen(live.conv, agent, { text: body.join("\n") }, null, live.cx);
    assert.ok(!live.conv.screen.parsed.meta.piResumed);
  }
});

await test("Pi's startup help and loaded resources are not an old conversation on the same terminal", async () => {
  const rule = "─".repeat(93);
  const footer = ["", rule, "", rule, "/repo", "0.0%/131k (auto)       test-image-model"];
  const banner = [
    " ▀▀█  v1.10.0",
    " █▀ █ escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more",
    " Press ctrl+o to show full startup help and loaded resources.",
    "",
    " Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.",
    "",
    "",
    "[Context]",
    "  ~/.pi/agent/AGENTS.md, AGENTS.md",
    "",
    "[Skills]",
    "  check, first, another, a-long-resource-that-wraps",
    "at-the-edge",
    "",
    "[Prompts]",
    "  /test",
    "",
    "[Extensions]",
    "  check.ts",
    "",
  ];
  const update = [
    rule,
    " Package Updates Available",
    " Package updates are available. Run pi update --extensions",
    " Packages:",
    " - pi-check",
    rule,
    "",
    " Model: test-image-model",
  ];
  for (const lines of [banner, [...banner, ...update], [" Pi v1.5.2", ...banner.slice(1)]]) {
    const target = { address: "node/t3", app: "pi", status: "idle", processId: 43, turn: 131, foregroundArgv: ["pi"] };
    const { conv, sync, cx } = harness(target, { visible: () => false });
    conv.session = { id: "previous", messages: [reply("prev", "Old reply")], raw: {}, processId: 43 };
    const screen = (extra: string[]) => ({ text: ["", ...lines, "", ...extra, ...footer].join("\n") });
    sync.applyScreen(conv, target, screen([]), null, cx);
    assert.equal(conv.screen.parsed.meta.piStartup, true);
    assert.equal(conv.session, null);
    assert.deepEqual(conv.entry.messages, []);
    await sync.fetchAndApply(conv, cx, false);
    assert.equal(conv.entry.pendingHistory, false);
    assert.equal(conv.sessionError, null);
    for (const extra of [[" Hello"], [" Resumed session"], [" Question", "", " First answer"]]) {
      const parsed = parseTerminalOutput(screen(extra).text, { agentKey: "pi", status: "idle" });
      assert.ok(!parsed.meta.piStartup);
    }
    const current = { ...target, turn: 132, status: "done" };
    runtime.fixture = { exec: python(() => ({ ok: true, sessionId: "new", rev: "r", messages: [reply("new", "Actual reply")] })) };
    sync.applyScreen(conv, current, screen([" Question", "", " Actual reply"]), null, cx);
    await sync.fetchAndApply(conv, cx, false);
    assert.equal(conv.entry.sessionId, "new");
  }
});

await test("a clipped Pi welcome on a reused terminal needs neither the version nor the first resource heading", async () => {
  const target = { address: "node/t3", app: "pi", status: "idle", processId: 44, turn: 1, foregroundArgv: ["pi"] };
  const resources = [
    "[Context]",
    "  ~/.pi/agent/AGENTS.md",
    "",
    "[Skills]",
    "  check",
    "",
    "[Prompts]",
    "  /test",
    "",
    "[Extensions]",
    "  check.ts",
  ];
  const tip = [" Pi can explain its own features and look up its docs. Ask it", " how to use or extend Pi."];
  const divider = "─".repeat(114);
  const updates = [
    divider,
    " Update Available",
    " New version 1.11.0 is available. Run pi update",
    " Changelog: https://pi.dev/changelog",
    divider,
    "",
    divider,
    " Package Updates Available",
    " Package updates are available. Run pi update --extensions",
    " Packages:",
    " - pi-check",
    divider,
  ];
  const cases: [number, string[]][] = [
    [
      114,
      [
        "tdd, typescript-best-practices, verification,",
        "web-design-guidelines, why, workflow, yomiyasu",
        "",
        ...resources.slice(6),
        "",
        ...updates,
      ],
    ],
    [114, [...resources, "", ...updates]],
    [72, [" Press ctrl+o to show full startup help and loaded resources.", "", ...tip, "", "", ...resources]],
    [65, [...tip, "", "", ...resources]],
    [62, [...tip.slice(1), "", "", ...resources]],
    [37, resources.slice(4)],
    [29, resources.slice(7)],
    [26, resources.slice(7)],
  ];
  for (const [columns, body] of cases) {
    const { conv, sync, cx } = harness({ ...target, cols: columns }, { visible: () => false });
    const rule = "─".repeat(columns);
    const frame = (lines: string[]) => [...lines, "", "", rule, "", rule, "/project", "0.0%/131k (auto)     demo"].join("\n");
    assert.deepEqual(parseTerminalOutput(frame(body), { agentKey: "pi", status: "idle", columns }).messages, []);
    runtime.fixture = { exec: python(() => assert.fail("fresh Pi must not try to attach a log")) };
    sync.applyScreen(conv, { ...target, cols: columns }, { text: frame(body) }, null, cx);
    assert.equal(conv.screen.parsed.meta.piStartup, true, String(columns));
    await sync.fetchAndApply(conv, cx, false);
    assert.equal(conv.entry.pendingHistory, false);
    assert.deepEqual(conv.entry.messages, []);
    for (const extra of [[" A question"], [" Resumed session"], [" Actual response"]]) {
      const parsed = parseTerminalOutput(frame([...body, "", ...extra]), { agentKey: "pi", status: "idle", columns });
      assert.ok(!parsed.meta.piStartup);
    }
    for (const lines of [
      ["  check"],
      ["A real reply", "", ...resources],
      [" A question", "", ...resources],
      ["  partial reply", "", "  another reply", "", ...resources],
    ]) {
      assert.ok(!parseTerminalOutput(frame(lines), { agentKey: "pi", status: "idle", columns }).meta.piStartup);
    }
  }
});

await test("Pi compares whole recent rows even when only the 81st character distinguishes two sessions", async () => {
  const target = { address: "t1", app: "pi", status: "idle", processId: 42, cwd: "/repo" };
  const { conv, sync, tasks, cx } = harness(target);
  const prefix = "abcd".repeat(20);
  const screen = { text: prefix + "別\n\nDemo reply: " + prefix + "末\n" };
  const requests: object[] = [];
  runtime.fixture = {
    exec: python((payload) => {
      requests.push(payload);
      return { ok: false, noSession: true };
    }),
  };
  sync.applyScreen(conv, target, screen, screen, cx);
  await tasks[0];
  const request = required(requests[0]);
  assert.deepEqual(Reflect.get(request, "piScreen"), [("demoreply" + prefix).slice(0, 80), prefix]);
  assert.deepEqual(Reflect.get(request, "piRecent"), [prefix + "別", "demoreply" + prefix + "末"]);
});

await test("Pi's wrapped /session report identifies the open log without matching an ID in another log", async () => {
  const target = { address: "t1", app: "pi", status: "idle", turn: 0, processId: 42, cwd: "/repo" };
  const { conv, sync, tasks, cx } = harness(target);
  const id = "01a27c86-1617-735a-8350-387e8852e48d";
  const rule = "─".repeat(33);
  const screen = (tail: string) =>
    [
      " Earlier prompt",
      " Earlier answer",
      "",
      " Session Info",
      "",
      " Name: 枝",
      " File: /tmp/archive/",
      " active.jsonl",
      " ID:",
      " " + id.slice(0, 31),
      " " + id.slice(31),
      "",
      " Messages",
      " Total: 7",
      " User: 3",
      " Assistant: 3",
      " Tools: 0 calls, 0 results",
      "",
      " Tokens",
      " Input: 0",
      " Output: 0",
      " Total: 0",
      "",
      " Cache Warming",
      " Mode: idle",
      " Status: Inactive (waiting for",
      " first request)",
      "",
      tail,
      rule,
      "",
      rule,
      "/repo (main)",
      "3.7%/16k (auto)           demo-qa",
    ].join("\n");
  const requests: Payload[] = [];
  runtime.fixture = {
    exec: python((request) => {
      requests.push(request);
      return { ok: false, noSession: true, ambiguous: true };
    }),
  };
  sync.applyScreen(conv, target, { text: screen("") }, null, cx);
  await tasks[0];
  const req = required(requests[0]);
  assert.deepEqual(req.piInfo, { id, total: 7, users: 3, assistants: 3 });
  assert.deepEqual(Reflect.get(req, "piRecent"), ["earlierprompt", "earlieranswer"]);
  assert.equal(conv.lookup?.ambiguous, true);
  const parse = (value: string) => parseTerminalOutput(value, { status: "idle", agentKey: "pi" }).meta;
  assert.equal(parse(screen(" Cost\n Total: $0.012\n")).piInfo?.id, id);
  assert.equal(parse(screen(" A later question\n\n A new answer")).piInfo, undefined);
  assert.equal(parse(screen("").replace("Total: 7", "Total: 0").replaceAll(": 3", ": 0")).fresh, true);
});

await test("the transcript lane long-polls with the signature of its last read and keeps the view on an idle result", async () => {
  const target = { address: "t1", app: "claude", status: "idle", processId: 42, cwd: "/repo" };
  let visible = true;
  const { conv, sync, changes, tasks, cx } = harness(target, { visible: () => visible });
  const payloads: Payload[] = [];
  const fixture: Host = {
    exec: python((payload) => {
      payloads.push(payload);
      if (payloads.length === 1)
        return { ok: true, sessionId: "s", sessionPath: "/s.jsonl", sessionDir: "/", rev: "r1", messages: [reply("a", "Hi")] };
      if (payloads.length === 2)
        return { ok: true, unchanged: true, sessionId: "s", rev: "r1", watchSig: "sig-1", watchPaths: ["/s.jsonl", "/"] };
      visible = false;
      return { ok: true, idle: true, watchSig: "sig-1", watchPaths: ["/s.jsonl", "/"] };
    }),
  };
  Object.assign(globalThis, { fixture });
  sync.requestRead(conv, cx);
  await tasks[0];
  assert.equal(required(payloads[0]).watch, undefined);
  assert.deepEqual(required(payloads[1]).watch, { paths: ["/s.jsonl", "/"], sig: null, timeoutMs: 0 });
  assert.deepEqual(required(payloads[2]).watch, { paths: ["/s.jsonl", "/"], sig: "sig-1", timeoutMs: 20000 });
  assert.equal(required(payloads[2]).prevRev, "r1");
  assert.equal(required(payloads[2]).allowDelta, true);
  assert.deepEqual(changes, ["session"]);
  assert.deepEqual(
    conv.entry.messages.map((m) => m.id),
    ["a"],
  );
  assert.equal(conv.lane.running, false);
});

await test("Pi keeps its goal and subagent watches across quiet reads until the session changes", async () => {
  const target = { address: "t1", app: "pi", status: "idle", processId: 42, cwd: "/repo" };
  const { conv, sync, cx } = harness(target);
  const paths = ["/sessions/a.jsonl", "/sessions", "/goals/one.json", "/runs/status.json"];
  const watches: Payload["watch"][] = [];
  runtime.fixture = {
    exec: python(({ watch }) => {
      watches.push(watch);
      if (watches.length === 1)
        return { ok: true, sessionId: "a", sessionPath: paths[0], sessionDir: paths[1], rev: "r1", messages: [reply("a", "Hi")] };
      if (watches.length === 2) return { ok: true, unchanged: true, sessionId: "a", rev: "r1", watchSig: null, watchPaths: paths };
      if (watches.length === 3) return { ok: true, unchanged: true, sessionId: "a", rev: "r1", watchSig: "sig", watchPaths: paths };
      if (watches.length === 4) return { ok: true, idle: true, watchSig: "sig", watchPaths: paths };
      return { ok: true, sessionId: "b", sessionPath: "/sessions/b.jsonl", sessionDir: "/sessions", rev: "r2", messages: [] };
    }),
  };
  for (const watch of [false, false, false, true, true]) await sync.fetchAndApply(conv, cx, watch);
  assert.deepEqual(watches[2], { paths, sig: null, timeoutMs: 0 });
  assert.deepEqual(watches[3], { paths, sig: "sig", timeoutMs: 20000 });
  assert.deepEqual(watches[4], watches[3]);
  assert.deepEqual(conv.watch, { paths: ["/sessions/b.jsonl", "/sessions"], sig: null });
});

await test("a watch that returns after a newer immediate read cannot replace it", async () => {
  const target = { address: "t1", app: "claude", status: "working", processId: 42 };
  const { conv, sync, tasks, cx } = harness(target);
  conv.session = { id: "s", path: "/s.jsonl", dir: "/", rev: "r1", messages: [reply("a", "old")], raw: {}, processId: 42 };
  conv.watch = { paths: ["/s.jsonl", "/"], sig: "sig-1" };
  const watch = Promise.withResolvers();
  const fixture: Host = {
    exec: python((payload) =>
      payload.watch?.timeoutMs
        ? watch.promise
        : { ok: true, sessionId: "s", sessionPath: "/s.jsonl", rev: "r2", messages: [reply("a", "new")] },
    ),
  };
  Object.assign(globalThis, { fixture });
  conv.lane.started = true;
  conv.lane.running = true;
  conv.lane.watching = true;
  const waiting = sync.fetchAndApply(conv, cx, true);
  sync.readOnce(conv, cx);
  await tasks.shift();
  assert.equal(required(required(conv.entry.messages[0]).blocks[0]).text, "new");
  watch.resolve({ ok: true, sessionId: "s", rev: "r1", messages: [reply("a", "old")] });
  assert.equal(await waiting, "again");
  assert.equal(required(required(conv.entry.messages[0]).blocks[0]).text, "new");
});

await test("only a lookup started with the resumed screen can reenable a cached draft", async () => {
  const target = { address: "t1", app: "opencode", status: "idle", processId: 42 };
  const { conv, sync, cx } = harness(target);
  conv.session = { id: "a", rev: "r", messages: [], raw: {}, processId: 42 };
  conv.lane.started = conv.lane.running = true;
  const old = Promise.withResolvers();
  const fixture: Host = {
    exec: python((payload) =>
      payload.fingerprint?.includes("Next chat has its own content")
        ? { ok: true, sessionId: "b", rev: "r2", messages: [reply("b", "Next chat")] }
        : old.promise,
    ),
  };
  Object.assign(globalThis, { fixture });
  const previous = sync.fetchAndApply(conv, cx, false);
  conv.checkResumedScreen(null);
  sync.applyScreen(conv, target, { text: "Next chat has its own content" }, null, cx);
  assert.ok(conv.sessionCheck?.screenRead);
  assert.ok(conv.lane.again);
  old.resolve({ ok: true, sessionId: "a", unchanged: true });
  assert.equal(await previous, "again");
  assert.ok(conv.sessionCheck);
  assert.equal(await sync.fetchAndApply(conv, cx, false), "ok");
  assert.equal(conv.sessionCheck, null);
  assert.equal(conv.session?.id, "b");
  assert.equal(conv.epoch, 1);
  conv.checkResumedScreen("Next chat has its own content");
  assert.equal(conv.sessionCheck, null);
});

await test("a failed read on resume keeps the previous draft unavailable and retries without a write", async () => {
  const target = { address: "t1", app: "opencode", status: "idle", processId: 42 };
  let reads = 0;
  const { conv, sync, tasks, cx } = harness(target, { visible: () => reads < 2 });
  conv.session = { id: "old", rev: "r1", messages: [reply("a", "Earlier")], raw: {}, processId: 42 };
  conv.lastResolvedSession = "old";
  conv.watch = { paths: ["opencode.db"], sig: ["unchanged"] };
  conv.lane.started = conv.lane.running = true;
  conv.checkResumedScreen(null);
  sync.applyScreen(conv, target, { error: "hc offline" }, null, cx);
  assert.equal(conv.sessionCheck?.screenRead, false);
  assert.equal(conv.entry.error, "hc offline");
  assert.deepEqual(conv.entry.messages, []);
  assert.equal(conv.lane.again, false);
  sync.applyScreen(conv, target, { text: "Another question" }, null, cx);
  assert.equal(conv.sessionCheck?.screenRead, true);
  const requests: Payload[] = [];
  runtime.fixture = {
    exec: python((payload) => {
      requests.push(payload);
      if (++reads === 1) return { ok: false, error: "database unavailable" };
      return { ok: true, sessionId: "other", sessionPath: "opencode.db", rev: "r2", messages: [reply("b", "New reply")] };
    }),
  };
  const retries: unknown[] = [];
  const retry = {
    ...cx,
    spawn: (f: Task) => tasks.push(f(retry)),
    sleep: async () => {
      retries.push([conv.sessionCheck?.screenRead, conv.entry.sessionError, conv.entry.messages]);
    },
  };
  sync.runLane(conv, retry);
  await tasks[0];
  assert.deepEqual(retries, [[true, "database unavailable", []]]);
  assert.equal(reads, 2);
  for (const request of requests) assert.equal(request.watch?.timeoutMs, 0);
  assert.equal(conv.sessionCheck, null);
  assert.equal(conv.session?.id, "other");
  assert.equal(conv.sessionError, null);
});

await test("a missed log between two different sessions still retires the earlier owner", () => {
  const target = { address: "t1", app: "pi", status: "idle", processId: 42 };
  const { conv, sync, cx } = harness(target);
  conv.lastResolvedSession = "old";
  conv.receipts = [{ id: "stale" }];
  sync.applySession(conv, target, {}, { ok: true, sessionId: "new", messages: [] }, cx);
  assert.equal(conv.epoch, 1);
  assert.deepEqual(conv.receipts, []);
  assert.equal(conv.lastResolvedSession, "new");
});

await test("a transcript without a watchable file is re-read on a period instead of continuously", async () => {
  let visible = true;
  const target = { address: "t1", app: "opencode", status: "idle", processId: 42 };
  const { conv, sync, tasks } = harness(target, { visible: () => visible });
  const sleeps: number[] = [],
    payloads: Payload[] = [];
  const cx = {
    spawn: (fn: Task) => tasks.push(fn(cx)),
    notify() {},
    sleep: async (ms: number) => {
      sleeps.push(ms);
      if (sleeps.length === 2) visible = false;
    },
  };
  const fixture: Host = {
    exec: python((payload) => {
      payloads.push(payload);
      return { ok: true, sessionId: "s", rev: "r" + payloads.length, messages: [] };
    }),
  };
  Object.assign(globalThis, { fixture });
  sync.requestRead(conv, cx);
  await tasks[0];
  assert.deepEqual(sleeps, [1500, 1500]);
  assert.equal(payloads.length, 2);
});

await test("a delta read keeps the identity of unchanged rows", () => {
  const m0 = { id: "u-0", role: "user", text: "First" },
    m1 = reply("a-1", "Reply"),
    m2 = reply("a-2", "Partial");
  const updated = reply("a-2", "Partial and more");
  const merged = mergeSessionMessages(
    { id: "s", rev: "r1", messages: [m0, m1, m2] },
    { sessionId: "s", delta: true, dropHead: 0, keepCount: 2, messages: [updated] },
    "r1",
  );
  assert.strictEqual(required(merged)[0], m0);
  assert.strictEqual(required(merged)[1], m1);
  assert.strictEqual(required(merged)[2], updated);
  // Rows read against another revision are not merged into a partial transcript.
  assert.equal(
    mergeSessionMessages(
      { id: "s", rev: "r0", messages: [m0] },
      { sessionId: "s", delta: true, dropHead: 0, keepCount: 1, messages: [updated] },
      "r1",
    ),
    null,
  );
});

await test("a delta of the running turn carries only its new blocks", () => {
  const first = { kind: "markdown", text: "Plan" },
    tool = { kind: "activities", items: [{ kind: "tool", title: "Read" }] };
  const m0 = { id: "u-0", role: "user", text: "Go" };
  const turn = { id: "a-1", role: "assistant", duration: null, blocks: [first, tool] };
  const previous = { id: "s", rev: "r1", messages: [m0, turn] };
  const grown = { kind: "markdown", text: "Done" };
  const merged = mergeSessionMessages(
    previous,
    {
      sessionId: "s",
      delta: true,
      dropHead: 0,
      keepCount: 1,
      keepBlocks: 2,
      messages: [{ id: "a-1", role: "assistant", duration: 3, blocks: [grown] }],
    },
    "r1",
  );
  assert.strictEqual(required(merged)[0], m0);
  assert.deepEqual(required(merged)[1], { id: "a-1", role: "assistant", duration: 3, blocks: [first, tool, grown] });
  assert.strictEqual(required(required(merged)[1]).blocks[1], tool);
  for (const bad of [{ keepBlocks: 3 }, { keepBlocks: 0 }, { keepBlocks: 1, id: "a-2" }]) {
    assert.equal(
      mergeSessionMessages(
        previous,
        {
          sessionId: "s",
          delta: true,
          dropHead: 0,
          keepCount: 1,
          keepBlocks: bad.keepBlocks,
          messages: [{ id: bad.id ?? "a-1", role: "assistant", blocks: [] }],
        },
        "r1",
      ),
      null,
    );
  }
});

await test("Pi without a session reads the screen without starting a history lookup", async () => {
  const target = {
    address: "t7",
    app: "pi",
    status: "idle",
    processId: 42,
    foregroundArgv: ["pi", "--no-session", "--session-dir", "tmp"],
  };
  const { conv, sync, cx } = harness(target);
  let reads = 0;
  runtime.fixture = {
    exec: python(() => {
      reads++;
      return { ok: false, noSession: true };
    }),
  };
  assert.equal(await sync.fetchAndApply(conv, cx, false), "ok");
  assert.equal(conv.lookup?.noSession, true);
  assert.equal(conv.entry.source, "terminal");
  assert.equal(reads, 0);
  target.foregroundArgv = ["pi", "--", "--no-session"];
  assert.equal(await sync.fetchAndApply(conv, cx, false), "ok");
  assert.equal(reads, 1);
});

await test("a streaming Pi keeps its confirmed transcript while its log does not name the session yet", async () => {
  const target = { address: "t1", app: "pi", status: "working", processId: 77 };
  const { conv, sync, changes, cx } = harness(target);
  const saved = [{ id: "u-1", role: "user", text: "Persisted prompt" }, reply("a-1", "Persisted reply")];
  conv.session = { id: "pi-1", path: "/tmp/pi-1.jsonl", dir: "/tmp", rev: "r", messages: saved, raw: {}, processId: 77 };
  conv.screen = { rawText: "thinking", parsed: parseTerminalOutput("thinking", { agentKey: "pi", status: "working" }) };
  const payloads: Payload[] = [];
  const fixture: Host = {
    exec: python((payload) => {
      payloads.push(payload);
      return { ok: false, noSession: true };
    }),
  };
  Object.assign(globalThis, { fixture });
  assert.equal(await sync.fetchAndApply(conv, cx, false), "ok");
  assert.equal(required(payloads[0]).keepPrevOnStreaming, true);
  assert.equal(conv.session.id, "pi-1");
  assert.deepEqual(changes, []);
  target.status = "idle";
  const working = " New prompt\n\n── ⠹ Working ───────────\n\n────────────────────────\n/repo (main)\n3.3%/16k (auto)      demo";
  const parsed = parseTerminalOutput(working, { agentKey: "pi", status: "idle" });
  assert.equal(parsed.meta.activity, "Working");
  assert.equal(parsed.meta.rawClean.trim(), "New prompt");
  conv.screen = { rawText: working, parsed };
  await sync.fetchAndApply(conv, cx, false);
  assert.equal(required(payloads[1]).keepPrevOnStreaming, true);
  assert.equal(conv.session.id, "pi-1");
  conv.screen = { rawText: "", parsed: parseTerminalOutput("", { agentKey: "pi", status: "idle" }) };
  await sync.fetchAndApply(conv, cx, false);
  assert.equal(conv.session, null);
  assert.equal(conv.entry.source, "terminal");
});

await test("the attached view is the screen: it applies synchronously and only a changed view is parsed again", () => {
  const target = { address: "t1", app: "claude", status: "idle", processId: 42, rows: 2 };
  const { conv, sync, changes, cx } = harness(target, { visible: () => false });
  conv.session = { id: "s", messages: [], raw: {}, processId: 42 };
  let rows: [string, boolean][] = [
    ["Ready", false],
    ["", false],
  ];
  const reads: string[][] = [];
  const fixture: Host = {
    terminalRows: (_addr, from, count) => ({
      total: rows.length,
      rows: rows.slice(from, from + count).map(([text, wrapped]) => ({ cells: [...text].map((text) => ({ text })), wrapped })),
    }),
    hc: async (args: string[]) => {
      reads.push(args);
      return { code: 0, stdout: JSON.stringify({ text: "Ready" }) };
    },
    exec: python(() => ({ ok: true, unchanged: true, sessionId: "s" })),
  };
  Object.assign(globalThis, { fixture });
  sync.pollScreen(conv, target, cx);
  assert.equal(conv.screen.rawText, "Ready");
  const parsed = conv.screen.parsed;
  sync.pollScreen(conv, target, cx);
  assert.strictEqual(conv.screen.parsed, parsed);
  // A row wrapped by a narrower view is one logical line of the core grid.
  rows = [
    ["> long inp", true],
    ["ut", false],
  ];
  sync.pollScreen(conv, target, cx);
  assert.equal(conv.screen.rawText, "> long input");
  assert.ok(changes.includes("screen"));
  assert.ok(
    reads.every((args) => args[3] === "0"),
    "hc read only revalidates the screen",
  );
});

await test("Pi without a log cannot attribute the previous screen to a repeated prompt sent after reopening chat", () => {
  const target = { address: "lab/t9", app: "pi", status: "done", processId: 42, turn: 4, foregroundArgv: ["pi", "--no-session"] };
  const { conv, sync, cx } = harness(target);
  conv.lane.started = conv.lane.running = true;
  conv.lookup = { noSession: true };
  const frame = (body: string) =>
    [body, "", "", "────────────────────────", "", "────────────────────────", "/tmp/qa", "0.8%/16k (auto)      demo"].join("\n");
  const history = " Older question\n\n\n Older answer\n\n\n continue\n\n\n Old reply";
  sync.applyScreen(conv, target, { text: frame(history) }, null, cx);
  assert.equal(conv.entry.messages.length, 0);
  conv.receipts = [{ id: "sent", at: Date.now(), text: "continue", occurrence: 1 }];
  target.status = "working";
  sync.applyScreen(conv, target, { text: frame(history) }, null, cx);
  assert.deepEqual(
    conv.entry.messages.map((row) => row.id),
    ["sent"],
  );
  for (const before of [history, history.slice(history.indexOf(" continue")), ""]) {
    const text = frame(before + "\n\n\n continue\n\n\n New reply");
    sync.applyScreen(conv, target, { text }, null, cx);
    const messages = conv.screen.parsed.messages;
    assert.deepEqual(
      messages.map((row) => (row.role === "user" ? row.text : row.markdown)),
      ["continue", "New reply"],
    );
    assert.equal(conv.entry.messages.length, 2);
  }
  const hint = "↓ Jump to latest message · Ctrl+End";
  const scrolled = [
    " Very old reply",
    " ".repeat(Math.floor((86 - hint.length) / 2)) + hint,
    "",
    "─".repeat(86),
    "",
    "─".repeat(86),
    "/tmp/qa",
    "0.8%/16k (auto)      demo",
  ].join("\n");
  sync.applyScreen(conv, target, { text: scrolled }, null, cx);
  assert.ok(conv.screen.parsed.meta.piScrolled);
  assert.equal(conv.entry.messages.length, 2);
  assert.doesNotMatch(JSON.stringify(conv.entry.messages), /Very old/);
  sync.applyScreen(conv, target, { text: frame(" Previously hidden reply\n\n\n continue\n\n\n New reply") }, null, cx);
  assert.equal(conv.entry.messages.length, 2);
  assert.doesNotMatch(JSON.stringify(conv.entry.messages), /Previously hidden/);
});

await test("Grok's one-turn grid retires a repeated send even before its log is identified", () => {
  const target = { address: "lab/t9", app: "grok", status: "done", processId: 42, turn: 1, foregroundArgv: ["grok"] };
  const view = new Chat();
  const conv = seed(view, target);
  conv.lookup = { noSession: true };
  conv.lane.started = conv.lane.running = true;
  Object.assign(view, { liveTargetOf: () => target, conversationChanged() {} });
  const text = [
    " /project     136 / 200k │ [Dashboard]",
    "",
    "     ❯ はい       5:22 PM",
    "",
    "     了解      5:22 PM",
    "",
    "     Worked for 0.5s",
    "",
    "  ╭──────────────╮",
    "  │ ❯           │",
    "  ╰── qa · auto-review ─╯",
    " Shift+Tab:mode  │  Ctrl+x:shortcuts",
  ].join("\n");
  const show = () => view.sync.applyScreen(conv, target, { text }, null, {});
  show();
  const receipt = view.promptReceipt(target.address, "はい");
  view.recordSentPrompt(target.address, "はい", {}, receipt);
  assert.equal(conv.entry.messages.length, 3);
  target.turn++;
  show();
  assert.equal(conv.entry.messages.length, 2);
});

await test("Pi keeps the visible authors and retires repeat sends when the grid scrolls off the oldest turn", () => {
  for (const repeat of [false, true]) {
    const target = { address: "lab/t9", app: "pi", status: "done", processId: 42, turn: 0, foregroundArgv: ["pi", "--no-session"] };
    const view = new Chat();
    const conv = seed(view, target);
    conv.lookup = { noSession: true };
    conv.lane.started = conv.lane.running = true;
    Object.assign(view, { liveTargetOf: () => target, conversationChanged() {} });
    const history: string[] = [];
    const show = () => {
      const text = [
        ...history.slice(-15),
        "────────────────────────",
        "",
        "────────────────────────",
        "/tmp/qa",
        "0.8%/16k (auto)      demo",
      ].join("\n");
      view.sync.applyScreen(conv, target, { text }, null, {});
    };
    show();
    for (let i = 1; i <= 36; i++) {
      const prompt = repeat ? "続けて🌿" : "確認" + i;
      view.recordSentPrompt(target.address, prompt, {}, view.promptReceipt(target.address, prompt));
      assert.equal(conv.entry.messages.length, Math.min(15, i - 1) * 2 + 1);
      history.push(" " + prompt + "\n\n\n Response to " + prompt + "\n\n");
      target.turn++;
      show();
      assert.equal(conv.screen.parsed.messages.filter((row) => row.role === "user").length, Math.min(15, i), "authors on turn " + i);
      assert.equal(conv.entry.messages.length, Math.min(15, i) * 2, "rows after turn " + i);
    }
    assert.ok(conv.receipts.length < history.length);
  }
});

await test("unsaved Pi keeps a confirmed prompt above its clipped answer until the last visible part scrolls away", () => {
  const target = { address: "lab/t9", app: "pi", status: "idle", processId: 42, turn: 5, foregroundArgv: ["pi", "--no-session"] };
  const view = new Chat();
  const conv = seed(view, target);
  conv.lookup = { noSession: true };
  conv.lane.started = conv.lane.running = true;
  Object.assign(view, { liveTargetOf: () => target, conversationChanged() {} });
  const show = (raw: string, draft = "") => {
    const text = [raw, "─".repeat(32), draft, "─".repeat(32), "/tmp/qa", "0.8%/16k (auto)      demo"].join("\n");
    view.sync.applyScreen(conv, target, { text }, null, {});
    return conv.screen.parsed.messages.map((row) => (row.role === "user" ? row.text : row.markdown));
  };
  const send = (prompt: string) => view.recordSentPrompt(target.address, prompt, {}, view.promptReceipt(target.address, prompt));
  const previous = " unknown old output";
  assert.deepEqual(show(previous), []);
  send("長文をください");
  target.status = "working";
  assert.deepEqual(show(previous + "\n\n\n 長文をください\n\n\n First words"), ["長文をください", "First words"]);
  const text = " Line 1\n Line 2\n Line 3\n Answer tail 12345";
  target.status = "done";
  target.turn++;
  assert.deepEqual(show(text), ["長文をください", text.trim().replaceAll("\n ", "\n")]);
  assert.equal(conv.entry.messages.length, 2);
  send("次");
  assert.deepEqual(show(text, "次"), ["長文をください", text.trim().replaceAll("\n ", "\n")]);
  assert.equal(conv.screen.parsed.meta.picker?.terminalInput, true);
  target.status = "working";
  assert.equal(show(text)[0], "長文をください");
  target.status = "done";
  target.turn++;
  const next = "\n\n\n 次\n\n\n Done";
  const shown = show(" Line 3\n Answer tail 12345" + next);
  assert.equal(shown[0], "長文をください");
  assert.match(shown[1] ?? "", /Answer tail 12345$/u);
  assert.deepEqual(shown.slice(2), ["次", "Done"]);
  assert.deepEqual(show(" Line 3\n Answer tail 12345" + next, "editing"), shown);
  assert.equal(new Set(conv.screen.parsed.messages.map((row) => row.id)).size, 4);
  assert.deepEqual(show(" another conversation" + next), ["次", "Done"]);
  assert.deepEqual(show(next), ["次", "Done"]);
  target.turn++;
  assert.ok(!show(" unrelated terminal turn").includes("次"));
});

await test("a completed unsaved Pi answer can arrive before its delivery confirmation or first visible echo", () => {
  const target = { address: "lab/t9", app: "pi", status: "idle", processId: 42, turn: 5, foregroundArgv: ["pi", "--no-session"] };
  const view = new Chat();
  const conv = seed(view, target);
  conv.lookup = { noSession: true };
  conv.lane.started = conv.lane.running = true;
  Object.assign(view, { liveTargetOf: () => target, conversationChanged() {} });
  const show = (body: string) => {
    const text = [body, "─".repeat(32), "", "─".repeat(32), "/tmp/qa", "0.8%/16k (auto)      demo"].join("\n");
    view.sync.applyScreen(conv, target, { text }, null, {});
    return conv.screen.parsed.messages.map((row) => (row.role === "user" ? row.text : row.markdown));
  };
  show("");
  const sent = view.promptReceipt(target.address, "長文");
  view.recordSentPrompt(target.address, sent.text, {}, sent);
  target.status = "done";
  target.turn++;
  const answer = " tail of a reply";
  assert.deepEqual(show(answer), [answer.trim()]);
  sent.piDelivered = true;
  assert.deepEqual(show(answer), ["長文", answer.trim()]);
  assert.equal(conv.entry.messages.length, 2);
  target.turn++;
  assert.deepEqual(show(" another answer"), ["another answer"]);
});

await test("a full Pi grid can stay byte-identical through new turns after reopening chat", () => {
  for (const answer of ["Reply", "again"]) {
    const target = { address: "lab/t9", app: "pi", status: "done", processId: 42, turn: 30, foregroundArgv: ["pi", "--no-session"] };
    const view = new Chat();
    const conv = seed(view, target);
    conv.lookup = { noSession: true };
    conv.lane.started = conv.lane.running = true;
    Object.assign(view, { liveTargetOf: () => target, conversationChanged() {} });
    const frame = [
      (" again\n\n\n " + answer + "\n\n\n").repeat(19),
      "────────────────────────",
      "",
      "────────────────────────",
      "/tmp/qa",
      "0.8%/16k (auto)      demo",
    ].join("\n");
    const show = () => view.sync.applyScreen(conv, target, { text: frame }, null, {});
    show();
    assert.equal(conv.entry.messages.length, 0);
    for (let i = 1; i <= 22; i++) {
      view.recordSentPrompt(target.address, "again", {}, view.promptReceipt(target.address, "again"));
      target.status = "working";
      show();
      assert.equal(conv.entry.messages.length, Math.min(19, i - 1) * 2 + 1);
      target.turn++;
      target.status = "done";
      show();
      const rows = conv.screen.parsed.messages.map((row) => (row.role === "user" ? row.text : row.markdown));
      assert.deepEqual(rows, Array.from({ length: Math.min(19, i) }, () => ["again", answer]).flat(), "turn " + i);
      assert.equal(conv.entry.messages.length, rows.length);
    }
  }
});

await test("a background read cannot scroll a fullscreen harness during prefetch or polling", async () => {
  for (const argv of [
    ["pi", "--no-session"],
    ["pi", "--tui-mode=fullscreen"],
    ["pi", "--", "--tui-mode", "regular"],
    ["codex"],
    ["codex", "--model", "--no-alt-screen"],
    ["codex", "--", "--no-alt-screen"],
    ["copilot"],
    ["opencode"],
    ["claude"],
  ]) {
    const target = { address: "lab/t7", app: required(argv[0]), status: "idle", processId: 42, turn: 8, foregroundArgv: argv };
    for (const prefetch of [false, true]) {
      const { conv, sync, cx, tasks } = harness(target, { visible: () => !prefetch });
      const reads: string[] = [];
      runtime.fixture = {
        exec: python(() => ({ ok: false, noSession: true })),
        hc: (args: string[]) => {
          reads.push(required(args[3]));
          return { code: 0, stdout: JSON.stringify({ how: "screen", text: " A visible row" }) };
        },
      };
      if (prefetch) await sync.prefetch(conv, target, cx);
      else sync.pollScreen(conv, target, cx);
      while (tasks.length) await Promise.all(tasks.splice(0));
      assert.deepEqual(reads, ["0"], argv.join(" "));
      assert.equal(conv.screen.rawText, " A visible row");
    }
  }
});

await test("a cached stitched terminal can neither invent nor hide a Pi draft during prefetch or polling", async () => {
  const target = {
    address: "lab/t7",
    app: "pi",
    status: "done",
    processId: 42,
    turn: 8,
    foregroundArgv: ["pi", "--no-session", "--tui-mode", "regular"],
  };
  const frame = (answer: string, draft: string) =>
    [answer, "────────────────────────", draft, "────────────────────────", "/tmp/qa", "0.8%/16k (auto)      demo"].join("\n");
  for (const prefetch of [false, true]) {
    for (const draft of ["", "native draft"]) {
      const { conv, sync, cx, tasks } = harness(target, { visible: () => !prefetch });
      const reads: string[] = [];
      let input = draft;
      runtime.fixture = {
        hc: (args: string[]) => {
          const lines = required(args[3]);
          reads.push(lines);
          const result =
            lines === "0"
              ? { how: "screen", text: frame("New answer", input) }
              : { how: "stitched", complete: true, text: frame("Old answer", draft ? "" : "old prompt") };
          return { code: 0, stdout: JSON.stringify(result) };
        },
      };
      if (prefetch) await sync.prefetch(conv, target, cx);
      else {
        sync.pollScreen(conv, target, cx);
        await Promise.all(tasks.splice(0));
      }
      assert.equal(conv.screen.rawText, frame("New answer", draft));
      assert.equal(Boolean(conv.screen.parsed.meta.picker?.terminalInput), Boolean(draft));
      input = draft ? "" : "next input";
      sync.pollScreen(conv, target, cx);
      await Promise.all(tasks.splice(0));
      assert.equal(Boolean(conv.screen.parsed.meta.picker?.terminalInput), Boolean(input));
      assert.deepEqual(reads, ["400", "0", "0"]);
    }
  }
});

await test("an ordinary core history read keeps the question outside the live grid", async () => {
  const target = { address: "lab/t4", app: "codex", status: "idle", processId: 3, turn: 2, foregroundArgv: ["codex", "--no-alt-screen"] };
  const { conv, sync, cx, tasks } = harness(target);
  conv.lane.started = conv.lane.running = true;
  const text = "› Prior question\n\n• Answer\n\n›\n\n  gpt-5.4 default · /repo";
  runtime.fixture = {
    hc: (args: string[]) => ({ code: 0, stdout: JSON.stringify({ how: "history", text: args[3] === "0" ? text.slice(18) : text }) }),
  };
  sync.pollScreen(conv, target, cx);
  await Promise.all(tasks);
  assert.equal(conv.screen.rawText, text);
  assert.ok(sync.lookupFor(conv, target, false).fingerprint?.includes("Prior question"));
});

await test("a failed Codex history read never presents the terminal viewport as a recovered conversation", () => {
  const target = { address: "t1", app: "codex", status: "working", processId: 42, turn: 3 };
  const { conv, sync, cx } = harness(target);
  conv.lane.started = conv.lane.running = true;
  sync.applyScreen(conv, target, { text: "› Question\n\n• Edited files (+1 -0)\n    333 +partial" }, null, cx);
  sync.applySession(conv, target, {}, { ok: false, error: "out of memory" }, cx);
  assert.equal(conv.entry.sessionError, "out of memory");
  assert.equal(conv.entry.pendingHistory, true);
  assert.deepEqual(conv.entry.messages, []);
  const messages = [reply("a", "Full reply")];
  sync.applySession(conv, target, {}, { ok: true, sessionId: "new", rev: "r1", messages }, cx);
  assert.equal(conv.entry.sessionError, null);
  assert.deepEqual(conv.entry.messages, messages);
  sync.applySession(conv, target, {}, { ok: false, error: "temporarily unavailable" }, cx);
  assert.deepEqual(conv.entry.messages, messages);
});

await test("a Codex lookup keeps the question in scrollback when polling the same interrupted viewport", () => {
  const question = "A unique prompt in this pane";
  const visible = [
    "  Partial unlogged reply",
    "■ Conversation interrupted - use /",
    "feedback if something went wrong",
    "",
    "› unsent",
    "",
    "  gpt-5.4 default · /repo",
  ].join("\n");
  const full = "› " + question + "\n\n" + visible;
  for (const control of [null, { text: visible }]) {
    const target = { address: "t1", app: "codex", status: "idle", processId: 42, turn: 5 };
    const { conv, sync, cx } = harness(target);
    conv.lane.started = conv.lane.running = true;
    sync.applyScreen(conv, target, { text: full }, control, cx);
    const lookup = sync.lookupFor(conv, target, false);
    assert.ok(lookup.fingerprint?.includes(question));
    sync.applySession(conv, target, lookup, { ok: true, sessionId: "this-pane", messages: [reply("a", "partial")] }, cx);
    sync.applyScreen(conv, target, { text: visible }, null, cx);
    assert.deepEqual(sync.lookupFor(conv, target, false).fingerprint, lookup.fingerprint);
    assert.equal(conv.screen.parsed.meta.picker?.title, "Unsent terminal input");
    sync.applyScreen(conv, target, { text: "› A different session\n\n• Another response\n\n›\n\n  gpt-5.4 default · /repo" }, null, cx);
    const next = sync.lookupFor(conv, target, false);
    assert.ok(!next.fingerprint?.includes(question));
    assert.ok(next.fingerprint?.includes("A different session"));
  }
});

await test("a Codex grid that changed between the history and control reads uses the new question", () => {
  const target = { address: "t1", app: "codex", status: "idle", processId: 42, turn: 5 };
  const { conv, sync, cx } = harness(target);
  conv.lane.started = conv.lane.running = true;
  const screen = (question: string) => "› " + question + "\n\n• Another response\n\n› unsent\n\n  gpt-5.4 default · /repo";
  const current = screen("A different session");
  sync.applyScreen(conv, target, { text: screen("Previous question in a long session") }, { text: current }, cx);
  sync.applyScreen(conv, target, { text: current }, null, cx);
  const next = sync.lookupFor(conv, target, false);
  assert.ok(next.fingerprint?.includes("A different session"));
  assert.ok(!next.fingerprint?.includes("Previous question in a long session"));
});

await test("a view that keeps disagreeing with the core grid is replaced by hc read", async () => {
  const target = { address: "t1", app: "claude", status: "idle", processId: 42, rows: 1 };
  const { conv, sync, tasks, cx } = harness(target, { visible: () => false });
  conv.session = { id: "s", messages: [], raw: {}, processId: 42 };
  const fixture: Host = {
    terminalRows: (_addr, from, count) => ({ total: 1, rows: [{ cells: [{ text: "stale" }], wrapped: false }].slice(from, from + count) }),
    hc: async () => ({ code: 0, stdout: JSON.stringify({ text: "live  \n\n" }) }),
    exec: python(() => ({ ok: true, unchanged: true, sessionId: "s" })),
  };
  Object.assign(globalThis, { fixture });
  for (let round = 0; round < 2; round++) {
    conv.viewTrust.checkedAt = 0;
    sync.pollScreen(conv, target, cx);
    await Promise.all(tasks.splice(0));
  }
  await Promise.all(tasks.splice(0));
  assert.equal(conv.viewTrust.usable(), false);
  assert.equal(conv.screen.rawText, "live");
});

await test("a screen read that only advances a spinner leaves a session-backed view untouched", () => {
  const screen = (text: string) => ({
    rawText: text,
    status: "working",
    parsed: parseTerminalOutput(text, { agentKey: "claude", status: "working" }),
  });
  const before = screen("Reply\n✻ Thinking… (3s)");
  assert.equal(visibleControlsChanged(before, screen("Reply\n✻ Thinking… (3s)")), false);
  const asking = screen("Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel");
  asking.status = "blocked";
  assert.equal(visibleControlsChanged(before, asking), true);
});

await test("a working line that advances redraws only the live part of the chat", () => {
  const screen = (text: string) => ({
    rawText: text,
    status: "working",
    parsed: parseTerminalOutput(text, { agentKey: "claude", status: "working" }),
  });
  const before = screen("Reply\n✻ Thinking… (3s)"),
    after = screen("Reply\n✻ Thinking… (4s)");
  assert.equal(visibleControlsChanged(before, after), false);
  assert.equal(liveLineChanged(before, after), true);
  assert.equal(liveLineChanged(before, screen("Reply\n✻ Thinking… (3s)")), false);

  const target = { address: "t1", app: "claude", status: "working", processId: 42, rows: 2 };
  const { conv, sync, changes, cx } = harness(target, { visible: () => false });
  conv.session = { id: "s", messages: [], raw: {}, processId: 42 };
  let rows: [string, boolean][] = [
    ["Reply", false],
    ["✻ Thinking… (3s)", false],
  ];
  const fixture: Host = {
    terminalRows: (_addr, from, count) => ({
      total: rows.length,
      rows: rows.slice(from, from + count).map(([text, wrapped]) => ({ cells: [...text].map((text) => ({ text })), wrapped })),
    }),
    hc: async () => ({ code: 0, stdout: JSON.stringify({ text: "Reply\n✻ Thinking… (3s)" }) }),
    exec: python(() => ({ ok: true, unchanged: true, sessionId: "s" })),
  };
  Object.assign(globalThis, { fixture });
  sync.pollScreen(conv, target, cx);
  changes.length = 0;
  rows = [
    ["Reply", false],
    ["✻ Thinking… (4s)", false],
  ];
  sync.pollScreen(conv, target, cx);
  assert.deepEqual(changes, ["live"]);
});

await test("a confirmed new chat clears the old session before its first message, including on reload", async () => {
  const rule = "─".repeat(52);
  const homes = {
    claude: [" ▐▛███▛█  Claude Code v2.1.339", "", "❯ /clear", "", "", rule, "❯", rule, "  ⏵⏵ auto mode on"],
    copilot: [
      "  Current   Sessions   Issues",
      " ● Started a fresh session. Execution mode carried forward: Interactive.",
      " ! Model warning",
      " ● MCP Servers reloaded: 0 servers connected",
      "",
      " /repo [⎇ main]      Run on: This computer",
      "╻▄▄▄▄▄▄▄▄▄▄▄▄",
      "┃",
      "╹▀▀▀▀▀▀▀▀▀▀▀▀",
      " ← open sidebar · Interactive · Manual Approval",
    ],
    grok: [
      " main /repo    1.3k / 200k │ [Dashboard]",
      "",
      "  Session 01a281c9-e05c-70b2-9f75-cb4c1d5ef084, use /dashboard to switch between sessions",
      "",
      "",
      "  ╭──────────────────────────────╮",
      "  │ ❯                            │",
      "  ╰──────── Local QA · auto-review ─╯",
      "  Shift+Tab:mode  │  Ctrl+x:shortcuts",
    ],
    pi: [
      " ▀▀█  v1.5.2",
      " █▀ █ escape interrupt · ctrl+c/ctrl+d clear/exit · / commands",
      "",
      " ✓ New session started",
      "",
      rule,
      "",
      rule,
      "/repo (main)",
      "0.0%/16k (auto)      demo",
    ],
    codex: [
      "  >_ OpenAI Codex (v0.177.3)",
      "     /repo",
      "",
      "  Tip: Use /permissions to control when Codex asks for confirmation.",
      "",
      "› Ask Codex to do anything",
      "",
      "  gpt-5.4 default · /repo",
      "  ← for agents · ? for shortcuts",
    ],
  };
  for (const [app, rows] of Object.entries(homes)) {
    const target = { address: "t1", app, status: "idle", processId: 42, turn: 4 };
    const home = rows.join("\n");
    for (const restored of [true, false]) {
      const { conv, sync, changes, tasks, cx } = harness(target, { visible: () => false });
      if (restored) {
        conv.session = { id: "old", messages: [reply("a", "Earlier answer")], raw: {}, processId: 42 };
        conv.entry = { sessionId: "old" };
      }
      sync.applyScreen(conv, target, { text: home }, null, cx);
      await Promise.all(tasks.splice(0));
      assert.equal(conv.epoch, 1, app);
      assert.equal(conv.session, null);
      assert.deepEqual([...conv.reset.clearedSessions], restored ? ["old"] : []);
      assert.deepEqual(conv.entry.messages, []);
      assert.deepEqual(changes, ["session-switched"]);
      sync.applyScreen(conv, target, { text: home + "\n" }, null, cx);
      assert.equal(conv.epoch, 1);
    }
    const history = [...rows];
    history.splice(app === "pi" ? 4 : 5, 0, "› another question", "• another answer");
    assert.ok(!parseTerminalOutput(history.join("\n"), { agentKey: app, status: "idle" }).meta.fresh);
    assert.ok(!parseTerminalOutput(home, { agentKey: app, status: "working" }).meta.fresh);
  }
});

await test("the second read of Claude's cleared screen keeps the empty log for its first real message", () => {
  const target = { address: "t1", app: "claude", status: "idle", processId: 42, turn: 5 };
  const { conv, sync, cx } = harness(target, { visible: () => false });
  const home = "❯ /clear\n────────────\n❯\n────────────\n  ? for shortcuts";
  conv.session = { id: "old", messages: [reply("a", "Previous turn")] };
  sync.applyScreen(conv, target, { text: home }, null, cx);
  const lookup = sync.lookupFor(conv, target, true);
  sync.applySession(conv, target, lookup, { ok: true, sessionId: "new", messages: [], rev: "1" }, cx);
  sync.applyScreen(conv, target, { text: home + "\n" }, null, cx);
  assert.equal(conv.epoch, 1);
  assert.equal(conv.reset, null);
  assert.equal(conv.entry.sessionId, "new");
});

await test("a second new session retires unconfirmed prompts even if the first log was unavailable", () => {
  const target = { address: "t1", app: "copilot", status: "idle", processId: 42, turn: 5 };
  const { conv, sync, cx } = harness(target, { visible: () => false });
  const home = " ● Started a new session.\n /repo   Run on: This computer\n╻▄▄▄▄▄▄▄▄▄▄\n┃\n╹▀▀▀▀▀▀▀▀▀▀\n Interactive";
  sync.applyScreen(conv, target, { text: home }, null, cx);
  conv.receipts = [{ text: "one turn", id: "queued", at: Date.now(), terminalTurn: 5, occurrence: 1 }];
  sync.applyScreen(conv, target, { text: home + "\n" }, null, cx);
  assert.equal(conv.receipts.length, 1);
  target.turn++;
  sync.applyScreen(conv, target, { text: "one turn\nreply" }, null, cx);
  sync.applyScreen(conv, target, { text: home }, null, cx);
  assert.equal(conv.epoch, 2);
  assert.equal(conv.reset.turn, 6);
  assert.deepEqual(conv.entry.messages, []);
  assert.deepEqual(conv.receipts, []);
});

await test("a new session stops excluding old logs after a confirmed turn and an idle resume rechecks the transcript", async () => {
  for (const app of ["pi", "codex"]) {
    const target = { address: "t1", app, status: "idle", processId: 42, turn: 4 };
    const { conv, sync, tasks, cx } = harness(target, { visible: () => false });
    const rule = "─".repeat(52);
    const editor =
      app === "pi"
        ? [rule, "", rule, "/repo (main)", "3.3%/16k (auto)      demo"]
        : ["› Ask Codex to do anything", "", "  gpt-5.4 default · /repo"];
    const initial =
      app === "pi"
        ? [" ✓ New session started", ...editor].join("\n").replace("3.3%", "0.0%")
        : ["  >_ OpenAI Codex (v0.177.3)", "     /repo", "", ...editor].join("\n");
    sync.applyScreen(conv, target, { text: initial }, null, cx);
    await Promise.all(tasks.splice(0));
    const payloads: Payload[] = [];
    runtime.fixture = {
      exec: python((payload) => {
        payloads.push(payload);
        const id = payloads.length === 1 ? "new" : "old";
        return { ok: true, sessionId: id, rev: id, messages: [reply(id, id)] };
      }),
    };
    target.turn++;
    sync.applyScreen(conv, target, { text: ["› The first prompt here", "• And its reply", ...editor].join("\n") }, null, cx);
    await Promise.all(tasks.splice(0));
    await sync.fetchAndApply(conv, cx, false);
    assert.ok(payloads[0]?.resetAt);
    assert.equal(conv.reset, null);
    const epoch = conv.epoch;
    conv.lane.running = conv.lane.watching = true;
    const text = ["› Resume the older project", "• The previous reply", app === "pi" ? " Resumed session" : "", ...editor].join("\n");
    sync.applyScreen(conv, target, { text }, null, cx);
    await Promise.all(tasks.splice(0));
    assert.equal(payloads.length, 2);
    assert.equal(payloads[1]?.resetAt, null);
    if (app === "pi") assert.equal(payloads[1]?.piResumed, true);
    assert.equal(conv.entry.sessionId, "old");
    assert.ok(conv.epoch > epoch);
  }
});

await test("returning from a session list after clear only admits older logs when a conversation replaces the blank screen", () => {
  const input = ["╻▄▄▄▄▄▄▄▄▄▄", "┃", "╹▀▀▀▀▀▀▀▀▀▀", " Interactive"];
  const meter = "/project    136 / 200k │ ‹ 2/9 › │ [Dashboard]";
  const editor = ["  ╭──────────╮", "  │ ❯        │", "  ╰─ Local ─╯", "Shift+Tab:mode  │  Ctrl+.:shortcuts"];
  const id = "01a281dd-ed51-7433-9852-0f1e867af9c9";
  const banner = "     Session " + id + ", use /dashboard to switch between sessions";
  for (const [app, home, menu, previous] of [
    [
      "copilot",
      [" ● Started a fresh session.", " /repo    Run on: This computer", ...input],
      [" / search · ↑/↓ navigate · enter select · r refresh · x delete · esc cancel"],
      [" ▄▄▄▄▄▄▄▄", "  ❯ 修正して       11:56", " ▀▀▀▀▀▀▀▀", " This is the old answer", ...input],
    ],
    [
      "grok",
      [meter, "", banner.replace("01a2", "0123"), ...editor],
      [" + New Agent", " ▏ ◇ Earlier", "Enter:open  │  Tab:list  │  Esc:new agent"],
      [meter, "", banner, "", "     ❯ Hi", "", "     This is the old answer", ...editor],
    ],
  ] as const) {
    const target = { address: "t1", app, status: "idle", processId: 42, turn: 11 };
    const { conv, sync, cx } = harness(target);
    conv.session = { id, messages: [reply("a", "This is the old answer")], raw: {}, processId: 42 };
    conv.lane.started = conv.lane.running = true;
    const apply = (rows: readonly string[]) => sync.applyScreen(conv, target, { text: rows.join("\n") }, null, cx);
    apply(home);
    const cleared = conv.reset;
    assert.ok(cleared, app);
    apply(menu);
    assert.equal(conv.screen.parsed.meta.picker?.title, "Select session");
    apply(home);
    assert.equal(conv.reset, cleared);
    apply(menu);
    if (app === "copilot") {
      apply([...previous.slice(0, -1), "   …"]);
      assert.equal(conv.screen.parsed.meta.picker?.title, "Prompt partly hidden");
      assert.equal(conv.reset, cleared);
    }
    apply(previous);
    assert.equal(conv.reset, null, app);
    assert.ok(conv.sessionCheck?.screenRead);
    assert.ifError(sync.lookupFor(conv, target, false).resetAt);
  }
});

await test("Copilot reads the same pending permission screen again after identifying the profile", () => {
  const target = { address: "t1", app: "copilot", status: "idle", processId: 42, turn: 0 };
  const { conv, sync, cx } = harness(target);
  conv.lane.running = conv.lane.started = true;
  const text = [
    "Select Permission Mode",
    "",
    "❯ 1. Manual Approval ✓      Require approval for each request",
    "  2. Assisted Permissions   Review automatically",
    "  3. Allow All              Approve all",
    "",
    "1-3 to select · ↑/↓ to navigate · enter to confirm · esc to cancel",
    "  Status 1",
    "  Status 2",
  ].join("\n");
  const apply = () => sync.applyScreen(conv, target, { text }, null, cx);
  apply();
  assert.notEqual(conv.screen.parsed.meta.picker?.kind, "copilot-permissions");
  for (const flag of [true, false, true]) {
    conv.screenRead.key = "same";
    sync.applySession(conv, target, {}, { ok: false, noSession: true, copilotStatusLine: flag }, cx);
    assert.equal(conv.screenRead.key, null);
    apply();
    assert.equal(conv.screen.parsed.meta.picker?.kind === "copilot-permissions", flag);
  }
});

await test("Copilot highlights the next session before replacing the old timeline and its ready editor", () => {
  const target = { address: "t1", app: "copilot", status: "idle", processId: 42, turn: 5 };
  const { conv, sync, cx } = harness(target);
  conv.lane.running = conv.lane.started = true;
  const previous = [" ▄▄▄▄▄▄▄▄", "  ❯ 修正して        12:04", " ▀▀▀▀▀▀▀▀", " This reply belongs to another tab", "", " /repo [⎇ main]"];
  const blank = ["", "", "", "", "", " /repo [⎇ main]   Run on: This computer"];
  const apply = (index: number, body: string[], mode = "ready") => {
    const footer =
      mode === "loading"
        ? " ● Loading:     QA Third"
        : mode === "focus"
          ? " → focus timeline · ? sidebar help    QA Third"
          : " ← use sidebar · → close sidebar · ? sidebar help    QA Third";
    const rows = ["  Current  Sessions", "", "", ...body, "╻▄▄▄▄▄▄▄▄", "┃", "╹▀▀▀▀▀▀▀▀", footer];
    const left = ["  ←   +", " Sorted: Recent", "", "  ●  Session 16", "", "", "  ●  Earlier"];
    left[index] = " " + "▄".repeat(28);
    left[index + 3] = " " + "▀".repeat(28);
    const text = rows.map((row, i) => (left[i] ?? "").padEnd(30) + "│" + row).join("\n");
    sync.applyScreen(conv, target, { text }, null, cx);
  };
  apply(2, blank);
  const fresh = conv.reset;
  assert.ok(fresh);
  apply(2, blank, "focus");
  apply(5, blank);
  assert.deepEqual(conv.sessionCheck?.screenRead, false);
  apply(5, previous, "loading");
  assert.equal(conv.screen.parsed.meta.picker?.title, "Select session");
  assert.equal(conv.reset, fresh);
  apply(5, previous);
  assert.equal(conv.reset, null);
  assert.ok(conv.sessionCheck?.screenRead);
  assert.equal(sync.lookupFor(conv, target, false).visibleTurn?.prompt, "修正して");
  Object.assign(conv, { sessionCheck: null });
  conv.session = { id: "old", messages: [reply("a", "this is the older message")], raw: {}, processId: 42 };
  apply(5, previous, "focus");
  apply(2, previous);
  assert.equal(conv.sessionCheck?.screenRead, false);
  apply(2, blank);
  assert.equal(conv.session, null);
  assert.deepEqual(conv.entry.messages, []);
  assert.equal(conv.screen.parsed.meta.copilotNew, 16);
});

await test("Grok keyboard navigation invalidates each previous lookup without a session list, banner, or new turn", () => {
  const target = { address: "t1", app: "grok", status: "done", processId: 42, turn: 5 };
  const { conv, sync, cx } = harness(target);
  conv.session = { id: "first", messages: [reply("a", "First")], raw: {}, processId: 42 };
  conv.lane.running = conv.lane.started = true;
  const apply = (label: string, answer: string) =>
    sync.applyScreen(
      conv,
      target,
      {
        text: [
          " /project    136 / 200k │ ‹ " + label + " › │ [Dashboard]",
          "",
          "     ❯ はい       5:22 PM",
          "",
          "     " + answer + "       5:22 PM",
          "",
          "     Worked for 0.5s",
          "  ╭──────────╮",
          "  │ ❯        │",
          "  ╰─ Local ─╯",
          "Shift+Tab:mode  │  Ctrl+.:shortcuts",
        ].join("\n"),
      },
      null,
      cx,
    );
  apply("1/9", "First");
  apply("1/10", "First");
  assert.equal(conv.sessionCheck, null);
  conv.lane.again = false;
  apply("2/10", "Second");
  const pending = conv.sessionCheck;
  assert.deepEqual(pending, { screenRead: true });
  assert.ok(conv.lane.again);
  assert.deepEqual(sync.lookupFor(conv, target, false).visibleTurn, { prompt: "はい", reply: "Second" });
  apply("1/10", "First");
  assert.notEqual(conv.sessionCheck, pending);
  assert.deepEqual(sync.lookupFor(conv, target, false).visibleTurn, { prompt: "はい", reply: "First" });
});

await test("a filtered Pi selector cannot identify a log, and closing the selector verifies the visible turn again", async () => {
  const target = { address: "t1", app: "pi", status: "done", processId: 42, turn: 1 };
  const { conv, sync, cx } = harness(target);
  const rule = "─".repeat(64);
  const screen = (...lines: string[]) =>
    ["Part 28 of the current reply", rule, ...lines, rule, "/project", "3.2%/16k (auto)       demo"].join("\n");
  const menu = screen("Resume Session (Current Folder)", "tab scope · re:<pattern> regex", "> a matching prompt", "› a matching prompt");
  conv.session = { id: "active", path: "/tmp/active.jsonl", messages: [reply("a", "From active")], raw: {}, processId: 42 };
  conv.lane.started = conv.lane.running = true;
  sync.applyScreen(conv, target, { text: menu }, null, cx);
  const requests: Payload[] = [];
  runtime.fixture = {
    exec: python((payload) => {
      requests.push(payload);
      return { ok: false, noSession: true };
    }),
  };
  await sync.fetchAndApply(conv, cx, false);
  assert.doesNotMatch(JSON.stringify(requests), /matchingprompt|resumesession/);
  assert.equal(conv.session?.id, "active");
  conv.lane.again = false;
  sync.applyScreen(conv, target, { text: screen("") }, null, cx);
  assert.ok(conv.lane.again);
});

await test("a cropped OpenCode dialog preserves the current session while it covers the identifying rows", () => {
  const target = { address: "t1", app: "opencode", status: "idle", processId: 42, turn: 10 };
  const { conv, sync, cx } = harness(target);
  const editor = [" ┃", " ┃", " ┃", " ┃ QA Demo", " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀", " /…/repo"];
  const screen = ["     Rename esc", "     session", "", "     private", "       Submit", "", ...editor];
  conv.session = { id: "active", messages: [reply("a", "A reply")], raw: {}, processId: 42 };
  conv.lane.started = conv.lane.running = true;
  sync.applyScreen(conv, target, { text: screen.join("\n") }, null, cx);
  const lookup = sync.lookupFor(conv, target, false);
  assert.doesNotMatch(JSON.stringify(lookup), /private/);
  const missing = { ok: false, noSession: true };
  sync.applySession(conv, target, lookup, missing, cx);
  assert.equal(conv.session?.id, "active");
  conv.lane.again = false;
  sync.applyScreen(conv, target, { text: editor.join("\n") }, null, cx);
  assert.equal(conv.lane.again, true);
  sync.applySession(conv, target, sync.lookupFor(conv, target, false), missing, cx);
  assert.equal(conv.session, null);
});

await test("a session picker in the drawer triggers verification even when the chat stayed visible", () => {
  const target = { address: "t1", app: "opencode", status: "idle", processId: 42, turn: 10 };
  const { conv, sync, cx } = harness(target);
  const editor = [" ┃", " ┃", " ┃", " ┃ QA Demo", " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀", " /…/repo"];
  conv.session = { id: "active", messages: [], raw: {}, processId: 42 };
  conv.lane.started = conv.lane.running = true;
  const dialog = ["     Search sessions in demo       esc", "", "     Today", " ┃ ▪ Earlier", "     all projects   pin/unpin ctrl+f"];
  sync.applyScreen(conv, target, { text: [...dialog, ...editor].join("\n") }, null, cx);
  assert.ok(conv.screen.parsed.meta.picker?.title?.startsWith("Search sessions"));
  assert.equal(Boolean(conv.sessionCheck), false);
  conv.lane.again = false;
  sync.applyScreen(conv, target, { text: ["    Streaming 34", "", "    Build · QA Two · 25.4s", "", ...editor].join("\n") }, null, cx);
  assert.ok(conv.sessionCheck?.screenRead);
  assert.ok(conv.lane.again);
});

await test("two Pi resumes re-read history even when the same warnings fill the fingerprint", () => {
  const target = { address: "t1", app: "pi", status: "idle", processId: 42, turn: 0 };
  const { conv, sync, cx } = harness(target);
  const rule = "─".repeat(52);
  const screen = (last: string, marker = " Resumed session") =>
    [
      last,
      " This project is not trusted. Project .pi resources and packages are",
      " ignored. Use /trust to save a trust decision, then restart pi.",
      marker,
      "",
      rule,
      "",
      rule,
      "/repo (main)",
      "3.3%/16k (auto)      demo",
    ].join("\n");
  const one = screen("One");
  const two = screen("Two");
  const body = parseTerminalOutput(screen("One", " Streaming 34"), { agentKey: "pi", status: "done" }).meta.rawClean;
  assert.equal(body.trimEnd().split("\n").at(-1)?.trim(), "Streaming 34");
  conv.session = { id: "one", messages: [reply("a", "One")], raw: {}, processId: 42 };
  conv.lane.started = conv.lane.running = true;
  sync.applyScreen(conv, target, { text: one }, null, cx);
  conv.lane.again = false;
  sync.applyScreen(conv, target, { text: two }, null, cx);
  assert.equal(conv.lane.again, true);
  const previous = screen("Resumed session", " Unrelated startup message");
  assert.ok(!parseTerminalOutput(previous, { agentKey: "pi", status: "idle" }).meta.piResumed);
  conv.lane.again = false;
  const moved = screen("Earlier", " Navigated to selected point");
  sync.applyScreen(conv, target, { text: moved }, null, cx);
  assert.equal(conv.lane.again, true);
  assert.equal(required(conv.screen).parsed.meta.piTree, true);
  const literal = screen(" Navigated to selected point", " Some other text");
  assert.ok(!parseTerminalOutput(literal, { agentKey: "pi" }).meta.piTree);
  conv.lane.again = false;
  sync.applyScreen(conv, target, { text: screen("Earlier", " Cloned to new session") }, null, cx);
  assert.equal(conv.lane.again, true);
  assert.equal(required(conv.screen).parsed.meta.piResumed, true);
  assert.ok(!parseTerminalOutput(screen("Cloned to new session", " Earlier"), { agentKey: "pi" }).meta.piResumed);
  conv.lane.again = false;
  const fork = screen("Earlier", " Forked to new session").replace(rule + "\n\n", rule + "\nRestored draft\n");
  sync.applyScreen(conv, target, { text: fork }, null, cx);
  const result = required(conv.screen).parsed.meta;
  assert.equal(result.piResumed, true);
  assert.equal(result.picker?.title, "Unsent terminal input");
  assert.doesNotMatch(result.rawClean ?? "", /Restored draft/);
  assert.equal(conv.lane.again, true);
  assert.ok(!parseTerminalOutput(screen("Forked to new session", " Earlier"), { agentKey: "pi" }).meta.piResumed);
});

await test("OpenCode's home screen over a loaded session starts the conversation over", async () => {
  const target = { address: "t1", app: "opencode", status: "idle", processId: 42, turn: 3 };
  const { conv, sync, changes, tasks, cx } = harness(target, { visible: () => false });
  conv.session = { id: "old", messages: [reply("a", "Earlier answer")], raw: {}, processId: 42 };
  conv.entry = { sessionId: "old" };
  const home = [
    "",
    "  █▀▀█ █▀▀█ █▀▀█ █▀▀▄",
    "  ▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀",
    "",
    "  /update to install v2.5.1",
    "",
    "  ┃",
    "  ┃  Build · QA Model OpenCode · xhigh",
    "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "  ~/repo:main     shift+tab agents  ctrl+p commands",
    "",
    "                          2.4.5",
  ].join("\n");
  sync.applyScreen(conv, target, { text: home }, null, cx);
  await Promise.all(tasks.splice(0));
  assert.equal(conv.session, null);
  assert.equal(conv.epoch, 1);
  assert.deepEqual([...conv.reset.clearedSessions], ["old"]);
  assert.equal(conv.reset.turn, 3);
  assert.deepEqual(conv.entry.messages, []);
  assert.deepEqual(changes, ["session-switched"]);
  assert.equal(conv.lane.started, true);

  // The same screen again, with nothing loaded, changes nothing more.
  sync.applyScreen(conv, target, { text: home + "\n" }, null, cx);
  assert.equal(conv.epoch, 1);
});

await test("switching OpenCode sessions rechecks the visible question even without a new turn or database write", () => {
  const target = { address: "t1", app: "opencode", status: "idle", processId: 42, turn: 3 };
  const { conv, sync, cx } = harness(target);
  const screen = (text: string) =>
    [
      " ┃",
      " ┃  " + text,
      " ┃",
      "",
      "    One → two → three.",
      "",
      "    - With markup",
      "    - And a second item",
      "",
      "    Build · QA Two",
      "",
      " ┃",
      " ┃",
      " ┃",
      " ┃ QA Two · medium",
      " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
      " /…/repo",
    ].join("\n");
  conv.lane.started = conv.lane.running = true;
  sync.applyScreen(conv, target, { text: screen("新しい質問") }, null, cx);
  const first = required(conv.screen).parsed.meta.fingerprint;
  conv.lane.again = false;
  sync.applyScreen(conv, target, { text: screen("前の質問") }, null, cx);
  assert.deepEqual(required(conv.screen).parsed.meta.fingerprint, first);
  assert.equal(conv.lane.again, true);
  assert.equal(sync.lookupFor(conv, target, true).conversationHint, "前の質問");
  conv.startOver(target.turn, []);
  sync.applyScreen(conv, target, { text: screen("前の質問") }, null, cx);
  assert.equal(conv.reset, null);
});

await test("OpenCode reads painted rows after resizing while comparing the logical lines with hc", async () => {
  const lines = [
    "    Streaming 18",
    "    Streaming 19",
    "    Build · QA Two · interrupted",
    " ┃",
    " ┃",
    " ┃",
    " ┃ QA Two",
    " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    " /repo",
  ];
  const rows = lines.map((line) => ({ cells: [{ text: line.padEnd(33) }], wrapped: true }));
  const target = { address: "t1", app: "opencode", status: "idle", processId: 42, rows: rows.length };
  const { conv, sync, tasks, cx } = harness(target);
  conv.lane.started = conv.lane.running = true;
  const fixture: Host = {
    terminalRows: (_addr, from, count) => ({ total: rows.length, rows: rows.slice(from, from + count) }),
    hc: async () => ({
      code: 0,
      stdout: JSON.stringify({ text: [lines[0]?.padEnd(33) + required(lines[1]), ...lines.slice(2)].join("\n") }),
    }),
  };
  Object.assign(globalThis, { fixture });
  for (let round = 0; round < 2; round++) {
    conv.viewTrust.checkedAt = 0;
    sync.pollScreen(conv, target, cx);
    await Promise.all(tasks.splice(0));
  }
  assert.equal(conv.viewTrust.usable(), true);
  assert.equal(conv.screen.rawText, lines.join("\n"));
  assert.deepEqual(sync.lookupFor(conv, target, false).openCodeEnd, { tail: "Streaming 19", interrupted: true });
});

await test("OpenCode keeps the running turn's question after it scrolls away, without carrying it through a resume", () => {
  const target = { address: "t1", app: "opencode", status: "working", processId: 42, turn: 3 };
  const { conv, sync, cx } = harness(target);
  conv.lane.started = conv.lane.running = true;
  const frame = (body: string) => [body, "", " ┃", " ┃", " ┃", " ┃ QA Two", " ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀", " /…/repo"].join("\n");
  const show = (body: string) => {
    sync.applyScreen(conv, target, { text: frame(body) }, null, cx);
    return sync.lookupFor(conv, target, false);
  };
  const working = show(" ┃\n ┃  QA 917\n ┃\n\n    First line");
  assert.equal(working.conversationHint, "QA 917");
  assert.equal(working.openCodeStreaming, true);
  const later = show("    Streaming 19");
  assert.equal(later.conversationHint, "QA 917");
  assert.equal(later.openCodeEnd, undefined);
  target.status = "idle";
  target.turn++;
  const end = show("    Streaming 19\n\n    Build · QA Two · 15.9s · interrupted");
  assert.equal(end.conversationHint, "QA 917");
  assert.deepEqual(end.openCodeEnd, { tail: "Streaming 19", interrupted: true });
  const compact = show("    Streaming 19\n    Build · QA Two · interrupted");
  assert.deepEqual(compact.openCodeEnd, end.openCodeEnd);
  assert.equal(compact.conversationHint, "QA 917");
  assert.equal(show("    Streaming 19\n    Build · literal text").openCodeEnd, undefined);
  conv.checkResumedScreen(null);
  const other = show("    Streaming 19\n\n    Plan · QA Two · 25.4s");
  assert.equal(other.conversationHint, null);
  assert.deepEqual(other.openCodeEnd, { tail: "Streaming 19", interrupted: false });
});

await test("OpenCode can reopen the cleared session after /new even if the question has scrolled away", () => {
  const target = { address: "t1", app: "opencode", status: "idle", processId: 42, turn: 9 };
  const screen = (body: string, prompt = "") =>
    [
      body,
      "",
      "  ┃",
      "  ┃" + prompt,
      "  ┃",
      "  ┃  Build · QA Two Local test · medium",
      "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
      "  /repo    shift+tab agents  ctrl+p commands",
    ].join("\n");
  const home = screen("  █▀▀█ █▀▀█ █▀▀█ █▀▀▄", '  Ask anything… "Fix broken tests"');
  for (const body of ["  ┃\n  ┃  新規セッション\n  ┃\n\n     Demo reply", "     Streaming 33\n\n     Streaming 34"]) {
    for (const fromChat of [false, true]) {
      const { conv, sync, cx } = harness(target);
      conv.lane.started = conv.lane.running = true;
      const text = screen(body + "\n\n     Build · QA Two · 25.4s");
      sync.applyScreen(conv, target, { text }, null, cx);
      conv.session = { id: "old", messages: [reply("a", "Earlier answer")], raw: {}, processId: 42 };
      if (fromChat) {
        conv.startOver(target.turn, text.split("\n"));
        sync.applyScreen(conv, target, { text }, null, cx);
        assert.deepEqual(conv.entry.messages, []);
        assert.ok(conv.reset);
      }
      sync.applyScreen(conv, target, { text: home }, null, cx);
      assert.ok(conv.reset);
      assert.deepEqual(conv.entry.messages, []);
      assert.deepEqual(sync.lookupFor(conv, target, false).clearedSessions, ["old"]);
      conv.lane.again = false;
      sync.applyScreen(conv, target, { text }, null, cx);
      assert.equal(conv.reset, null);
      assert.equal(conv.lane.again, true);
      const lookup = sync.lookupFor(conv, target, false);
      assert.equal(lookup.clearedSessions, undefined);
      assert.equal(lookup.conversationHint, body.startsWith("  ┃") ? "新規セッション" : null);
    }
  }
});

await test("the view polls quickly only while the agent works or waits for input", () => {
  const view = new Chat();
  const conv = seed(view, { address: "t1", app: "claude", processId: 1 });
  assert.equal(view.pollInterval({ status: "idle", address: conv.address }), 500);
  assert.equal(view.pollInterval({ status: "working", address: conv.address }), 100);
  assert.equal(view.pollInterval({ status: "blocked", address: conv.address }), 100);
});

await test("a moving transcript window retains the message being read while dropping older rows", () => {
  for (const mode of ["reading", "at top", "following", "different session"]) {
    const view = new Chat();
    const target = { address: "t1", app: "pi", processId: 42 };
    const rows = Array.from({ length: 41 }, (_, i) => reply(String(i), "row " + i));
    const first = rows.slice(0, 40);
    const session = { id: "s", messages: first, rev: "r1", raw: {}, hasEarlier: true, processId: 42 };
    const conv = seed(view, target, { sessionId: "s", hasEarlier: true, messages: first }, { session });
    const top = mode === "at top";
    Object.assign(view, {
      currentAddress: "t1",
      stickToBottom: mode === "following",
      rowLayout: { width: 500, zoom: 1 },
      rowHeights: new Map(rows.map((row) => [row.id, 100])),
      scroll: { offset: () => ({ y: top ? 83 : 201 }), viewport_size: () => ({ height: 600 }) },
    });
    const cx = { notify() {}, timer: { after() {} } };
    const update = { ok: true, sessionId: "s", hasEarlier: true, rev: "r2", messages: rows.slice(1) };
    const change =
      mode === "different session"
        ? { ...update, sessionId: "new" }
        : { ...update, delta: true, dropHead: 1, keepCount: 39, messages: rows.slice(-1) };
    const result = view.sync.applySession(conv, target, { prevRev: "r1" }, change, cx);
    if (top) {
      assert.equal(result, "again");
      assert.equal(conv.session, session);
      assert.equal(conv.lane.force, true);
      assert.equal(conv.turnLimit, 80);
      view.sync.applySession(conv, target, {}, { ...update, messages: rows, hasEarlier: false }, cx);
    } else assert.equal(result, "ok");
    if (top || mode === "reading") {
      assert.equal(view.restorePosition?.messageId, top ? "0" : "1");
      assert.equal(view.restorePosition?.within, 17);
    } else assert.equal(view.restorePosition, null);
  }
});

await test("reflow anchors the visible message before replacing old row heights, including a zoom change", () => {
  const view = new Chat();
  const scroll = { offset: () => ({ y: 350 }), viewport_size: () => ({ height: 400 }) };
  Object.assign(view, {
    currentAddress: "t1",
    stickToBottom: false,
    scroll,
    rowLayout: { width: 700, zoom: 2 },
    zoom: 1,
    rowHeights: new Map([
      ["a", 200],
      ["b", 240],
    ]),
  });
  seed(view, "t1", { sessionId: "s", messages: [{ id: "a" }, { id: "b" }] });
  const cx = { notify() {} };
  view.handleRowSizeChange("a", { width: 350, height: 300 }, cx);
  view.handleRowSizeChange("b", { width: 350, height: 310 }, cx);
  assert.equal(view.restorePosition?.messageId, "b");
  assert.equal(view.restorePosition?.within, 37);
  view.restorePosition = null;
  view.handleRowSizeChange("b", { width: 350, height: 350 }, cx);
  assert.equal(view.restorePosition, null);
});

await test("shrinking the transcript across successive layouts preserves the last position before native clamping", () => {
  const view = new Chat();
  let y = 757;
  let total = 2300;
  const scroll = { offset: () => ({ y }), viewport_size: () => ({ height: 300 }), content_size: () => ({ height: total }) };
  Object.assign(view, {
    currentAddress: "t1",
    stickToBottom: false,
    scroll,
    rowLayout: { width: 260, zoom: 1 },
    zoom: 1,
    rowHeights: new Map([
      ["a", 700],
      ["b", 900],
      ["c", 500],
    ]),
  });
  seed(view, "t1", { sessionId: "s", messages: [{ id: "a" }, { id: "b" }, { id: "c" }] });
  const cx = { notify() {} };
  view.syncScroll();
  y = 480;
  total = 780;
  view.handleRowSizeChange("a", { width: 410, height: 240 }, cx);
  assert.equal(view.restorePosition?.messageId, "b");
  assert.equal(view.restorePosition?.within, 19);
  view.syncScroll();
  assert.equal(view.stickToBottom, false);
  Object.assign(view, { restorePosition: null, scrollLockUntil: Date.now() + 600 });
  y = 312;
  view.handleRowSizeChange("a", { width: 660, height: 130 }, cx);
  assert.equal(view.restorePosition?.messageId, "b");
  assert.equal(view.restorePosition?.within, 19);
  Object.assign(view, { restorePosition: null });
  view.handleRowSizeChange("a", { width: 660, height: 109 }, cx);
  assert.equal(view.restorePosition?.messageId, "b");
  assert.equal(view.restorePosition?.within, 19);
  view.handleScrollWheel({ delta_lines: { y: 2 } }, cx);
  y = 71;
  view.handleRowSizeChange("a", { width: 825, height: 125 }, cx);
  assert.equal(view.restorePosition?.messageId, "a");
  assert.equal(view.restorePosition?.within, 51);
});

await test("leaving a preview before the full transcript arrives cannot replace the original reading position", () => {
  const view = new Chat();
  const anchor = { sessionId: "s", messageId: "original", within: 21, height: 650, viewport: 390 };
  seed(view, "t1", { sessionId: "s", messages: [reply("tail", "Latest reply")] }, { readingPosition: anchor });
  Object.assign(view, {
    currentAddress: "t1",
    stickToBottom: false,
    restorePosition: anchor,
    scroll: { offset: () => ({ y: 21 }), viewport_size: () => ({ height: 390 }) },
    rowLayout: { width: 640, zoom: 1 },
    rowHeights: new Map([["tail", 420]]),
    composer: { value: () => "", selected_range: () => ({ start: 0, end: 0 }), set_value() {} },
    draftStore: new ComposerState(null),
  });
  view.switchTarget("t2", {});
  view.switchTarget("t1", {});
  assert.deepEqual(view.restorePosition, anchor);
});

await test("opening a long action keeps the header in view even when a jump to the latest reply was pending", () => {
  const view = new Chat();
  let jumps = 0;
  const keys = new Set<string>();
  const cx = { notify() {} };
  Object.assign(view, {
    currentAddress: "t1",
    lastRowCount: 2,
    stickToBottom: true,
    pendingScrollBottom: true,
    scrollToBottomNow: () => jumps++,
  });
  seed(view, "t1", { messages: [{ id: "reply" }] });
  view.toggleSection(keys, "detail", false, cx);
  view.handleRowSizeChange("reply", { height: 1400 }, cx);
  assert.ok(keys.has("detail"));
  assert.equal(view.stickToBottom, false);
  assert.equal(jumps, 0);
  view.stickToBottom = true;
  view.toggleSection(keys, "detail", true, cx);
  assert.equal(keys.has("detail"), false);
  assert.equal(view.stickToBottom, true);
});

await test("mounting Markdown preserves the old height through the controls-only frame and discards stale measurements", () => {
  const view = new Chat();
  const visible = new Map([["long", 36000]]);
  const measured: number[] = [],
    timers: Tick[] = [];
  Object.assign(view, {
    currentAddress: "t1",
    viewportHeight: 800,
    zoom: 1,
    rowWindow: { visible },
    handleRowSizeChange: (_id: string, size: { height: number }) => measured.push(size.height),
  });
  seed(view, "t1", { sessionId: "s", messages: [{ id: "long" }] });
  const cx = { notify() {}, timer: { after: (_ms: number, tick: Tick) => timers.push(tick) } };
  const measure = (height: number) => view.measureMessage("long", { width: 700, height }, cx);
  measure(64);
  assert.deepEqual(measured, []);
  measure(36320);
  required(timers.shift())(cx);
  assert.deepEqual(measured, [36320]);
  measure(5400);
  required(timers.shift())(cx);
  assert.deepEqual(measured, [36320, 5400]);
  measure(64);
  visible.clear();
  required(timers.shift())(cx);
  visible.set("long", 36000);
  measure(64);
  view.currentAddress = "t2";
  required(timers.shift())(cx);
  assert.deepEqual(measured, [36320, 5400]);
});

await test("row measurements during one frame coalesce into a single notify", () => {
  const view = new Chat();
  Object.assign(view, { currentAddress: "t1", rowHeights: new Map(), lastRowCount: 2, stickToBottom: true, scrollToBottomNow() {} });
  seed(view, "t1", { messages: [] });
  let notified = 0;
  const timers: { ms: number; fn: Tick }[] = [];
  const cx = {
    notify() {
      notified++;
    },
    timer: { after: (ms: number, fn: Tick) => timers.push({ ms, fn }) },
  };
  for (let i = 0; i < 15; i++) view.handleRowSizeChange(`m-${i}`, { height: 100 + i }, cx);
  assert.equal(notified, 0);
  assert.equal(timers.length, 1);
  required(timers[0]).fn(cx);
  assert.equal(notified, 1);
});

await test("an oversized hidden transcript keeps its tail and requests the previously expanded page in full", () => {
  const target = { address: "remote/t4", app: "pi", status: "idle", processId: 56 };
  const { conv, sync, cx } = harness(target);
  const rows = [reply("first", "🌼".repeat(210000)), reply("last", "Still here")];
  const response = { ok: true, sessionId: "s", sessionPath: "/s.jsonl", rev: "v1", messages: rows };
  conv.turnLimit = 80;
  sync.applySession(conv, target, {}, response, cx);
  conv.watch = { paths: ["/s.jsonl"], sig: "current" };
  conv.compactHistory();
  assert.deepEqual(conv.entry.messages, [rows[1]]);
  assert.equal(conv.entry.sessionId, "s");
  assert.deepEqual(conv.watch, { paths: ["/s.jsonl"], sig: null });
  const lookup = sync.lookupFor(conv, target, false);
  assert.equal(lookup.maxTurns, 80);
  assert.equal(lookup.prevRev, null);
  assert.equal(lookup.allowDelta, false);
  assert.equal(sync.applySession(conv, target, lookup, { ok: true, sessionId: "s", unchanged: true }, cx), "again");
  assert.equal(mergeSessionMessages(conv.session, { ...response, delta: true, dropHead: 0, keepCount: 1 }, null), null);
  assert.equal(sync.applySession(conv, target, lookup, response, cx), "ok");
  assert.deepEqual(conv.entry.messages, rows);
  assert.equal(sync.lookupFor(conv, target, false).allowDelta, true);
});

await test("a hidden conversation is loaded once in the background, and the visible one is left to its lane", async () => {
  const target = { address: "t9", app: "claude", status: "idle", processId: 9, cwd: "/repo", rows: 3 };
  let visible = false;
  const { conv, sync, tasks, cx } = harness(target, { visible: () => visible });
  const reads: string[][] = [],
    payloads: Payload[] = [];
  const fixture: Host = {
    hc: async (args: string[]) => {
      reads.push(args);
      return { code: 0, stdout: JSON.stringify({ text: "> waiting" }) };
    },
    exec: python((payload) => {
      payloads.push(payload);
      return { ok: true, sessionId: "s9", sessionPath: "/s9.jsonl", sessionDir: "/", rev: "r1", messages: [reply("a", "Earlier answer")] };
    }),
  };
  Object.assign(globalThis, { fixture });
  await sync.prefetch(conv, target, cx);
  await Promise.all(tasks);
  // No attached view: the screen comes from the core, then one transcript read.
  assert.equal(reads.length, 1);
  assert.equal(payloads.length, 1);
  assert.equal(conv.screen.rawText, "> waiting");
  assert.equal(required(payloads[0]).cwd, "/repo");
  assert.equal(required(payloads[0]).watch, undefined);
  assert.equal(conv.lane.running, false);
  assert.deepEqual(
    conv.entry.messages.map((m) => m.id),
    ["a"],
  );
  assert.equal(conv.screenRead.key, null, "the first visible poll parses the screen again");

  visible = true;
  await sync.prefetch(conv, target, cx);
  assert.equal(reads.length, 1);
  assert.equal(payloads.length, 1);
});

await test("a hidden history read yields between row batches and drops pages if the terminal changes or becomes visible", async () => {
  for (const change of ["none", "visible", "replacement", "resize", "reflow"]) {
    const target = { address: "t3", app: "claude", status: "idle", processId: 3, cwd: "/repo", rows: 3, cols: 200, turn: 1 };
    let visible = false;
    const { conv, sync, tasks, cx } = harness(target, { visible: () => visible });
    const rows = Array.from({ length: 371 }, (_, i) => ({ cells: [{ text: "line" + i }], wrapped: i === 127 }));
    let pauses = 0,
      pages = 0;
    runtime.fixture = {
      terminalRows: (_addr, from, count) => {
        if (count) pages++;
        return { total: rows.length, rows: rows.slice(from, from + count) };
      },
      hc: () => ({ code: 0, stdout: JSON.stringify({ text: "current screen" }) }),
      exec: python(() => ({ ok: true, sessionId: "s", sessionPath: "/s", sessionDir: "/", rev: "1", messages: [reply("a", "ok")] })),
    };
    cx.sleep = async () => {
      if (!pages || pauses++) return;
      if (change === "visible") visible = true;
      if (change === "replacement") conv.alive = false;
      if (change === "resize") target.cols--;
      if (change === "reflow") rows.shift();
    };
    await sync.prefetch(conv, target, cx);
    await Promise.all(tasks);
    if (change === "none") {
      assert.ok(pauses >= 2);
      assert.match(conv.screen.rawText, /line127line128\nline129/);
      assert.match(conv.screen.rawText, /line370$/);
    } else if (change === "reflow") assert.equal(conv.screen.rawText, "current screen");
    else {
      assert.equal(pages, 1, change);
      assert.equal(conv.screen, null, change);
    }
  }
});

await test("other agents are loaded one at a time, skipping shells and the shown chat, and again after a status report", async () => {
  const view = new Chat();
  const records = {
    t1: { address: "t1", app: "claude", isAgent: true, processId: 1, seq: 4 },
    t2: { address: "t2", app: "codex", isAgent: true, processId: 2, seq: 7 },
    t3: { address: "t3", app: "", isAgent: false, processId: 3, seq: 0 },
    t4: { address: "t4", app: "pi", isAgent: true, processId: 4, seq: 1 },
  };
  Object.assign(view, {
    currentAddress: "t1",
    liveData: () => ({ terminals: Object.keys(records).map((address) => ({ address })) }),
    buildTargetRecord: (address: keyof typeof records) => records[address],
    isConversationTarget: (target: { isAgent: boolean }) => target.isAgent,
  });
  const loaded: unknown[] = [];
  let release: (() => void) | undefined;
  view.sync.prefetch = async (conv, target) => {
    loaded.push([conv.address, target.seq]);
    await new Promise<void>((done) => {
      release = done;
    });
  };
  const tasks: Promise<void>[] = [];
  const cx = { spawn: (fn: Task) => tasks.push(fn(cx)) };
  view.prefetchHidden(cx);
  view.prefetchHidden(cx);
  assert.deepEqual(loaded, [["t2", 7]]);
  required(release)();
  await tasks.shift();
  view.prefetchHidden(cx);
  required(release)();
  await tasks.shift();
  view.prefetchHidden(cx);
  assert.deepEqual(loaded, [
    ["t2", 7],
    ["t4", 1],
  ]);
  records.t2.seq = 8;
  view.prefetchHidden(cx);
  assert.deepEqual(loaded, [
    ["t2", 7],
    ["t4", 1],
    ["t2", 8],
  ]);
  assert.equal(view.store.get("t1"), null, "the shown chat is bound by render, not by the prefetch");
});

await test("a full prefetch cache keeps the shown agent alive and stops rereading unchanged terminals", async () => {
  const view = new Chat();
  const agents = Array.from({ length: 80 }, (_, i) => ({
    address: "t" + i,
    app: "pi",
    isAgent: true,
    processId: i + 1,
    seq: 1,
  }));
  let terminals = agents;
  const active = required(agents[0]);
  const { conv } = view.store.sync(active);
  const loaded: string[] = [];
  let snapshots = 0;
  Object.assign(view, {
    currentAddress: active.address,
    liveData: () => {
      snapshots++;
      return { terminals, agents, spaces: [], panes: [], focused: null };
    },
    isConversationTarget: () => true,
  });
  view.sync.prefetch = async (conv) => {
    loaded.push(conv.address);
  };
  const tasks: Promise<void>[] = [];
  const cx = { spawn: (fn: Task) => tasks.push(fn(cx)) };
  for (let i = 0; i < 90; i++) {
    view.prefetchHidden(cx);
    await Promise.all(tasks.splice(0));
  }
  assert.ok(conv.alive);
  assert.equal(view.store.get(active.address), conv);
  assert.equal(loaded.length, 63);
  assert.equal(snapshots, 90);
  terminals = [active, required(agents.at(-1))];
  view.prefetchHidden(cx);
  await Promise.all(tasks);
  assert.equal(loaded.at(-1), "t79");
  assert.equal(view.store.get("t1"), null);
});

await test("switching terminals replaces the view's previous feed without taking over a second view", async () => {
  const target = { address: "lab/t1", app: "claude", status: "idle", cwd: "/repo" };
  let visible = false;
  const feeds: NonNullable<Payload["feed"]>[] = [];
  runtime.fixture = {
    exec: python((payload) => {
      if (payload.feed) {
        feeds.push(payload.feed);
        visible = false;
        return { ok: true, feedEnded: true };
      }
      return {
        ok: true,
        sessionId: target.address,
        sessionPath: "/s.jsonl",
        rev: "r",
        messages: [reply("a", "Hi")],
        watchSig: "sig",
        watchPaths: ["/s.jsonl"],
        stateDir: "/home/u/.state",
      };
    }),
  };
  const hooks = { visible: () => visible, readTextFile: async () => null };
  const show = async (view: ReturnType<typeof harness>) => {
    visible = true;
    view.sync.requestRead(new Conversation(target), view.cx);
    await view.tasks.at(-1);
    await Promise.all(view.tasks);
  };
  const chat = harness(target, hooks);
  await show(chat);
  target.address = "lab/t2";
  await show(chat);
  await show(harness(target, hooks));
  assert.equal(feeds.length, 3);
  const first = required(feeds[0]);
  const second = required(feeds[1]);
  assert.equal(first.key, second.key);
  assert.notEqual(first.id, second.id);
  assert.notEqual(second.key, required(feeds[2]).key);
});

await test("quiet remote transcripts avoid repeated reads and wake on local status or visibility changes", async () => {
  for (const [address, head] of [
    ["lab/t1", null],
    ["lab/t1", JSON.stringify({ id: "head", seq: 0 })],
    ["t1", null],
  ] as const) {
    const target = { address, app: "pi", status: "idle", processId: 42, cwd: "/repo" };
    let visible = true;
    let release = () => {};
    const reads: number[] = [],
      intervals: number[] = [];
    const { conv, sync, tasks } = harness(target, {
      visible: () => visible,
      readTextFile: async () => {
        reads.push(intervals.length);
        return head;
      },
    });
    runtime.fixture = {
      exec: python((payload) => {
        if (payload.feed)
          return new Promise((resolve) => {
            release = () => resolve({ ok: true, feedEnded: true });
          });
        return {
          ok: true,
          sessionId: "s",
          sessionPath: "/s.jsonl",
          stateDir: "/state",
          rev: "r1",
          messages: [reply("r1", "First")],
          watchSig: "sig",
          watchPaths: ["/s.jsonl"],
        };
      }),
    };
    const cx = {
      spawn: (fn: Task) => tasks.push(fn(cx)),
      notify() {},
      sleep: async (ms: number) => {
        intervals.push(ms);
        if (intervals.length === 5) target.status = "working";
        if (intervals.length === 7) {
          visible = false;
          release();
        }
      },
    };
    sync.requestRead(conv, cx);
    await Promise.all(tasks);
    assert.deepEqual(reads, address === "lab/t1" ? [0, 1, 5, 6] : [0, 1, 2, 3, 4, 5, 6]);
    assert.ok(required(intervals.at(-1)) < required(intervals[0]));
    assert.equal(conv.lane.running, false);
  }
});

await test("a shown transcript follows its feed in order, restarts it on a broken chain and falls back when it cannot run", async () => {
  const target = { address: "lab/t1", app: "claude", status: "working", processId: 42, cwd: "/repo" };
  let visible = true;
  const files = new Map(),
    reads: [string, string][] = [];
  const readTextFile = async (path: string, options: { on: string }) => {
    reads.push([path, options.on]);
    return files.get(path) ?? null;
  };
  const { conv, sync, tasks } = harness(target, { visible: () => visible, readTextFile });
  const sleeps: (() => void)[] = [];
  const cx = { spawn: (fn: Task) => tasks.push(fn(cx)), notify() {}, sleep: () => new Promise<void>((resolve) => sleeps.push(resolve)) };
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  const feeds: { payload: Payload; end: () => void }[] = [],
    longPolls: Payload[] = [];
  const fixture: Host = {
    exec: python((payload) => {
      if (payload.feed) return new Promise((resolve) => feeds.push({ payload, end: () => resolve({ ok: true, feedEnded: true }) }));
      if (payload.watch?.timeoutMs) {
        longPolls.push(payload);
        visible = false;
        return { ok: true, idle: true, watchSig: "sig-2", watchPaths: ["/s.jsonl"] };
      }
      return {
        ok: true,
        sessionId: "s",
        sessionPath: "/s.jsonl",
        rev: "r1",
        messages: [reply("a", "Hi")],
        watchSig: "sig-1",
        watchPaths: ["/s.jsonl"],
        stateDir: "/home/u/.state",
      };
    }),
  };
  Object.assign(globalThis, { fixture });
  const publish = (entries: ({ seq: number } & Record<string, unknown>)[], inline = false) => {
    const { id } = required(required(feeds.at(-1)).payload.feed);
    files.set(`/home/u/.state/feed-${required(required(feeds.at(-1)).payload.feed).key}.log`, JSON.stringify({ id, entries }));
    files.set(
      `/home/u/.state/feed-${required(required(feeds.at(-1)).payload.feed).key}.head`,
      JSON.stringify({ id, ...(inline ? { entries } : {}), seq: required(entries.at(-1)).seq }),
    );
  };
  sync.requestRead(conv, cx);
  await settle();
  assert.equal(feeds.length, 1);
  assert.deepEqual(required(feeds[0]).payload.watch, { paths: ["/s.jsonl"], sig: "sig-1", timeoutMs: 0 });
  assert.equal(required(feeds[0]).payload.prevRev, "r1");
  assert.deepEqual(required(reads.at(-1))[1], "lab");

  publish(
    [
      {
        seq: 1,
        prevRev: "r1",
        result: { ok: true, delta: true, sessionId: "s", rev: "r2", dropHead: 0, keepCount: 1, messages: [reply("b", "More")] },
      },
    ],
    true,
  );
  required(sleeps.shift())();
  await settle();
  assert.deepEqual(
    conv.entry.messages.map((m) => m.id),
    ["a", "b"],
  );
  assert.ok(!reads.some(([path]) => path.endsWith(".log")), "a log inlined in the head is not read again");

  // A delta read against another revision would drop rows; the lane starts a feed from its own state instead.
  publish([
    { seq: 2, prevRev: "r9", result: { ok: true, delta: true, sessionId: "s", rev: "r3", dropHead: 0, keepCount: 0, messages: [] } },
  ]);
  required(sleeps.shift())();
  await settle();
  assert.deepEqual(
    conv.entry.messages.map((m) => m.id),
    ["a", "b"],
  );
  assert.equal(feeds.length, 2);
  assert.equal(required(feeds[1]).payload.prevRev, "r2");
  assert.notEqual(required(required(feeds[1]).payload.feed).id, required(required(feeds[0]).payload.feed).id);

  // A feed that ends before publishing anything is not retried for this conversation.
  required(feeds[1]).end();
  await settle();
  required(sleeps.shift())();
  await settle();
  assert.equal(conv.lane.noFeed, true);
  assert.equal(longPolls.length, 1);
  assert.equal(required(required(longPolls[0]).watch).sig, "sig-1");
  assert.equal(feeds.length, 2);
  for (const feed of feeds) feed.end();
});

await test("an update too large for a feed reads the current revision directly, then resumes the feed", async () => {
  const target = { address: "lab/t1", app: "pi", status: "working", processId: 42, cwd: "/repo" };
  let visible = true;
  const { conv, sync, cx, tasks } = harness(target, { visible: () => visible, readTextFile: async () => null });
  const calls: Payload[] = [];
  runtime.fixture = {
    exec: python((payload) => {
      calls.push(payload);
      if (calls.length === 4 || payload.watch?.timeoutMs) visible = false;
      if (payload.feed) return { ok: true, feedEnded: true, needsRead: true };
      const rev = calls.length === 1 ? "r1" : "r2";
      return {
        ok: true,
        sessionId: "s",
        sessionPath: "/s.jsonl",
        stateDir: "/state",
        rev,
        messages: [reply(rev, "Answer " + rev)],
        watchSig: "sig-" + rev,
        watchPaths: ["/s.jsonl"],
      };
    }),
  };
  sync.requestRead(conv, cx);
  await Promise.all(tasks);
  assert.deepEqual(
    calls.map(({ feed, prevRev, watch }) => [Boolean(feed), prevRev, watch?.sig]),
    [
      [false, null, undefined],
      [true, "r1", "sig-r1"],
      [false, "r1", null],
      [true, "r2", "sig-r2"],
    ],
  );
  assert.ok(!conv.lane.noFeed);
  assert.equal(conv.session?.rev, "r2");
  assert.deepEqual(
    conv.entry.messages.map((m) => m.id),
    ["r2"],
  );
});

await test("a feed entry that arrives while a forced read is in flight cannot discard that read", async () => {
  const target = { address: "lab/t1", app: "claude", status: "working", processId: 42, cwd: "/repo" };
  const files = new Map();
  let releaseHead: (value: string | null) => void = () => {};
  let holdHead = false;
  const readTextFile = (path: string) => {
    if (holdHead && path.endsWith(".head")) return new Promise<string | null>((resolve) => (releaseHead = resolve));
    return Promise.resolve(files.get(path) ?? null);
  };
  const { conv, sync, tasks } = harness(target, { readTextFile });
  const sleeps: (() => void)[] = [];
  const cx = { spawn: (fn: Task) => tasks.push(fn(cx)), notify() {}, sleep: () => new Promise<void>((resolve) => sleeps.push(resolve)) };
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  let releaseForce: (value: unknown) => void = () => {};
  const forceRead = new Promise((resolve) => {
    releaseForce = resolve;
  });
  const feeds: { payload: Payload; end: () => void }[] = [];
  const fixture: Host = {
    exec: python((payload) => {
      if (payload.feed) return new Promise((resolve) => feeds.push({ payload, end: () => resolve({ ok: true, feedEnded: true }) }));
      if (payload.prevRev === null && conv.session) return forceRead;
      return {
        ok: true,
        sessionId: "s",
        sessionPath: "/s.jsonl",
        rev: "r1",
        messages: [reply("a", "Hi")],
        watchSig: "sig-1",
        watchPaths: ["/s.jsonl"],
        stateDir: "/home/u/.state",
      };
    }),
  };
  Object.assign(globalThis, { fixture });
  sync.requestRead(conv, cx);
  await settle();
  assert.equal(feeds.length, 1);
  assert.equal(sleeps.length, 1);
  assert.deepEqual(
    conv.entry.messages.map((m) => m.id),
    ["a"],
  );

  // The next head read is already in flight when the forced reload starts.
  holdHead = true;
  required(sleeps.shift())();
  await settle();
  sync.requestRead(conv, cx, true);
  await settle();
  const { id, key } = required(required(feeds[0]).payload.feed);
  const staleHead = JSON.stringify({
    id,
    seq: 1,
    entries: [
      {
        seq: 1,
        prevRev: "r1",
        result: { ok: true, delta: true, sessionId: "s", rev: "r2", dropHead: 0, keepCount: 1, messages: [reply("stale", "Old")] },
      },
    ],
  });
  files.set(`/home/u/.state/feed-${key}.head`, staleHead);
  holdHead = false;
  releaseHead(staleHead);
  await settle();
  assert.deepEqual(
    conv.entry.messages.map((m) => m.id),
    ["a"],
    "the feed entry waits for the forced read instead of taking its place",
  );
  releaseForce({
    ok: true,
    sessionId: "s",
    sessionPath: "/s.jsonl",
    rev: "r9",
    messages: [reply("fresh", "Reloaded")],
    watchSig: "sig-1",
    watchPaths: ["/s.jsonl"],
    stateDir: "/home/u/.state",
  });
  await settle();
  assert.deepEqual(
    conv.entry.messages.map((m) => m.id),
    ["fresh"],
  );
  required(feeds[0]).end();
  while (sleeps.length) required(sleeps.shift())();
  await settle();
  assert.deepEqual(
    conv.entry.messages.map((m) => m.id),
    ["fresh"],
    "the same feed entry does not replace the forced read once it lands",
  );
});

await test("a full feed page that was already pending does not replace a forced read", async () => {
  const target = { address: "lab/t1", app: "claude", status: "working", processId: 42, cwd: "/repo" };
  const files = new Map();
  let releaseHead: (value: string | null) => void = () => {};
  let holdHead = false;
  const readTextFile = (path: string) => {
    if (holdHead && path.endsWith(".head")) return new Promise<string | null>((resolve) => (releaseHead = resolve));
    return Promise.resolve(files.get(path) ?? null);
  };
  const { conv, sync, tasks } = harness(target, { readTextFile });
  const sleeps: (() => void)[] = [];
  const cx = { spawn: (fn: Task) => tasks.push(fn(cx)), notify() {}, sleep: () => new Promise<void>((resolve) => sleeps.push(resolve)) };
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  let releaseForce: (value: unknown) => void = () => {};
  const forceRead = new Promise((resolve) => {
    releaseForce = resolve;
  });
  const feeds: { payload: Payload; end: () => void }[] = [];
  const fixture: Host = {
    exec: python((payload) => {
      if (payload.feed) return new Promise((resolve) => feeds.push({ payload, end: () => resolve({ ok: true, feedEnded: true }) }));
      if (payload.prevRev === null && conv.session) return forceRead;
      return {
        ok: true,
        sessionId: "s",
        sessionPath: "/s.jsonl",
        rev: "r1",
        messages: [reply("a", "Hi")],
        watchSig: "sig-1",
        watchPaths: ["/s.jsonl"],
        stateDir: "/home/u/.state",
      };
    }),
  };
  Object.assign(globalThis, { fixture });
  sync.requestRead(conv, cx);
  await settle();
  holdHead = true;
  required(sleeps.shift())();
  await settle();
  sync.requestRead(conv, cx, true);
  await settle();
  const { id, key } = required(required(feeds[0]).payload.feed);
  const staleHead = JSON.stringify({
    id,
    seq: 1,
    entries: [{ seq: 1, prevRev: "r1", result: { ok: true, sessionId: "s", rev: "r2", messages: [reply("stale", "Old")] } }],
  });
  files.set(`/home/u/.state/feed-${key}.head`, staleHead);
  holdHead = false;
  releaseHead(staleHead);
  await settle();
  assert.deepEqual(
    conv.entry.messages.map((m) => m.id),
    ["a"],
    "the full page waits for the forced read",
  );
  releaseForce({
    ok: true,
    sessionId: "s",
    sessionPath: "/s.jsonl",
    rev: "r9",
    messages: [reply("fresh", "Reloaded")],
    watchSig: "sig-1",
    watchPaths: ["/s.jsonl"],
    stateDir: "/home/u/.state",
  });
  await settle();
  assert.deepEqual(
    conv.entry.messages.map((m) => m.id),
    ["fresh"],
  );
  required(feeds[0]).end();
  while (sleeps.length) required(sleeps.shift())();
  await settle();
  assert.deepEqual(
    conv.entry.messages.map((m) => m.id),
    ["fresh"],
    "the pending full page does not replace the forced read once it lands",
  );
});
