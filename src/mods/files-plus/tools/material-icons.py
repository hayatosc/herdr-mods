"""Vendor a subset of Material Icon Theme icons into the files-plus mod.

Usage: python src/mods/files-plus/tools/material-icons.py <extracted material-icon-theme package>

Download the package tarball listed at https://registry.npmjs.org/material-icon-theme/latest
(`dist.tarball`) and extract it. The full set is over 5 MB, so only icons for
the names below are copied.
"""

import json
import re
import shutil
import sys
from pathlib import Path

MOD = Path(__file__).resolve().parent.parent / "mods" / "files-plus"
OUT_DIR = MOD / "material"
OUT_JS = MOD / "material-icons.js"

EXTENSIONS = """
js mjs cjs jsx ts tsx mts cts d.ts json jsonc json5 md mdx markdown txt rst yml yaml toml ini cfg conf env
lock html htm css scss sass less styl vue svelte astro py pyi pyc ipynb rb erb go mod rs java class jar kt kts
swift m mm c h cpp cc cxx hpp hh cs fs fsx vb php lua luau sh bash zsh fish ps1 psm1 bat cmd sql prisma
graphql gql proto xml xsd svg png jpg jpeg gif webp avif ico bmp tiff psd fig pdf doc docx xls xlsx csv tsv
ppt pptx zip gz tgz tar 7z rar xz zst bz2 wasm log tex bib r rmd dart ex exs erl hrl hs ml mli clj cljs edn
scala sbt zig nim jl vim el nix tf tfvars hcl gradle groovy pem key crt cer pub diff patch woff woff2 ttf otf
eot mp3 wav flac ogg mp4 mov mkv webm avi http rest drawio mermaid mmd tsbuildinfo map min.js min.css
test.ts test.js spec.ts spec.js test.tsx spec.tsx test.mjs d.mts stories.tsx code-workspace sln csproj
editorconfig gitignore gitattributes dockerignore npmrc nvmrc env.example env.local svelte.ts vue.ts
cue kdl ron hjson jsonl ndjson sqlite db parquet patch.ts license gpg asc lnk url desktop service plist
""".split()

FILE_NAMES = """
package.json package-lock.json pnpm-lock.yaml pnpm-workspace.yaml yarn.lock bun.lockb bun.lock deno.json
deno.jsonc deno.lock tsconfig.json jsconfig.json .gitignore .gitattributes .gitmodules .gitkeep .editorconfig
.prettierrc .prettierrc.json .prettierignore .eslintrc .eslintrc.json .eslintrc.js eslint.config.js
eslint.config.mjs .npmrc .nvmrc .node-version .python-version .env .env.local .env.example .envrc readme.md
readme readme.txt license license.md license.txt changelog.md changelog contributing.md code_of_conduct.md
security.md agents.md claude.md gemini.md dockerfile containerfile docker-compose.yml docker-compose.yaml
compose.yml compose.yaml .dockerignore makefile gnumakefile cmakelists.txt justfile procfile cargo.toml
cargo.lock rust-toolchain.toml go.mod go.sum go.work pyproject.toml requirements.txt setup.py setup.cfg
pipfile pipfile.lock poetry.lock uv.lock .tool-versions mise.toml .mise.toml mise.lock vite.config.ts
vite.config.js vite.config.mjs vitest.config.ts vitest.config.js next.config.js next.config.mjs
next.config.ts nuxt.config.ts svelte.config.js astro.config.mjs tailwind.config.js tailwind.config.ts
postcss.config.js postcss.config.mjs biome.json biome.jsonc .babelrc babel.config.js webpack.config.js
rollup.config.js jest.config.js jest.config.ts playwright.config.ts turbo.json nx.json lerna.json
renovate.json .renovaterc dependabot.yml codeowners .mailmap gemfile gemfile.lock rakefile build.gradle
build.gradle.kts settings.gradle pom.xml flake.nix flake.lock default.nix shell.nix .vimrc .zshrc .bashrc
.profile vercel.json netlify.toml wrangler.toml firebase.json .clang-format .clangd .stylelintrc
robots.txt favicon.ico manifest.json .htaccess nginx.conf ssh_config known_hosts authorized_keys
.npmignore .vscodeignore .terraform.lock.hcl todo.md mod.json keys.json recipe.md architecture.md
""".split()

FOLDERS = """
src source sources lib libs test tests __tests__ spec specs e2e docs doc documentation scripts script bin
build dist out output target public static assets asset images image img icons icon fonts media audio video
config configs configuration settings .github .gitlab .vscode .idea .claude .cursor .devcontainer
node_modules vendor packages components component hooks utils util helpers helper types typings @types
styles style css sass scss api apis server client app apps pages page routes router views view models model
services service tools tool templates template layouts layout mods plugins plugin examples example
fixtures fixture mocks mock .git ci .circleci migrations migration database db data i18n locales locale lang
.husky logs log temp tmp .cache cache coverage benchmarks benchmark android ios web desktop mobile shared
common core internal pkg cmd middleware middlewares store stores context contexts providers provider
controllers controller interfaces interface schemas schema shaders kubernetes k8s docker terraform
ansible .terraform environments env .venv venv __pycache__ .pytest_cache python javascript typescript
rust go java src-tauri .next .nuxt .svelte-kit .turbo security auth admin content posts blog wiki
include includes resources res themes theme animations animation workflows workflow agents agent prompts
skills memory .mise .direnv
""".split()

# Material Icon Theme resolves these through VS Code language ids, not extensions.
LANGUAGE_IDS = {
    "py": "python", "pyi": "python", "js": "javascript", "mjs": "javascript", "cjs": "javascript",
    "jsx": "javascriptreact", "ts": "typescript", "mts": "typescript", "cts": "typescript",
    "tsx": "typescriptreact", "json": "json", "jsonc": "jsonc", "md": "markdown", "markdown": "markdown",
    "html": "html", "htm": "html", "css": "css", "scss": "scss", "sass": "sass", "less": "less",
    "yml": "yaml", "yaml": "yaml", "xml": "xml", "xsd": "xml", "sh": "shellscript", "bash": "shellscript",
    "zsh": "shellscript", "fish": "shellscript", "ps1": "powershell", "psm1": "powershell", "bat": "bat",
    "cmd": "bat", "rb": "ruby", "go": "go", "rs": "rust", "java": "java", "c": "c", "h": "c", "cpp": "cpp",
    "cc": "cpp", "cxx": "cpp", "hpp": "cpp", "hh": "cpp", "cs": "csharp", "fs": "fsharp", "fsx": "fsharp",
    "php": "php", "lua": "lua", "sql": "sql", "swift": "swift", "kt": "kotlin", "kts": "kotlin",
    "dart": "dart", "r": "r", "pl": "perl", "vb": "vb", "txt": "plaintext", "ini": "ini", "diff": "diff",
    "patch": "diff", "tex": "latex", "bib": "bibtex", "clj": "clojure", "groovy": "groovy",
    "hs": "haskell", "jl": "julia", "ml": "ocaml", "scala": "scala", "vue": "vue", "svelte": "svelte",
    "dockerfile": "dockerfile", "makefile": "makefile", "toml": "toml", "ipynb": "jupyter",
}


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    package = Path(sys.argv[1])
    manifest = json.loads((package / "dist" / "material-icons.json").read_text())
    version = json.loads((package / "package.json").read_text())["version"]
    light = manifest.get("light", {})
    used = {manifest["file"], manifest["folder"], manifest["folderExpanded"]}

    def pick(table, names):
        out = {}
        for name in names:
            icon = table.get(name)
            if icon:
                out[name] = icon
                used.add(icon)
        return out

    extensions = pick(manifest["fileExtensions"], EXTENSIONS)
    for ext, lang in LANGUAGE_IDS.items():
        icon = manifest["languageIds"].get(lang)
        if icon and ext not in extensions:
            extensions[ext] = icon
            used.add(icon)
    names = pick(manifest["fileNames"], FILE_NAMES)
    folders = pick(manifest["folderNames"], FOLDERS)
    open_folders = pick(manifest["folderNamesExpanded"], FOLDERS)

    # Light themes swap some icons for darker variants (`<icon>_light`).
    light_icons = {}
    for section in ("fileExtensions", "fileNames", "folderNames", "folderNamesExpanded"):
        for key, icon in light.get(section, {}).items():
            base = icon[: -len("_light")] if icon.endswith("_light") else None
            if base in used:
                light_icons[base] = icon
    for key in ("file", "folder", "folderExpanded"):
        icon = light.get(key)
        if icon and icon.endswith("_light"):
            light_icons[icon[: -len("_light")]] = icon

    if OUT_DIR.exists():
        shutil.rmtree(OUT_DIR)
    OUT_DIR.mkdir(parents=True)
    definitions = manifest["iconDefinitions"]
    for icon in sorted(used | set(light_icons.values())):
        source = (package / "dist" / definitions[icon]["iconPath"]).resolve()
        if not source.is_relative_to(package.resolve()) or source.suffix != ".svg":
            sys.exit(f"unexpected icon path for {icon}: {source}")
        text = source.read_text()
        if re.search(r"<script|on\w+=|href=\"(?!#)", text, re.I):
            sys.exit(f"refusing icon with active content: {icon}")
        (OUT_DIR / f"{icon}.svg").write_text(text)
    shutil.copy(package / "LICENSE", OUT_DIR / "LICENSE")

    def table(name, value):
        body = json.dumps(dict(sorted(value.items())), indent=0, separators=(",", ": "))
        return f"export const {name} = {body};\n"

    OUT_JS.write_text(
        f"// Generated by src/mods/files-plus/tools/material-icons.py from material-icon-theme {version} (MIT).\n"
        "// Do not edit; rerun the script.\n"
        f"export const DEFAULTS = {json.dumps({'file': manifest['file'], 'folder': manifest['folder'], 'folderOpen': manifest['folderExpanded']})};\n"
        + table("EXTENSIONS", extensions)
        + table("FILE_NAMES", names)
        + table("FOLDERS", folders)
        + table("FOLDERS_OPEN", open_folders)
        + table("LIGHT", light_icons)
    )
    print(f"{len(used | set(light_icons.values()))} icons, {len(extensions)} extensions, "
          f"{len(names)} file names, {len(folders)} folders -> {OUT_DIR}")


if __name__ == "__main__":
    main()
