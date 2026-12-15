import { stripTypeScriptTypes } from "node:module";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { required } from "./required.ts";
import { isRecord } from "../../../shared/decode.ts";
import test, { type TestContext } from "node:test";

const execProgram = promisify(execFile);
const cache = await readFile(new URL("../mods/agent-chat/agents/helper_cache.py", import.meta.url), "utf8");
const implementation = (await readFile(new URL("../mods/agent-chat/agents/python-helper.ts", import.meta.url), "utf8")).replace(
  'import HELPER_PY from "./helper_cache.py";',
  () => `const HELPER_PY = ${JSON.stringify(cache)};`,
);
const realSession = await readFile(new URL("../mods/agent-chat/agents/session_extractor.py", import.meta.url), "utf8");
const moduleUrl = (source: string) => "data:text/javascript," + encodeURIComponent(stripTypeScriptTypes(source));
let serial = 0;

type Helper = {
  pythonHelper: (name: string, source: string, timeout: number) => (payload: object, machine?: string) => Promise<{ stdout: string }>;
};
async function harness(t: TestContext, alterResponse?: (action: string, result: { stdout: string }) => void) {
  const home = await mkdtemp(join(tmpdir(), "agent-chat-helper-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls: string[] = [];
  const name = "helperTest" + ++serial;
  Reflect.set(globalThis, name, async (bin: string, args: string[]) => {
    const probe = args.at(-1) === "import sys; print('%d.%d' % sys.version_info[:2])";
    // Windows' python3 Store alias can launch an installer. Use the native
    // python executable for the protocol test.
    if (process.platform === "win32" && bin !== "python") return { code: 1, stdout: "", stderr: "not installed" };
    const action = probe ? "probe" : required(args[args.indexOf("-c") + 2]);
    const windowsArg = (arg: string) => '"' + arg.replace(/(\\*)"/g, (_m, bs) => bs + bs + '\\"').replace(/(\\+)$/, (bs) => bs + bs) + '"';
    const size = [bin, ...args].map(windowsArg).join(" ").length + 1;
    // Include room for Herdr's Windows-to-WSL transport, even for UTF-8 text.
    assert.ok(Buffer.byteLength(JSON.stringify(args), "utf8") < 10000, "WSL argument batch too large");
    calls.push(action);
    assert.ok(size < 32767, "Windows process command line too large: " + size);
    let result;
    try {
      result = await execProgram(bin, args, {
        encoding: "utf8",
        maxBuffer: 2 ** 22,
        env: { ...process.env, HOME: home, USERPROFILE: home },
      });
    } catch (error) {
      if (!isRecord(error) || typeof error.code !== "number") throw error;
      return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
    if (alterResponse) alterResponse(action, result);
    return { code: 0, ...result };
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, name);
  });
  const helper: Helper = await import(
    moduleUrl(implementation.replace('import { exec } from "herdr";', "const exec = globalThis." + name + ";"))
  );
  return { make: helper.pythonHelper, calls, home };
}

await test("missing Python names the requirement and terminal machine", async (t) => {
  const name = "helperMissing" + ++serial;
  Reflect.set(globalThis, name, async () => ({ code: 1, stdout: "", stderr: "not found" }));
  t.after(() => {
    Reflect.deleteProperty(globalThis, name);
  });
  const helper: Helper = await import(
    moduleUrl(implementation.replace('import { exec } from "herdr";', "const exec = globalThis." + name + ";"))
  );
  await assert.rejects(
    helper.pythonHelper("missing", "print('x')\n", 6000)({}, "build-box"),
    /Python 3\.9 or newer is required on build-box/,
  );
});

await test("one cold session install uses bounded argv and reuses the verified program", async (t) => {
  const h = await harness(t);
  const run = h.make("sessions", realSession, 6000),
    req = { agent: "copilot", cwd: "/empty" };
  const first = await run(req);
  assert.ok(JSON.parse(first.stdout).noSession);
  assert.ok(h.calls.includes("append"));
  assert.deepEqual(h.calls.slice(-3), ["inspect-upload", "publish", "run"]);
  h.calls.length = 0;
  await run(req);
  assert.deepEqual(h.calls, ["run"]);
  h.calls.length = 0;
  await h.make("sessions", realSession, 6000)(req);
  assert.deepEqual(h.calls, ["inspect", "run"]);
});

await test("small helpers verify in one staging call and large quoted Unicode fragments round-trip", async (t) => {
  const h = await harness(t);
  const runner = 'import json, sys\nprint(json.loads(sys.argv[1])["text"])\n';
  await h.make("example", runner, 6000)({ text: "small" });
  assert.deepEqual(h.calls, ["probe", "inspect", "publish", "run"]);
  h.calls.length = 0;
  const source = ("# " + '\\"\\\\🌱表'.repeat(1800) + "\n").repeat(12) + runner;
  const result = await h.make("quoted", source, 6000)({ text: "exact" });
  assert.equal(result.stdout.trim(), "exact");
  const dir = join(h.home, ".herdr-agent-chat-cache");
  const stored = (await readdir(dir)).find((file) => file.startsWith("quoted-"));
  assert.equal(await readFile(join(dir, required(stored)), "utf8"), source);
  assert.ok(h.calls.includes("inspect-upload"));
});

await test("large simultaneous requests are reconstructed independently and removed after execution", async (t) => {
  const h = await harness(t);
  const run = h.make("requests", "import json,sys\nprint(json.dumps(json.loads(sys.argv[1])))", 6000);
  const inputs = ["日本語🌱", 'path\\"with\nquotes'].map((s) => ({ text: s.repeat(3200) }));
  const results = await Promise.all(inputs.map((data) => run(data)));
  assert.deepEqual(
    results.map((result) => JSON.parse(result.stdout)),
    inputs,
  );
  assert.equal(h.calls.filter((action) => action === "run-file").length, 2);
  assert.ok((await readdir(join(h.home, ".herdr-agent-chat-cache"))).every((file) => file.endsWith(".py")));
});

await test("a mismatched small upload is discarded before publishing or executing", async (t) => {
  const h = await harness(t, (action, result) => {
    if (action !== "inspect") return;
    const staged = JSON.parse(result.stdout);
    staged.source += "x";
    result.stdout = JSON.stringify(staged);
  });
  await assert.rejects(h.make("mismatch", "pass", 6000)({}), /did not match/);
  assert.deepEqual(h.calls, ["probe", "inspect", "discard"]);
  assert.deepEqual(await readdir(join(h.home, ".herdr-agent-chat-cache")), []);
});

await test("concurrent first calls share an install and a changed cache is reinstalled before retry", async (t) => {
  const h = await harness(t);
  const program = 'print("verified")\n';
  const run = h.make("retry", program, 6000);
  const results = await Promise.all([run({}), run({})]);
  assert.ok(results.every((result) => result.stdout.trim() === "verified"));
  assert.deepEqual(h.calls, ["probe", "inspect", "publish", "run", "run"]);
  const folder = join(h.home, ".herdr-agent-chat-cache");
  const [script] = await readdir(folder);
  await writeFile(join(folder, required(script)), 'print("different")');
  h.calls.length = 0;
  assert.equal((await run({})).stdout.trim(), "verified");
  assert.deepEqual(h.calls, ["run", "inspect", "begin", "publish", "run"]);
  assert.deepEqual(await readdir(folder), [script]);
});
