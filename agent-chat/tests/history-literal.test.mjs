import assert from "node:assert/strict";
import test from "node:test";
import { findHistoryPage } from "../mods/agent-chat/history/history-index.js";
import { loadNativeView } from "./native-view.mjs";

const Chat = await loadNativeView(`
  export class View {}
  function box(type) {
    const data = { type, nodes: [], attrs: {} };
    const chain = new Proxy(data, { get(obj, key) {
      if (key in obj) return obj[key];
      return (...args) => {
        if (key === "child") data.nodes.push(args[0]);
        else if (key === "children") data.nodes.push(...args[0]);
        else if (key === "when" && args[0]) args[1](chain);
        else if (key !== "when") data.attrs[key] = args;
        return chain;
      };
    } });
    return chain;
  }
  export const div = () => box("div"), svg = () => box("svg"), image = () => box("image");
  export const h_flex = () => box("row"), v_flex = () => box("column");
  export const TextView = { markdown: (id, txt) => box("markdown").child(txt) };
  export let TextareaState, Textarea, ScrollHandle, Input, InputState, agents, terminals, spaces,
    panes, pickFiles, knownAgents, exec, hc, checking, focused, layout, run, theme, window,
    props, closeOverlay, nextCommand;
  export const settings = () => ({ zoom: 1 });
`);
const output = "First line\n<img> 🧩 HIT and HIT [link](url)\nLast line";
const step = { label: "Review HIT", status: "in_progress" };
const activity = { title: "Read HIT", detail: "old\nHIT details", result: { status: "completed", text: output },
  steps: [step, step], patch: { file: "HIT.patch", lines: ["+HIT", "+HIT"] } };
const assistant = { role: "assistant", id: "a", blocks: [
  { kind: "activities", items: [activity, activity] }, { kind: "plan", steps: [step, step] },
] };
const user = { role: "user", id: "u", text: "Review", attachments: [{ name: "HIT.txt" }, { name: "HIT.txt" }] };

function* nodes(tree) {
  if (!tree || typeof tree !== "object") return;
  yield tree;
  for (const child of tree.nodes || []) yield* nodes(child);
}
function render(message, query, pick) {
  const hits = findHistoryPage([message], query).rows;
  const hit = pick(hits);
  assert.ok(hit);
  const entry = { messages: [message], sessionId: "session" }, address = "box/t1";
  const view = Object.assign(new Chat(), {
    currentAddress: address, cache: new Map([[address, entry]]), expandedActivities: new Set(),
    expandedDetails: new Set(), historyOpen: true, scrollSettleGen: 0, composer: { focus() {} },
  });
  view.jumpToMessage(address, message.id, hit, { notify() {}, timer: { after() {} } }, () => entry);
  const theme = { selected: "#MATCH" };
  const tree = message.role === "user" ? view.renderUserBubble(theme, address, message) :
    view.renderAssistantTurn(theme, { address }, message);
  const elements = [...nodes(tree)];
  return { cue: view.findHit.literal, elements, marked: elements.filter(node => node.attrs.bg?.[0] === theme.selected),
    key: view.findHit.key };
}

test("a repeated match in a tool result highlights the exact occurrence and keeps the HTML and links literal", () => {
  const shown = render(assistant, "HIT", hits => hits.filter(h => h.field === "result" && h.activityIndex === 1)[1]);
  assert.equal(shown.cue.location, "Activity 2 · Output · Line 2, column 17");
  assert.deepEqual([shown.cue.before, shown.cue.match, shown.cue.after], ["<img> 🧩 HIT and ", "HIT", " [link](url)"]);
  assert.deepEqual(shown.marked.map(node => node.nodes), [["HIT"], ["<img> 🧩 HIT and HIT [link](url)"]]);
  assert.ok(shown.elements.some(node => node.nodes.includes("First line")));
  assert.ok(shown.elements.some(node => node.nodes.includes("Last line")));
  assert.ok(shown.elements.every(node => node.type !== "markdown"));
});

test("the exact plan step, patch line, attachment, activity title and status chip are targeted", () => {
  for (const [msg, query, select, suffix, literal] of [
    [assistant, "HIT", h => h.patchIndex === 1 && h.activityIndex === 1, ":i1:patch1", "+HIT"],
    [assistant, ".patch", h => h.activityIndex === 1, ":i1:file", "HIT.patch"],
    [assistant, "HIT", h => h.activityIndex === 1 && h.stepIndex === 1, ":i1-steps:step1", "Review HIT"],
    [assistant, "in progress", h => h.blockIndex === 1 && h.stepIndex === 1, "-b1:step1", "Review HIT"],
    [assistant, "HIT", h => h.activityIndex === 1 && h.field === "title", ":i1:title", "Read HIT"],
    [assistant, "details", h => h.activityIndex === 1, ":i1:detail", "HIT details"],
    [assistant, "completed", h => h.activityIndex === 1, ":i1:status", "Done"],
    [user, "HIT", h => h.attachmentIndex === 1, ":files:1", "HIT.txt"],
    [user, "2 attachments", h => h.field === "attachments", ":files", "2 attachments"],
  ]) {
    const shown = render(msg, query, hits => hits.find(select));
    assert.ok(shown.key.endsWith(suffix), shown.key);
    assert.deepEqual(shown.marked.map(node => node.nodes), [[shown.cue.match], [literal]], suffix);
  }
});

test("a prior user prompt quotes source Markdown with its original line breaks and draft owner", () => {
  const active = { address: "t1", app: "pi", processId: 3 };
  const msg = { id: "u", role: "user", text: "前置き\n日本語📝\n**意図**\n続き" };
  const entry = { sessionId: "thread" }, inserted = [];
  const view = Object.assign(new Chat(), { cache: new Map([["t1", entry]]), sessionResets: new Map(), outbox: {},
    currentAddress: "t1", resolveActiveTarget: () => ({ active }), isChatShown: () => true, waitingForChoice: () => false,
    appendContext: text => inserted.push(text) });
  const draw = () => [...nodes(view.renderUserBubble({}, "t1", msg))];
  const markdown = draw().find(n => n.type === "markdown");
  const displayed = markdown.nodes[0];
  const cx = { notify() {}, stop_propagation() {} };
  const select = () => markdown.attrs.on_selection_change[0]({ text: "日本語📝 意図",
    range: { start: displayed.indexOf("日本語"), end: displayed.lastIndexOf("**") + 2 } }, cx);
  const button = () => draw().find(n => n.attrs.accessibility_label?.[0] === "Quote in reply");
  select();
  button().attrs.on_click[0]({}, cx);
  assert.deepEqual(inserted, ["> 日本語📝\n> **意図**"]);
  select();
  const stale = button();
  entry.sessionId = "new";
  stale.attrs.on_click[0]({}, cx);
  assert.equal(inserted.length, 1);
});

test("transcript actions expose focusable names and retain their click behavior", () => {
  const address = "box/t1";
  const view = Object.assign(new Chat(), { cache: new Map(), expandedActivities: new Set(), expandedDetails: new Set() });
  const group = () => [...nodes(view.renderActivityGroup({}, address, "msg", 0, [activity], "group"))];
  const toggle = group().find(n => n.attrs.id?.[0] === "act-toggle-box/t1-msg-b0");
  assert.deepEqual(toggle.attrs.tab_stop, [true]);
  assert.match(toggle.attrs.accessibility_label[0], /^Expand/);
  const cx = { notify() {} };
  toggle.attrs.on_click[0]({}, cx);
  const detail = group().find(n => n.attrs.id?.[0] === "activity-group:i0");
  assert.deepEqual(detail.attrs.tab_stop, [true]);
  detail.attrs.on_click[0]({}, cx);
  assert.ok(view.expandedDetails.has("group:i0"));
  const copy = view.renderCopy({}, address, { id: "msg" }, "verbatim markdown");
  assert.deepEqual(copy.attrs.accessibility_label, ["Copy message as Markdown"]);
  assert.deepEqual(copy.attrs.tab_stop, [true]);
  let copied;
  copy.attrs.on_click[0]({}, { ...cx, write_to_clipboard(text) { copied = text; }, timer: { after() {} } });
  assert.equal(copied, "verbatim markdown");
});

test("restoring a long message positions the viewport inside it after switching panels and prepending rows", () => {
  const active = { address: "t1", status: "idle" };
  const entry = { sessionId: "A", messages: [{ role: "assistant", id: "long", blocks: [] }] };
  const requested = [];
  const view = Object.assign(new Chat(), {
    cache: new Map([[active.address, entry]]), currentAddress: active.address, timelineAddress: active.address,
    readingPositions: new Map(), rowHeights: new Map([["long", 1500]]), scrollSettleGen: 0,
    scroll: { offset: () => ({ y: 702 }), viewport_size: () => ({ height: 400 }), scroll_to_item(i) { requested.push(i); } },
    renderAssistantTurn: () => null, slashFeedback: new Map(), viewportHeight: 400,
  });
  view.syncTimelineVisibility(false);
  view.syncTimelineVisibility(true);
  const rows = view.renderMessages({}, active, entry).nodes;
  assert.deepEqual(rows[requested.at(-1)].attrs.top, [702]);
  assert.deepEqual(rows[requested.at(-1)].attrs.h, [400]);
  view.rememberReadingPosition();
  view.restorePosition = view.readingPositions.get("t1");
  entry.messages.unshift({ id: "earlier", role: "assistant", blocks: [] });
  view.renderMessages({}, active, entry);
  assert.ok(view.restorePosition);
  view.handleRowSizeChange("earlier", { height: 45 }, { notify() {} });
  const prepended = view.renderMessages({}, active, entry).nodes;
  assert.deepEqual(prepended[requested.at(-1)].attrs.top, [765]);
  assert.equal(view.restorePosition, null);
  view.restorePosition = view.readingPositions.get("t1");
  view.handleScrollWheel({ delta_lines: { y: 1 } }, { notify() {} });
  assert.equal(view.restorePosition, null);
});
