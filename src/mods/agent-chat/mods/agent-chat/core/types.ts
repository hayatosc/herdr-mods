import { isRecord } from "../../../../../shared/decode.ts";
import type { Parsed, SessionInfo, Telemetry } from "../screen/types.ts";
export type Range = { start: number; end: number };
export type Storage = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
};
export type Step = { label: string; status: string };
export type Output = { status: string; text?: string; ref?: string; length?: number };
export type Page = { ref: string; offset: number; length: number; size: number; text: string };
export type Activity = {
  kind: string;
  title: string;
  detail?: string | null;
  category?: string;
  steps?: Step[];
  patch?: { added: number; removed: number; lines: string[]; hidden: number; file?: string };
  result?: Output;
};
export type Overview = { ref: string; length: number; counts: Record<string, number>; failed: number; rejected: number };
export type ActivityPage = Omit<Page, "text"> & { items: Activity[] };
export type ActivityGroup = { kind: "activities"; items: Activity[]; overview?: Overview };
export type Question = {
  id: string;
  text: string;
  description?: string;
  options: { label: string; description: string }[];
  answers?: string[];
};
export type Questions = { kind: "questions"; questions: Question[]; pending: boolean; async: boolean; prompt?: string };
export type Block = { kind: "markdown" | "proposal"; text: string } | ActivityGroup | Questions | { kind: "plan"; steps: Step[] };
export type Message = {
  model?: string;
  id: string;
  role: string;
  text?: string;
  blocks?: Block[];
  timestamp?: string | number | null;
  attachments?: number;
  duration?: string | null;
  durationMs?: number;
  optimistic?: boolean;
  queued?: boolean;
  expires?: number;
};
export type Receipt = {
  id: string;
  at: number;
  text: string;
  occurrence: number;
  terminalTurn?: number;
  piDelivered?: true;
  sessionId?: string | null | undefined;
  after?: Message | undefined;
  afterOccurrence?: number;
  echoedIn?: string;
};
export type Position = {
  sessionId: string;
  messageId: string;
  sourceId?: string;
  within: number;
  height: number;
  viewport: number;
  layoutRevision: number;
};
export type Screen = {
  parsed: Parsed;
  piDelivery?: string | undefined;
  columns?: number | undefined;
  copilotStatusLine?: boolean;
  selectingSession?: boolean;
  turn: number | null;
  status: string | null;
  epoch: string;
  rawText: string;
  error: string | null;
  controlScreen: string | null;
};
export type Lookup = {
  agent?: string | null;
  termMeta?: { fgArgv: string[]; fgName: string | null; launchCwd: string | null };
  cwd?: string;
  pid?: number | null;
  conversationHint?: string | null;
  visibleTurn?: Parsed["meta"]["visibleTurn"];
  copilotCommand?: string[] | undefined;
  openCodeEnd?: Parsed["meta"]["openCodeEnd"];
  openCodeHistory?: string[] | undefined;
  openCodeStreaming?: boolean;
  fingerprint?: string[];
  screenText?: string;
  spreadPiScreen?: boolean;
  piResumed?: boolean | undefined;
  piTree?: boolean | undefined;
  piInfo?: Parsed["meta"]["piInfo"];
  selectedSessionId?: string | null;
  lastResolvedSession?: string | null;
  progressSource?: unknown;
  progressRev?: unknown;
  prevRev?: unknown;
  prevSessionId?: string | null;
  prevSessionPath?: string | null;
  keepPrevOnStreaming?: boolean;
  allowDelta?: boolean;
  maxTurns?: number;
  createdMs?: number | null;
  resetAt?: number | undefined;
  clearedSessions?: string[] | undefined;
  watch?: { paths: string[] | null; sig: unknown; timeoutMs: number } | undefined;
  feed?: { key: string; id: string; seconds: number };
  searchHistory?: unknown;
  outputPage?: unknown;
  activityPage?: { sessionId: string; messageId: string; block: number; ref: string; offset: number };
  verifyProject?: boolean;
  noSession?: boolean;
  ambiguous?: boolean;
};
type Member = { name: string; status: string; detail?: string };
type Goal = {
  objective: string;
  total?: number;
  done?: number;
  status: string;
  skipped?: number;
  usage?: string;
  reason?: string;
  tasks?: { title: string; current?: boolean; status: string; depth?: number }[];
  verify?: string;
  current?: string;
};
type Progress = {
  progress?: { goal?: Goal; members?: Member[] } | null | undefined;
  legacyGoal?: Goal | undefined;
  syncMembers?: Member[] | undefined;
  candidates?: unknown[] | undefined;
  worktreeRoot?: string | null | undefined;
  hasEarlier?: boolean | undefined;
  firstUser?: unknown;
};
export type Result = SessionInfo &
  Progress & {
    ok: boolean;
    error?: string;
    stateDir?: string;
    watchPaths?: string[];
    watchSig?: unknown;
    idle?: boolean;
    needsRead?: boolean;
    copilotStatusLine?: boolean;
    unchanged?: boolean;
    noSession?: boolean;
    ambiguous?: boolean;
    sessionId?: string | null;
    sessionPath?: string | null;
    sessionDir?: string | null;
    title?: string | null;
    rev?: unknown;
    historyRev?: unknown;
    progressRev?: unknown;
    progressSource?: unknown;
    messages?: Message[];
    delta?: boolean;
    dropHead?: number;
    keepCount?: number;
    keepBlocks?: number;
    outputPage?: Page;
    activityPage?: ActivityPage;
  };
export type Session = Progress & {
  raw: SessionInfo & { messages?: Message[]; candidates?: unknown[] | undefined };
  id: string | null;
  path: string | null;
  dir: string | null;
  rev: unknown;
  historyRev: unknown;
  progressRev?: unknown;
  progressSource?: unknown;
  title: string | null;
  messages: Message[];
  processId: number | null;
  pane: string | null;
  restored?: boolean;
};
export type Entry = Progress &
  Telemetry & {
    source: string;
    sideChat?: boolean;
    rawText: string;
    status: string | null;
    termParsed: Parsed | null;
    error: string | null;
    epoch: number;
    sessionId: string | null;
    sessionPath?: string | null;
    sessionDir?: string | null;
    sessionRev?: unknown;
    historyRev?: unknown;
    sessionTitle: string | null;
    sessionMessages: Message[];
    messages: Message[];
    sessionLookup?: Lookup | null;
    processId?: number | null;
    historyPane?: string | null;
    sessionError?: string | null;
    pendingHistory?: boolean;
  };

export function validMessages(value: unknown): value is Message[] {
  return (
    Array.isArray(value) &&
    value.every(
      (row) => isRecord(row) && typeof row.id === "string" && typeof row.role === "string" && (!row.blocks || Array.isArray(row.blocks)),
    )
  );
}
export function isResult(value: unknown): value is Result {
  return (
    isRecord(value) &&
    (typeof value.ok === "boolean" || value.idle === true) &&
    (!("messages" in value) || validMessages(value.messages)) &&
    (!value.watchPaths || (Array.isArray(value.watchPaths) && value.watchPaths.every((p) => typeof p === "string")))
  );
}
