# Review

A code-review pane for the agent's work, after
[herdr-reviewr](https://github.com/persiyanov/herdr-reviewr). It opens as its
own tab, beside the agent, or as a dialog. It shows the worktree's changes,
every file in the repo, or the branch's pull request. You can comment on lines
or ranges and send every comment to the agent in one message.

![Review](preview.png)

## Install and use

```sh
mise run deploy review
mise run check review
```

The mod has no place of its own (`"place": "none"`). Open it from the command
palette:

- **Review: Open in a new tab** — `tab.new {name: "Review", mod: "review"}`.
- **Review: Open beside this pane** — `pane.split {direction: "right", mod: "review"}`.
- **Review: Open as a dialog** — `mod.open {name: "review"}`.

## What you see

- **Header (42 px, `chrome`).** It holds:
  - The Changes · All files · PR tabs.
  - The repo's folder name and branch. Click to switch worktree; a `pinned`
    tag shows when you picked one.
  - The total `+`/`−` counts.
  - Unified · Split (Changes only).
  - Wrap, Rendered (markdown files only), Full file (Changes only) and Files
    (show/hide the file list).
  - Refresh and `?`.
- **Scope bar (36 px, Changes only).** Uncommitted · Branch · Last turn ·
  Commits, then what the scope compares against: `vs HEAD`, `vs main`,
  `vs a1b2c3d..e4f5a6b`, or `vs turn 14:02:11`. For Branch and Commits, a `▾`
  opens the picker. A note explains an empty scope.
- **File list (left by default, 280 px).** A tree: directories with chevrons,
  and single-child chains joined (`src/lib`). Files and folders carry
  Material Icon Theme icons, as in Files Plus; the open file's header and
  search results do too. Each file shows its status
  letter (`A` green, `D`/`U` red, `M` in `blocked`), an accent comment-count
  badge and its `+`/`−` counts. Collapsed directories show their sums.
  - On Changes, directories start open.
  - On All files, the list shows every tracked and untracked, non-ignored
    file (up to 50,000). Directories start closed, except those leading to
    the open file. Unchanged files are dimmed.
  - The list can sit left, right, top or bottom. It goes on top when the pane
    is narrower than 640 px.
- **Diff (the rest).** The font is the terminal's, one point smaller, with
  rows 1.65× the font size. A per-line highlighter colours keywords, strings,
  comments, numbers, types and calls with the theme's ANSI colours.
  - Unified view: old and new line numbers, the `+`/`−` marker, and a green or
    red tint.
  - Split view: removals on the left and additions on the right, paired line
    by line. It falls back to unified when the pane is under two 60-column
    halves.
  - All files: one gutter and the file's text.
  - Long lines scroll sideways under a scrollbar, or wrap with `w`. In
    split view both halves widen to the longest line and scroll together;
    a click picks its side from the scrolled position.
  - A markdown file can show rendered (`m`).
  - The cursor line has a 3 px bar; the selection uses `selection`; commented
    lines get an accent bar. Each comment is a card after its last line.
  - A comment whose code changed since it was written has a `blocked` border.
    One whose line is gone is counted in the file's header ("1 comment not in
    this view"); click the count to list them.
- **File header (28 px).** The path, the not-in-view count and Edit (open in
  your editor).
- **Find and go-to bars.** These are 36 px input bars under the file header.
- **Comment box (when writing).** The location, a 3–10 row textarea, and
  Delete (when editing) · Cancel · Save.
- **PR tab.** It shows:
  - Title, state (open/draft/merged/closed), author, `head → base` (and fork).
  - Conflicts or a blocked merge, and the review decision.
  - Whether your local branch is ahead of or behind the PR head.
  - Checks with a summary ("1 failing · 12 passed") and a dot each.
  - The description as markdown.
  - Every review, comment and review thread, newest first. A thread shows its
    `path:line` link (it opens the file), resolved/outdated tags, the last
    four lines of its diff hunk, and its replies.
- **Pickers.** A centred dialog with a filter and a list (↑/↓, Enter, Esc) is
  used for the base branch, commits, worktree, the agent to send to, and
  search.
- **Footer (44 px).** The comment count (click to list every comment), a hint
  for what you're doing or the last result, Copy, To… (when there are several
  agents), and Send to `<agent>`.

## How it behaves

- **Where it looks.** The tool looks at, in order:
  1. The repo of the first agent's folder in its own tab.
  2. The first terminal's folder in its space.
  3. The space folder.

  `props.folder` (and `props.machine`) pins a folder. It follows the terminal
  into another repo, unless you picked a worktree with `W`; "Follow the agent"
  undoes that.
- **Scopes.** Uncommitted, Branch and Last turn diff against a snapshot of the
  worktree. The snapshot is a tree object staged into a private copy of the
  index, so new untracked files are included and ignored files are not.
  - Uncommitted compares against `HEAD`.
  - Branch compares against the merge base with the picked base. The base
    comes from `props.base`, else the one picked with `B` (kept per worktree),
    else `origin/HEAD`, `origin/main`, `origin/master`, `main` or `master`.
    `B` also takes any ref you type (`HEAD~3`).
  - Last turn compares against the worktree as it was when the agents in this
    worktree last went from resting (`idle`/`done`) to `working`. `blocked`
    holds a turn open. Fast agents edit before `working` is seen, so the
    baseline is the last snapshot taken while every agent rested. Such a
    snapshot is taken when they come to rest and on each refresh while they
    rest. Send takes one right before the message goes, so a turn it starts is
    exact.
  - Commits shows one commit, or a range. Click a commit in `G`; shift-click
    a second one to make a range. The diff runs from the older commit's
    parent to the newer one. The latest commit is the default.
- **Refresh.**
  - Local repos refresh about 250 ms after a file changes. Git's own `.git/`
    writes are ignored.
  - Otherwise the poll runs every 10 s, every 2 s while an agent works, and
    right away when a turn starts or ends. Once the folder watch has
    delivered an event, the idle poll stretches to 30 s. A watch can start
    and never fire, for WSL paths seen from Windows.
  - Refreshes pause while the window isn't visible (minimized or hidden), not
    merely unfocused. A refresh with the same trees does nothing.
  - The PR loads when its tab opens, and again on `r`.
- **Search (`/`).** File names match at once by fuzzy score; basename
  substrings come first. After a 300 ms pause, `git grep -i -F --untracked`
  adds code hits, 20 per file. Enter opens a hit at its line: in Changes when
  the file changed, else in All files.
- **Find (`Ctrl+F`).** Finds a case-insensitive substring in the open file's
  lines. Matches are tinted, and Enter / Shift+Enter step through them.
- **Go to line (`:`).** Goes to a new-side line number; `0` is the first line
  and `$` the last.
- **Selecting.** Click a line, or drag over lines. Shift-click, shift+j/k, or
  `v` then j/k extends. In split view the column picks the side: comments on
  the left are on the old (removed) side.
- **Comments.** `c` (or Enter) opens the box for the selection. Ctrl+Enter
  saves and Esc cancels. Click a card or press `e` on its lines to edit, and
  `d` to delete. Comments are kept per repo (and machine) in shared state.
- **Editor (`e` off a comment, or Edit).** Runs `terminal.open` beside the
  pane with the settings' template (`{file}`, `{line}`, quotes respected, no
  shell). With no template, it runs `$VISUAL`, else `$EDITOR`, else `vi`
  with `+LINE FILE` through `sh`.
- **Its own pane.** A mod pane is not told its pane id. It takes the only
  pane whose `mod` is `review`, or, with several, `focused().pane` once it
  has the keyboard. Its tab and space come from that pane, not from what
  showed when it started (a reload restarts it under any tab); a dialog uses
  where it was opened. Until a pane knows its id it has no tab of its own.
- **Files panel.** It publishes its repository under the shared key
  `pane.folders` (`{ [pane]: { cwd, on } }`, dropped on close). Files Plus
  and Changes Plus show that folder while the pane is focused.
- **Opening a file from elsewhere.** `props.file` opens a file once the
  repository loads. The shared request `review.open`
  (`{ id, pane, root, on, path }`) does the same in the pane it names when
  that pane shows `root`; the pane clears it. Changes Plus sends both.
- **Settings (`,`).** A review prefix (text above every send and copy) and
  the editor template, kept in shared state.
- **Sending.** The message is built like this:
  - The prefix, then `Worktree: <root>`.
  - For each comment, by file and line: `path:start-end` (with ` (removed)`
    for the old side), the quoted lines with their markers, then the comment.

  Send picks its target in order:
  1. The only agent in its tab.
  2. The agents in its space whose folder is in the repo.
  3. Any agent in its space.

  With several, it asks once and remembers the choice per repo in shared
  state. `S` or To… picks any agent. It
  uses `hc send`, which pastes and presses Enter. A blocked agent is refused.
  Sent comments are removed; on failure they stay. Copy (`y`) puts the same
  text on the clipboard.
- **Keys.** These work while the pane has the keyboard; `?` lists them all.
  - Moving: `j`/`k`/arrows, shift extends, PageUp/PageDown, Ctrl+U/D half
    pages, `]`/`[` hunks, `f`/`F` files.
  - Panes and tabs: Tab switches between the file list and the diff (in the
    list, ←/→ fold, Enter opens). `1`/`2`/`3` switch tabs.
  - Scopes and pickers: `u`/`b`/`t`/`g` pick the scope; `B`, `G` and `W`
    open the base, commit and worktree pickers.
  - View: `w` wrap, `m` rendered, `|` split, `x` full file, `z`/`p`/`<`/`>`
    hide, move and resize the file list.
  - Search: `/` search, Ctrl+F find, `:` go to line.
  - Comments: `c` comment, `e` edit, `d` delete, `n`/`N` next/previous
    comment, `l` list.
  - Sending: `s` send, `S` send to…, `y` copy.
  - Other: `o` opens the PR, `r` refresh, `,` settings, Esc clears or closes.

  The same names work as `review.<command>` in `keys.json` (see `KEYS` in
  `main.js`).

## Built from

- `main.js`: the view.
  - Its own pane (see "Its own pane") gives its tab and space; a dialog uses
    `focused()` at `init`. `panes()`, `spaces()` and `agents()` find the repo
    and the agents.
  - Also: `watchFolder`, `cx.timer.every(1000)`, `cx.timer.after` (search
    debounce), and `shared`/`setShared` (`review.state`).
  - Also: `hc(["send", …])`, `run("terminal.open", …)`, `cx.open_url`,
    `cx.write_to_clipboard`, and `nextCommand()` for `focus` and
    `review.<command>`.
  - The diff is one `v_virtual_list` with per-item heights and
    `on_item_click`. A `mouse_down` on the area records the press, and
    `mouse_move` with the left button held drags a selection. Markdown uses
    `TextView.markdown`.
- `git.js`: `git` and `gh` through `exec` (with `on` for remote spaces).
  - Reads use `--no-optional-locks`, `core.fsmonitor=false` and
    `diff.autoRefreshIndex=false`.
  - The snapshot runs `sh -c` with `GIT_INDEX_FILE` on a temp copy of the
    index.
  - The PR comes from `gh pr view --json …` plus one `gh api graphql` query
    for review threads.
- `diff.js`: rows, split pairing, wrapping, comment anchors, the message, and
  status folding.
- `tree.ts`: the file tree and fuzzy scores.
- `highlight.js`: the line highlighter.
- `parse.js`: git/gh output parsers, commit ranges and editor templates.
- `icons.js`, `material-icons.js` and `material/`: the same Material Icon
  Theme subset as Files Plus (MIT, `material/LICENSE`). `material/` is not in
  the repository: `scripts/material-icons.py` writes it into both mods at
  deploy time (see the Files Plus recipe).
- The pure modules are covered by `tests/*.test.mjs`.

## Watch out

- `localStorage` is per props, and a dialog's props change every time it
  opens, so everything lives in shared state instead.
- `h_flex` centers its children: a column inside it needs `h_full()`, or the
  virtual list lays out at zero height.
- `Repo.open` makes a new object each load; compare roots, not objects.
- Comment card heights and wrap widths are estimated from a 0.6 em glyph
  width. Very long words can clip.
- The highlighter keeps no state between lines, so the middle of a block
  comment or a multi-line string reads as code.
- The snapshot needs `sh` on the repo's machine (not native Windows). It
  hashes changed files into `.git/objects`, as `git add` does.
- Last turn records only while a Review copy is alive. When no folder watch
  fires, edits you make up to one poll (10 s) before a turn you start in the
  agent itself land in that turn.
- Diffs and files stop at 6,000 rows, lines at 4,000 characters, and file
  reads at 1 MiB.
- There's no rename detection, no posting comments back to GitHub, and no AI
  review.

## Done when

- `mise run check review` passes and `mise run test` passes.
- Opening it in a repo with an edited, a new untracked and an ignored file
  lists the first two and not the third, in a tree.
- Selecting lines (click, drag or keys), writing a comment and saving shows a
  card under the last line, an accent bar on the lines and a badge on the
  file.
- Send pastes the formatted review into the agent and clears the comments.
  Copy puts the same text on the clipboard.
- Split shows removals left and additions right. A comment on the left column
  reads ` (removed)`.
- All files lists the repo and shows a file's text. `/` finds a file by name
  and code by content. Ctrl+F steps through matches.
- Commits shows the latest commit. `G` with shift-click shows a range, and `B`
  changes the Branch base.
- In a GitHub repo with a PR, the PR tab shows its checks, description and
  review threads. Without a remote it says so.
