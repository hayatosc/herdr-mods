import assert from "node:assert/strict";
import test from "node:test";
import { elapsedLabel, modelLabel, turnDurations } from "../mods/agent-chat/ui/format.ts";

await test("model ids read as family and version, and unknown models stay verbatim", () => {
  assert.equal(modelLabel("claude-opus-5-5"), "Opus 5.5");
  assert.equal(modelLabel("claude-sonnet-4-20250514"), "Sonnet 4");
  assert.equal(modelLabel("haiku-5-5"), "Haiku 5.5");
  assert.equal(modelLabel("gpt-6.2-astra • medium"), "gpt-6.2-astra • medium");
  assert.equal(modelLabel(null), "");
});

await test("elapsed time is compact and absent for an unknown or future start", () => {
  assert.equal(elapsedLabel(1_000, 46_000), "45s");
  assert.equal(elapsedLabel(0, 1_000), "");
  assert.equal(elapsedLabel(1_000, 186_000), "3m 05s");
  assert.equal(elapsedLabel(1_000, 1_000 + 72 * 60_000), "1h 12m");
  assert.equal(elapsedLabel(5_000, 1_000), "");
});

await test("each finished turn reports the time from its prompt to its last event, except the one still running", () => {
  const messages = [
    { id: "u1", role: "user", timestamp: "2026-12-07T10:00:00Z" },
    { id: "a1", role: "assistant", timestamp: "2026-12-07T10:02:05Z" },
    { id: "a0", role: "assistant", duration: "12s" },
    { id: "u2", role: "user", timestamp: "2026-12-07T10:05:00Z" },
    { id: "a2", role: "assistant", timestamp: "2026-12-07T10:05:30Z" },
  ];
  assert.deepEqual(
    [...turnDurations(messages, false)],
    [
      ["a1", "2m 05s"],
      ["a0", "12s"],
      ["a2", "30s"],
    ],
  );
  assert.equal(turnDurations(messages, true).has("a2"), false);
});
