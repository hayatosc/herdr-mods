import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const host =
  "data:text/javascript," +
  encodeURIComponent(`
  export class View {}
  export const spaces = () => [], focused = () => ({cwd:"/project"});
  export const theme = () => new Proxy({}, {get: () => "#abbccd"});
  export const current = {text: "original", stamp: "1"};
  export const window = () => null;
  export const exec = async () => ({code:0, stdout:"P\\0" + current.stamp + "\\0T\\0\\0"});
  export const EditorState = { new: options => ({ ...options, released: false, release() {this.released=true;} }) };
  export const readTextFile = async path => {
    if (path.endsWith("open.ts")) return current.text;
    if (path.endsWith("large.csv")) throw new Error("over 1 MiB");
    if (path.endsWith("missing.csv")) return null;
    return path.endsWith(".html") ? "header\\0bytes" : path;
  };
  export const readHead = async () => ({text:"a,b\\n1,2\\n", size:2000000, bytes:524288});
  export const inspectFile = async (path, hint) => ({markdown: hint + " " + path});
  export const highlightFile = async () => null;
  export const fetchImage = async () => ({stamp:"42",bytes:Uint8Array.of(1, 2, 3)});
  export function div() {
    let id;
    const element = new Proxy({}, { get(_, name) {
      if (name === "id") return value => { id = value; return element; };
      if (name === "on_click") return fn => { if (id === "files-page-Next") current.next = fn; return element; };
      if (name === "on_item_click") return fn => { current.click = fn; return element; };
      if (name === "when") return (ok, render) => ok ? render(element) : element;
      return () => element;
    }});
    return element;
  }
  export const h_flex = div, v_flex = div, v_virtual_list = div, Scrollbar = { vertical: div }, settings = () => ({});
  export let svg, image, Editor, TextView, VirtualListScrollHandle, panes, watchFolder,
    props, shared, setShared, terminals, appHome, checking, writeImage;
`);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (["herdr", "gpui-kit", "gpui-base", "./remote.ts"].includes(name)) return { url: host, shortCircuit: true };
    return next(name, context);
  },
});
type View = {
  tree(palette: object, chat: null): void;
  rows(): { depth: number; path: string; dir: boolean }[];
  hoverAt(rows: ReturnType<View["rows"]>, y: number | null, cx: object, zoom: number): void;
  revealFile(rows: ReturnType<View["rows"]>, height: number, zoom: number): void;
  hovered: { path: string; top: number } | null;
  show(path: string, cx: object): void;
  refresh(cx: object): void;
  toggleSource(cx: object): void;
  setPage(page: number, cx: object): void;
  pageControls(t: object, preview: object): void;
  code: { value: string; released: boolean; soft_wrap?: boolean } | null;
  previewing: {
    id: string;
    view: string;
    stamp?: string;
    dirty?: boolean;
    source: boolean;
    errors: { text?: string; rendered?: string };
    markdown?: string;
    truncated?: boolean;
    pages?: string[];
    page: number;
  };
};
const { default: Files }: { default: new () => View } = await import(new URL("../mods/files-plus/main.ts", import.meta.url).href);
const {
  current,
}: {
  current: { text: string | null; stamp: string; click: (path: string, cx: object) => void; next: (event: object, cx: object) => void };
} = await import(host);
hooks.deregister();

function harness() {
  const pending: (() => Promise<void>)[] = [];
  const cx = { notify() {}, spawn: (fn: (context: object) => Promise<void>) => pending.push(() => fn(cx)) };
  const view = new Files();
  Object.assign(current, { text: "original", stamp: "1" });
  Object.assign(view, {
    root: "/project",
    context: { key: JSON.stringify({ cwd: "/project", on: null }), watch: { root: "/project" }, dirtyAt: 0 },
  });
  const flush = async () => {
    while (pending.length) await pending.shift()?.();
  };
  return { view, cx, pending, flush };
}

await test("a file click replaces the previous preview and its actions before the new read finishes", async () => {
  const { view, cx, flush } = harness();
  view.show("open.ts", cx);
  await flush();
  Object.assign(view, { entries: new Map([["", [{ name: "large.csv", dir: false }]]]) });
  view.tree({}, null);
  const frames: string[] = [];
  cx.notify = () => frames.push(view.previewing.id);
  current.click("large.csv", cx);
  assert.match(frames[0] ?? "", /large\.csv/);
  assert.equal(view.previewing.markdown, undefined);
  await flush();
  assert.equal(view.previewing.markdown, "csv /project/large.csv");
});

await test("the file tree flattens only visible descendants and aligns hover actions after scrolling", () => {
  const { view, cx } = harness();
  const entries = new Map([
    [
      "",
      [
        { dir: true, name: "cache" },
        { dir: true, name: "docs" },
        { dir: false, name: "root.txt" },
      ],
    ],
    ["cache", [{ dir: false, name: "hidden" }]],
    [
      "docs",
      [
        { dir: true, name: "old" },
        { dir: false, name: "a.md" },
      ],
    ],
    ["docs/old", [{ dir: false, name: "closed" }]],
  ]);
  Object.assign(view, {
    entries,
    folders: new Set(["docs", "cache"]),
    ignored: new Set(["cache"]),
    hideIgnored: true,
    treeScroll: { offset: () => ({ y: 35 }) },
  });
  const rows = view.rows();
  assert.deepEqual(
    rows.map((r) => [r.depth, r.path]),
    [
      [0, "docs"],
      [1, "docs/old"],
      [1, "docs/a.md"],
      [0, "root.txt"],
    ],
  );
  view.hoverAt(rows, 23, cx, 1);
  assert.equal(view.hovered?.path, "docs/a.md");
  assert.equal(view.hovered?.top, 21);
  view.hoverAt(rows, null, cx, 1);
  assert.equal(view.hovered, null);
});

await test("opening a preview reveals a clipped tree row without moving a fully visible selection", () => {
  const { view, cx } = harness();
  const rows = Array.from({ length: 150 }, (_, i) => ({ path: i + ".ts", depth: 0, dir: false }));
  const targets: [number, string][] = [];
  let offset = 0;
  Object.assign(view, {
    treeScroll: { offset: () => ({ y: offset }), scroll_to_item: (i: number, strategy: string) => targets.push([i, strategy]) },
  });
  view.show("121.ts", cx);
  for (const zoom of [1, 1.2, 0.9]) {
    const height = Math.round(28 * zoom) / zoom;
    targets.length = 0;
    offset = height * 106;
    view.revealFile(rows, height * 17, zoom);
    view.revealFile(rows, height * 16, zoom);
    view.revealFile(rows.slice(0, 50), height * 10, zoom);
    assert.deepEqual(targets, []);
    view.hoverAt(rows, height * 4 * zoom, cx, zoom);
    view.revealFile(rows, height * 16 - 1, zoom);
    assert.equal(view.hovered, null);
    offset = height * 121 + 1;
    view.revealFile(rows, height * 10, zoom);
    assert.deepEqual(targets, [
      [121, "center"],
      [121, "center"],
    ]);
  }
});

await test("flattening a full tree does not build graphical elements for its offscreen entries", () => {
  const { view, cx } = harness();
  const root = Array.from({ length: 10 }, (_, i) => ({ name: "dir" + i, dir: true }));
  const entries = new Map([["", root]]);
  for (const dir of root)
    entries.set(
      dir.name,
      Array.from({ length: 499 }, (_, i) => ({ name: "example" + i, dir: false })),
    );
  Object.assign(view, { entries, folders: new Set(root.map((d) => d.name)) });
  const rows = view.rows();
  assert.equal(rows.length, 5000);
  assert.equal(rows[4999]?.path, "dir9/example498");
  Object.assign(view, { treeScroll: { offset: () => ({ y: 10000 }) } });
  for (const zoom of [0.9, 1, 1.2]) {
    view.hoverAt(rows, 223, cx, zoom);
    const expected = Math.floor((10000 * zoom + 223) / Math.round(28 * zoom));
    assert.equal(view.hovered?.path, rows[expected]?.path);
  }
});

await test("binary HTML falls back to a rendered inspection without waiting for a source editor", async () => {
  const { view, cx, flush } = harness();
  view.show("binary.html", cx);
  await flush();
  assert.equal(view.previewing.view, "rendered");
  assert.equal(view.previewing.source, false);
  assert.equal(view.previewing.markdown, "auto /project/binary.html");
});

await test("the preview limit never sends half of a supplementary character to the native editor", async () => {
  const { view, cx, flush } = harness();
  const prefix = "x\n".repeat(199999);
  for (const tail of ["a🌸after", "🌸after"]) {
    current.text = prefix + tail;
    view.show("open.ts", cx);
    await flush();
    assert.equal(view.previewing.truncated, true);
    assert.equal(view.code?.value.slice(prefix.length), (tail.startsWith("a") ? "a" : "🌸") + "\n… (file truncated)");
  }
});

await test("the native editor soft-wraps long source lines without modifying the selection text", async () => {
  const { view, cx, flush } = harness();
  const short = "a".repeat(2000);
  for (const [text, wrap] of [
    [short + "\n" + short, false],
    ["a\n" + short + "🌸\nend", true],
    ["a\n".repeat(3000) + short + "b", true],
    ["😅🌸".repeat(2500), true],
    ["🙂\n".repeat(9000), false],
  ] as const) {
    current.text = text;
    view.show("open.ts", cx);
    await flush();
    assert.equal(Boolean(view.code?.soft_wrap), wrap);
    assert.equal(view.code?.value, text);
  }
});

await test("very long source lines span bounded, selectable pages without losing text on refresh", async () => {
  const { view, cx, flush } = harness();
  const text = "\n" + "【番】a🌸bすい\r\n".repeat(70) + "a👩‍💻éb🌸".repeat(12500);
  current.text = text;
  view.show("open.ts", cx);
  await flush();
  const pages = view.previewing.pages;
  assert.ok(pages && pages.length > 3);
  const selected = [];
  for (let page = 0; page < pages.length; page++) {
    view.setPage(page, cx);
    assert.equal(view.previewing.page, page);
    const value = view.code?.value;
    assert.ok(value && value.length < 17000);
    assert.doesNotMatch(value, /^(?:[\uDC00-\uDFFF\u200d\p{M}])|[\uD800-\uDBFF\u200d\r]$/u);
    selected.push(value);
  }
  assert.equal(selected.join(""), text);
  view.setPage(pages.length, cx);
  assert.equal(view.previewing.page, pages.length - 1);
  view.refresh(cx);
  await flush();
  assert.equal(view.previewing.page, pages.length - 1);
  assert.equal(view.code?.value, pages.at(-1));
  current.stamp = "2";
  current.text = "shorter";
  view.refresh(cx);
  await flush();
  assert.equal(view.previewing.page, 0);
  assert.equal(view.code?.value, "shorter");
});

await test("three queued page clicks advance three times and do not advance a different file", async () => {
  const { view, cx, flush } = harness();
  current.text = "🌸🟣".repeat(18000);
  view.show("open.ts", cx);
  await flush();
  view.pageControls({}, view.previewing);
  const next = current.next;
  for (let i = 0; i < 3; i++) next({}, cx);
  assert.equal(view.previewing.page, 3);
  view.show("another/open.ts", cx);
  await flush();
  next({}, cx);
  assert.equal(view.previewing.page, 0);
});

await test("a large CSV can switch between its table and truncated source while both loads are pending", async () => {
  const { view, cx, pending, flush } = harness();
  view.show("large.csv", cx);
  view.toggleSource(cx);
  view.toggleSource(cx);
  view.toggleSource(cx);
  assert.equal(pending.length, 2);
  await flush();
  assert.equal(view.previewing.truncated, true);
  assert.match(view.code?.value ?? "", /^a,b\n1,2\n.*\n… \(file truncated\)$/);
  view.toggleSource(cx);
  assert.equal(view.previewing.markdown, "csv /project/large.csv");
  assert.equal(pending.length, 0);
});

await test("failed source reads leave the rendered table available", async () => {
  const { view, cx, flush } = harness();
  view.show("missing.csv", cx);
  await flush();
  view.toggleSource(cx);
  await flush();
  assert.match(view.previewing.errors.text ?? "", /no longer available/);
  view.toggleSource(cx);
  assert.equal(view.previewing.errors.rendered, undefined);
  assert.equal(view.previewing.markdown, "csv /project/missing.csv");
});

await test("unrecognized PNG and SVG files show an error and SVG source stays accessible", async () => {
  const { view, cx, flush } = harness();
  for (const file of ["bad.png", "bad.svg"]) {
    view.show(file, cx);
    await flush();
    assert.match(view.previewing.errors.rendered ?? "", /Unrecognized image header/);
  }
  view.toggleSource(cx);
  await flush();
  assert.equal(view.code?.value, "/project/bad.svg");
});

await test("scroll state and pending results belong to the selected file", async () => {
  const { view, cx, pending, flush } = harness();
  view.show("one.ts", cx);
  const previous = pending.shift();
  const first = view.previewing.id;
  view.show("two.ts", cx);
  await flush();
  await previous?.();
  assert.notEqual(first, view.previewing.id);
  assert.equal(view.code?.value, "/project/two.ts");
});

await test("the first poll and coalesced folder changes keep an unchanged preview mounted", async () => {
  const { view, cx, pending, flush } = harness();
  view.show("open.ts", cx);
  await flush();
  const editor = view.code;
  assert.ok(editor);
  for (const dirty of [false, true]) {
    view.previewing.dirty = dirty;
    view.refresh(cx);
    await pending.shift()?.();
    assert.equal(view.code, editor);
    await flush();
    assert.equal(view.previewing.stamp, "1");
    assert.equal(view.code, editor);
    assert.equal(editor.released, false);
  }
});

await test("an edit before the first poll, deletion and recreation replace the visible contents", async () => {
  const { view, cx, flush } = harness();
  view.show("open.ts", cx);
  await flush();
  const first = view.code;
  assert.equal(first?.value, "original");
  current.text = "edited";
  view.refresh(cx);
  await flush();
  assert.equal(first.released, true);
  assert.equal(view.code?.value, "edited");
  current.stamp = "missing";
  current.text = null;
  view.refresh(cx);
  await flush();
  assert.match(view.previewing.errors.text ?? "", /no longer available/);
  assert.equal(view.code?.value, undefined);
  current.stamp = "2";
  current.text = "back";
  view.refresh(cx);
  await flush();
  assert.equal(view.previewing.errors.text, undefined);
  assert.equal(view.code?.value, "back");
});

await test("a slow refresh never replaces a different file or reverses a source toggle", async () => {
  const { view, cx, pending, flush } = harness();
  view.show("open.ts", cx);
  await flush();
  view.refresh(cx);
  await pending.shift()?.();
  const late = pending.shift();
  view.show("large.csv", cx);
  await flush();
  await late?.();
  assert.equal(view.previewing.markdown, "csv /project/large.csv");
  view.refresh(cx);
  await pending.shift()?.();
  view.toggleSource(cx);
  await flush();
  assert.equal(view.previewing.view, "source");
  assert.match(view.code?.value ?? "", /a,b/);
});
