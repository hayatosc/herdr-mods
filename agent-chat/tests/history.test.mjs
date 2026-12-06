import test from "node:test";
import assert from "node:assert/strict";
import { findHistoryPage, HISTORY_PAGE_SIZE } from "../mods/agent-chat/history/history-index.js";
import { loadNativeView } from "./native-view.mjs";

const transcript = [
  { role: "user", id: "u0", text: "Check the CLI", attachments: [{ name: "draft.patch" }] },
  { role: "assistant", id: "a0", blocks: [
    { kind: "markdown", text: "İstanbul: run [lint]." },
    { kind: "activities", items: [{ title: "Run lint", result: { status: "failed", text: "Missing biome.json" },
      patch: { file: "lint.mjs", lines: ["+const rule = true;"] } }] },
    { kind: "plan", steps: [{ label: "設定を見直す", status: "in_progress" }] },
    { kind: "proposal", text: "# Make lint repeatable" },
  ] },
];

test("finds literal, case-insensitive Unicode and retains source offsets", () => {
  const [hit] = findHistoryPage(transcript, "[LINT]").rows;
  assert.equal(hit.messageId, "a0");
  assert.equal(hit.blockIndex, 0);
  assert.equal(transcript[1].blocks[0].text.slice(hit.range.start, hit.range.end), "[lint]");
  assert.equal(findHistoryPage(transcript, ".*").rows.length, 0);
});

test("finds nested and collapsed fields with reveal locations", () => {
  for (const [query, field, block] of [
    ["biome", "result", 1], ["failed", "status", 1], ["const rule", "patch", 1],
    ["lint.mjs", "patch", 1], ["設定", "steps", 2], ["repeatable", "text", 3],
    ["draft.patch", "attachments", undefined],
  ]) {
    const [hit] = findHistoryPage(transcript, query).rows;
    assert.equal(hit.field, field);
    assert.equal(hit.blockIndex, block);
    if (block === 1) assert.equal(hit.activityIndex, 0);
  }
});

test("empty turn list and nonempty results page newest first without duplicate ids", () => {
  const messages = Array.from({ length: HISTORY_PAGE_SIZE + 3 }, (_, i) =>
    ({ id: "u" + i, role: "user", text: "prompt " + i }));
  messages.push(transcript[1]);
  const first = findHistoryPage(messages, " ");
  const last = findHistoryPage(messages, "", 1);
  assert.ok(first.more);
  assert.equal(first.rows.length, HISTORY_PAGE_SIZE);
  assert.deepEqual(last.rows.map((r) => r.messageId), ["u2", "u1", "u0"]);
  assert.equal(last.more, false);
  assert.equal(findHistoryPage(transcript, "lint").rows.length, 4);
});

test("pages through repeated occurrences within a single turn and retains UTF-16 offsets", () => {
  const messages = [{ role: "assistant", id: "a", blocks: [
    { kind: "markdown", text: "🌱a".repeat(HISTORY_PAGE_SIZE + 1) },
    { kind: "activities", items: [{ result: { text: "alpha" } }] },
  ] }];
  const first = findHistoryPage(messages, "a");
  const last = findHistoryPage(messages, "a", 1);
  assert.equal(first.more, true);
  assert.equal(last.more, false);
  assert.deepEqual(last.rows.map(r => [r.field, r.range.start]), [
    ["text", HISTORY_PAGE_SIZE * 3 + 2], ["result", 0], ["result", 4],
  ]);
  const ids = [...first.rows, ...last.rows].map(r => r.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("search excerpts retain the whole kana or joined emoji at a clipped edge", () => {
  const read = (text, q) => findHistoryPage([{ role: "user", id: "u", text }], q).rows[0].snippet;
  assert.ok(read("xか\u3099" + "_".repeat(37) + "HIT", "hit").startsWith("…か\u3099"));
  assert.ok(read("HIT" + "_".repeat(152) + "👩‍💻tail", "hit").endsWith("👩‍💻…"));
});

test("returns a bounded excerpt at the match and handles large pasted queries", () => {
  const messages = [{ role: "user", id: "long", text: "a".repeat(20000) + " target " + "z".repeat(1000) }];
  const [hit] = findHistoryPage(messages, "target").rows;
  assert.ok(hit.snippet.includes("target"));
  assert.ok(hit.snippet.length < 160);
  assert.ok(findHistoryPage(messages, "a".repeat(1000)).tooLong);
});

const Chat = await loadNativeView(`
  export class View {}
  export let image, TextView, TextareaState, Textarea,
    agents, terminals, spaces, panes, pickFiles, knownAgents, exec, hc, checking, focused, layout, run,
    theme, window, props, settings, closeOverlay, nextCommand;
  function element() {
    const node = new Proxy({}, { get: (_target, key) => key === "when"
      ? (condition, apply) => condition ? apply(node) : node : () => node });
    return node;
  }
  export const div = element, svg = element, h_flex = element, v_flex = element, Input = { new: element };
  export const InputState = { new: () => globalThis.testHistoryInput };
  export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) };
`);

function historyView(messages, sessionId = "A") {
  const addr = "box/t1", entry = { sessionId, messages };
  const timers = [], scrolled = [];
  const view = Object.assign(new Chat(), {
    currentAddress: addr, cache: new Map([[addr, entry]]), harnessByAddress: new Map(), sessionResets: new Map(),
    expandedActivities: new Set(), expandedDetails: new Set(), historyOpen: true, scrollSettleGen: 0,
    history: { render: (_t, options) => options }, composer: { focus() {} }, scroll: { scroll_to_item: n => scrolled.push(n) },
  });
  const cx = { notify() {}, timer: { after: (_ms, fn) => timers.push(fn) } };
  const options = view.renderTurnIndex({}, { address: addr }, entry);
  return { view, addr, cx, timers, scrolled, jump: hit => options.onJump(hit.messageId, cx, hit) };
}

test("the original result and its deferred scroll cannot select reused IDs after a session switch", () => {
  const [hit] = findHistoryPage(transcript, "biome").rows;
  for (const session of ["A", null]) {
    for (const beforeClick of [true, false]) {
      const h = historyView(transcript, session);
      const replace = () => h.view.cache.set(h.addr, { sessionId: session ? "B" : null, messages: transcript.slice() });
      if (beforeClick) replace();
      h.jump(hit);
      if (beforeClick) {
        assert.ok(h.view.historyOpen);
        assert.equal(h.view.expandedActivities.size, 0);
      } else replace();
      for (const callback of h.timers) callback(h.cx);
      assert.deepEqual(h.scrolled, []);
    }
  }
});

test("a plan match opens short or long checklists at top level and inside expanded activity details", () => {
  for (const length of [2, 7]) {
    for (const nested of [false, true]) {
      const steps = Array.from({ length }, (_, i) => ({ label: "step " + i }));
      const block = nested ? { kind: "activities", items: [{ steps }] } : { kind: "plan", steps };
      const messages = [{ id: "a0", role: "assistant", blocks: [block] }];
      const h = historyView(messages);
      const blockKey = "tv-box/t1-A-a0-b0";
      const planKey = nested ? blockKey + ":i0-steps" : blockKey;
      if (length === 2) h.view.expandedDetails.add(planKey); // The user folded a default-open plan.
      h.jump(findHistoryPage(messages, "step 1").rows[0]);
      assert.equal(h.view.expandedDetails.has(planKey), length > 5);
      if (nested) {
        assert.ok(h.view.expandedActivities.has(blockKey));
        assert.ok(h.view.expandedDetails.has(blockKey + ":i0"));
      }
      h.view.cache.set(h.addr, { sessionId: "A", messages: [{ id: "u1", role: "user", text: "earlier" }, ...messages], hasEarlier: true });
      h.timers[0](h.cx);
      assert.deepEqual(h.scrolled, [2]);
    }
  }
});

const { HistoryNavigator } = await import("../mods/agent-chat/history/history-view.js");

function navigator(messages) {
  let query = "";
  const callbacks = {};
  const cx = { focus_handle: () => ({}), notify() {}, stop_propagation() {} };
  const state = globalThis.testHistoryInput = {
    on(event, fn) { callbacks[event] = fn; },
    set_value(value) { query = value; callbacks.change({}, cx); },
    value() { return query; }, focus() {}, set_selected_range(range) { this.range = range; },
  };
  const nav = new HistoryNavigator(cx);
  delete globalThis.testHistoryInput;
  nav.open("first conversation");
  const jumps = [];
  nav.options = { entry: { messages }, onJump: (id, _cx, row, keepOpen) => jumps.push({ id, row, keepOpen }) };
  return { nav, state, cx, jumps, submit: shift => callbacks.submit({ shift }, cx) };
}

test("find retains keyboard focus semantics and steps through page boundaries in both directions", () => {
  const messages = [{ role: "user", id: "u", text: "😊 find ".repeat(HISTORY_PAGE_SIZE + 1) }];
  const { nav, state, submit, jumps } = navigator(messages);
  state.set_value("find");
  for (let i = 0; i <= HISTORY_PAGE_SIZE; i++) submit(false);
  assert.equal(nav.page, 1);
  assert.equal(jumps.length, HISTORY_PAGE_SIZE + 1);
  assert.equal(new Set(jumps.map(j => j.row.id)).size, jumps.length);
  assert.ok(jumps.every(j => j.keepOpen));
  submit(false);
  assert.equal(nav.page, 0);
  assert.equal(jumps.at(-1).row.id, jumps[0].row.id);
  submit(true);
  assert.equal(nav.page, 1);
  assert.equal(jumps.at(-1).row.id, jumps.at(-3).row.id);
  nav.open("first conversation");
  assert.equal(state.value(), "find");
  assert.deepEqual(state.range, { start: 0, end: 4 });
  nav.open("another conversation");
  assert.equal(state.value(), "");
});

test("live updates keep the current find result anchored even as newer results cross a page", () => {
  const { nav, state, submit, jumps } = navigator([{ role: "user", id: "a", text: "x x" }]);
  state.set_value("x");
  submit(false);
  nav.options.entry.messages = [...nav.options.entry.messages, { role: "user", id: "b", text: "x ".repeat(25) }];
  submit(false);
  assert.equal(jumps.at(-1).id, "a");
  assert.equal(jumps.at(-1).row.range.start, 2);
  assert.equal(nav.page, 1);
});

test("empty search opens the chosen prompt and archived matches preserve the live message list", () => {
  const messages = [{ role: "user", id: "new", text: "new" }];
  const { nav, state, submit, jumps } = navigator(messages);
  submit(false);
  assert.equal(jumps[0].keepOpen, false);
  nav.options.archive = { messages: [{ role: "user", id: "old", text: "find" }] };
  state.set_value("find");
  submit(false);
  assert.equal(jumps.at(-1).id, "old");
  assert.ok(jumps.at(-1).keepOpen);
  const h = historyView(messages);
  const entry = h.view.cache.get(h.addr);
  h.view.history.input = { focus() {}, value: () => "find" };
  h.view.historyArchive = { addr: h.addr, session: entry.sessionId, query: "find", messages: nav.options.archive.messages };
  h.view.jumpToMessage(h.addr, "old", jumps.at(-1).row, h.cx, () => entry, true);
  assert.equal(h.view.historyArchive.preview.id, "old");
  assert.equal(h.view.historyOpen, true);
  assert.equal(h.timers.length, 0);
  assert.equal(entry.messages, messages);
  assert.equal(h.view.archiveFor(h.addr, { ...entry, processId: 2 }), null);
});

test("project search moves the highlight across panes and opens a chat only on explicit selection", () => {
  const messages = [{ role: "user", id: "same", text: "find" }];
  const { nav, cx, state, submit } = navigator(messages);
  const opened = [];
  Object.assign(nav.options, { openChats: ["first", "second"].map(address => ({
    key: address, address, label: address, messages,
  })), onProjectJump: hit => opened.push(hit.chatAddress) });
  state.set_value("find");
  nav.project = true;
  nav.key({ key: "down" }, cx);
  assert.deepEqual(opened, []);
  submit(false);
  assert.deepEqual(opened, ["second"]);
});

test("Enter before an archived result arrives reveals it once, and changing the query cancels the jump", () => {
  for (const cancel of [false, true]) {
    const { nav, cx, state, submit, jumps } = navigator([]);
    const timers = [];
    cx.timer = { after: (_ms, fn) => timers.push(fn) };
    nav.options = { ...nav.options, address: "t1", searchingSoon: true };
    state.set_value("old");
    submit(false);
    assert.equal(jumps.length, 0);
    nav.render({}, { ...nav.options, searchingSoon: false, archive: { messages: [{ role: "user", id: "u", text: "old" }] } }, cx);
    if (cancel) state.set_value("different");
    for (const timer of timers) timer(cx);
    assert.deepEqual(jumps.map(jump => jump.id), cancel ? [] : ["u"]);
  }
});

test("next match at the last known turn continues into older history before wrapping", () => {
  const { nav, cx, state, submit, jumps } = navigator([{ role: "user", id: "new", text: "find" }]);
  const timers = [];
  cx.timer = { after: (_ms, fn) => timers.push(fn) };
  let reads = 0;
  Object.assign(nav.options.entry, { hasEarlier: true, sessionLookup: {}, sessionId: "A" });
  Object.assign(nav.options, { address: "t1", onSearchEarlier: () => reads++ });
  state.set_value("find");
  submit(false);
  submit(false);
  assert.equal(reads, 1);
  nav.render({}, { ...nav.options, archive: { busy: true, more: true, messages: [] } }, cx);
  assert.equal(timers.length, 0);
  nav.render({}, { ...nav.options, archive: { more: false, messages: [{ role: "user", id: "old", text: "find" }] } }, cx);
  for (const callback of timers) callback(cx);
  submit(false);
  assert.deepEqual(jumps.map(jump => jump.id), ["new", "old", "new"]);
});

test("find does not reuse a revealed occurrence or a deferred Enter after a session or process switch", () => {
  const messages = [{ role: "user", id: "u-0", text: "find and find" }];
  const { nav, cx, state, submit, jumps } = navigator(messages);
  const timers = [];
  cx.timer = { after: (_ms, fn) => timers.push(fn) };
  nav.options = { ...nav.options, address: "t1", entry: { messages, sessionId: "old", processId: 1 } };
  state.set_value("find");
  submit(false);
  nav.render({}, { ...nav.options, entry: { messages, sessionId: "new", processId: 1 } }, cx);
  submit(false);
  assert.deepEqual(jumps.map(jump => jump.row.range.start), [0, 0]);
  nav.render({}, { ...nav.options, entry: { messages: [], pendingHistory: true, processId: 2 } }, cx);
  submit(false);
  nav.render({}, { ...nav.options, entry: { messages, sessionId: "resumed", processId: 2 } }, cx);
  // A second provider can resume the very same transcript in the same pane.
  nav.render({}, { ...nav.options, entry: { messages, sessionId: "resumed", processId: 3 } }, cx);
  for (const fn of timers) fn(cx);
  assert.equal(jumps.length, 2);
});

test("Enter keeps searching older pages when the first native Unicode matches have no JS occurrence", () => {
  const { nav, cx, state, submit, jumps } = navigator([]);
  const timers = [];
  cx.timer = { after: (_ms, fn) => timers.push(fn) };
  let calls = 0;
  nav.options = { ...nav.options, address: "t1", searchingSoon: true, onSearchEarlier: () => calls++,
    entry: { messages: [], hasEarlier: true, sessionId: "A" } };
  state.set_value("i");
  submit(false);
  const near = { role: "user", id: "near", text: "İ" };
  nav.render({}, { ...nav.options, searchingSoon: false, archive: { messages: [near], more: true } }, cx);
  timers.shift()(cx);
  assert.equal(calls, 1);
  nav.render({}, { ...nav.options, archive: { messages: [{ role: "user", id: "older", text: "i" }, near], more: false } }, cx);
  timers.shift()(cx);
  assert.deepEqual(jumps.map(jump => jump.id), ["older"]);
});

test("adjacent terminal output hits show their own matching line in the search results", () => {
  const output = "Reading configuration…\nUnexpected operand in setting alpha\nUnexpected operand in setting beta";
  const messages = [{ role: "assistant", id: "a", blocks: [
    { kind: "activities", items: [{ result: { text: output } }] },
  ] }];
  assert.deepEqual(findHistoryPage(messages, "unexpected operand").rows.map(hit => hit.snippet),
    ["Unexpected operand in setting alpha", "Unexpected operand in setting beta"]);
  assert.equal(findHistoryPage(messages, "alpha\nUnexpected").rows[0].snippet,
    "Unexpected operand in setting alpha Unexpected operand in setting beta");
});
