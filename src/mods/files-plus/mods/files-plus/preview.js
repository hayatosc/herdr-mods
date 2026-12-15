// What a file previews as, and the byte work behind image previews. No herdr imports, so tests can run it.
import { inspectHint } from "./inspect.ts";

const RASTER = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tif", "tiff"]);
const MARKDOWN = new Set(["md", "markdown", "mdx", "mdown", "rmd", "qmd"]);
const IMAGE_LIMIT = 16 * 1024 * 1024;

export const extensionOf = (name) => {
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
export function previewKind(name) {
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
[ -f "$f" ] || exit 3
set -- $(cksum < "$f")
printf '%s %s\\n' "$1" "$2"
[ "$2" -le ${IMAGE_LIMIT} ] || exit 4
base64 < "$f"`;

export function fetchPowerShell(path) {
  // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
  const quoted = "'" + path.replace(/['‘’‚‛]/g, "$&$&") + "'";
  return `& { param($p) $i = Get-Item -LiteralPath $p -ErrorAction Stop; "$($i.LastWriteTimeUtc.Ticks) $($i.Length)"; if ($i.Length -gt ${IMAGE_LIMIT}) { exit 4 }; [Convert]::ToBase64String([IO.File]::ReadAllBytes($i.FullName)) } ${quoted}`;
}

/** Splits FETCH_SH / fetchPowerShell output: `{ stamp, size, base64 }`. */
export function parseFetch(stdout) {
  const newline = stdout.indexOf("\n");
  const [stamp, size] = (newline < 0 ? stdout : stdout.slice(0, newline)).trim().split(/\s+/);
  return { stamp, size: Number(size), base64: newline < 0 ? "" : stdout.slice(newline + 1) };
}

const B64 = new Int16Array(128).fill(-1);
[..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].forEach((c, i) => {
  B64[c.charCodeAt(0)] = i;
});

export function decodeBase64(text) {
  const out = new Uint8Array(Math.floor((text.length * 3) / 4) + 3);
  let o = 0,
    acc = 0,
    bits = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const value = code < 128 ? B64[code] : -1;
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

const u16be = (b, i) => (b[i] << 8) | b[i + 1];
const u16le = (b, i) => b[i] | (b[i + 1] << 8);
const u32be = (b, i) => ((b[i] << 24) >>> 0) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
const i32le = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
const ascii = (b, i, n) => String.fromCharCode(...b.subarray(i, i + n));

/** The format and pixel size an image's header declares, or null. */
export function imageInfo(b) {
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 3) === "PNG") return { format: "PNG", width: u32be(b, 16), height: u32be(b, 20) };
  if (b.length >= 10 && ascii(b, 0, 4) === "GIF8") return { format: "GIF", width: u16le(b, 6), height: u16le(b, 8) };
  if (b.length >= 26 && ascii(b, 0, 2) === "BM") return { format: "BMP", width: Math.abs(i32le(b, 18)), height: Math.abs(i32le(b, 22)) };
  if (b.length >= 8 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0)
    return { format: "ICO", width: b[6] || 256, height: b[7] || 256 };
  if (b.length >= 30 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") {
    const chunk = ascii(b, 12, 4);
    if (chunk === "VP8 ") return { format: "WebP", width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
    if (chunk === "VP8L")
      return {
        format: "WebP",
        width: 1 + (((b[22] & 0x3f) << 8) | b[21]),
        height: 1 + (((b[24] & 0xf) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)),
      };
    if (chunk === "VP8X")
      return { format: "WebP", width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1];
      if (marker === 0xff) {
        i++;
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        i += 2;
        continue;
      }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: "JPEG", width: u16be(b, i + 7), height: u16be(b, i + 5) };
      }
      i += 2 + u16be(b, i + 2);
    }
    return { format: "JPEG", width: 0, height: 0 };
  }
  if (b.length >= 8 && (ascii(b, 0, 4) === "II*\0" || ascii(b, 0, 4) === "MM\0*")) return { format: "TIFF", width: 0, height: 0 };
  return null;
}

/** An SVG's intrinsic size from width/height, else its viewBox. */
export function svgInfo(bytes) {
  const head = ascii(bytes, 0, Math.min(bytes.length, 4096));
  const tag = head.match(/<svg\b[^>]*>/i)?.[0];
  if (!tag) return null;
  const attr = (name) => tag.match(new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, "i"))?.[1];
  const px = (value) => (/^\s*[\d.]+\s*(px)?\s*$/i.test(value ?? "") ? parseFloat(value) : 0);
  const box = attr("viewBox")
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const width = px(attr("width")) || (box?.length === 4 ? box[2] : 0);
  const height = px(attr("height")) || (box?.length === 4 ? box[3] : 0);
  return { format: "SVG", width, height };
}

/** The drawn size that fits `box`: raster images never grow, vectors fill the box. */
export function fitSize(info, box, vector = false) {
  if (!box || box.width <= 0 || box.height <= 0) return null;
  if (!info?.width || !info?.height) return { width: box.width, height: box.height };
  const scale = Math.min(box.width / info.width, box.height / info.height, vector ? Infinity : 1);
  return { width: Math.max(1, Math.round(info.width * scale)), height: Math.max(1, Math.round(info.height * scale)) };
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function hashKey(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16);
}
