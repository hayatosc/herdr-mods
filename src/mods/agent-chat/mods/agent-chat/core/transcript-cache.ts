type Conversation = { address: string; identity: string | null; alive: boolean; session: Session | null };
import { isRecord } from "../../../../../shared/decode.ts";
import { validMessages } from "./types.ts";
function isSession(s: unknown): s is Session {
  return isRecord(s) && validMessages(s.messages) && (s.id == null || typeof s.id === "string") && isRecord(s.raw);
}
import type { Storage, Session } from "../core/types.ts";
// Keeps the last transcript this chat drew for each running harness, so a
// reload or an app restart draws it in the first frame. Herdr keeps terminals
// alive across both, and the identity includes the process, so a restored
// transcript belongs to the same conversation. It is display-only: the first
// read is a full one, and replaces it.
const PREFIX = "agent-chat.transcript.v1.";
const INDEX = PREFIX + "index";
const LIMIT = 12;
const BUDGET = 400000;

function keyOf(conv: Conversation) {
  let hash = 2166136261;
  const text = conv.address + "\n" + conv.identity;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return PREFIX + (hash >>> 0).toString(16);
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
      return { ...saved.session, rev: null, historyRev: null, progressRev: undefined, restored: true };
    } catch {
      return null;
    }
  }

  save(conv: Conversation) {
    const session = conv.session;
    if (!this.storage || !session || session.restored || !conv.alive) return;
    const raw = session.raw ?? {};
    const stored = {
      id: session.id,
      path: session.path,
      dir: session.dir,
      title: session.title,
      hasEarlier: session.hasEarlier,
      firstUser: session.firstUser,
      worktreeRoot: session.worktreeRoot,
      progress: session.progress,
      candidates: session.candidates,
      processId: session.processId,
      pane: session.pane,
      raw: { model: raw.model, provider: raw.provider, modelId: raw.modelId, context: raw.context },
      messages: session.messages,
    };
    const key = keyOf(conv);
    try {
      let text = JSON.stringify({ address: conv.address, identity: conv.identity, session: stored });
      // A huge transcript keeps its latest rows; the first read restores the rest.
      while (text.length > BUDGET && stored.messages.length > 1) {
        stored.messages = stored.messages.slice(Math.ceil(stored.messages.length / 4));
        stored.hasEarlier = true;
        text = JSON.stringify({ address: conv.address, identity: conv.identity, session: stored });
      }
      if (text.length > BUDGET) return;
      const index = this.index().filter((item) => item !== key);
      index.push(key);
      for (const evicted of index.splice(0, Math.max(0, index.length - LIMIT))) this.storage.removeItem(evicted);
      this.storage.setItem(key, text);
      this.storage.setItem(INDEX, JSON.stringify(index));
    } catch {
      // A full or unavailable store only costs the instant first frame.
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
