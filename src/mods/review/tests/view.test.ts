import { test } from "node:test";
import "../../agent-chat/tests/python-source.ts";
import { messageFixture, nextFrame } from "../../agent-chat/tests/message-fixture.ts";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffRows, type Anchor } from "../mods/review/diff.ts";

const shared = new Map<string, unknown>();
const writes: string[][] = [];
const local = { address: "t1", pane: "p1", tab: "other", space: "s", app: "pi", status: "idle", program: { name: "Pi" } };
const agents = [local];
const emptyScreen = "──────────\n\n──────────\n/project (main)\n3.0%/16k (auto)      demo-qa";
const gh: { code: number; stdout: string; stderr: string }[] = [];
const layout = {
  tab: "other",
  pane: "review1",
  tabs: [{ id: "other" }, { id: "current" }],
  panes: [
    { tab: "other", pane: "p1", terminal: "t1", cwd: "/first", status: "idle" },
    { tab: "other", pane: "review1", mod: "review" },
    { tab: "current", pane: "p2", terminal: "t2", cwd: "/second", status: "idle" },
    { tab: "current", pane: "review2", mod: "review" },
  ],
};
const fixture = {
  shared,
  writes,
  agents,
  gh,
  layout,
  screen: emptyScreen,
  state: "done",
  pid: 4,
  turn: 1,
  onRead() {},
  beforeSend: undefined as (() => unknown) | undefined,
  foreground: "",
  argv: [] as string[],
  batchChildren: [] as string[],
  codexChild: 0,
  zoom: 1,
};
Object.assign(globalThis, { reviewFixture: fixture });
const host =
  "data:text/javascript," +
  encodeURIComponent(`
  export class View {}
  export let writeTextFile;
  export const checking = () => false, props = () => ({}), settings = () => ({zoom:globalThis.reviewFixture.zoom});
  export const shared = k => globalThis.reviewFixture.shared.get(k);
  export const setShared = (k, v) => globalThis.reviewFixture.shared.set(k, v);
  export const agents = () => globalThis.reviewFixture.agents;
  export const focused = () => globalThis.reviewFixture.layout;
  export const panes = () => focused().panes;
  export const spaces = () => [{id:"s",active:true,tabs:focused().tabs}];
  ${messageFixture}
  export const exec = async (_command, args, {cwd,timeout}) => {
    const message=messageResult(_command,args,timeout,globalThis.reviewFixture.beforeSend);
    if(message)return message;
    if (_command === "awk" && args.includes("shell=1") && args.at(-1) === "/proc/4/stat") {
      const pid = globalThis.reviewFixture.codexChild;
      return {code:pid ? 0 : 1, stdout:pid ? String(pid) : ""};
    }
    if (_command === "powershell.exe" && args.at(-1).includes("ParentProcessId=4")) {
      return {code:0,stdout:globalThis.reviewFixture.batchChildren.shift() || ""};
    }
    if (_command === "gh") return globalThis.reviewFixture.gh.shift();
    if (args.join(" ") !== "rev-parse --show-toplevel") throw new Error(args.join(" "));
    return {code:0, stdout:cwd+"\\n"};
  };
  export const terminals = () => agents().map(a => ({...a, turn:globalThis.reviewFixture.turn, report:{state:globalThis.reviewFixture.state,app:a.app},
    foreground:{pid:globalThis.reviewFixture.pid, name:globalThis.reviewFixture.foreground || a.app,argv:globalThis.reviewFixture.argv}, created_ms:1}));
  export const hc = async args => {
    if (args[0]==="server") return serverInfo;
    if (args[0] === "read") {
      const text = globalThis.reviewFixture.screen;
      globalThis.reviewFixture.onRead();
      return {code:0, stdout:JSON.stringify({text})};
    }
    globalThis.reviewFixture.writes.push(args);
    return { code: 0, stdout: "" };
  };
  export let div, image, svg, v_flex, h_flex, Scrollbar, v_virtual_list, VirtualListScrollHandle, ScrollHandle,
    InputState, Input, TextareaState, Textarea, TextView, Popover, nextCommand, run, theme, watchFolder;
  export const window=()=>({visible:true});
  export const readTextFile = async () => { throw new Error("Text file exceeds 1 MiB"); };
`);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (["herdr", "gpui-kit", "gpui-base"].includes(name)) return { url: host, shortCircuit: true };
    return next(name, context);
  },
});

type Comment = Anchor & { id: number; text: string };
type Target = { address: string; process: string; child: number | null };
type View = {
  claimPane: (cx: object, laidOut?: boolean) => void;
  text: (state: object, name: string) => void;
  resumeFocus: (remounted: boolean) => void;
  handleCommand: (name: string, cx: object) => void;
  close: () => Promise<void>;
  pane: string | null;
  where: () => { cwd: string; on: string | null } | null;
  publishFolder: (repo: View["repo"] | null) => void;
  candidates: () => typeof agents;
  selectedAgent: (list: typeof agents) => typeof local | null | undefined;
  target: Target | null;
  repo: { root: string; on: string | null };
  override: { cwd: string; on: string | null } | null;
  tab: string;
  composing: { anchor: Anchor; id: number | null } | null;
  comments: Comment[];
  open: string | null;
  pr: { pr?: { url: string }; none?: boolean; error?: string } | null;
  showComments: boolean;
  markdown: string[] | null;
  loadFile: (repo: object, range: { base: string; tree: string }, cx: object) => Promise<void>;
  rangeFor: (repo: object, tree: string) => Promise<{ base: string; tree: string } | null>;
  note: { text: string } | null;
  loaded: object;
  load: (cx: object) => void;
  tick: (cx: object) => void;
  pickFile: (path: string, cx: object) => void;
  openPath: (path: string, line: number | null, cx: object) => void;
  applyPendingJump: (cx: object) => void;
  goToComment: (comment: Comment, cx: object) => void;
  jumpHunk: (delta: number, cx: object) => void;
  full: boolean;
  pendingJump: number | Comment | null;
  rows: { text: string; old?: number; new?: number }[];
  setRows: (rows: object[], keepCursor?: boolean) => void;
  metrics: () => object;
  items: (m: object) => {
    heights: number[];
    mode: string;
    cols: number;
    uniform: boolean;
    items: { key: string; row?: number; block?: { points: number[]; end: number } }[];
  };
  cursorOffset: number;
  onItemClick: (key: string, cx: object) => void;
  reveal: (height?: number) => void;
  side: "old" | "new";
  cursor: number;
  anchor: number;
  selecting: boolean;
  commentId: number | null;
  onDrag: (event: object, cx: object) => void;
  find: { at: number; matches: number[] } | null;
  openFind: (cx: object) => void;
  gotoLine: (cx: object) => void;
  stepFind: (delta: number, cx: object) => void;
  keyContext: () => string;
  onKey: (event: object, cx: object) => void;
  searchNow: (query: string, cx: object) => void;
  pickSelected: (shift: boolean, cx: object) => void;
  setTab: (tab: string, cx: object) => void;
  setScope: (scope: string, cx: object) => void;
  selection: () => Anchor | null;
  startComment: (cx: object, existing?: Comment) => void;
  saveComment: (cx: object) => void;
  cancelComment: (cx: object) => void;
  savedComments: () => Comment[];
  command: (name: string, cx: object) => boolean;
  commentAt: () => Comment | null;
  placed: () => { stale: boolean }[];
  deleteComment: (target: Comment, cx: object) => void;
  send: (cx: object, target?: Target) => void;
};
const { default: Review }: { default: new () => View } = await import(new URL("../mods/review/main.ts", import.meta.url).href);
const {
  Repo,
}: {
  Repo: new (
    root: string,
    on: null,
  ) => {
    pullRequest(): Promise<{ pr?: { title: string; threadError?: string | null; cards: unknown[] } }>;
    listFiles(tree: string, pause: () => Promise<void>): Promise<string[]>;
    parentOf(hash: string): Promise<string>;
  };
} = await import(new URL("../mods/review/git.ts", import.meta.url).href);
hooks.deregister();

function harness() {
  const tasks: (() => Promise<void>)[] = [];
  const cx = { notify() {}, sleep: nextFrame, spawn: (fn: (context: object) => Promise<void>) => tasks.push(() => fn(cx)) };
  const view = new Review();
  let loads = 0,
    value = "",
    range = { start: 0, end: 0 };
  const editor = {
    value: () => value,
    set_value: (text: string) => {
      value = text;
      range = { start: 0, end: 0 };
    },
    selected_range: () => range,
    set_selected_range: (r: typeof range) => {
      range = r;
    },
    focus() {},
  };
  Object.assign(view, {
    repo: { root: "/project", on: null },
    tab: "changes",
    scope: "uncommitted",
    open: "one.ts",
    composer: editor,
    handle: { focus() {} },
    list: { offset: () => ({ y: 0 }), viewport_size: () => ({ height: 0 }) },
    reveal() {},
    selection: () => ({ file: view.open, side: "new", start: 2, end: 2, lines: "+line" }),
    load: () => {
      loads++;
    },
    candidates: () => agents,
  });
  return {
    view,
    cx,
    editor,
    pending: () => tasks.length,
    loads: () => loads,
    run: async () => {
      const task = tasks.shift();
      assert.ok(task);
      await task();
    },
  };
}

await test("a standalone Review follows the originating terminal across moves, reloads and terminal closure", async (t) => {
  const oldTabs = layout.tabs,
    oldPanes = layout.panes;
  shared.clear();
  t.after(() => {
    layout.tabs = oldTabs;
    layout.panes = oldPanes;
    shared.clear();
  });
  layout.tabs = [...oldTabs, { id: "standalone" }];
  layout.panes = [...oldPanes, { tab: "standalone", pane: "review3", mod: "review" }];
  const review = () => {
    const view = new Review();
    view.pane = "review3";
    return view;
  };
  const view = review();
  assert.deepEqual(view.where(), { cwd: "/second", on: null });
  view.publishFolder({ root: "/second", on: null });
  layout.tabs = [{ id: "other" }, { id: "standalone" }, { id: "current" }];
  layout.panes = layout.panes.map((p) => (p.terminal === "t2" ? { ...p, cwd: "/branch" } : p));
  assert.equal(view.where()?.cwd, "/branch");
  await view.close();
  const restored = new Review();
  Object.assign(restored, { handle: { is_focused: () => false } });
  const prior = { pane: layout.pane, tab: layout.tab };
  Object.assign(layout, { pane: "review3", tab: "standalone" });
  t.after(() => {
    Object.assign(layout, prior);
  });
  restored.claimPane({ timer: { after: (_ms: number, run: () => void) => run() } }, true);
  assert.equal(restored.pane, "review3");
  assert.equal(restored.where()?.cwd, "/branch");
  restored.publishFolder({ root: "/branch", on: null });
  layout.panes = layout.panes.filter((p) => p.terminal !== "t2");
  assert.equal(restored.where()?.cwd, "/branch");
  assert.equal(review().where()?.cwd, "/branch");
  layout.panes.push({ tab: "standalone", pane: "local", terminal: "t4", status: "idle", cwd: "/beside" });
  assert.equal(restored.where()?.cwd, "/beside");
  layout.panes = oldPanes;
  await restored.close();
  assert.doesNotMatch(JSON.stringify([...shared]), /review3/);
});

function selectedTarget(agent: typeof local) {
  return {
    address: agent.address,
    process: JSON.stringify([fixture.pid, agent.app, 1, null, agent.app, agent.pane, agent.app, null]),
    child: null,
  };
}

await test("a saved Windows recipient remains selected when Git and the pane use different separators", (t) => {
  const view = new Review();
  view.pane = "review1";
  view.repo = { root: "C:/Projects/App", on: null };
  view.target = selectedTarget(local);
  const prior = layout.panes;
  layout.panes = prior.map((p) => (p.terminal && p.pane === local.pane ? { ...p, cwd: "C:\\Projects\\app" } : p));
  t.after(() => {
    layout.panes = prior;
  });
  assert.equal(view.selectedAgent(view.candidates()), local);
});

await test("Review cannot silently replace a remembered agent or send to the only unrelated worktree", (t) => {
  const view = new Review();
  view.pane = "review1";
  view.repo = { root: "/second", on: null };
  assert.deepEqual(view.candidates(), []);
  const second = { ...local, tab: "current", pane: "p2", address: "t2" };
  agents.push(second);
  t.after(() => {
    agents.pop();
  });
  assert.deepEqual(view.candidates(), [second]);
  assert.equal(view.selectedAgent(view.candidates()), second);
  view.target = { ...selectedTarget(second), address: "gone" };
  assert.equal(view.selectedAgent(view.candidates()), undefined);
  view.target = selectedTarget(second);
  assert.equal(view.selectedAgent(view.candidates()), second);
});

await test("a hidden Review records the resting tree without reloading its diff until visible", async (t) => {
  const { view, cx, run, loads, pending } = harness();
  const initial = local.status;
  shared.clear();
  t.after(() => {
    local.status = initial;
    layout.tab = "other";
    shared.clear();
  });
  const snapshots = ["resting", "later"];
  Object.assign(view, { pane: "review1", repo: { root: "/first", on: null, snapshot: async () => snapshots.shift() }, scope: "turn" });
  layout.tab = "current";
  local.status = "idle";
  view.tick(cx);
  assert.equal(loads(), 0);
  assert.equal(pending(), 1);
  await run();
  view.tick(cx);
  assert.equal(pending(), 0);
  local.status = "working";
  view.tick(cx);
  assert.equal(loads(), 0);
  assert.equal(pending(), 0);
  assert.match(JSON.stringify(shared.get("review.state")), /"tree":"resting"/);
  local.status = "done";
  view.tick(cx);
  await run();
  assert.equal(snapshots.length, 0);
  assert.equal(loads(), 0);
  layout.tab = "other";
  view.tick(cx);
  assert.equal(loads(), 1);
});

await test("a restored review follows its visible split before a click, independent of the tab shown during init", async () => {
  const view = new Review();
  let focused = false;
  Object.assign(view, { handle: { is_focused: () => focused } });
  const cx = { timer: { after() {} } };
  try {
    assert.equal(view.where(), null);
    Object.assign(layout, { tab: "current", pane: "p2" });
    view.claimPane(cx, true);
    assert.equal(view.pane, "review2");
    assert.deepEqual(view.where(), { cwd: "/second", on: null });
    focused = true;
    Object.assign(layout, { tab: "other", pane: "review1" });
    view.claimPane(cx);
    assert.equal(view.pane, "review2");
    assert.equal(view.where()?.cwd, "/second");
  } finally {
    await view.close();
    Object.assign(layout, { tab: "other", pane: "review1" });
  }
});

await test("returning to Review restores its visible editor or navigation without taking focus on a resize", () => {
  const { view, cx } = harness();
  const focused: string[] = [];
  const events = new Map<string, (event: object, context: object) => void>();
  const input = {
    on: (event: string, handler: (e: object, context: object) => void) => events.set(event, handler),
    focus: () => focused.push("editor"),
  };
  Object.assign(view, {
    pane: "review1",
    handle: { focus: () => focused.push("nav"), is_focused: () => false },
    pickerInput: input,
    picker: {},
  });
  view.text(input, "picker");
  const fire = (event: string) => events.get(event)?.({}, cx);
  try {
    fire("focus");
    view.resumeFocus(true);
    layout.pane = "p2";
    fire("blur");
    view.resumeFocus(true);
    assert.deepEqual(focused, []);
    layout.pane = "review1";
    view.resumeFocus(false);
    assert.deepEqual(focused, ["editor"]);
    fire("focus");
    fire("blur");
    view.resumeFocus(false);
    assert.deepEqual(focused, ["editor"]);
    Object.assign(view, { picker: null });
    view.resumeFocus(true);
    assert.deepEqual(focused, ["editor", "nav"]);
  } finally {
    layout.pane = "review1";
  }
});

await test("two review panes in one tab can locate the terminal before either claims its pane id", async () => {
  const view = new Review();
  const sibling = new Review();
  Object.assign(sibling, { handle: { is_focused: () => false } });
  let focused = false;
  Object.assign(view, { handle: { is_focused: () => focused } });
  const cx = { timer: { after() {} } };
  layout.panes.push({ tab: "current", pane: "review3", mod: "review" });
  try {
    Object.assign(layout, { tab: "current", pane: "review3" });
    view.claimPane(cx, true);
    assert.equal(view.pane, null);
    assert.equal(view.where()?.cwd, "/second");
    sibling.claimPane(cx, true);
    assert.equal(sibling.pane, null);
    focused = true;
    view.claimPane(cx);
    assert.equal(view.pane, "review3");
    sibling.claimPane(cx);
    assert.equal(sibling.pane, "review2");
    const commands: string[] = [];
    Object.assign(view, { command: (name: string) => commands.push("bottom." + name) });
    Object.assign(sibling, { command: (name: string) => commands.push("top." + name) });
    const context = { notify() {} };
    for (const p of [sibling, view]) p.handleCommand("comment", context);
    layout.pane = "review2";
    for (const p of [view, sibling]) p.handleCommand("send", context);
    layout.pane = "p2";
    for (const p of [view, sibling]) p.handleCommand("delete", context);
    assert.deepEqual(commands, ["bottom.comment", "top.send"]);
  } finally {
    await view.close();
    await sibling.close();
    layout.panes.pop();
    Object.assign(layout, { tab: "other", pane: "review1" });
  }
});

await test("new repositories use their own object format for the empty tree and file list", async (t) => {
  for (const format of ["sha1", "sha256"]) {
    const cwd = mkdtempSync(join(tmpdir(), "review-tree-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, input: "", encoding: "utf8" });
    git("init", "-q", "--object-format=" + format);
    writeFileSync(join(cwd, "Example 例.txt"), "one\n");
    git("-c", "core.hooksPath=/dev/null", "add", ".");
    const tree = git("write-tree").trim();
    const base = git("hash-object", "-t", "tree", "--stdin").trim();
    const repo = new Repo(cwd, null);
    Object.assign(repo, {
      git: async (args: string[]) => (args[0] === "rev-parse" ? { code: 1, stdout: "" } : { code: 0, stdout: git(...args) }),
    });
    const { view } = harness();
    assert.deepEqual(await view.rangeFor(repo, tree), { base, tree });
    assert.equal(await repo.parentOf(tree), base);
    assert.deepEqual(await repo.listFiles(tree, async () => {}), ["Example 例.txt"]);
  }
});

await test("a missing pinned worktree still lets the reviewer follow the current terminal", () => {
  const { view, cx, loads } = harness();
  Object.assign(view, { repo: null, override: { cwd: "/missing", on: null } });
  view.command("pick-worktree", cx);
  assert.equal(view.override, null);
  assert.equal(loads(), 1);
});

await test("changing diff context keeps both selection endpoints on their original side and line", () => {
  const { view } = harness();
  const tail = " last\n-old\n+new\n+next";
  const changes = diffRows("@@ -5,2 +5,3 @@\n" + tail);
  const full = diffRows("@@ -1,6 +1,7 @@\n 1\n 2\n 3\n 4\n" + tail);
  const shown: number[] = [];
  Object.assign(view, { reveal: () => shown.push(view.cursor) });
  view.setRows(changes);
  Object.assign(view, { cursor: 4, anchor: 3, side: "new", selecting: true });
  view.setRows(full, true);
  assert.deepEqual([view.anchor, view.cursor, view.side, view.selecting], [7, 8, "new", true]);
  Object.assign(view, { cursor: 6, anchor: 5, side: "old" });
  view.setRows(changes, true);
  assert.deepEqual([view.anchor, view.cursor, view.side], [1, 2, "old"]);
  assert.deepEqual(shown, [8, 2]);
  view.setRows(full, true);
  Object.assign(view, { cursor: 3, anchor: 4, commentId: 4 });
  view.setRows(changes, true);
  assert.deepEqual([view.anchor, view.cursor, view.selecting, view.commentId], [-1, 2, false, null]);
});

await test("a drag hundreds of scaled rows down selects the exact rendered lines", (t) => {
  t.after(() => {
    fixture.zoom = 1;
  });
  const { view, cx } = harness();
  for (const zoom of [1.2, 0.9, 1]) {
    fixture.zoom = zoom;
    const height = Math.round(22 * zoom);
    const offset = (349 * height) / zoom;
    Object.assign(view, {
      rows: Array.from({ length: 700 }, (_, i) => ({ index: i, kind: "+", text: "added", new: i + 1 })),
      list: { offset: () => ({ y: offset }), viewport_size: () => ({ height: 0 }) },
      press: { x: 16, y: (height * 5.5) / zoom, offset },
      split: false,
      wrap: false,
      dragMoved: false,
      cursor: zoom === 1 ? 359 : 0,
      anchor: -1,
      commentId: 4,
    });
    view.onDrag({ pressed_button: "left", local_position: { y: height * 10.5 } }, cx);
    assert.deepEqual([view.anchor, view.cursor], [354, 359]);
    assert.equal(view.commentId, null);
  }
});

await test("paging counts the height of wrapped rows, split pairs and comments in either direction", () => {
  const { view, cx } = harness();
  let height = 0;
  let y = 0;
  Object.assign(view, {
    area: "diff",
    wrap: true,
    reveal: Review.prototype.reveal,
    list: {
      viewport_size: () => ({ height }),
      offset: () => ({ y }),
      scroll_to_item(index: number) {
        const heights = view.items(view.metrics()).heights;
        const top = heights.slice(0, index).reduce((a, b) => a + b, 0);
        y = Math.max(0, top + ((heights[index] ?? 0) - height) / 2);
      },
    },
  });
  const text = "a".repeat(238);
  for (const split of [false, true]) {
    y = 0;
    Object.assign(view, { split, diffWidth: split ? 1200 : 620 });
    view.setRows(Array.from({ length: 60 }, (_, i) => ({ kind: "+", text, raw: "+" + text, new: i + 1 })));
    const line = view.items(view.metrics()).heights[0] ?? 0;
    assert.ok(line > 22);
    height = line * 4 + 1;
    view.command("page-down", cx);
    assert.equal(view.cursor, 4);
    view.command("half-down", cx);
    assert.equal(view.cursor, 6);
    view.command("half-up", cx);
    assert.equal(view.cursor, 4);
    view.command("page-up", cx);
    assert.equal(view.cursor, 0);
    view.comments = [{ id: 1, file: "one.ts", side: "new", start: 2, end: 2, lines: "+" + text, text: "check" }];
    height = line * 3 + (view.items(view.metrics()).heights[2] ?? 0) + 1;
    view.command("page-down", cx);
    assert.equal(view.cursor, 3);
    view.command("page-up", cx);
    assert.equal(view.cursor, 0);
    height = 10;
    view.command("page-down", cx);
    assert.equal(view.cursor, 1);
    view.comments = [];
    height = line * 4;
    view.items(view.metrics());
    y = line * 30;
    view.command("page-down", cx);
    assert.equal(view.cursor, 36);
  }
});

await test("when a comment box grows the active line stays in the new diff viewport", () => {
  const { view } = harness();
  const revealed: number[] = [];
  Object.assign(view, {
    tab: "files",
    wrap: false,
    reveal: Review.prototype.reveal,
    list: {
      offset: () => ({ y: 0 }),
      viewport_size: () => ({ height: 700 }),
      scroll_to_item: (index: number) => revealed.push(index),
    },
  });
  view.setRows(Array.from({ length: 30 }, (_, i) => ({ kind: " ", text: "x", raw: " x", new: i + 1 })));
  view.cursor = 29;
  view.reveal();
  assert.deepEqual(revealed, []);
  view.reveal(500);
  assert.deepEqual(revealed, [29]);
  view.cursor = 5;
  view.reveal(300);
  assert.deepEqual(revealed, [29]);
});

await test("paging, clicking and resizing a wrapped line preserve its source offset and full comment text", () => {
  const { view, cx } = harness();
  const text = "0123456789".repeat(18000);
  const moves: number[] = [];
  let y = 0;
  Object.assign(view, {
    area: "diff",
    tab: "files",
    wrap: true,
    diffWidth: 680,
    list: { offset: () => ({ y }), viewport_size: () => ({ height: 760 }), scroll_to_item: (i: number) => moves.push(i) },
    selection: Review.prototype.selection,
  });
  view.setRows([
    { kind: " ", text, raw: " " + text, new: 1, old: 1 },
    { kind: " ", text: "last", raw: " last", new: 2, old: 2 },
  ]);
  const built = view.items(view.metrics());
  const blocks = built.items.filter((item) => item.row === 0);
  assert.ok(blocks.length > 10);
  assert.equal(new Set(blocks.map((item) => item.key)).size, blocks.length);
  assert.equal(blocks.map((item) => text.slice(item.block?.points[0], item.block?.end)).join(""), text);
  view.command("page-down", cx);
  assert.equal(view.cursor, 0);
  assert.ok(view.cursorOffset > 0);
  view.command("page-up", cx);
  assert.equal(view.cursorOffset, 0);
  const hit = blocks[60];
  const at = hit?.block?.points[0];
  assert.ok(hit && at);
  y = built.heights.slice(0, 60).reduce((a, b) => a + b, 0);
  view.command("page-down", cx);
  assert.ok(view.cursorOffset > at);
  view.onItemClick(hit.key, cx);
  assert.equal(view.cursorOffset, at);
  assert.equal(view.selection()?.lines, " " + text);
  Object.assign(view, { diffWidth: 400 });
  const narrow = view.items(view.metrics());
  const shown = narrow.items[moves.at(-1) ?? -1];
  assert.ok(shown && (shown.block?.points[0] ?? 0) <= at && (shown.block?.end ?? 0) > at);
  const shorter = text.slice(0, 5000);
  view.setRows([{ kind: " ", text: shorter, raw: " " + shorter, new: 1, old: 1 }], true);
  assert.equal(view.cursorOffset, shorter.length - 1);
});

await test("row geometry survives cursor movement and is rebuilt for wrap, pane width, zoom, comments and changed text", (t) => {
  t.after(() => {
    fixture.zoom = 1;
  });
  const { view } = harness();
  const rows = Array.from({ length: 5608 }, (_, i) => ({ kind: " ", text: "x".repeat(181), raw: " " + "x".repeat(181), new: i + 1 }));
  view.tab = "files";
  Object.assign(view, { diffWidth: 360, wrap: false });
  view.setRows(rows);
  const build = () => view.items(view.metrics());
  const single = build();
  assert.equal(single.uniform, true);
  view.cursor = 2255;
  assert.equal(build(), single);
  Object.assign(view, { wrap: true });
  const narrow = build();
  assert.equal(narrow.uniform, false);
  assert.equal(narrow.heights[2255], 22 * Math.ceil(181 / narrow.cols));
  Object.assign(view, { diffWidth: 660 });
  const wide = build();
  assert.ok((wide.heights[1] ?? 0) < (narrow.heights[1] ?? 0));
  fixture.zoom = 1.2;
  const zoomed = build();
  assert.equal(zoomed.heights[1], Math.round((wide.heights[1] ?? 0) * 1.2) / 1.2);
  const comment = { id: 1, file: "one.ts", side: "new" as const, start: 2, end: 2, lines: " x", text: "short" };
  view.comments = [comment];
  const short = build();
  assert.equal(short.heights.length, 5609);
  view.comments = [{ ...comment, text: "長いコメント".repeat(70) }];
  assert.ok((build().heights[2] ?? 0) > (short.heights[2] ?? 0));
  view.setRows([{ kind: " ", text: "y", raw: " y", new: 1 }]);
  assert.equal(build().heights.length, 1);
});

await test("reflow follows a visible cursor, or the text being read when the cursor is elsewhere", (t) => {
  t.after(() => {
    fixture.zoom = 1;
  });
  const { view } = harness();
  const moves: number[] = [];
  let offset = 2200;
  Object.assign(view, {
    diffWidth: 380,
    tab: "files",
    wrap: false,
    list: { offset: () => ({ y: offset }), viewport_size: () => ({ height: 220 }), scroll_to_item: (i: number) => moves.push(i) },
  });
  view.setRows(Array.from({ length: 1000 }, (_, i) => ({ kind: " ", text: "x".repeat(100), raw: " x", new: i + 1 })));
  view.cursor = 102;
  view.items(view.metrics());
  Object.assign(view, { wrap: true });
  const wrapped = view.items(view.metrics());
  assert.deepEqual(moves, [102]);
  const height = wrapped.heights[0] ?? 0;
  offset = 410 * height - 110;
  Object.assign(view, { wrap: false });
  view.items(view.metrics());
  assert.deepEqual(moves, [102, 410]);
  offset = 410 * 22 - 110;
  fixture.zoom = 1.2;
  view.items(view.metrics());
  assert.deepEqual(moves, [102, 410, 410]);
});

await test("returning to the same scope from All files loads a diff again", () => {
  const { view, cx, loads } = harness();
  view.setTab("files", cx);
  view.setScope("uncommitted", cx);
  assert.equal(view.tab, "changes");
  assert.equal(loads(), 2);
});

await test("searching again in the open file keeps the rows and selects the hit, even from All files", () => {
  const { view, cx, loads } = harness();
  const rows = [
    { kind: " ", text: "one", new: 1, index: 0 },
    { kind: " ", text: "two", new: 2, index: 1 },
  ];
  Object.assign(view, { files: [{ path: "two.ts" }], tab: "files", rows, cursor: 0, showComments: true });
  view.openPath("one.ts", 2, cx);
  assert.equal(view.showComments, false);
  assert.equal(view.rows, rows);
  assert.equal(view.cursor, 1);
  assert.equal(loads(), 0);
  view.openPath("two.ts", null, cx);
  assert.equal(view.tab, "changes");
  assert.equal(loads(), 1);
  view.openPath("one.ts", null, cx);
  assert.equal(view.tab, "files");
  assert.equal(loads(), 2);
});

function withRepository() {
  const h = harness();
  Object.assign(h.view.repo, {
    snapshot: async () => "tree",
    branch: async () => "main",
    resolve: async () => "head",
    files: async () => [],
  });
  Object.assign(h.view, {
    load: Review.prototype.load,
    where: () => ({ cwd: "/project", on: null }),
    navList: { scroll_to_item() {} },
  });
  return h;
}

await test("a failed or truncated thread query keeps the PR and reports incomplete comments", async () => {
  const repo = new Repo("/project", null);
  gh.push({ code: 0, stdout: '{"number":', stderr: "" });
  await assert.rejects(repo.pullRequest(), /Invalid or incomplete pull request response/);
  const view = JSON.stringify({
    number: 1,
    title: "PR title",
    url: "https://github.com/example/demo/pull/1",
    comments: [{ body: "hello" }],
  });
  for (const result of [
    { code: 1, stdout: "", stderr: "network unavailable" },
    { code: 0, stdout: "{", stderr: "" },
    { code: 0, stdout: '{"data":null}', stderr: "" },
  ]) {
    gh.push({ code: 0, stdout: view, stderr: "" }, result);
    const { pr } = await repo.pullRequest();
    assert.equal(pr?.title, "PR title");
    assert.equal(pr.cards.length, 1);
    assert.ok(pr.threadError);
    if (result.stdout === "{") assert.match(pr.threadError, /Invalid or incomplete review threads response/);
  }
});

await test("PR navigation scrolls the visible page without editing or selecting the hidden file", () => {
  const { view, cx } = harness();
  const reveals: number[] = [];
  const calls: string[] = [];
  const reader = Object.assign(view, {
    tab: "pr",
    prThread: "thread",
    prList: {
      offset: () => ({ y: 500 }),
      content_size: () => ({ height: 1700 }),
      viewport_size: () => ({ height: 400 }),
      scroll_to_item: (index: number) => reveals.push(index),
    },
    openEditor: () => calls.push("edit"),
    stepFile: () => calls.push("file"),
    scrollPoint: 0,
  });
  for (const action of ["edit", "next-file", "prev-file", "select"]) view.command(action, cx);
  assert.deepEqual(calls, []);
  assert.equal(view.selecting, false);
  view.command("page-down", cx);
  assert.equal(reader.prThread, null);
  assert.equal(reader.scrollPoint, 1299);
  view.command("half-up", cx);
  assert.equal(reader.scrollPoint, 300);
  view.command("down", cx);
  assert.ok(reader.scrollPoint > 900 && reader.scrollPoint < 950);
  assert.deepEqual(reveals, [0, 0, 0]);
});

await test("paging previews and comments cannot move or edit the hidden code selection", () => {
  for (const comments of [false, true]) {
    const { view, cx } = harness();
    const requests: number[] = [];
    const list = {
      offset: () => ({ y: 250 }),
      content_size: () => ({ height: 1250 }),
      viewport_size: () => ({ height: 370 }),
      scroll_to_item: (index: number) => requests.push(index),
    };
    const target = Object.assign(view, {
      open: "one.md",
      rendered: true,
      markdown: ["Preview"],
      showComments: comments,
      mdList: comments ? undefined : list,
      commentsList: comments ? list : undefined,
      scrollPoint: 0,
    });
    view.setRows(Array.from({ length: 60 }, (_, i) => ({ kind: " ", text: "content", new: i + 1 })));
    view.cursor = 21;
    view.command("page-down", cx);
    assert.equal(view.cursor, 21);
    assert.equal(target.scrollPoint, 989);
    view.command("half-up", cx);
    assert.equal(target.scrollPoint, 65);
    assert.deepEqual(requests, [0, 0]);
    view.command("comment", cx);
    assert.equal(view.composing, null);
    if (comments) {
      view.command("edit", cx);
      view.command("select", cx);
      assert.equal(view.selecting, false);
      assert.ok(view.showComments);
    } else {
      assert.equal(target.rendered, false);
      view.command("comment", cx);
      assert.ok(view.composing);
    }
  }
});

await test("a PR follows branch changes, refreshes on return and retains its scroll position only for the same PR", async () => {
  const { view, cx, run } = withRepository();
  let branch = "feature";
  const reads: string[] = [],
    positions: number[] = [];
  Object.assign(view, { tab: "pr", prList: { scroll_to_item: (i: number) => positions.push(i) } });
  Object.assign(view.repo, {
    branch: async () => branch,
    pullRequest: async () => {
      reads.push(branch);
      if (branch === "broken") throw new SyntaxError("invalid response");
      if (branch === "main") return { none: true };
      return { pr: { url: "https://github.com/example/demo/pull/" + (branch === "feature" ? 1 : 2) } };
    },
  });
  view.load(cx);
  await run();
  assert.match(view.pr?.pr?.url ?? "", /\/1$/);
  const first = positions.length;
  view.load(cx);
  await run();
  assert.deepEqual(reads, ["feature"]);
  view.setTab("changes", cx);
  await run();
  view.setTab("pr", cx);
  await run();
  assert.deepEqual(reads, ["feature", "feature"]);
  assert.equal(positions.length, first);
  branch = "second";
  view.load(cx);
  await run();
  assert.match(view.pr?.pr?.url ?? "", /\/2$/);
  assert.deepEqual(positions.slice(first), [0]);
  branch = "main";
  view.load(cx);
  await run();
  assert.equal(view.pr?.none, true);
  branch = "broken";
  view.load(cx);
  await run();
  assert.match(view.pr?.error ?? "", /invalid response/);
});

await test("opening a code hit or a comment in another file reveals the line as soon as the file loads", async () => {
  const { view, cx, run } = withRepository();
  const revealed: number[] = [];
  const files = [{ path: "one.ts" }, { path: "two.ts" }];
  Object.assign(view.repo, {
    files: async () => files,
    fileDiff: async () => "@@ -0,0 +1,50 @@\n" + Array.from({ length: 50 }, (_, i) => "+" + (i + 1)).join("\n"),
  });
  Object.assign(view, {
    files,
    reveal: () => revealed.push(view.cursor),
  });
  view.openPath("two.ts", 39, cx);
  assert.deepEqual(revealed, []);
  await run();
  assert.deepEqual(revealed, [39]);
  assert.equal(view.rows[view.cursor]?.text, "39");
  view.goToComment({ file: "one.ts", side: "new", start: 24, end: 25, lines: "+24\n+25", text: "why?", id: 7 }, cx);
  await run();
  assert.deepEqual(revealed, [39, 25]);
  assert.equal(view.commentId, 7);
  view.openPath("two.ts", 38, cx);
  view.pickFile("one.ts", cx);
  await run();
  await run();
  assert.equal(view.open, "one.ts");
  assert.deepEqual(revealed, [39, 25]);
});

await test("rendered Markdown uses the selected tree, the base for a deletion, and the worktree in All files", async () => {
  const { view, cx } = harness();
  const reads: (string | undefined)[] = [];
  const file = { path: "read me.md", status: "M" };
  const range = { tree: "new", base: "old" };
  Object.assign(view, { open: file.path, files: [file], rendered: true });
  Object.assign(view.repo, {
    readFile(path: string, revision?: string) {
      assert.equal(path, file.path);
      reads.push(revision);
      return revision ?? "worktree";
    },
    fileDiff: () => "@@ -1 +1 @@\n-old\n+new\n",
  });
  await view.loadFile(view.repo, range, cx);
  assert.deepEqual(view.markdown, ["new"]);
  file.status = "D";
  await view.loadFile(view.repo, range, cx);
  assert.deepEqual(view.markdown, ["old"]);
  view.tab = "files";
  await view.loadFile(view.repo, range, cx);
  assert.deepEqual(view.markdown, ["worktree"]);
  assert.equal(view.rows[0]?.text, "worktree");
  assert.deepEqual(reads, ["new", "old", undefined]);
});

await test("Markdown previews divide very long paragraphs and keep ordinary documents together", async () => {
  const { view, cx } = harness();
  Object.assign(view, { open: "notes.md", tab: "files", rendered: true });
  const paragraph = "あい🌸A".repeat(16000);
  const ordinary = "Intro\n\nThis line has a link.\n\n".repeat(2000);
  const read = async (text: string) => {
    Object.assign(view.repo, { readFile: () => text });
    await view.loadFile(view.repo, { tree: "", base: "" }, cx);
    return view.markdown ?? [];
  };
  const parts = await read(paragraph);
  assert.ok(parts.length > 1);
  assert.equal(parts.join(""), paragraph);
  assert.deepEqual(await read(ordinary), [ordinary]);
});

await test("All files previews complete lines up to the host limit without offering the cut line for review", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "review-preview-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 2_000_000 });
  git("init", "-q");
  const path = "-' ${name}🌷.ts";
  writeFileSync(join(cwd, path), "最初\nnext\n" + "X".repeat(1_100_000));
  const repo = new Repo(cwd, null);
  Object.assign(repo, { git: async (args: string[]) => ({ code: 0, stdout: git(...args) }) });
  const { view, cx } = harness();
  Object.assign(view, { open: path, repo, tab: "files" });
  await view.loadFile(repo, { tree: "", base: "" }, cx);
  assert.deepEqual(
    view.rows.slice(0, 2).map((r) => r.text),
    ["最初", "next"],
  );
  assert.equal(view.rows.length, 3);
  assert.match(view.rows[2]?.text ?? "", /truncated/);
  assert.equal(view.rows[2]?.new, undefined);
  const one = "あ".repeat(400000);
  writeFileSync(join(cwd, path), one);
  await view.loadFile(repo, { tree: "", base: "" }, cx);
  assert.ok(view.rows.some((r) => r.text.includes("512 KiB")));
  const fragment = view.rows.find((r) => r.text.startsWith("あ"));
  assert.ok(fragment && fragment.text.length > 170000);
  assert.doesNotMatch(fragment.text, /�/u);
  assert.equal(fragment.new, undefined);
  assert.equal(fragment.old, undefined);
  Object.assign(view, { selection: Review.prototype.selection });
  assert.equal(view.selection(), null);
});

await test("a code hit outside the hunks requests full context and waits for a real row before selecting it", () => {
  const { view, cx, loads } = harness();
  const rows = [
    { text: "first", kind: "+", new: 1 },
    { text: "@@", kind: "@", new: 79 },
    { text: "context", kind: " ", new: 79 },
    { text: "last", kind: "+", new: 80 },
  ];
  Object.assign(view, { files: [{ path: "one.ts" }], rows, cursor: 0 });
  view.openPath("one.ts", 28, cx);
  assert.equal(view.full, true);
  assert.equal(loads(), 1);
  assert.equal(view.pendingJump, 28);
  rows.splice(1, 0, { text: "the hit", kind: " ", new: 28 });
  view.applyPendingJump(cx);
  assert.equal(view.pendingJump, null);
  assert.equal(view.rows[view.cursor]?.text, "the hit");
  view.openPath("one.ts", 79, cx);
  assert.equal(view.rows[view.cursor]?.text, "context");
  view.jumpHunk(1, cx);
  assert.equal(view.rows[view.cursor]?.text, "last");
  view.jumpHunk(-1, cx);
  assert.equal(view.rows[view.cursor]?.text, "first");
});

await test("find wraps when every match is above the cursor, and Shift+Enter goes to the last one", () => {
  const { view, cx } = harness();
  Object.assign(view, {
    rows: ["Tea", "coffee", "teapot", "milk"].map((text, index) => ({ text, index, kind: " " })),
    cursor: 3,
    showComments: true,
    findInput: { focus() {}, value: () => "tea" },
  });
  view.openFind(cx);
  assert.equal(view.showComments, false);
  assert.deepEqual(view.find, { matches: [0, 2], at: 0 });
  assert.equal(view.cursor, 0);
  view.stepFind(-1, cx);
  assert.equal(view.cursor, 2);
});

await test("line jumps skip hunk headers and the truncated tail, including on a removed file", () => {
  for (const removed of [false, true]) {
    const { view, cx } = harness();
    let value = "0";
    Object.assign(view, { gotoInput: { value: () => value }, full: true, selection: Review.prototype.selection });
    const line = (n: number) => (removed ? { kind: "-", old: n, text: "x", raw: "-x" } : { kind: "+", new: n, text: "x", raw: "+x" });
    view.setRows([{ kind: "@", text: "@@ -1 +1 @@", new: 1, old: 1 }, line(1), line(2), { kind: "", text: "… file truncated" }]);
    view.cursor = 0;
    view.startComment(cx);
    assert.match(view.note?.text ?? "", /Select a line/);
    view.gotoLine(cx);
    assert.equal(view.cursor, 1);
    view.startComment(cx);
    assert.equal(view.composing?.anchor.start, 1);
    assert.equal(view.composing?.anchor.side, removed ? "old" : "new");
    assert.equal(view.note, null);
    for (value of ["$", "9999"]) {
      view.cursor = 1;
      view.gotoLine(cx);
      assert.equal(view.cursor, 2);
    }
  }
});

await test("Escape dismisses the innermost review control before the host can close the dialog", () => {
  const { view, editor, cx } = harness();
  const state = Object.assign(view, { typing: "", picker: null as object | null, overlay: "", goto: false });
  Object.assign(view, { handle: { focus: () => (state.typing = "") } });
  let handled = 0;
  const escape = () => {
    assert.match(view.keyContext(), /\bReviewDismiss\b/);
    view.onKey({ keystroke: "escape" }, { ...cx, stop_propagation: () => handled++ });
  };
  assert.equal(view.keyContext(), "ReviewNav");
  view.command("select", cx);
  state.picker = {};
  state.typing = "picker";
  assert.equal(view.keyContext(), "ReviewDismiss");
  escape();
  assert.equal(state.picker, null);
  assert.equal(view.selecting, true);
  assert.match(view.keyContext(), /\bReviewNav\b/);
  escape();
  assert.equal(view.selecting, false);
  assert.equal(view.anchor, -1);
  state.overlay = "help";
  escape();
  assert.equal(state.overlay, null);
  view.startComment(cx);
  editor.set_value("draft");
  state.typing = "composer";
  escape();
  assert.equal(view.composing, null);
  assert.equal(editor.value(), "");
  view.find = { at: 0, matches: [1] };
  state.typing = "find";
  escape();
  assert.equal(view.find, null);
  state.goto = true;
  escape();
  assert.equal(state.goto, false);
  view.showComments = true;
  escape();
  assert.equal(view.showComments, false);
  assert.equal(handled, 7);
  assert.equal(view.keyContext(), "ReviewNav");
});

await test("Escape returns from the comment list before clearing a selection in the diff", () => {
  const { view, cx } = harness();
  view.command("select", cx);
  const anchor = view.anchor;
  view.command("comments", cx);
  assert.ok(view.showComments);
  view.command("escape", cx);
  assert.equal(view.showComments, false);
  assert.equal(view.selecting, true);
  assert.equal(view.anchor, anchor);
  view.command("escape", cx);
  assert.equal(view.selecting, false);
  assert.equal(view.anchor, -1);
});

await test("keyboard selection reveals the highlighted picker row and stays in range when results arrive", () => {
  const { view, cx } = harness();
  const revealed: number[] = [];
  const picker = { selected: 0, shown: Array<string>() };
  Object.assign(view, { picker, pickerList: { scroll_to_item: (index: number) => revealed.push(index) } });
  const key = (keystroke: string) => view.onKey({ keystroke }, { ...cx, stop_propagation() {} });
  key("down");
  assert.equal(picker.selected, 0);
  picker.shown = Array(17).fill("result");
  for (let i = 0; i < 18; i++) key("down");
  assert.equal(revealed.at(-1), 16);
  key("ctrl-p");
  assert.equal(revealed.at(-1), 15);
});

await test("Enter during a search waits for that query, including a result only present in file contents", async () => {
  const { view, cx, run } = harness();
  let query = "needle";
  const selected: string[] = [];
  const picker = {
    selected: 0,
    kind: "search",
    loading: false,
    shown: [] as { key: string }[],
    pick: (item: { key: string }) => selected.push(item.key),
  };
  Object.assign(view, {
    picker,
    pickerList: { scroll_to_item() {} },
    pickerInput: { value: () => query },
    repo: {
      listFiles: async () => ["other.txt"],
      grep: async (q: string) => (q === "needle" ? [{ path: "other.txt", line: 39, text: "needle" }] : []),
    },
  });
  view.searchNow(query, cx);
  assert.equal(picker.loading, true);
  view.pickSelected(false, cx);
  await run();
  assert.deepEqual(selected, ["g:other.txt:39"]);
  assert.equal(picker.loading, false);
  view.searchNow(query, cx);
  view.pickSelected(false, cx);
  query = "other";
  view.searchNow(query, cx);
  await run();
  await run();
  assert.equal(picker.shown[0]?.key, "f:other.txt");
  assert.deepEqual(selected, ["g:other.txt:39"]);
  view.searchNow(query, cx);
  view.pickSelected(false, cx);
  await run();
  assert.deepEqual(selected, ["g:other.txt:39", "f:other.txt"]);
});

await test("search includes deleted and historical changes exactly once without adding them to All files", async () => {
  const { view, cx, run } = harness();
  const paths = ["docs/changeA.ts", "docs/changeB.ts"];
  const picker = { selected: 0, kind: "search", shown: [] as { key: string }[] };
  Object.assign(view, {
    picker,
    pickerList: { scroll_to_item() {} },
    pickerInput: { value: () => "change" },
    files: [
      { path: "docs/changeB.ts", status: "M" },
      { path: "docs/changeC.ts", status: "D" },
      { path: "docs/changeD.ts", status: "A" },
    ],
    repo: { listFiles: async () => paths, grep: async () => [] },
  });
  view.searchNow("change", cx);
  await run();
  assert.deepEqual(picker.shown.map((item) => item.key).sort(), [
    "f:docs/changeA.ts",
    "f:docs/changeB.ts",
    "f:docs/changeC.ts",
    "f:docs/changeD.ts",
  ]);
  assert.deepEqual(paths, ["docs/changeA.ts", "docs/changeB.ts"]);
});

await test("an open search follows a new worktree and never opens a hit from before the refresh", async () => {
  const { view, cx, run } = withRepository();
  let tree = "old",
    query = "old";
  const loads: string[] = [];
  const selected: string[] = [];
  const picker = {
    selected: 0,
    kind: "search",
    loading: false,
    shown: [] as { key: string }[],
    pick: (item: { key: string }) => selected.push(item.key),
  };
  Object.assign(view.repo, {
    snapshot: async () => tree,
    listFiles: async (revision: string) => {
      loads.push(revision);
      return [revision + ".ts"];
    },
    grep: async () => [],
  });
  Object.assign(view, {
    picker,
    pickerList: { scroll_to_item() {} },
    pickerInput: { value: () => query },
  });
  view.load(cx);
  await run();
  await run();
  assert.equal(picker.shown[0]?.key, "f:old.ts");
  tree = "new";
  view.load(cx);
  await run();
  assert.deepEqual(picker.shown, []);
  query = "new";
  view.searchNow(query, cx);
  view.pickSelected(false, cx);
  await run();
  await run();
  assert.deepEqual(loads, ["old", "new"]);
  assert.deepEqual(selected, ["f:new.ts"]);
});

await test("switching between added and removed files keeps the split cursor on a real line", () => {
  const { view, cx } = harness();
  Object.assign(view, { split: true, diffWidth: 1400, side: "old" });
  const added = { kind: "+", new: 1, text: "new", raw: "+new" };
  const removed = { kind: "-", old: 1, text: "old", raw: "-old" };
  view.setRows([added]);
  assert.equal(view.side, "new");
  view.setRows([removed, added]);
  assert.equal(view.side, "old");
  view.pendingJump = 1;
  view.applyPendingJump(cx);
  assert.equal(view.side, "new");
  assert.equal(view.cursor, 1);
});

await test("switching files parks each comment draft with its original line and selection until saved or cancelled", () => {
  shared.clear();
  const { view, cx, editor } = harness();
  view.startComment(cx);
  editor.set_value("First 🌱 draft");
  editor.set_selected_range({ start: 2, end: 5 });
  view.pickFile("two.ts", cx);
  assert.equal(view.composing, null);
  view.startComment(cx);
  editor.set_value("second");
  view.pickFile("one.ts", cx);
  assert.equal(editor.value(), "First 🌱 draft");
  assert.deepEqual(editor.selected_range(), { start: 2, end: 5 });
  view.saveComment(cx);
  assert.deepEqual(
    view.savedComments().map((c) => [c.file, c.start, c.text]),
    [["one.ts", 2, "First 🌱 draft"]],
  );
  view.pickFile("two.ts", cx);
  assert.equal(editor.value(), "second");
  view.cancelComment(cx);
  view.pickFile("one.ts", cx);
  view.pickFile("two.ts", cx);
  assert.equal(view.composing, null);
});

await test("returning to a draft and editing a saved comment reveal the original diff range unless a line was requested", async () => {
  shared.clear();
  const { view, cx, editor, run } = withRepository();
  const revealed: number[] = [];
  const files = [{ path: "one.ts" }, { path: "two.ts" }];
  const patch = "@@ -0,0 +1,80 @@\n" + Array.from({ length: 80 }, (_, i) => "+" + (i + 1)).join("\n");
  Object.assign(view.repo, { files: async () => files, fileDiff: async () => patch });
  Object.assign(view, { files, reveal: () => revealed.push(view.cursor), selection: Review.prototype.selection });
  view.setRows(diffRows(patch));
  Object.assign(view, { anchor: 69, cursor: 67 });
  view.startComment(cx);
  editor.set_value("Review these three lines\n追記🌱");
  editor.set_selected_range({ start: 2, end: 9 });
  view.pickFile("two.ts", cx);
  await run();
  view.pickFile("one.ts", cx);
  await run();
  assert.deepEqual([view.anchor, view.cursor, view.side], [67, 69, "new"]);
  assert.deepEqual(revealed, [69]);
  assert.deepEqual(editor.selected_range(), { start: 2, end: 9 });
  view.saveComment(cx);
  const saved = view.savedComments()[0];
  assert.ok(saved);
  view.openPath("one.ts", 18, cx);
  view.startComment(cx, saved);
  assert.deepEqual(editor.selected_range(), { start: saved.text.length, end: saved.text.length });
  assert.deepEqual([view.anchor, view.cursor, view.commentId], [67, 69, saved.id]);
  view.pickFile("two.ts", cx);
  await run();
  view.openPath("one.ts", 27, cx);
  await run();
  assert.deepEqual([view.anchor, view.cursor], [-1, 27]);
  assert.equal(view.composing?.id, saved.id);
  assert.deepEqual(revealed, [69, 18, 69, 27]);
});

await test("staleness covers the entire selected code including earlier lines, context and both sides of replacements", () => {
  const { view } = harness();
  const patch = "@@ -1,3 +1,3 @@\n kept\n-old\n+new\n last";
  const c = { file: "one.ts", side: "new" as const, start: 1, end: 3, text: "test", id: 7 };
  const stale = (lines: string) => {
    view.comments = [{ ...c, lines }];
    return view.placed()[0]?.stale;
  };
  view.setRows(diffRows(patch));
  assert.equal(stale(" kept\n-old\n+new\n last"), false);
  assert.equal(stale(" kept\n-previous\n+new\n last"), true);
  assert.equal(stale(" kept\n new\n last"), false);
  assert.equal(stale(" kept\n other\n last"), true);
  assert.equal(stale(" first\n+new\n last"), true);
  view.setRows(diffRows("@@ -1,3 +1,3 @@\n kept\n new\n last"));
  assert.equal(stale(" kept\n+new\n last"), false);
  view.setRows(diffRows("@@ -2,2 +2,2 @@\n new\n last"));
  assert.equal(stale(" kept\n+new\n last"), true);
});

await test("only one pane can deliver the shared review, even when the target refuses or the sender closes", async () => {
  shared.clear();
  writes.length = 0;
  const a = harness(),
    b = harness();
  a.view.startComment(a.cx);
  a.editor.set_value("send this once");
  a.view.saveComment(a.cx);
  a.view.send(a.cx);
  b.view.send(b.cx);
  assert.equal(b.pending(), 0);
  fixture.pid++;
  await a.run();
  assert.equal(writes.length, 0);
  a.view.send(a.cx);
  await a.view.close();
  b.view.send(b.cx);
  await a.run();
  await b.run();
  assert.equal(writes.length, 1);
  assert.deepEqual(b.view.savedComments(), []);
});

await test("a second pane's additions and edits survive another pane's in-flight send", async () => {
  shared.clear();
  writes.length = 0;
  const a = harness(),
    b = harness();
  a.view.startComment(a.cx);
  a.editor.set_value("original");
  a.view.saveComment(a.cx);
  a.view.send(a.cx);
  const first = a.view.savedComments()[0];
  assert.ok(first);
  b.view.startComment(b.cx, first);
  b.editor.set_value("updated");
  b.view.saveComment(b.cx);
  b.view.startComment(b.cx);
  b.editor.set_value("another");
  b.view.saveComment(b.cx);
  await a.run();
  assert.match(writes[0]?.at(-1) ?? "", /original/);
  assert.deepEqual(writes[0]?.slice(0, -1), ["send", "--", "t1"]);
  assert.deepEqual(
    a.view.savedComments().map((c) => c.text),
    ["updated", "another"],
  );
});

await test("an explicit stale target cannot fall back to another agent", () => {
  shared.clear();
  const a = harness();
  a.view.startComment(a.cx);
  a.editor.set_value("keep this");
  a.view.saveComment(a.cx);
  a.view.send(a.cx, { ...selectedTarget(local), address: "gone" });
  assert.match(a.view.note?.text ?? "", /agent/i);
  assert.equal(a.view.savedComments().length, 1);
});

await test("choosing a review recipient checks the process shown when the list opened", async (t) => {
  const original = { ...fixture };
  t.after(() => Object.assign(fixture, original));
  for (const kind of ["foreground", "child", "batch"]) {
    shared.clear();
    writes.length = 0;
    Object.assign(fixture, {
      pid: 4,
      state: "idle",
      screen: emptyScreen,
      foreground: kind === "batch" ? "cmd.exe" : kind === "child" ? "bash" : "pi",
      argv: kind === "batch" ? ["cmd.exe", "/d", "/c", "pi.cmd"] : kind === "child" ? ["bash", "--rcfile", "qa", "-i"] : ["pi"],
      codexChild: 91,
      batchChildren: ["91 pi.exe", "92 pi.exe", "92 pi.exe", "92 pi.exe", "92 pi.exe"],
    });
    const { view, cx, editor, run, pending } = harness();
    Object.assign(view, { pickerList: { scroll_to_item() {} }, pickerInput: { set_value() {}, value: () => "", focus() {} } });
    view.startComment(cx);
    editor.set_value("keep this in the original conversation");
    view.saveComment(cx);
    view.command("send-to", cx);
    await run();
    if (kind === "foreground") fixture.pid++;
    if (kind === "child") fixture.codexChild++;
    view.pickSelected(false, cx);
    while (pending()) await run();
    assert.equal(writes.length, 0, kind);
    assert.equal(view.savedComments().length, 1, kind);
    assert.match(view.note?.text ?? "", /agent|process|terminal/i, kind);
    view.command("send-to", cx);
    await run();
    view.pickSelected(false, cx);
    while (pending()) await run();
    assert.equal(writes.length, 1, kind);
    assert.equal(view.savedComments().length, 0, kind);
  }
});

await test("review checks the current process and terminal editor before sending", async () => {
  shared.clear();
  writes.length = 0;
  const { view, cx, editor, run } = harness();
  view.startComment(cx);
  editor.set_value("do not lose this");
  view.saveComment(cx);
  view.send(cx);
  fixture.pid++;
  await run();
  assert.equal(writes.length, 0);
  assert.equal(view.savedComments().length, 1);
  fixture.screen = emptyScreen.replace("\n\n", "\nunfinished\n");
  view.send(cx);
  await run();
  assert.equal(writes.length, 0);
  assert.equal(view.savedComments().length, 1);
  fixture.state = "idle";
  fixture.screen = emptyScreen;
  view.send(cx);
  await run();
  assert.deepEqual(writes[0]?.slice(0, -1), ["send", "--if", "idle", "--", "t1"]);
  assert.deepEqual(view.savedComments(), []);
});

await test("a review refreshes the editor after exactly one finishing turn before it sends any comments", async (t) => {
  const before = { ...fixture };
  t.after(() => Object.assign(fixture, before));
  for (const step of ["done", "idle", "draft", "blocked", "working", "two turns", "pid", "another turn", "closed"]) {
    shared.clear();
    writes.length = 0;
    let reads = 0;
    const { view, cx, editor, run } = harness();
    fixture.state = "working";
    fixture.screen = emptyScreen;
    fixture.onRead = () => {
      reads++;
      if (reads === 1) {
        fixture.turn += step === "two turns" ? 2 : 1;
        fixture.state = ["idle", "blocked", "working"].includes(step) ? step : "done";
        if (step === "draft") fixture.screen = emptyScreen.replace("\n\n", "\nkeep this\n");
        if (step === "pid") fixture.pid++;
      } else {
        if (step === "another turn") fixture.turn++;
        if (step === "closed") void view.close();
      }
    };
    view.startComment(cx);
    editor.set_value(step);
    view.saveComment(cx);
    view.send(cx);
    await run();
    const allowed = step === "done" || step === "idle";
    assert.equal(writes.length, allowed ? 1 : 0, step);
    assert.equal(view.savedComments().length, allowed ? 0 : 1, step);
    if (allowed) {
      assert.equal(reads, 2);
      assert.deepEqual(writes[0]?.slice(0, -1), ["send", ...(step === "idle" ? ["--if", "idle"] : []), "--", "t1"]);
    }
  }
});

await test("a completed turn during Review connection setup rechecks the editor and preserves comments on a change", async (t) => {
  const before = { ...fixture };
  t.after(() => Object.assign(fixture, before));
  for (const step of ["done", "idle", "draft", "pid", "repeated", "missing receipt", "delayed", "delayed draft"]) {
    shared.clear();
    writes.length = 0;
    let helpers = 0,
      reads = 0;
    const { view, cx, editor, run } = harness();
    fixture.state = "working";
    fixture.screen = emptyScreen;
    fixture.onRead = () => {
      reads++;
    };
    fixture.beforeSend = () => {
      if (++helpers > 1 && step !== "repeated") return;
      if (step.startsWith("delayed")) {
        setImmediate(() => {
          fixture.turn++;
          fixture.state = "done";
          if (step === "delayed draft") fixture.screen = emptyScreen.replace("\n\n", "\nkeep this\n");
        });
        return { code: 3, stdout: "turn_completed_before_send\n", stderr: "" };
      }
      fixture.turn++;
      fixture.state = step === "idle" ? "idle" : "done";
      if (step === "draft") fixture.screen = emptyScreen.replace("\n\n", "\nkeep this\n");
      if (step === "pid") fixture.pid++;
      return step === "missing receipt"
        ? { code: 0, stdout: "", stderr: "" }
        : { code: 3, stdout: "turn_completed_before_send\n", stderr: "" };
    };
    view.startComment(cx);
    editor.set_value(step);
    view.saveComment(cx);
    view.send(cx);
    await run();
    const allowed = step === "idle" || step === "done" || step === "delayed";
    assert.equal(writes.length, allowed ? 1 : 0, step);
    assert.equal(view.savedComments().length, allowed ? 0 : 1, step);
    assert.ok(helpers <= 2, step);
    if (allowed) assert.equal(reads, 2);
  }
});

await test("review keeps comments while the foreground is a shell or the compact OpenCode editor is occupied", async (t) => {
  const { app } = local;
  const { screen } = fixture;
  t.after(() => {
    local.app = app;
    Object.assign(fixture, { screen, foreground: "" });
  });
  shared.clear();
  writes.length = 0;
  const { view, cx, editor, run } = harness();
  view.startComment(cx);
  editor.set_value("please check");
  view.saveComment(cx);
  for (const foreground of ["-zsh", "C:\\Windows\\System32\\cmd.exe", "/usr/bin/nvim"]) {
    fixture.foreground = foreground;
    view.send(cx);
    if (foreground === "-zsh") {
      await run();
      assert.match(view.note?.text ?? "", /could not confirm that the same agent/i);
    } else assert.match(view.note?.text ?? "", /no longer available/i);
    assert.deepEqual(writes, []);
    assert.equal(view.savedComments().length, 1);
  }
  fixture.foreground = "opencode.exe";
  local.app = "opencode";
  const ready = " ┃\n ┃\n ┃\n ┃ QA Demo\n ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀\n /…/repo";
  for (const [prompt, reason] of [
    [ready.replace("QA Demo", "Shell"), /shell mode/i],
    [ready.replace(" ┃\n ┃\n", " ┃\n ┃ draft\n"), /clear the text/i],
    ["     part           esc\n\n     No sessions found\n\n       pin/unpin ctrl+f\n\n" + ready, /resolve the current/i],
    ["    Rename esc\n    session\n\n    title\n       Submit\n\n" + ready, /resolve the current/i],
    ["     Search mode  esc\n\n     Recent\n ┃ ▪ QA Two\n       favorite\n       ctrl+f\n\n" + ready, /resolve the current/i],
    [
      "     Help                                            esc/enter\n\n     Press ctrl+p to see all available actions\n     in any context.\n     ok enter\n\n" +
        ready,
      /resolve the current/i,
    ],
    ["     Status                         esc\n\n     No MCP servers\n     ok enter\n\n" + ready, /resolve the current/i],
  ] as const) {
    fixture.screen = prompt;
    view.send(cx);
    await run();
    assert.match(view.note?.text ?? "", reason);
    assert.deepEqual(writes, []);
    assert.equal(view.savedComments().length, 1);
  }
  fixture.screen = ready;
  view.send(cx);
  await run();
  assert.equal(writes.length, 1);
  assert.equal(view.savedComments().length, 0);
});

await test("Review keeps a comment when a shell no longer has a Codex child", async (t) => {
  const before = { ...local },
    original = { ...fixture };
  t.after(() => {
    Object.assign(local, before);
    Object.assign(fixture, original);
  });
  shared.clear();
  writes.length = 0;
  const { view, cx, editor, run } = harness();
  local.app = "codex";
  fixture.foreground = "bash";
  fixture.state = "idle";
  fixture.pid = 4;
  fixture.screen = "› Ask Codex to do anything\n\n  gpt-5.4 default · /project";
  view.startComment(cx);
  editor.set_value("review on the same terminal");
  view.saveComment(cx);
  view.send(cx);
  await run();
  assert.deepEqual(writes, []);
  assert.equal(view.savedComments().length, 1);
  fixture.codexChild = 93;
  view.send(cx);
  await run();
  assert.equal(writes.length, 1);
  assert.deepEqual(view.savedComments(), []);
});

await test("Review verifies the Windows launcher again when Pi moves to the next turn", async (t) => {
  const before = { ...local },
    original = { ...fixture };
  t.after(() => {
    Object.assign(local, before);
    Object.assign(fixture, original);
  });
  for (const child of ["", "18 node.exe", "18 pi.exe\n20 pi.exe", "19 pi.exe", "18 pi.exe"]) {
    shared.clear();
    writes.length = 0;
    const { view, cx, editor, run } = harness();
    local.app = "pi";
    local.status = "working";
    fixture.state = "working";
    fixture.pid = 4;
    fixture.foreground = "cmd.exe";
    fixture.argv = ["cmd.exe", "/d", "/c", "C:\\tools\\pi.cmd"];
    fixture.batchChildren = ["18 pi.exe", child, child];
    fixture.turn = 1;
    fixture.screen = emptyScreen;
    fixture.onRead = () => {
      fixture.state = "idle";
      local.status = "idle";
      fixture.turn = 2;
    };
    view.startComment(cx);
    editor.set_value("inspect the launch script");
    view.saveComment(cx);
    view.send(cx);
    await run();
    const sent = child === "18 pi.exe";
    assert.equal(writes.length, Number(sent), child + " " + view.note?.text);
    assert.equal(view.savedComments().length, Number(!sent), child);
  }
});

await test("Windows Grok preserves review line breaks and keeps comments it cannot type", async (t) => {
  const before = { ...local },
    original = { ...fixture };
  t.after(() => {
    Object.assign(local, before);
    Object.assign(fixture, original);
  });
  for (const body of ["First line\nSecond line", "𠮷野家"]) {
    shared.clear();
    writes.length = 0;
    const { view, cx, editor, run } = harness();
    local.app = "grok";
    fixture.foreground = "grok.exe";
    fixture.state = "idle";
    fixture.screen = "minimal · /help\n❯\nLocal QA · auto-review · 1.3k / 200k (1%) · ctrl+o transcript";
    view.startComment(cx);
    editor.set_value(body);
    view.saveComment(cx);
    view.send(cx);
    await run();
    if (body.includes("𠮷")) {
      assert.deepEqual(writes, []);
      assert.equal(view.savedComments()[0]?.text, body);
      assert.match(view.note?.text ?? "", /Grok.*Windows/);
    } else {
      assert.equal(writes.length, 1);
      assert.match(writes[0]?.at(-1) ?? "", /First line\x1b\nSecond line/);
      assert.deepEqual(view.savedComments(), []);
    }
  }
});

await test("Grok review delivery waits for an empty editor, including during a streaming turn", async (t) => {
  const before = { ...local },
    original = { ...fixture };
  t.after(() => {
    Object.assign(local, before);
    Object.assign(fixture, original);
  });
  shared.clear();
  writes.length = 0;
  const { view, cx, editor, run } = harness();
  local.app = "grok";
  fixture.foreground = "MainThread";
  fixture.state = "working";
  view.startComment(cx);
  editor.set_value("review from Grok");
  view.saveComment(cx);
  const ready =
    "  ╭───────────────────────╮\n  │ ❯    │\n  ╰────────── Local QA · auto-review ─╯\n  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts";
  for (const raw of [
    ready.replace("❯", "❯ unsent").replace("Shift+Tab", "Enter:queue  │  Shift+Tab"),
    "❯ draft\nLocal QA · auto-review · 136 / 200k (0%) · ctrl+o transcript",
    "minimal · /help\n❯ private-draft\n  ❯\nLocal QA · auto-review · 136 / 200k (0%) · ctrl+o transcript",
    "!\nRun shell command · ctrl+o transcript",
    ready.replace("❯", "!").replace("Local QA · auto-review", "Run shell command"),
    "  ┌─── [✗] ─┐\n  │  dialog │\n  └─────────┘\n" + ready,
    "  ┌─── [✗] ─┐\n確│  dialog │\n  └─────────┘\n" + ready,
    "Connecting…\nctrl+q  quit",
  ]) {
    fixture.screen = raw;
    view.send(cx);
    await run();
    assert.deepEqual(writes, []);
    assert.equal(view.savedComments().length, 1);
  }
  fixture.screen = ready;
  view.send(cx);
  await run();
  assert.equal(writes.length, 1);
  assert.deepEqual(view.savedComments(), []);
});

await test("Copilot sign-in and unfinished input keep review comments until an editor is ready, including after an error", async () => {
  const before = { ...local },
    state = fixture.state,
    screen = fixture.screen;
  try {
    shared.clear();
    writes.length = 0;
    const { view, cx, editor, run } = harness();
    local.app = "copilot";
    view.startComment(cx);
    editor.set_value("one delivery");
    view.saveComment(cx);
    const ready = "──────────\n❯\n──────────\n Interactive · Manual Approval · / commands · tab next tab     demo-qa";
    const framed = "╻▄▄▄▄▄▄▄▄▄▄\n┃\n╹▀▀▀▀▀▀▀▀▀▀\n ← open sidebar · Interactive · Manual Approval";
    for (const prompt of [
      "Please use /login to sign in to use Copilot\n /tmp/test    Run on: This computer ctrl+e change environment\n" + ready,
      ready.replace("❯", "❯ partial"),
      ready.replace("❯", "Start of Prompt Indicator unfinished"),
      ready.replace(" Interactive", " -- NORMAL -- · Interactive"),
      framed.replace("┃", "┃ first\n┃ second"),
      framed.replace("Interactive", "Shell"),
    ]) {
      fixture.screen = prompt;
      view.send(cx);
      await run();
      assert.equal(writes.length, 0);
      assert.equal(view.savedComments().length, 1);
    }
    local.status = "blocked";
    fixture.screen = ready;
    fixture.state = "blocked";
    view.send(cx);
    assert.match(view.note?.text ?? "", /waiting at a prompt/);
    assert.equal(writes.length, 0);
    fixture.state = "error";
    fixture.screen = framed;
    view.send(cx);
    await run();
    assert.deepEqual(writes[0]?.slice(0, -1), ["send", "--", "t1"]);
    assert.equal(view.savedComments().length, 0);
  } finally {
    Object.assign(local, before);
    fixture.state = state;
    fixture.screen = screen;
  }
});

await test("switching to files scrolls the selected file into view, including after a full page of movement", () => {
  const { view, cx } = harness();
  const shown: number[] = [];
  const rows = Array.from({ length: 51 }, (_, i) => ({ path: i === 18 ? "one.ts" : i + ".ts" }));
  Object.assign(view, {
    nav: { hidden: false },
    navRows: () => rows,
    navList: { scroll_to_item: (i: number) => shown.push(i), viewport_size: () => ({ height: 280 }) },
  });
  view.command("switch-pane", cx);
  assert.deepEqual(shown, [18]);
  view.command("page-down", cx);
  assert.equal(shown.at(-1), 28);
  assert.equal(view.open, "28.ts");
  view.command("half-up", cx);
  assert.equal(view.open, "23.ts");
});

await test("left reveals an offscreen parent and right enters its first child", () => {
  const { view, cx } = harness();
  const shown: number[] = [];
  const rows = [{ dir: "dir", depth: 0, open: true }, ...Array.from({ length: 400 }, (_, i) => ({ depth: 1, path: "dir/" + i }))];
  Object.assign(view, {
    nav: { hidden: false },
    open: "dir/399",
    navRows: () => rows,
    navList: { scroll_to_item: (i: number) => shown.push(i) },
  });
  view.command("switch-pane", cx);
  view.command("left", cx);
  view.command("right", cx);
  assert.deepEqual(shown, [400, 0, 1]);
  assert.equal(view.open, "dir/0");
});

await test("next and previous comment visit overlapping comments individually and ignore hunk headers", () => {
  shared.clear();
  const { view, cx } = harness();
  const base: Comment = { file: "one.ts", start: 1, end: 1, side: "new", id: 1, lines: "+A", text: "first" };
  view.setRows([
    { kind: "@", old: 0, new: 1, raw: "@@", text: "@@" },
    { kind: "+", new: 1, raw: "+A", text: "A" },
    { kind: "+", new: 2, raw: "+B", text: "B" },
  ]);
  view.comments = [base, { ...base, id: 2, text: "second" }, { ...base, start: 2, end: 2, id: 3, lines: "+B" }];
  view.cursor = 0;
  assert.equal(view.commentAt(), null);
  for (const id of [1, 2, 3, 1]) {
    view.command("next-comment", cx);
    assert.equal(view.commentAt()?.id, id);
  }
  view.command("prev-comment", cx);
  assert.equal(view.commentAt()?.id, 3);
  assert.equal(view.cursor, 2);
});

await test("old and new comments on a split context row are independent", () => {
  const { view } = harness();
  const base: Comment = { file: "one.ts", start: 1, end: 1, side: "old", id: 1, lines: " A", text: "old" };
  view.comments = [base, { ...base, id: 2, side: "new", text: "new" }];
  Object.assign(view, { split: true, diffWidth: 1400 });
  view.setRows([{ kind: " ", old: 1, new: 1, raw: " A", text: "A" }]);
  view.side = "new";
  assert.equal(view.commentAt()?.id, 2);
  view.side = "old";
  assert.equal(view.commentAt()?.id, 1);
});

await test("a stale concurrent edit must be confirmed before it becomes a separate comment", () => {
  shared.clear();
  const a = harness(),
    b = harness();
  a.view.startComment(a.cx);
  a.editor.set_value("first");
  a.view.saveComment(a.cx);
  const original = a.view.savedComments()[0];
  assert.ok(original);
  a.view.startComment(a.cx, original);
  b.view.startComment(b.cx, original);
  a.editor.set_value("new text");
  a.view.saveComment(a.cx);
  b.view.deleteComment(original, b.cx);
  assert.equal(b.view.savedComments()[0]?.text, "new text");
  assert.equal(b.view.composing?.id, original.id);
  b.editor.set_value("other edit");
  b.view.saveComment(b.cx);
  assert.deepEqual(
    b.view.savedComments().map((c) => c.text),
    ["new text"],
  );
  assert.equal(b.editor.value(), "other edit");
  b.view.saveComment(b.cx);
  assert.deepEqual(
    b.view.savedComments().map((c) => c.text),
    ["new text", "other edit"],
  );
});
