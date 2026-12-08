/**
 * Probable misclicks: a word is tapped and then, a moment later, the word
 * just above or below it on the same page. The first tap most likely missed
 * the word the reader meant, so the report counts it on its own instead of as
 * a word she needed help with. The log itself is never changed.
 *
 * Taps record the word and the page, and newer ones the word's number on the
 * page (`k`). Where the word appears more than once on the page and the tap
 * has no number, any copy of it that sits on the next line counts.
 *
 * Two words next to each other in the text don't count, even across a line
 * break ("FINDER'S / FEE", "FOUR- / LEGGED"): that is reading on, one hard
 * word after another.
 *
 * Only page books (the words have boxes); text books flow, so their lines
 * aren't known after the fact.
 */

import type { WordBox } from "./bubbles";
import { normalizeWord, type ReadingEvent } from "./readinglog";

/** The second tap must come within this many milliseconds of the first. */
export const MISCLICK_MS = 2000;

/** Centres this many word heights apart (or less) are on the next line, not two lines away. */
const MAX_LINE_GAP = 2;
/** ...and at least this far apart, or they are on the same line. */
const MIN_LINE_GAP = 0.6;
/** Words this far apart sideways (in word heights) still count as above one another. */
const SIDE_SLACK = 0.3;

export interface Misclick {
  /** The mistaken tap itself. */
  tap: ReadingEvent;
  /** The word tapped by mistake, as shown. */
  word: string;
  /** The word tapped right after, the one meant. */
  meant: string;
}

/** A tap that carried a hint ladder on to its second or third rung (see hintladder.ts). */
const laterHint = (e: ReadingEvent) => e.type === "slowtap" && (e.step ?? 0) > 1;
/** A word tapped again for its next hint within this long was being worked on, not caught by mistake. */
const WORKED_ON_MS = 15000;

const cy = (w: WordBox) => (w.y0 + w.y1) / 2;

/** Is b on the line just above or below a, roughly over it? */
export function onAdjacentLine(a: WordBox, b: WordBox): boolean {
  const h = (a.y1 - a.y0 + b.y1 - b.y0) / 2;
  if (h <= 0) return false;
  const dy = Math.abs(cy(a) - cy(b));
  if (dy < MIN_LINE_GAP * h || dy > MAX_LINE_GAP * h) return false;
  const overlap = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  return overlap > -SIDE_SLACK * h;
}

/** The numbers of the words on the page a tap could have been on. */
function candidates(e: ReadingEvent, words: WordBox[]): number[] {
  const norm = e.norm ?? normalizeWord(e.word ?? "");
  if (!norm) return [];
  // The word's number is exact, unless the word was fixed since (then fall back to its text).
  if (typeof e.k === "number" && words[e.k] && normalizeWord(words[e.k].text) === norm) return [e.k];
  const out: number[] = [];
  words.forEach((w, k) => normalizeWord(w.text) === norm && out.push(k));
  return out;
}

/**
 * Find probable misclicks, by the id of the mistaken tap.
 * `pageWords` gives every word on the page an event was on, in the reader's
 * order (bubble by bubble), or undefined when the page isn't known.
 */
export function findMisclicks(all: ReadingEvent[], pageWords: (e: ReadingEvent) => WordBox[] | undefined): Map<string, Misclick> {
  const out = new Map<string, Misclick>();
  const bySession = new Map<string, ReadingEvent[]>();
  for (const e of all) {
    if (e.type !== "tap" && e.type !== "slowtap") continue;
    const list = bySession.get(e.session);
    if (list) list.push(e);
    else bySession.set(e.session, [e]);
  }
  for (const taps of bySession.values()) {
    taps.sort((a, b) => a.t - b.t);
    for (let i = 0; i + 1 < taps.length; i++) {
      const a = taps[i];
      const b = taps[i + 1];
      // A slow re-tap is the same word again, never a correction. With sound-it-out hints a re-tap can
      // also be the next hint on a word already being worked on: going back to that word right after
      // catching its neighbour makes the neighbour's tap the slip.
      if (a.type !== "tap" || (b.type !== "tap" && !laterHint(b))) continue;
      // ...and the word being worked on is never the slip: its own tap was meant.
      if (taps.slice(i + 2, i + 4).some((c) => laterHint(c) && c.loc === a.loc && c.norm === a.norm && c.k === a.k && c.t - a.t <= WORKED_ON_MS)) continue;
      if (b.t - a.t > MISCLICK_MS || a.loc !== b.loc) continue;
      const words = pageWords(a);
      if (!words?.length) continue;
      const as = candidates(a, words);
      const bs = candidates(b, words);
      if (as.some((ka) => bs.some((kb) => Math.abs(ka - kb) > 1 && onAdjacentLine(words[ka], words[kb])))) {
        out.set(a.id, { tap: a, word: a.word ?? a.norm ?? "", meant: b.word ?? b.norm ?? "" });
      }
    }
  }
  return out;
}
