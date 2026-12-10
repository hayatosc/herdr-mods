// The code view highlights with syntect's default syntaxes, which have no
// TypeScript, TOML, Kotlin, Dockerfile and so on, and match a language by
// extension or name. Map the rest to the closest syntax it has, for machines
// without bat (see wantsBat). Extensions it
// knows (js, py, rs, go, c, cpp, cs, java, php, rb, lua, sh, sql, html, css,
// xml, yaml, json, md, tex, hs, ml, clj, erl, scala, pl, r, m, bat, diff, d,
// pas, tcl, dot, lisp, groovy, rst, properties, makefile, ...) pass through.
const EXTENSIONS = {
  ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", es6: "js", vue: "html", svelte: "html",
  astro: "html", xhtml: "html", hbs: "html", handlebars: "html", mustache: "html", ejs: "html", njk: "html",
  liquid: "html", jinja: "html", jinja2: "html", j2: "html", twig: "html", eex: "html", heex: "html", leex: "html",
  razor: "html", cshtml: "html",
  jsonc: "json", json5: "json", jsonl: "json", ndjson: "json", webmanifest: "json", "code-workspace": "json",
  tsbuildinfo: "json", map: "json", har: "json", geojson: "json", babelrc: "json", eslintrc: "json", prettierrc: "json",
  toml: "yaml", lock: "yaml", cff: "yaml",
  ini: "properties", cfg: "properties", conf: "properties", env: "properties", editorconfig: "properties",
  gitconfig: "properties", npmrc: "properties", desktop: "properties", service: "properties", inf: "properties",
  scss: "css", sass: "css", less: "css", styl: "css", stylus: "css", pcss: "css", postcss: "css",
  kt: "java", kts: "java", dart: "java", swift: "java", proto: "java", thrift: "java", avdl: "java", vala: "java",
  zig: "rs", odin: "rs", nim: "py", jl: "py", pyi: "py", pyx: "py", star: "py", bzl: "py", gd: "py",
  ex: "rb", exs: "rb", cr: "rb", gemspec: "rb", rake: "rb", podspec: "rb", ru: "rb", nix: "rb",
  ps1: "sh", psm1: "sh", psd1: "sh", fish: "sh", zsh: "sh", ksh: "sh", bash: "sh", ash: "sh", envrc: "sh",
  cmake: "sh", gitignore: "sh", dockerignore: "sh", npmignore: "sh", gitattributes: "sh", gitmodules: "properties",
  prettierignore: "sh", eslintignore: "sh", vercelignore: "sh", dockerfile: "sh", containerfile: "sh",
  tf: "js", tfvars: "js", hcl: "js", graphql: "js", gql: "js", prisma: "js", sol: "js", cue: "js", jsonnet: "js",
  libsonnet: "js", kdl: "js", qml: "js", gleam: "rs", ron: "rs", wgsl: "rs", glsl: "c", hlsl: "c", frag: "c",
  vert: "c", comp: "c", metal: "cpp", cu: "cpp", cuh: "cpp", ino: "cpp", ixx: "cpp", cppm: "cpp",
  fs: "ml", fsx: "ml", fsi: "ml", re: "ml", res: "ml", resi: "ml", elm: "hs", purs: "hs", idr: "hs", agda: "hs",
  xsd: "xml", xsl: "xml", xslt: "xml", plist: "xml", csproj: "xml", fsproj: "xml", vbproj: "xml", vcxproj: "xml",
  props: "xml", targets: "xml", xaml: "xml", axaml: "xml", resx: "xml", nuspec: "xml", wsdl: "xml", kml: "xml",
  gpx: "xml", rss: "xml", atom: "xml", svg: "xml", drawio: "xml", storyboard: "xml", xib: "xml", iml: "xml",
  mk: "makefile", mak: "makefile", just: "makefile", gradle: "groovy", jenkinsfile: "groovy", nf: "groovy",
  rkt: "lisp", scm: "lisp", ss: "lisp", el: "lisp", fnl: "lisp", janet: "lisp", hy: "lisp", luau: "lua",
  vb: "cs", vbs: "cs", bas: "cs", sv: "c", svh: "c", vhd: "pas", vhdl: "pas", ada: "pas", adb: "pas", ads: "pas",
  mdx: "md", markdown: "md", mdown: "md", rmd: "md", qmd: "md", adoc: "md", asciidoc: "md", org: "md",
  txt: "txt", log: "txt", out: "txt", csv: "txt", tsv: "txt",
};

const NAMES = {
  dockerfile: "sh", containerfile: "sh", makefile: "makefile", gnumakefile: "makefile", justfile: "makefile",
  "cmakelists.txt": "sh", gemfile: "rb", rakefile: "rb", vagrantfile: "rb", brewfile: "rb", podfile: "rb",
  fastfile: "rb", guardfile: "rb", capfile: "rb", jenkinsfile: "groovy", procfile: "yaml", pipfile: "yaml",
  ".bashrc": "sh", ".bash_profile": "sh", ".bash_aliases": "sh", ".zshrc": "sh", ".zprofile": "sh", ".zshenv": "sh",
  ".profile": "sh", ".envrc": "sh", pkgbuild: "sh", apkbuild: "sh", ".gitconfig": "properties",
  ".npmrc": "properties", ".editorconfig": "properties", ".gitmodules": "properties", ".tool-versions": "properties",
  "go.mod": "txt", "go.sum": "txt", "go.work": "txt", "yarn.lock": "yaml", "license": "txt", "copying": "txt",
  "codeowners": "sh", ".mailmap": "txt", "authorized_keys": "txt", "known_hosts": "txt", "ssh_config": "properties",
  ".vimrc": "txt", ".tmux.conf": "sh", ".inputrc": "sh",
};

// Herdr's syntaxes it has but gets wrong: JavaScript loses its place after
// JSX, and no theme key colors HTML or XML tag and attribute names.
const BAT_TOO = new Set(["js", "html", "htm", "xml"]);

/** Whether bat should color this file: Herdr's syntax for it is a stand-in or wrong. */
export function wantsBat(name) {
  const lower = name.slice(name.lastIndexOf("/") + 1).toLowerCase();
  const ext = lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : "";
  const language = languageFor(name);
  if (language === "txt" || language === "md") return false;
  return BAT_TOO.has(ext) || language !== ext;
}

/** The syntect token for a file name: its mapped or own extension, or "txt". */
export function languageFor(name) {
  const lower = name.slice(name.lastIndexOf("/") + 1).toLowerCase();
  if (Object.prototype.hasOwnProperty.call(NAMES, lower)) return NAMES[lower];
  if (/^\.env(\.|$)/.test(lower)) return "properties";
  if (/^(dockerfile|containerfile)\./.test(lower)) return "sh";
  const ext = lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : "";
  if (!ext) return "txt";
  return Object.prototype.hasOwnProperty.call(EXTENSIONS, ext) ? EXTENSIONS[ext] : ext;
}
