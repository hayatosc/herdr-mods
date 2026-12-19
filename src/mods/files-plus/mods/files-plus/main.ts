// A lazy file browser for the focused pane's folder, with a read-only preview beside the tree.
// Started from Herdr's shipped `files` mod.
import type { Machine, Visit, Watch } from "../../../../shared/repository.ts";
import { repoStatus, palette } from "../../../../shared/repository.ts";
import { changeStatus, worktreeEntries } from "../../../../shared/git-status.ts";
import { listFolders } from "./directory.ts";
import type { Context, Size } from "gpui-kit";
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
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
import { PER_FOLDER, entryPath, folderMarks, parentOf, sortEntries } from "./listing.ts";
import { panelLocation } from "../../../../shared/pane.ts";
import { mentionPath, pathKey, pathLabel, under } from "../../../../shared/paths.ts";
import { hasLongSpan, markdownSections, textParts, TEXT_PART_SIZE } from "../../../../shared/text-parts.ts";
import { iconFor } from "./icons.ts";
import { HEIGHT, RADIUS, SCROLLBAR_HEIGHT, TEXT, changeColor, virtualHeight } from "../../../../shared/look.ts";
import { languageFor, wantsBat } from "./languages.ts";
import { longestLine, parseAnsi } from "./bat.ts";
import {
  decodeBase64,
  extensionOf,
  fitSize,
  formatBytes,
  hashKey,
  previewImageInfo,
  previewKind,
  previewChanged,
  formatJsonPreview,
} from "./preview.ts";
import { fetchImage, highlightFile, inspectFile, readHead, writeImage } from "./remote.ts";

// Optional handoff to the Agent Chat mod, which owns these keys (agent-chat chat/files.js).
const CHAT_KEY = "agent-chat.chat";
const MENTION_KEY = "agent-chat.mention";
const HIDE_KEY = "files-plus.hideIgnored";
const ASSET = "mods/files-plus";

function location() {
  return panelLocation({ spaces, panes, focused, shared });
}
const key = () => JSON.stringify(location());
const TEXT_LIMIT = 400000;
const LONG_LINE = 2000;
// image() reads only under the app home, so previewed images are copied there.
const CACHE = "cache/files-plus";
const CACHE_DAYS = 1;
const TOTAL = 5000;
const SPLIT_ROW_MIN = 640;
const SCROLLBAR_SPACE = 22;

type Chat = { address: string; cwd: string | null; on: Machine };
type TreeRow = { path: string; depth: number; name: string; dir: boolean };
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
  return {
    address: chat.address,
    cwd: "cwd" in chat && typeof chat.cwd === "string" ? chat.cwd : null,
    on: "on" in chat && typeof chat.on === "string" ? chat.on : null,
  };
}
type FolderVisit = Visit & { cwd: string };
type Listing = Awaited<ReturnType<typeof listFolders>>;
type Palette = ReturnType<typeof palette>;
function fileButton(t: Palette, id: string, tip: string, glyph: string, onClick: (cx: Context) => void, color = t.muted) {
  return div()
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
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => {
      cx.stop_propagation();
      onClick(cx);
    })
    .child(svg(`${ASSET}/${glyph}.svg`).size(13).text_color(color));
}

type CachedImage = Awaited<ReturnType<Files["cacheImage"]>>;
type Preview = {
  path: string;
  id: string;
  kind: ReturnType<typeof previewKind>["kind"];
  view: "source" | "rendered";
  loading: Set<"text" | "rendered">;
  errors: Partial<Record<"text" | "rendered", string>>;
  hint?: string;
  source: boolean;
  image?: CachedImage;
  markdown?: string;
  bat?: string | null;
  plain?: boolean;
  text?: string;
  softWrap?: boolean;
  pages?: string[];
  page: number;
  sections?: string[];
  truncated?: boolean;
  dirty?: boolean;
  stamp?: string | undefined;
  refresh?: Preview | null;
};
function resource(preview: Preview) {
  return preview.view === "source" || preview.kind === "html" || preview.kind === "markdown" || preview.kind === "text"
    ? "text"
    : "rendered";
}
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
  declare treeScroll: ReturnType<typeof VirtualListScrollHandle.new>;
  hovered: { path: string; top: number; index: number } | null = null;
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
  limited = new Set<string>();
  loading = false;
  previewing: Preview | null = null;
  code: EditorState | null = null;
  lines: ReturnType<typeof parseAnsi>["lines"] | null = null;
  longest = 0;
  codeWidth?: number;
  init(_props: unknown, cx: Context) {
    this.treeScroll = VirtualListScrollHandle.new();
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
            if (this.previewing && previewChanged(under(root, this.previewing.path), paths)) this.previewing.dirty = true;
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

  collapse(path: string) {
    for (const folder of this.folders) {
      if (folder !== path && !folder.startsWith(path + "/")) continue;
      this.folders.delete(folder);
      this.entries.delete(folder);
      this.limited.delete(folder);
    }
    for (const ignored of this.ignored) if (ignored.startsWith(path + "/")) this.ignored.delete(ignored);
  }

  apply(listing: Listing, rels: string[]) {
    for (const rel of listing.missing) this.collapse(rel);
    for (const rel of rels) {
      this.entries.delete(rel);
      this.limited.delete(rel);
    }
    const listed = new Set(rels);
    for (const path of [...this.ignored]) if (listed.has(parentOf(path))) this.ignored.delete(path);
    for (const path of listing.ignored) {
      const parent = parentOf(path);
      if (!parent || this.folders.has(parent)) this.ignored.add(path);
    }
    let used = 0;
    for (const entries of this.entries.values()) used += entries.length;
    for (const [rel, entries] of listing.folders) {
      if (rel && !this.folders.has(rel)) continue;
      const rows = entries.slice(0, Math.min(PER_FOLDER, TOTAL - used));
      this.entries.set(rel, sortEntries(rows));
      if (entries.length > rows.length) this.limited.add(rel);
      used += rows.length;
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
      this.hovered = null;
      this.treeScroll.scroll_to_item(0);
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
      this.limited.clear();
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
    const hideIgnored = this.hideIgnored;
    const current = () => this.current(context) && this.hideIgnored === hideIgnored;
    cx.spawn(async (cx) => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        const rels = ["", ...this.folders];
        const preview = this.previewing;
        const listing = await listFolders(cwd, rels, on, hideIgnored, current, preview?.path, this.ignored);
        if (!current()) return;
        if (preview && this.previewing === preview && (preview.dirty || (listing.stamp !== undefined && listing.stamp !== preview.stamp))) {
          preview.stamp = listing.stamp;
          this.show(preview.path, cx, preview);
        }
        this.apply(listing, rels);
        if (visiting && this.file) this.revealFile(this.rows(), this.treeScroll.viewport_size().height, preferences().zoom);
        this.top = listing.top;
        const marks: Record<string, string> = Object.create(null);
        let covered = dirtyAtListing;
        if (listing.top) {
          const root = listing.top;
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !current()) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0)
            for (const [path, xy] of worktreeEntries(status.stdout, TOTAL).rows) marks[pathKey(under(root, path))] = changeStatus(xy);
        } else {
          context.watchAt = Date.now();
        }
        if (!current()) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks;
        this.inside = listing.top ? folderMarks(marks, pathKey(listing.top)) : Object.create(null);
        this.error = null;
      } catch (e) {
        if (current()) this.error = String(e);
      } finally {
        if (this.context === context) this.loading = false;
        if (this.current(context) && this.hideIgnored !== hideIgnored) this.refresh(cx);
        cx.notify();
      }
    });
  }

  toggle(path: string, cx: Context) {
    if (this.folders.has(path)) {
      this.collapse(path);
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        if (!context) return;
        const hideIgnored = this.hideIgnored;
        const current = () => this.current(context) && this.hideIgnored === hideIgnored && this.folders.has(path);
        this.pending.add(path);
        cx.spawn(async (cx) => {
          try {
            const listing = await listFolders(context.cwd, [path], context.on, hideIgnored, current);
            if (current()) this.apply(listing, [path]);
          } catch (e) {
            if (current()) this.error = String(e);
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
    this.show(null);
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

  dropImage(preview: Preview | null) {
    const file = preview?.image?.file;
    if (file) fs.unlink(file).catch(() => {});
  }

  async cacheImage(bytes: Uint8Array, ext: string, key: string, vector: boolean) {
    const info = previewImageInfo(bytes, vector);
    const dir = `${appHome()}/${CACHE}`;
    const name = `${Date.now()}-${this.instance}-${hashKey(key)}.${ext}`;
    await fs.mkdir(dir, { recursive: true });
    await writeImage(`${dir}/${name}`, bytes);
    return {
      src: `${CACHE}/${name}`,
      file: `${dir}/${name}`,
      info,
      bytes: bytes.length,
      vector,
    };
  }

  clearCode() {
    this.code?.release();
    this.code = null;
    this.lines = null;
  }

  show(path: string | null, cx?: Context, previous?: Preview) {
    if (!previous) {
      this.clearCode();
      this.dropImage(this.previewing);
    }
    this.file = path;
    const how = path ? previewKind(path) : null;
    const next: Preview | null =
      how && path
        ? {
            path,
            id: JSON.stringify([this.on, this.root, path]),
            ...how,
            page: 0,
            loading: new Set(),
            errors: {},
            view: previous?.view ?? (how.kind === "html" ? "source" : "rendered"),
            plain: previous?.plain ?? false,
            stamp: previous?.stamp,
          }
        : null;
    if (previous) {
      previous.dirty = false;
      previous.refresh = next;
    } else this.previewing = next;
    if (next && cx) this.loadPreview(next, cx, previous);
  }

  loadPreview(preview: Preview, cx: Context, previous?: Preview) {
    const context = this.context,
      mode = resource(preview),
      on = this.on,
      abs = under(this.root, preview.path);
    if (!context || preview.loading.has(mode)) return;
    if (mode === "text" && preview.text !== undefined) {
      if (preview.view === "source" && !this.code && !this.lines) this.makeCode(preview);
      return;
    }
    if (mode === "rendered" && (preview.image || preview.markdown !== undefined)) return;
    preview.loading.add(mode);
    delete preview.errors[mode];
    const live = () =>
      this.current(context) && (previous ? this.previewing === previous && previous.refresh === preview : this.previewing === preview);
    cx.spawn(async (cx) => {
      let reading: typeof mode = mode;
      try {
        if (mode === "text") {
          if ((await this.loadText(preview, abs, on, live)) === "binary" && live()) {
            Object.assign(preview, { kind: "rich", hint: "auto", source: false, view: "rendered" });
            reading = "rendered";
            await this.loadRich(preview, abs, on, live);
          }
        } else if (preview.kind === "rich") await this.loadRich(preview, abs, on, live);
        else await this.loadImage(preview, abs, on, live);
      } catch (e) {
        if (live()) preview.errors[reading] = String(e instanceof Error ? e.message : e).replace(/^Error: /, "");
      } finally {
        preview.loading.delete(mode);
        if (live()) {
          if (previous) {
            this.dropImage(previous);
            this.previewing = preview;
            if (previous.dirty) preview.dirty = true;
            preview.plain = previous.plain ?? false;
            if (preview.pages) preview.page = Math.min(previous.page, preview.pages.length - 1);
            if (preview.source) preview.view = previous.view;
            if (preview.text === undefined || preview.text !== previous.text || preview.truncated !== previous.truncated) this.clearCode();
            if (resource(preview) !== mode && preview.source) this.loadPreview(preview, cx);
          }
          if (preview.text !== undefined && (preview.kind === "text" || preview.view === "source") && !this.lines && !this.code)
            this.makeCode(preview);
        } else if (previous) this.dropImage(preview);
        cx.notify();
      }
    });
  }

  async loadText(preview: Preview, abs: string, on: Machine, live: () => boolean) {
    let text,
      bytes = 1 << 20,
      truncated = false;
    try {
      text = await readTextFile(abs, { on });
    } catch {
      // readTextFile reads UTF-8 up to 1 MiB; show the start of anything larger.
      const head = await readHead(abs, on);
      if (!head) throw new Error("Cannot preview this file (too large or unreadable)");
      text = head.text;
      bytes = head.bytes;
      truncated = head.size > bytes;
    }
    if (!live()) return;
    if (text === null) throw new Error("This file is no longer available");
    if (text.includes("\0")) {
      if (preview.kind === "rich" || preview.kind === "svg") throw new Error("Cannot read binary content as text");
      return "binary";
    }
    if (languageFor(preview.path) === "json") text = formatJsonPreview(text);
    preview.text = text.length > TEXT_LIMIT ? text.slice(0, TEXT_LIMIT).replace(/[\uD800-\uDBFF]$/u, "") : text;
    preview.truncated = truncated || text.length > TEXT_LIMIT;
    preview.softWrap = hasLongSpan(preview.text, "\n", LONG_LINE);
    if (preview.softWrap && preview.text.length > 3 * TEXT_PART_SIZE) preview.pages = [...textParts(preview.text, TEXT_PART_SIZE)];
    if (preview.kind === "markdown") preview.sections = markdownSections(preview.text);
    if (!preview.softWrap && wantsBat(preview.path)) preview.bat = await highlightFile(abs, on, bytes);
  }

  async loadImage(preview: Preview, abs: string, on: Machine, live: () => boolean) {
    const fetched = await fetchImage(abs, on, live);
    if (!fetched || !live()) return;
    const image = await this.cacheImage(
      fetched.bytes,
      extensionOf(preview.path),
      JSON.stringify([on, abs, fetched.stamp]),
      preview.kind === "svg",
    );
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
    this.clearCode();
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
    const page = preview.pages?.[preview.page] ?? preview.text;
    const cut = preview.truncated && (!preview.pages || preview.page === preview.pages.length - 1);
    this.code = EditorState.new({
      language: parsed?.colored && preview.plain ? "txt" : languageFor(preview.path),
      readonly: true,
      soft_wrap: !!preview.softWrap,
      line_numbers: !preview.pages,
      value: cut ? page + "\n… (file truncated)" : page,
      syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 },
    });
  }

  setPage(page: number, cx: Context) {
    const preview = this.previewing;
    if (!preview?.pages?.[page] || preview.page === page) return;
    preview.page = page;
    this.makeCode(preview);
    cx.notify();
  }

  pageControls(t: Palette, preview: Preview) {
    const count = preview.pages?.length ?? 0;
    const button = (name: string, label: string, destination: () => number) => {
      const page = destination();
      const disabled = page < 0 || page >= count || page === preview.page;
      return div()
        .id(`files-page-${name}`)
        .role("button")
        .tooltip(name + " page")
        .size(22)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(RADIUS.control)
        .text_size(TEXT.read)
        .text_color(disabled ? t.dim : t.foreground)
        .when(!disabled, (el) =>
          el
            .cursor_pointer()
            .hover((s) => s.bg(t.raised))
            .on_click((_e, cx) => {
              if (this.previewing === preview) this.setPage(destination(), cx);
            }),
        )
        .child(label);
    };
    return h_flex()
      .h(HEIGHT.row)
      .flex_none()
      .items_center()
      .justify_center()
      .gap(4)
      .border_t(1)
      .border_color(t.border)
      .child(button("First", "«", () => 0))
      .child(button("Previous", "‹", () => preview.page - 1))
      .child(
        div()
          .w(76)
          .text_center()
          .text_color(t.muted)
          .text_size(TEXT.meta)
          .child(`Page ${preview.page + 1} of ${count}`),
      )
      .child(button("Next", "›", () => preview.page + 1))
      .child(button("Last", "»", () => count - 1));
  }

  toggleSource(cx: Context) {
    const preview = this.previewing;
    if (!preview?.source) return;
    preview.view = preview.view === "source" ? "rendered" : "source";
    this.loadPreview(preview, cx);
    cx.notify();
  }

  togglePlain(cx: Context) {
    const preview = this.previewing;
    if (!preview || preview.text === undefined) return;
    preview.plain = !preview.plain;
    this.makeCode(preview);
    cx.notify();
  }

  codeLines(t: Palette, font: Font, id: string) {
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
    // A virtual list fills its parent. An x-only scroller converts the vertical wheel to horizontal scrolling.
    const wide = this.longest * char + gutter + 40,
      width = wide > (this.codeWidth ?? Infinity) ? wide : 0;
    const list = v_virtual_list(
      id,
      lines.length,
      height,
      (i) => String(i),
      (range) => {
        const rows = [];
        for (let i = range.start; i < range.end; i++) rows.push(width ? row(i).w(width) : row(i));
        return rows;
      },
    ).h_full();
    const area = div().absolute().inset_0();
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
      .child(
        width
          ? area
              .id(id + "-x")
              .bottom(SCROLLBAR_HEIGHT)
              .overflow_scroll()
              .child(list.w(width).flex_none())
          : area.child(list.w_full()),
      )
      .child(
        Scrollbar.vertical(id)
          .viewport_from_layout()
          .absolute()
          .inset_0()
          .bottom(width ? SCROLLBAR_HEIGHT : 0),
      )
      .when(Boolean(width), (e) =>
        e.child(
          Scrollbar.horizontal(id + "-x")
            .mode("always")
            .scroll_size(width, lines.length * height)
            .viewport_from_layout()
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
    const current = chatTarget();
    if (current?.address !== chat.address || current.cwd !== chat.cwd || current.on !== (this.on ?? null)) return;
    setShared(MENTION_KEY, {
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      at: Date.now(),
      address: chat.address,
      on: this.on ?? null,
      path: under(this.root, path),
    });
  }

  actions(path: string, t: Palette, chat: Chat | null, idPrefix: string) {
    const copied = this.copied?.path === path;
    return h_flex()
      .gap(2)
      .flex_none()
      .when(Boolean(chat), (el) =>
        el.child(
          fileButton(t, `${idPrefix}-mention-${path}`, "Add to chat draft", "at-sign", () => chat && this.mention(path, chat), t.accent),
        ),
      )
      .child(
        fileButton(
          t,
          `${idPrefix}-copy-${path}`,
          copied ? "Copied" : "Copy path",
          copied ? "check" : "copy",
          (cx) => this.copyPath(path, cx),
          copied ? t.foreground : t.muted,
        ),
      );
  }

  rows(prefix = "", depth = 0, out: TreeRow[] = []) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = entryPath(prefix, entry.name);
      if (this.hideIgnored && this.ignored.has(path)) continue;
      out.push({ path, depth, name: entry.name, dir: entry.dir });
      if (entry.dir && this.folders.has(path)) this.rows(path, depth + 1, out);
    }
    return out;
  }

  hoverAt(rows: TreeRow[], y: number | null, cx: Context, zoom: number) {
    const height = virtualHeight(HEIGHT.row, zoom);
    const offset = this.treeScroll.offset().y;
    const index = y === null ? -1 : Math.floor((y / zoom + offset) / height);
    const path = rows[index]?.path;
    const next = path ? { path, index, top: index * height - offset } : null;
    if (this.hovered?.path === next?.path && this.hovered?.top === next?.top && this.hovered?.index === next?.index) return;
    this.hovered = next;
    cx.notify();
  }

  revealFile(rows: TreeRow[], height: number, zoom: number) {
    if (!this.file) return;
    const index = rows.findIndex((row) => row.path === this.file);
    if (index < 0) return;
    const step = virtualHeight(HEIGHT.row, zoom);
    const y = this.treeScroll.offset().y;
    if (index * step >= y - 0.001 && (index + 1) * step <= y + height + 0.001) return;
    this.hovered = null;
    this.treeScroll.scroll_to_item(index, "center");
  }

  treeRow(entry: TreeRow, t: Palette, dark: boolean, actionWidth: number) {
    const { path, depth } = entry;
    const ignored = this.ignored.has(path);
    const key = pathKey(under(this.root, path));
    const open = this.folders.has(path),
      mark = this.marks[key] ?? "";
    // An open folder lists its changes itself.
    const inside = entry.dir && !open && !mark ? this.inside[key] : null;
    const selected = !entry.dir && this.file === path;
    return h_flex()
      .id(`file-${path}`)
      .h(HEIGHT.row)
      .flex_none()
      .pl(6 + depth * 14)
      .pr(SCROLLBAR_SPACE)
      .gap(6)
      .items_center()
      .rounded(RADIUS.control)
      .cursor_pointer()
      .when(selected, (el) => el.bg(t.selected))
      .when(!selected, (el) => el.hover((s) => s.bg(t.hover)))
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
          .tooltip(pathLabel(path))
          .text_color(ignored ? t.dim : mark === "D" ? t.muted : t.foreground)
          .child(pathLabel(entry.name)),
      )
      .when(Boolean(actionWidth), (el) => el.child(div().w(actionWidth).flex_none()))
      .when(!actionWidth && Boolean(mark), (el) =>
        el.child(div().w(12).flex_none().text_size(TEXT.meta).font_medium().text_color(changeColor(t, mark)).child(mark)),
      )
      .when(!actionWidth && Boolean(inside), (el) =>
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
      );
  }

  tree(t: Palette, chat: Chat | null) {
    const rows = this.rows();
    const dark = settings()?.dark !== false;
    const hovered = this.hovered && rows[this.hovered.index]?.path === this.hovered.path ? this.hovered : null;
    const target = chat && hovered && mentionPath(under(this.root, hovered.path), chat.cwd) ? chat : null;
    const context = this.context;
    const list = v_virtual_list(
      "files-rows",
      rows.length,
      HEIGHT.row,
      (i) => rows[i]?.path ?? "",
      (range) =>
        rows.slice(range.start, range.end).map((row) => this.treeRow(row, t, dark, row.path === hovered?.path ? (target ? 46 : 22) : 0)),
    )
      .track_scroll(this.treeScroll)
      .size_full()
      .on_item_click((path, cx) => {
        if (!this.current(context)) return;
        const row = rows.find((item) => item.path === path);
        if (row?.dir) this.toggle(path, cx);
        else if (row) {
          this.show(path, cx);
          cx.notify();
        }
      });
    // A virtual row cannot register event handlers. One set of buttons follows the hovered row.
    const zoom = preferences().zoom;
    const body = div()
      .id("files-viewport")
      .absolute()
      .inset_0()
      .overflow_hidden()
      .on_size_change((size, cx) => {
        if (!this.current(context)) return;
        this.revealFile(rows, size.height / zoom, zoom);
        this.hovered = null;
        cx.notify();
      })
      .on_mouse_move((e, cx) => {
        const inRow = !e.pressed_button && e.local_position.x < e.bounds.width - SCROLLBAR_SPACE * zoom;
        this.hoverAt(rows, inRow ? e.local_position.y : null, cx, zoom);
      })
      .on_hover((inside, cx) => {
        if (!inside) this.hoverAt(rows, null, cx, zoom);
      })
      .on_scroll_wheel((_e, cx) => this.hoverAt(rows, null, cx, zoom))
      .child(list)
      .when(!!hovered, (el) =>
        hovered
          ? el.child(
              this.actions(hovered.path, t, target, "row")
                .absolute()
                .right(SCROLLBAR_SPACE)
                .top(hovered.top + (HEIGHT.row - 22) / 2),
            )
          : el,
      )
      .child(Scrollbar.vertical("files-rows").absolute().inset_0());
    return v_flex()
      .id("files-tree")
      .flex_1()
      .min_h(0)
      .min_w(0)
      .p(4)
      .when(!!rows.length, (el) => el.child(div().flex_1().min_h(0).relative().child(body)))
      .when(Boolean(this.error) || !rows.length, (el) =>
        el.child(
          div()
            .p(8)
            .text_color(this.error ? t.ansi1 : t.dim)
            .child(
              this.error ||
                (this.loading
                  ? "Loading files…"
                  : !this.root
                    ? location().pendingReview
                      ? "Click inside a Review pane to browse its files"
                      : "Open a terminal to browse its folder"
                    : this.entries.get("")?.length || (this.hideIgnored && [...this.ignored].some((path) => !parentOf(path)))
                      ? "All files are hidden"
                      : "This folder is empty"),
            ),
        ),
      )
      .when(this.limited.size > 0, (el) =>
        el.child(
          div()
            .flex_none()
            .p(8)
            .text_size(TEXT.meta)
            .text_color(t.dim)
            .child("File list limited to 500 entries per folder and 5,000 total"),
        ),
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
    const error = preview.errors[resource(preview)];
    if (error) return message(error);
    if (preview.view === "source" || preview.kind === "text") {
      if (this.lines) return this.codeLines(t, font, "files-code-" + preview.id);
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
    const document = preview.kind === "rich" ? preview.markdown : preview.text;
    if (document === undefined) return message(preview.kind === "rich" ? "Reading file…" : "Loading file…");
    const img = preview.image;
    const fit = img && fitSize(img.info, this.box && { width: this.box.width - 28, height: Infinity }, false);
    const sections =
      preview.kind === "html"
        ? [TextView.html(`files-html-${preview.path}`, document)]
        : (preview.sections ?? [document]).map((part, i) => TextView.markdown(`files-md-${i}-${preview.path}`, part).raw_html(false));
    return v_flex()
      .id("files-document-" + preview.id)
      .flex_1()
      .min_h(0)
      .min_w(0)
      .overflow_y_scrollbar()
      .px(14)
      .py(12)
      .gap(12)
      .on_size_change((size, cx) => this.trackBox(size, cx))
      .when(Boolean(fit), (el) => (fit && img ? el.child(image(img.src).w(fit.width).h(fit.height).flex_none().rounded(RADIUS.badge)) : el))
      .children(sections.map((text) => text.selectable(true).text_size(TEXT.body)))
      .when(Boolean(preview.truncated), (el) => el.child(div().text_size(TEXT.meta).text_color(t.dim).child("… file truncated")));
  }

  preview(t: Palette, chat: Chat | null) {
    if (!this.file || !this.previewing) return div();
    const name = this.file.split("/").pop() ?? this.file,
      folder = parentOf(this.file);
    const preview = this.previewing,
      source = preview.view === "source";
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
              .child(div().min_w(0).truncate().tooltip(pathLabel(this.file)).font_medium().child(pathLabel(name)))
              .child(div().flex_1().min_w(0).truncate().text_size(TEXT.meta).text_color(t.dim).child(pathLabel(folder))),
          )
          .when(preview.source, (el) =>
            el.child(
              fileButton(t, "files-source", source ? "Show preview" : "Show source", source ? "eye" : "code", (cx) =>
                this.toggleSource(cx),
              ),
            ),
          )
          .when(Boolean((source || preview.kind === "text") && (this.lines || preview.plain)), (el) =>
            el.child(
              fileButton(
                t,
                "files-plain",
                preview.plain ? "Highlight syntax" : "Plain text to select and copy",
                preview.plain ? "palette" : "text-cursor",
                (cx) => this.togglePlain(cx),
              ),
            ),
          )
          .child(this.actions(this.file, t, chat && mentionPath(under(this.root, this.file), chat.cwd) ? chat : null, "preview"))
          .child(
            fileButton(t, "files-close", "Close preview", "close", (cx) => {
              this.show(null);
              cx.notify();
            }),
          ),
      )
      .child(this.previewBody(t))
      .when(Boolean(preview.pages && (source || preview.kind === "text")), (el) => el.child(this.pageControls(t, preview)));
  }

  render(cx: Context) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = palette();
    const bare = props()?.bare === true;
    const target = chatTarget();
    const chat = target?.on === (this.on ?? null) ? target : null;
    const zoom = preferences().zoom;
    const width = (this.size?.width ?? 0) / zoom,
      height = (this.size?.height ?? 0) / zoom;
    const row = width >= SPLIT_ROW_MIN;
    const hideButton =
      Boolean(this.top) &&
      fileButton(
        t,
        "files-hide-ignored",
        this.hideIgnored ? "Show ignored files" : "Hide ignored files",
        this.hideIgnored ? "eye-off" : "eye",
        (cx) => {
          this.hideIgnored = !this.hideIgnored;
          localStorage.setItem(HIDE_KEY, this.hideIgnored ? "1" : "0");
          this.hovered = null;
          this.refresh(cx);
          cx.notify();
        },
        this.hideIgnored ? t.accent : t.dim,
      );
    const body = !this.file
      ? this.tree(t, chat)
      : row
        ? h_flex()
            .flex_1()
            .min_h(0)
            .items_stretch()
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
        this.hovered = null;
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
              .child(pathLabel(this.root?.split(/[\\/]/).pop() ?? "")),
          )
          .when(Boolean(hideButton), (el) => el.child(hideButton)),
      )
      .child(body);
  }
}
