import { KEYS, HELP, type Section } from "./commands.ts";
import { options, store, state, comment, reviewSource, saveReviewSource, savedTarget, type ReviewTarget, type Source } from "./state.ts";
import { palette } from "../../../../shared/repository.ts";
import { PANE_FOLDERS, paneFolder } from "../../../../shared/pane.ts";
import { DialogFocus } from "../../../../shared/editor-focus.ts";
import { DeliveryScope, prepareMessage } from "../../../../shared/message-delivery.ts";
import { pathLabel } from "../../../../shared/paths.ts";
import { markdownSections } from "../../../../shared/text-parts.ts";
import type { Context, KeyEvent, MouseMoveEvent, Color } from "gpui-kit";
import type { AgentInfo } from "herdr";
import type { Anchor, Side, DiffRow } from "./diff.ts";
import { isRecord, field, text } from "../../../../shared/decode.ts";
import {
  isShellOrEditor,
  justCompleted,
  waitForCompletedTurn,
  machineOf,
  readScreen,
  sendText,
  messageRecipient,
  TurnCompletedBeforeSend,
} from "../../../../shared/terminal-io.ts";
import { agentPid, terminalLauncher, windowsAgent } from "../../../../shared/terminal-owner.ts";
import { terminalEditor } from "../../../../shared/terminal-editor.ts";
import { grokWindowsText } from "../../../../shared/grok-editor.ts";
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
  exec,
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
  terminals,
  watchFolder,
  window,
  writeTextFile,
} from "herdr";
import { displayColumns } from "../../../../shared/text-columns.ts";
import {
  anchorFor,
  COLUMN_INDEX_THRESHOLD,
  diffRows,
  indexColumns,
  foldStatuses,
  formatReview,
  byPlace,
  changeStarts,
  commentRange,
  lineOf,
  location,
  rowOfComment,
  splitRows,
  visibleColumns,
  within,
  worktreeChange,
  wrapPoints,
} from "./diff.ts";
import { languageOf, sliceSpans, tokenize } from "./highlight.ts";
import { checksSummary, commitRange, templateArgv } from "./parse.ts";
import { fuzzyScore, matchingPaths, parentsOf, NavigatorTree } from "./tree.ts";
import { ago, commentExcerpt, contentRows } from "./content.ts";
import { Repo } from "./git.ts";
import { iconFor } from "./icons.ts";
import { HEIGHT, RADIUS, SCROLLBAR_HEIGHT, TEXT, changeColor, virtualHeight } from "../../../../shared/look.ts";

function destination(agent: AgentInfo, available = terminals()) {
  const term: unknown = available.find((t) => t.address === agent.address);
  if (!isRecord(term)) return null;
  const pid = field(term.foreground, "pid") ?? term.pid;
  const argv = field(term.foreground, "argv");
  const name = text(field(term.foreground, "name")) || (Array.isArray(argv) ? text(argv[0]) : "");
  const editor = text(field(term.report, "app"), agent.app ?? "").replace(/^claude-code$/, "claude");
  const launcher = term.foreground
    ? terminalLauncher(field(term.report, "app"), field(term.foreground, "pid"), name, argv)
    : terminalLauncher(editor, pid);
  if (
    typeof pid !== "number" ||
    !pid ||
    (launcher?.unreported && editor !== launcher.app) ||
    (term.state && term.state !== "live") ||
    ((!launcher || launcher.kind === "tty") && (agent.program?.shell || field(term.program, "shell") || isShellOrEditor(name)))
  )
    return null;
  const status = field(term.report, "state") ?? agent.status;
  return {
    process: JSON.stringify([pid, name, term.created_ms, term.identity, agent.app, agent.pane, editor, launcher?.kind]),
    recipient: (owner?: number) => messageRecipient({ ...term, status: term.report }, owner, launcher?.kind === "cmd"),
    launcher,
    turn: term.turn,
    columns: typeof term.cols === "number" ? term.cols : undefined,
    state: status,
    blocked: status === "blocked" || (agent.status === "blocked" && status !== "error"),
    windowsGrok: editor === "grok" && (launcher?.kind === "cmd" || windowsAgent("grok", name, Array.isArray(argv) ? text(argv[0]) : "")),
    editor,
  };
}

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
type Draft = { anchor: Anchor; id: number | null };
type SavedDraft = Draft & { text: string; range: { start: number; end: number } };
function sameComment(a: Comment, b: Comment) {
  return (
    a.id === b.id &&
    a.file === b.file &&
    a.side === b.side &&
    a.start === b.start &&
    a.end === b.end &&
    a.lines === b.lines &&
    a.text === b.text
  );
}
type Row = DiffRow & { index: number };
const isCodeLine = (row: Row) => row.kind === " " || row.kind === "+" || row.kind === "-";
export type Nav = { position: string; hidden: boolean; width: number };
type Watch = { root: string; seen?: boolean; pending?: ReturnType<typeof watchFolder> };
type Log = Awaited<ReturnType<Repo["log"]>>;
type Pr = NonNullable<Awaited<ReturnType<Repo["pullRequest"]>>["pr"]>;
type PickItem = {
  key: string;
  label: string;
  recipient?: ReviewTarget | null;
  detail?: string;
  current?: boolean;
  mark?: boolean;
  status?: string;
  line?: number;
  path?: string;
  code?: boolean;
};
type PickOptions = { shift: boolean; query: string };
type Spec = { kind: string; title: string; hint?: string; load?: (repo: Repo, cx: Context) => Promise<PickItem[]> } & (
  | { free: true; pick: (item: PickItem | null, opts: PickOptions, cx: Context) => Promise<void> }
  | { free?: false; pick: (item: PickItem, opts: PickOptions, cx: Context) => void }
);
type Picker = Spec & {
  items: PickItem[];
  shown: PickItem[];
  selected: number;
  loading: boolean;
  pendingQuery?: string;
  error?: string;
};
type Metrics = ReturnType<Review["metrics"]>;

type Built = { key: string; mode: string; cols: number; items: Item[]; heights: number[]; uniform: boolean };
type WrapBlock = { points: number[]; end: number };
type Item = { key: string } & (
  | { row: number; pair?: never; comment?: never; block?: WrapBlock }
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
  ["changes", "Changes", "1"],
  ["files", "All files", "2"],
  ["pr", "PR", "3"],
] as const;
const SCOPES = [
  ["uncommitted", "Uncommitted", "u"],
  ["branch", "Branch", "b"],
  ["turn", "Last turn", "t"],
  ["commits", "Commits", "g"],
] as const;
const POLL_MS = 10000;
const BUSY_POLL_MS = 2000;
const WRAP_BLOCK_LINES = 8;
const NAV_ROW = HEIGHT.row;
let keysBound = false;

// A request for one review pane to show a file ({ id, pane, root, on, path }), e.g. from changes-plus.
const OPEN_KEY = "review.open";
const AGENT_CHANGED = "The agent changed. Select it again.";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const agentLabel = (a: AgentInfo) => a.pane_name || a.program?.name || a.title || a.address;
const markdownView = (id: string, body: string) => TextView.markdown(id, body).raw_html(false).selectable(true).text_size(TEXT.body);
const isMarkdown = (path: string | null) => /\.(md|markdown|mdx)$/i.test(path ?? "");

export default class Review extends View {
  static claimed = new Set<string>();
  static dialogs: Review[] = [];
  static deliveries = new Set<string>();
  dialogFocus = new DialogFocus();
  shownTab: string | null = null;
  space: string | null = null;
  source: Source | null | undefined;
  originPane: string | null = null;
  handle!: ReturnType<Context["focus_handle"]>;
  list!: VirtualListScrollHandle;
  listX!: ScrollHandle;
  prList!: ScrollHandle;
  mdList!: ScrollHandle;
  commentsList!: ScrollHandle;
  scrollPoint = 0;
  prThread: string | null = null;
  pickerList!: ScrollHandle;
  navList!: VirtualListScrollHandle;
  composer!: TextareaState;
  findInput!: InputState;
  gotoInput!: InputState;
  pickerInput!: InputState;
  prefixInput!: TextareaState;
  editorInput!: InputState;
  typing: string | null = null;
  resumeField: string | null = null;
  watch: Watch | null = null;
  nextId = 1;
  again = false;
  loading = false;
  againForce = false;
  whereKey = "";
  numberChars = 3;
  longest = 0;
  pendingJump: number | (Anchor & { id: number | null }) | null = null;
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
  inventory: { tree: string | null; paths?: string[]; task?: Promise<string[]> } = { tree: null };
  dirs = { changes: new NavigatorTree(), files: new NavigatorTree() };
  open: string | null = null;
  rows: Row[] = [];
  rowLayout: Built | null = null;
  pairs: ReturnType<typeof splitRows<Row>> = [];
  pairOf: number[] = [];
  markdown: string[] | null = null;
  cursor = -1;
  cursorOffset = 0;
  commentId: number | null = null;
  anchor = -1;
  selecting = false;
  side: Side = "new";
  area = "diff";
  navCursor = 0;
  comments: Comment[] = [];
  composing: Draft | null = null;
  drafts = new Map<string, SavedDraft>();
  showComments = false;
  find: { matches: number[]; at: number } | null = null;
  goto = false;
  picker: Picker | null = null;
  overlay: string | null = null;
  openMenu: string | null = null;
  target: ReviewTarget | null = null;
  sending: string | null = null;
  private delivery = new DeliveryScope();
  pane: string | null = null;
  pendingOpen: string | null = options().file ?? null;
  openHandled: unknown = null;
  pr: { pr?: Pr; error?: string; none?: boolean; reason?: string } | null = null;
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
  restingAt = 0;
  turnState: string | null = null;
  resting: { root: string; tree: string } | null = null;
  init(_props: unknown, cx: Context) {
    if (options().overlay) {
      const f = focused();
      this.shownTab = f?.tab ?? null;
      this.space = f?.space ?? null;
      this.originPane = f?.pane ?? null;
    }
    this.handle = cx.focus_handle();
    this.list = VirtualListScrollHandle.new();
    this.listX = ScrollHandle.new();
    this.prList = ScrollHandle.new();
    this.mdList = ScrollHandle.new();
    this.commentsList = ScrollHandle.new();
    this.pickerList = ScrollHandle.new();
    this.navList = VirtualListScrollHandle.new();

    this.composer = this.text(TextareaState.new({ placeholder: "Comment… (Ctrl+Enter to save, Esc to cancel)", rows: 3 }), "composer");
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
    if (options().overlay) {
      this.dialogFocus.openDialog();
      Review.dialogs.push(this);
    }
    if (!keysBound) {
      cx.bind_keys([
        { keystroke: "tab", action: "review-switch", context: "ReviewNav" },
        { keystroke: "escape", action: "review-dismiss", context: "ReviewDismiss" },
        ...["ctrl-enter", "cmd-enter"].map((keystroke) => ({ keystroke, action: "review-save", context: "ReviewComment > Input" })),
      ]);
      keysBound = true;
    }
    cx.timer.every(1000, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) this.handleCommand(await nextCommand(), cx);
    });
    this.load(cx);
  }

  // Herdr broadcasts named commands to every displayed copy. A focus request belongs to one copy.
  handleCommand(name: string, cx: Context) {
    const dialog = Review.dialogs.at(-1);
    if (dialog && dialog !== this) return;
    if (name === "focus") this.handle.focus();
    else {
      if (!dialog) {
        const f = focused();
        const visible = panes().filter((p) => p.mod === "review" && p.tab === f?.tab);
        const target = visible.length === 1 ? visible[0] : visible.find((p) => p.pane === f?.pane);
        if (!target || target.pane !== this.pane) return;
      }
      this.command(name, cx);
    }
    cx.notify();
  }

  // Every text field reports focus, so keys typed into one never reach the review's own keys.
  text<T extends InputState | TextareaState>(state: T, name: string) {
    state.on("focus", (_e, cx) => {
      this.resumeField = null;
      this.typing = name;
      cx.notify();
    });
    state.on("blur", (_e, cx) => {
      if (this.typing === name) {
        this.resumeField = this.pane && focused()?.pane !== this.pane ? name : null;
        this.typing = null;
      }
      cx.notify();
    });
    return state;
  }

  resumeFocus(remounted: boolean) {
    if (!this.pane || this.pane !== focused()?.pane || this.typing || Review.dialogs.length) return;
    const field = this.resumeField;
    if (!remounted && !field) return;
    this.resumeField = null;
    if (this.picker) this.pickerInput.focus();
    else if (this.overlay === "settings" && field === "editor") this.editorInput.focus();
    else if (this.overlay === "settings" && field === "prefix") this.prefixInput.focus();
    else if (field === "composer" && this.composing) this.composer.focus();
    else if (field === "find" && this.find) this.findInput.focus();
    else if (field === "goto" && this.goto) this.gotoInput.focus();
    else if (!this.handle.is_focused()) this.handle.focus();
  }

  async close() {
    const stopped = this.delivery.close();
    this.watch?.pending?.cancel();
    this.watch = null;
    this.endDelivery();
    const i = Review.dialogs.indexOf(this);
    if (i >= 0) Review.dialogs.splice(i, 1);
    const restore = this.dialogFocus.close();
    if (restore) run(restore);
    if (this.pane) {
      Review.claimed.delete(this.pane);
      this.publishFolder(null);
    }
    await stopped;
  }

  // On reload all copies initialize under the same tab. Only the displayed ones get layout bounds.
  claimPane(cx: Context, laidOut = false) {
    if (this.pane || options().overlay) return;
    const mine = panes().filter((p) => p.mod === "review" && !Review.claimed.has(p.pane));
    const f = focused();
    if (laidOut && f && mine.some((p) => p.tab === f.tab)) this.shownTab = f.tab;
    const candidates = this.shownTab ? mine.filter((p) => p.tab === this.shownTab) : mine;
    const own =
      candidates.length === 1 ? candidates[0] : this.handle.is_focused() || this.typing ? candidates.find((p) => p.pane === f?.pane) : null;
    if (!own) return;
    this.pane = own.pane;
    Review.claimed.add(own.pane);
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
    saveReviewSource(this.pane, this.source, live);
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
    if (!home.tab && !p.overlay) return null;
    const space = spaces().find((s) => s.id === home.space);
    if (!space) return null;
    const on = space.machine ?? null;
    if (this.originPane) {
      const origin = paneFolder(shared(PANE_FOLDERS), this.originPane);
      if (origin?.cwd) return origin;
    }
    const inSpace = new Set(space.tabs.map((t) => t.id));
    const terminals = panes().filter((x) => x.terminal && inSpace.has(x.tab));
    const pick = (tab: string | null) => {
      const list = terminals.filter((x) => x.tab === tab);
      return list.find((x) => x.pane === this.originPane || x.focused) ?? list.find((x) => x.status) ?? list[0];
    };
    const beside = pick(home.tab);
    if (beside) {
      this.source = null;
      return { cwd: beside.cwd || null, on };
    }
    if (!this.pane && !p.overlay) return null;
    if (this.source?.space !== space.id) this.source = this.pane ? reviewSource(this.pane, space.id) : null;
    if (this.source) {
      const live = terminals.find((x) => x.terminal === this.source?.terminal);
      if (live?.cwd) this.source.cwd = live.cwd;
      return { cwd: this.source.cwd, on };
    }
    // A focused tab.new is inserted after its origin. The new mod pane receives no origin id.
    const position = space.tabs.findIndex((t) => t.id === home.tab);
    const before = space.tabs.slice(0, Math.max(0, position));
    const previous = before.findLast((tab) => !tab.settled && terminals.some((x) => x.tab === tab.id));
    const pane = previous ? pick(previous.id) : (terminals.find((x) => x.status) ?? terminals[0]);
    if (pane?.terminal) this.source = { space: space.id, terminal: pane.terminal, cwd: pane.cwd };
    return { cwd: pane ? pane.cwd : space.folder || null, on };
  }

  home() {
    if (options().overlay) return { tab: this.shownTab, space: this.space };
    const own = this.pane ? panes().find((p) => p.pane === this.pane) : null;
    const tab = own?.tab ?? this.shownTab;
    const space = tab ? spaces().find((s) => s.tabs.some((t) => t.id === tab)) : spaces().find((s) => s.active);
    return { tab, space: space?.id ?? null };
  }

  savedComments(key = this.storeKey("comments")) {
    const v = state()[key];
    return Array.isArray(v) ? v.filter(comment) : [];
  }
  storeKey(kind: string) {
    if (!this.repo) throw new Error("Missing repository");
    return `review.${kind}:${this.repo.on ?? ""}:${this.repo.root}`;
  }

  setRepo(repo: Repo | null, cx: Context) {
    this.watch?.pending?.cancel();
    this.watch = null;
    this.syncDraft(null);
    this.picker = null;
    this.pendingJump = null;
    this.note = null;
    this.repo = repo;
    this.branch = "";
    this.files = [];
    this.inventory = { tree: null };
    this.open = null;
    this.setRows([]);
    this.markdown = null;
    this.dirs = { changes: new NavigatorTree(), files: new NavigatorTree() };
    this.loaded = {};
    this.pr = null;
    this.commitPick = null;
    this.composing = null;
    this.turnState = null;
    this.resting = null;
    this.restingAt = 0;
    this.find = null;
    this.comments = repo ? this.savedComments() : [];
    this.target = repo ? savedTarget(this.storeKey("target")) : null;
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
    const displayed =
      window()?.visible !== false && (options().overlay ? Review.dialogs.at(-1) === this : this.home().tab === focused()?.tab);
    this.trackTurn(cx, displayed);
    if (!displayed || this.loading) return;
    const now = Date.now();
    if (JSON.stringify(this.where()) !== this.whereKey || (this.dirtyAt && now - this.dirtyAt > 250) || now >= this.pollAt) this.load(cx);
  }

  async allFiles(repo: Repo, cx: Context) {
    const index = this.inventory;
    if (!index.paths) {
      try {
        index.task ??= repo.listFiles(index.tree, () => cx.sleep(1));
        index.paths = await index.task;
      } finally {
        delete index.task;
      }
    }
    return index.paths;
  }

  load(cx: Context, force = false) {
    const loc = this.where();
    if (!loc) return;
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
        const commits = this.scope === "commits" && this.tab !== "files";
        const resting = this.turnState === "resting";
        const [tree, branch] = await Promise.all([commits ? null : repo.snapshot(), repo.branch()]);
        if (this.branch !== branch) {
          this.branch = branch;
          this.pr = null;
          cx.notify();
        }
        if (tree && resting && this.turnState === "resting" && repo === this.repo) this.resting = { root: repo.root, tree };
        const range = await this.rangeFor(repo, tree);
        if (repo !== this.repo) return;
        const same = this.loaded.tree === range?.tree && this.loaded.base === range?.base;
        const pause = () => cx.sleep(1);
        if (!same || force) {
          const files = range ? await repo.files(range.base, range.tree, pause) : [];
          if (repo !== this.repo) return;
          await this.dirs.changes.load(files, pause);
          this.files = files;
        }
        if (repo !== this.repo) return;
        if (force || this.inventory.tree !== tree) {
          this.inventory = { tree };
        }
        if ((!same || force || this.loaded.worktree !== tree) && this.picker?.kind === "search") this.filterPicker(cx);
        if (this.tab === "files") {
          const paths = await this.allFiles(repo, cx);
          await this.dirs.files.index(paths, this.files, pause);
        }
        if (this.tab === "pr" && (!this.pr || force || this.loaded.file?.tab !== "pr")) await this.loadPr(repo);
        this.keepOpen();
        if (this.area !== "files" && (this.loaded.file?.open !== this.open || this.loaded.file?.tab !== this.tab)) this.revealFile();
        this.syncDraft();
        const file = { open: this.open, tab: this.tab, full: this.full, md: this.wantsMarkdown() };
        if (force || !same || this.loaded.worktree !== tree || JSON.stringify(this.loaded.file) !== JSON.stringify(file)) {
          await this.loadFile(repo, range, cx);
        }
        this.loaded = { tree: range?.tree, base: range?.base, worktree: tree, file };
      } catch (e) {
        this.error = String(e instanceof Error ? e.message : e);
      } finally {
        this.loading = false;
        if (this.again) this.load(cx, this.againForce);
        else if (this.pendingOpen) this.flushOpen(cx);
        else if (!this.error) this.applyPendingJump(cx);
        cx.notify();
      }
    });
  }

  // The open file stays if the tab lists it, else the first file there.
  keepOpen() {
    if (this.tab === "pr") return;
    if (this.open && (this.tab === "files" ? this.inventory.paths?.includes(this.open) : this.files.some((f) => f.path === this.open)))
      return;
    this.pendingJump = null;
    this.open = this.tab === "files" ? null : (this.navRows().find((r) => r.path)?.path ?? this.files[0]?.path ?? null);
  }

  wantsMarkdown() {
    return this.rendered && isMarkdown(this.open) && this.tab !== "pr";
  }

  get preview() {
    return this.markdown !== null && this.wantsMarkdown();
  }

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
    if (this.wantsMarkdown() && !partial) this.markdown = markdownSections(problem ?? (text || "Empty file"));
    this.setRows(rows, this.loaded.file?.open === path && this.loaded.file?.tab === tab);
    this.fileNote = rows.length ? null : all ? (problem ?? "Empty file") : "No text diff";
  }

  setRows(rows: DiffRow[], keepCursor = false) {
    const previous = this.cursor;
    if (keepCursor) {
      const restore = (index: number) => {
        const row = this.rows[index];
        if (!row) return -1;
        const side = this.sideFor(row, this.side);
        const end = lineOf(row, side);
        return end === undefined ? rows.findIndex((r) => r.raw === row.raw) : rowOfComment(rows, { side, end });
      };
      this.cursor = restore(this.cursor);
      this.anchor = restore(this.anchor);
    }
    this.rowLayout = null;
    this.rows = rows.map((r, index) => ({ ...r, index }));
    this.pairs = splitRows(this.rows);
    this.pairOf = [];
    this.pairs.forEach((p, i) => {
      for (const r of [p.left, p.right, p.hunk]) if (r) this.pairOf[r.index] = i;
    });
    this.numberChars = Math.max(3, ...rows.map((r) => String(Math.max(r.old ?? 0, r.new ?? 0)).length));
    this.longest = Math.max(0, ...rows.map((r) => (r.columnOffsets ? r.columnOffsets.length - 1 : displayColumns(r.text))));
    if (!keepCursor || this.cursor < 0) {
      this.cursorOffset = 0;
      this.commentId = null;
      const change = rows.findIndex((r) => r.kind === "+" || r.kind === "-");
      this.cursor = change >= 0 ? change : rows.findIndex((r) => r.kind === " ");
      this.anchor = -1;
      if (rows.length && this.composing?.anchor.file === this.open)
        this.pendingJump ??= { ...this.composing.anchor, id: this.composing.id };
    }
    if (this.cursorOffset) this.cursorOffset = Math.min(this.cursorOffset, Math.max(0, (rows[this.cursor]?.text.length ?? 0) - 1));
    if (this.anchor < 0) this.selecting = false;
    this.side = this.sideFor(this.rows[this.cursor], this.side);
    if (this.find) this.updateFind(null);
    if (keepCursor && this.cursor >= 0 && this.cursor !== previous && this.pendingJump === null) this.reveal();
  }

  async loadPr(repo: Repo) {
    try {
      const result = await repo.pullRequest();
      if (repo !== this.repo) return;
      if (result.pr && this.pr?.pr?.url !== result.pr.url) {
        this.prThread = null;
        this.scrollPoint = 0;
        this.prList.scroll_to_item(0);
      }
      this.pr = result;
      if (this.tab === "pr") this.revealThread();
    } catch (e) {
      if (repo === this.repo) this.pr = { error: String(e instanceof Error ? e.message : e) };
    }
  }

  // --- last turn ----------------------------------------------------------------------

  trackTurn(cx: Context, displayed: boolean) {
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
    if (
      state === "resting" &&
      (previous !== "resting" ||
        (!displayed && members.length && !this.loading && window()?.visible !== false && Date.now() >= this.restingAt))
    )
      this.snapshotResting(repo, cx);
    if (previous !== "resting" || state !== "working") return;
    // Seeing "working" lags the agent's first edit by up to a tick plus a snapshot, so the
    // baseline is the last snapshot taken while every agent rested, when there is one.
    const base = this.resting?.root === repo.root ? this.resting.tree : null;
    this.resting = null;
    if (base) {
      this.recordTurn(repo, base, cx, displayed);
      return;
    }
    cx.spawn(async (cx) => {
      try {
        const tree = await repo.snapshot();
        if (repo === this.repo) this.recordTurn(repo, tree, cx, displayed);
      } catch (e) {
        this.note = { text: `Could not record the turn: ${e instanceof Error ? e.message : e}`, error: true };
        cx.notify();
      }
    });
  }

  recordTurn(repo: Repo, tree: string, cx: Context, displayed: boolean) {
    store.set(this.storeKey("turn"), { tree, at: Date.now() });
    if (this.scope === "turn") {
      if (displayed) this.load(cx, true);
      else this.pollAt = 0;
    }
    cx.notify();
  }

  // A failed snapshot here only leaves the turn to the snapshot taken when work starts.
  snapshotResting(repo: Repo, cx: Context) {
    this.restingAt = Date.now() + POLL_MS;
    cx.spawn(async () => {
      const tree = await repo.snapshot().catch(() => null);
      if (tree && repo === this.repo && this.turnState === "resting") this.resting = { root: repo.root, tree };
    });
  }

  // --- tabs, scopes, files ------------------------------------------------------------

  setTab(tab: string, cx: Context) {
    if (tab === this.tab) return;
    this.pendingJump = null;
    this.tab = tab;
    this.find = null;
    this.area = "diff";
    if (tab === "files" && this.open) this.expandTo(this.open);
    this.reloadFile(cx);
  }

  reloadFile(cx: Context) {
    this.syncDraft();
    this.showComments = false;
    this.goto = false;
    delete this.loaded.file;
    this.markdown = null;
    this.setRows([]);
    this.fileNote = null;
    this.load(cx);
    cx.notify();
  }

  setScope(scope: string, cx: Context, force = false) {
    this.showComments = false;
    if (!force && scope === this.scope && scope !== "commits") return this.setTab("changes", cx);
    this.pendingJump = null;
    this.tab = "changes";
    this.find = null;
    this.goto = false;
    this.setRows([]);
    this.scope = scope;
    store.set("review.scope", scope);
    this.loaded = {};
    this.load(cx, true);
    cx.notify();
  }

  pickFile(path: string, cx: Context, jump: number | Comment | null = null, tab = this.tab) {
    this.pendingJump = jump;
    this.area = "diff";
    this.showComments = false;
    if (this.open === path && this.tab === tab) {
      this.applyPendingJump(cx);
      cx.notify();
      return;
    }
    this.tab = tab;
    this.open = path;
    if (jump !== null) this.showSource();
    this.expandTo(path);
    this.reloadFile(cx);
  }

  // Opens a path from search or a PR comment: in Changes when it changed, else in All files.
  openPath(path: string, jump: number | Comment | null, cx: Context) {
    this.find = null;
    this.pickFile(path, cx, jump, this.files.some((f) => f.path === path) ? "changes" : "files");
  }

  expandTo(path: string) {
    const dirs = this.dirs[this.tab === "files" ? "files" : "changes"];
    for (const d of parentsOf(path)) dirs.set(d, true);
  }

  navRows() {
    return this.tab === "files" ? this.dirs.files.rows(false) : this.dirs.changes.rows(true);
  }

  revealFile() {
    if (this.nav.hidden || this.tab === "pr") return;
    if (this.open) this.expandTo(this.open);
    const index = this.open ? this.navRows().findIndex((r) => r.path === this.open) : 0;
    this.navCursor = Math.max(0, index);
    this.navList.scroll_to_item(this.navCursor);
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
      for (let i = this.navCursor - 1; i >= 0; i--) {
        const parent = rows[i];
        if (parent?.dir && parent.depth < row.depth) {
          this.navCursor = i;
          this.navList.scroll_to_item(i);
          break;
        }
      }
    } else if (row?.path) {
      this.area = "diff";
    } else if ((rows[this.navCursor + 1]?.depth ?? 0) > row.depth) {
      this.navStep(1, cx);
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

  moveTo(index: number, extend: boolean, cx: Context, offset = 0) {
    if (!this.rows.length) return;
    const i = Math.max(0, Math.min(this.rows.length - 1, index));
    if (extend || this.selecting) {
      if (this.anchor < 0) this.anchor = this.cursor;
    } else this.anchor = -1;
    this.cursor = i;
    this.cursorOffset = offset;
    this.commentId = null;
    this.side = this.sideFor(this.rows[i], this.side);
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

  page(fraction: number, files: boolean, direction: number, cx: Context) {
    const viewport = (files ? this.navList : this.list).viewport_size().height || 400;
    let left = viewport * fraction;
    if (files) return this.navStep(direction * Math.max(1, Math.floor(left / NAV_ROW)), cx);
    const built = this.items(this.metrics());
    let i = this.rowIndex(built, this.cursor, this.cursorOffset);
    const y = this.list.offset().y;
    if (i < this.itemAt(y, built) || i > this.itemAt(y + viewport - 1, built)) i = this.itemAt(y + viewport / 2, built);
    let target: Item | undefined;
    while (built.items[i + direction]) {
      left -= built.heights[direction < 0 ? i - 1 : i] ?? Infinity;
      if (left < -0.001 && target) break;
      i += direction;
      if (!built.items[i]?.comment) target = built.items[i];
    }
    if (target?.row !== undefined) this.moveTo(target.row, false, cx, target.block?.points[0]);
    else if (target?.pair !== undefined) this.step(target.pair - (this.pairOf[this.cursor] ?? 0), false, cx);
  }

  jumpHunk(delta: number, cx: Context) {
    const starts = changeStarts(this.rows);
    const next = delta > 0 ? starts.find((i) => i > this.cursor) : starts.findLast((i) => i < this.cursor);
    if (next !== undefined) this.moveTo(next, false, cx);
  }

  applyPendingJump(cx: Context) {
    const jump = this.pendingJump;
    if (jump === null || this.loading) return;
    this.pendingJump = null;
    if (!this.rows.length) return;
    this.showSource();
    const target = typeof jump === "number" ? { side: "new" as const, end: jump, id: null } : jump;
    const range = typeof jump === "number" ? null : commentRange(this.rows, jump);
    let i = range?.i ?? rowOfComment(this.rows, target);
    if ((i < 0 || (range && range.first < 0)) && this.tab === "changes" && !this.full) {
      this.pendingJump = jump;
      this.full = true;
      this.load(cx);
      return;
    }
    if (i < 0) {
      if (typeof jump !== "number") return;
      i = this.rows.findIndex((r) => (lineOf(r, "new") ?? -1) >= jump);
      if (i < 0) i = this.rows.findLastIndex(isCodeLine);
      if (i < 0) return;
    }
    this.selecting = false;
    this.side = target.side;
    this.moveTo(i, false, cx);
    if (range && range.first < i) this.anchor = range.first;
    this.commentId = target.id;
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

  showSource() {
    this.showComments = false;
    if (this.wantsMarkdown()) this.rendered = false;
  }

  openFind(cx: Context) {
    if (this.tab === "pr" || !this.rows.length) return;
    this.showSource();
    this.find = { matches: [], at: -1 };
    this.goto = false;
    this.findInput.focus();
    this.updateFind(cx);
  }

  updateFind(cx: Context | null) {
    if (!this.find) return;
    const q = this.findInput.value().toLowerCase();
    this.find.matches = q ? this.rows.filter((r) => r.kind !== "@" && r.text.toLowerCase().includes(q)).map((r) => r.index) : [];
    this.find.at = Math.max(
      0,
      this.find.matches.findIndex((i) => i >= this.cursor),
    );
    const match = this.find.matches[this.find.at];
    if (cx && match !== undefined) this.moveTo(match, false, cx);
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
    if (value === "0" || value === "$") {
      const index = value === "0" ? this.rows.findIndex(isCodeLine) : this.rows.findLastIndex(isCodeLine);
      if (index >= 0) this.moveTo(index, false, cx);
    } else if (/^\d+$/.test(value)) {
      this.pendingJump = Number(value);
      this.applyPendingJump(cx);
    }
    cx.notify();
  }

  // --- comments -------------------------------------------------------------------------

  fileComments() {
    return this.comments.filter((c) => c.file === this.open);
  }

  // Where each comment of the open file lands, and whether its code still matches.
  placed() {
    return this.fileComments().map((c) => ({ c, ...commentRange(this.rows, c) }));
  }

  commentAt() {
    const row = this.rows[this.cursor];
    const split = this.mode() === "split";
    const matches = this.fileComments().filter((c) => {
      const n = lineOf(row, c.side);
      return (!split || c.side === this.side) && n !== undefined && n >= c.start && n <= c.end;
    });
    return matches.find((c) => c.id === this.commentId) ?? matches[0] ?? null;
  }

  syncDraft(file = this.tab === "pr" ? null : this.open) {
    if (!this.repo || this.composing?.anchor.file === file) return;
    const key = (path: string) => JSON.stringify([this.repo?.on, this.repo?.root, path]);
    if (this.composing) {
      const text = this.composer.value();
      if (text) this.drafts.set(key(this.composing.anchor.file), { ...this.composing, text, range: this.composer.selected_range() });
      this.composing = null;
      this.composer.set_value("");
    }
    if (!file) return;
    const draft = this.drafts.get(key(file));
    if (!draft) return;
    this.drafts.delete(key(file));
    this.composing = { anchor: draft.anchor, id: draft.id };
    this.composer.set_value(draft.text);
    this.composer.set_selected_range(draft.range);
  }

  startComment(cx: Context, existing?: Comment) {
    if (this.tab === "pr") return;
    if (this.composing && this.composer.value()) return this.composer.focus();
    const anchor = existing ?? this.selection();
    if (!anchor) return this.showNote(cx, "Select a line to comment on.", true);
    this.note = null;
    this.composing = { anchor, id: existing?.id ?? null };
    this.composer.set_value(existing?.text ?? "");
    if (existing) {
      this.composer.set_selected_range({ start: existing.text.length, end: existing.text.length });
      this.pendingJump = existing;
      this.applyPendingJump(cx);
    }
    this.composer.focus();
    cx.notify();
  }

  saveComment(cx: Context) {
    const draft = this.composing;
    if (!draft || !this.repo) return;
    const text = this.composer.value().trim();
    if (!text) return this.cancelComment(cx);
    this.comments = this.savedComments();
    if (draft.id !== null) {
      const original = draft.anchor;
      if (!comment(original) || !this.comments.some((c) => sameComment(c, original))) {
        this.composing = { anchor: draft.anchor, id: null };
        return this.showNote(cx, "The original comment changed. Save again to add your edit as a new comment.", true);
      }
      this.comments = this.comments.map((c) => (c.id === draft.id ? { ...c, text } : c));
    } else {
      this.nextId = Math.max(this.nextId, ...this.comments.map((c) => c.id + 1));
      this.comments = [...this.comments, { ...draft.anchor, id: this.nextId++, text }];
    }
    this.persist();
    this.note = null;
    this.anchor = -1;
    this.selecting = false;
    this.cancelComment(cx);
  }

  cancelComment(cx: Context) {
    this.composing = null;
    this.composer.set_value("");
    this.handle.focus();
    cx.notify();
  }

  deleteComment(target: Comment, cx: Context) {
    const saved = this.savedComments();
    this.comments = saved.filter((c) => !sameComment(c, target));
    if (saved.length === this.comments.length) return this.showNote(cx, "The comment changed. Check it before deleting.", true);
    if (this.composing?.id === target.id) this.cancelComment(cx);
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
    if (this.open === c.file && this.tab !== "pr") this.pickFile(c.file, cx, c);
    else this.openPath(c.file, c, cx);
  }

  // --- sending --------------------------------------------------------------------------

  candidates() {
    const home = this.home();
    const cwd = new Map(panes().map((p) => [p.pane, p.cwd]));
    const inRepo = agents().filter((a) => a.space === home.space && within(this.repo?.root, cwd.get(a.pane)));
    const mine = inRepo.filter((a) => a.tab === home.tab);
    return mine.length ? mine : inRepo;
  }

  selectedAgent(list: AgentInfo[]) {
    const target = this.target;
    if (!target) return list.length === 1 ? list[0] : null;
    const agent = list.find((a) => a.address === target.address);
    if (agent && destination(agent)?.process === target.process) return agent;
    return undefined;
  }

  reviewText() {
    return formatReview(this.repo?.root ?? "", this.comments, store.get("review.prefix", "") ?? "");
  }

  showNote(cx: Context, text: string, error = false) {
    this.note = { text, error };
    cx.notify();
  }

  copy(cx: Context) {
    if (!this.comments.length) return this.showNote(cx, "No comments to copy.");
    cx.write_to_clipboard(this.reviewText());
    this.showNote(cx, `Copied ${plural(this.comments.length, "comment")}`);
  }

  send(cx: Context, chosen?: ReviewTarget) {
    if (this.sending || !this.repo) return;
    const key = this.storeKey("comments");
    if (Review.deliveries.has(key)) return;
    this.comments = this.savedComments();
    if (!this.comments.length) return this.showNote(cx, "Select lines and press c to add a comment first.");
    const list = chosen ? agents() : this.candidates();
    const agent = chosen ? list.find((a) => a.address === chosen.address) : this.selectedAgent(list);
    if (!agent) {
      if (chosen) return this.showNote(cx, "That agent is no longer available. Choose an agent again.", true);
      if (list.length || agents().length) return this.pickAgent(cx);
      return this.showNote(cx, "No agent in this space. Press y to copy the review.", true);
    }
    const target = destination(agent);
    const expected = chosen ?? this.target;
    if (!target) return this.showNote(cx, "That terminal is no longer available. Choose an agent again.", true);
    if (expected && target.process !== expected.process) return this.showNote(cx, AGENT_CHANGED, true);
    if (target.blocked) return this.showNote(cx, `${agentLabel(agent)} is waiting at a prompt. Answer it first or press y to copy.`, true);
    this.note = null;
    const sent = this.comments,
      text = this.reviewText();
    const repo = this.repo;
    this.sending = key;
    Review.deliveries.add(key);
    cx.spawn(async (cx) => {
      let prepared;
      try {
        if (this.sending !== key) return;
        const payload = target.windowsGrok ? grokWindowsText(text) : text;
        const owner = target.launcher ? agentPid(exec, target.launcher, machineOf(agent.address)) : undefined;
        const prepare = () =>
          prepareMessage(payload, { scope: this.delivery, logger: console, hc, exec, writeTextFile, pause: (ms) => cx.sleep(ms) });
        prepared = await prepare();
        const snapshot = repo && this.turnState === "resting";
        if (snapshot) {
          const tree = await repo.snapshot().catch(() => null);
          if (tree && repo === this.repo) this.resting = { root: repo.root, tree };
        }
        const inspect = ["pi", "codex", "claude", "opencode", "copilot", "grok"].includes(target.editor);
        let current = target;
        const checkInput = (value: string) => {
          const editor = terminalEditor(value.split("\n"), target.editor, {
            failed: current.state === "error",
            columns: current.columns,
          });
          if (!editor || editor.signIn) throw new Error("Resolve the current terminal prompt first.");
          if (editor.partial) throw new Error("Enlarge the terminal to see the prompt.");
          if (editor.shell) throw new Error("Exit shell mode first.");
          if (editor.value.trim()) throw new Error("Finish or clear the text in the terminal first.");
          return true;
        };
        const child = await owner;
        if (expected && expected.child !== (child ?? null)) {
          if (repo === this.repo && expected === this.target) this.target = { ...expected, process: "" };
          throw new Error(AGENT_CHANGED);
        }
        for (;;) {
          if (target.launcher && (!child || (await agentPid(exec, target.launcher, machineOf(agent.address))) !== child))
            throw new Error("Could not confirm that the same agent still owns the terminal.");
          const screen = inspect ? await readScreen(hc, agent.address) : null;
          const live = (chosen ? agents() : this.candidates()).find((a) => a.address === agent.address);
          const next = live && destination(live);
          if (this.sending !== key || repo !== this.repo || !next || next.process !== target.process || next.blocked)
            throw new Error("The agent or repository changed.");
          const previous = current;
          current = next;
          if (current.turn !== previous.turn) {
            if (inspect && justCompleted(previous, current)) continue;
            throw new Error("The agent turn changed.");
          }
          if (screen) {
            if (!screen.text) throw new Error("Could not read the agent terminal.");
            checkInput(screen.text);
          }
          try {
            const r = await sendText(
              prepared.send,
              ["send", ...(current.state === "idle" ? ["--if", "idle"] : []), "--", agent.address, payload],
              current.recipient(child),
              inspect ? checkInput : undefined,
            );
            if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `hc send exited ${r.code}`);
            break;
          } catch (error) {
            if (!(error instanceof TurnCompletedBeforeSend) || !inspect || target.turn !== current.turn) throw error;
            const latest = await waitForCompletedTurn(
              current,
              () => {
                const next = destination(agent);
                return this.sending === key && this.repo === repo && next?.process === target.process && !next.blocked ? next : null;
              },
              (ms) => cx.sleep(ms),
            );
            if (!latest) throw error;
            current = latest;
            await prepared.dispose();
            prepared = await prepare();
          }
        }
        const remaining = this.savedComments(key).filter((c) => !sent.some((item) => sameComment(c, item)));
        store.set(key, remaining);
        if (this.repo !== repo) return;
        this.target = { address: agent.address, process: target.process, child: child ?? null };
        store.set(this.storeKey("target"), this.target);
        this.comments = remaining;
        this.note = { text: `Sent ${plural(sent.length, "comment")} to ${agentLabel(agent)}` };
      } catch (e) {
        if (this.repo !== repo) return;
        const reason = String(e instanceof Error ? e.message : e)
          .trim()
          .replace(/\.$/u, "");
        this.note = { text: `Send failed: ${reason}. Your comments are kept. Press y to copy them.`, error: true };
      } finally {
        this.endDelivery();
        cx.notify();
        await prepared?.dispose();
      }
    });
    cx.notify();
  }

  endDelivery() {
    if (this.sending) Review.deliveries.delete(this.sending);
    this.sending = null;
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
    this.showNote(cx, `Opened ${this.open}:${line} in the editor`);
  }

  // --- pickers --------------------------------------------------------------------------

  openPicker(spec: Spec, cx: Context) {
    if (!this.repo) return;
    const picker: Picker = { items: [], shown: [], selected: 0, loading: true, ...spec };
    this.picker = picker;
    this.pickerInput.set_value("");
    this.pickerInput.focus();
    const load = spec.load;
    if (!load) return this.filterPicker(cx);
    const repo = this.repo;
    cx.spawn(async (cx) => {
      try {
        const items = await load(repo, cx);
        if (this.picker !== picker || this.repo !== repo) return;
        this.picker.items = items;
        this.picker.loading = false;
        this.filterPicker(cx);
      } catch (e) {
        if (this.picker === picker && this.repo === repo) {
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
    if (p.free) delete p.error;
    if (p.kind === "search") return this.searchNow(q, cx);
    const scored = p.items.map((it) => [fuzzyScore(q, `${it.label} ${it.detail ?? ""}`), it] as const).filter(([s]) => s >= 0);
    if (q) scored.sort((a, b) => a[0] - b[0]);
    p.shown = scored.map(([, it]) => it).slice(0, 300);
    this.selectItem(
      p,
      p.shown.findIndex((it) => it.current),
    );
    cx.notify();
  }

  selectItem(p: Picker, index: number) {
    p.selected = Math.max(0, Math.min(p.shown.length - 1, index));
    this.pickerList.scroll_to_item(p.selected);
  }

  pickSelected(shift: boolean, cx: Context) {
    const p = this.picker;
    if (!p) return;
    const item = p.shown[p.selected];
    const query = this.pickerInput.value().trim();
    if (!item && p.kind === "search" && p.loading && query) {
      p.pendingQuery = query;
      return;
    }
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
          const picker = this.picker;
          if (!this.repo || !picker) return;
          const valid = !ref || (await this.repo.resolve(ref));
          if (this.picker !== picker || this.pickerInput.value().trim() !== query) return;
          if (!valid) {
            picker.error = `Unknown ref: ${ref}`;
            cx.notify();
            return;
          }
          store.set(this.storeKey("base"), ref);
          this.closePicker(cx);
          this.setScope("branch", cx, true);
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
          this.setScope("commits", cx);
        },
      },
      cx,
    );
  }

  pickWorktree(cx: Context) {
    if (!this.repo) {
      if (this.override) {
        this.override = null;
        this.load(cx, true);
      }
      return;
    }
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
            detail: pathLabel(w.path),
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
    if (!this.repo || this.sending || Review.deliveries.has(this.storeKey("comments"))) return;
    this.comments = this.savedComments();
    if (!this.comments.length) return this.showNote(cx, "Select lines and press c to add a comment first.");
    const mine = new Set(this.candidates().map((a) => a.address));
    const list = [...agents()].sort((a, b) => Number(mine.has(b.address)) - Number(mine.has(a.address)));
    if (!list.length) return this.showNote(cx, "No agent is available. Press y to copy the review.", true);
    const available = terminals();
    this.openPicker(
      {
        kind: "agent",
        title: "Send the review to",
        load: async () =>
          Promise.all(
            list.map(async (a) => {
              const dest = destination(a, available);
              const child = dest?.launcher ? await agentPid(exec, dest.launcher, machineOf(a.address)) : null;
              const recipient = dest && child !== undefined ? { address: a.address, process: dest.process, child } : null;
              return {
                key: a.address,
                recipient,
                label: agentLabel(a),
                detail: `${a.space_name} · tab ${a.tab_name} · ${a.status}`,
                current:
                  !!recipient &&
                  a.address === this.target?.address &&
                  recipient.process === this.target.process &&
                  recipient.child === this.target.child,
                status: a.status,
              };
            }),
          ),
        pick: (item, _o, cx) => {
          this.closePicker(cx);
          if (!item.recipient) return this.showNote(cx, "Could not confirm the receiving agent. Choose the agent again.", true);
          this.send(cx, item.recipient);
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
        pick: (item, _o, cx) => {
          this.closePicker(cx);
          if (item.path) this.openPath(item.path, item.line ?? null, cx);
        },
      },
      cx,
    );
  }

  searchNow(q: string, cx: Context) {
    const p = this.picker,
      repo = this.repo;
    if (!p || !repo) return;
    const serial = ++this.searchSerial;
    const current = () => serial === this.searchSerial && this.picker === p && this.repo === repo && this.pickerInput.value().trim() === q;
    if (p.pendingQuery !== q) delete p.pendingQuery;
    p.shown = [];
    delete p.error;
    this.selectItem(p, 0);
    p.loading = Boolean(q);
    cx.notify();
    if (!q) return;
    const grepAt = Date.now() + 300;
    cx.spawn(async (cx) => {
      try {
        if (!current()) return;
        const paths = await this.allFiles(repo, cx);
        if (!current()) return;
        const names = await matchingPaths(
          paths,
          q,
          async () => {
            await cx.sleep(1);
            return current();
          },
          this.files,
        );
        if (!current()) return;
        p.shown = names.map((path) => ({
          key: `f:${path}`,
          label: pathLabel(path.split("/").pop() ?? path),
          detail: pathLabel(path),
          path,
        }));
        if (p.shown.length) {
          p.loading = false;
          if (p.pendingQuery === q) return;
          cx.notify();
        }
        if (q.length < 2) return;
        const delay = grepAt - Date.now();
        if (delay > 0) await cx.sleep(delay);
        if (!current()) return;
        const hits = await repo.grep(q);
        if (!current()) return;
        for (const h of hits)
          p.shown.push({
            key: `g:${h.path}:${h.line}`,
            label: h.text.slice(0, 200),
            detail: `${pathLabel(h.path)}:${h.line}`,
            path: h.path,
            line: h.line,
            code: true,
          });
      } catch (e) {
        if (current()) p.error = String(e instanceof Error ? e.message : e);
      } finally {
        if (current()) {
          p.loading = false;
          const open = p.pendingQuery === q;
          delete p.pendingQuery;
          if (open && p.shown.length) this.pickSelected(false, cx);
          cx.notify();
        }
      }
    });
  }

  // --- commands -------------------------------------------------------------------------

  keyContext() {
    if (this.typing || this.picker || this.overlay) return "ReviewDismiss";
    return this.selecting || this.anchor >= 0 || this.showComments || this.find || this.goto ? "ReviewNav ReviewDismiss" : "ReviewNav";
  }

  onKey(e: KeyEvent, cx: Context) {
    const k = e.keystroke;
    if (k === "escape") {
      this.command("escape", cx);
      cx.stop_propagation();
      return;
    }
    if (this.picker) {
      if (k === "down" || k === "ctrl-n") {
        this.selectItem(this.picker, this.picker.selected + 1);
        cx.notify();
      } else if (k === "up" || k === "ctrl-p") {
        this.selectItem(this.picker, this.picker.selected - 1);
        cx.notify();
      } else return;
      cx.stop_propagation();
      return;
    }
    if (this.overlay === "help" && k === "?") {
      this.closeOverlay(cx);
      cx.stop_propagation();
      return;
    }
    if (this.typing || this.overlay) return;
    const { control, alt, platform } = e.modifiers;
    const command = KEYS[k] ?? (control || alt || platform ? undefined : KEYS[e.key_char ?? ""]);
    if (command && this.command(command, cx)) cx.stop_propagation();
  }

  // Keys and `review.<command>` bindings share these names.
  command(name: string, cx: Context) {
    const pr = this.tab === "pr";
    const files = this.area === "files" && !this.nav.hidden && !pr;
    const reader = pr ? this.prList : this.showComments ? this.commentsList : this.preview ? this.mdList : null;
    if (pr && (name === "next-file" || name === "prev-file")) return true;
    if (reader && !files) {
      if (["left", "right", "delete", "extend-down", "extend-up"].includes(name)) return true;
      if (name === "edit") {
        if (!pr && !this.showComments) this.openEditor(cx);
        return true;
      }
      if (name === "select" || name === "comment") {
        if (!pr && !this.showComments) {
          this.showSource();
          this.reveal();
          this.showNote(cx, "Select lines in the source to comment.");
        }
        return true;
      }
    }
    switch (name) {
      case "down":
      case "up":
      case "page-down":
      case "page-up":
      case "half-down":
      case "half-up": {
        const direction = name.endsWith("up") ? -1 : 1;
        if (reader && !files) {
          if (pr) this.prThread = null;
          const height = reader.viewport_size().height;
          const distance = name.startsWith("page") ? height : name.startsWith("half") ? height / 2 : HEIGHT.row;
          const edge = reader.offset().y + (direction > 0 ? height - 1 : 0);
          this.scrollPoint = Math.max(0, Math.min(edge + direction * distance, reader.content_size().height - 1));
          reader.scroll_to_item(0);
          break;
        }
        if (name.includes("-")) this.page(name.startsWith("half") ? 0.5 : 1, files, direction, cx);
        else if (files) this.navStep(direction, cx);
        else this.step(direction, false, cx);
        break;
      }
      case "extend-down":
      case "extend-up":
        this.step(name === "extend-down" ? 1 : -1, true, cx);
        break;
      case "left":
      case "right":
        if (files) this.navSide(name === "right", cx);
        else if (this.mode() === "split") {
          this.side = name === "left" ? "old" : "new";
          this.step(0, false, cx);
        }
        break;
      case "switch-pane":
        this.area = this.area === "files" || this.nav.hidden || this.tab === "pr" ? "diff" : "files";
        if (this.area === "files") this.revealFile();
        break;
      case "next-hunk":
      case "prev-hunk":
        this.jumpHunk(name === "next-hunk" ? 1 : -1, cx);
        break;
      case "next-file":
      case "prev-file":
        this.stepFile(name === "next-file" ? 1 : -1, cx);
        break;
      case "tab-changes":
      case "tab-files":
      case "tab-pr":
        this.setTab(name.slice(4), cx);
        break;
      case "scope-uncommitted":
      case "scope-branch":
      case "scope-turn":
      case "scope-commits":
        this.setScope(name.slice(6), cx);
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
        else this.revealFile();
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
        if (c) this.startComment(cx, c);
        else this.openEditor(cx);
        break;
      }
      case "delete": {
        const c = this.commentAt();
        if (c && !files && !this.showComments) this.deleteComment(c, cx);
        break;
      }
      case "next-comment":
      case "prev-comment":
        this.jumpComment(name === "next-comment" ? 1 : -1, cx);
        break;
      case "comments":
        if (this.tab === "pr") this.setTab("changes", cx);
        this.area = "diff";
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
          this.showSource();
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
        else if (this.typing === "composer") this.cancelComment(cx);
        else if (this.typing) {
          if (this.typing === "find") this.find = null;
          if (this.typing === "goto") this.goto = false;
          this.handle.focus();
        } else if (this.showComments) this.showComments = false;
        else if (this.selecting || this.anchor >= 0) {
          this.selecting = false;
          this.anchor = -1;
        } else if (this.find) this.find = null;
        else this.goto = false;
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
    const size = Math.max(10, Math.min(18, preferences().font_size - 1));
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
      cols = this.columns(m, mode),
      { zoom } = preferences();
    const key = JSON.stringify([mode, cols, zoom, m.row, this.commentWidth(), this.fileComments()]);
    if (this.rowLayout?.key === key) return this.rowLayout;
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
    const lines = (row: Row | null | undefined) =>
      row && row.kind !== "@" && cols !== Infinity ? wrapPoints(row.text, cols, row.columnOffsets).length : 1;
    const count = mode === "split" ? this.pairs.length : this.rows.length;
    for (let i = 0; i < count; i++) {
      if (mode === "split") {
        const pair = this.pairs[i];
        if (!pair) continue;
        items.push({ key: `p:${i}`, pair: i });
        heights.push(m.row * (pair.hunk ? 1 : Math.max(lines(pair.left), lines(pair.right))));
      } else {
        const row = this.rows[i];
        if (!row) continue;
        const points = cols !== Infinity && isCodeLine(row) ? wrapPoints(row.text, cols, row.columnOffsets) : [0];
        for (let j = 0; j < points.length; j += WRAP_BLOCK_LINES) {
          const key = j ? `r:${i}:${j}` : `r:${i}`;
          if (points.length > WRAP_BLOCK_LINES) {
            const block = { points: points.slice(j, j + WRAP_BLOCK_LINES), end: points[j + WRAP_BLOCK_LINES] ?? row.text.length };
            items.push({ key, row: i, block });
          } else items.push({ key, row: i });
          heights.push(m.row * Math.min(points.length - j, WRAP_BLOCK_LINES));
        }
      }
      for (const p of after.get(i) ?? []) {
        items.push({ key: `c:${p.c.id}`, comment: p.c, stale: p.stale });
        heights.push(this.commentHeight(p.c));
      }
    }
    const old = this.rowLayout;
    this.rowLayout = {
      key,
      items,
      heights: zoom === 1 ? heights : heights.map((h) => virtualHeight(h, zoom)),
      mode,
      cols,
      uniform: !this.wrap && !after.size,
    };
    if (old && old.items.length) this.preserveRow(old, this.rowLayout);
    return this.rowLayout;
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

  rowIndex(layout: Built, row: number, offset = 0) {
    if (layout.mode === "split") return layout.items.findIndex((it) => it.key === `p:${this.pairOf[row]}`);
    return layout.items.findIndex((it) => it.row === row && (!it.block || offset < it.block.end));
  }

  preserveRow(old: Built, next: Built) {
    const height = this.list.viewport_size().height;
    if (!height) return;
    const y = this.list.offset().y;
    const i = this.rowIndex(old, this.cursor, this.cursorOffset);
    let index;
    if (i >= this.itemAt(y, old) && i <= this.itemAt(y + height - 1, old)) index = this.rowIndex(next, this.cursor, this.cursorOffset);
    else {
      const item = old.items[this.itemAt(y + height / 2, old)];
      if (!item) return;
      const hit = this.rowOfItem(item, 0);
      index = hit
        ? this.rowIndex(next, hit.index, item.row === undefined ? 0 : item.block?.points[0])
        : next.items.findIndex((it) => it.key === item.key);
    }
    if (index >= 0) this.list.scroll_to_item(index, "center");
  }

  reveal(height?: number) {
    const built = this.items(this.metrics());
    const index = this.rowIndex(built, this.cursor, this.cursorOffset);
    if (index < 0) return;
    let top = 0;
    for (let i = 0; i < index; i++) top += built.heights[i] ?? 0;
    const y = this.list.offset().y,
      h = height ?? this.list.viewport_size().height;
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
    const width = Math.max(this.diffWidth, this.scrollWidth || 0);
    const left = x + this.listX.offset().x < width / 2;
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
      if (c) this.startComment(cx, c);
      return;
    }
    const built = this.items(this.metrics());
    const item = built.items.find((it) => it.key === key);
    const hit = item && this.rowOfItem(item, this.press?.x ?? 0);
    if (!hit) return;
    this.side = hit.side ?? this.sideFor(this.rows[hit.index], this.side);
    const extend = this.press?.shift ?? false;
    if (extend) {
      if (this.anchor < 0) this.anchor = this.cursor;
    } else {
      this.anchor = -1;
      this.selecting = false;
    }
    this.cursor = hit.index;
    this.cursorOffset = item?.row !== undefined ? (item.block?.points[0] ?? 0) : 0;
    this.commentId = null;
    cx.notify();
  }

  // Dragging over lines selects them; the click that ends the drag is then ignored.
  onDrag(e: MouseMoveEvent, cx: Context) {
    if (e.pressed_button !== "left" || !this.press || this.press.y === undefined) return;
    const zoom = preferences().zoom;
    const built = this.items(this.metrics());
    const y = (e.local_position?.y ?? 0) / zoom + this.list.offset().y;
    const item = built.items[this.itemAt(y, built)];
    if (!item || item.comment) return;
    const hit = this.rowOfItem(item, this.press.x);
    if (!hit || (this.dragMoved && hit.index === this.cursor)) return;
    if (!this.dragMoved) {
      const start = built.items[this.itemAt(this.press.y + this.press.offset, built)];
      const from = start && !start.comment ? this.rowOfItem(start, this.press.x) : null;
      if (!from || from.index === hit.index) return;
      this.anchor = from.index;
      if (from.side) this.side = from.side;
    }
    this.dragMoved = true;
    this.commentId = null;
    this.cursor = hit.index;
    this.cursorOffset = item.row !== undefined ? (item.block?.points[0] ?? 0) : 0;
    cx.notify();
  }

  // --- rendering ------------------------------------------------------------------------

  render(cx: Context) {
    if (!checking()) {
      if (this.repo) this.comments = this.savedComments();
      this.claimPane(cx);
      this.takeOpen(cx);
    }
    if (!checking() && !this.loading && JSON.stringify(this.where()) !== this.whereKey) this.load(cx);
    const t = reviewTheme();
    const pos = this.nav.position;
    const vertical = pos === "top" || pos === "bottom" || this.size.width < 640;
    const nav =
      this.tab === "pr" || this.nav.hidden || (vertical && this.composing && this.size.height < 460) ? null : this.renderNav(t, vertical);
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
      .key_context(this.keyContext())
      .on_action("review-dismiss", (_e, cx) => {
        this.command("escape", cx);
        cx.stop_propagation();
      })
      .on_action("review-switch", (_e, cx) => {
        this.command("switch-pane", cx);
        cx.stop_propagation();
      })
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_size_change((size, cx) => {
        const zoom = preferences().zoom;
        if (!this.size.width && size.width && Review.dialogs.at(-1) === this) this.handle.focus();
        const next = { width: size.width / zoom, height: size.height / zoom };
        // Reopening a tab reports initial bounds again without a pane focus command.
        const remounted = !this.size.width || (this.size.width === next.width && this.size.height === next.height);
        this.size = next;
        if (size.width > 0 && size.height > 0) {
          this.claimPane(cx, true);
          this.resumeFocus(remounted);
        }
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
    const name = this.repo
      ? pathLabel(this.repo.root.split("/").filter(Boolean).pop() ?? this.repo.root)
      : this.override
        ? "Follow the agent"
        : "";
    const add = this.files.reduce((n, f) => n + f.add, 0),
      del = this.files.reduce((n, f) => n + f.del, 0);
    const diffTab = this.tab !== "pr",
      changes = this.tab === "changes";
    const [, scope] = SCOPES.find(([id]) => id === this.scope) ?? SCOPES[0];
    const pickable = this.scope === "branch" || this.scope === "commits";
    const stacked = diffTab && this.size.width < 960;
    const compact = this.size.width < 540;
    const split = this.split && this.mode() === "unified" ? "Split when wide" : "Split";
    const views = [
      ...(changes && compact ? [this.menuItem(t, "view-split", split, this.split, "|", (cx) => this.toggleSplit(cx))] : []),
      this.menuItem(t, "view-wrap", "Wrap long lines", this.wrap, "w", (cx) => this.command("wrap", cx)),
      ...(isMarkdown(this.open)
        ? [this.menuItem(t, "view-rendered", "Rendered Markdown", this.rendered, "m", (cx) => this.command("rendered", cx))]
        : []),
      ...(changes ? [this.menuItem(t, "view-full", "Whole file", this.full, "x", (cx) => this.command("full", cx))] : []),
      this.menuItem(t, "view-nav", "File list", !this.nav.hidden, "z", (cx) => this.command("nav-hide", cx)),
    ];
    const row = () =>
      h_flex()
        .w_full()
        .flex_none()
        .h(stacked ? HEIGHT.bar : HEIGHT.toolbar)
        .px(10)
        .gap(compact ? 4 : 8)
        .items_center()
        .border_b(1)
        .border_color(t.border)
        .bg(t.chrome)
        .text_size(TEXT.ui);
    const primary = row()
      .child(
        this.group(
          t,
          TABS.map(([id, label, key]) =>
            this.segment(t, `tab-${id}`, label, this.tab === id, (cx) => this.setTab(id, cx), `${label} (${key})`),
          ),
        ),
      )
      .when(Boolean(name), (el) =>
        el.child(
          h_flex()
            .id("worktree")
            .min_w(0)
            .overflow_hidden()
            .flex_shrink(1)
            .gap(6)
            .px(6)
            .h(26)
            .items_center()
            .rounded(RADIUS.control)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .tooltip([pathLabel(this.repo?.root ?? ""), this.branch, "Switch worktree (W)"].filter(Boolean).join(" · "))
            .on_click((_e, cx) => this.pickWorktree(cx))
            .child(div().min_w(0).truncate().text_color(t.foreground).child(name))
            .when(!compact, (e) => e.child(div().min_w(0).text_color(t.dim).truncate().child(this.branch)))
            .when(Boolean(this.repo && this.override) && !compact, (e) =>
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
      .when(stacked, (el) => el.child(div().flex_1().min_w(0)));
    const secondary = (stacked ? row() : primary)
      .when(changes, (el) =>
        el
          .child(
            this.menu(
              t,
              "scope-menu",
              this.dropdown(t, "scope-trigger", scope, "What to compare (u b t g)", this.openMenu === "scope-menu"),
              SCOPES.map(([id, label, key]) =>
                this.menuItem(t, `scope-${id}`, label, this.scope === id, key, (cx) => this.setScope(id, cx)),
              ),
            ),
          )
          .when(Boolean(this.baseLabel) && (!compact || pickable), (e) =>
            e.child(
              h_flex()
                .id("base")
                .min_w(0)
                .max_w(compact ? 110 : 180)
                .overflow_hidden()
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
                .child(div().min_w(0).truncate().child(`vs ${this.baseLabel}`))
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
          .when(changes && !compact, (e) =>
            e.child(
              this.group(t, [
                this.segment(t, "view-unified", "Unified", !this.split, (cx) => this.split && this.toggleSplit(cx), "Unified (|)"),
                this.segment(t, "view-split", split, this.split, (cx) => !this.split && this.toggleSplit(cx), "Split (|)"),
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
      );
    const actions = (stacked ? primary : secondary)
      .child(
        this.segment(
          t,
          "refresh",
          compact ? "↻" : this.loading ? "Loading…" : "Refresh",
          false,
          (cx) => this.load(cx, true),
          "Refresh (r)",
        ),
      )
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
    return stacked ? v_flex().w_full().flex_none().child(actions).child(secondary) : actions;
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
          .h(Math.max(80, Math.min(220, (this.size.height - (this.composing ? 320 : 120)) / 2, rows.length * NAV_ROW + 34)))
      : div()
          .w(Math.min(this.nav.width, this.size.width - 320))
          .flex_none()
          .h_full();
    const edge: Record<string, "border_r" | "border_l" | "border_b" | "border_t"> = {
      left: "border_r",
      right: "border_l",
      top: "border_b",
      bottom: "border_t",
    } as const;
    const border = edge[vertical && this.nav.position !== "top" && this.nav.position !== "bottom" ? "top" : this.nav.position];
    const title = this.tab === "files" ? plural(this.inventory.paths?.length ?? 0, "file") : plural(this.files.length, "changed file");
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
                .child(pathLabel(r.name)),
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
        const row = rows[this.navCursor];
        if (row?.dir) {
          this.area = "files";
          this.toggleDir(row.dir, cx);
        } else if (row?.path) this.pickFile(row.path, cx);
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
    return v_flex()
      .size_full()
      .min_h(0)
      .on_size_change((size) => {
        const rows = Math.max(2, Math.min(10, Math.floor((size.height / preferences().zoom - 170) / 21)));
        this.composer.set_auto_grow(Math.min(3, rows), rows);
      })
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
                .child(pathLabel(this.open ?? "")),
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
      .child(this.showComments ? this.renderCommentList(t) : this.preview ? this.renderMarkdown() : this.renderDiff(t))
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

  scrollMarker() {
    // ScrollHandle reveals a direct child once. A marker left at the old offset extends shorter layouts.
    const point = this.scrollPoint;
    this.scrollPoint = 0;
    return div().absolute().top(point).size(1);
  }

  renderMarkdown() {
    return v_flex()
      .id("review-md")
      .flex_1()
      .min_h(0)
      .relative()
      .overflow_y_scrollbar()
      .track_scroll(this.mdList)
      .child(this.scrollMarker())
      .child(
        v_flex()
          .flex_none()
          .px(18)
          .py(14)
          .children((this.markdown ?? []).map((part, i) => markdownView(`review-md-${i}-${this.open}`, part))),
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
    const font = preferences().font_family;
    const scrollX = !this.wrap;
    const text = this.longest * m.char;
    const minWidth = !scrollX
      ? 0
      : built.mode === "split"
        ? 2 * (text + m.gutter + 3 + 24)
        : Math.max(300, text + (built.mode === "content" ? m.gutter + 8 : m.gutter * 2 + 16) + 3 + 40);
    // A virtual list fills its parent. An x-only scroller converts the vertical wheel to horizontal scrolling.
    const width = scrollX && minWidth > this.diffWidth ? minWidth : 0;
    this.scrollWidth = width;
    const list = v_virtual_list(
      "review-diff",
      built.items.length,
      built.uniform ? m.row : built.heights,
      (i) => built.items[i]?.key ?? String(i),
      (range) =>
        built.items
          .slice(range.start, range.end)
          .map((it) => (width ? div().w(width).flex_none().child(this.renderItem(it, ctx)) : this.renderItem(it, ctx))),
    )
      .track_scroll(this.list)
      .on_item_click((key, cx) => this.onItemClick(key, cx))
      .h_full();
    const area = div().absolute().inset_0();
    const placeholder =
      this.error && this.tab !== "pr" && (this.files.length || this.inventory.paths)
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
        const { zoom } = preferences();
        this.diffWidth = size.width / zoom;
        if (this.composing) this.reveal(size.height / zoom - (this.scrollWidth ? SCROLLBAR_HEIGHT : 0));
        cx.notify();
      })
      .on_mouse_down("left", (e, _cx) => {
        const zoom = preferences().zoom;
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
          ? area.id("review-diff-x").bottom(SCROLLBAR_HEIGHT).overflow_scroll().track_scroll(this.listX).child(list.w(width).flex_none())
          : area.child(list.w_full()),
      )
      .child(
        Scrollbar.vertical("review-diff")
          .viewport_from_layout()
          .absolute()
          .inset_0()
          .bottom(width ? SCROLLBAR_HEIGHT : 0),
      )
      .when(Boolean(width), (e) =>
        e.child(
          Scrollbar.horizontal("review-diff-x")
            .mode("always")
            .scroll_size(width, this.list.viewport_size().height)
            .viewport_from_layout()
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
            .font_family(preferences().ui_font_family)
            .child(placeholder ?? ""),
        ),
      );
  }

  renderItem(item: Item, ctx: Paint) {
    const { t, m } = ctx;
    if (item.comment) return this.renderComment(item.comment, item.stale, t);
    if (item.row !== undefined) return this.renderRow(this.rows[item.row], ctx, undefined, item.block);
    const pair = this.pairs[item.pair];
    if (!pair) return div();
    if (pair.hunk) return this.hunkRow(pair.hunk, t, m);
    return h_flex()
      .w_full()
      .flex_none()
      .items_start()
      .child(this.renderRow(pair.left, ctx, "old").border_r(1).border_color(t.border))
      .child(this.renderRow(pair.right, ctx, "new"));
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
  textLines(row: Row, { t, m, lang, cols, mode }: Paint, block?: WrapBlock) {
    if (cols === Infinity && mode === "content" && row.text.length > COLUMN_INDEX_THRESHOLD) {
      const x = this.listX.offset().x - m.gutter - 11;
      const end = Math.ceil((x + this.diffWidth) / m.char) + 32;
      const visible = visibleColumns(row, Math.floor(x / m.char) - 32, end);
      const width = row.columnOffsets ? row.columnOffsets.length - 1 : row.text.length;
      // Font fallback can make a run of wide glyphs exceed its estimated column width.
      const line = h_flex().h(m.row).flex_none().whitespace_nowrap();
      if (end >= width) line.w(width * m.char).justify_end();
      else line.pl(visible.skip * m.char);
      return [line.child(div().flex_none().child(visible.text))];
    }
    const spans = lang ? tokenize(row.text, lang) : [{ text: row.text, kind: null }];
    const colors = { keyword: t.ansi5, string: t.ansi3, comment: t.dim, number: t.ansi6, type: t.ansi4, call: t.ansi12 ?? t.ansi4 };
    const points = block?.points ?? wrapPoints(row.text, cols, row.columnOffsets);
    return points.map((start, i) => {
      const end = points[i + 1] ?? block?.end ?? row.text.length;
      const parts = !block && points.length === 1 ? spans : sliceSpans(spans, start, end);
      return h_flex()
        .h(m.row)
        .flex_none()
        .whitespace_nowrap()
        .children(parts.map((s) => (s.kind ? div().text_color(colors[s.kind]).child(s.text) : div().child(s.text))));
    });
  }

  renderRow(row: Row | null | undefined, ctx: Paint, side?: Side, block?: WrapBlock) {
    const { t, m, lo, hi, marked, found, mode } = ctx;
    const continuation = Boolean(block?.points[0]);
    const el = h_flex().items_start();
    const cell = side ? el.flex_1().min_w(0).self_stretch() : el.w_full().flex_none();
    if (!row) return cell.bg(`${t.raised}80`);
    if (row.kind === "@") return this.hunkRow(row, t, m);
    if (row.kind === "") return div().w_full().h(m.row).flex_none().px(12).flex().items_center().text_color(t.dim).child(row.text);
    const i = row.index;
    const active = !side || side === this.side;
    const selected = active && i >= lo && i <= hi && (this.anchor >= 0 || i === this.cursor);
    const commented =
      (side !== "old" && row.kind !== "-" && marked.has(`new:${row.new}`)) ||
      (side !== "new" && row.kind !== "+" && marked.has(`old:${row.old}`));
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
        .child(n === undefined || continuation ? "" : String(n));
    return cell
      .when(Boolean(bg), (e) => e.bg(bg ?? t.background))
      .child(
        div()
          .w(3)
          .self_stretch()
          .flex_none()
          .when(commented, (e) => e.bg(t.accent))
          .when(i === this.cursor && active && !commented, (e) => e.bg(t.foreground)),
      )
      .when(mode === "unified", (e) => e.child(num(row.old)))
      .child(num(side === "old" ? row.old : row.new))
      .when(mode === "unified", (e) =>
        e.child(
          div()
            .w(16)
            .h(m.row)
            .flex_none()
            .flex()
            .items_center()
            .text_color(row.kind === "+" ? t.ansi2 : row.kind === "-" ? t.ansi1 : t.dim)
            .child(continuation ? "" : row.kind.trim()),
        ),
      )
      .when(mode === "content", (e) => e.child(div().w(8).flex_none()))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .when(Boolean(side), (e) => e.overflow_hidden())
          .children(this.textLines(row, ctx, block)),
      );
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
          .bg(c.id === this.commentId ? t.selected : t.surface)
          .font_family(preferences().ui_font_family)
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
          .key_context("ReviewComment")
          .on_action("review-save", (_e, cx) => {
            this.saveComment(cx);
            cx.stop_propagation();
          })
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
            el.child(
              this.button(t, "composer-delete", "Delete", false, (cx) => comment(draft.anchor) && this.deleteComment(draft.anchor, cx)),
            ),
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
          .track_scroll(this.commentsList)
          .child(this.scrollMarker())
          .px(12)
          .gap(8)
          .child(
            h_flex()
              .pt(12)
              .gap(8)
              .items_center()
              .text_size(TEXT.ui)
              .text_color(t.muted)
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .child(`${plural(sorted.length, "comment")} · by file and line`),
              )
              .child(this.button(t, "list-settings", "Review prefix…", false, (cx) => this.command("settings", cx))),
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
                          this.deleteComment(c, cx);
                        })
                        .child("Delete"),
                    ),
                )
                .child(
                  div()
                    .font_family(preferences().font_family)
                    .text_size(TEXT.meta)
                    .text_color(t.dim)
                    .whitespace_normal()
                    .child(commentExcerpt(c.lines)),
                )
                .child(div().text_size(TEXT.body).whitespace_normal().child(c.text)),
            ),
          ),
      )
      .child(Scrollbar.vertical("review-comments").absolute().inset_0());
  }

  // --- PR tab -----------------------------------------------------------------------------

  revealThread() {
    const pr = this.pr?.pr;
    if (!pr || !this.prThread) return;
    const index = pr.cards.findIndex((c) => c.thread === this.prThread);
    // The keyboard scroll target, header, optional checks, description and count precede the cards.
    if (index >= 0) this.prList.scroll_to_item(index + (pr.checks.length ? 5 : 4));
  }

  renderPr(t: Theme) {
    const state = this.pr;
    const message = (text: string, color: Color = t.dim) => div().p(16).text_size(TEXT.body).text_color(color).child(text);
    if (!this.repo) return message(this.error ?? "No repository");
    if (!state) return this.error ? message(this.error, t.ansi1) : message("Loading the pull request…");
    if (state.error) return message(state.error, t.ansi1);
    if (state.none) return message(state.reason ?? `No pull request for ${this.branch}.`);
    const pr = state.pr;
    if (!pr) return message("No pull request");
    const pill = (text: string, color: Color) =>
      div().px(8).py(1).rounded(RADIUS.card).text_size(TEXT.meta).bg(`${color}30`).text_color(color).child(text);
    const branch = `${pr.author} · ${pr.head}${pr.fork ? " (fork)" : ""} → ${pr.base}`;
    const sync = pr.sync
      ? pr.sync.ahead && pr.sync.behind
        ? `${pr.sync.ahead} unpushed, ${pr.sync.behind} behind`
        : pr.sync.ahead
          ? `${pr.sync.ahead} unpushed`
          : pr.sync.behind
            ? `${pr.sync.behind} behind the PR`
            : "in sync"
      : "PR head not fetched";
    const dot: Record<string, Color> = { success: t.foreground, failure: t.ansi1, running: t.muted, pending: t.dim, skipped: t.dim };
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
          .track_scroll(this.prList)
          .on_scroll_wheel(() => {
            this.prThread = null;
          })
          .on_mouse_down("left", () => {
            this.prThread = null;
          })
          .px(16)
          .gap(14)
          .child(this.scrollMarker())
          .child(
            v_flex()
              .mt(16)
              .gap(8)
              .child(
                (this.size.width < 540 ? v_flex() : h_flex().items_center().justify_between())
                  .gap(8)
                  .child(div().text_size(TEXT.title).font_semibold().min_w(0).child(`#${pr.number} ${pr.title}`))
                  .child(
                    h_flex()
                      .gap(8)
                      .flex_none()
                      .child(this.button(t, "pr-open", "Open in browser", false, (cx) => cx.open_url(pr.url)))
                      .child(this.button(t, "pr-refresh", "Refresh", false, (cx) => this.load(cx, true))),
                  ),
              )
              .child(
                h_flex()
                  .gap(8)
                  .items_center()
                  .flex_wrap()
                  .text_size(TEXT.ui)
                  .text_color(t.muted)
                  .child(pill(pr.draft ? "draft" : pr.state, pr.draft ? t.dim : t.foreground))
                  .child(div().max_w_full().whitespace_normal().tooltip(branch).child(branch))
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
                  ? markdownView(`pr-body-${pr.number}`, pr.body)
                  : div().text_size(TEXT.body).text_color(t.dim).child("No description."),
              ),
          )
          .child(
            pr.threadError
              ? div().text_size(TEXT.ui).text_color(t.ansi1).whitespace_normal().child(`Review threads unavailable. ${pr.threadError}`)
              : div().text_size(TEXT.ui).font_semibold().child(plural(pr.cards.length, "comment")),
          )
          .children(pr.cards.map((c, i) => this.renderPrCard(c, i, t)))
          .child(div().flex_none().h(2)),
      )
      .child(Scrollbar.vertical("review-pr").absolute().inset_0());
  }

  renderPrCard(c: Pr["cards"][number], i: number, t: Theme) {
    const tag = (text: string, color: Color) =>
      div().px(6).rounded(RADIUS.badge).text_size(TEXT.meta).bg(`${color}30`).text_color(color).child(text);
    return v_flex()
      .id(`pr-card-${i}`)
      .flex_none()
      .when(c.thread === this.prThread, (e) =>
        e.on_size_change((_size, cx) => {
          if (this.prThread !== c.thread || this.tab !== "pr") return;
          this.revealThread();
          cx.notify();
        }),
      )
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
          .flex_wrap()
          .child(div().font_semibold().child(c.author))
          .when(!c.path, (e) => e.child(div().text_color(t.muted).child(c.anchor)))
          .when(c.resolved, (e) => e.child(tag("resolved", t.muted)))
          .when(c.outdated, (e) => e.child(tag("outdated", t.muted)))
          .child(div().flex_1())
          .child(div().text_color(t.dim).child(ago(c.at))),
      )
      .when(Boolean(c.path), (e) =>
        e.child(
          div()
            .id(`pr-anchor-${i}`)
            .min_w(0)
            .text_size(TEXT.ui)
            .truncate()
            .text_ellipsis_start()
            .cursor_pointer()
            .hover((s) => s.underline())
            .tooltip(c.anchor)
            .on_click((_e, cx) => {
              this.prThread = c.thread || null;
              if (c.path) this.openPath(c.path, c.line ?? null, cx);
            })
            .child(c.anchor),
        ),
      )
      .when(Boolean(c.snippet), (e) =>
        e.child(
          div()
            .px(8)
            .py(4)
            .rounded(RADIUS.control)
            .bg(t.background)
            .font_family(preferences().font_family)
            .text_size(TEXT.meta)
            .text_color(t.dim)
            .whitespace_normal()
            .child((c.snippet ?? "").split("\n").slice(-4).join("\n")),
        ),
      )
      .child(c.body.trim() ? markdownView(`pr-card-body-${i}`, c.body) : div())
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
            .child(markdownView(`pr-reply-${i}-${j}`, r.body)),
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
          if (this.picker !== p || p.shown[i] !== it) return;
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
                .when(Boolean(it.code), (e) => e.font_family(preferences().font_family).text_size(TEXT.ui))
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
            : p.free
              ? null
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
            .track_scroll(this.pickerList)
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
    const mono = preferences().font_family;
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
            .flex_wrap()
            .gap(8)
            .justify_between()
            .child(div().text_size(TEXT.title).font_semibold().child("Keys"))
            .child(div().text_size(TEXT.meta).text_color(t.dim).child("Esc closes · bind any as review.<command> in keys.json")),
        )
        .child(
          h_flex()
            .items_start()
            .gap(24)
            .flex_wrap()
            .child(v_flex().flex_1().min_w(244).child(section(first)))
            .child(v_flex().flex_1().min_w(244).gap(12).children(rest.map(section))),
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
        .id("review-settings-list")
        .max_h(Math.max(200, this.size.height - 82))
        .overflow_y_scroll()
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
    if (this.tab === "pr") return "j/k scroll · o open in browser · r refresh · 1 2 back to the diff";
    if (this.area === "files") return "j/k move · ←/→ fold · Enter open · Tab to the diff";
    if (this.showComments) return "j/k scroll · n/N visit comments · Esc return";
    if (this.preview) return "j/k scroll · m show source · / search";
    if (this.selecting || this.anchor >= 0) return "j/k extend · c comment · Esc cancel";
    if (this.comments.length) return `s send ${plural(this.comments.length, "comment")} · S pick the agent · y copy · l list`;
    return "Click or drag lines (or j/k, v) · c comment · / search · ? keys";
  }

  renderFooter(t: Theme) {
    const count = this.comments.length,
      list = this.candidates();
    const target = this.selectedAgent(list);
    const sendLabel = this.sending ? "Sending…" : target ? `Send to ${agentLabel(target)}` : "Send…";
    const hint = this.note?.text ?? (this.sending ? "Waiting for Herdr. Recent typing in the terminal can delay delivery." : this.hint());
    return h_flex()
      .flex_none()
      .flex_wrap()
      .py(8)
      .px(12)
      .gap(8)
      .items_center()
      .border_t(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(
        h_flex()
          .flex_1()
          .min_w(190)
          .items_center()
          .gap(8)
          .text_size(TEXT.ui)
          .child(
            this.segment(
              t,
              "toggle-comments",
              plural(count, this.tab === "pr" ? "local comment" : "comment"),
              this.showComments,
              (cx) => this.command("comments", cx),
              "List comments (l)",
            ),
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(TEXT.meta)
              .text_color(this.note?.error ? t.ansi1 : this.note ? t.muted : t.dim)
              .tooltip(hint)
              .child(hint),
          ),
      )
      .child(
        h_flex()
          .flex_wrap()
          .justify_end()
          .gap(8)
          .child(this.button(t, "copy", "Copy", false, (cx) => this.copy(cx), count > 0))
          .when(!!target && agents().length > 1, (el) =>
            el.child(this.button(t, "pick-target", "Send to another…", false, (cx) => this.pickAgent(cx), count > 0 && !this.sending)),
          )
          .child(this.button(t, "send", sendLabel, true, (cx) => this.send(cx), count > 0 && !this.sending)),
      );
  }
}
