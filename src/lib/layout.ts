export interface OcrLine {
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const SENTENCE_END = /[.!?:"'”’)…]$/;

/** A bullet symbol starting a line ("*" and dashes also start dialogue and asides, so they only count beside other items). */
export const BULLET = /^[•·●▪■◦‣∙]\s+/;
/** A list item: a bullet, or "1." / "2)" / "(3)" / "a)" / "(b)". */
export const LIST_ITEM = /^(?:[•·●▪■◦‣∙*–-]|\(?\d{1,3}[.)]|\(?[a-z]\)|\([a-z]\.?\))\s+/i;

/**
 * Which lines are list items. A bullet always is; a number or letter only
 * with another item near it, so a wrapped line that happens to start "3. "
 * stays prose.
 */
export function listItems(texts: string[]): boolean[] {
  const item = texts.map((t) => LIST_ITEM.test(t.trim()));
  return item.map((it, i) => it && (BULLET.test(texts[i].trim()) || item.slice(Math.max(0, i - 4), i + 5).filter(Boolean).length >= 2));
}

/**
 * Rebuild paragraphs from OCR line positions. Tesseract rarely leaves blank
 * lines between paragraphs, and ebooks mostly mark them with an indent, so a
 * new paragraph starts when a line is
 *  - after a vertical gap clearly larger than normal line spacing,
 *  - indented relative to the usual left margin, or
 *  - after a short line that ended a sentence.
 * Returns text with lines separated by "\n" and paragraphs by "\n\n".
 */
export function linesToText(input: OcrLine[]): string {
  const lines = input.filter((l) => l.text.trim()).sort((a, b) => a.y0 - b.y0);
  if (!lines.length) return "";
  const heights = lines.map((l) => l.y1 - l.y0);
  const lineHeight = median(heights) || 1;
  const pitches = lines.slice(1).map((l, i) => l.y0 - lines[i].y0).filter((p) => p > 0);
  // Lower quartile: paragraph gaps are the minority, so this is normal line spacing.
  const sortedPitches = [...pitches].sort((a, b) => a - b);
  const pitch = sortedPitches[Math.floor((sortedPitches.length - 1) * 0.25)] || lineHeight * 1.4;
  const left = median(lines.map((l) => l.x0));
  const right = median(lines.map((l) => l.x1));
  const charWidth = median(lines.map((l) => (l.x1 - l.x0) / Math.max(1, l.text.trim().length))) || lineHeight * 0.5;

  // A list is one paragraph with an item per line; an item's wrapped lines
  // hang indented under its text and stay with it.
  const item = listItems(lines.map((l) => l.text));
  let listX = item[0] ? lines[0].x0 : -1;
  let out = lines[0].text.trim();
  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1];
    const cur = lines[i];
    const gap = cur.y0 - prev.y0;
    const bigGap = gap > pitch * 1.5;
    let sep: string;
    if (item[i]) {
      sep = listX >= 0 && !(gap > pitch * 2.5) ? "\n" : "\n\n";
      listX = cur.x0;
    } else if (listX >= 0 && !bigGap && cur.x0 > listX + charWidth * 1.5) sep = "\n";
    else {
      const indented = cur.x0 - left > charWidth * 1.5 && cur.x0 - left < (right - left) * 0.3;
      const prevShort = right - prev.x1 > charWidth * 4 && SENTENCE_END.test(prev.text.trim());
      sep = listX >= 0 || bigGap || indented || prevShort ? "\n\n" : "\n";
      listX = -1;
    }
    out += sep + cur.text.trim();
  }
  return out;
}
