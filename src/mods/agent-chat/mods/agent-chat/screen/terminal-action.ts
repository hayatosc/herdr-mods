import {
  isShellOrEditor,
  justCompleted,
  matchesGrid,
  normalizeScreen,
  readScreen,
  sendText,
  messageRecipient,
  type Recipient,
  type TerminalCommand,
} from "../../../../../shared/terminal-io.ts";
import { openCodeInterruptHint, terminalEditor } from "../../../../../shared/terminal-editor.ts";
import { selectedCommand } from "./command-draft.ts";
import { parseTerminalOutput, terminalResetBaseline } from "./terminal-parser.ts";
import { detectFirstClassAgent, foregroundProgram } from "../agents/agent-detect.ts";
import { terminalLauncher, windowsAgent, type Launcher, type agentOwner } from "../../../../../shared/terminal-owner.ts";
import { grokWindowsText } from "../../../../../shared/grok-editor.ts";
import { canDismissGrokSuggestion, checkCommandAvailability, clearCommand, hcKey, menuCommand, SLASH_COMMAND } from "../chat/slash.ts";
import {
  hasAnswerField,
  isClaudeRequest,
  isPiRequest,
  piCountdown,
  requestControls,
  requestIdentity,
  requestMenu,
  requestMenuIdentity,
} from "./terminal-request.ts";

import type { Choice, Picker, Prompt, Metadata, RequestOption } from "./types.ts";
import { field, isRecord, parseResponse, text } from "../../../../../shared/decode.ts";
export type Request = {
  address: string;
  app: string | null;
  agentKey?: string | null;
  foregroundProgram?: string | null;
  windowsGrok?: boolean;
  child?: { pid: number; launcher: Launcher };
  pid?: number | null | undefined;
  createdMs?: number | null | undefined;
  turn?: number | null | undefined;
  state?: string | null | undefined;
  statusMs?: number | null;
  identity?: string | null | undefined;
  sessionId?: string | null | undefined;
  sessionSlot?: number | undefined;
  copilotStatusLine?: boolean | undefined;
  sessionlessEpoch?: number | undefined;
  viewStatusMs?: number | null | undefined;
  prompt?: Prompt | null;
  expectPicker?: boolean;
  beforeReset?: string[] | null | undefined;
};
type GrokDismissal = { hash: number; reads: number };
export type Action = { queued?: boolean; recoverFromError?: boolean; beforeSubmit?: (() => void) | undefined } & (
  | { kind: "interrupt" }
  | { kind: "clear-command" }
  | {
      kind: "confirm-command";
      name: string;
      attached?: boolean;
      previous?: string | undefined;
      state: string | null;
      retries: number;
      until: number;
    }
  | { kind: "pi-latest" }
  | { kind: "message" | "reply"; text: string; piFollowReads?: number; grokDismissal?: GrokDismissal }
  | { kind: "grok-command"; grokDismissal?: GrokDismissal }
  | { kind: "key" | "page"; key: string }
  | { kind: "option" | "request-option"; index: number }
  | { kind: "confirm-interrupt"; retries: number; clipped: boolean }
  | { kind: "confirm-option"; option: Choice; retries: number }
  | { kind: "verify-request-option"; identity: string; option: RequestOption; retries: number }
);
export function confirmCommand(
  name: string,
  state: string | null,
  options: { attached?: boolean; beforeSubmit?: (() => void) | undefined; previous?: string | undefined } = {},
): Action {
  return { kind: "confirm-command", name, state, retries: 5, until: Date.now() + (options.previous ? 2000 : 550), ...options };
}

type Result = { code: number; stdout: string; stderr?: string; commandOpen?: boolean; selectedQuestion?: Prompt };
export type ScreenPurpose = "source" | "compare" | "padded";
type Controls = {
  hc: TerminalCommand;
  claudeSuggestion?: (address: string, value: string) => Promise<boolean>;
  press?: (address: string, keys: string[]) => boolean;
  selected: (snapshot: Request) => boolean;
  current?: () => Request | null;
  identify: (app: string | null | undefined, argv?: string[]) => string;
  pause?: ((ms: number) => Promise<unknown>) | null;
  core?: (address: string) => unknown;
  owner?: (address: string, launcher: Launcher) => ReturnType<typeof agentOwner>;
  screen?: (address: string, purpose: ScreenPurpose) => string | null;
};
function decodeCore(raw: unknown) {
  if (!isRecord(raw)) return null;
  const fg = isRecord(raw.foreground) ? raw.foreground : null;
  const source = fg ?? raw;
  const argv = Array.isArray(source.argv) ? source.argv.filter((a): a is string => typeof a === "string") : [];
  const status = isRecord(raw.status)
    ? { app: text(raw.status.app), state: text(raw.status.state), kind: text(raw.status.kind) || null }
    : null;
  return {
    ...raw,
    pid: raw.pid,
    created_ms: raw.created_ms,
    cols: typeof raw.cols === "number" ? raw.cols : undefined,
    identity: raw.identity,
    status_ms: raw.status_ms,
    turn: raw.turn,
    argv,
    status,
    foreground: fg ? { name: text(fg.name), pid: fg.pid, argv } : null,
  };
}
export const STILL_WORKING = "The agent is still working. Open Terminal to check its interrupt shortcut.";
const changed = () => new Error("The terminal or prompt changed. Review the refreshed conversation and try again.");
const clean = (text: unknown) => String(text ?? "").trim();

function samePiTitle(shown?: string | null, fresh?: string | null) {
  if (shown === fresh) return true;
  const before = piCountdown(shown),
    now = piCountdown(fresh);
  return before && now && before.title === now.title && now.seconds <= before.seconds;
}

function samePickerTitle(shown: Picker, fresh: Picker) {
  return shown.kind === "pi-choice" && fresh.kind === "pi-choice" ? samePiTitle(shown.title, fresh.title) : shown.title === fresh.title;
}

function pickerContent(picker: Picker) {
  if (picker.kind)
    return JSON.stringify([
      picker.kind,
      picker.total,
      picker.pages,
      picker.notice,
      picker.searchQuery,
      picker.inputHash,
      picker.selectedCommand,
      picker.options.map((o) => [o.ordinal, o.provider, o.text, o.current, o.description, o.group, o.available]),
    ]);
  const options = new Map(picker.options.map((option) => [option.lineIndex, option.text]));
  return JSON.stringify([picker.lines.map((line, i) => clean(options.get(i) ?? line)), picker.options.map((option) => clean(option.text))]);
}

function sameModelOption(left: Choice | undefined, right: Choice | undefined) {
  return (
    left &&
    right &&
    left.text === right.text &&
    left.provider === right.provider &&
    left.ordinal === right.ordinal &&
    left.group === right.group
  );
}

export function pickerPageSteps(picker: Picker | null | undefined, direction: string) {
  if (!picker || (direction !== "up" && direction !== "down")) return 0;
  if (picker.kind === "codex") return picker.pages?.[direction] && pickerRowAvailable(picker, picker.selectedOptionIdx) ? 1 : 0;
  if (!["pi", "pi-choice"].includes(picker.kind ?? "")) return 0;
  const { position, total, selectedOptionIdx: cursor, options } = picker;
  if (position == null || total == null || !Number.isSafeInteger(position) || !Number.isSafeInteger(total) || !options?.[cursor]?.selected)
    return 0;
  const first = position - cursor,
    last = first + options.length - 1;
  if (first < 1 || last > total) return 0;
  if (direction === "up") return first > 1 ? Math.min(options.length, position - 1) : 0;
  return last < total ? Math.min(options.length, total - position) : 0;
}

export function pickerRowAvailable(picker: Picker | null | undefined, index: number) {
  const option = picker?.options?.[index];
  if (
    !picker ||
    !option ||
    option.available === false ||
    !picker.options[picker.selectedOptionIdx]?.selected ||
    picker.options.filter((row) => row.selected).length !== 1
  )
    return false;
  // Generic selectors use the exact row position and grid. In a scrolling
  // catalog the same truncated model name may identify multiple options.
  return !picker.kind || picker.options.filter((row) => sameModelOption(option, row)).length === 1;
}

export function isInfoPanel(picker: Picker | null | undefined) {
  return ["grok-info", "grok-suggestion", "copilot-help", "copilot-command", "copilot-history", "command-panel"].includes(
    picker?.kind ?? "",
  );
}

export function canInterrupt(prompt: Prompt | null | undefined) {
  return (
    !prompt?.sideChat && !prompt?.approvalKind && !prompt?.approvalLines.length && (!prompt?.picker || Boolean(prompt.picker.terminalInput))
  );
}

function idlePicker(prompt: Prompt | null | undefined, state: string | null | undefined) {
  if ((state === "idle" || state === "done") && prompt?.picker && !prompt.approvalKind && !prompt.approvalLines.length && !prompt.sideChat)
    return prompt.picker;
}

export function grokSuggestion(prompt: Prompt | null | undefined, state: string | null | undefined) {
  const picker = idlePicker(prompt, state);
  if (picker?.kind === "grok-suggestion") return picker.inputHash;
}

export function unfinishedCommand(prompt: Prompt | null | undefined, state: string | null | undefined) {
  const picker = idlePicker(prompt, state);
  if (picker?.cancelKey === "ctrl+u" || picker?.kind === "copilot-command" || picker?.terminalInput) return picker.inputHash;
}

export function promptDismissKey(prompt: Prompt | null | undefined, state: string | null) {
  if (!prompt) return null;
  if (prompt.picker && !prompt.approvalLines?.length) {
    return (prompt.picker.selectedOptionIdx >= 0 || typeof prompt.picker.searchQuery === "string" || isInfoPanel(prompt.picker)) &&
      prompt.picker.cancelLabel
      ? "escape"
      : null;
  }
  if (
    !prompt.approvalKind ||
    (state !== "blocked" &&
      !isClaudeRequest(prompt.approvalKind) &&
      !isPiRequest(prompt.approvalKind) &&
      !["codex-answer", "codex-decision"].includes(prompt.approvalKind))
  )
    return null;
  // Esc can also reject a grant or interrupt a turn. Only the explicit
  // Cancel/Go back action may handle a keyboard dismissal of the chat card.
  return (
    requestControls(prompt.approvalKind, prompt.approvalLines ?? []).find(
      (row) => row.lineIndex == null && ["Cancel", "Go back"].includes(row.label),
    )?.key ?? null
  );
}

function actionArgs(request: Request, action: Action, state: string | null, fresh: Metadata, agent: string): string[] | null {
  const addr = request.address;
  const shown = request.prompt;
  if (action.kind === "pi-latest") {
    if (agent !== "pi" || !shown?.piScrolled || state === "blocked" || fresh.picker || fresh.approvalLines.length) throw changed();
    return fresh.piScrolled ? ["keys", addr, "ctrl+end"] : null;
  }
  if (action.kind === "interrupt") {
    if (agent === "claude" && state == null && shown?.claudeInterrupt && fresh.claudeInterrupt) return ["keys", addr, "escape"];
    if (shown?.piShell) {
      if (
        agent !== "pi" ||
        !shown.piShell.command ||
        fresh.piShell?.command !== shown.piShell.command ||
        fresh.picker ||
        fresh.approvalLines.length
      )
        throw changed();
      return ["keys", addr, "escape"];
    }
    if (state !== "working") throw changed();
    // Herdr sends Escape by default. Both fullscreen clients bind cancellation to Ctrl+C.
    return agent === "copilot" || agent === "grok" ? ["keys", addr, "ctrl+c"] : ["interrupt", addr];
  }
  if (action.kind === "message") {
    // A message during a turn goes to the harness, which queues or steers it itself.
    if (state && !["idle", "done", "error", "working"].includes(state ?? "")) throw changed();
    if (fresh.picker || fresh.approvalLines.length) throw changed();
    checkCommandAvailability(agent, state, action.text);
    if (fresh.piShell && action.text.trimStart().startsWith("!"))
      throw new Error("A shell command is already running. Your draft is saved.");
    return ["send", ...(state === "idle" ? ["--if", "idle"] : []), "--", addr, action.text];
  }
  if (!shown) throw changed();
  if (shown.picker && !shown.approvalLines?.length) {
    const picker = fresh.picker;
    if (
      !picker ||
      fresh.approvalLines?.length ||
      !samePickerTitle(shown.picker, picker) ||
      pickerContent(shown.picker) !== pickerContent(picker) ||
      shown.picker.cancelKey !== picker.cancelKey ||
      shown.picker.confirmKey !== picker.confirmKey
    )
      throw changed();
    if (action.kind === "clear-command" && picker.cancelKey === "ctrl+u" && picker.inputHash != null) return clearCommand(addr, agent);
    if (picker.kind === "sign-in" || picker.kind === "terminal-only") throw changed();
    if (isInfoPanel(picker) && (action.kind !== "key" || action.key !== "escape")) throw changed();
    if (action.kind === "key" && action.key === "escape") {
      if (!picker.cancelLabel || picker.cancelLabel !== shown.picker.cancelLabel) throw changed();
      if (picker.kind === "copilot-command") return clearCommand(addr, agent);
      if (picker.cancelKey) return ["keys", addr, picker.cancelKey];
    }
    if (action.kind === "key" && ["left", "right", "tab"].includes(action.key)) {
      if (
        !["antigravity", "claude"].includes(picker.kind ?? "") ||
        !picker.adjustment ||
        picker.adjustment !== shown.picker.adjustment ||
        (action.key === "tab" && !picker.multipleFields) ||
        picker.selectedOptionIdx !== shown.picker.selectedOptionIdx ||
        JSON.stringify(picker.details) !== JSON.stringify(shown.picker.details)
      )
        throw changed();
      return ["keys", addr, action.key];
    }
    if (action.kind === "page") {
      const steps = pickerPageSteps(picker, action.key);
      if (!steps || shown.picker.position !== picker.position || shown.picker.selectedOptionIdx !== picker.selectedOptionIdx)
        throw changed();
      if (picker.kind === "codex") return ["keys", addr, "page" + action.key];
      return ["keys", addr, ...Array(steps).fill(action.key)];
    }
    if (action.kind === "option") {
      const index = action.index;
      if (!Number.isInteger(index) || !pickerRowAvailable(picker, index)) throw changed();
      if (picker.kind === "copilot-permissions") return ["keys", addr, String(picker.options[index]?.ordinal)];
      const delta = index - picker.selectedOptionIdx;
      if (!delta && picker.kind !== "antigravity" && JSON.stringify(picker.details) !== JSON.stringify(shown.picker.details))
        throw changed();
      if (picker.kind === "antigravity") return delta ? ["keys", addr, ...Array(Math.abs(delta)).fill(delta < 0 ? "up" : "down")] : null;
      const horizontal = ["claude-effort", "antigravity-effort"].includes(picker.kind ?? "");
      const move = horizontal ? (delta < 0 ? "left" : "right") : delta < 0 ? "up" : "down";
      return ["keys", addr, ...Array(Math.abs(delta)).fill(move), picker.confirmKey || "enter"];
    }
    if (
      action.kind !== "key" ||
      !["up", "down", "enter", "escape"].includes(action.key) ||
      (action.key === "enter" &&
        (picker.selectedOptionIdx !== shown.picker.selectedOptionIdx ||
          !pickerRowAvailable(picker, picker.selectedOptionIdx) ||
          JSON.stringify(picker.details) !== JSON.stringify(shown.picker.details)))
    )
      throw changed();
    return ["keys", addr, action.key === "enter" ? picker.confirmKey || "enter" : action.key];
  }
  if (!fresh.approvalKind) throw changed();
  const native =
    isClaudeRequest(fresh.approvalKind) ||
    isPiRequest(fresh.approvalKind) ||
    ["opencode-permission", "codex-answer", "codex-question", "codex-decision"].includes(fresh.approvalKind);
  const id = requestIdentity(shown);
  if ((!native && state !== "blocked") || !id || id !== requestIdentity(fresh)) throw changed();
  if (
    (fresh.approvalKind === "pi-answer" || fresh.approvalKind === "pi-input") &&
    !samePiTitle(shown.approvalLines[0], fresh.approvalLines[0])
  )
    throw changed();
  if (action.kind === "reply" && (fresh.approvalKind === "unknown" || hasAnswerField(fresh))) {
    return ["send", "--force", "--", addr, action.text];
  }
  if (
    action.kind !== "key" ||
    typeof action.key !== "string" ||
    !requestControls(fresh.approvalKind, fresh.approvalLines).some((item) => item.key === action.key)
  )
    throw changed();
  // OpenCode hides the cursor in plain text. Reselecting the field restores
  // its saved choice so a digit cannot start editing the empty custom row.
  if (fresh.approvalKind === "opencode-question" && /^[1-9]$/.test(action.key)) return ["keys", addr, "right", "left", action.key];
  // Some TUIs accept y/n immediately. Extra Enter would act on the following
  // screen. Line-buffered prompts have a separate, revalidated Enter action.
  return ["keys", addr, action.key];
}

function successful(result: Result) {
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Could not read the terminal").trim());
  return result.stdout;
}

async function coreSnapshot(controls: Pick<Controls, "core" | "hc">, address: string): Promise<unknown> {
  const local = controls.core?.(address);
  if (local) return local;
  return parseResponse(successful(await controls.hc(["get", address, "--json"])), "terminal");
}

async function presentScreen(controls: Pick<Controls, "screen" | "hc">, address: string) {
  const local = controls.screen?.(address, "source");
  if (local?.trim()) return local;
  // The transcript includes history; only the present screen can authorize
  // a key. A closed picker may still be visible in the scrollback.
  const result = await readScreen(controls.hc, address);
  if (result.error) throw new Error(result.error);
  return result.text;
}

export function resolveActionRequest(request: Request | null, action: Action, controls: Pick<Controls, "current" | "selected">): Request {
  if (!request) throw changed();
  if (controls.selected(request)) return request;
  if (
    action.kind !== "message" ||
    action.queued ||
    /^[!/]/u.test(action.text.trimStart()) ||
    request.prompt ||
    (!request.sessionId && request.sessionlessEpoch == null)
  )
    throw changed();
  const current = controls.current?.();
  if (!current || !justCompleted(request, current)) throw changed();
  // Only the turn may advance. Keep the original destination and read the new screen before any write.
  const completed = { ...request, turn: current.turn, state: current.state, viewStatusMs: current.viewStatusMs };
  if (!controls.selected(completed)) throw changed();
  return completed;
}

// `selected` resolves the view's exact split (including a local override).
// Capture the screen and foreground again before writing any keys. Run the
// final selection check and the write in the same synchronous continuation.
// `controls.core` / `controls.screen` serve those snapshots in-process.
export async function sendVerifiedAction(snapshotRequest: Request | null, action: Action, controls: Controls): Promise<Result> {
  const { hc, selected, identify, pause } = controls;
  const request = resolveActionRequest(snapshotRequest, action, controls);
  const launcher = request.child?.launcher ?? (request.foregroundProgram === null ? terminalLauncher(request.agentKey, request.pid) : null);
  const owner = launcher && controls.owner ? await controls.owner(request.address, launcher) : null;
  const clear =
    action.kind === "clear-command" ||
    (action.kind === "key" && action.key === "escape" && request.prompt?.picker?.kind === "copilot-command");
  const checkCore = action.kind === "confirm-command" || clear;
  const reader = checkCore ? { hc } : controls;
  const [snapshot, source] = await Promise.all([coreSnapshot(reader, request.address), presentScreen(reader, request.address)]);
  const core = decodeCore(snapshot);
  if (!core || source == null) throw new Error("Could not read the current terminal.");
  const observed = core.foreground ?? (core.status?.app === "codex" ? owner : null) ?? { name: core.argv?.[0], argv: core.argv };
  if (request.child) {
    const live = terminalLauncher(core.status?.app, core.foreground?.pid, core.foreground?.name, core.foreground?.argv);
    if (!live || live.kind !== launcher?.kind || live.app !== launcher.app || live.pid !== launcher.pid || request.child.pid !== owner?.pid)
      throw changed();
  }
  const foreground = request.child && owner ? owner : observed;
  const pid = core.foreground?.pid ?? core.pid;
  const state = core.status?.state ?? null;
  if (action.queued && (!core.status?.app || (!["idle", "done"].includes(state ?? "") && !(action.recoverFromError && state === "error"))))
    throw changed();
  if (
    !pid ||
    !request.pid ||
    pid !== request.pid ||
    (request.createdMs != null && core.created_ms !== request.createdMs) ||
    (request.identity != null && core.identity !== request.identity) ||
    (request.statusMs != null && core.status_ms != null && core.status_ms !== request.statusMs) ||
    isShellOrEditor(foreground.name || foreground.argv?.[0])
  )
    throw changed();
  if (request.turn != null && core.turn != null && request.turn !== core.turn) {
    if (!justCompleted(request, { turn: core.turn, state })) throw changed();
    const completed = resolveActionRequest(request, action, controls);
    if (completed.turn !== core.turn) throw changed();
    return sendVerifiedAction(completed, action, controls);
  }
  const reported = core.status?.app;
  const expected = request.agentKey || identify(request.app);
  if (request.foregroundProgram && request.foregroundProgram !== foregroundProgram(observed.name, observed.argv)) throw changed();
  const foregroundAgent = detectFirstClassAgent({ app: foreground.name }, { fgArgv: foreground.argv });
  if (request.agentKey && foregroundAgent && foregroundAgent !== expected) throw changed();
  const sameProcess = identify(foreground.name, foreground.argv) === expected;
  const withoutReport =
    action.kind === "message" ||
    action.kind === "confirm-command" ||
    request.prompt?.picker ||
    request.prompt?.approvalKind ||
    (action.kind === "interrupt" && expected === "claude" && core.foreground && request.prompt?.claudeInterrupt);
  const sameApp = reported
    ? identify(reported) === expected || (sameProcess && identify(reported) === identify(request.app))
    : withoutReport && sameProcess;
  if (!request.app || !sameApp || (!core.foreground && !sameProcess)) throw changed();
  const grid = expected === "opencode" && checkCore && controls.screen?.(request.address, "padded");
  const screen = grid && matchesGrid(grid, source) ? normalizeScreen(grid) : source;
  if (action.kind === "message" && !screen.trim() && detectFirstClassAgent({ app: expected }))
    throw new Error("The terminal is redrawing. Wait for the prompt and try again.");
  const parse = (value: string) =>
    parseTerminalOutput(value, {
      agentKey: expected,
      columns: core.cols,
      copilotStatusLine: request.copilotStatusLine,
      status: state,
      statusKind: core.status?.kind,
      expectPicker: request.expectPicker,
      beforeReset: request.beforeReset,
    }).meta;
  const fresh = parse(screen);
  if (expected === "codex" && (fresh.sideChat || request.prompt?.sideChat)) throw changed();
  if (request.sessionSlot != null && request.sessionSlot !== fresh.sessionSlot) throw changed();
  const nativeGrok = expected === "grok" && windowsAgent("grok", foreground.name, foreground.argv?.[0]);
  if (request.windowsGrok != null && request.windowsGrok !== nativeGrok) throw changed();
  // Windows Grok consumes Escape in the attached terminal's keyboard mode.
  const escape = () =>
    nativeGrok && controls.press?.(request.address, ["escape"]) ? { code: 0, stdout: "" } : hc(["keys", request.address, "escape"]);
  if (expected === "grok") {
    if (action.kind === "message" && !fresh.rawClean.trim()) throw changed();
  }
  if (expected === "grok" && request.sessionId && fresh.conversationHint && request.sessionId !== fresh.conversationHint) throw changed();
  const input = (value: string) =>
    terminalEditor(terminalResetBaseline(value), expected, {
      failed: state === "error",
      columns: core.cols,
      copilotStatusLine: request.copilotStatusLine,
    });
  const browse = action.kind === "grok-command";
  if (browse && expected !== "grok") throw changed();
  const editor = action.kind === "message" || browse ? input(screen) : null;
  const empty = (field: typeof editor) => field && !field.value && !field.shell && !field.partial && !field.signIn;
  const verifySuggestion = async (meta: Metadata, field: typeof editor) => {
    if (expected !== "claude" || !meta.picker?.terminalInput || !field?.value || field.shell || (state !== "done" && state !== "idle"))
      return;
    if (await controls.claudeSuggestion?.(request.address, field.value)) {
      meta.picker = null;
      field.value = "";
    }
  };
  if (expected === "claude" && editor?.value) await verifySuggestion(fresh, editor);
  // OpenCode can still have /agents selected for /new. Copilot can paint /move for /mo.
  if (action.kind === "confirm-command") {
    const copilot = expected === "copilot";
    if (
      state === "blocked" ||
      (state !== action.state && !(action.state === "done" && state === "idle" && request.turn != null && request.turn === core.turn)) ||
      !selected(request)
    )
      throw changed();
    const name = action.name;
    checkCommandAvailability(expected, state, name);
    const commandRow = (text: string, meta: Metadata) => {
      const field = input(text);
      if (
        !field ||
        field.shell ||
        field.partial ||
        field.signIn ||
        meta.sideChat ||
        meta.approvalLines.length ||
        meta.approvalKind ||
        (meta.picker && !["terminal-only", "copilot-command"].includes(meta.picker.kind ?? "")) ||
        (request.sessionSlot != null && request.sessionSlot !== meta.sessionSlot)
      )
        throw changed();
      // A row inferred from a column count cannot authorize Enter.
      const candidate = copilot
        ? meta.picker?.selectedCommand
        : field.reflowed
          ? undefined
          : selectedCommand(expected, terminalResetBaseline(text), field.start, name);
      return { value: field.value, candidate };
    };
    const field = commandRow(screen, fresh);
    const { candidate } = field;
    const suffix = field.value.slice(name.length);
    const usage = copilot && field.value.startsWith(name) && /^(?: \[[\w.|<>-]+\])+$/u.test(suffix);
    const exact = field.value === name || usage;
    const suggested = (copilot || expected === "grok") && field.value.startsWith(name) && field.value === candidate;
    const updating = copilot && (field.value === candidate || action.previous?.startsWith(field.value));
    if (!exact && !suggested && !name.startsWith(field.value) && !updating) throw changed();
    if (exact && candidate === name) {
      if (!action.attached) {
        action.beforeSubmit?.();
        return hc(["keys", request.address, "enter"]);
      }
      const view = controls.screen?.(request.address, "compare");
      if (!view) throw changed();
      if (view !== screen) {
        const shown = commandRow(view, parse(view));
        if (shown.value !== field.value || shown.candidate !== name) throw changed();
      }
      action.beforeSubmit?.();
      // A queued hc Enter can submit an edit typed after the command was checked.
      if (!controls.press?.(request.address, ["enter"])) throw changed();
      return { code: 0, stdout: "" };
    }
    if (pause && action.retries && Date.now() < action.until) {
      await pause(65);
      return sendVerifiedAction(request, { ...action, retries: action.retries - 1 }, controls);
    }
    if (exact || suggested) return { code: 0, stdout: "", commandOpen: true };
    throw new Error("The terminal did not display the full command. Check its editor before retrying.");
  }
  if (expected === "grok" && (action.kind === "message" || browse)) {
    const dismissal = action.grokDismissal;
    const hash = grokSuggestion(fresh, state);
    if (hash != null && !action.queued && !request.prompt && (browse || canDismissGrokSuggestion(action.text)) && pause) {
      // Minimal mode paints a typed prefix and its suggestion as a single string.
      // Escape removes only the suggestion. Read the live grid before and after that key.
      if (controls.screen || controls.core) {
        const live = { ...controls };
        delete live.screen;
        delete live.core;
        return sendVerifiedAction(request, action, live);
      }
      if (!selected(request)) throw changed();
      if (!dismissal) successful(await escape());
      else if (dismissal.hash !== hash || !dismissal.reads)
        throw new Error("Finish or clear the text in the Grok terminal. Your Chat draft is saved.");
      await pause(100);
      return sendVerifiedAction(request, { ...action, grokDismissal: { hash, reads: (dismissal?.reads ?? 4) - 1 } }, controls);
    }
    if ((dismissal || browse) && ((state !== "done" && state !== "idle") || !empty(editor))) throw changed();
    if (browse) {
      if (fresh.picker || fresh.approvalLines.length || fresh.approvalKind || !selected(request)) throw changed();
      return { code: 0, stdout: "" };
    }
  }
  if (
    action.kind === "message" &&
    (expected === "copilot" || (expected === "pi" && (!reported || action.piFollowReads != null))) &&
    !editor
  )
    throw changed();
  const interrupt = action.kind === "interrupt" || action.kind === "confirm-interrupt";
  if (interrupt && !canInterrupt(fresh)) throw changed();
  if (interrupt && expected === "opencode") {
    const hint = openCodeInterruptHint(screen.trimEnd().split("\n").at(-1) ?? "");
    if (state !== "working" || (fresh.picker && !hint) || !selected(request)) throw changed();
    // On a narrow grid the two hints can truncate to the same text, even after Escape.
    if (action.kind === "confirm-interrupt" && hint !== "armed" && !(hint === "clipped" && action.clipped)) {
      if (hint && action.retries && pause) {
        await pause(75);
        return sendVerifiedAction(request, { ...action, retries: action.retries - 1 }, controls);
      }
      throw changed();
    }
    if (hint) {
      const result = await controls.hc(["keys", request.address, "escape"]);
      if (hint === "armed" || action.kind === "confirm-interrupt" || result.code !== 0) return result;
      if (pause) await pause(hint === "clipped" ? 180 : 75);
      return sendVerifiedAction(request, { kind: "confirm-interrupt", retries: 2, clipped: hint === "clipped" }, controls);
    }
  }
  if (action.kind === "request-option" || action.kind === "verify-request-option") {
    const shown = request.prompt;
    const kind = fresh.approvalKind;
    if (!kind) throw changed();
    const menu = requestMenu(kind, fresh.approvalLines);
    if (!menu || !shown || (kind === "menu" && state !== "blocked") || !selected(request)) throw changed();
    if (menu.selectedIndex < 0) throw changed();
    const identity = requestMenuIdentity(fresh, menu);
    if (!identity) throw changed();
    if (action.kind === "request-option") {
      if (
        !Number.isInteger(action.index) ||
        requestIdentity(shown) !== requestIdentity(fresh) ||
        !requestControls(kind, fresh.approvalLines).some((row) => row.index === action.index)
      )
        throw changed();
      const delta = action.index - menu.selectedIndex;
      if (delta) {
        const option = menu.options[action.index];
        if (!option) throw changed();
        successful(await controls.hc(["keys", request.address, ...Array(Math.abs(delta)).fill(delta < 0 ? "up" : "down")]));
        if (pause) await pause(75);
        return sendVerifiedAction(request, { kind: "verify-request-option", option, identity, retries: 3 }, controls);
      }
    } else {
      if (action.kind !== "verify-request-option" || action.identity !== identity) throw changed();
      if (kind === "codex-question") {
        const previous = requestMenu(kind, shown.approvalLines);
        const labels = new Map(previous?.options.map((row) => [row.ordinal, row.label]));
        if (menu.options.some((row) => labels.has(row.ordinal) && labels.get(row.ordinal) !== row.label)) throw changed();
      }
      const target = menu.options.find((option) => option.ordinal === action.option.ordinal);
      if (!target || target.label !== action.option.label || target.key !== action.option.key) throw changed();
      if (target !== menu.options[menu.selectedIndex]) {
        if (!pause || !action.retries) throw changed();
        await pause(90);
        return sendVerifiedAction(request, { ...action, retries: action.retries - 1 }, controls);
      }
    }
    if (menu.confirmKey) return controls.hc(["keys", request.address, menu.confirmKey]);
    if (kind === "codex-question" && expected === "codex") return { code: 0, stdout: "", selectedQuestion: fresh };
    return { code: 0, stdout: "" };
  }
  if (action.kind === "confirm-option") {
    const picker = fresh.picker;
    const shown = request.prompt?.picker;
    if (
      !shown ||
      !picker ||
      picker.kind !== shown.kind ||
      !samePickerTitle(shown, picker) ||
      shown.total !== picker.total ||
      shown.searchQuery !== picker.searchQuery ||
      fresh.approvalLines.length ||
      !selected(request) ||
      (picker.kind !== "codex" && shown.confirmKey !== picker.confirmKey) ||
      ((!shown.kind ||
        ["codex-choice", "claude-choice", "claude-effort", "antigravity-effort", "opencode-variant", "grok-effort", "pi-thinking"].includes(
          picker.kind ?? "",
        )) &&
        pickerContent(shown) !== pickerContent(picker))
    )
      throw changed();
    const selectedOption = picker.options[picker.selectedOptionIdx];
    if (
      !pickerRowAvailable(picker, picker.selectedOptionIdx) ||
      !selectedOption ||
      !sameModelOption(action.option, selectedOption) ||
      (action.option.description ?? "") !== (selectedOption?.description ?? "") ||
      (!shown.kind && action.option.lineIndex !== selectedOption.lineIndex)
    ) {
      if (!pause || !action.retries) throw changed();
      await pause(90);
      return sendVerifiedAction(request, { ...action, retries: action.retries - 1 }, controls);
    }
    return controls.hc(["keys", request.address, picker.confirmKey || "enter"]);
  }
  const args = actionArgs(request, action, state, fresh, expected);
  const current = resolveActionRequest(request, action, controls);
  if (current !== request) return sendVerifiedAction(current, action, controls);
  if (!args) return { code: 0, stdout: "" };
  const sendsEscape = args[0] === "keys" && args.length === 3 && args[2] === "escape";
  const codexEscape =
    (sendsEscape || args[0] === "interrupt") && expected === "codex" && windowsAgent("codex", foreground.name, foreground.argv?.[0]);
  if (clear || codexEscape) {
    const view = controls.screen?.(request.address, "compare");
    if (view != null && view !== screen) {
      const live = parse(view);
      if (interrupt && !canInterrupt(live)) throw changed();
      actionArgs(request, action, state, live, expected);
    }
    if (controls.press?.(request.address, clear ? args.slice(2) : ["escape"])) return { code: 0, stdout: "" };
    if (codexEscape) throw new Error("Open the Codex terminal and press Escape.");
  }
  if (action.kind === "option" && fresh.picker && fresh.picker.kind !== "antigravity" && args.length > 3) {
    // Rows in one Codex menu can have different confirm keys. Pi can scroll
    // the viewport or refresh its catalog while the cursor is moving.
    const option = fresh.picker.options[action.index];
    if (!option) throw changed();
    successful(await controls.hc(args.slice(0, -1)));
    if (pause) await pause(75);
    const moved = fresh.picker.kind === "pi-choice" ? { ...request, prompt: fresh } : request;
    return sendVerifiedAction(moved, { kind: "confirm-option", option, retries: 3 }, controls);
  }
  if (args[0] === "send") {
    if (nativeGrok && "text" in action) args[args.length - 1] = grokWindowsText(action.text);
    // Without a session log Pi's viewport is the only place to read the new reply.
    if (action.kind === "message" && expected === "pi" && !request.sessionId && fresh.piScrolled) {
      if (action.piFollowReads === 0) throw new Error("Pi is still scrolled back. Select Latest in Pi before sending.");
      if (action.piFollowReads == null) successful(await hc(["keys", request.address, "ctrl+end"]));
      if (pause) await pause(90);
      return sendVerifiedAction(request, { ...action, piFollowReads: (action.piFollowReads ?? 5) - 1 }, controls);
    }
    const recipient: Recipient = messageRecipient(core, owner?.pid, launcher?.kind === "cmd");
    const confirm = (name: string, attached = false) =>
      sendVerifiedAction(request, confirmCommand(name, state, { attached, beforeSubmit: action.beforeSubmit }), controls);
    if (action.kind === "message" && editor && SLASH_COMMAND.test(action.text) && action.text.length <= 128) {
      const keys = [...action.text];
      const edit = menuCommand(action.text, expected);
      const named = keys.every(hcKey);
      if (edit || (named && (state === "idle" || state === "done"))) {
        if (!empty(editor)) throw changed();
        if (!named) {
          if (!controls.press?.(request.address, keys)) throw new Error("Open the agent editor to type this command. Your draft is saved.");
          return confirm(action.text, true);
        }
        recipient.command = edit ? "edit" : true;
      }
    }
    if (recipient.command !== "edit") action.beforeSubmit?.();
    const sent = await sendText(hc, args, recipient, async (value) => {
      const live = parse(value);
      const field = editor && input(value);
      if (expected === "claude" && field?.value) await verifySuggestion(live, field);
      if (live.sideChat || live.sessionSlot !== fresh.sessionSlot) return false;
      if (expected === "grok" && fresh.conversationHint && live.conversationHint && live.conversationHint !== fresh.conversationHint)
        return false;
      if (editor && !(recipient.command ? empty(field) : field)) return false;
      return actionArgs(request, action, state, live, expected)?.[0] === "send";
    });
    if (sent.code !== 0 || recipient.command !== "edit" || action.kind !== "message") return sent;
    return confirm(action.text);
  }
  if (sendsEscape) return escape();
  const result = await controls.hc(args);
  if (args[0] === "interrupt" && result.code === 0 && result.stdout) {
    let outcome;
    try {
      outcome = field(JSON.parse(result.stdout), "outcome");
    } catch {
      /* Older Herdr cores return plain text. */
    }
    if (outcome === "still_working") throw new Error(STILL_WORKING);
  }
  return result;
}
