// What a file previews as, and the byte work behind image previews. No herdr imports, so tests can run it.
import { inspectHint } from "./inspect.ts";
import { pathKey } from "../../../../shared/paths.ts";

const RASTER = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tif", "tiff"]);
const MARKDOWN = new Set(["md", "markdown", "mdx", "mdown", "rmd", "qmd"]);
const IMAGE_LIMIT = 16 * 1024 * 1024;
// Herdr caps exec output at 8 MiB, including base64 expansion and line breaks.
const IMAGE_CHUNK = 4 * 1024 * 1024;

export function previewChanged(file: string, paths: string[]) {
  const target = pathKey(file);
  return paths.some((path) => {
    const changed = pathKey(path).replace(/\/+$/, "");
    return target === changed || target.startsWith(changed + "/");
  });
}

export function formatJsonPreview(text: string) {
  const line = text.trimEnd();
  if (line.length >= 4000000 || /[\r\n]/.test(line)) return text;
  try {
    JSON.parse(line);
    // Re-serializing the parsed value rounds integers and discards duplicate keys.
    let indent = "";
    let output = "";
    for (const [token] of line.matchAll(/"(?:[^"\\]|\\.)*"|\{\s*\}|\[\s*\]|[{}[\],:]|[^\s{}[\],:"]+/g)) {
      if (token === "{" || token === "[") {
        indent += "  ";
        output += token + "\n" + indent;
      } else if (token === "}" || token === "]") {
        indent = indent.slice(2);
        output += "\n" + indent + token;
      } else if (token === ",") output += ",\n" + indent;
      else if (token === ":") output += ": ";
      else output += token;
      if (output.length > 4000000) return text;
    }
    return output;
  } catch {
    return text;
  }
}

export const extensionOf = (name: string) => {
  const base = name.slice(name.lastIndexOf("/") + 1);
  return base.includes(".") ? base.slice(base.lastIndexOf(".") + 1).toLowerCase() : "";
};

const HTML = new Set(["html", "htm", "xhtml"]);
// Rich previews whose source is text worth reading too.
const TEXT_SOURCE = new Set(["csv", "tsv", "notebook"]);

/**
 * How a file previews: `kind` is "image", "svg", "markdown", "html", "rich"
 * (INSPECT_PY's Markdown, with `hint`) or "text" (the code view). `source`
 * says whether a source view can be toggled.
 */
type PreviewKind =
  | { kind: "image" | "svg" | "markdown" | "html" | "text"; source: boolean }
  | { kind: "rich"; source: boolean; hint: string };
export function previewKind(name: string): PreviewKind {
  const ext = extensionOf(name);
  if (RASTER.has(ext)) return { kind: "image", source: false };
  if (ext === "svg") return { kind: "svg", source: true };
  if (MARKDOWN.has(ext)) return { kind: "markdown", source: true };
  if (HTML.has(ext)) return { kind: "html", source: true };
  const hint = inspectHint(ext);
  if (hint) return { kind: "rich", hint, source: TEXT_SOURCE.has(hint) };
  return { kind: "text", source: false };
}

// exec decodes output as UTF-8 text, so image bytes cross it as base64. The
// first line carries a stamp (checksum or write time) and the size.
export const FETCH_SH = `f=$1
n=\${2:-0}
[ -f "$f" ] || exit 3
set -- $(cksum < "$f")
printf '%s %s\\n' "$1" "$2"
[ "$2" -le ${IMAGE_LIMIT} ] || exit 4
dd if="$f" bs=65536 skip=$((n * ${IMAGE_CHUNK / 65536})) count=${IMAGE_CHUNK / 65536} | base64`;

// PowerShell treats curly single quotes as delimiters too.
const quotePath = (path: string) => "'" + path.replace(/['‘’‚‛]/g, "$&$&") + "'";

export function fetchPowerShell(path: string, index: number) {
  return `& { param($p)
$ErrorActionPreference = 'Stop'
if (!(Test-Path -LiteralPath $p -PathType Leaf)) { exit 3 }
$i = Get-Item -LiteralPath $p -Force
"$($i.LastWriteTimeUtc.Ticks) $($i.Length)"
if ($i.Length -gt ${IMAGE_LIMIT}) { exit 4 }
$r = [IO.BinaryReader]::new([IO.File]::OpenRead($i.FullName))
try {
  $r.BaseStream.Position = ${index * IMAGE_CHUNK}
  [Convert]::ToBase64String($r.ReadBytes(${IMAGE_CHUNK}))
} finally { $r.Dispose() }
} ${quotePath(path)}`;
}

export const APPEND_SH = `p=$1
case "$p" in /*) ;; *) p=$(wslpath -u -- "$p") || exit 1 ;; esac
cat "$p.part" >> "$p"`;

export function appendPowerShell(path: string) {
  return `& { param($p)
$ErrorActionPreference = 'Stop'
$file = [IO.File]::Open($p, 'Append')
try {
  $part = [IO.File]::OpenRead("$p.part")
  try { $part.CopyTo($file) } finally { $part.Dispose() }
} finally { $file.Dispose() }
} ${quotePath(path)}`;
}

/** Splits FETCH_SH / fetchPowerShell output: `{ stamp, size, base64 }`. */
export function parseFetch(stdout: string) {
  const newline = stdout.indexOf("\n");
  const [stamp = "", size] = (newline < 0 ? stdout : stdout.slice(0, newline)).trim().split(/\s+/);
  return { stamp, size: Number(size), base64: newline < 0 ? "" : stdout.slice(newline + 1) };
}

export async function readImage(fetch: (index: number) => Promise<{ code: number; stdout: string; stderr: string }>, live: () => boolean) {
  let image: { stamp: string; bytes: Uint8Array } | undefined;
  for (let index = 0; live(); index++) {
    const { code, stdout, stderr } = await fetch(index);
    if (!live()) return null;
    if (code === 3) throw new Error("This file is no longer available");
    const part = parseFetch(stdout);
    if (code === 4 && part.size > IMAGE_LIMIT) throw new Error(`Image exceeds the ${IMAGE_LIMIT / 1024 / 1024} MiB preview limit`);
    if (code !== 0) throw new Error((stderr || "Cannot read this file").trim());
    if (!part.stamp || !Number.isSafeInteger(part.size) || part.size < 0 || part.size > IMAGE_LIMIT) throw new Error("Invalid image size");
    image ??= { stamp: part.stamp, bytes: new Uint8Array(part.size) };
    if (part.stamp !== image.stamp || part.size !== image.bytes.length) throw new Error("Image changed while loading");
    const offset = index * IMAGE_CHUNK;
    const bytes = decodeBase64(part.base64);
    if (bytes.length !== Math.min(IMAGE_CHUNK, part.size - offset)) throw new Error("Incomplete image data");
    image.bytes.set(bytes, offset);
    if (offset + bytes.length === part.size) return image;
  }
  return null;
}

const B64 = new Int16Array(128).fill(-1);
[..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].forEach((c, i) => {
  B64[c.charCodeAt(0)] = i;
});

export function decodeBase64(text: string): Uint8Array {
  const codec: Uint8ArrayConstructor & { fromBase64?(text: string): Uint8Array } = Uint8Array;
  if (codec.fromBase64) return codec.fromBase64(text);
  const out = new Uint8Array(Math.floor((text.length * 3) / 4) + 3);
  let o = 0,
    acc = 0,
    bits = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const value = B64[code] ?? -1;
    if (value < 0) continue; // Line breaks and padding.
    acc = (acc << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return out.subarray(0, o);
}

interface Size {
  width: number;
  height: number;
}
type ImageInfo = Size & { format: string };
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));

/** The format and pixel size an image's header declares, or null. */
export function imageInfo(b: Uint8Array): ImageInfo | null {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 3) === "PNG")
    return { format: "PNG", width: view.getUint32(16), height: view.getUint32(20) };
  if (b.length >= 10 && ascii(b, 0, 4) === "GIF8")
    return { format: "GIF", width: view.getUint16(6, true), height: view.getUint16(8, true) };
  if (b.length >= 26 && ascii(b, 0, 2) === "BM")
    return { format: "BMP", width: Math.abs(view.getInt32(18, true)), height: Math.abs(view.getInt32(22, true)) };
  if (b.length >= 8 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0)
    return { format: "ICO", width: b[6] || 256, height: b[7] || 256 };
  if (b.length >= 25 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") {
    const chunk = ascii(b, 12, 4);
    if (chunk === "VP8 " && b.length >= 30)
      return { format: "WebP", width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    if (chunk === "VP8L")
      return {
        format: "WebP",
        width: 1 + (view.getUint32(21, true) & 0x3fff),
        height: 1 + ((view.getUint32(21, true) >>> 14) & 0x3fff),
      };
    if (chunk === "VP8X" && b.length >= 30)
      return { format: "WebP", width: 1 + (view.getUint32(24, true) & 0xffffff), height: 1 + (view.getUint32(26, true) >>> 8) };
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = view.getUint8(i + 1);
      if (marker === 0xff) {
        i++;
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        i += 2;
        continue;
      }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: "JPEG", width: view.getUint16(i + 7), height: view.getUint16(i + 5) };
      }
      i += 2 + view.getUint16(i + 2);
    }
    return { format: "JPEG", width: 0, height: 0 };
  }
  if (b.length >= 8 && (ascii(b, 0, 4) === "II*\0" || ascii(b, 0, 4) === "MM\0*")) return { format: "TIFF", width: 0, height: 0 };
  return null;
}

const SVG_HEADER = 4096;

/** An SVG's intrinsic size from width/height, else its viewBox. */
export function svgInfo(bytes: Uint8Array): ImageInfo | null {
  const head = ascii(bytes, 0, Math.min(bytes.length, SVG_HEADER));
  const tag = head.match(/<svg\b[^>]*>/i)?.[0];
  if (!tag) return null;
  const attr = (name: string) => tag.match(new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, "i"))?.[1];
  const px = (value = "") => (/^\s*[\d.]+\s*(px)?\s*$/i.test(value ?? "") ? parseFloat(value) : 0);
  const box = attr("viewBox")
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const width = px(attr("width")) || (box?.length === 4 ? (box[2] ?? 0) : 0);
  const height = px(attr("height")) || (box?.length === 4 ? (box[3] ?? 0) : 0);
  return { format: "SVG", width, height };
}

export function previewImageInfo(bytes: Uint8Array, vector: boolean) {
  const info = vector ? svgInfo(bytes) : imageInfo(bytes);
  if (!bytes.length) throw new Error("This image is empty");
  if (!info && (!vector || bytes.length <= SVG_HEADER)) throw new Error("Unrecognized image header");
  return info;
}

/** The drawn size that fits `box`: raster images never grow, vectors fill the box. */
export function fitSize(info: Size | null, box: Size | null, vector = false): Size | null {
  if (!box || box.width <= 0 || box.height <= 0) return null;
  if (!info?.width || !info?.height) return { width: box.width, height: box.height };
  const scale = Math.min(box.width / info.width, box.height / info.height, vector ? Infinity : 1);
  return { width: Math.max(1, Math.round(info.width * scale)), height: Math.max(1, Math.round(info.height * scale)) };
}

export function formatBytes(n: number) {
  if (!Number.isFinite(n)) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function hashKey(text: string) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16);
}
