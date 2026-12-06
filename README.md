# herdr-mods

Personal mods for the [Herdr app](https://herdr.dev), shared across machines.

## Use Agent Chat

Run this command from the repository root to install the chat mod and its companion layout.

```sh
mise run install-layout agent-chat
```

In Herdr's command palette, select **Agent Chat: Switch to Chat layout** when you're ready to use it. Run the same task after pulling updates. It updates the managed mod and skips an identical layout. If your installed layout differs, it prints both paths for comparison and keeps your copy. See [the Agent Chat recipe](agent-chat/RECIPE.md) for controls and supported agents, and [the architecture](agent-chat/ARCHITECTURE.md) for module ownership.

## Requirements

Agent Chat runs inside Herdr. Its structured transcript history and custom
command discovery execute a standard-library Python helper on the machine that
owns the terminal, so that machine needs Python 3.9 or newer. Without it, the
chat falls back to the terminal screen and keeps working, but structured
history and discovered commands are unavailable. Compressed Codex history also
needs Python 3.14 or newer, or the `zstd` executable.

## Layout

Each mod is a folder laid out like the app home, the shape herdr.dev expects when sharing:

```
my-panel/
  mods/my-panel/   main.js, mod.json, assets (what gets deployed)
  RECIPE.md          brief to rebuild it from scratch
  preview.png        screenshot (herdr-app shot)
  keys.json          optional keys it expects; merge into your own by hand
```

`mise run deploy` installs each `*/mods/<name>/` into `$HERDR_APP_HOME/mods/<name>`:
- On Linux/macOS, it creates symlinks into this repo.
- Under WSL, it copies files into the Windows user's `.config/herdr-app/mods/<name>` with a `.herdr-mods` marker so Windows file watching triggers hot reload.

Only individual mod folders are managed: Herdr writes its shipped mods into the same `mods/` folder on every start.

## Tasks

| Task | What it does |
|---|---|
| `mise run new <name>` | scaffold a mod from `templates/` and deploy it |
| `mise run deploy [name]` | install repository mods or just the named mod; a full deploy also removes stale installations |
| `mise run install-layout <name>` | install one mod and its matching layout, preserving existing custom layouts |
| `mise run dev` | watch this repo and run `deploy` on every save (for WSL copy mode) |
| `mise run undeploy` | remove every mod installed by this repo |
| `mise run status` | show target app home, mode, and each mod's state |
| `mise run check [name...]` | deploy, then run `herdr-app check` (or `herdr-app.exe check` under WSL) |
| `mise run sync` | `git pull --ff-only`, then deploy |
| `mise run lint` | shellcheck the task scripts |

## New machine

chezmoi clones this repo with ghq and runs `mise-tasks/deploy` on apply. By hand:

```sh
ghq get hayatosc/herdr-mods
mise -C ~/ghq/github.com/hayatosc/herdr-mods run deploy
```

## Notes

- Herdr writes `jsconfig.json` and `gpui-kit.d.ts` into each mod folder; they are ignored and never overwritten or deleted during `copy` mode.
- In `init()`, guard side effects with `if (checking()) return;` because `check` runs it for real.
