/** How much of a comic page OCR managed to read, so a grown-up can spot pages to check. */
export interface PageCoverage {
  /** Speech bubbles and captions that got words. */
  bubbles: number;
  /** Bubbles where OCR saw lettering but could not read a word. */
  unread: number;
  /** Words the whole-page pass found that the bubble reads missed. */
  rescued: number;
  /** Words read with under 60% confidence. */
  lowConfidence: number;
  /** Mean word confidence, 0–100. */
  confidence: number;
}

/**
 * A page worth a look: a bubble came back empty, or the words overall were
 * shaky. (Small Kindle captures average 80-90%, so the bar sits below that.)
 */
export function needsCheck(c: PageCoverage | undefined): boolean {
  if (!c) return false;
  return c.unread > 0 || (c.bubbles > 0 && c.confidence < 75);
}

/** "14 bubbles · 1 unreadable · 7 unsure words" */
export function describeCoverage(c: PageCoverage): string {
  return [
    `${c.bubbles} bubble${c.bubbles === 1 ? "" : "s"}`,
    c.unread && `${c.unread} unreadable`,
    c.lowConfidence && `${c.lowConfidence} unsure word${c.lowConfidence === 1 ? "" : "s"}`,
    `${Math.round(c.confidence)}%`,
  ]
    .filter(Boolean)
    .join(" · ");
}
