/**
 * Deleting a page from a page book (a page imported twice, a blank capture).
 *
 * The reading log stores page indexes as they were when each event happened,
 * so a book remembers each deletion and the reading report renumbers older
 * events with it: pages after the deleted one move up by one, and events on
 * the deleted page itself no longer belong to any page.
 */

export interface PageRemoval {
  /** 0-based index of the deleted page, in the numbering just before the delete. */
  index: number;
  /** When it was deleted (ms). */
  at: number;
}

/** Reading position after deleting a page: stays on the same page, or the one that took its place. */
export function positionAfterRemoval(position: number, index: number, pagesLeft: number): number {
  const p = position > index ? position - 1 : position;
  return Math.max(0, Math.min(pagesLeft - 1, p));
}

/**
 * Where an event on page `loc` at time `t` sits in today's numbering, or null
 * if its page has since been deleted.
 */
export function currentLoc(loc: number, t: number, removals: readonly PageRemoval[] | undefined): number | null {
  if (!removals?.length) return loc;
  let l = loc;
  for (const r of [...removals].sort((a, b) => a.at - b.at)) {
    if (r.at <= t) continue;
    if (l === r.index) return null;
    if (l > r.index) l--;
  }
  return l;
}
