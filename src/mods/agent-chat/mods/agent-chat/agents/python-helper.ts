import { exec } from "herdr";
import { deflateSync } from "zlib";
import { textHash } from "../core/text-hash.ts";
import { parseResponse } from "../../../../../shared/decode.ts";
import HELPER_PY from "./helper_cache.py";

declare function btoa(data: string): string;

// All filesystem operations happen on the terminal's machine. The short JS
// version tag is a cache lookup hint only: compare the actual source before
// trusting the remote SHA-256, then verify it every time we execute.
function versionTag(source: string) {
  return `${source.length}-${textHash(source).toString(16)}`;
}

type Machine = string | null;
const interpreters = new Map<Machine, ReturnType<typeof findPython>>();

// Herdr encodes another command around Python's argv when launching WSL on
// Windows. A Python command that fits CreateProcess can exceed the outer limit.
const TRANSPORT_BUDGET = 10000;
function utf8Bytes(value: string, quoted = false) {
  let size = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 128) size += quoted && (cp === 34 || cp === 92) ? 2 : 1;
    else size += cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
  }
  return size;
}

function wireUnits(value: string) {
  return 1 + utf8Bytes(JSON.stringify(value), true);
}

function commandUnits(args: string[]) {
  return ["python3", "-I", "-B", "-X", "utf8", ...args].reduce((size, arg) => size + wireUnits(arg), 0);
}

// The first command also probes the cache. Only compress on a miss, and
// bound each synchronous job by the command size to keep the view responsive.
function* uploadChunks(source: string, key: string) {
  const budget =
    TRANSPORT_BUDGET - commandUnits(["-c", HELPER_PY, "inspect-upload", key, key + "-" + "x".repeat(32) + ".part", "9999999999"]);
  if (source.length <= budget) {
    const encoded = JSON.stringify(source);
    if (wireUnits(encoded) <= budget) {
      yield { encoded, last: true, offset: 0 };
      return;
    }
  }
  yield { encoded: '""', last: false, offset: 0 };
  const limit = Math.floor((budget - wireUnits("z")) / 4) * 3;
  let offset = 0;
  for (let start = 0; start < source.length;) {
    let end = Math.min(start + limit * 5, source.length);
    for (;;) {
      if (end < source.length && /[\uD800-\uDBFF]/.test(source[end - 1] ?? "")) end--;
      if (end <= start) throw new Error("Python helper upload exceeds the command-line limit");
      const chunk = source.slice(start, end);
      const data = deflateSync(chunk);
      if (data.length <= limit) {
        yield { encoded: "z" + btoa(String.fromCharCode(...data)), last: end === source.length, offset };
        offset += utf8Bytes(chunk);
        start = end;
        break;
      }
      end = start + Math.floor(((end - start) * limit) / data.length);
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

export async function python(machine: Machine, args: string[], timeout: number) {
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

export function nextFilePage(command: string[], cwd: string, on: Machine, skip: number) {
  const page = String.raw`import os, subprocess, sys
cwd, skip, *cmd = sys.argv[1:]
n = int(skip)
try:
    os.chdir(cwd)
except OSError as error:
    print(error, file=sys.stderr)
    sys.exit(2)
try:
    p = subprocess.run(cmd, stdout=subprocess.PIPE)
except OSError as error:
    print(f"{cwd}: {error}", file=sys.stderr)
    missing = isinstance(error, FileNotFoundError)
    # execvp can report EACCES for an unrelated, unreadable directory on PATH.
    if isinstance(error, PermissionError) and os.name == "posix" and not os.path.dirname(cmd[0]):
        missing = not any(os.path.lexists(os.path.join(folder, cmd[0])) for folder in os.get_exec_path())
    sys.exit(127 if missing else 2)
rows = p.stdout.split(b"\0", n)
if len(rows) > n:
    page = rows[n]
    limit = 5 * 1024 * 1024
    if len(page) > limit:
        page = page[:page.rfind(b"\0", 0, limit) + 1] + b"+"
    sys.stdout.buffer.write(page)
sys.exit(p.returncode)`;
  return python(on, ["-c", page, cwd, String(skip), ...command], 8000);
}

export function pythonHelper(name: string, source: string, timeout: number) {
  const key = `${name}-${versionTag(source)}`;
  const installs = new Map<Machine, Promise<string>>();

  async function step(machine: Machine, action: string, ...args: string[]) {
    const res = await python(machine, ["-c", HELPER_PY, action, key, ...args], timeout);
    if (res.code !== 0) throw new Error((res.stderr || res.stdout || `Helper ${action} failed`).trim());
    const result = res.stdout.trim() ? parseResponse(res.stdout, "helper " + action) : null;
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

  async function writeParts(machine: Machine, token: string, chunks: ReturnType<typeof uploadChunks>, inspect = false) {
    const pending: ReturnType<typeof step>[] = [];
    try {
      for (const { encoded, last, offset } of chunks) {
        if (pending.length === 4 || last) {
          await Promise.all(pending);
          pending.length = 0;
        }
        const write = step(machine, last && inspect ? "inspect-upload" : "append", token, encoded, String(offset));
        if (last) return write;
        pending.push(write);
      }
    } finally {
      // The caller can discard the upload as soon as this function settles.
      if (pending.length) await Promise.allSettled(pending);
    }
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
      const uploaded = initial.value.last ? staged : await writeParts(machine, token, chunks, true);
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
      await writeParts(machine, token, parts);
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
