import type { Context } from "gpui-kit";
import type { Theme } from "../ui.ts";
import { isTerminal } from "../core/target.ts";
import { checking, closeOverlay, hc, openOverlay, run, terminals } from "herdr";
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { actionButton, icon, programIcon } from "../ui.ts";
import { RADIUS, TEXT } from "../../../../../shared/look.ts";

// Slash commands, skills, model and settings menus belong to the harness: each
// one draws them in its own editor. The chat shows that editor, live, in a
// dialog instead of re-implementing every harness's commands and menus.

const BAR_PX = 36;
const WATCH_MS = 150;
// One-character keys that hc keys names as themselves.
const PLAIN_KEY = /^[a-z0-9/.-]$/;

/** The keys.json name for typing `ch` into a terminal, or null. */
export function keyFor(ch: string) {
  if (ch === " ") return "space";
  return PLAIN_KEY.test(ch) ? ch : null;
}

/**
 * Opens the harness editor for `address` over the chat. `width` keeps the
 * terminal's columns, so the harness does not reflow its transcript.
 */
export function openCommandDrawer({ address, width, typed = "" }: { address: string; width?: number | undefined; typed?: string }) {
  return openOverlay({
    kind: "dialog",
    width: width ? Math.round(width) : 0.8,
    height: 0.62,
    layout: {
      id: "agent-chat-drawer",
      type: "column",
      children: [
        {
          id: "agent-chat-drawer-bar",
          type: "block",
          size: { px: BAR_PX },
          content: { mod: "agent-chat", props: { part: "drawer", terminal: address, typed } },
        },
        { id: "agent-chat-drawer-terminal", type: "block", content: { terminal: address } },
      ],
    },
  });
}

/**
 * The bar above the drawer's terminal. It hands the keyboard to the harness,
 * types what the composer already received, and closes the drawer once the
 * command starts a turn or asks for approval, where the chat takes over.
 */
export class DrawerBar {
  closed = false;
  address: string;
  overlay: string;
  identity: string | null;
  startStatus: string | null;
  constructor(p: { terminal: string; overlay: string; typed: string }, cx: Context) {
    this.address = p.terminal;
    this.overlay = p.overlay;
    const term = this.term();
    this.identity = term ? [term.foreground?.pid ?? term.pid, term.created_ms].join(":") : null;
    this.startStatus = term?.status ?? null;
    if (checking() || !term) return;
    // Herdr-core writes these: the dialog's own input channel attaches some
    // time after its view, and terminal.send_key drops keys until then.
    const keys = [...String(p.typed ?? "")].map(keyFor).filter((k) => k !== null);
    if (keys.length) cx.spawn(() => hc(["keys", this.address, ...keys]));
    this.watch(cx);
  }

  term() {
    return (
      terminals()
        .filter(isTerminal)
        .find((t) => t.address === this.address) ?? null
    );
  }

  watch(cx: Context) {
    cx.timer.after(WATCH_MS, (cx) => {
      if (this.closed) return;
      const term = this.term();
      const identity = term ? [term.foreground?.pid ?? term.pid, term.created_ms].join(":") : null;
      const status = term?.status ?? null;
      const started = status !== this.startStatus && (status === "working" || status === "blocked");
      if (!term || identity !== this.identity || started) return this.close();
      this.watch(cx);
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.overlay) closeOverlay(this.overlay);
    run("agent-chat.focus", {});
  }

  render(t: Theme) {
    const term = this.term();
    return h_flex()
      .id("agent-chat-drawer-bar")
      .size_full()
      .px(12)
      .gap(8)
      .items_center()
      .bg(t.chrome)
      .border_b_1()
      .border_color(t.border)
      .child(programIcon(term?.program, 14, t.foreground))
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(TEXT.ui)
          .text_color(t.muted)
          .child(`${term?.program?.name ?? "Agent"} commands · Esc goes to the agent · click outside to return`),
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
