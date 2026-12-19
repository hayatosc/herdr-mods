export const HEAD_BYTES = 512 * 1024;

// A UTF-8 sequence can start up to three bytes before the first excluded byte.
export const HEAD_SH = `[ -f "$1" ] || exit 1
size=$(wc -c < "$1") || exit 1
end=${HEAD_BYTES}
if [ "$size" -gt "$end" ]; then
  pos=$((end - 3))
  bytes=$(od -An -tu1 -j "$pos" -N 4 < "$1") || exit 1
  for byte in $bytes; do
    if [ "$byte" -lt 128 ] || [ "$byte" -gt 191 ]; then end=$pos; fi
    pos=$((pos + 1))
  done
fi
printf '%s %s\\n' "$size" "$end"
head -c "$end" < "$1"`;

export function parseHead(stdout: string) {
  const newline = stdout.indexOf("\n");
  const header = /^\s*(\d+)\s+(\d+)$/.exec(stdout.slice(0, newline));
  if (newline < 0 || !header) throw new Error("Invalid text preview header.");
  return { size: Number(header[1]), bytes: Number(header[2]), text: stdout.slice(newline + 1) };
}
