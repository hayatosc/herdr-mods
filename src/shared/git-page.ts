// hc embeds remote stdout as base64 inside Herdr's 8 MiB response.
export const REMOTE_PAGE_BYTES = 5 * 1024 * 1024;

export function gitPage(args: string[], machine: string | null, preview = false) {
  if (!machine) return args;
  return [
    "-c",
    `alias.herdr-page=!f() {
out=$(mktemp) || exit
trap 'rm -f "$out"' EXIT
git "$@" >"$out" || exit
head -c ${REMOTE_PAGE_BYTES} "$out"${
      preview
        ? `
if [ "$(wc -c < "$out")" -gt ${REMOTE_PAGE_BYTES} ]; then printf '\\n… diff truncated at 5 MiB\\n'; fi`
        : ""
    }
}; f`,
    "herdr-page",
    ...args,
  ];
}
