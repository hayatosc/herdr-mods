import { required } from "./required.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { ComposerState } from "../mods/agent-chat/chat/composer-state.ts";

function storage() {
  const entries = new Map<string, string>();
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  };
}

await test("drafts survive reload with a UTF-16 selection and machine-qualified address", () => {
  const disk = storage();
  const a = new ComposerState(disk);
  a.saveDraft("t1", "local", { start: 0, end: 5 });
  a.saveDraft("lab/t1", "🌱 草稿", { start: 2, end: 5 });
  const b = new ComposerState(disk);
  assert.deepEqual(b.draft("lab/t1"), { value: "🌱 草稿", range: { start: 2, end: 5 } });
  b.saveDraft("t1", "", null);
  assert.equal(a.draft("t1"), null);
  assert.equal(required(a.draft("lab/t1")).value, "🌱 草稿");
  disk.setItem("composer.v1.draft.t9", "{");
  assert.equal(b.draft("t9"), null);
});
