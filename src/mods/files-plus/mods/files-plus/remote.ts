// Reading files for previews on the machine that holds them (this computer, WSL or a remote machine).
import { exec, settings, window } from "herdr";
import { FETCH_SH, fetchPowerShell, hashKey, parseFetch } from "./preview.ts";
import INSPECT_PY from "./file_preview.py";
import { BAT_ARGS, BAT_SH } from "./bat.ts";

type Machine = string | null;
const nativeWindows = (on: Machine) => !on && window()?.platform === "windows" && !settings()?.wsl;

/** The file's bytes as base64 with a change stamp, or `{ tooLarge, size }`. */
export async function fetchImage(path: string, on: Machine) {
  const r = nativeWindows(on)
    ? await exec("powershell", ["-NoProfile", "-Command", fetchPowerShell(path)], { on, timeout: 30000 })
    : await exec("sh", ["-c", FETCH_SH, "fetch", path], { on, timeout: 30000 });
  if (r.code === 3) throw new Error("This file is no longer available");
  const fetched = parseFetch(r.stdout);
  if (r.code === 4) return { tooLarge: true, size: fetched.size };
  if (r.code !== 0) throw new Error((r.stderr || "Cannot read this file").trim());
  return fetched;
}

/** bat's colored output for the first `bytes` of a file, or null without bat. */
export async function highlightFile(path: string, on: Machine, bytes: number) {
  const r = await (
    nativeWindows(on)
      ? exec("bat", [...BAT_ARGS, "--", path], { on, timeout: 20000 })
      : exec("sh", ["-c", BAT_SH, "bat", path, String(bytes)], { on, timeout: 20000 })
  ).catch(() => null);
  return r?.code === 0 ? r.stdout : null;
}

/** The first `bytes` of a file readTextFile refused (over 1 MiB): `{ text, size }`, or null. */
export async function readHead(path: string, on: Machine, bytes: number) {
  if (nativeWindows(on)) return null;
  const r = await exec("sh", ["-c", 'wc -c < "$1" && head -c "$2" -- "$1"', "head", path, String(bytes)], { on, timeout: 15000 });
  if (r.code !== 0) return null;
  const newline = r.stdout.indexOf("\n");
  return { size: Number(r.stdout.slice(0, newline).trim()), text: r.stdout.slice(newline + 1) };
}

// Herdr wraps another command around argv when it launches WSL, so a long
// `-c` program can overflow the outer command line (agent-chat keeps its
// arguments under 10,000 units). INSPECT_PY is written to the machine once
// per version, in chunks, and run from there.
const KEY = hashKey(INSPECT_PY);
const DIR = '"$HOME/.cache/herdr-files-plus"';
const CHUNK = 6000;
const RUN_SH = `f=${DIR}/inspect-${KEY}.py
[ -f "$f" ] || exit 120
for p in /usr/bin/python3 python3 python; do
  if command -v "$p" >/dev/null 2>&1; then exec "$p" -I -B -X utf8 "$f" "$@"; fi
done
exit 127`;
const installs = new Map<Machine, Promise<void>>();

function install(on: Machine): Promise<void> {
  const pending = installs.get(on);
  if (pending) return pending;
  const task = (async () => {
    const part = `inspect-${KEY}-${Date.now()}-${Math.random().toString(36).slice(2)}.part`;
    for (let i = 0; i < INSPECT_PY.length; i += CHUNK) {
      const first = i === 0,
        last = i + CHUNK >= INSPECT_PY.length;
      const script =
        `d=${DIR}${first ? ' && mkdir -p "$d" && : > "$d/$1"' : ""} && printf '%s' "$2" >> "$d/$1"` +
        (last ? ` && mv -f "$d/$1" "$d/inspect-${KEY}.py"` : "");
      const r = await exec("sh", ["-c", script, "install", part, INSPECT_PY.slice(i, i + CHUNK)], { on, timeout: 15000 });
      if (r.code !== 0) throw new Error((r.stderr || "Cannot install the preview helper").trim());
    }
  })();
  installs.set(on, task);
  void task.catch(() => {
    if (installs.get(on) === task) installs.delete(on);
  });
  return task;
}

/** INSPECT_PY's `{ markdown, image? }` for `path`. */
export async function inspectFile(path: string, hint: string, on: Machine) {
  let r;
  if (nativeWindows(on)) {
    for (const [bin, args] of [
      ["py", ["-3"]],
      ["python", []],
    ] as const) {
      try {
        r = await exec(bin, [...args, "-I", "-B", "-X", "utf8", "-c", INSPECT_PY, path, hint], { timeout: 30000 });
        break;
      } catch {
        r = null;
      }
    }
    if (!r) throw new Error("Python 3 is needed for this preview");
  } else {
    const run = () => exec("sh", ["-c", RUN_SH, "inspect", path, hint], { on, timeout: 30000 });
    r = await run();
    if (r.code === 120) {
      await install(on);
      r = await run();
    }
    if (r.code === 127) throw new Error(`Python 3 is needed on ${on ?? "this computer"} for this preview`);
  }
  if (r.code !== 0) throw new Error((r.stderr || "Cannot preview this file").trim().split("\n").pop());
  const result: unknown = JSON.parse(r.stdout);
  if (!result || typeof result !== "object" || !("markdown" in result) || typeof result.markdown !== "string")
    throw new Error("Invalid preview response");
  const image = "image" in result ? result.image : null;
  if (!image) return { markdown: result.markdown };
  if (typeof image !== "object" || !("base64" in image) || typeof image.base64 !== "string") throw new Error("Invalid preview image");
  return {
    markdown: result.markdown,
    image: { base64: image.base64, ext: "ext" in image && typeof image.ext === "string" ? image.ext : "png" },
  };
}
