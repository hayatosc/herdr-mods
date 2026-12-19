import type { ComposerState } from "../mods/agent-chat/chat/composer-state.ts";
import type { PastedImage } from "../mods/agent-chat/chat/clipboard-images.ts";
import type { Range, Lookup, Receipt } from "../mods/agent-chat/core/types.ts";
import type { Parsed, Picker } from "../mods/agent-chat/screen/types.ts";
export type Target = {
  address: string;
  app?: string;
  status?: string | null;
  processId?: number;
  seq?: number;
  turn?: number;
  cwd?: string;
  rows?: number;
  program?: object;
  [key: string]: unknown;
};
export type Payload = Lookup & { feed?: { id: string; key: string } };
export type Task = (cx: object) => Promise<void>;
export type Tick = (cx: object) => void;
type Row = { id: string; blocks: { text: string }[] };
export type Conv = {
  address: string;
  agentKey: string | null;
  alive: boolean;
  epoch: number;
  turnLimit: number;
  receipts: object[];
  sending: { start: number; delayed: boolean } | null;
  sessionCheck: { screenRead: boolean } | null;
  checkResumedScreen: (view: string | null) => void;
  compactHistory: () => void;
  lastResolvedSession: string | null;
  lookup: Lookup | null;
  sessionError: string | null;
  session: ({ id: string; messages: object[] } & Record<string, unknown>) | null;
  watch: object;
  lane: Record<string, boolean>;
  screenRead: { key: string | null };
  viewTrust: { checkedAt: number; usable: () => boolean; record: (matches: boolean) => boolean };
  screen: { rawText: string; parsed: Parsed };
  reset: { clearedSessions: Set<string>; turn: number };
  startOver: (turn: number, baseline: string[]) => void;
  clear: (reset: object | null) => void;
  get entry(): {
    messages: Row[];
    sessionId: string | null;
    source: string;
    error: string | null;
    sessionError?: string | null;
    pendingHistory?: boolean;
  };
  set entry(entry: object | null);
};
export type Sync = {
  lookupFor: (conv: Conv, target: Target, force: boolean) => Lookup;
  applySession: (conv: Conv, target: Target, lookup: Lookup, result: object, cx: object) => string;
  applyScreen: (conv: Conv, target: Target, read: object, control: object | null, cx: object) => void;
  requestRead: (conv: Conv, cx: object, force?: boolean) => void;
  prefetch: (conv: Conv, target: Target, cx: object) => Promise<void>;
  pollScreen: (conv: Conv, target: Target, cx: object) => void;
  fetchAndApply: (conv: Conv, cx: object, watch: boolean) => Promise<string>;
  readOnce: (conv: Conv, cx: object) => void;
  runLane: (conv: Conv, cx: object) => void;
};
export type SyncModule = {
  controlEpoch: (target: Target) => string;
  pendingBlockedRequest: (target: Target, entry: Conv["entry"]) => boolean;
  ConversationSync: new (
    host: { terminalRows: (addr: string, from: number, count: number) => unknown; hc: (args: string[]) => unknown; readTextFile: unknown },
    hooks: { target: (c: Conv) => Target | null; visible: () => boolean; changed: (c: Conv, cx: object, kind: string) => void },
  ) => Sync;
};
export type ConversationModule = {
  Conversation: new (target: Target) => Conv;
  liveLineChanged: (prev: object, next: object) => boolean;
  visibleControlsChanged: (prev: object, next: object) => boolean;
  mergeSessionMessages: (prev: object | null, next: object, rev: unknown) => Row[] | null;
};
type Editor = {
  value: () => string;
  set_value: (v: string) => void;
  selected_range: () => Range;
  set_selected_range: (r: Range) => void;
  emit: (name: string, cx: object) => void;
  events: Map<string, (e: object, cx: object) => void>;
};
export type NativeChat = {
  pendingSlash: { address: string; value: string } | null;
  store: { sync: (target: Target) => { conv: Conv }; get: (address: string) => Conv | null };
  sync: Sync;
  currentAddress: string;
  syncHarness: (target: Target | null) => boolean;
  switchTarget: (address: string | null, cx: object) => void;
  saveCurrentDraft: () => void;
  syncDraftSession: (cx: object, replaced?: boolean) => void;
  commandBusy: (address: string) => boolean;
  openCommands: (active: Target) => string | undefined;
  bodyWidth: number;
  bodyHeight: number;
  zoom: number;
  viewportHeight: number;
  handleViewportSizeChange: (size: { width: number; height: number }, cx: object) => void;
  renderSuggestions: (theme: object, draft: object, items: object[], loading: boolean, error?: string) => unknown;
  readonly compactHeader: boolean;
  paused: boolean;
  composerFocused: boolean;
  stickToBottom: boolean;
  sendSerial: number;
  answer: { editor: Editor };
  answerEditor: Editor;
  get composer(): Editor;
  set composer(value: Partial<Editor>);
  draftStore: ComposerState;
  rawChoices: ComposerState;
  listenForCommands: (cx: object) => void;
  close: () => void;
  rawOwner: (target: Target) => string;
  sendErrors: Map<string, string>;
  sendingTo: Set<string>;
  attachingTo: Map<string, object>;
  fileIndexes: Map<string, object>;
  messageTarget: object | null;
  blockedReply: Target | null;
  frameSnapshot: object | null;
  outputReader: object | null;
  init: (props: object, cx: object) => void;
  render: (cx: object) => unknown;
  renderComposer: (theme: object, target: Target, entry: object | null, cx: object) => unknown;
  renderEmptyState: (theme: object, target: Target, entry: object | null) => unknown;
  renderUserBubble: (theme: object, address: string, row: object) => unknown;
  renderPickerCard: (theme: object, target: Target, picker: Omit<Picker, "lines"> & { lines?: string[] }) => unknown;
  renderSavedOutput: (theme: object, address: string, message: string, block: number, item: number, result: object, key: string) => unknown;
  prepareActivityReaders: (conv: Conv) => void;
  renderActivityGroup: (
    theme: object,
    address: string,
    message: string,
    block: number,
    group: object,
    key: string,
    rowId: string,
  ) => unknown;
  renderQuestions: (theme: object, target: Target, key: string, block: object, latest: boolean) => unknown;
  resolveActiveTarget: () => { active: Target | null; tabPanes?: Target[]; activeTabId?: string | null };
  buildTargetRecord: (addr: string) => Target | null;
  entryOf: (addr: string) => { sessionId: string | null; sessionRev: unknown; messages: Row[]; termParsed: Parsed; source: string };
  waitingForChoice: (active: Target) => boolean;
  focusChoice: (active: Target | null) => boolean;
  checkingAgentChild: (active: Target | null, cx: object) => boolean;
  preferredChild: (active: Target | null) => string;
  selectSplitPane: (tab: string, addr: string) => void;
  switchStack: (command: string, cx: object) => void;
  syncFilesPanel: (active: Target, cx: object) => void;
  scheduleStackSync: (stack: object, active: Target | null, cx: object) => void;
  handleCommand: (cmd: string, cx: object) => void;
  handleMenuAction: (action: string, target: Target, cx: object, fromMenu?: boolean, requested?: string | null) => boolean;
  resumeCompletion: (index: object, cx: object) => void;
  isChatShown: () => boolean;
  focusEditor: () => void;
  syncControlFocus: (active: Target | null, available: boolean, cx: object, confirmedSplit?: boolean) => void;
  openUnderlyingTerminal: (active: Target) => void;
  maybeMarkSeen: (active: Target, cx: object) => void;
  prefetchHidden: (cx: object) => void;
  pollInterval: (target: Target) => number;
  syncScroll: () => void;
  handleScrollWheel: (event: object, cx: object) => void;
  measureMessage: (key: string, size: object, cx: object) => void;
  handleRowSizeChange: (key: string, size: object, cx: object) => void;
  toggleSection: (keys: Set<string>, key: string, open: boolean, cx: object) => void;
  restorePosition: { messageId: string | null; within: number } | null;
  attachFiles: (target: Target, cx: object, paths?: string[] | "clipboard") => void;
  updateImages: (images: PastedImage[], cx: object) => void;
  appendContext: (text: string, cx: object, attachment?: boolean) => void;
  suggestions: (target: Target, draft: object, cx: object, refresh?: boolean) => { items: { name: string }[]; loading: boolean };
  composerControls: () => { hasText: boolean; draft?: object | null; shell?: boolean; slash?: boolean };
  renderedComposerControls?: ReturnType<NativeChat["composerControls"]>;
  syncAnswer: (target: Target, entry: object | null) => void;
  saveAnswer: () => void;
  slashTrigger: () => unknown;
  dispatchSlashCommand: (item: object, draft: string, active: Target, request: Target, cx: object) => void;
  sendMessage: (cx: object, request?: object) => void;
  promptReceipt: (addr: string, text: string) => Receipt;
  recordSentPrompt: (addr: string, text: string, cx: object, receipt: object) => void;
  ownsPromptReceipt: (addr: string, receipt: object) => boolean;
  verifiedAction: (request: Target, action: object, cx: object | null) => Promise<unknown>;
  actionSnapshot: (target: Target, prompt?: object) => Target & { foregroundProgram?: string };
  sendQuickApproval: (cx: object, request: Target, key: string) => void;
  runUserAction: (cx: object, request: Target, action: object) => void;
  dismissPicker: (target: Target, cx: object) => void;
  mentionTrigger: () => { start: number; end: number; query: string; slash?: boolean } | null;
};
