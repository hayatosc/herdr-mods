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

Run `ni --frozen-lockfile` after cloning or updating the lockfile. Build tools are pinned in `pnpm-lock.yaml`. Run `mise run typecheck` to refresh `.herdr-types/` from the installed app. Herdr's own declarations are consumed, not checked internally (`skipLibCheck`).

`mise run deploy` (and `mise run test`) writes the Material icons that Files Plus and Review show. The first run downloads the pinned `material-icon-theme` npm package (about 370 KB) into `~/.cache/herdr-mods/`, so it needs network access once.

Agent Chat runs inside Herdr. Its structured transcript history executes a
standard-library Python helper on the machine that owns the terminal, so that
machine needs Python 3.9 or newer. Without it, the chat falls back to the
terminal screen and keeps working, but structured history is unavailable. Compressed Codex history also
needs Python 3.14 or newer, or the `zstd` executable.

## Layout

Each mod keeps its sources alongside its recipe and tests. Share the built `dist/mods/<name>/` folder, not the source files:

```
src/mods/my-panel/
  mods/my-panel/   main.ts or main.js, mod.json, assets
  layouts/           optional companion layout (my-panel.json)
  tests/             the mod's tests (mise run test)
  RECIPE.md          brief to rebuild it from scratch
  preview.png        screenshot (herdr-app shot)
  keys.json          optional keys it expects; merge into your own by hand
```

`mise run build` uses tsdown to bundle each mod separately, including shared helpers from `src/shared/`. Existing JS modules can migrate to TS incrementally. Import standalone `.py` helpers as default exports. Ruff and ty check the Python files directly, and tsdown embeds their source as text in `main.js` without shipping separate `.py` files. `mise run deploy` builds and installs each `dist/mods/<name>/` into `<app home>/mods/<name>`.

### Local configuration

Run `mise run status` to see the automatically selected destination:

- By default, tasks use `$XDG_CONFIG_HOME/herdr-app` or `~/.config/herdr-app`, symlink the built folders and run `herdr-app`.
- On WSL with Windows interop (`cmd.exe` and `wslpath`), tasks use the Windows profile's `.config/herdr-app`, copy with `rsync` for file watching and run `herdr-app.exe` with Windows paths.

Override the destination with `HERDR_APP_HOME` or the install method with `HERDR_MODS_MODE=link` or `copy`. Neither override changes which CLI runs.

Only individual mod folders are managed: Herdr writes its shipped mods into the same `mods/` folder on every start.

## Verification

Run `mise run format` to apply Oxfmt and Ruff, then `mise run verify` before pushing. Verification checks formatting, lint, unused code and dependencies (Knip), module boundaries, manifests, installed API declarations, bundle sizes and tests. It rebuilds `dist/` but does not install mods. After a Herdr update also run `mise run check` to deploy and exercise the actual runtime.

GitHub Actions runs `mise run ci` on Linux and macOS without Herdr. Its TypeScript checks cover the build tools and portable modules, not host-dependent entry points. Keep new logic in typed modules and test boundary cases directly. Review size increases in `scripts/bundle.test.mjs` before changing a budget. Dependabot checks JS, Python and Actions dependencies weekly.

## Tasks

| Task | What it does |
|---|---|
| `mise run new <name>` | scaffold a mod from `templates/` and deploy it |
| `mise run deploy [name]` | install repository mods or just the named mod; a full deploy also removes stale installations |
| `mise run install-layout <name>` | install a layout and the repository mods it places, preserving existing custom layouts |
| `mise run build [name]` | bundle JS/TS and copy assets to `dist/mods/` |
| `mise run dev` | watch `src/` and `scripts/`, rebuild and deploy on save in either mode |
| `mise run typecheck` | check Python with ty and TypeScript with tsrs (including the Node build script) |
| `mise run test` | build and run bundle, Node and Python tests |
| `mise run undeploy` | remove every mod installed by this repo |
| `mise run status` | show target app home, mode, and each mod's state |
| `mise run check [name...]` | type-check, deploy, then run `herdr-app check` |
| `mise run sync` | `git pull --ff-only`, then deploy |
| `mise run lint` | type-check, then run Ruff, ShellCheck and type-aware Oxlint |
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
