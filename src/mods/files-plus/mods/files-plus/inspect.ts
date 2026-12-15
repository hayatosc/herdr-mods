// sh picks a Python 3 and passes INSPECT_PY as $0.
export const RUN_PY_SH = `for p in /usr/bin/python3 python3 python; do
  if command -v "$p" >/dev/null 2>&1; then exec "$p" -I -B -X utf8 -c "$0" "$@"; fi
done
echo "Python 3 is not installed on this machine" >&2
exit 127`;

const RICH = new Map(Object.entries({
  pdf: "pdf",
  zip: "zip", jar: "zip", war: "zip", ear: "zip", whl: "zip", apk: "zip", aab: "zip", epub: "zip", nupkg: "zip",
  vsix: "zip", xpi: "zip", crx: "zip", ipa: "zip", docx: "zip", docm: "zip", xlsx: "zip", xlsm: "zip", pptx: "zip",
  pptm: "zip", odt: "zip", ods: "zip", odp: "zip",
  tar: "tar", tgz: "gzip", gz: "gzip", tbz: "bz2", tbz2: "bz2", bz2: "bz2", txz: "xz", xz: "xz", lzma: "xz",
  db: "sqlite", sqlite: "sqlite", sqlite3: "sqlite", db3: "sqlite",
  ipynb: "notebook", csv: "csv", tsv: "tsv",
  mp3: "media", wav: "media", flac: "media", ogg: "media", oga: "media", opus: "media", m4a: "media", aac: "media",
  wma: "media", aif: "media", aiff: "media", mp4: "media", m4v: "media", mov: "media", mkv: "media", webm: "media",
  avi: "media", wmv: "media", flv: "media", mpg: "media", mpeg: "media", "3gp": "media",
  ttf: "font", otf: "font", ttc: "font", woff: "font", woff2: "font",
  exe: "auto", dll: "auto", so: "auto", dylib: "auto", o: "auto", a: "auto", lib: "auto", obj: "auto", wasm: "auto",
  class: "auto", pyc: "auto", bin: "auto", dat: "auto", iso: "auto", dmg: "auto", "7z": "auto", rar: "auto",
  zst: "auto", parquet: "auto", avro: "auto", deb: "auto", rpm: "auto", msi: "auto",
}));

/** The INSPECT_PY hint for a file name, or null when it previews as text or an image. */
export function inspectHint(ext: string) {
  return RICH.get(ext) ?? null;
}
