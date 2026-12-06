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

Subviews that already own their own state live in `history/history-view.js`,
`launch/launcher-view.js`, and `review/review-view.js`.

## Naming rules

- Use kebab-case file names and name the concept, not the layer.
- `*-view.js` — a GPUI `View` subclass.
- `*-state.js` — UI-free state (no `gpui-kit` / `gpui-base` imports).
- `*-data.js` — pure parsing and formatting of external data.
- `*-index.js` — indexes and paginated search over already-parsed data.
- `terminal-*.js` — live terminal-screen parsing and action verification.
- `controls-<harness>.js` — harness-specific screen controls (Claude Code,
  Codex, Grok, Pi, ...).
- `slash-*.js` — slash command catalog, native command names, and discovery.
- Keep feature folders aligned with those roles: `core/`, `agents/`, `chat/`,
  `screen/`, `slash/`, `history/`, `launch/`, `review/`, `ui/`. Only `main.js`,
  `ui.js`, `mod.json`, and `icons/` live at the mod root.
- Avoid generic `util.js` / `helpers.js`. If a helper is UI-free but only the
  View uses it, `chat/chat-helpers.js` is the owner. If it renders GPUI nodes,
  `ui.js` is the owner.

One concept has one owner. Do not add a second queue, picker parser, icon
helper, or Markdown cache in a neighboring module.

## Conversations own their state

A conversation is one harness process in one pane: the terminal address plus
the harness identity (`core/target.js` `harnessIdentity`: app, process, launch
time). `core/conversation.js` keeps one `Conversation` object per address in a
`ConversationStore`. When another harness or process takes the pane, the store
retires the old object and creates a new one, so everything scoped to the
conversation (transcript, screen, receipts, errors, slash tracking, reading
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

### Core

| File | Responsibility |
| --- | --- |
| `core/target.js` | Live target records, active-pane resolution, harness identity, conversation filter |
| `core/conversation.js` | `Conversation`, `ConversationStore`, `composeEntry`, delta merge |
| `core/screen.js` | `hc read` screen text and the `terminalRows()` change fingerprint |
| `core/sync.js` | `ConversationSync`: screen polling and the transcript lane (long-poll watch) |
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
| `screen/terminal-action.js` | Verified picker/approval actions and keyboard dismissal |
| `screen/controls-claude-codex.js` | Claude Code / Codex native control panels |
| `screen/controls-grok.js` | Grok CLI framed menus and footer state |
| `screen/controls-pi.js` | Pi command dialog |

### Slash commands

| File | Responsibility |
| --- | --- |
| `slash/slash-catalog.js` | Static catalog, agent labels, draft parsing, filtering |
| `slash/slash-discovery.js` | Embedded Python that discovers project/extension commands |
| `slash/slash-native.js` | Terminal-native command names and slash draft head |

### Composer, queue, attachments

| File | Responsibility |
| --- | --- |
| `chat/composer-state.js` | Draft persistence (`ComposerState`) |
| `chat/queue-delivery.js` | UI-free follow-up queue state (`QueueDelivery`) |
| `chat/follow-up-queue.js` | GPUI queue view (`FollowUpQueue`) |
| `chat/prompt-receipts.js` | Optimistic prompt receipts before the transcript catches up |
| `chat/files.js` | Attachment validation and `@file` completion |

### History, review, launch, handoff

| File | Responsibility |
| --- | --- |
| `history/history-view.js` | History navigator UI |
| `history/history-index.js` | Literal search, pagination, visited-project history |
| `review/review-view.js` | Workspace review UI |
| `review/review-data.js` | Git status/log/diff parsing |
| `launch/launcher-view.js` | New-chat launcher UI |
| `launch/launch-target.js` | Source pane to project resolution |
| `agents/launch-options.js` | Agent argv to session options |
| `chat/handoff.js` | Bounded transcript handoff text |
| `chat/conversation-progress.js` | Conversation progress indicator state |

## Data flow

1. Each frame resolves the active pane (`core/target.js`) and binds it to its
   `Conversation` (`ConversationStore.sync`).
2. One View timer calls `ConversationSync.pollScreen` every 250 ms while the
   agent works, waits for input or runs a command, else every 1.5 s, and only
   while the chat is shown. While the agent is not working, an unchanged
   `terminalRows()` fingerprint skips the `hc read` process. The core grid is
   the only screen text the parser sees: an attached view can wrap at another
   width.
3. The transcript lane reads the harness transcript through
   `agents/session.js`. After the first read it long-polls: the Python helper
   sleeps until the session file's stat signature changes (`watch` in
   `SESSION_EXTRACTOR_PY`), waits for the writes to settle, then extracts. A
   status change or a forced read runs beside a waiting watch; a watch result
   older than an applied read is discarded.
4. `composeEntry` merges the screen (live controls, pickers, requests), the
   transcript and the optimistic prompts from `chat/prompt-receipts.js` into
   `conv.entry`.
5. The composer owns drafts (`chat/composer-state.js`); follow-ups move through
   `chat/queue-delivery.js` / `chat/follow-up-queue.js`.
6. `main.js` renders the entry. The header opens the history search, the
   workspace review and the new-chat launcher, each a View of its own.

## Embedded Python

Three modules embed standard-library Python:

- `agents/session-extractor.js` — `SESSION_EXTRACTOR_PY`, read by
  `tests/test_sessions.py`.
- `slash/slash-discovery.js` — `DISCOVERY_PY`, read by
  `tests/test_command_discovery.py`.
- `agents/python-helper.js` — `CACHE_PY`, `INSTALL_PY`, `RUN_PY`, read by
  `tests/test_python_helper.py`.

The Python tests locate each program by its `String.raw` declaration marker and
the closing backtick line. Keep the declaration form and the marker text when
editing these modules; move the program only together with its test.

The programs require Python 3.9 or newer on the terminal machine. Without it
the view keeps rendering from the terminal screen and shows the probe error in
the composer.

## Tests

Tests live flat in `agent-chat/tests/` and are named after the module they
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
4. Add the command catalog entries in `slash/slash-catalog.js` or the discovery
   adapter in `slash/slash-discovery.js`.
5. Cover the new screen shapes with a `tests/*.test.mjs` fixture.
