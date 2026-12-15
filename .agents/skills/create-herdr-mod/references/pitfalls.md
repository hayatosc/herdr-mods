# Herdr Mod Pitfalls

Mistakes that pass a quick read but fail at run time, or fail silently. Each entry names its evidence:
- **check**: reproduced with `herdr-app check` on Herdr app 0.1.21 (gpui-shell 0.7.1); the quoted text is the runtime's error.
- **guide**: the installed `AGENTS.md`.
- **gpui-shell**: gpui-kit.com `/shell` docs (`mise run docs`).
- **repo**: found while building the mods in this repository.

Re-verify an entry against the installed guide when the app version changes.

## Render and Elements

- **Elements are single-use.** Build every element inside `render`. Never reuse one twice in a tree or keep one on `this` across renders. Factor repetition into functions that return a fresh element. A reused element throws `element ... was already added to a parent`; one kept from an earlier render can throw the misleading `an element cannot be added to itself`. (check)
- **`render` must not have side effects.** `cx.notify()` in `render` throws `not allowed during the render phase`. Creating `InputState`, `TextareaState` or `EditorState` there throws `cannot run during render`: create them in `init()` or an event handler and keep them on `this`. To write shared state because of something seen while rendering, defer it with `cx.timer.after(0, ...)`. (check, repo)
- **Style methods that take a value require it.** `flex_shrink()` with no argument renders as `expected a number, got nil` and the pane keeps its last good frame. `herdr-app check` misses it when that branch is not drawn in the empty check state (a toolbar part shown only once a repository loads). (repo: `review`)
- **Unknown style methods throw.** For example, `items_centre` throws `unknown element method ... (did you mean items_center?)`. Grep `gpui-kit.d.ts` for the exact name instead of guessing from Tailwind or GPUI's Rust API. (check)
- **Descriptions nest at most 64 levels**, counting slots and component arguments. Deeply recursive trees (file trees, threads) must be flattened into rows. (gpui-shell)
- **Rendered callbacks are not subscriptions.** An `on_click` closure lives with the render that made it. Use `state.on("change" | "submit" | ...)` on retained input state for events that must outlive a render. (gpui-shell)

## `cx` and Lifecycle

- **Never keep a `cx`.** Each callback receives its own: `on_click((e, cx) => ...)`, `cx.spawn(async (cx) => ...)`, `cx.timer.every(ms, (cx) => ...)`. A kept one throws `cx is no longer valid`. The `cx` given to `init`, `cx.spawn` and `cx.timer` survives `await` inside that same callback. (guide, gpui-shell)
- **Module scope runs once per source version and is shared by every copy**, even after all copies close. A broken save has already run the new top level. Keep state, timers and host calls in `init()`. (guide)
- **Copies stay alive while hidden** (another tab, a collapsed column, behind zoom), and their timers keep running. Poll gently, and stop streams when `window()?.visible` is false. `window()` is null during `check`. (guide)
- **`init()` runs during `herdr-app check`.** Guard `exec`, `hc`, `writeTextFile` and helper processes with `if (checking()) return;`. (guide)
- **`close(cx)` has at most 250 ms**, shared across copies on quit. Start cleanup there and await it directly; on quit only `exec(...)` and `run("terminal.kill", ...)` reliably go out. (guide)
- **Split expensive preparation across `exec` calls.** On Windows Herdr 0.1.21 with WSL, sizing the entire 190 KiB session extractor synchronously left the first transcript read pending before the Python probe. Generating one chunk per call restored history on both cold and warm starts. (`agent-chat` `agents/python-helper.ts`, checked live)
- **Late async results can land after the context changed.** Tag each request with the conversation, repo or folder it was for, plus an epoch, and drop results that no longer match. `src/mods/agent-chat/mods/agent-chat/core/conversation.js` follows this pattern. (repo)

## Performance

- **A View is rebuilt whole.** Any `cx.notify()` re-describes everything it draws, and a theme change re-renders every View. Split a part that changes often into a child view with `cx.new(Class, props)`, push new props with `entity.set_props(...)`, and notify only the child. (gpui-shell; `cx.new` passes check)
- **A retained child keeps its last description when the parent redraws.** Notify it with `cx.notify(entity)` from a handler, task or timer, never from `render`: when a parent render changes what the child would show, defer the notify with `cx.timer.after(0, ...)`. Props pass by reference, so a child can take a `draw` function that reads the parent's state. (repo: `agent-chat` `ui/live-part-view.js`, checked live)
- **Virtual list rows take no handlers.** `on_click`, `on_hover` and the rest throw inside the row renderer; use `on_item_click` / `on_item_secondary_click` on the list, which report the row's key. Rows with their own buttons (a hover action) need a plain list instead. (guide)
- **Notify only for what is on screen.** `cx.notify()` means "my description is stale", not "an event happened". Notifications before the next frame coalesce into one render, but the handlers still run. (gpui-shell)
- **Never animate with a timer.** Every mod redraw redraws the whole window. Use `.frames([...], ms)`, `svg(...).spin(ms)`, `.loop(prop, {...})` or `.transition(...)`; they stop when the element is not shown. (guide)
- **Don't poll live data.** `render` already re-runs when spaces, agents, terminals, focus, theme or shared state change. (guide)
- **Read host data once per render.** Call `spaces()`, `agents()` and `theme()` once into locals, not inside every row. (gpui-shell)

## Layout and Scrolling

- **Lazy lists need a definite height.** `list`, `uniform_list`, `v_virtual_list` and `h_virtual_list` lay out at zero and draw nothing inside a `flex_1()` chain with no explicit `h(n)` anywhere above them. (guide)
- **Scroll handles differ by list.** `track_scroll(ScrollHandle)` works on plain `overflow_*` areas and virtual lists. `list` and `uniform_list` take no handle; pair them with a `Scrollbar` of the same id. (guide)
- **Horizontal scrolling of long lines**: a virtual list fills its parent's width whatever its rows hold, so a wider wrapper inside `overflow_x_scrollbar` gives the scroller nothing to scroll. Make the list itself as wide as the longest line. Have the scroller own both axes, because one that owns only x turns the vertical wheel into sideways scrolling. Some themes show the bar only while scrolling. (repo: `review`, `files-plus`)
- **Mixed units**: event positions and `on_size_change` sizes are window px. Scroll handle `offset()`, `content_size()` and `viewport_size()` are in the px you write. Divide window px by `settings().zoom` before mixing them. (guide)
- **Drags that leave the element** need `on_window_mouse_move` and `on_window_mouse_up` on a plain layout element; `on_mouse_move` fires only over the element. (guide)

## Focus and Panes

- **A mod pane is not told its pane id.** Derive it from `panes().filter((p) => p.mod === "<name>")`: it is the only one, or the focused one while this copy holds the keyboard. See `review`'s `claimPane`. (repo)
- **`focused().terminal` may belong to another tab.** In a tab of only mod panes, the focused terminal is still the last one from another tab. Check that the terminal's pane belongs to `focused().tab` before acting on it. (repo: `agent-chat`)
- **Keyboard**: a focusable pane needs `"focusable": true` in `mod.json`. It receives `"focus"` from `nextCommand()` and must call `this.handle.focus()` itself. Arrow-key navigation inside a list is the mod's job. Text states give the keyboard back with `blur()`. (guide, gpui-shell)

## State, Files and Processes

- **`localStorage` is keyed by mod and props.** A dialog whose props change each time loses it, so use `shared(key)` / `setShared(key, value)` for state that must survive. `setShared` re-renders every mod; never call it from `render`. (guide, repo)
- **Shared keys used across this repo's mods**: `pane.folders` (`{ [pane]: { cwd, on } }`, the folder a mod pane shows, read by `files-plus`) and `review.open` (a request for one review pane to show a file). Reuse them rather than inventing parallel keys. (repo)
- **`exec` times out after 30 s by default** (max 600,000 ms) and rejects on timeout, start failure or an unreachable machine. Pass `on: space.machine` to run on the space's machine. Use `exec`, not `process.run`. (guide)
- **`writeTextFile(path, text, expected)`** writes locally only. `fs/promises` can read under home and write only under the app home. (guide)
- **`watchFolder` limits**: at most 64 folders with pending watches. On Linux it skips Git-ignored directories and rejects trees over 4,096 directories. A returned root path means "refresh everything". Keep the promise and `cancel()` it when the folder is no longer shown. (guide)

## File Watching

- If the app cannot watch symlinks, use `HERDR_MODS_MODE=copy` and keep `mise run dev` running while editing. (repo)
- **Folder watches do not fire for WSL paths seen from Windows.** For repositories inside WSL, poll on a timer (faster while an agent works) instead of relying on `watchFolder`. (repo: `review`)

## Testing Outside Herdr

- Keep logic that needs no UI (parsing, diffing, formatting) in plain modules such as `src/mods/review/mods/review/diff.js`, and test them with `node --test`.
- To load a whole `main.ts` in Node, resolve `"gpui-kit"`, `"gpui-base"` and `"herdr"` to a stub module with `node:module` `register`. See `src/mods/agent-chat/tests/native-view.ts`.
- Node tests do not replace `herdr-app check`, which runs the real runtime, or `herdr-app shot`, which shows the real frame.
