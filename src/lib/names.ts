/**
 * Spot character and place names in a book, so the reading report can show a
 * tap rate that leaves them out (a name isn't a word a reader is expected to know).
 *
 * A word counts as a name when every time it appears in the book it starts
 * with a capital, and at least once that is in the middle of a sentence
 * ("said Zylar"), not just because it starts one. All-caps comic lettering
 * gives no clue, so for comics this finds nothing; names can also be marked
 * by hand on the reading report.
 */

import { normalizeWord } from "./readinglog";

/** Always capitalized but not names. */
const NOT_NAMES = new Set(["i", "i'm", "i'll", "i'd", "i've", "ok", "okay", "tv"]);

/** Sentences as lists of words, in reading order. */
export function findNames(sentences: string[][]): Set<string> {
  let letters = 0;
  let caps = 0;
  const lower = new Set<string>();
  const capMid = new Set<string>();
  for (const words of sentences) {
    words.forEach((raw, i) => {
      const w = raw.replace(/^[^\p{L}]+/u, "");
      if (!/^\p{L}/u.test(w)) return;
      const norm = normalizeWord(w);
      if (w.length > 1) {
        letters++;
        if (w === w.toUpperCase()) caps++;
      }
      if (/^\p{Ll}/u.test(w)) lower.add(norm);
      else if (i > 0 && !(w.length > 1 && w === w.toUpperCase())) capMid.add(norm);
    });
  }
  // Mostly capitals (comic lettering): capitalization says nothing about names.
  if (letters === 0 || caps / letters > 0.5) return new Set();
  const names = new Set<string>();
  for (const norm of capMid) if (!lower.has(norm) && norm.length > 1 && !NOT_NAMES.has(norm)) names.add(norm);
  return names;
}

const SENTENCE_END = /[.!?…]["'”’)]*$/;

/** Page books: each speech bubble or paragraph, split into sentences at end punctuation. */
export function pageSentences(groups: string[][]): string[][] {
  const out: string[][] = [];
  for (const words of groups) {
    let cur: string[] = [];
    for (const w of words) {
      cur.push(w);
      if (SENTENCE_END.test(w)) {
        out.push(cur);
        cur = [];
      }
    }
    if (cur.length) out.push(cur);
  }
  return out;
}
