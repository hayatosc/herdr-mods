export const TEXT_PART_SIZE = 8192;

export function* textParts(text: string, size: number) {
  let start = 0;
  while (text.length - start > size) {
    let end = start + size;
    const tail = text.slice(end - size / 2, end);
    const paragraph = tail.lastIndexOf("\n\n");
    const newline = tail.lastIndexOf("\n");
    const split = paragraph >= 0 ? paragraph + 1 : newline >= 0 ? newline : tail.lastIndexOf(" ");
    if (split >= 0) end -= tail.length - split - 1;
    if (text[end - 1] === "\r" && text[end] === "\n") end++;
    if (/[\uDC00-\uDFFF]/.test(text[end] ?? "")) end++;
    while (end < text.length && end < start + size + 128) {
      const next = String.fromCodePoint(text.codePointAt(end) ?? 0);
      if (text[end - 1] !== "\u200d" && !/[\u200d\p{M}\p{Emoji_Modifier}]/u.test(next)) break;
      end += next.length;
    }
    yield text.slice(start, end);
    start = end;
  }
  if (start < text.length) yield text.slice(start);
}

// TextView shapes the entire Markdown document, even if only its last line is visible.
export function* markdownParts(text: string, size = TEXT_PART_SIZE) {
  let fence = "";
  let opener = "";
  let start = 0;
  for (const chunk of textParts(text, size)) {
    yield opener + chunk;
    for (const match of chunk.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gm)) {
      if (!match.index && start && !/[\r\n]/.test(text[start - 1] ?? "")) continue;
      const mark = match[1] ?? "";
      const info = match[2]?.trim() ?? "";
      if (fence) {
        if (mark.startsWith(fence) && !info) fence = opener = "";
      } else if (mark.startsWith("~") || !info.includes("`")) {
        fence = mark;
        opener = mark + info.slice(0, 80).replace(/[\uD800-\uDBFF]$/u, "") + "\n";
      }
    }
    start += chunk.length;
  }
}

export function hasLongSpan(text: string, delimiter: string, limit: number) {
  let start = 0;
  while (text.length - start > limit) {
    const split = text.lastIndexOf(delimiter, start + limit);
    if (split < start) return true;
    start = split + delimiter.length;
  }
  return false;
}

export function markdownSections(text: string) {
  return hasLongSpan(text, "\n\n", 3 * TEXT_PART_SIZE) ? [...markdownParts(text, 4096)] : [text];
}
