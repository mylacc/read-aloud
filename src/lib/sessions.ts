/**
 * Reading sessions for the report: who read what, on which device, when, and
 * how the session went minute by minute (page flips, taps, holds).
 *
 * Demo sessions are kept here (marked) so a grown-up can see every use of the
 * reader, but they never reach the reading numbers in readingstats.ts.
 *
 * A session is flagged when it doesn't look like ordinary reading, so a
 * grown-up can check whether it was really the reader:
 * - pages flipped faster than anyone reads them,
 * - a burst of taps faster than anyone listens to them,
 * - reading late at night or early in the morning.
 *
 * Probable misclicks (misclicks.ts) stay on the timeline, marked, but are not
 * counted as taps or as words tapped.
 */

import type { ReadingEvent } from "./readinglog";
import { rate } from "./readingstats";

/** "Android #k3f9" -> { kind: "Android", tag: "k3f9" }. Events from before device tags have no tag. */
export function parseDevice(device: string | undefined): { kind: string; tag?: string } {
  const m = /^(.*?)(?: #(\w+))?$/.exec(device ?? "");
  return { kind: m?.[1] || "Unknown device", tag: m?.[2] };
}

/** "Android (k3f9)", or just "Android" for events from before device tags. */
export function deviceLabel(device: string | undefined): string {
  const { kind, tag } = parseDevice(device);
  return tag ? `${kind} (${tag})` : kind;
}

export interface SessionMark {
  /** Milliseconds from the session's start. */
  at: number;
  type: "view" | "tap" | "slowtap" | "hold";
  /** Page or part, 1-based, as the reader shows it. */
  page?: number;
  /** tap / slowtap: the word. hold: the bubble or sentence read out. */
  word?: string;
  /** tap / slowtap: the word is a name. */
  name?: boolean;
  /** tap: a probable misclick; the word meant, tapped right after. */
  meant?: string;
  /** tap / slowtap in a book with sound-it-out hints: what the tap gave ("sounds", "syllables", "blend", "word"). */
  hint?: string;
}

/** A word tapped in a session, with how often. */
export interface SessionWord {
  norm: string;
  /** As shown, edge punctuation stripped. */
  shown: string;
  taps: number;
  /** Slow re-taps of it (the second tap that says it slower). */
  slowTaps: number;
  name: boolean;
  /** 1-based page of the first tap. */
  page?: number;
}

export type SessionFlag = "fast-flips" | "tap-burst" | "late";

export interface SessionInfo {
  id: string;
  book: string;
  title: string;
  device: string;
  demo: boolean;
  start: number;
  /** Time the book was open, from session_end when there is one. */
  ms: number;
  pages: number;
  taps: number;
  slowTaps: number;
  /** Probable misclicks, not counted in taps. */
  misclicks: number;
  holds: number;
  /** Words on the pages seen this session (each page once), and how many of them look like names. */
  wordsSeen: number;
  namesSeen: number;
  /** Quick taps on names. */
  nameTaps: number;
  /** Quick taps not on names / words seen not names: the report's headline rate, for this session. */
  wordRate: number | null;
  /** Words tapped, in the order first tapped. */
  words: SessionWord[];
  marks: SessionMark[];
  flags: SessionFlag[];
}

export interface DeviceTime {
  device: string;
  sessions: number;
  minutes: number;
  last: number;
}

/** Page flips needed before "flipped fast" is judged, and the median seconds per page that counts as fast. */
export const FAST_FLIP_PAGES = 5;
export const FAST_FLIP_SECONDS = 4;
/** Taps inside this many seconds count as a burst. */
export const BURST_TAPS = 8;
export const BURST_SECONDS = 3;
/** Local hours counted as late: from LATE_FROM until LATE_UNTIL. */
export const LATE_FROM = 21;
export const LATE_UNTIL = 6;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function sessionFlags(start: number, marks: SessionMark[]): SessionFlag[] {
  const flags: SessionFlag[] = [];
  const views = marks.filter((m) => m.type === "view").map((m) => m.at);
  if (views.length >= FAST_FLIP_PAGES) {
    const gaps = views.slice(1).map((t, i) => t - views[i]);
    if (median(gaps) < FAST_FLIP_SECONDS * 1000) flags.push("fast-flips");
  }
  const taps = marks.filter((m) => m.type === "tap" || m.type === "slowtap").map((m) => m.at);
  for (let i = 0; i + BURST_TAPS - 1 < taps.length; i++) {
    if (taps[i + BURST_TAPS - 1] - taps[i] <= BURST_SECONDS * 1000) {
      flags.push("tap-burst");
      break;
    }
  }
  const hour = new Date(start).getHours();
  if (hour >= LATE_FROM || hour < LATE_UNTIL) flags.push("late");
  return flags;
}

/**
 * Every session, newest first. `place` turns an event's location into today's
 * page index (null when that page was deleted since).
 */
export function listSessions(
  all: ReadingEvent[],
  titles: Record<string, string> = {},
  place: (e: ReadingEvent) => number | null | undefined = (e) => e.loc,
  isName: (e: ReadingEvent) => boolean = (e) => !!e.name,
  misclicks: ReadonlyMap<string, { meant: string }> = new Map(),
): SessionInfo[] {
  const by = new Map<string, ReadingEvent[]>();
  for (const e of all) {
    const list = by.get(e.session);
    if (list) list.push(e);
    else by.set(e.session, [e]);
  }
  const out: SessionInfo[] = [];
  for (const [id, evs] of by) {
    evs.sort((a, b) => a.t - b.t);
    const first = evs[0];
    const start = first.t;
    const end = evs.find((e) => e.type === "session_end" && typeof e.ms === "number");
    const marks: SessionMark[] = [];
    const pages = new Set<number | string>();
    const words = new Map<string, SessionWord>();
    let wordsSeen = 0;
    let namesSeen = 0;
    let nameTaps = 0;
    let title = titles[first.book] ?? "";
    for (const e of evs) {
      if (e.title) title = e.title;
      if (e.type === "session_start" || e.type === "session_end") continue;
      const pl = place(e);
      const mark: SessionMark = { at: e.t - start, type: e.type };
      if (typeof pl === "number") mark.page = pl + 1;
      if (e.word) mark.word = e.word;
      if (e.hint) mark.hint = e.hint;
      // Each page counts once, however often it was flipped back to (and even if its view was sent twice).
      const key = typeof pl === "number" ? pl : `gone ${e.loc}`;
      if (e.type === "view" && !pages.has(key)) {
        pages.add(key);
        const w = Math.max(0, e.words ?? 0);
        wordsSeen += w;
        namesSeen += Math.min(w, Math.max(0, e.names ?? 0));
      }
      const miss = e.type === "tap" ? misclicks.get(e.id) : undefined;
      if (miss) mark.meant = miss.meant;
      else if (e.type === "tap" || e.type === "slowtap") {
        const name = isName(e);
        if (name) mark.name = true;
        if (name && e.type === "tap") nameTaps++;
        const shown = (e.word ?? "").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
        const norm = e.norm || shown.toLowerCase();
        if (norm) {
          const w = words.get(norm) ?? { norm, shown: shown || norm, taps: 0, slowTaps: 0, name, page: mark.page };
          if (e.type === "tap") w.taps++;
          else w.slowTaps++;
          w.name ||= name;
          words.set(norm, w);
        }
      }
      marks.push(mark);
    }
    const taps = marks.filter((m) => m.type === "tap" && m.meant === undefined).length;
    out.push({
      id,
      book: first.book,
      title: title || "Untitled book",
      device: evs.find((e) => e.device)?.device ?? "",
      demo: evs.some((e) => e.demo),
      start,
      ms: end?.ms ?? evs[evs.length - 1].t - start,
      pages: [...pages].filter((p) => typeof p === "number").length,
      taps,
      slowTaps: marks.filter((m) => m.type === "slowtap").length,
      misclicks: marks.filter((m) => m.meant !== undefined).length,
      holds: marks.filter((m) => m.type === "hold").length,
      wordsSeen,
      namesSeen,
      nameTaps,
      wordRate: rate(taps - nameTaps, wordsSeen - namesSeen),
      words: [...words.values()],
      marks,
      flags: sessionFlags(start, marks),
    });
  }
  return out.sort((a, b) => b.start - a.start);
}

/** Reading time per device, most recently used first. Demo sessions are left out. */
export function timeByDevice(sessions: SessionInfo[]): DeviceTime[] {
  const by = new Map<string, DeviceTime>();
  for (const s of sessions) {
    if (s.demo) continue;
    const label = deviceLabel(s.device);
    const d = by.get(label) ?? { device: label, sessions: 0, minutes: 0, last: 0 };
    d.sessions++;
    d.minutes += s.ms / 60000;
    d.last = Math.max(d.last, s.start);
    by.set(label, d);
  }
  return [...by.values()].sort((a, b) => b.last - a.last);
}

/** Days start and end at midnight here, wherever the report is opened. */
export const REPORT_TIME_ZONE = "America/New_York";
/** Days in the reading-time summary at the top of the report, today included. */
export const RECENT_DAYS = 4;

export interface DayTime {
  /** "2026-12-06", the day in REPORT_TIME_ZONE. */
  day: string;
  /** "Today", "Yesterday", then "Fri Dec 4". */
  label: string;
  /** "Sun Dec 6". */
  date: string;
  sessions: number;
  minutes: number;
}

/** "2026-12-06" for the day t falls on in timeZone. */
export function dayKey(t: number, timeZone = REPORT_TIME_ZONE): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(t);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/**
 * Reading time on each of the last `days` days, today first, demo sessions
 * left out. Minutes are the same as in timeByDevice (time the book was open),
 * and a session counts on the day it started. Days with no reading are kept,
 * at 0, so a quiet day shows as one.
 */
export function minutesByDay(
  sessions: SessionInfo[],
  now = Date.now(),
  days = RECENT_DAYS,
  timeZone = REPORT_TIME_ZONE,
): DayTime[] {
  const [y, m, d] = dayKey(now, timeZone).split("-").map(Number);
  const out: DayTime[] = [];
  for (let i = 0; i < days; i++) {
    // Calendar arithmetic on a UTC date, so no daylight-saving change can skip or repeat a day.
    const utc = Date.UTC(y, m - 1, d - i);
    const date = new Date(utc).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).replace(",", "");
    out.push({
      day: new Date(utc).toISOString().slice(0, 10),
      label: i === 0 ? "Today" : i === 1 ? "Yesterday" : date,
      date,
      sessions: 0,
      minutes: 0,
    });
  }
  const byDay = new Map(out.map((x) => [x.day, x]));
  for (const s of sessions) {
    if (s.demo) continue;
    const x = byDay.get(dayKey(s.start, timeZone));
    if (!x) continue;
    x.sessions++;
    x.minutes += s.ms / 60000;
  }
  return out;
}
