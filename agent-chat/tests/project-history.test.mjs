import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { indexProjectHistory, visitedProjectChats } from "../mods/agent-chat/history/history-index.js";
import { loadNativeView, setEntry } from "./native-view.mjs";

const Chat = await loadNativeView(`
  export class View {}
  export let div, svg, image, TextView, TextareaState, Textarea, h_flex, v_flex, ScrollHandle, Input, InputState,
    pickFiles, knownAgents, checking, focused, layout, theme, window, settings, closeOverlay, nextCommand;
  export const props = () => ({}), agents = () => [], spaces = () => globalThis.visited.spaces,
    terminals = () => globalThis.visited.terms, panes = () => globalThis.visited.panes,
    hc = args => globalThis.visited.hc(args), run = (cmd, args) => globalThis.visited.focus.push([cmd, args.pane]),
    exec = (_bin, args, opts) => globalThis.visited.exec(args, opts);
`);

function fixture() {
  const cache = new Map(), panes = [], terms = [];
  const spaces = [{ id: "space", machine: "box", tabs: [{ id: "tab" }] }];
  function add(address, sessionId, cwd = "/repo/sub", worktreeRoot = "/repo") {
    const n = cache.size + 1, pid = 40 + n;
    panes.push({ pane: "p" + n, terminal: address, tab: "tab", cwd });
    terms.push({ address, created_ms: 1, foreground: { name: "claude", argv: ["claude"], pid, cwd } });
    const messages = [{ role: "user", id: "u-0", text: "match " + address }];
    cache.set(address, { source: "session", processId: pid, sessionId, worktreeRoot, historyPane: "p" + n,
      sessionTitle: "Repeated title", sessionRev: "rev", sessionMessages: messages, messages,
      sessionLookup: { agent: "claude", pid, cwd, createdMs: 1, termMeta: { fgName: "claude", fgArgv: ["claude"] } } });
  }
  add("box/t1", "one");
  add("box/t2", "two", "/repo/other");
  const list = () => visitedProjectChats("box/t1", cache, panes, terms, spaces);
  return { add, cache, panes, terms, spaces, list };
}

test("open chat search stays inside the current machine, space and worktree and counts each session once", () => {
  const f = fixture();
  f.add("box/t3", "one");
  f.add("box/t4", "another worktree", "/repo/nested", "/repo/nested");
  f.add("another/t5", "remote");
  f.add("box/t6", "replaced");
  f.terms.at(-1).foreground.pid++;
  f.add("box/t7", "another space");
  f.panes.at(-1).tab = "other-tab";
  f.add("box/t8", "terminal replaced by a shell");
  f.terms.at(-1).foreground.name = "bash";
  f.terms.at(-1).foreground.argv = ["bash"];
  f.add("box/t9", "closed pane");
  f.panes.pop();
  const chats = f.list();
  assert.deepEqual(chats.map(c => c.address), ["box/t1", "box/t2"]);
  assert.notEqual(chats[0].label, chats[1].label);
  const hits = indexProjectHistory(chats, "match").page(0).rows;
  assert.equal(hits.length, 2);
  assert.notEqual(hits[0].id, hits[1].id);
  assert.deepEqual(hits.map(hit => hit.messageId), ["u-0", "u-0"]);
  f.panes.splice(1, 1);
  assert.deepEqual(f.list(), []);
});

const extractor = readFileSync(new URL("../mods/agent-chat/agents/session-extractor.js", import.meta.url), "utf8")
  .split("const SESSION_EXTRACTOR_PY = String.raw" + String.fromCharCode(96))[1].split(String.fromCharCode(96) + ";")[0];

test("a selected project hit verifies the native session before focusing, then reveals only the freshly read target", async () => {
  for (const stale of ["", "remote session", "replaced pane", "changed text", "after focus"]) {
    const f = fixture(), source = "box/t1", target = "box/t2", focus = [], tasks = [], timers = [], scrolled = [];
    const entry = f.cache.get(target);
    const native = f.terms[1];
    const cx = { notify() {}, spawn: fn => tasks.push(fn(cx)), timer: { after: (ms, fn) => timers.push([ms, fn]) } };
    globalThis.visited = { ...f, focus,
      hc: async args => ({ code: 0, stdout: JSON.stringify(args[0] === "get" ? { ...native, status: { state: "idle", app: "claude" } } : { text: "> " }) }),
      exec: async (args, opts) => {
        assert.equal(opts.on, "box");
        if (args.includes("inspect")) return { code: 0, stdout: JSON.stringify({ source: extractor, digest: "test" }) };
        if (!args.includes("run")) return { code: 0, stdout: "3.15" };
        assert.equal(JSON.parse(args.at(-1)).verifyProject, true);
        if (stale === "replaced pane") f.panes[1].pane = "different";
        return { code: 0, stdout: JSON.stringify({ ok: true, sessionId: stale === "remote session" ? "elsewhere" : entry.sessionId,
          worktreeRoot: "/repo", messages: stale === "changed text" ? [{ role: "user", id: "u-0", text: "uncorrelated" }] : entry.messages }) };
      } };
    const view = Object.assign(new Chat(), { currentAddress: source, historyOpen: true,
      expandedActivities: new Set(), expandedDetails: new Set(), scrollSettleGen: 0,
      history: { project: true, close() { this.project = false; }, open() { this.project = false; }, input: { value: () => "match", set_value() {}, focus() {} } },
      rememberReadingPosition() {}, saveCurrentDraft() {}, outbox: { pause() {} }, review: { close() {} },
      launcher: { leaveHandoff() {} }, draftStore: { draft: () => null }, composer: { set_value() {} },
      rowHeights: new Map(),
      buildTargetRecord: address => ({ address, app: "claude", processId: entry.processId }),
      resolveActiveTarget: () => ({ active: { address: view.currentAddress } }), isConversationTarget: () => true,
      scroll: { scroll_to_item: n => scrolled.push(n) } });
    for (const [address, cached] of f.cache) setEntry(view, address, cached);
    const row = indexProjectHistory(f.list(), "match").page(0).rows.find(hit => hit.chatAddress === target);
    view.projectHistoryJump(row, cx);
    await Promise.all(tasks);
    if (["remote session", "replaced pane", "changed text"].includes(stale)) {
      assert.deepEqual(focus, [], stale);
      assert.equal(view.pendingHistoryJump, null);
      assert.match(view.history.projectError, /changed|available/);
      continue;
    }
    assert.deepEqual(focus, [["pane.focus", "p2"]]);
    assert.equal(view.pendingHistoryJump.focusRequested, true);
    assert.equal(view.findHit, undefined);
    view.switchTarget(target, cx);
    view.finishProjectHistoryJump(stale ? "another session" : entry.sessionId, cx);
    for (const [ms, fn] of timers) if (ms === 60) fn(cx);
    assert.deepEqual(scrolled, stale ? [] : [0]);
    if (!stale) {
      assert.equal(view.findHit.hit.source, "match box/t2");
      assert.equal(view.history.project, false);
      assert.equal(view.history.openedHit.messageId, "u-0");
    }
  }
  delete globalThis.visited;
});
