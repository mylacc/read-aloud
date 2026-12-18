/**
 * Reading log: every word tap, sentence hold, page view and reading session,
 * queued on the device and sent to the book server when it can be reached.
 *
 * Events wait in localStorage until the server confirms them, so reading
 * offline (or on the dev server, which has no /api/events) loses nothing.
 * The server ignores ids it already has, so sending twice is harmless.
 */

export type ReadingEventType = "session_start" | "session_end" | "view" | "tap" | "slowtap" | "hold";

export interface ReadingEvent {
  id: string;
  type: ReadingEventType;
  /** Milliseconds since the epoch. */
  t: number;
  session: string;
  book: string;
  /** Page index (page books) or part index (text books), 0-based. */
  loc?: number;
  /** Chapter heading for text books. */
  chapter?: string;
  /** session_start: the book's title and kind, so the review page can name device-only books. */
  title?: string;
  kind?: "text" | "pages";
  /** view: how many words are on the page or part. hold: how many words were read out. */
  words?: number;
  /** tap / slowtap: the word as shown. hold: the sentence or bubble text. */
  word?: string;
  /** tap / slowtap: lower-case, punctuation stripped. */
  norm?: string;
  /** tap / slowtap on a page book: the word's number on the page, bubble by bubble (missing on older events). */
  k?: number;
  /**
   * tap / slowtap / hold: what read it: "computer", or the narrator's "words" or "context" audio (missing on older
   * events: computer). With sound-it-out hints: "sounds" when the tap played the word's sounds instead of the word,
   * "none" when a short word glowed and the next tap took it back before it was said.
   */
  voice?: "computer" | "words" | "context" | "sounds" | "none";
  /** tap / slowtap in a book with sound-it-out hints: which rung of the hint ladder this tap was, from 1. */
  step?: number;
  /** ...out of how many rungs the word has (1: the word is said straight away). */
  of?: number;
  /** ...and what it gave: "sounds", "syllables", "blend" or "word". */
  hint?: string;
  /** Why the word was said on the first tap: "name", "red", "irregular", "pattern", "unmapped", "ambiguous", "short", "nosound". */
  why?: string;
  /** The phonics patterns in the word, comma-separated ids (see PATTERNS in phonics.ts). */
  pats?: string;
  /** Those of them not ticked as known, when that is why the word was said. */
  miss?: string;
  /** tap / slowtap: the word looks like a name in this book (see names.ts). */
  name?: boolean;
  /** view: how many of the words on the page or part look like names. */
  names?: number;
  /** session_end: milliseconds the book was open. */
  ms?: number;
  /** Logged while a grown-up was showing the reader off; left out of the review numbers. */
  demo?: boolean;
  /** Rough device name and this browser's own tag ("iPad #k3f9"), to tell devices apart on the report. */
  device?: string;
}

/** What a tap in a book with sound-it-out hints adds to its event. */
export type TapExtra = Pick<ReadingEvent, "step" | "of" | "hint" | "why" | "pats" | "miss">;

/** "Don’t!" -> "don't", "RUN" -> "run", "amaz-" -> "amaz". */
export function normalizeWord(word: string): string {
  return word
    .normalize("NFKC")
    .replace(/[‘’ʼ]/g, "'")
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

// ---------- demo mode (per device) ----------

const DEMO_KEY = "read-aloud.demoMode";

export function deviceName(
  nav: Pick<Navigator, "userAgent" | "maxTouchPoints"> & { userAgentData?: { platform?: string } } = navigator,
): string {
  const ua = nav.userAgent;
  const platform = nav.userAgentData?.platform ?? "";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1)) return "iPad";
  if (/iPhone/.test(ua)) return "iPhone";
  if (/Silk|\bKF[A-Z]{2,4}\b/.test(ua)) return "Fire tablet";
  if (/Android/.test(ua)) return "Android";
  if (/Android/i.test(platform) || (/Linux/.test(ua) && nav.maxTouchPoints > 1)) return "Android tablet";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows";
  if (/CrOS/.test(ua)) return "Chromebook";
  if (/Linux/.test(ua)) return "Linux";
  return "Other";
}

const TAG_KEY = "read-aloud.deviceTag";

/** A short random tag kept by this browser, so two Android tablets show up as two devices. */
export function deviceTag(): string {
  try {
    let tag = localStorage.getItem(TAG_KEY);
    if (!tag || !/^\w{4}$/.test(tag)) {
      tag = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
      localStorage.setItem(TAG_KEY, tag);
    }
    return tag;
  } catch {
    return "";
  }
}

/** "Android #k3f9": what reading events record as the device. */
export function deviceLabelForLog(): string {
  const tag = deviceTag();
  return tag ? `${deviceName()} #${tag}` : deviceName();
}

/** Demo mode starts on for a Mac or Windows computer (a grown-up's) and off everywhere else, Linux included. */
export function defaultDemo(device = deviceName()): boolean {
  return device === "Mac" || device === "Windows";
}

export function isDemo(): boolean {
  try {
    const v = localStorage.getItem(DEMO_KEY);
    if (v === "1") return true;
    if (v === "0") return false;
  } catch {
    /* storage unavailable */
  }
  return defaultDemo();
}

export function setDemo(on: boolean): void {
  try {
    localStorage.setItem(DEMO_KEY, on ? "1" : "0");
  } catch {
    /* storage unavailable */
  }
}

// ---------- queue ----------

const QUEUE_KEY = "read-aloud.readingLog.queue";
const MAX_QUEUE = 20000;
const BATCH = 500;

function readQueue(): ReadingEvent[] {
  try {
    const q = JSON.parse(localStorage.getItem(QUEUE_KEY) ?? "[]");
    return Array.isArray(q) ? q : [];
  } catch {
    return [];
  }
}

function writeQueue(q: ReadingEvent[]): void {
  try {
    // If the server has been away a very long time, keep the newest events.
    localStorage.setItem(QUEUE_KEY, JSON.stringify(q.slice(-MAX_QUEUE)));
  } catch {
    /* storage full or unavailable: the events are lost, reading carries on */
  }
}

export function pendingCount(): number {
  return readQueue().length;
}

function randomId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The last events logged on this page, newest last, for bug reports (the queue empties once the book server has them). */
const recent: ReadingEvent[] = [];
const RECENT_MAX = 40;

export function recentEvents(): ReadingEvent[] {
  return [...recent];
}

export function logEvent(e: Omit<ReadingEvent, "id" | "t" | "demo" | "device"> & { t?: number }): ReadingEvent {
  const event: ReadingEvent = { id: randomId(), t: Date.now(), ...e, device: deviceLabelForLog() };
  if (isDemo()) event.demo = true;
  recent.push(event);
  if (recent.length > RECENT_MAX) recent.shift();
  const q = readQueue();
  q.push(event);
  writeQueue(q);
  scheduleFlush();
  return event;
}

let flushing: Promise<void> | null = null;
let flushTimer = 0;

function scheduleFlush(): void {
  clearTimeout(flushTimer);
  flushTimer = window.setTimeout(() => void flush(), 5000);
}

/** Send queued events to the server; keeps anything it doesn't confirm. */
export function flush(): Promise<void> {
  flushing ??= (async () => {
    // Yield first: if this finished synchronously, the finally below would run
    // before `flushing` is assigned and leave it stuck on a settled promise.
    await Promise.resolve();
    try {
      for (;;) {
        const batch = readQueue().slice(0, BATCH);
        if (!batch.length) return;
        const r = await fetch("/api/events", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ events: batch }),
          cache: "no-store",
        });
        if (!r.ok) return;
        const sent = new Set(batch.map((e) => e.id));
        writeQueue(readQueue().filter((e) => !sent.has(e.id)));
      }
    } catch {
      /* offline: try again later */
    } finally {
      flushing = null;
    }
  })();
  return flushing;
}

/** Last-chance send while the page is being hidden; the queue is only cleared by a confirmed flush. */
function beacon(): void {
  const batch = readQueue().slice(0, BATCH);
  if (!batch.length || typeof navigator.sendBeacon !== "function") return;
  navigator.sendBeacon("/api/events", new Blob([JSON.stringify({ events: batch })], { type: "application/json" }));
}

export function startAutoFlush(): void {
  void flush();
  window.setInterval(() => void flush(), 60000);
  window.addEventListener("online", () => void flush());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") beacon();
  });
}

// ---------- reading sessions ----------

/** Tracks one open book: starts and ends the session and logs each location once per session. */
export class ReadingSession {
  readonly id = randomId();
  private readonly started = Date.now();
  private readonly seen = new Set<number>();
  private ended = false;

  constructor(
    readonly book: { id: string; title: string; kind: "text" | "pages" },
    start = true,
  ) {
    if (start) logEvent({ type: "session_start", session: this.id, book: book.id, title: book.title, kind: book.kind });
  }

  /** Count a page or part as read (once per session). Returns true the first time. */
  view(loc: number, words: number, names: number, chapter?: string): boolean {
    if (this.ended || this.seen.has(loc)) return false;
    this.seen.add(loc);
    logEvent({ type: "view", session: this.id, book: this.book.id, loc, words, names, chapter });
    return true;
  }

  tap(loc: number, word: string, slow: boolean, name: boolean, ensureView: () => void, voice: ReadingEvent["voice"] = "computer", k?: number, extra: TapExtra = {}): void {
    if (this.ended) return;
    ensureView();
    const e: Parameters<typeof logEvent>[0] = { ...extra, type: slow ? "slowtap" : "tap", session: this.id, book: this.book.id, loc, word, norm: normalizeWord(word), voice };
    if (name) e.name = true;
    if (typeof k === "number" && k >= 0) e.k = k;
    logEvent(e);
  }

  hold(loc: number, text: string, words: number, ensureView: () => void, voice: ReadingEvent["voice"] = "computer"): void {
    if (this.ended) return;
    ensureView();
    logEvent({ type: "hold", session: this.id, book: this.book.id, loc, word: text.slice(0, 500), words, voice });
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    logEvent({ type: "session_end", session: this.id, book: this.book.id, ms: Date.now() - this.started });
    void flush();
  }
}
