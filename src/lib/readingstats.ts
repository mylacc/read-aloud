/**
 * Turns the reading log into numbers a parent can read.
 *
 * Tap rate = word taps / words seen.
 * - A word tap is a quick tap on a word. A slow re-tap of the same word (the
 *   second tap that says it slower) is the same request for help, so it is
 *   counted separately and not added to the rate.
 * - Words seen = the words on each page (or part of a text book) shown in a
 *   session, counted once per session however often it was flipped back to.
 * - Sentence and bubble holds are counted on their own ("read aloud"), with the
 *   words they read out, and flagged when they cover a big share of the words
 *   seen: a sign the voice is doing the reading instead of the reader.
 * - "Without names" leaves out taps on names (spotted in the book, or marked
 *   by hand) and, where the book showed them, the names among the words seen.
 * - Probable misclicks (a tap followed at once by the word above or below it,
 *   see misclicks.ts) are counted on their own and left out of the rate and
 *   the words tapped.
 * Demo-mode events are left out of everything and only counted.
 */

import type { ReadingEvent } from "./readinglog";
import { currentLoc, type PageRemoval } from "./removepage";

export interface NameLists {
  /** Marked as names by hand. */
  names?: Iterable<string>;
  /** Marked as not names by hand (overrides the book's guess). */
  notNames?: Iterable<string>;
}

export interface WordCount {
  norm: string;
  /** How the word looked most recently ("Zylar", not "zylar"). */
  shown: string;
  taps: number;
  /** Separate reading sessions it was tapped in. */
  sessions: number;
  /** Tapped in two or more sessions: a word that keeps coming back. */
  repeated: boolean;
  name: boolean;
}

interface Counts {
  taps: number;
  nameTaps: number;
  wordsSeen: number;
  namesSeen: number;
}

export interface Rates extends Counts {
  rate: number | null;
  /** Rate leaving names out. */
  wordRate: number | null;
}

export interface LocStats extends Rates {
  /** "Page 4", "Pages 1–7", or a chapter heading. */
  label: string;
  from: number;
  to: number;
}

/** Did it get easier? The first third of what was read against the last third. */
export interface Progress {
  early: LocStats;
  late: LocStats;
  /** late.wordRate - early.wordRate: negative means fewer taps later on. */
  change: number;
}

/** Press-and-hold read-alouds of a whole bubble or sentence. */
export interface ReadAloud {
  holds: number;
  /** Words those holds read out. */
  holdWords: number;
  /** holdWords / wordsSeen (at most 1), or null before anything was seen. */
  holdShare: number | null;
  /** Read-aloud is high: enough holds, covering a big share of the words seen. */
  holdsHigh: boolean;
}

/** Holds needed before a high read-aloud share is flagged. */
export const MIN_FLAG_HOLDS = 5;
/** Share of the words seen read out by holds that counts as high. */
export const HIGH_HOLD_SHARE = 0.2;

export function readAloud(holds: number, holdWords: number, wordsSeen: number): ReadAloud {
  const holdShare = wordsSeen > 0 ? Math.min(1, holdWords / wordsSeen) : null;
  return { holds, holdWords, holdShare, holdsHigh: holds >= MIN_FLAG_HOLDS && holdShare !== null && holdShare >= HIGH_HOLD_SHARE };
}

export interface BookStats extends Rates, ReadAloud {
  id: string;
  title: string;
  kind?: "text" | "pages";
  slowTaps: number;
  /** Probable misclicks, left out of the taps. */
  misclicks: number;
  sessions: number;
  minutes: number;
  firstRead: number;
  lastRead: number;
  words: WordCount[];
  locs: LocStats[];
  progress: Progress | null;
}

export interface WeekStats extends Rates, ReadAloud {
  /** Local Monday 00:00 of the week, ms. */
  start: number;
  minutes: number;
  /** Distinct non-name words tapped this week that were never tapped in an earlier week. */
  newWords: number;
  /** Distinct non-name words tapped this week that had been tapped in an earlier week too. */
  againWords: number;
}

export interface ReadingStats {
  books: BookStats[];
  weeks: WeekStats[];
  totals: Rates & ReadAloud & { slowTaps: number; misclicks: number; sessions: number; minutes: number };
  demo: { taps: number; holds: number; sessions: number };
}

/** Is a tap on a name? Marked by hand on the report, or spotted in the book and not marked as "not a name". */
export function nameTest(lists: NameLists = {}): (e: Pick<ReadingEvent, "norm" | "name">) => boolean {
  const handNames = new Set(lists.names ?? []);
  const notNames = new Set(lists.notNames ?? []);
  return (e) => {
    const norm = e.norm ?? "";
    return handNames.has(norm) || (!!e.name && !notNames.has(norm));
  };
}

export function rate(taps: number, wordsSeen: number): number | null {
  return wordsSeen > 0 ? taps / wordsSeen : null;
}

function zero(): Counts {
  return { taps: 0, nameTaps: 0, wordsSeen: 0, namesSeen: 0 };
}

function add(into: Counts, c: Counts): void {
  into.taps += c.taps;
  into.nameTaps += c.nameTaps;
  into.wordsSeen += c.wordsSeen;
  into.namesSeen += c.namesSeen;
}

function rates<T extends Counts>(c: T): T & Rates {
  return {
    ...c,
    rate: rate(c.taps, c.wordsSeen),
    wordRate: rate(c.taps - c.nameTaps, c.wordsSeen - c.namesSeen),
  };
}

/** Local Monday 00:00 of the week holding t. */
export function weekStart(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

/** Minutes per session: from session_end when there is one, else first to last event. */
function sessionMinutes(events: ReadingEvent[]): Map<string, number> {
  const span = new Map<string, { first: number; last: number; ms?: number }>();
  for (const e of events) {
    const s = span.get(e.session) ?? { first: e.t, last: e.t };
    s.first = Math.min(s.first, e.t);
    s.last = Math.max(s.last, e.t);
    if (e.type === "session_end" && typeof e.ms === "number") s.ms = e.ms;
    span.set(e.session, s);
  }
  const out = new Map<string, number>();
  for (const [id, s] of span) out.set(id, (s.ms ?? s.last - s.first) / 60000);
  return out;
}

type PerLoc = Map<number, Counts & { chapter?: string }>;

function locLabel(kind: "text" | "pages" | undefined, from: number, to: number): string {
  const unit = kind === "text" ? "Part" : "Page";
  return from === to ? `${unit} ${from + 1}` : `${unit}s ${from + 1}–${to + 1}`;
}

function sumLocs(perLoc: PerLoc, locs: number[]): Counts {
  const c = zero();
  for (const l of locs) add(c, perLoc.get(l)!);
  return c;
}

/**
 * Group locations into chart bars: by chapter for text books with headings,
 * one bar per page for short books, and runs of pages for long ones.
 */
export function groupLocs(perLoc: PerLoc, kind: "text" | "pages" | undefined, maxBars = 24): LocStats[] {
  const locs = [...perLoc.keys()].sort((a, b) => a - b);
  if (!locs.length) return [];
  const groups: { from: number; to: number; label?: string; locs: number[] }[] = [];
  const chapters = kind === "text" && locs.some((l) => perLoc.get(l)?.chapter);
  if (chapters) {
    for (const l of locs) {
      const ch = perLoc.get(l)?.chapter ?? "";
      const g = groups[groups.length - 1];
      if (g && g.label === ch) {
        g.to = l;
        g.locs.push(l);
      } else groups.push({ from: l, to: l, label: ch, locs: [l] });
    }
  } else {
    const last = locs[locs.length - 1];
    const size = Math.max(1, Math.ceil((last + 1) / maxBars));
    for (const l of locs) {
      const from = Math.floor(l / size) * size;
      const g = groups[groups.length - 1];
      if (g && g.from === from) {
        g.to = l;
        g.locs.push(l);
      } else groups.push({ from, to: l, locs: [l] });
    }
    if (size > 1) for (const g of groups) g.to = Math.min(g.from + size - 1, last);
  }
  return groups.map((g) => ({
    label: g.label || locLabel(kind, g.from, g.to),
    from: g.from,
    to: g.to,
    ...rates(sumLocs(perLoc, g.locs)),
  }));
}

/** Words seen needed in each third before "did it get easier" is worth saying. */
export const MIN_PROGRESS_WORDS = 150;

/**
 * Compare the first third of the book that was read (by words seen, in page
 * order) with the last third. Null when too little was read to tell.
 */
export function bookProgress(perLoc: PerLoc, kind: "text" | "pages" | undefined): Progress | null {
  const locs = [...perLoc.keys()].sort((a, b) => a - b).filter((l) => perLoc.get(l)!.wordsSeen > 0);
  if (locs.length < 3) return null;
  const total = locs.reduce((n, l) => n + perLoc.get(l)!.wordsSeen, 0);
  const take = (order: number[]) => {
    const picked: number[] = [];
    let words = 0;
    for (const l of order) {
      if (words >= total / 3) break;
      picked.push(l);
      words += perLoc.get(l)!.wordsSeen;
    }
    return picked.sort((a, b) => a - b);
  };
  const first = take(locs);
  const last = take([...locs].reverse()).filter((l) => !first.includes(l));
  if (!last.length) return null;
  const stats = (ls: number[]): LocStats => ({
    label: locLabel(kind, ls[0], ls[ls.length - 1]),
    from: ls[0],
    to: ls[ls.length - 1],
    ...rates(sumLocs(perLoc, ls)),
  });
  const early = stats(first);
  const late = stats(last);
  if (early.wordsSeen - early.namesSeen < MIN_PROGRESS_WORDS || late.wordsSeen - late.namesSeen < MIN_PROGRESS_WORDS) return null;
  if (early.wordRate === null || late.wordRate === null) return null;
  return { early, late, change: late.wordRate - early.wordRate };
}

/**
 * `removals`: pages deleted from page books, by book id. Older events are
 * renumbered to today's pages; events on a deleted page still count for the
 * book but no longer show against any page.
 */
export function computeStats(
  all: ReadingEvent[],
  titles: Record<string, string> = {},
  lists: NameLists = {},
  removals: Record<string, PageRemoval[] | undefined> = {},
  /** Ids of taps that were probable misclicks (see misclicks.ts). */
  misclicks: ReadonlySet<string> | ReadonlyMap<string, unknown> = new Set(),
): ReadingStats {
  const events = [...all].sort((a, b) => a.t - b.t);
  const isName = nameTest(lists);

  const demo = { taps: 0, holds: 0, sessions: 0 };
  const demoSessions = new Set<string>();
  const real: ReadingEvent[] = [];
  for (const e of events) {
    if (e.demo) {
      if (e.type === "tap" || e.type === "slowtap") demo.taps++;
      if (e.type === "hold") demo.holds++;
      demoSessions.add(e.session);
    } else real.push(e);
  }
  demo.sessions = demoSessions.size;

  const minutes = sessionMinutes(real);
  interface BookAcc {
    id: string;
    title: string;
    kind?: "text" | "pages";
    counts: Counts;
    slowTaps: number;
    misclicks: number;
    holds: number;
    holdWords: number;
    firstRead: number;
    lastRead: number;
    perLoc: PerLoc;
    words: Map<string, { shown: string; taps: number; sessions: Set<string>; name: boolean }>;
    sessions: Set<string>;
  }
  const books = new Map<string, BookAcc>();
  const book = (e: ReadingEvent) => {
    let b = books.get(e.book);
    if (!b) {
      b = {
        id: e.book,
        title: titles[e.book] ?? "",
        counts: zero(),
        slowTaps: 0,
        misclicks: 0,
        holds: 0,
        holdWords: 0,
        firstRead: e.t,
        lastRead: e.t,
        perLoc: new Map(),
        words: new Map(),
        sessions: new Set(),
      };
      books.set(e.book, b);
    }
    return b;
  };
  const loc = (b: BookAcc, l: number | undefined) => {
    const k = typeof l === "number" && l >= 0 ? l : 0;
    let s = b.perLoc.get(k);
    if (!s) b.perLoc.set(k, (s = zero()));
    return s;
  };

  const weeks = new Map<number, { counts: Counts; sessions: Set<string>; words: Set<string>; holds: number; holdWords: number }>();
  const week = (t: number) => {
    const k = weekStart(t);
    let w = weeks.get(k);
    if (!w) weeks.set(k, (w = { counts: zero(), sessions: new Set(), words: new Set(), holds: 0, holdWords: 0 }));
    return w;
  };
  const firstWeek = new Map<string, number>();
  const seenViews = new Set<string>();
  /** The event's page in today's numbering (only page books have removals); null when that page was deleted. */
  const place = (e: ReadingEvent): number | undefined | null =>
    typeof e.loc === "number" ? currentLoc(e.loc, e.t, removals[e.book]) : e.loc;

  for (const e of real) {
    const b = book(e);
    b.firstRead = Math.min(b.firstRead, e.t);
    b.lastRead = Math.max(b.lastRead, e.t);
    if (e.title) b.title = e.title;
    if (e.kind) b.kind = e.kind;
    b.sessions.add(e.session);
    const w = week(e.t);
    w.sessions.add(e.session);
    switch (e.type) {
      case "view": {
        // Once per session and location, even if a view was sent twice.
        const pl = place(e);
        const key = pl === null ? `${e.session}|gone|${e.t}|${e.loc}` : `${e.session}|${pl ?? 0}`;
        if (seenViews.has(key)) break;
        seenViews.add(key);
        const words = Math.max(0, e.words ?? 0);
        const c = { taps: 0, nameTaps: 0, wordsSeen: words, namesSeen: Math.min(words, Math.max(0, e.names ?? 0)) };
        if (pl !== null) {
          const l = loc(b, pl);
          add(l, c);
          if (e.chapter) l.chapter = e.chapter;
        }
        add(b.counts, c);
        add(w.counts, c);
        break;
      }
      case "tap": {
        if (misclicks.has(e.id)) {
          b.misclicks++;
          break;
        }
        const norm = e.norm ?? "";
        const name = isName(e);
        const c = { taps: 1, nameTaps: name ? 1 : 0, wordsSeen: 0, namesSeen: 0 };
        add(b.counts, c);
        const pl = place(e);
        if (pl !== null) add(loc(b, pl), c);
        add(w.counts, c);
        if (!norm) break;
        const word = b.words.get(norm) ?? { shown: norm, taps: 0, sessions: new Set<string>(), name };
        word.taps++;
        word.shown = e.word?.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "") || norm;
        word.sessions.add(e.session);
        word.name ||= name;
        b.words.set(norm, word);
        if (!name) {
          w.words.add(norm);
          if (!firstWeek.has(norm)) firstWeek.set(norm, weekStart(e.t));
        }
        break;
      }
      case "slowtap":
        b.slowTaps++;
        break;
      case "hold": {
        const words = Math.max(0, e.words ?? 0);
        b.holds++;
        b.holdWords += words;
        w.holds++;
        w.holdWords += words;
        break;
      }
    }
  }

  const bookStats: BookStats[] = [...books.values()].map((b) => ({
    id: b.id,
    title: b.title || "Untitled book",
    kind: b.kind,
    ...rates(b.counts),
    ...readAloud(b.holds, b.holdWords, b.counts.wordsSeen),
    slowTaps: b.slowTaps,
    misclicks: b.misclicks,
    sessions: b.sessions.size,
    minutes: [...b.sessions].reduce((m, id) => m + (minutes.get(id) ?? 0), 0),
    firstRead: b.firstRead,
    lastRead: b.lastRead,
    words: [...b.words.entries()]
      .map(([norm, w]) => ({ norm, shown: w.shown, taps: w.taps, sessions: w.sessions.size, repeated: w.sessions.size >= 2, name: w.name }))
      .sort((x, y) => y.sessions - x.sessions || y.taps - x.taps || x.norm.localeCompare(y.norm)),
    locs: groupLocs(b.perLoc, b.kind),
    progress: bookProgress(b.perLoc, b.kind),
  }));
  bookStats.sort((a, b) => b.lastRead - a.lastRead);

  const weekStats: WeekStats[] = [...weeks.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([start, w]) => {
      let newWords = 0;
      for (const norm of w.words) if (firstWeek.get(norm) === start) newWords++;
      return {
        start,
        ...rates(w.counts),
        ...readAloud(w.holds, w.holdWords, w.counts.wordsSeen),
        minutes: [...w.sessions].reduce((m, id) => m + (minutes.get(id) ?? 0), 0),
        newWords,
        againWords: w.words.size - newWords,
      };
    });

  const all_ = zero();
  for (const b of books.values()) add(all_, b.counts);
  return {
    books: bookStats,
    weeks: weekStats,
    totals: {
      ...rates(all_),
      ...readAloud(
        bookStats.reduce((n, b) => n + b.holds, 0),
        bookStats.reduce((n, b) => n + b.holdWords, 0),
        all_.wordsSeen,
      ),
      slowTaps: bookStats.reduce((n, b) => n + b.slowTaps, 0),
      misclicks: bookStats.reduce((n, b) => n + b.misclicks, 0),
      sessions: new Set(real.map((e) => e.session)).size,
      minutes: [...minutes.values()].reduce((m, x) => m + x, 0),
    },
    demo,
  };
}

/** "4%", "0.5%", "—". */
export function formatRate(r: number | null): string {
  if (r === null) return "—";
  const pct = r * 100;
  if (pct === 0) return "0%";
  if (pct < 1) return `${pct.toFixed(1)}%`;
  return `${Math.round(pct)}%`;
}
