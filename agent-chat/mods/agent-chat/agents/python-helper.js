import { exec } from "herdr";

// All filesystem operations happen on the terminal's machine. The short JS
// version tag is a cache lookup hint only: compare the actual source before
// trusting the remote SHA-256, then verify it every time we execute.
function versionTag(source) {
  let hash = 2166136261;
  for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
  return `${source.length}-${(hash >>> 0).toString(16)}`;
}

const CACHE_PY = String.raw`
import hashlib, json, os, re, stat, sys, tempfile
from pathlib import Path

root = Path.home() / ".herdr-agent-chat-cache"
root.mkdir(mode=0o700, exist_ok=True)
def validate(info, kind):
    if not kind(info.st_mode):
        raise ValueError("Unexpected helper cache entry")
    if os.name == "posix" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
        raise PermissionError("Helper cache must be private to its owner")
    if getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0):
        raise ValueError("Helper cache cannot be a reparse point")
validate(root.lstat(), stat.S_ISDIR)

action, key, *args = sys.argv[1:]
if not re.fullmatch(r"[a-z]+-[0-9]+-[0-9a-f]+", key):
    raise ValueError("Invalid helper version")
script = root / (key + ".py")
def contents(path):
    # Nonblocking also lets us reject a non-regular cache entry without waiting.
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    validate(path.lstat(), stat.S_ISREG)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        validate(os.fstat(stream.fileno()), stat.S_ISREG)
        return stream.read()

def upload_file(token):
    if not re.fullmatch(re.escape(key) + r"-[a-zA-Z0-9_-]+\.part", token):
        raise ValueError("Invalid helper upload")
    return root / token

def describe(data, token=None):
    info = {"source": data.decode("utf8"), "digest": hashlib.sha256(data).hexdigest()}
    if token is not None:
        info["token"] = token
    print(json.dumps(info))
`;

const INSTALL_PY = CACHE_PY + String.raw`
if action == "inspect":
    try:
        describe(contents(script))
        sys.exit(0)
    except (FileNotFoundError, UnicodeDecodeError):
        if not args:
            print("null")
            sys.exit(0)
if action in ("inspect", "begin"):
    fd, name = tempfile.mkstemp(prefix=key + "-", suffix=".part", dir=root)
    try:
        with os.fdopen(fd, "wb") as stream:
            if args:
                stream.write(json.loads(args[1]).encode("utf8"))
        if args and args[0] == "complete":
            describe(contents(Path(name)), Path(name).name)
        else:
            print(json.dumps(Path(name).name))
    except BaseException:
        os.unlink(name)
        raise
else:
    part = upload_file(args[0])
    if action in ("append", "inspect-upload"):
        if len(args) > 1:
            flags = os.O_WRONLY | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
            validate(part.lstat(), stat.S_ISREG)
            with os.fdopen(os.open(part, flags), "ab") as stream:
                validate(os.fstat(stream.fileno()), stat.S_ISREG)
                stream.write(json.loads(args[1]).encode("utf8"))
        if action == "inspect-upload":
            describe(contents(part))
    elif action == "publish":
        if hashlib.sha256(contents(part)).hexdigest() != args[1]:
            raise ValueError("Helper upload changed")
        os.replace(part, script)
    elif action == "discard":
        try:
            part.unlink()
        except FileNotFoundError:
            pass
    else:
        raise ValueError("Unknown helper operation")
`;

const RUN_PY = CACHE_PY + String.raw`
try:
    data = contents(script)
except FileNotFoundError:
    sys.exit(75)
if hashlib.sha256(data).hexdigest() != args[0]:
    sys.exit(75)
if action == "run-file":
    part = upload_file(args[1])
    request = contents(part).decode("utf8")
    part.unlink()
else:
    request = args[1]
sys.argv = [str(script), request]
code = None
if os.name == "posix":
    import importlib.util, marshal
    state = Path.home() / ".herdr-agent-chat-state"
    state.mkdir(mode=0o700, exist_ok=True)
    validate(state.lstat(), stat.S_ISDIR)
    tag = hashlib.sha256((args[0] + ":" + sys.version + ":").encode() + importlib.util.MAGIC_NUMBER).digest()
    bc = state / (key + ".bc")
    try:
        raw = contents(bc)
        if len(raw) > 64 and raw[:32] == tag and hashlib.sha256(tag + raw[64:]).digest() == raw[32:64]:
            code = marshal.loads(raw[64:])
    except Exception:
        code = None
    if code is None:
        code = compile(data, str(script), "exec")
        body = marshal.dumps(code)
        fd, tmp = tempfile.mkstemp(prefix=key + "-", suffix=".bc.part", dir=state)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(tag + hashlib.sha256(tag + body).digest() + body)
            os.replace(tmp, bc)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
if code is None:
    code = compile(data, str(script), "exec")
exec(code, {"__name__": "__main__", "__file__": str(script)})
`;

const interpreters = new Map();

// Herdr encodes another command around Python's argv when launching WSL on
// Windows. A Python command that fits CreateProcess can exceed the outer limit.
const TRANSPORT_BUDGET = 10000;
function wireUnits(value) {
  let size = 1;
  for (const ch of JSON.stringify(value)) {
    const cp = ch.codePointAt(0);
    if (cp < 128) size += cp === 34 || cp === 92 ? 2 : 1;
    else size += cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
  }
  return size;
}

function commandUnits(args) {
  return ["python3", "-I", "-B", "-X", "utf8", ...args].reduce((size, arg) => size + wireUnits(arg), 0);
}

function uploadChunks(source, key) {
  const budget = TRANSPORT_BUDGET - commandUnits(["-c", INSTALL_PY, "inspect-upload", key, key + "-" + "x".repeat(32) + ".part"]);
  const chunks = [];
  for (let start = 0; start < source.length;) {
    let end = Math.min(start + budget, source.length);
    for (;;) {
      if (end < source.length && /[\uD800-\uDBFF]/.test(source[end - 1])) end--;
      if (end <= start) throw new Error("Python helper upload exceeds the command-line limit");
      const encoded = JSON.stringify(source.slice(start, end));
      const units = wireUnits(encoded);
      if (units <= budget) {
        chunks.push(encoded);
        start = end;
        break;
      }
      end = start + Math.floor((end - start) * budget / units);
    }
  }
  return chunks.length ? chunks : ['""'];
}

async function findPython(machine) {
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
      const res = await exec(candidate.bin, [...candidate.args, "-I", "-c", "import sys; print('%d.%d' % sys.version_info[:2])"], { on: machine, timeout: 6000 });
      const version = res.stdout.trim();
      const [major, minor] = version.split(".").map(Number);
      if (res.code === 0 && major === 3 && minor >= 9) return candidate;
      reason = res.code === 0 ? `Python ${version || "unknown"} is too old` : (res.stderr || res.stdout || "not found").trim();
    } catch (e) {
      reason = String(e?.message ?? e).trim();
    }
  }
  const detail = reason ? ` Last error: ${reason.split("\n")[0].slice(0, 160)}` : "";
  throw new Error(`Python 3.9 or newer is required on ${machine ?? "the terminal machine"} for transcript history and command discovery. Install or upgrade python3 there and retry.${detail}`);
}

async function python(machine, args, timeout) {
  if (!interpreters.has(machine)) interpreters.set(machine, findPython(machine));
  const probe = interpreters.get(machine);
  try {
    const found = await probe;
    return await exec(found.bin, [...found.args, "-I", "-B", "-X", "utf8", ...args], { on: machine, timeout });
  } catch (e) {
    if (interpreters.get(machine) === probe) interpreters.delete(machine);
    throw e;
  }
}

export function pythonHelper(name, source, timeout) {
  const key = `${name}-${versionTag(source)}`;
  const installs = new Map();
  let chunks;

  async function step(machine, action, ...args) {
    const res = await python(machine, ["-c", INSTALL_PY, action, key, ...args], timeout);
    if (res.code !== 0) throw new Error((res.stderr || res.stdout || `Helper ${action} failed`).trim());
    return res.stdout.trim() ? JSON.parse(res.stdout) : null;
  }

  async function install(machine) {
    chunks ??= uploadChunks(source, key);
    const first = [chunks.length === 1 ? "complete" : "partial", chunks[0]];
    let staged = await step(machine, "inspect", ...first);
    // Existing caches still require a byte-for-byte source comparison. A
    // collision in versionTag can never authorize an unrelated program.
    if (typeof staged !== "string" && !staged.token) {
      if (staged.source === source) return staged.digest;
      staged = await step(machine, "begin", ...first);
    }
    const token = typeof staged === "string" ? staged : staged.token;
    try {
      let uploaded = staged;
      for (let i = 1; i < chunks.length; i++) {
        const last = i === chunks.length - 1;
        uploaded = await step(machine, last ? "inspect-upload" : "append", token, chunks[i]);
      }
      if (uploaded.source !== source) throw new Error("Helper upload did not match its embedded source");
      await step(machine, "publish", token, uploaded.digest);
      return uploaded.digest;
    } catch (e) {
      await step(machine, "discard", token).catch(() => {});
      throw e;
    }
  }

  async function execute(machine, digest, payload, runTimeout) {
    const request = JSON.stringify(payload);
    const args = ["-c", RUN_PY, "run", key, digest, request];
    if (commandUnits(args) <= TRANSPORT_BUDGET) return python(machine, args, runTimeout);

    const parts = uploadChunks(request, key);
    const token = await step(machine, "begin", "partial", parts[0]);
    try {
      for (const part of parts.slice(1)) await step(machine, "append", token, part);
      return await python(machine, ["-c", RUN_PY, "run-file", key, digest, token], runTimeout);
    } finally {
      await step(machine, "discard", token).catch(() => {});
    }
  }

  return async (payload, machine = null, runTimeout = timeout) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!installs.has(machine)) installs.set(machine, install(machine));
      const ready = installs.get(machine);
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
