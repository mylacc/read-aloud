/**
 * Reading-report numbers for sound-it-out hints (see hintladder.ts).
 *
 * A hinted word is one whose first tap gave a hint instead of the word. It
 * counts as solved with hints when the taps on it stopped before the word was
 * said, and as needing the word when a later tap went on to say it. Each
 * outcome is counted for the word and for every phonics pattern in it.
 *
 * Also here: how often a tap was a probable misclick, for red words against
 * all other words, which says whether short words need the glow-first delay.
 */

import type { ReadingEvent } from "./readinglog";
import { weekStart } from "./readingstats";

/** Taps on one word, from the first hint to the last tap of that ladder. */
export interface HintEpisode {
  t: number;
  book: string;
  session: string;
  norm: string;
  /** The word as shown. */
  shown: string;
  patterns: string[];
  /** Hints given before the taps stopped or the word was said. */
  hints: number;
  /** True: the taps stopped at a hint. False: the word had to be said. */
  solved: boolean;
}

/** Further taps count towards the same hinted word for this long after the tap before. */
const EPISODE_GAP_MS = 60000;

const isTap = (e: ReadingEvent) => e.type === "tap" || e.type === "slowtap";

/** The hinted words in a log, oldest first. `skip` holds ids of taps to leave out (probable misclicks). */
export function hintEpisodes(events: ReadingEvent[], skip: { has(id: string): boolean } = new Set<string>()): HintEpisode[] {
  const out: HintEpisode[] = [];
  /** The episode still open for a word, by session and word (and its place on a page). */
  const open = new Map<string, { ep: HintEpisode; last: number }>();
  const sorted = events.filter((e) => isTap(e) && !e.demo && e.hint).sort((a, b) => a.t - b.t);
  for (const e of sorted) {
    const norm = e.norm ?? "";
    const key = `${e.session}|${e.loc ?? ""}|${e.k ?? ""}|${norm}`;
    if (e.type === "tap") {
      open.delete(key);
      // A word said on the first tap was never hinted.
      if (e.hint === "word" || skip.has(e.id) || !norm) continue;
      const ep: HintEpisode = {
        t: e.t,
        book: e.book,
        session: e.session,
        norm,
        shown: e.word?.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "") || norm,
        patterns: (e.pats ?? "").split(",").filter(Boolean),
        hints: 1,
        solved: true,
      };
      out.push(ep);
      open.set(key, { ep, last: e.t });
      continue;
    }
    const cur = open.get(key);
    if (!cur || e.t - cur.last > EPISODE_GAP_MS) continue;
    cur.last = e.t;
    if (e.hint === "word") cur.ep.solved = false;
    else if (cur.ep.solved) cur.ep.hints++;
  }
  return out;
}

export interface Outcome {
  solved: number;
  needed: number;
}

/** Share solved with hints, or null when nothing was hinted. */
export function solvedShare(o: Outcome): number | null {
  const n = o.solved + o.needed;
  return n ? o.solved / n : null;
}

export interface HintWord extends Outcome {
  norm: string;
  shown: string;
  /** Each time it was hinted, oldest first: true when solved with hints. */
  history: boolean[];
  last: number;
}

export interface HintPattern extends Outcome {
  id: string;
  /** By week (local Monday, ms). */
  weeks: Map<number, Outcome>;
}

export interface HintStats extends Outcome {
  weeks: Map<number, Outcome>;
  words: HintWord[];
  patterns: HintPattern[];
}

const add = (o: Outcome, solved: boolean) => (solved ? o.solved++ : o.needed++);

export function hintStats(episodes: HintEpisode[]): HintStats {
  const total: Outcome = { solved: 0, needed: 0 };
  const weeks = new Map<number, Outcome>();
  const words = new Map<string, HintWord>();
  const patterns = new Map<string, HintPattern>();
  const weekOf = (m: Map<number, Outcome>, t: number) => {
    const k = weekStart(t);
    let w = m.get(k);
    if (!w) m.set(k, (w = { solved: 0, needed: 0 }));
    return w;
  };
  for (const ep of [...episodes].sort((a, b) => a.t - b.t)) {
    add(total, ep.solved);
    add(weekOf(weeks, ep.t), ep.solved);
    let w = words.get(ep.norm);
    if (!w) words.set(ep.norm, (w = { norm: ep.norm, shown: ep.shown, solved: 0, needed: 0, history: [], last: ep.t }));
    add(w, ep.solved);
    w.history.push(ep.solved);
    w.shown = ep.shown;
    w.last = ep.t;
    for (const id of ep.patterns) {
      let p = patterns.get(id);
      if (!p) patterns.set(id, (p = { id, solved: 0, needed: 0, weeks: new Map() }));
      add(p, ep.solved);
      add(weekOf(p.weeks, ep.t), ep.solved);
    }
  }
  return {
    ...total,
    weeks,
    // Words that needed the word most come first: those are the ones to practise.
    words: [...words.values()].sort((a, b) => b.needed - a.needed || b.solved + b.needed - (a.solved + a.needed) || a.norm.localeCompare(b.norm)),
    patterns: [...patterns.values()].sort((a, b) => b.solved + b.needed - (a.solved + a.needed) || a.id.localeCompare(b.id)),
  };
}

// ---------- a lesson to repeat ----------

/** A ticked pattern whose words keep needing the word: its lesson may need teaching again. */
export interface LessonToRepeat extends Outcome {
  id: string;
  /** The different words with this pattern that needed the word, most often first. */
  words: string[];
  /** Share of its hinted words that needed the word. */
  neededShare: number;
  /** The same share for hinted words without this pattern, or null when there were too few to compare. */
  otherShare: number | null;
}

/** Only hints from this many days back count: a pattern that has since settled in shouldn't be flagged. */
export const LESSON_DAYS = 28;
/** A pattern is flagged once this many different words with it needed the word... */
export const LESSON_MIN_WORDS = 3;
/** ...it was hinted at least this often... */
export const LESSON_MIN_HINTED = 6;
/** ...the word was needed at least this share of the time... */
export const LESSON_NEEDED_SHARE = 0.5;
/** ...and that is this much worse than hinted words without the pattern (when there are enough to compare). */
export const LESSON_WORSE_BY = 0.15;

/**
 * Patterns that keep giving trouble across several different words, worst first.
 * Every pattern in a hinted word shares its result, so a pattern is only singled
 * out when its words do clearly worse than hinted words that don't have it:
 * that keeps "single consonants", which is in nearly every word, from taking
 * the blame for whatever it happens to sit next to.
 */
export function lessonsToRepeat(episodes: HintEpisode[], now: number): LessonToRepeat[] {
  const recent = episodes.filter((e) => e.t >= now - LESSON_DAYS * 86400000);
  const ids = new Set(recent.flatMap((e) => e.patterns));
  const out: LessonToRepeat[] = [];
  for (const id of ids) {
    const mine = recent.filter((e) => e.patterns.includes(id));
    const others = recent.filter((e) => !e.patterns.includes(id));
    const needed = mine.filter((e) => !e.solved);
    const words = new Map<string, number>();
    for (const e of needed) words.set(e.norm, (words.get(e.norm) ?? 0) + 1);
    const neededShare = needed.length / mine.length;
    if (mine.length < LESSON_MIN_HINTED || words.size < LESSON_MIN_WORDS || neededShare < LESSON_NEEDED_SHARE) continue;
    const otherShare = others.length >= LESSON_MIN_HINTED ? others.filter((e) => !e.solved).length / others.length : null;
    // With nothing to compare against, the pattern can't be told apart from hints in general not being enough.
    if (otherShare === null || neededShare - otherShare < LESSON_WORSE_BY) continue;
    out.push({
      id,
      solved: mine.length - needed.length,
      needed: needed.length,
      words: [...words.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([w]) => w),
      neededShare,
      otherShare,
    });
  }
  return out.sort((a, b) => b.neededShare - a.neededShare || b.needed - a.needed || a.id.localeCompare(b.id));
}

/** Words said on the first tap in hint books, by why, and the untaught patterns that most often caused it. */
export function saidOutright(events: ReadingEvent[], skip: { has(id: string): boolean } = new Set<string>()): { why: Map<string, number>; missing: Map<string, number> } {
  const why = new Map<string, number>();
  const missing = new Map<string, number>();
  for (const e of events) {
    if (e.type !== "tap" || e.demo || e.hint !== "word" || e.step !== 1 || skip.has(e.id)) continue;
    const reason = e.why ?? "other";
    why.set(reason, (why.get(reason) ?? 0) + 1);
    for (const id of (e.miss ?? "").split(",").filter(Boolean)) missing.set(id, (missing.get(id) ?? 0) + 1);
  }
  return { why, missing };
}

// ---------- misclicks: red words against the rest ----------

export interface MisclickRate {
  /** First taps on such words, misclicks included. */
  taps: number;
  misclicks: number;
  /** misclicks / taps, or null with no taps. */
  rate: number | null;
}

export interface MisclickSplit {
  red: MisclickRate;
  other: MisclickRate;
  /** Words of three letters or fewer, whatever their kind, and longer ones. */
  short: MisclickRate;
  long: MisclickRate;
  weeks: { start: number; red: MisclickRate; other: MisclickRate }[];
  /** The red words tapped, most tapped first, so a grown-up can see what counts as one. */
  redWords: { norm: string; taps: number; misclicks: number }[];
}

/** A red-word misclick rate this high (with enough taps to mean it) is worth the glow-first delay. */
export const HIGH_MISCLICK_RATE = 0.15;
export const MIN_MISCLICK_TAPS = 40;

/**
 * How often a first tap on a red word was a probable misclick, against every
 * other word. Only page books can have misclicks (see misclicks.ts), so only
 * their taps are counted: `onPage` says whether a tap was in one.
 */
export function misclickSplit(
  events: ReadingEvent[],
  misclicks: { has(id: string): boolean },
  isRed: (norm: string) => boolean,
  onPage: (e: ReadingEvent) => boolean,
): MisclickSplit {
  const zero = () => ({ taps: 0, misclicks: 0 });
  const total = { red: zero(), other: zero(), short: zero(), long: zero() };
  const weeks = new Map<number, { red: { taps: number; misclicks: number }; other: { taps: number; misclicks: number } }>();
  const words = new Map<string, { norm: string; taps: number; misclicks: number }>();
  for (const e of events) {
    if (e.type !== "tap" || e.demo || !onPage(e)) continue;
    const norm = e.norm ?? "";
    if (!norm) continue;
    const miss = misclicks.has(e.id) ? 1 : 0;
    const red = isRed(norm);
    const k = weekStart(e.t);
    let w = weeks.get(k);
    if (!w) weeks.set(k, (w = { red: zero(), other: zero() }));
    for (const c of [red ? total.red : total.other, norm.replace(/[^\p{L}]/gu, "").length <= 3 ? total.short : total.long, red ? w.red : w.other]) {
      c.taps++;
      c.misclicks += miss;
    }
    if (red) {
      const word = words.get(norm) ?? { norm, taps: 0, misclicks: 0 };
      word.taps++;
      word.misclicks += miss;
      words.set(norm, word);
    }
  }
  const rated = (c: { taps: number; misclicks: number }): MisclickRate => ({ ...c, rate: c.taps ? c.misclicks / c.taps : null });
  return {
    red: rated(total.red),
    other: rated(total.other),
    short: rated(total.short),
    long: rated(total.long),
    weeks: [...weeks.entries()].sort((a, b) => a[0] - b[0]).map(([start, w]) => ({ start, red: rated(w.red), other: rated(w.other) })),
    redWords: [...words.values()].sort((a, b) => b.taps - a.taps || a.norm.localeCompare(b.norm)),
  };
}

/** Is the red-word misclick rate high enough to call for the glow-first delay? */
export function redMisclicksHigh(s: MisclickSplit): boolean {
  return s.red.taps >= MIN_MISCLICK_TAPS && s.red.rate !== null && s.red.rate >= HIGH_MISCLICK_RATE;
}
