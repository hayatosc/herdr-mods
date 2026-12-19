import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const writes: string[][] = [];
const store = new Map<string, unknown>();
const commands: unknown[] = [];
const fixture = { cwd: "/outer/inner", on: null as string | null, root: "/outer", writes, store, commands, pane: "terminal" };
Object.assign(globalThis, { changesFixture: fixture });
const host =
  "data:text/javascript," +
  encodeURIComponent(`
  const fixture = globalThis.changesFixture;
  export class View {}
  export const focused = () => ({ cwd: fixture.cwd, pane:fixture.pane, tab:"current" });
  export const spaces = () => [{ active: true, machine: fixture.on, folder:"/outer", tabs:[{id:"other"},{id:"current",active:true}] }];
  export const panes = () => ["hidden", "remote", "beside", "selected"].map((pane,i) => ({pane,mod:"review",tab:i?"current":"other"}));
  export const shared = key => fixture.store.get(key);
  export const setShared = (key, v) => fixture.store.set(key, v);
  export const run = (...args) => fixture.commands.push(args);
  export const exec = async (_, args) => {
    const ok = stdout => ({code: 0, stdout, stderr: ""});
    if (args.includes("--show-toplevel")) return fixture.root ? ok(fixture.root + "\\n") : {code: 128};
    if (args.includes("--verify")) return ok("HEAD");
    if (args.includes("diff")) return ok("1\\t0\\tfile.ts\\0");
    fixture.writes.push(args);
    return ok("");
  };
  export const repoStatus = async () => ({
    status: {code: 0, stdout: " M file.ts\\0"}, started: Date.now() + 1, pollAt: Date.now() + 10000, watchAt: 0,
  });
  export let palette, checking, watchFolder, window, props, nextCommand,
    div, h_flex, v_flex, Input, InputState, Scrollbar, v_virtual_list;
`);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (["herdr", "gpui-kit", "gpui-base", "../../../../shared/repository.ts"].includes(name)) return { url: host, shortCircuit: true };
    return next(name, context);
  },
});
type Panel = {
  root: string | null;
  message: string;
  refresh(cx: object): void;
  review(path: string, cx: object): void;
  commit(cx: object): void;
  canCommit(): boolean;
};
const { default: Changes }: { default: new () => Panel } = await import(new URL("../mods/changes-plus/main.ts", import.meta.url).href);
hooks.deregister();

function panel() {
  Object.assign(fixture, { root: "/outer", cwd: "/outer/inner", on: null, pane: "terminal" });
  store.clear();
  commands.length = 0;
  writes.length = 0;
  const view = new Changes();
  let visible = "";
  let selection = { start: 0, end: 0 };
  const pending: (() => Promise<void>)[] = [];
  const cx = { notify() {}, spawn: (fn: (cx: object) => Promise<void>) => pending.push(() => fn(cx)) };
  const type = (text: string) => {
    visible = view.message = text;
    selection = { start: text.length, end: text.length };
  };
  const input = {
    set_value(value: string) {
      type(value);
      selection = { start: 0, end: 0 };
    },
    selected_range: () => selection,
    set_selected_range(range: typeof selection) {
      selection = range;
    },
  };
  Object.assign(view, { input, watch() {} });
  const flush = async () => {
    while (pending.length) await pending.shift()?.();
  };
  const refresh = async (root: string) => {
    fixture.root = root;
    view.refresh(cx);
    await flush();
    assert.equal(visible, view.message);
    return visible;
  };
  return { view, cx, flush, type, refresh, input };
}

await test("changes open in the focused review or its visible neighbor before another tab", async () => {
  const { view, cx, refresh } = panel();
  const local = { cwd: "/outer" };
  const remote = { ...local, on: "host" };
  store.set("pane.folders", { hidden: local, remote, beside: local, selected: local });
  const open = async (focus: string, expected: string) => {
    fixture.pane = focus;
    await refresh("/outer");
    commands.length = 0;
    store.delete("review.open");
    view.review("file.ts", cx);
    assert.partialDeepStrictEqual(store.get("review.open"), { pane: expected, path: "file.ts", root: "/outer", on: null });
    assert.deepEqual(commands.at(-1), ["pane.focus", { pane: expected }]);
  };
  await open("selected", "selected");
  await open("terminal", "beside");
  store.set("pane.folders", { hidden: local, beside: remote });
  await open("terminal", "hidden");
  assert.deepEqual(commands[0], ["tab.select", { id: "other" }]);
});

await test("an unresolved review pane cannot commit the space repository", async () => {
  const { view, type, cx, refresh, flush } = panel();
  await refresh("/outer");
  type("for the terminal");
  fixture.pane = "selected";
  await refresh("/outer");
  assert.equal(view.root, null);
  assert.equal(view.canCommit(), false);
  view.commit(cx);
  await flush();
  assert.deepEqual(writes, []);
  store.set("pane.folders", { selected: { cwd: "/outer/inner" } });
  assert.equal(await refresh("/outer/inner"), "");
  fixture.pane = "terminal";
  assert.equal(await refresh("/outer"), "for the terminal");
});

await test("one folder can move between parent and nested repositories without sharing their drafts", async () => {
  const { view, type, refresh } = panel();
  await refresh("/outer");
  type("親フォルダ");
  assert.equal(await refresh("/outer/inner"), "");
  assert.equal(view.canCommit(), false);
  type("nested");
  assert.equal(await refresh("/outer"), "親フォルダ");
  assert.equal(await refresh(""), "");
  assert.equal(view.canCommit(), false);
  assert.equal(await refresh("/outer/inner"), "nested");
  fixture.on = "second-machine";
  assert.equal(await refresh("/outer/inner"), "");
  fixture.on = null;
  assert.equal(await refresh("/outer/inner"), "nested");
});

await test("switching back to a repository restores its commit draft caret and selection", async () => {
  const { type, refresh, input } = panel();
  await refresh("/outer");
  type("日本語🌸の下書き");
  input.set_selected_range({ start: 3, end: 5 });
  await refresh("/outer/inner");
  type("nested");
  assert.equal(await refresh("/outer"), "日本語🌸の下書き");
  assert.deepEqual(input.selected_range(), { start: 3, end: 5 });
  assert.equal(await refresh("/outer/inner"), "nested");
  assert.deepEqual(input.selected_range(), { start: 6, end: 6 });
});

await test("a root change since the last status prevents even the staging step", async () => {
  const { view, type, cx, refresh, flush } = panel();
  await refresh("/outer");
  type("for the parent");
  fixture.root = "/outer/inner";
  view.commit(cx);
  await flush();
  assert.deepEqual(writes, []);
  assert.equal(view.message, "");
  assert.equal(await refresh("/outer"), "for the parent");
});

await test("trailing whitespace belongs to the folder name returned by Git", async () => {
  const { view, type, refresh } = panel();
  await refresh("/outer");
  type("first");
  assert.equal(await refresh("/outer "), "");
  assert.equal(view.root, "/outer ");
  type("second");
  assert.equal(await refresh("/outer"), "first");
  assert.equal(await refresh("/outer "), "second");
});

await test("switching panes before the repository check finishes cancels the commit", async () => {
  const { view, type, cx, refresh, flush } = panel();
  await refresh("/outer");
  type("message");
  view.commit(cx);
  fixture.cwd = "/another";
  view.refresh(cx);
  fixture.root = "/another";
  await flush();
  assert.deepEqual(writes, []);
  assert.equal(view.root, "/another");
  assert.equal(view.message, "");
  fixture.cwd = "/outer";
  assert.equal(await refresh("/outer"), "message");
});

await test("typing before the first status result preserves the pending draft", async () => {
  const { view, type, cx, flush } = panel();
  view.refresh(cx);
  type("draft");
  await flush();
  assert.equal(view.message, "draft");
});

await test("typing as a repository reopens inserts at its saved caret without replacing the draft", async () => {
  const { view, type, cx, flush, refresh, input } = panel();
  await refresh("/outer");
  type("左🌸右");
  input.set_selected_range({ start: 3, end: 3 });
  fixture.cwd = "/other";
  await refresh("/other");
  type("other");
  fixture.cwd = "/outer/inner";
  fixture.root = "/outer";
  view.refresh(cx);
  type("赤🌱青");
  input.set_selected_range({ start: 1, end: 3 });
  await flush();
  assert.equal(view.message, "左🌸赤🌱青右");
  assert.deepEqual(input.selected_range(), { start: 4, end: 6 });
  fixture.cwd = "/other";
  assert.equal(await refresh("/other"), "other");
  fixture.cwd = "/outer/inner";
  assert.equal(await refresh("/outer"), "左🌸赤🌱青右");
});

await test("edits left before the Git root resolves are consumed once by the matching location and machine", async () => {
  const { view, type, cx, refresh, input } = panel();
  await refresh("/outer");
  type("a🌸b");
  input.set_selected_range({ start: 1, end: 3 });
  fixture.cwd = "/outer/sibling";
  view.refresh(cx);
  type("first");
  fixture.on = "remote";
  assert.equal(await refresh("/outer"), "");
  type("remote");
  fixture.on = null;
  view.refresh(cx);
  type("second");
  assert.equal(await refresh("/outer"), "a🌸firstsecondb");
  fixture.on = "remote";
  assert.equal(await refresh("/outer"), "remote");
  fixture.on = null;
  assert.equal(await refresh("/outer"), "a🌸firstsecondb");
  assert.deepEqual(writes, []);
});

await test("a mock commit only clears its own message after both requests succeed", async () => {
  const { view, type, cx, refresh, flush } = panel();
  await refresh("/outer");
  type("original");
  view.commit(cx);
  view.commit(cx);
  type("next draft");
  await flush();
  assert.deepEqual(writes, [
    ["add", "-A"],
    ["commit", "-m", "original"],
  ]);
  assert.equal(view.message, "next draft");
});
