import { slashCommandHead } from "./native-commands.js";

// Store separately by machine-qualified terminal address. An update to one
// thread must never write an older snapshot of another thread's draft.
export class ComposerState {
  constructor(storage) {
    this.storage = storage;
    this.memory = new Map();
  }

  read(kind, address) {
    if (!address) return null;
    const key = `composer.v1.${kind}.${address}`;
    if (this.memory.has(key)) return this.memory.get(key);
    try {
      return JSON.parse(this.storage?.getItem(key) ?? "null");
    } catch {
      return null;
    }
  }

  write(kind, address, value, { requirePersistence = false } = {}) {
    if (!address) return;
    const key = `composer.v1.${kind}.${address}`;
    if (this.storage) {
      try {
        if (value === null) this.storage.removeItem(key);
        else this.storage.setItem(key, JSON.stringify(value));
        this.memory.delete(key);
        return;
      } catch (error) {
        if (requirePersistence) throw error;
      }
    }
    this.memory.set(key, value);
  }

  validDraft(draft) {
    if (typeof draft?.value !== "string" || !draft.value) return null;
    const { start, end } = draft.range ?? {};
    const valid = Number.isInteger(start) && Number.isInteger(end) &&
      Math.min(start, end) >= 0 && Math.max(start, end) <= draft.value.length;
    return { value: draft.value, range: valid ? { start, end } : null };
  }

  draft(address) {
    return this.validDraft(this.read("draft", address));
  }

  answers(address) {
    const saved = this.read("draft", address)?.answers;
    return Array.isArray(saved) ? saved.filter(a => typeof a?.key === "string" && this.validDraft(a)) : [];
  }

  writeDraft(address, draft, answers) {
    this.write("draft", address, answers.length ? { ...draft, answers } : draft);
  }

  saveDraft(address, value, range) {
    this.writeDraft(address, value ? { value, range } : null, this.answers(address));
  }

  saveAnswer(address, scope, value, range) {
    const answers = this.answers(address).filter(answer => answer.key !== scope.key);
    if (value) answers.push({ key: scope.key, group: scope.group, page: scope.page, value, range });
    this.writeDraft(address, this.draft(address), answers);
  }

  // Preserve abandoned answers in the ordinary draft in the same storage
  // write that retires them. A reload cannot append a recovered answer twice.
  recoverAnswers(address, current, sending) {
    const answers = this.answers(address);
    const abandoned = answers.filter(answer => {
      const sibling = current?.group && current.group === answer.group && current.page !== answer.page;
      return answer.key !== current?.key && answer.key !== sending && !sibling;
    });
    if (!abandoned.length) return null;
    if (abandoned[0].group && abandoned.every(answer => answer.group === abandoned[0].group)) {
      abandoned.sort((a, b) => a.page - b.page);
    }
    const draft = this.draft(address);
    const value = [draft?.value, ...abandoned.map(a => a.value)].filter(Boolean).join("\n\n");
    const recovered = { value, range: draft?.range || { start: value.length, end: value.length } };
    this.writeDraft(address, recovered, answers.filter(answer => !abandoned.includes(answer)));
    return recovered;
  }

  queue(address) {
    const data = this.read("outbox", address);
    return Array.isArray(data)
      ? data.filter(item => typeof item?.id === "string" && typeof item.text === "string")
      : [];
  }

  saveQueue(address, items, options) {
    this.write("outbox", address, items.length ? items : null, options);
  }
}

const delivering = new Set();

export class QueueDelivery {
  constructor(view, store) {
    this.view = view;
    this.store = store;
    this.watch = null;
    this.edit = null;
  }

  isDelivering(id) {
    return delivering.has(id);
  }

  pause() {
    this.watch = null;
    this.edit = null;
  }

  beginDelivery(address, head) {
    const attempt = { address, head, wrote: false };
    this.attempt = attempt;
    this.pending = head.id;
    delivering.add(head.id);
    return attempt;
  }

  beforeWrite(attempt) {
    const items = this.store.queue(attempt.address);
    const head = items[0];
    if (this.attempt !== attempt || head?.id !== attempt.head.id || head.text !== attempt.head.text ||
        Boolean(head.deliveryUnconfirmed) !== Boolean(attempt.head.deliveryUnconfirmed)) {
      throw new Error("The queued message changed. Review it before sending.");
    }
    // Closing the view cancels its JS continuation. Save the uncertainty
    // before calling hc: the terminal can receive the text even after close.
    try {
      this.store.saveQueue(attempt.address, [{ ...head, deliveryUnconfirmed: true }, ...items.slice(1)], { requirePersistence: true });
    } catch {
      throw new Error("Could not save the queue. This attempt stopped before sending. Check storage and retry.");
    }
    attempt.wrote = true;
  }

  finishDelivery(attempt, sent, error) {
    if (this.attempt !== attempt) return false;
    const items = this.store.queue(attempt.address);
    const item = items.find(row => row.id === attempt.head.id && row.text === attempt.head.text);
    if (item) {
      if (sent) this.store.saveQueue(attempt.address, items.filter(row => row !== item));
      else if (error?.deliveryUnconfirmed) {
        if (!item.deliveryUnconfirmed) this.store.saveQueue(attempt.address, items.map(row =>
          row === item ? { ...row, deliveryUnconfirmed: true } : row));
      } else if (attempt.wrote && !attempt.head.deliveryUnconfirmed) {
        // The core explicitly refused this first attempt before typing anything.
        delete item.deliveryUnconfirmed;
        this.store.saveQueue(attempt.address, items);
      }
    }
    this.releaseDelivery();
    return true;
  }

  releaseDelivery() {
    if (this.attempt) delivering.delete(this.attempt.head.id);
    this.attempt = null;
    this.pending = null;
  }

  close() {
    this.pause();
    this.releaseDelivery();
  }

  arm(active) {
    this.watch = {
      ...this.view.actionSnapshot(active),
      session: this.view.cache.get(active.address)?.sessionId,
      sawWorking: active.status === "working",
    };
  }

  observe(active) {
    if (this.watch?.address !== active.address || active.app !== this.watch.app) return;
    if (active.status === "working") this.watch.sawWorking = true;
    if (active.status === "error" && !this.pending) this.watch = null;
  }

  add(active, text) {
    const items = this.store.queue(active.address);
    items.push({ id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`, text });
    this.store.saveQueue(active.address, items);
    // A restored or deliberately paused queue remains paused when appended to.
    if (items.length === 1 && active.status === "working") this.arm(active);
    this.open = true;
  }

  moveToFront(address, id) {
    const items = this.store.queue(address);
    const index = items.findIndex(item => item.id === id);
    if (index <= 0 || this.edit || this.pending || delivering.has(items[0].id) || delivering.has(id)) return;
    const [next] = items.splice(index, 1);
    this.store.saveQueue(address, [next, ...items]);
  }

  commandFor(active, text) {
    const head = slashCommandHead(text);
    if (!head) return null;
    const catalog = this.view.getCommandCatalog(active);
    const item = catalog.items.find(option => option.dispatch === head);
    if (item) return item.category === "skill" ? null : item;
    if (catalog.loading) return { loading: true };
    if (catalog.unavailable || catalog.agent === "generic") return { dispatch: head, mode: "passthrough", category: "custom" };
    return null;
  }

  runReviewedCommand(active, head, request, cx) {
    const view = this.view, addr = active.address;
    const sameItem = () => {
      const next = this.store.queue(addr)[0];
      return next?.id === head.id && next.text === head.text &&
        Boolean(next.deliveryUnconfirmed) === Boolean(head.deliveryUnconfirmed || this.attempt?.wrote);
    };
    if (this.pending || delivering.has(head.id) || !sameItem() || view.sendingTo.has(addr) ||
        !view.isActionTarget(request) || view.waitingForChoice(active) || !["idle", "done", "error"].includes(active.status)) return;
    const command = this.commandFor(active, head.text);
    if (!command?.dispatch || (command.requiresArgs && head.text.trim() === command.dispatch)) return;
    this.pause();
    const attempt = this.beginDelivery(addr, head);
    const current = () => this.attempt === attempt && sameItem() && this.commandFor(active, head.text)?.dispatch === command.dispatch;
    view.dispatchSlashCommand(command, head.text.trim(), active, request, cx, true,
      { current, beforeWrite: () => this.beforeWrite(attempt), finish: (sent, error) => this.finishDelivery(attempt, sent, error) });
  }

  advance(active, cx, manual = false, observedSession = null) {
    const view = this.view;
    if (!manual && !this.watch) return;
    // A remote read for the old pane can finish after a queue is armed in
    // the new one. Only observations of the displayed target drive its queue.
    const current = view.resolveActiveTarget().active;
    if (!active || view.currentAddress !== active.address || current?.address !== active.address ||
        current.app !== active.app) return;
    if (this.watch && (this.watch.address !== active?.address ||
        this.watch.app !== active?.app || !view.isConversationTarget(active))) {
      this.pause();
      cx.notify();
      return;
    }
    if (!view.isConversationTarget(active) || !view.isChatShown() || this.edit ||
        this.pending || view.sendingTo.has(active.address)) return;
    const addr = active.address;
    const head = this.store.queue(addr)[0];
    if (!head?.text.trim() || delivering.has(head.id)) return;
    const command = this.commandFor(active, head.text);
    if (command) {
      if (!command.loading && this.watch) {
        this.pause();
        cx.notify();
      }
      return;
    }
    if (head.deliveryUnconfirmed && !manual) {
      this.pause();
      cx.notify();
      return;
    }
    const recoverFromError = manual && active.status === "error";
    const ready = recoverFromError || ["idle", "done"].includes(active.status);
    if (!manual && active.status === "error") {
      this.observe(active);
      cx.notify();
      return;
    }
    if (manual) {
      if (!ready || view.waitingForChoice(active)) return;
      this.arm(active);
      this.watch.sawWorking = true;
    }
    const watch = this.watch;
    const target = view.actionSnapshot(active);
    const changedAgent = !watch.pid || target.pid !== watch.pid ||
      (watch.identity != null && target.identity !== watch.identity) ||
      (watch.createdMs != null && target.createdMs !== watch.createdMs) ||
      (watch.session && observedSession && watch.session !== observedSession);
    if (changedAgent) {
      this.pause();
      view.sendErrors.set(addr, "The conversation changed. Review the queued message and choose Send next.");
      cx.notify();
      return;
    }
    if (observedSession) watch.session = observedSession;
    if (!manual && watch.session && !observedSession) return;
    // A short turn can finish entirely between two UI polls. Herdr's turn
    // counter distinguishes it from repeated idle reports for the same turn.
    const laterTurn = Number.isSafeInteger(watch.turn) && Number.isSafeInteger(active.turn) && active.turn > watch.turn;
    if ((!watch.sawWorking && !laterTurn) || !ready ||
        view.waitingForChoice(active) || (active.turn != null && target.turn !== active.turn)) return;
    const attempt = this.beginDelivery(addr, head);
    view.sendingTo.add(addr);
    cx.notify();
    cx.spawn(async cx => {
      try {
        const stillQueued = () => {
          const item = this.store.queue(addr)[0];
          return this.watch === watch && item?.id === head.id && item.text === head.text && !this.commandFor(active, head.text) &&
            (!watch.session || view.cache.get(addr)?.sessionId === watch.session);
        };
        const receipt = view.promptReceipt(addr, head.text);
        const sent = await view.verifiedAction(target, { kind: "message", text: head.text, queued: true,
          recoverFromError, beforeWrite: () => this.beforeWrite(attempt) }, cx, stillQueued);
        if (sent.code !== 0) throw new Error((sent.stderr || sent.stdout || "Could not send the queued message").trim());
        if (!this.finishDelivery(attempt, true)) return;
        view.recordSentPrompt(addr, head.text, cx, receipt);
        view.sendErrors.delete(addr);
        watch.turn = target.turn;
        watch.sawWorking = false;
        if ((recoverFromError || !this.store.queue(addr).length) && this.watch === watch) this.watch = null;
      } catch (error) {
        if (!this.finishDelivery(attempt, false, error)) return;
        if (this.watch === watch) {
          this.watch = null;
          view.sendErrors.set(addr, String(error?.message ?? error));
        }
      } finally {
        view.sendingTo.delete(addr);
        cx.notify();
      }
    });
  }
}
