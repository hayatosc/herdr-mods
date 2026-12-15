// The uncommitted changes of the focused pane's repository with a commit box. A file opens
// in the review mod. Started from Herdr's shipped `changes` mod.
import { paneFolder } from "../../../../shared/pane.ts";
import { changes } from "./status.ts";
import type { FileChange } from "./status.ts";
import type { Context, Task } from "gpui-kit";
import type { ExecResult } from "herdr";
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list } from "gpui-base";
import { checking, spaces, panes, focused, exec, watchFolder, theme, window, props, run, shared, setShared } from "herdr";
import { HEIGHT, RADIUS, TEXT, changeColor } from "../../../../shared/look.ts";

// The review mod owns these keys (review main.js): the folder each review pane shows, by pane
// id ({ [pane]: { cwd, on } }), and a request for a pane to open a file.
const PANE_FOLDERS = "pane.folders";
const OPEN_KEY = "review.open";

// The panels share data in one VM, but their host tasks belong to separate copies.
type Machine = string | null;
type Scan = { task?: Task; started?: number; pollAt?: number; watchAt?: number; status?: ExecResult; error?: unknown };
type Request = { after: number; visiting: boolean; urgent: boolean; allowInactive: boolean };
type Watch = { root: string; pending?: ReturnType<typeof watchFolder> };
type Visit = {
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

async function repoStatus(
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

function location() {
  const space = spaces().find((s) => s.active),
    f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const shown = pane?.mod ? paneFolder(shared(PANE_FOLDERS), pane.pane) : null;
  if (shown?.cwd) return { cwd: shown.cwd, on: shown.on ?? null };
  const on = f?.pane === null ? (f.terminal?.includes("/") ? (f.terminal.split("/")[0] ?? null) : null) : (space?.machine ?? null);
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
const key = () => JSON.stringify(location());
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

function palette() {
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
    ansi4: color("ansi4"),
  };
}

export default class Changes extends View {
  files: FileChange[] = [];
  message = "";
  seq = 0;
  declare handle: ReturnType<Context["focus_handle"]>;
  declare input: ReturnType<typeof InputState.new>;
  context?: Visit;
  windowActive?: boolean;
  busy = false;
  loading = false;
  typing = false;
  limited = false;
  on: Machine = null;
  root: string | null = null;
  picked: string | null = null;
  error: string | null = null;
  note: string | null = null;

  init(_props: unknown, cx: Context): void {
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Commit message" });
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.commit(cx));
    this.input.on("focus", (_e, cx) => {
      this.typing = true;
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.typing = false;
      cx.notify();
    });
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(500, (cx) => this.refreshIfDue(cx));
  }

  refreshIfDue(cx: Context): void {
    const active = window()?.active !== false,
      context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading || this.busy) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root: string, context: Visit, cx: Context): void {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch: Watch = { root };
    context.watch = watch;
    cx.spawn(async (cx) => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  // One visit to a folder: results from an earlier visit to the same folder are stale too.
  current(context: Visit): boolean {
    return this.context === context && key() === context.key;
  }

  refresh(cx: Context, force = false): void {
    const { cwd, on } = location(),
      next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, dirtyAt: 0, pollAt: 0, watchAt: 0, catchUp: false };
      this.root = null;
      this.files = [];
      this.picked = null;
      this.message = "";
      this.input.set_value("");
      this.error = null;
      this.note = null;
      this.limited = false;
      this.loading = false;
    }
    // A load left behind in another folder (a slow git, a read that never ends) must not hold this one.
    const context = this.context;
    if (!context) return;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading || this.busy) return;
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: force || visiting || context.catchUp,
      allowInactive: force || visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (!this.current(context)) return;
        if (top.code !== 0) {
          this.root = null;
          this.files = [];
          this.error = "Not a git repository";
          return;
        }
        const root = top.stdout.trim(),
          git = (args: string[]) => exec("git", [...READ, ...args], { cwd: root, on });
        this.watch(root, context, cx);
        const scan = await repoStatus(root, on, request, cx, () => this.context === context);
        if (!scan || !this.current(context)) return;
        const { status, started, pollAt, watchAt } = scan;
        context.lastStatus = started;
        context.pollAt = pollAt;
        context.watchAt = watchAt;
        // A failed scan still answers the edit that asked for it: retrying at once would spin.
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (scan.error) throw scan.error;
        if (!status) throw new Error("Git status unavailable");
        if (status.code !== 0) throw new Error(status.stderr);
        if (request.urgent && request.after > started) context.catchUp = true;
        const entries = status.stdout.split("\0").filter(Boolean),
          shown = entries.slice(0, 1000);
        const tracked = shown.some((entry) => !entry.startsWith("??"));
        const hasHead = tracked && (await git(["rev-parse", "--verify", "HEAD"])).code === 0;
        const results = !tracked
          ? []
          : hasHead
            ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])]
            : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        const files = changes(shown, results);
        if (!this.current(context)) return;
        this.root = root;
        this.on = on;
        this.files = files;
        this.limited = entries.length > 1000;
        this.error = null;
      } catch (e) {
        if (this.current(context)) this.error = String(e);
      } finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  /** Shows the file in this space's review pane of the repository, or in a new Review tab. */
  review(path: string, cx: Context): void {
    if (!this.root) return;
    const root = this.root,
      on = this.on ?? null;
    const folders = shared(PANE_FOLDERS) ?? {};
    const space = spaces().find((s) => s.active);
    const inSpace = new Set(space?.tabs.map((t) => t.id) ?? []);
    const pane = panes().find((p) => {
      const folder = paneFolder(folders, p.pane);
      return p.mod === "review" && inSpace.has(p.tab) && folder?.cwd === root && folder.on === on;
    });
    this.picked = path;
    this.note = null;
    if (pane) {
      setShared(OPEN_KEY, { id: `${Date.now()}:${++this.seq}`, pane: pane.pane, root, on, path });
      run("tab.select", { id: pane.tab });
      run("pane.focus", { pane: pane.pane });
    } else {
      run("tab.new", { name: "Review", mod: "review", props: { folder: root, machine: on, file: path } });
    }
    cx.notify();
  }

  commit(cx: Context): void {
    if (!this.message.trim() || !this.root || this.busy || this.loading || this.context?.key !== key()) return;
    const root = this.root,
      on = this.on,
      context = this.context,
      message = this.message.trim();
    this.busy = true;
    this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of [
          ["add", "-A"],
          ["commit", "-m", message],
        ]) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (this.current(context)) {
          this.message = "";
          this.input.set_value("");
        }
      } catch (e) {
        if (this.current(context)) this.note = `Commit failed: ${e}`;
      } finally {
        this.busy = false;
        this.refresh(cx, true);
        cx.notify();
      }
    });
    cx.notify();
  }

  row(f: FileChange, t: ReturnType<typeof palette>) {
    const parts = f.path.split("/"),
      name = parts.pop() ?? "";
    return h_flex()
      .h(HEIGHT.row)
      .flex_none()
      .px(8)
      .gap(8)
      .items_center()
      .rounded(RADIUS.control)
      .cursor_pointer()
      .when(this.picked === f.path, (e) => e.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .child(div().w(12).flex_none().text_size(TEXT.meta).font_medium().text_color(changeColor(t, f.status)).child(f.status))
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .child(
            div()
              .min_w(0)
              .text_color(t.dim)
              .truncate()
              .child(parts.length ? parts.join("/") + "/" : ""),
          )
          .child(div().flex_shrink_0().max_w(220).truncate().child(name)),
      )
      .when(f.add > 0, (e) => e.child(div().text_size(TEXT.meta).text_color(t.ansi2).child(`+${f.add}`)))
      .when(f.del > 0, (e) => e.child(div().text_size(TEXT.meta).text_color(t.ansi1).child(`−${f.del}`)));
  }

  render(cx: Context) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = palette(),
      add = this.files.reduce((n, f) => n + f.add, 0),
      del = this.files.reduce((n, f) => n + f.del, 0);
    const enabled = Boolean(this.message.trim() && this.root && !this.busy && !this.loading);
    const bare = props()?.bare === true;
    const count = this.files.length === 1 ? "1 file" : `${this.files.length} files`;
    return v_flex()
      .id("changes")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .text_color(t.foreground)
      .text_size(TEXT.body)
      .when(!bare, (el) => el.rounded(RADIUS.card).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.typing) {
          this.typing = false;
          this.handle.focus();
          cx.stop_propagation();
          cx.notify();
        }
      })
      .child(
        h_flex()
          .h(HEIGHT.bar)
          .flex_none()
          .px(14)
          .gap(8)
          .items_center()
          .text_size(TEXT.ui)
          .when(!bare, (el) => el.border_b(1).border_color(t.border))
          .child(div().font_medium().child("Changes"))
          .when(this.files.length > 0, (el) => el.child(div().text_size(TEXT.meta).text_color(t.dim).child(count)))
          .child(div().flex_1())
          .when(add > 0, (el) => el.child(div().text_size(TEXT.meta).text_color(t.ansi2).child(`+${add}`)))
          .when(del > 0, (el) => el.child(div().text_size(TEXT.meta).text_color(t.ansi1).child(`−${del}`))),
      )
      .child(
        div()
          .flex_1()
          .min_h(44)
          .relative()
          .when(!this.files.length, (el) =>
            el.child(
              div()
                .p(14)
                .text_color(this.error ? t.ansi1 : t.dim)
                .child(
                  this.error ||
                    (this.loading
                      ? "Loading changes…"
                      : this.root
                        ? "No uncommitted changes"
                        : "Open a terminal in a Git repository to see its changes"),
                ),
            ),
          )
          .when(this.files.length > 0, (el) =>
            el
              // Only the rows on screen are built: a render follows every agent and focus change.
              .child(
                div()
                  .absolute()
                  .inset_0()
                  .p(6)
                  .child(
                    v_virtual_list(
                      "changes-list",
                      this.files.length,
                      HEIGHT.row,
                      (i) => this.files[i]?.path ?? "",
                      (range) => this.files.slice(range.start, range.end).map((f) => this.row(f, t)),
                    )
                      .on_item_click((path, cx) => this.review(path, cx))
                      .size_full(),
                  ),
              )
              .child(Scrollbar.vertical("changes-list").absolute().inset_0()),
          ),
      )
      .when(this.limited, (el) =>
        el.child(div().px(14).py(4).text_size(TEXT.meta).text_color(t.dim).child("Showing the first 1,000 changed files")),
      )
      .when(Boolean(this.note), (e) =>
        e.child(
          div()
            .px(14)
            .pb(8)
            .text_size(TEXT.meta)
            .text_color(t.ansi1)
            .child(this.note ?? ""),
        ),
      )
      .child(
        h_flex()
          .flex_none()
          .p(10)
          .gap(8)
          .border_t(1)
          .border_color(t.border)
          .child(
            div()
              .id("commit-message")
              .flex_1()
              .min_w(0)
              .h(HEIGHT.bar)
              .px(10)
              .flex()
              .items_center()
              .rounded(RADIUS.control)
              .border_1()
              .border_color(this.typing ? t.accent : t.border)
              .cursor_text()
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(Input.new(this.input).h_full().text_size(TEXT.ui).text_color(t.foreground)),
          )
          .child(
            div()
              .id("commit")
              .h(HEIGHT.bar)
              .px(14)
              .flex()
              .items_center()
              .rounded(RADIUS.control)
              .font_medium()
              .bg(enabled ? t.solid : t.raised)
              .text_color(enabled ? t.solid_foreground : t.dim)
              .when(enabled, (e) => e.cursor_pointer().hover((s) => s.opacity(0.9)))
              .on_click((_e, cx) => this.commit(cx))
              .child(this.busy ? "Committing…" : "Commit"),
          ),
      );
  }
}
