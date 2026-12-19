import { SLASH_COMMAND } from "./slash.ts";
import { isPastedImage, sameImages, type PastedImage } from "./clipboard-images.ts";
import { isRecord, field, records } from "../../../../../shared/decode.ts";
import type { Range, Storage } from "../core/types.ts";

export type Scope = { key: string; group: string | null; page: number };
export type Draft = { value: string; range: Range | null; unconfirmed?: boolean; images?: PastedImage[] };
export type DraftUpdate = { revision: number; draft: Draft | null; others: Draft[] };
type Answer = Scope & Draft;
const inFlight = new WeakMap<Map<string, DraftUpdate>, Set<string>>();

function sameDraft(a: Draft | null, b: Draft | null) {
  return a?.value === b?.value && sameImages(a?.images, b?.images);
}

export function draftOwner(address: string, agent: string | null, session: string | null) {
  return agent ? JSON.stringify([address, agent, session]) : address;
}

function restoreText(text: string, later: Draft | null) {
  if (!later?.value) return { value: text, range: null };
  const prefix = text + "\n\n";
  if (later.value === text || later.value.startsWith(prefix)) return later;
  const range = later.range;
  return {
    value: prefix + later.value,
    range: range && { start: prefix.length + range.start, end: prefix.length + range.end },
  };
}

// A machine-qualified terminal address can host multiple agent sessions over its lifetime.
export class ComposerState {
  storage: Storage | null;
  memory = new Map<string, unknown>();
  private owners = new Map<string, string>();
  private inputBeforeLookup = new Set<string>();
  updates: Map<string, DraftUpdate>;
  private sending: Set<string>;
  seen = new Map<string, DraftUpdate | null>();
  constructor(storage: Storage | null, updates = new Map<string, DraftUpdate>()) {
    this.storage = storage;
    this.updates = updates;
    this.sending = inFlight.get(updates) ?? new Set();
    inFlight.set(updates, this.sending);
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
    if (!address) return false;
    const key = `composer.v1.${kind}.${address}`;
    if (this.storage) {
      try {
        if (value === null) this.storage.removeItem(key);
        else this.storage.setItem(key, JSON.stringify(value));
        this.memory.delete(key);
        return true;
      } catch {
        // Storage full or unavailable: keep the value for this session.
      }
    }
    this.memory.set(key, value);
    return !this.storage;
  }

  validDraft(draft: unknown) {
    if (!isRecord(draft) || typeof draft.value !== "string") return null;
    const images = Array.isArray(draft.images) ? draft.images.filter(isPastedImage) : [];
    if (!draft.value && !images.length) return null;
    const { start, end } = isRecord(draft.range) ? draft.range : {};
    const valid =
      typeof start === "number" &&
      typeof end === "number" &&
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      Math.min(start, end) >= 0 &&
      Math.max(start, end) <= draft.value.length;
    return {
      value: draft.value,
      range: valid ? { start, end } : null,
      ...(images.length ? { images } : {}),
      ...(draft.unconfirmed === true ? { unconfirmed: true } : {}),
    };
  }

  owner(address: string) {
    return this.owners.get(address) ?? address;
  }

  beginInput(address: string) {
    if (!this.owners.has(address)) this.inputBeforeLookup.add(address);
  }

  bind(address: string, agent: string | null, session: string | null, firstTurn = false, initialId: string | null = null) {
    const previous = this.owner(address);
    const next = draftOwner(address, agent, session);
    if (previous === next) return false;
    // A draft can predate the session ID. Resuming an existing session must leave the new chat's draft behind.
    if (agent) {
      const initial = draftOwner(address, agent, initialId);
      if (firstTurn && initial !== next && (previous === initial || (initialId && previous === address)))
        this.transferDraft(initial, next, false);
      if (previous === address) this.transferDraft(previous, next, this.inputBeforeLookup.delete(address));
      this.owners.set(address, next);
    } else this.owners.delete(address);
    return true;
  }

  continueMessage(previous: string, next: string) {
    this.transferDraft(previous, next, true, true);
  }

  private transferDraft(previous: string, next: string, editing: boolean, messageOnly = false) {
    const pending = this.draft(previous);
    const answers = messageOnly ? [] : this.answers(previous);
    const waiting = messageOnly ? [] : this.otherDrafts(previous);
    if (pending || answers.length || waiting.length || (editing && this.draft(next))) {
      if (this.seen.get(previous) === null) this.seen.set(next, null);
      const saved = this.draft(next);
      const draft = editing ? pending : (pending ?? saved);
      const others = [...waiting, ...this.otherDrafts(next)];
      // A lookup can finish between Select All and Backspace, or after the send has cleared the editor.
      if (saved && !sameDraft(saved, draft)) others.unshift(saved);
      const other = this.answers(next).filter((answer) => !answers.some((a) => a.key === answer.key));
      if (!this.storeDraft(next, draft, [...other, ...answers], others)) return;
      if (messageOnly) this.saveDraft(previous, "", null);
      else this.saveDraft(previous, "", null, [], []);
    }
  }

  changed(address: string) {
    address = this.owner(address);
    const seen = this.seen.get(address);
    return seen !== null && seen !== this.updates.get(address);
  }

  readDraft(address: string | null) {
    const saved = this.read("draft", address);
    const version = field(saved, "revision");
    const revision = typeof version === "number" && Number.isSafeInteger(version) && version > 0 ? version : 0;
    const answers: Answer[] = records(field(saved, "answers")).flatMap((a) => {
      const draft = this.validDraft(a);
      return typeof a.key === "string" && draft
        ? [{ ...draft, key: a.key, page: typeof a.page === "number" ? a.page : 1, group: typeof a.group === "string" ? a.group : null }]
        : [];
    });
    const others = records(field(saved, "others")).flatMap((item) => this.validDraft(item) ?? []);
    return { draft: this.validDraft(saved), revision, answers, others };
  }

  draft(address: string | null): Draft | null {
    if (!address) return null;
    const key = this.owner(address);
    let draft = this.currentDraft(key);
    // A hot reload can discard the delivery task without invoking View.close().
    const pending = !this.sending.has(key) && this.validDraft(this.read("sending", key));
    if (pending) {
      const others = [...this.otherDrafts(key)];
      if (draft && sameDraft(draft, pending)) draft = { ...draft, unconfirmed: true };
      else {
        const found = others.findIndex((saved) => sameDraft(saved, pending));
        if (found === -1) others.unshift({ ...pending, unconfirmed: true });
        else others[found] = { ...(others[found] ?? pending), unconfirmed: true };
      }
      if (this.storeDraft(key, draft, undefined, others)) this.write("sending", key, null);
    }
    return draft;
  }

  hold(address: string, draft: Draft) {
    const key = this.owner(address);
    // Two views can learn the same terminal's session ID at different times.
    if (this.sending.has(address)) return null;
    this.sending.add(address);
    this.sending.add(key);
    this.write("sending", key, draft);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.sending.delete(address);
      this.sending.delete(key);
      this.write("sending", key, null);
    };
  }

  private currentDraft(address: string): Draft | null {
    const { draft, revision, answers, others } = this.readDraft(address);
    const peer = this.updates.get(address);
    // Layouts and dialogs have separate localStorage. Two pre-existing drafts have no reliable order.
    if (this.seen.get(address) === null || (!this.seen.has(address) && !revision && draft && peer && !sameDraft(draft, peer.draft))) {
      this.seen.set(address, null);
      return draft;
    }
    if (peer && revision <= peer.revision) {
      this.seen.set(address, peer);
      if (revision !== peer.revision || !sameDraft(draft, peer.draft))
        this.writeDraft(address, peer.draft, answers, peer.revision, peer.others);
      return peer.draft;
    }
    if (draft || revision || others.length) {
      const update = { draft, revision, others };
      this.updates.set(address, update);
      this.seen.set(address, update);
    }
    return draft;
  }

  answers(address: string | null): Answer[] {
    return address ? this.readDraft(this.owner(address)).answers : [];
  }

  otherDrafts(address: string) {
    const key = this.owner(address);
    return this.seen.get(key)?.others ?? this.readDraft(key).others;
  }

  otherCount(address: string) {
    return this.seen.has(this.owner(address)) ? this.otherDrafts(address).length : 0;
  }

  restorePrompt(address: string, text: string, later: Draft | null, images?: PastedImage[]) {
    const initial: Draft = { value: text, range: null, ...(images?.length ? { images } : {}) };
    if (
      later &&
      (later.value || later.images?.length) &&
      !sameDraft(later, initial) &&
      (images?.length || later.images?.length || SLASH_COMMAND.test(text) || SLASH_COMMAND.test(later.value))
    ) {
      const others = this.otherDrafts(address);
      const restored = others.find((draft) => sameDraft(draft, initial)) ?? initial;
      this.storeDraft(address, later, undefined, [restored, ...others.filter((draft) => !sameDraft(draft, initial))]);
      return later;
    }
    const draft = images?.length ? initial : restoreText(text, later);
    this.storeDraft(address, draft);
    return draft;
  }

  switchDraft(address: string) {
    const current = this.draft(address);
    const [next, ...others] = this.otherDrafts(address);
    if (!next) return current;
    if (current) others.push(current);
    this.storeDraft(address, next, undefined, others);
    return next;
  }

  writeDraft(address: string, draft: Draft | null, answers: Answer[], revision: number, others: Draft[]) {
    return this.write(
      "draft",
      address,
      revision || answers.length || draft || others.length
        ? { ...draft, revision, answers: answers.length ? answers : undefined, others: others.length ? others : undefined }
        : null,
    );
  }

  saveDraft(address: string | null, value: string, range: Range | null, answers?: Answer[], otherDrafts?: Draft[]) {
    if (!address) return false;
    return this.storeDraft(address, value ? { value, range } : null, answers, otherDrafts);
  }

  saveMessage(address: string, draft: Draft) {
    return this.storeDraft(address, draft.value || draft.images?.length ? draft : null);
  }

  private storeDraft(address: string, draft: Draft | null, answers?: Answer[], otherDrafts?: Draft[]) {
    address = this.owner(address);
    const saved = this.readDraft(address);
    if (draft && saved.draft?.unconfirmed && sameDraft(saved.draft, draft)) draft = { ...draft, unconfirmed: true };
    const others = otherDrafts ?? saved.others;
    let revision = 0;
    if (this.seen.get(address) !== null) {
      revision = Math.max(Date.now(), saved.revision + 1, (this.updates.get(address)?.revision ?? 0) + 1);
      const update = { draft, revision, others };
      this.updates.set(address, update);
      this.seen.set(address, update);
    }
    return this.writeDraft(address, draft, answers ?? saved.answers, revision, others);
  }

  saveAnswer(address: string, scope: Scope, value: string, range: Range | null) {
    address = this.owner(address);
    const saved = this.readDraft(address);
    const answers = saved.answers.filter((answer) => answer.key !== scope.key);
    if (value) answers.push({ key: scope.key, group: scope.group, page: scope.page, value, range });
    this.writeDraft(address, saved.draft, answers, saved.revision, saved.others);
  }

  rekeyAnswer(address: string, from: string, scope: Scope) {
    if (from === scope.key) return true;
    address = this.owner(address);
    const saved = this.readDraft(address);
    if (saved.answers.some((a) => a.key === scope.key)) return false;
    const answer = saved.answers.find((a) => a.key === from);
    if (answer) {
      Object.assign(answer, scope);
      this.writeDraft(address, saved.draft, saved.answers, saved.revision, saved.others);
    }
    return true;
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
    const recovered = {
      value,
      range: draft?.range || { start: value.length, end: value.length },
      ...(draft?.images && { images: draft.images }),
    };
    this.storeDraft(
      address,
      recovered,
      answers.filter((answer) => !abandoned.includes(answer)),
    );
    return recovered;
  }
}
