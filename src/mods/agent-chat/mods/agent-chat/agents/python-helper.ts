import { exec } from "herdr";
import HELPER_PY from "./helper_cache.py";

// All filesystem operations happen on the terminal's machine. The short JS
// version tag is a cache lookup hint only: compare the actual source before
// trusting the remote SHA-256, then verify it every time we execute.
function versionTag(source: string) {
  let hash = 2166136261;
  for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
  return `${source.length}-${(hash >>> 0).toString(16)}`;
}

type Machine = string | null;
const interpreters = new Map<Machine, ReturnType<typeof findPython>>();

// Herdr encodes another command around Python's argv when launching WSL on
// Windows. A Python command that fits CreateProcess can exceed the outer limit.
const TRANSPORT_BUDGET = 10000;
function wireUnits(value: string) {
  let size = 1;
  for (const ch of JSON.stringify(value)) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 128) size += cp === 34 || cp === 92 ? 2 : 1;
    else size += cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
  }
  return size;
}

function commandUnits(args: string[]) {
  return ["python3", "-I", "-B", "-X", "utf8", ...args].reduce((size, arg) => size + wireUnits(arg), 0);
}

// Size one chunk between exec calls. Sizing the entire extractor synchronously
// can stall Herdr before the first Python probe, even on a cache hit.
function* uploadChunks(source: string, key: string) {
  const budget = TRANSPORT_BUDGET - commandUnits(["-c", HELPER_PY, "inspect-upload", key, key + "-" + "x".repeat(32) + ".part"]);
  if (!source.length) yield { encoded: '""', last: true };
  for (let start = 0; start < source.length;) {
    let end = Math.min(start + budget, source.length);
    for (;;) {
      if (end < source.length && /[\uD800-\uDBFF]/.test(source[end - 1] ?? "")) end--;
      if (end <= start) throw new Error("Python helper upload exceeds the command-line limit");
      const encoded = JSON.stringify(source.slice(start, end));
      const units = wireUnits(encoded);
      if (units <= budget) {
        yield { encoded, last: end === source.length };
        start = end;
        break;
      }
      end = start + Math.floor(((end - start) * budget) / units);
    }
  }
}

async function findPython(machine: Machine) {
  let reason = "";
  const candidates = [
    { bin: "/usr/bin/python3", args: [] },
    // Windows' python3 Store alias can open the Store. The launcher selects an
    // already installed interpreter and is tried before the alias.
    { bin: "py", args: ["-3"] },
    { bin: "python3", args: [] },
    { bin: "python", args: [] },
  ];
  for (const candidate of candidates) {
    try {
      const res = await exec(candidate.bin, [...candidate.args, "-I", "-c", "import sys; print('%d.%d' % sys.version_info[:2])"], {
        on: machine,
        timeout: 6000,
      });
      const version = res.stdout.trim();
      const [major, minor] = version.split(".").map(Number);
      if (res.code === 0 && major === 3 && minor !== undefined && minor >= 9) return candidate;
      reason = res.code === 0 ? `Python ${version || "unknown"} is too old` : (res.stderr || res.stdout || "not found").trim();
    } catch (e) {
      reason = String(e instanceof Error ? e.message : e).trim();
    }
  }
  const detail = reason ? ` Last error: ${reason.split("\n")[0]?.slice(0, 160)}` : "";
  throw new Error(
    `Python 3.9 or newer is required on ${machine ?? "the terminal machine"} for transcript history and command discovery. Install or upgrade python3 there and retry.${detail}`,
  );
}

async function python(machine: Machine, args: string[], timeout: number) {
  const probe = interpreters.get(machine) ?? findPython(machine);
  interpreters.set(machine, probe);
  try {
    const found = await probe;
    return await exec(found.bin, [...found.args, "-I", "-B", "-X", "utf8", ...args], { on: machine, timeout });
  } catch (e) {
    if (interpreters.get(machine) === probe) interpreters.delete(machine);
    throw e;
  }
}

export function pythonHelper(name: string, source: string, timeout: number) {
  const key = `${name}-${versionTag(source)}`;
  const installs = new Map<Machine, Promise<string>>();

  async function step(machine: Machine, action: string, ...args: string[]) {
    const res = await python(machine, ["-c", HELPER_PY, action, key, ...args], timeout);
    if (res.code !== 0) throw new Error((res.stderr || res.stdout || `Helper ${action} failed`).trim());
    const result: unknown = res.stdout.trim() ? JSON.parse(res.stdout) : null;
    if (result === null || typeof result === "string") return result;
    if (
      typeof result === "object" &&
      "source" in result &&
      typeof result.source === "string" &&
      "digest" in result &&
      typeof result.digest === "string"
    )
      return {
        source: result.source,
        digest: result.digest,
        token: "token" in result && typeof result.token === "string" ? result.token : null,
      };
    throw new Error("Invalid helper response");
  }

  async function install(machine: Machine) {
    const chunks = uploadChunks(source, key);
    const initial = chunks.next();
    if (initial.done) throw new Error("Missing helper source");
    const first = [initial.value.last ? "complete" : "partial", initial.value.encoded];
    let staged = await step(machine, "inspect", ...first);
    // Existing caches still require a byte-for-byte source comparison. A
    // collision in versionTag can never authorize an unrelated program.
    if (staged && typeof staged !== "string" && !staged.token) {
      if (staged.source === source) return staged.digest;
      staged = await step(machine, "begin", ...first);
    }
    const token = typeof staged === "string" ? staged : staged?.token;
    if (!token) throw new Error("Missing upload token");
    try {
      let uploaded = staged;
      for (const { encoded, last } of chunks) {
        uploaded = await step(machine, last ? "inspect-upload" : "append", token, encoded);
      }
      if (!uploaded || typeof uploaded === "string" || uploaded.source !== source)
        throw new Error("Helper upload did not match its embedded source");
      await step(machine, "publish", token, uploaded.digest);
      return uploaded.digest;
    } catch (e) {
      await step(machine, "discard", token).catch(() => {});
      throw e;
    }
  }

  async function execute(machine: Machine, digest: string, payload: object, runTimeout: number) {
    const request = JSON.stringify(payload);
    const args = ["-c", HELPER_PY, "run", key, digest, request];
    if (commandUnits(args) <= TRANSPORT_BUDGET) return python(machine, args, runTimeout);

    const parts = uploadChunks(request, key);
    const initial = parts.next();
    if (initial.done) throw new Error("Missing request");
    const token = await step(machine, "begin", "partial", initial.value.encoded);
    if (typeof token !== "string") throw new Error("Missing request token");
    try {
      for (const { encoded } of parts) await step(machine, "append", token, encoded);
      return await python(machine, ["-c", HELPER_PY, "run-file", key, digest, token], runTimeout);
    } finally {
      await step(machine, "discard", token).catch(() => {});
    }
  }

  return async (payload: object, machine: Machine = null, runTimeout = timeout) => {
    for (let attempt = 0; ; attempt++) {
      const ready = installs.get(machine) ?? install(machine);
      installs.set(machine, ready);
      try {
        const digest = await ready;
        const result = await execute(machine, digest, payload, runTimeout);
        if (result.code !== 75 || attempt === 1) return result;
      } catch (e) {
        if (installs.get(machine) === ready) installs.delete(machine);
        throw e;
      }
      // Only reinstall when the verified runner reports a missing/stale file.
      if (installs.get(machine) === ready) installs.delete(machine);
    }
  };
}
