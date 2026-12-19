# Agent Chat

Agent Chat displays the active coding agent’s conversation in Herdr.

## Install and open

From the repository root:

```sh
mise run install-layout agent-chat
mise run deploy review
```

In Herdr's command palette, choose **Agent Chat: Switch to Chat layout**. Shells and other terminal programs keep their native view and keyboard input. Selecting a running agent opens its conversation. Use **Terminal** to keep that agent in its terminal view, and **Chat** to switch back.

For remote workspaces, install the harness on the machine that runs the terminal. The structured transcript reader uses Python 3.9 or newer there; without it the chat falls back to the terminal screen. Reading compressed Codex history requires Python 3.14 or later, or the `zstd` executable. Git file completion uses the target machine’s Git installation. For `@` file completion outside a Git repository, install ripgrep (`rg`) there as well. Rerun `install-layout` after updating. It preserves a locally modified layout and prints the two paths for comparison.

## In a conversation

- **Compose.** Use Ctrl+Enter (Cmd+Enter on macOS) or the send button. Type `@` to find a project file by name or path. Press Esc to close the list and keep your draft.
- **Resume a draft.** Agent Chat saves drafts by terminal and conversation. If you start composing before history loads, use **Restore draft** to retrieve the earlier text or **Switch draft** to move between drafts. A reload during delivery can leave the previous message here as a separate draft. Check the conversation before sending it again.
- **Add files.** Completing a path with spaces inserts a quoted reference, such as `@"release notes.md"`. The file button adds a path from the system picker to the draft. For a remote terminal it first copies the file to that machine. The harness decides whether to load a file from a pasted reference. Some harnesses, including OpenCode, require selecting the file in their own terminal editor to attach its contents.
- **Paste an image.** Copy a screenshot and press Ctrl+V (Cmd+V on macOS) in the message box. Paste again to add another image. Use the × on a preview to remove it. You can send images with or without a caption. Clipboard text takes priority when the clipboard offers both formats. Linux requires `wl-paste` or `xclip` for PNG input.
- **Image storage and delivery.** Chat saves PNGs under `cache/agent-chat` in the app home. Only sending copies the image to a remote terminal. Chat passes an image reference the CLI can open. Claude Code receives an `@` reference. Models that read files through tools may need permission to view the image. Chat removes old local copies of sent images on startup after seven days and keeps unsent drafts. Remote copies stay on the agent's machine.
- **Message delivery.** Install Python 3.9 or newer and make `hc connect` available on the machine running Herdr. Text that exceeds the command line budget goes into a private temporary directory in parts up to 1 MiB each. The helper joins the parts before sending one message.
- **Run harness commands.** Type `/` in an empty message or select the entire draft and type `/` to replace it. After a brief pause the agent's own menu opens automatically. Keep typing to narrow the choices and use the agent's keys to select one. A pasted command, a path or a command with arguments can stay in Chat.
- **Use the agent's menu.** Press Esc before the menu opens to keep the command in Chat. Enter or Tab opens the menu immediately with the prefix you typed. Once it opens, the agent handles the keyboard. Ctrl+Enter in Chat sends the command you typed. An ambiguous name stays editable in the agent's own editor.
- **Choose a Copilot model.** Use `/config model` to set the default for new sessions. Check Copilot's menu for commands available in the current session.
- **Start fresh.** Send your agent's reset command, such as `/new` in Pi or `/clear` in Claude Code. You can start typing the next message while the terminal switches sessions. Chat keeps the new text and its cursor position when the fresh conversation appears.
- **Find a custom command or skill.** Use the slash button to open the same menu. Click outside it or use **Back to chat** to return. If the agent keeps a partial command in the terminal, type `/` in an empty message or choose **Resume command** to continue editing it. **Clear command** removes it.
- **Read a turn.** Assistant prose, plan checklists, proposed plans and tool calls appear in execution order when the harness records them. Expand an activity to see its inputs, result, error or proposed edit. Select text in a prompt or reply and use **Quote in reply** to insert it at the cursor in your draft.
- **Follow progress.** The header shows the model and how long the agent has been working or waiting. Each finished turn ends with how long it worked. Expand **Goal** or **Subagents** above the message box to see the tasks or agents reported for the conversation.
- **Return to live output in Pi.** When Chat is reading the terminal screen and Pi is scrolled back, select **Latest in Pi** to return to the live prompt. With `--no-session`, Pi keeps no saved history for Chat to load.
- **Send to Grok.** In `--minimal` mode, Chat can dismiss a suggestion to send a message, browse commands or open a listed menu. If any text remains in the terminal, Chat keeps your draft and waits for you to finish or clear that text. Dismiss the suggestion yourself before sending a custom command or shell input. For tabs and characters such as emoji that Grok on Windows drops, use **Copy & open** and paste with Ctrl+V.
- **Preserve whitespace in OpenCode.** OpenCode 2.5.1 summarizes long pastes by default and can change leading or trailing whitespace. For exact text, disable **Paste summary** in OpenCode or set `prompt.paste` to `"full"` in its `cli.json`.
- **Reference a file from the Files panel.** Hover a file or folder in the Files panel (the `files-plus` mod) and click @ to add it to the message box as an `@` reference.
- **Send while it works.** A message sent while the agent is working goes straight to the harness, which queues or steers it as it does in the terminal. The message appears at once; if the write fails it is withdrawn and its text returns to the message box. If the history cannot be read, the error above the message box offers **Retry**.
- **Answer questions.** Click a named option to choose it. Some harnesses submit immediately, while others let you review choices or select several options. Agent Chat shows a separate answer field for recognized text prompts in Claude Code, Codex, Copilot, Grok, OpenCode and Pi. If a question arrives as you type a message, finish your draft and select **Write answer** or press Ctrl/Cmd+Enter to switch fields. In the answer field, Ctrl/Cmd+Enter submits the answer to the displayed question. In multi-page requests, returning to a question restores the text and selection you left there. If the request closes, any unsent answers are appended to your ordinary chat draft.
- **Return from history.** Chat keeps your draft while the terminal is searching prompts, browsing earlier turns or showing a transcript. Use **Cancel search**, **Back to latest** or **Close transcript** when available. In Codex with the inline transcript, cancel the search first, then close the transcript. In Claude Code, closing the detailed transcript returns to the normal prompt. In OpenCode, cancel the session search even if there are no matches.
- **Wait for a send.** After you type in the terminal, Herdr can hold a message for up to a minute by default, even after you close a search. You can start the next draft in Chat or switch tabs. Closing the sending view, exiting the receiving process or changing the terminal input during the wait requests cancellation. Chat keeps the unsent text. Check the conversation before retrying an unconfirmed send.
- **Use the terminal.** For prompts that require the native editor, click **Open terminal**. The **Terminal** toggle opens the underlying CLI. In Copilot with Vim enabled, enter Insert mode and press Backspace at an empty shell prompt to return to chat input. Split tabs offer a separate target selector.

## How to rebuild it

The companion layout wraps Herdr's active terminal in a stack and retains the native Spaces and Agents views. Its Files panel is the [`files-plus`](../files-plus/RECIPE.md) mod from this repository, which can hand a path to the chat, and its Changes panel is [`changes-plus`](../changes-plus/RECIPE.md), which opens a file in the [`review`](../review/RECIPE.md) mod. The main chat view and the floating terminal switch are two instances of the same mod. The chat follows Herdr's machine-qualified terminal addresses, reads the screen from the attached terminal view in-process, and writes input with `hc`. Slash commands open the harness’s own editor in an overlay holding the live terminal. See [ARCHITECTURE.md](ARCHITECTURE.md) for the module map and naming rules.

Each pane's harness process is one conversation (`core/conversation.ts`); a new process in the pane starts a new one, so late results never reach it. `agents/session.ts` reads Claude Code, Codex, Antigravity, OpenCode, Pi, GitHub Copilot CLI and Grok CLI transcripts on the target machine. The standard-library Python helpers are installed in that account's private `~/.herdr-agent-chat-cache/` directory. Starting a process from the app costs 150–250 ms, so the shown conversation keeps one helper alive: it waits on inotify, extracts each change in-process and appends it to a feed file that the view reads with `readTextFile` in a few milliseconds. The last transcript of recent conversations is kept in `localStorage`, so a reload shows it in the first frame. `screen/terminal-parser.ts` reads the terminal screen for live state, prompts and fallback conversation content; an unchanged view is not parsed again. Available metadata depends on the harness and its session format. Transcript revisions avoid rebuilding unchanged messages. The first page of structured history contains up to 40 messages. The mod uses GPUI widgets and the current Herdr theme throughout.

## Verify

Run from the repository root:

```sh
mise run test
mise run check agent-chat files-plus
```

`mise run test` runs the Node tests (`node --test src/mods/*/tests/*.test.ts`) and the
Python tests (`uv run python -B -m unittest discover -s src/mods/agent-chat/tests`) with the tool
versions pinned in `mise.toml`. The Python suite uses the project `.venv`, which uv creates
on demand from the mise-managed interpreter.
