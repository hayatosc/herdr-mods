# Agent Chat

Agent Chat displays the active coding agent’s conversation in Herdr.

## Install and open

From the repository root:

```sh
mise run install-layout agent-chat
mise run check agent-chat
```

In Herdr's command palette, choose **Agent Chat: Switch to Chat layout**. Shells and other terminal programs keep their native view and keyboard input. Selecting a running agent opens its conversation. Use **Terminal** to keep that agent in its terminal view, and **Chat** to switch back.

For remote workspaces, install the harness on the machine that runs the terminal. The structured transcript reader uses Python 3.9 or newer there; without it the chat falls back to the terminal screen. Reading compressed Codex history requires Python 3.14 or later, or the `zstd` executable. Git file completion uses the target machine’s Git installation. For `@` file completion outside a Git repository, install ripgrep (`rg`) there as well. Rerun `install-layout` after updating. It preserves a locally modified layout and prints the two paths for comparison.

## In a conversation

- **Compose.** Use Ctrl+Enter (Cmd+Enter on macOS) or the send button. Type `@` to find a project file by name or path. Completing a path with spaces inserts a quoted reference, such as `@"release notes.md"`. The file button adds a path from the system picker to the draft. For a remote terminal it first copies the file to that machine. Each terminal has a persistent draft.
- **Run harness commands.** Typing `/` into an empty message box, or the command button, opens the agent's own editor over the chat. Its commands, skills, model and reasoning menus work exactly as in the terminal, with the harness's own completion. Esc goes to the agent; click outside or the close button to return. The drawer closes by itself once the command starts a turn or asks for approval. A `/command` typed after other text is sent to the harness as typed.
- **Read a turn.** Assistant prose, plan checklists, proposed plans and tool calls appear in execution order when the harness records them. Expand an activity to see its inputs, result, error or proposed edit. Select text in a prompt or reply and use **Quote in reply** to insert it at the cursor in your draft.
- **Follow progress.** The header shows the model and how long the agent has been working or waiting. Each finished turn ends with how long it worked. Expand **Goal** or **Subagents** above the message box to see the tasks or agents reported for the conversation.
- **Reference a file from the Files panel.** Hover a file or folder in the Files panel (the `files-plus` mod) and click @ to add it to the message box as an `@` reference.
- **Send while it works.** A message sent while the agent is working goes straight to the harness, which queues or steers it as it does in the terminal. The message appears at once; if the write fails it is withdrawn and its text returns to the message box. If the history cannot be read, the error above the message box offers **Retry**.
- **Handle terminal interactions.** Click a named option to choose it. Codex lets you choose an answer before submitting the question. If the terminal carries information the chat cannot display, **Open Terminal** takes you to the original prompt. Codex and Pi free-text questions have their own answer field. Ctrl/Cmd+Enter submits the answer to the displayed question. In multi-page requests, returning to a question restores the text and selection you left there. If the request closes, any unsent answers are appended to your ordinary chat draft. The **Terminal** toggle opens the underlying CLI. Split tabs offer a separate target selector.

## How to rebuild it

The companion layout wraps Herdr's active terminal in a stack and retains the native Spaces and Agents views. Its Files panel is the [`files-plus`](../files-plus/RECIPE.md) mod from this repository, which can hand a path to the chat, and its Changes panel is [`changes-plus`](../changes-plus/RECIPE.md), which opens a file in the [`review`](../review/RECIPE.md) mod. The main chat view and the floating terminal switch are two instances of the same mod. The chat follows Herdr's machine-qualified terminal addresses, reads the screen from the attached terminal view in-process, and writes input with `hc`. Slash commands are not re-implemented: the harness's own editor opens in a dialog holding the live terminal. See [ARCHITECTURE.md](ARCHITECTURE.md) for the module map and naming rules.

Each pane's harness process is one conversation (`core/conversation.js`); a new process in the pane starts a new one, so late results never reach it. `agents/session.js` reads Claude Code, Codex, Antigravity, OpenCode, Pi, GitHub Copilot CLI and Grok CLI transcripts on the target machine. The standard-library Python helpers are installed in that account's private `~/.herdr-agent-chat-cache/` directory. Starting a process from the app costs 150–250 ms, so the shown conversation keeps one helper alive: it waits on inotify, extracts each change in-process and appends it to a feed file that the view reads with `readTextFile` in a few milliseconds. The last transcript of recent conversations is kept in `localStorage`, so a reload shows it in the first frame. `screen/terminal-parser.js` reads the terminal screen for live state, prompts and fallback conversation content; an unchanged view is not parsed again. Available metadata depends on the harness and its session format. Transcript revisions avoid rebuilding unchanged messages. The first page of structured history contains up to 40 messages. The mod uses GPUI widgets and the current Herdr theme throughout.

## Verify

Run from the repository root in Linux or WSL:

```sh
mise run test
mise run check agent-chat files-plus
```

`mise run test` runs the Node tests (`node --test src/mods/*/tests/*.test.mjs`) and the
Python tests (`uv run python -B -m unittest discover -s src/mods/agent-chat/tests`) with the tool
versions pinned in `mise.toml`. The Python suite uses the project `.venv`, which uv creates
on demand from the mise-managed interpreter.
