# Agent Chat Architecture

`agent-chat` is a single Herdr mod that reads a coding agent's native terminal,
merges it with the harness transcript, and renders one chat surface. This file
maps responsibilities and naming rules so new code lands in the module that
owns the concept.

## Entry point and composition root

`mods/agent-chat/main.ts` is the Herdr mod entry. It default-exports
`AgentChat extends View` and composes the core: it binds the active pane to a
conversation, drives one poll timer, dispatches prompts and actions, and builds
the render tree. Reading the terminal and the transcript lives in `core/`.

The View deliberately stays in one file. Its render and action methods share a
large amount of instance state (`this`), and splitting them across modules
would require passing the View through every call or building mixins, which
makes behavior harder to follow than the current composition root. Keep pure
logic out of `main.ts`:

- `core/` — conversation state and the IO that keeps it current (no GPUI).
- `chat/chat-helpers.ts` — UI-free formatting, caches, and classification helpers
  used only by the View.
- `ui.ts` — shared GPUI primitives (`icon`, `programIcon`, `actionButton`,
  `chatButton`); `ui/format.ts` — pure display formatting (model names,
  elapsed time, turn durations).

## Naming rules

- Use kebab-case file names and name the concept, not the layer.
- `*-view.ts` — a GPUI `View` subclass.
- `*-state.ts` — UI-free state (no `gpui-kit` / `gpui-base` imports).
- `*-data.ts` — pure parsing and formatting of external data.
- `terminal-*.ts` — live terminal-screen parsing and action verification.
- `controls-<harness>.ts` — harness-specific screen controls (Claude Code,
  Codex, Grok, Pi, ...).
- Keep feature folders aligned with those roles: `core/`, `agents/`, `chat/`,
  `screen/`, `ui/`. Only `main.ts`,
  `ui.ts`, `mod.json`, and `icons/` live at the mod root.
- Avoid generic `util.ts` / `helpers.ts`. If a helper is UI-free but only the
  View uses it, `chat/chat-helpers.ts` is the owner. If it renders GPUI nodes,
  `ui.ts` is the owner.

One concept has one owner. Do not add a second picker parser, icon
helper, or Markdown cache in a neighboring module.

## Conversations own their state

A conversation is one harness process in one pane: the terminal address plus
the harness identity (`core/target.ts` `harnessIdentity`: app, process, launch
time). `core/conversation.ts` keeps one `Conversation` object per address in a
`ConversationStore`. When another harness or process takes the pane, the store
retires the old object and creates a new one, so everything scoped to the
conversation (transcript, screen, receipts, errors, view trust, reading
position) disappears with it. An in-place reset (`/clear`) advances its
`epoch` instead.

Async work captures `conv.capture()` before it awaits and applies its result
only while `conv.owns(token)`. Do not add per-address `Map`s to the View;
add a field to `Conversation`. `conversationField(store, field)` gives the
View a Map-like handle for fields that other modules address by terminal.

`conv.entry` is the rendered state, rebuilt by the pure `composeEntry()` from
the last screen, the last transcript read and the optimistic receipts.

## Modules by responsibility

### Orchestration and presentation

| File | Responsibility |
| --- | --- |
| `main.ts` | `AgentChat` View: conversation binding, poll timer, prompt dispatch, render tree |
| `chat/chat-helpers.ts` | UI-free View helpers (status labels, activity summary, Markdown preparation and copy text) |
| `ui.ts` | Shared icon and button constructors |
| `ui/format.ts` | Model labels, elapsed time and turn durations |
| `ui/command-drawer.ts` | The harness's own editor in an overlay for slash commands, skills and menus |
| `ui/live-part-view.ts` | Retained child views for the header status and the optional terminal output preview |

### Core

| File | Responsibility |
| --- | --- |
| `core/target.ts` | Live target records, active-pane resolution, harness identity, conversation filter |
| `core/conversation.ts` | `Conversation`, `ConversationStore`, `composeEntry`, delta merge |
| `core/screen.ts` | Screen text from the attached view (`terminalRows()`) or `hc read`, and `ViewTrust` |
| `core/sync.ts` | `ConversationSync`: screen polling and the transcript lane (feed, long-poll watch) |
| `core/transcript-cache.ts` | Last transcript per conversation in `localStorage`, shown before the first read |
| `core/text-hash.ts` | FNV-1a fingerprints for cache keys and changes to private terminal input |
| `chat/transcript-state.ts` | Session-vs-live transcript selection, visible rows, scroll anchoring, user Markdown |
| `chat/activity-reader.ts` | Visible activity items, measured heights and loading state within an expanded group |

### Sessions and the target machine

| File | Responsibility |
| --- | --- |
| `agents/session.ts` | Session API: Python extraction call, Pi screen samples, agent re-export |
| `agents/session-reply.ts` | Validates transfer pages and decodes large histories one message at a time |
| `agents/session_extractor.py` | Bundled Python that reads harness transcripts |
| `agents/agent-detect.ts` | Program/argv to first-class agent detection |
| `agents/python-helper.ts` | Uploads and runs the standard-library Python helpers on the target machine |

### Terminal screen

| File | Responsibility |
| --- | --- |
| `screen/terminal-parser.ts` | Pure terminal-text to chat/prompt parser and live-control reconciliation |
| `screen/command-draft.ts` | Unfinished terminal commands, their input identity and the active completion row |
| `screen/dialog.ts` | Shared picker rows, Codex input forms and dialogs that require the terminal |
| `screen/model-picker.ts` | Model, thinking, provider, and picker detection on the screen |
| `screen/terminal-request.ts` | Plain-text request, approval, and question-card detection |
| `screen/terminal-action.ts` | Verifies picker and approval actions, key presses and message destinations |
| `src/shared/terminal-owner.ts` | Identifies native Windows clients and the agent on a Linux TTY or behind a shell or Windows batch launcher |
| `src/shared/message-delivery.ts`, `src/shared/message_delivery.py` | Prepare messages and monitor a single pending `terminal.send` for both Chat and Review |
| `screen/controls-claude-codex.ts` | Claude Code / Codex native control panels |
| `screen/controls-grok.ts` | Grok CLI menus, questions, and permissions |
| `src/shared/grok-editor.ts` | Grok fullscreen and minimal editor recognition for Agent Chat and Review |
| `screen/controls-pi.ts` | Pi command dialog |

### Composer and attachments

| File | Responsibility |
| --- | --- |
| `chat/composer-state.ts` | Draft persistence (`ComposerState`) |
| `chat/prompt-receipts.ts` | Optimistic prompt receipts before the transcript catches up |
| `chat/files.ts` | Attachment validation and `@file` completion |
| `chat/clipboard-images.ts` | Clipboard capture, thumbnail files, draft metadata and image references |
| `chat/slash.ts` | Command syntax, agent availability and named keys accepted by Herdr |

### Session options and progress

| File | Responsibility |
| --- | --- |
| `agents/launch-options.ts` | Agent argv to session options |
| `chat/conversation-progress.ts` | Conversation progress indicator state |

## Data flow

1. Each frame resolves the active pane (`core/target.ts`) and binds it to its
   `Conversation` (`ConversationStore.sync`).
2. One View timer calls `ConversationSync.pollScreen` every 100 ms while the
   agent works or waits for input (and briefly after a send), else every
   500 ms, and only while the chat is shown. Each `hc` process costs a
   herdr-core round trip (over 100 ms under WSL), so the screen comes from the
   attached view in-process: `readView` joins `terminalRows()` wrapped rows
   into the same logical lines `hc read` returns, and an unchanged view is not
   parsed again. `ViewTrust` compares the view with `hc read` every 3 s; after
   two conclusive mismatches (a hidden view can go stale) the conversation
   reads through `hc` for 30 s. Background reads use `--lines 0` for fullscreen
   clients because capturing scrollback can move their viewport. Action
   verification checks the current screen and the process before writing to
   the terminal. For commands typed through an attached view, the core and
   the view must agree on the editor and selected command before Enter.
   The view can veto a key even when earlier output wrapped differently.
   For a Codex report with missing foreground
   metadata or a shell that leads the process group, `src/shared/terminal-owner.ts` checks the
   controlling TTY, session and foreground process group in `/proc` on the
   terminal host. If a shell leads the group, its single child must still be
   the agent process that owns the conversation or its recognized launcher. For a Windows batch file
   started by `cmd.exe /c`, the reported agent must be the launcher's only
   child and its executable must match the report. The first read also
   checks the child's session options. Later actions recheck its PID.
3. The transcript lane reads the harness transcript through
   `agents/session.ts`. Every process the app starts costs 150–250 ms, so
   after the first read a shown conversation follows a feed instead: one
   long-lived Python helper (`feed` in `SESSION_EXTRACTOR_PY`) blocks on
   inotify (a stat-signature poll where inotify is unavailable), extracts
   each change in-process and appends it to
   `~/.herdr-agent-chat-state/feed-<key>.log`, then rewrites the small
   `.head` file, which also carries the log while it is small. The lane reads
   `.head` with `readTextFile` every 8 ms while the agent works (in practice
   the 16 ms Windows timer tick). Idle reads wait 150 ms. When a remote
   head stays unchanged or absent, reads slow to every 1.5 s. The view
   checks for activity every 150 ms during that wait. It fetches the log
   only when its sequence advances and the head does not carry it. The feed keeps its
   checkpoints in memory (`marshal`, about 20 ms less per update on a long
   session than JSON) and writes them back when it idles or ends. A delta
   resends only the changed tail of the running turn (`keepBlocks`). The
   helper measures the complete log in UTF-8 bytes. If a single update
   exceeds the 1 MiB file limit, the lane reads from its current revision
   through the paged history reader and resumes the feed. Each entry names
   the revision it applies to. A gap or broken chain restarts the feed.
   Each view has one feed key per host. Replacing its owner file on a tab
   switch wakes the old reader even when the log is idle. The view accepts
   only the current feed ID. Where the feed cannot
   run (no state directory, or it ends without a
   result) the lane long-polls one helper per change (`watch`) instead. The
   readers skip a partly written last line. A status change or a forced read
   runs beside a waiting read; a result older than an applied read is
   discarded.
   `core/transcript-cache.ts` keeps the last transcript of the twelve most
   recent conversations in `localStorage`, so a reload or restart renders it
   in the first frame; the first read replaces it.
   `ConversationSync.prefetch` loads the other conversations in the background,
   one at a time, and refreshes them after status reports. The current and
   previous conversations keep their expanded pages. For other large histories,
   the view keeps a bounded preview and clears its revision. Returning to the
   tab requests the full page before restoring the reading position.
4. `composeEntry` merges the screen (live controls, pickers, requests), the
   transcript and the optimistic prompts from `chat/prompt-receipts.ts` into
   `conv.entry`. The view splits very long Markdown into display rows and
   reserves space for distant rows. Each part retains its source message
   and block index for copying, scroll restoration and activity controls.
   The extractor sends summaries for older or larger activity groups. Opening
   a group loads nearby items in batches of 64 as the user scrolls. The message,
   block and content digest must still match before the view shows the page.
   An open group keeps its measured heights across updates. A digest change
   invalidates the loaded items and pending reads. The viewport keeps the
   same offset within the message until a width or zoom change reflows it.
   For plain Codex logs the checkpoint also indexes long tool outputs by
   byte offset. The reader verifies the saved content against its digest
   before returning the requested text.
   Question blocks retain the prompt, choices and recorded answers. A matching
   live terminal form owns input while it is open. A nonblocking Codex question
   can add a reply to the ordinary draft for review before sending.
   Codex reply records match by call ID, question index and title. Consecutive
   answers appear in their question card. A reply after an intervening turn
   also appears at its original point in the conversation.
   Pi in `--no-session` mode has no transcript. The chat identifies
   questions from its own sends and the terminal's turn counter. When
   a reply fills the grid, it can retain the question above the visible
   tail while that reply remains on screen.
5. The composer owns drafts (`chat/composer-state.ts`). A prompt shows as a
   receipt and clears the composer before the write; a failed write withdraws
   the receipt and restores the text. A message sent while the agent works
   goes straight to the harness, which queues or steers it itself. If that
   turn finishes during verification, a plain follow-up can use the newly
   checked screen in the same conversation. The core can report completion
   before the desktop catches up. Only a preflight result produced before
   `terminal.send` permits another check. An uncertain write is never replayed.
   Chat and Review use Python 3.9+ on the app host to connect to the same
   Herdr server through `hc connect`. The default draft hold lasts up to
   60 seconds after the last keystroke. The helper subscribes to terminal
   events before sending and watches the child of a persistent launcher.
   While the write is pending, the mod rechecks the current screen for
   drafts, dialogs and changes to the prompt. Two consecutive unsafe reads
   trigger a cancellation request. Closing the view signals cancellation
   immediately. If the view disappears without a close callback, the helper
   cancels after six seconds without a heartbeat. A delivery receipt takes
   precedence if typing has already started. Chat keeps a separate copy of
   the pending message in its per-conversation storage. A fresh runtime
   offers an unconfirmed copy through the draft switcher. For messages too large for the command
   line, `src/shared/message-delivery.ts` stages the text in a private
   directory on the app host, in parts under Herdr's 1 MiB text file limit.
   A non-text paste starts a desktop clipboard read. Only filenames and
   dimensions enter the draft. The view draws a separately sized thumbnail.
   Chat checks the conversation again before resolving WSL paths or uploading
   images to a remote agent. It stores the exact references it added so the
   transcript can render a preview without opening paths supplied by the CLI.
6. `main.ts` renders the entry under a header with the model, the status and
   the terminal switch. `transcriptRows` divides long messages into display
   rows so `transcriptWindow` can reserve space for distant text within the
   same turn. Copy, tool output and history paging use the original message.
   Reading positions identify both the message and the displayed row.
7. The composer lists project files for `@`. The agent owns the only
   command menu. Typing a slash into an empty composer or over a fully
   selected draft starts automatic handoff. Further characters in the
   command name restart the delay. Switching targets, losing focus,
   editing arguments or pressing Escape cancels the pending handoff.
   Enter or Tab before handoff opens the agent's editor at the typed prefix.
   An idle agent with a verified empty
   input can receive a short command through `terminal.keys`. It acknowledges
   the keystrokes even for a menu that never starts a working turn.
   Before submitting a command name, Chat reads the live editor and its
   selected row. A complete name or an explicit alias in the selected row
   can receive Enter. An ambiguous match stays editable. Copilot can draw
   an argument hint after the name or a longer suggestion over the input.
   Names with case or punctuation that `hc keys` cannot preserve use the
   attached terminal's typing connection. Arguments outside Herdr's
   named-key grammar use the text transport. If a failed send and a later
   edit would combine a command with another draft, the composer keeps
   the two drafts separate.
8. The automatic handoff and slash button open the harness's
   editor in `ui/command-drawer.ts`. The drawer reuses the focused
   agent's terminal, or its tab when the agent is unreported. Herdr can
   give the original pane the keyboard in a window overlay. A modal
   dialog can only focus a terminal block with an explicit address.
   Chat hides the same terminal's picker controls while the drawer is open
   and leaves the keyboard with the drawer on window activation. The composer
   forwards appended text and trailing deletions on the same connection
   until blur. If an edit turns the command into a path or adds text that
   cannot travel as named keys, Chat retracts its prefix and keeps the
   edited draft. Escape also retracts the prefix while Chat still has
   focus. The agent handles completion after the terminal takes focus.
   Copilot can briefly show the old prefix or a suggested command when
   replacing `/mod` with `/config model`. Each read checks the owner, turn
   and active drawer before a matching selection can receive Enter.
   Detached terminals need explicit selection. The originating chat waits
   for their drawer to mount before sending the prefix. A change of pane
   or agent closes the drawer. Only a visible chat can take focus. A new turn,
   approval request or change of process also closes it.
   Chat captures the process and turn before sending a command so a fast
   reply can finish before the drawer mounts. A reply already in progress
   can finish while the menu stays open.
   On dismissal, Chat removes only a lone slash it inserted. A new
   handoff waits for that removal to finish. A longer command stays
   in the terminal. If the user types another lone slash, Chat checks
   the live editor against the displayed command's input hash and
   reopens it without sending keys. An explicit clear requires the same
   command and a fresh check of the receiving process. For an attached
   editor, Chat checks the core and the view and uses the view's ordered
   typing connection to clear the command.
   A new session screen sets `meta.fresh` and advances the conversation's
   epoch, including for commands entered in the terminal. Chat marks a
   reset when it submits the command, after checking the selected row.
   If the fresh screen appears while the user edits the next
   message, `syncDraftSession` carries the edit and its selection into
   the new conversation. Earlier drafts stay with their original sessions.
   Claude can queue the reset behind the current reply. Chat extends the
   wait while that command and the queue hint remain visible. Codex
   rejects some commands during a turn. Chat keeps those as drafts.
   The user can keep typing while Chat waits for the reset. Send and
   command selection become available once the composer has the new
   conversation and the harness has a ready prompt.

## The Files panel handoff

The companion layout's Files panel is the separate `files-plus` mod. It and
the chat talk through two shared keys owned by `chat/files.ts`. The layout's
chat (not a dialog or the toggle) publishes the conversation it shows as
`agent-chat.chat`, and clears it when the chat hides or closes. The panel's @
button posts `agent-chat.mention` with an absolute path. The chat inserts it
at the cursor, relative to the conversation's folder, and clears the request.
Herdr persists shared state, so `panelMention` ignores requests older than
five seconds.

## Embedded Python

tsdown embeds two standalone Python programs as text in the generated `main.js`:

- `agents/session_extractor.py` — `SESSION_EXTRACTOR_PY`, read by
  `tests/test_sessions.py`.
- `agents/helper_cache.py` — `HELPER_PY` in `agents/python-helper.ts`, read by
  `tests/test_python_helper.py`. The action selects upload or verified execution.

Herdr limits `exec` output to 8 MiB, including the base64 envelope on remote
machines. Replies over 5 MiB travel in pages from one private snapshot on
the terminal host. Each page carries the next byte
offset and the length of its text in UTF-16 code units. The view verifies
the pages before parsing the JSON. The last read removes the snapshot.

Both programs use only the standard library. Keep them self-contained because
Python runs them on the terminal host without the repository.

The programs require Python 3.9 or newer on the terminal machine. Without it
the view keeps rendering from the terminal screen and shows the probe error in
the composer.

## Tests

Tests live flat in `src/mods/agent-chat/tests/` and are named after the module they
cover. `native-view.ts` fakes `gpui-kit`, `gpui-base`, and `herdr` with data
URLs and imports the real `main.ts`, so View-level behavior is testable in
plain Node. `seed(view, target, entry)` binds a conversation for a test;
`sync.test.ts` drives `ConversationSync` against a scripted Python helper.
Prefer testing parsers, `core/` and ownership invariants over render wiring.

Run both suites with `mise run test`, and validate the deployed mod with
`mise run check agent-chat`. `check` deploys to the app home shown by
`mise run status` before running `herdr-app check`.

## Adding a harness

1. Add detection in `agents/agent-detect.ts`.
2. Add screen controls in `controls-<harness>.ts` and wire them from
   `screen/model-picker.ts` / `screen/terminal-request.ts`.
3. If the harness has a transcript, extend `agents/session_extractor.py` and its
   Python test.
4. Cover the new screen shapes with a `tests/*.test.ts` fixture.
