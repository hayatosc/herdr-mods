import { isRecord, field, records } from "../../../../../shared/decode.ts";
export type Scope = { key: string; group: string | null; page: number };
type Draft = { value: string; range: Range | null };
type Answer = Scope & Draft;
import type { Range, Storage } from "../core/types.ts";
// Store separately by machine-qualified terminal address. An update to one
// thread must never write an older snapshot of another thread's draft.
export class ComposerState {
  storage: Storage | null;
  memory: Map<string, unknown>;
  constructor(storage: Storage | null) {
    this.storage = storage;
    this.memory = new Map<string, unknown>();
  }

  read(kind: string, address: string | null): unknown {
    if (!address) return null;
    const key = `composer.v1.${kind}.${address}`;
    if (this.memory.has(key)) return this.memory.get(key);
    try {
      return JSON.parse(this.storage?.getItem(key) ?? "null");
    } catch {
      return null;
    }
  }

  write(kind: string, address: string | null, value: unknown) {
    if (!address) return;
    const key = `composer.v1.${kind}.${address}`;
    if (this.storage) {
      try {
        if (value === null) this.storage.removeItem(key);
        else this.storage.setItem(key, JSON.stringify(value));
        this.memory.delete(key);
        return;
      } catch {
        // Storage full or unavailable: keep the value for this session.
      }
    }
    this.memory.set(key, value);
  }

  validDraft(draft: unknown) {
    if (!isRecord(draft) || typeof draft.value !== "string" || !draft.value) return null;
    const { start, end } = isRecord(draft.range) ? draft.range : {};
    const valid =
      typeof start === "number" &&
      typeof end === "number" &&
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      Math.min(start, end) >= 0 &&
      Math.max(start, end) <= draft.value.length;
    return { value: draft.value, range: valid ? { start, end } : null };
  }

  draft(address: string | null) {
    return this.validDraft(this.read("draft", address));
  }

  answers(address: string | null): Answer[] {
    const saved = field(this.read("draft", address), "answers");
    return records(saved).flatMap((a) => {
      const draft = this.validDraft(a);
      return typeof a.key === "string" && draft
        ? [{ ...draft, key: a.key, page: typeof a.page === "number" ? a.page : 1, group: typeof a.group === "string" ? a.group : null }]
        : [];
    });
  }

  writeDraft(address: string | null, draft: Draft | null, answers: Answer[]) {
    this.write("draft", address, answers.length ? { ...draft, answers } : draft);
  }

  saveDraft(address: string | null, value: string, range: Range | null) {
    this.writeDraft(address, value ? { value, range } : null, this.answers(address));
  }

  saveAnswer(address: string, scope: Scope, value: string, range: Range | null) {
    const answers = this.answers(address).filter((answer) => answer.key !== scope.key);
    if (value) answers.push({ key: scope.key, group: scope.group, page: scope.page, value, range });
    this.writeDraft(address, this.draft(address), answers);
  }

  // Preserve abandoned answers in the ordinary draft in the same storage
  // write that retires them. A reload cannot append a recovered answer twice.
  recoverAnswers(address: string, current: Scope | null, sending: string | undefined) {
    const answers = this.answers(address);
    const abandoned = answers.filter((answer) => {
      const sibling = current?.group && current.group === answer.group && current.page !== answer.page;
      return answer.key !== current?.key && answer.key !== sending && !sibling;
    });
    if (!abandoned.length) return null;
    if (abandoned[0]?.group && abandoned.every((answer) => answer.group === abandoned[0]?.group)) {
      abandoned.sort((a, b) => a.page - b.page);
    }
    const draft = this.draft(address);
    const value = [draft?.value, ...abandoned.map((a) => a.value)].filter(Boolean).join("\n\n");
    const recovered = { value, range: draft?.range || { start: value.length, end: value.length } };
    this.writeDraft(
      address,
      recovered,
      answers.filter((answer) => !abandoned.includes(answer)),
    );
    return recovered;
  }
}
