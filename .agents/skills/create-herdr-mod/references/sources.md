# Where Herdr Mod Knowledge Lives

Read in this order and stop once the question is answered. Sources lower in the list are broader, older, or written for a different runtime; the installed files outrank all of them.

| # | Source | Authority | Use it for |
| --- | --- | --- | --- |
| 1 | `<app home>/AGENTS.md` | Matches the running app | Everything Herdr-specific: model, layouts, commands, mods, `herdr` module |
| 2 | `<app home>/herdr.d.ts` | Matches the running app | Exact signatures of the `"herdr"` module |
| 3 | `<app home>/gpui-kit.d.ts` | Matches the running runtime | Exact element, style, `cx` and `gpui-base` component surface |
| 4 | `<app home>/mods/*/` | Matches the running app | Working idioms in shipped mods |
| 5 | `herdr-app --skill`, `hc --skill` | Matches the installed binaries | Driving the window (`do`, `shot`, `status`) and herdr-core (`hc run/read/send/wait`) |
| 6 | `mise run docs` cache: `herdr-app/` | Upstream `master`, may be ahead | `docs/commands.md`, `docs/labels.md`, `docs/security.md`, shipped mods not installed yet |
| 7 | `mise run docs` cache: `gpui-shell/` | gpui-kit.com, runtime-generic | Why the runtime behaves as it does: render, `cx`, performance, elements |
| 8 | `mise run docs` cache: `devhints/` | Community cheat sheets, dated | Quick orientation and minimal examples |

Under WSL, run `herdr-app.exe` instead of `herdr-app`. `<app home>` is the path printed by `mise run status`.

## Installed Guide: `<app home>/AGENTS.md`

It runs to about 1,500 lines. Find a section with `grep -n '^#' <app home>/AGENTS.md`, then read only that range.

| Heading | Covers |
| --- | --- |
| `What you can and can't do` | Limits of mods and layouts |
| `Changing things safely` | Save-to-reload, status errors, `shot` |
| `The model: spaces, tabs, terminals` | Spaces, tabs, panes, mod panes, settled tabs, machines |
| `Layouts: layouts/<name>.json` | Blocks, `options`, look cascade, pane frames, floating blocks, shared layouts |
| `Keys: keys.json` | Key binding syntax and sections |
| `Commands` | Every app command family; also see `herdr-app commands` |
| `The person: settings.json` | `zoom`, sounds, `worktrees.directory`, `wsl` |
| `Mods: mods/<name>/` | `mod.json` fields (`place`, `focusable`, `palette`), lifetime of copies, assets |
| `Terminal link handlers` | `link_handlers`, `handleLink(click)` |
| `Check before you finish` | `herdr-app check`, `checking()` |
| `A mod` | View lifecycle rules, `close(cx)`, native animation |
| `UI` | Builders, scrolling, lazy lists, drag and drop, inputs, `TextView`, `Editor` |
| `The herdr module` | Live data, overlays, windows, `exec`, files, `watchFolder`, shared state |
| `herdr-core (hc)` | `hc` from a mod |
| `Keep in mind` | Cross-copy `cx`, one mod per idea |

## Type Definitions

`gpui-kit.d.ts` is over 22,000 lines, mostly generated style methods. Search it rather than reading it:

```sh
D=<app home>/gpui-kit.d.ts
grep -n '^declare module' "$D"            # gpui-kit, gpui-base, gpui-shell, and built-ins such as fs/promises, path, crypto, websocket
grep -n 'export interface Context' "$D"   # cx methods: notify, spawn, timer, new, focus_handle, clipboard
grep -nE '^\s+overflow_[xy]_scroll' "$D"  # does a style method exist?
awk '/^declare module "gpui-base"/,/^}/' "$D" | grep -oE 'export (const|function) [A-Za-z_]+'   # gpui-base components
```

A style method that type-checks exists at run time, and an unknown method throws with a "did you mean" hint, so grep the exact name before using one.

## Upstream Cache (`mise run docs`)

`mise run docs` replaces `~/.cache/herdr-mods/docs/` (or `$XDG_CACHE_HOME/herdr-mods/docs/`) with fresh copies. Run it when the cache is missing or older than the app you are targeting. `herdr-app/COMMIT` records the upstream commit.

- `herdr-app/docs/commands.md`: generated list of app commands and arguments for `run(name, args)` and `herdr-app do`.
- `herdr-app/docs/labels.md`: `seen` and `pinned` agent state shared through terminal labels.
- `herdr-app/docs/security.md`: mod trust model and what stays on disk.
- `herdr-app/defaults/`: upstream `AGENTS.md`, `herdr.d.ts`, `keys.json`, `layouts/`, `mods/`, `frame/`. Diff it against the installed copies to spot features newer than the running app:
  `diff <(tr -d '\r' < <app home>/AGENTS.md) ~/.cache/herdr-mods/docs/herdr-app/defaults/AGENTS.md`
- `gpui-shell/*.md`: one file per gpui-kit.com `/shell` page. Most useful: `state.md` (render, scope phases, `cx` kinds, retained state), `performance.md` (snapshots, `cx.notify` cost, splitting views), `elements.md` (single-use elements, nesting limit, unknown methods), `styling.md`, `api.md`. These describe gpui-shell in general: Herdr's `theme()`, `exec`, `fetch` and file rules come from its own guide, not from `capabilities.md`.
- `devhints/herdr-*.md`: cheat sheets from devhints.io. Each records `last_verified_with` in its front matter; trust the installed guide when they differ.
