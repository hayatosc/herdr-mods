import { required } from "./required.ts";
import type { Task, Tick, Target, SyncModule, ConversationModule, Payload } from "./native-types.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { inflateSync } from "node:zlib";
import { loadNativeView, seed } from "./native-view.ts";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.ts";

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

const { ConversationSync }: SyncModule = await import(new URL("../mods/agent-chat/core/sync.ts", import.meta.url).href);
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

await test("the view polls quickly only while the agent works or waits for input", () => {
  const view = new Chat();
  const conv = seed(view, { address: "t1", app: "claude", processId: 1 });
  assert.equal(view.pollInterval({ status: "idle", address: conv.address }), 500);
  assert.equal(view.pollInterval({ status: "working", address: conv.address }), 100);
  assert.equal(view.pollInterval({ status: "blocked", address: conv.address }), 100);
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
