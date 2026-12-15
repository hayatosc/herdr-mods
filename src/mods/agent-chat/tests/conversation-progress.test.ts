import { required } from "./required.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { conversationProgress } from "../mods/agent-chat/chat/conversation-progress.ts";
import { parseTerminalOutput } from "../mods/agent-chat/screen/terminal-parser.ts";

await test("direct Herdr children and extension members are grouped by reported state and machine", () => {
  const active = { address: "remote/t1" };
  const entry = { progress: { members: [{ name: "Reviewer", status: "complete" }] } };
  const terminals = [
    { address: "local", parent: "t1", program: { agent: true }, title: "Unrelated" },
    { address: "remote/t2", parent: active.address, program: { agent: true }, name: "Scout", status: "working" },
    { address: "remote/t3", parent: active.address, program: { shell: true }, title: "Shell" },
  ];
  const [group] = conversationProgress(active, entry, terminals);
  assert.ok(group);
  assert.equal(group.summary, "1 running · 1 done");
  assert.deepEqual(
    group.rows.map((row) => row.name),
    ["Scout", "Reviewer"],
  );
  assert.deepEqual(conversationProgress(active, { ...entry, termParsed: { meta: { sideChat: true } } }, terminals), []);
});

await test("an Antigravity splash supplies no conversation text, preview or session fingerprint", () => {
  const banner = [
    " ▄▀▀▄   Antigravity CLI 1.5.25",
    " ▀▀▀▀   example@example.invalid (Plan)",
    " ▄▀▀▄   Orchestrator (Neon)",
    " ▄▀▀▄   ~/repo",
    "",
  ];
  const footer = ["────────────────", ">", "────────────────", " READY │  Orchestrator (Neon)"];
  const parse = (lines: string[]) => parseTerminalOutput(lines.join("\n"), { agentKey: "antigravity", status: "idle" });
  const initial = parse([...banner, ...footer]);
  assert.deepEqual(initial.messages, []);
  assert.equal(required(initial.meta.outputPreview).trim(), "");
  assert.deepEqual(initial.meta.fingerprint, []);
  const first = parse([...banner, "> My first actual question", "", "First actual answer.", "", ...footer]);
  assert.ok(first.messages.some((r) => r.role === "user" && r.text.includes("first actual question")));
  assert.match(first.meta.outputPreview ?? "", /First actual answer/);
  assert.doesNotMatch(first.meta.outputPreview ?? "", /example.invalid|READY|Antigravity CLI/);
});
