import { describe, expect, it } from "vitest";
import type { ReadingEvent } from "../src/lib/readinglog";
import type { WordBox } from "../src/lib/bubbles";
import { findMisclicks, onAdjacentLine } from "../src/lib/misclicks";
import { computeStats } from "../src/lib/readingstats";
import { listSessions } from "../src/lib/sessions";

const w = (text: string, x0: number, y0: number, x1 = x0 + 60, y1 = y0 + 20): WordBox => ({ text, x0, y0, x1, y1, confidence: 90 });

// A bubble of three centred lines, 30 px apart, then a second bubble far below.
//   THE   ROAD   TO
//   LEGENDARY  WILD
//      PROTECTOR
const page: WordBox[] = [
  w("THE", 100, 100), // 0
  w("ROAD", 170, 100), // 1
  w("TO", 240, 100, 270), // 2
  w("LEGENDARY", 110, 130, 220), // 3
  w("WILD", 230, 130), // 4
  w("PROTECTOR", 160, 160, 280), // 5
  w("THE", 100, 400), // 6
];

let id = 0;
const tap = (word: string, t: number, extra: Partial<ReadingEvent> = {}): ReadingEvent => ({
  id: `e${id++}`,
  type: "tap",
  t,
  session: "s1",
  book: "b1",
  loc: 0,
  word,
  norm: word.toLowerCase(),
  ...extra,
});
const find = (evs: ReadingEvent[]) => findMisclicks(evs, (e) => (e.book === "b1" && e.loc === 0 ? page : undefined));

describe("onAdjacentLine", () => {
  it("is true for the word just below, false for the same line or two lines away", () => {
    expect(onAdjacentLine(page[1], page[3])).toBe(true);
    expect(onAdjacentLine(page[0], page[1])).toBe(false);
    expect(onAdjacentLine(page[1], page[5])).toBe(false);
    expect(onAdjacentLine(page[0], page[6])).toBe(false);
  });
});

describe("findMisclicks", () => {
  it("marks a tap followed quickly by the word on the next line", () => {
    const a = tap("ROAD", 1000);
    const m = find([a, tap("LEGENDARY", 1800)]);
    expect([...m.keys()]).toEqual([a.id]);
    expect(m.get(a.id)).toEqual({ tap: a, word: "ROAD", meant: "LEGENDARY" });
  });

  it("works upwards too", () => {
    const a = tap("PROTECTOR", 1000);
    expect(find([a, tap("LEGENDARY", 1500)]).has(a.id)).toBe(true);
  });

  it("ignores slow second taps, other pages, the same line and words far apart", () => {
    expect(find([tap("ROAD", 1000), tap("LEGENDARY", 3500)]).size).toBe(0);
    expect(find([tap("ROAD", 1000), tap("LEGENDARY", 1500, { loc: 1 })]).size).toBe(0);
    expect(find([tap("THE", 1000), tap("ROAD", 1500)]).size).toBe(0);
    expect(find([tap("ROAD", 1000), tap("PROTECTOR", 1500)]).size).toBe(0);
    expect(find([tap("ROAD", 1000), tap("LEGENDARY", 1500, { session: "s2" })]).size).toBe(0);
  });

  it("doesn't count the next word in the text across a line break", () => {
    // TO (k 2) ends the line, LEGENDARY (k 3) starts the next: reading on.
    expect(find([tap("TO", 1000), tap("LEGENDARY", 1500)]).size).toBe(0);
  });

  it("uses the word's number when the tap has one", () => {
    // Without a number, either THE could be meant; THE k 0 sits over LEGENDARY.
    expect(find([tap("THE", 1000), tap("LEGENDARY", 1500)]).size).toBe(1);
    expect(find([tap("THE", 1000, { k: 6 }), tap("LEGENDARY", 1500)]).size).toBe(0);
  });

  it("skips slow re-taps and pages it doesn't know", () => {
    expect(find([tap("ROAD", 1000), tap("LEGENDARY", 1500, { type: "slowtap" })]).size).toBe(0);
    expect(find([tap("ROAD", 1000, { book: "b2" }), tap("LEGENDARY", 1500, { book: "b2" })]).size).toBe(0);
  });
});

describe("misclicks in the numbers", () => {
  const evs: ReadingEvent[] = [
    { id: "v", type: "view", t: 500, session: "s1", book: "b1", loc: 0, words: 100 },
    tap("ROAD", 1000),
    tap("LEGENDARY", 1800),
    tap("PROTECTOR", 9000),
  ];
  const misses = find(evs);

  it("leaves them out of the tap rate and the words tapped, and counts them", () => {
    const stats = computeStats(evs, {}, {}, {}, misses);
    expect(stats.totals.taps).toBe(2);
    expect(stats.totals.misclicks).toBe(1);
    expect(stats.books[0].misclicks).toBe(1);
    expect(stats.books[0].words.map((x) => x.norm).sort()).toEqual(["legendary", "protector"]);
  });

  it("keeps them on the session timeline, marked", () => {
    const [s] = listSessions(evs, {}, (e) => e.loc, () => false, misses);
    expect(s.taps).toBe(2);
    expect(s.misclicks).toBe(1);
    expect(s.marks.find((m) => m.word === "ROAD")?.meant).toBe("LEGENDARY");
    expect(s.words.map((x) => x.norm)).toEqual(["legendary", "protector"]);
  });
});
