import base64
import bz2
import csv
import gzip
import itertools
import json
import lzma
import os
import re
import shutil
import sqlite3
import struct
import subprocess
import sys
import tarfile
import tempfile
import xml.etree.ElementTree as ET
import zipfile
import zlib
from urllib.parse import quote

LIMIT = 400000
FENCE = chr(96) * 3
path, hint = sys.argv[1], sys.argv[2]


def emit(markdown, image=None):
    if len(markdown) > LIMIT:
        markdown = markdown[:LIMIT] + "\n\n... (truncated)"
    doc = {"markdown": markdown}
    if image:
        doc["image"] = image
    sys.stdout.write(json.dumps(doc))
    sys.exit(0)


def human(n):
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{int(n)} {unit}" if unit == "B" else (f"{n:.1f} {unit}")
        n /= 1024.0


def cell(v):
    if isinstance(v, bytes):
        return f"<{len(v)} bytes>"
    s = "" if v is None else str(v)
    s = (
        s.replace("\\", "\\\\")
        .replace("|", "\\|")
        .replace("\r", " ")
        .replace("\n", " ")
    )
    return s if len(s) <= 120 else s[:119] + "..."


def table(header, rows, cols=30):
    header = list(header)[:cols]
    if not header:
        return ""
    lines = [
        "| " + " | ".join(cell(h) or " " for h in header) + " |",
        "|" + "---|" * len(header),
    ]
    for r in rows:
        r = (list(r) + [""] * len(header))[: len(header)]
        lines.append("| " + " | ".join(cell(v) for v in r) + " |")
    return "\n".join(lines)


def fence(text, lang=""):
    ticks = FENCE
    while ticks in text:
        ticks += chr(96)
    return ticks + lang + "\n" + text.rstrip("\n") + "\n" + ticks


def which(*names):
    for name in names:
        found = shutil.which(name)
        if found:
            return found
    return None


def run(argv, timeout=20):
    try:
        r = subprocess.run(
            argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout
        )
        return r.stdout if r.returncode == 0 else None
    except Exception:
        return None


def thumbnail(render, edge, markdown):
    # Remote exec base64-encodes the entire JSON response inside an 8 MiB envelope.
    available = 6 * 1024 * 1024 - 4096 - len(json.dumps(markdown[:LIMIT]))
    capacity = available // 4 * 3
    for size in (edge, int((capacity // 4) ** 0.5)):
        data = render(size)
        if not data:
            return None
        if len(data) <= capacity:
            return {"base64": base64.b64encode(data).decode("ascii"), "ext": "png"}
    return None


SIGNATURES = [
    (b"%PDF", "pdf"),
    (b"PK\x03\x04", "zip"),
    (b"PK\x05\x06", "zip"),
    (b"SQLite format 3\x00", "sqlite"),
    (b"\x1f\x8b", "gzip"),
    (b"BZh", "bz2"),
    (b"\xfd7zXZ\x00", "xz"),
    (b"7z\xbc\xaf\x27\x1c", "7-Zip archive"),
    (b"Rar!", "RAR archive"),
    (b"\x28\xb5\x2f\xfd", "Zstandard data"),
    (b"\x00asm", "WebAssembly module"),
    (b"\x7fELF", "ELF executable"),
    (b"MZ", "Windows executable"),
    (b"\xca\xfe\xba\xbe", "Java class or Mach-O"),
    (b"\xcf\xfa\xed\xfe", "Mach-O executable"),
    (b"OTTO", "font"),
    (b"\x00\x01\x00\x00", "font"),
    (b"true", "font"),
    (b"ttcf", "font"),
    (b"wOFF", "font"),
    (b"wOF2", "font"),
    (b"ID3", "media"),
    (b"OggS", "media"),
    (b"fLaC", "media"),
    (b"\x1aE\xdf\xa3", "media"),
]


def sniff(head):
    if head[4:8] == b"ftyp" or (
        head[:4] == b"RIFF" and head[8:12] in (b"WAVE", b"AVI ")
    ):
        return "media"
    if len(head) >= 262 and head[257:262] == b"ustar":
        return "tar"
    for sig, kind in SIGNATURES:
        if head.startswith(sig):
            return kind
    return None


def hexdump(label, data, size):
    rows = []
    for i in range(0, len(data), 16):
        chunk = data[i : i + 16]
        text = "".join(chr(b) if 32 <= b < 127 else "." for b in chunk)
        rows.append(f"{i:08x}  {chunk.hex(' '):47}  {text}")
    more = f"\n\nFirst {len(data)} bytes." if size > len(data) else ""
    return "**{}** · {}\n\n{}{}".format(
        label, human(size), fence("\n".join(rows)), more
    )


W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
S = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
PKG = "{http://schemas.openxmlformats.org/package/2006/relationships}"
ODF = "{urn:oasis:names:tc:opendocument:xmlns:text:1.0}"


def docx(z):
    root = ET.fromstring(z.read("word/document.xml"))
    out = []
    for p in root.iter(W + "p"):
        text = "".join(t.text or "" for t in p.iter(W + "t")).strip()
        if not text:
            continue
        style = p.find(W + "pPr/" + W + "pStyle")
        val = (style.get(W + "val") if style is not None else "") or ""
        m = re.match(r"(?i)heading\s*(\d)", val)
        if m:
            text = "#" * min(6, int(m.group(1)) + 1) + " " + text
        elif val.lower() == "title":
            text = "# " + text
        elif p.find(W + "pPr/" + W + "numPr") is not None:
            text = "- " + text
        out.append(text)
    return "**Word document**\n\n" + "\n\n".join(out)


def column(ref):
    n = 0
    for ch in ref or "":
        if not "A" <= ch <= "Z":
            break
        n = n * 26 + ord(ch) - 64
    return max(n - 1, 0)


def xlsx(z):
    names = set(z.namelist())
    shared = []
    if "xl/sharedStrings.xml" in names:
        for si in ET.fromstring(z.read("xl/sharedStrings.xml")).iter(S + "si"):
            shared.append("".join(t.text or "" for t in si.iter(S + "t")))
    sheets = [
        (s.get("name", ""), s.get(REL + "id"))
        for s in ET.fromstring(z.read("xl/workbook.xml")).iter(S + "sheet")
    ]
    targets = {}
    if "xl/_rels/workbook.xml.rels" in names:
        for r in ET.fromstring(z.read("xl/_rels/workbook.xml.rels")).iter(
            PKG + "Relationship"
        ):
            target = r.get("Target", "")
            targets[r.get("Id")] = (
                target.lstrip("/") if target.startswith("/") else "xl/" + target
            )
    out = ["**Excel workbook** · sheets: " + ", ".join(n for n, _ in sheets)]
    for name, rid in sheets[:3]:
        target = targets.get(rid)
        if target not in names:
            continue
        rows = []
        for _, el in ET.iterparse(z.open(target)):
            if el.tag != S + "row":
                continue
            values = {}
            for c in el.iter(S + "c"):
                kind, v = c.get("t"), c.find(S + "v")
                if kind == "s" and v is not None:
                    index = int(v.text or "-1")
                    value = shared[index] if 0 <= index < len(shared) else ""
                elif kind == "inlineStr":
                    value = "".join(t.text or "" for t in c.iter(S + "t"))
                elif kind == "b" and v is not None:
                    value = "TRUE" if v.text == "1" else "FALSE"
                else:
                    value = v.text if v is not None else ""
                values[column(c.get("r"))] = value
            el.clear()
            if values:
                rows.append(
                    [values.get(i, "") for i in range(min(max(values) + 1, 30))]
                )
            if len(rows) > 100:
                break
        width = max((len(r) for r in rows), default=0)
        out.append(
            "## "
            + name
            + "\n\n"
            + (
                table(rows[0] + [""] * (width - len(rows[0])), rows[1:100])
                if rows
                else "_Empty sheet_"
            )
        )
    return "\n\n".join(out)


def pptx(z):
    slides = sorted(
        (int(m.group(1)), n)
        for n in z.namelist()
        for m in [re.match(r"ppt/slides/slide(\d+)\.xml$", n)]
        if m
    )
    out = [f"**PowerPoint presentation** · {len(slides)} slides"]
    for number, name in slides[:100]:
        paras = [
            "".join(t.text or "" for t in p.iter(A + "t")).strip()
            for p in ET.fromstring(z.read(name)).iter(A + "p")
        ]
        out.append(f"## Slide {number}\n\n" + "\n\n".join(p for p in paras if p))
    return "\n\n".join(out)


def odf(z):
    root = ET.fromstring(z.read("content.xml"))
    out = []
    for el in root.iter():
        if el.tag in (ODF + "h", ODF + "p"):
            text = "".join(el.itertext()).strip()
            if text:
                out.append(("## " if el.tag == ODF + "h" else "") + text)
    return "**OpenDocument** ({})\n\n".format(
        z.read("mimetype").decode("ascii", "replace").split(".")[-1]
    ) + "\n\n".join(out)


def archive_zip():
    with zipfile.ZipFile(path) as z:
        names = set(z.namelist())
        if "word/document.xml" in names:
            emit(docx(z))
        if "xl/workbook.xml" in names:
            emit(xlsx(z))
        if any(n.startswith("ppt/slides/slide") for n in names):
            emit(pptx(z))
        if "content.xml" in names and "mimetype" in names:
            emit(odf(z))
        infos = z.infolist()
        rows = [
            (i.filename, "" if i.is_dir() else human(i.file_size)) for i in infos[:500]
        ]
        md = f"**ZIP archive** · {len(infos)} entries · {human(sum(i.file_size for i in infos))} unpacked\n\n"
        emit(
            md
            + table(["Name", "Size"], rows)
            + ("\n\nFirst 500 entries." if len(infos) > 500 else "")
        )


def archive_tar():
    rows, more = [], False
    with tarfile.open(path, "r|*") as t:
        for member in t:
            if len(rows) == 500:
                more = True
                break
            rows.append(
                (
                    member.name + ("/" if member.isdir() else ""),
                    "" if member.isdir() else human(member.size),
                )
            )
    emit(
        "**tar archive**\n\n"
        + table(["Name", "Size"], rows)
        + ("\n\nFirst 500 entries." if more else "")
    )


def compressed(kind):
    try:
        archive_tar()
    except (tarfile.TarError, EOFError, OSError):
        pass
    opener = {"gzip": gzip.open, "bz2": bz2.open, "xz": lzma.open}[kind]
    with opener(path) as f:
        data = f.read(256 * 1024)
    if b"\0" in data:
        emit(
            hexdump(
                f"Compressed binary ({kind}), unpacked start", data[:2048], len(data)
            )
        )
    emit(
        f"**{kind}-compressed text** · unpacked start\n\n"
        + fence(data.decode("utf-8", "replace"))
    )


def database():
    con = sqlite3.connect(
        "file:" + quote(os.path.abspath(path)) + "?mode=ro", uri=True, timeout=1
    )
    objects = con.execute(
        "select type, name, sql from sqlite_master where type in ('table', 'view') and name not like 'sqlite_%' order by type, name"
    ).fetchall()
    tables = sum(kind == "table" for kind, _, _ in objects)
    views = len(objects) - tables
    out = [
        f"**SQLite database** · {tables} table{'s' if tables != 1 else ''}, {views} view{'s' if views != 1 else ''}"
    ]
    for kind, name, sql in objects[:30]:
        try:
            cur = con.execute(
                'select * from "{}" limit 10'.format(name.replace('"', '""'))
            )
            rows = table([d[0] for d in cur.description], cur.fetchall())
        except sqlite3.Error as error:
            rows = f"_Cannot read rows: {cell(error)}_"
        out.append(
            "## {}{}\n\n{}\n\n{}".format(
                name,
                " (view)" if kind == "view" else "",
                fence(sql or "", "sql"),
                rows,
            )
        )
    if len(objects) > 30:
        out.append("First 30 tables and views; each shows its first 10 rows.")
    emit("\n\n".join(out))


def notebook():
    with open(path, encoding="utf-8") as f:
        nb = json.load(f)
    meta = nb.get("metadata", {})
    lang = (
        meta.get("language_info", {}).get("name")
        or meta.get("kernelspec", {}).get("language")
        or "python"
    )

    def text(v):
        return "".join(v) if isinstance(v, list) else str(v or "")

    out = []
    for c in nb.get("cells", []):
        src = text(c.get("source"))
        if c.get("cell_type") == "markdown":
            out.append(src)
        elif c.get("cell_type") == "code":
            out.append(fence(src, lang))
            for o in c.get("outputs", []):
                data = o.get("data", {})
                if o.get("output_type") == "stream":
                    body = text(o.get("text"))
                elif "text/plain" in data:
                    body = text(data["text/plain"])
                elif o.get("output_type") == "error":
                    body = o.get("ename", "") + ": " + o.get("evalue", "")
                else:
                    body = ""
                lines = body.splitlines()
                if body:
                    out.append(
                        fence(
                            "\n".join(lines[:40]) + ("\n..." if len(lines) > 40 else "")
                        )
                    )
                if any(k.startswith("image/") for k in data):
                    out.append("_[image output]_")
        else:
            out.append(fence(src))
    emit("\n\n".join(out))


def delimited(tsv):
    with open(path, newline="", encoding="utf-8-sig", errors="replace") as f:
        sample = f.read(65536)
        f.seek(0)
        delimiter = "\t"
        if not tsv:
            try:
                delimiter = csv.Sniffer().sniff(sample, ",;\t|").delimiter
            except csv.Error:
                delimiter = ","
        rows = list(itertools.islice(csv.reader(f, delimiter=delimiter), 201))
    if not rows:
        emit("_Empty file_")
    emit(
        table(rows[0], rows[1:200]) + ("\n\nFirst 200 rows." if len(rows) > 200 else "")
    )


PDF_TOKEN = re.compile(
    rb"\((?:\\[\s\S]|[^\\)])*\)|<[0-9A-Fa-f\s]*>|-?\d*\.?\d+|T[dDj*J]|'|\"|\[|\]"
)
ESCAPES = {b"n": b"\n", b"r": b"\r", b"t": b"\t", b"b": b"\b", b"f": b"\f"}


def pdf_string(tok):
    if tok[:1] == b"<":
        digits = re.sub(rb"\s", b"", tok[1:-1]).decode()
        raw = bytes.fromhex(digits + "0" * (len(digits) % 2))
    else:
        raw = re.sub(
            rb"\\([0-7]{1,3}|[\s\S])",
            lambda m: (
                bytes([int(m.group(1), 8) & 255])
                if m.group(1)[:1] in b"01234567"
                else ESCAPES.get(
                    m.group(1), b"" if m.group(1) in b"\r\n" else m.group(1)
                )
            ),
            tok[1:-1],
        )
    return (
        raw.decode("utf-16-be", "replace")
        if raw[:2] == b"\xfe\xff"
        else raw.decode("latin-1")
    )


def pdf_text(data):
    out, total = [], 0
    cursor, remaining = 0, 32 * 1024 * 1024
    stream = re.compile(rb"\bstream\r?\n")
    while remaining > 0:
        m = stream.search(data, cursor)
        if not m:
            break
        end = data.find(b"endstream", m.end())
        if end < 0:
            break
        obj = data.rfind(b"obj", cursor, m.start())
        head = data[obj + 3 if obj >= 0 else cursor : m.start()]
        cursor = end + len(b"endstream")
        if re.search(rb"/Subtype\s*/Image\b", head):
            continue
        raw = data[m.end() : end]
        if b"/FlateDecode" in head:
            try:
                raw = zlib.decompressobj().decompress(raw, remaining)
            except zlib.error:
                continue
        elif b"/Filter" in head:
            continue
        remaining -= len(raw)
        for block in re.finditer(rb"BT([\s\S]*?)ET", raw):
            line, pending = [], []
            for tok in PDF_TOKEN.findall(block.group(1)):
                if tok[:1] in (b"(", b"<"):
                    pending.append(pdf_string(tok))
                elif tok in (b"Tj", b"TJ", b"'", b'"'):
                    line.append("".join(pending))
                    pending = []
                    if tok in (b"'", b'"'):
                        line.append("\n")
                elif tok in (b"Td", b"TD", b"T*"):
                    line.append("\n")
                elif tok[:1].isdigit() or tok[:1] == b"-":
                    if pending and float(tok) < -200:
                        pending.append(" ")
            text = "".join(line).strip()
            if text:
                out.append(text)
                total += len(text)
        if total > 20000:
            break
    text = "\n".join(out)
    readable = sum(ch.isalnum() or ch.isspace() for ch in text)
    return text if text and readable / len(text) > 0.7 else ""


def pdf():
    with open(path, "rb") as f:
        data = f.read(32 * 1024 * 1024)
    pages = len(re.findall(rb"/Type\s*/Page(?![A-Za-z])", data))
    title = re.search(rb"/Title\s*(\((?:\\[\s\S]|[^\\)])*\)|<[0-9A-Fa-f\s]*>)", data)
    poppler, mupdf = which("pdftoppm"), which("mutool")

    def render(size):
        with tempfile.TemporaryDirectory() as tmp:
            page = os.path.join(tmp, "page")
            if poppler:
                result = run(
                    [
                        poppler,
                        "-png",
                        "-f",
                        "1",
                        "-l",
                        "1",
                        "-scale-to",
                        str(size),
                        "-singlefile",
                        path,
                        page,
                    ]
                )
            else:
                result = run(
                    [
                        mupdf,
                        "draw",
                        "-q",
                        "-w",
                        str(size),
                        "-h",
                        str(size),
                        "-o",
                        page + ".png",
                        path,
                        "1",
                    ]
                )
            if result is not None and os.path.exists(page + ".png"):
                with open(page + ".png", "rb") as f:
                    return f.read()
        return None

    out = [
        f"**PDF** · {pages} page{'' if pages == 1 else 's'} · {human(os.path.getsize(path))}"
    ]
    if title:
        out[0] += " · " + cell(pdf_string(title.group(1)))
    text = pdf_text(data)
    out.append(
        fence(text)
        if text
        else "_No extractable text (scanned pages or embedded font encodings)._"
    )
    image = None
    if poppler or mupdf:
        image = thumbnail(render, 1400, "\n\n".join(out))
        if not image:
            out.insert(1, "_Could not render the first page._")
    else:
        out.insert(
            1,
            "_Install poppler-utils (pdftoppm) or mupdf (mutool) on this machine to see the first page._",
        )
    emit("\n\n".join(out), image)


def media():
    probe, ffmpeg = which("ffprobe"), which("ffmpeg")
    size = os.path.getsize(path)
    if not probe:
        emit(
            f"**Media file** · {human(size)}\n\n_Install ffmpeg on this machine for duration, streams and a frame._"
        )
    info = json.loads(
        (
            run(
                [
                    probe,
                    "-v",
                    "error",
                    "-show_format",
                    "-show_streams",
                    "-of",
                    "json",
                    path,
                ]
            )
            or b"{}"
        ).decode("utf-8", "replace")
    )
    fmt, streams = info.get("format", {}), info.get("streams", [])
    duration = float(fmt.get("duration") or 0)
    lines = [
        "**{}** · {}{}".format(
            fmt.get("format_long_name") or "Media file",
            human(size),
            " · {}:{:02d}".format(*divmod(int(duration), 60)) if duration else "",
        )
    ]
    for key, value in sorted((fmt.get("tags") or {}).items()):
        if key.lower() in ("title", "artist", "album", "date", "genre", "comment"):
            lines.append(f"- **{key.capitalize()}:** {cell(value)}")
    for s in streams:
        kind = s.get("codec_type", "")
        if kind == "video":
            detail = "{}x{}".format(s.get("width"), s.get("height"))
            if s.get("disposition", {}).get("attached_pic"):
                detail += " cover art"
        elif kind == "audio":
            channels = s.get("channels")
            detail = f"{s.get('sample_rate')} Hz, {channels} channel{'' if channels == 1 else 's'}"
        else:
            detail = ""
        lines.append(
            "- {}: {} {}".format(kind or "stream", s.get("codec_name", ""), detail)
        )
    image = None
    markdown = "\n".join(lines)
    video = [s for s in streams if s.get("codec_type") == "video"]
    if ffmpeg and video:
        seek = (
            []
            if video[0].get("disposition", {}).get("attached_pic") or not duration
            else ["-ss", f"{min(1.0, duration / 2):.2f}"]
        )

        def render(size):
            return run(
                [ffmpeg, "-v", "error"]
                + seek
                + [
                    "-i",
                    path,
                    "-frames:v",
                    "1",
                    "-vf",
                    f"scale='min({size},iw)':'min({size},ih)':force_original_aspect_ratio=decrease",
                    "-pix_fmt",
                    "rgb24",
                    "-f",
                    "image2pipe",
                    "-c:v",
                    "png",
                    "-",
                ]
            )

        image = thumbnail(render, 1280, markdown)
    emit(markdown, image)


def sfnt(data, base=0):
    count = struct.unpack(">H", data[base + 4 : base + 6])[0]
    tables = {}
    for i in range(count):
        tag, _, offset, length = struct.unpack(
            ">4sIII", data[base + 12 + 16 * i : base + 28 + 16 * i]
        )
        tables[tag] = data[offset : offset + length]
    return tables


def woff(data):
    count = struct.unpack(">H", data[12:14])[0]
    tables = {}
    for i in range(count):
        tag, offset, comp, orig, _ = struct.unpack(
            ">4sIIII", data[44 + 20 * i : 64 + 20 * i]
        )
        raw = data[offset : offset + comp]
        tables[tag] = zlib.decompress(raw) if comp < orig else raw
    return tables


def font():
    with open(path, "rb") as f:
        data = f.read(64 * 1024 * 1024)
    sig = data[:4]
    if sig == b"wOF2":
        emit(
            f"**WOFF2 font** · {human(len(data))}\n\n_WOFF2 tables are Brotli-compressed; names are not shown._"
        )
    if sig == b"wOFF":
        tables, label = woff(data), "WOFF font"
    elif sig == b"ttcf":
        fonts = struct.unpack(">I", data[8:12])[0]
        tables, label = (
            sfnt(data, struct.unpack(">I", data[12:16])[0]),
            f"Font collection ({fonts} fonts)",
        )
    else:
        tables, label = (
            sfnt(data),
            "OpenType font (CFF)" if sig == b"OTTO" else "TrueType font",
        )
    names = {}
    table_ = tables.get(b"name", b"")
    if len(table_) >= 6:
        count, start = struct.unpack(">HH", table_[2:6])
        for i in range(count):
            platform, encoding, language, name_id, length, offset = struct.unpack(
                ">HHHHHH", table_[6 + 12 * i : 18 + 12 * i]
            )
            raw = table_[start + offset : start + offset + length]
            if platform == 3 and (name_id not in names or language == 0x409):
                names[name_id] = raw.decode("utf-16-be", "replace")
            elif platform == 1 and name_id not in names:
                names[name_id] = raw.decode("latin-1")
    glyphs = (
        struct.unpack(">H", tables[b"maxp"][4:6])[0]
        if len(tables.get(b"maxp", b"")) >= 6
        else None
    )
    lines = [f"**{label}** · {human(os.path.getsize(path))}"]
    for name_id, key in (
        (1, "Family"),
        (2, "Style"),
        (4, "Full name"),
        (5, "Version"),
        (0, "Copyright"),
        (13, "License"),
    ):
        if names.get(name_id):
            lines.append(f"- **{key}:** {cell(names[name_id])}")
    if glyphs:
        lines.append(f"- **Glyphs:** {glyphs}")
    emit("\n".join(lines))


def main():
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        head = f.read(4096)
    kind = hint if hint != "auto" else sniff(head)
    handlers = {
        "pdf": pdf,
        "zip": archive_zip,
        "tar": archive_tar,
        "sqlite": database,
        "notebook": notebook,
        "csv": lambda: delimited(False),
        "tsv": lambda: delimited(True),
        "media": media,
        "font": font,
        "gzip": lambda: compressed("gzip"),
        "bz2": lambda: compressed("bz2"),
        "xz": lambda: compressed("xz"),
    }
    if kind in handlers:
        try:
            handlers[kind]()
        except SystemExit:
            raise
        except Exception as e:
            emit(
                f"_Cannot read this file as {kind}: {cell(e)}_\n\n"
                + hexdump("Binary file", head[:1024], size)
            )
    emit(
        hexdump(
            kind if kind and kind not in handlers else "Binary file", head[:1024], size
        )
    )


main()
