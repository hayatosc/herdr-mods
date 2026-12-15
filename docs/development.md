# Development

Start with the [installation prerequisites](../README.md#install-from-a-terminal). Run tasks from the checkout root. For live edits use `mise run dev`. Run Herdr once before type-checking: its generated declarations are local to the installed version.

## Layout

Each mod keeps its sources alongside its recipe and tests. Share the built `dist/mods/<name>/` folder, not the source files:

```
src/mods/my-panel/
  mods/my-panel/   main.ts, mod.json, assets
  layouts/           optional companion layout (my-panel.json)
  tests/             the mod's tests (mise run test)
  RECIPE.md          brief to rebuild it from scratch
  preview.png        screenshot (herdr-app shot)
  keys.json          optional keys it expects; merge into your own by hand
```

`mise run build` uses tsdown to bundle each mod separately, including shared helpers from `src/shared/`. Mod sources and Node tests use strict TypeScript. The generated `material-icons.js` tables have a shared declaration in `src/shared/material-icons.d.ts`. Import standalone `.py` helpers as default exports. Ruff and ty check the Python files directly, and tsdown embeds their source as text in `main.js` without shipping separate `.py` files. `mise run deploy` builds and installs each `dist/mods/<name>/` into `<app home>/mods/<name>`.

### Local configuration

Run `mise run status` to see the automatically selected destination:

- By default, tasks use `$XDG_CONFIG_HOME/herdr-app` or `~/.config/herdr-app`, symlink the built folders and run `herdr-app`.
- On WSL with Windows interop (`cmd.exe` and `wslpath`), tasks use the Windows profile's `.config/herdr-app`, copy with `rsync` for file watching and run `herdr-app.exe` with Windows paths.

Override the destination with `HERDR_APP_HOME` or the install method with `HERDR_MODS_MODE=link` or `copy`. Neither override changes which CLI runs.

Only individual mod folders are managed: Herdr writes its shipped mods into the same `mods/` folder on every start.

## Verification

Run `mise run format` to apply Oxfmt and Ruff, then `mise run verify` before pushing. Verification checks formatting, lint, module boundaries, manifests, installed API declarations, bundle sizes and tests. It rebuilds `dist/` but does not install mods. After a Herdr update also run `mise run check` to deploy and exercise the actual runtime.

GitHub Actions runs `mise run ci` on Linux and macOS without Herdr. Its TypeScript checks cover the build tools and portable modules, not host-dependent entry points. Keep new logic in typed modules and test boundary cases directly. Review size increases in `scripts/bundle.test.ts` before changing a budget. Dependabot checks JS, Python and Actions dependencies weekly.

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
| `mise run check [name...]` | type-check, deploy all mods, then run `herdr-app check` on the requested mods |
| `mise run sync` | `git pull --ff-only`, then deploy |
| `mise run lint` | type-check, then run Ruff, ShellCheck and type-aware Oxlint |
| `mise run docs` | cache upstream Herdr docs and shipped mods, gpui-shell docs and devhints sheets in `~/.cache/herdr-mods/docs/` for agents |
