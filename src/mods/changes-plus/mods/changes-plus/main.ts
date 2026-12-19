// The uncommitted changes of the focused pane's repository with a commit box. A file opens
// in the review mod. Started from Herdr's shipped `changes` mod.
import { paneFolder, panelLocation, PANE_FOLDERS } from "../../../../shared/pane.ts";
import { EditorFocus } from "../../../../shared/editor-focus.ts";
import { gitRoot } from "../../../../shared/git-root.ts";
import { gitPage } from "../../../../shared/git-page.ts";
import { pathLabel } from "../../../../shared/paths.ts";
import { changes } from "./status.ts";
import type { FileChange } from "./status.ts";
import type { Context } from "gpui-kit";
import type { Machine, Visit, Watch } from "../../../../shared/repository.ts";
import { repoStatus, palette } from "../../../../shared/repository.ts";

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list } from "gpui-base";
import { checking, spaces, panes, focused, exec, watchFolder, window, props, run, shared, setShared, nextCommand } from "herdr";
import { HEIGHT, RADIUS, TEXT, changeColor } from "../../../../shared/look.ts";

const OPEN_KEY = "review.open";

function location() {
  return panelLocation({ spaces, panes, focused, shared });
}
const key = () => JSON.stringify(location());
// An index refresh or fsmonitor cookie would trigger another folder watch.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

type Draft = { message: string; range: { start: number; end: number } };

function insertPending(saved: Draft | undefined, typed: Draft): Draft {
  if (!saved) return typed;
  // A selection that was hidden during Git discovery must not be overwritten.
  const at = saved.range.end;
  return {
    message: saved.message.slice(0, at) + typed.message + saved.message.slice(at),
    range: { start: at + typed.range.start, end: at + typed.range.end },
  };
}

export default class Changes extends View {
  editorFocus = new EditorFocus();
  files: FileChange[] = [];
  message = "";
  drafts = new Map<string, Draft>();
  pendingDrafts = new Map<string, Draft>();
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
      this.editorFocus.focus("changes-plus", key(), "message");
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.typing = false;
      this.editorFocus.blur("message");
      cx.notify();
    });
    if (checking()) return;
    cx.spawn(async () => {
      for (;;) {
        const name = await nextCommand();
        if (this.editorFocus.accepts("changes-plus", name, key()) && window()?.active !== false) this.input.focus();
      }
    });
    this.refresh(cx);
    cx.timer.every(500, (cx) => this.refreshIfDue(cx));
  }

  async close() {
    this.context?.watch?.pending?.cancel();
    this.editorFocus.close();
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

  switchRepository(root: string | null, on: Machine) {
    const location = this.context?.key;
    const live = this.message ? { message: this.message, range: this.input.selected_range() } : undefined;
    if (this.root) {
      const repo = JSON.stringify([this.on, this.root]);
      if (live) this.drafts.set(repo, live);
      else this.drafts.delete(repo);
    } else if (location && live) {
      this.pendingDrafts.set(location, insertPending(this.pendingDrafts.get(location), live));
    }
    let draft = root ? this.drafts.get(JSON.stringify([on, root])) : undefined;
    if (root && location) {
      const pending = this.pendingDrafts.get(location);
      if (pending) draft = insertPending(draft, pending);
      this.pendingDrafts.delete(location);
    }
    this.root = root;
    this.on = on;
    this.files = [];
    this.picked = null;
    if (draft !== live) {
      this.message = draft?.message ?? "";
      this.input.set_value(this.message);
      if (draft) this.input.set_selected_range(draft.range);
    }
    this.error = null;
    this.note = null;
    this.limited = false;
  }

  refresh(cx: Context, force = false): void {
    const { cwd, on } = location(),
      next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.switchRepository(null, on);
      this.context = { key: next, on, dirtyAt: 0, pollAt: 0, watchAt: 0, catchUp: false };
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
        const root = await gitRoot(exec, cwd, on);
        if (!this.current(context)) return;
        if (root !== this.root) {
          context.watch?.pending?.cancel();
          context.watch = null;
          this.switchRepository(root, on);
          cx.notify();
        }
        if (!root) {
          this.error = "Not a git repository";
          return;
        }
        const git = (args: string[]) => exec("git", gitPage([...READ, ...args], on), { cwd: root, on });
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
        const { files, limited } = await changes(status.stdout, git, () => cx.sleep(1));
        if (!this.current(context)) return;
        this.files = files;
        this.limited = limited;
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
    if (!this.root || this.context?.key !== key() || !this.files.some((f) => f.path === path)) return;
    const root = this.root,
      on = this.on ?? null;
    const folders = shared(PANE_FOLDERS) ?? {};
    const space = spaces().find((s) => s.active);
    const inSpace = new Set(space?.tabs.map((t) => t.id) ?? []);
    const reviews = panes().filter((p) => {
      const folder = paneFolder(folders, p.pane);
      return p.mod === "review" && inSpace.has(p.tab) && folder?.cwd === root && folder.on === on;
    });
    const current = focused();
    const visible = reviews.filter((p) => p.tab === current?.tab);
    const pane = visible.find((p) => p.pane === current?.pane) ?? visible[0] ?? reviews[0];
    this.picked = path;
    this.note = null;
    if (pane) {
      setShared(OPEN_KEY, { id: `${Date.now()}:${++this.seq}`, pane: pane.pane, root, on, path });
      if (pane.tab !== current?.tab) run("tab.select", { id: pane.tab });
      run("pane.focus", { pane: pane.pane });
    } else {
      run("tab.new", { name: "Review", mod: "review", props: { folder: root, machine: on, file: path } });
    }
    cx.notify();
  }

  canCommit() {
    return Boolean(this.message.trim() && this.root && this.files.length && !this.busy && !this.loading && !this.error);
  }

  commit(cx: Context): void {
    if (!this.canCommit() || !this.root || this.context?.key !== key()) return;
    const { cwd } = location(),
      root = this.root,
      on = this.on,
      context = this.context,
      message = this.message.trim();
    this.busy = true;
    this.note = null;
    cx.spawn(async (cx) => {
      try {
        if (!cwd || (await gitRoot(exec, cwd, on)) !== root || !this.current(context)) return;
        for (const args of [
          ["add", "-A"],
          ["commit", "-m", message],
        ]) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        const repo = JSON.stringify([on, root]);
        if (this.drafts.get(repo)?.message.trim() === message) this.drafts.delete(repo);
        if (this.current(context) && this.message.trim() === message) {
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
              .child(parts.length ? pathLabel(parts.join("/")) + "/" : ""),
          )
          .child(div().flex_shrink_0().max_w(220).truncate().child(pathLabel(name))),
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
    const enabled = this.canCommit();
    const bare = props()?.bare === true;
    const count = this.limited ? `${this.files.length} shown` : this.files.length === 1 ? "1 file" : `${this.files.length} files`;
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
                        : location().pendingReview
                          ? "Click inside a Review pane to see its changes"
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
        el.child(div().px(14).py(4).text_size(TEXT.meta).text_color(t.dim).child("Totals cover only the files shown")),
      )
      .when(Boolean(this.note || (this.files.length && this.error)), (e) =>
        e.child(
          div()
            .px(14)
            .pb(8)
            .text_size(TEXT.meta)
            .text_color(t.ansi1)
            .child(this.note ?? this.error ?? ""),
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
              .child(this.busy ? "Committing…" : this.limited ? "Commit all" : "Commit"),
          ),
      );
  }
}
