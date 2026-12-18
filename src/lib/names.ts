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

export interface SuggestedName {
  norm: string;
  shown: string;
  taps: number;
}

/**
 * Find likely character and place names from reading events: non-dictionary words
 * tapped at least `minTaps` times that haven't already been marked as a name or not-a-name.
 */
export function suggestNames(
  events: readonly { type: string; demo?: boolean; norm?: string; word?: string }[],
  inDict: (norm: string) => boolean,
  lists: { names: readonly string[]; notNames: readonly string[] },
  minTaps = 3,
): SuggestedName[] {
  const known = new Set([...lists.names, ...lists.notNames].map((s) => s.toLowerCase()));
  const counts = new Map<string, { taps: number; shown: string }>();
  for (const e of events) {
    if (e.demo || e.type !== "tap" || !e.norm) continue;
    const norm = e.norm;
    if (!/^[a-z]{3,}$/.test(norm) || NOT_NAMES.has(norm) || known.has(norm) || inDict(norm)) continue;
    const raw = (e.word ?? norm).replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
    const nice = raw && raw !== raw.toUpperCase() && raw !== raw.toLowerCase() ? raw : norm[0].toUpperCase() + norm.slice(1);
    const cur = counts.get(norm);
    if (cur) {
      cur.taps++;
      if (raw && raw !== raw.toUpperCase() && raw !== raw.toLowerCase()) cur.shown = raw;
    } else {
      counts.set(norm, { taps: 1, shown: nice });
    }
  }
  return [...counts.entries()]
    .filter(([, v]) => v.taps >= minTaps)
    .map(([norm, v]) => ({ norm, shown: v.shown, taps: v.taps }))
    .sort((a, b) => b.taps - a.taps || a.norm.localeCompare(b.norm));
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
