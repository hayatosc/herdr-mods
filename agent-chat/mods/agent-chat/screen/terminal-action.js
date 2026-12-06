import { piFooterRule } from "./model-picker.js";
import { parseTerminalOutput } from "./terminal-parser.js";
import { detectFirstClassAgent, foregroundProgram } from "../agents/agent-detect.js";
import { requestControls, requestIdentity, requestMenu, requestMenuIdentity } from "./terminal-request.js";

const changed = () => new Error("The terminal or prompt changed. Review the refreshed conversation and try again.");
const clean = text => String(text ?? "").trim();

function pickerContent(picker) {
  if (picker.kind) return JSON.stringify([picker.kind, picker.title, picker.total, picker.notice, picker.searchQuery,
    picker.options.map(o => [o.ordinal, o.provider, o.text, o.current, o.description, o.group, o.available])]);
  const options = new Map(picker.options.map(option => [option.lineIndex, option.text]));
  return JSON.stringify([picker.title, picker.lines.map((line, i) => clean(options.get(i) ?? line)),
    picker.options.map(option => clean(option.text))]);
}

function sameModelOption(left, right) {
  return left && right && left.text === right.text && left.provider === right.provider &&
    left.ordinal === right.ordinal && left.group === right.group;
}

export function pickerPageSteps(picker, direction) {
  if (!["pi", "pi-choice"].includes(picker?.kind) || !["up", "down"].includes(direction)) return 0;
  const { position, total, selectedOptionIdx: cursor, options } = picker;
  if (!Number.isSafeInteger(position) || !Number.isSafeInteger(total) || !options?.[cursor]?.selected) return 0;
  const first = position - cursor, last = first + options.length - 1;
  if (first < 1 || last > total) return 0;
  if (direction === "up") return first > 1 ? Math.min(options.length, position - 1) : 0;
  return last < total ? Math.min(options.length, total - position) : 0;
}

export function pickerRowAvailable(picker, index) {
  const option = picker?.options?.[index];
  if (!option || option.available === false || !picker.options[picker.selectedOptionIdx]?.selected ||
      picker.options.filter(row => row.selected).length !== 1) return false;
  // Generic selectors use the exact row position and grid. In a scrolling
  // catalog the same truncated model name may identify multiple options.
  return !picker.kind || picker.options.filter(row => sameModelOption(option, row)).length === 1;
}

export function isInfoPanel(picker) {
  return ["grok-info", "copilot-help", "command-panel"].includes(picker?.kind);
}

export function promptDismissKey(prompt, state) {
  if (!prompt) return null;
  if (prompt.picker && !prompt.approvalLines?.length) {
    return (prompt.picker.selectedOptionIdx >= 0 || typeof prompt.picker.searchQuery === "string" || isInfoPanel(prompt.picker)) && prompt.picker.cancelLabel ? "escape" : null;
  }
  if (!prompt.approvalKind || (state !== "blocked" && !["codex-decision", "pi-answer", "pi-input"].includes(prompt.approvalKind))) return null;
  // Esc can also reject a grant or interrupt a turn. Only the explicit
  // Cancel/Go back action may handle a keyboard dismissal of the chat card.
  return requestControls(prompt.approvalKind, prompt.approvalLines ?? []).find(row =>
    row.lineIndex == null && ["Cancel", "Go back"].includes(row.label))?.key ?? null;
}

// Pi handles these in its editor before streaming input is routed to the
// steering queue. Other harness commands retain their normal send policy.
export function piLiveControl(agent, text) {
  return agent === "pi" && /^(?:\/model|\/thinking(?: (?:off|minimal|low|medium|high|xhigh|max))?)$/u.test(text);
}

function hasEmptyPiEditor(screen) {
  const lines = screen.split("\n");
  let top = piFooterRule(lines) - 1;
  const bottom = top;
  while (top >= 0 && !lines[top].trim()) top--;
  // Streaming Pi puts its activity indicator in the editor's upper border.
  return top >= 0 && top < bottom && /^\s*(?:[─━]{6,}|[─━]{2,}\s+\S+\s+Working\s+[─━]{3,})\s*$/u.test(lines[top]);
}

function actionArgs(request, action, state, fresh, agent) {
  const addr = request.address;
  const shown = request.prompt;
  if (action.kind === "interrupt") {
    if (state !== "working") throw changed();
    // Herdr sends Escape by default. Both fullscreen clients bind cancellation to Ctrl+C.
    return agent === "copilot" || agent === "grok" ? ["keys", addr, "ctrl+c"] : ["interrupt", addr];
  }
  if (action.kind === "pi-control") {
    if (!piLiveControl(agent, action.text) || !["working", "idle", "done", "error"].includes(state) ||
        !fresh || fresh.picker || fresh.approvalKind || fresh.approvalLines.length) throw changed();
    if (state === "working" && !hasEmptyPiEditor(fresh.rawClean)) {
      throw new Error("Pi’s terminal editor is busy. Try again when its input is empty.");
    }
    return ["send", ...(["working", "idle"].includes(state) ? ["--if", state] : []), "--", addr, action.text];
  }
  if (action.kind === "message") {
    if (state && !["idle", "done", "error"].includes(state)) throw changed();
    if (fresh?.picker || fresh?.approvalLines.length) throw changed();
    return ["send", ...(state === "idle" ? ["--if", "idle"] : []), "--", addr, action.text];
  }
  if (!shown) throw changed();
  if (shown.picker && !shown.approvalLines?.length) {
    const picker = fresh.picker;
    if (!picker || fresh.approvalLines?.length || pickerContent(shown.picker) !== pickerContent(picker) ||
        shown.picker.confirmKey !== picker.confirmKey) throw changed();
    if (picker.kind === "sign-in" || picker.kind === "terminal-only") throw changed();
    if (isInfoPanel(picker) && (action.kind !== "key" || action.key !== "escape")) throw changed();
    if (action.kind === "key" && action.key === "escape" && (!picker.cancelLabel || picker.cancelLabel !== shown.picker.cancelLabel)) throw changed();
    if (action.kind === "key" && ["left", "right", "tab"].includes(action.key)) {
      if (!["antigravity", "claude"].includes(picker.kind) || !picker.adjustment || picker.adjustment !== shown.picker.adjustment ||
          (action.key === "tab" && !picker.multipleFields) ||
          picker.selectedOptionIdx !== shown.picker.selectedOptionIdx ||
          JSON.stringify(picker.details) !== JSON.stringify(shown.picker.details)) throw changed();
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
      if (picker.kind === "copilot-permissions") return ["keys", addr, String(picker.options[index].ordinal)];
      const delta = index - picker.selectedOptionIdx;
      if (!delta && picker.kind !== "antigravity" && JSON.stringify(picker.details) !== JSON.stringify(shown.picker.details)) throw changed();
      if (picker.kind === "antigravity") return delta ?
        ["keys", addr, ...Array(Math.abs(delta)).fill(delta < 0 ? "up" : "down")] : null;
      const horizontal = ["claude-effort", "antigravity-effort"].includes(picker.kind);
      const move = horizontal ? (delta < 0 ? "left" : "right") : (delta < 0 ? "up" : "down");
      return ["keys", addr, ...Array(Math.abs(delta)).fill(move), picker.confirmKey || "enter"];
    }
    if (action.kind !== "key" || !["up", "down", "enter", "escape"].includes(action.key) ||
        (action.key === "enter" && (picker.selectedOptionIdx !== shown.picker.selectedOptionIdx ||
          !pickerRowAvailable(picker, picker.selectedOptionIdx) || JSON.stringify(picker.details) !== JSON.stringify(shown.picker.details)))) throw changed();
    return ["keys", addr, action.key === "enter" ? picker.confirmKey || "enter" : action.key];
  }
  const native = ["opencode-permission", "codex-answer", "codex-question", "codex-decision", "pi-answer", "pi-input"].includes(fresh.approvalKind);
  const id = requestIdentity(shown);
  if ((!native && state !== "blocked") || !id || id !== requestIdentity(fresh)) throw changed();
  if (action.kind === "reply" && ["unknown", "codex-answer", "pi-answer"].includes(fresh.approvalKind)) {
    return ["send", "--force", "--", addr, action.text];
  }
  if (action.kind !== "key" || typeof action.key !== "string" ||
      !requestControls(fresh.approvalKind, fresh.approvalLines).some(item => item.key === action.key)) throw changed();
  // Some TUIs accept y/n immediately. Extra Enter would act on the following
  // screen. Line-buffered prompts have a separate, revalidated Enter action.
  return ["keys", addr, action.key];
}

function successful(result) {
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Could not read the terminal").trim());
  return result.stdout;
}

async function sendText(hc, args) {
  let result;
  try { result = await hc(args); } catch { /* The connection can fail after the terminal received the text. */ }
  if (result?.code === 0) return result;
  let refusal;
  try { refusal = JSON.parse(result?.stderr || result?.stdout).error; } catch { /* The bridge may supply plain text. */ }
  if (["status_mismatch", "blocked", "finished", "not_found", "machine_unknown", "invalid_params", "usage", "config"].includes(refusal?.kind)) {
    return { ...result, stderr: [refusal.message, refusal.hint].filter(Boolean).join(". ") || refusal.kind };
  }
  const error = new Error("Herdr could not confirm delivery. Check the conversation before sending again.");
  error.deliveryUnconfirmed = true;
  throw error;
}

// `selected` resolves the view's exact split (including a local override).
// Capture the screen and foreground again before writing any keys. Run the
// final selection check and the hc call in the same synchronous continuation.
export async function sendVerifiedAction(request, action, controls) {
  const { hc, selected, identify, pause } = controls;
  if (!request || !selected(request)) throw changed();
  const openCodeStop = ["interrupt", "confirm-interrupt"].includes(action.kind) &&
    (request.agentKey || identify(request.app)) === "opencode";
  const needsPrompt = action.kind !== "interrupt" || openCodeStop || request.agentKey === "codex" || request.app === "codex";
  const responses = await Promise.all([
    hc(["get", request.address, "--json"]),
    // The transcript includes history; only the present screen can authorize
    // a key. A closed picker may still be visible in the scrollback.
    needsPrompt ? hc(["read", "--json", "--lines", "0", request.address]) : null,
  ]);
  if (!responses[0] || (needsPrompt && !responses[1])) throw new Error("Could not read the current terminal.");
  const core = JSON.parse(successful(responses[0]));
  const foreground = core.foreground ?? { name: core.argv?.[0], argv: core.argv, pid: core.pid };
  const pid = foreground.pid ?? core.pid;
  const state = core.status?.state ?? null;
  if (action.queued && (!core.status?.app ||
      (!["idle", "done"].includes(state) && !(action.recoverFromError && state === "error")))) throw changed();
  const command = String(foreground.name || foreground.argv?.[0] || "").split(/[\\/]/u).pop().replace(/\.exe$/i, "");
  if (!pid || !request.pid || pid !== request.pid ||
      (request.createdMs != null && core.created_ms !== request.createdMs) ||
      (request.identity != null && core.identity !== request.identity) ||
      (request.statusMs != null && core.status_ms != null && core.status_ms !== request.statusMs) ||
      (request.turn != null && core.turn != null && request.turn !== core.turn) ||
      /^(?:sh|bash|dash|ash|zsh|fish|ksh|tcsh|csh|pwsh|powershell|cmd|nu|nushell)$/i.test(command)) throw changed();
  const reported = core.status?.app;
  const expected = request.agentKey || identify(request.app);
  if (request.foregroundProgram && request.foregroundProgram !== foregroundProgram(foreground.name, foreground.argv)) throw changed();
  const foregroundAgent = detectFirstClassAgent({ app: foreground.name }, { fgArgv: foreground.argv });
  if (request.agentKey && foregroundAgent && foregroundAgent !== expected) throw changed();
  const sameProcess = identify(foreground.name, foreground.argv) === expected;
  const withoutReport = ["message", "pi-control"].includes(action.kind) || request.prompt?.picker || request.prompt?.approvalKind;
  const sameApp = reported ? identify(reported) === expected || (sameProcess && identify(reported) === identify(request.app)) :
    withoutReport && sameProcess;
  if (!request.app || !sameApp || (!core.foreground && !sameProcess)) throw changed();
  let fresh = null;
  if (responses[1]) {
    const output = successful(responses[1]);
    let raw = output;
    try { raw = JSON.parse(output).text ?? output; } catch { /* Plain text on older cores. */ }
    fresh = parseTerminalOutput(raw, { agentKey: expected, status: state, statusKind: core.status?.kind, expectPicker: request.expectPicker,
      beforeReset: request.beforeReset }).meta;
    if (expected === "codex" && (fresh.sideChat || request.prompt?.sideChat)) throw changed();
    if (expected === "grok" && action.kind === "message" && !fresh.rawClean.trim()) throw changed();
  }
  if (action.kind === "model-search" || action.kind === "verify-model-search") {
    const picker = fresh?.picker;
    const shown = request.prompt?.picker;
    if (!shown || !picker || shown.kind !== picker.kind || shown.title !== picker.title ||
        typeof picker.searchQuery !== "string" || fresh.approvalLines.length || !selected(request)) throw changed();
    const query = action.query;
    if (typeof query !== "string" || /[\x00-\x1f\x7f-\x9f]/u.test(query)) throw new Error("Enter a single-line search.");
    if (query === picker.searchQuery) return { code: 0, stdout: "" };
    if (action.kind === "verify-model-search") {
      if (!pause || !action.retries) throw new Error("The model list has not confirmed this search yet.");
      await pause(120);
      return sendVerifiedAction(request, { ...action, retries: action.retries - 1 }, controls);
    }
    if (shown.searchQuery !== picker.searchQuery) throw changed();
    const before = Array.from(picker.searchQuery), after = Array.from(query);
    let same = 0;
    // A native backspace can delete a grapheme, including adjacent combining marks.
    // Rebuild the field from the start when its old value contains Unicode.
    if (before.every(ch => ch.codePointAt(0) < 128)) {
      while (same < before.length && same < after.length && before[same] === after[same]) same++;
    }
    const keys = [...(before.length ? ["end"] : []), ...before.slice(same).map(() => "backspace"),
      ...after.slice(same).map(ch => ch === " " ? "space" : ch)];
    const result = await hc(["keys", "--", request.address, ...keys]);
    if (result.code !== 0 || !pause) return result;
    await pause(90);
    return sendVerifiedAction(request, { kind: "verify-model-search", query, retries: 4 }, controls);
  }
  if (openCodeStop) {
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
      const result = await hc(["keys", request.address, "escape"]);
      if (hint[1] || result.code !== 0) return result;
      if (pause) await pause(75);
      return sendVerifiedAction(request, { kind: "confirm-interrupt", retries: 2 }, controls);
    }
  }
  if (action.kind === "request-option" || action.kind === "verify-request-option") {
    const shown = request.prompt;
    const kind = fresh?.approvalKind;
    const menu = requestMenu(kind, fresh?.approvalLines ?? []);
    if (!menu || !shown || (kind === "menu" && state !== "blocked") || !selected(request)) throw changed();
    if (menu.selectedIndex < 0) throw changed();
    const identity = requestMenuIdentity(fresh, menu);
    if (action.kind === "request-option") {
      if (!Number.isInteger(action.index) || requestIdentity(shown) !== requestIdentity(fresh) ||
          !requestControls(kind, fresh.approvalLines).some(row => row.index === action.index)) throw changed();
      const delta = action.index - menu.selectedIndex;
      if (delta) {
        const option = menu.options[action.index];
        successful(await hc(["keys", request.address, ...Array(Math.abs(delta)).fill(delta < 0 ? "up" : "down")]));
        if (pause) await pause(75);
        return sendVerifiedAction(request, { kind: "verify-request-option", option, identity, retries: 3 }, controls);
      }
    } else {
      if (action.identity !== identity) throw changed();
      if (kind === "codex-question") {
        const previous = requestMenu(kind, shown.approvalLines);
        const labels = new Map(previous?.options.map(row => [row.ordinal, row.label]));
        if (menu.options.some(row => labels.has(row.ordinal) && labels.get(row.ordinal) !== row.label)) throw changed();
      }
      const target = menu.options.find(option => option.ordinal === action.option.ordinal);
      if (!target || target.label !== action.option.label || target.key !== action.option.key) throw changed();
      if (target !== menu.options[menu.selectedIndex]) {
        if (!pause || !action.retries) throw changed();
        await pause(90);
        return sendVerifiedAction(request, { ...action, retries: action.retries - 1 }, controls);
      }
    }
    return menu.confirmKey ? hc(["keys", request.address, menu.confirmKey]) : { code: 0, stdout: "" };
  }
  if (action.kind === "confirm-option") {
    const picker = fresh?.picker;
    const shown = request.prompt?.picker;
    if (!shown || !picker || picker.kind !== shown.kind || shown.title !== picker.title ||
        shown.total !== picker.total || shown.searchQuery !== picker.searchQuery || fresh.approvalLines.length || !selected(request) ||
        (picker.kind !== "codex" && shown.confirmKey !== picker.confirmKey) ||
        ((!shown.kind || ["codex-choice", "claude-choice", "claude-effort", "antigravity-effort", "opencode-variant", "grok-effort", "pi-thinking"].includes(picker.kind)) && pickerContent(shown) !== pickerContent(picker))) throw changed();
    const selectedOption = picker.options[picker.selectedOptionIdx];
    if (!pickerRowAvailable(picker, picker.selectedOptionIdx) || !sameModelOption(action.option, selectedOption) ||
        (action.option.description ?? "") !== (selectedOption?.description ?? "") ||
        (!shown.kind && action.option.lineIndex !== selectedOption.lineIndex)) {
      if (!pause || !action.retries) throw changed();
      await pause(90);
      return sendVerifiedAction(request, { ...action, retries: action.retries - 1 }, controls);
    }
    return hc(["keys", request.address, picker.confirmKey || "enter"]);
  }
  const args = actionArgs(request, action, state, fresh, expected);
  if (!selected(request)) throw changed();
  if (!args) return { code: 0, stdout: "" };
  if (action.kind === "option" && fresh?.picker && fresh.picker.kind !== "antigravity" && args.length > 3) {
    // Rows in one Codex menu can have different confirm keys. Pi can scroll
    // the viewport or refresh its catalog while the cursor is moving.
    const option = fresh.picker.options[action.index];
    successful(await hc(args.slice(0, -1)));
    if (pause) await pause(75);
    return sendVerifiedAction(request, { kind: "confirm-option", option, retries: 3 }, controls);
  }
  if (args[0] === "send") {
    action.beforeWrite?.();
    return sendText(hc, args);
  }
  const result = await hc(args);
  if (args[0] === "interrupt" && result.code === 0 && result.stdout) {
    let outcome;
    try { outcome = JSON.parse(result.stdout).outcome; } catch { /* Older Herdr cores return plain text. */ }
    if (outcome === "still_working") throw new Error("The agent is still working. Open Terminal to check its interrupt shortcut.");
  }
  return result;
}
