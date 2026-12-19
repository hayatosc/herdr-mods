import { isRecord } from "../../../../../shared/decode.ts";
import type { Storage } from "../core/types.ts";
import { mentionText, type Exec } from "./files.ts";

export type PastedImage = { name: string; width: number; height: number; preview?: false };
export const IMAGE_CACHE = "cache/agent-chat";
const namePattern = /^pasted-\d{13}-[a-z0-9]{8,24}\.png$/u;
const imagePrefix = "image.v1.";
const sentKey = (name: string) => imagePrefix + name;
const reference = "Attached image: ";
const WEEK = 7 * 86400000;

export function isPastedImage(image: unknown): image is PastedImage {
  if (!isRecord(image) || typeof image.name !== "string" || !namePattern.test(image.name)) return false;
  return (
    (image.preview === undefined || image.preview === false) &&
    [image.width, image.height].every((n) => typeof n === "number" && Number.isSafeInteger(n) && n > 0)
  );
}

export function sameImages(a?: PastedImage[], b?: PastedImage[]) {
  return (a?.length ?? 0) === (b?.length ?? 0) && (!a || a.every((img, i) => img.name === b?.[i]?.name));
}

export function thumbnail(name: string) {
  if (!namePattern.test(name)) throw new Error("Invalid clipboard image.");
  return IMAGE_CACHE + "/" + name.slice(0, -4) + "-thumb.png";
}

export function imageFile(home: string, name: string) {
  if (!namePattern.test(name)) throw new Error("Invalid clipboard image.");
  return home + "/" + IMAGE_CACHE + "/" + name;
}

export function imagePrompt(storage: Storage | null, agent: string | null, text: string, files: { image: PastedImage; path: string }[]) {
  const lines = files.map(({ image, path }) => {
    const line = agent === "claude" ? mentionText(path) : reference + path;
    try {
      storage?.setItem(sentKey(image.name), JSON.stringify({ image, line, sentAt: Date.now() }));
    } catch {
      return line;
    }
    return line;
  });
  // Claude uses Enter to accept the active file completion at the end of the editor.
  return (text ? text + "\n\n" : "") + lines.join("\n") + (agent === "claude" ? "\n" : "");
}

function savedImage(storage: Storage, name: string) {
  if (!namePattern.test(name)) return null;
  try {
    const saved: unknown = JSON.parse(storage.getItem(sentKey(name)) ?? "null");
    if (
      !isRecord(saved) ||
      typeof saved.line !== "string" ||
      typeof saved.sentAt !== "number" ||
      !isPastedImage(saved.image) ||
      saved.image.name !== name
    )
      return null;
    return { image: saved.image, line: saved.line, sentAt: saved.sentAt };
  } catch {
    return null;
  }
}

export function sentImages(storage: Storage | null, text: string) {
  const original = { text, images: [] as PastedImage[] };
  if (!storage || !text.includes("pasted-")) return original;
  const images: PastedImage[] = [];
  let end = text.endsWith("\n") ? text.length - 1 : text.length;
  while (end > 0) {
    const start = text.lastIndexOf("\n", end - 1) + 1;
    const line = text.slice(start, end);
    if (!line) break;
    const name = line.slice(Math.max(line.lastIndexOf("/"), line.lastIndexOf("\\")) + 1).replace(/"$/u, "");
    const saved = savedImage(storage, name);
    if (!saved || saved.line !== line) return original;
    images.push(saved.image);
    end = Math.max(0, start - 1);
  }
  if (!images.length) return original;
  return { text: text.slice(0, Math.max(0, end - 1)), images: images.reverse() };
}

type ImageStorage = Storage & { length: number; key(index: number): string | null };
type ImageFiles = { exists(file: string): Promise<boolean>; unlink(file: string): Promise<void> };

export async function pruneImages(home: string, storage: ImageStorage, fs: ImageFiles) {
  const cutoff = Date.now() - WEEK;
  const stale = new Set<string>();
  const drafts: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith("composer.v1.")) drafts.push(key);
    if (!key?.startsWith(imagePrefix)) continue;
    const name = key.slice(imagePrefix.length);
    if ((savedImage(storage, name)?.sentAt ?? Infinity) < cutoff) stale.add(name);
  }
  if (!stale.size) return;
  // A draft can outlive its tab and the process that created it.
  for (const key of drafts) {
    const raw = storage.getItem(key) ?? "";
    for (const match of raw.matchAll(/"name":"(pasted-[\w-]+\.png)"/gu)) if (match[1]) stale.delete(match[1]);
  }
  for (const name of stale) {
    await removeImage(home, name, fs.unlink);
    if (!(await fs.exists(imageFile(home, name))) && !(await fs.exists(home + "/" + thumbnail(name)))) storage.removeItem(sentKey(name));
  }
}

const noImage = "No image on the clipboard. Copy an image or drop a file here.";
const failed = "Could not paste the image. Copy it again or drop an image file here.";
const toolsMissing = "Pasting an image on Linux requires wl-paste or xclip.";
export const imageCommandError = "Remove the images before running a command.";
export const missingImage = "A pasted image is missing. Remove it or paste it again.";
export function isImageError(message: string | undefined) {
  return message === noImage || message === failed || message === toolsMissing || message === imageCommandError || message === missingImage;
}

// GPUI's paste_other event does not expose the bytes. Only a small preview is decoded by the view.
function windowsCapture(file: string, preview: string) {
  const literal = (s: string) => "'" + s.replaceAll("'", "''") + "'";
  return String.raw`$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$path = ${literal(file)}
$preview = ${literal(preview)}
[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path)) | Out-Null
$data = [Windows.Forms.Clipboard]::GetDataObject()
if ($null -eq $data) { exit 3 }
try {
  $stream = $data.GetData("PNG")
  if ($stream -is [IO.Stream]) {
    $stream.Position = 0
    $src = [Drawing.Image]::FromStream($stream)
  } elseif ($data.GetDataPresent([Windows.Forms.DataFormats]::Bitmap)) {
    $src = $data.GetData([Windows.Forms.DataFormats]::Bitmap)
  } elseif ($data.GetDataPresent([Windows.Forms.DataFormats]::FileDrop)) {
    $paths = $data.GetData([Windows.Forms.DataFormats]::FileDrop)
    if ($paths.Length -ne 1 -or $paths[0] -notmatch '\.(png|jpe?g|gif|bmp|tiff?)$') { exit 3 }
    $src = [Drawing.Image]::FromFile($paths[0])
  }
  if ($src -isnot [Drawing.Image]) { exit 3 }
  $src.Save($path,[Drawing.Imaging.ImageFormat]::Png)
  $factor = [Math]::Min(1.0, 160.0 / [Math]::Max($src.Width, $src.Height))
  $small = [Drawing.Bitmap]::new([Math]::Max(1,[int]($factor*$src.Width)), [Math]::Max(1,[int]($factor*$src.Height)))
  $g = [Drawing.Graphics]::FromImage($small)
  $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.DrawImage($src,0,0,$small.Width,$small.Height)
  $small.Save($preview,[Drawing.Imaging.ImageFormat]::Png)
  Write-Output "$($src.Width) $($src.Height)"
} finally {
  foreach ($item in @($g,$small,$src,$stream)) { if ($item -is [IDisposable]) { $item.Dispose() } }
}`;
}

const unixCapture = `set -eu
umask 077
out=$1
thumb=$2
mkdir -p "$(dirname "$out")"
if [ "$3" = macos ]; then
  osascript - "$out" <<'APPLESCRIPT' || exit 3
on run args
  set img to the clipboard as «class PNGf»
  set dest to open for access POSIX file (item 1 of args) with write permission
  try
    write img to dest
  on error
    close access dest
    error "Cannot write image"
  end try
  close access dest
end run
APPLESCRIPT
elif command -v wl-paste >/dev/null && wl-paste --no-newline --type image/png > "$out" 2>/dev/null; then :
elif command -v xclip >/dev/null; then
  xclip -selection clipboard -o -t image/png > "$out" 2>/dev/null || exit 3
elif command -v wl-paste >/dev/null; then exit 3
else exit 4
fi
set -- $(od -An -tu1 -N24 "$out")
[ "$#" = 24 ] && [ "$1 $2 $3 $4 $5 $6 $7 $8" = "137 80 78 71 13 10 26 10" ] || exit 3
shift 16
w=$(( ($1*65536+$2*256+$3)*256+$4 ))
h=$(( ($5*65536+$6*256+$7)*256+$8 ))
if command -v sips >/dev/null; then sips -Z 160 "$out" --out "$thumb" >/dev/null
elif command -v gdk-pixbuf-thumbnailer >/dev/null; then gdk-pixbuf-thumbnailer -s 160 "$out" "$thumb"
elif command -v magick >/dev/null; then magick "$out" -thumbnail 160x160 "$thumb"
elif command -v convert >/dev/null; then convert "$out" -thumbnail 160x160 "$thumb"
else printf '%s %s none\\n' "$w" "$h"; exit 0
fi
printf '%s %s\\n' "$w" "$h"`;

export async function captureClipboardImage(home: string, platform: string, run: Exec, remove: (file: string) => Promise<void>) {
  const name = "pasted-" + Date.now() + "-" + Math.random().toString(36).slice(2).padEnd(10, "0") + ".png";
  const path = imageFile(home, name),
    preview = home + "/" + thumbnail(name);
  let ready = false;
  try {
    const command = platform === "windows" ? "powershell.exe" : "sh";
    const args =
      platform === "windows"
        ? ["-NoProfile", "-NonInteractive", "-STA", "-Command", windowsCapture(path, preview)]
        : ["-c", unixCapture, "clipboard", path, preview, platform];
    const res = await run(command, args, { timeout: 12000 }).catch(() => null);
    if (!res) throw new Error(failed);
    if (res.code === 3) throw new Error(noImage);
    if (res.code === 4 && platform === "linux") throw new Error(toolsMissing);
    const parts = res.stdout.trim().split(/\s+/u);
    const noPreview = parts.length === 3 && parts[2] === "none";
    const image = { name, width: Number(parts[0]), height: Number(parts[1]), ...(noPreview && { preview: false as const }) };
    if (res.code || (!noPreview && parts.length !== 2) || !isPastedImage(image)) throw new Error(failed);
    ready = true;
    return image;
  } finally {
    if (!ready) await removeImage(home, name, remove);
  }
}

export async function removeImage(home: string, name: string, remove: (file: string) => Promise<void>) {
  const path = imageFile(home, name);
  await Promise.all([path, home + "/" + thumbnail(name)].map((file) => remove(file).catch(() => {})));
}
