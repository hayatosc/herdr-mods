import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readSessionReply } from "../mods/agent-chat/agents/session-reply.ts";
import { isResult } from "../mods/agent-chat/core/types.ts";
import { required } from "./required.ts";

const extractor = fileURLToPath(new URL("../mods/agent-chat/agents/session_extractor.py", import.meta.url));
const execute = promisify(execFile);

async function conversation(t: TestContext, answer: string) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agent-chat-reply-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "history.jsonl");
  const rows = [
    { type: "session", version: 3, id: "history", cwd: home },
    ...["First", answer, "Last", "完了🌸"].map((text, index) => ({
      type: "message",
      id: String(index + 1),
      parentId: index ? String(index) : null,
      message: { role: index % 2 ? "assistant" : "user", content: [{ type: "text", text }] },
    })),
  ];
  await writeFile(path, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  const run = async (request: object) => {
    const args = ["-I", "-B", "-X", "utf8", extractor, JSON.stringify(request)];
    const reply = await execute(process.platform === "win32" ? "python" : "python3", args, {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    const encoded = Buffer.from(reply.stdout).toString("base64");
    assert.ok(encoded.length + 1024 < 8 * 1024 * 1024, "the remote hc exec envelope must fit in Herdr");
    return { code: 0, ...reply };
  };
  return {
    run,
    state: join(home, ".herdr-agent-chat-state"),
    load: (maxTurns: number) =>
      run({ agent: "pi", cwd: home, pageReply: true, maxTurns, piSessionArgs: ["--session-dir", home, "--session", path] }),
    pending: async () => (await readdir(join(home, ".herdr-agent-chat-state"))).filter((file) => file.endsWith(".part")),
  };
}

await test("loading earlier Pi messages reassembles one UTF-8 snapshot across three bounded replies", async (t) => {
  const answer = "花🌸\\\n".repeat(1400000) + "終";
  const h = await conversation(t, answer);
  const recent = await readSessionReply(await h.load(2), () => assert.fail("small histories need one call"));
  assert.ok(isResult(recent) && recent.ok && recent.hasEarlier);
  assert.equal(recent.messages?.length, 2);
  const initial = await h.load(40);
  assert.equal((await h.pending()).length, 1);
  let reads = 0;
  const full = await readSessionReply(initial, (request) => {
    reads++;
    return h.run(request);
  });
  assert.equal(reads, 2);
  assert.ok(isResult(full) && full.ok);
  const block = full.messages?.[1]?.blocks?.[0];
  assert.ok(block?.kind === "markdown" && block.text === answer);
  assert.deepEqual(full.messages?.slice(-2), recent.messages);
  assert.deepEqual(await h.pending(), []);
});

await test("message records are decoded across header, line and UTF-8 boundaries", async () => {
  const messages = [
    { role: "user", id: "a", text: '行🌛\n\u001e\\"' },
    { role: "assistant", id: "b", blocks: [{ kind: "markdown", text: "second\n\n行" }] },
  ];
  const body = "\x1e" + [{ ok: true, messages: 2, rev: "revision" }, ...messages].map((row) => JSON.stringify(row) + "\n").join("");
  const chunks = Array.from(body);
  let cursor = 0;
  function next(offset: number) {
    assert.equal(offset, cursor);
    const part = required(chunks.shift());
    cursor += Buffer.byteLength(part);
    const header = "\x1ereply-abc.part " + (chunks.length ? cursor : 0) + " " + part.length;
    return { code: 0, stdout: header + "\n" + part, stderr: "" };
  }
  const result = await readSessionReply(next(0), async (request) => next(required(request.offset)));
  assert.deepEqual(result, { ok: true, rev: "revision", messages });
});

await test("record counts and final newlines prevent truncated history from replacing the transcript", async () => {
  for (const body of [
    '\x1e{"ok":true,"messages":1}\n',
    '\x1e{"ok":true,"messages":1}\n{}\n{}\n',
    '\x1e{"ok":true,"messages":1}\n{}',
    '\x1e{"ok":true,"messages":"2"}\n',
    '\x1e{"ok":true,"messages":1}\n{\n',
  ]) {
    const stdout = "\x1ereply-first.part 0 " + body.length + "\n" + body;
    await assert.rejects(
      readSessionReply({ code: 0, stdout, stderr: "" }, () => assert.fail()),
      /history response/i,
    );
  }
});

await test("a new paged read reclaims an abandoned transfer even before a feed can start", async (t) => {
  const h = await conversation(t, "文".repeat(2200000));
  await h.load(40);
  const expired = await h.pending();
  assert.equal(expired.length, 1);
  const past = new Date(Date.now() - 2 * 3600 * 1000);
  await utimes(join(h.state, expired[0] ?? ""), past, past);
  const other = join(h.state, "keep.part");
  await writeFile(other, "not a reply");
  await utimes(other, past, past);
  const active = await h.load(40);
  const another = await h.load(40);
  assert.equal((await h.pending()).length, 3);
  for (const page of [active, another]) {
    const result = await readSessionReply(page, h.run);
    assert.ok(isResult(result) && result.ok);
  }
  assert.deepEqual(await h.pending(), ["keep.part"]);
});

await test("an incomplete history reports the failed read without treating it as an empty conversation", async () => {
  for (const stdout of ["", '{"ok":true,"messages":[', "\x1ereply-chunk.part 0 1\n{"]) {
    await assert.rejects(
      readSessionReply({ code: 0, stdout, stderr: "" }, () => assert.fail("no continuation was requested")),
      /incomplete.*history|history.*incomplete/i,
    );
  }
  const value = { ok: true, messages: [] };
  assert.deepEqual(await readSessionReply({ code: 0, stdout: JSON.stringify(value), stderr: "" }, () => assert.fail()), value);
});

await test("a shortened continuation fails before parsing and only discards its own snapshot", async (t) => {
  const h = await conversation(t, "q".repeat(15000000));
  const first = await h.load(40);
  const other = await h.load(40);
  assert.equal((await h.pending()).length, 2);
  await assert.rejects(
    readSessionReply(first, async (request) => {
      const reply = await h.run(request);
      return { ...reply, stdout: reply.stdout.replace("qq", "q") };
    }),
    /incomplete/i,
  );
  assert.equal((await h.pending()).length, 1);
  const result = await readSessionReply(other, h.run);
  assert.ok(isResult(result) && result.ok);
  assert.deepEqual(await h.pending(), []);
});
