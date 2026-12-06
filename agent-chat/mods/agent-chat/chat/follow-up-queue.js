import { div } from "gpui-kit";
import { h_flex, v_flex, Button, Textarea, TextareaState } from "gpui-base";
import { QueueDelivery } from "./queue-delivery.js";


function button(t, id, label, action, disabled = false, accessible = label) {
  return Button.new(id).tab_stop(true).accessibility_label(accessible).disabled(disabled)
    .flex_none().px(6).py(3).rounded(5).text_size(11.5)
    .border_1().border_color(t.surface).focus(s => s.border_color(t.accent))
    .text_color(disabled ? t.dim : t.foreground)
    .when(!disabled, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click(action))
    .child(label);
}

export class FollowUpQueue extends QueueDelivery {
  constructor(view, store) {
    super(view, store);
    this.open = false;
    this.editor = TextareaState.new({ rows: 1 });
    this.editor.set_auto_grow(1, 4);
    this.editor.on("change", (_e, cx) => {
      if (!this.edit) return;
      const { address, id } = this.edit;
      if (this.isDelivering(id)) return;
      const items = this.store.queue(address);
      const item = items.find(item => item.id === id);
      if (!item || item.text === this.editor.value()) return;
      item.text = this.editor.value();
      this.store.saveQueue(address, items);
      cx.notify();
    });
  }

  render(t, active) {
    const addr = active.address;
    const items = this.store.queue(addr);
    if (!items.length) return null;
    const failedTurn = active.status === "error";
    const armed = this.watch?.address === addr && !failedTurn;
    const ready = (failedTurn || ["done", "idle"].includes(active.status)) && !this.view.waitingForChoice(active);
    const count = items.length;
    const { id: headId, text: headText, deliveryUnconfirmed } = items[0];
    const command = this.commandFor(active, headText);
    const request = command?.dispatch ? this.view.actionSnapshot(active) : null;
    const title = this.pending ? "Sending…" : command?.loading ? "Reading agent commands…" : command ? "Review queued command" : armed ? "Queued for next turn" :
      deliveryUnconfirmed ? "Queue paused · check delivery" : failedTurn ? "Queue paused after an error" : "Queue paused";
    const session = this.view.cache.get(addr)?.sessionId;
    const here = () => {
      const current = this.view.resolveActiveTarget().active;
      return this.view.currentAddress === addr && current?.address === addr && current.app === active.app &&
        current.processId === active.processId && this.view.cache.get(addr)?.sessionId === session;
    };
    const edit = this.edit;
    return v_flex().w_full().min_w(0).rounded(10).border_1().border_color(t.border).bg(t.surface)
      .child(h_flex().w_full().min_w(0).items_center().px(9).py(4)
        .child(Button.new("queue-expand").tab_stop(true).accessibility_label(`${this.open ? "Collapse" : "Expand"} queue, ${count} follow-ups`)
          .flex_1().min_w(0).truncate().text_size(12).font_medium().border_1().border_color(t.surface)
          .focus(s => s.border_color(t.accent)).text_color(t.foreground).cursor_pointer().tooltip(this.open ? "Collapse queue" : "Expand queue")
          .on_click((_e, cx) => {
            this.open = !this.open;
            if (!this.open && this.edit) {
              this.edit = null;
              this.view.focusEditor();
            }
            cx.notify();
          })
          .child(`${this.open ? "▾" : "▸"}  ${title} · ${count}`))
        .when(!this.pending && !edit && !command, el => el.child(
          button(t, "queue-control", armed ? "Pause" : deliveryUnconfirmed ? "Resend next" :
            ready && (count === 1 || failedTurn) ? "Send next" : "Resume queue", (_e, cx) => {
            if (!here()) return;
            const next = this.store.queue(addr)[0];
            if (!armed && (next?.id !== headId || next.text !== headText ||
                Boolean(next.deliveryUnconfirmed) !== Boolean(deliveryUnconfirmed))) return;
            if (armed) this.pause();
            else if (ready) this.advance(active, cx, true, session);
            else this.arm(active);
            cx.notify();
          }, !armed && ((!ready && (deliveryUnconfirmed || active.status !== "working")) || !items[0].text.trim()))
        )))
      .when(command?.dispatch && !this.pending && !edit, el => el.child(v_flex().px(9).py(4).gap(4)
        .child(div().text_size(12).child(`${active.app} · ${addr}\n${headText}`))
        .child(button(t, "queue-run-command", deliveryUnconfirmed ? "Run command again" : "Run command", (_e, cx) => {
          if (here()) this.runReviewedCommand(active, items[0], request, cx);
        }, !ready || (command.requiresArgs && headText.trim() === command.dispatch), `Run ${headText} in ${active.app} on ${addr}`))))
      .when(deliveryUnconfirmed && !this.pending, el => el.child(
        div().px(9).pb(4).text_size(11).text_color(t.muted).child("Check the conversation first. Remove this follow-up if it arrived.")))
      .when(this.open, el => el.child(v_flex().id("queue-items").max_h(140).overflow_y_scrollbar().px(9).pb(4)
        .children(items.map((item, index) => {
          const editing = edit?.address === addr && edit.id === item.id;
          const locked = this.isDelivering(item.id);
          return v_flex().child(h_flex().w_full().min_w(0).items_center().gap(4).py(2)
            .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted)
              .child(editing ? "Editing follow-up" : item.text.trim().replace(/\s+/gu, " ") || "Empty message"))
            .when(index > 0 && !edit, row => row.child(button(t, `queue-first-${item.id}`, "Move to front", (_e, cx) => {
              if (here()) this.moveToFront(addr, item.id);
              cx.notify();
            }, Boolean(this.pending) || this.isDelivering(items[0].id), `Move follow-up ${index + 1} to front`)))
            .child(button(t, `queue-edit-${item.id}`, editing ? "Done" : "Edit", (_e, cx) => {
              if (!here() || this.isDelivering(item.id)) return;
              this.pause();
              if (!editing) {
                this.editor.set_value(item.text);
                this.edit = { address: addr, id: item.id };
                cx.timer.after(0, () => {
                  if (here() && this.edit?.id === item.id) this.editor.focus();
                });
              } else this.view.focusEditor();
              cx.notify();
            }, locked || Boolean(this.view.answer), editing ? "Finish editing follow-up" : `Edit follow-up ${index + 1}`))
            .child(button(t, `queue-remove-${item.id}`, "Remove", (_e, cx) => {
              if (!here() || this.isDelivering(item.id)) return;
              const rest = this.store.queue(addr).filter(candidate => candidate.id !== item.id);
              this.store.saveQueue(addr, rest);
              if (!rest.length || editing) this.pause();
              cx.notify();
            }, locked, `Remove follow-up ${index + 1}`)))
            .when(editing, row => row.child(Textarea.new(this.editor).w_full().px(6).py(4)
              .rounded(5).bg(t.background).text_size(13).text_color(t.foreground)));
        }))));
  }
}
