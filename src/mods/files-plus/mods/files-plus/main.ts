// A lazy file browser for the focused pane's folder, with a read-only preview beside the tree.
// Started from Herdr's shipped `files` mod.
import type { Machine, Visit, Watch } from "../../../../shared/repository.ts";
import { repoStatus, palette } from "../../../../shared/repository.ts";
import { under, listFolders } from "./directory.ts";
import type { Context, Size, Color } from "gpui-kit";
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView, Scrollbar, v_virtual_list } from "gpui-base";
import {
  spaces,
  panes,
  focused,
  readTextFile,
  watchFolder,
  settings,
  window,
  props,
  shared,
  setShared,
  terminals,
  appHome,
  checking,
} from "herdr";
import * as fs from "fs/promises";
import { PER_FOLDER, folderMarks, parentOf, sortEntries } from "./listing.ts";
import { paneFolder } from "../../../../shared/pane.ts";
import { iconFor } from "./icons.ts";
import { HEIGHT, RADIUS, TEXT, changeColor } from "../../../../shared/look.ts";
import { languageFor, wantsBat } from "./languages.ts";
import { longestLine, parseAnsi } from "./bat.ts";
import { decodeBase64, extensionOf, fitSize, formatBytes, hashKey, imageInfo, previewKind, svgInfo } from "./preview.ts";
import { fetchImage, highlightFile, inspectFile, readHead } from "./remote.ts";

// Optional handoff to the Agent Chat mod, which owns these keys (agent-chat chat/files.js).
const CHAT_KEY = "agent-chat.chat";
const MENTION_KEY = "agent-chat.mention";
// The folder a mod pane shows, by pane id ({ [pane]: { cwd, on } }), e.g. the review mod's repository.
const PANE_FOLDERS = "pane.folders";
const HIDE_KEY = "files-plus.hideIgnored";
const ASSET = "mods/files-plus";

function location() {
  const space = spaces().find((s) => s.active),
    f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const shown = pane?.mod ? paneFolder(shared(PANE_FOLDERS), pane.pane) : null;
  if (shown?.cwd) return { cwd: shown.cwd, on: shown.on ?? null, space: space?.id };
  const on = f?.pane === null ? (f.terminal?.includes("/") ? (f.terminal.split("/")[0] ?? null) : null) : (space?.machine ?? null);
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const TEXT_LIMIT = 400000;
const HEAD_BYTES = 512 * 1024;
const LONG_LINE = 2000;
// image() reads only under the app home, so previewed images are copied there.
const CACHE = "cache/files-plus";
const CACHE_DAYS = 1;
const TOTAL = 5000;
const SPLIT_ROW_MIN = 640;

type Chat = { address: string; on: Machine };
function chatTarget(): Chat | null {
  const chat: unknown = shared(CHAT_KEY);
  if (
    !chat ||
    typeof chat !== "object" ||
    !("address" in chat) ||
    typeof chat.address !== "string" ||
    !terminals().some((t) => t.address === chat.address)
  )
    return null;
  return { address: chat.address, on: "on" in chat && typeof chat.on === "string" ? chat.on : null };
}
type FolderVisit = Visit & { cwd: string };
type Listing = Awaited<ReturnType<typeof listFolders>>;
type Palette = ReturnType<typeof palette>;
type CachedImage = Awaited<ReturnType<Files["cacheImage"]>>;
type Preview = {
  path: string;
  kind: ReturnType<typeof previewKind>["kind"];
  view: "source" | "rendered";
  hint?: string;
  source: boolean;
  image?: CachedImage;
  markdown?: string;
  bat?: string | null;
  plain?: boolean;
  text?: string;
  truncated?: boolean;
};
function preferences() {
  const { zoom, font_size, font_family } = settings();
  return {
    zoom: typeof zoom === "number" && zoom > 0 ? zoom : 1,
    font_size: typeof font_size === "number" ? font_size : 13,
    font_family: typeof font_family === "string" ? font_family : "JetBrains Mono",
  };
}
type Font = ReturnType<typeof preferences>;

export default class Files extends View {
  saved = new Map<string, { folders: Set<string>; file: string | null }>();
  entries: Listing["folders"] = new Map();
  folders = new Set<string>();
  pending = new Set<string>();
  marks: Record<string, string> = Object.create(null);
  inside: Record<string, string> = Object.create(null);
  ignored = new Set<string>();
  hideIgnored = false;
  size: Size | null = null;
  hovered: string | null = null;
  copied: { path: string } | null = null;
  box: Size | null = null;
  instance = "";
  windowActive?: boolean;
  context?: FolderVisit;
  root = "";
  on: Machine = null;
  top: string | null = null;
  file: string | null = null;
  error: string | null = null;
  limited = false;
  loading = false;
  previewing: Preview | null = null;
  fileError: string | null = null;
  code: EditorState | null = null;
  lines: ReturnType<typeof parseAnsi>["lines"] | null = null;
  longest = 0;
  codeWidth?: number;
  init(_props: unknown, cx: Context) {
    this.hideIgnored = localStorage.getItem(HIDE_KEY) === "1";
    this.size = null;
    this.hovered = null;
    this.copied = null;
    this.box = null;
    this.instance = Math.random().toString(36).slice(2, 8);
    if (checking()) return;
    cx.spawn(async () => this.sweepCache());
    this.refresh(cx);
    cx.timer.every(500, (cx) => this.refreshIfDue(cx));
  }

  refreshIfDue(cx: Context) {
    const active = window()?.active !== false,
      context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root: string, context: FolderVisit, cx: Context) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch: Watch = { root };
    context.watch = watch;
    cx.spawn(async (cx) => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context: FolderVisit | undefined) {
    return !!context && this.context === context && key() === context.key;
  }

  /** Applies a listing of `rels`, keeping folders listed elsewhere (a concurrent expand). */
  apply(listing: Listing, rels: string[]) {
    for (const rel of listing.missing) {
      for (const folder of [...this.folders])
        if (folder === rel || folder.startsWith(rel + "/")) {
          this.folders.delete(folder);
          this.entries.delete(folder);
        }
    }
    const listed = new Set(rels);
    for (const path of [...this.ignored]) if (listed.has(parentOf(path))) this.ignored.delete(path);
    for (const path of listing.ignored) this.ignored.add(path);
    for (const [rel, entries] of listing.folders) {
      if (rel && !this.folders.has(rel)) continue;
      const used = [...this.entries.entries()].filter(([p]) => p !== rel).reduce((n, [, e]) => n + e.length, 0);
      this.entries.set(rel, sortEntries(entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used)))));
      if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
    }
  }

  refresh(cx: Context) {
    const { cwd, on } = location(),
      next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd: cwd ?? "", on, dirtyAt: 0, watchAt: 0, pollAt: 0, catchUp: false };
      this.root = cwd ?? "";
      this.on = on;
      this.entries = new Map();
      this.folders = new Set(saved?.folders);
      this.pending = new Set();
      this.marks = Object.create(null);
      this.inside = Object.create(null);
      this.ignored = new Set();
      this.top = null;
      this.show(null);
      this.error = null;
      this.limited = false;
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    const context = this.context;
    if (!context) return;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async (cx) => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        const rels = ["", ...this.folders];
        const listing = await listFolders(cwd, rels, on);
        if (!this.current(context)) return;
        this.apply(listing, rels);
        this.top = listing.top;
        const marks: Record<string, string> = Object.create(null);
        let covered = dirtyAtListing;
        if (listing.top) {
          const root = listing.top;
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0)
            for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
              const xy = entry.slice(0, 2);
              marks[under(root, entry.slice(3))] =
                xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
            }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks;
        this.inside = listing.top ? folderMarks(marks, listing.top) : Object.create(null);
        this.error = null;
      } catch (e) {
        if (this.current(context)) this.error = String(e);
      } finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path: string, cx: Context) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders])
        if (folder === path || folder.startsWith(path + "/")) {
          this.folders.delete(folder);
          this.entries.delete(folder);
        }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        if (!context) return;
        this.pending.add(path);
        cx.spawn(async (cx) => {
          try {
            const listing = await listFolders(context.cwd, [path], context.on);
            if (this.current(context)) this.apply(listing, [path]);
          } catch (e) {
            if (this.current(context)) this.error = String(e);
          } finally {
            if (this.context === context) this.pending.delete(path);
            cx.notify();
          }
        });
      }
    }
    cx.notify();
  }

  async close() {
    this.dropImage();
  }

  async sweepCache() {
    const dir = `${appHome()}/${CACHE}`;
    const names = await fs.readdir(dir).catch(() => []);
    const cutoff = Date.now() - CACHE_DAYS * 86400000;
    for (const name of names) {
      const made = Number(name.split("-")[0]);
      if (Number.isFinite(made) && made < cutoff) await fs.unlink(`${dir}/${name}`).catch(() => {});
    }
  }

  dropImage() {
    const file = this.previewing?.image?.file;
    if (file) fs.unlink(file).catch(() => {});
  }

  /** Writes image bytes under the app home and returns what image() and the layout need. */
  async cacheImage(bytes: Uint8Array, ext: string, key: string, vector: boolean) {
    const dir = `${appHome()}/${CACHE}`;
    const name = `${Date.now()}-${this.instance}-${hashKey(key)}.${ext}`;
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(`${dir}/${name}`, bytes);
    return {
      src: `${CACHE}/${name}`,
      file: `${dir}/${name}`,
      info: vector ? svgInfo(bytes) : imageInfo(bytes),
      bytes: bytes.length,
      vector,
    };
  }

  show(path: string | null, cx?: Context) {
    this.code?.release();
    this.code = null;
    this.lines = null;
    this.file = path;
    this.fileError = null;
    this.dropImage();
    const how = path ? previewKind(path) : null;
    this.previewing = how && path ? { path, ...how, view: how.kind === "html" ? "source" : "rendered" } : null;
    if (!path || !cx || !this.previewing || !this.context) return;
    const preview = this.previewing,
      context = this.context,
      on = this.on,
      abs = under(this.root, path);
    const live = () => this.previewing === preview && this.current(context);
    cx.spawn(async (cx) => {
      try {
        if (preview.kind === "image" || preview.kind === "svg") await this.loadImage(preview, abs, on, live);
        else if (preview.kind === "rich") await this.loadRich(preview, abs, on, live);
        else await this.loadText(preview, abs, on, live);
      } catch (e) {
        if (live()) this.fileError = String(e instanceof Error ? e.message : e).replace(/^Error: /, "");
      } finally {
        cx.notify();
      }
    });
  }

  async loadText(preview: Preview, abs: string, on: Machine, live: () => boolean) {
    let text,
      truncated = false;
    try {
      text = await readTextFile(abs, { on });
    } catch {
      // readTextFile reads UTF-8 up to 1 MiB; show the start of anything larger.
      const head = await readHead(abs, on, HEAD_BYTES);
      if (!head) throw new Error("Cannot preview this file (too large or unreadable)");
      text = head.text;
      truncated = head.size > HEAD_BYTES;
    }
    if (!live()) return;
    if (text === null) throw new Error("This file is no longer available");
    if (text.includes("\0")) {
      Object.assign(preview, { kind: "rich", hint: "auto", source: false });
      return this.loadRich(preview, abs, on, live);
    }
    if (languageFor(preview.path) === "json" && text.length < 4000000 && !text.slice(0, 2000).includes("\n")) {
      try {
        text = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        /* Not one JSON document (JSON Lines, a fragment). */
      }
    }
    preview.text = text.length > TEXT_LIMIT ? text.slice(0, TEXT_LIMIT) : text;
    preview.truncated = truncated || text.length > TEXT_LIMIT;
    await this.loadColors(preview, abs, on);
    if (!live()) return;
    if (preview.kind === "text" || preview.view === "source") this.makeCode(preview);
  }

  async loadColors(preview: Preview, abs: string, on: Machine) {
    if (wantsBat(preview.path)) preview.bat = await highlightFile(abs, on, preview.truncated ? HEAD_BYTES : 1 << 20);
  }

  async loadImage(preview: Preview, abs: string, on: Machine, live: () => boolean) {
    const fetched = await fetchImage(abs, on);
    if (!live()) return;
    if ("tooLarge" in fetched) throw new Error(`Image too large to preview (${formatBytes(fetched.size)})`);
    const bytes = decodeBase64(fetched.base64);
    const image = await this.cacheImage(bytes, extensionOf(preview.path), JSON.stringify([on, abs, fetched.stamp]), preview.kind === "svg");
    if (live()) preview.image = image;
    else fs.unlink(image.file).catch(() => {});
  }

  async loadRich(preview: Preview, abs: string, on: Machine, live: () => boolean) {
    const result = await inspectFile(abs, preview.hint ?? "auto", on);
    if (!live()) return;
    preview.markdown = result.markdown ?? "";
    if (result.image?.base64) {
      const image = await this.cacheImage(
        decodeBase64(result.image.base64),
        result.image.ext || "png",
        JSON.stringify([on, abs, Date.now()]),
        false,
      );
      if (live()) preview.image = image;
      else fs.unlink(image.file).catch(() => {});
    }
  }

  makeCode(preview: Preview) {
    const t = palette(),
      parsed = preview.bat ? parseAnsi(preview.bat) : null;
    if (preview.text == null) return;
    this.code?.release();
    this.code = null;
    this.lines = null;
    if (parsed?.colored && !preview.plain) {
      const shown = (preview.text.match(/\n/g)?.length ?? 0) + 1;
      const lines = parsed.lines.length > shown ? parsed.lines.slice(0, shown) : parsed.lines,
        longest = longestLine(lines);
      // Each run is an element; a minified line would be thousands of them.
      if (longest <= LONG_LINE) {
        if (preview.truncated) lines.push([["dim", "… (file truncated)"]]);
        this.lines = lines;
        this.longest = longest;
        return;
      }
    }
    // Uncolored when bat colored it: Herdr's syntax for it is a stand-in or wrong.
    this.code = EditorState.new({
      language: parsed?.colored && preview.plain ? "txt" : languageFor(preview.path),
      readonly: true,
      value: preview.truncated ? preview.text + "\n… (file truncated)" : preview.text,
      syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 },
    });
  }

  toggleSource(cx: Context) {
    const preview = this.previewing;
    if (!preview?.source) return;
    preview.view = preview.view === "source" ? "rendered" : "source";
    if (preview.view === "source" && !this.code && !this.lines) {
      if (preview.text !== undefined) this.makeCode(preview);
      else {
        const context = this.context,
          on = this.on,
          abs = under(this.root, preview.path);
        const live = () => this.previewing === preview && this.current(context);
        cx.spawn(async (cx) => {
          try {
            const text = await readTextFile(abs, { on });
            if (!live() || text === null) return;
            preview.text = text.slice(0, TEXT_LIMIT);
            preview.truncated = text.length > TEXT_LIMIT;
            await this.loadColors(preview, abs, on);
            if (live() && preview.view === "source") this.makeCode(preview);
          } catch {
            if (live()) this.fileError = "Cannot read this file as text";
          } finally {
            cx.notify();
          }
        });
      }
    }
    cx.notify();
  }

  togglePlain(cx: Context) {
    const preview = this.previewing;
    if (!preview || preview.text === undefined) return;
    preview.plain = !preview.plain;
    this.makeCode(preview);
    cx.notify();
  }

  codeLines(t: Palette, font: Font) {
    const size = font.font_size || 13,
      height = Math.ceil(size * 1.6),
      char = size * 0.62;
    const lines = this.lines ?? [],
      gutter = Math.ceil(String(lines.length).length * char) + 2;
    const row = (i: number) =>
      h_flex()
        .h(height)
        .flex_none()
        .gap(12)
        .pl(8)
        .child(
          div()
            .w(gutter)
            .flex_none()
            .text_right()
            .text_color(t.dim)
            .child(String(i + 1)),
        )
        .child(
          h_flex()
            .flex_none()
            .children(
              (lines[i] ?? []).map(([color, text]) =>
                div()
                  .flex_none()
                  .whitespace_nowrap()
                  .text_color(color ? t[color] : t.foreground)
                  .child(text),
              ),
            ),
        );
    // A virtual list fills its parent's width whatever its rows hold, so long lines need the
    // list itself made wide, inside a scroller with a bar that always shows. The scroller
    // owns both axes: one that owns only x turns the vertical wheel into sideways scrolling.
    const wide = this.longest * char + gutter + 40,
      width = wide > (this.codeWidth ?? Infinity) ? wide : 0;
    const list = v_virtual_list(
      "files-code",
      lines.length,
      height,
      (i) => String(i),
      (range) => {
        const rows = [];
        for (let i = range.start; i < range.end; i++) rows.push(width ? row(i).w(width) : row(i));
        return rows;
      },
    )
      .h_full()
      .when(Boolean(width), (e) => e.w(width).flex_none())
      .when(!width, (e) => e.w_full());
    return div()
      .flex_1()
      .min_h(0)
      .relative()
      .font_family(font.font_family ?? "JetBrains Mono")
      .text_size(size)
      .on_size_change((size, cx) => {
        const w = size.width / preferences().zoom;
        if (w !== this.codeWidth) {
          this.codeWidth = w;
          cx.notify();
        }
      })
      .child(width ? div().id("files-code-x").absolute().inset_0().overflow_scroll().child(list) : div().absolute().inset_0().child(list))
      .child(Scrollbar.vertical("files-code").viewport_from_layout().absolute().inset_0())
      .when(Boolean(width), (e) =>
        e.child(
          Scrollbar.horizontal("files-code-x")
            .mode("always")
            .scroll_size(width, lines.length * height)
            .absolute()
            .inset_0(),
        ),
      );
  }

  copyPath(path: string, cx: Context) {
    cx.write_to_clipboard(path ? under(this.root, path) : this.root);
    const copied = (this.copied = { path });
    cx.timer.after(1200, (cx) => {
      if (this.copied === copied) {
        this.copied = null;
        cx.notify();
      }
    });
    cx.notify();
  }

  mention(path: string, chat: Chat) {
    setShared(MENTION_KEY, {
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      at: Date.now(),
      address: chat.address,
      on: this.on ?? null,
      path: under(this.root, path),
    });
  }

  /** Icon buttons for a file or folder: add it to the chat draft, copy its path. */
  actions(path: string, t: Palette, chat: Chat | null, idPrefix: string) {
    const copied = this.copied?.path === path;
    const button = (id: string, tip: string, glyph: string, color: Color, onClick: (cx: Context) => void) =>
      div()
        .id(`${idPrefix}-${id}-${path}`)
        .size(22)
        .flex_none()
        .rounded(RADIUS.control)
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover((s) => s.bg(t.raised))
        .tooltip(tip)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          onClick(cx);
        })
        .child(svg(`${ASSET}/${glyph}.svg`).size(13).text_color(color));
    return h_flex()
      .gap(2)
      .flex_none()
      .when(Boolean(chat), (el) =>
        el.child(button("mention", "Add to chat draft", "at-sign", t.accent, () => chat && this.mention(path, chat))),
      )
      .child(
        button("copy", copied ? "Copied" : "Copy path", copied ? "check" : "copy", copied ? t.foreground : t.muted, (cx) =>
          this.copyPath(path, cx),
        ),
      );
  }

  rows(prefix: string, depth: number, out: ReturnType<typeof div>[], t: Palette, chat: Chat | null) {
    if (out.length >= TOTAL || depth > 40) return out;
    const dark = settings()?.dark !== false;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const ignored = this.ignored.has(path);
      if (ignored && this.hideIgnored) continue;
      const open = this.folders.has(path),
        mark = this.marks[under(this.root, path)] ?? "";
      // An open folder lists its changes itself.
      const inside = entry.dir && !open && !mark ? this.inside[under(this.root, path)] : null;
      const selected = !entry.dir && this.file === path,
        hovered = this.hovered === path;
      out.push(
        h_flex()
          .id(`file-${path}`)
          .h(HEIGHT.row)
          .flex_none()
          .pl(6 + depth * 14)
          .pr(4)
          .gap(6)
          .items_center()
          .rounded(RADIUS.control)
          .cursor_pointer()
          .when(selected, (el) => el.bg(t.selected))
          .when(!selected, (el) => el.hover((s) => s.bg(t.hover)))
          .on_hover((h, cx) => {
            if (h) this.hovered = path;
            else if (this.hovered === path) this.hovered = null;
            cx.notify();
          })
          .on_click((_e, cx) => (entry.dir ? this.toggle(path, cx) : this.show(path, cx)))
          .child(
            entry.dir
              ? svg(`${ASSET}/chevron-${open ? "down" : "right"}.svg`)
                  .size(11)
                  .flex_none()
                  .text_color(t.dim)
              : div().w(11).flex_none(),
          )
          .child(
            image(iconFor(entry.name, { dir: entry.dir, open, dark }))
              .size(16)
              .flex_none(),
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_color(ignored ? t.dim : mark === "D" ? t.muted : t.foreground)
              .child(entry.name),
          )
          .when(hovered, (el) => el.child(this.actions(path, t, chat, "row")))
          .when(!hovered && Boolean(mark), (el) =>
            el.child(div().w(12).flex_none().text_size(TEXT.meta).font_medium().text_color(changeColor(t, mark)).child(mark)),
          )
          .when(!hovered && Boolean(inside), (el) =>
            el.child(
              h_flex()
                .id(`file-inside-${path}`)
                .w(12)
                .h_full()
                .flex_none()
                .items_center()
                .justify_center()
                .tooltip("Has changes inside")
                .child(
                  div()
                    .size(6)
                    .rounded_full()
                    .bg(changeColor(t, inside ?? "")),
                ),
            ),
          ),
      );
      if (entry.dir && open) this.rows(path, depth + 1, out, t, chat);
    }
    return out;
  }

  tree(t: Palette, chat: Chat | null) {
    return v_flex()
      .id("files-tree")
      .flex_1()
      .min_h(0)
      .min_w(0)
      .overflow_y_scrollbar()
      .p(4)
      .children(this.rows("", 0, [], t, chat))
      .when(Boolean(this.error) || !this.entries.get("")?.length, (el) =>
        el.child(
          div()
            .p(8)
            .text_color(this.error ? t.ansi1 : t.dim)
            .child(
              this.error || (this.loading ? "Loading files…" : this.root ? "This folder is empty" : "Open a terminal to browse its folder"),
            ),
        ),
      )
      .when(this.limited, (el) =>
        el.child(div().p(8).text_size(TEXT.meta).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")),
      );
  }

  trackBox(size: Size, cx: Context) {
    const zoom = preferences().zoom;
    const box = { width: Math.floor(size.width / zoom), height: Math.floor(size.height / zoom) };
    if (box.width === this.box?.width && box.height === this.box?.height) return;
    this.box = box;
    cx.notify();
  }

  imageInfoLine(t: Palette, img: CachedImage) {
    const parts = [
      img.info?.width ? `${Math.round(img.info.width)} × ${Math.round(img.info.height)}` : null,
      img.info?.format,
      formatBytes(img.bytes),
    ];
    return div()
      .flex_none()
      .px(12)
      .py(6)
      .text_size(TEXT.meta)
      .text_color(t.dim)
      .border_t(1)
      .border_color(t.border)
      .child(parts.filter(Boolean).join(" · "));
  }

  previewBody(t: Palette) {
    const preview = this.previewing,
      font = preferences();
    if (!preview) return div();
    const message = (text: string) => div().p(12).text_color(t.dim).child(text);
    if (this.fileError) return message(this.fileError);
    if (preview.view === "source" || preview.kind === "text") {
      if (this.lines) return this.codeLines(t, font);
      return this.code
        ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
        : message("Loading file…");
    }
    if (preview.kind === "image" || preview.kind === "svg") {
      const img = preview.image;
      if (!img) return message("Loading image…");
      const fit = fitSize(img.info, this.box && { width: this.box.width - 24, height: this.box.height - 24 }, img.vector);
      return v_flex()
        .flex_1()
        .min_h(0)
        .child(
          v_flex()
            .id("files-image")
            .flex_1()
            .min_h(0)
            .min_w(0)
            .items_center()
            .justify_center()
            .overflow_hidden()
            .bg(t.canvas)
            .on_size_change((size, cx) => this.trackBox(size, cx))
            .when(Boolean(fit), (el) => (fit ? el.child(image(img.src).w(fit.width).h(fit.height)) : el)),
        )
        .child(this.imageInfoLine(t, img));
    }
    const document = preview.kind === "html" ? preview.text : preview.kind === "markdown" ? preview.text : preview.markdown;
    if (document === undefined) return message(preview.kind === "rich" ? "Reading file…" : "Loading file…");
    const img = preview.image;
    const fit = img && fitSize(img.info, this.box && { width: this.box.width - 28, height: Infinity }, false);
    const text =
      preview.kind === "html"
        ? TextView.html(`files-html-${preview.path}`, document)
        : TextView.markdown(`files-md-${preview.path}`, document).raw_html(false);
    return v_flex()
      .id("files-document")
      .flex_1()
      .min_h(0)
      .min_w(0)
      .overflow_y_scrollbar()
      .px(14)
      .py(12)
      .gap(12)
      .on_size_change((size, cx) => this.trackBox(size, cx))
      .when(Boolean(fit), (el) => (fit && img ? el.child(image(img.src).w(fit.width).h(fit.height).flex_none().rounded(RADIUS.badge)) : el))
      .child(text.selectable(true).text_size(TEXT.body))
      .when(Boolean(preview.truncated), (el) => el.child(div().text_size(TEXT.meta).text_color(t.dim).child("… file truncated")));
  }

  preview(t: Palette, chat: Chat | null) {
    if (!this.file || !this.previewing) return div();
    const name = this.file.split("/").pop() ?? this.file,
      folder = parentOf(this.file);
    const preview = this.previewing,
      source = preview?.view === "source";
    const button = (id: string, tip: string, glyph: string, onClick: (cx: Context) => void) =>
      div()
        .id(id)
        .size(22)
        .flex_none()
        .rounded(RADIUS.control)
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover((s) => s.bg(t.raised))
        .tooltip(tip)
        .on_click((_e, cx) => onClick(cx))
        .child(svg(`${ASSET}/${glyph}.svg`).size(12).text_color(t.muted));
    return v_flex()
      .flex_1()
      .min_h(0)
      .min_w(0)
      .child(
        h_flex()
          .h(HEIGHT.bar)
          .flex_none()
          .pl(10)
          .pr(4)
          .gap(6)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(
            image(iconFor(name, { dark: settings()?.dark !== false }))
              .size(14)
              .flex_none(),
          )
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(6)
              .items_baseline()
              .child(div().flex_none().font_medium().child(name))
              .child(div().flex_1().min_w(0).truncate().text_size(TEXT.meta).text_color(t.dim).child(folder)),
          )
          .when(Boolean(preview?.source), (el) =>
            el.child(
              button("files-source", source ? "Show preview" : "Show source", source ? "eye" : "code", (cx) => this.toggleSource(cx)),
            ),
          )
          .when(Boolean(preview && (source || preview.kind === "text") && (this.lines || preview.plain)), (el) =>
            el.child(
              button(
                "files-plain",
                preview.plain ? "Highlight syntax" : "Plain text to select and copy",
                preview.plain ? "palette" : "text-cursor",
                (cx) => this.togglePlain(cx),
              ),
            ),
          )
          .child(this.actions(this.file, t, chat, "preview"))
          .child(
            button("files-close", "Close preview", "close", (cx) => {
              this.show(null);
              cx.notify();
            }),
          ),
      )
      .child(this.previewBody(t));
  }

  render(cx: Context) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = palette();
    const bare = props()?.bare === true;
    const chat = chatTarget();
    const zoom = preferences().zoom;
    const width = (this.size?.width ?? 0) / zoom,
      height = (this.size?.height ?? 0) / zoom;
    const row = width >= SPLIT_ROW_MIN;
    const hideButton =
      Boolean(this.top) &&
      div()
        .id("files-hide-ignored")
        .size(24)
        .flex_none()
        .rounded(RADIUS.control)
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(this.hideIgnored ? "Show ignored files" : "Hide ignored files")
        .on_click((_e, cx) => {
          this.hideIgnored = !this.hideIgnored;
          localStorage.setItem(HIDE_KEY, this.hideIgnored ? "1" : "0");
          cx.notify();
        })
        .child(
          svg(`${ASSET}/${this.hideIgnored ? "eye-off" : "eye"}.svg`)
            .size(14)
            .text_color(this.hideIgnored ? t.accent : t.dim),
        );
    const body = !this.file
      ? this.tree(t, chat)
      : row
        ? h_flex()
            .flex_1()
            .min_h(0)
            .child(
              div()
                .flex_none()
                .w(Math.round(Math.min(360, width * 0.38)))
                .h_full()
                .flex()
                .flex_col()
                .border_r(1)
                .border_color(t.border)
                .child(this.tree(t, chat)),
            )
            .child(this.preview(t, chat))
        : v_flex()
            .flex_1()
            .min_h(0)
            .child(
              div()
                .flex_none()
                .when(height > 0, (el) => el.h(Math.round(height * 0.38)))
                .when(!height, (el) => el.flex_1())
                .flex()
                .flex_col()
                .border_b(1)
                .border_color(t.border)
                .child(this.tree(t, chat)),
            )
            .child(this.preview(t, chat));
    return v_flex()
      .id("files")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .text_color(t.foreground)
      .text_size(TEXT.body)
      .on_size_change((size, cx) => {
        this.size = size;
        cx.notify();
      })
      .when(!bare, (el) => el.rounded(RADIUS.card).bg(t.background).border_1().border_color(t.border))
      .child(
        h_flex()
          .h(HEIGHT.bar)
          .flex_none()
          .pl(14)
          .pr(8)
          .gap(8)
          .items_center()
          .text_size(TEXT.ui)
          .when(!bare, (el) => el.border_b(1).border_color(t.border))
          .child(div().font_medium().child("Files"))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_right()
              .text_size(TEXT.meta)
              .text_color(t.dim)
              .child(this.root?.split(/[\\/]/).pop() ?? ""),
          )
          .when(Boolean(hideButton), (el) => el.child(hideButton)),
      )
      .child(body);
  }
}
