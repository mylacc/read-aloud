import { describe, expect, it } from "vitest";
import { issueTitle, recentTaps, reportText, wrongWordNote, type BugReport } from "../src/lib/bugreport";
import type { ReadingEvent } from "../src/lib/readinglog";

const report: BugReport = {
  note: "Tapped Gerald, heard the next word",
  t: new Date(2026, 9, 19, 11, 0, 0).getTime(),
  build: "2026-10-19 11:00 0000000",
  url: "http://books.local:8097/reader.html#book=elephant",
  device: "Mac #k3f9",
  userAgent: "Safari",
  viewport: "1200×800 @2x",
  demo: true,
  context: { book: { id: "elephant", title: "Elephant & Piggie" }, pageNumber: 4, lastTap: { word: "Gerald", k: "5" } },
  events: [
    { id: "a", type: "view", t: 1000, session: "s", book: "elephant", loc: 3, words: 12 },
    { id: "b", type: "tap", t: 3500, session: "s", book: "elephant", loc: 3, word: "Gerald", voice: "context" },
  ],
  errors: ["11:00:01 console.error: clip 12 failed"],
  requests: ["11:00:02 PUT /api/books/elephant → 200 (80 ms)"],
  unsentWordFixes: ["elephant: page 4 (rev 0, 2026-10-19T15:00:00.000Z)"],
  screenshot: "data:image/jpeg;base64,AAAA",
};

describe("bug report issues", () => {
  it("has the note, build, context, events and errors", () => {
    const text = reportText(report, true);
    expect(text).toContain("**What went wrong:** Tapped Gerald, heard the next word");
    expect(text).toContain("<!-- page picture -->");
    expect(text).toContain("2026-10-19 11:00:00 on Mac #k3f9 (demo mode)");
    expect(text).toContain("App build: 2026-10-19 11:00 0000000");
    expect(text).toContain('"word": "Gerald"');
    expect(text).toContain('   2.5s tap loc 3 "Gerald" [context]');
    expect(text).toContain("console.error: clip 12 failed");
    expect(text).toContain("report.json");
    expect(text).toContain("PUT /api/books/elephant → 200 (80 ms)");
    expect(text).toContain("elephant: page 4");
  });

  it("leaves the picture slot and attachment note out of the copied text", () => {
    const text = reportText({ ...report, errors: [], events: [] });
    expect(text).not.toContain("page picture");
    expect(text).not.toContain("report.json");
    expect(text).toContain("**Errors on the page:**\nNone.");
  });

  it("titles the issue from the note's first line", () => {
    expect(issueTitle(report)).toBe("🐞 Tapped Gerald, heard the next word");
    expect(issueTitle({ ...report, note: "" })).toBe("🐞 Bug report from Mac #k3f9");
    expect(issueTitle({ ...report, note: "x".repeat(100) })).toHaveLength(83);
  });
});

describe("one-click wrong word reports", () => {
  const now = 1_000_000;
  const tap = (id: string, word: string, loc: number, ago: number, extra: Partial<ReadingEvent> = {}): ReadingEvent =>
    ({ id, type: "tap", t: now - ago, session: "s", book: "pig", loc, word, ...extra });
  const events: ReadingEvent[] = [
    tap("a", "old", 3, 10 * 60_000),
    tap("b", "the", 3, 9000),
    { id: "v", type: "view", t: now - 8000, session: "s", book: "pig", loc: 3, words: 20 },
    tap("c", "Piggie", 2, 7000),
    tap("d", "elephant", 3, 6000, { type: "slowtap" }),
    tap("e", "other", 3, 5000, { book: "frog" }),
    tap("f", "Gerald", 3, 2000, { k: 5 }),
  ];

  it("names the last taps on this page of this book, oldest first, and skips old ones", () => {
    expect(recentTaps(events, "pig", 3, now).map((e) => e.word)).toEqual(["the", "elephant", "Gerald"]);
    expect(recentTaps(events, "pig", 3, now, 2).map((e) => e.word)).toEqual(["elephant", "Gerald"]);
    expect(recentTaps(events, "pig", 2, now).map((e) => e.word)).toEqual(["Piggie"]);
  });

  it("leads the note with the last tapped word", () => {
    const taps = recentTaps(events, "pig", 3, now);
    expect(wrongWordNote(taps, "page 4")).toBe("Wrong word said when clicked: “Gerald” (page 4; taps before: “elephant”, “the”)");
    expect(wrongWordNote(taps.slice(-1))).toBe("Wrong word said when clicked: “Gerald”");
    expect(wrongWordNote([], "page 4")).toBe("Wrong word said when clicked (no word tapped on page 4 in the last few minutes)");
    expect(issueTitle({ ...report, note: wrongWordNote(taps.slice(-1), "page 4") })).toBe("🐞 Wrong word said when clicked: “Gerald” (page 4)");
  });
});
