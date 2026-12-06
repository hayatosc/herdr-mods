import test from "node:test";
import assert from "node:assert/strict";
import { buildHandoff, HANDOFF_LIMIT } from "../mods/agent-chat/chat/handoff.js";

test("keeps roles and Markdown in order and carries the most recent plan", () => {
  const text = buildHandoff({ title: "Docs", provider: "Codex", messages: [
    { role: "user", text: "Check the docs" },
    { role: "assistant", blocks: [{ kind: "plan", steps: [{ label: "Superseded" }] }] },
    { role: "assistant", blocks: [
      { kind: "plan", steps: [{ label: "Read notes", status: "completed" }, { label: "Update guide", status: "in_progress" }] },
      { kind: "markdown", text: "Look at **README.md**.\n\n  An indented line." }] },
    { role: "user", text: "Now update the guide." },
  ] });
  assert.ok(text.includes("Docs · Codex"));
  assert.doesNotMatch(text, /Superseded/);
  const parts = ["Check the docs", "- [x] Read notes", "Update guide (in progress)", "**README.md**.", "  An indented line.", "Now update the guide."];
  assert.deepEqual(parts.map((s) => text.indexOf(s)).sort((a, b) => a - b), parts.map((s) => text.indexOf(s)));
  assert.ok(parts.every((part) => text.includes(part)));
});

test("never exposes tool output, private thinking or attachment payloads", () => {
  const messages = [
    { role: "system", text: "REDACT_SYSTEM" },
    { role: "user", text: "", attachments: [{ name: "photo", data: "REDACT_BINARY" }] },
    { role: "assistant", text: "REDACT_FALLBACK", blocks: [{ kind: "activities", items: [
      { kind: "thinking", detail: "REDACT_THOUGHT" }, { result: { text: "REDACT_OUTPUT" } }] }] },
  ];
  assert.equal(buildHandoff({ messages: messages.slice(2) }), "");
  const text = buildHandoff({ messages });
  assert.match(text, /1 attachment in the original chat/);
  assert.doesNotMatch(text, /REDACT/);
});

test("reserves the latest user and response within a strict Unicode-safe budget", () => {
  const messages = Array.from({ length: 100 }, (_, i) => ({
    role: i === 14 ? "user" : "assistant",
    text: `start-${i}\n` + "🧪".repeat(4000) + `\nend-${i}`,
  }));
  const text = buildHandoff({ messages, title: "🏡".repeat(400), provider: "🙂".repeat(90) });
  assert.ok(text.length <= HANDOFF_LIMIT);
  for (const n of [14, 99]) assert.ok(text.includes(`start-${n}\n`) && text.includes(`\nend-${n}`));
  assert.match(text, /Earlier messages omitted/);
  assert.match(text, /text omitted/);
  assert.equal(text, Buffer.from(text).toString("utf8"));
});

test("a clipped history window carries a coverage note even when it fits", () => {
  assert.equal(buildHandoff({ title: "Empty" }), "");
  const text = buildHandoff({ messages: [{ role: "assistant", blocks: [{ kind: "proposal", text: "Run CI" }] }], hasEarlier: true });
  assert.ok(text.includes("[Earlier messages omitted]") && text.includes("Proposed plan\nRun CI"));
});

test("copied slash commands are inert while paths and URLs remain usable", () => {
  const text = buildHandoff({ title: "Discussion of /new today", messages: [{ role: "user", text: "/new\nUse /model to check /work/review.md and https://example.org." }] });
  assert.ok(text.includes("Discussion of /\u2060new today"));
  assert.ok(text.includes("/\u2060new\nUse /\u2060model"));
  assert.ok(text.includes("/work/review.md and https://example.org"));
});

test("an interrupted or failed turn retains its status and partial answer across a bounded handoff", () => {
  const older = Array.from({ length: 20 }, (_, i) => ({ role: "user", text: "Earlier " + i + "x".repeat(1750) }));
  for (const title of ["Turn interrupted", "Turn stopped", "Provider error", "Task failed"]) {
    const text = buildHandoff({ messages: [...older, { role: "user", text: "Continue the migration" },
      { role: "assistant", blocks: [{ kind: "markdown", text: "Two files migrated" }, { kind: "activities", items: [
        { kind: "tool", title: "Run tests", result: { status: "returned", text: "PRIVATE" } },
        { kind: "notice", title, detail: "PRIVATE", result: { status: "failed", text: "PRIVATE" } },
        { kind: "notice", title: "PRIVATE" },
      ] }] }] });
    assert.ok(text.includes("Two files migrated") && text.endsWith("### Turn status\n" + title));
    assert.doesNotMatch(text, /PRIVATE/);
    assert.ok(text.length <= HANDOFF_LIMIT);
  }
});

test("an older plan survives clipping within its own message and across the history window", () => {
  const long = { kind: "markdown", text: "長い出力🧪".repeat(1400) };
  const messages = [
    { role: "assistant", blocks: [long, { kind: "plan", steps: [{ label: "Update the schema", status: "in_progress" }] }, long] },
    ...Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `step ${i}\n` + long.text })),
  ];
  const text = buildHandoff({ messages, hasEarlier: true });
  assert.equal(text.split("Update the schema (in progress)").length, 2);
  assert.ok(text.indexOf("### Plan") < text.indexOf("step 38\n"));
  assert.ok(text.includes("step 39\n"));
  assert.ok(text.length <= HANDOFF_LIMIT);
  assert.equal(text, Buffer.from(text).toString("utf8"));
});

test("a later cleared checklist removes the old plan", () => {
  const messages = [
    { role: "assistant", blocks: [{ kind: "plan", steps: [{ label: "Obsolete" }] }] },
    { role: "assistant", blocks: [{ kind: "plan", steps: [] }, { kind: "markdown", text: "Done." }] },
  ];
  assert.doesNotMatch(buildHandoff({ messages }), /Obsolete|### Plan/);
});

test("a handoff retains the original constraint from outside the loaded page and attributed tool outcomes", () => {
  const firstUser = { role: "user", id: "u0", text: "Use the existing public API." };
  const messages = Array.from({ length: 50 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user", id: String(i + 1), text: (i + 1) + " " + "🌱".repeat(1800),
  }));
  messages.push({ role: "assistant", blocks: [{ kind: "activities", items: [
    { kind: "tool", title: "Run unit tests", result: { status: "failed", text: "PRIVATE_OUTPUT" } },
    { kind: "thinking", title: "PRIVATE_THOUGHT", result: { status: "returned" } },
  ] }] });
  const text = buildHandoff({ firstUser, messages, hasEarlier: true });
  assert.match(text, /Use the existing public API\.\n\n\[Earlier messages omitted\]/);
  assert.match(text, /Run unit tests \(failed\)/);
  assert.doesNotMatch(text, /PRIVATE/);
  assert.ok(text.includes("49 🌱") && text.includes("50 🌱"));
  assert.ok(text.length <= HANDOFF_LIMIT);
  assert.equal(text, Buffer.from(text).toString("utf8"));
  const short = buildHandoff({ messages: [firstUser, { role: "user", text: "Keep going" }], firstUser });
  assert.equal(short.split(firstUser.text).length, 2);
});
