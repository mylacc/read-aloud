import { describe, expect, it } from "vitest";
import { deviceName, type ReadingEvent } from "../src/lib/readinglog";
import { dayKey, deviceLabel, listSessions, minutesByDay, parseDevice, sessionFlags, timeByDevice, type SessionMark } from "../src/lib/sessions";

let n = 0;
const ev = (e: Partial<ReadingEvent> & Pick<ReadingEvent, "type" | "t">): ReadingEvent => ({ id: `e${n++}`, session: "s1", book: "b1", ...e });
const at = (h: number, min = 0) => new Date(2026, 9, 17, h, min).getTime();

describe("devices", () => {
  it("reads the tag off a device and leaves older untagged devices alone", () => {
    expect(parseDevice("Android #k3f9")).toEqual({ kind: "Android", tag: "k3f9" });
    expect(deviceLabel("Android #k3f9")).toBe("Android (k3f9)");
    expect(deviceLabel("Other")).toBe("Other");
    expect(deviceLabel(undefined)).toBe("Unknown device");
  });

  it("names Fire tablets, Chromebooks and Linux instead of Other", () => {
    expect(deviceName({ userAgent: "Mozilla/5.0 (Linux; Android 11; KFTRWI) AppleWebKit Silk/120", maxTouchPoints: 5 })).toBe("Fire tablet");
    expect(deviceName({ userAgent: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0)", maxTouchPoints: 0 })).toBe("Chromebook");
    expect(deviceName({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)", maxTouchPoints: 0 })).toBe("Linux");
    expect(deviceName({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0.0.0", maxTouchPoints: 5 })).toBe("Android tablet");
    expect(deviceName({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)", maxTouchPoints: 0, userAgentData: { platform: "Android" } })).toBe("Android tablet");
    expect(deviceName({ userAgent: "Mozilla/5.0 (Linux; Android 14; K)", maxTouchPoints: 5 })).toBe("Android");
  });
});

describe("sessions", () => {
  const t0 = at(14);
  const events: ReadingEvent[] = [
    ev({ type: "session_start", t: t0, title: "Zylar", device: "Android #ab12" }),
    ev({ type: "view", t: t0 + 1000, loc: 4, words: 50, device: "Android #ab12" }),
    ev({ type: "tap", t: t0 + 20000, loc: 4, word: "Summit", device: "Android #ab12" }),
    ev({ type: "hold", t: t0 + 30000, loc: 4, word: "x", words: 6, device: "Android #ab12" }),
    ev({ type: "view", t: t0 + 90000, loc: 5, words: 50, device: "Android #ab12" }),
    ev({ type: "session_end", t: t0 + 600000, ms: 600000, device: "Android #ab12" }),
    ev({ type: "session_start", t: t0 + 3600000, session: "d", demo: true, device: "Mac #zz99" }),
    ev({ type: "session_end", t: t0 + 3660000, session: "d", ms: 60000, demo: true, device: "Mac #zz99" }),
  ];

  it("lists sessions newest first with a timeline, keeping demo sessions marked", () => {
    const [demo, s] = listSessions(events);
    expect(demo).toMatchObject({ id: "d", demo: true, marks: [] });
    expect(s).toMatchObject({ id: "s1", title: "Zylar", device: "Android #ab12", demo: false, ms: 600000, pages: 2, taps: 1, holds: 1, flags: [] });
    expect(s.marks.map((m) => [m.type, m.at, m.page])).toEqual([
      ["view", 1000, 5],
      ["tap", 20000, 5],
      ["hold", 30000, 5],
      ["view", 90000, 6],
    ]);
  });

  it("gives each session its words tapped and its own tap rate, names left out", () => {
    const s = listSessions([
      ev({ type: "session_start", t: t0, session: "w" }),
      ev({ type: "view", t: t0 + 1, session: "w", loc: 0, words: 60, names: 10 }),
      ev({ type: "tap", t: t0 + 2, session: "w", loc: 0, word: "Summit,", norm: "summit" }),
      ev({ type: "slowtap", t: t0 + 3, session: "w", loc: 0, word: "Summit,", norm: "summit" }),
      ev({ type: "tap", t: t0 + 4, session: "w", loc: 0, word: "Zylar", norm: "zylar", name: true }),
      ev({ type: "view", t: t0 + 5, session: "w", loc: 1, words: 50 }),
      ev({ type: "tap", t: t0 + 6, session: "w", loc: 1, word: "monster", norm: "monster" }),
      ev({ type: "tap", t: t0 + 7, session: "w", loc: 1, word: "Summit", norm: "summit" }),
      // Flipping back doesn't count page 1's words again.
      ev({ type: "view", t: t0 + 8, session: "w", loc: 0, words: 60, names: 10 }),
    ])[0];
    expect(s).toMatchObject({ wordsSeen: 110, namesSeen: 10, taps: 4, nameTaps: 1, pages: 2 });
    expect(s.wordRate).toBeCloseTo(3 / 100);
    expect(s.words.map((w) => [w.shown, w.taps, w.slowTaps, w.name, w.page])).toEqual([
      ["Summit", 2, 1, false, 1],
      ["Zylar", 1, 0, true, 1],
      ["monster", 1, 0, false, 2],
    ]);
  });

  it("adds up reading time per device without demo sessions", () => {
    expect(timeByDevice(listSessions(events))).toEqual([{ device: "Android (ab12)", sessions: 1, minutes: 10, last: t0 }]);
  });

  it("flags fast page flips, tap bursts and late-night reading", () => {
    const flips: SessionMark[] = Array.from({ length: 6 }, (_, i) => ({ at: i * 2000, type: "view" }));
    expect(sessionFlags(t0, flips)).toEqual(["fast-flips"]);
    const slowFlips: SessionMark[] = Array.from({ length: 6 }, (_, i) => ({ at: i * 60000, type: "view" }));
    expect(sessionFlags(t0, slowFlips)).toEqual([]);
    const burst: SessionMark[] = Array.from({ length: 8 }, (_, i) => ({ at: i * 300, type: "tap" }));
    expect(sessionFlags(t0, burst)).toEqual(["tap-burst"]);
    const spread: SessionMark[] = Array.from({ length: 8 }, (_, i) => ({ at: i * 600, type: "tap" }));
    expect(sessionFlags(t0, spread)).toEqual([]);
    expect(sessionFlags(at(22, 30), [])).toEqual(["late"]);
    expect(sessionFlags(at(5, 59), [])).toEqual(["late"]);
    expect(sessionFlags(at(6), [])).toEqual([]);
  });
});

describe("reading time on the last four days", () => {
  // Fixed instants (UTC), so the test means the same in any time zone. December is UTC-5 in New York.
  const ny = (day: number, h: number, min = 0) => Date.UTC(2026, 11, day, h + 5, min);
  const now = ny(6, 18);
  const read = (session: string, start: number, mins: number, demo = false): ReadingEvent[] => [
    ev({ type: "session_start", session, t: start, device: "iPad #aa11", ...(demo ? { demo } : {}) }),
    ev({ type: "session_end", session, t: start + mins * 60000, ms: mins * 60000, device: "iPad #aa11", ...(demo ? { demo } : {}) }),
  ];
  const events = [
    ...read("tonight", ny(6, 21), 15), // 2 AM UTC on Dec 7, but Dec 6 in New York
    ...read("morning", ny(6, 8), 10),
    ...read("demo", ny(6, 9), 30, true),
    ...read("fri", ny(4, 19), 12),
    ...read("thu-midnight", ny(3, 0), 5), // the first minute of the oldest day counts
    ...read("wed-late", ny(2, 23, 59), 20), // one minute too early
  ];

  it("splits minutes by New York day, today first, demo left out", () => {
    const days = minutesByDay(listSessions(events), now);
    expect(days.map((d) => [d.day, d.label, d.sessions, d.minutes])).toEqual([
      ["2026-12-06", "Today", 2, 25],
      ["2026-12-05", "Yesterday", 0, 0],
      ["2026-12-04", "Fri Dec 4", 1, 12],
      ["2026-12-03", "Thu Dec 3", 1, 5],
    ]);
    expect(days[0].date).toBe("Sun Dec 6");
  });

  it("uses the same minutes as reading time by device", () => {
    const recent = listSessions(events).filter((s) => s.id !== "wed-late");
    const total = minutesByDay(recent, now).reduce((m, d) => m + d.minutes, 0);
    expect(total).toBe(timeByDevice(recent).reduce((m, d) => m + d.minutes, 0));
  });

  it("keeps four whole days across a daylight-saving change", () => {
    // Clocks went forward in New York on Sun Mar 8, 2026.
    const days = minutesByDay([], Date.UTC(2026, 2, 9, 4, 30)); // 12:30 AM Mar 9, New York
    expect(days.map((d) => d.day)).toEqual(["2026-03-09", "2026-03-08", "2026-03-07", "2026-03-06"]);
    expect(dayKey(Date.UTC(2026, 2, 9, 3, 59))).toBe("2026-03-08");
  });
});
