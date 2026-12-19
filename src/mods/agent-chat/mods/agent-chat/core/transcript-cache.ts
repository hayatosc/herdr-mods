type Conversation = { address: string; identity: string | null; alive: boolean; session: Session | null };
import { isRecord } from "../../../../../shared/decode.ts";
import { validMessages } from "./types.ts";
import { textHash } from "./text-hash.ts";
function isSession(s: unknown): s is Session {
  return isRecord(s) && validMessages(s.messages) && (s.id == null || typeof s.id === "string") && isRecord(s.raw);
}
function branchHint({ path, progressSource: source }: Session) {
  if (!path || !isRecord(source) || source.path !== path || !isRecord(source.navigation)) return undefined;
  const { id, stamp } = source.navigation;
  return typeof id === "string" && typeof stamp === "string" ? { path, navigation: { id, stamp } } : undefined;
}
import type { Storage, Session, Message } from "../core/types.ts";
// Keeps the last transcript this chat drew for each running harness, so a
// reload or an app restart draws it in the first frame. Herdr keeps terminals
// alive across both, and the identity includes the process, so a restored
// transcript belongs to the same conversation. It is display-only: the first
// read is a full one, and replaces it.
const PREFIX = "agent-chat.transcript.v1.";
const INDEX = PREFIX + "index";
const LIMIT = 12;
const BUDGET = 400000;

function recentRows(messages: Message[]) {
  let remaining = BUDGET;
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if (!row) continue;
    remaining -= row.text?.length ?? 0;
    for (const block of row.blocks ?? []) {
      if ("text" in block) remaining -= block.text.length;
      if (block.kind === "questions") {
        remaining -= block.prompt?.length ?? 0;
        for (const q of block.questions) {
          remaining -= q.text.length + (q.description?.length ?? 0) + (q.answers?.join("").length ?? 0);
          for (const choice of q.options) remaining -= choice.label.length + choice.description.length;
        }
      }
      if (block.kind === "activities") {
        if (block.overview) remaining -= 192;
        for (const item of block.items) {
          remaining -= item.title.length + (item.detail?.length ?? 0) + (item.result?.text?.length ?? 0);
          for (const line of item.patch?.lines ?? []) remaining -= line.length;
        }
      }
    }
    if (remaining < 0) return messages.slice(i + 1);
  }
  return messages;
}

function preview(session: Session): Session {
  return {
    ...session,
    rev: null,
    historyRev: null,
    progressRev: undefined,
    progressSource: branchHint(session),
    restored: true,
  };
}

/** A partial transcript has no revision to which a delta can be applied. */
export function backgroundPreview(session: Session) {
  const messages = recentRows(session.messages);
  if (messages === session.messages) return session;
  return preview({ ...session, messages, raw: { ...session.raw, messages }, hasEarlier: true });
}

function keyOf(conv: Conversation) {
  return PREFIX + textHash(conv.address + "\n" + conv.identity).toString(16);
}

export class TranscriptCache {
  storage: Storage | null;
  constructor(storage: Storage | null) {
    this.storage = storage;
  }

  /** The saved session for this conversation, without a revision so the next read is complete. */
  restore(conv: Conversation) {
    if (!this.storage) return null;
    try {
      const saved: unknown = JSON.parse(this.storage.getItem(keyOf(conv)) ?? "null");
      if (!isRecord(saved) || saved.address !== conv.address || saved.identity !== conv.identity || !isSession(saved.session)) return null;
      return preview(saved.session);
    } catch {
      return null;
    }
  }

  save(conv: Conversation, shown = true) {
    const session = conv.session;
    if (!this.storage || session?.restored || !conv.alive) return;
    const key = keyOf(conv);
    if (!session) return this.forget(key);
    const index = this.index();
    if (!shown && !index.includes(key)) return;
    const raw = session.raw ?? {};
    const messages = recentRows(session.messages);
    if (!messages.length && session.messages.length) return this.forget(key);
    const stored = {
      id: session.id,
      path: session.path,
      dir: session.dir,
      title: session.title,
      hasEarlier: messages !== session.messages || session.hasEarlier,
      firstUser: session.firstUser,
      worktreeRoot: session.worktreeRoot,
      progress: session.progress,
      progressSource: branchHint(session),
      candidates: session.candidates,
      processId: session.processId,
      pane: session.pane,
      raw: { model: raw.model, provider: raw.provider, modelId: raw.modelId, context: raw.context },
      messages,
    };
    try {
      let text = JSON.stringify({ address: conv.address, identity: conv.identity, session: stored });
      // A huge transcript keeps its latest rows; the first read restores the rest.
      while (text.length > BUDGET && stored.messages.length > 1) {
        stored.messages = stored.messages.slice(Math.ceil(stored.messages.length / 4));
        stored.hasEarlier = true;
        text = JSON.stringify({ address: conv.address, identity: conv.identity, session: stored });
      }
      if (text.length > BUDGET) return this.forget(key);
      if (!shown) return this.storage.setItem(key, text);
      const position = index.indexOf(key);
      if (position >= 0) index.splice(position, 1);
      index.push(key);
      for (const evicted of index.splice(0, Math.max(0, index.length - LIMIT))) this.storage.removeItem(evicted);
      this.storage.setItem(key, text);
      this.storage.setItem(INDEX, JSON.stringify(index));
    } catch {
      // A full or unavailable store only costs the instant first frame.
    }
  }

  forget(key: string) {
    try {
      this.storage?.removeItem(key);
      const index = this.index();
      if (index.includes(key)) this.storage?.setItem(INDEX, JSON.stringify(index.filter((item) => item !== key)));
    } catch {
      return;
    }
  }

  index() {
    try {
      const index: unknown = JSON.parse(this.storage?.getItem(INDEX) ?? "[]");
      return Array.isArray(index) ? index.filter((item): item is string => typeof item === "string" && item.startsWith(PREFIX)) : [];
    } catch {
      return [];
    }
  }
}
