---
name: create-herdr-mod
description: Scaffold, implement, check, and document a Herdr app mod in this repository. Use when creating a new mod, adding a terminal link handler, or updating an existing mod.
---

# Create or Update a Herdr Mod

## 1. Load Live App Documentation

Run `mise run status` to get the active `app home` path (`~/.config/herdr-app` on Linux/macOS, `/mnt/c/Users/<user>/.config/herdr-app` under WSL).

Before writing mod code:
- Read `<app home>/AGENTS.md` (mod lifecycle, `herdr` module, UI builders, overlays, link handlers).
- Check `<app home>/herdr.d.ts` and `<app home>/gpui-kit.d.ts` for exact signatures.
- List `<app home>/mods/` to ensure `<name>` does not collide with a shipped mod, and read relevant shipped mods (e.g. `agents`, `spaces`, `tabs`, `worktree`) for idioms.
- Read [references/pitfalls.md](references/pitfalls.md) before writing code, and again when `check` fails or the UI misbehaves.
- When the installed files leave a question open (app command arguments, agent labels, an idiom no installed mod shows, why the runtime refuses something), find the source in [references/sources.md](references/sources.md). Run `mise run docs` first if `~/.cache/herdr-mods/docs/` is missing. Confirm any API found there in the installed `.d.ts` files before using it.

## 2. Scaffold

```sh
mise run new <name>
```

- `<name>` must use lowercase letters, digits, and `-` only, and must not match a shipped mod name.
- This creates `src/mods/<name>/mods/<name>/` (`main.js`, `mod.json`) and `src/mods/<name>/RECIPE.md`, then runs `mise run deploy`.
- For a link-handler-only mod without a panel, remove `main.js`, add `link.js` exporting `handleLink(click)`, and declare `"place": "none"` and `"link_handlers": [...]` in `mod.json`.

## 3. Implement Safely

Follow these invariants from `<app home>/AGENTS.md`:
- **No DOM / Node / timers**: use `gpui-kit` / `gpui-base` builders, `cx.timer`, and `cx.spawn`.
- **Fresh `cx` only**: never save `cx` on `this` or module scope; always use the `cx` argument given to `init`, `render`, `on_click`, `cx.spawn`, or `cx.timer`.
- **Check guard**: `init()` runs during `herdr-app check`. Put `if (checking()) return;` before starting background work, `exec`, `hc`, or file writes.
- **Module scope**: module-level code runs once per source version and is shared across copies. Keep instance state on `this` in `init()`.
- **Theme & motion**: use `theme()` colors and native `.frames()` / `.spin()` / `.loop()` instead of `cx.notify()` polling loops.

## 4. Verify

Run the check task (which deploys and executes `herdr-app check` / `herdr-app.exe check`):

```sh
mise run check <name>
```

- Fix any load, render, or manifest errors before finishing.
- For UI mods, start `mise run dev` during active editing (required under WSL for hot reload), and inspect the live window or capture a screenshot with `herdr-app shot` / `herdr-app.exe shot`.
- If preparing the mod for sharing on herdr.dev, fill in `src/mods/<name>/RECIPE.md` and save `src/mods/<name>/preview.png`.
