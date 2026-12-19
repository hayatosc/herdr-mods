# Changes Plus

Herdr's Changes panel as a list of the focused repository's uncommitted
files with a commit box. Clicking a file opens it in the
[Review](../review/RECIPE.md) mod instead of a diff in the panel.

## Install and use

```sh
mise run deploy changes-plus
mise run deploy review
```

The mod has no place of its own (`"place": "none"`). The Agent Chat layout
uses it for its Changes panel. For another layout, change a block's
`"mod": "changes"` to `"mod": "changes-plus"`; `"props": { "bare": true }`
works as in Herdr's panel.

## What you see

A header with the file count and the added and removed lines, every
uncommitted file (status letter, folder, name, `+`/`−` counts, at most
1,000), and a commit message box with Commit.

## How it behaves

- **Folder.** The focused pane's repository. For a mod pane, the folder it
  publishes under the shared key `pane.folders` (`{ [pane]: { cwd, on } }`;
  a review pane publishes its repository), else the space's folder.
  For Review the panel waits for its repository before showing changes
  or enabling Commit.
- **Clicking a file.** A review pane in the active space that shows this
  repository (by `pane.folders`) gets the shared request `review.open`
  (`{ id, pane, root, on, path }`). A focused Review takes priority, followed
  by a Review in the current tab, then one in another tab of the space. With
  none, `tab.new` opens a Review tab with `props: { folder, machine, file }`.
  The review shows the file in Changes when its scope lists it, else in All
  files.
- **Commit.** Enter or Commit runs `git add -A` and `git commit -m`.
- **Refresh.** Git status is shared with Herdr's Files and Changes panels'
  cache (`herdr.repoStatus.v2`): a folder watch, else a 10 s poll while the
  window is active.

## Built from

Herdr's shipped `changes` mod (`mods/changes/main.js`), without its diff
view and with the folder lookup and the click handoff above.

## Watch out

- Herdr updates to the shipped `changes` mod are not merged in.
- When several Review panes share a tab, click inside one to give it
  keyboard focus and identify its repository.

## Done when

`mise run check changes-plus` passes, the panel lists the focused
repository's changes (also while a Review tab is focused), and a click shows
the file in the space's review pane or a new Review tab.
