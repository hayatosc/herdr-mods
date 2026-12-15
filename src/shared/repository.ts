import type { Context, Task } from "gpui-kit";
import type { ExecResult } from "herdr";
import { exec, window, theme, type watchFolder } from "herdr";
// The panels share data in one VM, but their host tasks belong to separate copies.
export type Machine = string | null;
type Scan = { task?: Task; started?: number; pollAt?: number; watchAt?: number; status?: ExecResult; error?: unknown };
type Request = { after: number; visiting: boolean; urgent: boolean; allowInactive: boolean };
export type Watch = { root: string; pending?: ReturnType<typeof watchFolder> };
export type Visit = {
  key: string;
  on: Machine;
  dirtyAt: number;
  pollAt: number;
  watchAt: number;
  lastStatus?: number;
  catchUp: boolean;
  watch?: Watch | null;
};
const slot = Symbol.for("herdr.repoStatus.v2");
const registry: typeof globalThis & { [slot]?: Map<string, Scan> } = globalThis;
const scans = (registry[slot] ??= new Map<string, Scan>());

export async function repoStatus(
  root: string,
  on: Machine,
  { after, visiting, urgent, allowInactive }: Request,
  cx: Context,
  current: () => boolean,
) {
  const repo = JSON.stringify([on, root]),
    now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt ? scan.pollAt <= now : scan.task?.is_done()) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task?.is_done();
    const reusable =
      scan?.status?.code === 0 &&
      scan.started !== undefined &&
      scan.pollAt &&
      scan.watchAt &&
      Date.now() < scan.pollAt &&
      (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!scan || (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after)))) {
      if (!allowInactive && window()?.active === false) return null;
      const next: Scan = {};
      next.task = cx.spawn(async (cx) => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec(
            "git",
            [
              "--no-optional-locks",
              "-c",
              "core.fsmonitor=false",
              "status",
              "--porcelain=v1",
              "-z",
              "--no-renames",
              "--untracked-files=all",
            ],
            { cwd: root, on },
          );
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(),
            duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task?.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    if (scan.started === undefined || scan.watchAt === undefined) return null;
    return { ...scan, started: scan.started, watchAt: scan.watchAt, pollAt: scan.pollAt };
  }
  return null;
}

export function palette() {
  const t = theme();
  function color(name: string): `#${string}` {
    const value = t[name];
    if (!value?.startsWith("#")) throw new Error(`Missing theme color: ${name}`);
    return `#${value.slice(1)}`;
  }
  return {
    foreground: color("foreground"),
    background: color("background"),
    border: color("border"),
    dim: color("dim"),
    raised: color("raised"),
    selected: color("selected"),
    hover: color("hover"),
    accent: color("accent"),
    solid: color("solid"),
    solid_foreground: color("solid_foreground"),
    ansi1: color("ansi1"),
    ansi2: color("ansi2"),
    ansi3: color("ansi3"),
    ansi5: color("ansi5"),
    ansi6: color("ansi6"),
    canvas: color("canvas"),
    muted: color("muted"),
    ansi4: color("ansi4"),
  };
}
