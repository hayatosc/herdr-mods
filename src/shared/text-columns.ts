export const wideGlyph =
  /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/u;
const wideGlyphs = new RegExp(wideGlyph.source, "gu");

export function displayColumns(text: string) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyphs) ?? []) if (glyph.length === 1) columns++;
  return columns;
}
