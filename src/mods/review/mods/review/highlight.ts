// A small line-at-a-time highlighter: keywords, strings, comments, numbers, types and calls.
// It keeps no state between lines, so a block comment's middle lines read as code.

const C_LIKE =
  "break case catch class const continue default do else enum export extends false finally for function if implements import in instanceof interface let new null return static super switch this throw true try typeof var void while yield async await of from as type public private protected readonly abstract override package struct impl fn mut pub use mod match loop where trait self Self crate dyn move ref unsafe go func defer chan map range select fallthrough nil val fun object when is init deinit guard extension protocol final virtual template typename namespace using sizeof goto register volatile extern inline char int long short float double bool unsigned signed auto";
export type Span = { text: string; kind: "keyword" | "string" | "comment" | "number" | "type" | "call" | null };
const LANGS: Record<string, { extensions: string; line?: string; block?: boolean; words: string }> = {
  c: {
    extensions: "js mjs cjs jsx ts tsx mts cts java c h cc cpp hpp cs go rs swift kt kts scala dart php zig svelte vue jsonc",
    line: "//",
    block: true,
    words: C_LIKE,
  },
  py: {
    extensions: "py pyi",
    line: "#",
    words:
      "and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case self",
  },
  rb: {
    extensions: "rb",
    line: "#",
    words:
      "alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield require attr_accessor attr_reader",
  },
  sh: {
    extensions: "sh bash zsh fish dockerfile",
    line: "#",
    words:
      "if then else elif fi case esac for while until do done in function return local export readonly set unset shift exit echo source declare true false",
  },
  conf: { extensions: "toml yaml yml ini cfg conf json", line: "#", words: "true false null yes no on off" },
  sql: {
    extensions: "sql",
    line: "--",
    block: true,
    words:
      "select from where and or not insert into values update set delete create table index view drop alter add join left right inner outer on group by order having limit offset as distinct union all null is in like between case when then else end primary key foreign references default",
  },
  lua: {
    extensions: "lua",
    line: "--",
    words: "and break do else elseif end false for function goto if in local nil not or repeat return then true until while",
  },
  css: { extensions: "css scss less", block: true, words: "important inherit initial unset none auto" },
};
const EXT = new Map<string, string>();
const WORDS = new Map<string, Set<string>>();
for (const [lang, spec] of Object.entries(LANGS)) {
  for (const ext of spec.extensions.split(" ")) EXT.set(ext, lang);
  WORDS.set(lang, new Set(spec.words.split(" ")));
}

export function languageOf(path: string | null) {
  const name = (path?.split("/").pop() ?? "").toLowerCase();
  if (name === "dockerfile" || name === "makefile" || name.startsWith(".env")) return "sh";
  const ext = name.includes(".") ? name.split(".").pop() : "";
  return ext ? (EXT.get(ext) ?? null) : null;
}

export function tokenize(text: string, lang: string | null): Span[] {
  const spec = lang && LANGS[lang],
    words = lang && WORDS.get(lang);
  if (!spec || !words || text.length > 2000) return [{ text, kind: null }];
  const spans: Span[] = [];
  let plain = "";
  const push = (t: string, kind: Span["kind"]) => {
    if (!t) return;
    if (kind === null) {
      plain += t;
      return;
    }
    if (plain) {
      spans.push({ text: plain, kind: null });
      plain = "";
    }
    spans.push({ text: t, kind });
  };
  let i = 0;
  while (i < text.length) {
    const ch = text.charAt(i),
      rest = text.slice(i);
    if (spec.line && rest.startsWith(spec.line)) {
      push(rest, "comment");
      break;
    }
    if (spec.block && rest.startsWith("/*")) {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      push(text.slice(i, stop), "comment");
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += text[j] === "\\" ? 2 : 1;
      push(text.slice(i, Math.min(text.length, j + 1)), "string");
      i = j + 1;
      continue;
    }
    const num = /^(0x[0-9a-fA-F_]+|\d[\d_]*(\.\d+)?([eE][+-]?\d+)?)/.exec(rest);
    if (num && !/[\w$]/.test(text[i - 1] ?? "")) {
      push(num[0], "number");
      i += num[0].length;
      continue;
    }
    const word = /^[A-Za-z_$][\w$]*/.exec(rest);
    if (word) {
      const w = word[0],
        after = text.slice(i + w.length).trimStart()[0];
      const kind = words.has(lang === "sql" ? w.toLowerCase() : w)
        ? "keyword"
        : after === "("
          ? "call"
          : /^[A-Z][a-z0-9]/.test(w) && lang !== "conf"
            ? "type"
            : null;
      push(w, kind);
      i += w.length;
      continue;
    }
    push(ch, null);
    i++;
  }
  if (plain) spans.push({ text: plain, kind: null });
  return spans;
}

export function sliceSpans(spans: Span[], start: number, end: number) {
  const out = [];
  let at = 0;
  for (const span of spans) {
    const from = Math.max(start, at),
      to = Math.min(end, at + span.text.length);
    if (from < to) out.push({ text: span.text.slice(from - at, to - at), kind: span.kind });
    at += span.text.length;
    if (at >= end) break;
  }
  return out;
}
