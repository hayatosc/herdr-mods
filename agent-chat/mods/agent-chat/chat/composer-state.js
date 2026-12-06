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
