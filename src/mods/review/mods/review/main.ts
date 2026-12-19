import { KEYS, HELP, type Section } from "./commands.ts";
import { options, store, state, comment } from "./state.ts";
import { palette } from "../../../../shared/repository.ts";
import type { Context, KeyEvent, MouseMoveEvent, Color } from "gpui-kit";
import type { AgentInfo, PaneInfo } from "herdr";
import type { Anchor, Side, DiffRow } from "./diff.ts";
import { isRecord, field } from "../../../../shared/decode.ts";
import { View, div, image, svg } from "gpui-kit";
import {
  v_flex,
  h_flex,
  Scrollbar,
  v_virtual_list,
  VirtualListScrollHandle,
  ScrollHandle,
  InputState,
  Input,
  TextareaState,
  Textarea,
  TextView,
  Popover,
} from "gpui-base";
import {
  agents,
  checking,
  focused,
  hc,
  nextCommand,
  panes,
  run,
  setShared,
  settings,
  theme,
  shared,
  spaces,
  watchFolder,
  window,
} from "herdr";
import {
  indexColumns,
  anchorFor,
  diffRows,
  foldStatuses,
  formatReview,
  changeStarts,
  lineOf,
  location,
  rowOfComment,
  splitRows,
  within,
  worktreeChange,
  wrapPoints,
} from "./diff.ts";
import { displayColumns } from "../../../../shared/text-columns.ts";
import { languageOf, sliceSpans, tokenize } from "./highlight.ts";
import { checksSummary, commitRange, templateArgv } from "./parse.ts";
import { fuzzyScore, parentsOf, treeRows } from "./tree.ts";
import { ago, contentRows } from "./content.ts";
import { Repo } from "./git.ts";
import { iconFor } from "./icons.ts";
import { HEIGHT, RADIUS, TEXT, changeColor } from "../../../../shared/look.ts";

function preferences() {
  const { zoom, font_size, font_family, ui_font_family } = settings();
  return {
    zoom: typeof zoom === "number" && zoom > 0 ? zoom : 1,
    font_size: typeof font_size === "number" ? font_size : 14,
    font_family: typeof font_family === "string" ? font_family : "JetBrains Mono",
    ui_font_family: typeof ui_font_family === "string" ? ui_font_family : "Geist",
  };
}
function reviewTheme() {
  const base = palette(),
    colors = theme();
  function get(k: string, fallback: Color): Color {
    const c = colors[k];
    return c?.startsWith("#") ? `#${c.slice(1)}` : fallback;
  }
  return {
    ...base,
    accent_foreground: get("accent_foreground", base.solid_foreground),
    ansi12: get("ansi12", base.ansi4),
    chrome: get("chrome", base.background),
    popover: get("popover", base.raised),
    selection: get("selection", base.selected),
    surface: get("surface", base.canvas),
    status: (k: string) => get(k, get("unknown", base.dim)),
  };
}
type Theme = ReturnType<typeof reviewTheme>;
type El = ReturnType<typeof div>;
type Action = (cx: Context) => void;
export type Comment = Anchor & { text: string; id: number };
type Row = DiffRow & { index: number };
export type Nav = { position: string; hidden: boolean; width: number };
type Watch = { root: string; seen?: boolean; pending?: ReturnType<typeof watchFolder> };
type Log = Awaited<ReturnType<Repo["log"]>>;
type Pr = NonNullable<Awaited<ReturnType<Repo["pullRequest"]>>["pr"]>;
type PickItem = {
  key: string;
  label: string;
  detail?: string;
  current?: boolean;
  mark?: boolean;
  status?: string;
  line?: number;
  path?: string;
  code?: boolean;
};
type PickOptions = { shift: boolean; query: string };
type Spec = { kind: string; title: string; hint?: string; load: (repo: Repo, cx: Context) => Promise<PickItem[]> } & (
  | { free: true; pick: (item: PickItem | null, opts: PickOptions, cx: Context) => Promise<void> }
  | { free?: false; pick: (item: PickItem, opts: PickOptions, cx: Context) => void }
);
type Picker = Spec & {
  items: PickItem[];
  shown: PickItem[];
  selected: number;
  loading: boolean;
  error?: string;
  files: PickItem[];
  query?: string;
  hits?: { query: string; items: PickItem[] };
};
type Metrics = ReturnType<Review["metrics"]>;
type Built = ReturnType<Review["items"]>;
type Item = { key: string } & (
  | { row: number; pair?: never; comment?: never }
  | { pair: number; row?: never; comment?: never }
  | { comment: Comment; stale: boolean; row?: never; pair?: never }
);
type Paint = {
  m: Metrics;
  t: Theme;
  lo: number;
  hi: number;
  marked: Set<string>;
  found: Set<number>;
  lang: string | null;
  cols: number;
  mode: string;
};

const ASSET = "mods/review";
const TABS = [
  { id: "changes", label: "Changes", key: "1" },
  { id: "files", label: "All files", key: "2" },
  { id: "pr", label: "PR", key: "3" },
];
const SCOPES = [
  { id: "uncommitted", label: "Uncommitted", key: "u" },
  { id: "branch", label: "Branch", key: "b" },
  { id: "turn", label: "Last turn", key: "t" },
  { id: "commits", label: "Commits", key: "g" },
];
const POLL_MS = 10000;
const BUSY_POLL_MS = 2000;
const NAV_ROW = HEIGHT.row;

// A mod pane has no folder of its own, so Files panels (files-plus) read the one it shows
// here, by pane id: { [pane]: { cwd, on } }.
const PANE_FOLDERS = "pane.folders";
// A request for one review pane to show a file ({ id, pane, root, on, path }), e.g. from changes-plus.
const OPEN_KEY = "review.open";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const agentLabel = (a: AgentInfo) => a.pane_name || a.program?.name || a.title || a.address;
const isMarkdown = (path: string | null) => /\.(md|markdown|mdx)$/i.test(path ?? "");
const byPlace = (a: Comment, b: Comment) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.start - b.start);

export default class Review extends View {
  tab0: string | null = null;
  space: string | null = null;
  handle!: ReturnType<Context["focus_handle"]>;
  list!: VirtualListScrollHandle;
  listX!: ScrollHandle;
  navList!: VirtualListScrollHandle;
  composer!: TextareaState;
  findInput!: InputState;
  gotoInput!: InputState;
  pickerInput!: InputState;
  prefixInput!: TextareaState;
  editorInput!: InputState;
  typing: string | null = null;
  watch: Watch | null = null;
  nextId = 1;
  again = false;
  loading = false;
  againForce = false;
  whereKey = "";
  numberChars = 3;
  longest = 0;
  pendingLine: number | null = null;
  pendingJump: Comment | null = null;
  pickerLog: Log = [];
  searchSerial = 0;
  press: { x: number; y: number; offset: number; shift: boolean } | null = null;
  dragMoved = false;
  scrollWidth = 0;
  tab = "changes";
  scope = store.get("review.scope", "uncommitted") ?? "uncommitted";
  split = store.flag("review.split");
  wrap = store.flag("review.wrap");
  nav = store.nav();
  full = false;
  rendered = store.flag("review.rendered");
  override: { cwd: string; on: string | null } | null = null;
  commitPick: { log: Log; from: string; to: string } | null = null;
  repo: Repo | null = null;
  branch = "";
  baseLabel = "";
  files: Awaited<ReturnType<Repo["files"]>> = [];
  all: Awaited<ReturnType<Repo["listFiles"]>> | null = null;
  dirs: Record<"files" | "changes", Map<string, boolean>> = { changes: new Map<string, boolean>(), files: new Map<string, boolean>() };
  open: string | null = null;
  rows: Row[] = [];
  pairs: ReturnType<typeof splitRows<Row>> = [];
  pairOf: number[] = [];
  markdown: string | null = null;
  cursor = -1;
  anchor = -1;
  selecting = false;
  side: Side = "new";
  area = "diff";
  navCursor = 0;
  comments: Comment[] = [];
  composing: { anchor: Anchor; id: number | null } | null = null;
  showComments = false;
  find: { matches: number[]; at: number } | null = null;
  goto = false;
  picker: Picker | null = null;
  overlay: string | null = null;
  openMenu: string | null = null;
  target: string | null = null;
  sending = false;
  pane: string | null = null;
  pendingOpen: string | null = options().file ?? null;
  openHandled: unknown = null;
  pr: { pr?: Pr; error?: string; loading?: boolean; none?: boolean; reason?: string } | null = null;
  note: { text: string; error?: boolean } | null = null;
  error: string | null = null;
  message: string | null = null;
  fileNote: string | null = null;
  size = { width: 0, height: 0 };
  diffWidth = 600;
  loaded: {
    tree?: string | undefined | null;
    base?: string | undefined | null;
    worktree?: string | null;
    file?: { open: string | null; tab: string; full: boolean; md: boolean };
  } = {};
  dirtyAt = 0;
  pollAt = 0;
  turnState: string | null = null;
  resting: { root: string; tree: string } | null = null;
  init(_props: unknown, cx: Context) {
    const f = focused();
    // Where a dialog was opened. A pane goes by its own pane's tab instead (home()): a
    // reload restarts it while any tab shows.
    this.tab0 = f?.tab ?? null;
    this.space = f?.space ?? null;
    this.handle = cx.focus_handle();
    this.list = VirtualListScrollHandle.new();
    this.listX = ScrollHandle.new();
    this.navList = VirtualListScrollHandle.new();

    this.composer = this.text(TextareaState.new({ placeholder: "Comment… (Ctrl+Enter to save, Esc to cancel)", rows: 3 }), "composer");
    this.composer.set_auto_grow(3, 10);
    this.composer.on("submit", (_e, cx) => this.saveComment(cx));
    this.findInput = this.text(InputState.new({ placeholder: "Find in file" }), "find");
    this.findInput.on("change", (_e, cx) => this.updateFind(cx));
    this.findInput.on("submit", (e, cx) => this.stepFind(e.shift ? -1 : 1, cx));
    this.gotoInput = this.text(InputState.new({ placeholder: "Line number, 0 or $" }), "goto");
    this.gotoInput.on("submit", (_e, cx) => this.gotoLine(cx));
    this.pickerInput = this.text(InputState.new({ placeholder: "Filter" }), "picker");
    this.pickerInput.on("change", (_e, cx) => this.filterPicker(cx));
    this.pickerInput.on("submit", (e, cx) => this.pickSelected(!!e.shift, cx));
    this.prefixInput = this.text(
      TextareaState.new({ placeholder: "Text above every review, e.g. Fix each comment, then run the tests.", rows: 3 }),
      "prefix",
    );
    this.prefixInput.on("blur", () => store.set("review.prefix", this.prefixInput.value().trim()));
    this.editorInput = this.text(InputState.new({ placeholder: "e.g. code -g {file}:{line} (empty: $VISUAL / $EDITOR)" }), "editor");
    this.editorInput.on("blur", () => store.set("review.editor", this.editorInput.value().trim()));

    if (checking()) return;
    cx.timer.every(1000, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "focus") this.handle.focus();
        else this.command(command, cx);
        cx.notify();
      }
    });
    this.load(cx);
  }

  // Every text field reports focus, so keys typed into one never reach the review's own keys.
  text<T extends InputState | TextareaState>(state: T, name: string) {
    state.on("focus", (_e, cx) => {
      this.typing = name;
      cx.notify();
    });
    state.on("blur", (_e, cx) => {
      if (this.typing === name) this.typing = null;
      cx.notify();
    });
    return state;
  }

  async close() {
    this.watch?.pending?.cancel();
    this.watch = null;
    if (this.pane) this.publishFolder(null);
  }

  // A mod pane isn't told its pane id: it is the only review pane, or the focused one
  // while this copy has the keyboard.
  claimPane(cx: Context) {
    if (options().overlay) return;
    const mine = panes().filter((p) => p.mod === "review");
    const f = focused();
    const focusedMine = this.handle.is_focused() || this.typing ? mine.find((p) => p.pane === f?.pane) : null;
    const pane = focusedMine?.pane ?? (!this.pane && mine.length === 1 ? mine[0]?.pane : null);
    if (!pane || pane === this.pane) return;
    this.pane = pane;
    cx.timer.after(0, () => this.publishFolder(this.repo));
  }

  takeOpen(cx: Context) {
    const request = shared(OPEN_KEY);
    if (!isRecord(request) || typeof request.path !== "string") return;
    if (!request?.id || request.id === this.openHandled || !this.pane || request.pane !== this.pane) return;
    this.openHandled = request.id;
    if (request.root !== this.repo?.root || (request.on ?? null) !== (this.repo?.on ?? null)) return;
    this.pendingOpen = request.path;
    cx.timer.after(0, (cx) => {
      if (field(shared(OPEN_KEY), "id") === request.id) setShared(OPEN_KEY, null);
      this.flushOpen(cx);
    });
  }

  // Waits for a loaded repository, so the path opens in Changes when it changed.
  flushOpen(cx: Context) {
    if (!this.pendingOpen || this.loading || !this.repo) return;
    const path = this.pendingOpen;
    this.pendingOpen = null;
    this.openPath(path, null, cx);
    this.handle.focus();
  }

  publishFolder(repo: Repo | null) {
    if (!this.pane) return;
    const live = new Set(panes().map((p) => p.pane));
    const all = Object.fromEntries(Object.entries(shared(PANE_FOLDERS) ?? {}).filter(([id]) => live.has(id) && id !== this.pane));
    if (repo) all[this.pane] = { cwd: repo.root, on: repo.on ?? null };
    setShared(PANE_FOLDERS, all);
  }

  // --- where and what ---------------------------------------------------------------

  where() {
    if (this.override) return this.override;
    const p = options();
    if (p.folder) return { cwd: p.folder, on: p.machine ?? null };
    const home = this.home();
    const space = spaces().find((s) => s.id === home.space);
    const inSpace = new Set(space?.tabs.map((t) => t.id) ?? []);
    const terminals = panes().filter((x) => x.terminal && x.cwd);
    const pick = (list: PaneInfo[]) => list.find((x) => x.status) ?? list[0];
    const pane = pick(terminals.filter((x) => x.tab === home.tab)) ?? pick(terminals.filter((x) => inSpace.has(x.tab)));
    return { cwd: pane?.cwd || space?.folder || null, on: space?.machine ?? null };
  }

  /** Its tab and space; tab is null while a pane doesn't know which pane it is. */
  home() {
    if (options().overlay) return { tab: this.tab0, space: this.space };
    const own = this.pane ? panes().find((p) => p.pane === this.pane) : null;
    const space = own ? spaces().find((s) => s.tabs.some((t) => t.id === own.tab)) : spaces().find((s) => s.active);
    return { tab: own?.tab ?? null, space: space?.id ?? null };
  }

  savedComments() {
    const v = state()[this.storeKey("comments")];
    return Array.isArray(v) ? v.filter(comment) : [];
  }
  storeKey(kind: string) {
    if (!this.repo) throw new Error("Missing repository");
    return `review.${kind}:${this.repo.on ?? ""}:${this.repo.root}`;
  }

  setRepo(repo: Repo | null, cx: Context) {
    this.watch?.pending?.cancel();
    this.watch = null;
    this.repo = repo;
    this.files = [];
    this.all = null;
    this.open = null;
    this.setRows([]);
    this.markdown = null;
    this.dirs = { changes: new Map(), files: new Map() };
    this.loaded = {};
    this.pr = null;
    this.commitPick = null;
    this.composing = null;
    this.turnState = null;
    this.resting = null;
    this.find = null;
    this.comments = repo ? this.savedComments() : [];
    this.target = repo ? store.get(this.storeKey("target"), null) : null;
    this.nextId = Math.max(0, ...this.comments.map((c) => c.id)) + 1;
    if (repo && !repo.on) this.startWatch(repo, cx);
    this.publishFolder(repo);
  }

  startWatch(repo: Repo, cx: Context) {
    const watch: Watch = { root: repo.root };
    this.watch = watch;
    cx.spawn(async (cx) => {
      try {
        while (this.watch === watch) {
          watch.pending = watchFolder(repo.root);
          const paths = await watch.pending;
          if (this.watch !== watch) return;
          watch.seen = true;
          if (paths.some((p) => worktreeChange(repo.root, p))) {
            this.dirtyAt = Date.now();
            this.tick(cx);
          }
        }
      } catch {
        if (this.watch === watch) this.watch = null;
      }
    });
  }

  // --- loading ------------------------------------------------------------------------

  tick(cx: Context) {
    this.trackTurn(cx);
    if (window()?.visible === false || this.loading) return;
    const now = Date.now();
    if (JSON.stringify(this.where()) !== this.whereKey || (this.dirtyAt && now - this.dirtyAt > 250) || now >= this.pollAt) this.load(cx);
  }

  load(cx: Context, force = false) {
    if (this.loading) {
      this.again = true;
      this.againForce ||= force;
      return;
    }
    this.loading = true;
    this.again = false;
    this.againForce = false;
    this.dirtyAt = 0;
    // A watch can start and never fire (WSL paths seen from Windows), so only one that has
    // delivered stretches the poll; while an agent works, poll fast so its edits show up.
    this.pollAt = Date.now() + (this.watch?.seen ? POLL_MS * 3 : this.turnState === "working" ? BUSY_POLL_MS : POLL_MS);
    const loc = this.where();
    this.whereKey = JSON.stringify(loc);
    cx.spawn(async (cx) => {
      try {
        if (!loc.cwd) {
          if (this.repo) this.setRepo(null, cx);
          this.error = "No folder: open a terminal in this space";
          return;
        }
        const found = await Repo.open(loc.cwd, loc.on);
        if (!found) {
          if (this.repo) this.setRepo(null, cx);
          this.error = `Not a git repository: ${loc.cwd}`;
          return;
        }
        if (found.root !== this.repo?.root || found.on !== this.repo?.on) this.setRepo(found, cx);
        const repo = this.repo;
        if (!repo) return;
        this.error = null;
        const commits = this.scope === "commits";
        const resting = this.turnState === "resting";
        const [tree, branch] = await Promise.all([commits ? null : repo.snapshot(), repo.branch()]);
        this.branch = branch;
        if (tree && resting && this.turnState === "resting" && repo === this.repo) this.resting = { root: repo.root, tree };
        const range = await this.rangeFor(repo, tree);
        if (repo !== this.repo) return;
        const same = this.loaded.tree === range?.tree && this.loaded.base === range?.base;
        if (!range) {
          this.files = [];
        } else if (!same || force) {
          this.files = await repo.files(range.base, range.tree, () => cx.sleep(1));
        }
        if (repo !== this.repo) return;
        if (this.tab === "files" && (!this.all || force || this.loaded.worktree !== tree))
          this.all = await repo.listFiles(tree, () => cx.sleep(1));
        if (this.tab === "pr" && (!this.pr || force)) await this.loadPr(repo);
        this.keepOpen();
        const file = { open: this.open, tab: this.tab, full: this.full, md: this.wantsMarkdown() };
        if (force || !same || this.loaded.worktree !== tree || JSON.stringify(this.loaded.file) !== JSON.stringify(file)) {
          await this.loadFile(repo, range, cx);
        }
        this.loaded = { tree: range?.tree, base: range?.base, worktree: tree, file };
      } catch (e) {
        this.error = String(e instanceof Error ? e.message : e);
      } finally {
        this.loading = false;
        cx.notify();
        if (this.again) this.load(cx, this.againForce);
        else this.flushOpen(cx);
      }
    });
  }

  // The open file stays if the tab lists it, else the first file there.
  keepOpen() {
    if (this.tab === "pr") return;
    const list = this.tab === "files" ? (this.all ?? []) : this.files.map((f) => f.path);
    if (this.open && list.includes(this.open)) return;
    if (this.tab === "files" && this.open && this.all && !this.all.includes(this.open)) this.open = null;
    if (this.tab === "changes") this.open = this.navRows().find((r) => r.path)?.path ?? list[0] ?? null;
  }

  wantsMarkdown() {
    return this.rendered && isMarkdown(this.open) && this.tab !== "pr";
  }

  /** What the scope compares: { base, tree } or null with a message. */
  async rangeFor(repo: Repo, worktree: string | null) {
    this.message = null;
    this.baseLabel = "";
    if (this.scope === "commits") {
      if (!this.commitPick) {
        const [last] = await repo.log(1);
        if (!last) {
          this.message = "No commits yet.";
          return null;
        }
        this.commitPick = { log: [last], from: last.hash, to: last.hash };
      }
      const r = commitRange(this.commitPick.log, this.commitPick.from, this.commitPick.to);
      if (!r) {
        this.message = "Pick commits with G.";
        return null;
      }
      this.baseLabel = r.label;
      return { base: await repo.parentOf(r.older), tree: r.tip };
    }
    if (!worktree) return null;
    if (this.scope === "uncommitted") {
      const head = await repo.resolve();
      this.baseLabel = head ? "HEAD" : "empty tree";
      return { base: head ?? (await repo.emptyTree()), tree: worktree };
    }
    if (this.scope === "branch") {
      const ref = options().base ?? store.get(this.storeKey("base"), null) ?? (await repo.defaultBase());
      if (!ref) {
        this.message = "No base branch found. Press B to pick one.";
        return null;
      }
      this.baseLabel = ref;
      if (!(await repo.resolve())) return { base: await repo.emptyTree(), tree: worktree };
      return { base: await repo.mergeBase(ref), tree: worktree };
    }
    const turn = state()[this.storeKey("turn")];
    if (!isRecord(turn) || typeof turn.tree !== "string" || typeof turn.at !== "number") {
      this.message = "No turn recorded yet. The next time an agent in this worktree starts working, what it changes shows here.";
      return null;
    }
    this.baseLabel = `turn ${new Date(turn.at).toLocaleTimeString()}`;
    return { base: turn.tree, tree: worktree };
  }

  async loadFile(repo: Repo, range: { base: string; tree: string } | null, cx: Context) {
    this.markdown = null;
    const path = this.open;
    if (!path || this.tab === "pr") {
      this.fileNote = null;
      this.setRows([]);
      return;
    }
    const tab = this.tab;
    const all = tab === "files";
    const file = this.files.find((f) => f.path === path);
    if (!all && (!file || !range || file.binary)) {
      this.setRows([]);
      this.fileNote = file?.binary ? "Binary file · no text diff" : null;
      return;
    }
    const revision = all ? undefined : file?.status === "D" ? range?.base : range?.tree;
    const [content, patch] = await Promise.all([
      all || this.wantsMarkdown() ? repo.readFile(path, revision) : null,
      !all && range ? repo.fileDiff(range.base, range.tree, path, this.full) : null,
    ]);
    const current = () => repo === this.repo && this.open === path && this.tab === tab;
    if (!current()) return;
    const partial = content !== null && typeof content === "object";
    const text = partial ? content.prefix : content;
    const problem = text === null ? "Can't read file: missing or over 1 MiB" : text.includes("\0") ? "Binary file" : null;
    const rows = patch !== null ? diffRows(patch) : text !== null && !problem ? contentRows(text, partial) : [];
    const indexed = await indexColumns(rows, async () => {
      await cx.sleep(1);
      return current();
    });
    if (!indexed || !current()) return;
    if (this.wantsMarkdown() && !partial) this.markdown = problem ?? (text || "Empty file");
    this.setRows(rows, this.loaded.file?.open === path && this.loaded.file?.tab === tab);
    this.fileNote = rows.length ? null : all ? (problem ?? "Empty file") : "No text diff";
  }

  setRows(rows: DiffRow[], keepCursor = false) {
    this.rows = rows.map((r, index) => ({ ...r, index }));
    this.pairs = splitRows(this.rows);
    this.pairOf = [];
    this.pairs.forEach((p, i) => {
      for (const r of [p.left, p.right, p.hunk]) if (r) this.pairOf[r.index] = i;
    });
    this.numberChars = Math.max(3, ...rows.map((r) => String(Math.max(r.old ?? 0, r.new ?? 0)).length));
    this.longest = Math.max(0, ...rows.map((r) => displayColumns(r.text)));
    if (!keepCursor || this.cursor >= rows.length) {
      const change = rows.findIndex((r) => r.kind === "+" || r.kind === "-");
      this.cursor = change >= 0 ? change : rows.findIndex((r) => r.kind === " ");
      this.anchor = -1;
      this.selecting = false;
    }
    if (this.find) this.updateFind(null);
  }

  async loadPr(repo: Repo) {
    this.pr = { loading: true };
    const result = await repo.pullRequest();
    if (repo === this.repo) this.pr = result;
  }

  // --- last turn ----------------------------------------------------------------------

  trackTurn(cx: Context) {
    const repo = this.repo;
    if (!repo) return;
    const cwd = new Map(panes().map((p) => [p.pane, p.cwd]));
    const machineOf = new Map(spaces().map((s) => [s.id, s.machine ?? null]));
    const members = agents().filter((a) => machineOf.get(a.space) === repo.on && within(repo.root, cwd.get(a.pane)));
    const state = foldStatuses(members.map((a) => a.status));
    const previous = this.turnState;
    this.turnState = state === "neither" ? previous : state;
    // A turn's edits show while it runs and as soon as it ends, not at the next idle poll.
    if (this.turnState !== previous) this.pollAt = Math.min(this.pollAt, Date.now() + (state === "working" ? BUSY_POLL_MS : 0));
    if (state === "resting" && previous !== "resting") this.snapshotResting(repo, cx);
    if (previous !== "resting" || state !== "working") return;
    // Seeing "working" lags the agent's first edit by up to a tick plus a snapshot, so the
    // baseline is the last snapshot taken while every agent rested, when there is one.
    const base = this.resting?.root === repo.root ? this.resting.tree : null;
    this.resting = null;
    if (base) {
      this.recordTurn(repo, base, cx);
      return;
    }
    cx.spawn(async (cx) => {
      try {
        const tree = await repo.snapshot();
        if (repo === this.repo) this.recordTurn(repo, tree, cx);
      } catch (e) {
        this.note = { text: `Could not record the turn: ${e instanceof Error ? e.message : e}`, error: true };
        cx.notify();
      }
    });
  }

  recordTurn(repo: Repo, tree: string, cx: Context) {
    store.set(this.storeKey("turn"), { tree, at: Date.now() });
    if (this.scope === "turn") this.load(cx, true);
    cx.notify();
  }

  // A failed snapshot here only leaves the turn to the snapshot taken when work starts.
  snapshotResting(repo: Repo, cx: Context) {
    cx.spawn(async () => {
      const tree = await repo.snapshot().catch(() => null);
      if (tree && repo === this.repo && this.turnState === "resting") this.resting = { root: repo.root, tree };
    });
  }

  // --- tabs, scopes, files ------------------------------------------------------------

  setTab(tab: string, cx: Context) {
    if (tab === this.tab) return;
    this.tab = tab;
    this.composing = null;
    this.showComments = false;
    this.find = null;
    this.area = tab === "pr" ? "diff" : this.area;
    if (tab === "files" && this.open) this.expandTo(this.open);
    this.setRows([]);
    this.fileNote = null;
    this.load(cx);
    cx.notify();
  }

  setScope(scope: string, cx: Context) {
    if (this.tab !== "changes") this.tab = "changes";
    if (scope === this.scope && scope !== "commits") return;
    this.scope = scope;
    store.set("review.scope", scope);
    this.loaded = {};
    this.load(cx, true);
    cx.notify();
  }

  pickFile(path: string, cx: Context, line: number | null | null = null) {
    this.pendingLine = line;
    this.area = "diff";
    if (this.open === path) {
      if (line !== null) this.applyPendingLine();
      cx.notify();
      return;
    }
    this.open = path;
    this.composing = null;
    this.showComments = false;
    this.expandTo(path);
    this.setRows([]);
    this.fileNote = null;
    this.load(cx);
    cx.notify();
  }

  // Opens a path from search or a PR comment: in Changes when it changed, else in All files.
  openPath(path: string, line: number | null, cx: Context) {
    const changed = this.files.some((f) => f.path === path);
    if (this.tab === "pr" || (this.tab === "changes" && !changed)) {
      this.tab = changed ? "changes" : "files";
      this.showComments = false;
      this.find = null;
    }
    this.open = null;
    this.pickFile(path, cx, line);
  }

  expandTo(path: string) {
    const dirs = this.dirs[this.tab === "files" ? "files" : "changes"];
    for (const d of parentsOf(path)) dirs.set(d, true);
  }

  navRows() {
    if (this.tab === "files") {
      const changes = new Map(this.files.map((f) => [f.path, f]));
      const entries = (this.all ?? []).map((path) => ({ path, change: changes.get(path) ?? null }));
      for (const f of this.files) if (f.status === "D" && !changes.has(f.path)) entries.push({ path: f.path, change: f });
      const dirs = this.dirs.files;
      return treeRows(entries, (d) => dirs.get(d) ?? false);
    }
    const dirs = this.dirs.changes;
    return treeRows(
      this.files.map((f) => ({ path: f.path, change: f })),
      (d) => dirs.get(d) ?? true,
    );
  }

  toggleDir(path: string, cx: Context, value: boolean | null = null) {
    const dirs = this.dirs[this.tab === "files" ? "files" : "changes"];
    const row = this.navRows().find((r) => r.dir === path);
    dirs.set(path, value ?? !row?.open);
    cx.notify();
  }

  stepFile(delta: number, cx: Context) {
    const files = this.navRows().filter((r) => r.path);
    if (!files.length) return;
    const i = files.findIndex((r) => r.path === this.open);
    const path = files[(i + delta + files.length) % files.length]?.path;
    if (path) this.pickFile(path, cx);
  }

  navStep(delta: number, cx: Context) {
    const rows = this.navRows();
    if (!rows.length) return;
    this.navCursor = Math.max(0, Math.min(rows.length - 1, this.navCursor + delta));
    this.navList.scroll_to_item(this.navCursor);
    const row = rows[this.navCursor];
    if (row?.path) this.pickFile(row.path, cx);
    this.area = "files";
    cx.notify();
  }

  navSide(open: boolean, cx: Context) {
    const rows = this.navRows(),
      row = rows[this.navCursor];
    if (!row) return;
    if (row.dir && row.open !== open) return this.toggleDir(row.dir, cx, open);
    if (!open) {
      const parent = rows
        .slice(0, this.navCursor)
        .reverse()
        .find((r) => r.dir && r.depth < row.depth);
      if (parent) this.navCursor = rows.indexOf(parent);
    } else if (row?.path) {
      this.area = "diff";
    }
    cx.notify();
  }

  // --- moving in the diff -------------------------------------------------------------

  mode() {
    if (this.tab === "files") return "content";
    if (!this.split) return "unified";
    const m = this.metrics();
    return this.diffWidth >= 2 * (m.gutter + 60 * m.char) ? "split" : "unified";
  }

  moveTo(index: number, extend: boolean, cx: Context) {
    if (!this.rows.length) return;
    const i = Math.max(0, Math.min(this.rows.length - 1, index));
    if (extend || this.selecting) {
      if (this.anchor < 0) this.anchor = this.cursor;
    } else this.anchor = -1;
    this.cursor = i;
    if (this.mode() === "split") this.side = this.sideFor(this.rows[i], this.side);
    this.reveal();
    cx?.notify();
  }

  sideFor(row: Row | null | undefined, wanted: Side) {
    if (row?.kind === "-") return "old";
    if (row?.kind === "+") return "new";
    return wanted;
  }

  step(delta: number, extend: boolean, cx: Context) {
    if (this.mode() !== "split") return this.moveTo(this.cursor + delta, extend, cx);
    const p = (this.pairOf[this.cursor] ?? 0) + delta;
    const pair = this.pairs[Math.max(0, Math.min(this.pairs.length - 1, p))];
    if (!pair) return;
    const row = pair.hunk ?? (this.side === "old" ? (pair.left ?? pair.right) : (pair.right ?? pair.left));
    if (row) this.moveTo(row.index, extend, cx);
  }

  page(fraction: number) {
    const h = this.list.viewport_size().height || 400;
    return Math.max(1, Math.floor((h * fraction) / this.metrics().row));
  }

  jumpHunk(delta: number, cx: Context) {
    const starts = changeStarts(this.rows);
    const next = delta > 0 ? starts.find((i) => i > this.cursor) : [...starts].reverse().find((i) => i < this.cursor);
    if (next === undefined) return;
    const change = this.rows.findIndex((r, i) => i > next && (r.kind === "+" || r.kind === "-"));
    this.moveTo(change >= 0 ? change : next, false, cx);
  }

  applyPendingLine() {
    const line = this.pendingLine;
    this.pendingLine = null;
    if (line === null || line === undefined || !this.rows.length) return;
    let i = this.rows.findIndex((r) => r.new === line);
    if (i < 0) i = this.rows.findIndex((r) => r.new !== undefined && r.new >= line);
    if (i < 0) i = this.rows.length - 1;
    this.cursor = i;
    this.anchor = -1;
    this.selecting = false;
    this.reveal();
  }

  selectedRange(): [number, number] {
    if (this.cursor < 0) return [-1, -1];
    const from = this.anchor >= 0 ? this.anchor : this.cursor;
    return from <= this.cursor ? [from, this.cursor] : [this.cursor, from];
  }

  selection() {
    if (this.cursor < 0 || !this.open) return null;
    const from = this.anchor >= 0 ? this.anchor : this.cursor;
    return anchorFor(this.rows, from, this.cursor, this.open, this.mode() === "split" ? this.side : null);
  }

  // --- find and go to line ------------------------------------------------------------

  openFind(cx: Context) {
    if (this.tab === "pr" || !this.rows.length) return;
    this.find = { matches: [], at: -1 };
    this.goto = false;
    this.findInput.focus();
    this.updateFind(cx);
  }

  updateFind(cx: Context | null) {
    if (!this.find) return;
    const q = this.findInput.value().toLowerCase();
    this.find.matches = q ? this.rows.filter((r) => r.kind !== "@" && r.text.toLowerCase().includes(q)).map((r) => r.index) : [];
    this.find.at = this.find.matches.findIndex((i) => i >= this.cursor);
    if (cx && this.find.at >= 0) this.moveTo(this.find.matches[this.find.at] ?? this.cursor, false, cx);
    cx?.notify();
  }

  stepFind(delta: number, cx: Context) {
    const f = this.find;
    if (!f?.matches.length) return;
    f.at = (f.at + delta + f.matches.length) % f.matches.length;
    this.moveTo(f.matches[f.at] ?? this.cursor, false, cx);
  }

  gotoLine(cx: Context) {
    const value = this.gotoInput.value().trim();
    this.goto = false;
    this.handle.focus();
    if (!this.rows.length) return cx.notify();
    if (value === "0") this.moveTo(0, false, cx);
    else if (value === "$") this.moveTo(this.rows.length - 1, false, cx);
    else if (/^\d+$/.test(value)) {
      this.pendingLine = Number(value);
      this.applyPendingLine();
    }
    cx.notify();
  }

  // --- comments -------------------------------------------------------------------------

  fileComments() {
    return this.comments.filter((c) => c.file === this.open);
  }

  // Where each comment of the open file lands, and whether its code still matches.
  placed() {
    const out = [];
    for (const c of this.fileComments()) {
      const i = rowOfComment(this.rows, c);
      const last = c.lines.split("\n").at(-1)?.slice(1);
      out.push({ c, i, stale: i < 0 || (last !== undefined && this.rows[i]?.raw.slice(1) !== last) });
    }
    return out;
  }

  commentAt() {
    const row = this.rows[this.cursor];
    if (!row) return null;
    return (
      this.fileComments().find((c) => {
        const n = lineOf(row, c.side);
        return n !== undefined && n >= c.start && n <= c.end;
      }) ?? null
    );
  }

  startComment(cx: Context) {
    if (this.tab === "pr") return;
    const anchor = this.selection();
    if (!anchor) {
      this.note = { text: "Select a line to comment on.", error: true };
      cx.notify();
      return;
    }
    this.composing = { anchor, id: null };
    this.composer.set_value("");
    this.composer.focus();
    cx.notify();
  }

  editComment(comment: Comment, cx: Context) {
    this.composing = { anchor: comment, id: comment.id };
    this.composer.set_value(comment.text);
    this.composer.focus();
    cx.notify();
  }

  saveComment(cx: Context) {
    const draft = this.composing;
    if (!draft) return;
    const text = this.composer.value().trim();
    if (!text) {
      this.cancelComment(cx);
      return;
    }
    if (draft.id !== null) {
      this.comments = this.comments.map((c) => (c.id === draft.id ? { ...c, text } : c));
    } else {
      const { file, side, start, end, lines } = draft.anchor;
      this.comments = [...this.comments, { id: this.nextId++, file, side, start, end, lines, text }];
    }
    this.persist();
    this.composing = null;
    this.anchor = -1;
    this.selecting = false;
    this.composer.set_value("");
    this.handle.focus();
    cx.notify();
  }

  cancelComment(cx: Context) {
    this.composing = null;
    this.composer.set_value("");
    this.handle.focus();
    cx.notify();
  }

  deleteComment(id: number, cx: Context) {
    this.comments = this.comments.filter((c) => c.id !== id);
    if (this.composing?.id === id) this.composing = null;
    this.persist();
    cx.notify();
  }

  persist() {
    if (this.repo) store.set(this.storeKey("comments"), this.comments);
  }

  jumpComment(delta: number, cx: Context) {
    const list = [...this.comments].sort(byPlace);
    if (!list.length) return;
    const here = this.commentAt();
    let i = here ? list.findIndex((c) => c.id === here.id) + delta : delta > 0 ? 0 : list.length - 1;
    i = (i + list.length) % list.length;
    const next = list[i];
    if (next) this.goToComment(next, cx);
  }

  goToComment(c: Comment, cx: Context) {
    this.showComments = false;
    if (this.open !== c.file) {
      this.pendingJump = c;
      this.openPath(c.file, null, cx);
      return;
    }
    const row = rowOfComment(this.rows, c);
    if (row >= 0) this.moveTo(row, false, cx);
    cx.notify();
  }

  // --- sending --------------------------------------------------------------------------

  candidates() {
    const list = agents();
    const home = this.home();
    const mine = home.tab ? list.filter((a) => a.tab === home.tab) : [];
    if (mine.length) return mine;
    const cwd = new Map(panes().map((p) => [p.pane, p.cwd]));
    const inRepo = list.filter((a) => a.space === home.space && within(this.repo?.root, cwd.get(a.pane)));
    if (inRepo.length) return inRepo;
    return list.filter((a) => a.space === home.space);
  }

  reviewText() {
    return formatReview(this.repo?.root ?? "", this.comments, store.get("review.prefix", "") ?? "");
  }

  copy(cx: Context) {
    if (!this.comments.length) {
      this.note = { text: "No comments to copy." };
      cx.notify();
      return;
    }
    cx.write_to_clipboard(this.reviewText());
    this.note = { text: `Copied ${plural(this.comments.length, "comment")}` };
    cx.notify();
  }

  send(cx: Context, address: string | null = null) {
    if (this.sending) return;
    if (!this.comments.length) {
      this.note = { text: "No comments to send yet: select lines and press c." };
      cx.notify();
      return;
    }
    const list = this.candidates();
    const agent = list.find((a) => a.address === (address ?? this.target)) ?? (list.length === 1 ? list[0] : null);
    if (!agent) {
      if (list.length) this.pickAgent(cx);
      else {
        this.note = { text: "No agent in this space to send to. Press y to copy the review instead.", error: true };
        cx.notify();
      }
      return;
    }
    if (agent.status === "blocked") {
      this.note = { text: `${agentLabel(agent)} is waiting at a prompt: answer it first, or press y to copy.`, error: true };
      cx.notify();
      return;
    }
    this.target = agent.address;
    this.sending = true;
    this.note = null;
    if (this.repo) store.set(this.storeKey("target"), agent.address);
    const sent = this.comments.map((c) => c.id),
      text = this.reviewText();
    const repo = this.repo;
    cx.spawn(async (cx) => {
      try {
        if (repo && this.turnState === "resting") {
          const tree = await repo.snapshot().catch(() => null);
          if (tree && repo === this.repo) this.resting = { root: repo.root, tree };
        }
        const r = await hc(["send", "--", agent.address, text]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `hc send exited ${r.code}`);
        this.comments = this.comments.filter((c) => !sent.includes(c.id));
        this.persist();
        this.note = { text: `Sent ${plural(sent.length, "comment")} to ${agentLabel(agent)}` };
      } catch (e) {
        this.note = { text: `Send failed: ${e instanceof Error ? e.message : e}. Your comments are kept; y copies them.`, error: true };
      } finally {
        this.sending = false;
        cx.notify();
      }
    });
    cx.notify();
  }

  openEditor(cx: Context) {
    if (!this.repo || !this.open) return;
    const row = this.rows[this.cursor];
    const line = row?.new ?? row?.old ?? 1;
    const file = `${this.repo.root}/${this.open}`;
    const template = store.get("review.editor", "") ?? "";
    const argv = template
      ? templateArgv(template, { file, line })
      : ["sh", "-c", 'exec ${VISUAL:-${EDITOR:-vi}} "+$1" "$2"', "sh", String(line), file];
    run("terminal.open", { argv, folder: this.repo.root, place: "right" });
    this.note = { text: `Opened ${this.open}:${line} in the editor` };
    cx.notify();
  }

  // --- pickers --------------------------------------------------------------------------

  openPicker(spec: Spec, cx: Context) {
    if (!this.repo) return;
    this.picker = { files: [], items: [], shown: [], selected: 0, loading: true, ...spec };
    this.pickerInput.set_value("");
    this.pickerInput.focus();
    const repo = this.repo;
    cx.spawn(async (cx) => {
      try {
        const items = await spec.load(repo, cx);
        if (this.picker?.kind !== spec.kind) return;
        this.picker.items = items;
        this.picker.loading = false;
        this.filterPicker(cx);
      } catch (e) {
        if (this.picker?.kind === spec.kind) {
          this.picker.loading = false;
          this.picker.error = String(e instanceof Error ? e.message : e);
        }
        cx.notify();
      }
    });
    cx.notify();
  }

  filterPicker(cx: Context) {
    const p = this.picker;
    if (!p) return;
    const q = this.pickerInput.value().trim();
    if (p.kind === "search") return this.searchNow(q, cx);
    const scored = p.items.map((it) => [fuzzyScore(q, `${it.label} ${it.detail ?? ""}`), it] as const).filter(([s]) => s >= 0);
    if (q) scored.sort((a, b) => a[0] - b[0]);
    p.shown = scored.map(([, it]) => it).slice(0, 300);
    p.selected = Math.max(
      0,
      p.shown.findIndex((it) => it.current),
    );
    cx.notify();
  }

  pickSelected(shift: boolean, cx: Context) {
    const p = this.picker;
    if (!p) return;
    const item = p.shown[p.selected];
    const query = this.pickerInput.value().trim();
    if (!item && !(p.free && query)) return;
    if (p.free) cx.spawn(async (cx) => p.pick(item ?? null, { shift, query }, cx));
    else if (item) p.pick(item, { shift, query }, cx);
  }

  closePicker(cx: Context) {
    this.picker = null;
    this.handle.focus();
    cx.notify();
  }

  pickBase(cx: Context) {
    if (!this.repo) return;
    const current = store.get(this.storeKey("base"), null);
    this.openPicker(
      {
        kind: "base",
        title: "Base branch",
        hint: "Type to filter, or any commit ref (HEAD~2) and Enter",
        free: true,
        load: async (repo) => [
          { key: "auto", label: "Default", detail: "origin/HEAD, main or master", current: !current },
          ...(await repo.branches()).map((b) => ({ key: b, label: b, current: b === current })),
        ],
        pick: async (item, { query }, cx) => {
          const ref = item ? (item.key === "auto" ? null : item.key) : query;
          if (!this.repo) return;
          if (ref && !(await this.repo.resolve(ref))) {
            if (!this.picker) return;
            this.picker.error = `Unknown ref: ${ref}`;
            cx.notify();
            return;
          }
          store.set(this.storeKey("base"), ref);
          this.closePicker(cx);
          this.scope = "branch";
          store.set("review.scope", "branch");
          this.tab = "changes";
          this.loaded = {};
          this.load(cx, true);
        },
      },
      cx,
    );
  }

  pickCommits(cx: Context) {
    if (!this.repo) return;
    this.openPicker(
      {
        kind: "commits",
        title: "Commits",
        hint: "Click a commit, or shift-click a second one for a range",
        load: async (repo) => {
          const log = await repo.log(300);
          this.pickerLog = log;
          const r = this.commitPick && commitRange(this.commitPick.log, this.commitPick.from, this.commitPick.to);
          const inRange = new Set<string>();
          if (r) {
            const a = log.findIndex((c) => c.hash === r.tip),
              b = log.findIndex((c) => c.hash === r.older);
            if (a >= 0 && b >= 0) for (const c of log.slice(a, b + 1)) inRange.add(c.hash);
          }
          return log.map((c) => ({
            key: c.hash,
            label: `${c.short}  ${c.subject}`,
            detail: `${c.author} · ${c.when}`,
            mark: inRange.has(c.hash),
            current: c.hash === r?.tip,
          }));
        },
        pick: (item, { shift }, cx) => {
          const from = shift && this.commitPick ? this.commitPick.to : item.key;
          this.commitPick = { log: this.pickerLog, from, to: item.key };
          this.closePicker(cx);
          this.scope = "commits";
          store.set("review.scope", "commits");
          this.tab = "changes";
          this.loaded = {};
          this.load(cx, true);
        },
      },
      cx,
    );
  }

  pickWorktree(cx: Context) {
    if (!this.repo) return;
    const on = this.repo.on,
      root = this.repo.root;
    this.openPicker(
      {
        kind: "worktree",
        title: "Worktree",
        load: async (repo) => [
          ...(this.override ? [{ key: "follow", label: "Follow the agent", detail: "the folder of the terminal beside this pane" }] : []),
          ...(await repo.worktrees()).map((w) => ({
            key: w.path,
            label: w.branch ?? (w.detached ? `detached ${w.head?.slice(0, 7)}` : "?"),
            detail: w.path,
            current: w.path === root,
          })),
        ],
        pick: (item, _o, cx) => {
          this.override = item.key === "follow" ? null : { cwd: item.key, on };
          this.closePicker(cx);
          this.load(cx, true);
        },
      },
      cx,
    );
  }

  pickAgent(cx: Context) {
    const mine = new Set(this.candidates().map((a) => a.address));
    const list = [...agents()].sort((a, b) => Number(mine.has(b.address)) - Number(mine.has(a.address)));
    this.openPicker(
      {
        kind: "agent",
        title: "Send the review to",
        load: async () =>
          list.map((a) => ({
            key: a.address,
            label: agentLabel(a),
            detail: `${a.space_name} · tab ${a.tab_name} · ${a.status}`,
            current: a.address === this.target,
            status: a.status,
          })),
        pick: (item, _o, cx) => {
          this.closePicker(cx);
          this.send(cx, item.key);
        },
      },
      cx,
    );
  }

  openSearch(cx: Context) {
    if (!this.repo) return;
    this.openPicker(
      {
        kind: "search",
        title: "Search",
        hint: "File names and code; Enter opens",
        load: async (repo, cx) => {
          if (!this.all) this.all = await repo.listFiles(this.loaded.worktree, () => cx.sleep(1));
          return [];
        },
        pick: (item, _o, cx) => {
          this.closePicker(cx);
          if (item.path) this.openPath(item.path, item.line ?? null, cx);
        },
      },
      cx,
    );
  }

  // File names filter at once; code search waits for a pause in typing.
  searchNow(q: string, cx: Context) {
    const p = this.picker;
    if (!p || !this.repo) return;
    const repo = this.repo;
    const files = (this.all ?? [])
      .map((path) => [fuzzyScore(q, path), path] as const)
      .filter(([s]) => q && s >= 0)
      .sort((a, b) => a[0] - b[0])
      .slice(0, q.length >= 2 ? 12 : 40)
      .map(([, path]) => ({ key: `f:${path}`, label: path.split("/").pop() ?? path, detail: path, path }));
    p.files = files;
    p.query = q;
    p.shown = [...files, ...(p.hits?.query === q ? p.hits.items : [])];
    p.selected = 0;
    const serial = (this.searchSerial = (this.searchSerial ?? 0) + 1);
    if (q.length >= 2) {
      cx.timer.after(300, (cx) => {
        if (serial !== this.searchSerial || this.picker !== p) return;
        cx.spawn(async (cx) => {
          const hits = await repo.grep(q);
          if (serial !== this.searchSerial || this.picker !== p) return;
          p.hits = {
            query: q,
            items: hits.map((h) => ({
              key: `g:${h.path}:${h.line}`,
              label: h.text.slice(0, 200),
              detail: `${h.path}:${h.line}`,
              path: h.path,
              line: h.line,
              code: true,
            })),
          };
          p.shown = [...p.files, ...p.hits.items];
          cx.notify();
        });
      });
    }
    cx.notify();
  }

  // --- commands -------------------------------------------------------------------------

  onKey(e: KeyEvent, cx: Context) {
    const k = e.keystroke;
    if (this.picker) {
      if (k === "escape") this.closePicker(cx);
      else if (k === "down" || k === "ctrl-n") {
        this.picker.selected = Math.min(this.picker.shown.length - 1, this.picker.selected + 1);
        cx.notify();
      } else if (k === "up" || k === "ctrl-p") {
        this.picker.selected = Math.max(0, this.picker.selected - 1);
        cx.notify();
      } else return;
      cx.stop_propagation();
      return;
    }
    if (this.overlay && (k === "escape" || (!this.typing && k === "?" && this.overlay === "help"))) {
      this.closeOverlay(cx);
      cx.stop_propagation();
      return;
    }
    if (this.typing) {
      if (k === "escape") {
        if (this.typing === "composer") this.cancelComment(cx);
        else if (this.typing === "find") {
          this.find = null;
          this.handle.focus();
        } else if (this.typing === "goto") {
          this.goto = false;
          this.handle.focus();
        } else this.handle.focus();
        cx.stop_propagation();
        cx.notify();
      } else if (this.typing === "composer" && (k === "ctrl-enter" || k === "cmd-enter")) {
        this.saveComment(cx);
        cx.stop_propagation();
      }
      return;
    }
    if (this.overlay) return;
    const { control, alt, platform } = e.modifiers;
    const command = KEYS[k] ?? (control || alt || platform ? undefined : KEYS[e.key_char ?? ""]);
    if (command && this.command(command, cx)) cx.stop_propagation();
  }

  // Keys and `review.<command>` bindings share these names.
  command(name: string, cx: Context) {
    const files = this.area === "files" && !this.nav.hidden && this.tab !== "pr";
    switch (name) {
      case "down":
        files ? this.navStep(1, cx) : this.step(1, false, cx);
        break;
      case "up":
        files ? this.navStep(-1, cx) : this.step(-1, false, cx);
        break;
      case "extend-down":
        this.step(1, true, cx);
        break;
      case "extend-up":
        this.step(-1, true, cx);
        break;
      case "page-down":
        this.step(this.page(1), false, cx);
        break;
      case "page-up":
        this.step(-this.page(1), false, cx);
        break;
      case "half-down":
        this.step(this.page(0.5), false, cx);
        break;
      case "half-up":
        this.step(-this.page(0.5), false, cx);
        break;
      case "left":
        if (files) this.navSide(false, cx);
        else if (this.mode() === "split") {
          this.side = "old";
          this.step(0, false, cx);
        }
        break;
      case "right":
        if (files) this.navSide(true, cx);
        else if (this.mode() === "split") {
          this.side = "new";
          this.step(0, false, cx);
        }
        break;
      case "switch-pane":
        this.area = this.area === "files" || this.nav.hidden || this.tab === "pr" ? "diff" : "files";
        if (this.area === "files")
          this.navCursor = Math.max(
            0,
            this.navRows().findIndex((r) => r.path === this.open),
          );
        break;
      case "next-hunk":
        this.jumpHunk(1, cx);
        break;
      case "prev-hunk":
        this.jumpHunk(-1, cx);
        break;
      case "next-file":
        this.stepFile(1, cx);
        break;
      case "prev-file":
        this.stepFile(-1, cx);
        break;
      case "tab-changes":
        this.setTab("changes", cx);
        break;
      case "tab-files":
        this.setTab("files", cx);
        break;
      case "tab-pr":
        this.setTab("pr", cx);
        break;
      case "scope-uncommitted":
        this.setScope("uncommitted", cx);
        break;
      case "scope-branch":
        this.setScope("branch", cx);
        break;
      case "scope-turn":
        this.setScope("turn", cx);
        break;
      case "scope-commits":
        this.setScope("commits", cx);
        break;
      case "pick-base":
        this.pickBase(cx);
        break;
      case "pick-commits":
        this.pickCommits(cx);
        break;
      case "pick-worktree":
        this.pickWorktree(cx);
        break;
      case "wrap":
        this.wrap = !this.wrap;
        store.set("review.wrap", this.wrap);
        break;
      case "rendered":
        this.rendered = !this.rendered;
        store.set("review.rendered", this.rendered);
        this.load(cx);
        break;
      case "split":
        this.toggleSplit(cx);
        break;
      case "full":
        this.full = !this.full;
        this.load(cx);
        break;
      case "nav-hide":
        this.setNav({ hidden: !this.nav.hidden });
        if (this.nav.hidden) this.area = "diff";
        break;
      case "nav-grow":
        this.setNav({ width: Math.min(640, this.nav.width + 40) });
        break;
      case "nav-shrink":
        this.setNav({ width: Math.max(160, this.nav.width - 40) });
        break;
      case "nav-position": {
        const order = ["left", "bottom", "right", "top"];
        this.setNav({ position: order[(order.indexOf(this.nav.position) + 1) % order.length] ?? "left" });
        break;
      }
      case "select":
        this.selecting = !this.selecting;
        this.anchor = this.selecting ? this.cursor : -1;
        break;
      case "comment":
        if (this.area === "files") this.navSide(true, cx);
        else this.startComment(cx);
        break;
      case "edit": {
        const c = this.commentAt();
        if (c) this.editComment(c, cx);
        else this.openEditor(cx);
        break;
      }
      case "delete": {
        const c = this.commentAt();
        if (c) this.deleteComment(c.id, cx);
        break;
      }
      case "next-comment":
        this.jumpComment(1, cx);
        break;
      case "prev-comment":
        this.jumpComment(-1, cx);
        break;
      case "comments":
        this.showComments = !this.showComments;
        break;
      case "search":
        this.openSearch(cx);
        break;
      case "find":
        this.openFind(cx);
        break;
      case "goto":
        if (this.rows.length) {
          this.goto = true;
          this.find = null;
          this.gotoInput.set_value("");
          this.gotoInput.focus();
        }
        break;
      case "keys":
        this.overlay = "help";
        break;
      case "settings":
        this.openSettings();
        break;
      case "send":
        this.send(cx);
        break;
      case "send-to":
        this.pickAgent(cx);
        break;
      case "copy":
        this.copy(cx);
        break;
      case "open-pr":
        if (this.pr?.pr?.url) cx.open_url(this.pr.pr.url);
        break;
      case "refresh":
        this.load(cx, true);
        break;
      case "escape":
        if (this.picker) this.closePicker(cx);
        else if (this.overlay) this.closeOverlay(cx);
        else if (this.selecting || this.anchor >= 0) {
          this.selecting = false;
          this.anchor = -1;
        } else if (this.showComments) this.showComments = false;
        else if (this.find) this.find = null;
        break;
      default:
        return false;
    }
    cx.notify();
    return true;
  }

  toggleSplit(cx: Context) {
    this.split = !this.split;
    store.set("review.split", this.split);
    if (this.split) this.side = this.sideFor(this.rows[this.cursor], "new");
    cx.notify();
  }

  setNav(patch: Partial<Nav>) {
    this.nav = { ...this.nav, ...patch };
    store.set("review.nav", this.nav);
  }

  openSettings() {
    this.prefixInput.set_value(store.get("review.prefix", "") ?? "");
    this.editorInput.set_value(store.get("review.editor", "") ?? "");
    this.overlay = "settings";
  }

  closeOverlay(cx: Context) {
    if (this.overlay === "settings") {
      store.set("review.prefix", this.prefixInput.value().trim());
      store.set("review.editor", this.editorInput.value().trim());
    }
    this.overlay = null;
    this.handle.focus();
    cx.notify();
  }

  // --- layout of the diff -----------------------------------------------------------------

  metrics() {
    const size = Math.max(10, Math.min(18, (preferences().font_size ?? 14) - 1));
    const row = Math.ceil(size * 1.65),
      char = size * 0.6;
    return { size, row, char, gutter: Math.ceil((this.numberChars ?? 3) * char) + 10 };
  }

  // How many columns of text fit, per mode; Infinity when not wrapping.
  columns(m: Metrics, mode: string) {
    if (!this.wrap) return Infinity;
    const scroll = 14;
    if (mode === "split") return Math.floor((this.diffWidth / 2 - 3 - m.gutter - 10 - scroll / 2) / m.char);
    const gutters = mode === "content" ? m.gutter : m.gutter * 2 + 16;
    return Math.floor((this.diffWidth - 3 - gutters - 8 - scroll) / m.char);
  }

  // The virtual list's items: diff rows (or split pairs) with their comment cards after them.
  items(m: Metrics) {
    const mode = this.mode(),
      cols = this.columns(m, mode);
    const items: Item[] = [],
      heights: number[] = [];
    const after = new Map<number, ReturnType<Review["placed"]>>();
    for (const p of this.placed()) {
      if (p.i < 0) continue;
      const at = mode === "split" ? this.pairOf[p.i] : p.i;
      if (at === undefined) continue;
      const group = after.get(at) ?? [];
      group.push(p);
      after.set(at, group);
    }
    const lines = (row: Row | null | undefined) => (row && row.kind !== "@" && cols !== Infinity ? wrapPoints(row.text, cols).length : 1);
    const count = mode === "split" ? this.pairs.length : this.rows.length;
    for (let i = 0; i < count; i++) {
      if (mode === "split") {
        const pair = this.pairs[i];
        if (!pair) continue;
        items.push({ key: `p:${i}`, pair: i });
        heights.push(m.row * (pair.hunk ? 1 : Math.max(lines(pair.left), lines(pair.right))));
      } else {
        items.push({ key: `r:${i}`, row: i });
        heights.push(m.row * lines(this.rows[i]));
      }
      for (const p of after.get(i) ?? []) {
        items.push({ key: `c:${p.c.id}`, comment: p.c, stale: p.stale });
        heights.push(this.commentHeight(p.c));
      }
    }
    return { items, heights, mode, cols };
  }

  commentWidth() {
    return Math.max(240, Math.min(760, this.diffWidth - 40));
  }

  commentHeight(c: Comment) {
    const perLine = Math.max(10, Math.floor((this.commentWidth() - 28) / 7));
    const lines = c.text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(displayColumns(l) / perLine)), 0);
    return 40 + lines * 20;
  }

  itemAt(y: number, built: Built) {
    let top = 0;
    for (let i = 0; i < built.heights.length; i++) {
      if (y < top + (built.heights[i] ?? 0)) return i;
      top += built.heights[i] ?? 0;
    }
    return built.heights.length - 1;
  }

  reveal() {
    const m = this.metrics(),
      built = this.items(m);
    const key = built.mode === "split" ? `p:${this.pairOf[this.cursor]}` : `r:${this.cursor}`;
    const index = built.items.findIndex((it) => it.key === key);
    if (index < 0) return;
    let top = 0;
    for (let i = 0; i < index; i++) top += built.heights[i] ?? 0;
    const y = this.list.offset().y,
      h = this.list.viewport_size().height;
    if (!h || top < y || top + (built.heights[index] ?? 0) > y + h) this.list.scroll_to_item(index, "center");
  }

  // The unified row a press at x lands on, for an item.
  rowOfItem(item: Item, x: number) {
    if (item.comment) return null;
    if (item.row !== undefined) return { index: item.row, side: null };
    const pair = this.pairs[item.pair];
    if (!pair) return null;
    if (pair.hunk) return { index: pair.hunk.index, side: null };
    // The halves share the scrolled width, which can be wider than the pane.
    const zoom = preferences().zoom ?? 1;
    const width = Math.max(this.diffWidth, this.scrollWidth || 0);
    const left = x + this.listX.offset().x / zoom < width / 2;
    const row = left ? (pair.left ?? pair.right) : (pair.right ?? pair.left);
    if (!row) return null;
    return { index: row.index, side: this.sideFor(row, left ? "old" : "new") };
  }

  onItemClick(key: string, cx: Context) {
    this.handle.focus();
    this.area = "diff";
    if (this.dragMoved) {
      this.dragMoved = false;
      return;
    }
    if (key.startsWith("c:")) {
      const c = this.comments.find((x) => `c:${x.id}` === key);
      if (c) this.editComment(c, cx);
      return;
    }
    const built = this.items(this.metrics());
    const item = built.items.find((it) => it.key === key);
    const hit = item && this.rowOfItem(item, this.press?.x ?? 0);
    if (!hit) return;
    if (hit.side) this.side = hit.side;
    const extend = this.press?.shift ?? false;
    if (extend) {
      if (this.anchor < 0) this.anchor = this.cursor;
    } else {
      this.anchor = -1;
      this.selecting = false;
    }
    this.cursor = hit.index;
    cx.notify();
  }

  // Dragging over lines selects them; the click that ends the drag is then ignored.
  onDrag(e: MouseMoveEvent, cx: Context) {
    if (e.pressed_button !== "left" || !this.press || this.press.y === undefined) return;
    const zoom = preferences().zoom ?? 1;
    const built = this.items(this.metrics());
    const y = (e.local_position?.y ?? 0) / zoom + this.list.offset().y;
    const item = built.items[this.itemAt(y, built)];
    if (!item || item.comment) return;
    const hit = this.rowOfItem(item, this.press.x);
    if (!hit || hit.index === this.cursor) return;
    if (!this.dragMoved) {
      const start = built.items[this.itemAt(this.press.y + this.press.offset, built)];
      const from = start && !start.comment ? this.rowOfItem(start, this.press.x) : null;
      this.anchor = from ? from.index : this.cursor;
      if (from?.side) this.side = from.side;
    }
    this.dragMoved = true;
    this.cursor = hit.index;
    cx.notify();
  }

  // --- rendering ------------------------------------------------------------------------

  render(cx: Context) {
    if (!checking()) {
      this.claimPane(cx);
      this.takeOpen(cx);
    }
    if (!checking() && !this.loading && JSON.stringify(this.where()) !== this.whereKey) this.load(cx);
    if (this.rows.length && this.pendingJump && this.pendingJump.file === this.open) {
      const row = rowOfComment(this.rows, this.pendingJump);
      this.pendingJump = null;
      if (row >= 0) {
        this.cursor = row;
        this.anchor = -1;
        this.reveal();
      }
    }
    if (this.rows.length && this.pendingLine !== null && this.pendingLine !== undefined) this.applyPendingLine();
    const t = reviewTheme();
    const pos = this.nav.position,
      narrow = this.size.width > 0 && this.size.width < 640;
    const vertical = pos === "top" || pos === "bottom" || narrow;
    const nav = this.tab === "pr" || this.nav.hidden ? null : this.renderNav(t, vertical);
    const content = v_flex()
      .flex_1()
      .min_w(0)
      .min_h(0)
      .when(!vertical, (el) => el.h_full())
      .child(this.tab === "pr" ? this.renderPr(t) : this.renderContent(t));
    const first = pos === "right" || pos === "bottom" ? content : nav,
      second = first === nav ? content : nav;
    return v_flex()
      .id("review")
      .relative()
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(TEXT.body)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_size_change((size, cx) => {
        const zoom = preferences().zoom ?? 1;
        this.size = { width: size.width / zoom, height: size.height / zoom };
        cx.notify();
      })
      .child(this.renderHeader(t))
      .child(
        (vertical ? v_flex() : h_flex())
          .flex_1()
          .min_h(0)
          .w_full()
          .when(Boolean(first), (el) => el.child(first ?? div()))
          .when(Boolean(second), (el) => el.child(second ?? div())),
      )
      .child(this.renderFooter(t))
      .when(Boolean(this.picker), (el) => el.child(this.renderPicker(t)))
      .when(this.overlay === "help", (el) => el.child(this.renderHelp(t)))
      .when(this.overlay === "settings", (el) => el.child(this.renderSettings(t)));
  }

  segment(t: Theme, id: string, label: string, active: boolean, onClick: Action, tip: string | null = null) {
    const el = div()
      .id(id)
      .px(10)
      .h(26)
      .flex()
      .flex_none()
      .items_center()
      .rounded(RADIUS.control)
      .cursor_pointer()
      .when(active, (e) => e.bg(t.selected).text_color(t.foreground))
      .when(!active, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => {
        this.handle.focus();
        onClick(cx);
      })
      .child(label);
    return tip ? el.tooltip(tip) : el;
  }

  // Segments sit in a recessed track; only the chosen one is lit.
  group(t: Theme, children: El[]) {
    return h_flex()
      .flex_none()
      .gap(2)
      .p(2)
      .rounded(RADIUS.control + 2)
      .bg(t.background)
      .children(children);
  }

  /** A trigger for a menu: its current value and a chevron. */
  dropdown(t: Theme, id: string, label: string, tip: string, open: boolean) {
    return h_flex()
      .id(id)
      .h(26)
      .px(8)
      .gap(5)
      .flex_none()
      .items_center()
      .rounded(RADIUS.control)
      .cursor_pointer()
      .text_color(t.foreground)
      .when(open, (e) => e.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .tooltip(tip)
      .child(label)
      .child(svg(`${ASSET}/chevron-down.svg`).size(11).text_color(t.dim));
  }

  /** A menu under its trigger; `this.openMenu` names the one that is open. */
  menu(t: Theme, id: string, trigger: El, items: El[]) {
    return Popover.new(id)
      .open(this.openMenu === id)
      .anchor("top_left")
      .on_open_change((open, cx) => {
        this.openMenu = open ? id : null;
        if (!open) this.handle.focus();
        cx.notify();
      })
      .trigger(trigger)
      .content(
        v_flex()
          .w(232)
          .p(4)
          .gap(1)
          .mt(4)
          .rounded(RADIUS.card)
          .border_1()
          .border_color(t.border)
          .bg(t.popover)
          .shadow_lg()
          .text_size(TEXT.ui)
          .text_color(t.foreground)
          .children(items),
      );
  }

  menuItem(t: Theme, id: string, label: string, checked: boolean, key: string, onClick: Action) {
    return h_flex()
      .id(id)
      .h(HEIGHT.row)
      .px(8)
      .gap(8)
      .items_center()
      .rounded(RADIUS.control)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        this.openMenu = null;
        this.handle.focus();
        onClick(cx);
        cx.notify();
      })
      .child(
        div()
          .w(12)
          .flex_none()
          .when(checked, (e) => e.child(svg(`${ASSET}/check.svg`).size(12).text_color(t.foreground))),
      )
      .child(div().flex_1().min_w(0).truncate().child(label))
      .child(div().flex_none().text_size(TEXT.meta).text_color(t.dim).child(key));
  }

  renderHeader(t: Theme) {
    const name = this.repo?.root.split("/").filter(Boolean).pop() ?? "";
    const add = this.files.reduce((n, f) => n + f.add, 0),
      del = this.files.reduce((n, f) => n + f.del, 0);
    const diffTab = this.tab !== "pr",
      changes = this.tab === "changes";
    const scope = SCOPES.find((s) => s.id === this.scope) ?? SCOPES[0];
    const pickable = this.scope === "branch" || this.scope === "commits";
    const views = [
      this.menuItem(t, "view-wrap", "Wrap long lines", this.wrap, "w", (cx) => this.command("wrap", cx)),
      ...(isMarkdown(this.open)
        ? [this.menuItem(t, "view-rendered", "Rendered Markdown", this.rendered, "m", (cx) => this.command("rendered", cx))]
        : []),
      ...(changes ? [this.menuItem(t, "view-full", "Whole file", this.full, "x", (cx) => this.command("full", cx))] : []),
      this.menuItem(t, "view-nav", "File list", !this.nav.hidden, "z", (cx) => this.command("nav-hide", cx)),
    ];
    return h_flex()
      .flex_none()
      .h(HEIGHT.toolbar)
      .px(10)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome)
      .text_size(TEXT.ui)
      .child(
        this.group(
          t,
          TABS.map((x) =>
            this.segment(t, `tab-${x.id}`, x.label, this.tab === x.id, (cx) => this.setTab(x.id, cx), `${x.label} (${x.key})`),
          ),
        ),
      )
      .when(Boolean(name), (el) =>
        el.child(
          h_flex()
            .id("worktree")
            .min_w(0)
            .flex_shrink(1)
            .gap(6)
            .px(6)
            .h(26)
            .items_center()
            .rounded(RADIUS.control)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .tooltip("Switch worktree (W)")
            .on_click((_e, cx) => this.pickWorktree(cx))
            .child(div().flex_shrink_0().text_color(t.foreground).child(name))
            .child(div().min_w(0).text_color(t.dim).truncate().child(this.branch))
            .when(Boolean(this.override), (e) =>
              e.child(
                div()
                  .flex_none()
                  .text_size(TEXT.meta)
                  .px(4)
                  .rounded(RADIUS.badge)
                  .border_1()
                  .border_color(t.border)
                  .text_color(t.muted)
                  .child("pinned"),
              ),
            ),
        ),
      )
      .when(changes, (el) =>
        el
          .child(
            this.menu(
              t,
              "scope-menu",
              this.dropdown(t, "scope-trigger", scope?.label ?? this.scope, "What to compare (u b t g)", this.openMenu === "scope-menu"),
              SCOPES.map((s) => this.menuItem(t, `scope-${s.id}`, s.label, this.scope === s.id, s.key, (cx) => this.setScope(s.id, cx))),
            ),
          )
          .when(Boolean(this.baseLabel), (e) =>
            e.child(
              h_flex()
                .id("base")
                .flex_none()
                .h(26)
                .px(6)
                .gap(4)
                .items_center()
                .rounded(RADIUS.control)
                .text_color(t.muted)
                .when(pickable, (b) => b.cursor_pointer().hover((s) => s.bg(t.hover)))
                .on_click((_e, cx) =>
                  this.scope === "branch" ? this.pickBase(cx) : this.scope === "commits" ? this.pickCommits(cx) : null,
                )
                .tooltip(this.scope === "branch" ? "Pick the base (B)" : this.scope === "commits" ? "Pick commits (G)" : this.baseLabel)
                .child(`vs ${this.baseLabel}`)
                .when(pickable, (b) => b.child(svg(`${ASSET}/chevron-down.svg`).size(11).text_color(t.dim))),
            ),
          ),
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .when(changes && Boolean(this.message), (e) =>
            e
              .truncate()
              .text_size(TEXT.meta)
              .text_color(t.dim)
              .child(this.message ?? ""),
          ),
      )
      .when(diffTab, (el) =>
        el
          .when(add > 0 || del > 0, (e) =>
            e.child(
              h_flex()
                .flex_none()
                .gap(6)
                .text_size(TEXT.meta)
                .child(div().text_color(t.ansi2).child(`+${add}`))
                .child(div().text_color(t.ansi1).child(`−${del}`)),
            ),
          )
          .when(changes, (e) =>
            e.child(
              this.group(t, [
                this.segment(t, "view-unified", "Unified", !this.split, (cx) => this.split && this.toggleSplit(cx), "Unified (|)"),
                this.segment(t, "view-split", "Split", this.split, (cx) => !this.split && this.toggleSplit(cx), "Split (|)"),
              ]),
            ),
          )
          .child(
            this.menu(
              t,
              "view-menu",
              this.dropdown(t, "view-trigger", "View", "Wrapping, whole file, file list", this.openMenu === "view-menu"),
              views,
            ),
          ),
      )
      .child(this.segment(t, "refresh", this.loading ? "Loading…" : "Refresh", false, (cx) => this.load(cx, true), "Refresh (r)"))
      .child(
        this.segment(
          t,
          "help",
          "?",
          this.overlay === "help",
          (cx) => {
            this.overlay = this.overlay === "help" ? null : "help";
            cx.notify();
          },
          "All keys (?)",
        ),
      );
  }

  renderNav(t: Theme, vertical: boolean) {
    const rows = this.navRows();
    const counts = new Map<string, number>();
    for (const c of this.comments) counts.set(c.file, (counts.get(c.file) ?? 0) + 1);
    const focused = this.area === "files";
    const empty = this.error || this.message || (this.loading ? "Loading…" : this.tab === "files" ? "No files" : "No changes");
    const box = vertical
      ? div()
          .w_full()
          .flex_none()
          .h(Math.min(220, Math.max(80, rows.length * NAV_ROW + 34)))
      : div().w(this.nav.width).flex_none().h_full();
    const edge: Record<string, "border_r" | "border_l" | "border_b" | "border_t"> = {
      left: "border_r",
      right: "border_l",
      top: "border_b",
      bottom: "border_t",
    } as const;
    const border = edge[vertical && this.nav.position !== "top" && this.nav.position !== "bottom" ? "top" : this.nav.position];
    const title = this.tab === "files" ? plural(this.all?.length ?? 0, "file") : plural(this.files.length, "changed file");
    const dark = settings()?.dark !== false;
    const list = v_virtual_list(
      "review-nav",
      rows.length,
      NAV_ROW,
      (i) => rows[i]?.key ?? String(i),
      (range) =>
        rows.slice(range.start, range.end).map((r, k) => {
          const i = range.start + k,
            n = r.path ? (counts.get(r.path) ?? 0) : 0;
          const selected = r.path && r.path === this.open,
            cursor = focused && i === this.navCursor;
          return h_flex()
            .w_full()
            .h(NAV_ROW)
            .flex_none()
            .pl(8 + r.depth * 12)
            .pr(8)
            .gap(6)
            .items_center()
            .text_size(TEXT.body)
            .when(Boolean(selected), (e) => e.bg(t.selected))
            .when(cursor, (e) => e.border_1().border_color(t.accent))
            .child(
              r.dir
                ? svg(`${ASSET}/chevron-${r.open ? "down" : "right"}.svg`)
                    .size(11)
                    .flex_none()
                    .text_color(t.dim)
                : div().w(11).flex_none(),
            )
            .child(
              image(iconFor(r.name.split("/").pop() ?? r.name, { dir: Boolean(r.dir), open: !!r.open, dark }))
                .size(15)
                .flex_none(),
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_color(r.dir ? t.muted : this.tab === "files" && !r.changed ? t.muted : t.foreground)
                .child(r.name),
            )
            .when(n > 0, (e) =>
              e.child(div().px(5).rounded(RADIUS.card).bg(t.accent).text_color(t.accent_foreground).text_size(TEXT.meta).child(String(n))),
            )
            .when(Boolean(r.change), (e) =>
              e.child(
                div()
                  .flex_none()
                  .text_size(TEXT.meta)
                  .font_medium()
                  .text_color(changeColor(t, r.change?.status ?? ""))
                  .child(r.change?.status ?? ""),
              ),
            )
            .when(r.add > 0 && (!r.dir || !r.open), (e) => e.child(div().text_size(TEXT.meta).text_color(t.ansi2).child(`+${r.add}`)))
            .when(r.del > 0 && (!r.dir || !r.open), (e) => e.child(div().text_size(TEXT.meta).text_color(t.ansi1).child(`−${r.del}`)));
        }),
    )
      .track_scroll(this.navList)
      .on_item_click((key, cx) => {
        this.handle.focus();
        this.navCursor = rows.findIndex((r) => r.key === key);
        if (key.startsWith("d:")) {
          this.area = "files";
          this.toggleDir(key.slice(2), cx);
        } else this.pickFile(key.slice(2), cx);
      })
      .size_full();
    return box[border ?? "border_r"](1)
      .border_color(focused ? t.accent : t.border)
      .bg(t.chrome)
      .flex()
      .flex_col()
      .child(h_flex().h(HEIGHT.row).flex_none().px(10).items_center().text_size(TEXT.meta).text_color(t.dim).child(title))
      .child(
        div()
          .flex_1()
          .min_h(0)
          .relative()
          .child(
            rows.length
              ? list
              : div()
                  .p(10)
                  .text_size(TEXT.ui)
                  .text_color(this.error ? t.ansi1 : t.dim)
                  .child(empty),
          )
          .child(Scrollbar.vertical("review-nav").viewport_from_layout().absolute().inset_0()),
      );
  }

  renderContent(t: Theme) {
    const stale = this.placed().filter((p) => p.i < 0).length;
    const markdown = this.markdown !== null && this.wantsMarkdown();
    return v_flex()
      .size_full()
      .min_h(0)
      .when(Boolean(this.open) && !this.showComments, (el) =>
        el.child(
          h_flex()
            .h(HEIGHT.row)
            .flex_none()
            .px(12)
            .gap(8)
            .items_center()
            .border_b(1)
            .border_color(t.border)
            .text_size(TEXT.meta)
            .text_color(t.muted)
            .child(
              image(iconFor(this.open?.split("/").pop() ?? "", { dark: settings()?.dark !== false }))
                .size(14)
                .flex_none(),
            )
            .child(
              div()
                .min_w(0)
                .truncate()
                .child(this.open ?? ""),
            )
            .when(stale > 0, (e) =>
              e.child(
                div()
                  .id("stale")
                  .px(6)
                  .rounded(RADIUS.badge)
                  .border_1()
                  .border_color(t.border)
                  .text_color(t.muted)
                  .cursor_pointer()
                  .hover((s) => s.text_color(t.foreground))
                  .on_click((_e, cx) => {
                    this.showComments = true;
                    cx.notify();
                  })
                  .child(`${plural(stale, "comment")} not in this view`),
              ),
            )
            .child(div().flex_1())
            .child(
              div()
                .id("open-editor")
                .px(6)
                .rounded(RADIUS.badge)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .tooltip("Open in your editor (e)")
                .on_click((_e, cx) => this.openEditor(cx))
                .child("Edit"),
            ),
        ),
      )
      .when(Boolean(this.find), (el) =>
        el.child(
          this.renderBar(
            t,
            "find",
            this.findInput,
            this.find?.matches.length
              ? `${this.find.at + 1}/${this.find.matches.length}`
              : this.findInput.value()
                ? "no matches"
                : "Enter next · Shift+Enter previous",
          ),
        ),
      )
      .when(this.goto, (el) => el.child(this.renderBar(t, "goto", this.gotoInput, "Enter to jump")))
      .child(this.showComments ? this.renderCommentList(t) : markdown ? this.renderMarkdown(t) : this.renderDiff(t))
      .when(Boolean(this.composing), (el) => el.child(this.renderComposer(t)));
  }

  renderBar(t: Theme, id: string, input: InputState, hint: string) {
    return h_flex()
      .flex_none()
      .h(HEIGHT.toolbar)
      .px(10)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(
        div()
          .text_size(TEXT.meta)
          .text_color(t.muted)
          .child(id === "find" ? "Find" : "Go to line"),
      )
      .child(
        div()
          .id(`${id}-box`)
          .flex_1()
          .h(26)
          .px(8)
          .flex()
          .items_center()
          .rounded(RADIUS.control)
          .border_1()
          .border_color(this.typing === id ? t.accent : t.border)
          .bg(t.background)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(input).w_full().text_size(TEXT.ui)),
      )
      .child(div().text_size(TEXT.meta).text_color(t.dim).child(hint))
      .child(
        div()
          .id(`${id}-close`)
          .px(6)
          .rounded(RADIUS.badge)
          .cursor_pointer()
          .text_color(t.dim)
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            if (id === "find") this.find = null;
            else this.goto = false;
            this.handle.focus();
            cx.notify();
          })
          .child("Close"),
      );
  }

  renderMarkdown(_t: Theme) {
    return v_flex()
      .id("review-md")
      .flex_1()
      .min_h(0)
      .overflow_y_scrollbar()
      .px(18)
      .py(14)
      .child(
        TextView.markdown(`review-md-${this.open}`, this.markdown ?? "")
          .raw_html(false)
          .selectable(true)
          .text_size(TEXT.body),
      );
  }

  renderDiff(t: Theme) {
    const m = this.metrics();
    const built = this.items(m);
    const [lo, hi] = this.selectedRange();
    const marked = new Set<string>();
    for (const c of this.fileComments()) for (let n = c.start; n <= c.end; n++) marked.add(`${c.side}:${n}`);
    const found = new Set(this.find?.matches ?? []);
    const ctx = { t, m, lo, hi, marked, found, lang: languageOf(this.open), cols: built.cols, mode: built.mode };
    const font = preferences().font_family ?? "JetBrains Mono";
    const scrollX = !this.wrap;
    const text = this.longest * m.char;
    const minWidth = !scrollX
      ? 0
      : built.mode === "split"
        ? 2 * (text + m.gutter + 3 + 24)
        : Math.max(300, text + (built.mode === "content" ? m.gutter + 8 : m.gutter * 2 + 16) + 3 + 40);
    // A virtual list fills its parent's width whatever its rows hold, so long lines need the
    // list itself made wide, inside a scroller with a bar that always shows. The scroller
    // owns both axes: one that owns only x turns the vertical wheel into sideways scrolling.
    const width = scrollX && minWidth > this.diffWidth ? minWidth : 0;
    this.scrollWidth = width;
    const list = v_virtual_list(
      "review-diff",
      built.items.length,
      built.heights,
      (i) => built.items[i]?.key ?? String(i),
      (range) =>
        built.items
          .slice(range.start, range.end)
          .map((it) => (width ? div().w(width).flex_none().child(this.renderItem(it, ctx)) : this.renderItem(it, ctx))),
    )
      .track_scroll(this.list)
      .on_item_click((key, cx) => this.onItemClick(key, cx))
      .h_full()
      .when(Boolean(width), (e) => e.w(width).flex_none())
      .when(!width, (e) => e.w_full());
    const placeholder =
      this.error && this.tab !== "pr" && (this.files.length || this.all)
        ? this.error
        : !this.open
          ? this.tab === "files"
            ? "Pick a file, or press / to search"
            : this.files.length
              ? "Select a file"
              : null
          : this.fileNote;
    return div()
      .id("review-diff-area")
      .flex_1()
      .min_h(0)
      .relative()
      .font_family(font)
      .text_size(m.size)
      .on_size_change((size, cx) => {
        this.diffWidth = size.width / (preferences().zoom ?? 1);
        cx.notify();
      })
      .on_mouse_down("left", (e, _cx) => {
        const zoom = preferences().zoom ?? 1;
        this.press = {
          x: (e.local_position?.x ?? 0) / zoom,
          y: (e.local_position?.y ?? 0) / zoom,
          offset: this.list.offset().y,
          shift: e.modifiers.shift,
        };
        this.dragMoved = false;
      })
      .on_mouse_move((e, cx) => this.onDrag(e, cx))
      .child(
        width
          ? div().id("review-diff-x").absolute().inset_0().overflow_scroll().track_scroll(this.listX).child(list)
          : div().absolute().inset_0().child(list),
      )
      .child(Scrollbar.vertical("review-diff").viewport_from_layout().absolute().inset_0())
      .when(Boolean(width), (e) =>
        e.child(
          Scrollbar.horizontal("review-diff-x")
            .mode("always")
            .scroll_size(width, this.list.viewport_size().height || 0)
            .absolute()
            .inset_0(),
        ),
      )
      .when(Boolean(placeholder), (e) =>
        e.child(
          div()
            .absolute()
            .top(10)
            .left(14)
            .text_size(TEXT.ui)
            .text_color(this.error ? t.ansi1 : t.dim)
            .font_family(preferences().ui_font_family ?? "Geist")
            .child(placeholder ?? ""),
        ),
      );
  }

  renderItem(item: Item, ctx: Paint) {
    const { t, m } = ctx;
    if (item.comment) return this.renderComment(item.comment, item.stale, t);
    if (item.row !== undefined) return this.renderRow(item.row, ctx);
    const pair = this.pairs[item.pair];
    if (!pair) return div();
    if (pair.hunk) return this.hunkRow(pair.hunk, t, m);
    const li = pair.left?.index ?? -1,
      ri = pair.right?.index ?? -1;
    return h_flex()
      .w_full()
      .flex_none()
      .items_start()
      .child(this.half(pair.left, li, "old", ctx).border_r(1).border_color(t.border))
      .child(this.half(pair.right, ri, "new", ctx));
  }

  hunkRow(row: Row, t: Theme, m: Metrics) {
    return div()
      .w_full()
      .h(m.row)
      .flex_none()
      .px(12)
      .flex()
      .items_center()
      .truncate()
      .bg(t.raised)
      .text_color(t.dim)
      .when(row.index === this.cursor, (e) => e.text_color(t.foreground))
      .child(row.text);
  }

  tint(kind: string, t: Theme): Color | null {
    return kind === "+" ? `${t.ansi2}1f` : kind === "-" ? `${t.ansi1}1f` : null;
  }

  // The text of a row as highlighted spans, cut into wrapped lines.
  textLines(row: Row, { t, m, lang, cols }: Paint) {
    const spans = lang ? tokenize(row.text, lang) : [{ text: row.text, kind: null }];
    const colors = { keyword: t.ansi5, string: t.ansi3, comment: t.dim, number: t.ansi6, type: t.ansi4, call: t.ansi12 ?? t.ansi4 };
    const points = cols === Infinity ? [0] : wrapPoints(row.text, cols);
    return points.map((start, i) => {
      const end = points[i + 1] ?? row.text.length;
      const parts = points.length === 1 ? spans : sliceSpans(spans, start, end);
      return h_flex()
        .h(m.row)
        .flex_none()
        .whitespace_nowrap()
        .children(parts.map((s) => (s.kind ? div().text_color(colors[s.kind]).child(s.text) : div().child(s.text))));
    });
  }

  renderRow(i: number, ctx: Paint) {
    const { t, m, lo, hi, marked, found, mode } = ctx;
    const row = this.rows[i];
    if (!row) return div();
    if (row.kind === "@") return this.hunkRow(row, t, m);
    if (row.kind === "") return div().w_full().h(m.row).flex_none().px(12).flex().items_center().text_color(t.dim).child(row.text);
    const selected = i >= lo && i <= hi && (this.anchor >= 0 || i === this.cursor);
    const commented = (marked.has(`new:${row.new}`) && row.kind !== "-") || (marked.has(`old:${row.old}`) && row.kind !== "+");
    const bg: Color | null = selected ? t.selection : found.has(i) ? `${t.ansi3}38` : this.tint(row.kind, t);
    const num = (n: number | undefined) =>
      div()
        .w(m.gutter)
        .h(m.row)
        .flex_none()
        .pr(6)
        .flex()
        .items_center()
        .justify_end()
        .text_color(t.dim)
        .child(n === undefined ? "" : String(n));
    return h_flex()
      .w_full()
      .flex_none()
      .items_start()
      .when(Boolean(bg), (e) => e.bg(bg ?? t.background))
      .child(
        div()
          .w(3)
          .self_stretch()
          .flex_none()
          .when(commented, (e) => e.bg(t.accent))
          .when(i === this.cursor && !commented, (e) => e.bg(t.foreground)),
      )
      .when(mode !== "content", (e) => e.child(num(row.old)))
      .child(num(row.new))
      .when(mode !== "content", (e) =>
        e.child(
          div()
            .w(16)
            .h(m.row)
            .flex_none()
            .flex()
            .items_center()
            .text_color(row.kind === "+" ? t.ansi2 : row.kind === "-" ? t.ansi1 : t.dim)
            .child(row.kind.trim()),
        ),
      )
      .when(mode === "content", (e) => e.child(div().w(8).flex_none()))
      .child(v_flex().flex_1().min_w(0).children(this.textLines(row, ctx)));
  }

  half(row: Row | null | undefined, i: number, side: Side, ctx: Paint) {
    const { t, m, lo, hi, marked, found } = ctx;
    const el = h_flex().flex_1().min_w(0).self_stretch().items_start();
    if (!row) return el.bg(`${t.raised}80`);
    const selected = i >= lo && i <= hi && (this.anchor >= 0 || i === this.cursor) && this.side === side;
    const n = side === "old" ? row.old : row.new;
    const commented = marked.has(`${side}:${n}`);
    const bg: Color | null = selected ? t.selection : found.has(i) ? `${t.ansi3}38` : this.tint(row.kind, t);
    return el
      .when(Boolean(bg), (e) => e.bg(bg ?? t.background))
      .child(
        div()
          .w(3)
          .self_stretch()
          .flex_none()
          .when(commented, (e) => e.bg(t.accent))
          .when(i === this.cursor && this.side === side && !commented, (e) => e.bg(t.foreground)),
      )
      .child(
        div()
          .w(m.gutter)
          .h(m.row)
          .flex_none()
          .pr(6)
          .flex()
          .items_center()
          .justify_end()
          .text_color(t.dim)
          .child(String(n ?? "")),
      )
      .child(v_flex().flex_1().min_w(0).overflow_hidden().children(this.textLines(row, ctx)));
  }

  renderComment(c: Comment, stale: boolean, t: Theme) {
    return div()
      .w_full()
      .h(this.commentHeight(c))
      .flex_none()
      .py(4)
      .pl(24)
      .child(
        v_flex()
          .w(this.commentWidth())
          .h_full()
          .overflow_hidden()
          .px(12)
          .py(6)
          .gap(2)
          .rounded(RADIUS.card)
          .border_1()
          .border_color(stale ? t.border : t.accent)
          .bg(t.surface)
          .font_family(preferences().ui_font_family ?? "Geist")
          .text_size(TEXT.body)
          .cursor_pointer()
          .child(
            div()
              .text_size(TEXT.meta)
              .text_color(t.dim)
              .child(`${location(c)}${stale ? " · code changed since" : ""} · click or e to edit, d to delete`),
          )
          .child(div().whitespace_normal().text_color(t.foreground).child(c.text)),
      );
  }

  renderComposer(t: Theme) {
    const draft = this.composing;
    if (!draft) return div();
    return v_flex()
      .flex_none()
      .p(10)
      .gap(8)
      .border_t(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .text_size(TEXT.ui)
          .child(
            div()
              .text_color(t.muted)
              .child(draft.id !== null ? "Edit comment" : "New comment"),
          )
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(location(draft.anchor))),
      )
      .child(
        div()
          .id("review-composer")
          .w_full()
          .px(10)
          .py(6)
          .rounded(RADIUS.control)
          .border_1()
          .border_color(this.typing === "composer" ? t.accent : t.border)
          .bg(t.background)
          .cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Textarea.new(this.composer).w_full().text_size(TEXT.body).text_color(t.foreground)),
      )
      .child(
        h_flex()
          .gap(8)
          .justify_end()
          .when(draft.id !== null, (el) =>
            el.child(this.button(t, "composer-delete", "Delete", false, (cx) => draft.id !== null && this.deleteComment(draft.id, cx))),
          )
          .child(this.button(t, "composer-cancel", "Cancel", false, (cx) => this.cancelComment(cx)))
          .child(this.button(t, "composer-save", "Save", true, (cx) => this.saveComment(cx))),
      );
  }

  renderCommentList(t: Theme) {
    const sorted = [...this.comments].sort(byPlace);
    const staleIds = new Set(
      this.placed()
        .filter((p) => p.stale)
        .map((p) => p.c.id),
    );
    return div()
      .flex_1()
      .min_h(0)
      .relative()
      .child(
        v_flex()
          .id("review-comments")
          .absolute()
          .inset_0()
          .overflow_y_scroll()
          .p(12)
          .gap(8)
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .text_size(TEXT.ui)
              .text_color(t.muted)
              .child(
                div()
                  .flex_1()
                  .child(`${plural(sorted.length, "comment")} · they go in one message, by file and line`),
              )
              .child(this.button(t, "list-settings", "Review prefix…", false, () => this.openSettings())),
          )
          .when(!sorted.length, (el) =>
            el.child(div().text_color(t.dim).text_size(TEXT.ui).child("No comments yet. Select lines in the diff and press c.")),
          )
          .children(
            sorted.map((c) =>
              v_flex()
                .id(`comment-${c.id}`)
                .flex_none()
                .p(10)
                .gap(4)
                .rounded(RADIUS.card)
                .border_1()
                .border_color(t.border)
                .bg(t.surface)
                .cursor_pointer()
                .hover((s) => s.border_color(t.accent))
                .on_click((_e, cx) => this.goToComment(c, cx))
                .child(
                  h_flex()
                    .gap(8)
                    .text_size(TEXT.meta)
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .truncate()
                        .text_color(t.muted)
                        .child(location(c) + (staleIds.has(c.id) ? " · code changed since" : "")),
                    )
                    .child(
                      div()
                        .id(`comment-del-${c.id}`)
                        .px(6)
                        .rounded(RADIUS.badge)
                        .text_color(t.dim)
                        .hover((s) => s.bg(t.hover).text_color(t.ansi1))
                        .on_click((_e, cx) => {
                          cx.stop_propagation();
                          this.deleteComment(c.id, cx);
                        })
                        .child("Delete"),
                    ),
                )
                .child(
                  div()
                    .font_family(preferences().font_family ?? "JetBrains Mono")
                    .text_size(TEXT.meta)
                    .text_color(t.dim)
                    .whitespace_normal()
                    .child(c.lines.split("\n").slice(0, 4).join("\n") + (c.lines.split("\n").length > 4 ? "\n…" : "")),
                )
                .child(div().text_size(TEXT.body).whitespace_normal().child(c.text)),
            ),
          ),
      )
      .child(Scrollbar.vertical("review-comments").absolute().inset_0());
  }

  // --- PR tab -----------------------------------------------------------------------------

  renderPr(t: Theme) {
    const state = this.pr;
    const message = (text: string, color: Color = t.dim) => div().p(16).text_size(TEXT.body).text_color(color).child(text);
    if (!this.repo) return message(this.error ?? "No repository");
    if (!state || state.loading) return message("Loading the pull request…");
    if (state.error) return message(state.error, t.ansi1);
    if (state.none) return message(state.reason ?? `No pull request for ${this.branch}.`);
    const pr = state.pr;
    if (!pr) return message("No pull request");
    const pill = (text: string, color: Color) =>
      div().px(8).py(1).rounded(RADIUS.card).text_size(TEXT.meta).bg(`${color}30`).text_color(color).child(text);
    const stateColor = { open: t.ansi2, merged: t.ansi5, closed: t.ansi1 }[pr.state];
    const sync = pr.sync
      ? pr.sync.ahead && pr.sync.behind
        ? `${pr.sync.ahead} unpushed, ${pr.sync.behind} behind`
        : pr.sync.ahead
          ? `${pr.sync.ahead} unpushed`
          : pr.sync.behind
            ? `${pr.sync.behind} behind the PR`
            : "in sync"
      : "PR head not fetched";
    const dot: Record<string, Color> = { success: t.ansi2, failure: t.ansi1, running: t.muted, pending: t.dim, skipped: t.dim };
    const checks = [...pr.checks].sort(
      (a, b) =>
        ["failure", "running", "pending", "success", "skipped"].indexOf(a.status) -
        ["failure", "running", "pending", "success", "skipped"].indexOf(b.status),
    );
    return div()
      .flex_1()
      .min_h(0)
      .relative()
      .child(
        v_flex()
          .id("review-pr")
          .absolute()
          .inset_0()
          .overflow_y_scroll()
          .p(16)
          .gap(14)
          .child(
            v_flex()
              .gap(8)
              .child(
                h_flex()
                  .gap(8)
                  .items_center()
                  .child(div().text_size(TEXT.title).font_semibold().min_w(0).child(`#${pr.number} ${pr.title}`))
                  .child(div().flex_1())
                  .child(this.button(t, "pr-open", "Open in browser", false, (cx) => cx.open_url(pr.url)))
                  .child(this.button(t, "pr-refresh", "Refresh", false, (cx) => this.load(cx, true))),
              )
              .child(
                h_flex()
                  .gap(8)
                  .items_center()
                  .flex_wrap()
                  .text_size(TEXT.ui)
                  .text_color(t.muted)
                  .child(pill(pr.draft ? "draft" : pr.state, pr.draft ? t.dim : (stateColor ?? t.dim)))
                  .child(div().child(`${pr.author} · ${pr.head}${pr.fork ? " (fork)" : ""} → ${pr.base}`))
                  .when(pr.merge !== "clean", (e) => e.child(pill(pr.merge, t.ansi1)))
                  .when(Boolean(pr.decision), (e) => e.child(pill((pr.decision ?? "").toLowerCase().replace(/_/g, " "), t.muted)))
                  .child(div().text_color(t.dim).child(sync)),
              ),
          )
          .when(checks.length > 0, (el) =>
            el.child(
              v_flex()
                .gap(4)
                .child(
                  div()
                    .text_size(TEXT.ui)
                    .font_semibold()
                    .child(`Checks · ${checksSummary(checks)}`),
                )
                .child(
                  h_flex()
                    .flex_wrap()
                    .gap(6)
                    .children(
                      checks.map((c, i) =>
                        h_flex()
                          .id(`check-${i}`)
                          .gap(5)
                          .px(8)
                          .py(2)
                          .rounded(RADIUS.control)
                          .border_1()
                          .border_color(t.border)
                          .text_size(TEXT.meta)
                          .child(
                            div()
                              .w(7)
                              .h(7)
                              .rounded(RADIUS.badge)
                              .bg(dot[c.status] ?? t.dim),
                          )
                          .child(c.name),
                      ),
                    ),
                ),
            ),
          )
          .child(
            v_flex()
              .gap(6)
              .p(12)
              .rounded(RADIUS.card)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .child(div().text_size(TEXT.meta).text_color(t.dim).child("Description"))
              .child(
                pr.body.trim()
                  ? TextView.markdown(`pr-body-${pr.number}`, pr.body).raw_html(false).selectable(true).text_size(TEXT.body)
                  : div().text_size(TEXT.body).text_color(t.dim).child("No description."),
              ),
          )
          .child(div().text_size(TEXT.ui).font_semibold().child(plural(pr.cards.length, "comment")))
          .children(pr.cards.map((c, i) => this.renderPrCard(c, i, t))),
      )
      .child(Scrollbar.vertical("review-pr").absolute().inset_0());
  }

  renderPrCard(c: Pr["cards"][number], i: number, t: Theme) {
    const tag = (text: string, color: Color) =>
      div().px(6).rounded(RADIUS.badge).text_size(TEXT.meta).bg(`${color}30`).text_color(color).child(text);
    return v_flex()
      .id(`pr-card-${i}`)
      .flex_none()
      .gap(6)
      .p(12)
      .rounded(RADIUS.card)
      .border_1()
      .border_color(t.border)
      .bg(t.surface)
      .when(c.resolved || c.outdated, (e) => e.opacity(0.7))
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .text_size(TEXT.meta)
          .child(div().font_semibold().child(c.author))
          .child(
            div()
              .id(`pr-anchor-${i}`)
              .min_w(0)
              .truncate()
              .text_color(c.path ? t.accent : t.muted)
              .when(Boolean(c.path), (e) =>
                e
                  .cursor_pointer()
                  .hover((s) => s.underline())
                  .tooltip("Open this file")
                  .on_click((_e, cx) => c.path && this.openPath(c.path, c.line ?? null, cx)),
              )
              .child(c.anchor),
          )
          .when(c.resolved, (e) => e.child(tag("resolved", t.ansi2)))
          .when(c.outdated, (e) => e.child(tag("outdated", t.muted)))
          .child(div().flex_1())
          .child(div().text_color(t.dim).child(ago(c.at))),
      )
      .when(Boolean(c.snippet), (e) =>
        e.child(
          div()
            .px(8)
            .py(4)
            .rounded(RADIUS.control)
            .bg(t.background)
            .font_family(preferences().font_family ?? "JetBrains Mono")
            .text_size(TEXT.meta)
            .text_color(t.dim)
            .whitespace_normal()
            .child((c.snippet ?? "").split("\n").slice(-4).join("\n")),
        ),
      )
      .child(c.body.trim() ? TextView.markdown(`pr-card-body-${i}`, c.body).raw_html(false).selectable(true).text_size(TEXT.body) : div())
      .children(
        c.replies.map((r, j) =>
          v_flex()
            .gap(2)
            .pl(12)
            .border_l(2)
            .border_color(t.border)
            .child(
              h_flex()
                .gap(8)
                .text_size(TEXT.meta)
                .child(div().font_semibold().child(r.author))
                .child(div().text_color(t.dim).child(ago(r.at))),
            )
            .child(TextView.markdown(`pr-reply-${i}-${j}`, r.body).raw_html(false).selectable(true).text_size(TEXT.body)),
        ),
      );
  }

  // --- overlays ---------------------------------------------------------------------------

  dialog(t: Theme, id: string, width: number, body: El, onClose: Action) {
    return div()
      .id(`${id}-backdrop`)
      .absolute()
      .inset_0()
      .bg(`${t.canvas}99`)
      .flex()
      .flex_col()
      .items_center()
      .pt(56)
      .on_mouse_down("left", (_e, cx) => onClose(cx))
      .child(
        v_flex()
          .id(id)
          .w(Math.min(width, Math.max(280, this.size.width - 40)))
          .max_h(Math.max(240, this.size.height - 80))
          .rounded(RADIUS.card)
          .border_1()
          .border_color(t.border)
          .bg(t.popover)
          .shadow_lg()
          .overflow_hidden()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(body),
      );
  }

  renderPicker(t: Theme) {
    const p = this.picker;
    if (!p) return div();
    const rows = p.shown.map((it, i) =>
      h_flex()
        .id(`pick-${p.kind}-${i}`)
        .flex_none()
        .min_h(30)
        .px(10)
        .py(4)
        .gap(8)
        .items_center()
        .rounded(RADIUS.control)
        .cursor_pointer()
        .when(i === p.selected, (e) => e.bg(t.selected))
        .hover((s) => s.bg(t.hover))
        .on_click((e, cx) => {
          p.selected = i;
          this.pickSelected(e.modifiers.shift, cx);
        })
        .when(Boolean(it.status), (e) =>
          e.child(
            div()
              .w(8)
              .h(8)
              .rounded(RADIUS.badge)
              .bg(t.status(it.status ?? "unknown")),
          ),
        )
        .when(it.mark || it.current, (e) => e.child(div().w(6).h(6).rounded(RADIUS.badge).bg(t.accent)))
        .when(Boolean(it.path), (e) =>
          e.child(
            image(iconFor(it.path?.split("/").pop() ?? "", { dark: settings()?.dark !== false }))
              .size(15)
              .flex_none(),
          ),
        )
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .child(
              div()
                .truncate()
                .text_size(TEXT.body)
                .when(Boolean(it.code), (e) => e.font_family(preferences().font_family ?? "JetBrains Mono").text_size(TEXT.ui))
                .child(it.label),
            )
            .when(Boolean(it.detail), (e) =>
              e.child(
                div()
                  .truncate()
                  .text_size(TEXT.meta)
                  .text_color(t.dim)
                  .child(it.detail ?? ""),
              ),
            ),
        ),
    );
    const status = p.error
      ? p.error
      : p.loading
        ? "Loading…"
        : !p.shown.length
          ? p.kind === "search"
            ? this.pickerInput.value()
              ? "No matches"
              : "Type a file name or some code"
            : "Nothing here"
          : null;
    return this.dialog(
      t,
      "review-picker",
      620,
      v_flex()
        .min_h(0)
        .child(
          h_flex()
            .h(44)
            .flex_none()
            .px(12)
            .gap(10)
            .items_center()
            .border_b(1)
            .border_color(t.border)
            .child(div().text_size(TEXT.ui).font_semibold().flex_none().child(p.title))
            .child(
              div()
                .flex_1()
                .h(HEIGHT.row)
                .px(8)
                .flex()
                .items_center()
                .rounded(RADIUS.control)
                .border_1()
                .border_color(t.accent)
                .bg(t.background)
                .child(Input.new(this.pickerInput).w_full().text_size(TEXT.body)),
            ),
        )
        .when(Boolean(p.hint), (e) =>
          e.child(
            div()
              .px(14)
              .pt(6)
              .text_size(TEXT.meta)
              .text_color(t.dim)
              .child(p.hint ?? ""),
          ),
        )
        .child(
          v_flex()
            .id("review-picker-list")
            .flex_1()
            .min_h(0)
            .max_h(420)
            .overflow_y_scroll()
            .p(6)
            .gap(1)
            .when(Boolean(status), (e) =>
              e.child(
                div()
                  .p(8)
                  .text_size(TEXT.ui)
                  .text_color(p.error ? t.ansi1 : t.dim)
                  .child(status ?? ""),
              ),
            )
            .children(rows),
        ),
      (cx) => this.closePicker(cx),
    );
  }

  renderHelp(t: Theme) {
    const mono = preferences().font_family ?? "JetBrains Mono";
    const section = ([name, keys]: Section) =>
      v_flex()
        .gap(3)
        .child(div().text_size(TEXT.meta).text_color(t.muted).font_semibold().child(name))
        .children(
          keys.map(([k, what]) =>
            h_flex()
              .gap(10)
              .items_start()
              .text_size(TEXT.ui)
              .child(div().w(110).flex_none().font_family(mono).text_size(TEXT.meta).text_color(t.accent).child(k))
              .child(div().flex_1().min_w(0).text_color(t.foreground).child(what)),
          ),
        );
    const [first, ...rest] = HELP;
    return this.dialog(
      t,
      "review-help",
      900,
      v_flex()
        .id("review-help-list")
        .max_h(Math.max(200, this.size.height - 82))
        .overflow_y_scroll()
        .p(16)
        .gap(12)
        .child(
          h_flex()
            .items_center()
            .child(div().flex_1().text_size(TEXT.title).font_semibold().child("Keys"))
            .child(div().text_size(TEXT.meta).text_color(t.dim).child("Esc closes · bind any as review.<command> in keys.json")),
        )
        .child(
          h_flex()
            .items_start()
            .gap(24)
            .child(v_flex().flex_1().min_w(0).child(section(first)))
            .child(v_flex().flex_1().min_w(0).gap(12).children(rest.map(section))),
        ),
      (cx) => this.closeOverlay(cx),
    );
  }

  renderSettings(t: Theme) {
    const field = (label: string, hint: string, input: Parameters<El["child"]>[0]) =>
      v_flex()
        .gap(4)
        .child(div().text_size(TEXT.ui).font_semibold().child(label))
        .child(div().text_size(TEXT.meta).text_color(t.dim).child(hint))
        .child(
          div()
            .w_full()
            .px(8)
            .py(5)
            .rounded(RADIUS.control)
            .border_1()
            .border_color(t.border)
            .bg(t.background)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .child(input),
        );
    return this.dialog(
      t,
      "review-settings",
      560,
      v_flex()
        .p(16)
        .gap(14)
        .child(div().text_size(TEXT.title).font_semibold().child("Review settings"))
        .child(
          field(
            "Review prefix",
            "Goes above your comments on every send and copy.",
            Textarea.new(this.prefixInput).w_full().text_size(TEXT.ui),
          ),
        )
        .child(
          field(
            "Editor",
            "e opens the file at your line. {file} and {line} are filled in; no shell.",
            Input.new(this.editorInput).w_full().text_size(TEXT.ui),
          ),
        )
        .child(
          h_flex()
            .justify_end()
            .child(this.button(t, "settings-done", "Done", true, (cx) => this.closeOverlay(cx))),
        ),
      (cx) => this.closeOverlay(cx),
    );
  }

  button(t: Theme, id: string, label: string, primary: boolean, onClick: Action, enabled = true) {
    return div()
      .id(id)
      .h(HEIGHT.row)
      .px(12)
      .flex()
      .flex_none()
      .items_center()
      .rounded(RADIUS.control)
      .text_size(TEXT.ui)
      .when(primary && enabled, (e) => e.bg(t.solid).text_color(t.solid_foreground))
      .when(!primary || !enabled, (e) =>
        e
          .border_1()
          .border_color(t.border)
          .text_color(enabled ? t.foreground : t.dim),
      )
      .when(enabled, (e) =>
        e
          .cursor_pointer()
          .hover((s) => s.opacity(0.85))
          .on_click((_e, cx) => onClick(cx)),
      )
      .child(label);
  }

  hint() {
    if (this.error && !this.repo) return this.error;
    if (this.tab === "pr") return "o open in browser · r refresh · 1 2 back to the diff";
    if (this.area === "files") return "j/k move · ←/→ fold · Enter open · Tab to the diff";
    if (this.selecting || this.anchor >= 0) return "j/k extend · c comment · Esc cancel";
    if (this.comments.length) return `s send ${plural(this.comments.length, "comment")} · S pick the agent · y copy · l list`;
    return "Click or drag lines (or j/k, v) · c comment · / search · ? keys";
  }

  renderFooter(t: Theme) {
    const count = this.comments.length,
      list = this.candidates();
    const target = list.find((a) => a.address === this.target) ?? (list.length === 1 ? list[0] : null);
    const sendLabel = this.sending ? "Sending…" : target ? `Send to ${agentLabel(target)}` : "Send…";
    return h_flex()
      .flex_none()
      .h(44)
      .px(12)
      .gap(8)
      .items_center()
      .border_t(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(
        div()
          .id("toggle-comments")
          .h(HEIGHT.row)
          .px(10)
          .flex()
          .flex_none()
          .items_center()
          .rounded(RADIUS.control)
          .text_size(TEXT.ui)
          .cursor_pointer()
          .when(this.showComments, (e) => e.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            this.showComments = !this.showComments;
            if (this.tab === "pr") this.tab = "changes";
            this.load(cx);
            cx.notify();
          })
          .tooltip("List comments (l)")
          .child(plural(count, "comment")),
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(TEXT.meta)
          .text_color(this.note?.error ? t.ansi1 : this.note ? t.muted : t.dim)
          .child(this.note?.text ?? this.hint()),
      )
      .child(this.button(t, "copy", "Copy", false, (cx) => this.copy(cx), count > 0))
      .when(list.length > 1 || agents().length > 1, (el) =>
        el.child(this.button(t, "pick-target", "Choose agent", false, (cx) => this.pickAgent(cx))),
      )
      .child(this.button(t, "send", sendLabel, true, (cx) => this.send(cx), count > 0 && !this.sending));
  }
}
