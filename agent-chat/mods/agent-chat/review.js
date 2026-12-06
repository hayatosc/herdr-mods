import { div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, Button } from "gpui-base";
import { checking, exec, settings } from "herdr";
import {
  READ_GIT, STATUS_ARGS, LOG_ARGS, changeLabel, commitParent, diffArgs, parseChanges,
  parsePatch, quoteHunk, recentCommits, revisionDiff, revisionFiles,
} from "./review-data.js";

const icon = (name, color, size = 14) => svg(`mods/agent-chat/icons/${name}.svg`)
  .size(size).flex_none().text_color(color);

function rowButton(t, id, label) {
  return Button.new(id).h_flex().justify_start().tab_stop(true).accessibility_label(label)
    .cursor_pointer().focus(style => style.bg(t.selected)).hover(style => style.bg(t.hover));
}

function button(t, id, label, action, options = {}) {
  let control = Button.new(id).tab_stop(true).accessibility_label(label).focus(style => style.bg(t.selected))
    .on_click((_event, cx) => action(cx)).cursor_pointer().h(26).flex_none().px(options.icon ? 6 : 8).items_center().justify_center()
    .rounded(6).text_size(11).text_color(options.active ? t.foreground : t.muted)
    .when(options.active, (el) => el.bg(t.raised)).hover((style) => style.bg(t.hover));
  control = options.icon ? control.tooltip(label).child(icon(options.icon, t.muted)) : control.child(label);
  return control;
}

function note(t, message) {
  return div().px(16).py(18).text_size(13).text_color(t.muted).child(message);
}

const PAGE_SIZE = 64;

function pager(t, total, state) {
  const start = state.offset ?? 0;
  const go = (value, cx) => { state.offset = value; cx.notify(); };
  return h_flex().h(32).px(12).gap(8).flex_none().items_center().justify_center().border_t(1).border_color(t.border)
    .when(start > 0, (row) => row.child(button(t, "review-page-back", "Previous page", (cx) => go(start - PAGE_SIZE, cx))))
    .child(div().text_size(11).text_color(t.dim).child(`${start + 1}–${Math.min(start + PAGE_SIZE, total)} of ${total}`))
    .when(start + PAGE_SIZE < total, (row) => row.child(button(t, "review-page-next", "Next page", (cx) => go(start + PAGE_SIZE, cx))));
}

function gitResult(result, allowed = [0]) {
  if (allowed.includes(result.code)) return result.stdout;
  throw new Error((result.stderr || result.stdout || `Git exited with code ${result.code}`).trim().slice(0, 500));
}

function git(args, cwd, on) {
  return exec("git", [...READ_GIT, ...args], { cwd, on, timeout: 12000 });
}

function filename(path) {
  return path.replace(/[\r\n\t]/g, (c) => ({ "\r": "\\r", "\n": "\\n", "\t": "\\t" })[c]);
}

export class WorkspaceReview {
  constructor() {
    this.ignoreWhitespace = false;
    this.filter = InputState.new({ placeholder: "Filter by name or path…" });
    this.filter.on("change", (_event, cx) => {
      if (this.context) this.context.offset = 0;
      cx.notify();
    });
  }

  isOpenFor(target, cwd) {
    return Boolean(target && this.context && this.context.address === target.address && this.context.cwd === cwd);
  }

  open(target, cwd, cx, available) {
    if (!target || checking()) return;
    const on = target.address.includes("/") ? target.address.split("/")[0] : null;
    this.context = { address: target.address, on, cwd, mode: "worktree", available };
    this.filter.set_value("");
    this.refresh(cx);
  }

  close(cx) {
    this.context = null;
    cx?.notify();
  }

  source(mode, commit, cx) {
    if (!this.context || (mode === "commit" && !this.context.commits.includes(commit))) return;
    this.context = { ...this.context, selected: null, mode, commit };
    this.filter.set_value("");
    this.refresh(cx);
  }

  focusFilter(cx) {
    const context = this.context;
    if (!context || context.loading || !(context.files.length || context.commits.length)) return;
    context.selected = null;
    cx.notify();
    cx.timer.after(0, () => { if (this.context === context) this.filter.focus(); });
  }

  refresh(cx) {
    const previous = this.context;
    if (!previous) return;
    const { address, cwd, on, selected, mode, commit, available } = previous;
    const context = { address, cwd, on, mode, commit, available, loading: true, files: [], commits: [] };
    this.context = context;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (!cwd) throw new Error("This terminal has no working directory.");
        const top = await git(["rev-parse", "--show-toplevel"], cwd, on);
        if (this.context !== context) return;
        if (top.code === 0) context.root = top.stdout.replace(/\r?\n$/, "");
        else {
          const bare = await git(["rev-parse", "--is-bare-repository"], cwd, on);
          if (bare.stdout.trim() !== "true") throw new Error("This folder is not a Git working tree.");
          context.bare = true;
          context.root = cwd;
          if (context.mode === "worktree") context.mode = "history";
        }
        if (this.context !== context) return;
        const read = (args) => git(args, context.root, on);
        if (context.mode === "history") {
          const head = await read(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
          gitResult(head, [0, 1]);
          if (head.code === 0) context.commits = recentCommits(gitResult(await read(LOG_ARGS)));
          return;
        }
        if (context.mode === "commit") {
          const object = gitResult(await read(["cat-file", "-p", commit.sha]));
          context.commit = { ...commit, parent: commitParent(object) };
          const files = gitResult(await read(revisionDiff(context.commit, "files")));
          Object.assign(context, revisionFiles(files, context.commit));
        } else {
          Object.assign(context, parseChanges(gitResult(await read(STATUS_ARGS))));
        }
        if (this.context !== context) return;
        const restored = selected && context.files.find((file) => file.path === selected.file.path);
        if (restored) this.select(restored, restored.scopes.includes(selected.scope) ? selected.scope : restored.scopes[0], cx);
      } catch (err) {
        context.error = String(err.message || err);
      } finally {
        context.loading = false;
        if (this.context === context) cx.notify();
      }
    });
  }

  select(file, scope, cx) {
    const context = this.context;
    if (!context?.root || !context.files.includes(file) || !file.scopes.includes(scope)) return;
    const selection = { file, scope, loading: true, hunkIndex: 0 };
    context.selected = selection;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (file.path.endsWith("/")) throw new Error("This entry is a nested repository. Open its folder to review its files.");
        const result = await git(diffArgs(file, scope, this.ignoreWhitespace), context.root, context.on);
        if (this.context !== context || context.selected !== selection) return;
        selection.patch = parsePatch(gitResult(result, file.untracked ? [0, 1] : [0]));
      } catch (err) {
        selection.error = String(err.message || err);
      } finally {
        selection.loading = false;
        if (this.context === context && context.selected === selection) cx.notify();
      }
    });
  }

  renderFile(t, file, index) {
    const path = filename(file.path);
    const parts = path.split("/");
    const name = parts.pop();
    const directory = parts.join("/");
    const label = changeLabel(file);
    const color = file.conflict || label === "Deleted" ? t.ansi1 :
      file.untracked || label === "Added" ? t.ansi2 : t.muted;
    return rowButton(t, `review-file-${index}`, path).h(34).flex_none().w_full().px(14).gap(9).items_center()
      .on_click((_event, cx) => this.select(file, file.scopes[0], cx))
      .tooltip(path).child(icon("file", t.dim))
      .child(div().min_w(0).max_w("60%").truncate().font_medium().child(name || path))
      .when(Boolean(directory), (row) => row.child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(directory)))
      .child(div().flex_1()).child(div().flex_none().text_size(11).text_color(color)
        .child(label + (file.scopes.length === 1 && file.scopes[0] === "Staged" ? " · staged" : "")))
      .child(icon("chevron-right", t.dim, 12));
  }

  renderIndex(t, context) {
    const history = context.mode === "history";
    const entries = history ? context.commits : context.files;
    let body = v_flex().flex_1().min_h(0).min_w(0);
    if (context.mode !== "commit") body = body.child(h_flex().h(34).flex_none().items_center().px(10).gap(4)
      .when(!context.bare, (row) => row.child(button(t, "review-worktree", "Working tree",
        (cx) => this.source("worktree", null, cx), { active: !history })))
      .child(button(t, "review-history", "Recent commits", (cx) => this.source("history", null, cx), { active: history })));
    if (context.error || context.loading || !entries.length) {
      const empty = history ? "No commits yet" : context.commit ? "This commit has no file changes." : "Working tree clean";
      return body.child(note(t, context.error || (context.loading ? "Reading repository…" : empty)));
    }
    const query = this.filter.value().normalize("NFC").toLowerCase().trim();
    const visible = !query ? entries : entries.filter((item) =>
      (history ? item.sha + " " + item.subject : item.path).normalize("NFC").toLowerCase().includes(query));
    const start = context.offset ?? 0;
    return body.child(h_flex().h(32).flex_none().mx(12).my(5).px(8).items_center().gap(6)
        .rounded(5).border_1().border_color(t.border)
        .child(icon("search", t.muted, 13)).child(Input.new(this.filter).flex_1().h_full().text_size(12)
          .accessibility_label(history ? "Filter recent commits" : "Filter changed files")))
      .when(context.limited, (el) => el.child(note(t, `Showing the first ${entries.length} changed files`)))
      .when(!visible.length, (el) => el.child(note(t, history ? "No matching commits" : "No matching files")))
      .child(v_flex().id(`review-files-${start}`).flex_1().min_h(0).w_full().overflow_y_scrollbar()
        .children(visible.slice(start, start + PAGE_SIZE).map((item, i) => history ?
          rowButton(t, `review-commit-${item.sha}`, item.subject).h(34).flex_none().w_full().px(14).gap(10).items_center()
            .on_click((_event, cx) => this.source("commit", item, cx))
            .child(div().flex_none().font_family(settings().font_family ?? "monospace").text_size(11).text_color(t.muted).child(item.sha.slice(0, 9)))
            .child(div().flex_1().min_w(0).truncate().child(item.subject)).child(icon("chevron-right", t.dim, 12))
          : this.renderFile(t, item, start + i))))
      .when(visible.length > PAGE_SIZE, (el) => el.child(pager(t, visible.length, context)));
  }

  renderDiff(t, selection, onQuote) {
    const { file, scope, patch, hunkIndex } = selection;
    let body = v_flex().flex_1().min_h(0).min_w(0).child(h_flex().h(34).flex_none().items_center().px(12).gap(4)
      .children(file.scopes.map((name) =>
        button(t, `review-scope-${name}`, name, (cx) => this.select(file, name, cx), { active: name === scope })))
      .child(div().flex_1())
      .child(button(t, "review-whitespace", this.ignoreWhitespace ? "Show whitespace" : "Ignore whitespace", (cx) => {
        if (this.context?.selected !== selection) return;
        this.ignoreWhitespace = !this.ignoreWhitespace;
        this.select(file, scope, cx);
      }, { active: this.ignoreWhitespace }))
      .when(Boolean(patch?.hunks.length), (el) => el
        .child(div().text_size(11).text_color(t.ansi2).child(`+${patch.added}`))
        .child(div().text_size(11).text_color(t.ansi1).child(`−${patch.removed}`))));
    if (selection.loading || selection.error || !patch?.hunks.length) {
      return body.child(note(t, selection.error || (selection.loading ? "Reading diff…" :
        patch?.metadata || (patch?.limited ? "Diff exceeds the preview limit." :
          this.ignoreWhitespace ? "No text changes with whitespace ignored." : "No text changes in this version."))));
    }
    const hunk = patch.hunks[hunkIndex];
    const selectedRange = selection.range ? [...selection.range].sort((a, b) => a - b) : null;
    const count = selectedRange ? selectedRange[1] - selectedRange[0] + 1 : 0;
    const quoteLabel = count ? `Add ${count} ${count === 1 ? "line" : "lines"} to chat` : "Add hunk to chat";
    const move = (delta, cx) => {
      selection.hunkIndex += delta;
      selection.offset = 0;
      selection.range = null;
      cx.notify();
    };
    const hunkId = `review-lines-${file.path}-${scope}-${hunkIndex}`;
    body = body.child(h_flex().h(34).flex_none().items_center().px(12).gap(3).border_y(1).border_color(t.border)
      .child(div().text_size(11).text_color(t.muted).child(`Hunk ${hunkIndex + 1} of ${patch.hunks.length}`))
      .when(hunkIndex > 0, (row) => row.child(button(t, "review-prev", "Previous", (cx) => move(-1, cx))))
      .when(hunkIndex + 1 < patch.hunks.length, (row) => row.child(button(t, "review-next", "Next", (cx) => move(1, cx))))
      .child(div().flex_1())
      .child(button(t, "review-quote", quoteLabel, (cx) =>
        onQuote(quoteHunk(filename(file.path), this.ignoreWhitespace ? scope + " · whitespace ignored" : scope, hunk, selectedRange), cx))));
    if (patch.limited) body = body.child(div().px(12).py(3).text_size(11).text_color(t.muted).child("Partial diff · preview limit reached"));
    body = body.child(div().px(12).py(5).truncate().text_size(11).bg(t.surface).text_color(t.muted).tooltip(hunk.header).child(hunk.header));
    const rows = hunk.rows;
    const font = settings().font_family ?? "monospace";
    const width = Math.max(260, 96 + hunk.columns * 9);
    const start = selection.offset ?? 0;
    return body.child(v_flex().id(`${hunkId}-${start}`).flex_1().min_h(0).min_w(0).w_full().overflow_scrollbar()
          .font_family(font).text_size(12).children(rows.slice(start, start + PAGE_SIZE).map((row, offset) => {
              const index = start + offset;
              const changed = row.kind === "+" || row.kind === "-";
              const color = row.kind === "+" ? t.ansi2 : t.ansi1;
              const inRange = Boolean(selectedRange && index >= selectedRange[0] && index <= selectedRange[1]);
              const select = (extend, cx) => {
                if (selection.range && extend) selection.range[1] = index;
                else if (selectedRange && selectedRange[0] === index && selectedRange[1] === index) selection.range = null;
                else selection.range = [index, index];
                cx.notify();
              };
              const number = row.next || row.old;
              const type = row.kind === "+" ? "Added" : row.kind === "-" ? "Removed" : "Context";
              const label = number ? `${type} line ${number}, ${row.line}` : row.line;
              const cell = rowButton(t, `${hunkId}-${index}`, label).selected(inRange)
                .tooltip("Select a line · Shift-click or Shift-Enter to extend")
                .on_click((event, cx) => select(event.modifiers?.shift, cx))
                .on_key_down((event, cx) => {
                  if (event.keystroke === "shift-enter") {
                    if (!event.is_held) select(true, cx);
                    cx.stop_propagation();
                  }
                });
              return cell.w_full().min_w(width).h(22).flex_none().px(6).items_center().gap(6)
                .when(changed, (el) => el.bg(color + "18"))
                .when(inRange, (el) => el.bg(t.selected))
                .child(div().w(32).text_right().text_color(t.dim).child(row.old))
                .child(div().w(32).text_right().text_color(t.dim).child(row.next))
                .child(div().flex_1().truncate().text_color(changed ? color : t.foreground).child(row.line.replace(/\t/g, "    ")));
            })))
      .when(rows.length > PAGE_SIZE, (el) => el.child(pager(t, rows.length, selection)));
  }

  render(t, appendToDraft) {
    const context = this.context;
    if (!context) return div();
    const selected = context.selected;
    const onQuote = (text, cx) => {
      if (this.context === context && context.selected === selected && context.available()) appendToDraft(text, cx);
    };
    const title = selected ? filename(selected.file.path) : context.commit ? context.commit.subject : "Quote a Git diff";
    const back = (cx) => {
      if (!selected) return context.mode === "commit" ? this.source("history", null, cx) : this.close(cx);
      context.selected = null;
      cx.notify();
    };
    return v_flex().id("workspace-review").flex_1().min_w(0).min_h(0).overflow_hidden()
      .bg(t.background).text_size(13).text_color(t.foreground)
      .child(h_flex().h(42).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .child(button(t, "review-back", selected ? "‹ Files" : context.commit ? "‹ Commits" : "‹ Chat", back))
        .child(div().h(15).w(1).bg(t.border))
        .child(div().min_w(0).truncate().font_semibold().tooltip(title).child(title))
        .when(!selected && !context.loading && !context.error, (el) => el.child(div().px(5).text_size(11).text_color(t.muted)
          .child(String(context.mode === "history" ? context.commits.length : context.files.length) + (context.limited ? "+" : ""))))
        .child(div().flex_1())
        .when(Boolean(selected), (row) => row.child(button(t, "review-path", "Add path to chat", (cx) => {
          const ref = selected.file.commit ? selected.file.commit.sha.slice(0, 9) + ":" + filename(selected.file.path)
            : filename(context.root.replace(/[\\/]$/u, "") + "/" + selected.file.path);
          onQuote(ref, cx);
        })))
        .child(button(t, "review-refresh", "Refresh changes", (cx) => this.refresh(cx), { icon: "refresh" })))
      .child(selected ? this.renderDiff(t, selected, onQuote) : this.renderIndex(t, context));
  }
}
