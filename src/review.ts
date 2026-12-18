import "./reader.css";
import "./review.css";
import { flush, pendingCount, type ReadingEvent } from "./lib/readinglog";
import {
  computeStats,
  nameTest,
  formatRate,
  HIGH_HOLD_SHARE,
  MIN_FLAG_HOLDS,
  MIN_PROGRESS_WORDS,
  weekStart,
  type BookStats,
  type ReadAloud,
  type ReadingStats,
  type WeekStats,
} from "./lib/readingstats";
import { renderBarChart } from "./lib/barchart";
import {
  BURST_SECONDS,
  BURST_TAPS,
  deviceLabel,
  FAST_FLIP_SECONDS,
  LATE_FROM,
  LATE_UNTIL,
  listSessions,
  minutesByDay,
  RECENT_DAYS,
  timeByDevice,
  type SessionFlag,
  type SessionInfo,
} from "./lib/sessions";
import { getBook } from "./lib/library";
import type { WordBox } from "./lib/bubbles";
import { findMisclicks, MISCLICK_MS, type Misclick } from "./lib/misclicks";
import { bugListSection, initBugReport } from "./lib/bugreport";
import { currentLoc, type PageRemoval } from "./lib/removepage";
import { BOOK_SERVER, cap } from "./lib/machines";
import {
  HIGH_MISCLICK_RATE,
  hintEpisodes,
  hintStats,
  LESSON_DAYS,
  LESSON_MIN_WORDS,
  LESSON_NEEDED_SHARE,
  lessonsToRepeat,
  MIN_MISCLICK_TAPS,
  misclickSplit,
  redMisclicksHigh,
  saidOutright,
  solvedShare,
  type HintStats,
  type MisclickRate,
  type MisclickSplit,
  type Outcome,
} from "./lib/hintstats";
import { isRedWord, loadPronDict, patternLabel, type PronDict } from "./lib/phonics";
import { suggestNames } from "./lib/names";

const SERIES_1 = "var(--series-1)";
const SERIES_2 = "var(--series-2)";
const WEEKS_SHOWN = 12;
const SESSIONS_SHOWN = 30;
/** Rate changes smaller than this (half a percentage point) read as "about the same". */
const SAME = 0.005;

interface NameLists {
  names: string[];
  notNames: string[];
}

let events: ReadingEvent[] = [];
let titles: Record<string, string> = {};
let lists: NameLists = { names: [], notNames: [] };
let removals: Record<string, PageRemoval[] | undefined> = {};
/** Where each word sits on a page ("book|page", today's 0-based numbering), for misclicks: only pages one could be on. */
let pageWords = new Map<string, WordBox[]>();
/** Sessions a grown-up marked as demo on this page, after the fact. */
let marked = new Set<string>();
/** False until the book server has the /api/marks endpoint (it needs a container restart after an update). */
let marksReady = false;
/** Taps the report took for misclicks that a grown-up said were real taps. */
let notMisclicks = new Set<string>();
/** False until the book server can store those (it needs a container restart after an update). */
let misclickMarksReady = false;

const report = document.getElementById("report")!;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function minutesText(m: number): string {
  const mins = Math.round(m);
  if (mins < 60) return `${mins} min`;
  return `${Math.floor(mins / 60)} h ${mins % 60} min`;
}

function n(x: number): string {
  return x.toLocaleString();
}

function dateText(t: number): string {
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** "fewer taps than…" in plain words. */
/** "4 bubbles or sentences read aloud (60 words, 12% of the words seen) against 9 words tapped." */
function readAloudText(r: ReadAloud, wordTaps: number): string {
  if (!r.holds) return `Nothing read aloud with press and hold, against ${n(wordTaps)} word${wordTaps === 1 ? "" : "s"} tapped.`;
  return (
    `${n(r.holds)} bubble${r.holds === 1 ? "" : "s"} or sentence${r.holds === 1 ? "" : "s"} read aloud with press and hold ` +
    `(${n(r.holdWords)} words${r.holdShare === null ? "" : `, ${formatRate(r.holdShare)} of the words seen`}), against ${n(wordTaps)} word${wordTaps === 1 ? "" : "s"} tapped.`
  );
}

/** The read-aloud line, in the watch colour with a warning when it is high. */
function readAloudLine(r: ReadAloud, wordTaps: number, cls = ""): HTMLElement {
  const p = h("p", `${cls} read-aloud${r.holdsHigh ? " high" : ""}`.trim(), readAloudText(r, wordTaps));
  if (r.holdsHigh) p.prepend(h("b", undefined, "Lots of read-aloud: "));
  return p;
}

function trend(change: number): "easier" | "harder" | "same" {
  if (Math.abs(change) < SAME) return "same";
  return change < 0 ? "easier" : "harder";
}

async function load(): Promise<void> {
  await flush();
  const get = async <T>(path: string): Promise<T> => {
    const r = await fetch(path, { cache: "no-store" });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return r.json() as Promise<T>;
  };
  try {
    const [ev, names, marks, books, health] = await Promise.all([
      get<{ events: ReadingEvent[] }>("/api/events"),
      get<NameLists>("/api/names"),
      get<{ demoSessions: string[]; notMisclicks?: string[] }>("/api/marks")
        .then((m) => ((marksReady = true), (misclickMarksReady = Array.isArray(m.notMisclicks)), m))
        .catch(() => ({ demoSessions: [] as string[], notMisclicks: undefined })),
      get<{ id: string; title: string; kind?: string; removedPages?: PageRemoval[] }[]>("/api/books").catch(() => []),
      get<{ api?: number }>("/api/health").catch(() => ({ api: 0 })),
    ]);
    events = ev.events;
    lists = names;
    marked = new Set(marks.demoSessions);
    notMisclicks = new Set(marks.notMisclicks ?? []);
    titles = Object.fromEntries(books.map((b) => [b.id, b.title]));
    // Page books that had pages deleted: renumber older events to today's pages (the summaries carry the deletes).
    removals = Object.fromEntries(books.filter((b) => b.removedPages?.length).map((b) => [b.id, b.removedPages]));
    newServer = (health.api ?? 0) >= 2;
    hintLogReady = (health.api ?? 0) >= 3;
    bookIds = new Set(books.map((b) => b.id));
    bookKinds = books;
  } catch {
    report.replaceChildren(
      h("p", "status", `The reading report needs ${BOOK_SERVER}. Open it from ${BOOK_SERVER}'s address (the one the books are on).`),
    );
    return;
  }
  // Sessions and totals now; misclicks need the words' places on the page, which come after.
  checkingMisclicks = true;
  render(true);
  try {
    pron = await loadPronDict();
    if (newServer) {
      await loadMisclickPages(bookIds, get);
    } else {
      // A server from before the container restart: whole books (tens of MB), as before.
      const pageBooks = new Set(bookKinds.filter((b) => b.kind === "pages").map((b) => b.id));
      for (const e of events) if (e.kind === "pages") pageBooks.add(e.book);
      const found = await Promise.all([...pageBooks].map((id) => getBook(id).catch(() => undefined)));
      removals = Object.fromEntries(found.filter((b) => b?.removedPages?.length).map((b) => [b!.id, b!.removedPages]));
      pageWords = new Map();
      for (const b of found) b?.pages?.forEach((pg, i) => pageWords.set(`${b.id}|${i}`, pg.bubbles.flatMap((x) => x.words)));
    }
  } finally {
    checkingMisclicks = false;
    rerender();
  }
}

let newServer = false;
/** False until the book server stores which hint a tap gave (it needs a container restart after an update). */
let hintLogReady = false;
/** The pronunciation dictionary, for telling red words apart; null until it has loaded. */
let pron: PronDict | null = null;
let bookIds = new Set<string>();
let bookKinds: { id: string; kind?: string }[] = [];
/** True while the pages that misclicks could be on are still loading: the numbers shown don't leave them out yet. */
let checkingMisclicks = false;
/** How many recent sessions are listed; "Show older sessions" adds more, and a re-render keeps them. */
let sessionsShown = SESSIONS_SHOWN;
/** Bumped by every render, so book sections still being built for an older render stop. */
let renderGen = 0;

/**
 * Fetch the word boxes of just the pages a misclick could be on: two quick taps on one page.
 * A dry run of the misclick finder names them, so this can't drift from what it will ask for.
 */
async function loadMisclickPages(onServer: Set<string>, get: <T>(path: string) => Promise<T>): Promise<void> {
  const need = new Map<string, Set<number>>();
  findMisclicks(events, (e) => {
    const pl = placeOf(e);
    if (typeof pl === "number") {
      if (!need.has(e.book)) need.set(e.book, new Set());
      need.get(e.book)!.add(pl);
    }
    return undefined;
  });
  pageWords = new Map();
  await Promise.all(
    [...need].map(async ([id, pages]) => {
      if (onServer.has(id)) {
        const r = await get<{ pages: Record<string, WordBox[]> }>(
          `/api/books/${encodeURIComponent(id)}/words?pages=${[...pages].join(",")}`,
        ).catch(() => undefined);
        for (const [k, words] of Object.entries(r?.pages ?? {})) pageWords.set(`${id}|${k}`, words);
        return;
      }
      // Only on this device (or deleted): the device copy, if there is one.
      const b = await getBook(id).catch(() => undefined);
      for (const pl of pages) {
        const pg = b?.pages?.[pl];
        if (pg) pageWords.set(`${id}|${pl}`, pg.bubbles.flatMap((x) => x.words));
      }
    }),
  );
}

/** Every probable misclick found, including those marked as real taps. */
let detected = new Map<string, Misclick>();

/** Built once, so re-rendering after a mark doesn't refetch the bug reports. */
let bugs: HTMLElement | null = null;

/** `progressive`: build the book sections one at a time after the rest is on screen (first load only). */
function render(progressive = false): void {
  const gen = ++renderGen;
  // A session marked as demo by hand counts exactly like one read in demo mode.
  const counted = events.map((e) => (marked.has(e.session) && !e.demo ? { ...e, demo: true } : e));
  detected = probableMisclicks(counted);
  // Taps marked "not a misclick" count as ordinary taps again.
  const misclicks = new Map([...detected].filter(([id]) => !notMisclicks.has(id)));
  const stats = computeStats(counted, titles, lists, removals, misclicks);
  const sessions = listSessions(
    counted,
    titles,
    (e) => (typeof e.loc === "number" ? currentLoc(e.loc, e.t, removals[e.book]) : e.loc),
    nameTest(lists),
    misclicks,
  );
  report.replaceChildren();
  if (checkingMisclicks)
    report.append(h("p", "muted checking", "Checking for probable misclicks… the numbers may shift a little when that's done."));
  report.append(recentDaysSection(sessions));
  report.append(summarySection(stats));
  bugs ??= bugListSection();
  report.append(bugs);
  if (!stats.books.length) {
    report.append(h("p", "status", "Nothing read yet. Taps show up here after a book has been read on a device with demo mode off."));
    return;
  }
  report.append(overTimeSection(stats.weeks));
  report.append(hintsSection(counted, misclicks));
  if (!checkingMisclicks && pron) {
    report.append(misclickSection(counted, misclicks, pron));
    const suggested = suggestedNamesSection(counted, pron);
    if (suggested) report.append(suggested);
  }
  report.append(sessionsSection(sessions));
  const heading = h("h2", "section-title", "Books");
  report.append(heading);
  if (!progressive) {
    for (const b of stats.books) report.append(bookSection(b));
    report.append(howSection());
    return;
  }
  // One book per frame, so the sessions above can be read (and opened) while the books fill in.
  const slots = stats.books.map((b) => {
    const slot = h("section", "card book-loading");
    slot.append(h("h3", undefined, b.title), h("p", "muted", "Loading…"));
    report.append(slot);
    return slot;
  });
  report.append(howSection());
  let i = 0;
  const next = () => {
    if (gen !== renderGen || i >= slots.length) return;
    slots[i].replaceWith(bookSection(stats.books[i]));
    i++;
    setTimeout(next, 0);
  };
  setTimeout(next, 0);
}

/** Today's page number for an event (null when its page was deleted since). */
function placeOf(e: ReadingEvent): number | null | undefined {
  return typeof e.loc === "number" ? currentLoc(e.loc, e.t, removals[e.book]) : e.loc;
}

function probableMisclicks(evs: ReadingEvent[]): Map<string, Misclick> {
  return findMisclicks(evs, (e) => {
    const pl = placeOf(e);
    return typeof pl === "number" ? pageWords.get(`${e.book}|${pl}`) : undefined;
  });
}

function misclickText(x: number): string {
  return `${n(x)} probable misclick${x === 1 ? "" : "s"}`;
}

// ---------- summary ----------

/** Reading time on each of the last few days, today first: the same minutes as "Reading time by device". */
function recentDaysSection(sessions: SessionInfo[]): HTMLElement {
  const sec = h("section", "card recent-days");
  const days = minutesByDay(sessions);
  const total = days.reduce((m, d) => m + d.minutes, 0);
  sec.append(h("h2", undefined, `Reading time, last ${RECENT_DAYS} days`));
  const big = h("p", "hero");
  big.append(h("span", "hero-num", minutesText(total)), h("span", "hero-label", ` from ${days[days.length - 1].date} to today`));
  sec.append(big);
  const table = h("table", "device-table");
  const head = table.createTHead().insertRow();
  for (const t of ["Day", "Time", "Sessions"]) head.append(h("th", undefined, t));
  const body = table.createTBody();
  for (const d of days) {
    const row = body.insertRow();
    row.insertCell().textContent = d.label === d.date ? d.date : `${d.label} (${d.date})`;
    row.insertCell().textContent = minutesText(d.minutes);
    row.insertCell().textContent = n(d.sessions);
  }
  sec.append(table);
  sec.append(h("p", "chart-sub", "Time a book was open, demo mode and sessions marked as demo left out. Days run midnight to midnight, New York time; a session counts on the day it started."));
  return sec;
}

function summarySection(stats: ReadingStats): HTMLElement {
  const sec = h("section", "card summary");
  const t = stats.totals;
  if (t.wordsSeen > 0) {
    const big = h("p", "hero");
    big.append(h("span", "hero-num", formatRate(t.wordRate)), h("span", "hero-label", " of words tapped for help, not counting names"));
    sec.append(big);
    sec.append(
      h(
        "p",
        undefined,
        `${minutesText(t.minutes)} of reading in ${n(t.sessions)} session${t.sessions === 1 ? "" : "s"}. ` +
          `${n(t.wordsSeen)} words seen, ${n(t.taps)} tapped (${formatRate(t.rate)} counting names).`,
      ),
    );
    if (t.misclicks)
      sec.append(
        h(
          "p",
          "demo-note",
          `Left out: ${misclickText(t.misclicks)}, where a word was tapped and the word just above or below it straight after. ` +
            "The first tap most likely missed, so it isn't counted as a word tapped for help.",
        ),
      );
    sec.append(readAloudLine(t, t.taps - t.nameTaps));
    // Only weeks with enough reading to mean something.
    const real = stats.weeks.filter((w) => w.wordRate !== null && w.wordsSeen - w.namesSeen >= MIN_PROGRESS_WORDS);
    if (real.length >= 2) {
      const [prev, cur] = real.slice(-2);
      const tr = trend(cur.wordRate! - prev.wordRate!);
      const label = cur.start === weekStart(Date.now()) ? "This week" : `The week of ${dateText(cur.start)}`;
      const line =
        tr === "same"
          ? `${label}: ${formatRate(cur.wordRate)} of words tapped, about the same as the week before (${formatRate(prev.wordRate)}).`
          : `${label}: ${formatRate(cur.wordRate)} of words tapped, ${tr === "easier" ? "down" : "up"} from ${formatRate(prev.wordRate)} the week before.`;
      sec.append(h("p", `trend ${tr}`, line));
    }
  }
  const demo = stats.demo;
  sec.append(
    h(
      "p",
      "demo-note",
      demo.taps || demo.holds
        ? `Left out: ${n(demo.taps)} tap${demo.taps === 1 ? "" : "s"} and ${n(demo.holds)} hold${demo.holds === 1 ? "" : "s"} made in demo mode (${n(demo.sessions)} session${demo.sessions === 1 ? "" : "s"}). None of them are in these numbers.`
        : "No demo-mode taps to leave out.",
    ),
  );
  const waiting = pendingCount();
  if (waiting) sec.append(h("p", "demo-note", `This device still has ${n(waiting)} reading events waiting to reach ${BOOK_SERVER}.`));
  return sec;
}

// ---------- over time ----------

function overTimeSection(weeks: WeekStats[]): HTMLElement {
  const sec = h("section", "card");
  sec.append(h("h2", undefined, "Week by week"));
  // Every week from the first with reading (at most the last 12) to this one, empty weeks included.
  const byStart = new Map(weeks.map((w) => [w.start, w]));
  const last = weekStart(Date.now());
  const first = Math.max(weeks[0]?.start ?? last, last - (WEEKS_SHOWN - 1) * 7 * 86400000);
  const shown: { start: number; w?: WeekStats }[] = [];
  for (let t = first; t <= last; t = weekStart(t + 8 * 86400000)) shown.push({ start: t, w: byStart.get(t) });
  const label = (t: number) => dateText(t);

  sec.append(h("h3", undefined, "Words tapped for help"));
  sec.append(h("p", "chart-sub", "Share of the words seen each week that were tapped, not counting names. Lower means more words read without help."));
  const rateChart = h("div");
  sec.append(rateChart);
  renderBarChart(rateChart, {
    series: [{ name: "of words tapped", color: SERIES_1 }],
    bars: shown.map(({ start, w }) => ({
      label: label(start),
      values: [w?.wordRate ?? null],
      note: w && w.wordsSeen ? `${n(w.taps - w.nameTaps)} taps of ${n(w.wordsSeen - w.namesSeen)} words · ${minutesText(w.minutes)}` : "No reading",
    })),
    format: formatRate,
    tableHeads: ["Week of", "Tapped", ""],
    summary: "Share of words tapped per week",
    mode: "line",
  });

  sec.append(h("h3", undefined, "Hard words: new or coming back"));
  sec.append(
    h("p", "chart-sub", "Different words tapped each week (names left out). New words were never tapped before; coming back means tapped in an earlier week too."),
  );
  const wordsChart = h("div");
  sec.append(wordsChart);
  renderBarChart(wordsChart, {
    series: [
      { name: "new words", color: SERIES_1 },
      { name: "coming back", color: SERIES_2 },
    ],
    bars: shown.map(({ start, w }) => ({ label: label(start), values: [w ? w.newWords : null, w ? w.againWords : null] })),
    format: (v) => (Number.isInteger(v) ? n(v) : v.toFixed(1)),
    tableHeads: ["Week of", "New words", "Coming back", ""],
    summary: "New and returning hard words per week",
  });

  sec.append(h("h3", undefined, "Read aloud or tapped"));
  sec.append(
    h(
      "p",
      "chart-sub",
      "Bubbles or sentences read aloud with press and hold each week, next to single words tapped (names left out). " +
        "Holds that keep up with or outnumber taps can mean the voice is doing the reading.",
    ),
  );
  const holdChart = h("div");
  sec.append(holdChart);
  renderBarChart(holdChart, {
    series: [
      { name: "read aloud", color: SERIES_2 },
      { name: "words tapped", color: SERIES_1 },
    ],
    bars: shown.map(({ start, w }) => ({
      label: label(start),
      values: [w ? w.holds : null, w ? w.taps - w.nameTaps : null],
      note: w && w.holds ? `${n(w.holdWords)} words read aloud${w.holdShare === null ? "" : `, ${formatRate(w.holdShare)} of words seen`}${w.holdsHigh ? " · high" : ""}` : undefined,
    })),
    format: (v) => (Number.isInteger(v) ? n(v) : v.toFixed(1)),
    tableHeads: ["Week of", "Read aloud", "Words tapped", ""],
    summary: "Read-alouds and word taps per week",
    mode: "group",
  });
  return sec;
}

// ---------- sound-it-out hints ----------

/** What a tap gave, in a book with sound-it-out hints. */
const HINT_TEXT: Record<string, string> = { sounds: "hint: its sounds", syllables: "hint: syllables", blend: "hint: sounds run together", word: "the word" };

const WHY_TEXT: Record<string, string> = {
  name: "names",
  red: "red words",
  irregular: "other words that can't be sounded out",
  pattern: "words with a pattern not ticked yet",
  unmapped: "words not in the pronunciation dictionary",
  ambiguous: "words said two ways (read, wind)",
  short: "one-sound words",
  nosound: "words whose sounds couldn't be played",
};

const count = (v: number) => (Number.isInteger(v) ? n(v) : v.toFixed(1));

/** A tiny line of the share solved week by week, for one row of the pattern table. */
function sparkline(weeks: number[], by: Map<number, Outcome>): SVGSVGElement {
  const w = 96;
  const hgt = 22;
  const el = svg("svg", { viewBox: `0 0 ${w} ${hgt}`, width: w, height: hgt, class: "spark", role: "img" });
  const pts = weeks.flatMap((start, i) => {
    const share = solvedShare(by.get(start) ?? { solved: 0, needed: 0 });
    return share === null ? [] : [[weeks.length > 1 ? 4 + (i / (weeks.length - 1)) * (w - 8) : w / 2, hgt - 4 - share * (hgt - 8)] as const];
  });
  el.setAttribute("aria-label", pts.length ? "Share solved with hints, week by week" : "No weeks yet");
  if (pts.length > 1) el.append(svg("path", { d: `M${pts.map((p) => p.join(",")).join("L")}`, fill: "none", stroke: SERIES_1, "stroke-width": 1.5 }));
  for (const [x, y] of pts) el.append(svg("circle", { cx: x, cy: y, r: 2, fill: SERIES_1 }));
  return el;
}

function hintsSection(evs: ReadingEvent[], misclicks: ReadonlyMap<string, unknown>): HTMLElement {
  const sec = h("section", "card hints");
  sec.append(h("h2", undefined, "Sound-it-out hints"));
  const episodes = hintEpisodes(evs, misclicks);
  const stats: HintStats = hintStats(episodes);
  const hinted = stats.solved + stats.needed;
  if (!hinted) {
    sec.append(
      h(
        "p",
        "muted",
        "No hinted words yet. Switch hints on for a book in the reader (Aa, Grown-up settings), tick the patterns the reader knows, and the words worked out from a hint show up here.",
      ),
    );
    if (!hintLogReady)
      sec.append(h("p", "demo-note", `${cap(BOOK_SERVER)} needs a restart before it can store which hint each tap gave: restart the ebooks container.`));
    return sec;
  }
  const big = h("p", "book-rate");
  big.append(h("b", undefined, formatRate(solvedShare(stats))), document.createTextNode(" of hinted words were read from a hint, without hearing the word"));
  sec.append(big);
  sec.append(
    h(
      "p",
      "muted",
      `${n(hinted)} word${hinted === 1 ? " was" : "s were"} given hints: ${n(stats.solved)} solved with hints, ${n(stats.needed)} went on to hear the word. ` +
        "A word counts as solved when the taps on it stopped at a hint.",
    ),
  );

  const weeks = [...stats.weeks.keys()].sort((a, b) => a - b).slice(-WEEKS_SHOWN);
  sec.append(h("h3", undefined, "Solved with hints, week by week"));
  sec.append(h("p", "chart-sub", "Share of hinted words that were read from a hint. Higher means the hints are enough more often."));
  const chart = h("div");
  sec.append(chart);
  renderBarChart(chart, {
    series: [{ name: "solved with hints", color: SERIES_1 }],
    bars: weeks.map((start) => {
      const w = stats.weeks.get(start)!;
      return { label: dateText(start), values: [solvedShare(w)], note: `${n(w.solved)} solved, ${n(w.needed)} needed the word` };
    }),
    format: formatRate,
    tableHeads: ["Week of", "Solved with hints", ""],
    summary: "Share of hinted words solved with hints per week",
    mode: "line",
  });

  // A ticked pattern that keeps needing the word in several different words: its lesson may need repeating.
  const repeat = lessonsToRepeat(episodes, Date.now());
  sec.append(h("h3", undefined, "Lessons that may need repeating"));
  if (repeat.length) {
    sec.append(
      h(
        "p",
        "chart-sub",
        `Ticked patterns whose words kept needing the word in the last ${LESSON_DAYS} days: in ${LESSON_MIN_WORDS} or more different words, at least ${formatRate(LESSON_NEEDED_SHARE)} of the time, and clearly more often than hinted words without the pattern.`,
      ),
    );
    const list = h("ul", "read-aloud-list lessons");
    for (const l of repeat) {
      const li = h("li");
      const practiceLink = h("a", "practice-link", "Practice →");
      practiceLink.href = `./practice.html?pattern=${encodeURIComponent(l.id)}`;
      practiceLink.setAttribute("aria-label", `Practice words with ${patternLabel(l.id)}`);
      li.append(
        h("b", undefined, patternLabel(l.id)),
        document.createTextNode(
          `: needed the word ${n(l.needed)} of ${n(l.solved + l.needed)} times (${formatRate(l.neededShare)}), against ${formatRate(l.otherShare)} for other hinted words. In ${l.words.slice(0, 8).join(", ")}${l.words.length > 8 ? "…" : ""}. `,
        ),
        practiceLink,
      );
      list.append(li);
    }
    sec.append(list);
  } else {
    sec.append(
      h(
        "p",
        "muted",
        `No ticked pattern stands out. One is listed here when, in the last ${LESSON_DAYS} days, its words needed the word at least ${formatRate(LESSON_NEEDED_SHARE)} of the time in ${LESSON_MIN_WORDS} or more different words, and clearly more often than hinted words without it.`,
      ),
    );
  }
  const repeating = new Set(repeat.map((l) => l.id));

  sec.append(h("h3", undefined, "By pattern"));
  sec.append(
    h("p", "chart-sub", "Every pattern in a hinted word shares that word's result. The small line is the share solved with hints, week by week: a line that climbs is a pattern settling in."),
  );
  const table = h("table", "device-table");
  const head = table.createTHead().insertRow();
  for (const t of ["Pattern", "Hinted", "Solved", "Needed the word", "Solved with hints", "Week by week", ""]) head.append(h("th", undefined, t));
  const body = table.createTBody();
  for (const p of stats.patterns) {
    const row = body.insertRow();
    const name = row.insertCell();
    name.textContent = patternLabel(p.id);
    if (repeating.has(p.id)) name.append(" ", h("span", "badge flag", "may need repeating"));
    row.insertCell().textContent = n(p.solved + p.needed);
    row.insertCell().textContent = n(p.solved);
    row.insertCell().textContent = n(p.needed);
    row.insertCell().textContent = formatRate(solvedShare(p));
    row.insertCell().append(sparkline(weeks, p.weeks));
    const link = h("a", "practice-link", "Practice");
    link.href = `./practice.html?pattern=${encodeURIComponent(p.id)}`;
    link.setAttribute("aria-label", `Practice words with ${patternLabel(p.id)}`);
    row.insertCell().append(link);
  }
  sec.append(table);

  sec.append(h("h3", undefined, "By word"));
  sec.append(h("p", "chart-sub", "Each dot is one time the word was hinted, oldest first: ● solved with hints, ○ needed the word. Words that needed the word most come first."));
  const ul = h("ul", "chips");
  for (const w of stats.words.slice(0, 60)) {
    const li = h("li");
    const chip = h("span", `chip${w.needed > w.solved ? " repeated" : ""}`);
    chip.append(h("span", undefined, w.shown.length > 1 && w.shown === w.shown.toUpperCase() ? w.norm : w.shown));
    chip.append(h("small", undefined, `${w.history.map((ok) => (ok ? "●" : "○")).join("")} · ${n(w.solved)} of ${n(w.solved + w.needed)}`));
    chip.title = `${n(w.solved)} solved with hints, ${n(w.needed)} needed the word`;
    li.append(chip);
    ul.append(li);
  }
  sec.append(ul);
  if (stats.words.length > 60) sec.append(h("p", "muted", `…and ${n(stats.words.length - 60)} more.`));

  const said = saidOutright(evs, misclicks);
  const total = [...said.why.values()].reduce((a, b) => a + b, 0);
  if (total) {
    sec.append(h("h3", undefined, "Said straight away"));
    const parts = [...said.why.entries()].sort((a, b) => b[1] - a[1]).map(([why, c]) => `${n(c)} ${WHY_TEXT[why] ?? why}`);
    sec.append(h("p", "muted", `${n(total)} tapped word${total === 1 ? " was" : "s were"} said on the first tap in books with hints: ${parts.join(", ")}.`));
    const next = [...said.missing.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
    if (next.length)
      sec.append(h("p", "muted", `Patterns not ticked that most often stood in the way: ${next.map(([id, c]) => `${patternLabel(id)} (${n(c)})`).join("; ")}.`));
  }
  return sec;
}

// ---------- misclicks: red words against other words ----------

function rateText(r: MisclickRate): string {
  return r.taps ? `${n(r.misclicks)} of ${n(r.taps)} taps (${formatRate(r.rate)})` : "no taps yet";
}

function misclickSection(evs: ReadingEvent[], misclicks: ReadonlyMap<string, unknown>, dict: PronDict): HTMLElement {
  const kinds = new Map(bookKinds.map((b) => [b.id, b.kind]));
  for (const e of evs) if (e.kind) kinds.set(e.book, e.kind);
  const split: MisclickSplit = misclickSplit(evs, misclicks, (norm) => isRedWord(norm, dict), (e) => kinds.get(e.book) === "pages");
  const sec = h("section", "card");
  sec.append(h("h2", undefined, "Misclicks: red words and other words"));
  sec.append(
    h(
      "p",
      "chart-sub",
      "Red words are common words that can't be sounded out (the, said, you), so a tap says them at once. " +
        "This is how often a tap on one was a probable misclick, against every other word. Page books only.",
    ),
  );
  if (!split.red.taps && !split.other.taps) {
    sec.append(h("p", "muted", "No taps in page books yet."));
    return sec;
  }
  sec.append(h("p", undefined, `Red words: ${rateText(split.red)}. Other words: ${rateText(split.other)}.`));
  sec.append(h("p", undefined, `By length: words of three letters or fewer, ${rateText(split.short)}; longer words, ${rateText(split.long)}.`));
  const high = redMisclicksHigh(split);
  sec.append(
    h(
      "p",
      `trend ${high ? "harder" : "same"}`,
      high
        ? "That is high for red words. Switching on \"Short words glow for a moment before they are said\" (reader, Aa, Grown-up settings, Sound-it-out hints) lets a tap on the next word take a missed tap back."
        : `Not high for red words (high would be ${formatRate(HIGH_MISCLICK_RATE)} or more of at least ${MIN_MISCLICK_TAPS} taps), so short words are said at once. The glow-first delay is there to switch on in the reader's grown-up settings if this climbs.`,
    ),
  );
  const weeks = split.weeks.slice(-WEEKS_SHOWN);
  if (weeks.length) {
    const chart = h("div");
    sec.append(chart);
    renderBarChart(chart, {
      series: [
        { name: "red words", color: SERIES_2 },
        { name: "other words", color: SERIES_1 },
      ],
      bars: weeks.map((w) => ({
        label: dateText(w.start),
        values: [w.red.rate, w.other.rate],
        note: `red: ${rateText(w.red)} · other: ${rateText(w.other)}`,
      })),
      format: formatRate,
      tableHeads: ["Week of", "Red words", "Other words", ""],
      summary: "Share of taps that were probable misclicks, red words against other words, per week",
      mode: "group",
    });
  }
  if (split.redWords.length) {
    const d = h("details", "red-words");
    d.append(h("summary", undefined, `Red words tapped (${n(split.redWords.length)})`));
    d.append(h("p", "muted", split.redWords.map((w) => `${w.norm} ${count(w.taps)}×${w.misclicks ? ` (${count(w.misclicks)} misclick${w.misclicks === 1 ? "" : "s"})` : ""}`).join(", ")));
    sec.append(d);
  }
  return sec;
}

function suggestedNamesSection(evs: ReadingEvent[], dict: PronDict): HTMLElement | null {
  const candidates = suggestNames(evs, (w) => Boolean(dict.lookup(w)), lists, 3).slice(0, 30);
  if (!candidates.length) return null;
  const sec = h("section", "card suggested-names");
  sec.append(h("h2", undefined, `Suggested character & place names (${n(candidates.length)})`));
  sec.append(
    h(
      "p",
      "chart-sub",
      "Words not in the English dictionary that were tapped 3 or more times. Marking names keeps them out of your tap rate and Word Practice.",
    ),
  );
  const ul = h("ul", "chips name-suggestions");
  for (const c of candidates) {
    const li = h("li");
    const chip = h("span", "chip suggestion-chip");
    chip.append(h("span", undefined, `${c.shown} `), h("small", undefined, `${n(c.taps)}×`));
    const markBtn = h("button", "chip-action primary", "+ Name");
    markBtn.type = "button";
    markBtn.setAttribute("aria-label", `Mark ${c.shown} as a name`);
    markBtn.addEventListener("click", () => void toggleName(c.norm, true));
    const notBtn = h("button", "chip-action", "Not a name");
    notBtn.type = "button";
    notBtn.setAttribute("aria-label", `Mark ${c.shown} as not a name`);
    notBtn.addEventListener("click", () => void toggleName(c.norm, false));
    chip.append(markBtn, notBtn);
    li.append(chip);
    ul.append(li);
  }
  sec.append(ul);
  return sec;
}

// ---------- devices and sessions ----------

const FLAG_TEXT: Record<SessionFlag, string> = {
  "fast-flips": "Pages flipped fast",
  "tap-burst": "Burst of taps",
  late: "Late or early",
};

function clockText(t: number): string {
  return new Date(t).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function sessionsSection(sessions: SessionInfo[]): HTMLElement {
  const sec = h("section", "card sessions");
  sec.append(h("h2", undefined, "Devices and sessions"));

  const devices = timeByDevice(sessions);
  if (devices.length) {
    sec.append(h("h3", undefined, "Reading time by device"));
    sec.append(h("p", "chart-sub", "Time a book was open, demo mode left out. Each browser has its own tag in brackets; devices from before the tags show without one."));
    const table = h("table", "device-table");
    const head = table.createTHead().insertRow();
    for (const t of ["Device", "Sessions", "Time", "Last used"]) head.append(h("th", undefined, t));
    const body = table.createTBody();
    for (const d of devices) {
      const row = body.insertRow();
      row.insertCell().textContent = d.device;
      row.insertCell().textContent = n(d.sessions);
      row.insertCell().textContent = minutesText(d.minutes);
      row.insertCell().textContent = clockText(d.last);
    }
    sec.append(table);
  }

  sec.append(h("h3", undefined, "Recent sessions"));
  sec.append(
    h(
      "p",
      "chart-sub",
      "Every time a book was opened, demo mode included (marked). Open one to see its page flips and taps over time. " +
        "Flags point out sessions that don't look like ordinary reading, worth checking who was reading. " +
        "If one wasn't the reader, Mark as demo leaves it out of every number (Count it again puts it back).",
    ),
  );
  const list = h("div", "session-list");
  for (const s of sessions.slice(0, sessionsShown)) list.append(sessionRow(s));
  sec.append(list);
  if (sessions.length > sessionsShown) {
    const more = h("button", "btn more-sessions");
    more.type = "button";
    const label = () => {
      const left = sessions.length - sessionsShown;
      more.textContent = `Show ${n(Math.min(left, SESSIONS_SHOWN))} older sessions (${n(left)} more)`;
    };
    label();
    more.addEventListener("click", () => {
      const from = sessionsShown;
      sessionsShown += SESSIONS_SHOWN;
      for (const s of sessions.slice(from, sessionsShown)) list.append(sessionRow(s));
      if (sessionsShown >= sessions.length) more.remove();
      else label();
    });
    sec.append(more);
  }
  return sec;
}

function sessionRow(s: SessionInfo): HTMLElement {
  const d = h("details", `session${s.demo ? " demo" : ""}${s.flags.length && !s.demo ? " flagged" : ""}`);
  d.dataset.session = s.id;
  const sum = h("summary");
  const top = h("div", "session-top");
  top.append(h("b", undefined, clockText(s.start)), h("span", "muted", `${deviceLabel(s.device)} · ${minutesText(s.ms / 60000)}`));
  const byHand = marked.has(s.id);
  if (s.demo) top.append(h("span", "badge demo", byHand ? "Marked as demo" : "Demo"));
  for (const f of s.flags) top.append(h("span", "badge flag", FLAG_TEXT[f]));
  // Sessions read in demo mode are demo already; everything else can be marked, and marked ones unmarked.
  if (byHand || !s.demo) {
    const btn = h("button", "btn mark-btn", byHand ? "Count it again" : "Mark as demo");
    btn.type = "button";
    btn.title = byHand ? "Put this session back into the reading numbers" : "Leave this session out of the reading numbers, as if it was read in demo mode";
    btn.addEventListener("click", (e) => {
      // Inside <summary>: don't open or close the session too.
      e.preventDefault();
      e.stopPropagation();
      void markSession(s.id, !byHand);
    });
    top.append(btn);
  }
  sum.append(top);
  const plural = (x: number, one: string, many = `${one}s`) => `${n(x)} ${x === 1 ? one : many}`;
  sum.append(
    h(
      "div",
      "muted",
      `${s.title} · ${plural(s.pages, "page")} · ${plural(s.taps, "tap")}` +
        (s.slowTaps ? ` (+${n(s.slowTaps)} ${s.marks.some((m) => m.hint) ? "more on the same word" : "slow"})` : "") +
        (s.misclicks ? ` · ${misclickText(s.misclicks)}` : "") +
        ` · ${plural(s.holds, "read-aloud")}` +
        (s.wordRate !== null ? ` · ${formatRate(s.wordRate)} of words tapped` : ""),
    ),
  );
  d.append(sum);
  // Build the details only when opened: thirty SVGs nobody looks at are wasted work.
  sessionBodies.set(d, () => sessionBody(s));
  d.addEventListener("toggle", () => {
    if (d.open) openSession(d);
  });
  return d;
}

const sessionBodies = new WeakMap<HTMLDetailsElement, () => HTMLElement>();

/** Open a session row, building its body now (not on the next toggle event) so the page height is right at once. */
function openSession(d: HTMLDetailsElement): void {
  if (!d.querySelector(".session-body")) d.append(sessionBodies.get(d)!());
  d.open = true;
}

/** An opened session: its tap rate, the words tapped, what was read aloud, then the timeline. */
function sessionBody(s: SessionInfo): HTMLElement {
  const body = h("div", "session-body");
  const real = s.wordsSeen - s.namesSeen;
  if (s.wordsSeen > 0) {
    const p = h("p", "session-rate");
    p.append(
      h("b", undefined, formatRate(s.wordRate)),
      document.createTextNode(
        ` of words tapped: ${n(s.taps - s.nameTaps)} tap${s.taps - s.nameTaps === 1 ? "" : "s"} on ${n(real)} words over ${n(s.pages)} page${s.pages === 1 ? "" : "s"}, not counting names` +
          (s.nameTaps ? ` (${n(s.nameTaps)} tap${s.nameTaps === 1 ? "" : "s"} on names)` : "") +
          ".",
      ),
    );
    body.append(p);
  } else if (s.taps) {
    body.append(h("p", "muted", "No page counted as seen in this session, so there's no tap rate."));
  }

  const words = s.words.filter((w) => !w.name);
  const names = s.words.filter((w) => w.name);
  if (s.words.length) {
    body.append(h("h4", undefined, `Words tapped (${n(words.length)})`));
    body.append(h("p", "chart-sub", "In the order they were first tapped, with the page. Tap a word to mark it as a name."));
    if (words.length) body.append(sessionChips(words, false));
    if (names.length) {
      body.append(h("p", "chart-sub", "Names (not counted):"));
      body.append(sessionChips(names, true));
    }
  }

  const holds = s.marks.filter((m) => m.type === "hold");
  if (holds.length) {
    body.append(h("h4", undefined, `Read aloud (${n(holds.length)})`));
    const ul = h("ul", "read-aloud-list");
    for (const m of holds) {
      const li = h("li");
      li.append(h("span", "muted", `p. ${m.page ?? "?"}`), document.createTextNode(` ${m.word || "(no text)"}`));
      ul.append(li);
    }
    body.append(ul);
  }

  const misses = [...detected.values()].filter((m) => m.tap.session === s.id).sort((a, b) => a.tap.t - b.tap.t);
  if (misses.length) {
    body.append(h("h4", undefined, `Probable misclicks (${n(s.misclicks)})`));
    body.append(
      h(
        "p",
        "chart-sub",
        "Tapped, then the word just above or below it straight after. Not counted as taps. " +
          "If both were hard words read one after the other, tap Not a misclick to count the first tap again.",
      ),
    );
    const ul = h("ul", "read-aloud-list misclick-list");
    for (const m of misses) {
      const real = notMisclicks.has(m.tap.id);
      const li = h("li", real ? "not-misclick" : undefined);
      const page = placeOf(m.tap);
      li.append(h("span", "muted", `p. ${typeof page === "number" ? page + 1 : "?"}`), document.createTextNode(` ${m.word || "?"} → ${m.meant || "?"}`));
      if (real) li.append(h("span", "muted", " · counted as a tap"));
      const btn = h("button", "btn mark-btn", real ? "Misclick after all" : "Not a misclick");
      btn.type = "button";
      btn.title = real ? "Leave this tap out again, as a misclick" : `Count the tap on ${m.word} as a word tapped for help`;
      btn.addEventListener("click", () => void markMisclick(m.tap.id, real));
      li.append(btn);
      ul.append(li);
    }
    body.append(ul);
  }

  body.append(h("h4", undefined, "Timeline"));
  body.append(timeline(s));
  return body;
}

function sessionChips(words: SessionInfo["words"], areNames: boolean): HTMLElement {
  const ul = h("ul", "chips");
  for (const w of words) {
    const li = h("li");
    const b = h("button", "chip");
    b.type = "button";
    b.append(h("span", undefined, w.shown.length > 1 && w.shown === w.shown.toUpperCase() ? w.norm : w.shown));
    const times = w.taps > 1 ? `${w.taps}× · ` : "";
    b.append(h("small", undefined, `${times}p. ${w.page ?? "?"}${w.slowTaps ? " · slow" : ""}`));
    b.title = areNames ? "Count this word again (not a name)" : "Mark as a name";
    b.addEventListener("click", () => void toggleName(w.norm, !areNames));
    li.append(b);
    ul.append(li);
  }
  return ul;
}

const SVG_NS = "http://www.w3.org/2000/svg";
function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, title?: string): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  if (title) e.append(Object.assign(document.createElementNS(SVG_NS, "title"), { textContent: title }));
  return e;
}

/** Page flips as ticks along the top row, taps and read-alouds as dots on their own rows, across the session's minutes. */
function timeline(s: SessionInfo): HTMLElement {
  const wrap = h("div", "timeline");
  if (!s.marks.length) {
    wrap.append(h("p", "muted", "The book was opened and closed without turning to a page."));
    return wrap;
  }
  const width = 760;
  const m = { left: 84, right: 12 };
  const rows = { view: 22, tap: 50, hold: 78 };
  const height = 108;
  const span = Math.max(s.ms, ...s.marks.map((k) => k.at), 60000);
  const x = (at: number) => m.left + (at / span) * (width - m.left - m.right);
  const el = svg("svg", { viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": `Timeline of ${s.title}, ${clockText(s.start)}` });
  for (const [label, y] of [["Page flips", rows.view], ["Taps", rows.tap], ["Read aloud", rows.hold]] as const) {
    el.append(svg("line", { x1: m.left, x2: width - m.right, y1: y, y2: y, class: "grid" }));
    const t = svg("text", { x: 0, y: y + 4, class: "tick" });
    t.textContent = label;
    el.append(t);
  }
  // Minute ticks along the bottom: every 1, 5 or 10 minutes depending on length.
  const mins = span / 60000;
  const step = mins <= 8 ? 1 : mins <= 40 ? 5 : 10;
  for (let k = 0; k <= mins; k += step) {
    const t = svg("text", { x: x(k * 60000), y: height - 4, "text-anchor": "middle", class: "tick" });
    t.textContent = `${k} min`;
    el.append(t);
  }
  const since = (at: number) => {
    const sec = Math.round(at / 1000);
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  };
  let lastLabel = -Infinity;
  for (const k of s.marks) {
    const cx = x(k.at);
    if (k.type === "view") {
      el.append(svg("line", { x1: cx, x2: cx, y1: rows.view - 8, y2: rows.view + 8, class: "flip" }, `${since(k.at)} · page ${k.page ?? "?"}`));
      if (cx - lastLabel > 22 && k.page) {
        const t = svg("text", { x: cx, y: rows.view - 11, "text-anchor": "middle", class: "tick" });
        t.textContent = String(k.page);
        el.append(t);
        lastLabel = cx;
      }
    } else if (k.type === "hold") {
      el.append(svg("rect", { x: cx - 3.5, y: rows.hold - 3.5, width: 7, height: 7, rx: 1.5, class: "mark-hold" }, `${since(k.at)} · read aloud on page ${k.page ?? "?"}`));
    } else {
      const miss = k.meant !== undefined;
      el.append(
        svg(
          "circle",
          { cx, cy: miss ? rows.tap - 8 : rows.tap, r: k.type === "slowtap" ? 2.5 : 3.5, class: miss ? "mark-miss" : k.type === "slowtap" ? "mark-slow" : "mark-tap" },
          `${since(k.at)} · ${k.word ?? "a word"}${k.hint ? ` (${HINT_TEXT[k.hint] ?? k.hint})` : k.type === "slowtap" ? " (slow)" : ""}${miss ? ` (probable misclick, then ${k.meant})` : ""} on page ${k.page ?? "?"}`,
        ),
      );
    }
  }
  wrap.append(el);
  wrap.append(
    h(
      "p",
      "chart-sub",
      "Numbers along the top are the page turned to. Hover or tap a mark for the time and word." +
        (s.misclicks ? " Grey dots just above the taps are probable misclicks." : ""),
    ),
  );
  return wrap;
}

// ---------- per book ----------

function bookSection(b: BookStats): HTMLElement {
  const sec = h("section", "card book");
  const head = h("div", "book-head");
  head.append(h("h3", undefined, b.title), h("span", "muted", `last read ${dateText(b.lastRead)}`));
  sec.append(head);

  const big = h("p", "book-rate");
  big.append(h("b", undefined, formatRate(b.wordRate)), document.createTextNode(" of words tapped, not counting names"));
  sec.append(big);
  sec.append(
    h(
      "p",
      "muted",
      `${n(b.wordsSeen)} words seen · ${n(b.taps)} taps (${formatRate(b.rate)} with names; ${n(b.nameTaps)} on names) · ` +
        `${n(b.sessions)} session${b.sessions === 1 ? "" : "s"}, ${minutesText(b.minutes)}` +
        (b.misclicks ? ` · ${misclickText(b.misclicks)} left out` : ""),
    ),
  );
  sec.append(readAloudLine(b, b.taps - b.nameTaps, "muted"));

  // Did it get easier through the book?
  if (b.progress) {
    const p = b.progress;
    const tr = trend(p.change);
    const lead = tr === "easier" ? "Getting easier" : tr === "harder" ? "Getting harder" : "About the same through the book";
    sec.append(
      h(
        "p",
        `trend ${tr}`,
        `${lead}: ${formatRate(p.early.wordRate)} of words tapped in ${p.early.label.toLowerCase()}, ${formatRate(p.late.wordRate)} in ${p.late.label.toLowerCase()}.`,
      ),
    );
  } else {
    sec.append(h("p", "muted", "Not enough read yet to tell whether it gets easier through the book."));
  }

  if (b.locs.length > 1) {
    sec.append(h("h4", undefined, b.kind === "text" && b.locs.some((l) => !/^Parts? /.test(l.label)) ? "Through the book, by chapter" : "Through the book"));
    const chart = h("div");
    sec.append(chart);
    renderBarChart(chart, {
      series: [{ name: "of words tapped", color: SERIES_1 }],
      bars: b.locs.map((l) => ({
        label: l.label,
        values: [l.wordRate],
        note: `${n(l.taps - l.nameTaps)} taps of ${n(l.wordsSeen - l.namesSeen)} words`,
      })),
      format: formatRate,
      tableHeads: [b.kind === "text" ? "Part" : "Pages", "Tapped", ""],
      summary: `Share of words tapped through ${b.title}`,
      mode: "line",
      height: 170,
    });
  }

  const words = b.words.filter((w) => !w.name);
  const names = b.words.filter((w) => w.name);
  if (words.length) {
    sec.append(h("h4", undefined, "Words tapped most"));
    const repeated = words.filter((w) => w.repeated).length;
    sec.append(
      h(
        "p",
        "chart-sub",
        repeated
          ? `Highlighted words were tapped in more than one reading session (${n(repeated)} of ${n(words.length)}). Tap a word to mark it as a name.`
          : "Tap a word to mark it as a name.",
      ),
    );
    sec.append(wordChips(words.slice(0, 40), false));
    if (words.length > 40) sec.append(h("p", "muted", `…and ${n(words.length - 40)} more.`));
  }
  if (names.length) {
    sec.append(h("h4", undefined, "Names tapped (not counted)"));
    sec.append(h("p", "chart-sub", "Tap one that isn't a name to count it again."));
    sec.append(wordChips(names, true));
  }
  return sec;
}

function wordChips(words: BookStats["words"], areNames: boolean): HTMLElement {
  const ul = h("ul", "chips");
  for (const w of words) {
    const li = h("li");
    const b = h("button", `chip${w.repeated && !areNames ? " repeated" : ""}`);
    b.type = "button";
    // Comic lettering is all capitals; show it as a word, not a shout.
    b.append(h("span", undefined, w.shown.length > 1 && w.shown === w.shown.toUpperCase() ? w.norm : w.shown));
    const count = w.repeated ? `${w.taps}× · ${w.sessions} sessions` : `${w.taps}×`;
    b.append(h("small", undefined, count));
    b.title = areNames ? "Count this word again (not a name)" : "Mark as a name";
    b.addEventListener("click", () => void toggleName(w.norm, !areNames));
    li.append(b);
    ul.append(li);
  }
  return ul;
}

async function markSession(id: string, demo: boolean): Promise<void> {
  if (!marksReady) {
    alert(`${cap(BOOK_SERVER)} needs a restart before sessions can be marked: restart the ebooks container, then reload this page.`);
    return;
  }
  try {
    const r = await fetch("/api/marks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session: id, demo }) });
    if (!r.ok) throw new Error(String(r.status));
    marked = new Set(((await r.json()) as { demoSessions: string[] }).demoSessions);
  } catch {
    alert(`Couldn't save that to ${BOOK_SERVER}. Try again.`);
    return;
  }
  rerender();
}

async function markMisclick(tap: string, misclick: boolean): Promise<void> {
  if (!misclickMarksReady) {
    alert(`${cap(BOOK_SERVER)} needs a restart before misclicks can be marked: restart the ebooks container, then reload this page.`);
    return;
  }
  try {
    const r = await fetch("/api/marks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tap, misclick }) });
    if (!r.ok) throw new Error(String(r.status));
    notMisclicks = new Set(((await r.json()) as { notMisclicks?: string[] }).notMisclicks ?? []);
  } catch {
    alert(`Couldn't save that to ${BOOK_SERVER}. Try again.`);
    return;
  }
  rerender();
}

/** Render again after a change, keeping the scroll position and the sessions that were open. */
function rerender(): void {
  const open = new Set([...document.querySelectorAll<HTMLDetailsElement>("details.session[open]")].map((d) => d.dataset.session));
  const y = scrollY;
  render();
  for (const d of document.querySelectorAll<HTMLDetailsElement>("details.session")) if (open.has(d.dataset.session)) openSession(d);
  scrollTo(0, y);
}

async function toggleName(norm: string, isName: boolean): Promise<void> {
  const names = new Set(lists.names);
  const notNames = new Set(lists.notNames);
  if (isName) {
    names.add(norm);
    notNames.delete(norm);
  } else {
    names.delete(norm);
    notNames.add(norm);
  }
  const next = { names: [...names], notNames: [...notNames] };
  try {
    const r = await fetch("/api/names", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(next) });
    if (!r.ok) throw new Error(String(r.status));
    lists = await r.json();
  } catch {
    alert(`Couldn't save that to ${BOOK_SERVER}. Try again.`);
    return;
  }
  rerender();
}

function howSection(): HTMLElement {
  const d = h("details", "card how");
  d.append(h("summary", undefined, "How these numbers work"));
  for (const line of [
    "A page (or a screenful of a text book) counts as seen after it has been open for 3 seconds, or as soon as a word on it is tapped. Flipping back to it in the same session doesn't count it twice.",
    "Words tapped = quick taps on a word. The slower second tap on the same word is the same request for help and isn't counted again. Press-and-hold on a sentence or bubble is counted separately.",
    `Probable misclicks: a tap followed within ${MISCLICK_MS / 1000} seconds by a tap on the word on the line just above or below it, roughly over it, on the same page. The first tap most likely missed the word meant, so it's left out of the taps, the rate and the words tapped, and counted on its own. When it was really two hard words in a row, open the session and tap Not a misclick. Only page books (photos and screenshots), where the reader knows where each word sits.`,
    `Read aloud = press-and-hold on a bubble or sentence, which reads the whole thing out. It's flagged as "lots of read-aloud" once there are at least ${MIN_FLAG_HOLDS} holds and they have read out ${formatRate(HIGH_HOLD_SHARE)} or more of the words seen: a sign the voice may be reading words that could be read without help.`,
    "Names are spotted from the book's capital letters (always capitalized, and capitalized mid-sentence). Comic lettering is all capitals, so in comics names have to be marked by hand: tap the word above.",
    "Getting easier compares the first third of what was read with the last third, in page order.",
    "Sound-it-out hints (a book's grown-up setting): the first tap on a word made of patterns ticked as known plays its sounds, the next a stronger hint, the last the word. A hinted word still counts once as a word tapped; its further taps are counted like slow re-taps. It is solved with hints when the taps stopped at a hint, and needed the word when a tap went on to say it. A tap that caught a neighbouring word in the middle of a hint is a probable misclick, not a hint step.",
    `A lesson that may need repeating: a ticked pattern whose hinted words, over the last ${LESSON_DAYS} days, needed the word at least ${formatRate(LESSON_NEEDED_SHARE)} of the time, in ${LESSON_MIN_WORDS} or more different words, and at least 15 points more often than hinted words without that pattern. The comparison is what keeps a pattern that is in nearly every word (single consonants) from being blamed for its neighbours. One hard word on its own never flags a pattern.`,
    "Red words are worked out from the pronunciation dictionary, not a hand-made list: a word among the few thousand most common that the phonogram table can't sound out.",
    "Demo mode taps (shown with a purple banner on the device) are left out entirely, and so are sessions marked as demo here afterwards.",
    `Session flags: "pages flipped fast" when five or more pages were turned at under ${FAST_FLIP_SECONDS} seconds a page (the middle value); "burst of taps" when ${BURST_TAPS} taps came within ${BURST_SECONDS} seconds; "late or early" when the book was opened between ${LATE_FROM}:00 and ${LATE_UNTIL}:00.`,
  ])
    d.append(h("p", undefined, line));
  return d;
}

void load();
initBugReport(() => ({ page: "Reading report" }));
