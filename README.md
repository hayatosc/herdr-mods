# Herdr Mods

[![Verify](https://github.com/hayatosc/herdr-mods/actions/workflows/verify.yml/badge.svg)](https://github.com/hayatosc/herdr-mods/actions/workflows/verify.yml)

Four panels for [Herdr](https://herdr.dev). Follow an agent's conversation, inspect the files it changed, and send line comments back to the agent without leaving Herdr.

| Mod | What it does | Where to open it |
| --- | --- | --- |
| [Agent Chat](src/mods/agent-chat/RECIPE.md) | Read transcripts, reply, attach files and switch back to the terminal. | **Agent Chat: Switch to Chat layout** |
| [Files Plus](src/mods/files-plus/RECIPE.md) | Browse files with Material icons and preview code, images, archives and documents. | Replace `files` with `files-plus` in a copy of your layout. |
| [Changes Plus](src/mods/changes-plus/RECIPE.md) | Inspect uncommitted changes, open diffs in Review and commit. | Replace `changes` with `changes-plus` in a copy of your layout. |
| [Review](src/mods/review/RECIPE.md) | Compare changes, branches or commits and send review comments to an agent. | **Review: Open in a new tab** |

![Review showing a repository tree and a side-by-side diff](src/mods/review/preview.png)

To send messages from Agent Chat or Review, install Python 3.9+ and make `hc connect` available on the machine running Herdr. For structured history, the machine running the agent also needs Python 3.9+.

## Install with an agent

Paste this into a coding agent on the machine where you use Herdr. Replace the first sentence with the name of a single mod if preferred.

```text
Install the Agent Chat layout and all four mods from https://github.com/hayatosc/herdr-mods.
Read the installed Herdr app's AGENTS.md and the repository README first.
Confirm the app home with mise run status. Build from the repository root;
do not copy raw sources. Preserve existing layouts and keybindings.
Report what was installed and how to open it.
```

## Install from a terminal

Start Herdr once to generate its configuration. Use a Bash shell on Linux, macOS or WSL with Git, rsync, [mise](https://mise.jdx.dev/) and [ni](https://github.com/antfu-collective/ni) available. The first build downloads Material Icon Theme. Review the repository before trusting it: mods can run commands and read files with your permissions.

```sh
git clone https://github.com/hayatosc/herdr-mods.git
cd herdr-mods
mise trust
mise install
mise exec -- ni --frozen-lockfile
mise run status
```

Check the **app home** before continuing. The default is `~/.config/herdr-app` (or `$XDG_CONFIG_HOME/herdr-app`). WSL with Windows interop selects the Windows user's profile automatically. See [local configuration](docs/development.md#local-configuration) for overrides.

### Agent Chat and all companion panels

```sh
mise run install-layout agent-chat
mise run deploy review
mise run status
```

The layout installs Agent Chat, Files Plus and Changes Plus. Review is separate because Changes Plus opens it on demand. All four should now say `installed`. Open **Agent Chat: Switch to Chat layout** in the command palette, then select a terminal running a supported agent. Shells keep their terminal view. [Optional keybindings](src/mods/agent-chat/keys.json) must be merged manually, not copied over your own file.

### Individual mods

After setup, run just the command you need:

```sh
mise run deploy files-plus
mise run deploy review
mise run deploy changes-plus  # also deploy review for opening diffs
mise run deploy agent-chat    # panel only, without the layout
```

Installing a panel does not edit your active layout. Use the table above or the [example layout](src/mods/agent-chat/layouts/agent-chat.json). For a manual installation, run `mise run build <name>` and copy the **entire** `dist/mods/<name>` directory into `<app home>/mods/` only if the destination is free. Manual copies are not managed by the deploy tasks.

## Update or remove

From the same checkout, run `git pull --ff-only`, `mise install` and `mise exec -- ni --frozen-lockfile`, then repeat your preferred installation commands. If the layout differs, compare the two reported files and merge changes yourself. The installer does not overwrite a custom layout.

To remove the managed mods, switch to a different layout, remove references to them and run `mise run undeploy` **before deleting the checkout**. This removes all mods managed by this checkout, not layouts, manual copies or keybindings. Remove `layouts/agent-chat.json` from the app home only if you no longer need it.

## Troubleshooting

- **Nothing appears:** check `mise run status` and the layout's `mod` names. In link mode the checkout and `dist/` must stay in place.
- **Install conflict:** inspect the destination first. A shipped mod, manual copy or another checkout may already own it.
- **Sending from Agent Chat or Review** requires Python 3.9+ and `hc connect` on the machine running Herdr. The helper verifies the destination while Herdr waits for terminal input to settle. You can also use the terminal directly or copy review comments with `y`.
- **Only terminal text appears:** structured history needs Python 3.9+ on the machine running the agent. Compressed Codex logs need Python 3.14+ or `zstd`. Install `rg` there for file completion outside Git.
- **Missing previews:** richer previews use Python 3; `bat` adds syntax highlighting. See [preview requirements](src/mods/files-plus/RECIPE.md#previews).

## Development

See [development tasks and verification](docs/development.md), [Agent Chat architecture](src/mods/agent-chat/ARCHITECTURE.md) and the [project conventions](AGENTS.md).
