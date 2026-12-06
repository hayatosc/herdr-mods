import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Button, Input, InputState, ScrollHandle } from "gpui-base";
import { indexHistory, indexProjectHistory, HISTORY_PAGE_SIZE } from "./history-search.js";

const EMPTY = [];
const ROW_HEIGHT = 29;

function button(t, id, label, click) {
  return Button.new(id).tab_stop(true).accessibility_label(label).px(6).py(3).rounded(5)
    .border_1().border_color(t.surface).focus(s => s.border_color(t.accent))
    .text_size(11).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_click((_event, cx) => click(cx)).child(label);
}

export class HistoryNavigator {
  constructor(cx) {
    this.input = InputState.new({ placeholder: "Find messages…" });
    this.focus = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.page = 0;
    this.selectedId = null;
    this.generation = 0;
    this.input.on("change", (_e, cx) => {
      this.generation++;
      this.projectError = null;
      this.page = 0;
      this.selectedId = null;
      this.revealedId = null;
      this.pendingSubmit = null;
      this.openedHit = null;
      this.options?.onQueryChange?.();
      this.scroll.scroll_to_item(0);
      cx.notify();
    });
    this.input.on("submit", (e, cx) => this.step(e.shift ? -1 : 1, cx, true));
  }

  focusQuery() {
    this.input.focus();
    this.input.set_selected_range({ start: 0, end: this.input.value().length });
  }

  open(owner) {
    this.generation++;
    this.project = false;
    this.projectError = null;
    this.pendingSubmit = null;
    if (owner !== this.owner) {
      this.page = 0;
      this.selectedId = null;
      this.revealedId = null;
      this.options = null;
      this.last = null;
      this.input.set_value("");
    }
    this.owner = owner;
    this.focusQuery();
  }

  close() {
    this.generation++;
    this.options = null;
    this.last = null;
    this.revealedId = null;
    this.pendingSubmit = null;
    this.project = false;
    this.projectError = null;
  }

  results() {
    const messages = this.options?.entry?.messages || EMPTY;
    const query = this.input.value();
    const earlier = this.options?.archive?.messages || EMPTY;
    const chats = this.project ? this.options?.openChats : null;
    const sameChats = chats === this.last?.chats || Boolean(chats && this.last?.chats?.length === chats.length &&
      chats.every((chat, i) => chat.key === this.last.chats[i].key && chat.messages === this.last.chats[i].messages &&
        chat.label === this.last.chats[i].label));
    if (this.last?.messages !== messages || this.last.query !== query || this.last.earlier !== earlier || !sameChats) {
      const previous = this.openedHit || this.last?.result?.rows.find(row => row.id === this.selectedId);
      const index = chats ? indexProjectHistory(chats, query) : indexHistory(earlier.length ? [...earlier, ...messages] : messages, query);
      const position = index.positionOf(previous);
      if (position >= 0) this.page = Math.floor(position / HISTORY_PAGE_SIZE);
      if (this.openedHit && position >= 0) {
        this.selectedId = this.revealedId = index.page(this.page).rows[position % HISTORY_PAGE_SIZE].id;
      }
      this.openedHit = null;
      this.last = { messages, query, earlier, chats, index };
    }
    this.page = Math.min(this.page, Math.max(0, Math.ceil(this.last.index.total / HISTORY_PAGE_SIZE) - 1));
    if (this.last.page !== this.page) {
      this.last.page = this.page;
      this.last.result = this.last.index.page(this.page);
    }
    return this.last.result;
  }

  reveal(row, cx) {
    if (!row || !this.options) return;
    this.pendingSubmit = null;
    this.selectedId = row.id;
    this.revealedId = row.id;
    if (row.chatKey) this.options.onProjectJump(row, cx);
    else this.options.onJump(row.messageId, cx, row, Boolean(this.input.value().trim()));
  }

  step(direction, cx, submit = false) {
    const { rows, total } = this.results();
    if (!this.options) return;
    if (!total) {
      const { entry, archive, searchingSoon } = this.options;
      if (submit && this.input.value().trim() && (searchingSoon || archive?.busy || entry?.pendingHistory || !entry)) {
        this.pendingSubmit = { query: this.input.value(), address: this.options.address, session: entry?.sessionId, direction };
      }
      return;
    }
    const current = Math.max(0, rows.findIndex(row => row.id === this.selectedId));
    if (submit && (this.project || !this.input.value().trim() || (direction > 0 && rows[current].id !== this.revealedId))) {
      this.reveal(rows[current], cx);
      return;
    }
    const at = this.page * HISTORY_PAGE_SIZE + current;
    const { entry, archive } = this.options;
    if (!this.project && direction > 0 && at + 1 === total && entry?.sessionLookup && this.input.value().trim() &&
        entry.hasEarlier && (archive?.more ?? true)) {
      this.pendingSubmit = { query: this.input.value(), address: this.options.address, session: entry.sessionId,
        direction, after: rows[current].id };
      this.options.onSearchEarlier(cx);
      return;
    }
    this.pendingSubmit = null;
    const position = (at + direction + total) % total;
    this.page = Math.floor(position / HISTORY_PAGE_SIZE);
    const offset = position % HISTORY_PAGE_SIZE;
    const next = this.results().rows[offset];
    this.scroll.scroll_to_item(offset);
    if (this.input.value().trim() && !this.project) this.reveal(next, cx);
    else { this.selectedId = next.id; cx.notify(); }
  }

  changePage(delta, cx) {
    this.page = Math.max(0, this.page + delta);
    this.selectedId = null;
    this.revealedId = null;
    this.scroll.scroll_to_item(0);
    this.input.focus();
    cx.notify();
  }

  key(e, cx) {
    if (e.key === "escape") {
      cx.stop_propagation();
      this.options.onClose(cx);
    } else if (e.key === "up" || e.key === "down") {
      cx.stop_propagation();
      this.step(e.key === "down" ? 1 : -1, cx);
    }
  }

  render(t, options, cx) {
    if (this.project && !options.openChats?.length) {
      this.project = false;
      this.last = null;
      this.page = 0;
      this.selectedId = null;
      this.revealedId = null;
    }
    const previous = this.options;
    if (previous && (previous.address !== options.address ||
        (previous.entry?.sessionId != null && previous.entry.sessionId !== options.entry?.sessionId) ||
        (previous.entry?.processId != null && previous.entry.processId !== options.entry?.processId))) {
      this.generation++;
      this.page = 0;
      this.selectedId = null;
      this.revealedId = null;
      this.pendingSubmit = null;
      this.last = null;
    }
    this.options = options;
    const { rows, more, tooLong, total } = this.results();
    const waiting = !options.entry || options.entry.pendingHistory;
    const pending = this.pendingSubmit;
    const searching = Boolean(this.input.value().trim());
    const remaining = !this.project && options.entry?.hasEarlier && (options.archive?.more ?? true);
    const current = rows.findIndex(row => row.id === this.selectedId);
    const atEnd = current >= 0 && this.page * HISTORY_PAGE_SIZE + current + 1 === total;
    if (options.archive?.error) this.pendingSubmit = null;
    else if (pending && cx && rows.length && !(pending.after && remaining && atEnd)) {
      this.pendingSubmit = null;
      if (pending.address === options.address && (!pending.session || pending.session === options.entry?.sessionId)) {
        const generation = this.generation;
        cx.timer.after(0, cx => {
          if (this.generation === generation && this.options?.address === options.address && this.options?.entry?.sessionId === options.entry?.sessionId &&
              this.input.value() === pending.query && (pending.after ? this.selectedId === pending.after : !this.revealedId)) {
            this.step(pending.direction, cx, !pending.after);
          }
        });
      }
    } else if (pending && (!rows.length || (pending.after && atEnd)) && remaining && cx && options.archive && !options.archive.busy &&
               pending.scanned !== options.archive.messages) {
      // The native Unicode prefilter can return rows which JS does not match.
      pending.scanned = options.archive.messages;
      cx.timer.after(0, cx => {
        if (this.pendingSubmit === pending && this.options?.address === options.address) this.options.onSearchEarlier(cx);
      });
    } else if (!waiting && !options.archive?.busy && !options.searchingSoon && !rows.length) {
      this.pendingSubmit = null;
    }
    const scopeLabel = this.project ? " in loaded messages from visited open chats" : remaining ? (options.archive?.messages.length ? " in searched history" : " in loaded history")
      : options.entry?.source === "terminal" ? " in recent terminal output" : "";
    let emptyLabel = searching ? "No matches" + scopeLabel + "." : "No prompts" + scopeLabel + ".";
    if (waiting) emptyLabel = "Waiting for conversation history…";
    if (tooLong) emptyLabel = "Use 256 characters or fewer.";
    const selected = rows.find((r) => r.id === this.selectedId) || rows[0];
    const style = (node) => node.text_size(11).text_color(t.muted);
    return v_flex().id("history-search").track_focus(this.focus).on_key_down((e, cx) => this.key(e, cx))
      .flex_none().w_full().px(12).py(6).gap(4).bg(t.surface).border_b(1).border_color(t.border)
      .child(h_flex().h(30).items_center().gap(7)
        .child(h_flex().h_full().flex_1().min_w(0).items_center().px(8).gap(6).rounded(7)
          .border_1().border_color(t.border).bg(t.background)
          .child(svg("mods/agent-chat/icons/turns.svg").size(13).flex_none().text_color(t.dim))
          .child(Input.new(this.input).h_full().flex_1().min_w(0).text_size(12).text_color(t.foreground)))
        .when(options.openChats?.length > 1, bar => bar.child(button(t, "history-scope",
          this.project ? "This chat" : "Visited open chats", cx => {
            this.project = !this.project;
            this.projectError = null;
            this.page = 0;
            this.selectedId = this.revealedId = this.pendingSubmit = null;
            this.generation++;
            this.scroll.scroll_to_item(0);
            this.focusQuery();
            cx.notify();
          }).tooltip(this.project ? "Search this conversation" : "Search loaded messages in this project’s visited open chats")))
        .when(!this.project && searching && total > 1, bar => bar
          .child(button(t, "history-previous-hit", "Previous", cx => this.step(-1, cx)).tooltip("Previous match · Shift+Enter"))
          .child(button(t, "history-next-hit", "Next", cx => this.step(1, cx, true)).tooltip("Next match · Enter")))
        .child(button(t, "history-close", "Close", options.onClose).tooltip("Close conversation search · Esc")))
      .when(rows.length > 0, (panel) => panel.child(v_flex().id("history-matches").role("list_box")
        .h(Math.min(rows.length, 4) * ROW_HEIGHT).min_h(0).overflow_y_scrollbar().track_scroll(this.scroll)
        .children(rows.map((row) => {
          const on = row === selected;
          return h_flex().id("history-row-" + row.id).role("list_box_option").aria_selected(on)
            .h(ROW_HEIGHT).w_full().flex_none().items_center().gap(8).px(7).rounded(5).cursor_pointer()
            .when(on, (el) => el.bg(t.raised)).hover((s) => s.bg(t.hover))
            .accessibility_label([row.chatLabel, row.label, row.snippet].filter(Boolean).join(" "))
            .on_click((_e, cx) => { if (this.options === options) this.reveal(row, cx); })
            .child(style(div().max_w(162).truncate()).child(row.chatLabel || row.label))
            .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(row.snippet));
        }))))
      .when(Boolean(this.projectError), panel => panel.child(style(div().px(4).py(3)).child(this.projectError)))
      .when(!rows.length && !options.archive?.busy && !options.searchingSoon, (panel) => panel.child(style(div().px(4).py(3)).child(emptyLabel)))
      .when(Boolean(options.entry?.hasEarlier || this.page || more || rows.length), (panel) => panel.child(
        h_flex().gap(3).items_center()
          .child(style(div().flex_1().min_w(0).truncate()).child(searching
            ? `${total ? this.page * HISTORY_PAGE_SIZE + rows.indexOf(selected) + 1 : 0} of ${total}${scopeLabel}`
            : this.project ? "Recent prompts in visited open chats" : "Recent prompts"))
          .when(this.page > 0, (row) => row.child(button(t, "history-prev", "Newer", (cx) => this.changePage(-1, cx))))
          .when(more, (row) => row.child(button(t, "history-next", "Older", (cx) => this.changePage(1, cx))))
          .when(Boolean(searching && remaining && !tooLong), row => row
            .when(Boolean(options.archive?.error), bar => bar.child(style(div()).child(options.archive.error)))
            .child(options.archive?.busy || options.searchingSoon ? style(div().px(6)).child("Searching earlier messages…")
              : button(t, "history-search-earlier", options.archive?.error ? "Retry" :
                options.archive?.messages.length ? "Find more matches" : "Search earlier messages", options.onSearchEarlier)))
          .when(Boolean(!this.project && !searching && options.entry?.hasEarlier && !more), (row) => row.child(options.loading
            ? style(div().px(6)).child("Loading…")
            : button(t, "history-load", "Load earlier", options.onLoadEarlier)))
      ));
  }
}
