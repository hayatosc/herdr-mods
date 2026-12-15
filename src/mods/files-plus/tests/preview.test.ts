import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FETCH_SH, decodeBase64, fitSize, imageInfo, parseFetch, previewKind, svgInfo } from "../mods/files-plus/preview.ts";
import { inspectHint } from "../mods/files-plus/inspect.ts";
const INSPECT_PY = readFileSync(new URL("../mods/files-plus/file_preview.py", import.meta.url), "utf8");
import { languageFor } from "../mods/files-plus/languages.ts";

const FIXTURES = String.raw`
import gzip, io, json, sqlite3, struct, sys, tarfile, wave, zipfile, zlib
d = sys.argv[1]
def z(name, files):
    with zipfile.ZipFile(f"{d}/{name}", "w") as f:
        for k, v in files.items():
            f.writestr(k, v)
z("a.zip", {"src/main.py": "print(1)\n", "README.md": "# hi\n"})
W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
z("doc.docx", {"word/document.xml": f'<w:document {W}><w:body>'
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Report</w:t></w:r></w:p>'
    '<w:p><w:r><w:t>Hello </w:t></w:r><w:r><w:t>world</w:t></w:r></w:p></w:body></w:document>'})
S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
z("book.xlsx", {
    "xl/workbook.xml": f'<workbook {S}><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/sharedStrings.xml": f'<sst {S}><si><t>name</t></si><si><t>score</t></si><si><t>ann</t></si></sst>',
    "xl/worksheets/sheet1.xml": f'<worksheet {S}><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
        '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>42</v></c></row></sheetData></worksheet>'})
A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
z("deck.pptx", {"ppt/slides/slide2.xml": f'<p {A}><a:p><a:r><a:t>Second</a:t></a:r></a:p></p>',
                "ppt/slides/slide1.xml": f'<p {A}><a:p><a:r><a:t>First</a:t></a:r></a:p></p>'})
z("text.odt", {"mimetype": "application/vnd.oasis.opendocument.text",
               "content.xml": '<d xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><text:h>Title</text:h><text:p>Body</text:p></d>'})
with tarfile.open(f"{d}/a.tar.gz", "w:gz") as t:
    data = b"hello"
    info = tarfile.TarInfo("dir/hello.txt"); info.size = len(data)
    t.addfile(info, io.BytesIO(data))
with gzip.open(f"{d}/notes.txt.gz", "wb") as f:
    f.write(b"compressed notes\n")
con = sqlite3.connect(f"{d}/app.db")
con.execute("create table users (id integer primary key, name text, avatar blob)")
con.execute("insert into users (name, avatar) values ('ann', x'0102')")
con.commit(); con.close()
json.dump({"metadata": {"language_info": {"name": "python"}}, "cells": [
    {"cell_type": "markdown", "source": ["# Notebook\n"]},
    {"cell_type": "code", "source": ["print('x')"], "outputs": [{"output_type": "stream", "text": ["x\n"]}]}]},
    open(f"{d}/nb.ipynb", "w"))
open(f"{d}/data.csv", "w").write("name;city\nann;Tokyo\nbob|x;Osaka\n")
open(f"{d}/data.tsv", "w").write("a\tb\n1\t2\n")
content = b"BT /F1 12 Tf 72 712 Td (Hello PDF) Tj 0 -14 Td [(Sec) -300 (ond)] TJ ET"
packed = zlib.compress(content)
head = (b"%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n"
    b"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n")
stream = b"4 0 obj << /Length " + str(len(packed)).encode() + b" /Filter /FlateDecode >>\nstream\n" + packed + b"\nendstream\nendobj\n"
tail = b"5 0 obj << /Title (My Paper) >> endobj\ntrailer << /Root 1 0 R /Info 5 0 R >>\n%%EOF\n"
open(f"{d}/doc.pdf", "wb").write(head + stream + tail)
name_records = [(3, 1, 0x409, 1, "Test Sans"), (3, 1, 0x409, 2, "Bold")]
strings = b"".join(s.encode("utf-16-be") for *_, s in name_records)
recs, off = b"", 0
for p, e, l, n, s in name_records:
    size = len(s.encode("utf-16-be")); recs += struct.pack(">HHHHHH", p, e, l, n, size, off); off += size
name = struct.pack(">HHH", 0, len(name_records), 6 + 12 * len(name_records)) + recs + strings
maxp = struct.pack(">IH", 0x00005000, 321)
tables = [(b"maxp", maxp), (b"name", name)]
offset = 12 + 16 * len(tables); body = b""; dirs = b""
for tag, data in tables:
    dirs += struct.pack(">4sIII", tag, 0, offset + len(body), len(data)); body += data + b"\0" * (-len(data) % 4)
open(f"{d}/font.ttf", "wb").write(struct.pack(">IHHHH", 0x00010000, len(tables), 0, 0, 0) + dirs + body)
with wave.open(f"{d}/tone.wav", "wb") as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(8000); w.writeframes(b"\0\0" * 800)
open(f"{d}/program.bin", "wb").write(b"\x7fELF" + bytes(range(60)))
`;

await describe("preview fixtures", () => {
  let dir: string;
  function inspect(name: string, hint: string | null) {
    assert.ok(hint);
    const r = spawnSync("python3", ["-I", "-B", "-X", "utf8", "-c", INSPECT_PY, join(dir, name), hint], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const result: unknown = JSON.parse(r.stdout);
    assert.ok(result && typeof result === "object" && "markdown" in result && typeof result.markdown === "string");
    return { markdown: result.markdown };
  }

  test.before(() => {
    dir = mkdtempSync(join(tmpdir(), "files-plus-preview-"));
    const r = spawnSync("python3", ["-I", "-c", FIXTURES, dir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  });
  test.after(() => rmSync(dir, { recursive: true, force: true }));

  void test("archives list their entries; compressed text shows its start", () => {
    const zip = inspect("a.zip", inspectHint("zip")).markdown;
    assert.match(zip, /ZIP archive.*2 entries/);
    assert.match(zip, /\| src\/main.py \| 9 B \|/);
    assert.match(inspect("a.tar.gz", inspectHint("gz")).markdown, /tar archive[\s\S]*dir\/hello.txt/);
    assert.match(inspect("notes.txt.gz", inspectHint("gz")).markdown, /compressed notes/);
  });

  void test("Office and OpenDocument files become readable Markdown", () => {
    assert.match(inspect("doc.docx", "zip").markdown, /## Report\n\nHello world/);
    const book = inspect("book.xlsx", "zip").markdown;
    assert.match(book, /sheets: Data/);
    assert.match(book, /\| name \| score \|\n\|---\|---\|\n\| ann \| 42 \|/);
    assert.match(inspect("deck.pptx", "zip").markdown, /2 slides\n\n## Slide 1\n\nFirst\n\n## Slide 2\n\nSecond/);
    assert.match(inspect("text.odt", "zip").markdown, /## Title\n\nBody/);
  });

  void test("databases, notebooks and delimited text render as tables and cells", () => {
    const db = inspect("app.db", "sqlite").markdown;
    assert.match(db, /## users/);
    assert.match(db, /\| 1 \| ann \| <2 bytes> \|/);
    const nb = inspect("nb.ipynb", "notebook").markdown;
    assert.match(nb, /# Notebook/);
    assert.match(nb, /```python\nprint\('x'\)\n```\n\n```\nx\n```/);
    assert.match(inspect("data.csv", "csv").markdown, /\| name \| city \|\n\|---\|---\|\n\| ann \| Tokyo \|\n\| bob\\\|x \| Osaka \|/);
    assert.match(inspect("data.tsv", "tsv").markdown, /\| a \| b \|/);
  });

  void test("PDFs report pages, title and text; fonts their names; binaries a hex dump", () => {
    const pdf = inspect("doc.pdf", "pdf");
    assert.match(pdf.markdown, /\*\*PDF\*\* · 1 page · .* · My Paper/);
    assert.match(pdf.markdown, /Hello PDF\nSec ond/);
    const font = inspect("font.ttf", "font").markdown;
    assert.match(font, /TrueType font/);
    assert.match(font, /\*\*Family:\*\* Test Sans/);
    assert.match(font, /\*\*Glyphs:\*\* 321/);
    const bin = inspect("program.bin", "auto").markdown;
    assert.match(bin, /\*\*ELF executable\*\*/);
    assert.match(bin, /00000000  7f 45 4c 46/);
  });

  void test("media shows streams through ffprobe, or says how to get them", () => {
    const media = inspect("tone.wav", "media").markdown;
    assert.match(media, /WAV|Install ffmpeg/);
  });

  void test("images cross exec as base64 with a stamp, and their headers give size and format", () => {
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452000002800000016808060000000000", "hex");
    writeFileSync(join(dir, "shot.png"), png);
    const r = spawnSync("sh", ["-c", FETCH_SH, "fetch", join(dir, "shot.png")], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const fetched = parseFetch(r.stdout);
    assert.equal(fetched.size, png.length);
    assert.ok(fetched.stamp);
    assert.deepEqual(Buffer.from(decodeBase64(fetched.base64)), png);
    assert.deepEqual(imageInfo(decodeBase64(fetched.base64)), { format: "PNG", width: 640, height: 360 });
    assert.equal(spawnSync("sh", ["-c", FETCH_SH, "fetch", join(dir, "missing.png")]).status, 3);

    const gif = Uint8Array.from([...Buffer.from("GIF89a"), 0x20, 0x01, 0x10, 0x00]);
    assert.deepEqual(imageInfo(gif), { format: "GIF", width: 288, height: 16 });
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0x01, 0xe0, 0x02, 0x80, 3, 0, 0, 0]);
    assert.deepEqual(imageInfo(jpeg), { format: "JPEG", width: 640, height: 480 });
    const webp = new Uint8Array(30);
    webp.set(Buffer.from("RIFF"), 0);
    webp.set(Buffer.from("WEBPVP8X"), 8);
    webp.set([99, 0, 0, 49, 0, 0], 24);
    assert.deepEqual(imageInfo(webp), { format: "WebP", width: 100, height: 50 });
    assert.deepEqual(svgInfo(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 12">')), {
      format: "SVG",
      width: 24,
      height: 12,
    });
    assert.equal(imageInfo(Uint8Array.from([1, 2, 3])), null);
  });
});
await test("base64 decoding ignores line breaks and padding", () => {
  const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 37) % 256));
  const wrapped = bytes.toString("base64").replace(/.{76}/g, "$&\n");
  assert.deepEqual(Buffer.from(decodeBase64(wrapped)), bytes);
  for (const n of [0, 1, 2, 3]) assert.deepEqual(Buffer.from(decodeBase64(bytes.subarray(0, n).toString("base64"))), bytes.subarray(0, n));
});

await test("images fit their box: raster images never grow, vectors fill it", () => {
  assert.deepEqual(fitSize({ width: 2000, height: 1000 }, { width: 400, height: 400 }), { width: 400, height: 200 });
  assert.deepEqual(fitSize({ width: 100, height: 50 }, { width: 400, height: 400 }), { width: 100, height: 50 });
  assert.deepEqual(fitSize({ width: 24, height: 24 }, { width: 300, height: 200 }, true), { width: 200, height: 200 });
  assert.deepEqual(fitSize({ width: 1600, height: 900 }, { width: 320, height: Infinity }), { width: 320, height: 180 });
  assert.equal(fitSize({ width: 10, height: 10 }, null), null);
});

await test("every file previews somewhere, and code uses a syntax Herdr's highlighter has", () => {
  const kind = (name: string) => previewKind(name).kind;
  for (const name of ["a.png", "b.JPG", "c.webp", "d.ico"]) assert.equal(kind(name), "image");
  assert.equal(kind("logo.svg"), "svg");
  assert.equal(kind("README.md"), "markdown");
  assert.equal(kind("index.html"), "html");
  for (const name of ["paper.pdf", "x.xlsx", "x.docx", "a.zip", "a.tgz", "app.db", "nb.ipynb", "t.csv", "v.mp4", "f.woff2", "a.wasm"]) {
    assert.equal(kind(name), "rich", name);
  }
  assert.equal(kind("main.ts"), "text");
  for (const [name, language] of [
    ["main.ts", "js"],
    ["App.tsx", "js"],
    ["Cargo.toml", "yaml"],
    ["Dockerfile", "sh"],
    ["Makefile", "makefile"],
    [".env.local", "properties"],
    ["build.gradle.kts", "java"],
    ["x.scss", "css"],
    ["page.vue", "html"],
    ["main.rs", "rs"],
    ["notes", "txt"],
    ["Gemfile", "rb"],
    ["tsconfig.json", "json"],
  ] as const) {
    assert.equal(languageFor(name), language, name);
  }
});

await test("the preview program parses as Python", () => {
  const r = spawnSync("python3", ["-I", "-c", "import ast, sys; ast.parse(sys.stdin.read())"], { input: INSPECT_PY, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});
