import type { Context, Task } from "gpui-kit";
import type { Theme } from "../ui.ts";
import { agentKeyOf, claudeProgram, isTerminal, type Target, type Terminal } from "../core/target.ts";
import { isShellOrEditor, justCompleted, machineOf, readScreen } from "../../../../../shared/terminal-io.ts";
import { agentOwner, terminalLauncher, codexWaiting } from "../../../../../shared/terminal-owner.ts";
import { readView } from "../core/screen.ts";
import { textHash } from "../core/text-hash.ts";
import { detectFirstClassAgent, foregroundProgram } from "../agents/agent-detect.ts";
import { nativeModelPicker } from "../screen/model-picker.ts";
import { copilotCommand } from "../screen/command-draft.ts";
import { externalEditor, terminalEditor } from "../../../../../shared/terminal-editor.ts";
import { checking, closeOverlay, exec, focused, hc, openOverlay, props, run, settings, terminalRows, terminals, window } from "herdr";
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { actionButton, icon, programIcon } from "../ui.ts";
import { RADIUS, TEXT } from "../../../../../shared/look.ts";
import { clearCommand, editorKey, hcKey } from "../chat/slash.ts";

const BAR_PX = 36;
const WATCH_MS = 150;

function launcherOf(term: Terminal) {
  const fg = term.foreground;
  return terminalLauncher(term.report?.app, fg ? fg.pid : term.pid, fg?.name, fg?.argv);
}

function drawerSource(term: Terminal | null) {
  return {
    state: term?.status,
    turn: term?.turn,
    owner: term
      ? JSON.stringify([
          term.foreground?.pid ?? term.pid,
          term.created_ms,
          term.report?.app,
          launcherOf(term)?.kind,
          foregroundProgram(term.foreground?.name, term.foreground?.argv),
        ])
      : null,
  };
}

export type DrawerSource = ReturnType<typeof drawerSource>;

export function commandSource(address: string) {
  return drawerSource(findTerminal(address));
}

function sameInput(source: DrawerSource, term: Terminal) {
  const live = drawerSource(term);
  return live.owner === source.owner && live.turn === source.turn && live.state === source.state && term.report?.state !== "blocked";
}

function sameDrawer(source: DrawerSource, live: DrawerSource) {
  if (live.state !== source.state && (live.state === "working" || live.state === "blocked")) return false;
  return live.owner === source.owner && (source.turn === live.turn || justCompleted(source, live));
}

function drawerAgent(term: Terminal) {
  return detectFirstClassAgent(launcherOf(term) ?? term.report ?? null, {
    fgName: term.foreground?.name,
    fgArgv: term.foreground?.argv,
  });
}

type DrawerEditor = Pick<NonNullable<ReturnType<typeof terminalEditor>>, "value" | "signIn" | "shell" | "partial"> & {
  completion?: string | undefined;
};

function editor(term: Terminal, copilotStatusLine: boolean, text?: string): DrawerEditor | null {
  const agent = drawerAgent(term);
  const screen = text ?? readView(terminalRows, term.address, term.rows ?? null, { physical: agent === "opencode" });
  if (!screen) return null;
  const lines = screen.split("\n");
  if (!agent || agent === "antigravity") {
    return externalEditor(lines) || nativeModelPicker(lines, agent ?? "", term.status ?? null)
      ? null
      : { value: "", signIn: false, partial: false, shell: false };
  }
  const field = terminalEditor(lines, agent, {
    failed: (term.report?.state ?? term.status) === "error",
    columns: term.cols,
    copilotStatusLine,
  });
  if (field?.copilotRows && field.value.startsWith("/"))
    return { ...field, completion: copilotCommand(field.copilotRows, field.start, true) };
  return field;
}

function findTerminal(address: string) {
  const live: unknown[] = terminals();
  return live.filter(isTerminal).find((t) => t.address === address) ?? null;
}

function ownsEditor(term: Terminal, child?: number | null) {
  const launcher = launcherOf(term);
  if (
    (!launcher || launcher.kind === "tty") &&
    (term.program?.shell || isShellOrEditor(term.foreground?.name || term.foreground?.argv?.[0]))
  )
    return false;
  if (!launcher) return !child;
  if ((launcher.kind === "cmd" || launcher.unreported) && !child) return false;
  return agentOwner(exec, launcher, machineOf(term.address)).then((owner) => (!child || child === owner?.pid ? owner : null));
}

async function checkCommand(
  term: Terminal,
  typed: string,
  current: () => boolean,
  copilotStatusLine: boolean,
  child?: number | null,
  resume?: number,
  submit?: () => Promise<boolean>,
) {
  if (!typed || ![...typed].every(submit ? hcKey : editorKey) || term.report?.state === "blocked" || term.status === "blocked")
    return false;
  const source = drawerSource(term);
  const owner = ownsEditor(term, child);
  if ((owner !== true && !(await owner)) || !current()) return false;
  let field = editor(term, copilotStatusLine);
  if (!field) {
    const screen = await readScreen(hc, term.address);
    if (!screen.text) return false;
    field = editor(term, copilotStatusLine, screen.text);
  }
  const live = findTerminal(term.address);
  if (!isTerminal(live) || !sameInput(source, live) || !current()) return false;
  if (!field || field.signIn || field.partial || field.shell) return false;
  if (resume != null) return field.value.startsWith("/") && textHash(field.value) === resume;
  if (field.value) return false;
  return submit ? submit() : true;
}

export function writeCommand(term: Terminal, typed: string, current: () => boolean, copilotStatusLine = false, child?: number | null) {
  return checkCommand(term, typed, current, copilotStatusLine, child, undefined, () =>
    hc(["keys", term.address, ...[...typed].map((ch) => hcKey(ch) ?? ch)]).then(
      (r) => r.code === 0,
      () => false,
    ),
  );
}

export function attachedCommand(
  address: string,
  typed: string,
  current: () => boolean,
  copilotStatusLine = false,
  child?: number | null,
  resume?: number,
) {
  const term = findTerminal(address);
  if (!term || !terminalRows(address, 0, 0)) return null;
  return checkCommand(term, typed, current, copilotStatusLine, child, resume);
}

// A mod's close() has 250 ms. The chat that opened the drawer owns the
// terminal read and any subsequent key, including on a remote machine.
export function drawerSlash(address: string, overlay: string, attached: boolean, copilotStatusLine = false, child?: number | null) {
  const term = findTerminal(address);
  if (!term) return null;
  const source = drawerSource(term);
  const matches = (term: Terminal | null): term is Terminal => {
    if (!term || term.report?.state === "blocked") return false;
    const live = drawerSource(term);
    return (
      sameDrawer(source, live) &&
      (source.state === live.state || (source.state === "done" && live.state === "idle") || justCompleted(source, live))
    );
  };
  return {
    address,
    overlay,
    pending: null as Promise<boolean> | null,
    ownsSlash(screen: string | null | undefined) {
      return Boolean(screen && editor(term, copilotStatusLine, screen)?.value === "/");
    },
    async clear(cx: Context, current: () => boolean) {
      const before = findTerminal(address);
      if (!matches(before)) return false;
      const owner = await ownsEditor(before, child);
      if (!owner || !current()) return false;
      const on = machineOf(address);
      if (
        before.report?.app === "codex" &&
        launcherOf(before)?.kind !== "cmd" &&
        (on || window()?.platform === "linux" || settings()?.wsl)
      ) {
        const pid = owner === true ? before.foreground?.pid : owner.pid;
        if (!pid || !(await codexWaiting(exec, pid, on)) || !current()) return false;
      }
      const observe = async (previous?: string) => {
        // Both input paths acknowledge keys before the harness redraws.
        for (const delay of [0, 100]) {
          if (delay) await cx.sleep(delay);
          const screen = await readScreen(hc, address);
          const live = findTerminal(address);
          if (screen.error || !matches(live) || live.selection || !current()) return;
          if (!screen.text) continue;
          const field = editor(live, copilotStatusLine, screen.text);
          if (!field || field.signIn || field.partial || field.shell) return;
          if (field.value !== previous) return field;
        }
      };
      const press = (field: DrawerEditor, keys: string[]) => {
        const live = findTerminal(address);
        if (!matches(live) || live.selection || !current()) return false;
        const shown = editor(live, copilotStatusLine);
        return shown?.value === field.value && shown.completion === field.completion && pressTerminalKeys(address, keys);
      };
      let field = await observe();
      if (!field || !field.value) return !!field;
      if (field.value !== "/") {
        // Left hides Copilot's inline completion. A bare slash and a typed prefix can look identical.
        const preview = field.completion;
        if (!attached || field.value !== preview || (before.status !== "idle" && before.status !== "done") || !press(field, ["left"]))
          return false;
        field = await observe(preview);
        if (!field || field.completion !== preview) return false;
        if (field.value !== "/") {
          if (field.value.startsWith("/") && preview.startsWith(field.value)) press(field, ["right"]);
          return false;
        }
      }
      const args = clearCommand(address, drawerAgent(before));
      // hc keys can wait behind the view's typing connection and erase later edits.
      if (attached ? !press(field, args.slice(2)) : !current() || (await hc(args)).code !== 0) return false;
      return (await observe("/"))?.value === "";
    },
  };
}

export function pressTerminalKeys(terminal: string, keys: string[]) {
  if (!terminalRows(terminal, 0, 0)) return false;
  for (const key of keys) run("terminal.send_key", { terminal, keys: key === "ctrl+u" ? "ctrl-u" : key });
  return true;
}

export function typeCommand(address: string, text: string, previous = "") {
  // terminal.send_key and physical keys share the view's ordered typing connection.
  const press = (keys: string | null) => run("terminal.send_key", { terminal: address, keys });
  let prefix = 0;
  while (prefix < previous.length && previous[prefix] === text[prefix]) prefix++;
  for (let i = prefix; i < previous.length; i++) press("backspace");
  for (const ch of text.slice(prefix)) press(editorKey(ch));
}

// Codex reflows even a single long answer on a row-count change.
export function openCommandDrawer(
  target: Target,
  width: number,
  height: number,
  typed: string,
  copilotStatusLine = false,
  attached = false,
  source?: DrawerSource,
) {
  const { address } = target;
  const live = commandSource(address);
  if (source && !sameDrawer(source, live)) return;
  const agent = agentKeyOf(target);
  // A modal focuses only explicit terminal blocks. A new block cannot accept keys until it attaches.
  const focus = (attached || !typed) && !props()?.overlay && focused();
  const span = agent === "pi" ? 1 : agent === "codex" && height ? Math.round(height) : 0.62;
  const origin =
    focus && focus.terminal === address && !focus.shown && focus.pane
      ? { pane: focus.pane, agent: focus.agent === address, height: span }
      : null;
  if (attached) typeCommand(address, typed);
  const overlay = openOverlay({
    kind: origin ? "window" : "dialog",
    width: width ? Math.round(width) : 0.8,
    height: span,
    layout: {
      id: "agent-chat-drawer",
      type: "column",
      children: [
        {
          id: "agent-chat-drawer-bar",
          type: "block",
          size: { px: BAR_PX },
          content: {
            mod: "agent-chat",
            props: {
              part: "drawer",
              source: source ?? live,
              terminal: address,
              origin,
              typed,
              attached,
              copilotStatusLine,
              ...(target.launcher ? { child: target.processId } : {}),
            },
          },
        },
        {
          id: "agent-chat-drawer-terminal",
          type: "block",
          content: origin?.agent ? { agent: "focused" } : origin ? { tab: "active" } : { terminal: address },
        },
      ],
    },
  });
  if (overlay && origin) run("pane.focus", { pane: origin.pane });
  return overlay;
}

type Origin = { pane: string; agent: boolean; height: number };

const mountedDrawers = new Map<string, DrawerBar>();

export class DrawerBar {
  static confirming = new Set<string>();
  static visible = new Map<string, string>();
  closed = false;
  disposed = false;
  address: string;
  overlay: string;
  private source: DrawerSource;
  private origin: Origin | null;
  delivery: "pending" | "sent" | "unsent" = "unsent";
  typed: string;
  child: number | null;
  copilotStatusLine: boolean;
  inputFailed = false;
  private failureShown = false;
  private watchTimer: Task | undefined;
  constructor(
    p: {
      terminal: string;
      origin?: Origin | null;
      overlay: string;
      source?: DrawerSource | null;
      typed: string;
      attached?: boolean;
      copilotStatusLine: boolean;
      child?: number | null;
    },
    cx: Context,
  ) {
    this.address = p.terminal;
    this.origin = p.origin ?? null;
    this.overlay = p.overlay;
    this.typed = p.typed;
    this.child = p.child ?? null;
    this.copilotStatusLine = p.copilotStatusLine;
    const term = this.term();
    this.source = p.source ?? drawerSource(term);
    if (checking() || !term) return;
    DrawerBar.visible.set(this.overlay, this.address);
    if (p.attached) {
      this.delivery = "sent";
      run("agent-chat.command-entered-" + this.overlay, {});
    } else if (this.typed) {
      mountedDrawers.set(this.overlay, this);
      run("agent-chat.command-ready-" + this.overlay, {});
    }
    this.watch(cx);
  }

  // Herdr cancels the drawer's tasks on close, even after hc accepted a key.
  // Only the opening chat can own the write through its acknowledgement.
  static enter(overlay: string, cx: Context) {
    const bar = mountedDrawers.get(overlay);
    if (!bar) return;
    mountedDrawers.delete(overlay);
    if (bar.closed) return;
    bar.delivery = "pending";
    cx.spawn(async () => {
      let sent = false;
      try {
        const term = bar.term();
        if (term && sameInput(bar.source, term) && !bar.closed)
          sent = await writeCommand(term, bar.typed, () => !bar.closed, bar.copilotStatusLine, bar.child);
      } finally {
        bar.delivery = sent ? "sent" : "unsent";
        if (sent) run("agent-chat.command-entered-" + overlay, {});
        else bar.inputFailed = true;
        if (bar.disposed) bar.finishDelivery();
      }
    });
  }

  term() {
    return findTerminal(this.address);
  }

  watch(cx: Context) {
    this.watchTimer = cx.timer.after(WATCH_MS, (cx) => {
      this.watchTimer = undefined;
      if (this.closed) return;
      const origin = this.origin;
      const focus = origin ? focused() : null;
      if (origin && (focus?.pane !== origin.pane || focus.terminal !== this.address || (origin.agent && focus.agent !== this.address)))
        return this.close(!!focus?.terminal && focus.terminal !== this.address);
      const term = this.term();
      if (!term || !sameDrawer(this.source, drawerSource(term))) return this.close();
      if (this.inputFailed && !this.failureShown) {
        this.failureShown = true;
        cx.notify();
      }
      this.watch(cx);
    });
  }

  private stopWatching() {
    this.closed = true;
    DrawerBar.visible.delete(this.overlay);
    DrawerBar.confirming.delete(this.overlay);
    this.watchTimer?.cancel();
    this.watchTimer = undefined;
  }

  close(refocus = true) {
    if (this.closed) return;
    this.stopWatching();
    if (this.overlay) closeOverlay(this.overlay);
    if (refocus) run("agent-chat.focus", {});
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    mountedDrawers.delete(this.overlay);
    if (!this.closed) run("agent-chat.focus", {});
    this.stopWatching();
    if (this.delivery !== "pending") this.finishDelivery();
  }

  finishDelivery() {
    if (!this.typed) return;
    if (this.delivery === "unsent") run("agent-chat.command-cancelled-" + this.overlay, {});
    else run("agent-chat.command-closed-" + this.overlay, {});
  }

  render(t: Theme) {
    const term = this.term();
    const program = term && this.child && launcherOf(term)?.unreported ? claudeProgram(terminals()) : term?.program;
    return h_flex()
      .id("agent-chat-drawer-bar")
      .on_mouse_down_out(({ local_position: point, bounds }, cx) => {
        if (!this.origin || !point || !bounds) return;
        const { height } = this.origin;
        const bottom = height * (height <= 1 ? globalThis.window.viewport_size().height : Number(settings()?.zoom) || 1);
        if (point.x >= 0 && point.x < bounds.width && point.y >= 0 && point.y < bottom) return;
        cx.stop_propagation();
        this.close();
      })
      .size_full()
      .px(12)
      .gap(8)
      .items_center()
      .bg(t.chrome)
      .border_b_1()
      .border_color(t.border)
      .child(programIcon(program, 14, t.foreground))
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(TEXT.ui)
          .text_color(this.inputFailed ? t.ansi1 : t.muted)
          .child(
            this.inputFailed
              ? "Could not confirm input. Check the terminal before retrying."
              : `${program?.name ?? "Agent"} commands · Esc goes to the agent · click outside to return`,
          ),
      )
      .child(
        actionButton(t, "agent-chat-drawer-close", "Back to chat")
          .size(24)
          .items_center()
          .justify_center()
          .rounded(RADIUS.control)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => this.close())
          .child(icon("close", 12, t.muted)),
      );
  }
}
