# herdr-mods

Personal mods for the [Herdr app](https://herdr.dev), shared across machines.

## Use Agent Chat

Run this command from the repository root to install the chat mod and its companion layout.

```sh
mise run install-layout agent-chat
```

In Herdr's command palette, select **Agent Chat: Switch to Chat layout** when you're ready to use it. Run the same task after pulling updates. It updates the managed mods (the chat and the `files-plus` and `changes-plus` panels its layout uses; the Changes panel opens files in `review`, so also run `mise run deploy review`) and skips an identical layout. If your installed layout differs, it prints both paths for comparison and keeps your copy. See [the Agent Chat recipe](src/mods/agent-chat/RECIPE.md) for controls and supported agents, and [the architecture](src/mods/agent-chat/ARCHITECTURE.md) for module ownership.

## Use Files Plus

`files-plus` is Herdr's Files panel with Material Icon Theme icons, previews for images, PDFs, Office files, archives, databases, notebooks, media and fonts beside the tree, dimmed Git-ignored entries and path actions. The Agent Chat layout already uses it. For another layout, clone it and change a block's `"mod": "files"` to `"mod": "files-plus"`. See [the Files Plus recipe](src/mods/files-plus/RECIPE.md).

## Use Review

`review` shows a repository's diffs (uncommitted, branch, last agent turn or commits) in a tab, beside a pane or as a dialog, takes line comments and sends them to an agent. Open it from the command palette (**Review: …**). See [the Review recipe](src/mods/review/RECIPE.md).

## Use Changes Plus

`changes-plus` is Herdr's Changes panel without the diff: it lists the uncommitted files with a commit box, and a click opens the file in Review. The Agent Chat layout already uses it. See [the Changes Plus recipe](src/mods/changes-plus/RECIPE.md).

## Requirements

`mise run deploy` (and `mise run test`) writes the Material icons that Files Plus and Review show. The first run downloads the pinned `material-icon-theme` npm package (about 370 KB) into `~/.cache/herdr-mods/`, so it needs network access once.

Agent Chat runs inside Herdr. Its structured transcript history executes a
standard-library Python helper on the machine that owns the terminal, so that
machine needs Python 3.9 or newer. Without it, the chat falls back to the
terminal screen and keeps working, but structured history is unavailable. Compressed Codex history also
needs Python 3.14 or newer, or the `zstd` executable.

## Layout

Each mod is a folder laid out like the app home, the shape herdr.dev expects when sharing:

```
src/mods/my-panel/
  mods/my-panel/   main.js, mod.json, assets (what gets deployed)
  layouts/           optional companion layout (my-panel.json)
  tests/             the mod's tests (mise run test)
  RECIPE.md          brief to rebuild it from scratch
  preview.png        screenshot (herdr-app shot)
  keys.json          optional keys it expects; merge into your own by hand
```

`mise run deploy` installs each `src/mods/*/mods/<name>/` into `$HERDR_APP_HOME/mods/<name>`:
- On Linux/macOS, it creates symlinks into this repo.
- Under WSL, it copies files into the Windows user's `.config/herdr-app/mods/<name>` with a `.herdr-mods` marker so Windows file watching triggers hot reload.

Only individual mod folders are managed: Herdr writes its shipped mods into the same `mods/` folder on every start.

## Tasks

| Task | What it does |
|---|---|
| `mise run new <name>` | scaffold a mod from `templates/` and deploy it |
| `mise run deploy [name]` | install repository mods or just the named mod; a full deploy also removes stale installations |
| `mise run install-layout <name>` | install a layout and the repository mods it places, preserving existing custom layouts |
| `mise run dev` | watch this repo and run `deploy` on every save (for WSL copy mode) |
| `mise run undeploy` | remove every mod installed by this repo |
| `mise run status` | show target app home, mode, and each mod's state |
| `mise run check [name...]` | deploy, then run `herdr-app check` (or `herdr-app.exe check` under WSL) |
| `mise run sync` | `git pull --ff-only`, then deploy |
| `mise run lint` | shellcheck the task scripts |
| `mise run docs` | cache upstream Herdr docs and shipped mods, gpui-shell docs and devhints sheets in `~/.cache/herdr-mods/docs/` for agents |

## New machine

chezmoi clones this repo with ghq and runs `mise-tasks/deploy` on apply. By hand:

```sh
ghq get hayatosc/herdr-mods
mise -C ~/ghq/github.com/hayatosc/herdr-mods run deploy
```

## Notes

- Herdr writes `jsconfig.json` and `gpui-kit.d.ts` into each mod folder; they are ignored and never overwritten or deleted during `copy` mode.
- In `init()`, guard side effects with `if (checking()) return;` because `check` runs it for real.
