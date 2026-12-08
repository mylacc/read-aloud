import { describe, expect, it } from "vitest";
import { normalizeWord, defaultDemo, deviceName, type ReadingEvent } from "../src/lib/readinglog";
import { bookProgress, computeStats, formatRate, groupLocs, weekStart } from "../src/lib/readingstats";
import { findNames, pageSentences } from "../src/lib/names";

let n = 0;
const ev = (e: Partial<ReadingEvent> & Pick<ReadingEvent, "type" | "t">): ReadingEvent => ({
  id: `e${n++}`,
  session: "s1",
  book: "b1",
  ...e,
});
const at = (y: number, m: number, d: number, h = 18) => new Date(y, m - 1, d, h).getTime();

describe("normalizeWord", () => {
  it("lower-cases, strips edge punctuation and straightens apostrophes", () => {
    expect(normalizeWord("Don’t!")).toBe("don't");
    expect(normalizeWord("“RUN,”")).toBe("run");
    expect(normalizeWord("amaz-")).toBe("amaz");
    expect(normalizeWord("well-known.")).toBe("well-known");
  });
});

describe("demo default", () => {
  it("is on for a Mac and off for an iPad (which reports itself as a Mac with touch)", () => {
    const mac = { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 0 };
    const ipad = { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 5 };
    expect(deviceName(mac)).toBe("Mac");
    expect(deviceName(ipad)).toBe("iPad");
    expect(defaultDemo("Mac")).toBe(true);
    expect(defaultDemo("iPad")).toBe(false);
  });
});

describe("computeStats", () => {
  const t0 = at(2026, 10, 14);
  const base: ReadingEvent[] = [
    ev({ type: "session_start", t: t0, title: "Zylar", kind: "pages" }),
    ev({ type: "view", t: t0 + 1000, loc: 0, words: 50 }),
    ev({ type: "tap", t: t0 + 2000, loc: 0, word: "Summit,", norm: "summit" }),
    ev({ type: "slowtap", t: t0 + 3000, loc: 0, word: "Summit,", norm: "summit" }),
    ev({ type: "view", t: t0 + 4000, loc: 1, words: 50 }),
    ev({ type: "tap", t: t0 + 5000, loc: 1, word: "monster", norm: "monster" }),
    ev({ type: "tap", t: t0 + 6000, loc: 1, word: "Summit", norm: "summit" }),
    ev({ type: "hold", t: t0 + 7000, loc: 1, word: "The monster roared.", words: 3 }),
    // Flipping back to page 1 in the same session doesn't count its words twice.
    ev({ type: "view", t: t0 + 8000, loc: 0, words: 50 }),
    ev({ type: "session_end", t: t0 + 10 * 60000, ms: 10 * 60000 }),
  ];

  it("divides quick taps by words seen, once per page per session", () => {
    const s = computeStats(base);
    const b = s.books[0];
    expect(b.title).toBe("Zylar");
    expect(b.taps).toBe(3);
    expect(b.slowTaps).toBe(1);
    expect(b.holds).toBe(1);
    expect(b.wordsSeen).toBe(100);
    expect(b.rate).toBeCloseTo(0.03);
    expect(b.minutes).toBeCloseTo(10);
    expect(b.locs.map((l) => [l.label, l.taps, l.wordsSeen])).toEqual([
      ["Page 1", 1, 50],
      ["Page 2", 2, 50],
    ]);
    expect(s.totals.rate).toBeCloseTo(0.03);
  });

  it("ranks words by sessions then taps and marks words that come back in another session", () => {
    const later = at(2026, 10, 15);
    const s = computeStats([
      ...base,
      ev({ type: "view", t: later, session: "s2", loc: 2, words: 40 }),
      ev({ type: "tap", t: later + 1, session: "s2", loc: 2, word: "monster", norm: "monster" }),
    ]);
    const words = s.books[0].words;
    expect(words.map((w) => [w.norm, w.taps, w.sessions, w.repeated])).toEqual([
      ["monster", 2, 2, true],
      ["summit", 2, 1, false],
    ]);
    expect(words[1].shown).toBe("Summit");
    expect(s.books[0].sessions).toBe(2);
    expect(s.books[0].wordsSeen).toBe(140);
  });

  it("leaves demo events out of every number and counts them", () => {
    const s = computeStats([
      ...base,
      ev({ type: "session_start", t: t0, session: "d", demo: true, title: "Zylar" }),
      ev({ type: "view", t: t0, session: "d", loc: 5, words: 1000, demo: true }),
      ev({ type: "tap", t: t0, session: "d", loc: 5, word: "dragon", norm: "dragon", demo: true }),
      ev({ type: "slowtap", t: t0, session: "d", loc: 5, word: "dragon", norm: "dragon", demo: true }),
      ev({ type: "hold", t: t0, session: "d", loc: 5, word: "x", demo: true }),
    ]);
    expect(s.demo).toEqual({ taps: 2, holds: 1, sessions: 1 });
    expect(s.books[0].wordsSeen).toBe(100);
    expect(s.books[0].words.some((w) => w.norm === "dragon")).toBe(false);
    expect(s.totals.sessions).toBe(1);
  });

  it("splits weeks on local Mondays and tells new words from words seen in an earlier week", () => {
    const mon = at(2026, 10, 12, 9);
    const nextMon = at(2026, 10, 19, 9);
    const s = computeStats([
      ev({ type: "view", t: mon, loc: 0, words: 100 }),
      ev({ type: "tap", t: mon, loc: 0, word: "cat", norm: "cat" }),
      ev({ type: "tap", t: mon, loc: 0, word: "dog", norm: "dog" }),
      ev({ type: "view", t: nextMon, session: "s2", loc: 1, words: 200 }),
      ev({ type: "tap", t: nextMon, session: "s2", loc: 1, word: "cat", norm: "cat" }),
      ev({ type: "tap", t: nextMon, session: "s2", loc: 1, word: "owl", norm: "owl" }),
      ev({ type: "tap", t: nextMon, session: "s2", loc: 1, word: "owl", norm: "owl" }),
    ]);
    expect(s.weeks.map((w) => [new Date(w.start).getDate(), w.taps, w.wordsSeen, w.newWords, w.againWords])).toEqual([
      [12, 2, 100, 2, 0],
      [19, 3, 200, 1, 1],
    ]);
    expect(s.weeks[0].rate).toBeCloseTo(0.02);
    expect(s.weeks[1].rate).toBeCloseTo(0.015);
  });

  it("counts read-alouds by press and hold and flags them when they cover a big share of the words seen", () => {
    expect(computeStats(base).books[0]).toMatchObject({ holds: 1, holdWords: 3, holdShare: 0.03, holdsHigh: false });
    const holds = Array.from({ length: 5 }, (_, i) => ev({ type: "hold", t: t0 + 9000 + i, loc: 1, word: "x", words: 6 }));
    const s = computeStats([...base, ...holds]);
    expect(s.books[0]).toMatchObject({ holds: 6, holdWords: 33, holdsHigh: true });
    expect(s.books[0].holdShare).toBeCloseTo(0.33);
    expect(s.weeks[0]).toMatchObject({ holds: 6, holdWords: 33, holdsHigh: true });
    expect(s.totals).toMatchObject({ holds: 6, holdsHigh: true });
    // Demo holds stay out.
    const demo = holds.map((e) => ({ ...e, id: e.id + "d", demo: true }));
    expect(computeStats([...base, ...demo]).books[0]).toMatchObject({ holds: 1, holdsHigh: false });
  });

  it("has no rate when no words were seen", () => {
    const s = computeStats([ev({ type: "tap", t: t0, word: "a", norm: "a" })]);
    expect(s.books[0].rate).toBeNull();
    expect(formatRate(s.books[0].rate)).toBe("—");
  });
});

describe("weekStart", () => {
  it("goes back to Monday midnight, and a Sunday belongs to the week before", () => {
    expect(new Date(weekStart(at(2026, 10, 14))).getDate()).toBe(12);
    expect(new Date(weekStart(at(2026, 10, 18, 23))).getDate()).toBe(12);
    expect(new Date(weekStart(at(2026, 10, 19, 0))).getDate()).toBe(19);
  });
});

describe("groupLocs", () => {
  it("bundles a long comic into runs of pages", () => {
    const per = new Map<number, { taps: number; wordsSeen: number }>();
    for (let i = 0; i < 139; i++) per.set(i, { taps: i % 2, wordsSeen: 10 });
    const g = groupLocs(per, "pages", 24);
    expect(g.length).toBeLessThanOrEqual(24);
    expect(g[0]).toMatchObject({ label: "Pages 1–6", from: 0, to: 5, taps: 3, wordsSeen: 60 });
    expect(g[g.length - 1].to).toBe(138);
  });

  it("groups a text book by chapter heading", () => {
    const per = new Map([
      [0, { taps: 1, wordsSeen: 100, chapter: "Chapter 1" }],
      [1, { taps: 3, wordsSeen: 100, chapter: "Chapter 1" }],
      [2, { taps: 0, wordsSeen: 100, chapter: "Chapter 2" }],
    ]);
    expect(groupLocs(per, "text").map((l) => [l.label, l.taps, l.rate])).toEqual([
      ["Chapter 1", 4, 0.02],
      ["Chapter 2", 0, 0],
    ]);
  });

  it("formats small and zero rates", () => {
    expect(formatRate(0.005)).toBe("0.5%");
    expect(formatRate(0)).toBe("0%");
    expect(formatRate(0.104)).toBe("10%");
  });
});

describe("names", () => {
  it("finds words always capitalized and seen mid-sentence", () => {
    const names = findNames([
      ["Zylar", "ran", "to", "Camp", "Pine-Ridge."],
      ["Then", "Baxter", "said", "I", "know", "Zylar."],
      ["The", "camp", "was", "quiet."],
    ]);
    expect([...names].sort()).toEqual(["baxter", "pine-ridge", "zylar"]);
  });

  it("finds nothing in all-caps comic lettering", () => {
    expect(findNames([["WHERE", "IS", "ZYLAR?"], ["BAXTER", "SAID", "HI", "ZYLAR."]]).size).toBe(0);
  });

  it("splits page bubbles into sentences at end punctuation", () => {
    expect(pageSentences([["Hi.", "Baxter", "ran"], ["Go!"]])).toEqual([["Hi."], ["Baxter", "ran"], ["Go!"]]);
  });

  it("gives a rate without names, using the names counted on each page", () => {
    const t = at(2026, 10, 14);
    const s = computeStats([
      ev({ type: "view", t, loc: 0, words: 100, names: 10 }),
      ev({ type: "tap", t, loc: 0, word: "Zylar", norm: "zylar", name: true }),
      ev({ type: "tap", t, loc: 0, word: "Maribel", norm: "maribel" }),
      ev({ type: "tap", t, loc: 0, word: "monster", norm: "monster" }),
      ev({ type: "tap", t, loc: 0, word: "Will", norm: "will", name: true }),
    ], {}, { names: ["maribel"], notNames: ["will"] });
    const b = s.books[0];
    expect(b.rate).toBeCloseTo(0.04);
    // zylar (spotted) and maribel (marked by hand) are names; will was un-marked.
    expect(b.nameTaps).toBe(2);
    expect(b.wordRate).toBeCloseTo(2 / 90);
    expect(b.words.filter((w) => w.name).map((w) => w.norm).sort()).toEqual(["maribel", "zylar"]);
    expect(s.weeks[0].newWords).toBe(2);
  });
});

describe("bookProgress", () => {
  const per = (rates: number[], words = 100) =>
    new Map(rates.map((r, i) => [i, { taps: Math.round(r * words), nameTaps: 0, wordsSeen: words, namesSeen: 0 }]));

  it("compares the first third of what was read with the last third", () => {
    const p = bookProgress(per([0.1, 0.1, 0.08, 0.06, 0.04, 0.02]), "pages")!;
    expect(p.early).toMatchObject({ label: "Pages 1–2", taps: 20, wordsSeen: 200 });
    expect(p.late).toMatchObject({ label: "Pages 5–6", taps: 6, wordsSeen: 200 });
    expect(p.change).toBeCloseTo(-0.07);
  });

  it("says nothing when too little was read", () => {
    expect(bookProgress(per([0.1, 0.1, 0.1], 40), "pages")).toBeNull();
    expect(bookProgress(per([0.1, 0.1]), "pages")).toBeNull();
  });
});

describe("reading log queue", () => {
  it("keeps events until the server confirms them, and flushes again later", async () => {
    const { logEvent, flush, pendingCount } = await import("../src/lib/readinglog");
    localStorage.clear();
    const sent: unknown[] = [];
    let up = false;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      if (!up) throw new TypeError("offline");
      sent.push(...JSON.parse(String(init.body)).events);
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await flush(); // nothing queued: must not leave the flusher stuck
    logEvent({ type: "tap", session: "s", book: "b", word: "cat", norm: "cat" });
    await flush();
    expect(pendingCount()).toBe(1);
    up = true;
    await flush();
    expect(pendingCount()).toBe(0);
    expect(sent).toHaveLength(1);
  });
});
