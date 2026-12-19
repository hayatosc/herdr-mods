import { required } from "./required.ts";
import type { Message } from "../mods/agent-chat/core/types.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { TranscriptCache } from "../mods/agent-chat/core/transcript-cache.ts";

function storage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  };
}

const row = (id: string, text: string): Message => ({ id, role: "assistant", blocks: [{ kind: "markdown", text }] });
const conv = (address: string, identity: string, messages: Message[]): Parameters<TranscriptCache["save"]>[0] => ({
  address,
  identity,
  alive: true,
  session: {
    id: "s",
    processId: null,
    pane: null,
    dir: null,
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

await test("a running harness's transcript comes back for the same process only, and its first read is complete", () => {
  const disk = storage();
  new TranscriptCache(disk).save(conv("lab/t1", "pid-1", [row("a", "Hi")]));
  const cache = new TranscriptCache(disk);
  const restored = cache.restore(conv("lab/t1", "pid-1", []));
  assert.ok(restored);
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

await test("background reads can update a shown transcript without pushing it ahead of recently visited tabs", () => {
  const cache = new TranscriptCache(storage());
  const first = conv("first", "pid", [row("old", "initial")]);
  const active = conv("current", "pid", [row("a", "active")]);
  cache.save(first);
  cache.save(active);
  for (let i = 0; i < 20; i++) cache.save(conv("hidden" + i, "pid", [row("m", "hidden")]), false);
  assert.ok(cache.restore(active));
  const index = cache.index();
  cache.save(conv("first", "pid", [row("new", "reply")]), false);
  assert.deepEqual(cache.index(), index);
  assert.equal(cache.restore(first)?.messages[0]?.id, "new");
  for (let i = 0; i < 11; i++) cache.save(conv("shown" + i, "pid", [row("m", "visited")]));
  assert.equal(cache.restore(first), null);
  assert.ok(cache.restore(active));
});

await test("restoring a Pi branch keeps only the navigation hint for the same file", () => {
  const disk = storage();
  const cache = new TranscriptCache(disk);
  const target = conv("t1", "pi-pid", [row("a", "previous branch")]);
  const session = required(target.session);
  const navigation = { id: "abcd", stamp: "17:100:321" };
  session.progressSource = { path: session.path, navigation, calls: ["previous-call"], runs: ["previous-run"] };
  cache.save(target);
  assert.deepEqual(cache.restore(target)?.progressSource, { path: session.path, navigation });
  assert.doesNotMatch([...disk.items.values()].join(), /previous-(?:run|call)/);
  session.progressSource = { path: "/different.jsonl", navigation };
  cache.save(target);
  assert.equal(cache.restore(target)?.progressSource, undefined);
  for (const key of cache.index()) {
    const saved = JSON.parse(required(disk.items.get(key)));
    saved.session.progressSource = { path: session.path, navigation: { id: 123 } };
    disk.items.set(key, JSON.stringify(saved));
  }
  assert.equal(cache.restore(target)?.progressSource, undefined);
});

await test("a cleared conversation never restores an earlier transcript for the same process", () => {
  const cache = new TranscriptCache(storage());
  const target = conv("t1", "agent", [row("old", "Old answer")]);
  const other = conv("t2", "agent", [row("stay", "Other answer")]);
  cache.save(target);
  cache.save(other);
  target.session = null;
  cache.save(target);
  assert.equal(cache.restore(target), null);
  assert.equal(cache.index().length, 1);
  assert.ok(cache.restore(other));
  cache.save(conv("t2", "agent", [row("oversize", "x".repeat(450000))]));
  assert.equal(cache.restore(other), null);
});

await test("a huge transcript keeps its latest rows and only the most recent conversations are kept", () => {
  const disk = storage();
  const cache = new TranscriptCache(disk);
  const rows = Array.from({ length: 40 }, (_, i) => row("m" + i, "x".repeat(20000)));
  cache.save(conv("t1", "a", rows));
  const restored = cache.restore(conv("t1", "a", []));
  assert.ok(restored);
  assert.ok(restored.messages.length < 40 && restored.messages.length > 0);
  assert.equal(required(restored.messages.at(-1)).id, "m39");
  assert.equal(restored.hasEarlier, true);
  for (let i = 0; i < 14; i++) cache.save(conv("t" + (i + 2), "a", [row("r", "Hi")]));
  assert.equal(cache.restore(conv("t1", "a", [])), null);
  assert.equal(cache.index().length, 12);
  assert.ok(cache.restore(conv("t15", "a", [])));
});
