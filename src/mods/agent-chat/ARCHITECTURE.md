# Agent Chat Architecture

`agent-chat` is a single Herdr mod that reads a coding agent's native terminal,
merges it with the harness transcript, and renders one chat surface. This file
maps responsibilities and naming rules so new code lands in the module that
owns the concept.

## Entry point and composition root

`mods/agent-chat/main.js` is the Herdr mod entry. It default-exports
`AgentChat extends View` and composes the core: it binds the active pane to a
conversation, drives one poll timer, dispatches prompts and actions, and builds
the render tree. Reading the terminal and the transcript lives in `core/`.

The View deliberately stays in one file. Its render and action methods share a
large amount of instance state (`this`), and splitting them across modules
would require passing the View through every call or building mixins, which
makes behavior harder to follow than the current composition root. Keep pure
logic out of `main.js`:

- `core/` — conversation state and the IO that keeps it current (no GPUI).
- `chat/chat-helpers.js` — UI-free formatting, caches, and classification helpers
  used only by the View.
- `ui.js` — shared GPUI primitives (`icon`, `programIcon`, `actionButton`,
  `chatButton`); `ui/format.js` — pure display formatting (model names,
  elapsed time, turn durations).

## Naming rules

- Use kebab-case file names and name the concept, not the layer.
- `*-view.js` — a GPUI `View` subclass.
- `*-state.js` — UI-free state (no `gpui-kit` / `gpui-base` imports).
- `*-data.js` — pure parsing and formatting of external data.
- `terminal-*.js` — live terminal-screen parsing and action verification.
- `controls-<harness>.js` — harness-specific screen controls (Claude Code,
  Codex, Grok, Pi, ...).
- Keep feature folders aligned with those roles: `core/`, `agents/`, `chat/`,
  `screen/`, `ui/`. Only `main.js`,
  `ui.js`, `mod.json`, and `icons/` live at the mod root.
- Avoid generic `util.js` / `helpers.js`. If a helper is UI-free but only the
  View uses it, `chat/chat-helpers.js` is the owner. If it renders GPUI nodes,
  `ui.js` is the owner.

One concept has one owner. Do not add a second picker parser, icon
helper, or Markdown cache in a neighboring module.

## Conversations own their state

A conversation is one harness process in one pane: the terminal address plus
the harness identity (`core/target.js` `harnessIdentity`: app, process, launch
time). `core/conversation.js` keeps one `Conversation` object per address in a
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
| `main.js` | `AgentChat` View: conversation binding, poll timer, prompt dispatch, render tree |
| `chat/chat-helpers.js` | UI-free View helpers (status labels, activity summary, Markdown/copy caches) |
| `ui.js` | Shared icon and button constructors |
| `ui/format.js` | Model labels, elapsed time and turn durations |
| `ui/command-drawer.js` | The harness's own editor in a dialog for slash commands, skills and menus |
| `ui/live-part-view.js` | Retained child view for the parts that change while an agent works (status pill, working line, recent output) |

### Core

| File | Responsibility |
| --- | --- |
| `core/target.js` | Live target records, active-pane resolution, harness identity, conversation filter |
| `core/conversation.js` | `Conversation`, `ConversationStore`, `composeEntry`, delta merge |
| `core/screen.js` | Screen text from the attached view (`terminalRows()`) or `hc read`, and `ViewTrust` |
| `core/sync.js` | `ConversationSync`: screen polling and the transcript lane (feed, long-poll watch) |
| `core/transcript-cache.js` | Last transcript per conversation in `localStorage`, shown before the first read |
| `chat/transcript-state.js` | Session-vs-live transcript selection, scroll anchoring, user Markdown |

### Sessions and the target machine

| File | Responsibility |
| --- | --- |
| `agents/session.js` | Session API: Python extraction call, Pi screen samples, agent re-export |
| `agents/session-extractor.js` | Embedded Python that reads harness transcripts |
| `agents/agent-detect.js` | Program/argv to first-class agent detection |
| `agents/python-helper.js` | Uploads and runs the standard-library Python helpers on the target machine |

### Terminal screen

| File | Responsibility |
| --- | --- |
| `screen/terminal-parser.js` | Pure terminal-text to chat/prompt parser and live-control reconciliation |
| `screen/model-picker.js` | Model, thinking, provider, and picker detection on the screen |
| `screen/terminal-request.js` | Plain-text request, approval, and question-card detection |
| `screen/terminal-action.js` | Verified picker/approval actions (in-process checks, `hc keys` / `hc send` writes) |
| `screen/controls-claude-codex.js` | Claude Code / Codex native control panels |
| `screen/controls-grok.js` | Grok CLI framed menus and footer state |
| `screen/controls-pi.js` | Pi command dialog |

### Composer and attachments

| File | Responsibility |
| --- | --- |
| `chat/composer-state.js` | Draft persistence (`ComposerState`) |
| `chat/prompt-receipts.js` | Optimistic prompt receipts before the transcript catches up |
| `chat/files.js` | Attachment validation and `@file` completion |

### Session options and progress

| File | Responsibility |
| --- | --- |
| `agents/launch-options.js` | Agent argv to session options |
| `chat/conversation-progress.js` | Conversation progress indicator state |

## Data flow

1. Each frame resolves the active pane (`core/target.js`) and binds it to its
   `Conversation` (`ConversationStore.sync`).
2. One View timer calls `ConversationSync.pollScreen` every 100 ms while the
   agent works or waits for input (and briefly after a send), else every
   500 ms, and only while the chat is shown. Each `hc` process costs a
   herdr-core round trip (over 100 ms under WSL), so the screen comes from the
   attached view in-process: `readView` joins `terminalRows()` wrapped rows
   into the same logical lines `hc read` returns, and an unchanged view is not
   parsed again. `ViewTrust` compares the view with `hc read` every 3 s; after
   two conclusive mismatches (a hidden view can go stale) the conversation
   reads through `hc` for 30 s. Action verification reads the same view and
   `terminals()` record; key and text writes still go through `hc keys` /
   `hc send`, which report failure, unlike `terminal.send_key`.
3. The transcript lane reads the harness transcript through
   `agents/session.js`. Every process the app starts costs 150–250 ms, so
   after the first read a shown conversation follows a feed instead: one
   long-lived Python helper (`feed` in `SESSION_EXTRACTOR_PY`) blocks on
   inotify (a stat-signature poll where inotify is unavailable), extracts
   each change in-process and appends it to
   `~/.herdr-agent-chat-state/feed-<key>.log`, then rewrites the small
   `.head` file, which also carries the log while it is small. The lane reads
   `.head` with `readTextFile` every 8 ms while the agent works (in practice
   the 16 ms Windows timer tick; 150 ms otherwise) and the log only when its
   sequence advances and the head does not carry it. The feed keeps its
   checkpoints in memory (`marshal`, about 20 ms less per update on a long
   session than JSON) and writes them back when it idles or ends. A delta
   resends only the changed tail of the running turn (`keepBlocks`), so an
   update stays a few kilobytes however long the turn grows. Each entry names the revision it applies to; a gap or a broken
   chain restarts the feed, and a new feed for the same key replaces the old
   one. Where the feed cannot run (no state directory, or it ends without a
   result) the lane long-polls one helper per change (`watch`) instead. The
   readers skip a partly written last line. A status change or a forced read
   runs beside a waiting read; a result older than an applied read is
   discarded.
   `core/transcript-cache.js` keeps the last transcript of the twelve most
   recent conversations in `localStorage`, so a reload or restart renders it
   in the first frame; the first read replaces it.
   The other agents' conversations are loaded in the background, one at a
   time, and again after each of their status reports
   (`ConversationSync.prefetch`), so switching to one shows its transcript in
   the first frame and its lane only reads the delta.
4. `composeEntry` merges the screen (live controls, pickers, requests), the
   transcript and the optimistic prompts from `chat/prompt-receipts.js` into
   `conv.entry`.
5. The composer owns drafts (`chat/composer-state.js`). A prompt shows as a
   receipt and clears the composer before the write; a failed write withdraws
   the receipt and restores the text. A message sent while the agent works
   goes straight to the harness, which queues or steers it itself.
6. `main.js` renders the entry under a header with the model, the status and
   the terminal switch.
7. Slash commands, skills and settings menus belong to the harness. Typing `/`
   into an empty composer, the command button and the palette command open
   `ui/command-drawer.js`: a dialog holding the live terminal, whose own editor
   receives the keys. The drawer closes when the command starts a turn, asks
   for approval or the process changes. A `/command` sent from the composer is
   typed into the harness as text; `/clear`, `/new` and `/reset` also reset
   the conversation's epoch.

## The Files panel handoff

The companion layout's Files panel is the separate `files-plus` mod. It and
the chat talk through two shared keys owned by `chat/files.js`. The layout's
chat (not a dialog or the toggle) publishes the conversation it shows as
`agent-chat.chat`, and clears it when the chat hides or closes. The panel's @
button posts `agent-chat.mention` with an absolute path. The chat inserts it
at the cursor, relative to the conversation's folder, and clears the request.
Herdr persists shared state, so `panelMention` ignores requests older than
five seconds.

## Embedded Python

Two modules embed standard-library Python:

- `agents/session-extractor.js` — `SESSION_EXTRACTOR_PY`, read by
  `tests/test_sessions.py`.
- `agents/python-helper.js` — `CACHE_PY`, `INSTALL_PY`, `RUN_PY`, read by
  `tests/test_python_helper.py`.

The Python tests locate each program by its `String.raw` declaration marker and
the closing backtick line. Keep the declaration form and the marker text when
editing these modules; move the program only together with its test.

The programs require Python 3.9 or newer on the terminal machine. Without it
the view keeps rendering from the terminal screen and shows the probe error in
the composer.

## Tests

Tests live flat in `src/mods/agent-chat/tests/` and are named after the module they
cover. `native-view.mjs` fakes `gpui-kit`, `gpui-base`, and `herdr` with data
URLs and imports the real `main.js`, so View-level behavior is testable in
plain Node. `seed(view, target, entry)` binds a conversation for a test;
`sync.test.mjs` drives `ConversationSync` against a scripted Python helper.
Prefer testing parsers, `core/` and ownership invariants over render wiring.

Run both suites with `mise run test`, and validate the deployed mod with
`mise run check agent-chat`. On WSL, `check` deploys the mod by copying it into
the Windows app home before running `herdr-app.exe check`.

## Adding a harness

1. Add detection in `agents/agent-detect.js`.
2. Add screen controls in `controls-<harness>.js` and wire them from
   `screen/model-picker.js` / `screen/terminal-request.js`.
3. If the harness has a transcript, extend `agents/session-extractor.js` and its
   Python test.
4. Cover the new screen shapes with a `tests/*.test.mjs` fixture.
