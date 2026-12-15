// Pictures in text books: charts, photos and unreadable tables that OCR kept as
// images. The book's text carries a "[Figure 3]" / "[Table 2]" paragraph where
// each one goes, and the book keeps the image under that label.

/** A picture a text book shows in place of its "[Figure 3]" paragraph. */
export interface BookFigure {
  /** The marker's label, "Figure 3" or "Table 2". */
  label: string;
  /** PNG crop of the page. Server books have `src` instead until the image is shown. */
  image?: Blob;
  /** URL of the image on the book server. */
  src?: string;
  width: number;
  height: number;
}

/** A paragraph that is only a picture marker: "[Figure 3]", "[Table 12]". */
export const FIGURE_LINE = /^\[((?:Figure|Table) \d+)\]$/;

/** A caption under a picture: "Figure 2. Rainfall by month", "Table 3: Prices", "Fig. 4". */
const CAPTION = /^(?:fig(?:ure)?\.?|table|chart|map|plate|diagram|illustration)\s*[\dIVXLC]+\b/i;

/** True for the book's own caption of the picture just before it (one short line). */
export function isCaption(paragraph: string): boolean {
  return !paragraph.includes("\n") && paragraph.length <= 400 && CAPTION.test(paragraph);
}

/** The label of a marker paragraph ("Figure 3"), or null for ordinary text. */
export function figureLabel(paragraph: string): string | null {
  return FIGURE_LINE.exec(paragraph.trim())?.[1] ?? null;
}

/**
 * The pictures a text book keeps: those whose marker is still in its text (a
 * grown-up may have edited the text before saving), in reading order, once each.
 */
export function keptFigures(text: string, assets: ReadonlyMap<string, { image?: Blob; width: number; height: number }>): BookFigure[] {
  const out: BookFigure[] = [];
  const seen = new Set<string>();
  for (const para of text.split(/\n\s*\n/)) {
    const label = figureLabel(para);
    const a = label && !seen.has(label) ? assets.get(label) : undefined;
    if (!label || !a?.image) continue;
    seen.add(label);
    out.push({ label, image: a.image, width: a.width, height: a.height });
  }
  return out;
}
