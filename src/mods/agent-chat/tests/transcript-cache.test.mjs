import assert from "node:assert/strict";
import test from "node:test";
import { TranscriptCache } from "../mods/agent-chat/core/transcript-cache.js";

function storage() {
  const items = new Map();
  return {
    items,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, value),
    removeItem: (key) => items.delete(key),
  };
}

const row = (id, text) => ({ id, role: "assistant", blocks: [{ kind: "markdown", text }] });
const conv = (address, identity, messages) => ({
  address,
  identity,
  alive: true,
  session: {
    id: "s",
    path: "/s.jsonl",
    rev: "r7",
    historyRev: "h7",
    progressRev: "p",
    title: "Title",
    messages,
    hasEarlier: false,
    raw: { model: "m", provider: "p", context: "12%", messages, candidates: [] },
  },
});

test("a running harness's transcript comes back for the same process only, and its first read is complete", () => {
  const disk = storage();
  new TranscriptCache(disk).save(conv("lab/t1", "pid-1", [row("a", "Hi")]));
  const cache = new TranscriptCache(disk);
  const restored = cache.restore(conv("lab/t1", "pid-1", []));
  assert.deepEqual(
    restored.messages.map((m) => m.id),
    ["a"],
  );
  assert.deepEqual([restored.rev, restored.historyRev, restored.progressRev, restored.restored], [null, null, undefined, true]);
  assert.deepEqual(restored.raw, { model: "m", provider: "p", context: "12%" });
  assert.equal(cache.restore(conv("lab/t1", "pid-2", [])), null);
  assert.equal(cache.restore(conv("lab/t2", "pid-1", [])), null);

  // Until a read replaces it, a restored transcript is not saved over the real one.
  const shown = conv("lab/t1", "pid-1", []);
  shown.session = restored;
  const before = [...disk.items.values()].join();
  cache.save(shown);
  assert.equal([...disk.items.values()].join(), before);
});

test("a huge transcript keeps its latest rows and only the most recent conversations are kept", () => {
  const disk = storage();
  const cache = new TranscriptCache(disk);
  const rows = Array.from({ length: 40 }, (_, i) => row("m" + i, "x".repeat(20000)));
  cache.save(conv("t1", "a", rows));
  const restored = cache.restore(conv("t1", "a", []));
  assert.ok(restored.messages.length < 40 && restored.messages.length > 0);
  assert.equal(restored.messages.at(-1).id, "m39");
  assert.equal(restored.hasEarlier, true);
  for (let i = 0; i < 14; i++) cache.save(conv("t" + (i + 2), "a", [row("r", "Hi")]));
  assert.equal(cache.restore(conv("t1", "a", [])), null);
  assert.equal(cache.index().length, 12);
  assert.ok(cache.restore(conv("t15", "a", [])));
});
