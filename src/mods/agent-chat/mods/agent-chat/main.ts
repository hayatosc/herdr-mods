import type { Context, Entity, Size, ScrollWheelEvent, ClickEvent } from "gpui-kit";
import type { Stack, Target, Live } from "./core/target.ts";
import type { Conversation } from "./core/conversation.ts";
import type { Activity, ActivityGroup, Entry, Message, Output, Page, Position, Receipt, Step, Questions } from "./core/types.ts";
import type { Request, Action, ScreenPurpose } from "./screen/terminal-action.ts";
import type { Picker, Prompt } from "./screen/types.ts";
import type { Scope } from "./chat/composer-state.ts";
import { chatTheme, type Theme } from "./ui.ts";
import { isRecord, text as stringValue, field, parseResponse } from "../../../../shared/decode.ts";
type Editor = ReturnType<typeof TextareaState.new>;
type Answer = Scope & { address: string; editor: Editor; earlyPi: { turn: number; pid: number; prompt: Prompt } | null };
type Mention = NonNullable<ReturnType<typeof parseFileMention>> & { slash?: boolean };
type CommandTransfer = {
  overlay: string;
  address: string;
  value: string;
  previous?: string;
  current: () => boolean;
  target: Request | null;
};
type Suggestion = ReturnType<typeof matchingFiles>[number];
type FileIndex = {
  paths: string[];
  loading: boolean;
  searching?: boolean;
  expires?: number;
  query?: string;
  items?: Suggestion[] | null;
  error?: string;
};
type OwnedReceipt = Receipt & { owner: ReturnType<Conversation["capture"]> | null };
type OutputTarget = {
  addr: string;
  agent: string | null | undefined;
  pid: number | null | undefined;
  sessionId: string | null | undefined;
  messageId: string;
  block: number;
  item: number;
  ref: string | undefined;
  length: number | undefined;
  key: string;
};
type Reader = {
  copied?: boolean;
  key: string;
  offset: number;
  pending: boolean;
  page: Page | undefined;
  jump: ReturnType<typeof InputState.new> | undefined;
  jumpError?: string;
  error?: string;
};
function props() {
  const v: unknown = hostProps();
  const p = isRecord(v) ? v : {};
  return {
    part: stringValue(p.part),
    stack: stringValue(p.stack) || null,
    overlay: stringValue(p.overlay),
    typed: stringValue(p.typed),
    attached: p.attached === true,
    child: typeof p.child === "number" && Number.isSafeInteger(p.child) && p.child > 0 ? p.child : null,
    copilotStatusLine: p.copilotStatusLine === true,
    terminal: stringValue(p.terminal),
    origin:
      isRecord(p.origin) && typeof p.origin.pane === "string" && typeof p.origin.height === "number"
        ? { pane: p.origin.pane, agent: p.origin.agent === true, height: p.origin.height }
        : null,
    source: isRecord(p.source)
      ? {
          owner: stringValue(p.source.owner),
          state: stringValue(p.source.state) || undefined,
          turn: typeof p.source.turn === "number" ? p.source.turn : undefined,
        }
      : null,
  };
}
import { View, div, image } from "gpui-kit";
import * as fs from "fs/promises";
import {
  captureClipboardImage,
  imageCommandError,
  imageFile,
  imagePrompt,
  isImageError,
  missingImage,
  pruneImages,
  removeImage,
  sameImages,
  sentImages,
  thumbnail,
  type PastedImage,
} from "./chat/clipboard-images.ts";
import { h_flex, v_flex, Button, Input, InputState, Popup, TextView, TextareaState, Textarea, ScrollHandle } from "gpui-base";
import {
  agents,
  terminals,
  spaces,
  panes,
  pickFiles,
  appHome,
  focused,
  exec,
  checking,
  hc,
  layout,
  run,
  theme,
  window,
  props as hostProps,
  settings,
  closeOverlay,
  nextCommand,
  terminalRows,
  readTextFile,
  writeTextFile,
  shared,
  setShared,
} from "herdr";
import {
  ConversationFilter,
  claudeProgram,
  harnessIdentity,
  launcherKey,
  liveSnapshot,
  resolveActive,
  targetRecord,
} from "./core/target.ts";
import { ConversationStore, composeEntry, conversationField } from "./core/conversation.ts";
import { ConversationSync } from "./core/sync.ts";
import { TranscriptCache } from "./core/transcript-cache.ts";
import { ACTIVITY_PAGE_SIZE, ActivityReader } from "./chat/activity-reader.ts";
import { conversationProgress } from "./chat/conversation-progress.ts";
import { createPromptReceipt } from "./chat/prompt-receipts.ts";
import {
  MESSAGE_GAP,
  assistantMarkdown,
  recentOutput,
  locateMessage,
  offsetWithinMessage,
  type TranscriptRow,
  transcriptRows,
  transcriptWindow,
} from "./chat/transcript-state.ts";
import {
  canInterrupt,
  confirmCommand,
  grokSuggestion,
  isInfoPanel,
  pickerPageSteps,
  pickerRowAvailable,
  promptDismissKey,
  resolveActionRequest,
  sendVerifiedAction,
  STILL_WORKING,
  unfinishedCommand,
} from "./screen/terminal-action.ts";
import {
  copilotPermissionLines,
  hasAnswerField,
  isClaudeRequest,
  isPiRequest,
  pendingCodexSelection,
  questionDraftScope,
  requestControls,
  requestIdentity,
} from "./screen/terminal-request.ts";
import {
  CHAT_KEY,
  MENTION_KEY,
  checkedAttachmentPath,
  completionEnd,
  localAttachmentPath,
  matchingFiles,
  panelMention,
  parseFileMention,
  projectFiles,
} from "./chat/files.ts";
import { ComposerState, draftOwner, type Draft, type DraftUpdate } from "./chat/composer-state.ts";
import { detectFirstClassAgent, fetchAgentSession } from "./agents/session.ts";
import { nextFilePage } from "./agents/python-helper.ts";
import { claudeSuggestion } from "./agents/claude-suggestion.ts";
import { foregroundProgram } from "./agents/agent-detect.ts";
import { agentOwner, windowsAgent } from "../../../../shared/terminal-owner.ts";
import { terminalEditor } from "../../../../shared/terminal-editor.ts";
import { launchSessionOptions } from "./agents/launch-options.ts";
import { icon, programIcon, actionButton, chatButton } from "./ui.ts";
import { elapsedLabel, modelLabel, turnDurations } from "./ui/format.ts";
import {
  DrawerBar,
  type DrawerSource,
  commandSource,
  attachedCommand,
  drawerSlash,
  openCommandDrawer,
  pressTerminalKeys,
  typeCommand,
  writeCommand,
} from "./ui/command-drawer.ts";
import {
  isCommandName,
  CODEX_BUSY,
  menuCommand,
  copilotSubcommand,
  editorCommand,
  hcKey,
  resetsConversation,
  submittedCommand,
  canDismissGrokSuggestion,
} from "./chat/slash.ts";
import { LivePartView } from "./ui/live-part-view.ts";
import { HEIGHT, RADIUS, TEXT } from "../../../../shared/look.ts";
import {
  cachedUserMarkdown,
  cachedAssistantMarkdown,
  assistantCopyText,
  summarizeActivities,
  liveQuestion,
  messageViewKey,
  planStartsOpen,
  SPIN,
  STATUS_LABEL,
} from "./chat/chat-helpers.ts";
import { findNode, targetDisplayName } from "./core/target.ts";
import { machineOf, TurnCompletedBeforeSend, waitForCompletedTurn } from "../../../../shared/terminal-io.ts";
import { controlEpoch, pendingBlockedRequest } from "./core/sync.ts";
import { detachFromBottom, followOutput, nearBottom, scrollWheel } from "./chat/scroll.ts";
import { readView } from "./core/screen.ts";
import { EditorFocus } from "../../../../shared/editor-focus.ts";
import { DeliveryScope, prepareMessage } from "../../../../shared/message-delivery.ts";
import { GROK_PASTE, grokWindowsText } from "../../../../shared/grok-editor.ts";
import { pathLabel } from "../../../../shared/paths.ts";

const MENU_KEYS: Record<string, string> = {
  up: "previous",
  "ctrl-p": "previous",
  down: "next",
  "ctrl-n": "next",
  enter: "activate",
  tab: "complete",
  escape: "dismiss",
};
let editorKeysInstalled = false;
// Herdr broadcasts named commands to every shown copy, including the layout
// behind a dialog. Overlay ids arrive in props, and close() also runs on Esc.
const commandDialogs: AgentChat[] = [];
const stackChats = new Map<string, AgentChat>();
const liveDrafts = new Map<string, DraftUpdate>();

const SUGGEST_ROW_H = 32;
const POLL_ACTIVE_MS = 100;
const POLL_IDLE_MS = 500;
const RESET_WAIT_MS = 9000;
const sendShortcut = () => (window()?.platform === "macos" ? "⌘ Enter" : "Ctrl+Enter");
const selectedAll = (draft: Draft, range = draft.range) => range?.start === 0 && range.end === draft.value.length;

export default class AgentChat extends View {
  editorFocus = new EditorFocus();
  drawer?: DrawerBar;
  #insertedSlash: ReturnType<typeof drawerSlash> = null;
  handle!: ReturnType<Context["focus_handle"]>;
  scroll!: ReturnType<typeof ScrollHandle.new>;
  suggestList!: ReturnType<typeof ScrollHandle.new>;
  pickerList!: ReturnType<typeof ScrollHandle.new>;
  outputScroll!: ReturnType<typeof ScrollHandle.new>;
  outputSnapshot: ReturnType<typeof followOutput> | null = null;
  pickerCursor: string | null = null;
  composer!: Editor;
  answerEditor!: Editor;
  answer: Answer | null = null;
  answerScreen: { address: string | undefined; key: string | null; verified: boolean; editable: boolean } | null = null;
  rawChoices?: ComposerState;
  draftStore!: ComposerState;
  transcripts!: TranscriptCache;
  #draftSnapshot: Draft | null = null;
  #restoring = new Map<Editor, Draft>();
  #editorUpdates: ((cx: Context) => void)[] = [];
  cacheDirty = new Map<Conversation, boolean>();
  previousAddress: string | null = null;
  fileIndexes = new Map<string, FileIndex>();
  visibleSuggestions: Suggestion[] = [];
  #pendingCompletion: { index: FileIndex; apply: (cx: Context) => void } | null = null;
  rowHeights = new Map<string, number>();
  rowWindow: ReturnType<typeof transcriptWindow> = null;
  pendingRowSizes = new Map<string, Size>();
  windowCheckScheduled = false;
  rowLayout = { width: 0, zoom: 1 };
  layoutRevision = 0;
  zoom = 1;
  expandedDetails = new Set<string>();
  frameSnapshot: Live | null = null;
  livePill!: Entity;
  liveOutput!: Entity;
  liveDrawn: { pill: string | null; output: string | null } = { pill: null, output: null };
  lastSeenSeq: number | null = null;
  restorePosition: Position | null = null;
  copied: { key: string } | null = null;
  turnDurations = new Map<string, string>();
  #dismissedTrigger: (Mention & { value: string; completed: boolean }) | null = null;
  controlFocus?: { addr: string | null | undefined; surface: string | null | undefined; fromTerminal: boolean; pending: boolean };
  quoteSelection: { key: string; viewId: string; markdown: string; text: string; available: () => boolean } | null = null;
  outputReaders = new WeakMap<Conversation, Reader>();
  activityReaders = new WeakMap<Conversation, Map<string, ActivityReader>>();
  activityScroll: number | null = null;
  messageTarget: Request | null = null;
  pendingSplit: string | null = null;
  blockedReply: Request | null = null;
  #selecting: { request: Request; choice: NonNullable<ReturnType<typeof pendingCodexSelection>> } | null = null;
  renderedComposerControls?: ReturnType<AgentChat["composerControls"]>;
  currentAddress: string | null = null;
  highlightedCommand: string | null = null;
  handledMention: string | null = null;
  progressOpen: string | null = null;
  openTerminalOutput: string | null = null;
  isTogglePart = false;
  composerFocused = false;
  answerFocused = false;
  stackSyncPending = false;
  closingForShell = false;
  cacheScheduled = false;
  liveSyncScheduled = false;
  paused = false;
  prefetching = false;
  rowSizeNotifyScheduled = false;
  stickToBottom = false;
  pendingScrollBottom = false;
  bodyWidth = 0;
  bodyHeight = 0;
  inputHeight = 0;
  headerHeight = 0;
  fastPollUntil = 0;
  lastRowCount = 0;
  pollDue = 0;
  pollGen = 0;
  scrollLockUntil = 0;
  scrollSettleGen = 0;
  sendSerial = 0;
  pendingSlash: { address: string; value: string; automatic: boolean } | null = null;
  #slashTransfer: CommandTransfer | null = null;
  viewportHeight = 0;

  // Conversation state exists before init so every method can rely on it.
  store = new ConversationStore();
  conversationFilter = new ConversationFilter();
  agentChild: { key: string; pid?: number | null; argv?: string[] } | null = null;
  sendErrors = conversationField(this.store, "error");
  sendingTo = conversationField(this.store, "sending");
  private deliveries = new DeliveryScope();
  private pendingDrafts = new Set<() => void>();
  private resetCommand: { conv: Conversation; epoch: number; owner: string; until: number } | null = null;
  attachingTo = conversationField(this.store, "attaching");
  sendingAnswers = conversationField(this.store, "sendingAnswer");
  readingPositions = conversationField(this.store, "readingPosition");
  sync = new ConversationSync(
    { terminalRows, hc, readTextFile },
    {
      target: (conv) => this.liveTargetOf(conv),
      visible: (conv) => conv.address === this.currentAddress && this.isChatShown(),
      beforePageShift: (conv) => {
        if (conv.address !== this.currentAddress || this.restorePosition) return;
        this.rememberReadingPosition();
        this.restorePosition = conv.readingPosition;
      },
      changed: (conv, cx, kind) => this.conversationChanged(conv, cx, kind),
    },
  );

  init(_props: unknown, cx: Context) {
    if (props()?.part === "drawer") {
      this.drawer = new DrawerBar(props(), cx);
      return;
    }
    this.isTogglePart = props()?.part === "toggle";

    if (this.isTogglePart) {
      if (checking()) return;
      this.rawChoices = new ComposerState(localStorage);
      this.listenForCommands(cx);
      return;
    }

    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.composer = TextareaState.new({
      placeholder: "Write a message…",
      rows: 1,
    });
    this.composer.set_auto_grow(1, 6);
    this.answerEditor = TextareaState.new({ placeholder: "Answer this question…", rows: 1 });
    this.answerEditor.set_auto_grow(1, 6);

    this.suggestList = ScrollHandle.new();
    this.pickerList = ScrollHandle.new();
    this.outputScroll = ScrollHandle.new();
    this.draftStore = checking() ? new ComposerState(null) : new ComposerState(localStorage, liveDrafts);
    this.transcripts = new TranscriptCache(checking() ? null : localStorage);
    this.store.onCreate = (conv, target) => {
      const session = this.transcripts.restore(conv);
      if (!session) return;
      conv.session = session;
      conv.lastResolvedSession = session.id;
      conv.entry = composeEntry(conv, target);
    };
    this.stickToBottom = true;
    this.pendingScrollBottom = true;
    this.livePill = cx.new(LivePartView, { draw: () => this.drawStatusPill() });
    this.liveOutput = cx.new(LivePartView, { draw: () => this.drawLiveOutput() });

    this.composer.on("change", (_e, cx) => {
      this.#pendingCompletion = null;
      if (!this.#dismissedTrigger?.completed) this.#dismissedTrigger = null;
      const before = this.#draftSnapshot;
      const automatic =
        this.pendingSlash?.automatic ||
        (this.composer.value() === "/" && !this.#restoring.has(this.composer) && (!before?.value || selectedAll(before)));
      this.pendingSlash = null;
      this.saveCurrentDraft();
      const clearError = this.sendErrors.has(this.currentAddress);
      const clearHighlight = this.highlightedCommand !== null;
      this.sendErrors.delete(this.currentAddress);
      this.highlightedCommand = null;
      const controls = this.composerControls();
      if (this.composerFocused && !this.answer) {
        if (this.#slashTransfer?.target) this.extendCommand();
        else if (automatic && controls.draft?.slash) this.startCommand(this.active(), cx, true);
      }
      if (controls.draft || this.renderedComposerControls?.draft) {
        this.suggestList.scroll_to_item(0);
      }
      if (clearError || clearHighlight || before?.unconfirmed) cx.notify();
      else this.notifyComposerControls(cx, controls);
    });
    this.composer.on("focus", (_e, cx) => {
      this.composerFocused = true;
      if (this.currentAddress) this.editorFocus.focus("agent-chat", this.currentAddress, "composer");
      if (this.controlFocus?.surface === "editor") this.controlFocus.fromTerminal = false;
      cx.notify();
    });
    this.composer.on("blur", (_e, cx) => {
      this.editorFocus.blur("composer");
      this.pendingSlash = null;
      this.saveCurrentDraft();
      this.composerFocused = false;
      const transfer = this.#slashTransfer;
      if (transfer?.target) {
        this.#slashTransfer = null;
        if (transfer.current()) this.finishDraft(transfer.address, transfer.value);
      }
      this.dismissMention();
      cx.notify();
    });
    this.composer.on("paste_other", (_e, cx) => {
      const active = this.currentTarget();
      if (active && !this.answer && !this.waitingForChoice(active)) this.attachFiles(active, cx, "clipboard");
    });
    this.answerEditor.on("change", (_e, cx) => {
      if (!this.answer) return;
      this.saveAnswer();
      if (this.sendErrors.delete(this.answer.address)) cx.notify();
      else this.notifyComposerControls(cx);
    });
    this.answerEditor.on("focus", (_e, cx) => {
      this.answerFocused = true;
      if (this.currentAddress) this.editorFocus.focus("agent-chat", this.currentAddress, "answer");
      if (this.controlFocus?.surface === "answer") this.controlFocus.fromTerminal = false;
      cx.notify();
    });
    this.answerEditor.on("blur", (_e, cx) => {
      this.editorFocus.blur("answer");
      this.answerFocused = false;
      this.saveAnswer();
      cx.notify();
    });
    if (checking()) return;

    if (!editorKeysInstalled) {
      // Textarea's native Enter action inserts a newline before emitting its
      // submit event, even for modified Enter. Bind the send chord on the
      // input's own focus path so it never invokes that editing action.
      const bindings = Object.entries(MENU_KEYS).map(([keystroke, action]) => ({
        keystroke,
        action: `agent-chat-menu-${action}`,
        context: action === "dismiss" ? "AgentChatFilePopup > Input" : "AgentChatResults > Input",
      }));
      for (const keystroke of ["ctrl-enter", "cmd-enter"]) {
        for (const context of ["AgentChatComposer > Input", "AgentChatFilePopup > Input"]) {
          bindings.push({ keystroke, action: "agent-chat-send", context });
        }
      }
      bindings.push({ keystroke: "escape", action: "agent-chat-dismiss-picker", context: "AgentChatPicker > Input" });
      bindings.push({ keystroke: "escape", action: "agent-chat-dismiss-request", context: "AgentChatDismiss" });
      cx.bind_keys(bindings);
      editorKeysInstalled = true;
      cx.spawn(async () => {
        await pruneImages(appHome(), localStorage, fs);
      });
    }

    const initial = this.resolveActiveTarget();
    this.switchTarget(initial.active?.address ?? null, cx);
    cx.timer.after(120, () => {
      if (!props()?.stack && window()?.active !== false && this.isChatShown()) this.focusEditor();
    });

    // The first frame binds the conversation and starts reading it.
    this.paused = true;
    this.listenForCommands(cx);
  }

  listenForCommands(cx: Context) {
    const { stack, overlay } = props();
    if (overlay) {
      this.editorFocus.openDialog();
      commandDialogs.push(this);
    } else if (stack && !this.isTogglePart) stackChats.set(stack, this);
    cx.spawn(async (cx) => {
      for (;;) this.handleCommand(await nextCommand(), cx);
    });
  }

  close() {
    if (this.drawer) return this.drawer.dispose();
    const stopped = this.deliveries.close();
    if (this.pendingDrafts.size) this.saveCurrentDraft();
    for (const restore of this.pendingDrafts) restore();
    this.pendingDrafts.clear();
    this.pollGen++;
    this.flushCache();
    this.store?.retireAll();
    for (const [stack, view] of stackChats) if (view === this) stackChats.delete(stack);
    const index = commandDialogs.indexOf(this);
    const restore = this.editorFocus.close();
    if (index >= 0) {
      commandDialogs.splice(index, 1);
      run("agent-chat.sync-draft");
      if (restore) run(restore);
    }
    if (this.publishesToFiles() && shared(CHAT_KEY)) setShared(CHAT_KEY, null);
    return stopped;
  }

  publishesToFiles() {
    return !checking() && !props()?.overlay && !this.isTogglePart && !this.drawer;
  }

  acceptsFiles(active: Target) {
    return (
      !this.conversation(active.address)?.sessionCheck &&
      active.status !== "blocked" &&
      !this.answer &&
      (!this.waitingForChoice(active) || Boolean(this.entryOf(active.address)?.termParsed?.meta?.picker))
    );
  }

  filesTarget(active: Target | null) {
    return this.isConversationTarget(active) && this.isChatShown() && this.acceptsFiles(active)
      ? { address: active.address, cwd: active.cwd ?? null, on: machineOf(active.address) }
      : null;
  }

  syncFilesPanel(active: Target | null, cx: Context) {
    if (!this.publishesToFiles()) return;
    const want = this.filesTarget(active);
    const have = shared(CHAT_KEY);
    if (want?.address !== field(have, "address") || want?.cwd !== field(have, "cwd") || want?.on !== field(have, "on")) {
      // setShared re-renders every mod, so it waits until this frame is drawn.
      cx.timer.after(0, () => {
        const current = this.active();
        if (current?.address !== active?.address || current?.cwd !== active?.cwd) return;
        setShared(CHAT_KEY, this.filesTarget(current));
      });
    }
    const request = shared(MENTION_KEY);
    if (!active || !isRecord(request) || typeof request.id !== "string" || !request.id || request.id === this.handledMention) return;
    this.handledMention = request.id;
    const current = want ? this.draftContextOwner(active) : null;
    const target = { address: active.address, cwd: active.cwd ?? null, machine: machineOf(active.address) };
    cx.timer.after(0, (cx) => {
      if (field(shared(MENTION_KEY), "id") === request.id) setShared(MENTION_KEY, null);
      if (!current?.()) return;
      const text = panelMention(request, target, Date.now());
      if (text) this.insertMention(text, cx);
    });
  }

  insertMention(file: string | Suggestion, cx: Context, token?: Mention) {
    const active = this.currentTarget();
    if (!active) return;
    const draft = this.composer.value();
    const text = typeof file === "string" ? file : file.dispatch;
    const { start, end: selectedEnd } = token ?? this.composer.selected_range();
    const end = token && typeof file !== "string" ? completionEnd(draft, token, file.name) : selectedEnd;
    const lead = !token && start > 0 && !/\s$/u.test(draft.slice(0, start)) ? " " : "";
    const after = draft.slice(end);
    const space = /^[^\S\r\n]/u.test(after);
    const pad = !after || (!token && !/^[\s\p{P}]/u.test(after));
    if (token) this.composer.set_selected_range({ start, end });
    this.composer.replace(lead + text + (pad ? " " : ""));
    if (space) {
      // Undo selects the replaced range. Keep the separator outside that edit.
      const caret = start + lead.length + text.length + 1;
      this.composer.set_selected_range({ start: caret, end: caret });
    }
    this.dismissMention(this.mentionTrigger(), true);
    this.composer.focus();
    this.saveCurrentDraft();
    cx.notify();
  }

  handleCommand(cmd: string, cx: Context) {
    const slash = this.#insertedSlash;
    if (cmd.startsWith("command-ready-")) {
      const input = cmd.slice("command-ready-".length);
      if (input === this.#slashTransfer?.overlay || input === slash?.overlay) DrawerBar.enter(input, cx);
      return;
    }
    if (slash && cmd === "command-cancelled-" + slash.overlay) this.#insertedSlash = null;
    if (slash && cmd === "command-closed-" + slash.overlay && !slash.pending) {
      cx.spawn(async (cx) => {
        slash.pending = slash.clear(cx, () => this.#insertedSlash === slash).catch(() => false);
        cx.notify();
        await slash.pending;
        if (this.#insertedSlash !== slash) return;
        this.#insertedSlash = null;
        if (this.currentAddress !== slash.address) return;
        this.fastPollUntil = Math.max(this.fastPollUntil, Date.now() + 1000);
        this.refresh(cx);
        cx.notify();
      });
      return;
    }
    if (cmd === "sync-draft") {
      if (!this.isTogglePart && this.currentAddress && this.draftStore.changed(this.currentAddress)) cx.notify();
      return;
    }
    const transfer = this.#slashTransfer;
    if (transfer && (cmd === "command-entered-" + transfer.overlay || cmd === "command-cancelled-" + transfer.overlay)) {
      // The composer can still receive text while the terminal dialog mounts.
      if (transfer.target && cmd === "command-entered-" + transfer.overlay) return;
      this.#slashTransfer = null;
      if (cmd === "command-entered-" + transfer.overlay && transfer.current()) this.finishDraft(transfer.address, transfer.value);
      cx.notify();
      return;
    }
    // Open Terminal targets the layout controller even while the overlay that
    // issued it is closing. All other commands belong to the frontmost chat.
    const dialog = commandDialogs.at(-1);
    if (dialog && dialog !== this && cmd !== "terminal") return;
    if (cmd.startsWith("restore-editor-")) {
      if (
        this.currentAddress &&
        this.editorFocus.accepts("agent-chat", cmd, this.currentAddress) &&
        this.isChatShown() &&
        window()?.active !== false &&
        this.active()?.address === this.currentAddress
      )
        this.focusEditor();
      return;
    }
    if (this.isTogglePart) {
      if (["toggle", "terminal"].includes(cmd)) this.switchStack(cmd, cx);
      else if (cmd === "slash") this.typeIntoShownTerminal("/", cx);
    } else if (cmd === "focus") {
      if (this.isChatShown() && window()?.active !== false) this.focusEditor();
      cx.notify();
    } else if (cmd === "slash") {
      this.startCommand(this.active(), cx);
    } else if (cmd === "toggle" && !props()?.stack) {
      this.openUnderlyingTerminal(this.active());
      cx.notify();
    }
  }

  liveData() {
    return this.frameSnapshot ?? liveSnapshot({ spaces, panes, terminals, agents, focused });
  }

  buildTargetRecord(address: string, live = this.liveData()) {
    return this.withChild(targetRecord(live, address));
  }

  childOf(target: Target) {
    return target.launcher && this.agentChild?.key === launcherKey(target) && this.agentChild.pid
      ? { pid: this.agentChild.pid, launcher: target.launcher }
      : null;
  }

  withChild(target: Target | null) {
    if (!target) return null;
    const child = this.childOf(target);
    if (child) {
      target.app = child.launcher.app;
      if (child.launcher.unreported) target.program = claudeProgram(this.liveData().terminals);
      target.processId = child.pid;
      if (this.agentChild?.argv?.length) target.foregroundArgv = this.agentChild.argv;
    }
    return target;
  }

  resolveActiveTarget() {
    const selection = resolveActive(this.liveData(), props()?.terminal ?? null);
    selection.active = this.withChild(selection.active);
    return selection;
  }

  active() {
    return this.resolveActiveTarget().active;
  }

  selectSplitPane(tabId: string | null, address: string, cx: Context) {
    const { active, activeTabId, tabPanes } = this.resolveActiveTarget();
    if (!tabId || activeTabId !== tabId || !tabPanes.some((p) => p.address === address)) return;
    if (this.pendingSplit === address || (!this.pendingSplit && active?.address === address)) {
      if (this.currentAddress === address && active?.address === address) this.focusEditor(active);
      return;
    }
    // The mouse release and typed text can both arrive before pane.focus publishes the new split.
    const target = this.buildTargetRecord(address);
    if (this.currentAddress && this.isConversationTarget(target) && this.preferredChild(target) === "chat") {
      this.pendingSplit = address;
      this.switchTarget(address, cx, true);
      const conv = this.conversation(address);
      const entry = conv?.identity === harnessIdentity(target) ? conv?.entry : null;
      this.syncAnswer(target, entry?.termParsed?.controlEpoch === controlEpoch(target) ? entry : null);
      if (this.answer) this.answerEditor.focus();
      else if (target.status === "blocked" || this.focusChoice(target)) this.handle.focus();
      else this.composer.focus();
    }
    run("pane.focus", { terminal: address });
  }

  switchTarget(nextAddr: string | null, cx: Context, immediate = false) {
    if (this.currentAddress === nextAddr) return;
    this.pendingSlash = null;
    this.scrollSettleGen++;
    this.rememberReadingPosition();
    this.saveCurrentDraft();
    this.quoteSelection = null;
    this.previousAddress = this.currentAddress;
    const previous = this.conversation(this.previousAddress);
    if (previous) this.activityReaders.get(previous)?.forEach((reader) => reader.release());
    this.currentAddress = nextAddr;
    if (nextAddr && (this.composerFocused || this.answerFocused))
      this.editorFocus.focus("agent-chat", nextAddr, this.answerFocused ? "answer" : "composer");
    const conv = this.conversation(nextAddr);
    if (conv?.session) this.cacheLater(conv, cx);
    this.openTerminalOutput = null;
    this.outputSnapshot = null;
    this.restorePosition = this.readingPositions.get(nextAddr) ?? null;
    this.restoreEditor(this.composer, this.draftStore.draft(nextAddr), immediate ? undefined : cx);
    this.highlightedCommand = null;
    this.#dismissedTrigger = null;
    this.#pendingCompletion = null;
    this.stickToBottom = !this.restorePosition;
    this.pendingScrollBottom = this.stickToBottom;
    this.scrollLockUntil = Date.now() + 900;
    this.rowHeights.clear();
    this.lastRowCount = 0;
    this.lastSeenSeq = null;
  }

  syncDraftSession(cx: Context, replaced = false) {
    const address = this.currentAddress;
    const conv = this.conversation(address);
    if (!address || !conv) return;
    const pending = conv.sessionCheck;
    const session = pending
      ? null
      : (conv.session?.id ?? (conv.reset ? conv.freshDraftId : conv.lookup?.noSession ? null : conv.lastResolvedSession));
    const identified = session || conv.reset || conv.screen?.parsed.meta.fresh;
    if (!identified && !replaced && !pending && !conv.lookup?.ambiguous) return;
    const agent = identified && !pending ? conv.agentKey : null;
    const previous = this.draftStore.owner(address);
    const next = draftOwner(address, agent, session);
    const reset = this.resetCommand;
    if (previous === next) {
      if (reset?.conv === conv && (reset.epoch !== conv.epoch || (conv.screen?.parsed.meta.fresh && !conv.sending)))
        this.resetCommand = null;
      return;
    }
    this.resetCommand = null;
    this.saveCurrentDraft();
    if (this.answer?.address === address) {
      this.saveAnswer();
      this.answer = null;
    }
    this.answerScreen = null;
    this.pendingSlash = null;
    this.#pendingCompletion = null;
    this.#dismissedTrigger = null;
    this.highlightedCommand = null;
    // The fresh screen and the write acknowledgement can arrive in either order.
    if (
      reset?.conv === conv &&
      reset.epoch + 1 === conv.epoch &&
      conv.freshAt !== null &&
      conv.freshAt <= reset.until &&
      (conv.reset || conv.startedHere) &&
      !pending &&
      previous !== address &&
      previous === reset.owner &&
      (this.#draftSnapshot?.value || this.#draftSnapshot?.images?.length) &&
      !this.#draftSnapshot.unconfirmed &&
      !this.draftStore.changed(address)
    )
      this.draftStore.continueMessage(previous, next);
    this.draftStore.bind(address, agent, session, conv.startedHere, conv.freshDraftId);
    const draft = this.draftStore.draft(address);
    if (
      this.composer.value() !== (draft?.value ?? "") ||
      !sameImages(draft?.images, this.#draftSnapshot?.images) ||
      draft?.unconfirmed !== this.#draftSnapshot?.unconfirmed ||
      draft?.range?.start !== this.#draftSnapshot?.range?.start ||
      draft?.range?.end !== this.#draftSnapshot?.range?.end
    )
      this.restoreEditor(this.composer, draft, cx);
  }

  updateEditorAfterRender(cx: Context, update: (cx: Context) => void) {
    // Herdr can deliver keystrokes between two zero-delay callbacks.
    if (this.#editorUpdates.push(update) > 1) return;
    cx.timer.after(0, (cx) => {
      for (const apply of this.#editorUpdates.splice(0)) apply(cx);
    });
  }

  restoreEditor(editor: Editor, draft: Draft | null, cx?: Context) {
    this.#restoring.delete(editor);
    if (editor === this.composer) {
      this.#draftSnapshot = draft;
      this.resetCommand = null;
    }
    editor.set_value(draft?.value ?? "");
    if (!draft) return;
    const range = draft.range ?? { start: draft.value.length, end: draft.value.length };
    if (!cx) return editor.set_selected_range(range);
    // Herdr rejects set_selected_range during render. A late blur can report the reset caret before this task runs.
    this.#restoring.set(editor, draft);
    this.updateEditorAfterRender(cx, (cx) => {
      if (this.#restoring.get(editor) !== draft) return;
      this.#restoring.delete(editor);
      if (editor.value() !== draft.value) return;
      editor.set_selected_range(range);
      cx.notify();
    });
  }

  trackFullSelection() {
    const draft = this.#draftSnapshot;
    if (!draft?.value || this.answer) return;
    // Windows can deliver the replacement text without a slash keydown.
    if (selectedAll(draft) !== selectedAll(draft, this.composer.selected_range())) this.saveCurrentDraft();
  }

  saveCurrentDraft() {
    if (!this.currentAddress) return;
    const value = this.composer.value();
    if (this.#restoring.get(this.composer)?.value === value) return;
    const range = this.composer.selected_range();
    const previous = this.#draftSnapshot;
    if (!previous?.value && !value && !previous?.images?.length) return;
    if (
      previous?.value === value &&
      (this.draftStore.changed(this.currentAddress) || (previous.range?.start === range?.start && previous.range?.end === range?.end))
    )
      return;
    this.draftStore.beginInput(this.currentAddress);
    this.#draftSnapshot =
      previous?.value === value ? { ...previous, range } : { value, range, ...(previous?.images && { images: previous.images }) };
    this.draftStore.saveMessage(this.currentAddress, this.#draftSnapshot);
  }

  finishDraft(addr: string, submitted: string) {
    if (this.draftStore.changed(addr)) return;
    this.draftStore.beginInput(addr);
    if (this.currentAddress === addr) {
      if (this.composer.value() === submitted) {
        this.composer.set_value("");
        this.draftStore.saveDraft(addr, "", null);
        this.#draftSnapshot = { value: "", range: this.composer.selected_range() };
      }
    } else if (this.draftStore.draft(addr)?.value === submitted) {
      this.draftStore.saveDraft(addr, "", null);
    }
  }

  switchDraft(address: string, owner: string, cx: Context) {
    if (this.currentAddress !== address || this.draftStore.owner(address) !== owner || this.answer || this.commandBusy(address)) return;
    this.saveCurrentDraft();
    const draft = this.draftStore.switchDraft(address);
    this.restoreEditor(this.composer, draft);
    this.sendErrors.delete(address);
    this.pendingSlash = null;
    this.#pendingCompletion = null;
    this.dismissMention();
    this.composer.focus();
    cx.notify();
  }

  saveAnswer() {
    if (!this.answer || this.#restoring.get(this.answerEditor)?.value === this.answerEditor.value()) return;
    this.draftStore.saveAnswer(this.answer.address, this.answer, this.answerEditor.value(), this.answerEditor.selected_range());
  }

  syncAnswer(active: Target | null, entry: Entry | null, cx?: Context) {
    const addr = active?.address;
    const previous = this.answer;
    const early = previous?.earlyPi;
    const pending = pendingBlockedRequest(active, entry);
    const checkingSession = this.conversation(addr)?.sessionCheck;
    // Pi can display a tool's question before the blocked report increments the turn.
    const confirming =
      early &&
      previous.address === addr &&
      active?.processId === early.pid &&
      active.status === "blocked" &&
      active.statusKind === "question" &&
      (active.turn === early.turn || active.turn === early.turn + 1) &&
      !checkingSession &&
      !entry?.error &&
      !this.sendingAnswers.has(addr);
    if (confirming && pending) return;
    const verified = !checkingSession && entry?.termParsed && !entry.error && !entry.termParsed.retryControls && !pending;
    const prompt = verified ? (entry.termParsed?.meta ?? null) : null;
    const scope = questionDraftScope(active, prompt);
    const key = scope?.key ?? null;
    const editable = hasAnswerField(prompt) && Boolean(key);
    const screen = { address: addr, key, verified: Boolean(verified), editable };
    if (confirming && scope && questionDraftScope({ ...active, turn: early.turn }, prompt)?.key === previous.key) {
      this.saveAnswer();
      if (this.draftStore.rekeyAnswer(addr, previous.key, scope)) {
        this.answer = { ...previous, ...scope, earlyPi: null };
        this.answerScreen = screen;
        return early.prompt;
      }
    }
    if (
      this.answerScreen?.address === addr &&
      this.answerScreen?.key === key &&
      this.answerScreen?.verified === Boolean(verified) &&
      this.answerScreen?.editable === editable
    )
      return;
    this.saveAnswer();
    this.answer = null;
    this.answerScreen = screen;
    // A missing snapshot (e.g. initial load or failed remote read) cannot
    // establish that the CLI dismissed a question.
    if (!addr) return;
    const recovered = verified && this.draftStore.recoverAnswers(addr, scope, this.sendingAnswers.get(addr));
    if (recovered) this.restoreEditor(this.composer, recovered, cx);
    if (!editable || !scope) return;
    const draft = this.draftStore.validDraft(this.draftStore.answers(addr).find((answer) => answer.key === key));
    this.restoreEditor(this.answerEditor, draft, cx);
    const earlyPi =
      prompt?.approvalKind === "pi-answer" && active?.status !== "blocked" && active?.turn != null && active.processId
        ? { turn: active.turn, pid: active.processId, prompt }
        : null;
    this.answer = { address: addr, ...scope, editor: this.answerEditor, earlyPi };
  }

  finishAnswer(answer: Answer, submitted: string) {
    if (this.answer?.address === answer.address && this.answer.key === answer.key) this.saveAnswer();
    const saved = this.draftStore.answers(answer.address).find((a) => a.key === answer.key);
    if (saved?.value !== submitted) return;
    this.draftStore.saveAnswer(answer.address, answer, "", null);
    if (this.answer?.address === answer.address && this.answer.key === answer.key) this.answerEditor.set_value("");
  }

  rememberReadingPosition(evenAtEnd = false) {
    const addr = this.currentAddress;
    if (!addr || this.restorePosition) return;
    this.readingPositions.delete(addr);
    const entry = this.entryOf(addr);
    if ((!evenAtEnd && this.stickToBottom) || !entry?.messages?.length || !entry.sessionId) return;
    const zoom = this.rowLayout.zoom;
    // ScrollHandle has already adopted the new zoom when size callbacks
    // arrive. The row heights still belong to the preceding layout.
    const offset = (this.scroll.offset().y * this.zoom) / zoom;
    const row = locateMessage(transcriptRows(entry.messages), this.rowHeights, offset, zoom, entry.hasEarlier);
    if (!row) return;
    this.readingPositions.set(addr, {
      sessionId: entry.sessionId,
      messageId: row.id,
      ...(row.sourceId && { sourceId: row.sourceId }),
      within: offset - row.top,
      height: (this.rowHeights.get(row.id) ?? 0) / zoom,
      viewport: this.scroll.viewport_size().height,
      layoutRevision: this.layoutRevision,
    });
  }

  isNearBottom() {
    return nearBottom(this.scroll);
  }

  syncScroll() {
    if (this.restorePosition || Date.now() <= this.scrollLockUntil) return;
    this.stickToBottom = this.isNearBottom();
    if (!this.stickToBottom) this.rememberReadingPosition();
  }

  needsMoreRows() {
    if (
      this.activityScroll != null &&
      Math.abs(this.scroll.offset().y - this.activityScroll) > Math.max(80, this.scroll.viewport_size().height / 3)
    )
      return true;
    if (!this.rowWindow || this.stickToBottom || this.restorePosition) return false;
    const top = this.scroll.offset().y;
    const height = this.scroll.viewport_size().height;
    return top < this.rowWindow.above + height / 2 || top + height * 1.5 > this.rowWindow.below;
  }

  checkRowWindow(cx: Context) {
    if ((!this.rowWindow && this.activityScroll == null) || this.windowCheckScheduled) return;
    this.windowCheckScheduled = true;
    cx.timer.after(0, (cx) => {
      this.windowCheckScheduled = false;
      if (this.needsMoreRows()) cx.notify();
    });
  }

  scrollToBottomNow(addr = this.currentAddress) {
    if (!addr || this.lastRowCount <= 0) return;
    this.scroll.scroll_to_item(this.lastRowCount - 1);
  }

  scheduleScrollSettle(cx: Context, addr: string | null) {
    const gen = ++this.scrollSettleGen;
    for (const delay of [90, 260]) {
      cx.timer.after(delay, (cx) => {
        if (
          gen !== this.scrollSettleGen ||
          this.currentAddress !== addr ||
          !this.stickToBottom ||
          this.lastRowCount <= 0 ||
          !this.isChatShown()
        ) {
          return;
        }
        if (!this.isNearBottom()) {
          this.scrollToBottomNow(addr);
          cx.notify();
        }
      });
    }
  }

  measureMessage(id: string, size: Size, cx: Context) {
    this.pendingRowSizes.delete(id);
    const reserved = this.rowWindow?.visible.get(id);
    if (reserved === undefined || reserved * this.zoom - size.height <= this.viewportHeight / 2) {
      this.handleRowSizeChange(id, size, cx);
      return;
    }
    // A remounted TextView reports only the surrounding controls until its Markdown layout is ready.
    this.pendingRowSizes.set(id, size);
    const addr = this.currentAddress;
    const session = this.entryOf(addr)?.sessionId;
    cx.timer.after(200, (cx) => {
      if (this.pendingRowSizes.get(id) !== size) return;
      this.pendingRowSizes.delete(id);
      if (this.currentAddress !== addr || this.entryOf(addr)?.sessionId !== session || !this.rowWindow?.visible.has(id)) return;
      this.handleRowSizeChange(id, size, cx);
      cx.notify();
    });
  }

  handleRowSizeChange(rowKey: string, size: Size, cx: Context) {
    const prevH = this.rowHeights.get(rowKey);
    const reflow = this.rowLayout.width !== size.width || this.rowLayout.zoom !== this.zoom;
    if (!reflow && prevH !== undefined && Math.abs(prevH - size.height) < 0.5) return;
    if (prevH !== undefined && this.currentAddress && !this.stickToBottom && !this.restorePosition) {
      // GPUI clamps the old offset before reporting sizes. Markdown can report another height on the following frame.
      const settling = Date.now() < this.scrollLockUntil;
      if ((reflow || this.rowWindow) && (!this.readingPositions.has(this.currentAddress) || (!settling && !this.isNearBottom())))
        this.rememberReadingPosition();
      if (reflow || settling || this.rowWindow) this.restorePosition = this.readingPositions.get(this.currentAddress) ?? null;
    }
    if (reflow) {
      this.rowLayout = { width: size.width, zoom: this.zoom };
      this.layoutRevision++;
    }
    this.rowHeights.set(rowKey, size.height);
    this.checkRowWindow(cx);
    if (!this.followAfterResize() && !this.restorePosition) return;
    if (!cx?.timer?.after) {
      cx.notify();
      return;
    }
    if (this.rowSizeNotifyScheduled) return;
    this.rowSizeNotifyScheduled = true;
    cx.timer.after(0, (cx) => {
      this.rowSizeNotifyScheduled = false;
      this.followAfterResize();
      cx.notify();
    });
  }

  followAfterResize() {
    const address = this.currentAddress;
    if (!this.stickToBottom || this.lastRowCount <= 0 || !address || !this.entryOf(address)) return false;
    this.scrollToBottomNow(address);
    return true;
  }

  handleViewportSizeChange(size: Size, cx: Context) {
    if (Math.abs(this.viewportHeight - size.height) < 0.5) return;
    this.viewportHeight = size.height;
    if (this.followAfterResize() || this.renderedComposerControls?.draft || this.rowWindow || this.activityScroll != null) cx.notify();
  }

  handleScrollWheel(e: ScrollWheelEvent, cx: Context) {
    this.readingPositions.delete(this.currentAddress);
    if (scrollWheel(this, e?.delta_lines?.y ?? e?.delta?.y ?? 0)) cx.notify();
    this.checkRowWindow(cx);
  }

  isChatShown() {
    if (checking() || window()?.visible === false) return false;
    const stackId = props()?.stack;
    return !stackId || findNode(layout(), stackId)?.active === "chat";
  }

  maybeMarkSeen(active: Target, cx: Context) {
    if (!active || active.status !== "done") return;
    const addr = active.address;
    const epoch = controlEpoch(active);
    const visible = () => {
      const entry = this.entryOf(addr);
      const dialog = commandDialogs.at(-1);
      return (
        (!dialog || dialog === this) &&
        this.currentAddress === addr &&
        this.stickToBottom &&
        this.lastRowCount > 0 &&
        !this.pendingScrollBottom &&
        entry &&
        !entry.pendingHistory &&
        !entry.error &&
        window()?.active !== false &&
        this.isChatShown() &&
        this.scroll.viewport_size().height > 0 &&
        this.isNearBottom()
      );
    };
    const conv = this.conversation(addr);
    if (!conv || conv.markingSeen || conv.seenEpoch === epoch || !visible()) return;

    conv.markingSeen = true;
    cx.spawn(async () => {
      try {
        const res = await hc(["get", addr, "--json"]);
        const current = this.active();
        if (res.code !== 0 || !res.stdout || current?.address !== addr || controlEpoch(current) !== epoch || !visible()) return;
        const g = JSON.parse(res.stdout);
        const turn = g?.turn;
        if (
          !Number.isSafeInteger(turn) ||
          (active.turn != null && turn !== active.turn) ||
          (active.processId != null && (g.foreground?.pid ?? g.pid) !== (active.launcher?.pid ?? active.processId))
        )
          return;
        if (String(g.labels?.["herdr.seen"] ?? "") !== String(turn)) {
          const marked = await hc(["label", addr, `herdr.seen=${turn}`]);
          if (marked.code !== 0) return;
        }
        conv.seenEpoch = epoch;
      } catch {
        // Best-effort seen sync; ignore transient hc failures.
      } finally {
        conv.markingSeen = false;
      }
    });
  }

  conversation(addr: string | null | undefined) {
    return addr ? this.store.get(addr) : null;
  }

  entryOf(addr: string | null | undefined) {
    return this.store.get(addr)?.entry ?? null;
  }

  liveTargetOf(conv: Conversation) {
    if (!conv?.alive) return null;
    const target = this.buildTargetRecord(conv.address);
    return target && harnessIdentity(target) === conv.identity && this.isConversationTarget(target) ? target : null;
  }

  pollInterval(active: Target | null) {
    const fast = active?.status === "working" || active?.status === "blocked" || Date.now() < this.fastPollUntil;
    return fast ? POLL_ACTIVE_MS : POLL_IDLE_MS;
  }

  schedulePoll(cx: Context, delay: number | null = null) {
    const active = this.active();
    const interval = delay ?? this.pollInterval(active);
    const due = Date.now() + interval;
    if (this.pollDue && this.pollDue <= due + 20) return;
    this.pollDue = due;
    const gen = ++this.pollGen;
    cx.timer.after(interval, (cx) => {
      if (gen !== this.pollGen) return;
      this.pollDue = 0;
      if (!this.isChatShown()) {
        this.paused = true;
        return;
      }
      this.tick(cx);
      this.schedulePoll(cx);
    });
  }

  tick(cx: Context) {
    const active = this.currentTarget();
    if (!active) return;
    const conv = this.conversation(active.address);
    if (!conv) return;
    this.maybeMarkSeen(active, cx);

    if (conv.sending && !conv.sending.delayed && Date.now() - conv.sending.start >= 2500) {
      conv.sending.delayed = true;
      cx.notify();
    }
    const wasFollowing = this.stickToBottom;
    if (conv.entry) this.syncScroll();
    if (wasFollowing !== this.stickToBottom || this.needsMoreRows()) cx.notify();
    else if (this.pillKey(active) !== this.liveDrawn.pill) cx.notify(this.livePill);
    this.sync.pollScreen(conv, active, cx);
    this.prefetchHidden(cx);
  }

  prefetchHidden(cx: Context) {
    if (this.prefetching || checking() || props()?.overlay) return;
    const live = this.liveData();
    this.store.pruneClosed(live.terminals, this.currentAddress);
    for (const term of live.terminals) {
      if (term.address === this.currentAddress || !this.store.canPrefetch(term.address)) continue;
      const target = this.buildTargetRecord(term.address, live);
      if (!target?.isAgent || !this.isConversationTarget(target)) continue;
      const { conv } = this.store.sync(target);
      if (!conv?.agentKey || conv.prefetchedSeq === target.seq) continue;
      conv.prefetchedSeq = target.seq;
      this.prefetching = true;
      cx.spawn(async (cx) => {
        try {
          await this.sync.prefetch(conv, target, cx);
        } finally {
          this.prefetching = false;
        }
      });
      return;
    }
  }

  /**
   * Render may neither notify, which a synchronous view read does, nor spawn:
   * a task started during render never resumes after its first await.
   */
  refreshAfterRender(cx: Context, resume = false) {
    cx.timer.after(0, (cx) => {
      const conv = resume ? this.conversation(this.currentAddress) : null;
      if (conv && this.isChatShown()) this.sync.resume(conv, cx);
      this.refresh(cx, false);
    });
  }

  refresh(cx: Context, force = false) {
    if (!this.isChatShown()) return;
    const active = this.active();
    if (!this.isConversationTarget(active)) return;
    const conv = this.conversation(active.address);
    if (!conv) return;
    this.sync.pollScreen(conv, active, cx, true);
    if (force) this.sync.requestRead(conv, cx, true);
  }

  conversationChanged(conv: Conversation, cx: Context, kind: string) {
    if (kind === "session-switched") {
      this.outputReaders.delete(conv);
      this.activityReaders.delete(conv);
    }
    if (kind !== "screen" && kind !== "live") this.cacheLater(conv, cx);
    if (conv.address !== this.currentAddress) return;
    if (kind === "live") {
      if (this.outputKey(this.active()) !== this.liveDrawn.output) cx.notify(this.liveOutput);
      return;
    }
    if (kind === "session-switched") {
      conv.readingPosition = null;
      this.restorePosition = null;
      this.rowHeights.clear();
      this.quoteSelection = null;
    }
    if (kind === "session-switched" || (this.stickToBottom && !this.restorePosition)) return this.followLatest(cx);
    cx.notify();
  }

  cacheLater(conv: Conversation, cx: Context) {
    if (!this.transcripts) return;
    if (!conv.session) {
      this.cacheDirty.delete(conv);
      return this.transcripts.save(conv);
    }
    const shown = conv.address === this.currentAddress;
    if (shown) this.cacheDirty.delete(conv);
    if (!this.cacheDirty.has(conv)) this.cacheDirty.set(conv, shown);
    if (this.cacheScheduled) return;
    this.cacheScheduled = true;
    cx.timer.after(3000, () => {
      this.cacheScheduled = false;
      this.flushCache();
    });
  }

  flushCache() {
    for (const [conv, shown] of this.cacheDirty) this.transcripts.save(conv, shown);
    this.cacheDirty.clear();
    for (const conv of this.store.byAddress.values()) {
      if (conv.address !== this.currentAddress && conv.address !== this.previousAddress) conv.compactHistory();
    }
  }

  waitingForChoice(active: Target | null) {
    if (!active) return false;
    const conv = this.conversation(active.address);
    if (conv?.redrawing) return true;
    const entry = this.entryOf(active.address);
    if (pendingBlockedRequest(active, entry)) return true;
    const meta = entry?.termParsed?.meta;
    if (meta?.picker?.kind === "copilot-command" && !meta.approvalKind && (conv?.sending || this.resetPending(conv))) return false;
    const slash = this.#insertedSlash;
    if (
      meta?.picker?.kind === "terminal-only" &&
      !meta.approvalKind &&
      slash?.pending &&
      slash.address === active.address &&
      slash.ownsSlash(conv?.screen?.controlScreen)
    )
      return false;
    return Boolean(meta?.picker || (meta?.approvalKind && meta.approvalKind !== "unknown" && !hasAnswerField(meta)));
  }

  canDismissSuggestion(active: Target, browse = false) {
    return (
      !this.answer &&
      !this.conversation(active.address)?.redrawing &&
      grokSuggestion(this.entryOf(active.address)?.termParsed?.meta, active.status) != null &&
      (browse || canDismissGrokSuggestion(this.composer.value()))
    );
  }

  actionSnapshot(target: Target, prompt?: Prompt | null): Request;
  actionSnapshot(target: Target | null, prompt?: Prompt | null): Request | null;
  actionSnapshot(target: Target | null, prompt: Prompt | null = null): Request | null {
    if (!target) return null;
    const addr = target.address;
    const terminal = this.liveData().terminals.find((term) => term.address === addr);
    const pid = terminal?.foreground?.pid ?? target.processId ?? terminal?.pid;
    const fgName = terminal?.foreground?.name;
    const fgArgv = terminal?.foreground?.argv;
    const agentKey = detectFirstClassAgent(target, { fgName, fgArgv });
    const child = this.childOf(target);
    const conv = this.conversation(addr);
    const sessionless =
      agentKey === "pi" &&
      conv?.lookup?.noSession &&
      !conv.lookup.ambiguous &&
      !conv.lastResolvedSession &&
      !conv.session &&
      !conv.entry?.sessionId &&
      launchSessionOptions(agentKey, child ? target.foregroundArgv : fgArgv).piNoSession;
    return {
      address: addr,
      app: target.app || target.program?.key || agentKey,
      agentKey,
      sessionId: conv?.entry?.sessionId ?? (agentKey === "grok" && conv?.reset ? conv.freshDraftId : null),
      sessionSlot: conv?.entry?.termParsed?.meta.sessionSlot,
      copilotStatusLine: conv?.copilotStatusLine,
      sessionlessEpoch: sessionless ? conv.epoch : undefined,
      foregroundProgram: foregroundProgram(fgName, fgArgv),
      windowsGrok: agentKey === "grok" && (child?.launcher.kind === "cmd" || windowsAgent("grok", fgName, fgArgv?.[0])),
      ...(child ? { child } : {}),
      pid,
      createdMs: terminal?.created_ms,
      turn: terminal?.turn,
      state: terminal?.report?.state ?? target.status,
      // Desktop and core can report different timestamps for the same idle turn.
      // The view clock is compared here; the core clock inside sendVerifiedAction.
      identity: terminal?.identity,
      viewStatusMs: terminal?.status_ms,
      prompt,
      expectPicker: Boolean(prompt?.picker),
      beforeReset: conv?.reset?.baseline,
    };
  }

  isActionTarget(snapshot: Request | null) {
    if (!snapshot || this.conversation(snapshot.address)?.sessionCheck) return false;
    const target = this.active();
    const current = this.actionSnapshot(target);
    return (
      current !== null &&
      this.currentAddress === snapshot.address &&
      target?.address === snapshot.address &&
      (snapshot.turn == null || current?.turn == null || snapshot.turn === current.turn) &&
      (snapshot.viewStatusMs == null || snapshot.viewStatusMs === current?.viewStatusMs) &&
      (snapshot.pid == null || snapshot.pid === current.pid) &&
      snapshot.child?.pid === current.child?.pid &&
      (snapshot.createdMs == null || snapshot.createdMs === current.createdMs) &&
      (!snapshot.identity || snapshot.identity === current.identity) &&
      (!snapshot.sessionId || snapshot.sessionId === current.sessionId) &&
      (snapshot.sessionSlot == null || snapshot.sessionSlot === current.sessionSlot) &&
      (snapshot.sessionlessEpoch == null || snapshot.sessionlessEpoch === current.sessionlessEpoch) &&
      current.app === snapshot.app &&
      (!snapshot.agentKey || snapshot.agentKey === current.agentKey) &&
      (!snapshot.foregroundProgram || snapshot.foregroundProgram === current.foregroundProgram) &&
      this.isChatShown()
    );
  }

  async verifiedAction(request: Request, action: Action, cx: Context, stillCurrent = () => true) {
    const selected = (snapshot: Request) => stillCurrent() && this.isActionTarget(snapshot);
    const closing = action.kind === "message" && this.#insertedSlash?.address === request.address ? this.#insertedSlash.pending : null;
    if (closing && !(await closing)) throw new Error("Check the command in the terminal before sending. Your draft is saved.");
    const current = () => this.actionSnapshot(this.active());
    if ("text" in action) request = resolveActionRequest(request, action, { selected, current });
    const identify = (app: string | null | undefined, argv?: string[]) =>
      detectFirstClassAgent({ app }, { fgArgv: argv }) ||
      (
        String(app ?? "")
          .toLowerCase()
          .split(/[\\/]/u)
          .pop() ?? ""
      ).replace(/\.(?:exe|cmd)$/i, "");
    let ownerPid = request.child?.pid;
    for (;;) {
      const prepared =
        "text" in action
          ? await prepareMessage(request.windowsGrok ? grokWindowsText(action.text) : action.text, {
              scope: this.deliveries,
              logger: console,
              hc,
              exec,
              writeTextFile,
              pause: (ms) => cx.sleep(ms),
            })
          : null;
      try {
        return await sendVerifiedAction(request, action, {
          selected,
          current,
          identify,
          hc: prepared?.send ?? hc,
          claudeSuggestion,
          press: pressTerminalKeys,
          owner: async (address, launcher) => {
            const child = this.agentChild;
            const owner = await agentOwner(exec, launcher, machineOf(address));
            if (child && this.agentChild === child && request.child && owner?.pid !== request.child.pid) {
              this.agentChild = null;
              cx?.notify();
            }
            if (ownerPid != null && owner?.pid !== ownerPid) return null;
            ownerPid = owner?.pid;
            return owner;
          },
          pause: cx ? (ms) => cx.sleep(ms) : null,
          core: (address) => {
            const term = this.liveData().terminals.find((term) => term.address === address);
            return term ? { ...term, status: term.report ?? null } : null;
          },
          screen: (address, purpose) => (closing && purpose === "source" ? null : this.attachedView(address, purpose)),
        });
      } catch (error) {
        if (!(error instanceof TurnCompletedBeforeSend) || action.kind !== "message" || action.queued) throw error;
        const completed = await waitForCompletedTurn(
          request,
          () => {
            const live = current();
            return live && selected({ ...request, turn: live.turn, viewStatusMs: live.viewStatusMs }) ? live : null;
          },
          (ms) => cx.sleep(ms),
        );
        if (!completed) throw error;
        const next = resolveActionRequest(request, action, { selected, current });
        if (next === request) throw error;
        request = next;
      } finally {
        await prepared?.dispose();
      }
    }
  }

  attachedView(address: string, purpose: ScreenPurpose) {
    const conv = this.conversation(address);
    const term = this.liveData().terminals.find((t) => t.address === address);
    // Reflowed history can differ even when the current editor matches the core.
    if (!conv || !term?.rows || (purpose === "source" && !conv.viewTrust.usable())) return null;
    return readView(terminalRows, address, term.rows, { physical: conv.agentKey === "opencode", padded: purpose === "padded" });
  }

  actionOwner(address: string) {
    const token = this.conversation(address)?.capture();
    return () => !token || token.conv.owns(token);
  }

  sendMessage(cx: Context, answerRequest: Request | null = null) {
    if (!this.currentAddress || this.commandBusy(this.currentAddress)) return;
    const active = this.currentTarget();
    if (!active) return;
    if (this.holdingDraft) {
      this.focusAnswer(cx);
      return;
    }
    if (!answerRequest && this.answer?.earlyPi && active.status === "blocked") {
      // The key can arrive between the status report and its first screen poll.
      const previous = this.answer;
      if (pendingBlockedRequest(active, this.entryOf(active.address))) this.refresh(cx);
      if (previous !== this.answer) return;
      const confirmed = this.syncAnswer(active, this.entryOf(active.address), cx);
      if (!confirmed) return;
      answerRequest = this.actionSnapshot(active, confirmed);
    }
    if (this.waitingForChoice(active) && (answerRequest || !this.canDismissSuggestion(active))) return;

    const reply = answerRequest ?? (this.blockedReply?.address === active.address ? this.blockedReply : null);
    const answer = this.answer;
    if (Boolean(answer) !== hasAnswerField(reply?.prompt) || (answer && answer.address !== active.address)) return;
    const text = (answer?.editor ?? this.composer).value();
    const images = answer ? undefined : this.#draftSnapshot?.images;
    if (!text.trim() && !images?.length) return;
    if (images?.length && (reply || text.trimStart().startsWith("!") || submittedCommand(text.trimStart(), null))) {
      this.sendErrors.set(active.address, imageCommandError);
      cx.notify();
      return;
    }
    // A drawer can own the slash before the underlying composer loses focus.
    const transfer = this.#slashTransfer;
    if (!answer && transfer?.address === active.address && (transfer.target || transfer.current())) {
      const target = editorCommand(text).startsWith(transfer.value) && this.extendCommand();
      if (target && text !== "/" && menuCommand(text, target.agentKey))
        this.runUserAction(
          cx,
          target,
          confirmCommand(text, target.state ?? null, { attached: true, previous: transfer.previous }),
          transfer.overlay,
        );
      return;
    }
    this.pendingSlash = null;
    const rendered = this.messageTarget;
    if (rendered?.address !== active.address || rendered.app !== (active.app || active.program?.key)) {
      this.sendErrors.set(active.address, "The active agent changed. Review the destination and send again.");
      cx.notify();
      return;
    }
    if (active.status === "blocked" && !reply) {
      this.sendErrors.set(active.address, "Waiting for the current request. Your draft is saved.");
      this.refresh(cx, true);
      cx.notify();
      return;
    }
    const addr = active.address;
    const current = this.actionOwner(addr);
    const conv = this.conversation(addr);
    const acceptsImages = images?.length ? this.draftContextOwner(active) : null;
    const command = reply || answer ? null : submittedCommand(text, conv?.agentKey ?? null);
    if (command === "/") return this.startCommand(active, cx);
    const before = this.entryOf(addr);
    if (!reply && before?.termParsed?.meta.piShell && text.trimStart().startsWith("!")) return;
    const release = answer
      ? null
      : this.draftStore.hold(addr, { value: text, range: this.composer.selected_range(), ...(images && { images }) });
    if (!answer && !release) {
      this.sendErrors.set(addr, "Another Chat view is sending a message. Your draft is saved.");
      cx.notify();
      return;
    }
    const origin = command ? commandSource(addr) : undefined;
    let receipt = command || answer || images?.length ? null : this.promptReceipt(addr, text);
    if (answer) {
      this.saveAnswer();
      this.sendingAnswers.set(addr, answer.key);
    }
    this.sendingTo.add(addr);
    this.sendErrors.delete(addr);
    this.fastPollUntil = Date.now() + 9000;
    // The prompt shows and the composer clears now; a failed write takes both back.
    const owner = this.draftStore.owner(addr);
    const reset = resetsConversation(conv?.agentKey ?? null, command);
    this.resetCommand = null;
    const restorePending = () => {
      this.withdrawPrompt(addr, receipt, text, owner, false, images);
      release?.();
    };
    if (!answer) {
      this.pendingDrafts.add(restorePending);
      if (receipt) this.recordSentPrompt(addr, text, cx, receipt);
      this.finishDraft(addr, text);
    }
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        let message = command ?? text;
        if (images?.length && acceptsImages) {
          const allowed = () => current() && acceptsImages() && this.pendingDrafts.has(restorePending);
          const files = [];
          for (const item of images) {
            const path = imageFile(appHome(), item.name);
            if (!(await fs.exists(path))) throw new Error(missingImage);
            files.push({ image: item, path: await this.attachmentPath(addr, path, allowed) });
          }
          if (!allowed()) throw new Error("The conversation changed while attaching images.");
          message = imagePrompt(this.draftStore.storage, conv?.agentKey ?? null, text, files);
          receipt = this.promptReceipt(addr, message);
          this.recordSentPrompt(addr, message, cx, receipt);
        }
        const action: Action = { kind: reply ? "reply" : "message", text: message };
        if (conv && reset)
          action.beforeSubmit = () => {
            const pending = { ...conv.capture(), owner, until: Date.now() + RESET_WAIT_MS };
            this.resetCommand = pending;
            const checkReset = (cx: Context) => {
              if (this.resetCommand !== pending) return;
              const screen = conv.screen;
              const live = screen?.controlScreen;
              if (
                conv.agentKey === "claude" &&
                (screen?.status === "working" || screen?.parsed.meta.claudeInterrupt) &&
                live?.includes("❯ " + command + "\n  ⎿  Queued · ") &&
                live.includes("❯\u00a0Press up to edit queued")
              ) {
                pending.until = Date.now() + RESET_WAIT_MS;
                cx.timer.after(RESET_WAIT_MS, checkReset);
              } else cx.notify();
            };
            cx.timer.after(RESET_WAIT_MS, checkReset);
          };
        const res = await this.verifiedAction(
          reply || rendered,
          action,
          cx,
          () => current() && (!answer || (this.answer?.address === addr && this.answer.key === answer.key)),
        );
        if (res.code !== 0) throw new Error((res.stderr || res.stdout || "Failed to send message").trim());
        if (!current()) return;
        if (receipt && receipt.owner?.conv.agentKey === "pi" && launchSessionOptions("pi", active.foregroundArgv).piNoSession)
          receipt.piDelivered = true;
        if (answer) {
          this.finishAnswer(answer, text);
          return;
        }
        if (res.commandOpen) this.resetCommand = null;
        if (command && (!reset || res.commandOpen) && this.currentAddress === addr) this.openCommands(active, "", false, origin);
      } catch (e) {
        const sameConversation = current();
        if (this.pendingDrafts.has(restorePending) && (sameConversation || owner !== addr))
          this.withdrawPrompt(addr, receipt, text, owner, sameConversation, images);
        if (!sameConversation) return;
        if (this.resetCommand?.conv === conv) this.resetCommand = null;
        this.sendErrors.set(addr, String(e instanceof Error ? e.message : e));
      } finally {
        release?.();
        this.pendingDrafts.delete(restorePending);
        if (current()) {
          if (answer) {
            this.sendingAnswers.delete(addr);
            if (this.currentAddress === addr) this.answerScreen = null;
          }
          this.sendingTo.delete(addr);
          cx.notify();
          await cx.sleep(80);
          if (current() && this.currentAddress === addr) this.refresh(cx, false);
        }
      }
    });
  }

  openCommands(active: Target | null, typed = "", attached = false, source?: DrawerSource) {
    if (!this.isConversationTarget(active) || props()?.part || checking()) return;
    const conv = this.conversation(active.address);
    if (conv?.sessionCheck) return;
    if (typed && ((this.waitingForChoice(active) && !this.canDismissSuggestion(active, true)) || this.sendingTo.has(active.address)))
      return;
    this.saveCurrentDraft();
    this.pendingSlash = null;
    const overlay = openCommandDrawer(
      active,
      this.bodyWidth / this.zoom,
      this.bodyHeight / this.zoom,
      typed,
      conv?.copilotStatusLine,
      attached,
      source,
    );
    this.#insertedSlash =
      overlay && typed === "/" ? drawerSlash(active.address, overlay, attached, conv?.copilotStatusLine, this.childOf(active)?.pid) : null;
    return overlay;
  }

  resetPending(conv: Conversation | null) {
    const reset = this.resetCommand;
    return reset?.conv === conv && Date.now() < reset.until;
  }

  commandBusy(address: string) {
    const conv = this.conversation(address);
    return !!(this.pendingSplit || conv?.sending || conv?.attaching || conv?.sessionCheck || this.resetPending(conv));
  }

  currentTransfer() {
    const transfer = this.#slashTransfer;
    if (!transfer?.target || !this.composerFocused || !transfer.current() || !this.isActionTarget(transfer.target)) return;
    if (this.active()?.status !== "blocked") return transfer;
  }

  retractCommand(transfer: CommandTransfer) {
    this.#slashTransfer = null;
    this.#insertedSlash = null;
    typeCommand(transfer.address, "", transfer.value);
    closeOverlay(transfer.overlay);
  }

  extendCommand() {
    const transfer = this.currentTransfer();
    if (!transfer) return;
    const value = editorCommand(this.composer.value());
    if (!value.startsWith(transfer.value)) {
      if (!value || !transfer.value.startsWith(value)) return this.retractCommand(transfer);
      transfer.previous = transfer.value;
      if (value === "/")
        this.#insertedSlash ??= drawerSlash(
          transfer.address,
          transfer.overlay,
          true,
          transfer.target?.copilotStatusLine,
          transfer.target?.child?.pid,
        );
    }
    typeCommand(transfer.address, value, transfer.value);
    transfer.value = value;
    return transfer.target;
  }

  startCommand(active: Target | null, cx: Context, automatic = false) {
    if (!this.isConversationTarget(active) || this.commandBusy(active.address)) return;
    const { address } = active;
    if (this.#draftSnapshot?.images?.length) {
      if (!automatic) {
        this.sendErrors.set(address, imageCommandError);
        cx.notify();
      }
      return;
    }
    if (this.#slashTransfer?.address === address && this.#slashTransfer.current()) return;
    const value = this.composer.value();
    const waiting = this.waitingForChoice(active);
    const resumable = () =>
      this.conversation(address)?.redrawing ? undefined : unfinishedCommand(this.entryOf(address)?.termParsed?.meta, active.status);
    const resume = waiting && (!automatic || value === "/") ? resumable() : undefined;
    const dismiss = waiting && resume == null;
    if (dismiss && !this.canDismissSuggestion(active, true)) return;
    const draft = editorCommand(value);
    const target = this.actionSnapshot(active);
    const pending = { address, value: draft || "/", automatic };
    this.pendingSlash = pending;
    const current = this.actionOwner(address);
    const closing = this.#insertedSlash?.address === address && this.#insertedSlash.pending;
    const valid = () =>
      this.pendingSlash === pending &&
      current() &&
      !this.answer &&
      !this.commandBusy(address) &&
      this.isActionTarget(target) &&
      (resume == null || resumable() === resume) &&
      (automatic
        ? this.composerFocused && window()?.active !== false && this.mentionTrigger()?.query === value
        : this.composer.value() === value);
    cx.spawn(async (cx) => {
      let attached: boolean | null;
      try {
        if (automatic) await cx.sleep(220);
        if ((closing && !(await closing)) || !valid()) return;
        if (dismiss) {
          await this.verifiedAction(target, { kind: "grok-command" }, cx, valid);
          if (!valid()) return;
        }
        const check = attachedCommand(address, pending.value, valid, target.copilotStatusLine, target.child?.pid, resume);
        attached = check && (await check);
        if (!valid()) return;
      } catch (error) {
        if (valid()) {
          this.sendErrors.set(address, error instanceof Error ? error.message : String(error));
          cx.notify();
        }
        return;
      } finally {
        if (this.pendingSlash === pending) this.pendingSlash = null;
      }
      if ((automatic || resume != null) && !attached) return;
      if (resume != null) {
        if (this.openCommands(active, "", true) && automatic) this.finishDraft(address, value);
        cx.notify();
        return;
      }
      if (draft && (attached === false || (!attached && ![...draft].every(hcKey)))) {
        this.sendErrors.set(address, "Check the current input in Terminal. Your command is saved.");
        cx.notify();
        return;
      }
      const overlay = this.openCommands(active, attached === false ? "" : pending.value, !!attached);
      if (overlay && draft) this.#slashTransfer = { ...pending, overlay, current, target: automatic ? target : null };
      cx.notify();
    });
  }

  promptReceipt(addr: string, text: string) {
    const conv = this.conversation(addr);
    const prompt =
      conv?.agentKey === "pi"
        ? text.replace(/^(!{1,2})[ \t]+(?=\S)/u, "$1")
        : conv?.agentKey === "codex"
          ? text.replace(/^![ \t]+(?=\S)/u, "!")
          : text;
    const receipt = createPromptReceipt(this.entryOf(addr), prompt, "sent-" + ++this.sendSerial);
    const grid = conv?.screen;
    if (grid?.turn != null && (conv?.agentKey === "pi" || conv?.agentKey === "grok" || conv?.agentKey === "copilot"))
      receipt.terminalTurn = grid.turn + (grid.status === "working" ? 1 : 0);
    return { ...receipt, owner: conv?.capture() ?? null };
  }

  ownsPromptReceipt(addr: string, receipt: OwnedReceipt) {
    const entry = this.entryOf(addr);
    if (entry?.termParsed?.meta.sideChat) return false;
    const session = entry?.sessionId;
    return Boolean(this.conversation(addr)?.owns(receipt.owner)) && (!receipt.sessionId || !session || receipt.sessionId === session);
  }

  recordSentPrompt(addr: string, text: string, cx: Context, receipt = this.promptReceipt(addr, text)) {
    if (!this.ownsPromptReceipt(addr, receipt)) return;
    const conv = this.conversation(addr);
    if (!conv) return;
    const grid = conv.agentKey === "pi" && !conv.session ? conv.screen : null;
    // In a terminal-only Pi chat the visible prompts still need their receipts to identify the speaker.
    const visible = grid?.parsed.messages.filter((row) => row.role === "user").length ?? 0;
    conv.receipts = [...conv.receipts, receipt].slice(-12 - visible);
    const target = this.liveTargetOf(conv);
    if (target) conv.entry = composeEntry(conv, target);
    if (this.currentAddress === addr) this.followLatest(cx);
    this.fastPollUntil = Date.now() + 9000;
  }

  withdrawPrompt(
    addr: string,
    receipt: OwnedReceipt | null,
    text: string,
    owner: string,
    sameConversation: boolean,
    images?: PastedImage[],
  ) {
    const conv = this.conversation(addr);
    if (receipt && conv?.receipts.includes(receipt)) {
      conv.receipts = conv.receipts.filter((item) => item !== receipt);
      const target = this.liveTargetOf(conv);
      if (target) conv.entry = composeEntry(conv, target);
    }
    const visible = sameConversation && this.currentAddress === addr && (owner === addr || this.draftStore.owner(addr) === owner);
    const later =
      visible && !this.draftStore.changed(owner)
        ? {
            value: this.composer.value(),
            range: this.composer.selected_range(),
            ...(this.#draftSnapshot?.images && { images: this.#draftSnapshot.images }),
          }
        : this.draftStore.draft(owner);
    const draft = this.draftStore.restorePrompt(owner, text, later, images);
    if (visible) this.restoreEditor(this.composer, draft);
  }

  followLatest(cx: Context) {
    this.restorePosition = null;
    this.stickToBottom = true;
    this.pendingScrollBottom = true;
    this.scrollLockUntil = Date.now() + 600;
    this.scheduleScrollSettle(cx, this.currentAddress);
    cx.notify();
  }

  runUserAction(cx: Context, request: Request, action: Action, overlay?: string) {
    if (!request) return;
    const addr = request.address;
    const sending = this.sendingTo.has(addr);
    if (sending && !(action.kind === "interrupt" && request.prompt?.piShell)) return;
    const choice =
      action.kind === "request-option" && request.agentKey === "codex" ? pendingCodexSelection(request.prompt, action.index) : null;
    if (choice) this.#selecting = { request, choice };
    const current = this.actionOwner(addr);
    if (overlay) DrawerBar.confirming.add(overlay);
    else if (this.currentAddress === addr && action.kind !== "interrupt")
      (this.controlFocus?.surface === "editor" ? this.composer : this.handle).focus();
    if (!sending) this.sendingTo.add(addr);
    this.sendErrors.delete(addr);
    this.fastPollUntil = Date.now() + 6000;
    cx.notify();
    cx.spawn(async (cx) => {
      const valid = () => current() && (!overlay || DrawerBar.confirming.has(overlay));
      try {
        let res = await this.verifiedAction(request, action, cx, valid);
        if (choice?.submit && this.#selecting?.choice === choice && valid() && res.code === 0 && res.selectedQuestion) {
          res = await this.verifiedAction({ ...request, prompt: res.selectedQuestion }, { kind: "key", key: "enter" }, cx, valid);
        }
        if (res.code !== 0) throw new Error((res.stderr || res.stdout || "Terminal action failed").trim());
      } catch (e) {
        if (valid()) this.sendErrors.set(addr, String(e instanceof Error ? e.message : e));
      } finally {
        if (overlay) DrawerBar.confirming.delete(overlay);
        if (this.#selecting?.choice === choice) this.#selecting = null;
        cx.notify();
        if (!choice || choice.submit) await cx.sleep(80);
        if (current()) {
          if (!sending) this.sendingTo.delete(addr);
          if (this.currentAddress === addr) this.refresh(cx, false);
          cx.notify();
        }
      }
    });
  }

  interruptAgent(cx: Context, request: Request) {
    this.runUserAction(cx, request, { kind: "interrupt" });
  }

  sendQuickApproval(cx: Context, request: Request, key: string) {
    if (key === "enter" && hasAnswerField(request?.prompt) && this.holdingDraft) {
      if (request.address === this.currentAddress && requestIdentity(request.prompt) === requestIdentity(this.blockedReply?.prompt))
        this.focusAnswer(cx);
      return;
    }
    if (key === "enter" && hasAnswerField(request?.prompt) && this.answer?.editor.value().trim()) {
      if (this.answer.address === request.address && requestIdentity(request.prompt) === requestIdentity(this.blockedReply?.prompt)) {
        this.sendMessage(cx, request);
      }
      return;
    }
    this.runUserAction(cx, request, { kind: "key", key });
  }

  sendPickerJump(cx: Context, request: Request, index: number) {
    this.runUserAction(cx, request, { kind: "option", index });
  }

  mentionTrigger(value = this.composer.value()) {
    if (this.answer || this.sendErrors.has(this.currentAddress)) return null;
    const range = this.composer.selected_range();
    const draft: Mention | null =
      !this.#draftSnapshot?.images?.length &&
      range.start === value.length &&
      range.end === range.start &&
      (isCommandName(value) || (copilotSubcommand(value) && this.conversation(this.currentAddress)?.agentKey === "copilot"))
        ? { start: 0, end: range.end, query: value, slash: true }
        : parseFileMention(value, range);
    if (!draft) return null;
    const dismissed = this.#dismissedTrigger;
    return dismissed?.value === value && dismissed.start === draft.start && dismissed.query === draft.query ? null : draft;
  }

  dismissMention(draft = this.mentionTrigger(), completed = false) {
    this.#pendingCompletion = null;
    if (draft) this.#dismissedTrigger = { ...draft, value: this.composer.value(), completed };
  }

  fileIndexFor(target: Target, cx: Context, refresh: boolean): FileIndex {
    const cwd = target?.cwd;
    if (!cwd) return { paths: [], loading: false, error: "No project folder for this terminal" };
    const on = machineOf(target.address);
    const key = JSON.stringify([on, cwd]);
    let entry = this.fileIndexes.get(key);
    if (entry?.loading || (!refresh && entry && Date.now() < (entry.expires ?? 0)) || !cx || checking()) {
      return entry ?? { paths: [], loading: false };
    }
    for (const [otherKey, other] of this.fileIndexes) {
      if (otherKey !== key && other.expires !== undefined && other.expires < Date.now()) this.fileIndexes.delete(otherKey);
    }
    entry = { paths: entry?.paths ?? [], loading: true };
    this.fileIndexes.set(key, entry);
    // Suggestions are computed during render, which cannot spawn.
    cx.timer.after(0, (cx) =>
      cx.spawn(async (cx) => {
        try {
          entry.paths = await projectFiles(exec, cwd, on, nextFilePage, () => cx.sleep(1));
          entry.items = null;
        } catch (err) {
          entry.paths = [];
          entry.items = null;
          entry.error = String(err instanceof Error ? err.message : err);
        } finally {
          entry.expires = Date.now() + (entry.error ? 15000 : 60000);
          entry.loading = false;
          this.resumeCompletion(entry, cx);
          cx.notify();
        }
      }),
    );
    return entry;
  }

  resumeCompletion(index: FileIndex, cx: Context) {
    const pending = this.#pendingCompletion;
    if (index.loading || pending?.index !== index) return;
    this.#pendingCompletion = null;
    pending.apply(cx);
  }

  suggestions(target: Target, draft: Mention, cx: Context, refresh = false) {
    const index = this.fileIndexFor(target, cx, refresh);
    if (index.loading && !index.paths.length) return { index, items: [], loading: true };
    const { query } = draft;
    if (index.query !== query || !index.items) {
      const paths = index.paths;
      index.query = query;
      const batch = 1024;
      index.searching = paths.length > batch;
      if (!index.searching) index.items = matchingFiles(paths, query);
      else {
        const pending: Suggestion[] = [];
        index.items = pending;
        cx.timer.after(0, (cx) =>
          cx.spawn(async (cx) => {
            let best = pending;
            for (let i = 0; i < paths.length; i += batch) {
              if (i) await cx.sleep(1);
              if (index.items !== pending) return;
              best = matchingFiles([...best.map((item) => item.name), ...paths.slice(i, i + batch)], query);
            }
            index.items = best;
            index.searching = false;
            this.resumeCompletion(index, cx);
            cx.notify();
          }),
        );
      }
    }
    return { index, items: index.items, loading: index.loading || index.searching, error: index.error };
  }

  composerControls() {
    if (this.answer) return { hasText: Boolean((this.holdingDraft ? this.composer : this.answerEditor).value().trim()), draft: null };
    const value = this.composer.value();
    const text = value.trimStart();
    return {
      hasText: Boolean(text || this.#draftSnapshot?.images?.length),
      draft: this.mentionTrigger(value),
      shell: text.startsWith("!"),
      slash: text.startsWith("/"),
    };
  }

  notifyComposerControls(cx: Context, controls = this.composerControls()) {
    // The native textarea updates itself; only its surrounding controls need a view redraw.
    const prev = this.renderedComposerControls;
    const draft = controls.draft;
    const lastDraft = prev?.draft;
    if (
      !prev ||
      prev.hasText !== controls.hasText ||
      prev.shell !== controls.shell ||
      prev.slash !== controls.slash ||
      lastDraft?.query !== draft?.query ||
      lastDraft?.start !== draft?.start ||
      lastDraft?.end !== draft?.end
    ) {
      cx.notify();
    }
  }

  suggestionIndex(items: Suggestion[]) {
    return Math.max(
      0,
      items.findIndex((item) => item.id === this.highlightedCommand),
    );
  }

  handleMenuAction(action: string, target: Target, cx: Context, fromMenuInput = false, requested?: string | null) {
    // The Input key binding can arrive before the textarea's focus notification.
    if (!target || (!fromMenuInput && !this.composerFocused) || this.answer) return false;
    const waiting = this.waitingForChoice(target);
    if (waiting && !(action === "dismiss" && this.pendingSlash?.automatic) && !this.canDismissSuggestion(target, true)) return false;
    const draft = this.mentionTrigger();
    if (!draft || (draft.slash ? this.commandBusy(target.address) : waiting)) return false;
    if (draft.slash && action !== "dismiss") {
      if (requested) return false;
      if (action !== "activate" && action !== "complete") {
        this.pendingSlash = null;
        return false;
      }
      if (this.currentTransfer()) {
        if (action === "activate") this.sendMessage(cx);
      } else this.startCommand(target, cx);
      return true;
    }
    this.pendingSlash = null;
    if (action === "dismiss") {
      this.dismissMention(draft);
      const transfer = this.currentTransfer();
      if (draft.slash && transfer?.value === draft.query) this.retractCommand(transfer);
    } else {
      const { index: files, items, loading } = this.suggestions(target, draft, cx);
      const complete = action === "complete" || action === "activate";
      if (files && loading && complete && (!items.length || items !== this.visibleSuggestions)) {
        const choice = requested === undefined ? this.highlightedCommand : requested;
        const current = this.draftContextOwner(target);
        const value = this.composer.value();
        this.#pendingCompletion = {
          index: files,
          apply: (cx) => {
            if (!this.composerFocused || !current() || this.composer.value() !== value) return;
            const token = this.mentionTrigger();
            if (token?.start !== draft.start || token.query !== draft.query) return;
            if (!this.handleMenuAction(action, target, cx, false, choice) && !choice && action === "activate") this.composer.replace("\n");
          },
        };
        return true;
      }
      if (!items.length) return false;
      this.#pendingCompletion = null;
      const index = this.suggestionIndex(items);
      if (complete) {
        const selected = requested ? items.find((item) => item.id === requested) : items[requested === null ? 0 : index];
        if (!selected) return false;
        this.insertMention(selected, cx, draft);
        return true;
      }
      const step = action === "next" ? 1 : -1;
      const next = (index + step + items.length) % items.length;
      this.highlightedCommand = items[next]?.id ?? null;
      this.suggestList.scroll_to_item(next);
    }
    cx.notify();
    return true;
  }

  openUnderlyingTerminal(target: Target | null) {
    const p = props();
    if (p?.stack) {
      if (target?.address === this.active()?.address) run("agent-chat.terminal", {});
      return;
    }
    if (!target) return;
    if (p?.overlay) {
      closeOverlay(p.overlay);
      run("pane.focus", { terminal: target.address });
      if (findNode(layout(), "main-stack")) run("agent-chat.terminal", {});
    } else {
      run("terminal.peek", { terminal: target.address });
    }
  }

  toggleSection(keys: Set<string>, key: string, open: boolean, cx: Context) {
    if (!open) detachFromBottom(this);
    if (!keys.delete(key)) keys.add(key);
    cx.notify();
  }

  renderStatusDot(t: Theme, status: string | null, size = 8) {
    if (status === "working") {
      return div()
        .w(12)
        .flex_none()
        .text_size(TEXT.meta)
        .text_color(t.working)
        .frames(SPIN, 90)
        .child(SPIN[0] ?? "");
    }
    const color = status === "error" ? t.ansi1 : status === "blocked" || status === "done" || status === "working" ? t[status] : t.dim;
    return div().size(size).rounded_full().flex_none().bg(color);
  }

  checkingAgentChild(target: Target | null, cx: Context) {
    const launcher = target?.launcher;
    const key = launcherKey(target);
    if (!launcher || !key || !target || checking()) {
      this.agentChild = null;
      return false;
    }
    if (this.agentChild?.key === key) return this.agentChild.pid === undefined;
    const probe: NonNullable<typeof this.agentChild> = { key };
    this.agentChild = probe;
    let lastScreen: string | null = null;
    const check = (cx: Context, delay: number) => {
      if (this.agentChild !== probe) return;
      const current = this.active();
      if (!current || launcherKey(current) !== key) {
        this.agentChild = null;
        return;
      }
      const retry = (wait: number) => cx.timer.after(wait, (cx) => check(cx, Math.min(wait * 2, 10000)));
      if (launcher.unreported) {
        const screen = readView(terminalRows, current.address, current.rows);
        const editor = screen && terminalEditor(screen.split("\n"), "claude");
        if ((!probe.pid && !editor) || (probe.pid && (editor || screen === lastScreen))) {
          if (probe.pid === undefined) {
            probe.pid = null;
            cx.notify();
          }
          retry(probe.pid ? 1200 : Math.min(delay, 3000));
          return;
        }
        lastScreen = screen;
      }
      cx.spawn(async (cx) => {
        const owner = await agentOwner(exec, launcher, machineOf(target.address), !this.isTogglePart);
        if (this.agentChild !== probe) return;
        const resolved = owner?.pid ?? null;
        const changed = probe.pid !== resolved;
        probe.pid = resolved;
        if (owner) probe.argv = owner.argv;
        if (changed) cx.notify();
        // A shell's startup jobs can share the foreground group until they finish.
        if (!owner || launcher.unreported) retry(owner ? 1200 : delay);
      });
    };
    cx.timer.after(0, (cx) => check(cx, 500));
    return true;
  }

  currentTarget() {
    const active = this.active();
    return this.isConversationTarget(active) && active.address === this.currentAddress ? active : null;
  }

  isConversationTarget(target: Target | null): target is Target {
    if (target?.launcher) return !!this.childOf(target);
    return this.conversationFilter.accepts(target);
  }

  rawOwner(active: Target) {
    return JSON.stringify([active.app, active.processId]);
  }

  preferredChild(active: Target | null) {
    if (!this.isConversationTarget(active)) return "main";
    return (this.rawChoices ?? this.draftStore)?.read("terminal-view", active.address) === this.rawOwner(active) ? "main" : "chat";
  }

  // The floating control stays mounted above both stack children. Observe
  // Herdr's live selection during render and change layout in an event task.
  scheduleStackSync(stack: Stack, active: Target | null, cx: Context) {
    if (checking() || this.stackSyncPending) return;
    if (this.preferredChild(active) === stack.active && (stack.active === "chat" || !shared(CHAT_KEY))) return;
    this.stackSyncPending = true;
    cx.timer.after(0, () => {
      this.stackSyncPending = false;
      const currentStack = findNode(layout(), stack.id);
      if (!currentStack) return;
      const current = this.active();
      this.selectStackChild(currentStack, this.preferredChild(current), current);
    });
  }

  selectStackChild(stack: Stack, child: string, active: Target | null) {
    if (child === "main" && shared(CHAT_KEY)) setShared(CHAT_KEY, null);
    if (child === stack.active) return;
    run("layout.select", { stack: stack.id, child });
    if (child !== "chat" || !active || window()?.active === false || focused()?.terminal !== active.address || commandDialogs.length)
      return;
    // Keystrokes can arrive before the hidden chat renders or receives a focus command.
    const chat = stackChats.get(stack.id);
    if (chat?.currentAddress === active.address && chat.conversation(active.address)?.identity === harnessIdentity(active))
      chat.focusEditor(active);
  }

  switchStack(command: string, cx: Context) {
    const stack = findNode(layout(), props()?.stack ?? "main-stack");
    if (!stack) return;
    const active = this.active();
    const agent = this.isConversationTarget(active);
    if (!agent || !["toggle", "terminal", "chat"].includes(command)) return;
    const child = command === "terminal" || (command === "toggle" && stack.active === "chat") ? "main" : "chat";
    if (command === "chat" && stack.active === "chat") return;
    this.rawChoices?.write("terminal-view", active.address, child === "main" ? this.rawOwner(active) : null);
    this.selectStackChild(stack, child, active);
    cx.notify();
  }

  typeIntoShownTerminal(key: string, cx: Context) {
    const stack = findNode(layout(), props()?.stack ?? "main-stack");
    const active = this.active();
    if (stack?.active !== "main" || !this.isConversationTarget(active) || active.status === "blocked") return;
    const term = this.liveData().terminals.find((term) => term.address === active.address);
    if (!term) return;
    const conv = stackChats.get(stack.id)?.conversation(active.address);
    run("pane.focus", { terminal: active.address });
    cx.spawn(() =>
      writeCommand(
        term,
        key,
        () => findNode(layout(), stack.id)?.active === "main" && harnessIdentity(this.active()) === harnessIdentity(active),
        conv?.identity === harnessIdentity(active) && conv.copilotStatusLine,
        this.childOf(active)?.pid,
      ),
    );
  }

  syncHarness(active: Target | null) {
    if (!active) return false;
    const { conv, replaced } = this.store.sync(active);
    if ((conv.error === CODEX_BUSY || conv.error === STILL_WORKING) && (active.status === "idle" || active.status === "done"))
      conv.error = null;
    if (!replaced) return false;
    if (this.currentAddress === active.address) {
      this.restorePosition = null;
      this.stickToBottom = true;
      this.pendingScrollBottom = true;
      this.rowHeights.clear();
      this.scrollSettleGen++;
    }
    this.quoteSelection = null;
    return true;
  }

  focusChoice(active: Target | null) {
    if (this.answer && this.answer.address === active?.address) return false;
    if (this.conversation(active?.address)?.redrawing) return false;
    const picker = this.entryOf(active?.address)?.termParsed?.meta.picker;
    return this.waitingForChoice(active) && picker?.kind !== "terminal-only" && picker?.kind !== "grok-suggestion";
  }

  focusEditor(active = this.active()) {
    if (DrawerBar.visible.size || !this.isConversationTarget(active)) return;
    if (this.holdingDraft) this.composer.focus();
    else if (this.focusChoice(active)) this.handle.focus();
    else (this.answer?.editor ?? this.composer).focus();
  }

  get holdingDraft() {
    return this.controlFocus?.surface === "draft" && this.controlFocus.addr === this.currentAddress;
  }

  focusAnswer(cx: Context) {
    if (!this.holdingDraft || !this.answer || this.answer.address !== this.currentAddress) return;
    this.controlFocus = { addr: this.currentAddress, surface: "answer", pending: false, fromTerminal: false };
    this.answer.editor.focus();
    cx.notify();
  }

  syncControlFocus(active: Target | null, available: boolean, cx: Context, confirmedSplit = false) {
    const addr = available && !DrawerBar.visible.size && window()?.active !== false ? active?.address : null;
    const previous = this.controlFocus;
    // A question can arrive in the middle of a paste or a single sequence of keystrokes.
    const composing = addr && previous?.addr === addr && previous.surface === "editor" && this.composerFocused;
    const reading = composing && active?.statusKind === "question" && pendingBlockedRequest(active, this.entryOf(addr));
    const keepDraft =
      this.answer && addr && previous?.addr === addr && (previous.surface === "draft" || (composing && this.composer.value()));
    const surface = addr && (keepDraft ? "draft" : this.answer ? "answer" : !reading && this.focusChoice(active) ? "choices" : "editor");
    if (previous?.addr === addr && previous?.surface === surface) return;
    const next = { addr, surface, fromTerminal: false, pending: false };
    this.controlFocus = next;
    if (!addr || keepDraft) return;
    // On a stack handover its former terminal may still own the keyboard.
    // During a conversation, transfer only the editor/root this card replaces.
    const entering = (previous?.addr !== addr || previous.fromTerminal) && props()?.stack && focused()?.terminal === addr;
    next.fromTerminal = Boolean(entering);
    // A status refresh can unmount the old editor before its queued focus transfer runs.
    const transferring = previous?.addr === addr && previous.pending;
    if (!entering && !transferring && !this.composerFocused && !this.answerFocused && !this.handle.is_focused()) return;
    // Keystrokes can arrive between unmounting the old input and the first timer of the new one.
    const editor = this.answer?.editor ?? this.composer;
    if ((entering ? confirmedSplit : previous?.addr === addr) && surface !== "choices" && !this.#restoring.has(editor)) {
      editor.focus();
      next.fromTerminal = false;
      return;
    }
    next.pending = true;
    this.updateEditorAfterRender(cx, () => {
      next.pending = false;
      if (this.controlFocus !== next || this.active()?.address !== addr || !this.isChatShown() || window()?.active === false) return;
      if (entering && focused()?.terminal !== addr) return;
      this.focusEditor();
      if (surface === "choices") next.fromTerminal = false;
    });
  }

  appendContext(text: string, cx: Context, fromAttachment = false) {
    const active = this.currentTarget();
    if (!text || !active) return;
    const draft = this.composer.value();
    if (fromAttachment) {
      const suffix = (draft ? "\n\n" : "") + text;
      const selection = draft ? this.composer.selected_range() : null;
      this.composer.set_selected_range({ start: draft.length, end: draft.length });
      this.composer.replace(suffix);
      if (selection) this.composer.set_selected_range(selection);
    } else {
      const { start, end } = this.composer.selected_range();
      const before = draft.slice(Math.max(0, start - 2), start);
      const after = draft.slice(end, end + 2);
      const lead = before ? "\n\n".slice(before.match(/\n*$/u)?.[0].length ?? 0) : "";
      const tail = "\n\n".slice(after.match(/^\n*/u)?.[0].length ?? 0);
      this.composer.replace(lead + text + tail);
      if (tail.length < 2) {
        const caret = start + lead.length + text.length + 2;
        this.composer.set_selected_range({ start: caret, end: caret });
      }
      this.composer.focus();
    }
    this.saveCurrentDraft();
    cx.notify();
  }

  draftContextOwner(active: Target) {
    const addr = active.address;
    const initial = this.entryOf(addr);
    let origin = initial?.sessionId;
    const sideChat = Boolean(initial?.termParsed?.meta?.sideChat);
    const token = this.conversation(addr)?.capture();
    return () => {
      const current = this.active();
      const entry = this.entryOf(addr);
      origin ??= entry?.sessionId;
      return (
        this.currentAddress === addr &&
        current?.address === addr &&
        token !== undefined &&
        Boolean(this.conversation(addr)?.owns(token)) &&
        harnessIdentity(current) === token.conv.identity &&
        current.cwd === active.cwd &&
        Boolean(entry?.termParsed?.meta?.sideChat) === sideChat &&
        (!origin || entry?.sessionId === origin) &&
        this.isChatShown() &&
        this.acceptsFiles(current)
      );
    };
  }

  updateImages(images: PastedImage[], cx: Context) {
    const address = this.currentAddress;
    if (!address) return;
    if (isImageError(this.sendErrors.get(address))) this.sendErrors.delete(address);
    const draft = { value: this.composer.value(), range: this.composer.selected_range(), ...(images.length && { images }) };
    this.draftStore.beginInput(address);
    this.draftStore.saveMessage(address, draft);
    this.#draftSnapshot = draft;
    this.pendingSlash = null;
    cx.notify();
  }

  async attachmentPath(addr: string, path: string, current: () => boolean) {
    const local = await localAttachmentPath(path, Boolean(settings()?.wsl), exec);
    if (!current()) throw new Error("The conversation changed while adding files.");
    if (!machineOf(addr)) return local;
    const res = await hc(["put", "--json", "--", addr, local]);
    if (res.code !== 0) throw new Error((res.stderr || res.stdout || "Could not copy the file").trim());
    return checkedAttachmentPath(field(parseResponse(res.stdout, "file transfer"), "path"));
  }

  attachFiles(active: Target, cx: Context, droppedPaths?: string[] | "clipboard" | undefined) {
    const addr = active.address;
    const available = this.draftContextOwner(active);
    if (!available() || checking()) return;
    const pending = this.attachingTo.get(addr);
    const paste =
      droppedPaths === "clipboard"
        ? captureClipboardImage(appHome(), window()?.platform ?? "", exec, fs.unlink).then(
            (image) => ({ image }),
            (e: unknown) => ({ error: String(e instanceof Error ? e.message : e) }),
          )
        : null;
    const paths = Array.isArray(droppedPaths) ? droppedPaths : [];
    if (pending?.available()) {
      for (const path of paths) pending.paths.add(path);
      if (paste) pending.pastes.push(paste);
      return;
    }
    const machine = machineOf(addr);
    const batch = { available, paths: new Set(paths), pastes: paste ? [paste] : [] };
    this.attachingTo.set(addr, batch);
    const current = () => this.attachingTo.get(addr) === batch && available();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const errors = [];
        if (!droppedPaths) {
          try {
            const paths = await pickFiles({
              multiple: true,
              prompt: machine ? `Copy files to ${machine} and add references` : "Add file references",
            });
            for (const path of paths ?? []) batch.paths.add(path);
          } catch (error) {
            errors.push(String(error instanceof Error ? error.message : error));
          }
        }
        const remaining = batch.paths.values();
        for (;;) {
          const capture = batch.pastes.shift();
          if (capture) {
            const result = await capture;
            if ("error" in result) errors.push(result.error);
            else if (current() && !this.draftStore.changed(addr)) {
              this.updateImages([...(this.#draftSnapshot?.images ?? []), result.image], cx);
            } else await removeImage(appHome(), result.image.name, fs.unlink);
            continue;
          }
          const next = remaining.next();
          if (next.done) break;
          const path = next.value;
          if (!current()) break;
          try {
            const dest = await this.attachmentPath(addr, path, current);
            if (!current()) continue;
            this.appendContext("Attached file: " + dest, cx, true);
          } catch (error) {
            const name =
              typeof path === "string"
                ? path
                    .split(/[\\/]/u)
                    .pop()
                    ?.replace(/[\x00-\x1f\x7f-\x9f]/gu, "")
                : "";
            errors.push((name ? name + ": " : "") + String(error instanceof Error ? error.message : error));
          }
        }
        if (errors.length && current() && (!paste || !this.sendErrors.has(addr))) this.sendErrors.set(addr, errors.join("\n"));
      } finally {
        if (this.attachingTo.get(addr) === batch) this.attachingTo.delete(addr);
        cx.notify();
      }
    });
  }

  loadEarlier(addr: string, cx: Context) {
    const conv = this.conversation(addr);
    if (addr !== this.currentAddress || !conv || conv.loadingOlder) return;
    this.rememberReadingPosition(true);
    this.restorePosition = this.readingPositions.get(addr) ?? null;
    this.stickToBottom = false;
    this.pendingScrollBottom = false;
    this.scrollSettleGen++;
    conv.expandHistory();
    this.sync.requestRead(conv, cx, true);
    cx.notify();
  }

  renderModelLabel(t: Theme, entry: Entry | null, compact: boolean) {
    if (!entry?.model) return div();
    const description = [entry.modelProvider, entry.model].filter(Boolean).join(" · ");
    return h_flex()
      .id("chat-model")
      .accessibility_label(description)
      .tooltip(description)
      .h(24)
      .px(8)
      .min_w(0)
      .max_w(compact ? 104 : 180)
      .flex_none()
      .items_center()
      .rounded(RADIUS.control)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(div().truncate().text_size(TEXT.meta).text_color(t.muted).child(modelLabel(entry.model)));
  }

  renderProgress(t: Theme, active: Target, entry: Entry | null, room: number) {
    const groups = conversationProgress(active, entry, this.liveData().terminals);
    if (!groups.length) return null;
    const scope = JSON.stringify([active.address, active.processId, entry?.sessionId]);
    return v_flex()
      .w_full()
      .flex_none()
      .children(
        groups.map((group) => {
          const key = scope + group.id;
          const open = this.progressOpen === key;
          return v_flex()
            .w_full()
            .child(
              actionButton(t, "chat-progress-" + group.id, group.title + ", " + group.summary)
                .w_full()
                .h(28)
                .flex_none()
                .gap(8)
                .items_center()
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => {
                  this.progressOpen = open ? null : key;
                  cx.notify();
                })
                .child(icon(open ? "chevron-down" : "chevron-right", 12, t.muted))
                .child(div().flex_none().text_size(TEXT.ui).font_semibold().child(group.title))
                .child(div().truncate().text_size(TEXT.ui).text_color(t.muted).tooltip(group.summary).child(group.summary))
                .when(Boolean(group.detail), (el) =>
                  el.child(
                    div().flex_1().min_w(0).truncate().text_size(TEXT.ui).text_color(t.dim).tooltip(group.detail).child(group.detail),
                  ),
                ),
            )
            .when(open, (el) =>
              el.child(
                v_flex()
                  .id("chat-progress-list-" + key)
                  .w_full()
                  .max_h(Math.max(44, Math.min(152, room - groups.length * 28)))
                  .overflow_y_scroll()
                  .children(
                    group.rows.map((row) =>
                      h_flex()
                        .w_full()
                        .flex_none()
                        .min_w(0)
                        .items_start()
                        .gap(8)
                        .pl(18 + Math.min(row.depth || 0, 4) * 10)
                        .pr(6)
                        .py(3)
                        .when(Boolean(row.status), (line) =>
                          line.child(
                            div()
                              .flex_none()
                              .text_size(TEXT.meta)
                              .text_color(["Failed", "Blocked", "Paused"].includes(row.status) ? t.blocked : t.muted)
                              .child(row.status),
                          ),
                        )
                        .child(
                          v_flex()
                            .flex_1()
                            .min_w(0)
                            .child(div().text_size(TEXT.ui).child(row.name))
                            .when(Boolean(row.detail && row.detail !== row.name), (col) =>
                              col.child(
                                div()
                                  .truncate()
                                  .text_size(TEXT.meta)
                                  .text_color(t.dim)
                                  .tooltip(row.detail ?? "")
                                  .child(row.detail ?? ""),
                              ),
                            ),
                        ),
                    ),
                  ),
              ),
            );
        }),
      );
  }

  displayedStatus(active: Target | null) {
    if (!active) return null;
    const prompt = this.entryOf(active.address)?.termParsed?.meta;
    if (prompt?.picker?.kind === "pi-choice" || /-(?:question|answer|input|submit)$/.test(prompt?.approvalKind ?? "")) return "blocked";
    return active.status;
  }

  statusLabel(active: Target | null) {
    const status = this.displayedStatus(active);
    if (!active || !status) return "";
    const live = status === "working" || status === "blocked";
    const elapsed = live && status === active.status ? elapsedLabel(active.reportedAt) : "";
    return (STATUS_LABEL[status] ?? status) + (elapsed ? " · " + elapsed : "");
  }

  pillKey(active: Target | null) {
    return JSON.stringify([active?.address ?? null, active?.status ?? null, this.statusLabel(active)]);
  }

  drawStatusPill() {
    const active = this.active();
    this.liveDrawn.pill = this.pillKey(active);
    return active && this.displayedStatus(active) ? this.renderStatusPill(chatTheme(theme()), active) : div();
  }

  renderStatusPill(t: Theme, active: Target) {
    const status = this.displayedStatus(active);
    const live = status === "working" || status === "blocked";
    const label = this.statusLabel(active);
    return h_flex()
      .id("chat-status")
      .gap(6)
      .h(24)
      .px(8)
      .flex_none()
      .items_center()
      .rounded_full()
      .when(live, (el) => el.bg(t.surface))
      .child(this.renderStatusDot(t, status, 6))
      .child(
        div()
          .text_size(TEXT.meta)
          .text_color(live ? t.foreground : t.muted)
          .child(label),
      );
  }

  renderHeader(
    t: Theme,
    active: Target,
    entry: Entry | null,
    tabPanes: ReturnType<typeof resolveActive>["tabPanes"],
    activeTabId: string | null,
  ) {
    const liveTitle = targetDisplayName(active);
    const title =
      active.pane_name ||
      (active.tab_named && active.tab_name) ||
      (liveTitle !== active.space_name && liveTitle !== active.program?.name ? liveTitle : entry?.sessionTitle || liveTitle);
    const button = (
      id: string,
      glyph: string,
      label: string,
      action: (cx: Context) => void,
      selected = false,
      drawLabel: boolean | string = false,
    ) =>
      Button.new(id)
        .tab_stop(true)
        .focus((s) => s.bg(t.selected))
        .accessibility_label(label)
        .tooltip(label)
        .h(28)
        .px(7)
        .gap(5)
        .items_center()
        .justify_center()
        .rounded(RADIUS.control)
        .flex_none()
        .when(selected, (el) => el.bg(t.raised))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => action(cx))
        .child(icon(glyph, 14, selected ? t.accent : t.muted))
        .when(drawLabel, (el) =>
          el.child(
            div()
              .text_size(TEXT.ui)
              .font_medium()
              .text_color(selected ? t.foreground : t.muted)
              .child(drawLabel === true ? label : drawLabel),
          ),
        );
    const compact = this.compactHeader;
    const scope = [active?.space_name, active?.branch, machineOf(active?.address)].filter(Boolean).join("  /  ");
    const meta = entry?.termParsed?.meta;
    const canPreview =
      (active.status === "working" || Boolean(meta?.piShell || meta?.claudeInterrupt)) &&
      !meta?.picker &&
      !meta?.approvalLines?.length &&
      !pendingBlockedRequest(active, entry);
    const preview = canPreview && this.openTerminalOutput === active.address;
    if (!canPreview && this.openTerminalOutput === active.address) {
      this.openTerminalOutput = null;
      this.outputSnapshot = null;
    }
    return v_flex()
      .on_size_change((size, cx) => this.measure("headerHeight", size, cx))
      .w_full()
      .flex_none()
      .bg(t.background)
      .child(
        h_flex()
          .h(52)
          .w_full()
          .pl(compact ? 12 : 16)
          .pr(compact ? 10 : 14)
          .gap(8)
          .items_center()
          .child(
            h_flex()
              .size(30)
              .flex_none()
              .items_center()
              .justify_center()
              .rounded(RADIUS.control)
              .bg(t.surface)
              .child(programIcon(active.program, 17, t.foreground)),
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(1)
              .child(div().truncate().text_size(TEXT.title).font_semibold().text_color(t.foreground).tooltip(title).child(title))
              .when(Boolean(scope), (el) => el.child(div().truncate().text_size(TEXT.meta).text_color(t.dim).tooltip(scope).child(scope))),
          )
          .child(
            h_flex()
              .flex_none()
              .gap(6)
              .items_center()
              .when(Boolean(entry?.model) && !this.narrowPane, (el) => el.child(this.renderModelLabel(t, entry, compact)))
              .when(Boolean(this.displayedStatus(active)) && !compact, (el) => el.child(this.livePill))
              .when(canPreview, (el) =>
                el.child(
                  button(
                    "chat-live-output",
                    preview ? "chevron-down" : "chevron-right",
                    preview ? "Hide recent terminal output" : "Show recent terminal output",
                    (cx) => {
                      this.openTerminalOutput = preview ? null : active.address;
                      this.outputSnapshot = null;
                      cx.notify();
                    },
                    preview,
                    compact ? false : "Output",
                  ),
                ),
              )
              .when(Boolean(active), (el) =>
                el.child(
                  props()?.stack
                    ? button(
                        "chat-open-terminal",
                        "terminal",
                        "Show the terminal",
                        () => this.openUnderlyingTerminal(active),
                        false,
                        compact ? false : "Terminal",
                      )
                    : button("chat-open-terminal", "terminal", "Open terminal", () => this.openUnderlyingTerminal(active)),
                ),
              )
              .when(Boolean(props()?.overlay), (el) =>
                el.child(button("chat-close", "close", "Close", () => closeOverlay(props().overlay))),
              ),
          ),
      )
      .when(preview, (el) => el.child(this.liveOutput))
      .when(tabPanes.length > 1, (el) =>
        el.child(
          h_flex()
            .id("chat-splits")
            .px(12)
            .h(30)
            .gap(4)
            .items_center()
            .overflow_x_scroll()
            .children(
              tabPanes.map((pane, i) =>
                button(
                  "chat-split-" + i,
                  "terminal",
                  pane.label,
                  (cx) => this.selectSplitPane(activeTabId, pane.address, cx),
                  pane.address === active?.address,
                  true,
                ).on_mouse_down("left", (_e, cx) => {
                  cx.stop_propagation();
                  if (pane.address !== active?.address) this.selectSplitPane(activeTabId, pane.address, cx);
                }),
              ),
            ),
        ),
      )
      .child(div().h(1).w_full().bg(t.border));
  }

  renderCopy(t: Theme, addr: string, msg: Pick<Message, "id">, content: string | (() => string)) {
    const key = `copy-${addr}-${msg.id}`;
    const copied = this.copied?.key === key;
    const label = copied ? "Copied" : "Copy message as Markdown";
    return actionButton(t, key, label)
      .size(24)
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(RADIUS.control)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .tooltip(label)
      .on_click((_e, cx) => {
        cx.write_to_clipboard(typeof content === "string" ? content : content());
        const feedback = { key };
        this.copied = feedback;
        cx.notify();
        cx.timer.after(1600, (cx) => {
          if (this.copied !== feedback) return;
          this.copied = null;
          cx.notify();
        });
      })
      .child(icon(copied ? "check" : "copy", 13, copied ? t.accent : t.muted));
  }

  renderUserBubble(t: Theme, addr: string, msg: TranscriptRow) {
    const key = messageViewKey(addr, this.entryOf(addr)?.sessionId, msg.id);
    const source = msg.part?.source ?? msg;
    const storage = this.draftStore?.storage ?? null;
    const sent = sentImages(storage, msg.text ?? "");
    const copyText = !msg.part ? sent.text : msg.part.last ? sentImages(storage, source.text ?? "").text : "";
    const content = cachedUserMarkdown(msg, null, sent.text);
    const files = Array.isArray(msg.attachments) ? msg.attachments : [];
    const count = Array.isArray(msg.attachments) ? files.length : msg.attachments || 0;
    return h_flex()
      .id(`row-${addr}-${msg.id}`)
      .w_full()
      .justify_center()
      .px(this.gutter)
      .on_size_change((sz, cx) => this.measureMessage(msg.id, sz, cx))
      .child(
        h_flex()
          .w_full()
          .max_w(760)
          .justify_end()
          .items_center()
          .gap(6)
          .when(Boolean(copyText), (el) => el.child(this.renderCopy(t, addr, source, copyText)))
          .child(
            v_flex()
              .max_w("80%")
              .px(this.narrowPane ? 8 : 16)
              .py(11)
              .gap(6)
              .rounded(RADIUS.card)
              .bg(t.raised)
              .border_1()
              .border_color(t.border)
              .text_size(TEXT.read)
              .line_height("21px")
              .text_color(t.foreground)
              .when(count > 0, (el) =>
                el.child(
                  h_flex()
                    .gap(4)
                    .text_size(TEXT.meta)
                    .text_color(t.dim)
                    .child("📎")
                    .child(count + (count === 1 ? " attachment" : " attachments")),
                ),
              )
              .children(
                files.map((file) =>
                  div()
                    .text_size(TEXT.meta)
                    .text_color(t.dim)
                    .child(typeof file === "string" ? file : file?.name || file?.path || "Attachment"),
                ),
              )
              .when(sent.images.length > 0, (el) => el.child(this.renderImages(t, sent.images, key)))
              .when(Boolean(content.text), (el) => el.child(this.renderSelectableMarkdown(t, addr, key, content.text, true))),
          ),
      );
  }

  renderPlanSteps(t: Theme, key: string, steps: Step[]) {
    const completed = steps.filter((s) => s.status === "completed").length;
    const current = steps.find((s) => s.status === "in_progress");
    const expanded = this.expandedDetails.has(key) !== planStartsOpen(steps);
    const marks: Record<string, string> = { completed: "✓", in_progress: "◉", pending: "○", cancelled: "–", unknown: "·" };
    return v_flex()
      .w_full()
      .rounded(RADIUS.card)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(
        (steps.length
          ? actionButton(t, `steps-${key}`, `${expanded ? "Collapse" : "Expand"} plan · ${completed} of ${steps.length} complete`)
          : h_flex()
        )
          .px(12)
          .py(8)
          .items_center()
          .gap(7)
          .when(steps.length > 0, (row) =>
            row
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.toggleSection(this.expandedDetails, key, expanded, cx)),
          )
          .child(icon("turns", 14, t.accent))
          .child(
            div()
              .flex_1()
              .text_size(TEXT.ui)
              .font_semibold()
              .text_color(t.foreground)
              .child(steps.length ? "Plan" : "Plan cleared"),
          )
          .when(steps.length > 0, (row) =>
            row
              .child(div().text_size(TEXT.meta).text_color(t.muted).child(`${completed} of ${steps.length} complete`))
              .child(icon(expanded ? "chevron-down" : "chevron-right", 11, t.muted)),
          ),
      )
      .when(steps.length > 0, (box) =>
        box.child(
          div()
            .h(3)
            .mx(12)
            .mb(7)
            .rounded_full()
            .bg(t.input)
            .when(completed > 0, (track) =>
              track.child(
                div()
                  .h_full()
                  .rounded_full()
                  .bg(t.done)
                  .w(`${Math.round((100 * completed) / steps.length)}%`),
              ),
            ),
        ),
      )
      .when(!expanded && Boolean(current), (box) =>
        box.child(
          div()
            .px(12)
            .pb(9)
            .text_size(TEXT.ui)
            .text_color(t.foreground)
            .child(current?.label ?? ""),
        ),
      )
      .when(expanded, (box) =>
        box.child(
          v_flex()
            .px(12)
            .pb(10)
            .gap(4)
            .children(
              steps.map((s) => {
                const color = s.status === "completed" ? t.done : s.status === "in_progress" ? t.working : t.dim;
                return h_flex()
                  .gap(8)
                  .items_start()
                  .child(
                    div()
                      .w(13)
                      .flex_none()
                      .text_size(TEXT.ui)
                      .text_color(color)
                      .child(marks[s.status] || "·"),
                  )
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .text_size(TEXT.body)
                      .text_color(s.status === "completed" ? t.muted : t.foreground)
                      .child(s.label),
                  );
              }),
            ),
        ),
      );
  }

  renderSelectableMarkdown(t: Theme, addr: string, key: string, markdown: string, autoWidth = false) {
    const session = this.entryOf(addr)?.sessionId;
    const selection = this.quoteSelection?.key === key && this.quoteSelection.markdown === markdown ? this.quoteSelection : null;
    // An auto-width TextView retains its line breaks and selection for the lifetime of its id.
    const viewId = selection?.viewId ?? (autoWidth ? `${key}-${this.layoutRevision}` : key);
    const quote = (_e: ClickEvent, cx: Context) => {
      cx.stop_propagation();
      if (!selection || this.quoteSelection !== selection || !selection.available()) return;
      this.quoteSelection = null;
      this.appendContext(
        selection.text
          .split("\n")
          .map((line) => "> " + line)
          .join("\n"),
        cx,
      );
      cx.notify();
    };
    const view = TextView.markdown(viewId, markdown)
      .selectable(true)
      .raw_html(false)
      .on_selection_change((sel, cx) => {
        if (this.currentAddress !== addr || this.entryOf(addr)?.sessionId !== session) return;
        if (!sel) {
          const cleared = this.quoteSelection;
          if (cleared?.key !== key) return;
          // TextView can clear its selection before the outside press reaches
          // the quote button. Keep the rendered action alive for that press.
          cx.timer.after(100, (cx) => {
            if (this.quoteSelection !== cleared) return;
            this.quoteSelection = null;
            cx.notify();
          });
          return;
        } else {
          const active = this.active();
          if (active?.address !== addr) return;
          const available = this.draftContextOwner(active);
          if (!available()) return;
          const source = sel.text;
          const quoted = source.length > 8000 ? source.slice(0, 7999).replace(/[\uD800-\uDBFF]$/, "") + "…" : source;
          this.quoteSelection = quoted ? { key, viewId, markdown, text: quoted, available } : null;
        }
        cx.notify();
      });
    return v_flex()
      .w_full()
      .gap(4)
      .child(view)
      .when(Boolean(selection), (box) =>
        box.child(
          h_flex().child(
            actionButton(t, `quote-${key}`, "Quote in reply")
              .px(8)
              .py(3)
              .rounded(RADIUS.badge)
              .bg(t.raised)
              .text_color(t.accent)
              .text_size(TEXT.meta)
              .font_medium()
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_mouse_down("left", quote)
              .on_click(quote)
              .child("Quote in reply"),
          ),
        ),
      );
  }

  renderProposal(t: Theme, addr: string, key: string, plan: string) {
    const long = plan.length > 900 || plan.split("\n").length > 20;
    const open = !long || this.expandedDetails.has(key);
    const title = /^#\s+(.+)$/m.exec(plan)?.[1];
    return v_flex()
      .w_full()
      .p(12)
      .gap(8)
      .rounded(RADIUS.card)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .child(
            (long ? actionButton(t, `proposal-${key}`, `${open ? "Collapse" : "Expand"} proposed plan`) : h_flex())
              .items_center()
              .gap(7)
              .min_w(0)
              .flex_1()
              .when(long, (row) => row.cursor_pointer().on_click((_e, cx) => this.toggleSection(this.expandedDetails, key, open, cx)))
              .child(icon("turns", 14, t.accent))
              .child(div().text_size(TEXT.ui).font_semibold().text_color(t.foreground).child("Proposed plan"))
              .when(long, (row) => row.child(icon(open ? "chevron-down" : "chevron-right", 12, t.muted))),
          )
          .child(this.renderCopy(t, addr, { id: key }, plan)),
      )
      .child(
        open
          ? this.renderSelectableMarkdown(t, addr, key, assistantMarkdown(plan))
          : div()
              .text_size(TEXT.body)
              .text_color(t.muted)
              .child(title || (plan.slice(0, 160).split("\n").shift() ?? "")),
      );
  }

  get outputReader() {
    const conv = this.conversation(this.currentAddress);
    return conv ? (this.outputReaders.get(conv) ?? null) : null;
  }

  savedOutputOwner(target: OutputTarget) {
    const active = this.active();
    const conv = this.conversation(target.addr);
    const entry = conv?.entry;
    if (
      !conv ||
      this.currentAddress !== target.addr ||
      active?.address !== target.addr ||
      !entry?.sessionLookup ||
      entry.sessionId !== target.sessionId ||
      entry.processId !== target.pid ||
      entry.sessionLookup.agent !== target.agent ||
      (active.processId != null && active.processId !== target.pid)
    )
      return null;
    const msg = entry.messages.find((row) => row.id === target.messageId);
    const block = msg?.blocks?.[target.block];
    if (block?.kind !== "activities") return null;
    const reader = this.activityReader(conv, target.messageId, target.block, block);
    const result = (block.overview ? reader?.item(target.item) : block.items[target.item])?.result;
    return result?.ref === target.ref ? { active, entry, conv } : null;
  }

  readSavedOutput(target: OutputTarget, offset: number, cx: Context) {
    const owner = this.savedOutputOwner(target);
    if (!owner) return;
    const previous = this.outputReader?.key === target.key ? this.outputReader : null;
    if (previous?.pending && previous.offset === offset) return;
    detachFromBottom(this);
    const request: Reader = { key: target.key, offset, pending: true, page: previous?.page, jump: previous?.jump };
    const { conv } = owner;
    this.outputReaders.set(conv, request);
    if (request.jump?.value()) request.jump.set_value("");
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const { sessionId, messageId, block, item, ref } = target;
        const result = await fetchAgentSession(owner.active, {
          ...owner.entry.sessionLookup,
          prevRev: null,
          outputPage: { sessionId, messageId, block, item, ref, offset },
        });
        if (this.outputReaders.get(conv) !== request) return;
        if (!this.savedOutputOwner(target)) {
          if (previous?.page && this.currentAddress !== target.addr) this.outputReaders.set(conv, { ...previous, pending: false });
          else this.outputReaders.delete(conv);
          return;
        }
        const page = result.outputPage;
        if (
          !result.ok ||
          result.sessionId !== sessionId ||
          !page ||
          page.ref !== ref ||
          page.offset !== offset ||
          !Number.isInteger(page.size) ||
          page.size <= 0 ||
          page.size > 4096 ||
          page.length !== target.length ||
          typeof page.text !== "string" ||
          page.text.length > page.size * 2
        ) {
          throw new Error("This saved output could not be read.");
        }
        // The preview can still fit at the bottom when the scroll poll runs during the read.
        detachFromBottom(this);
        request.page = page;
        if (page.length > page.size * 3 && !request.jump) {
          const input = InputState.new({ placeholder: "Page #" });
          request.jump = input;
          input.on("change", (_e, cx) => {
            const current = this.outputReader;
            if (current?.jump !== input || !current.jumpError) return;
            delete current.jumpError;
            cx.notify();
          });
          input.on("submit", (_e, cx) => {
            const current = this.outputReader;
            if (current?.jump !== input || !this.savedOutputOwner(target)) return;
            const value = input.value().trim();
            const number = Number(value);
            const count = Math.ceil(page.length / page.size);
            if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number < 1 || number > count) {
              current.jumpError = `Enter a page from 1 to ${count}.`;
              cx.notify();
              return;
            }
            this.readSavedOutput(target, (number - 1) * page.size, cx);
          });
        }
      } catch {
        request.error = "This saved output could not be read.";
      } finally {
        request.pending = false;
        if (this.outputReader === request) cx.notify();
      }
    });
  }

  renderSavedOutput(t: Theme, addr: string, messageId: string, block: number, item: number, result: Output, detailKey: string) {
    const entry = this.entryOf(addr);
    const agent = entry?.sessionLookup?.agent;
    const key = JSON.stringify([addr, agent, entry?.processId, entry?.sessionId, messageId, block, item, result.ref]);
    const target = {
      addr,
      agent,
      pid: entry?.processId,
      sessionId: entry?.sessionId,
      messageId,
      block,
      item,
      ref: result.ref,
      length: result.length,
      key,
    };
    const available = Boolean(entry?.sessionLookup && target.sessionId && result.ref);
    const current = this.outputReader;
    const reader = available && current?.key === key ? current : null;
    const page = reader?.page;
    const control = (suffix: string, label: string, disabled: boolean, action: (cx: Context) => void) =>
      actionButton(t, `${detailKey}-output-${suffix}`, label)
        .disabled(disabled)
        .px(6)
        .py(3)
        .rounded(RADIUS.badge)
        .text_size(TEXT.meta)
        .text_color(disabled ? t.dim : t.accent)
        .when(!disabled, (el) => el.cursor_pointer().on_click((_e, cx) => action(cx)))
        .child(label);
    return v_flex()
      .ml(13)
      .p(8)
      .gap(4)
      .rounded(RADIUS.control)
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .flex_wrap()
          .child(div().text_size(TEXT.meta).font_medium().text_color(t.muted).child("Output"))
          .when(available, (el) =>
            el.child(
              control("toggle", reader ? "Show preview" : "Read saved output", false, (cx) => {
                if (reader && this.outputReader === reader) {
                  const conv = this.conversation(addr);
                  if (conv) this.outputReaders.delete(conv);
                  cx.notify();
                } else this.readSavedOutput(target, 0, cx);
              }),
            ),
          )
          .when(Boolean(page), (el) =>
            !page || !reader
              ? el
              : el
                  .child(
                    control("prev", "Previous page", page.offset === 0, (cx) => this.readSavedOutput(target, page.offset - page.size, cx)),
                  )
                  .child(
                    div()
                      .text_size(TEXT.meta)
                      .text_color(t.muted)
                      .child(`Page ${1 + page.offset / page.size} of ${Math.ceil(page.length / page.size)}`),
                  )
                  .child(
                    control("next", "Next page", page.offset + page.size >= page.length, (cx) =>
                      this.readSavedOutput(target, page.offset + page.size, cx),
                    ),
                  )
                  .child(
                    control("copy", reader.copied ? "Copied" : "Copy page", false, (cx) => {
                      if (this.outputReader?.page !== page || !this.savedOutputOwner(target)) return;
                      cx.write_to_clipboard(page.text);
                      reader.copied = true;
                      cx.notify();
                    }),
                  ),
          )
          .when(Boolean(reader?.jump), (el) =>
            !reader?.jump
              ? el
              : el.child(
                  Input.new(reader.jump)
                    .w(65)
                    .h(23)
                    .text_size(TEXT.meta)
                    .accessibility_label("Go to output page")
                    .tooltip("Enter a page number and press Enter"),
                ),
          ),
      )
      .when(Boolean(reader?.jumpError), (el) =>
        el.child(
          div()
            .text_size(TEXT.meta)
            .text_color(t.ansi1)
            .child(reader?.jumpError ?? ""),
        ),
      )
      .when(Boolean(reader?.pending), (el) => el.child(div().text_size(TEXT.meta).text_color(t.muted).child("Reading saved output…")))
      .when(Boolean(reader?.error), (el) =>
        !reader?.error
          ? el
          : el.child(
              h_flex()
                .items_center()
                .gap(5)
                .child(div().text_size(TEXT.meta).text_color(t.ansi1).child(reader.error))
                .child(control("retry", "Retry", false, (cx) => this.readSavedOutput(target, reader.offset, cx))),
            ),
      )
      .child(
        div()
          .font_family("monospace")
          .text_size(TEXT.meta)
          .line_height("17px")
          .text_color(t.foreground)
          .child(page ? page.text : (result.text ?? "")),
      );
  }

  prepareActivityReaders(conv: Conversation) {
    const readers = this.activityReaders.get(conv);
    readers?.forEach((reader, key) => {
      const group = conv.entry?.messages.find((m) => m.id === reader.messageId)?.blocks?.[reader.block];
      if (group?.kind !== "activities" || reader.epoch !== conv.epoch || reader.sessionId !== conv.entry?.sessionId) {
        readers.delete(key);
        return;
      }
      const current = reader.refresh(group);
      current.mounted = false;
      if (current !== reader) readers.set(key, current);
    });
    return readers;
  }

  activityReader(conv: Conversation | null, messageId: string, block: number, group: ActivityGroup) {
    const reader = conv && this.activityReaders.get(conv)?.get(messageId + ":" + block);
    return reader &&
      reader.epoch === conv.epoch &&
      reader.sessionId === conv.entry?.sessionId &&
      reader.ref === (group.overview?.ref ?? null)
      ? reader
      : null;
  }

  readActivities(conv: Conversation, reader: ActivityReader, cx: Context) {
    const entry = conv.entry;
    const target = this.active();
    const { sessionId, messageId, block, ref } = reader;
    if (!sessionId || !ref) return;
    const current = () => {
      const group = conv.entry?.messages.find((m) => m.id === messageId)?.blocks?.[block];
      return conv.alive && group?.kind === "activities" && this.activityReader(conv, messageId, block, group) === reader;
    };
    if (
      !entry?.sessionLookup ||
      target?.address !== conv.address ||
      (target.processId != null && target.processId !== entry.processId) ||
      !current()
    )
      return;
    const offset = [...reader.visible].find((i) => !reader.pages.has(i) && !reader.pending.has(i) && !reader.failed.has(i));
    if (offset == null || reader.pending.size >= 2) return;
    const activityPage = { sessionId, messageId, block, ref, offset };
    reader.pending.add(offset);
    cx.spawn(async (cx) => {
      try {
        const result = await fetchAgentSession(target, { ...entry.sessionLookup, prevRev: null, activityPage });
        if (current()) reader.accept(offset, result.ok && result.sessionId === sessionId ? result.activityPage : undefined);
      } catch {
        if (current()) reader.accept(offset, undefined);
      } finally {
        reader.pending.delete(offset);
        if (this.currentAddress === conv.address && current()) {
          this.readActivities(conv, reader, cx);
          cx.notify();
        }
      }
    });
  }

  renderActivityList(
    t: Theme,
    conv: Conversation,
    reader: ActivityReader,
    key: string,
    rowId: string,
    renderItem: (act: Activity, idx: number) => ReturnType<typeof v_flex>,
  ) {
    const entry = conv.entry;
    const long = reader.length > ACTIVITY_PAGE_SIZE || (this.activityReaders.get(conv)?.size ?? 0) > 1;
    const offset = long ? this.scroll.offset().y : 0;
    const row = long && entry ? locateMessage(transcriptRows(entry.messages), this.rowHeights, rowId, this.zoom, entry.hasEarlier) : null;
    const height = long ? (this.viewportHeight || this.bodyHeight) / this.zoom || 800 : 800;
    const top = row ? offset - row.top - reader.prefix - 32 : 0;
    if (long) this.activityScroll = offset;
    const { before, chunks, after } = reader.window(top, height);
    const spacer = (size: number) => div().w_full().flex_none().h(size);
    return v_flex()
      .w_full()
      .when(before > 0, (el) => el.child(spacer(before)))
      .children(
        chunks.map(({ offset, size }) => {
          const page = reader.pages.get(offset);
          const id = key + "-steps-" + offset;
          if (!page) {
            const failed = reader.failed.has(offset);
            return v_flex()
              .id(id + (failed ? "-error" : "-pending-") + reader.ref)
              .w_full()
              .h(size)
              .flex_none()
              .when(!failed, (el) =>
                el
                  .on_size_change((_size, cx) => this.readActivities(conv, reader, cx))
                  .child(div().text_size(TEXT.meta).text_color(t.muted).child("Reading steps…")),
              )
              .when(failed, (el) =>
                el.child(
                  h_flex()
                    .items_center()
                    .gap(6)
                    .child(div().text_size(TEXT.meta).text_color(t.ansi1).child("Could not read these steps."))
                    .child(
                      chatButton(t, id + "-retry", "Retry", false, (_e, cx) => {
                        reader.failed.delete(offset);
                        this.readActivities(conv, reader, cx);
                        cx.notify();
                      }),
                    ),
                ),
              );
          }
          return v_flex()
            .id(id)
            .w_full()
            .flex_none()
            .gap(6)
            .pb(6)
            .when(long, (el) =>
              el.on_size_change((size, cx) => {
                const measured = size.height / this.zoom;
                if (measured > 0 && reader.heights.get(offset) !== measured) {
                  reader.heights.set(offset, measured);
                  cx.notify();
                }
              }),
            )
            .children(page.items.map((act, idx) => renderItem(act, offset + idx)));
        }),
      )
      .when(after > 0, (el) => el.child(spacer(after)));
  }

  renderActivityGroup(t: Theme, addr: string, msgId: string, blockIdx: number, group: ActivityGroup, key: string, rowId: string) {
    const { items, overview } = group;
    const conv = this.conversation(addr);
    const reader = this.activityReader(conv, msgId, blockIdx, group);
    const renderItem = (act: Activity, idx: number) => this.renderActivityItem(t, addr, msgId, blockIdx, key, act, idx);
    if (items.length === 1 && items[0]?.kind === "notice") return renderItem(items[0], 0);
    if (reader) reader.mounted = true;
    const open = Boolean(reader);
    const summary = summarizeActivities(items, overview);
    const sessionId = conv?.entry?.sessionId;
    const epoch = conv?.epoch;

    return v_flex()
      .w_full()
      .rounded(RADIUS.card)
      .when(open, (el) => el.bg(t.surface))
      .overflow_hidden()
      .child(
        actionButton(t, `act-toggle-${addr}-${msgId}-b${blockIdx}`, `${open ? "Collapse" : "Expand"} · ${summary}`)
          .w_full()
          .px(8)
          .py(4)
          .gap(7)
          .rounded(RADIUS.card)
          .items_center()
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            if (!conv?.entry || this.conversation(addr) !== conv || conv.epoch !== epoch || conv.entry.sessionId !== sessionId) return;
            const block = conv.entry.messages.find((m) => m.id === msgId)?.blocks?.[blockIdx];
            if (block?.kind !== "activities" || block.overview?.ref !== overview?.ref) return;
            if (this.activityReader(conv, msgId, blockIdx, block) !== reader) return;
            detachFromBottom(this);
            const id = msgId + ":" + blockIdx;
            if (reader) this.activityReaders.get(conv)?.delete(id);
            else {
              const next = new ActivityReader(sessionId, msgId, blockIdx, block, conv.epoch);
              const readers = this.activityReaders.get(conv) ?? new Map<string, ActivityReader>();
              readers.set(id, next);
              this.activityReaders.set(conv, readers);
              if (overview) this.readActivities(conv, next, cx);
            }
            cx.notify();
          })
          .child(icon(open ? "chevron-down" : "chevron-right", 13, t.dim))
          .child(
            div()
              .min_w(0)
              .truncate()
              .text_size(TEXT.ui)
              .font_medium()
              .text_color(overview?.failed || items.some((item) => item.result?.status === "failed") ? t.ansi1 : t.muted)
              .child(summary ?? ""),
          ),
      )
      .when(open, (el) =>
        el.child(
          v_flex()
            .w_full()
            .px(12)
            .pb(overview ? 4 : 10)
            .pt(4)
            .gap(6)
            .children(
              overview && reader && conv ? [this.renderActivityList(t, conv, reader, key, rowId, renderItem)] : items.map(renderItem),
            ),
        ),
      );
  }

  renderActivityItem(t: Theme, addr: string, msgId: string, blockIdx: number, key: string, act: Activity, idx: number) {
    const detailKey = `${key}:i${idx}`;
    const hasDetail = Boolean(act.detail || act.patch || act.result?.text || act.steps);
    const detailOpen = this.expandedDetails.has(detailKey);
    const dotColor = act.kind === "notice" ? t.foreground : act.kind === "thinking" ? t.muted : t.dim;
    return v_flex()
      .id(`act-item-${addr}-${msgId}-b${blockIdx}-${idx}`)
      .gap(4)
      .child(
        (hasDetail ? actionButton(t, `activity-${detailKey}`, `${detailOpen ? "Collapse" : "Expand"} · ${act.title}`) : h_flex())
          .gap(7)
          .items_center()
          .when(hasDetail, (row) =>
            row
              .cursor_pointer()
              .rounded(RADIUS.badge)
              .px(4)
              .py(2)
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.toggleSection(this.expandedDetails, detailKey, detailOpen, cx)),
          )
          .child(div().size(6).rounded_full().flex_none().bg(dotColor))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .when(act.kind !== "notice", (el) => el.truncate())
              .text_size(TEXT.ui)
              .text_color(act.kind === "notice" ? t.foreground : t.muted)
              .child(act.title),
          )
          .when(Boolean(act.patch), (row) =>
            !act.patch
              ? row
              : row
                  .child(div().text_size(TEXT.meta).text_color(t.ansi2).child(`+${act.patch.added}`))
                  .child(div().text_size(TEXT.meta).text_color(t.ansi1).child(`−${act.patch.removed}`)),
          )
          .when(Boolean(act.result), (row) =>
            !act.result
              ? row
              : row.child(
                  div()
                    .text_size(TEXT.meta)
                    .text_color(act.result.status === "failed" ? t.ansi1 : t.dim)
                    .child(
                      {
                        failed: "Failed",
                        interrupted: "Interrupted",
                        rejected: "Rejected",
                        running: "Running",
                        completed: "Done",
                        returned: "Returned",
                      }[act.result.status] || act.result.status,
                    ),
                ),
          )
          .when(hasDetail, (row) => row.child(icon(detailOpen ? "chevron-down" : "chevron-right", 11, t.dim))),
      )
      .when(detailOpen && Boolean(act.patch), (el) =>
        !act.patch
          ? el
          : el.child(
              v_flex()
                .ml(13)
                .p(8)
                .rounded(RADIUS.control)
                .bg(t.background)
                .border_1()
                .border_color(t.border)
                .child(div().pb(4).text_size(TEXT.meta).text_color(t.muted).child("Requested edit"))
                .when(Boolean(act.patch.file), (box) =>
                  box.child(
                    div()
                      .text_size(TEXT.meta)
                      .text_color(t.foreground)
                      .child(act.patch?.file ?? ""),
                  ),
                )
                .children(
                  act.patch.lines.map((line) => {
                    const color = line.startsWith("+") ? t.ansi2 : line.startsWith("-") ? t.ansi1 : t.muted;
                    return div().font_family("monospace").text_size(TEXT.meta).line_height("17px").text_color(color).child(line);
                  }),
                )
                .when(act.patch.hidden > 0, (box) =>
                  box.child(div().pt(4).text_size(TEXT.meta).text_color(t.dim).child(`… ${act.patch?.hidden} more lines`)),
                ),
            ),
      )
      .when(detailOpen && Boolean(act.steps), (el) => el.child(this.renderPlanSteps(t, detailKey + "-steps", act.steps ?? [])))
      .when(Boolean(act.detail) && detailOpen, (el) =>
        el.child(
          div()
            .ml(13)
            .p(8)
            .rounded(RADIUS.control)
            .bg(t.background)
            .border_1()
            .border_color(t.border)
            .text_size(TEXT.meta)
            .line_height("17px")
            .text_color(t.dim)
            .child(act.detail ?? ""),
        ),
      )
      .when(detailOpen && Boolean(act.result?.text), (el) =>
        !act.result ? el : el.child(this.renderSavedOutput(t, addr, msgId, blockIdx, idx, act.result, detailKey)),
      );
  }

  renderQuestions(t: Theme, active: Target, key: string, block: Questions, latest: boolean) {
    const canReply = latest && block.async && block.pending && !this.waitingForChoice(active);
    const available = canReply ? this.draftContextOwner(active) : null;
    const draft = (text: string, label: string, suffix: string) =>
      chatButton(t, key + suffix, label, false, (_e, cx) => {
        if (!available?.() || !this.entryOf(active.address)?.messages.at(-1)?.blocks?.includes(block)) return;
        this.appendContext(text, cx);
      });
    return v_flex()
      .w_full()
      .p(12)
      .gap(12)
      .rounded(RADIUS.card)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .when(Boolean(block.prompt), (el) =>
        el.child(
          div()
            .w_full()
            .whitespace_normal()
            .font_medium()
            .text_size(TEXT.body)
            .text_color(t.foreground)
            .child(block.prompt ?? ""),
        ),
      )
      .children(
        block.questions.map((q, i) => {
          const answer = q.answers?.map((s) => s.replace(/^user_note: /, "Note · ")).join("\n");
          const quote = q.text
            .split("\n")
            .map((line) => "> " + line)
            .join("\n");
          return v_flex()
            .w_full()
            .gap(6)
            .child(
              div()
                .text_size(TEXT.meta)
                .text_color(t.muted)
                .child(block.questions.length > 1 ? "Question " + (i + 1) + " of " + block.questions.length : "Question"),
            )
            .child(div().w_full().whitespace_normal().font_medium().text_size(TEXT.body).text_color(t.foreground).child(q.text))
            .when(Boolean(q.description), (el) =>
              el.child(
                div()
                  .w_full()
                  .whitespace_normal()
                  .text_size(TEXT.ui)
                  .text_color(t.muted)
                  .child(q.description ?? ""),
              ),
            )
            .when(Boolean(answer), (el) =>
              el.child(
                h_flex()
                  .gap(7)
                  .items_start()
                  .child(icon("check", 14, t.muted))
                  .child(
                    div()
                      .flex_1()
                      .whitespace_normal()
                      .text_size(TEXT.body)
                      .text_color(t.foreground)
                      .child(answer ?? ""),
                  ),
              ),
            )
            .when(!answer, (el) =>
              el.children(
                q.options.map((choice, j) =>
                  v_flex()
                    .gap(2)
                    .w_full()
                    .child(
                      canReply
                        ? draft(quote + "\n\n" + choice.label, choice.label, "-q" + i + "-" + j)
                        : div()
                            .text_size(TEXT.ui)
                            .text_color(t.foreground)
                            .child("• " + choice.label),
                    )
                    .when(Boolean(choice.description), (row) =>
                      row.child(div().text_size(TEXT.meta).text_color(t.muted).child(choice.description)),
                    ),
                ),
              ),
            )
            .when(canReply && !answer, (el) =>
              el.child(
                h_flex()
                  .items_center()
                  .flex_wrap()
                  .gap(8)
                  .child(draft(quote, "Write a reply", "-reply-" + i))
                  .child(div().text_size(TEXT.meta).text_color(t.muted).child("Choices are added to your draft.")),
              ),
            );
        }),
      );
  }

  renderAssistantTurn(t: Theme, active: Target, msg: TranscriptRow) {
    const addr = active.address;
    const rowKey = messageViewKey(addr, this.entryOf(addr)?.sessionId, msg.id);
    const label = active.program?.name || "Assistant";
    const blocks = msg.blocks ?? [];
    const source = msg.part?.source ?? msg;
    const last = !msg.part || msg.part.last;
    const canCopy = last && source.blocks?.some((b) => (b.kind === "markdown" && b.text) || b.kind === "questions");
    const entry = this.entryOf(addr);
    const latest = entry?.messages.at(-1) === source;
    const prompt = latest && !pendingBlockedRequest(active, entry) ? entry?.termParsed?.meta : null;
    if (blocks.length === 1 && blocks[0]?.kind === "questions" && liveQuestion(blocks[0], prompt)) return div();
    const worked = last ? this.turnDurations?.get(source.id) : null;
    const renderBlock = (block: (typeof blocks)[number], bIdx: number) => {
      const key = rowKey + "-b" + bIdx;
      if (block.kind === "questions") {
        if (liveQuestion(block, prompt)) return div();
        return div()
          .w_full()
          .pl(this.narrowPane ? 0 : 30)
          .child(this.renderQuestions(t, active, key, block, latest));
      }
      if (block.kind === "plan" || block.kind === "proposal") {
        return div()
          .w_full()
          .pl(this.narrowPane ? 0 : 30)
          .child(block.kind === "plan" ? this.renderPlanSteps(t, key, block.steps) : this.renderProposal(t, addr, key, block.text));
      }
      if (block.kind === "activities") {
        return div()
          .id(`blk-${addr}-${msg.id}-b${bIdx}`)
          .w_full()
          .pl(this.narrowPane ? 0 : 30)
          .child(this.renderActivityGroup(t, addr, source.id, (msg.part?.block ?? 0) + bIdx, block, key, msg.id));
      }
      const md = cachedAssistantMarkdown(block);
      if (!md.trim()) return div();
      return div()
        .id(`blk-${addr}-${msg.id}-b${bIdx}`)
        .w_full()
        .pl(this.narrowPane ? 0 : 30)
        .text_size(TEXT.read)
        .line_height("22px")
        .text_color(t.foreground)
        .child(this.renderSelectableMarkdown(t, addr, key, md));
    };
    const conv = this.conversation(addr);
    const content: ReturnType<typeof div>[] = [];
    const segment: ReturnType<typeof div>[] = [];
    let prefix = !msg.part || msg.part.first ? 32 : 0;
    for (const [index, block] of blocks.entries()) {
      const reader =
        block.kind === "activities" && block.overview ? this.activityReader(conv, source.id, (msg.part?.block ?? 0) + index, block) : null;
      if (reader) {
        if (segment.length) {
          content.push(
            v_flex()
              .id(rowKey + "-before-" + index)
              .w_full()
              .gap(10)
              .children(segment.splice(0))
              .on_size_change((size, cx) => {
                const height = size.height / this.zoom;
                if (reader.preceding !== height) {
                  reader.preceding = height;
                  cx.notify();
                }
              }),
          );
          prefix += reader.preceding + 10;
        }
        reader.prefix = prefix;
      }
      segment.push(renderBlock(block, index));
    }
    content.push(...segment);

    return h_flex()
      .id(`row-${addr}-${msg.id}`)
      .w_full()
      .justify_center()
      .px(this.gutter)
      .on_size_change((sz, cx) => this.measureMessage(msg.id, sz, cx))
      .child(
        v_flex()
          .w_full()
          .max_w(760)
          .gap(10)
          .when(!msg.part || msg.part.first, (col) =>
            col.child(
              h_flex()
                .items_center()
                .gap(8)
                .child(
                  h_flex()
                    .size(22)
                    .flex_none()
                    .items_center()
                    .justify_center()
                    .rounded_full()
                    .bg(t.surface)
                    .border_1()
                    .border_color(t.border)
                    .child(programIcon(active.program, 13, t.foreground)),
                )
                .child(div().text_size(TEXT.ui).font_semibold().text_color(t.muted).child(label))
                .when(Boolean(msg.model), (el) => el.child(div().text_size(TEXT.meta).text_color(t.dim).child(`· ${msg.model}`))),
            ),
          )
          .children(content)
          .when(Boolean(worked || canCopy), (col) =>
            col.child(
              h_flex()
                .pl(this.narrowPane ? 0 : 30)
                .h(22)
                .gap(8)
                .items_center()
                .when(Boolean(worked), (row) =>
                  row.child(
                    div()
                      .text_size(TEXT.meta)
                      .text_color(t.dim)
                      .child((this.narrowPane ? "" : "Worked for ") + worked),
                  ),
                )
                .when(Boolean(canCopy), (row) => row.child(this.renderCopy(t, addr, source, () => assistantCopyText(source)))),
            ),
          ),
      );
  }

  renderBlockedCard(t: Theme, active: Target, approvalLines: string[], approvalKind: string | null, pending = false) {
    const approvalContext = this.entryOf(active.address)?.termParsed?.meta.approvalContext;
    const request = this.actionSnapshot(active, { approvalLines, approvalKind, approvalContext });
    const displayLines = request?.agentKey === "copilot" && approvalKind === "menu" ? copilotPermissionLines(approvalLines) : approvalLines;
    const native =
      hasAnswerField(request?.prompt) ||
      isClaudeRequest(approvalKind) ||
      isPiRequest(approvalKind) ||
      ["codex-decision", "codex-question", "opencode-permission"].includes(approvalKind ?? "");
    const controls = active.status === "blocked" || native ? requestControls(approvalKind ?? "", approvalLines) : [];
    const rowChoices = new Map(controls.filter((item) => item.lineIndex != null).map((item) => [item.lineIndex, item]));
    const continuations = new Set();
    for (const choice of rowChoices.values()) {
      for (let line = (choice.lineIndex ?? 0) + 1; line <= (choice.endLineIndex ?? 0); line++) continuations.add(line);
    }
    // The native controls replace terminal-only instructions at the end of a prompt.
    let footer = approvalLines.length;
    if (
      isPiRequest(approvalKind) &&
      footer > 1 &&
      /^(?:Tab\/←→ navigate|↑↓ navigate|Enter to submit) • /.test(approvalLines.at(-1) ?? "")
    ) {
      footer--;
      if (approvalKind === "pi-submit" && approvalLines[footer - 1]?.trim() === "Press Enter to submit") footer--;
      if (approvalKind === "pi-answer" || approvalKind === "pi-input") {
        const first = approvalLines.findIndex((line) => /^  1\. |^> 1\. /.test(line));
        if (first > 0) footer = first;
      }
    } else if (approvalKind === "opencode-answer") footer = approvalLines.findIndex((line) => /^1\. /.test(line));
    else if (["opencode-question", "copilot-answer", "copilot-question", "grok-question", "grok-answer"].includes(approvalKind ?? ""))
      footer--;
    else if (rowChoices.size || hasAnswerField(request?.prompt) || (approvalKind === "codex-question" && controls.length)) {
      while (footer > 0) {
        const line = approvalLines[footer - 1]?.trim() ?? "";
        if (
          line &&
          !/^(?:Press \S+ to confirm or \S+ to (?:cancel|go back)|\S+ to (?:submit (?:answer|all)|interrupt|add notes|navigate questions)|tab or esc to clear notes|⌃p \/ ⌃n change question|(?:↑\s*\/?\s*↓|Enter) (?:to )?(?:select|confirm|navigate)|enter submit\s+escape\/ctrl\+c cancel)/i.test(
            line,
          )
        )
          break;
        footer--;
      }
    }
    const title = pending
      ? "Reading the input request…"
      : approvalKind === "retry-wait"
        ? "Usage limit reached"
        : approvalKind === "auth"
          ? "Sign in using the terminal"
          : approvalKind === "permission"
            ? "Review this permission in the terminal"
            : approvalKind === "opencode-permission"
              ? "OpenCode permission request"
              : "Agent needs your input";
    const claudeAsk = approvalKind === "claude-question" || approvalKind === "claude-answer";
    const copilotMulti = approvalKind?.startsWith("copilot-") && approvalLines.at(-1)?.includes("space toggle");
    const busy = this.sendingTo.has(active.address);
    const selecting = busy && this.#selecting?.request.address === active.address ? this.#selecting : null;
    const intended = selecting?.choice.indexIn(request.prompt) ?? -1;
    const canSubmit = intended >= 0 && !selecting?.choice.submit;
    const progress = intended < 0 ? "Applying…" : canSubmit ? "Selecting…" : "Submitting…";
    const btn = (id: string, label: string, primary: boolean, onClick: Parameters<typeof chatButton>[4]) =>
      chatButton(t, id, label, primary, onClick).when(busy && id !== "inspect-terminal" && !(id === "appr-enter" && canSubmit), (el) =>
        el.disabled(true).opacity(0.55),
      );

    return h_flex()
      .id(`blocked-${active.address}`)
      .w_full()
      .justify_center()
      .px(this.gutter)
      .on_size_change((sz, cx) => this.handleRowSizeChange(`${active.address}:blocked`, sz, cx))
      .child(
        v_flex()
          .w_full()
          .max_w(760)
          .p(this.narrowPane ? 8 : 14)
          .gap(10)
          .rounded(RADIUS.card)
          .bg(t.surface)
          .border_1()
          .border_color(t.blocked)
          .child(
            h_flex()
              .items_center()
              .gap(8)
              .child(div().size(8).rounded_full().bg(t.blocked))
              .child(div().text_size(TEXT.body).font_semibold().text_color(t.blocked).child(title))
              .when(busy, (row) => row.child(div().text_size(TEXT.meta).text_color(t.muted).child(progress))),
          )
          .when(approvalLines.length > 0, (el) =>
            el.child(
              v_flex()
                .p(10)
                .gap(3)
                .rounded(RADIUS.card)
                .bg(t.background)
                .border_1()
                .border_color(t.border)
                .id("approval-options-" + active.address)
                .max_h(360)
                .overflow_y_scroll()
                .children(
                  displayLines.flatMap((line, i) => {
                    const choice = rowChoices.get(i);
                    if (choice) {
                      const selected = intended >= 0 ? choice.index === intended : /^\s*[❯›>→▸▶]/u.test(line);
                      return [
                        Button.new("appr-l-" + i)
                          .tab_stop(true)
                          .accessibility_label(choice.label)
                          .when(busy, (el) => el.disabled(true).opacity(0.55))
                          .w_full()
                          .p(8)
                          .rounded(RADIUS.control)
                          .border_1()
                          .border_color(selected ? t.accent : t.input)
                          .bg(selected ? t.selected : t.raised)
                          .text_color(t.foreground)
                          .cursor_pointer()
                          .hover((s) => s.bg(t.hover))
                          .focus((s) => s.border_color(t.accent))
                          .on_click((_e, cx) =>
                            choice.key
                              ? this.sendQuickApproval(cx, request, choice.key)
                              : choice.index === undefined
                                ? undefined
                                : this.runUserAction(cx, request, { kind: "request-option", index: choice.index }),
                          )
                          .child(
                            h_flex()
                              .w_full()
                              .gap(8)
                              .items_center()
                              .child(div().flex_1().min_w(0).whitespace_normal().text_size(TEXT.body).child(choice.label))
                              .when(selected && !claudeAsk && !copilotMulti, (row) => row.child(icon("check", 14, t.accent))),
                          ),
                      ];
                    }
                    if (!line.trim() || i >= footer || continuations.has(i)) return [];
                    if (approvalKind === "claude-permission" && /^\s*╌{3,}\s*$/u.test(line))
                      return [div().w_full().h(1).flex_none().bg(t.border)];
                    if (approvalKind === "codex-answer" && /^\s*› (?:Type your answer(?: \(optional\))?|Add notes)\s*$/u.test(line))
                      return [];
                    return [
                      div()
                        .id("appr-text-" + i)
                        .text_size(TEXT.ui)
                        .text_color(t.foreground)
                        .child(line),
                    ];
                  }),
                ),
            ),
          )
          .when(approvalKind === "opencode-permission", (el) =>
            el.child(
              div().text_size(TEXT.ui).text_color(t.muted).child("Open the terminal to see and confirm the highlighted permission."),
            ),
          )
          .child(
            h_flex()
              .flex_wrap()
              .gap(8)
              .items_center()
              .children(
                controls
                  .filter(
                    (item) =>
                      item.lineIndex == null &&
                      !controls.some((row) => row.lineIndex != null && (item.label === "Confirm selection" || item.label === row.label)),
                  )
                  .map(({ key, label }) =>
                    btn(`appr-${key}`, key === "enter" && this.holdingDraft ? "Write answer" : label, key === "enter", (_e, cx) => {
                      if (key === "enter" && selecting) {
                        if (canSubmit && this.#selecting === selecting && this.isActionTarget(selecting.request)) {
                          selecting.choice.submit = true;
                          cx.notify();
                        }
                        return;
                      }
                      if (key) this.sendQuickApproval(cx, request, key);
                    }),
                  ),
              )
              .child(btn("inspect-terminal", "Open Terminal", false, () => this.openUnderlyingTerminal(active))),
          ),
      );
  }

  renderSuggestions(t: Theme, draft: Mention, items: Suggestion[], loading: boolean, error: string | undefined) {
    const target = this.messageTarget;
    const selected = this.suggestionIndex(items);
    const list = v_flex()
      .id("file-suggestions")
      .role("list_box")
      .w(Math.max(1, Math.min(760, this.bodyWidth / this.zoom - 2 * this.gutter)))
      .p(4)
      .rounded(RADIUS.card)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .shadow_md()
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation());
    if (!items.length) {
      return list.child(
        div()
          .px(10)
          .py(8)
          .text_size(TEXT.ui)
          .text_color(t.muted)
          .child(error || (loading ? "Finding project files…" : "No matching files")),
      );
    }
    const rows = Math.max(1, Math.floor((this.viewportHeight / this.zoom - 8) / SUGGEST_ROW_H));
    return list.child(
      v_flex()
        .id("file-results")
        .h(Math.min(9, rows, items.length) * SUGGEST_ROW_H)
        .overflow_y_scrollbar()
        .track_scroll(this.suggestList)
        .on_size_change((_size, cx) => {
          this.suggestList.scroll_to_item(selected);
          cx.notify();
        })
        .children(
          items.map((item, index) => {
            const on = index === selected;
            const start = item.name.lastIndexOf("/") + 1;
            return h_flex()
              .id(`file-${item.id}`)
              .role("list_box_option")
              .aria_selected(on)
              .when(on, (el) => el.aria_active_descendant())
              .h(SUGGEST_ROW_H)
              .flex_none()
              .items_center()
              .gap(8)
              .px(8)
              .rounded(RADIUS.control)
              .when(on, (el) => el.bg(t.selected))
              .cursor_pointer()
              .on_mouse_move((_e, cx) => {
                if (this.highlightedCommand === item.id) return;
                this.highlightedCommand = item.id;
                cx.notify();
              })
              .on_click((_e, cx) => {
                if (!this.isActionTarget(target)) return;
                const current = this.mentionTrigger();
                if (current?.start === draft.start && current.end === draft.end && current.query === draft.query) {
                  const active = this.active();
                  if (active) this.handleMenuAction("complete", active, cx, true, item.id);
                }
              })
              .child(icon("file", 13, t.muted))
              .child(
                div()
                  .min_w(0)
                  .truncate()
                  .text_size(TEXT.body)
                  .font_semibold()
                  .child(pathLabel(item.name.slice(start))),
              )
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(TEXT.ui)
                  .text_color(t.muted)
                  .child(pathLabel(item.name.slice(0, start))),
              )
              .tooltip(item.dispatch);
          }),
        ),
    );
  }

  dismissPicker(active: Target, cx: Context) {
    if (!active) return false;
    const entry = this.entryOf(active.address) ?? null;
    const prompt = pendingBlockedRequest(active, entry) ? null : entry?.termParsed?.meta;
    const key = promptDismissKey(prompt, active.status);
    if (!key) return false;
    this.sendQuickApproval(cx, this.actionSnapshot(active, prompt), key);
    return true;
  }

  renderPickerCard(t: Theme, active: Target, picker: Picker, room: number) {
    const request = this.actionSnapshot(active, { picker, approvalLines: [] });
    const levels = picker.kind === "pi-thinking";
    const clear = picker.cancelKey === "ctrl+u";
    const command = clear || picker.kind === "copilot-command";
    const busy = this.sendingTo.has(active.address);
    const btn = (id: string, label: string, primary: boolean, onClick: Parameters<typeof chatButton>[4]) =>
      chatButton(t, id, label, primary, onClick).when(busy && !["pk-term", "model-sign-in-terminal", "pk-esc"].includes(id), (el) =>
        el.disabled(true).opacity(0.55),
      );

    const card = h_flex()
      .id(`picker-${active.address}`)
      .key_context("AgentChatPicker")
      .on_action("agent-chat-dismiss-picker", (_e, cx) => {
        if (this.dismissPicker(active, cx)) cx.stop_propagation();
      })
      .w_full();
    const body = v_flex()
      .id(`picker-body-${active.address}`)
      .w_full()
      .max_h(room)
      .overflow_y_scroll()
      .p(this.narrowPane ? 8 : 14)
      .rounded(RADIUS.card)
      .bg(t.surface)
      .border_1();
    if (
      picker.kind === "sign-in" ||
      picker.kind === "terminal-only" ||
      (picker.selectedOptionIdx < 0 && typeof picker.searchQuery !== "string")
    ) {
      return card.child(
        body
          .gap(8)
          .border_color(t.border)
          .child(
            div()
              .text_size(TEXT.title)
              .font_semibold()
              .text_color(t.foreground)
              .child(picker.title ?? ""),
          )
          .child(
            div()
              .text_size(TEXT.ui)
              .text_color(t.muted)
              .child(
                picker.kind === "sign-in"
                  ? "Complete sign-in in the terminal to continue."
                  : picker.notice || "Open the terminal to use this menu.",
              ),
          )
          .child(
            (this.narrowPane ? v_flex() : h_flex())
              .gap(6)
              .when(clear || isInfoPanel(picker), (row) =>
                row.child(
                  btn("pk-esc", picker.cancelLabel ?? "Close", !clear, (_event, cx) =>
                    clear ? this.runUserAction(cx, request, { kind: "clear-command" }) : this.sendQuickApproval(cx, request, "escape"),
                  ).when(this.narrowPane, (el) => el.px(4)),
                ),
              )
              .child(
                btn(
                  "model-sign-in-terminal",
                  command ? "Resume command" : this.narrowPane ? "Terminal" : "Open terminal",
                  !isInfoPanel(picker),
                  () => (command ? this.openCommands(active) : this.openUnderlyingTerminal(active)),
                ).when(this.narrowPane, (el) => el.px(4)),
              ),
          ),
      );
    }

    const optByLineIdx = new Map(picker.options.map((opt, idx) => [opt.lineIndex, { opt, idx }]));
    const pageButton = (key: "up" | "down", id: string, label: string, arrow: string) =>
      btn(id, this.compactHeader ? arrow : label, false, (_e, cx) => this.runUserAction(cx, request, { kind: "page", key }))
        .px(7)
        .accessibility_label(label)
        .tooltip(label);
    return card.child(
      body
        .gap(10)
        .border_color(t.accent)
        .child(
          h_flex()
            .flex_none()
            .items_center()
            .justify_between()
            .flex_wrap()
            .gap(8)
            .child(
              h_flex()
                .max_w_full()
                .gap(8)
                .items_center()
                .child(icon(picker.kind === "pi-choice" ? "turns" : "slash", 14, t.accent))
                .child(
                  div()
                    .min_w(0)
                    .text_size(TEXT.body)
                    .font_semibold()
                    .text_color(t.foreground)
                    .child(picker.title || "Interactive selector"),
                ),
            )
            .child(
              h_flex()
                .max_w_full()
                .gap(5)
                .items_center()
                .flex_wrap()
                .when(busy, (row) => row.child(div().text_size(TEXT.meta).text_color(t.muted).child("Applying…")))
                .when(pickerPageSteps(picker, "up") > 0, (row) => row.child(pageButton("up", "picker-prev-page", "Previous page", "←")))
                .child(
                  div()
                    .text_size(TEXT.meta)
                    .text_color(t.dim)
                    .child(picker.total ? `${picker.position} of ${picker.total}` : picker.kind ? "" : "interactive"),
                )
                .when(pickerPageSteps(picker, "down") > 0, (row) => row.child(pageButton("down", "picker-next-page", "Next page", "→"))),
            ),
        )
        .when(typeof picker.searchQuery === "string" && !picker.options.length, (col) =>
          col.child(
            div()
              .text_size(TEXT.ui)
              .text_color(t.muted)
              .child(levels ? "No matching levels" : "No matching models"),
          ),
        )
        .when(Boolean(picker.notice), (row) =>
          row.child(
            div()
              .flex_none()
              .text_size(TEXT.ui)
              .text_color(t.muted)
              .child(picker.notice ?? ""),
          ),
        )
        .when(picker.lines.length > 0, (col) =>
          col.child(
            v_flex()
              .id(`picker-lines-${active.address}`)
              .min_h(56)
              .max_h(260)
              .flex_shrink_1()
              .gap(2)
              .overflow_y_scroll()
              .track_scroll(this.pickerList)
              .on_size_change((_size, cx) => {
                const line = picker.options[picker.selectedOptionIdx]?.lineIndex;
                if (line != null) {
                  this.pickerList.scroll_to_item(line);
                  cx.notify();
                }
              })
              .children(
                picker.lines.map((line, i) => {
                  const optMeta = optByLineIdx.get(i);
                  if (!line.trim()) return div().id(`pk-sp-${i}`).h(4);
                  if (optMeta) {
                    const { opt, idx } = optMeta;
                    const canJump = pickerRowAvailable(picker, idx);
                    const permissionMode = picker.kind === "copilot-permissions";
                    const label = [
                      opt.text,
                      opt.provider,
                      (permissionMode || levels) && opt.description,
                      opt.current && (picker.currentLabel || (permissionMode ? "Current mode" : "Current model")),
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      canJump
                        ? Button.new("pk-opt-" + i)
                            .tab_stop(true)
                            .accessibility_label(label)
                            .when(busy, (el) => el.disabled(true).opacity(0.55))
                            .focus((s) => s.border_color(t.accent).bg(t.hover))
                        : h_flex().id("pk-opt-" + i)
                    )
                      .w_full()
                      .flex_none()
                      .border_0()
                      .border_l_2()
                      .border_color("#00000000")
                      .tooltip([opt.text, opt.description, opt.provider].filter(Boolean).join(" · "))
                      .px(8)
                      .py(7)
                      .gap(8)
                      .items_center()
                      .rounded(RADIUS.control)
                      .bg(opt.selected ? t.selected : "#00000000")
                      .when(canJump, (el) =>
                        el
                          .cursor_pointer()
                          .hover((s) => s.bg(t.hover))
                          .on_click((_e, cx) => this.sendPickerJump(cx, request, idx)),
                      )
                      .child(
                        div()
                          .w(12)
                          .flex_none()
                          .text_size(TEXT.ui)
                          .text_color(opt.selected ? t.accent : t.dim)
                          .child(opt.selected ? "●" : "○"),
                      )
                      .child(
                        div()
                          .flex_1()
                          .min_w(0)
                          .when(!permissionMode, (d) => d.truncate())
                          .text_size(TEXT.ui)
                          .text_color(opt.selected ? t.foreground : t.muted)
                          .when(opt.selected, (d) => d.font_medium())
                          .child((permissionMode || levels) && opt.description ? opt.text + " · " + opt.description : opt.text),
                      )
                      .when(Boolean(opt.current), (row) => row.child(icon("check", 13, t.accent)));
                  }
                  return div().id(`pk-l-${i}`).px(8).py(1).text_size(TEXT.meta).text_color(t.dim).child(line);
                }),
              ),
          ),
        )
        .when(Boolean(picker.adjustment), (col) =>
          col.child(
            v_flex()
              .flex_none()
              .gap(5)
              .children((picker.details ?? []).map((line) => div().text_size(TEXT.ui).text_color(t.muted).child(line)))
              .child(
                h_flex()
                  .gap(5)
                  .flex_wrap()
                  .child(
                    btn("picker-variant-left", "Previous " + picker.adjustment?.toLowerCase(), false, (_e, cx) =>
                      this.sendQuickApproval(cx, request, "left"),
                    ).tooltip(`Previous ${picker.adjustment}`),
                  )
                  .child(
                    btn("picker-variant-right", "Next " + picker.adjustment?.toLowerCase(), false, (_e, cx) =>
                      this.sendQuickApproval(cx, request, "right"),
                    ).tooltip(`Next ${picker.adjustment}`),
                  )
                  .when(Boolean(picker.multipleFields), (row) =>
                    row.child(
                      btn(
                        "picker-next-field",
                        picker.adjustment?.toLowerCase() === "planner" ? "Edit executor" : "Edit planner",
                        false,
                        (_e, cx) => this.sendQuickApproval(cx, request, "tab"),
                      ),
                    ),
                  ),
              ),
          ),
        )
        .child(
          h_flex()
            .flex_none()
            .flex_wrap()
            .gap(8)
            .items_center()
            .when(pickerRowAvailable(picker, picker.selectedOptionIdx) && (picker.kind === "antigravity" || picker.adjustment), (row) =>
              row.child(btn("pk-enter", "Apply selection", true, (_e, cx) => this.sendQuickApproval(cx, request, "enter"))),
            )
            .when(Boolean(picker.cancelLabel) && picker.cancelLabel !== "Clear search", (row) =>
              row.child(btn("pk-esc", picker.cancelLabel ?? "Cancel", false, (_e, cx) => this.sendQuickApproval(cx, request, "escape"))),
            )
            .child(div().flex_1())
            .child(btn("pk-term", this.compactHeader ? "Terminal" : "Open Terminal", false, () => this.openUnderlyingTerminal(active))),
        ),
    );
  }

  renderEmptyState(t: Theme, active: Target, entry: Entry | null) {
    const conv = this.conversation(active.address);
    const ambiguous = conv?.lookup?.ambiguous;
    const pi = conv?.agentKey === "pi";
    const missing = conv?.lookup?.noSession && (ambiguous || entry?.pendingHistory || conv.lastResolvedSession || conv.lookup.piResumed);
    const unsaved = pi && missing && !ambiguous && launchSessionOptions("pi", active.foregroundArgv).piNoSession;
    const reading =
      conv?.sessionCheck ||
      conv?.session?.restored ||
      (!conv?.lookup && !entry?.sessionId && (entry?.pendingHistory || conv?.lane.running));
    const name = active.program?.name || "the agent";
    return v_flex()
      .id("chat-empty")
      .w_full()
      .px(this.gutter)
      .pt(this.compactHeader ? 32 : 64)
      .gap(10)
      .items_center()
      .child(
        h_flex()
          .size(40)
          .items_center()
          .justify_center()
          .rounded(RADIUS.card)
          .bg(t.surface)
          .child(programIcon(active.program, 20, t.foreground)),
      )
      .child(
        div()
          .w_full()
          .text_center()
          .text_size(TEXT.title)
          .font_semibold()
          .text_color(t.foreground)
          .child(
            entry?.sessionError
              ? "Could not read the conversation"
              : unsaved
                ? "Pi is running without saved history"
                : ambiguous && !pi
                  ? "Multiple conversations match"
                  : missing
                    ? "Could not match the conversation"
                    : reading
                      ? "Reading the conversation…"
                      : "Start a conversation with " + name,
          ),
      )
      .when(Boolean(ambiguous), (col) =>
        col.child(
          div()
            .max_w(380)
            .text_center()
            .px(12)
            .text_size(TEXT.ui)
            .text_color(t.muted)
            .child(
              pi
                ? "Run /session in Terminal, then return to Chat to match the conversation ID."
                : "In Terminal, scroll to a question unique to this conversation, then return to Chat.",
            ),
        ),
      )
      .when(Boolean(missing), (col) =>
        col.child(
          (this.narrowPane ? v_flex() : h_flex())
            .gap(8)
            .when(!unsaved, (row) => row.child(chatButton(t, "retry-history", "Retry", false, (_e, cx) => this.refresh(cx, true))))
            .child(
              chatButton(t, "inspect-history", this.narrowPane ? "Terminal" : "Open Terminal", false, () =>
                this.openUnderlyingTerminal(active),
              ).when(this.narrowPane, (el) => el.px(4)),
            ),
        ),
      )
      .when(!reading && !missing, (col) =>
        col.child(
          div()
            .w_full()
            .text_center()
            .text_size(TEXT.ui)
            .text_color(t.dim)
            .child(`${sendShortcut()} sends · / opens commands${this.compactHeader ? "" : " · Paste images or drop files"}`),
        ),
      );
  }

  outputKey(active: Target | null) {
    if (!active || this.openTerminalOutput !== active.address) return null;
    const meta = this.entryOf(active.address)?.termParsed?.meta;
    return JSON.stringify([active.address, active.processId, active.turn, meta?.outputPreview]);
  }

  drawLiveOutput() {
    const active = this.active();
    this.liveDrawn.output = this.outputKey(active);
    if (!active || !this.liveDrawn.output) return div();
    const t = chatTheme(theme());
    const preview = recentOutput(this.entryOf(active.address)?.termParsed?.meta?.outputPreview ?? "");
    const key = JSON.stringify([active.address, active.processId, active.turn]);
    this.outputSnapshot = preview ? followOutput(this.outputScroll, this.outputSnapshot, key, preview) : null;
    return v_flex()
      .id("terminal-output-" + key)
      .w_full()
      .px(12)
      .py(6)
      .max_h(200)
      .overflow_y_scroll()
      .track_scroll(this.outputScroll)
      .on_scroll_wheel((_e, cx) => {
        cx.stop_propagation();
        cx.notify();
      })
      .font_family("monospace")
      .text_size(TEXT.ui)
      .line_height("17px")
      .text_color(t.foreground)
      .child(
        div()
          .w_full()
          .flex_none()
          .child(this.outputSnapshot?.text ?? "No recent terminal output"),
      );
  }

  /** A redraw of the chat can change what the live parts show; they redraw only when notified. */
  syncLiveParts(active: Target | null, cx: Context) {
    if (this.liveSyncScheduled || (this.pillKey(active) === this.liveDrawn.pill && this.outputKey(active) === this.liveDrawn.output))
      return;
    this.liveSyncScheduled = true;
    cx.timer.after(0, (cx) => {
      this.liveSyncScheduled = false;
      const active = this.active();
      if (this.pillKey(active) !== this.liveDrawn.pill) cx.notify(this.livePill);
      if (this.outputKey(active) !== this.liveDrawn.output) cx.notify(this.liveOutput);
    });
  }

  renderMessages(t: Theme, active: Target, entry: Entry | null) {
    this.activityScroll = null;
    const conv = this.conversation(active.address);
    const readers = conv && this.prepareActivityReaders(conv);
    const turns = entry?.messages ?? [];
    const messages = transcriptRows(turns);
    const checkingRequest = pendingBlockedRequest(active, entry);
    const termMeta = checkingRequest ? null : entry?.termParsed?.meta;
    const approvalLines = termMeta?.approvalLines ?? [];
    const approvalKind = termMeta?.approvalKind ?? null;
    const picker = termMeta?.picker ?? null;
    const rows = [];

    if (entry?.hasEarlier) {
      const loading = Boolean(conv?.loadingOlder || (conv?.session?.restored && !entry.sessionError));
      rows.push(
        h_flex()
          .id("history-previous-page")
          .h(HEIGHT.row)
          .justify_center()
          .items_center()
          .child(
            actionButton(t, "chat-load-earlier", loading ? "Loading earlier messages" : "Load earlier messages")
              .disabled(loading)
              .px(12)
              .py(4)
              .rounded(RADIUS.control)
              .text_size(TEXT.ui)
              .text_color(t.muted)
              .when(!loading, (el) =>
                el
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => this.loadEarlier(active.address, cx)),
              )
              .child(loading ? "Loading earlier messages…" : "Load earlier messages"),
          ),
      );
    }

    const working = active.status === "working" || Boolean(termMeta?.claudeInterrupt);
    this.turnDurations = turnDurations(turns, working || (active.status === "blocked" && !picker));
    this.rowWindow = transcriptWindow(messages, this.rowHeights, {
      zoom: this.zoom,
      layoutRevision: this.layoutRevision,
      width: Math.min(760, this.bodyWidth / this.zoom - 2 * this.gutter) - 30,
      height: (this.viewportHeight || this.bodyHeight) / this.zoom || 800,
      offset: this.scroll.offset().y,
      earlier: Boolean(entry?.hasEarlier),
      follow: this.stickToBottom,
      anchor: this.restorePosition && this.restorePosition.sessionId === entry?.sessionId ? this.restorePosition : null,
    });
    for (const msg of messages) {
      const reserved = this.rowWindow?.hidden.get(msg.id);
      if (reserved != null) {
        rows.push(
          div()
            .id(`space-${active.address}-${msg.id}`)
            .flex_none()
            .w_full()
            .h(reserved)
            .on_size_change((size, cx) => this.handleRowSizeChange(msg.id, size, cx)),
        );
      } else {
        const row = msg.role === "user" ? this.renderUserBubble(t, active.address, msg) : this.renderAssistantTurn(t, active, msg);
        const min = this.rowWindow?.visible.get(msg.id);
        rows.push(min === undefined ? row : v_flex().flex_none().w_full().min_h(min).child(row.flex_none()));
      }
    }
    readers?.forEach((reader) => {
      if (!reader.mounted) reader.release();
    });
    if (!messages.length && entry && !working && active.status !== "blocked" && !picker && !approvalLines.length) {
      rows.push(this.renderEmptyState(t, active, entry));
    }

    if (approvalLines.length > 0 || (active.status === "blocked" && !picker)) {
      rows.push(this.renderBlockedCard(t, active, approvalLines, approvalKind, checkingRequest));
    }

    rows.push(div().id(`chat-bottom-sentinel-${active.address}`).h(12).w_full());
    this.lastRowCount = rows.length;

    const scroll = this.scroll;
    if (this.restorePosition && entry && !conv?.loadingOlder && (!conv?.session?.restored || entry.sessionError)) {
      const anchor = this.restorePosition;
      this.restorePosition = null;
      const index = anchor.sessionId === entry.sessionId ? messages.findIndex((m) => m.id === anchor.messageId) : -1;
      if (index >= 0) {
        this.pendingScrollBottom = false;
        this.stickToBottom = false;
        this.scrollLockUntil = Date.now() + 650;
        const zoom = this.zoom;
        const top = locateMessage(messages, this.rowHeights, anchor.messageId, zoom, entry.hasEarlier)?.top;
        const rowHeight = this.rowHeights.get(anchor.messageId);
        const height = this.viewportHeight / zoom || anchor.viewport;
        if (top != null && rowHeight != null && height > 0) {
          // A viewport-sized absolute child lets GPUI reveal an exact offset
          // inside a message, including after new rows have been prepended.
          const offset = top + offsetWithinMessage(anchor, rowHeight / zoom, this.layoutRevision);
          rows.push(div().absolute().left(0).top(Math.max(0, offset)).w(1).h(height));
          scroll.scroll_to_item(rows.length - 1);
        } else {
          scroll.scroll_to_item(index + (entry.hasEarlier ? 1 : 0));
          if (top == null || rowHeight == null) this.restorePosition = anchor;
        }
      } else {
        this.stickToBottom = true;
        this.pendingScrollBottom = true;
      }
    }
    if (this.pendingScrollBottom && entry && rows.length > 0) {
      scroll.scroll_to_item(rows.length - 1);
      this.pendingScrollBottom = false;
    }

    return v_flex()
      .id(`chat-stream-${active.address}`)
      .flex_1()
      .min_h(0)
      .w_full()
      .pt(20)
      .gap(MESSAGE_GAP)
      .overflow_y_scrollbar()
      .track_scroll(scroll)
      .on_size_change((sz, cx) => this.handleViewportSizeChange(sz, cx))
      .on_scroll_wheel((e, cx) => this.handleScrollWheel(e, cx))
      .children(rows);
  }

  measure(part: "headerHeight" | "inputHeight" | "bodyHeight", size: Size, cx: Context) {
    if (Math.abs(this[part] - size.height) < 0.5) return;
    this[part] = size.height;
    cx.notify();
  }

  renderImages(t: Theme, images: PastedImage[], key: string, address?: string) {
    const machine = address && machineOf(address);
    const owner = address && this.draftStore.owner(address);
    return h_flex()
      .id("pasted-images-" + key)
      .when(Boolean(address), (el) => el.w_full())
      .flex_none()
      .gap(8)
      .flex_wrap()
      .max_h(152)
      .overflow_y_scroll()
      .children(
        images.map((item, index) => {
          const factor = Math.min((address ? 88 : 160) / item.width, (address ? 60 : 124) / item.height);
          const label = "Image " + (index + 1);
          const chip = h_flex()
            .id(item.name)
            .flex_none()
            .items_center()
            .rounded(RADIUS.control)
            .bg(t.raised)
            .border_1()
            .border_color(t.border)
            .p(4)
            .gap(4)
            .tooltip(label + " · " + item.width + " × " + item.height + (machine ? " · Copy to " + machine + " on send" : ""))
            .child(
              item.preview === false
                ? div().text_size(TEXT.meta).text_color(t.muted).child(label)
                : image(thumbnail(item.name))
                    .w(Math.max(1, Math.round(factor * item.width)))
                    .h(Math.max(1, Math.round(factor * item.height)))
                    .flex_none(),
            );
          if (!address) return chip;
          return chip.child(
            actionButton(t, "remove-" + item.name, "Remove " + label.toLowerCase())
              .size(22)
              .items_center()
              .justify_center()
              .rounded(RADIUS.badge)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .tooltip("Remove image")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                const current = this.#draftSnapshot?.images;
                if (
                  !current?.includes(item) ||
                  this.currentTarget()?.address !== address ||
                  this.draftStore.owner(address) !== owner ||
                  this.draftStore.changed(address)
                )
                  return;
                this.updateImages(
                  current.filter((other) => other.name !== item.name),
                  cx,
                );
                cx.spawn(async () => {
                  await removeImage(appHome(), item.name, fs.unlink);
                });
                this.composer.focus();
              })
              .child(icon("close", 13, t.muted)),
          );
        }),
      );
  }

  renderComposer(t: Theme, active: Target, entry: Entry | null, cx: Context) {
    const answering = this.answer && !this.holdingDraft;
    const images = answering ? [] : (this.#draftSnapshot?.images ?? []);
    const editor = answering ? this.answerEditor : this.composer;
    const questionKey = this.answer?.key;
    const send = (cx: Context) => {
      if (this.currentAddress === active?.address && this.answer?.key === questionKey) this.sendMessage(cx);
    };
    const controls = this.composerControls();
    const { hasText, draft } = controls;
    const openingMention = this.messageTarget?.address !== active.address || this.renderedComposerControls?.draft?.start !== draft?.start;
    this.renderedComposerControls = controls;
    const isSending = this.sendingTo.has(active?.address);
    const waitingForChoice = this.waitingForChoice(active);
    const attaching = this.attachingTo.has(active?.address);
    this.messageTarget = this.actionSnapshot(active);
    const prompt = pendingBlockedRequest(active, entry) ? null : entry?.termParsed?.meta;
    const shellBusy = controls.shell && prompt?.piShell;
    const conversation = this.conversation(active.address);
    const verifying = conversation?.sessionCheck;
    const editorId = "chat-editor-" + JSON.stringify([harnessIdentity(active), conversation?.epoch, answering ? questionKey : null]);
    const commandBusy = this.commandBusy(active.address);
    const saved = !this.answer && !commandBusy && this.draftStore?.otherCount(active.address);
    const owner = saved && this.draftStore.owner(active.address);
    const switchLabel = hasText ? "Switch draft" : "Restore draft";
    const dismissing = waitingForChoice && this.canDismissSuggestion(active);
    const canSend = !this.holdingDraft && !commandBusy && !shellBusy && (!waitingForChoice || dismissing) && hasText;
    const stopRequest =
      prompt?.piShell?.command || (prompt?.claudeInterrupt && canInterrupt(prompt))
        ? this.actionSnapshot(active, prompt)
        : active.status === "working" && canInterrupt(prompt)
          ? this.messageTarget
          : null;
    const stopLabel = prompt?.piShell ? "Cancel shell command" : "Interrupt agent";
    // A native picker replaces the agent's editor, so the draft box stays usable beside it.
    const reading = active.statusKind === "question" && pendingBlockedRequest(active, entry);
    const inputShown =
      !waitingForChoice || Boolean(conversation?.redrawing || prompt?.picker || this.answer || (reading && this.composerFocused));
    const inDrawer = waitingForChoice && [...DrawerBar.visible.values()].includes(active.address);
    const pickerCard =
      waitingForChoice && !inDrawer && prompt && !prompt.approvalLines?.length && !(isSending && prompt.picker?.terminalInput)
        ? prompt.picker
        : null;
    const selected = pickerCard?.options[pickerCard.selectedOptionIdx];
    const cursor = selected
      ? JSON.stringify([active.address, pickerCard?.kind, pickerCard?.title, pickerCard?.position, selected.lineIndex, selected.text])
      : null;
    if (selected?.lineIndex != null && this.pickerCursor !== cursor) this.pickerList.scroll_to_item(selected.lineIndex);
    this.pickerCursor = cursor;
    this.blockedReply = prompt && (active?.status === "blocked" || hasAnswerField(prompt)) ? { ...this.messageTarget, prompt } : null;
    const actionError =
      this.sendErrors.get(active.address) ||
      (!this.answer &&
        this.#draftSnapshot?.unconfirmed &&
        "Delivery was interrupted. Check the conversation before sending this draft again.") ||
      recentOutput(active.agentError);
    const errText =
      actionError ||
      entry?.error ||
      (entry?.sessionError && entry.source === "session" ? "Showing saved history · " + entry.sessionError : entry?.sessionError);
    const contextBadge = entry?.context;
    const shortcut = sendShortcut();
    const button = (id: string, label: string) =>
      Button.new(id).tab_stop(true).accessibility_label(label).flex_none().items_center().justify_center();
    const draftButton = () =>
      button("chat-switch-draft", switchLabel)
        .h(24)
        .px(6)
        .rounded(RADIUS.control)
        .bg(t.raised)
        .text_size(TEXT.meta)
        .text_color(t.foreground)
        .focus((s) => s.bg(t.selected))
        .cursor_pointer()
        .tooltip(switchLabel + " · " + saved + " saved")
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          if (owner) this.switchDraft(active.address, owner, cx);
        })
        .child(switchLabel);
    const canAttach = this.acceptsFiles(active);
    const commands = !this.answer && (!waitingForChoice || this.canDismissSuggestion(active, true));
    const inset = this.narrowPane ? 8 : 14;
    const toolbarWidth = Math.min(760, (this.bodyWidth / this.zoom || 760) - 2 * this.gutter) - 2 * (inset + 1);
    const toolSize = 24;
    const actionSize = 30;
    // Reserve Stop's place even at rest so a finishing turn cannot change the toolbar layout under the pointer.
    const stacked = toolbarWidth < 2 * toolSize + 8 + 10 + 2 * actionSize + 6;
    const labelRoom =
      toolbarWidth - (Number(canAttach) + Number(commands)) * (toolSize + 8) - 10 - actionSize - (stopRequest ? actionSize + 6 : 0);
    const roundButton = (id: string, label: string) =>
      button(id, label)
        .size(stacked ? HEIGHT.row : actionSize)
        .rounded_full()
        .border_1()
        .focus((s) => s.border_color(t.accent));
    const sending = isSending && !prompt?.piShell;
    const sendLabel = sending
      ? conversation?.sending?.delayed
        ? "Waiting for Herdr… Terminal typing can pause delivery for 60s by default."
        : "Sending…"
      : answering
        ? "Submit answer"
        : "Send message";
    let hint = this.compactHeader ? `${shortcut} send` : `/ commands · @ files · ${shortcut} send`;
    if (props()?.overlay && !this.compactHeader) hint += " · Esc close";
    if (hasAnswerField(prompt)) hint = `${shortcut} answers this question`;
    if (waitingForChoice)
      hint =
        inDrawer ||
        ["auth", "permission", "opencode-permission"].includes(prompt?.approvalKind ?? "") ||
        prompt?.approvalKind?.endsWith("-input") ||
        ["sign-in", "terminal-only"].includes(prompt?.picker?.kind ?? "")
          ? "Continue in the terminal"
          : "Choose an option above to continue";
    if (dismissing) hint = `${shortcut} send · Checks for unsent text in Grok`;
    if (sending) hint = sendLabel;
    if (shellBusy) hint = "Wait for the running command or stop it first.";
    if (!isSending && this.resetPending(conversation)) hint = "Switching conversation…";
    if (attaching) hint = "Adding files…";
    if (this.holdingDraft) hint = `Message draft · ${shortcut} switches to the answer`;
    if (verifying || reading || (waitingForChoice && this.answer)) hint = "Checking conversation…";
    if (conversation?.redrawing && !isSending) hint = "Waiting for the terminal to redraw…";
    const commandInput = draft?.slash && commands && this.composerFocused && !commandBusy;
    const canSuggest = Boolean(draft && !draft.slash && !waitingForChoice && canAttach);
    const { items, loading, error } = canSuggest && draft ? this.suggestions(active, draft, cx, openingMention) : { items: [] };
    this.visibleSuggestions = items;
    const room = Math.max(
      56,
      (this.bodyHeight - this.headerHeight - (inputShown ? this.inputHeight : 0)) / this.zoom - 54 - (this.stickToBottom ? 0 : 32),
    );
    const progress = active && !pickerCard ? this.renderProgress(t, active, entry, room) : null;

    return h_flex()
      .id("chat-composer-wrap")
      .key_context("AgentChatComposer")
      .on_action("agent-chat-send", (_e, cx) => {
        send(cx);
        cx.stop_propagation();
      })
      .flex_none()
      .w_full()
      .justify_center()
      .px(this.gutter)
      .pt(8)
      .pb(18)
      .child(
        v_flex()
          .w_full()
          .max_w(760)
          .gap(8)
          .when(Boolean(progress || pickerCard || errText), (box) =>
            box.child(
              v_flex()
                .id(pickerCard ? "chat-picker-scroll" : "chat-details")
                .max_h(room)
                .overflow_y_scroll()
                .gap(8)
                .when(Boolean(errText), (el) =>
                  el.child(
                    h_flex()
                      .flex_none()
                      .px(12)
                      .py(7)
                      .gap(10)
                      .items_center()
                      .rounded(RADIUS.card)
                      .bg(t.surface)
                      .border_1()
                      .border_color(t.ansi1)
                      .text_size(TEXT.ui)
                      .text_color(t.ansi1)
                      .child(
                        div()
                          .flex_1()
                          .min_w(0)
                          .child(errText ?? ""),
                      )
                      .when(actionError === GROK_PASTE && hasText, (row) =>
                        row.child(
                          actionButton(t, "chat-copy-grok-draft", "Copy the draft and open Grok in the terminal")
                            .flex_none()
                            .px(8)
                            .py(2)
                            .rounded(RADIUS.control)
                            .text_color(t.foreground)
                            .cursor_pointer()
                            .hover((s) => s.bg(t.hover))
                            .on_click((_e, cx) => {
                              if (active.address !== this.active()?.address || this.answer?.key !== questionKey) return;
                              cx.write_to_clipboard(editor.value());
                              this.openUnderlyingTerminal(active);
                            })
                            .child("Copy & open"),
                        ),
                      )
                      .when(!actionError, (row) =>
                        row.child(
                          actionButton(t, "chat-retry-read", "Read the conversation again")
                            .flex_none()
                            .px(8)
                            .py(2)
                            .rounded(RADIUS.control)
                            .text_color(t.foreground)
                            .cursor_pointer()
                            .hover((s) => s.bg(t.hover))
                            .on_click((_e, cx) => this.refresh(cx, true))
                            .child("Retry"),
                        ),
                      ),
                  ),
                )
                .when(Boolean(progress), (el) => (progress ? el.child(progress) : el))
                .when(Boolean(pickerCard), (col) =>
                  pickerCard ? col.child(this.renderPickerCard(t, active, pickerCard, room).flex_none()) : col,
                ),
            ),
          )
          .when(inputShown, (col) =>
            col.child(
              v_flex()
                .id(editorId)
                .relative()
                .flex_none()
                .on_size_change((size, cx) => this.measure("inputHeight", size, cx))
                .when(canAttach, (el) => el.on_drop((event, cx) => this.attachFiles(active, cx, event.paths)))
                .when(canSuggest || commandInput, (el) => {
                  el = el.key_context(
                    commandInput || items.length || loading ? "AgentChatFilePopup AgentChatResults" : "AgentChatFilePopup",
                  );
                  for (const action of new Set(Object.values(MENU_KEYS))) {
                    el = el.on_action(`agent-chat-menu-${action}`, (_e, cx) => {
                      if (this.handleMenuAction(action, active, cx, true)) cx.stop_propagation();
                    });
                  }
                  return el;
                })
                .on_key_up((e, cx) => {
                  if (!answering && (e.key === "backspace" || e.key === "delete" || /^(?:ctrl|cmd)-a$/.test(e.keystroke)))
                    this.draftStore.beginInput(active.address);
                  this.trackFullSelection();
                  if (["left", "right", "home", "end", "up", "down"].includes(e.key)) {
                    this.notifyComposerControls(cx);
                  }
                })
                .on_mouse_up("left", (_e, cx) => {
                  this.trackFullSelection();
                  this.notifyComposerControls(cx);
                })
                .w_full()
                .px(inset)
                .pt(10)
                .pb(9)
                .gap(8)
                .rounded(RADIUS.card)
                .bg(t.surface)
                .border_1()
                .border_color((answering ? this.answerFocused : this.composerFocused) ? t.accent : t.input)
                .on_mouse_down("left", (_e, cx) => {
                  if (!answering) this.draftStore.beginInput(active.address);
                  editor.focus();
                  cx.stop_propagation();
                })
                .when(images.length > 0, (el) => el.child(this.renderImages(t, images, "composer", active.address)))
                .child(
                  Textarea.new(editor)
                    .accessibility_label(answering ? "Answer the current question" : "Message to agent")
                    .w_full()
                    .text_size(TEXT.read)
                    .text_color(t.foreground),
                )
                .when(Boolean(saved && !isSending && this.compactHeader), (el) => el.child(draftButton()))
                .child(
                  (stacked ? v_flex() : h_flex())
                    .w_full()
                    .items_center()
                    .justify_between()
                    .gap(stacked ? 4 : 10)
                    .child(
                      h_flex()
                        .when(stacked, (el) => el.w_full().flex_none().flex_wrap().justify_center())
                        .when(!stacked, (el) => el.flex_1())
                        .min_w(0)
                        .gap(8)
                        .items_center()
                        .when(Boolean(active), (el) =>
                          el
                            .when(canAttach, (row) =>
                              row.child(
                                button("attach-files", "Add file references")
                                  .disabled(attaching)
                                  .focus((s) => s.bg(t.selected))
                                  .tooltip(
                                    machineOf(active.address)
                                      ? "Copy files to " + machineOf(active.address) + " and add their paths to the draft"
                                      : "Add file paths to the draft",
                                  )
                                  .size(toolSize)
                                  .rounded(RADIUS.control)
                                  .when(!attaching, (b) =>
                                    b
                                      .cursor_pointer()
                                      .hover((s) => s.bg(t.hover))
                                      .on_click((_e, cx) => this.attachFiles(active, cx)),
                                  )
                                  .child(icon("file", 14, attaching ? t.dim : t.muted)),
                              ),
                            )
                            .when(commands, (row) =>
                              row.child(
                                button("chat-slash-btn", "Agent commands")
                                  .focus((s) => s.border_color(t.accent))
                                  .size(toolSize)
                                  .rounded(RADIUS.control)
                                  .bg(t.raised)
                                  .border_1()
                                  .border_color(t.border)
                                  .disabled(commandBusy)
                                  .tooltip("Agent commands, skills and settings (/)")
                                  .when(!commandBusy, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
                                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                                  .on_click((_e, cx) => this.startCommand(active, cx))
                                  .child(icon("slash", 13, commandBusy ? t.dim : t.muted)),
                              ),
                            ),
                        )
                        .when(Boolean(saved && !isSending && !this.compactHeader), (el) => el.child(draftButton()))
                        .when(Boolean(contextBadge) && !stacked && labelRoom >= 160, (el) =>
                          el.child(
                            div()
                              .id("chat-context-badge")
                              .tooltip(contextBadge ?? "")
                              .truncate()
                              .text_size(TEXT.meta)
                              .text_color(t.dim)
                              .child(contextBadge ?? ""),
                          ),
                        )
                        .when(!stacked && labelRoom >= 76, (el) =>
                          el.child(
                            div().id("chat-composer-hint").tooltip(hint).truncate().text_size(TEXT.meta).text_color(t.dim).child(hint),
                          ),
                        ),
                    )
                    .child(
                      h_flex()
                        .flex_none()
                        .when(stacked, (row) => row.w_full().flex_wrap().justify_end())
                        .gap(stacked ? 4 : 6)
                        .items_center()
                        .when(Boolean(stopRequest), (el) =>
                          el.child(
                            roundButton("chat-stop-btn", stopLabel)
                              .bg(t.raised)
                              .border_color(t.border)
                              .cursor_pointer()
                              .tooltip(stopLabel)
                              .hover((s) => s.bg(t.hover))
                              .on_click((_e, cx) => stopRequest && this.interruptAgent(cx, stopRequest))
                              .child(icon("stop", 13, t.foreground)),
                          ),
                        )
                        .child(
                          roundButton("chat-send-btn", sendLabel)
                            .disabled(!canSend)
                            .tooltip(sending ? sendLabel : `${sendLabel} (${shortcut})`)
                            .bg(canSend ? t.solid : t.raised)
                            .border_color(canSend ? t.solid : t.border)
                            .when(canSend, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)))
                            .on_click((_e, cx) => {
                              if (canSend) {
                                send(cx);
                                this.focusEditor();
                              }
                            })
                            .child(
                              sending ? icon("refresh", 15, t.muted).spin(1000) : icon("send", 15, canSend ? t.solid_foreground : t.dim),
                            ),
                        ),
                    ),
                )
                .when(canSuggest, (el) =>
                  !draft
                    ? el
                    : el.child(
                        Popup.new("file-popup", div().size(1))
                          .absolute()
                          .left(0)
                          .top(-4)
                          .anchor("bottom_left")
                          .content(this.renderSuggestions(t, draft, items, !!loading, error)),
                      ),
                ),
            ),
          ),
      );
  }

  get compactHeader() {
    return this.bodyWidth / this.zoom < 550;
  }

  get narrowPane() {
    return this.bodyWidth > 0 && this.bodyWidth / this.zoom < 240;
  }

  get gutter() {
    return this.narrowPane ? 8 : 24;
  }

  render(cx: Context) {
    const t = chatTheme(theme());
    if (this.drawer) return this.drawer.render(t);
    if (this.isTogglePart) {
      const stackId = props()?.stack ?? "main-stack";
      const stack = findNode(layout(), stackId);
      if (!stack) return div();
      const active = this.active();
      if (this.checkingAgentChild(active, cx)) return div();
      this.scheduleStackSync(stack, active, cx);
      // The chat's own header has the way back to the terminal; floating over the chat or
      // the pane header would cover their controls.
      if (!this.isConversationTarget(active) || stack.active === "chat") return div();
      return actionButton(t, "chat-float-toggle", "Chat")
        .tooltip("Show the chat")
        .h(28)
        .px(10)
        .gap(6)
        .items_center()
        .justify_center()
        .rounded(RADIUS.control)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", (_e, cx) => {
          cx.stop_propagation();
          this.switchStack("chat", cx);
        })
        .on_click((_e, cx) => this.switchStack("chat", cx))
        .child(icon("spark", 13, t.accent))
        .child(div().text_size(TEXT.ui).font_medium().text_color(t.foreground).child("Chat"));
    }

    this.zoom = Number(settings().zoom) || 1;
    this.frameSnapshot = this.liveData();
    try {
      const { active, tabPanes, activeTabId } = this.resolveActiveTarget();
      if (this.checkingAgentChild(active, cx)) return div();
      const nextAddr = active?.address ?? null;
      const harnessChanged = this.syncHarness(active);

      const confirmedSplit = this.pendingSplit !== null && this.pendingSplit === nextAddr && !harnessChanged;
      const switched = Boolean(this.pendingSplit) || nextAddr !== this.currentAddress || harnessChanged;
      this.pendingSplit = null;
      if ((this.paused || switched) && this.isConversationTarget(active) && this.isChatShown())
        this.conversation(active.address)?.checkResumedScreen(this.attachedView(active.address, "source"));
      if (switched) this.switchTarget(nextAddr, cx);
      this.syncDraftSession(cx, harnessChanged);
      if (nextAddr && this.draftStore.changed(nextAddr)) this.restoreEditor(this.composer, this.draftStore.draft(nextAddr), cx);

      if (!this.isConversationTarget(active)) {
        this.syncFilesPanel(active, cx);
        const p = props();
        if (p?.overlay && !checking() && !this.closingForShell) {
          this.closingForShell = true;
          cx.timer.after(0, () => {
            this.closingForShell = false;
            if (!this.isConversationTarget(this.active())) closeOverlay(p.overlay);
          });
        }
        return div();
      }

      const entry = this.entryOf(active.address) ?? null;
      const shown = this.isChatShown();
      this.syncAnswer(active, entry, cx);
      this.syncControlFocus(active, shown, cx, confirmedSplit);
      if (switched && !checking() && entry) this.scheduleScrollSettle(cx, active.address);
      if (shown) {
        // A status report changes the screen first; read it without waiting for the next tick.
        const statusChanged = active.seq && active.seq !== this.lastSeenSeq;
        this.lastSeenSeq = active.seq;
        const resume = this.paused || Boolean(statusChanged);
        this.paused = false;
        if (resume || (switched && !checking())) this.refreshAfterRender(cx, resume);
        this.schedulePoll(cx);
      }

      this.syncFilesPanel(active, cx);
      const overlay = props()?.overlay;
      const prompt = pendingBlockedRequest(active, entry) ? null : entry?.termParsed?.meta;
      const dismissKey = promptDismissKey(prompt, active?.status);
      const dismissRequest = dismissKey ? this.actionSnapshot(active, prompt) : null;
      const piLatest =
        entry?.source === "terminal" && prompt?.piScrolled && !this.waitingForChoice(active) ? this.actionSnapshot(active, prompt) : null;
      this.syncLiveParts(active, cx);

      return v_flex()
        .id("agent-chat-root")
        .size_full()
        .min_h(0)
        .min_w(0)
        .bg(t.background)
        .text_color(t.foreground)
        .track_focus(this.handle)
        .when(Boolean(overlay && dismissRequest), (root) =>
          root.key_context("AgentChatDismiss").on_action("agent-chat-dismiss-request", (_e, cx) => {
            if (dismissRequest && dismissKey) this.sendQuickApproval(cx, dismissRequest, dismissKey);
            cx.stop_propagation();
          }),
        )
        .on_size_change((size, cx) => {
          const before = this.compactHeader;
          const narrow = this.narrowPane;
          this.bodyWidth = size.width;
          this.measure("bodyHeight", size, cx);
          const rows = Math.max(1, Math.min(6, Math.floor((size.height / this.zoom - 300) / 24)));
          this.composer.set_auto_grow(1, rows);
          this.answerEditor.set_auto_grow(1, rows);
          if (before !== this.compactHeader || narrow !== this.narrowPane) cx.notify();
        })
        .on_key_down((e, cx) => {
          if (e.key_char === "/" && !this.answer) {
            if (this.composerFocused) this.saveCurrentDraft();
            else if (prompt?.picker?.kind === "copilot-command" && this.handle.is_focused()) {
              if (!e.is_held) this.startCommand(active, cx);
              cx.stop_propagation();
              return;
            }
          }
          if (MENU_KEYS[e.keystroke] && this.handleMenuAction(MENU_KEYS[e.keystroke] ?? "", active, cx)) {
            cx.stop_propagation();
            return;
          }
          if (e.keystroke === "escape" && (dismissRequest || overlay)) {
            if (!e.is_held) {
              if (dismissRequest && dismissKey) this.sendQuickApproval(cx, dismissRequest, dismissKey);
              else closeOverlay(overlay);
            }
            cx.stop_propagation();
            return;
          }
        })
        .child(this.renderHeader(t, active, entry, tabPanes, activeTabId))
        .child(this.renderMessages(t, active, entry))
        .when(!this.stickToBottom || Boolean(piLatest), (row) =>
          row.child(
            h_flex()
              .w_full()
              .flex_none()
              .justify_center()
              .child(
                Button.new("chat-latest")
                  .tab_stop(true)
                  .focus((s) => s.border_color(t.accent))
                  .accessibility_label(piLatest ? "Go to the latest message in Pi" : "Go to latest message")
                  .items_center()
                  .gap(5)
                  .px(10)
                  .py(4)
                  .rounded_full()
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.border)
                  .cursor_pointer()
                  .hover((style) => style.bg(t.hover))
                  .on_click((_e, cx) => {
                    this.followLatest(cx);
                    if (piLatest) this.runUserAction(cx, piLatest, { kind: "pi-latest" });
                  })
                  .child(icon("chevron-down", 12, t.muted))
                  .child(
                    div()
                      .text_size(TEXT.ui)
                      .text_color(t.foreground)
                      .child(piLatest ? "Latest in Pi" : "Latest"),
                  ),
              ),
          ),
        )
        .child(this.renderComposer(t, active, entry, cx));
    } finally {
      this.frameSnapshot = null;
    }
  }
}
