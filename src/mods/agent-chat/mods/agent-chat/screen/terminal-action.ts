import { parseTerminalOutput } from "./terminal-parser.ts";
import { detectFirstClassAgent, foregroundProgram } from "../agents/agent-detect.ts";
import { requestControls, requestIdentity, requestMenu, requestMenuIdentity } from "./terminal-request.ts";

import type { Choice, Picker, Prompt, Metadata, RequestOption } from "./types.ts";
import { field, isRecord, text } from "../../../../../shared/decode.ts";
export type Request = {
  address: string;
  app: string | null;
  agentKey?: string | null;
  foregroundProgram?: string | null;
  pid?: number | null | undefined;
  createdMs?: number | null | undefined;
  turn?: number | null | undefined;
  statusMs?: number | null;
  identity?: string | null | undefined;
  sessionId?: string | null | undefined;
  viewStatusMs?: number | null | undefined;
  prompt?: Prompt | null;
  expectPicker?: boolean;
  beforeReset?: string[] | null | undefined;
};
export type Action = { queued?: boolean; recoverFromError?: boolean; beforeWrite?: () => void } & (
  | { kind: "interrupt" }
  | { kind: "message" | "reply"; text: string }
  | { kind: "key" | "page"; key: string }
  | { kind: "option" | "request-option"; index: number }
  | { kind: "confirm-interrupt"; retries: number }
  | { kind: "confirm-option"; option: Choice; retries: number }
  | { kind: "verify-request-option"; identity: string; option: RequestOption; retries: number }
);
type Result = { code: number; stdout: string; stderr?: string };
type Hc = (args: string[]) => Promise<Result>;
type Controls = {
  hc: Hc;
  selected: (snapshot: Request) => boolean;
  identify: (app: string | null | undefined, argv?: string[]) => string;
  pause?: ((ms: number) => Promise<unknown>) | null;
  core?: (address: string) => unknown;
  screen?: (address: string) => string | null;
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
    identity: raw.identity,
    status_ms: raw.status_ms,
    turn: raw.turn,
    argv,
    status,
    foreground: fg ? { name: text(fg.name), pid: fg.pid, argv } : null,
  };
}
const changed = () => new Error("The terminal or prompt changed. Review the refreshed conversation and try again.");
const clean = (text: unknown) => String(text ?? "").trim();

function pickerContent(picker: Picker) {
  if (picker.kind)
    return JSON.stringify([
      picker.kind,
      picker.title,
      picker.total,
      picker.notice,
      picker.searchQuery,
      picker.options.map((o) => [o.ordinal, o.provider, o.text, o.current, o.description, o.group, o.available]),
    ]);
  const options = new Map(picker.options.map((option) => [option.lineIndex, option.text]));
  return JSON.stringify([
    picker.title,
    picker.lines.map((line, i) => clean(options.get(i) ?? line)),
    picker.options.map((option) => clean(option.text)),
  ]);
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
  if (!picker || !["pi", "pi-choice"].includes(picker?.kind ?? "") || !["up", "down"].includes(direction)) return 0;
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
  return ["grok-info", "copilot-help", "command-panel"].includes(picker?.kind ?? "");
}

export function promptDismissKey(prompt: Prompt | null | undefined, state: string | null) {
  if (!prompt) return null;
  if (prompt.picker && !prompt.approvalLines?.length) {
    return (prompt.picker.selectedOptionIdx >= 0 || typeof prompt.picker.searchQuery === "string" || isInfoPanel(prompt.picker)) &&
      prompt.picker.cancelLabel
      ? "escape"
      : null;
  }
  if (!prompt.approvalKind || (state !== "blocked" && !["codex-decision", "pi-answer", "pi-input"].includes(prompt.approvalKind)))
    return null;
  // Esc can also reject a grant or interrupt a turn. Only the explicit
  // Cancel/Go back action may handle a keyboard dismissal of the chat card.
  return (
    requestControls(prompt.approvalKind, prompt.approvalLines ?? []).find(
      (row) => row.lineIndex == null && ["Cancel", "Go back"].includes(row.label),
    )?.key ?? null
  );
}

// Pi handles these in its editor before streaming input is routed to the
// steering queue. Other harness commands retain their normal send policy.
function actionArgs(request: Request, action: Action, state: string | null, fresh: Metadata | null, agent: string): string[] | null {
  const addr = request.address;
  const shown = request.prompt;
  if (action.kind === "interrupt") {
    if (state !== "working") throw changed();
    // Herdr sends Escape by default. Both fullscreen clients bind cancellation to Ctrl+C.
    return agent === "copilot" || agent === "grok" ? ["keys", addr, "ctrl+c"] : ["interrupt", addr];
  }
  if (action.kind === "message") {
    // A message during a turn goes to the harness, which queues or steers it itself.
    if (state && !["idle", "done", "error", "working"].includes(state ?? "")) throw changed();
    if (fresh?.picker || fresh?.approvalLines.length) throw changed();
    return ["send", ...(state === "idle" ? ["--if", "idle"] : []), "--", addr, action.text];
  }
  if (!shown || !fresh) throw changed();
  if (shown.picker && !shown.approvalLines?.length) {
    const picker = fresh.picker;
    if (
      !picker ||
      fresh.approvalLines?.length ||
      pickerContent(shown.picker) !== pickerContent(picker) ||
      shown.picker.confirmKey !== picker.confirmKey
    )
      throw changed();
    if (picker.kind === "sign-in" || picker.kind === "terminal-only") throw changed();
    if (isInfoPanel(picker) && (action.kind !== "key" || action.key !== "escape")) throw changed();
    if (action.kind === "key" && action.key === "escape" && (!picker.cancelLabel || picker.cancelLabel !== shown.picker.cancelLabel))
      throw changed();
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
      if (!steps || shown.picker.position !== picker.position) throw changed();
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
  const native = ["opencode-permission", "codex-answer", "codex-question", "codex-decision", "pi-answer", "pi-input"].includes(
    fresh.approvalKind,
  );
  const id = requestIdentity(shown);
  if ((!native && state !== "blocked") || !id || id !== requestIdentity(fresh)) throw changed();
  if (action.kind === "reply" && ["unknown", "codex-answer", "pi-answer"].includes(fresh.approvalKind)) {
    return ["send", "--force", "--", addr, action.text];
  }
  if (
    action.kind !== "key" ||
    typeof action.key !== "string" ||
    !requestControls(fresh.approvalKind, fresh.approvalLines).some((item) => item.key === action.key)
  )
    throw changed();
  // Some TUIs accept y/n immediately. Extra Enter would act on the following
  // screen. Line-buffered prompts have a separate, revalidated Enter action.
  return ["keys", addr, action.key];
}

function successful(result: Result) {
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Could not read the terminal").trim());
  return result.stdout;
}

async function sendText(hc: Hc, args: string[]) {
  let result;
  try {
    result = await hc(args);
  } catch {
    /* The connection can fail after the terminal received the text. */
  }
  if (result?.code === 0) return result;
  let refusal;
  try {
    const value = field(JSON.parse(result?.stderr || result?.stdout || ""), "error");
    if (isRecord(value) && typeof value.kind === "string")
      refusal = { kind: value.kind, hint: text(value.hint), message: text(value.message) };
  } catch {
    /* The bridge may supply plain text. */
  }
  if (
    result &&
    refusal &&
    ["status_mismatch", "blocked", "finished", "not_found", "machine_unknown", "invalid_params", "usage", "config"].includes(refusal?.kind)
  ) {
    return { ...result, stderr: [refusal.message, refusal.hint].filter(Boolean).join(". ") || refusal.kind };
  }
  const error = new Error("Herdr could not confirm delivery. Check the conversation before sending again.");
  Object.assign(error, { deliveryUnconfirmed: true });
  throw error;
}

async function coreSnapshot(controls: Controls, address: string): Promise<unknown> {
  const local = controls.core?.(address);
  if (local) return local;
  return JSON.parse(successful(await controls.hc(["get", address, "--json"])));
}

async function presentScreen(controls: Controls, address: string) {
  const local = controls.screen?.(address);
  if (local != null) return local;
  // The transcript includes history; only the present screen can authorize
  // a key. A closed picker may still be visible in the scrollback.
  const output = successful(await controls.hc(["read", "--json", "--lines", "0", address])) ?? "";
  try {
    return text(field(JSON.parse(output), "text"), output);
  } catch {
    return output;
  }
}

// `selected` resolves the view's exact split (including a local override).
// Capture the screen and foreground again before writing any keys. Run the
// final selection check and the write in the same synchronous continuation.
// `controls.core` / `controls.screen` serve those snapshots in-process.
export async function sendVerifiedAction(request: Request | null, action: Action, controls: Controls): Promise<Result> {
  const { hc, selected, identify, pause } = controls;
  if (!request || !selected(request)) throw changed();
  const openCodeStop =
    ["interrupt", "confirm-interrupt"].includes(action.kind) && (request.agentKey || identify(request.app)) === "opencode";
  const needsPrompt = action.kind !== "interrupt" || openCodeStop || request.agentKey === "codex" || request.app === "codex";
  const [snapshot, screen] = await Promise.all([
    coreSnapshot(controls, request.address),
    needsPrompt ? presentScreen(controls, request.address) : null,
  ]);
  const core = decodeCore(snapshot);
  if (!core || (needsPrompt && screen == null)) throw new Error("Could not read the current terminal.");
  const foreground = core.foreground ?? { name: core.argv?.[0], argv: core.argv, pid: core.pid };
  const pid = foreground.pid ?? core.pid;
  const state = core.status?.state ?? null;
  if (action.queued && (!core.status?.app || (!["idle", "done"].includes(state ?? "") && !(action.recoverFromError && state === "error"))))
    throw changed();
  const command = String(foreground.name || foreground.argv?.[0] || "")
    .split(/[\\/]/u)
    .pop()
    ?.replace(/\.exe$/i, "");
  if (
    !pid ||
    !request.pid ||
    pid !== request.pid ||
    (request.createdMs != null && core.created_ms !== request.createdMs) ||
    (request.identity != null && core.identity !== request.identity) ||
    (request.statusMs != null && core.status_ms != null && core.status_ms !== request.statusMs) ||
    (request.turn != null && core.turn != null && request.turn !== core.turn) ||
    /^(?:sh|bash|dash|ash|zsh|fish|ksh|tcsh|csh|pwsh|powershell|cmd|nu|nushell)$/i.test(command ?? "")
  )
    throw changed();
  const reported = core.status?.app;
  const expected = request.agentKey || identify(request.app);
  if (request.foregroundProgram && request.foregroundProgram !== foregroundProgram(foreground.name, foreground.argv)) throw changed();
  const foregroundAgent = detectFirstClassAgent({ app: foreground.name }, { fgArgv: foreground.argv });
  if (request.agentKey && foregroundAgent && foregroundAgent !== expected) throw changed();
  const sameProcess = identify(foreground.name, foreground.argv) === expected;
  const withoutReport = action.kind === "message" || request.prompt?.picker || request.prompt?.approvalKind;
  const sameApp = reported
    ? identify(reported) === expected || (sameProcess && identify(reported) === identify(request.app))
    : withoutReport && sameProcess;
  if (!request.app || !sameApp || (!core.foreground && !sameProcess)) throw changed();
  let fresh = null;
  if (screen != null) {
    fresh = parseTerminalOutput(screen, {
      agentKey: expected,
      status: state,
      statusKind: core.status?.kind,
      expectPicker: request.expectPicker,
      beforeReset: request.beforeReset,
    }).meta;
    if (expected === "codex" && (fresh.sideChat || request.prompt?.sideChat)) throw changed();
    if (expected === "grok" && action.kind === "message" && !fresh.rawClean.trim()) throw changed();
  }
  if (openCodeStop) {
    if (!fresh) throw changed();
    if (state !== "working" || fresh?.picker || fresh?.approvalLines.length || !selected(request)) throw changed();
    const footer = fresh.rawClean.trimEnd().split("\n").at(-1);
    const hint = footer?.match(/^\s*[■⬝▪▫·⠁-⣿]+\s+esc (again to )?interrupt(?:\s{2,}.*)?\s*$/iu);
    if (action.kind === "confirm-interrupt" && !hint?.[1]) {
      if (hint && action.retries && pause) {
        await pause(75);
        return sendVerifiedAction(request, { ...action, retries: action.retries - 1 }, controls);
      }
      throw changed();
    }
    if (hint) {
      const result = await controls.hc(["keys", request.address, "escape"]);
      if (hint[1] || result.code !== 0) return result;
      if (pause) await pause(75);
      return sendVerifiedAction(request, { kind: "confirm-interrupt", retries: 2 }, controls);
    }
  }
  if (action.kind === "request-option" || action.kind === "verify-request-option") {
    const shown = request.prompt;
    const kind = fresh?.approvalKind;
    if (!fresh || !kind) throw changed();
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
    return menu.confirmKey ? controls.hc(["keys", request.address, menu.confirmKey]) : { code: 0, stdout: "" };
  }
  if (action.kind === "confirm-option") {
    if (!fresh) throw changed();
    const picker = fresh?.picker;
    const shown = request.prompt?.picker;
    if (
      !shown ||
      !picker ||
      picker.kind !== shown.kind ||
      shown.title !== picker.title ||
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
  if (!selected(request)) throw changed();
  if (!args) return { code: 0, stdout: "" };
  if (action.kind === "option" && fresh?.picker && fresh.picker.kind !== "antigravity" && args.length > 3) {
    // Rows in one Codex menu can have different confirm keys. Pi can scroll
    // the viewport or refresh its catalog while the cursor is moving.
    const option = fresh.picker.options[action.index];
    if (!option) throw changed();
    successful(await controls.hc(args.slice(0, -1)));
    if (pause) await pause(75);
    return sendVerifiedAction(request, { kind: "confirm-option", option, retries: 3 }, controls);
  }
  if (args[0] === "send") {
    action.beforeWrite?.();
    return sendText(hc, args);
  }
  const result = await controls.hc(args);
  if (args[0] === "interrupt" && result.code === 0 && result.stdout) {
    let outcome;
    try {
      outcome = field(JSON.parse(result.stdout), "outcome");
    } catch {
      /* Older Herdr cores return plain text. */
    }
    if (outcome === "still_working") throw new Error("The agent is still working. Open Terminal to check its interrupt shortcut.");
  }
  return result;
}
