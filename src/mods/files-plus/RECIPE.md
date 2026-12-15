# Files Plus

Herdr's Files panel with Material Icon Theme icons, previews for images,
documents, archives, data and media beside the tree, dimmed Git-ignored
entries and path actions.

## Install and use

```sh
mise run deploy files-plus
mise run check files-plus
```

The mod has no place of its own (`"place": "none"`). The Agent Chat layout
uses it already. For another layout, clone it (`herdr-app do layout.clone
'{"name":"main","as":"my-layout"}'`) and change the Files block's
`"mod": "files"` to `"mod": "files-plus"`. `"props": { "bare": true }` works as
in Herdr's panel.

- **Browse.** The tree follows the focused pane's folder; for a mod pane,
  the folder it publishes under the shared key `pane.folders`
  (`{ [pane]: { cwd, on } }`, e.g. the Review mod's repository), else the
  space's folder. Click a folder to
  expand it and a file to preview it read-only. The preview opens below the
  tree, or beside it when the panel is at least 640 px wide; its × closes it.
- **Previews.** Every file shows something:

  | Files | Preview |
  | --- | --- |
  | PNG, JPEG, GIF, WebP, BMP, ICO, TIFF | The image, fitted, with its size and format |
  | SVG | The image; `<>` shows the source |
  | Markdown | Rendered; `<>` shows the source |
  | HTML | The source; the eye renders it |
  | PDF | Page count, title and text; the first page when `pdftoppm` or `mutool` is installed |
  | Word, Excel, PowerPoint, OpenDocument | Headings and text, the first sheets as tables, slide text |
  | ZIP, JAR, wheel, tar, `.tgz`, `.gz`, `.bz2`, `.xz` | The entries, or the start of a compressed text |
  | SQLite | Each table's schema and first rows |
  | Jupyter notebooks, CSV, TSV | Cells with outputs, tables |
  | Audio and video | Format, length, streams and tags, and a frame or cover art, with ffmpeg |
  | Fonts | Family, style, version and glyph count |
  | Other binaries | The detected type and a hex dump |
  | Code and text | Highlighted; a minified JSON file is formatted. Languages Herdr can't color (TS, TSX, Vue, Svelte, TOML, ...) are colored by bat when it is installed, with a plain-text toggle for selecting |

  Files over 1 MiB show their first 512 KB.
- **Ignored files.** Entries Git ignores are dimmed. The eye button in the
  header hides them, and the choice is remembered.
- **Copy a path.** Hover a row, or use the preview header, and click the copy
  button for the absolute path.
- **Add to Agent Chat.** While the Agent Chat layout shows a conversation, the
  same places show @, which adds the path to its message box as an `@`
  reference relative to the conversation's folder.

## How to rebuild it

Start from `herdr-app do mod.clone '{"name":"files","as":"files-plus"}'`.
Herdr's panel lists each expanded folder with its own process and then runs
`git rev-parse`; every process the app starts costs 150–250 ms, more under
WSL. `listing.ts` holds one `sh` script that lists every expanded folder,
finds the repository and pipes the listed paths to `git check-ignore -z
--stdin`, so a refresh costs one process plus the shared `git status` scan
(kept on the shipped panels' `herdr.repoStatus.v2` key and arguments, so
Files and Changes still share it). Windows without WSL falls back to the
shipped PowerShell listing, without ignore information.

Icons are full-color `image()` SVGs from [Material Icon
Theme](https://github.com/material-extensions/vscode-material-icon-theme)
(MIT, `mods/files-plus/material/LICENSE`). They are not in the repository:
`mise run deploy` runs `scripts/material-icons.py`, which writes them into
the Git-ignored `material/` (see "Update the icons"). `icons.ts` matches file names
first, then the longest extension (`test.ts` before `ts`), and swaps light
variants on light themes. The action icons are from Lucide (ISC).

The Agent Chat handoff uses two shared keys that the chat owns:
`agent-chat.chat` (the conversation it shows; the @ button appears only while
it names a live terminal) and `agent-chat.mention` (a request with an
absolute path and a time). See `src/mods/agent-chat/ARCHITECTURE.md`.

## Previews

`previewKind` (`preview.js`) chooses the view by extension. The code view is
Herdr's `Editor`, which highlights with syntect's default syntaxes: it has no
TypeScript, TOML, Kotlin or Dockerfile, so `languages.ts` maps those to the
closest syntax it has (TOML to YAML, Kotlin to Java, ...).

That mapping is only a stand-in, and two gaps can't be mapped away:
syntect's JavaScript has no TypeScript or JSX and colors the rest of the file
wrongly after either, and no `syntax` key colors HTML or XML tag and attribute
names. A mod can't add syntaxes to Herdr, so for those files (`wantsBat` in
`languages.ts`) the panel runs [bat](https://github.com/sharkdp/bat), whose
syntect build carries the missing syntaxes, on the machine that holds the
file. `BAT_SH` (`bat.ts`) looks for bat on `PATH`, where mise, cargo, Nix and
Homebrew install it, then asks a login shell, since Herdr runs commands
without the person's shell setup. bat's `base16` theme writes the 16 terminal
colors; `parseAnsi` turns them into `theme()` keys, and the rows are drawn in
a virtual list as Herdr's Changes panel draws a diff. Those rows can't be
selected, so the header's cursor button switches to an uncolored `Editor`.
Without bat, when bat doesn't know the language, or with a line over 2,000
columns (minified), the file opens in the `Editor` with the mapped syntax.

`image()` reads only under the app home, so an image is read on the machine
that holds it as base64 (`FETCH_SH`; `exec` output is text), decoded and
written to `<app home>/cache/files-plus/`. Files older than a day are removed
when the panel starts; a copy removes its own when it closes.

Documents, archives, data, media and fonts go through `INSPECT_PY`
(`file_preview.py`), a standard-library Python program that prints Markdown and,
for PDFs and media, a PNG. Herdr wraps another command around argv when it
launches WSL, so the program is written to `~/.cache/herdr-files-plus/` on
that machine once per version, in chunks, and run from there. Without Python 3
these files show an error instead. pdftoppm, mutool and ffmpeg are used when
installed.

## Update the icons

`scripts/material-icons.py` pins material-icon-theme's npm package (version
and integrity hash), downloads it once into `~/.cache/herdr-mods/`, and
writes only the icons for common names (the full set is over 5 MB) into
`material/` of both `mods/files-plus/` and the Review mod's `mods/review/`.
`mise run deploy` and `mise run test` run it; a stamp skips the work until the
version or the script changes. It also rewrites `material-icons.js`, which is
kept in the repository and comes out the same unless the lists changed.

To change the names or the version, edit the lists or `VERSION` and
`INTEGRITY` (the registry's `dist.integrity`) in the script, then run
`python scripts/material-icons.py` and commit `material-icons.js`.

## Verify

```sh
mise run test
mise run check files-plus
```

`tests/files-plus.test.mjs` runs the listing script against a temporary Git
repository and checks that every icon the mapping names was written.
`tests/bat.test.mjs` checks the ANSI parsing and which files go to bat, and
runs `BAT_SH` on TSX and Vue files when bat is installed.
`tests/preview.test.mjs` builds real ZIP, Office, SQLite, notebook, CSV, PDF,
font, WAV and ELF files and runs `INSPECT_PY` on them, and checks image
headers, base64 transport and the syntax mapping.
