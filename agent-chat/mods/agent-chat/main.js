import { View, div } from "gpui-kit";
import { h_flex, v_flex, Button, Input, InputState, TextView, TextareaState, Textarea, ScrollHandle } from "gpui-base";
import {
  agents,
  terminals,
  spaces,
  panes,
  pickFiles,
  focused,
  exec,
  checking,
  hc,
  layout,
  run,
  theme,
  window,
  props,
  settings,
  closeOverlay,
  nextCommand,
  watchFolder,
} from "herdr";
import { conversationProgress } from "./chat/conversation-progress.js";
import { WorkspaceReview } from "./review/review-view.js";
import { createPromptReceipt, promptsForSession, withOptimisticPrompts } from "./chat/prompt-receipts.js";
import { recentOutput, terminalView, userMarkdown, visibleMessageAt, messageTop } from "./chat/transcript-state.js";
import { buildHandoff } from "./chat/handoff.js";
import { ChatLauncher } from "./launch/launcher-view.js";
import { isInfoPanel, piLiveControl, pickerPageSteps, pickerRowAvailable, promptDismissKey, sendVerifiedAction } from "./screen/terminal-action.js";
import { piModelForCommand, piThinkingForCommand, sessionTelemetry } from "./screen/model-picker.js";
import { questionDraftScope, requestControls, requestIdentity } from "./screen/terminal-request.js";
import { HistoryNavigator } from "./history/history-view.js";
import { historyHitKey, historyHitStillMatches, literalMatch, visitedProjectChats } from "./history/history-index.js";
import { checkedAttachmentPath, localAttachmentPath, parseFileMention, matchingFiles, projectFiles } from "./chat/files.js";
import { ComposerState } from "./chat/composer-state.js";
import { FollowUpQueue } from "./chat/follow-up-queue.js";
import { slashCommandHead } from "./slash/slash-native.js";
import { parseTerminalOutput, reconcileLiveControls, extractSlashOutputDelta, terminalResetBaseline } from "./screen/terminal-parser.js";
import { detectFirstClassAgent, fetchAgentSession } from "./agents/session.js";
import { foregroundProgram } from "./agents/agent-detect.js";
import {
  getStaticCommands,
  discoversCommands,
  slashCommandsDisabled,
  parseSlashDraft,
  matchArmedCommand,
  terminalCommandText,
  filterCommands,
} from "./slash/slash-catalog.js";
import { discoverAgentCommands } from "./slash/slash-discovery.js";
import { icon, programIcon, actionButton, chatButton } from "./ui.js";
import {
  cachedUserMarkdown, assistantCopyText, hasAnswerField, cleanTitle, targetDisplayName,
  machineOf, findNode, terminalReadText, terminalSignature, controlEpoch, pendingBlockedRequest,
  summarizeActivities, messageViewKey, planStartsOpen, terminalMessagesToBlocks,
  SPIN, READ_LINES, STATUS_LABEL,
} from "./chat/chat-helpers.js";

const pickerCommands = new Set(["/model", "/models", "/thinking", "/effort", "/variants"]);

const MENU_KEYS = {
  up: "previous", "ctrl-p": "previous",
  down: "next", "ctrl-n": "next",
  enter: "activate", tab: "complete", escape: "dismiss",
};
let editorKeysInstalled = false;
// Herdr broadcasts named commands to every shown copy, including the layout
// behind a dialog. Overlay ids arrive in props, and close() also runs on Esc.
const commandDialogs = [];

const SLASH_LIST_H = 288;
const READING_COMMANDS = "Reading this agent’s commands. Your draft is saved.";
const SLASH_ROW_H = 32;
const CMD_CACHE_TTL_MS = 5 * 60 * 1000;
const INTERACTIVE_SLASH_TTL_MS = 25 * 1000;
const POLL_ACTIVE_MS = 200;
const POLL_IDLE_MS = 1500;

export default class AgentChat extends View {
  init(_props, cx) {
    this.isTogglePart = props()?.part === "toggle";

    if (this.isTogglePart) {
      if (checking()) return;
      this.rawChoices = new ComposerState(localStorage);
      this.listenForCommands(cx);
      return;
    }

    this.launcher = new ChatLauncher(() => this.resolveActiveTarget().active, target => this.isConversationTarget(target));
    this.review = new WorkspaceReview();
    this.history = new HistoryNavigator(cx);
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.composer = TextareaState.new({
      placeholder: "Write a message…",
      rows: 1,
    });
    this.composer.set_auto_grow(1, 6);
    this.composerFocused = false;
    this.modelFilterInput = InputState.new({ placeholder: "Search…" });
    this.modelFilterInput.on("focus", () => { this.modelFilterFocused = true; });
    this.modelFilterInput.on("blur", () => { this.modelFilterFocused = false; });
    this.modelFilterInput.on("change", (_e, cx) => {
      const field = this.modelSearch;
      if (!field) return;
      this.queueModelSearch(field, this.modelFilterInput.value(), cx);
    });
    this.modelFilterInput.on("submit", (_e, cx) => {
      const field = this.modelSearch;
      const picker = field?.request.prompt.picker;
      if (!field || field.busy || field.error || field.input.value().trim() !== picker.searchQuery ||
          !pickerRowAvailable(picker, picker.selectedOptionIdx) || !this.isActionTarget(field.request)) return;
      this.sendQuickApproval(cx, field.request, "enter");
    });
    this.answerEditor = TextareaState.new({ placeholder: "Answer this question…", rows: 1 });
    this.answerEditor.set_auto_grow(1, 6);
    this.sendingAnswers = new Map();

    this.currentAddress = null;
    this.expandedActivities = new Set();
    this.expandedDetails = new Set();
    this.cache = new Map();
    this.harnessByAddress = new Map();
    this.sessionResets = new Map();
    this.lastResolvedSessions = new Map();
    this.termMeta = new Map();
    this.sendSerial = 0;
    this.sentByAddress = new Map();
    this.seenMarkedSeq = new Map();
    this.markingSeen = new Set();
    this.commandCatalogs = new Map();
    this.slashList = ScrollHandle.new();
    this.highlightedCommand = null;
    this.dismissedTrigger = null;
    this.activeInteractiveSlash = new Map();
    this.slashFeedback = new Map();
    this.pendingSlashTrack = new Map();
    this.draftStore = new ComposerState(checking() ? null : localStorage);
    this.outbox = new FollowUpQueue(this, this.draftStore);
    this.sendErrors = new Map();
    this.sendingTo = new Set();
    this.attachingTo = new Map();
    this.readRequests = new Map();
    this.fileIndexes = new Map();
    this.turnLimits = new Map();
    this.closeHistory();
    this.copied = null;
    this.lastPollAt = 0;
    this.fastPollUntil = 0;
    this.pollScheduled = false;
    this.pollScheduledDue = 0;
    this.pollGen = 0;
    this.sessionWatch = null;
    this.unwatchableDirs = new Set();
    this.watchDebounceGen = 0;
    this.rowSizeNotifyScheduled = false;
    this.frameSnapshot = null;
    this.paused = false;
    this.lastSeenSeq = null;
    this.stickToBottom = true;
    this.pendingScrollBottom = true;
    this.scrollLockUntil = 0;
    this.lastRowCount = 0;
    this.rowHeights = new Map();
    this.readingPositions = new Map();
    this.openTerminalOutput = null;
    this.viewportHeight = 0;
    this.scrollSettleGen = 0;

    this.composer.on("change", (_e, cx) => {
      this.saveCurrentDraft();
      const clearError = this.sendErrors.has(this.currentAddress);
      const clearHighlight = this.highlightedCommand !== null;
      this.sendErrors.delete(this.currentAddress);
      this.dismissedTrigger = null;
      this.highlightedCommand = null;
      const controls = this.composerControls();
      if (controls.draft || this.renderedComposerControls?.draft) {
        this.slashList.scroll_to_item(0);
      }
      if (clearError || clearHighlight) cx.notify();
      else this.notifyComposerControls(cx, controls);
    });
    this.composer.on("focus", (_e, cx) => {
      this.composerFocused = true;
      if (this.controlFocus?.surface === "editor") this.controlFocus.fromTerminal = false;
      cx.notify();
    });
    this.composer.on("blur", (_e, cx) => {
      this.saveCurrentDraft();
      this.composerFocused = false;
      this.dismissedTrigger = this.slashTrigger() ?? this.dismissedTrigger;
      cx.notify();
    });
    this.composer.on("paste_other", (_e, cx) => {
      const { active } = this.resolveActiveTarget();
      if (!active || active.address !== this.currentAddress || this.answer || this.waitingForChoice(active) ||
          this.outbox.edit || this.sendErrors.has(active.address)) return;
      this.sendErrors.set(active.address,
        "Drop a file here or choose Add file references. For a clipboard image, save it as a file or paste it in the terminal.");
      cx.notify();
    });
    this.answerEditor.on("change", (_e, cx) => {
      if (!this.answer) return;
      this.saveAnswer();
      const hadError = this.sendErrors.delete(this.answer.address);
      const hasText = Boolean(this.answerEditor.value().trim());
      if (hadError || this.lastAnswerHasText !== hasText) {
        this.lastAnswerHasText = hasText;
        cx.notify();
      }
    });
    this.answerEditor.on("focus", (_e, cx) => {
      this.answerFocused = true;
      if (this.controlFocus?.surface === "answer") this.controlFocus.fromTerminal = false;
      cx.notify();
    });
    this.answerEditor.on("blur", (_e, cx) => {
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
        keystroke, action: `agent-chat-menu-${action}`, context: "AgentChatMenu > Input",
      }));
      for (const keystroke of ["ctrl-enter", "cmd-enter"]) {
        for (const context of ["AgentChatComposer > Input", "AgentChatMenu > Input"]) {
          bindings.push({ keystroke, action: "agent-chat-send", context });
        }
        bindings.push({ keystroke, action: "agent-chat-start", context: "AgentChatLauncher > Input" });
      }
      bindings.push({ keystroke: "escape", action: "agent-chat-dismiss-picker", context: "AgentChatPicker > Input" });
      cx.bind_keys(bindings);
      editorKeysInstalled = true;
    }

    const initial = this.resolveActiveTarget();
    this.switchTarget(initial.active?.address ?? null, cx);
    this.launching = false;
    cx.timer.after(120, () => {
      if (!props()?.stack && window()?.active !== false && this.isChatShown()) this.focusEditor();
    });

    this.refresh(cx, true);
    this.listenForCommands(cx);
  }

  listenForCommands(cx) {
    if (props()?.overlay) commandDialogs.push(this);
    cx.spawn(async (cx) => {
      for (;;) this.handleCommand(await nextCommand(), cx);
    });
  }

  close() {
    this.stopSessionWatch();
    this.outbox?.close();
    const index = commandDialogs.indexOf(this);
    if (index >= 0) commandDialogs.splice(index, 1);
  }

  handleCommand(cmd, cx) {
    // Open Terminal targets the layout controller even while the overlay that
    // issued it is closing. All other commands belong to the frontmost chat.
    const dialog = commandDialogs.at(-1);
    if (dialog && dialog !== this && cmd !== "terminal") return;
    if (cmd === "review") {
      // Keep the old workspace review shortcut on Herdr's standard Changes view.
      const placement = props();
      const tree = layout();
      const stack = placement?.stack && findNode(tree, placement.stack);
      const ownsCommand = this.isTogglePart ? stack?.active !== "chat" : !stack || stack.active === "chat";
      if (!ownsCommand) return;
      const panel = findNode(tree, "panel");
      const body = findNode(panel, "panel-body");
      if (!placement?.overlay && body?.children?.some(c => c.id === "changes" && c.content?.mod === "changes")) {
        run("layout.select", { stack: body.id, child: "changes" });
        run("layout.show", { id: panel.id });
      } else run("mod.open", { name: "changes" });
      return;
    }
    if (this.isTogglePart) {
      if (["toggle", "terminal", "slash"].includes(cmd)) this.switchStack(cmd, cx);
    } else if (cmd === "focus") {
      this.focusEditor();
      cx.notify();
    } else if (cmd === "slash" && !this.showLauncher(this.resolveActiveTarget().active)) {
      this.toggleSlashPalette(this.resolveActiveTarget().active, cx);
    } else if (cmd === "toggle" && !props()?.stack) {
      this.openUnderlyingTerminal(this.resolveActiveTarget().active);
      cx.notify();
    }
  }

  liveData() {
    if (this.frameSnapshot) return this.frameSnapshot;
    return { spaces: spaces(), panes: panes(), terminals: terminals(), agents: agents(), focused: focused() };
  }

  buildTargetRecord(address) {
    if (!address) return null;
    const live = this.liveData();
    const agent = live.agents.find((a) => a.address === address);
    const pane = live.panes.find((p) => p.terminal === address);
    const term = live.terminals.find((t) => t.address === address);
    if (!agent && !pane && !term) return null;

    const spaceList = live.spaces;
    const machine = machineOf(address);
    const qualifyLabel = id => {
      if (!id || !id.includes("/")) return id && machine ? machine + "/" + id : id;
      return machineOf(id) === machine ? id : null;
    };
    const space =
      (agent ? spaceList.find((s) => s.id === agent.space) : null) ??
      spaceList.find((s) => s.tabs.some((tb) => tb.id === pane?.tab)) ??
      spaceList.find((s) => s.id === qualifyLabel(term?.labels?.["herdr.space"])) ??
      null;
    const tab = space?.tabs?.find(
      (tb) => tb.id === (agent?.tab ?? pane?.tab ?? qualifyLabel(term?.labels?.["herdr.tab"]))
    );

    return {
      address,
      isAgent: Boolean(agent || pane?.status),
      status: agent?.status ?? pane?.status ?? term?.status ?? null,
      app: agent?.app || pane?.app || pane?.program?.key || term?.program?.key || "",
      program: agent?.program ?? pane?.program ?? term?.program ?? null,
      title: agent?.title ?? pane?.title ?? term?.title ?? "",
      pane_name: agent?.pane_name ?? pane?.name ?? null,
      name: term?.name ?? null,
      space_id: agent?.space ?? space?.id ?? null,
      space_name: agent?.space_name ?? space?.name ?? "",
      tab_name: agent?.tab_name ?? tab?.name ?? "",
      tab_named: Boolean(tab?.named),
      branch: pane?.branch ?? space?.branch ?? null,
      cwd: pane?.cwd ?? term?.cwd ?? space?.folder ?? null,
      focused: Boolean(agent?.focused || pane?.focused),
      seq: agent?.seq ?? 0,
      turn: term?.turn ?? null,
      processId: term?.foreground?.pid ?? term?.pid ?? null,
      foregroundName: term?.foreground?.name ?? null,
      foregroundArgv: term?.foreground?.argv ?? [],
      reportedAt: term?.status_ms ?? agent?.since ?? null,
    };
  }

  resolveActiveTarget() {
    const p = props();
    if (p?.terminal) {
      const explicit = this.buildTargetRecord(p.terminal);
      return { active: explicit, tabPanes: [], activeTabId: null };
    }

    const live = this.liveData();
    const spaceList = live.spaces;
    const activeSpace = spaceList.find((s) => s.active) ?? spaceList[0] ?? null;
    const activeTab =
      activeSpace?.tabs?.find((tb) => tb.active) ?? activeSpace?.tabs?.[0] ?? null;
    const activeTabId = activeTab?.id ?? null;

    const allPanes = live.panes;
    const tabPanes = activeTabId
      ? allPanes.filter((pn) => pn.tab === activeTabId && pn.terminal)
      : [];

    const f = live.focused;
    let chosenAddr = null;

    if (tabPanes.length > 0) {
      if (f?.terminal && tabPanes.some((pn) => pn.terminal === f.terminal)) {
        chosenAddr = f.terminal;
      } else {
        const focusedPane = allPanes.find(pn => pn.tab === activeTabId && pn.focused);
        chosenAddr = (focusedPane ?? tabPanes[0]).terminal;
      }
    } else if (activeTabId && f?.tab === activeTabId) {
      chosenAddr = f.terminal ?? f.agent ?? null;
    }

    return {
      active: this.buildTargetRecord(chosenAddr),
      tabPanes: tabPanes.map((pn) => ({
        address: pn.terminal,
        label: pn.name || pn.program?.name || pn.terminal,
        program: pn.program,
        status: pn.status,
      })),
      activeTabId,
    };
  }

  selectSplitPane(tabId, address) {
    const { activeTabId, tabPanes } = this.resolveActiveTarget();
    if (!tabId || activeTabId !== tabId || !tabPanes.some(p => p.address === address)) return;
    run("pane.focus", { terminal: address });
  }

  switchTarget(nextAddr, cx) {
    if (this.currentAddress === nextAddr) return;
    this.stopSessionWatch();
    const pendingJump = this.pendingHistoryJump;
    const historyJump = pendingJump?.focusRequested && pendingJump.target.address === nextAddr &&
      this.historyOpen && this.history.generation === pendingJump.generation ? pendingJump : null;
    this.scrollSettleGen++;
    if (!this.suspendedTimeline) this.rememberReadingPosition();
    this.suspendedTimeline = null;
    this.timelineAddress = null;
    this.saveCurrentDraft();
    this.outbox.pause();
    this.review.close();
    this.launching = false;
    this.launcher.leaveHandoff();
    this.findHit = null;
    this.quoteSelection = null;
    this.currentAddress = nextAddr;
    this.openTerminalOutput = null;
    this.restorePosition = this.readingPositions.get(nextAddr) ?? null;
    const draft = this.draftStore.draft(nextAddr);
    this.draftSnapshot = draft;
    this.composer.set_value(draft?.value ?? "");
    if (draft?.range) cx.timer.after(0, () => {
      if (this.currentAddress === nextAddr && this.composer.value() === draft.value) {
        this.composer.set_selected_range(draft.range);
      }
    });
    this.closeHistory();
    this.pendingHistoryJump = historyJump;
    this.highlightedCommand = null;
    this.dismissedTrigger = null;
    this.stickToBottom = !this.restorePosition;
    this.pendingScrollBottom = this.stickToBottom;
    this.scrollLockUntil = Date.now() + 900;
    this.rowHeights.clear();
    this.lastRowCount = 0;
    this.lastSeenSeq = null;
  }

  saveCurrentDraft() {
    if (!this.currentAddress) return;
    const value = this.composer.value();
    const range = this.composer.selected_range();
    const previous = this.draftSnapshot;
    if (previous?.value === value &&
        previous.range?.start === range?.start && previous.range?.end === range?.end) return;
    this.draftStore.saveDraft(this.currentAddress, value, range);
    this.draftSnapshot = { value, range };
  }

  finishDraft(addr, submitted) {
    if (this.currentAddress === addr) {
      if (this.composer.value() === submitted) {
        this.composer.set_value("");
        this.draftStore.saveDraft(addr, "", null);
        this.draftSnapshot = { value: "", range: this.composer.selected_range() };
      }
    } else if (this.draftStore.draft(addr)?.value === submitted) {
      this.draftStore.saveDraft(addr, "", null);
    }
  }

  saveAnswer() {
    if (!this.answer) return;
    this.draftStore.saveAnswer(this.answer.address, this.answer,
      this.answerEditor.value(), this.answerEditor.selected_range());
  }

  syncAnswer(active, entry) {
    const addr = active?.address;
    const verified = entry?.termParsed && !entry.error && !entry.termParsed.retryControls && !pendingBlockedRequest(active, entry);
    const prompt = verified ? entry.termParsed.meta : null;
    const scope = questionDraftScope(active, prompt);
    const key = scope?.key ?? null;
    const editable = hasAnswerField(prompt) && Boolean(key);
    if (this.answerScreen?.address === addr && this.answerScreen?.key === key &&
        this.answerScreen?.verified === Boolean(verified) && this.answerScreen?.editable === editable) return;
    this.saveAnswer();
    this.answer = null;
    this.answerScreen = { address: addr, key, verified: Boolean(verified), editable };
    // A missing snapshot (e.g. initial load or failed remote read) cannot
    // establish that the CLI dismissed a question.
    if (!addr) return;
    const recovered = verified && this.draftStore.recoverAnswers(addr, scope, this.sendingAnswers.get(addr));
    if (recovered) {
      this.composer.set_value(recovered.value);
      this.composer.set_selected_range(recovered.range);
      this.draftSnapshot = recovered;
    }
    if (!editable) return;
    this.outbox.edit = null;
    const draft = this.draftStore.validDraft(this.draftStore.answers(addr).find(answer => answer.key === key));
    this.answerEditor.set_value(draft?.value ?? "");
    if (draft?.range) this.answerEditor.set_selected_range(draft.range);
    this.answer = { address: addr, ...scope, editor: this.answerEditor };
  }

  finishAnswer(answer, submitted) {
    if (this.answer?.address === answer.address && this.answer.key === answer.key) this.saveAnswer();
    const saved = this.draftStore.answers(answer.address).find(a => a.key === answer.key);
    if (saved?.value !== submitted) return;
    this.draftStore.saveAnswer(answer.address, answer, "", null);
    if (this.answer?.address === answer.address && this.answer.key === answer.key) this.answerEditor.set_value("");
  }

  syncTimelineVisibility(visible) {
    const addr = this.currentAddress;
    if (!visible) {
      if (addr && this.timelineAddress === addr) {
        this.rememberReadingPosition();
        this.suspendedTimeline = { addr, anchor: this.readingPositions.get(addr) };
      }
      this.timelineAddress = null;
      return;
    }
    if (addr && this.suspendedTimeline?.addr === addr && !this.findHit) {
      this.restorePosition = this.suspendedTimeline.anchor;
      this.rowHeights.clear();
      this.stickToBottom = !this.restorePosition;
      this.pendingScrollBottom = this.stickToBottom;
    }
    this.suspendedTimeline = null;
    this.timelineAddress = addr;
  }

  rememberReadingPosition(evenAtEnd = false) {
    const addr = this.currentAddress;
    if (!addr) return;
    this.readingPositions.delete(addr);
    const entry = this.cache.get(addr);
    if ((!evenAtEnd && this.stickToBottom) || !entry?.messages?.length || !entry.sessionId) return;
    const offset = this.scroll.offset().y;
    const zoom = settings().zoom || 1;
    const inset = entry.hasEarlier ? 66 : 20;
    const messageId = visibleMessageAt(entry.messages, this.rowHeights, offset, zoom, inset);
    const top = messageTop(entry.messages, this.rowHeights, messageId, zoom, inset);
    this.readingPositions.set(addr, {
      sessionId: entry.sessionId, messageId, within: top == null ? 0 : offset - top,
      viewport: this.scroll.viewport_size().height,
    });
    if (this.readingPositions.size > 100) this.readingPositions.delete(this.readingPositions.keys().next().value);
  }

  isNearBottom() {
    const scroll = this.scroll;
    const off = scroll.offset();
    const vp = scroll.viewport_size();
    const cs = scroll.content_size();
    if (!vp.height || !cs.height) return true;
    return off.y + vp.height >= cs.height - 32;
  }

  scrollToBottomNow(addr = this.currentAddress) {
    if (!addr || this.lastRowCount <= 0) return;
    this.scroll.scroll_to_item(this.lastRowCount - 1);
  }

  scheduleScrollSettle(cx, addr) {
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

  handleRowSizeChange(rowKey, size, cx) {
    const prevH = this.rowHeights.get(rowKey);
    if (prevH !== undefined && Math.abs(prevH - size.height) < 0.5) return;
    this.rowHeights.set(rowKey, size.height);
    const needFollow =
      this.stickToBottom &&
      this.lastRowCount > 0 &&
      this.currentAddress &&
      this.cache.has(this.currentAddress);
    if (!this.restorePosition && !needFollow) return;
    if (needFollow) this.scrollToBottomNow(this.currentAddress);
    if (!cx?.timer?.after) {
      cx.notify();
      return;
    }
    if (this.rowSizeNotifyScheduled) return;
    this.rowSizeNotifyScheduled = true;
    cx.timer.after(0, (cx) => {
      this.rowSizeNotifyScheduled = false;
      if (
        this.stickToBottom &&
        this.lastRowCount > 0 &&
        this.currentAddress &&
        this.cache.has(this.currentAddress)
      ) {
        this.scrollToBottomNow(this.currentAddress);
      }
      cx.notify();
    });
  }

  handleViewportSizeChange(size, cx) {
    if (Math.abs(this.viewportHeight - size.height) < 0.5) return;
    this.viewportHeight = size.height;
    if (
      this.stickToBottom &&
      this.lastRowCount > 0 &&
      this.currentAddress &&
      this.cache.has(this.currentAddress)
    ) {
      this.scrollToBottomNow(this.currentAddress);
      cx.notify();
    }
  }

  handleScrollWheel(e, cx) {
    const wasFollowing = this.stickToBottom;
    const dy = e?.delta_lines?.y ?? e?.delta?.y ?? 0;
    if (dy) {
      this.restorePosition = null;
      this.scrollSettleGen++;
    }
    if (dy > 0) {
      // Scrolling up detaches auto-follow so older messages stay readable.
      this.stickToBottom = false;
      this.pendingScrollBottom = false;
      this.scrollLockUntil = 0;
    } else if (dy < 0 && this.isNearBottom()) {
      this.stickToBottom = true;
    }
    if (wasFollowing !== this.stickToBottom) cx.notify();
  }

  isChatShown() {
    if (checking() || window()?.visible === false) return false;
    const stackId = props()?.stack;
    return !stackId || findNode(layout(), stackId)?.active === "chat";
  }

  maybeMarkSeen(active, cx) {
    if (!active || active.status !== "done") return;
    const addr = active.address;
    const epoch = controlEpoch(active);
    const visible = () => {
      const entry = this.cache.get(addr);
      const dialog = commandDialogs.at(-1);
      return (!dialog || dialog === this) && this.currentAddress === addr && this.stickToBottom &&
        this.lastRowCount > 0 && !this.pendingScrollBottom && entry && !entry.pendingHistory && !entry.error &&
        !this.historyOpen && !this.showLauncher(active) && !this.review.isOpenFor(active, this.reviewFolder(active)) &&
        window()?.active !== false && this.isChatShown() && this.scroll.viewport_size().height > 0 && this.isNearBottom();
    };
    if (this.markingSeen.has(addr) || this.seenMarkedSeq.get(addr) === epoch || !visible()) return;

    this.markingSeen.add(addr);
    cx.spawn(async () => {
      try {
        const res = await hc(["get", addr, "--json"]);
        const current = this.resolveActiveTarget().active;
        if (res.code !== 0 || !res.stdout || current?.address !== addr || controlEpoch(current) !== epoch || !visible()) return;
        const g = JSON.parse(res.stdout);
        const turn = g?.turn;
        if (!Number.isSafeInteger(turn) || (active.turn != null && turn !== active.turn) ||
            (active.processId != null && (g.foreground?.pid ?? g.pid) !== active.processId)) return;
        if (String(g.labels?.["herdr.seen"] ?? "") !== String(turn)) {
          const marked = await hc(["label", addr, `herdr.seen=${turn}`]);
          if (marked.code !== 0) return;
        }
        this.seenMarkedSeq.set(addr, epoch);
      } catch {
        // Best-effort seen sync; ignore transient hc failures.
      } finally {
        this.markingSeen.delete(addr);
      }
    });
  }

  stopSessionWatch() {
    if (this.sessionWatch?.watch) {
      try { this.sessionWatch.watch.cancel?.(); } catch {}
    }
    this.sessionWatch = null;
    this.watchDebounceGen = (this.watchDebounceGen ?? 0) + 1;
  }

  syncSessionWatch(active, entry, cx) {
    if (checking() || !cx?.spawn || !cx?.timer?.after || !active || !this.isChatShown() ||
        machineOf(active.address) || settings()?.wsl || !entry?.sessionDir) {
      this.stopSessionWatch();
      return;
    }
    const dir = entry.sessionDir;
    if (this.unwatchableDirs?.has(dir)) {
      this.stopSessionWatch();
      return;
    }
    if (this.sessionWatch?.dir === dir && this.sessionWatch?.addr === active.address) return;
    this.stopSessionWatch();
    this.unwatchableDirs ??= new Set();
    const state = { dir, addr: active.address, active: true, watch: null };
    this.sessionWatch = state;
    cx.spawn(async (cx) => {
      try {
        while (this.sessionWatch === state && state.active && this.isChatShown()) {
          const w = watchFolder(dir);
          state.watch = w;
          const changed = await w;
          if (state.watch === w) state.watch = null;
          if (!state.active || this.sessionWatch !== state || !changed?.length) break;
          const dgen = ++this.watchDebounceGen;
          cx.timer.after(50, (cx) => {
            if (dgen !== this.watchDebounceGen || !state.active || this.sessionWatch !== state || !this.isChatShown()) return;
            this.refresh(cx, false);
          });
        }
      } catch {
        this.unwatchableDirs.add(dir);
        if (this.sessionWatch === state) this.sessionWatch = null;
      }
    });
  }

  pollInterval(active) {
    if (!active) return POLL_IDLE_MS;
    const addr = active.address;
    const fast =
      active.status === "working" ||
      active.status === "blocked" ||
      Date.now() < (this.fastPollUntil ?? 0) ||
      this.pendingSlashTrack?.has(addr) ||
      this.activeInteractiveSlash?.has(addr);
    return fast ? POLL_ACTIVE_MS : POLL_IDLE_MS;
  }

  schedulePoll(cx) {
    const { active } = this.resolveActiveTarget();
    const interval = this.pollInterval(active);
    const elapsed = Math.max(0, Date.now() - (this.lastPollAt || 0));
    const delay = Math.max(40, interval - elapsed);
    if (this.pollScheduled) {
      if (this.pollScheduledDue && Date.now() + delay + 40 < this.pollScheduledDue) {
        this.pollGen = (this.pollGen ?? 0) + 1;
        this.pollScheduled = false;
      } else {
        return;
      }
    }
    this.pollScheduled = true;
    this.pollScheduledDue = Date.now() + delay;
    const gen = ++this.pollGen;
    cx.timer.after(delay, (cx) => {
      if (gen !== this.pollGen) return;
      this.pollScheduled = false;
      this.pollScheduledDue = 0;
      if (!this.isChatShown()) {
        this.paused = true;
        this.stopSessionWatch();
        return;
      }
      this.tick(cx);
      this.schedulePoll(cx);
    });
  }

  tick(cx) {
    const { active } = this.resolveActiveTarget();
    if (!active) return;

    if (!this.isConversationTarget(active)) return;
    if (!this.showLauncher(active)) this.maybeMarkSeen(active, cx);
    this.outbox.observe(active);

    const wasFollowing = this.stickToBottom;
    const reading = !this.historyOpen && !this.showLauncher(active) && !this.review.isOpenFor(active, this.reviewFolder(active));
    if (reading &&
      this.stickToBottom &&
      Date.now() > this.scrollLockUntil &&
      this.cache.has(active.address) &&
      !this.isNearBottom()
    ) {
      // Thumb drag upward also releases bottom-follow cleanly.
      this.stickToBottom = false;
    } else if (reading &&
      !this.stickToBottom && Date.now() > this.scrollLockUntil &&
      this.cache.has(active.address) &&
      this.isNearBottom()
    ) {
      this.stickToBottom = true;
    }

    if (wasFollowing !== this.stickToBottom) cx.notify();

    const now = Date.now();
    const interval = this.pollInterval(active);
    if (now - this.lastPollAt >= interval - 10) {
      this.refresh(cx, false);
    }
  }

  async ensureTermMeta(target, canApply) {
    const addr = target.address;
    const signature = terminalSignature(target);
    const existing = this.termMeta.get(addr);
    const epoch = controlEpoch(target);
    if (target.status !== "blocked" && existing?.signature === signature && existing.epoch === epoch && Date.now() - existing.checkedAt < 30000) return existing;
    try {
      const res = await hc(["get", addr, "--json"]);
      if (res.code === 0 && res.stdout) {
        const g = JSON.parse(res.stdout);
        const meta = {
          signature, epoch,
          coreStatusMs: g.status_ms ?? null,
          checkedAt: Date.now(),
          pid: g.foreground?.pid ?? g.pid ?? null,
          launchCwd: g.cwd ?? null,
          fgCwd: g.foreground?.cwd ?? g.cwd ?? null,
          fgName: g.foreground?.name ?? null,
          fgArgv: g.foreground?.argv ?? g.argv ?? null,
          createdMs: g.created_ms ?? null,
          statusKind: g.status?.state === "blocked" ? g.status.kind ?? null : null,
        };
        if (canApply() && (target.processId == null || meta.pid == null || target.processId === meta.pid)) {
          this.termMeta.set(addr, meta);
        }
        return meta;
      }
    } catch {
      // Optional metadata; ignore failures.
    }
    return null;
  }

  visibleControlsChanged(addr, prev, nextParsed, readError, status) {
    if (!prev) return true;
    if (prev.status !== status || (prev.error ?? null) !== (readError ?? null)) return true;
    const pm = prev.termParsed?.meta;
    const nm = nextParsed?.meta;
    if (pm?.sideChat !== nm?.sideChat) return true;
    if (pm?.activity !== nm?.activity) return true;
    if (pm?.model !== nm?.model || pm?.activeModel !== nm?.activeModel ||
        pm?.modelProvider !== nm?.modelProvider || pm?.context !== nm?.context) return true;
    if (pm?.approvalKind !== nm?.approvalKind || pm?.approvalContext !== nm?.approvalContext) return true;
    if (JSON.stringify(pm?.approvalLines ?? []) !== JSON.stringify(nm?.approvalLines ?? [])) return true;
    if (JSON.stringify(pm?.picker ?? null) !== JSON.stringify(nm?.picker ?? null)) return true;
    if (this.openTerminalOutput === addr && pm?.outputPreview !== nm?.outputPreview) return true;
    return false;
  }

  refresh(cx, force = false) {
    if (!this.isChatShown()) return;
    const { active } = this.resolveActiveTarget();
    if (!this.isConversationTarget(active)) return;

    const addr = active.address;
    const appKey = active.app || active.program?.key || "";
    const status = active.status;
    const reset = this.sessionResets.get(addr);
    const slashTrack = this.pendingSlashTrack.get(addr);
    const epoch = controlEpoch(active);
    const existing = this.readRequests.get(addr);
    if (existing?.epoch === epoch && !force) {
      existing.refreshControls?.(cx);
      return;
    }
    const request = { epoch };
    this.readRequests.set(addr, request);
    const canApply = () => {
      const current = this.resolveActiveTarget().active;
      return this.isChatShown() && this.readRequests.get(addr) === request && this.sessionResets.get(addr) === reset &&
        current?.address === addr && controlEpoch(current) === epoch;
    };
    this.lastPollAt = Date.now();

    cx.spawn(async (cx) => {
      let slashScreen = null;
      try {
        const previous = this.cache.get(addr);
        const menu = this.activeInteractiveSlash.get(addr);
        const expectPicker = Boolean(menu && Date.now() - menu.startedAt < INTERACTIVE_SLASH_TTL_MS);
        const sessionScreenOnly = !force && !reset && !slashTrack && previous?.source === "session" && Boolean(previous.sessionId);
        // Structured Pi history comes from its session file. Read only the visible
        // grid first and fall back to local scrollback only if session lookup misses.
        const piFirstScreenOnly = !reset && !slashTrack && detectFirstClassAgent(active, this.termMeta?.get(addr)) === "pi" &&
          (!previous || previous.source === "session" || previous.error);
        const screenOnly = sessionScreenOnly || expectPicker || Boolean(previous?.termParsed?.meta?.picker) || piFirstScreenOnly;
        const cachedMeta = this.termMeta?.get(addr);
        const metaFresh = status !== "blocked" && cachedMeta?.signature === terminalSignature(active) &&
          cachedMeta.epoch === epoch && Date.now() - cachedMeta.checkedAt < 30000;
        const cachedAgent = metaFresh ? detectFirstClassAgent(active, cachedMeta) : null;
        const canParallelSession = sessionScreenOnly && !expectPicker && status !== "blocked" && Boolean(cachedAgent) &&
          (["claude", "codex", "antigravity", "copilot", "grok"].includes(cachedAgent) ||
            (cachedAgent === "pi" && status !== "working" && Boolean(previous?.rawText)));
        const parallelLookup = canParallelSession ? {
          agent: cachedAgent,
          termMeta: cachedMeta,
          cwd: cachedMeta.fgCwd || active.cwd || "",
          pid: cachedMeta.pid ?? null,
          conversationHint: previous?.termParsed?.meta?.conversationHint ?? null,
          fingerprint: previous?.termParsed?.meta?.fingerprint ?? [],
          screenText: previous?.rawText ?? "",
          selectedSessionId: null,
          lastResolvedSession: this.lastResolvedSessions.get(addr),
          progressSource: previous?.progressSource,
          progressRev: force ? null : previous?.progressRev,
          prevRev: force ? null : previous?.sessionRev ?? null,
          prevSessionId: previous?.sessionId ?? null,
          prevSessionPath: previous?.sessionPath ?? null,
          allowDelta: !force && previous?.source === "session" && Boolean(previous?.sessionId && previous?.sessionRev),
          maxTurns: this.turnLimits.get(addr) ?? 40,
          createdMs: cachedMeta.createdMs ?? null,
          resetAt: reset?.at,
          clearedSessions: reset ? [...reset.clearedSessions] : undefined,
        } : null;

        const [meta, readRes, parallelSessionRes] = await Promise.all([
          this.ensureTermMeta(active, canApply),
          hc(["read", "--json", "--lines", screenOnly ? "0" : READ_LINES, addr]),
          canParallelSession ? fetchAgentSession(active, parallelLookup) : Promise.resolve(null),
        ]);
        if (!canApply() || (active.processId != null && meta?.pid != null && meta.pid !== active.processId)) return;

        const prev = this.cache.get(addr);
        let rawText = prev?.rawText ?? "";
        let readError = null;
        if (readRes.code === 0) {
          rawText = terminalReadText(readRes.stdout);
          slashScreen = rawText;
        } else {
          readError = (readRes.stderr || readRes.stdout || "hc read failed").trim();
        }

        const statusKind = status === "blocked" ? meta?.statusKind ?? null : null;
        const firstClass = detectFirstClassAgent(active, meta);
        let termChanged =
          !prev?.termParsed || prev.termParsed.retryControls || prev.rawText !== rawText || prev.status !== status ||
          prev.expectPicker !== expectPicker || prev.termParsed.meta.statusKind !== statusKind ||
          prev.termParsed.meta.agentKind !== (firstClass || "generic") || prev.termParsed.controlEpoch !== epoch;
        const parseOptions = { agentKey: firstClass || appKey, status, statusKind, sentPrompts: this.sentByAddress.get(addr) ?? [],
          expectPicker, beforeReset: reset?.baseline };
        let termParsed = termChanged ? parseTerminalOutput(rawText, parseOptions) : prev.termParsed;
        const readControls = () => hc(["read", "--json", "--lines", "0", addr]).catch(() => null);
        const updateControls = live => {
          const screen = live?.code === 0 ? terminalReadText(live.stdout) : "";
          const retry = live?.code !== 0;
          if (retry && (termParsed.meta.sideChat || prev?.termParsed?.meta.sideChat)) {
            termParsed = { ...(prev?.termParsed?.meta.sideChat ? prev.termParsed : termParsed), retryControls: true };
            return true;
          }
          if (screen === termParsed.controlScreen && retry === Boolean(termParsed.retryControls)) return false;
          termParsed = { ...reconcileLiveControls(rawText, termParsed, screen, parseOptions),
            controlScreen: screen, retryControls: retry, controlEpoch: epoch };
          termChanged = true;
          return true;
        };
        if (status === "blocked" || expectPicker || termParsed.meta.picker || termParsed.meta.approvalLines.length) {
          const live = screenOnly && !readError ? readRes : await readControls();
          if (!canApply()) return;
          updateControls(live);
        }
        if (termParsed.controlEpoch !== epoch) termParsed = { ...termParsed, controlEpoch: epoch };

        // Codex stores only the parent thread on disk while its side chat is
        // visible. The current grid is the only source for that conversation.
        const showSideChat = () => {
          if (!termParsed.meta.sideChat) return false;
          const previous = this.cache.get(addr);
          if (previous?.termParsed !== termParsed || previous.error !== readError) {
            this.cache.set(addr, { source: "terminal", status, rawText: termParsed.controlScreen ?? "",
              termParsed, expectPicker, processId: meta?.pid, sessionId: null, sessionTitle: "Codex side chat",
              sessionMessages: [], messages: [], error: readError });
            if (this.currentAddress === addr && !previous?.termParsed?.meta.sideChat) {
              this.closeHistory();
              this.outbox.pause();
            }
            this.pendingSlashTrack.delete(addr);
            this.slashFeedback.delete(addr);
            cx.notify();
          }
          return true;
        };
        if (showSideChat()) return;
        if (!firstClass || prev?.source === "session") this.ensureCommandsLoaded(active, meta, firstClass, false, cx);
        let sessionRes = null;
        let publishedControls = false;
        let lookup;
        if (firstClass) {
          // Publish PTY controls independently of transcript confirmation. A
          // slow filesystem lookup should leave the current menu usable.
          const publishControls = cx => {
            if (showSideChat()) return;
            const current = this.cache.get(addr) ?? { source: "terminal", pendingHistory: !reset, messages: [], sessionMessages: [] };
            if (current.source === "session" && !this.visibleControlsChanged(addr, current, termParsed, readError, status)) return;
            this.cache.set(addr, { ...current, rawText, status, termParsed, expectPicker, error: readError,
              ...sessionTelemetry(termParsed.meta, null, current) });
            publishedControls = true;
            cx.notify();
          };
          if (termChanged || !prev || prev.error !== readError) publishControls(cx);
          if (slashTrack && !termParsed.retryControls && termParsed.controlScreen != null) {
            this.observeSlashScreen(slashTrack, active, termParsed.controlScreen, termParsed.meta.picker, cx);
          }
          if (status === "blocked" || expectPicker || termParsed.meta.picker || termParsed.meta.approvalLines.length) {
            request.refreshControls = cx => {
              if (request.checkingScreen) return;
              request.checkingScreen = true;
              this.lastPollAt = Date.now();
              cx.spawn(async cx => {
                try {
                  const live = await readControls();
                  if (!canApply()) return;
                  if (updateControls(live)) publishControls(cx);
                  if (slashTrack && live?.code === 0) {
                    this.observeSlashScreen(slashTrack, active, termParsed.controlScreen, termParsed.meta.picker, cx);
                  }
                } finally {
                  request.checkingScreen = false;
                }
              });
            };
          }
          const piStreaming = firstClass === "pi" && !reset &&
            (status === "working" || status === "blocked" || Boolean(termParsed?.meta?.activity));
          lookup = {
            agent: firstClass,
            termMeta: meta,
            cwd: meta?.fgCwd || active.cwd || "",
            pid: meta?.pid ?? null,
            conversationHint: termParsed?.meta?.conversationHint ?? null,
            fingerprint: termParsed?.meta?.fingerprint ?? [],
            screenText: rawText,
            selectedSessionId: null,
            lastResolvedSession: this.lastResolvedSessions.get(addr),
            progressSource: prev?.progressSource,
            progressRev: force ? null : prev?.progressRev,
            prevRev: force ? null : prev?.sessionRev ?? null,
            prevSessionId: prev?.sessionId ?? null,
            prevSessionPath: prev?.sessionPath ?? null,
            keepPrevOnStreaming: piStreaming && prev?.source === "session" && Boolean(prev.sessionPath) &&
              Boolean(prev.processId && prev.processId === meta?.pid),
            allowDelta: !force && prev?.source === "session" && Boolean(prev?.sessionId && prev?.sessionRev),
            maxTurns: this.turnLimits.get(addr) ?? 40,
            createdMs: meta?.createdMs ?? null,
            resetAt: reset?.at,
            clearedSessions: reset ? [...reset.clearedSessions] : undefined,
          };
          if (parallelSessionRes && parallelLookup.agent === firstClass && parallelLookup.pid === lookup.pid &&
              parallelLookup.cwd === lookup.cwd && (firstClass !== "pi" || parallelLookup.screenText === rawText)) {
            sessionRes = parallelSessionRes;
          } else {
            sessionRes = await fetchAgentSession(active, lookup);
          }
          if (!canApply() || termParsed.meta.sideChat) return;
          if ((sessionScreenOnly || (piFirstScreenOnly && !machineOf(addr))) && sessionRes?.noSession) {
            const fullRead = await hc(["read", "--json", "--lines", READ_LINES, addr]);
            if (!canApply()) return;
            if (fullRead.code === 0) {
              rawText = terminalReadText(fullRead.stdout);
              slashScreen = rawText;
              termParsed = parseTerminalOutput(rawText, parseOptions);
              lookup = {
                ...lookup,
                conversationHint: termParsed?.meta?.conversationHint ?? null,
                fingerprint: termParsed?.meta?.fingerprint ?? [],
                screenText: rawText,
                spreadPiScreen: piStreaming,
                prevRev: null,
                allowDelta: false,
              };
              sessionRes = await fetchAgentSession(active, lookup);
              if (!canApply() || termParsed.meta.sideChat) return;
            }
          }
          if (sessionRes?.unchanged && (prev?.source !== "session" || sessionRes.sessionId !== prev.sessionId)) {
            sessionRes = await fetchAgentSession(active, { ...lookup, prevRev: null, allowDelta: false });
          }
          if (!canApply() || termParsed.meta.sideChat) return;
        }
        if (firstClass && prev?.source !== "session") this.ensureCommandsLoaded(active, meta, firstClass, false, cx);

        if (sessionRes?.ok && sessionRes.sessionId) {
          this.lastResolvedSessions.set(addr, sessionRes.sessionId);
          if (!readError) request.historySession = sessionRes.sessionId;
        }
        const addressPrompts = this.sentByAddress.get(addr) ?? [];
        const sentPrompts = promptsForSession(addressPrompts, sessionRes?.ok && sessionRes.sessionId);
        if (sentPrompts.length !== addressPrompts.length) {
          // Prompt text doubles as a role hint in a plain PTY snapshot.
          this.sentByAddress.set(addr, sentPrompts);
          termParsed = { ...termParsed, messages: parseTerminalOutput(rawText, { ...parseOptions, sentPrompts }).messages };
          termChanged = true;
        }
        const hasExpiredEcho = prev?.messages?.some(row => row.optimistic && row.expires < Date.now());
        const isCurrent = addr === this.currentAddress;
        const shouldFollow = isCurrent && this.stickToBottom && !this.restorePosition;

        if (sessionRes?.ok && sessionRes.unchanged && prev?.source === "session" && sessionRes.sessionId === prev.sessionId) {
          // A changed terminal fingerprint can verify the same on-disk revision.
          // Use the new lookup token on the next poll without rebuilding the rows.
          const targetEntry = this.cache.get(addr) ?? prev;
          if (sessionRes.rev) targetEntry.sessionRev = sessionRes.rev;
          targetEntry.historyRev = sessionRes.historyRev ?? sessionRes.rev;
          if (sessionRes.sessionPath) targetEntry.sessionPath = sessionRes.sessionPath;
          if (sessionRes.sessionDir) targetEntry.sessionDir = sessionRes.sessionDir;
          targetEntry.sessionLookup = lookup;
          if (sessionRes.progressRev) targetEntry.progressRev = sessionRes.progressRev;
          let progressNotified = false;
          if (sessionRes.progress && JSON.stringify(targetEntry.progress) !== JSON.stringify(sessionRes.progress)) {
            targetEntry.progress = sessionRes.progress;
            progressNotified = true;
          }
          const uiChanged = this.visibleControlsChanged(addr, prev, termParsed, readError, status);
          const layoutTriggerChanged = hasExpiredEcho ||
            JSON.stringify(prev.termParsed?.meta?.approvalLines ?? []) !== JSON.stringify(termParsed?.meta?.approvalLines ?? []) ||
            JSON.stringify(prev.termParsed?.meta?.picker ?? null) !== JSON.stringify(termParsed?.meta?.picker ?? null) ||
            (this.openTerminalOutput === addr && prev.termParsed?.meta?.outputPreview !== termParsed?.meta?.outputPreview);
          const liveChanged = uiChanged || hasExpiredEcho || Boolean(prev.sessionError);
          if (liveChanged) {
            const nextMessages = hasExpiredEcho
              ? withOptimisticPrompts(targetEntry.sessionMessages, sentPrompts, Date.now(), "session")
              : targetEntry.messages;
            const nextEntry = {
              ...targetEntry,
              rawText,
              status,
              termParsed,
              ...sessionTelemetry(termParsed.meta, null, targetEntry),
              expectPicker,
              messages: nextMessages,
              error: readError,
              sessionError: null,
              fetchedAt: Date.now(),
            };
            this.cache.set(addr, nextEntry);
            if (shouldFollow && layoutTriggerChanged) {
              this.stickToBottom = true;
              this.pendingScrollBottom = true;
              this.scrollLockUntil = Date.now() + 600;
              this.scheduleScrollSettle(cx, addr);
            }
            if (!(firstClass && publishedControls) || hasExpiredEcho || Boolean(prev.sessionError) || progressNotified) cx.notify();
          } else if (progressNotified) {
            cx.notify();
          }
          this.syncSessionWatch(active, this.cache.get(addr), cx);
          if (!readError) this.outbox.advance(active, cx, false, sessionRes.sessionId);
          return;
        }

        if (sessionRes?.ok && !sessionRes.unchanged) {
          const sessionChanged = isCurrent && prev?.sessionId && prev.sessionId !== sessionRes.sessionId;
          if (sessionChanged) {
            this.readingPositions.delete(addr);
            this.suspendedTimeline = null;
            this.restorePosition = null;
            this.rowHeights.clear();
            this.quoteSelection = null;
            this.findHit = null;
            if (this.historyOpen) {
              this.closeHistory();
              this.focusEditor();
            }
          }
          let sessionMessages;
          if (
            sessionRes.delta === true &&
            prev?.source === "session" &&
            prev.sessionId === sessionRes.sessionId &&
            prev.sessionRev === lookup.prevRev &&
            Array.isArray(prev.sessionMessages) &&
            Number.isInteger(sessionRes.dropHead) &&
            Number.isInteger(sessionRes.keepCount) &&
            sessionRes.dropHead >= 0 &&
            sessionRes.keepCount >= 0 &&
            sessionRes.dropHead + sessionRes.keepCount <= prev.sessionMessages.length
          ) {
            sessionMessages = prev.sessionMessages
              .slice(sessionRes.dropHead, sessionRes.dropHead + sessionRes.keepCount)
              .concat(sessionRes.messages ?? []);
          } else {
            sessionMessages = sessionRes.messages ?? [];
          }
          const nextEntry = {
            source: "session",
            processId: meta?.pid,
            historyPane: panes().find(p => p.terminal === addr)?.pane,
            worktreeRoot: sessionRes.worktreeRoot ?? (sessionRes.delta ? prev?.worktreeRoot : undefined),
            sessionLookup: lookup,
            progress: sessionRes.progress ?? (sessionRes.sessionId === prev?.sessionId ? prev?.progress : null),
            progressRev: sessionRes.progressRev,
            progressSource: sessionRes.progressSource,
            legacyGoal: sessionRes.legacyGoal,
            syncMembers: sessionRes.syncMembers,
            historyRev: sessionRes.historyRev ?? sessionRes.rev,
            hasEarlier: Boolean(sessionRes.hasEarlier),
            rawText,
            status,
            termParsed,
            expectPicker,
            sessionMessages,
            messages: withOptimisticPrompts(sessionMessages, sentPrompts, Date.now(), "session"),
            sessionId: sessionRes.sessionId ?? null,
            sessionPath: sessionRes.sessionPath ?? prev?.sessionPath ?? null,
            sessionDir: sessionRes.sessionDir ?? prev?.sessionDir ?? null,
            sessionTitle: sessionRes.title ?? null,
            firstUser: sessionRes.firstUser !== undefined
              ? sessionRes.firstUser
              : (sessionRes.hasEarlier && sessionRes.delta ? prev?.firstUser ?? null : null),
            ...sessionTelemetry(termParsed.meta, sessionRes),
            candidates: sessionRes.candidates ?? (sessionRes.delta ? prev?.candidates ?? [] : []),
            sessionRev: sessionRes.rev ?? null,
            sessionError: null,
            error: readError,
            fetchedAt: Date.now(),
          };
          this.cache.set(addr, nextEntry);
          this.syncSessionWatch(active, nextEntry, cx);
          if (!readError) this.outbox.advance(active, cx, false, sessionRes.sessionId);
          if (shouldFollow || sessionChanged) {
            this.stickToBottom = true;
            this.pendingScrollBottom = true;
            this.scrollLockUntil = Date.now() + 600;
            this.scheduleScrollSettle(cx, addr);
          }
          cx.notify();
          return;
        }

        const sessionErr =
          firstClass && sessionRes && !sessionRes.noSession
            ? sessionRes.error ?? null
            : null;
        // A failed remote read should not replace a known conversation with an empty view.
        // A successful lookup reporting no matching session can indicate a new conversation.
        // A model menu or a long unpersisted thought can cover the text used to identify a Pi log.
        const piTransientNoSession = firstClass === "pi" && sessionRes?.noSession && !reset &&
          (termParsed.meta.picker?.kind === "pi" || status === "working" || status === "blocked" || Boolean(termParsed?.meta?.activity));
        if ((sessionErr || piTransientNoSession) && prev?.source === "session" && prev.processId && prev.processId === meta?.pid) {
          this.cache.set(addr, { ...prev, rawText, status, termParsed, expectPicker,
            ...sessionTelemetry(termParsed.meta, null, prev),
            error: readError, sessionError: sessionErr, fetchedAt: Date.now() });
          if (termChanged || prev.sessionError !== sessionErr || prev.error !== readError) cx.notify();
          return;
        }
        const recentSends = sentPrompts.filter(receipt => Date.now() - receipt.at <= 45000);
        const newSession = reset && (active.turn ?? 0) <= reset.turn && !recentSends.length &&
          status !== "working" && status !== "blocked";
        const fallback = terminalView(termParsed.messages, newSession ? "idle" : status, sessionRes,
          recentSends, newSession ? 0 : active.turn);
        if (
          termChanged || hasExpiredEcho ||
          !prev ||
          prev.source !== "terminal" ||
          prev.sessionError !== sessionErr ||
          prev.pendingHistory !== fallback.pendingHistory || prev.error !== readError
        ) {
          const fallbackMsgs = terminalMessagesToBlocks(fallback.messages);
          this.cache.set(addr, {
            source: "terminal",
            pendingHistory: fallback.pendingHistory,
            rawText,
            status,
            termParsed,
            expectPicker,
            sessionMessages: [],
            messages: withOptimisticPrompts(fallbackMsgs, sentPrompts),
            sessionId: null,
            sessionTitle: null,
            model: termParsed?.meta?.model || (termParsed?.meta?.picker ? prev?.model : null) || null,
            modelProvider: termParsed?.meta?.modelProvider || (termParsed?.meta?.picker ? prev?.modelProvider : null),
            context: termParsed?.meta?.context ?? null,
            candidates: [],
            sessionRev: null,
            sessionError: sessionErr,
            error: readError,
            fetchedAt: Date.now(),
          });
          if (shouldFollow) {
            this.stickToBottom = true;
            this.pendingScrollBottom = true;
            this.scrollLockUntil = Date.now() + 600;
            this.scheduleScrollSettle(cx, addr);
          }
          cx.notify();
        }
        if (!readError && !sessionErr) this.outbox.advance(active, cx);
      } catch (e) {
        if (!canApply()) return;
        const prev = this.cache.get(addr);
        this.cache.set(addr, {
          ...prev,
          source: prev?.source ?? "terminal",
          rawText: prev?.rawText ?? "",
          status,
          termParsed: prev?.termParsed ?? null,
          expectPicker: prev?.expectPicker,
          sessionMessages: prev?.sessionMessages ?? [],
          messages: prev?.messages ?? [],
          sessionId: prev?.sessionId ?? null,
          sessionTitle: prev?.sessionTitle ?? null,
          model: prev?.model ?? null,
          context: prev?.context ?? null,
          candidates: prev?.candidates ?? [],
          sessionRev: prev?.sessionRev ?? null,
          sessionError: prev?.sessionError ?? null,
          error: String(e?.message ?? e),
          fetchedAt: Date.now(),
        });
        cx.notify();
      } finally {
        if (this.readRequests.get(addr) === request) {
          if (this.pendingHistoryJump?.focusRequested && this.pendingHistoryJump.target.address === addr && this.currentAddress === addr && canApply()) {
            this.finishProjectHistoryJump(request.historySession, cx);
          }
          this.readRequests.delete(addr);
          if (slashTrack && this.pendingSlashTrack.get(addr) === slashTrack) {
            this.observeSlashResult(slashTrack, active, slashScreen, cx);
          }
          if (this.loadingOlder === addr) {
            this.loadingOlder = null;
            cx.notify();
          }
        }
      }
    });
  }

  waitingForChoice(active) {
    if (!active) return false;
    const entry = this.cache.get(active.address);
    if (pendingBlockedRequest(active, entry)) return true;
    const meta = entry?.termParsed?.meta;
    return Boolean(meta?.picker || (meta?.approvalKind &&
      meta.approvalKind !== "unknown" && !hasAnswerField(meta)));
  }

  actionSnapshot(target, prompt = null) {
    if (!target) return null;
    const addr = target.address;
    const terminal = this.liveData().terminals.find(term => term.address === addr);
    const cached = this.termMeta.get(addr);
    const pid = terminal?.foreground?.pid ?? target.processId ?? cached?.pid ?? terminal?.pid;
    const meta = cached?.pid === pid ? cached : null;
    const fgName = terminal?.foreground?.name ?? meta?.fgName;
    const fgArgv = terminal?.foreground?.argv ?? meta?.fgArgv;
    const agentKey = detectFirstClassAgent(target, { fgName, fgArgv });
    return {
      address: addr, app: target.app || target.program?.key || agentKey,
      agentKey, sessionId: this.cache.get(addr)?.sessionId,
      foregroundProgram: foregroundProgram(fgName, fgArgv),
      pid,
      createdMs: terminal?.created_ms ?? meta?.createdMs, turn: terminal?.turn,
      // Desktop and core can report different timestamps for the same idle turn.
      // Compare each clock only with later observations from its own source.
      identity: terminal?.identity, viewStatusMs: terminal?.status_ms, statusMs: meta?.coreStatusMs,
      prompt, expectPicker: Boolean(prompt?.picker || this.cache.get(addr)?.expectPicker),
      beforeReset: this.sessionResets.get(addr)?.baseline,
    };
  }

  isActionTarget(snapshot) {
    if (!snapshot) return false;
    const target = this.resolveActiveTarget().active;
    const current = this.actionSnapshot(target);
    return this.currentAddress === snapshot.address && target?.address === snapshot.address &&
      (snapshot.turn == null || current?.turn == null || snapshot.turn === current.turn) &&
      (snapshot.viewStatusMs == null || snapshot.viewStatusMs === current?.viewStatusMs) &&
      (snapshot.pid == null || snapshot.pid === current.pid) &&
      (snapshot.createdMs == null || snapshot.createdMs === current.createdMs) &&
      (!snapshot.identity || snapshot.identity === current.identity) &&
      (!snapshot.sessionId || snapshot.sessionId === current.sessionId) &&
      current.app === snapshot.app && (!snapshot.agentKey || snapshot.agentKey === current.agentKey) &&
      (!snapshot.foregroundProgram || snapshot.foregroundProgram === current.foregroundProgram) &&
      !this.showLauncher(target) && this.isChatShown();
  }

  verifiedAction(request, action, cx, stillCurrent = () => true) {
    const selected = snapshot => stillCurrent() && this.isActionTarget(snapshot);
    const identify = (app, argv) => detectFirstClassAgent({ app }, { fgArgv: argv }) ||
      String(app ?? "").toLowerCase().split(/[\\/]/u).pop().replace(/\.(?:exe|cmd)$/i, "");
    return sendVerifiedAction(request, action, { selected, identify, hc, pause: cx ? ms => cx.sleep(ms) : null });
  }

  sendMessage(cx, answerRequest = null) {
    if (this.outbox.edit || this.attachingTo?.has(this.currentAddress)) return;
    const { active } = this.resolveActiveTarget();
    if (!this.isConversationTarget(active) || this.showLauncher(active) || active.address !== this.currentAddress ||
      this.waitingForChoice(active) || this.sendingTo.has(active.address)) return;

    const reply = answerRequest ?? (this.blockedReply?.address === active.address ? this.blockedReply : null);
    const answer = this.answer;
    if (Boolean(answer) !== hasAnswerField(reply?.prompt) ||
        (answer && answer.address !== active.address)) return;
    const text = (answer?.editor ?? this.composer).value();
    if (!text.trim()) return;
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
    const catalog = !reply && this.getCommandCatalog(active);
    const command = catalog && matchArmedCommand(text, catalog.items);
    const unresolved = !command && catalog && slashCommandHead(text);
    if (unresolved && catalog.loading) {
      this.sendErrors.set(active.address, READING_COMMANDS);
      cx.notify();
      return;
    }
    if (command?.requiresArgs && command.category !== "skill" && text.trim() === command.dispatch) {
      this.sendErrors.set(active.address, `Enter ${command.argHint || "an argument"} after ${command.dispatch}.`);
      cx.notify();
      return;
    }
    if (command?.category === "builtin" && piLiveControl(catalog.agent, terminalCommandText(command, text.trim()))) {
      this.dispatchSlashCommand(command, text.trim(), active, rendered, cx);
      return;
    }
    if (!reply && (active.status === "working" || this.draftStore.queue(active.address).length > 0)) {
      if (unresolved && catalog.agent === "generic") {
        this.sendErrors.set(active.address, "Send terminal commands after the current turn and queued messages finish.");
      } else if (unresolved && catalog.unavailable) {
        this.sendErrors.set(active.address, "Command list unavailable. Reopen the command menu to retry.");
      } else if (command && command.category !== "skill") {
        this.sendErrors.set(active.address, "Send harness commands after the current turn and queued messages finish.");
      } else {
        this.outbox.add(active, text);
        this.finishDraft(active.address, text);
        this.sendErrors.delete(active.address);
      }
      cx.notify();
      return;
    }
    if (command && command.category !== "skill") {
      this.dispatchSlashCommand(command, text.trim(), active, rendered, cx);
      return;
    }
    if (unresolved && (catalog.unavailable || catalog.agent === "generic")) {
      this.dispatchSlashCommand({ dispatch: unresolved, mode: "passthrough" }, text.trim(), active, rendered, cx);
      return;
    }

    const addr = active.address;
    const receipt = this.promptReceipt(addr, text);
    if (answer) {
      this.saveAnswer();
      this.sendingAnswers.set(addr, answer.key);
    }
    this.sendingTo.add(addr);
    this.sendErrors.delete(addr);
    this.fastPollUntil = Date.now() + 9000;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const res = await this.verifiedAction(reply || rendered, { kind: reply ? "reply" : "message", text }, cx,
          () => !answer || (this.answer?.address === addr && this.answer.key === answer.key));
        if (res.code !== 0) throw new Error((res.stderr || res.stdout || "Failed to send message").trim());
        if (answer) {
          this.finishAnswer(answer, text);
          return;
        }
        if (!this.ownsPromptReceipt(addr, receipt)) return;
        this.finishDraft(addr, text);
        this.recordSentPrompt(addr, text, cx, receipt);
      } catch (e) {
        this.sendErrors.set(addr, String(e?.message ?? e));
      } finally {
        if (answer) {
          this.sendingAnswers.delete(addr);
          this.answerScreen = null;
        }
        this.sendingTo.delete(addr);
        cx.notify();
        await cx.sleep(80);
        this.refresh(cx, false);
      }
    });
  }

  promptReceipt(addr, text) {
    const receipt = createPromptReceipt(this.cache.get(addr), text, "sent-" + (++this.sendSerial));
    receipt.harness = this.harnessByAddress.get(addr);
    receipt.reset = this.sessionResets.get(addr);
    return receipt;
  }

  ownsPromptReceipt(addr, receipt) {
    const entry = this.cache.get(addr);
    if (entry?.termParsed?.meta.sideChat) return false;
    const session = entry?.sessionId;
    return receipt.harness === this.harnessByAddress.get(addr) && receipt.reset === this.sessionResets.get(addr) &&
      (!receipt.sessionId || !session || receipt.sessionId === session);
  }

  recordSentPrompt(addr, text, cx, receipt = this.promptReceipt(addr, text)) {
    if (!this.ownsPromptReceipt(addr, receipt)) return;
    this.pendingSlashTrack.delete(addr);
    const cached = this.cache.get(addr);
    const prompts = [...(this.sentByAddress.get(addr) ?? []), receipt].slice(-12);
    this.sentByAddress.set(addr, prompts);
    if (cached) cached.messages = withOptimisticPrompts(cached.messages, prompts, Date.now(), cached.source);
    if (this.currentAddress === addr) this.followLatest(cx);
    this.fastPollUntil = Date.now() + 9000;
  }

  followLatest(cx) {
    this.findHit = null;
    this.restorePosition = null;
    this.stickToBottom = true;
    this.pendingScrollBottom = true;
    this.scrollLockUntil = Date.now() + 600;
    this.scheduleScrollSettle(cx, this.currentAddress);
    cx.notify();
  }

  runUserAction(cx, request, action) {
    if (!request) return;
    const addr = request.address;
    if (this.sendingTo.has(addr)) {
      // A remote menu can paint before hc acknowledges the slash command.
      // Revalidate the clicked row after that command releases the terminal.
      const menu = this.activeInteractiveSlash.get(addr);
      if (menu?.opening && request.prompt?.picker) menu.nextAction = { request, action };
      return;
    }
    this.sendingTo.add(addr);
    this.sendErrors.delete(addr);
    this.fastPollUntil = Date.now() + 6000;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await this.verifiedAction(request, action, cx);
        if (res.code !== 0) throw new Error((res.stderr || res.stdout || "Terminal action failed").trim());
        if (action.kind === "option" || ["enter", "escape"].includes(action.key)) this.activeInteractiveSlash.delete(addr);
      } catch (e) {
        this.sendErrors.set(addr, String(e?.message ?? e));
      } finally {
        cx.notify();
        await cx.sleep(80);
        this.sendingTo.delete(addr);
        if (this.currentAddress === addr) this.refresh(cx, false);
        cx.notify();
      }
    });
  }

  interruptAgent(cx, request) {
    this.runUserAction(cx, request, { kind: "interrupt" });
  }

  sendQuickApproval(cx, request, key) {
    if (key === "enter" && hasAnswerField(request?.prompt) && this.answer?.editor.value().trim()) {
      if (this.answer.address === request.address && requestIdentity(request.prompt) === requestIdentity(this.blockedReply?.prompt)) {
        this.sendMessage(cx, request);
      }
      return;
    }
    this.runUserAction(cx, request, { kind: "key", key });
  }

  sendPickerJump(cx, request, index) {
    this.runUserAction(cx, request, { kind: "option", index });
  }

  catalogKeyFor(target, meta, agentOverride = null) {
    if (!target) return "__local__::generic::";
    const machine = machineOf(target.address) ?? "__local__";
    const agent = agentOverride ?? detectFirstClassAgent(target, meta) ?? "generic";
    const cwd = meta?.fgCwd || target.cwd || "";
    return JSON.stringify([machine, agent, cwd, meta?.pid ?? target.address]);
  }

  getCommandCatalog(target) {
    if (!target) {
      return { agent: "generic", items: [], disabled: true, loading: false };
    }
    const meta = this.termMeta.get(target.address) ?? null;
    const agent = detectFirstClassAgent(target, meta) ?? "generic";
    if (agent === "generic" || slashCommandsDisabled(agent, meta?.fgArgv ?? target.foregroundArgv)) {
      return { agent, items: [], disabled: true, loading: false };
    }
    const key = this.catalogKeyFor(target, meta, agent);
    const cached = this.commandCatalogs.get(key);
    if (cached) return { agent, items: cached.items, loading: cached.loading, unavailable: cached.unavailable };
    return { agent, items: getStaticCommands(agent), loading: discoversCommands(agent) };
  }

  ensureCommandsLoaded(target, meta, agentOverride, force, cx) {
    if (!target || checking()) return;
    const agent = agentOverride ?? detectFirstClassAgent(target, meta) ?? "generic";
    if (agent === "generic" || slashCommandsDisabled(agent, meta?.fgArgv ?? target.foregroundArgv)) return;
    const cwd = meta?.fgCwd || target.cwd || "";
    const key = this.catalogKeyFor(target, meta, agent);
    const existing = this.commandCatalogs.get(key);
    if (!force && existing && (existing.loading || Date.now() - existing.fetchedAt < CMD_CACHE_TTL_MS)) return;
    const pending = { items: existing?.items ?? getStaticCommands(agent), loading: true, fetchedAt: 0 };
    this.commandCatalogs.set(key, pending);
    cx.spawn(async (cx) => {
      let items = pending.items;
      let unavailable = true;
      try {
        const res = await discoverAgentCommands(target, { agent, cwd, pid: meta?.pid, argv: meta?.fgArgv });
        if (res.ok) {
          items = res.items;
          unavailable = false;
        }
      } catch { /* Keep the last available catalog. */ }
      if (this.commandCatalogs.get(key) === pending) {
        this.commandCatalogs.set(key, { items, loading: false, unavailable, fetchedAt: Date.now() });
        if (this.sendErrors.get(target.address) === READING_COMMANDS) this.sendErrors.delete(target.address);
        cx.notify();
      }
    });
  }

  slashTrigger(value = this.composer.value()) {
    if (this.answer) return null;
    const selection = this.composer.selected_range();
    const draft = parseSlashDraft(value, selection) ?? parseFileMention(value, selection);
    if (!draft) return null;
    const dismissed = this.dismissedTrigger;
    return dismissed?.start === draft.start && dismissed.query === draft.query ? null : draft;
  }

  fileIndexFor(target, cx) {
    const cwd = this.reviewFolder(target);
    if (!cwd) return { paths: [], error: "No project folder for this terminal" };
    const on = machineOf(target.address);
    const key = JSON.stringify([on, cwd]);
    let entry = this.fileIndexes.get(key);
    if (entry?.loading || (entry && Date.now() < entry.expires) || !cx || checking()) {
      return entry ?? { paths: [] };
    }
    for (const [otherKey, other] of this.fileIndexes) {
      if (otherKey !== key && other.expires < Date.now()) this.fileIndexes.delete(otherKey);
    }
    entry = { paths: entry?.paths ?? [], loading: true };
    this.fileIndexes.set(key, entry);
    cx.spawn(async (cx) => {
      try {
        entry.paths = await projectFiles(exec, cwd, on);
        entry.items = null;
      } catch (err) {
        entry.error = String(err?.message ?? err);
      } finally {
        entry.expires = Date.now() + (entry.error ? 15000 : 60000);
        entry.loading = false;
        cx.notify();
      }
    });
    return entry;
  }

  suggestions(target, draft, cx) {
    if (draft.prefix === "@") {
      const index = this.fileIndexFor(target, cx);
      if (index.loading && !index.paths.length) return { items: [], loading: true };
      if (index.query !== draft.query || !index.items) {
        index.query = draft.query;
        index.items = matchingFiles(index.paths, draft.query);
      }
      return { items: index.items ?? [], loading: index.loading, error: index.error };
    }
    const catalog = this.getCommandCatalog(target);
    if (catalog.agent === "generic" && draft.prefix === "/" && draft.query === "model" && !draft.inline &&
        this.isConversationTarget(target)) {
      // A custom agent owns its catalog. Only offer the exact command the user typed.
      return { items: [{ id: "native:/model", category: "native", mode: "passthrough", name: "/model",
        dispatch: "/model", description: "Show this agent’s model choices" }] };
    }
    return { items: filterCommands(catalog.items, draft), loading: catalog.loading };
  }

  composerControls() {
    if (this.answer) return { hasText: Boolean(this.answerEditor.value().trim()), draft: null, command: null };
    const value = this.composer.value();
    const text = value.trimStart();
    const draft = this.slashTrigger(value);
    const command = draft ? null : text.match(/^([/$]\S+)\s/u)?.[1] ?? null;
    const pickerText = /^\/(?:model|models|thinking|effort|variants)(?:\s|$)/u.test(text) ? text.trim() : null;
    return { hasText: Boolean(text), draft, command, pickerText };
  }

  notifyComposerControls(cx, controls = this.composerControls()) {
    // The native textarea updates itself; only its surrounding controls need a view redraw.
    const prev = this.renderedComposerControls;
    const draft = controls.draft;
    const lastDraft = prev?.draft;
    if (
      !prev || prev.hasText !== controls.hasText || prev.command !== controls.command || prev.pickerText !== controls.pickerText ||
      lastDraft?.prefix !== draft?.prefix || lastDraft?.query !== draft?.query ||
      lastDraft?.start !== draft?.start || lastDraft?.end !== draft?.end ||
      lastDraft?.inline !== draft?.inline
    ) {
      cx.notify();
    }
  }

  toggleSlashPalette(active, cx) {
    if (!active || this.answer || this.getCommandCatalog(active).disabled) return;
    const open = this.slashTrigger();
    this.composer.focus();
    if (open) {
      this.dismissedTrigger = open;
    } else {
      this.dismissedTrigger = null;
      this.highlightedCommand = null;
      const catalog = this.getCommandCatalog(active);
      if (catalog.unavailable) this.ensureCommandsLoaded(active, this.termMeta.get(active.address), catalog.agent, true, cx);
      if (!parseSlashDraft(this.composer.value(), this.composer.selected_range())) {
        const hasDraft = Boolean(this.composer.value());
        this.composer.set_selected_range({ start: 0, end: 0 });
        this.composer.replace(hasDraft ? "/ " : "/");
        this.composer.set_selected_range({ start: 1, end: 1 });
      }
      this.slashList.scroll_to_item(0);
    }
    cx.notify();
  }

  handleMenuAction(action, target, cx, fromMenuInput = false) {
    // The Input key binding can arrive before the textarea's focus notification.
    if (!target || (!fromMenuInput && !this.composerFocused) || this.answer || this.waitingForChoice(target)) return false;
    const draft = this.slashTrigger();
    if (!draft) return false;
    if (action === "dismiss") {
      this.dismissedTrigger = draft;
    } else {
      const { items } = this.suggestions(target, draft, cx);
      if (!items.length) return false;
      const index = Math.max(0, items.findIndex((item) => item.id === this.highlightedCommand));
      if (action === "complete" || action === "activate") {
        if (action === "activate") this.activateCommand(items[index], draft, cx);
        else this.completeCommand(items[index], draft, cx);
        return true;
      }
      const step = action === "next" ? 1 : -1;
      const next = (index + step + items.length) % items.length;
      this.highlightedCommand = items[next].id;
      this.slashList.scroll_to_item(next);
    }
    cx.notify();
    return true;
  }

  activateCommand(item, draft, cx) {
    const opensPicker = ["builtin", "native"].includes(item.category) && pickerCommands.has(item.dispatch) &&
      (item.mode === "interactive" || ["/model", "/models", "/effort"].includes(item.dispatch));
    const value = this.composer.value();
    const standalone = !value.slice(0, draft.start).trim() && !value.slice(draft.end).trim();
    if (opensPicker && standalone && !this.outbox.edit) {
      if (!this.isActionTarget(this.messageTarget) || this.sendingTo.has(this.currentAddress)) return;
      this.completeCommand(item, draft, cx);
      this.sendMessage(cx);
      return;
    }
    this.completeCommand(item, draft, cx);
  }

  completeCommand(item, draft, cx) {
    const text = this.composer.value();
    const end = draft.end + (text[draft.end] === " " ? 1 : 0);
    this.composer.set_selected_range({ start: draft.start, end });
    this.composer.replace(item.dispatch + " ");
    this.composer.focus();
    cx.notify();
  }

  slashOwnerMatches(owner, active) {
    if (this.harnessByAddress.get(owner.addr) !== owner.harness ||
        this.sessionResets.get(owner.addr) !== owner.reset) return false;
    if (active?.address === owner.addr && (active.app || active.program?.key) !== owner.app) return false;
    if (active?.address === owner.addr && active.processId && owner.pid !== active.processId) return false;
    const sessionId = this.cache.get(owner.addr)?.sessionId;
    return !owner.sessionId || !sessionId || sessionId === owner.sessionId;
  }

  startSlashTrack(track, cx) {
    const { addr } = track.owner;
    if (!this.slashOwnerMatches(track.owner, this.resolveActiveTarget().active)) return;
    this.pendingSlashTrack.set(addr, track);
    // HC acknowledges the write, not the command's completion. Its response
    // can be silent, or the next terminal/history read can fail altogether, so
    // stop attributing output once the command can no longer be confirmed.
    cx.timer.after(15000, () => {
      if (this.pendingSlashTrack.get(addr) === track) this.pendingSlashTrack.delete(addr);
    });
  }

  observeSlashScreen(track, active, screen, picker, cx) {
    const { owner, command } = track;
    if (this.pendingSlashTrack.get(owner.addr) !== track || !this.slashOwnerMatches(owner, active)) return;
    if (picker) {
      this.pendingSlashTrack.delete(owner.addr);
      this.slashFeedback.delete(owner.addr);
    } else {
      if (owner.agentKey !== "pi" || !screen) return;
      const model = command === "/model" && piModelForCommand(screen, track.submitted);
      const level = ["/thinking", "/effort"].includes(command) && piThinkingForCommand(screen, track.submitted);
      if (!model && !level) return;
      this.pendingSlashTrack.delete(owner.addr);
      this.slashFeedback.set(owner.addr, { addr: owner.addr, owner, command, text: level ? "Thinking level: " + level : "Current model: " + model });
    }
    cx.notify();
  }

  observeSlashResult(track, active, raw, cx) {
    const { owner } = track;
    const { addr } = owner;
    if (this.pendingSlashTrack.get(addr) !== track) return;
    if (!this.slashOwnerMatches(owner, active)) {
      this.pendingSlashTrack.delete(addr);
      this.slashFeedback.delete(addr);
      return;
    }
    const entry = this.cache.get(addr);
    if (!entry) return;
    if (owner.sessionId && !entry.sessionId) return;
    if (!owner.sessionId && entry.sessionId) owner.sessionId = entry.sessionId;
    // Loading older history or recording the command's user echo increases
    // row counts too. Only a response following this command is evidence.
    const rows = entry.source === "session" ? entry.sessionMessages ?? [] : [];
    const anchor = track.anchor ? rows.findIndex(row => row.id === track.anchor) : -1;
    const appended = anchor >= 0 || track.emptyHistory ? rows.slice(anchor + 1) : [];
    const user = appended.findIndex(row => row.role === "user");
    if (user >= 0 && appended[user].text.trim() !== track.submitted.trim()) {
      this.pendingSlashTrack.delete(addr);
      return;
    }
    const answered = user >= 0 && appended[user + 1]?.role === "assistant";
    if (answered || (raw != null && (entry.termParsed?.meta?.picker || entry.termParsed?.meta?.approvalLines?.length))) {
      this.pendingSlashTrack.delete(addr);
      this.slashFeedback.delete(addr);
      cx.notify();
      return;
    }
    if (raw == null) return;
    const result = extractSlashOutputDelta(track.beforeRaw, raw, track.submitted, owner.agentKey);
    if (result) {
      if (track.command === "/reload" && /^Reloaded keybindings,/im.test(result)) {
        const meta = this.termMeta.get(addr);
        if (detectFirstClassAgent(active, meta) === "pi") this.ensureCommandsLoaded(active, meta, "pi", true, cx);
      }
      this.slashFeedback.set(addr, { addr, owner, command: track.command, text: result });
      this.pendingSlashTrack.delete(addr);
      cx.notify();
    }
  }

  dispatchSlashCommand(item, rawText, target, rendered, cx, fromControl = false, queued = null) {
    if (!target || this.sendingTo.has(target.address)) return;
    const addr = target.address;
    const prev = this.cache.get(addr);

    const terminalText = terminalCommandText(item, rawText);
    const track = item.resetsSession ? null : {
      owner: { addr, app: target.app || target.program?.key, agentKey: rendered.agentKey, pid: rendered.pid,
        sessionId: prev?.sessionId, harness: this.harnessByAddress.get(addr), reset: this.sessionResets.get(addr) },
      command: item.dispatch, submitted: terminalText, beforeRaw: null,
      anchor: prev?.sessionMessages?.at(-1)?.id,
      emptyHistory: prev?.source === "session" && prev.sessionMessages?.length === 0,
    };
    const submitted = this.composer.value();
    this.pendingSlashTrack.delete(addr);
    this.sendingTo.add(addr);
    this.sendErrors.delete(addr);
    this.slashFeedback.delete(addr);
    this.fastPollUntil = Date.now() + 12000;

    if (item.mode === "interactive" || item.mode === "passthrough") {
      this.activeInteractiveSlash.set(addr, {
        addr,
        command: item.dispatch,
        startedAt: Date.now(),
        opening: true,
      });
    }
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        let beforeReset = prev?.rawText ?? "";
        if (item.resetsSession || track) {
          const lines = item.mode === "interactive" && !item.resetsSession ? "0" : READ_LINES;
          const snapshot = await hc(["read", "--json", "--lines", lines, addr]).catch(() => null);
          if (snapshot?.code === 0) {
            beforeReset = terminalReadText(snapshot.stdout);
            if (track) track.beforeRaw = beforeReset;
          }
        }
        const startedAt = Date.now();
        const sameConversation = () => (!queued || queued.current()) &&
          (!track || this.slashOwnerMatches(track.owner, this.resolveActiveTarget().active));
        const liveControl = !queued && target.status === "working" && item.category === "builtin" && piLiveControl(rendered.agentKey, terminalText);
        const action = { kind: liveControl ? "pi-control" : "message", text: terminalText, fromControl };
        if (queued) Object.assign(action, { queued: true, recoverFromError: target.status === "error", beforeWrite: queued.beforeWrite });
        const res = await this.verifiedAction(rendered, action, cx, sameConversation);
        if (res.code !== 0) throw new Error((res.stderr || res.stdout || "Command failed").trim());
        const owned = sameConversation();
        queued?.finish(true);
        if (!owned) return;
        if (track) this.startSlashTrack(track, cx);
        if (!fromControl) this.finishDraft(addr, submitted);
        if (item.resetsSession) {
          const clearedSessions = new Set(this.sessionResets.get(addr)?.clearedSessions);
          for (const id of [prev?.sessionId, this.cache.get(addr)?.sessionId]) {
            if (id) clearedSessions.add(id);
          }
          this.sessionResets.set(addr, {
            at: startedAt,
            turn: target.turn ?? 0,
            baseline: terminalResetBaseline(beforeReset),
            clearedSessions,
          });
          this.cache.delete(addr);
          this.readingPositions.delete(addr);
          if (this.currentAddress === addr) this.followLatest(cx);
          this.turnLimits.delete(addr);
          this.sentByAddress.delete(addr);
          this.pendingSlashTrack.delete(addr);
          this.activeInteractiveSlash.delete(addr);
        }
      } catch (e) {
        queued?.finish(false, e);
        this.pendingSlashTrack.delete(addr);
        this.activeInteractiveSlash.delete(addr);
        if (!track || this.slashOwnerMatches(track.owner, this.resolveActiveTarget().active)) {
          this.sendErrors.set(addr, String(e?.message ?? e));
        }
      } finally {
        this.sendingTo.delete(addr);
        const menu = this.activeInteractiveSlash.get(addr);
        if (menu?.opening) {
          menu.opening = false;
          const next = menu.nextAction;
          delete menu.nextAction;
          if (next && this.currentAddress === addr && this.isChatShown()) {
            this.runUserAction(cx, next.request, next.action);
          }
        }
        cx.notify();
        await cx.sleep(100);
        this.refresh(cx, false);
        await cx.sleep(450);
        this.refresh(cx, false);
      }
    });
  }

  openUnderlyingTerminal(target) {
    const p = props();
    if (p?.stack) {
      if (target?.address === this.resolveActiveTarget().active?.address) run("agent-chat.terminal", {});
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

  toggleActivities(key, cx) {
    if (this.expandedActivities.has(key)) this.expandedActivities.delete(key);
    else this.expandedActivities.add(key);
    cx.notify();
  }

  toggleActivityDetail(key, cx) {
    if (this.expandedDetails.has(key)) this.expandedDetails.delete(key);
    else this.expandedDetails.add(key);
    cx.notify();
  }

  renderStatusDot(t, status, size = 8) {
    if (status === "working") {
      return div()
        .w(12)
        .flex_none()
        .text_size(11)
        .text_color(t.working)
        .frames(SPIN, 90)
        .child(SPIN[0]);
    }
    const color = t[status] ?? t.dim;
    return div().size(size).rounded_full().flex_none().bg(color);
  }

  isConversationTarget(target) {
    if (!target) return false;
    const foreground = target.foregroundName?.split(/[\\/]/u).pop().replace(/^-|\.exe$/gi, "");
    const native = target.program?.shell ||
      /^(?:sh|bash|dash|ash|zsh|fish|ksh|tcsh|csh|pwsh|powershell|cmd|nu|nushell|vi|vim|nvim)$/i.test(foreground);
    // OSC status can outlive the reporting process. Once its shell returns,
    // an unrelated process in that pane can still carry the exact same report.
    const reported = target.program?.agent || (!target.program && target.isAgent);
    if (reported && target.address && target.processId != null) {
      this.reportOwners ??= new Map();
      const stamp = JSON.stringify([target.app, target.reportedAt]);
      const previous = this.reportOwners.get(target.address);
      if (native || previous?.stamp !== stamp) {
        this.reportOwners.set(target.address, { stamp, pid: native ? null : target.processId });
      }
      if (native) return false;
      if (this.reportOwners.get(target.address).pid === target.processId) return true;
      return Boolean(detectFirstClassAgent(null, { fgName: target.foregroundName, fgArgv: target.foregroundArgv }));
    }
    if (native) return false;
    return Boolean(reported || detectFirstClassAgent(target.program ? { app: target.program.key } : target,
      { fgName: target.foregroundName, fgArgv: target.foregroundArgv }));
  }

  rawOwner(active) {
    return JSON.stringify([active.app, active.processId]);
  }

  preferredChild(active) {
    if (!this.isConversationTarget(active)) return "main";
    return this.rawChoices?.read("terminal-view", active.address) === this.rawOwner(active) ? "main" : "chat";
  }

  // The floating control stays mounted above both stack children. Observe
  // Herdr's live selection during render and change layout in an event task.
  scheduleStackSync(stack, active, cx) {
    if (checking() || this.stackSyncPending || this.preferredChild(active) === stack.active) return;
    this.stackSyncPending = true;
    cx.timer.after(0, () => {
      this.stackSyncPending = false;
      const currentStack = findNode(layout(), stack.id);
      if (!currentStack) return;
      const child = this.preferredChild(this.resolveActiveTarget().active);
      if (child !== currentStack.active) run("layout.select", { stack: stack.id, child });
    });
  }

  switchStack(command, cx) {
    const stack = findNode(layout(), props()?.stack ?? "main-stack");
    if (!stack) return;
    const { active } = this.resolveActiveTarget();
    const agent = this.isConversationTarget(active);
    if (!agent || !["toggle", "terminal", "slash"].includes(command)) return;
    if (command === "slash") {
      if (agent && stack.active === "main") {
        this.switchStack("toggle", cx);
        cx.timer.after(30, () => {
          const current = this.resolveActiveTarget().active;
          if (!commandDialogs.length && current?.address === active.address && this.rawOwner(current) === this.rawOwner(active) &&
            findNode(layout(), stack.id)?.active === "chat") run(`agent-chat.${command}`, {});
        });
      }
      return;
    }
    const child = command === "terminal" || stack.active === "chat" ? "main" : "chat";
    if (agent) this.rawChoices.write("terminal-view", active.address, child === "main" ? this.rawOwner(active) : null);
    if (child !== stack.active) run("layout.select", { stack: stack.id, child });
    cx.notify();
  }

  syncHarness(active) {
    if (!active) return false;
    const addr = active.address;
    const identity = JSON.stringify([active.app, active.program?.key, Boolean(active.isAgent), active.processId]);
    const before = this.harnessByAddress.get(addr);
    this.harnessByAddress.set(addr, identity);
    if (!before || before === identity) return false;
    if (!this.launcherOverlay) this.launching = false;
    // A CLI can exit to its shell, or another CLI can take the same pane.
    // Invalidate its outstanding reads and controls before showing that pane.
    for (const map of [this.cache, this.readRequests, this.termMeta, this.sessionResets, this.lastResolvedSessions,
      this.sentByAddress, this.turnLimits, this.activeInteractiveSlash, this.pendingSlashTrack,
      this.slashFeedback, this.sendErrors, this.seenMarkedSeq, this.readingPositions]) map.delete(addr);
    if (this.currentAddress === addr) {
      this.suspendedTimeline = null;
      this.timelineAddress = null;
      this.restorePosition = null;
      this.stickToBottom = true;
      this.pendingScrollBottom = true;
      this.rowHeights.clear();
      this.scrollSettleGen++;
    }
    this.outbox.pause();
    this.review.close();
    this.closeHistory();
    this.quoteSelection = null;
    this.findHit = null;
    this.lastSeenSeq = null;
    return true;
  }

  showLauncher(active) {
    return Boolean(this.launching);
  }

  reviewFolder(active) {
    if (!active) return null;
    const meta = this.termMeta.get(active.address);
    return (meta?.signature === terminalSignature(active) && meta.fgCwd) || active.cwd;
  }

  openReview(active, cx) {
    if (!this.isConversationTarget(active)) return;
    const available = this.draftContextOwner(active);
    if (!available()) return;
    this.closeHistory();
    this.review.open(active, this.reviewFolder(active), cx, available);
  }

  focusEditor() {
    const active = this.resolveActiveTarget().active;
    if (this.showLauncher(active)) this.launcher.focus();
    else if (!this.isConversationTarget(active)) return;
    else if (this.historyOpen) this.history.input.focus();
    else if (this.waitingForChoice(active) && !this.outbox.edit) (this.modelSearch?.input ?? this.handle).focus();
    else (this.answer?.editor ?? this.composer).focus();
  }

  syncControlFocus(active, available, cx) {
    const addr = available && window()?.active !== false ? active?.address : null;
    const surface = addr && (this.answer ? "answer" : this.waitingForChoice(active) ? "choices" : "editor");
    const previous = this.controlFocus;
    if (previous?.addr === addr && previous?.surface === surface) return;
    const next = { addr, surface, fromTerminal: false };
    this.controlFocus = next;
    if (!addr) return;
    // On a stack handover its former terminal may still own the keyboard.
    // During a conversation, transfer only the editor/root this card replaces.
    const entering = (previous?.addr !== addr || previous.fromTerminal) && props()?.stack && focused()?.terminal === addr;
    next.fromTerminal = Boolean(entering);
    if (!entering && !this.composerFocused && !this.answerFocused && !this.modelFilterFocused && !this.handle.is_focused()) return;
    cx.timer.after(0, () => {
      if (this.controlFocus !== next || this.resolveActiveTarget().active?.address !== addr ||
          !this.isChatShown() || window()?.active === false || this.historyOpen || this.launching || this.outbox.edit ||
          this.review.isOpenFor(active, this.reviewFolder(active))) return;
      if (entering && focused()?.terminal !== addr) return;
      this.focusEditor();
      if (surface === "choices") next.fromTerminal = false;
    });
  }

  openNewChat(cx) {
    this.launcher.leaveHandoff();
    this.outbox.pause();
    this.launching = true;
    this.closeHistory();
    this.review.close();
    this.launcher.focus();
    cx.notify();
  }

  offerHandoff(active, entry, cx) {
    if (!active || this.resolveActiveTarget().active?.address !== active.address ||
        this.cache.get(active.address)?.termParsed?.meta.sideChat) return;
    const text = buildHandoff({
      title: entry?.sessionTitle || targetDisplayName(active),
      provider: active.program?.name || active.app,
      messages: entry?.messages ?? [],
      firstUser: entry?.firstUser,
      hasEarlier: entry?.hasEarlier,
    });
    if (!text) return;
    this.openNewChat(cx);
    this.launcher.offerHandoff(active, text, active.program?.key || active.app, cx);
  }

  appendContext(text, cx, fromAttachment = false) {
    const { active } = this.resolveActiveTarget();
    if (!text || !this.isConversationTarget(active) || active.address !== this.currentAddress) return;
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
      const lead = before ? "\n\n".slice(before.match(/\n*$/u)[0].length) : "";
      const tail = after ? "\n\n".slice(after.match(/^\n*/u)[0].length) : "";
      this.composer.replace(lead + text + tail);
      this.review.close();
      this.closeHistory();
      this.composer.focus();
    }
    this.saveCurrentDraft();
    cx.notify();
  }

  draftContextOwner(active) {
    const addr = active.address;
    const initial = this.cache.get(addr);
    let origin = initial?.sessionId;
    const sideChat = Boolean(initial?.termParsed?.meta?.sideChat);
    const owner = terminalSignature(active);
    const reset = this.sessionResets.get(addr);
    return () => {
      const current = this.resolveActiveTarget().active;
      const entry = this.cache.get(addr);
      origin ??= entry?.sessionId;
      return this.currentAddress === addr && current?.address === addr && terminalSignature(current) === owner &&
        this.sessionResets.get(addr) === reset && !this.outbox.edit &&
        Boolean(entry?.termParsed?.meta?.sideChat) === sideChat &&
        (!origin || entry?.sessionId === origin) && this.isChatShown() && !this.showLauncher(current) &&
        !this.answer && !this.waitingForChoice(current) && current.status !== "blocked";
    };
  }

  attachFiles(active, cx, droppedPaths) {
    const addr = active.address;
    const available = this.draftContextOwner(active);
    if (!available() || checking()) return;
    const pending = this.attachingTo.get(addr);
    if (pending?.available()) {
      for (const path of droppedPaths ?? []) pending.paths.add(path);
      return;
    }
    const machine = machineOf(addr);
    const wsl = settings()?.wsl;
    const batch = { available, paths: new Set(droppedPaths) };
    this.attachingTo.set(addr, batch);
    const current = () => this.attachingTo.get(addr) === batch && available();
    cx.notify();
    cx.spawn(async cx => {
      try {
        const errors = [];
        if (!droppedPaths) {
          try {
            const paths = await pickFiles({ multiple: true,
              prompt: machine ? `Copy files to ${machine} and add references` : "Add file references" });
            for (const path of paths ?? []) batch.paths.add(path);
          } catch (error) {
            errors.push(String(error?.message ?? error));
          }
        }
        for (const path of batch.paths) {
          if (!current()) break;
          try {
            let dest = await localAttachmentPath(path, wsl, exec);
            if (!current()) break;
            if (machine) {
              const res = await hc(["put", "--json", "--", addr, dest]);
              if (res.code !== 0) throw new Error((res.stderr || res.stdout || "Could not copy the file").trim());
              dest = checkedAttachmentPath(JSON.parse(res.stdout)?.path);
            }
            if (!current()) break;
            this.appendContext("Attached file: " + dest, cx, true);
          } catch (error) {
            const name = typeof path === "string" ? path.split(/[\\/]/u).pop()?.replace(/[\x00-\x1f\x7f-\x9f]/gu, "") : "";
            errors.push((name ? name + ": " : "") + String(error?.message ?? error));
          }
        }
        if (errors.length && current()) this.sendErrors.set(addr, errors.join("\n"));
      } finally {
        if (this.attachingTo.get(addr) === batch) this.attachingTo.delete(addr);
        cx.notify();
      }
    });
  }

  closeHistory() {
    this.pendingHistoryJump = null;
    this.history?.close?.();
    this.historyOpen = false;
    this.historyArchive = null;
    this.historySearchScope = null;
    this.pendingHistorySearch = null;
    this.nextArchiveRead = null;
    this.findHit = null;
  }

  openHistoryChats(addr) {
    if (this.cache.size < 2 || props()?.terminal) return [];
    return visitedProjectChats(addr, this.cache, panes(), terminals(), spaces());
  }

  projectHistoryJump(row, cx) {
    const source = this.currentAddress;
    if (!this.historyOpen || !this.history.project) return;
    const target = this.openHistoryChats(source).find(chat => chat.key === row.chatKey);
    if (!target) {
      this.history.projectError = "That chat changed or is no longer available.";
      cx.notify();
      return;
    }
    const current = this.cache.get(target.address);
    const query = this.history.input.value();
    const generation = this.history.generation;
    const jump = { target, row, query, generation };
    this.pendingHistoryJump = jump;
    const active = this.buildTargetRecord(target.address);
    const stillSelected = () => this.pendingHistoryJump === jump && this.currentAddress === source &&
      this.resolveActiveTarget().active?.address === source && this.historyOpen && this.history.project &&
      this.history.generation === generation && this.history.input.value() === query;
    cx.spawn(async cx => {
      try {
        const [core, read] = await Promise.all([hc(["get", target.address, "--json"]), hc(["read", "--json", "--lines", READ_LINES, target.address])]);
        if (!stillSelected()) return;
        if (core.code !== 0 || read.code !== 0) throw new Error();
        const native = JSON.parse(core.stdout), owner = native.foreground || native;
        const lookup = current.sessionLookup;
        const screenText = terminalReadText(read.stdout);
        const meta = parseTerminalOutput(screenText, { agentKey: lookup.agent, status: native.status?.state, statusKind: native.status?.kind }).meta;
        if (owner.pid !== current.processId || (lookup.createdMs != null && native.created_ms !== lookup.createdMs) ||
            (owner.cwd || native.cwd) !== lookup.cwd || meta.sideChat || meta.approvalKind === "auth" || !this.isConversationTarget(active) ||
            (lookup.termMeta?.fgName && foregroundProgram(owner.name, owner.argv) !== foregroundProgram(lookup.termMeta.fgName, lookup.termMeta.fgArgv))) throw new Error();
        const result = await fetchAgentSession(active, { ...lookup, prevRev: current.sessionRev, verifyProject: true, screenText,
          conversationHint: meta.conversationHint, fingerprint: meta.fingerprint, lastResolvedSession: current.sessionId });
        if (!stillSelected()) return;
        const message = (result?.unchanged ? current.sessionMessages : result?.messages)?.find(m => m.id === row.messageId);
        if (!result?.ok || result.sessionId !== target.sessionId || result.worktreeRoot !== current.worktreeRoot || !message || !historyHitStillMatches(message, row) ||
            !this.openHistoryChats(source).some(chat => chat.key === target.key)) throw new Error();
        if (source === target.address) {
          this.finishProjectHistoryJump(result.sessionId, cx);
          return;
        }
        jump.focusRequested = true;
        run("pane.focus", { pane: target.paneId });
        cx.timer.after(2500, cx => {
          if (stillSelected()) {
            this.pendingHistoryJump = null;
            this.history.projectError = "The selected pane could not be focused.";
            cx.notify();
          }
        });
      } catch {
        if (stillSelected()) {
          this.pendingHistoryJump = null;
          this.history.projectError = "That chat changed or is no longer available.";
          cx.notify();
        }
      } finally {
        if (!jump.focusRequested && this.pendingHistoryJump === jump) this.pendingHistoryJump = null;
      }
    });
  }

  finishProjectHistoryJump(sessionId, cx) {
    const jump = this.pendingHistoryJump;
    this.pendingHistoryJump = null;
    if (!jump || this.currentAddress !== jump.target.address) return;
    const addr = this.currentAddress;
    const entry = this.cache.get(addr);
    const owner = this.openHistoryChats(addr).find(chat => chat.key === jump.target.key);
    const message = owner?.messages.find(m => m.id === jump.row.messageId);
    this.historyOpen = true;
    this.history.open(JSON.stringify([addr, this.harnessByAddress.get(addr), entry?.sessionId]));
    this.history.input.set_value(jump.query);
    if (sessionId !== jump.target.sessionId || !message || !historyHitStillMatches(message, jump.row)) {
      this.history.projectError = "That match is no longer in the selected chat.";
      cx.notify();
      return;
    }
    this.history.openedHit = jump.row;
    const current = () => this.currentAddress === addr && this.cache.get(addr)?.sessionId === sessionId &&
      this.cache.get(addr)?.processId === entry.processId ? this.cache.get(addr) : null;
    this.jumpToMessage(addr, message.id, jump.row, cx, current, true);
  }

  toggleHistory(cx) {
    const { active } = this.resolveActiveTarget();
    if (!this.isConversationTarget(active) || this.cache.get(active.address)?.termParsed?.meta.sideChat) return;
    this.launching = false;
    this.review.close();
    this.historyOpen = !this.historyOpen;
    if (this.historyOpen) {
      const addr = this.currentAddress;
      this.history.open(JSON.stringify([addr, this.harnessByAddress.get(addr), this.cache.get(addr)?.sessionId]));
    } else {
      this.closeHistory();
      this.focusEditor();
    }
    cx.notify();
  }

  jumpToMessage(addr, messageId, hit, cx, currentEntry, keepOpen = false) {
    const entry = currentEntry();
    if (!entry || !this.historyOpen) return;
    const live = entry.messages.find(m => m.id === messageId);
    const archive = this.archiveFor(addr, entry);
    const message = live || archive?.messages.find(m => m.id === messageId);
    if (!message || !historyHitStillMatches(message, hit)) return;
    if (archive) archive.preview = live ? null : message;
    this.historyOpen = keepOpen;
    this.restorePosition = null;
    this.stickToBottom = false;
    this.pendingScrollBottom = false;
    this.scrollLockUntil = Date.now() + 650;
    const rowKey = messageViewKey(addr, entry.sessionId, messageId);
    const blockKey = rowKey + "-b" + hit?.blockIndex;
    const block = message.blocks?.[hit?.blockIndex];
    this.findHit = hit?.range ? {
      key: historyHitKey(rowKey, hit), rowKey, range: hit.range,
      hit, literal: literalMatch(hit),
    } : null;
    if (hit?.activityIndex != null) {
      const detailKey = blockKey + ":i" + hit.activityIndex;
      this.expandedActivities.add(blockKey);
      this.expandedDetails.add(detailKey);
      if (hit.field === "steps") this.openPlan(detailKey + "-steps", block?.items?.[hit.activityIndex]?.steps);
    } else if (block?.kind === "plan") {
      this.openPlan(blockKey, block.steps);
    } else if (block?.kind === "proposal") {
      this.expandedDetails.add(blockKey);
    }
    const generation = ++this.scrollSettleGen;
    if (live) cx.timer.after(60, (cx) => {
      if (generation !== this.scrollSettleGen) return;
      const latest = currentEntry();
      const index = latest?.messages.findIndex(m => m.id === messageId) ?? -1;
      if (index < 0) return;
      this.scroll.scroll_to_item(index + (latest.hasEarlier ? 1 : 0));
      cx.notify();
    });
    if (keepOpen) this.history.input.focus();
    else (this.answer?.editor ?? this.composer).focus();
    cx.notify();
  }

  archiveFor(addr, entry) {
    const archive = this.historyArchive;
    return archive && entry && archive.addr === addr && archive.pid === entry.processId && archive.session === entry.sessionId &&
      archive.revision === entry.historyRev && archive.query === this.history.input.value().trim() ? archive : null;
  }

  searchEarlier(active, currentEntry, cx) {
    const entry = currentEntry();
    const query = this.history.input.value().trim();
    if (!this.historyOpen || this.history.project || !this.isChatShown() || !entry?.sessionLookup || !entry.hasEarlier || !query || query.length > 256) return;
    const addr = active.address;
    const archive = this.archiveFor(addr, entry) ?? {
      addr, query, pid: entry.processId, session: entry.sessionId, revision: entry.historyRev, messages: [], context: {}, more: true,
    };
    if (archive.busy || !archive.more) return;
    if (this.archiveRead) {
      const scope = this.historySearchScope;
      this.pendingHistorySearch = scope;
      this.nextArchiveRead = cx => {
        if (scope && this.historySearchScope === scope) {
          this.pendingHistorySearch = null;
          this.searchEarlier(active, currentEntry, cx);
        }
      };
      return;
    }
    const before = archive.messages[0]?.id ?? entry.sessionMessages[0]?.id;
    if (!before) return;
    this.archiveRead = archive;
    archive.busy = true;
    archive.error = null;
    this.historyArchive = archive;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const result = await fetchAgentSession(active, { ...entry.sessionLookup, prevRev: null, searchHistory: { query, before } });
        if (!this.historyOpen || this.historyArchive !== archive || this.archiveFor(addr, currentEntry()) !== archive) return;
        if (!result.ok || result.sessionId !== archive.session || result.searchChanged ||
            (result.historyRev ?? result.rev) !== archive.revision || !Array.isArray(result.messages)) {
          archive.error = "Earlier history could not be read.";
        } else {
          archive.messages = [...result.messages, ...archive.messages];
          Object.assign(archive.context, result.matchContext);
          archive.more = Boolean(result.hasEarlierMatches && result.messages.length);
        }
      } catch {
        archive.error = "Earlier history could not be read.";
      } finally {
        archive.busy = false;
        this.archiveRead = null;
        const next = this.nextArchiveRead;
        this.nextArchiveRead = null;
        next?.(cx);
        cx.notify();
      }
    });
  }

  renderArchivedMatch(t, active, archive) {
    const msg = archive.preview;
    const adjacent = archive.context[msg.id];
    const exchange = adjacent ? (msg.role === "user" ? [msg, adjacent] : [adjacent, msg]) : [msg];
    return v_flex().flex_1().min_h(0).w_full()
      .child(h_flex().items_center().justify_center().gap(8).py(5)
        .child(div().text_size(12).text_color(t.muted).child("Earlier in this conversation"))
        .child(chatButton(t, "history-return-live", "Back to live chat", false, (_e, cx) => this.toggleHistory(cx))))
      .child(v_flex().id("archive-preview-" + msg.id).flex_1().min_h(0).w_full().py(10).gap(18).overflow_y_scrollbar()
        .children(exchange.map(row => row.role === "user" ? this.renderUserBubble(t, active.address, row) : this.renderAssistantTurn(t, active, row))));
  }

  renderTurnIndex(t, active, entry, cx) {
    const addr = active.address;
    const harness = this.harnessByAddress.get(addr);
    const reset = this.sessionResets.get(addr);
    const messages = entry?.messages;
    const currentEntry = () => {
      const latest = this.cache.get(addr);
      if (!entry || !latest || this.currentAddress !== addr || this.harnessByAddress.get(addr) !== harness ||
          this.sessionResets.get(addr) !== reset || latest.sessionId !== entry.sessionId) return null;
      // PTY-only IDs are positions in a bounded screen snapshot and can be reused.
      return entry.sessionId || latest.messages === messages ? latest : null;
    };
    const query = this.history.input?.value().trim();
    const archive = this.history.project ? null : this.archiveFor(addr, entry);
    // A single deferred lookup handles typing, IME updates and a transcript
    // which finishes loading after find opens. Keep navigation responsive.
    const scope = !this.history.project && query && query.length <= 256 && entry?.hasEarlier && entry.sessionLookup ?
      JSON.stringify([addr, harness, entry.sessionId, entry.sessionMessages[0]?.id, query]) : null;
    if (this.historySearchScope !== scope) {
      this.historySearchScope = scope;
      this.pendingHistorySearch = scope;
      if (scope && !archive && cx) cx.timer.after(450, cx => {
        if (this.historyOpen && this.historySearchScope === scope) {
          this.pendingHistorySearch = null;
          this.searchEarlier(active, currentEntry, cx);
          cx.notify();
        }
      });
    }
    return this.history.render(t, {
      address: active.address, entry, archive, searchingSoon: Boolean(scope && this.pendingHistorySearch === scope && !archive), loading: this.loadingOlder === active.address,
      openChats: this.openHistoryChats(addr),
      onProjectJump: (row, cx) => this.projectHistoryJump(row, cx),
      onClose: cx => { if (this.historyOpen && this.currentAddress === addr) this.toggleHistory(cx); },
      onQueryChange: () => { this.historyArchive = null; this.findHit = null; this.scrollSettleGen++; },
      onSearchEarlier: cx => this.searchEarlier(active, currentEntry, cx),
      onJump: (id, cx, hit, keepOpen) => this.jumpToMessage(addr, id, hit, cx, currentEntry, keepOpen),
      onLoadEarlier: cx => { if (this.historyOpen && currentEntry()) this.loadEarlier(addr, cx); },
    }, cx);
  }

  loadEarlier(addr, cx) {
    if (addr !== this.currentAddress || this.loadingOlder === addr) return;
    this.rememberReadingPosition(true);
    this.restorePosition = this.readingPositions.get(addr) ?? null;
    this.stickToBottom = false;
    this.pendingScrollBottom = false;
    this.scrollSettleGen++;
    this.loadingOlder = addr;
    this.turnLimits.set(addr, (this.turnLimits.get(addr) ?? 40) + 40);
    this.refresh(cx, true);
    cx.notify();
  }

  renderModelLabel(t, entry, compact) {
    if (!entry?.model) return div();
    const description = [entry.modelProvider, entry.model].filter(Boolean).join(" · ");
    return h_flex().id("chat-model").accessibility_label(description).tooltip(description)
      .h(24).px(8).min_w(0).max_w(compact ? 104 : 180).flex_none().items_center()
      .rounded(6).bg(t.surface).border_1().border_color(t.border)
      .child(div().truncate().text_size(11).text_color(t.muted).child(entry.model));
  }

  renderProgress(t, active, entry) {
    const groups = conversationProgress(active, entry, this.liveData().terminals);
    if (!groups.length) return null;
    const scope = JSON.stringify([active.address, active.processId, entry?.sessionId]);
    return v_flex().w_full().flex_none().children(groups.map(group => {
      const key = scope + group.id;
      const open = this.progressOpen === key;
      return v_flex().w_full().child(actionButton(t, "chat-progress-" + group.id, group.title + ", " + group.summary)
        .w_full().h(28).gap(8).items_center().cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => { this.progressOpen = open ? null : key; cx.notify(); })
        .child(icon(open ? "chevron-down" : "chevron-right", 12, t.muted))
        .child(div().flex_none().text_size(12).font_semibold().child(group.title))
        .child(div().truncate().text_size(12).text_color(t.muted).child(group.summary))
        .when(Boolean(group.detail), el => el.child(div().flex_1().min_w(0).truncate().text_size(12)
          .text_color(t.dim).tooltip(group.detail).child(group.detail))))
        .when(open, el => el.child(v_flex().id("chat-progress-list-" + group.id).w_full().max_h(152).overflow_y_scrollbar()
          .children(group.rows.map(row => h_flex().w_full().min_w(0).items_start().gap(8).pl(18 + Math.min(row.depth || 0, 4) * 10).pr(6).py(3)
            .when(Boolean(row.status), line => line.child(div().flex_none().text_size(11)
              .text_color(["Failed", "Blocked", "Paused"].includes(row.status) ? t.blocked : t.muted).child(row.status)))
            .child(v_flex().flex_1().min_w(0).child(div().text_size(12).child(row.name))
              .when(Boolean(row.detail && row.detail !== row.name), col => col.child(div().truncate().text_size(11).text_color(t.dim)
                .tooltip(row.detail).child(row.detail))))))));
    }));
  }

  renderHeader(t, active, entry, tabPanes, activeTabId) {
    const landing = this.showLauncher(active);
    const review = active && this.review.isOpenFor(active, this.reviewFolder(active));
    const liveTitle = targetDisplayName(active);
    const title = landing ? "Agent Chat" : active.pane_name || (active.tab_named && active.tab_name) ||
      (liveTitle !== active.space_name && liveTitle !== active.program?.name ? liveTitle : entry?.sessionTitle || liveTitle);
    const button = (id, glyph, label, action, selected = false, drawLabel = false) =>
      Button.new(id).tab_stop(true).focus(s => s.bg(t.selected)).accessibility_label(label).tooltip(label)
        .h(28).px(7).gap(5).items_center().justify_center().rounded(6).flex_none()
        .when(selected, el => el.bg(t.raised)).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => action(cx)).child(icon(glyph, 14, selected ? t.accent : t.muted))
        .when(drawLabel, el => el.child(div().text_size(12).font_medium().text_color(selected ? t.foreground : t.muted).child(drawLabel === true ? label : drawLabel)));
    const compact = (this.bodyWidth ?? 800) < 550;
    const scope = [active?.space_name, active?.branch, machineOf(active?.address)].filter(Boolean).join("  /  ");
    return v_flex().w_full().flex_none().bg(t.background)
      .child(h_flex().h(props()?.stack ? 64 : 52).w_full().pl(compact ? 12 : 16).pr(props()?.stack ? 130 : (compact ? 10 : 14))
        .gap(8).items_center()
        .child(h_flex().size(30).flex_none().items_center().justify_center().rounded(8).bg(t.surface)
          .child(landing ? icon("spark", 17, t.accent) : programIcon(active.program, 17, t.foreground)))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(div().truncate().text_size(14).font_semibold().text_color(t.foreground).tooltip(title).child(title))
          .when(Boolean(scope), el => el.child(div().truncate().text_size(11).text_color(t.dim).tooltip(scope).child(scope))))
        .child(h_flex().flex_none().gap(6).items_center()
          .when(!landing && !review && Boolean(entry?.model), el => el.child(this.renderModelLabel(t, entry, compact)))
          .when(!landing && Boolean(active.status) && !compact, el => el.child(
            h_flex().gap(5).h(24).px(6).flex_none().items_center().child(this.renderStatusDot(t, active.status, 6))
              .child(div().text_size(11.5).text_color(t.muted).child(STATUS_LABEL[active.status] ?? active.status))))
          .when(!landing && !review, el => el.child(button("chat-refresh", "refresh", "Refresh conversation", cx => this.refresh(cx, true))))
          .when(Boolean(active && !props()?.stack), el => el.child(button("chat-open-terminal", "terminal", "Open terminal", () => this.openUnderlyingTerminal(active))))
          .when(Boolean(props()?.overlay), el => el.child(button("chat-close", "close", "Close", () => closeOverlay(props().overlay))))))
      .when(tabPanes.length > 1, el => el.child(h_flex().id("chat-splits").px(12).h(30).gap(4).items_center().overflow_x_scroll()
        .children(tabPanes.map((pane, i) => button("chat-split-" + i, "terminal", pane.label,
          () => this.selectSplitPane(activeTabId, pane.address), pane.address === active?.address, true)))))
      .child(div().h(1).w_full().bg(t.border));
  }

  renderCopy(t, addr, msg, content) {
    const key = `copy-${addr}-${msg.id}`;
    const copied = this.copied?.key === key;
    const label = copied ? "Copied" : "Copy message as Markdown";
    return actionButton(t, key, label).size(24).flex_none().items_center().justify_center()
      .rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip(label)
      .on_click((_e, cx) => {
        cx.write_to_clipboard(content);
        const feedback = { key };
        this.copied = feedback;
        cx.notify();
        cx.timer.after(1600, (cx) => {
          if (this.copied !== feedback) return;
          this.copied = null;
          cx.notify();
        });
      }).child(icon(copied ? "check" : "copy", 13, copied ? t.accent : t.muted));
  }

  renderUserBubble(t, addr, msg) {
    const key = messageViewKey(addr, this.cache.get(addr)?.sessionId, msg.id);
    const content = cachedUserMarkdown(msg, this.findHit?.key === key ? this.findHit.range : null);
    const files = Array.isArray(msg.attachments) ? msg.attachments : [];
    const count = Array.isArray(msg.attachments) ? files.length : msg.attachments || 0;
    return h_flex()
      .id(`row-${addr}-${msg.id}`)
      .w_full()
      .justify_center()
      .px(24)
      .on_size_change((sz, cx) =>
          this.handleRowSizeChange(msg.id, sz, cx)
      )
      .child(
        h_flex()
          .w_full()
          .max_w(760)
          .justify_end().items_center().gap(6)
          .when(Boolean(msg.text), (el) => el.child(this.renderCopy(t, addr, msg, msg.text)))
          .child(
            v_flex()
              .max_w("80%")
              .px(16)
              .py(11)
              .gap(6)
              .rounded(18)
              .bg(t.raised)
              .border_1()
              .border_color(t.border)
              .text_size(14)
              .line_height("21px")
              .text_color(t.foreground)
              .when(this.findHit?.rowKey === key && this.findHit.literal && historyHitStillMatches(msg, this.findHit.hit),
                el => el.child(this.renderMatchExcerpt(t)))
              .when(count > 0, el => el.child(h_flex().gap(4).text_size(11).text_color(t.dim)
                .child("📎").child(this.matchLiteral(t, key + ":files", count + (count === 1 ? " attachment" : " attachments")))))
              .children(files.map((file, i) => div().text_size(11).text_color(t.dim).child(
                this.matchLiteral(t, key + ":files:" + i, typeof file === "string" ? file : file?.name || file?.path || "Attachment"))))
              .child(
                this.renderSelectableMarkdown(t, addr, key, content.text, content)
              )
          )
      );
  }

  openPlan(key, steps) {
    if (!steps?.length) return;
    if (planStartsOpen(steps)) this.expandedDetails.delete(key);
    else this.expandedDetails.add(key);
  }

  renderPlanSteps(t, key, steps, nested = false) {
    const completed = steps.filter((s) => s.status === "completed").length;
    const current = steps.find((s) => s.status === "in_progress");
    const expanded = this.expandedDetails.has(key) !== planStartsOpen(steps);
    const marks = { completed: "✓", in_progress: "◉", pending: "○", cancelled: "–", unknown: "·" };
    return v_flex().w_full().rounded(10).bg(t.surface).border_1().border_color(t.border)
      .child((steps.length ? actionButton(t, `steps-${key}`, `${expanded ? "Collapse" : "Expand"} plan · ${completed} of ${steps.length} complete`) : h_flex()).px(12).py(8).items_center().gap(7)
        .when(steps.length > 0, (row) => row
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.toggleActivityDetail(key, cx)))
        .child(icon("turns", 14, t.accent))
        .child(div().flex_1().text_size(12).font_semibold().text_color(t.foreground)
          .child(steps.length ? "Plan" : "Plan cleared"))
        .when(steps.length > 0, (row) => row
          .child(div().text_size(11).text_color(t.muted).child(`${completed} of ${steps.length} complete`))
          .child(icon(expanded ? "chevron-down" : "chevron-right", 11, t.muted))))
      .when(steps.length > 0, box => box.child(div().h(3).mx(12).mb(7).rounded_full().bg(t.input)
        .when(completed > 0, track => track.child(div().h_full().rounded_full().bg(t.done)
          .w(`${Math.round(100 * completed / steps.length)}%`)))))
      .when(!expanded && Boolean(current), (box) => box.child(
        div().px(12).pb(9).text_size(12).text_color(t.accent).child(current.label)))
      .when(expanded, (box) => box.child(v_flex().px(12).pb(10).gap(4).children(steps.map((s, i) => {
        const color = s.status === "completed" ? t.done : s.status === "in_progress" ? t.accent : t.dim;
        return h_flex().gap(8).items_start()
          .child(div().w(13).flex_none().text_size(12).text_color(color).child(marks[s.status] || "·"))
          .child(div().flex_1().min_w(0).text_size(13)
            .text_color(s.status === "completed" ? t.muted : t.foreground)
            .child(this.matchLiteral(t, key + ":step" + i, s.label, nested ? s.label :
              [s.label, s.status?.replace(/_/g, " ")].filter(Boolean).join(" · "))));
      }))));
  }

  renderMatchExcerpt(t) {
    const cue = this.findHit.literal;
    return v_flex().w_full().min_w(0).gap(2).px(8).py(5).border_l(2).border_color(t.accent)
      .child(div().text_size(10).text_color(t.muted).child(cue.location))
      .child(h_flex().items_start().flex_wrap().text_size(12).text_color(t.foreground)
        .when(Boolean(cue.before), row => row.child(div().child(cue.before)))
        .child(div().bg(t.selected).font_semibold().child(cue.match))
        .when(Boolean(cue.after), row => row.child(div().child(cue.after))));
  }

  matchLiteral(t, key, text, source = text) {
    const hit = this.findHit;
    if (key !== hit?.key || !hit.literal || source !== hit.hit.source) return text;
    const { first, last } = hit.literal;
    // The displayed status chip or plan label may be shorter than its
    // searchable form. The excerpt keeps the native status visible.
    if (text !== source || (!first && last === text.length)) return div().bg(t.selected).child(text);
    return v_flex().w_full().min_w(0)
      .when(first > 0, box => box.child(div().child(text.slice(0, first - 1))))
      .child(div().bg(t.selected).child(text.slice(first, last)))
      .when(last < text.length, box => box.child(div().child(text.slice(last + 1))));
  }

  markdownView(t, key, markdown, range = this.findHit?.key === key ? this.findHit.range : null) {
    const view = TextView.markdown(key, markdown).selectable(true).raw_html(false);
    if (range && range.end <= markdown.length) {
      view.highlight_range(range.start, range.end, t.selected);
    }
    return view;
  }

  renderSelectableMarkdown(t, addr, key, markdown, userContent) {
    const session = this.cache.get(addr)?.sessionId;
    const selection = this.quoteSelection?.key === key && this.quoteSelection.markdown === markdown
      ? this.quoteSelection : null;
    const quote = (_e, cx) => {
      cx.stop_propagation();
      if (!selection || this.quoteSelection !== selection || !selection.available()) return;
      this.quoteSelection = null;
      this.appendContext(selection.text.split("\n").map((line) => "> " + line).join("\n"), cx);
      cx.notify();
    };
    const view = this.markdownView(t, key, markdown, userContent?.range)
      .on_selection_change((sel, cx) => {
        if (this.currentAddress !== addr || this.cache.get(addr)?.sessionId !== session) return;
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
          const active = this.resolveActiveTarget().active;
          if (active?.address !== addr) return;
          const available = this.draftContextOwner(active);
          if (!available()) return;
          const source = sel.range
            ? userContent?.selectedText?.(sel.range) ?? markdown.slice(sel.range.start, sel.range.end)
            : sel.text;
          const quoted = source.length > 8000 ? source.slice(0, 7999).replace(/[\uD800-\uDBFF]$/, "") + "…" : source;
          this.quoteSelection = quoted ? { key, markdown, text: quoted, available } : null;
        }
        cx.notify();
      });
    return v_flex().w_full().gap(4).child(view)
      .when(Boolean(selection), (box) => box.child(h_flex().child(
          actionButton(t, `quote-${key}`, "Quote in reply")
            .px(8).py(3).rounded(5).bg(t.raised)
          .text_color(t.accent).text_size(11).font_medium().cursor_pointer()
          .hover((s) => s.bg(t.hover))
            .on_mouse_down("left", quote).on_click(quote).child("Quote in reply"))));
  }

  renderProposal(t, addr, key, plan) {
    const long = plan.length > 900 || plan.split("\n").length > 20;
    const open = !long || this.expandedDetails.has(key);
    const title = /^#\s+(.+)$/m.exec(plan)?.[1];
    return v_flex().w_full().p(12).gap(8).rounded(10).bg(t.surface).border_1().border_color(t.border)
      .child(h_flex().items_center().gap(8)
        .child((long ? actionButton(t, `proposal-${key}`, `${open ? "Collapse" : "Expand"} proposed plan`) : h_flex()).items_center().gap(7).min_w(0).flex_1()
          .when(long, (row) => row.cursor_pointer().on_click((_e, cx) => this.toggleActivityDetail(key, cx)))
          .child(icon("turns", 14, t.accent))
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child("Proposed plan"))
          .when(long, (row) => row.child(icon(open ? "chevron-down" : "chevron-right", 12, t.muted))))
        .child(this.renderCopy(t, addr, { id: key }, plan)))
      .child(open ? this.renderSelectableMarkdown(t, addr, key, plan)
        : div().text_size(13).text_color(t.muted).child(title || plan.split("\n")[0].slice(0, 160)));
  }

  savedOutputOwner(target) {
    const active = this.resolveActiveTarget().active;
    const entry = this.cache.get(target.addr);
    if (this.currentAddress !== target.addr || active?.address !== target.addr || !entry?.sessionLookup ||
        entry.sessionId !== target.sessionId || entry.processId !== target.pid || entry.sessionLookup.agent !== target.agent ||
        (active.processId != null && active.processId !== target.pid)) return null;
    let msg = entry.messages.find(row => row.id === target.messageId);
    if (!msg && this.historyOpen) {
      const archive = this.archiveFor(target.addr, entry);
      const preview = archive?.preview;
      msg = preview?.id === target.messageId ? preview : archive?.context?.[preview?.id];
    }
    const result = msg?.id === target.messageId && msg.blocks?.[target.block]?.items?.[target.item]?.result;
    return result?.ref === target.ref ? { active, entry } : null;
  }

  readSavedOutput(target, offset, cx) {
    const owner = this.savedOutputOwner(target);
    if (!owner) return;
    const previous = this.outputReader?.key === target.key ? this.outputReader : null;
    if (previous?.pending && previous.offset === offset) return;
    const request = { key: target.key, offset, pending: true, page: previous?.page, jump: previous?.jump, findHit: this.findHit };
    this.outputReader = request;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const { sessionId, messageId, block, item, ref } = target;
        const result = await fetchAgentSession(owner.active, { ...owner.entry.sessionLookup, prevRev: null,
          outputPage: { sessionId, messageId, block, item, ref, offset } });
        if (this.outputReader !== request) return;
        if (!this.savedOutputOwner(target)) { this.outputReader = null; return; }
        const page = result.outputPage;
        if (!result.ok || result.sessionId !== sessionId || page?.ref !== ref || page.offset !== offset ||
            !Number.isInteger(page.size) || page.size <= 0 || page.size > 4096 || page.length !== target.length ||
            typeof page.text !== "string" || page.text.length > page.size * 2) {
          throw new Error("This saved output could not be read.");
        }
        request.page = page;
        if (page.length > page.size * 3 && !request.jump) {
          const input = InputState.new({ placeholder: "Page #" });
          request.jump = input;
          input.on("submit", (_e, cx) => {
            const current = this.outputReader;
            if (current?.key !== target.key || !this.savedOutputOwner(target)) return;
            const number = Number(input.value().trim());
            const count = Math.ceil(page.length / page.size);
            if (!Number.isSafeInteger(number) || number < 1 || number > count) {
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

  renderSavedOutput(t, addr, messageId, block, item, result, detailKey) {
    const entry = this.cache.get(addr);
    const agent = entry?.sessionLookup?.agent;
    const key = JSON.stringify([addr, agent, entry?.processId, entry?.sessionId, messageId, block, item, result.ref]);
    const target = { addr, agent, pid: entry?.processId, sessionId: entry?.sessionId, messageId, block, item,
      ref: result.ref, length: result.length, key };
    const available = Boolean(entry?.sessionLookup && target.sessionId && result.ref);
    const current = this.outputReader;
    const newSearchHit = this.findHit?.key === detailKey + ":result" && this.findHit !== current?.findHit;
    const reader = available && current?.key === key && !newSearchHit ? current : null;
    const page = reader?.page;
    const control = (suffix, label, disabled, action) => actionButton(t, `${detailKey}-output-${suffix}`, label)
      .disabled(disabled).px(6).py(3).rounded(4).text_size(11).text_color(disabled ? t.dim : t.accent)
      .when(!disabled, el => el.cursor_pointer().on_click((_e, cx) => action(cx))).child(label);
    return v_flex().ml(13).p(8).gap(4).rounded(7).bg(t.background).border_1().border_color(t.border)
      .child(h_flex().items_center().gap(6).flex_wrap()
        .child(div().text_size(11).font_medium().text_color(t.muted).child("Output"))
        .when(available, el => el.child(control("toggle", reader ? "Show preview" : "Read full output", false, cx => {
          if (reader && this.outputReader === reader) { this.outputReader = null; cx.notify(); }
          else this.readSavedOutput(target, 0, cx);
        })))
        .when(Boolean(page), el => el
          .child(control("prev", "Previous page", page.offset === 0, cx => this.readSavedOutput(target, page.offset - page.size, cx)))
          .child(div().text_size(11).text_color(t.muted).child(`Page ${1 + page.offset / page.size} of ${Math.ceil(page.length / page.size)}`))
          .child(control("next", "Next page", page.offset + page.size >= page.length, cx => this.readSavedOutput(target, page.offset + page.size, cx)))
          .child(control("copy", reader.copied ? "Copied" : "Copy page", false, cx => {
            if (this.outputReader?.page !== page || !this.savedOutputOwner(target)) return;
            cx.write_to_clipboard(page.text);
            reader.copied = true;
            cx.notify();
          })))
        .when(Boolean(reader?.jump), el => el.child(Input.new(reader.jump).w(65).h(23).text_size(11)
          .accessibility_label("Go to output page").tooltip("Enter a page number and press Enter"))))
      .when(Boolean(reader?.jumpError), el => el.child(div().text_size(11).text_color(t.blocked).child(reader.jumpError)))
      .when(Boolean(reader?.pending), el => el.child(div().text_size(11).text_color(t.muted).child("Reading saved output…")))
      .when(Boolean(reader?.error), el => el.child(h_flex().items_center().gap(5)
        .child(div().text_size(11).text_color(t.blocked).child(reader.error))
        .child(control("retry", "Retry", false, cx => this.readSavedOutput(target, reader.offset, cx)))))
      .child(div().font_family("monospace").text_size(11.5).line_height("17px").text_color(t.foreground)
        .child(page ? page.text : this.matchLiteral(t, detailKey + ":result", result.text)));
  }

  renderActivityGroup(t, addr, msgId, blockIdx, items, key) {
    const open = this.expandedActivities.has(key);
    const summary = summarizeActivities(items);

    return v_flex()
      .w_full()
      .rounded(10)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .overflow_hidden()
      .child(
        actionButton(t, `act-toggle-${addr}-${msgId}-b${blockIdx}`, `${open ? "Collapse" : "Expand"} · ${summary}`)
          .w_full()
          .px(11)
          .py(7)
          .gap(7)
          .items_center()
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.toggleActivities(key, cx))
          .child(icon(open ? "chevron-down" : "chevron-right", 13, t.dim))
          .child(
            div()
              .text_size(12)
              .font_medium()
              .text_color(items.some((item) => item.result?.status === "failed") ? t.ansi1 : t.muted)
              .child(summary)
          )
      )
      .when(open, (el) =>
        el.child(
          v_flex()
            .w_full()
            .px(12)
            .pb(10)
            .pt(6)
            .gap(6)
            .border_t(1)
            .border_color(t.border)
            .children(
              items.map((act, idx) => {
                const detailKey = `${key}:i${idx}`;
                const hasDetail = Boolean(act.detail || act.patch || act.result?.text || act.steps);
                const detailOpen = this.expandedDetails.has(detailKey);
                const dotColor =
                  act.kind === "notice"
                    ? t.blocked
                    : act.kind === "thinking"
                    ? t.accent
                    : t.dim;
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
                          .rounded(5)
                          .px(4)
                          .py(2)
                          .hover((s) => s.bg(t.hover))
                          .on_click((_e, cx) =>
                            this.toggleActivityDetail(detailKey, cx)
                          )
                      )
                      .child(div().size(6).rounded_full().flex_none().bg(dotColor))
                      .child(
                        div()
                          .flex_1()
                          .min_w(0)
                          .truncate()
                          .text_size(12)
                          .text_color(act.kind === "notice" ? t.blocked : t.muted)
                          .child(this.matchLiteral(t, detailKey + ":title", act.title))
                      )
                      .when(Boolean(act.patch), (row) => row
                        .child(div().text_size(11).text_color(t.ansi2).child(`+${act.patch.added}`))
                        .child(div().text_size(11).text_color(t.ansi1).child(`−${act.patch.removed}`))
                      )
                      .when(Boolean(act.result), (row) => row.child(
                        div().text_size(11).text_color(act.result.status === "failed" ? t.ansi1 : t.dim)
                          .child(this.matchLiteral(t, detailKey + ":status",
                            ({ failed: "Failed", interrupted: "Interrupted", rejected: "Rejected", completed: "Done", returned: "Returned" })[act.result.status] ||
                            act.result.status, act.result.status))
                      ))
                      .when(hasDetail, (row) =>
                        row.child(
                          icon(
                            detailOpen ? "chevron-down" : "chevron-right",
                            11,
                            t.dim
                          )
                        )
                      )
                  )
                  .when(detailOpen && Boolean(act.patch), (el) => el.child(
                    v_flex().ml(13).p(8).rounded(7).bg(t.background).border_1().border_color(t.border)
                      .child(div().pb(4).text_size(11).text_color(t.muted).child("Requested edit"))
                      .when(Boolean(act.patch.file), box => box.child(div().text_size(11).text_color(t.foreground)
                        .child(this.matchLiteral(t, detailKey + ":file", act.patch.file))))
                      .children(act.patch.lines.map((line, i) => {
                        const color = line.startsWith("+") ? t.ansi2 : line.startsWith("-") ? t.ansi1 : t.muted;
                        return div().font_family("monospace").text_size(11.5).line_height("17px")
                          .text_color(color).child(this.matchLiteral(t, detailKey + ":patch" + i, line));
                      }))
                      .when(act.patch.hidden > 0, (box) => box.child(
                        div().pt(4).text_size(11).text_color(t.dim).child(`… ${act.patch.hidden} more lines`)
                      ))
                  ))
                  .when(detailOpen && Boolean(act.steps), (el) => el.child(this.renderPlanSteps(t, detailKey + "-steps", act.steps, true)))
                  .when(Boolean(act.detail) && detailOpen, (el) =>
                    el.child(
                      div()
                        .ml(13)
                        .p(8)
                        .rounded(7)
                        .bg(t.background)
                        .border_1()
                        .border_color(t.border)
                        .text_size(11.5)
                        .line_height("17px")
                        .text_color(t.dim)
                        .child(this.matchLiteral(t, detailKey + ":detail", act.detail))
                    )
                  )
                  .when(detailOpen && Boolean(act.result?.text), (el) => el.child(
                    this.renderSavedOutput(t, addr, msgId, blockIdx, idx, act.result, detailKey)
                  ));
              })
            )
        )
      );
  }

  renderAssistantTurn(t, active, msg) {
    const addr = active.address;
    const rowKey = messageViewKey(addr, this.cache.get(addr)?.sessionId, msg.id);
    const label = active.program?.name || "Assistant";
    const blocks = msg.blocks ?? [];
    const copyText = assistantCopyText(msg);

    return h_flex()
      .id(`row-${addr}-${msg.id}`)
      .w_full()
      .justify_center()
      .px(24)
      .on_size_change((sz, cx) =>
        this.handleRowSizeChange(msg.id, sz, cx)
      )
      .child(
        v_flex()
          .w_full()
          .max_w(760)
          .gap(10)
          .child(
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
                  .child(programIcon(active.program, 13, t.foreground))
              )
              .child(
                div()
                  .text_size(12.5)
                  .font_semibold()
                  .text_color(t.muted)
                  .child(label)
              )
              .when(Boolean(msg.model), (el) =>
                el.child(
                  div()
                    .text_size(11)
                    .text_color(t.dim)
                    .child(`· ${msg.model}`)
                )
              )
              .when(Boolean(copyText), (el) => el.child(this.renderCopy(t, addr, msg, copyText)))
              .when(Boolean(msg.duration), (el) =>
                el.child(
                  div()
                    .text_size(11)
                    .text_color(t.dim)
                    .child(`· ${msg.duration}`)
                )
              )
          )
          .when(this.findHit?.rowKey === rowKey && this.findHit.literal && historyHitStillMatches(msg, this.findHit.hit),
            row => row.child(this.renderMatchExcerpt(t)))
          .children(
            blocks.map((block, bIdx) => {
              const key = rowKey + "-b" + bIdx;
              if (block.kind === "plan" || block.kind === "proposal") {
                return div().w_full().pl(30).child(block.kind === "plan"
                  ? this.renderPlanSteps(t, key, block.steps)
                  : this.renderProposal(t, addr, key, block.text));
              }
              if (block.kind === "activities") {
                return div()
                  .id(`blk-${addr}-${msg.id}-b${bIdx}`)
                  .w_full()
                  .pl(30)
                  .child(
                    this.renderActivityGroup(
                      t,
                      addr,
                      msg.id,
                      bIdx,
                      block.items ?? [],
                      key
                    )
                  );
              }
              const md = block.text ?? "";
              if (!md.trim()) return div();
              return div()
                .id(`blk-${addr}-${msg.id}-b${bIdx}`)
                .w_full()
                .pl(30)
                .text_size(14)
                .line_height("22px")
                .text_color(t.foreground)
                .child(
                  this.renderSelectableMarkdown(t, addr, key, md)
                );
            })
          )
      );
  }

  renderBlockedCard(t, active, approvalLines, approvalKind, pending = false) {
    const approvalContext = this.cache.get(active.address)?.termParsed?.meta.approvalContext;
    const request = this.actionSnapshot(active, { approvalLines, approvalKind, approvalContext });
    const native = hasAnswerField(request?.prompt) || ["codex-decision", "codex-question", "opencode-permission", "pi-input"].includes(approvalKind);
    const controls = active.status === "blocked" || native ? requestControls(approvalKind, approvalLines) : [];
    const rowChoices = new Map(controls.filter(item => item.lineIndex != null).map(item => [item.lineIndex, item]));
    const continuations = new Set();
    for (const choice of rowChoices.values()) {
      for (let line = choice.lineIndex + 1; line <= choice.endLineIndex; line++) continuations.add(line);
    }
    // The native controls replace terminal-only instructions at the end of a prompt.
    let footer = approvalLines.length;
    if (rowChoices.size || hasAnswerField(request?.prompt)) {
      while (footer > 0) {
        const line = approvalLines[footer - 1].trim();
        if (line && !/^(?:Press \S+ to confirm or \S+ to (?:cancel|go back)|\S+ to (?:submit (?:answer|all)|interrupt|add notes|navigate questions)|tab or esc to clear notes|⌃p \/ ⌃n change question|(?:↑\s*\/?\s*↓|Enter) (?:to )?(?:select|confirm|navigate)|enter submit\s+escape\/ctrl\+c cancel)/i.test(line)) break;
        footer--;
      }
    }
    const title = pending ? "Reading the input request…" : approvalKind === "retry-wait" ? "Usage limit reached" :
      approvalKind === "auth" ? "Sign in using the terminal" :
      approvalKind === "permission" ? "Review this permission in the terminal" :
      approvalKind === "opencode-permission" ? "OpenCode permission request" : "Agent needs your input";
    const busy = this.sendingTo.has(active.address);
    const btn = (id, label, primary, onClick) => chatButton(t, id, label, primary, onClick)
      .when(busy && id !== "inspect-terminal", el => el.disabled(true).opacity(0.55));

    return h_flex()
      .id(`blocked-${active.address}`)
      .w_full()
      .justify_center()
      .px(24)
      .on_size_change((sz, cx) =>
        this.handleRowSizeChange(`${active.address}:blocked`, sz, cx)
      )
      .child(
        v_flex()
          .w_full()
          .max_w(760)
          .p(14)
          .gap(10)
          .rounded(12)
          .bg(t.surface)
          .border_1()
          .border_color(t.blocked)
          .child(
            h_flex()
              .items_center()
              .gap(8)
              .child(div().size(8).rounded_full().bg(t.blocked))
              .child(
                div()
                  .text_size(13)
                  .font_semibold()
                  .text_color(t.blocked)
                  .child(title)
              )
              .when(busy && !search?.error, row => row.child(div().text_size(11).text_color(t.muted).child(filtering ? "Searching…" : "Applying…")))
          )
          .when(approvalLines.length > 0, (el) =>
            el.child(
              v_flex()
                .p(10)
                .gap(3)
                .rounded(8)
                .bg(t.background)
                .border_1()
                .border_color(t.border)
                .id("approval-options-" + active.address).max_h(360).overflow_y_scrollbar()
                .children(approvalLines.flatMap((line, i) => {
                  const choice = rowChoices.get(i);
                  if (choice) {
                    const selected = /^\s*[❯›>→▸▶]/u.test(line);
                    return [Button.new("appr-l-" + i).tab_stop(true).accessibility_label(choice.label)
                      .when(busy, el => el.disabled(true).opacity(0.55))
                      .w_full().p(8).rounded(7).border_1().border_color(selected ? t.accent : t.input)
                      .bg(selected ? t.selected : t.raised).text_color(t.foreground)
                      .cursor_pointer().hover(s => s.bg(t.hover)).focus(s => s.border_color(t.accent))
                      .on_click((_e, cx) => choice.key
                        ? this.sendQuickApproval(cx, request, choice.key)
                        : this.runUserAction(cx, request, { kind: "request-option", index: choice.index }))
                      .child(h_flex().w_full().gap(8).items_center()
                        .child(div().flex_1().text_size(13).child(choice.label))
                        .when(selected, row => row.child(icon("check", 14, t.accent))))];
                  }
                  if (!line.trim() || i >= footer || continuations.has(i)) return [];
                  if (approvalKind === "codex-answer" && /^\s*› (?:Type your answer(?: \(optional\))?|Add notes)\s*$/u.test(line)) return [];
                  return [div().id("appr-text-" + i).text_size(12).text_color(t.foreground).child(line)];
                }))
            )
          )
          .when(approvalKind === "opencode-permission", el => el.child(
            div().text_size(12).text_color(t.muted).child("Open the terminal to see and confirm the highlighted permission.")
          ))
          .child(h_flex().flex_wrap().gap(8).items_center()
            .children(controls.filter(item => item.lineIndex == null &&
              !(rowChoices.size && item.label === "Confirm selection")).map(({ key, label }) => btn(`appr-${key}`, label, key === "enter",
              (_e, cx) => this.sendQuickApproval(cx, request, key))))
            .child(btn("inspect-terminal", "Open Terminal", false, () => this.openUnderlyingTerminal(active))))
      );
  }

  renderSlashPalette(t, draft, items, loading, error) {
    const target = this.messageTarget;
    const selected = items.find((item) => item.id === this.highlightedCommand) ?? items[0];
    const list = v_flex()
      .id("slash-palette")
      .role("list_box")
      .absolute().bottom("100%").left(0).right(0).mb(4)
      .p(4).rounded(12).bg(t.surface).border_1().border_color(t.border).shadow_md()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation());
    if (!items.length) {
      return list.child(div().px(10).py(8).text_size(12).text_color(t.muted)
        .child(draft.prefix === "@" ? (error || (loading ? "Finding project files…" : "No matching files")) : loading ? "Loading commands…" : draft.skillsOnly ? "No matching skill" : "No matching command"));
    }
    return list.child(v_flex().id("slash-results")
      .h(Math.min(SLASH_LIST_H, items.length * SLASH_ROW_H))
      .overflow_y_scrollbar().track_scroll(this.slashList)
      .children(items.map((item) => {
        const on = item === selected;
        return h_flex().id(`slash-${item.id}`).role("list_box_option").aria_selected(on)
          .when(on, el => el.aria_active_descendant())
          .h(SLASH_ROW_H).flex_none().items_center().gap(8).px(8).rounded(6)
          .when(on, (el) => el.bg(t.selected)).cursor_pointer()
          .on_mouse_move((_e, cx) => {
            if (this.highlightedCommand === item.id) return;
            this.highlightedCommand = item.id;
            cx.notify();
          })
          .on_click((_e, cx) => {
            if (!this.isActionTarget(target)) return;
            const current = this.slashTrigger();
            if (current?.prefix === draft.prefix && current.start === draft.start && current.end === draft.end && current.query === draft.query) {
              this.activateCommand(item, current, cx);
            }
          })
          .child(icon(item.category === "file" ? "file" : item.category === "skill" ? "spark" : "slash", 13, t.muted))
          .child(div().min_w(0).truncate().text_size(13).font_semibold().child(item.name || item.dispatch))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted)
            .child(item.description || ""))
          .tooltip([item.dispatch, item.argHint, item.description].filter(Boolean).join(" "));
      })));
  }

  renderSlashFeedbackCard(t, active) {
    const fb = this.slashFeedback.get(active?.address);
    if (!fb || fb.addr !== active?.address || !this.slashOwnerMatches(fb.owner, active)) return null;
    return v_flex()
      .id(`slash-fb-${active.address}`)
      .w_full()
      .px(12)
      .py(9)
      .gap(6)
      .rounded(12)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(icon("slash", 13, t.accent))
              .child(
                div()
                  .text_size(12)
                  .font_semibold()
                  .text_color(t.foreground)
                  .child(fb.command)
              )
          )
          .child(
            Button.new("slash-fb-close").tab_stop(true).accessibility_label("Dismiss command result")
              .tooltip("Dismiss command result").focus(s => s.bg(t.selected))
              .size(22)
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                if (this.slashFeedback.get(active.address) !== fb) return;
                this.slashFeedback.delete(active.address);
                if (this.pendingSlashTrack.get(active.address)?.owner === fb.owner) this.pendingSlashTrack.delete(active.address);
                cx.notify();
              })
              .child(icon("close", 12, t.dim))
          )
      )
      .child(
        div().id("slash-result-" + active.address).max_h(180).overflow_y_scrollbar()
          .p(8)
          .rounded(8)
          .bg(t.background)
          .border_1()
          .border_color(t.border)
          .text_size(12)
          .line_height("18px")
          .text_color(t.muted)
          .child(fb.text)
      );
  }

  syncModelSearch(active, picker, cx) {
    if (!active || typeof picker?.searchQuery !== "string") {
      this.modelSearch = null;
      return;
    }
    const request = this.actionSnapshot(active, { picker });
    const key = JSON.stringify([active.address, request.pid, request.sessionId, request.createdMs, picker.kind]);
    let field = this.modelSearch;
    if (field?.key !== key) {
      const input = this.modelFilterInput;
      field = this.modelSearch = { key, input, request, query: picker.searchQuery, observed: picker.searchQuery,
        wanted: picker.searchQuery, busy: false, edited: false, revision: 0, error: null };
      this.syncModelFilterValue(field, cx);
    }
    field.request = request;
    if (field.observed !== picker.searchQuery) {
      field.observed = picker.searchQuery;
      if (!field.busy && !field.edited) {
        field.wanted = field.query = picker.searchQuery;
        this.syncModelFilterValue(field, cx);
      }
    }
    if (!field.busy && field.wanted === picker.searchQuery) {
      field.edited = false;
      field.query = picker.searchQuery;
      field.error = null;
    }
  }

  syncModelFilterValue(field, cx) {
    if (field.input.value() === field.wanted) return;
    const revision = field.revision;
    cx.timer.after(0, () => {
      if (this.modelSearch === field && field.revision === revision) field.input.set_value(field.wanted);
    });
  }

  queueModelSearch(field, value, cx) {
    const wanted = value.trim();
    if (field.wanted === wanted) return;
    field.wanted = wanted;
    field.edited = true;
    field.error = null;
    const revision = ++field.revision;
    cx.timer.after(150, cx => {
      if (field.revision === revision) this.applyModelSearch(field, cx);
    });
    cx.notify();
  }

  applyModelSearch(field, cx) {
    if (this.modelSearch !== field || field.busy || !field.edited || !this.isActionTarget(field.request)) return;
    const addr = field.request.address;
    if (this.sendingTo.has(addr)) {
      cx.timer.after(150, cx => this.applyModelSearch(field, cx));
      return;
    }
    const query = field.wanted;
    const request = { ...field.request, prompt: { picker: { ...field.request.prompt.picker, searchQuery: field.query } } };
    field.busy = true;
    this.sendingTo.add(addr);
    cx.spawn(async cx => {
      try {
        const res = await this.verifiedAction(request, { kind: "model-search", query }, cx, () => this.modelSearch === field);
        if (res.code !== 0) throw new Error(res.stderr || "Could not search models.");
        field.query = query;
      } catch (e) {
        field.error = String(e?.message ?? e);
        field.query = field.observed;
      } finally {
        field.busy = false;
        this.sendingTo.delete(addr);
        if (this.modelSearch === field) {
          this.refresh(cx, true);
          if (query !== field.wanted) this.applyModelSearch(field, cx);
          cx.notify();
        }
      }
    });
  }

  dismissPicker(active, cx) {
    if (!active) return false;
    const entry = this.cache.get(active.address) ?? null;
    const prompt = pendingBlockedRequest(active, entry) ? null : entry?.termParsed?.meta;
    const key = promptDismissKey(prompt, active.status);
    if (!key) return false;
    this.sendQuickApproval(cx, this.actionSnapshot(active, prompt), key);
    return true;
  }

  renderPickerCard(t, active, picker) {
    const request = this.actionSnapshot(active, { picker });
    const search = typeof picker.searchQuery === "string" ? this.modelSearch : null;
    const levels = picker.kind === "pi-thinking";
    const filtering = Boolean(search && (search.busy || search.wanted !== picker.searchQuery));
    const busy = (this.sendingTo.has(active.address) && !this.activeInteractiveSlash.get(active.address)?.opening) || filtering;
    const btn = (id, label, primary, onClick) => chatButton(t, id, label, primary, onClick)
      .when(busy && !["pk-term", "model-sign-in-terminal", "pk-esc"].includes(id), el => el.disabled(true).opacity(0.55));

    const optByLineIdx = new Map();
    picker.options.forEach((opt, idx) => optByLineIdx.set(opt.lineIndex, { opt, idx }));
    if (picker.kind === "sign-in" || picker.kind === "terminal-only" || (picker.selectedOptionIdx < 0 && typeof picker.searchQuery !== "string")) {
      return h_flex().id(`picker-${active.address}`).key_context("AgentChatPicker")
        .on_action("agent-chat-dismiss-picker", (_e, cx) => {
          if (this.dismissPicker(active, cx)) cx.stop_propagation();
        })
        .w_full().child(v_flex().w_full().p(14).gap(8)
          .rounded(12).bg(t.surface).border_1().border_color(t.border)
          .child(div().text_size(14).font_semibold().text_color(t.foreground).child(picker.title))
          .child(div().text_size(12).text_color(t.muted).child(picker.kind === "sign-in" ? "Complete sign-in in the terminal to continue." : picker.notice || "Open the terminal to use this menu."))
          .child(h_flex().gap(6)
            .when(isInfoPanel(picker), row => row.child(btn("pk-esc", "Close", true,
              (_event, cx) => this.sendQuickApproval(cx, request, "escape"))))
            .child(btn("model-sign-in-terminal", "Open terminal", !isInfoPanel(picker), () => this.openUnderlyingTerminal(active)))));
    }

    return h_flex()
      .id(`picker-${active.address}`)
      .key_context("AgentChatPicker")
      .on_action("agent-chat-dismiss-picker", (_e, cx) => {
        if (this.dismissPicker(active, cx)) cx.stop_propagation();
      })
      .w_full()
      .child(
        v_flex()
          .w_full()
          .p(14)
          .gap(10)
          .rounded(12)
          .bg(t.surface)
          .border_1()
          .border_color(t.accent)
          .child(
            h_flex()
              .items_center()
              .justify_between().flex_wrap()
              .gap(8)
              .child(
                h_flex()
                  .gap(8)
                  .items_center()
                  .child(icon(picker.kind === "pi-choice" ? "turns" : "slash", 14, t.accent))
                  .child(
                    div()
                      .text_size(13)
                      .font_semibold()
                      .text_color(t.foreground)
                      .child(picker.title || "Interactive selector")
                  )
              )
              .child(h_flex().gap(5).items_center().flex_wrap()
                .when(busy && !search?.error, row => row.child(div().text_size(11).text_color(t.muted).child(filtering ? "Searching…" : "Applying…")))
                .when(pickerPageSteps(picker, "up") > 0, row => row.child(btn("picker-prev-page", "Previous page", false,
                  (_e, cx) => this.runUserAction(cx, request, { kind: "page", key: "up" })).tooltip("Previous page")))
                .child(div().text_size(11).text_color(t.dim).child(picker.total ? `${picker.position} of ${picker.total}` :
                  this.activeInteractiveSlash.get(active.address)?.command ?? (picker.kind ? "" : "interactive")))
                .when(pickerPageSteps(picker, "down") > 0, row => row.child(btn("picker-next-page", "Next page", false,
                  (_e, cx) => this.runUserAction(cx, request, { kind: "page", key: "down" })).tooltip("Next page"))))
          )
          .when(Boolean(search), col => col.child(h_flex().w_full().gap(6).items_center()
            .child(Input.new(search.input).id("chat-model-search").accessibility_label(levels ? "Search thinking levels" : "Search models")
              .flex_1().min_w(0).h(32).px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_color(t.foreground))
            .when(Boolean(search.wanted), row => row.child(chatButton(t, "clear-model-search", "Clear", false, (_e, cx) => {
              if (this.modelSearch !== search || !this.isActionTarget(search.request)) return;
              this.queueModelSearch(search, "", cx);
              search.input.set_value("");
              search.input.focus();
              cx.notify();
            }).accessibility_label(levels ? "Clear thinking level search" : "Clear model search")))))
          .when(Boolean(search?.error), col => col.child(div().text_size(12).text_color(t.blocked).child(search.error)))
          .when(typeof picker.searchQuery === "string" && !picker.options.length, col =>
            col.child(div().text_size(12).text_color(t.muted).child(levels ? "No matching levels" : "No matching models")))
          .when(Boolean(picker.notice), row => row.child(div().text_size(12).text_color(t.muted).child(picker.notice)))
          .when(picker.lines.length > 0, col => col.child(
            v_flex()
              .id(`picker-lines-${active.address}`)
              .max_h(260)
              .gap(2)
              .overflow_y_scrollbar()
              .children(
                picker.lines.map((line, i) => {
                  const optMeta = optByLineIdx.get(i);
                  if (!line.trim()) return div().id(`pk-sp-${i}`).h(4);
                  if (optMeta) {
                    const { opt, idx } = optMeta;
                    const canJump = pickerRowAvailable(picker, idx);
                    const permissionMode = picker.kind === "copilot-permissions";
                    const label = [opt.text, opt.provider, (permissionMode || levels) && opt.description,
                      opt.current && (picker.currentLabel || (permissionMode ? "Current mode" : "Current model"))].filter(Boolean).join(" · ");
                    return (canJump ? Button.new("pk-opt-" + i).tab_stop(true).accessibility_label(label)
                        .when(busy, el => el.disabled(true).opacity(0.55))
                        .focus(s => s.border_color(t.accent).bg(t.hover)) : h_flex().id("pk-opt-" + i))
                      .w_full().border_0().border_l_2().border_color("#00000000")
                      .tooltip([opt.text, opt.description, opt.provider].filter(Boolean).join(" · "))
                      .px(8)
                      .py(7)
                      .gap(8)
                      .items_center()
                      .rounded(6)
                      .bg(opt.selected ? t.selected : "#00000000")
                      .when(canJump, (el) =>
                        el
                          .cursor_pointer()
                          .hover((s) => s.bg(t.hover))
                          .on_click((_e, cx) =>
                            this.sendPickerJump(cx, request, idx)
                          )
                      )
                      .child(
                        div()
                          .w(12)
                          .flex_none()
                          .text_size(12)
                          .text_color(opt.selected ? t.accent : t.dim)
                          .child(opt.selected ? "●" : "○")
                      )
                      .child(
                        div()
                          .flex_1()
                          .min_w(0)
                          .when(!permissionMode, d => d.truncate())
                          .text_size(12.5)
                          .text_color(opt.selected ? t.foreground : t.muted)
                          .when(opt.selected, (d) => d.font_medium())
                          .child((permissionMode || levels) && opt.description ? opt.text + " · " + opt.description : opt.text)
                      )
                      .when(Boolean(opt.current), row => row.child(icon("check", 13, t.accent)));
                  }
                  return div()
                    .id(`pk-l-${i}`)
                    .px(8)
                    .py(1)
                    .text_size(11.5)
                    .text_color(t.dim)
                    .child(line);
                })
              )
          ))
          .when(Boolean(picker.adjustment), col => col.child(v_flex().gap(5)
            .children(picker.details.map(line => div().text_size(12).text_color(t.muted).child(line)))
            .child(h_flex().gap(5).flex_wrap().child(btn("picker-variant-left", "Previous " + picker.adjustment.toLowerCase(), false,
              (_e, cx) => this.sendQuickApproval(cx, request, "left")).tooltip(`Previous ${picker.adjustment}`))
              .child(btn("picker-variant-right", "Next " + picker.adjustment.toLowerCase(), false,
                (_e, cx) => this.sendQuickApproval(cx, request, "right")).tooltip(`Next ${picker.adjustment}`))
              .when(Boolean(picker.multipleFields), row => row.child(btn("picker-next-field", picker.adjustment.toLowerCase() === "planner" ? "Edit executor" : "Edit planner", false,
                (_e, cx) => this.sendQuickApproval(cx, request, "tab")))))))
          .child(
            h_flex()
              .flex_wrap()
              .gap(8)
              .items_center()
              .when(pickerRowAvailable(picker, picker.selectedOptionIdx) && (picker.kind === "antigravity" || picker.adjustment), row =>
                row.child(btn("pk-enter", "Apply selection", true, (_e, cx) =>
                  this.sendQuickApproval(cx, request, "enter"))))
              .when(Boolean(picker.cancelLabel) && !(search && picker.cancelLabel === "Clear search"), row => row.child(btn("pk-esc", picker.cancelLabel, false,
                (_e, cx) => this.sendQuickApproval(cx, request, "escape"))))
              .child(div().flex_1())
              .child(
                btn("pk-term", "Open Terminal", false, () =>
                  this.openUnderlyingTerminal(active)
                )
              )
          )
      );
  }

  renderMessages(t, active, entry) {
    const messages = entry?.messages ?? [];
    const checkingRequest = pendingBlockedRequest(active, entry);
    const termMeta = checkingRequest ? null : entry?.termParsed?.meta;
    const approvalLines = termMeta?.approvalLines ?? [];
    const approvalKind = termMeta?.approvalKind ?? null;
    const picker = termMeta?.picker ?? null;
    const rows = [];


    if (entry?.hasEarlier) {
      const loading = this.loadingOlder === active.address;
      rows.push(h_flex().id("history-previous-page").h(28).justify_center().items_center()
        .child(actionButton(t, "chat-load-earlier", loading ? "Loading earlier messages" : "Load earlier messages").disabled(loading)
          .px(12).py(4).rounded(6).text_size(12).text_color(t.muted)
          .when(!loading, el => el.cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => this.loadEarlier(active.address, cx)))
          .child(loading ? "Loading earlier messages…" : "Load earlier messages")));
    }

    for (const msg of messages) {
      if (msg.role === "user") {
        rows.push(this.renderUserBubble(t, active.address, msg));
      } else {
        rows.push(this.renderAssistantTurn(t, active, msg));
      }
    }

    if (!checkingRequest && active.status === "working" && termMeta && entry.termParsed.messages?.length && !picker && !approvalLines.length) {
      const preview = recentOutput(termMeta?.outputPreview);
      const open = this.openTerminalOutput === active.address;
      if (preview) rows.push(h_flex().w_full().justify_center().px(24).child(
        v_flex().w_full().max_w(760).rounded(8).border_1().border_color(t.border)
          .child(h_flex().w_full().min_w(0).items_center().gap(8).px(12).py(6)
            .child(actionButton(t, "chat-live-output", `${open ? "Collapse" : "Expand"} recent terminal output`).flex_1().min_w(0).items_center().gap(6).text_size(12)
              .text_color(t.muted)
              .cursor_pointer().on_click((_e, cx) => {
                this.openTerminalOutput = open ? null : active.address;
                cx.notify();
              }).child(icon(open ? "chevron-down" : "chevron-right", 11, t.muted))
              .child("Recent terminal output"))
            .child(actionButton(t, "output-open-terminal", "Open terminal").text_size(11).text_color(t.accent)
              .cursor_pointer().on_click(() => this.openUnderlyingTerminal(active)).child("Open terminal")))
          .when(open && Boolean(preview), el => el.child(div().px(12).pb(8).max_h(200).overflow_y_scrollbar()
            .font_family("monospace").text_size(12).line_height("17px").text_color(t.foreground).child(preview)))));
    }

    if (active.status === "working" && !picker && !approvalLines.length) {
      rows.push(
        h_flex()
          .id(`working-${active.address}`)
          .w_full()
          .justify_center()
          .px(24)
          .on_size_change((sz, cx) =>
            this.handleRowSizeChange(`${active.address}:working`, sz, cx)
          )
          .child(
            h_flex()
              .w_full()
              .max_w(760)
              .pl(30)
              .gap(8)
              .items_center()
              .child(
                div()
                  .w(14)
                  .flex_none()
                  .text_size(13)
                  .text_color(t.working)
                  .frames(SPIN, 90)
                  .child(SPIN[0])
              )
              .child(
                div()
                  .min_w(0)
                  .truncate()
                  .text_size(13)
                  .text_color(t.muted)
                  .child(termMeta?.activity || "Working…")
              )
          )
      );
    }

    if (approvalLines.length > 0 || (active.status === "blocked" && !picker)) {
      rows.push(this.renderBlockedCard(t, active, approvalLines, approvalKind, checkingRequest));
    }

    rows.push(div().id(`chat-bottom-sentinel-${active.address}`).h(12).w_full());
    this.lastRowCount = rows.length;

    const scroll = this.scroll;
    if (this.restorePosition && entry && this.loadingOlder !== active.address) {
      const anchor = this.restorePosition;
      this.restorePosition = null;
      const index = anchor.sessionId === entry.sessionId ? messages.findIndex(m => m.id === anchor.messageId) : -1;
      if (index >= 0) {
        this.pendingScrollBottom = false;
        this.stickToBottom = false;
        this.scrollLockUntil = Date.now() + 650;
        const zoom = settings().zoom || 1;
        const top = messageTop(messages, this.rowHeights, anchor.messageId, zoom, entry.hasEarlier ? 66 : 20);
        const height = this.viewportHeight / zoom || anchor.viewport;
        if (top != null && height > 0) {
          // A viewport-sized absolute child lets GPUI reveal an exact offset
          // inside a message, including after new rows have been prepended.
          const offset = top + anchor.within;
          rows.push(div().absolute().left(0).top(Math.max(0, offset)).w(1).h(height));
          scroll.scroll_to_item(rows.length - 1);
        } else {
          scroll.scroll_to_item(index + (entry.hasEarlier ? 1 : 0));
          if (top == null) this.restorePosition = anchor;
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
      .gap(18)
      .overflow_y_scrollbar()
      .track_scroll(scroll)
      .on_size_change((sz, cx) => this.handleViewportSizeChange(sz, cx))
      .on_scroll_wheel((e, cx) => this.handleScrollWheel(e, cx))
      .children(rows);
  }

  renderComposer(t, active, entry, cx) {
    const editor = this.answer?.editor ?? this.composer;
    const questionKey = this.answer?.key;
    const send = cx => {
      if (this.currentAddress === active?.address && this.answer?.key === questionKey) this.sendMessage(cx);
    };
    const controls = this.composerControls();
    this.renderedComposerControls = controls;
    const { hasText, draft, command, pickerText } = controls;
    const isSending = this.sendingTo.has(active?.address);
    const waitingForChoice = this.waitingForChoice(active);
    const attaching = this.attachingTo.has(active?.address);
    const canSend = !this.outbox.edit && !attaching && !isSending && !waitingForChoice && hasText;
    const isWorking = active?.status === "working";
    const target = this.messageTarget = this.actionSnapshot(active);
    const stopRequest = isWorking ? this.messageTarget : null;
    const prompt = pendingBlockedRequest(active, entry) ? null : entry?.termParsed?.meta;
    // A native picker replaces the agent's editor, so the draft box stays usable beside it.
    const inputShown = !waitingForChoice || Boolean(prompt?.picker) || Boolean(this.outbox.edit);
    const pickerCard = prompt && !prompt.approvalLines?.length ? prompt.picker : null;
    this.blockedReply = prompt && (active?.status === "blocked" || hasAnswerField(prompt))
      ? { ...this.messageTarget, prompt } : null;
    const queuePanel = active && !entry?.termParsed?.meta.sideChat ? this.outbox.render(t, active) : null;
    const catalog = this.getCommandCatalog(active);
    const exact = pickerText && matchArmedCommand(pickerText, catalog.items);
    const nativeText = exact && terminalCommandText(exact, pickerText);
    const liveControl = exact?.category === "builtin" && piLiveControl(catalog.agent, nativeText);
    const willQueue = !liveControl && !this.blockedReply && (isWorking || Boolean(queuePanel));
    const opensMenu = exact?.category === "builtin" && (exact.mode === "interactive" || (catalog.agent === "grok" && nativeText === "/effort"));
    const choose = !willQueue && opensMenu && pickerCommands.has(nativeText) ?
      (["/model", "/models"].includes(nativeText) ? "Choose model" : "Choose level") : null;
    const errText =
      this.sendErrors.get(active?.address) ||
      entry?.error ||
      (entry?.sessionError && entry.source === "session" ? "Showing saved history · " + entry.sessionError : entry?.sessionError);
    const contextBadge = entry?.context;
    const shortcut = window()?.platform === "macos" ? "⌘ Enter" : "Ctrl+Enter";
    const sendLabel = this.answer ? "Submit answer" : choose || (liveControl ? "Set thinking level" : willQueue ? "Queue follow-up" : "Send message");
    let hint = `${catalog.disabled ? "" : "/ commands · "}@ files · ${shortcut} send`;
    if (props()?.overlay) hint += " · Esc close";
    if (choose || liveControl) hint = shortcut + " · " + sendLabel;
    if (willQueue) hint = `${shortcut} queues a follow-up`;
    if (hasAnswerField(prompt)) hint = `${shortcut} answers this question`;
    if (waitingForChoice) hint = ["auth", "permission", "opencode-permission", "pi-input"].includes(prompt?.approvalKind) ||
      ["sign-in", "terminal-only"].includes(prompt?.picker?.kind) ? "Continue in the terminal" : "Choose an option above to continue";
    if (isSending) hint = ["/model", "/models"].includes(this.activeInteractiveSlash.get(active?.address)?.command) &&
      this.activeInteractiveSlash.get(active.address)?.opening ? "Opening model list…" : "Sending…";
    if (attaching) hint = "Adding files…";
    const canSuggest = Boolean(draft) && !this.outbox.edit && !waitingForChoice && !this.blockedReply;
    const { items, loading, error } = canSuggest ? this.suggestions(active, draft, cx) : { items: [] };
    const paletteVisible = canSuggest && (!catalog.disabled || draft.prefix === "@" || items.length > 0);
    const armed = command ? matchArmedCommand(command, catalog.items) : null;
    const fbCard = active ? this.renderSlashFeedbackCard(t, active) : null;
    const progress = active ? this.renderProgress(t, active, entry) : null;

    return h_flex()
      .id("chat-composer-wrap")
      .key_context("AgentChatComposer")
      .on_action("agent-chat-send", (_e, cx) => {
        if (this.outbox.edit) {
          this.outbox.edit = null;
          this.composer.focus();
          cx.notify();
        } else {
          send(cx);
        }
        cx.stop_propagation();
      })
      .flex_none()
      .w_full()
      .justify_center()
      .px(24)
      .pt(8)
      .pb(18)
      .child(
        v_flex()
          .w_full()
          .max_w(760)
          .gap(8)
          .when(Boolean(errText), (el) =>
            el.child(
              h_flex()
                .px(12)
                .py(7)
                .rounded(10)
                .bg(t.surface)
                .border_1()
                .border_color(t.blocked)
                .text_size(12)
                .text_color(t.blocked)
                .child(errText)
            )
          )
          .when(Boolean(fbCard), (el) => el.child(fbCard))
          .when(Boolean(queuePanel), (el) => el.child(queuePanel))
          .when(Boolean(progress), el => el.child(progress))
          .when(Boolean(pickerCard), col => col.child(this.renderPickerCard(t, active, pickerCard)))
          .when(inputShown, col => col.child(
            v_flex().relative()
              .when(Boolean(active) && !this.blockedReply && !waitingForChoice && !this.outbox.edit,
                el => el.on_drop((event, cx) => this.attachFiles(active, cx, event.paths)))
              .when(items.length > 0, (el) => {
                el = el.key_context("AgentChatMenu");
                for (const action of new Set(Object.values(MENU_KEYS))) {
                  el = el.on_action(`agent-chat-menu-${action}`, (_e, cx) => {
                    if (this.handleMenuAction(action, active, cx, true)) cx.stop_propagation();
                  });
                }
                return el;
              })
              .on_key_up((e, cx) => {
                if (["left", "right", "home", "end", "up", "down"].includes(e.key)) {
                  this.notifyComposerControls(cx);
                }
              })
              .on_mouse_up("left", (_e, cx) => this.notifyComposerControls(cx))
              .w_full()
              .px(14)
              .pt(10)
              .pb(9)
              .gap(8)
              .rounded(18)
              .bg(t.surface)
              .border_1()
              .border_color((this.answer ? this.answerFocused : this.composerFocused) ? t.accent : t.input)
              .on_mouse_down("left", (_e, cx) => {
                editor.focus();
                cx.stop_propagation();
              })
              .when(Boolean(armed), (el) =>
                el.child(
                  h_flex()
                    .w_full()
                    .px(8)
                    .py(4)
                    .gap(7)
                    .items_center()
                    .rounded(8)
                    .bg(t.background)
                    .border_1()
                    .border_color(t.border)
                    .child(icon("slash", 12, t.accent))
                    .child(
                      div()
                        .flex_none()
                        .text_size(11.5)
                        .font_semibold()
                        .text_color(t.accent)
                        .child(armed.name)
                    )
                    .when(Boolean(armed.badge), (bEl) =>
                      bEl.child(
                        div()
                          .flex_none()
                          .text_size(11)
                          .text_color(t.dim)
                          .child(armed.badge)
                      )
                    )
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .truncate()
                        .text_size(11)
                        .text_color(t.dim)
                        .child(armed.description || "")
                    )
                    .when(Boolean(choose), row => row.child(chatButton(t, "armed-open-picker", choose, false, (_e, cx) => {
                      if (this.isActionTarget(target) && this.composer.value().trim() === pickerText) send(cx);
                    }).disabled(!canSend)))
                    .child(
                      actionButton(t, "armed-cmd-clear", "Clear command")
                        .size(18)
                        .items_center()
                        .justify_center()
                        .rounded(4)
                        .cursor_pointer()
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) => {
                          if (!this.isActionTarget(target)) return;
                          const head = /^(\s*)(\S+)[ \t]?/u.exec(this.composer.value());
                          if (head?.[2] !== armed.dispatch) return;
                          this.composer.set_selected_range({ start: head[1].length, end: head[0].length });
                          this.composer.replace("");
                          this.composer.focus();
                          cx.notify();
                        })
                        .child(icon("close", 11, t.dim))
                    )
                )
              )
              .child(
                Textarea.new(editor).accessibility_label(this.answer ? "Answer the current question" : "Message to agent")
                  .w_full()
                  .text_size(14)
                  .text_color(t.foreground)
              )
              .child(
                h_flex()
                  .w_full()
                  .items_center()
                  .justify_between()
                  .gap(10)
                  .child(
                    h_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(8)
                      .items_center()
                      .when(Boolean(active), (el) =>
                        el
                          .when(!this.blockedReply && inputShown, row => row.child(
                            Button.new("attach-files").tab_stop(true).disabled(attaching).accessibility_label("Add file references")
                              .focus(s => s.bg(t.selected))
                              .tooltip(machineOf(active.address) ? "Copy files to " + machineOf(active.address) + " and add their paths to the draft" : "Add file paths to the draft")
                              .size(24).flex_none().items_center().justify_center().rounded(7)
                              .when(!attaching, b => b.cursor_pointer().hover(s => s.bg(t.hover))
                                .on_click((_e, cx) => this.attachFiles(active, cx)))
                              .child(icon("file", 14, attaching ? t.dim : t.muted))))
                          .when(!this.answer && !catalog.disabled, row => row.child(
                            Button.new("chat-slash-btn").tab_stop(true).accessibility_label("Slash commands")
                              .focus(s => s.border_color(t.accent))
                              .size(24)
                              .flex_none()
                              .items_center()
                              .justify_center()
                              .rounded(7)
                              .bg(paletteVisible ? t.selected : t.raised)
                              .border_1()
                              .border_color(paletteVisible ? t.accent : t.border)
                              .cursor_pointer()
                              .tooltip("Slash commands (/)")
                              .hover((s) => s.bg(t.hover))
                              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                              .on_click((_e, cx) => this.toggleSlashPalette(active, cx))
                              .child(icon("slash", 13, paletteVisible ? t.accent : t.muted))
                          ))
                          .child(
                            div()
                              .px(8)
                              .py(2)
                              .rounded_full()
                              .bg(t.raised)
                              .text_size(11)
                              .text_color(t.muted)
                              .child(active.address)
                          )
                      )
                      .when(Boolean(contextBadge), (el) =>
                        el.child(
                          div()
                            .truncate()
                            .text_size(11)
                            .text_color(t.dim)
                            .child(contextBadge)
                        )
                      )
                      .child(
                        div()
                          .truncate()
                          .text_size(11)
                          .text_color(t.dim)
                          .child(hint)
                      )
                  )
                  .child(
                    h_flex()
                      .flex_none()
                      .gap(6)
                      .items_center()
                      .when(isWorking, (el) =>
                        el.child(
                          Button.new("chat-stop-btn").tab_stop(true).accessibility_label("Interrupt agent")
                            .focus(s => s.border_color(t.accent))
                            .size(30)
                            .items_center()
                            .justify_center()
                            .rounded_full()
                            .bg(t.raised)
                            .border_1()
                            .border_color(t.border)
                            .cursor_pointer()
                            .tooltip("Interrupt agent")
                            .hover((s) => s.bg(t.hover))
                            .on_click((_e, cx) => this.interruptAgent(cx, stopRequest))
                            .child(icon("stop", 13, t.foreground))
                        )
                      )
                      .child(
                        Button.new("chat-send-btn").tab_stop(true).disabled(!canSend).accessibility_label(sendLabel)
                          .tooltip(`${sendLabel} (${shortcut})`)
                          .focus(s => s.border_color(t.accent))
                          .size(30)
                          .items_center()
                          .justify_center()
                          .rounded_full()
                          .bg(canSend ? t.solid : t.raised)
                          .border_1()
                          .border_color(canSend ? t.solid : t.border)
                          .when(canSend, (el) =>
                            el.cursor_pointer().hover((s) => s.opacity(0.88))
                          )
                          .on_click((_e, cx) => {
                            if (canSend) {
                              send(cx);
                              this.focusEditor();
                            }
                          })
                          .child(
                            icon(
                              willQueue ? "turns" : "send",
                              15,
                              canSend ? t.solid_foreground : t.dim
                            )
                          )
                      )
                  )
              )
              .when(paletteVisible, (el) => el.child(
                this.renderSlashPalette(t, draft, items, loading, error)
              ))
          ))
      );
  }

  render(cx) {
    const t = theme();
    if (this.isTogglePart) {
      const stackId = props()?.stack ?? "main-stack";
      const stack = findNode(layout(), stackId);
      if (!stack) return div();
      const { active } = this.resolveActiveTarget();
      this.scheduleStackSync(stack, active, cx);
      const agent = this.isConversationTarget(active);
      const isChat = stack.active === "chat";
      if (!agent) return div();
      const label = isChat ? "Terminal" : "Chat";
      return actionButton(t, "chat-float-toggle", label).tooltip(label)
        .w(92)
        .h(28)
        .px(10)
        .gap(6)
        .items_center()
        .justify_center()
        .rounded(7)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => this.switchStack("toggle", cx))
        .child(icon(isChat ? "terminal" : "spark", 13, agent && isChat ? t.muted : t.accent))
        .child(
          div()
            .text_size(12)
            .font_medium()
            .text_color(t.foreground)
            .child(label)
        );
    }

    this.frameSnapshot = this.liveData();
    try {
      const { active, tabPanes, activeTabId } = this.resolveActiveTarget();
      const nextAddr = active?.address ?? null;
      const harnessChanged = this.syncHarness(active);

      if (nextAddr !== this.currentAddress || harnessChanged) {
        this.switchTarget(nextAddr, cx);
        if (nextAddr && !checking()) {
          if (this.cache.has(nextAddr)) {
            this.scheduleScrollSettle(cx, nextAddr);
          }
          this.refresh(cx, !harnessChanged && this.cache.get(nextAddr)?.source === "session" ? false : true);
        }
      }

      if (!this.isConversationTarget(active) && !this.launching) {
        this.stopSessionWatch();
        const p = props();
        if (p?.overlay && !checking() && !this.closingForShell) {
          this.closingForShell = true;
          cx.timer.after(0, () => {
            this.closingForShell = false;
            if (!this.launching && !this.isConversationTarget(this.resolveActiveTarget().active)) closeOverlay(p.overlay);
          });
        }
        return div();
      }
      if (active && !this.showLauncher(active)) {
        this.maybeMarkSeen(active, cx);
      }

      if (this.isChatShown()) {
        this.schedulePoll(cx);
        if (this.paused) {
          this.paused = false;
          this.refresh(cx, false);
        }
      } else {
        this.stopSessionWatch();
      }

      if (active && active.seq && active.seq !== this.lastSeenSeq && !checking()) {
        this.lastSeenSeq = active.seq;
        this.refresh(cx, false);
      }

      const entry = active ? this.cache.get(active.address) ?? null : null;
      this.syncAnswer(active, entry);
      if (this.isChatShown() && entry?.sessionDir) this.syncSessionWatch(active, entry, cx);
      const overlay = props()?.overlay;
      const landing = this.showLauncher(active);
      if (this.review.context && !this.review.context.available()) this.review.close();
      const reviewing = !landing && this.review.isOpenFor(active, this.reviewFolder(active));
      const archive = this.historyOpen && active && this.archiveFor(active.address, entry);
      this.syncTimelineVisibility(!landing && !reviewing && !archive?.preview);
      const prompt = pendingBlockedRequest(active, entry) ? null : entry?.termParsed?.meta;
      const picker = prompt?.picker;
      const livePicker = picker && !prompt.approvalLines?.length ? picker : null;
      this.syncModelSearch(active, !landing && !reviewing && !archive?.preview ? livePicker : null, cx);
      this.syncControlFocus(active, this.isChatShown() && !landing && !reviewing && !this.historyOpen && !this.outbox.edit, cx);
      const dismissKey = promptDismissKey(prompt, active?.status);
      const dismissRequest = dismissKey ? this.actionSnapshot(active, prompt) : null;
      const closeLauncher = cx => {
        this.launcher.leaveHandoff();
        this.launching = false;
        if (overlay && (this.launcherOverlay || !this.isConversationTarget(active))) closeOverlay(overlay);
        else this.focusEditor();
        cx.notify();
      };

      return v_flex()
        .id("agent-chat-root")
        .size_full()
        .min_h(0)
        .min_w(0)
        .bg(t.background)
        .text_color(t.foreground)
        .track_focus(this.handle)
        .on_size_change((size, cx) => {
          const before = this.bodyWidth ?? 800;
          this.bodyWidth = size.width;
          if ((before < 550) !== (size.width < 550)) cx.notify();
        })
        .on_key_down((e, cx) => {
          if (landing) {
            if (e.key === "escape" && this.launching) { closeLauncher(cx); cx.stop_propagation(); }
            return;
          }
          if (this.historyOpen) return;
          if (reviewing) {
            if (e.key === "escape") { this.review.close(cx); cx.stop_propagation(); }
            return;
          }
          if (this.outbox.edit) {
            if (e.key === "escape") {
              this.outbox.edit = null;
              this.composer.focus();
              cx.stop_propagation();
              cx.notify();
            }
            return;
          }
          if (MENU_KEYS[e.keystroke] && this.handleMenuAction(MENU_KEYS[e.keystroke], active, cx)) {
            cx.stop_propagation();
            return;
          }
          if (e.keystroke === "escape" && (dismissRequest || overlay)) {
            if (!e.is_held) {
              if (dismissRequest) this.sendQuickApproval(cx, dismissRequest, dismissKey);
              else closeOverlay(overlay);
            }
            cx.stop_propagation();
            return;
          }
        })
        .child(this.renderHeader(t, active, entry, tabPanes, activeTabId))
        .when(landing, el => el.child(this.launcher.render(t, active, cx, {
          onStart: closeLauncher,
          onCancel: this.launching ? closeLauncher : null,
        })))
        .when(reviewing, el => el.child(this.review.render(t, (text, cx) => this.appendContext(text, cx))))
        .when(!landing && !reviewing, (el) =>
          el
            .when(this.historyOpen, (row) => row.child(this.renderTurnIndex(t, active, entry, cx)))
            .child(archive?.preview ? this.renderArchivedMatch(t, active, archive) : this.renderMessages(t, active, entry))
            .when(!archive?.preview && !this.stickToBottom, (row) => row.child(
              h_flex().w_full().flex_none().justify_center().child(
                Button.new("chat-latest").tab_stop(true).focus(s => s.border_color(t.accent)).accessibility_label("Go to latest message").items_center().gap(5).px(10).py(4)
                  .rounded_full().bg(t.raised).border_1().border_color(t.border)
                  .cursor_pointer().hover((style) => style.bg(t.hover))
                  .on_click((_e, cx) => this.followLatest(cx))
                  .child(icon("chevron-down", 12, t.muted))
                  .child(div().text_size(12).text_color(t.foreground).child("Latest"))
              )
            ))
            .when(!archive?.preview, col => col.child(this.renderComposer(t, active, entry, cx)))
        );
    } finally {
      this.frameSnapshot = null;
    }
  }
}
