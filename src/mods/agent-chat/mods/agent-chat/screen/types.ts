export type Choice = {
  text: string;
  selected: boolean;
  current?: boolean;
  ordinal?: number;
  lineIndex?: number | undefined;
  provider?: string | null;
  description?: string;
  available?: boolean;
  group?: string;
};
export type Picker = {
  kind?: string;
  title?: string | null;
  lines: string[];
  options: Choice[];
  selectedOptionIdx: number;
  confirmKey?: string | null;
  position?: number | null;
  total?: number | null;
  cancelLabel?: string | null;
  notice?: string | null | undefined;
  currentLabel?: string;
  searchQuery?: string | undefined;
  adjustment?: string | null | undefined;
  multipleFields?: boolean;
  details?: string[];
};
export type Dialog = { start: number; picker: Picker; privateFields?: boolean; sideChat?: boolean };
import type { modelMenu } from "./model-picker.ts";
export type MenuBuilder = typeof modelMenu;
export type Prompt = {
  sideChat?: boolean | undefined;
  approvalKind?: string | null | undefined;
  approvalLines: string[];
  approvalContext?: string | null | undefined;
  picker?: Picker | null | undefined;
};
export type RequestOption = { label: string; lineIndex: number; endLineIndex?: number; ordinal: number | null; key: string | null };
export type Control = { key?: string; label: string; lineIndex?: number | undefined; endLineIndex?: number; index?: number };
export type Telemetry = {
  model?: string | null | undefined;
  modelProvider?: string | null;
  activeModel?: string | null | undefined;
  context?: string | null | undefined;
  sessionUsage?: { value: string; model: string | null; provider: string | null } | null;
};
export type SessionInfo = {
  model?: string | null | undefined;
  provider?: string | null;
  modelId?: string | null;
  context?: string | null | undefined;
};
export type Metadata = Prompt &
  Telemetry & {
    agentKind: string;
    activity: string | null;
    conversationHint: string | null;
    fingerprint: string[];
    statusKind: string | null;
    rawClean: string;
    fresh?: boolean;
    sideChat?: boolean | undefined;
    outputPreview?: string;
  };
export type ParseOptions = {
  agentKey?: string;
  status?: string | null;
  statusKind?: string | null | undefined;
  sentPrompts?: (string | { text: string })[];
  expectPicker?: boolean | undefined;
  beforeReset?: string[] | null | undefined;
  detectRequests?: boolean;
};
export type Activity = { kind: string; title: string; detail: string | null };
export type Assistant = { id: string; role: "assistant"; markdown: string; activities: Activity[]; duration: string | null };
export type Parsed = {
  controlEpoch?: string;
  controlScreen?: string | null;
  retryControls?: boolean;
  messages: (Assistant | { id: string; role: "user"; text: string })[];
  meta: Metadata;
};
