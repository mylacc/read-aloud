import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/700.css";
import "@fontsource/opendyslexic/400.css";
import "@fontsource/opendyslexic/700.css";
import "./reader.css";
import { rereadWhen } from "./lib/when";
import {
  bookProgress,
  deleteBook,
  exportBook,
  flushOfflineProgress,
  getBook,
  importBook,
  listBooks,
  moveToServer,
  newId,
  removeBookOffline,
  removePage,
  renameBook,
  rereadBook,
  rereadBookPage,
  saveBook,
  saveBookOffline,
  saveBookOptions,
  saveProgress,
  serverAvailable,
  StaleBookError,
  type Book,
  type BookSummary,
} from "./lib/library";
import { formatBytes, offlineAppMode, registerOfflineApp } from "./lib/offline";
import { cleanSayAs, cleanWordKey, readLocalPronunciations, savePronunciations, syncPronunciations, type PronunciationProfile } from "./lib/pronunciations";
import { initReadingRuler, type ReadingRuler } from "./lib/ruler";
import { bookEpub, bookFileName, bookTxt } from "./lib/bookexport";
import { describeCoverage, needsCheck } from "./lib/coverage";
import { segmentParagraph } from "./lib/segment";
import { figureLabel, isCaption } from "./lib/bookfigures";
import { figureElement, initFigureZoom, releaseFigureUrls } from "./figureview";
import { initPageEditor, type NarratorFixes, type PageEditor } from "./pageedit";
import { initPageZoom, type PageZoom } from "./pagezoom";
import { isDemo, normalizeWord, ReadingSession, recentEvents, setDemo, startAutoFlush } from "./lib/readinglog";
import { findNames, pageSentences } from "./lib/names";
import { bookUnits, chooseClip, contextAt, fadeLimit, matchUnits, unclear, type ContextIndex, type TapVoice } from "./lib/narrator";
import { NarratorPlayer } from "./lib/narratorplayer";
import { bookAhead, jobBusy, narratorLabel } from "./lib/narratorupload";
import { initNarratorDialog, openNarratorDialog } from "./narratoradd";
import { grownupGate, grownupLabel, grownupPress, initGrownupPin, lockGrownups } from "./grownuppin";
import { initBugReport, recentTaps, showQuickReport, wrongWordNote } from "./lib/bugreport";
import {
  DEFAULT_SPEECH,
  getVoices,
  onStopSpeaking,
  onVoiceTrouble,
  pickDefaultVoice,
  speak,
  speechSupported,
  stopSpeaking,
  tappedPart,
  type SpeechSettings,
} from "./lib/speech";
import { BOOK_SERVER } from "./lib/machines";
import { makeSampleBook } from "./lib/samplebook";
import { initHints, type Hints } from "./hints";
import type { TapExtra } from "./lib/readinglog";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- settings ----------

interface ReaderSettings extends SpeechSettings {
  size: "s" | "m" | "l" | "xl";
  font: "rounded" | "serif" | "mono" | "clear" | "dyslexic";
  spacing: boolean;
  readingRuler: boolean;
  slowRepeat: boolean;
  showBoxes: boolean;
  /**
   * What a tapped word plays in books that have narrator audio (press and hold
   * always uses the computer voice). Whether that is the word as read on the page
   * or a word-list clip was decided when the audio was added to the book.
   */
  tapVoice: "narrator" | "computer";
  /** Grown-ups: outline words that use the computer voice. */
  markComputer: boolean;
  /** Grown-ups: what press and hold reads with ("narrator" falls back to the computer voice). */
  holdVoice: "off" | "computer" | "narrator";
  /** Grown-ups, books matched to their audiobook: narration words as read on the page, or a clean stand-alone clip. */
  narrationClips: "page" | "clean";
}

const SETTINGS_KEY = "read-aloud.reader.v1";
const SIZES = { s: "20px", m: "26px", l: "32px", xl: "40px" };
const FONTS = {
  rounded: 'ui-rounded, "SF Pro Rounded", "Nunito", "Varela Round", system-ui, sans-serif',
  serif: 'Georgia, "Iowan Old Style", "Times New Roman", serif',
  mono: 'Verdana, "Trebuchet MS", Tahoma, sans-serif',
  clear: '"Atkinson Hyperlegible", Verdana, sans-serif',
  dyslexic: '"OpenDyslexic", Verdana, sans-serif',
};

let settings: ReaderSettings = { ...DEFAULT_SPEECH, size: "m", font: "rounded", spacing: false, readingRuler: false, slowRepeat: true, showBoxes: false, tapVoice: "narrator", markComputer: false, holdVoice: "computer", narrationClips: "page" };
try {
  settings = { ...settings, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") };
  // Before 2026-10-19 the reader offered the two narrator kinds separately.
  if ((settings.tapVoice as string) === "words" || (settings.tapVoice as string) === "context") settings.tapVoice = "narrator";
} catch {
  /* storage unavailable */
}

function saveSettings(): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* storage unavailable */
  }
}

function applySettings(): void {
  document.documentElement.style.setProperty("--reader-size", SIZES[settings.size]);
  document.documentElement.style.setProperty("--reader-font", FONTS[settings.font]);
  for (const [group, value] of [["size", settings.size], ["font", settings.font]] as const) {
    $(group).querySelectorAll<HTMLButtonElement>("button").forEach((b) => b.classList.toggle("on", b.dataset.v === value));
  }
  $<HTMLInputElement>("rate").value = String(settings.rate);
  $("rate-out").textContent = `${settings.rate.toFixed(2)}×`;
  $<HTMLInputElement>("slow-repeat").checked = settings.slowRepeat;
  $<HTMLInputElement>("spacing").checked = settings.spacing;
  document.documentElement.classList.toggle("wide-spacing", settings.spacing);
  const rulerBox = document.getElementById("reading-ruler") as HTMLInputElement | null;
  if (rulerBox) rulerBox.checked = settings.readingRuler;
  updateRuler();
  $<HTMLInputElement>("show-boxes").checked = settings.showBoxes;
  $("page-frame").classList.toggle("show-boxes", settings.showBoxes);
  updatePageCheck();
  updateTapVoice();
}

/** With word boxes shown: what OCR read on this page, and a jump to the next page worth checking. */
function updatePageCheck(): void {
  const pages = currentBook?.pages ?? [];
  const page = pages[currentBook?.position ?? 0];
  const box = $("page-check");
  box.hidden = !settings.showBoxes || !page?.coverage;
  if (box.hidden || !page?.coverage) return;
  const flagged = needsCheck(page.coverage);
  box.classList.toggle("flagged", flagged);
  const toCheck = pages.filter((p) => needsCheck(p.coverage)).length;
  $("page-coverage").textContent =
    (flagged ? "Check this page: " : "") + describeCoverage(page.coverage) + ` · ${toCheck} of ${pages.length} pages to check`;
  $<HTMLButtonElement>("next-check").hidden = toCheck === 0 || (toCheck === 1 && flagged);
}

async function fillVoices(): Promise<void> {
  const voices = await getVoices();
  const select = $<HTMLSelectElement>("voice");
  select.innerHTML = "";
  const def = pickDefaultVoice(voices);
  if (!settings.voiceURI && def) settings.voiceURI = def.voiceURI;
  const lang = (navigator.language || "en").split("-")[0];
  const sorted = [...voices].sort(
    (a, b) => Number(b.lang.startsWith(lang)) - Number(a.lang.startsWith(lang)) || a.name.localeCompare(b.name),
  );
  for (const v of sorted) {
    const o = document.createElement("option");
    o.value = v.voiceURI;
    o.textContent = `${v.name} (${v.lang})`;
    o.selected = v.voiceURI === settings.voiceURI;
    select.append(o);
  }
}

// ---------- tap and long-press ----------

const LONG_PRESS_MS = 450;

/** Calls onTap (with where the finger went down) for a quick tap and onHold for press-and-hold on elements matching selector. */
function bindTapHold(root: HTMLElement, selector: string, onTap: (el: HTMLElement, x: number) => void, onHold: (el: HTMLElement) => void): void {
  let timer = 0;
  let target: HTMLElement | null = null;
  let held = false;
  let startX = 0;
  let startY = 0;
  const down = new Set<number>();
  root.addEventListener("pointerdown", (e) => {
    down.add(e.pointerId);
    if (down.size > 1) {
      // A second finger: this is a pinch, not a tap.
      clearTimeout(timer);
      target = null;
      return;
    }
    const el = (e.target as HTMLElement).closest<HTMLElement>(selector);
    if (!el || !root.contains(el)) return;
    target = el;
    held = false;
    startX = e.clientX;
    startY = e.clientY;
    timer = window.setTimeout(() => {
      held = true;
      if (target) onHold(target);
    }, LONG_PRESS_MS);
  });
  root.addEventListener("pointermove", (e) => {
    if (target && Math.hypot(e.clientX - startX, e.clientY - startY) > 12) {
      clearTimeout(timer);
      target = null; // the finger is scrolling, not tapping
    }
  });
  const end = () => {
    clearTimeout(timer);
    if (target && !held) onTap(target, startX);
    target = null;
  };
  root.addEventListener("pointerup", (e) => {
    down.delete(e.pointerId);
    end();
  });
  root.addEventListener("pointercancel", (e) => {
    down.delete(e.pointerId);
    clearTimeout(timer);
    target = null;
  });
  root.addEventListener("contextmenu", (e) => e.preventDefault());
}

/** The last word tapped, and what was said for it (half of a joined word box: see tapText). */
let lastWord: { el: HTMLElement; at: number; text?: string } | null = null;

function clearHighlights(): void {
  document.querySelectorAll(".on, .reading").forEach((el) => el.classList.remove("on", "reading"));
}

/** Counts taps, so a narrator clip that arrives late never plays over a newer tap. */
let tapSeq = 0;

/** Sound-it-out hints (see hints.ts); null until the reader has started. */
let hints: Hints | null = null;
/** Optional reading focus ruler for text books. */
let ruler: ReadingRuler | null = null;

function updateRuler(): void {
  const row = document.getElementById("reading-ruler-row");
  if (row) row.hidden = currentBook?.kind !== "text";
  const active = Boolean(settings.readingRuler && currentBook?.kind === "text");
  ruler?.setActive(active);
  if (active) ruler?.refresh();
}

/** A tap on a word: the next sound-it-out hint in a book that has them switched on, otherwise the word. */
function tapWord(el: HTMLElement, text: string): void {
  if (currentBook?.kind === "text") ruler?.moveToElement(el);
  updateLastWordActions(text);
  if (hints?.tap(el, text)) {
    lastWord = { el, at: Date.now(), text };
    return;
  }
  sayWord(el, text);
}

/**
 * Say a tapped word. `hint` comes from the hint ladder when it has decided the word is
 * to be said: whether this tap carries on from an earlier one, and what to log with it.
 */
function sayWord(el: HTMLElement, text: string, hint?: { again: boolean; slow: boolean; extra: TapExtra }): void {
  clearHighlights();
  const again = hint ? hint.again : lastWord?.el === el && (lastWord.text ?? text) === text && Date.now() - lastWord.at < 4000;
  const repeat = settings.slowRepeat && (hint ? hint.slow : again);
  const extra = hint?.extra;
  lastWord = { el, at: Date.now(), text };
  el.classList.add("on");
  const tap = ++tapSeq;
  const computer = () => {
    logTap(el, text, again, "computer", extra);
    speak(text, settings, {
      rate: repeat ? Math.max(0.4, settings.rate * 0.6) : settings.rate,
      onEnd: () => el.classList.remove("on"),
    });
  };
  const player = narrator;
  const mode = tapVoice();
  if (!player || mode === "computer") return computer();
  const choice = chooseClip(mode, normalizeWord(text), player.index, contextIndex, wordWhere(el), player.overrides, settings.narrationClips);
  if (!choice.clip) return computer();
  stopSpeaking();
  player.unlock(); // inside the tap, for Safari
  const limitMs = fadeLimit(contextIndex, choice.at, choice.clip);
  void player.play(choice.clip, { speed: repeat ? 0.7 : 1, limitMs, onEnd: () => el.classList.remove("on") }).then((ok) => {
    if (tap !== tapSeq) return;
    if (ok) logTap(el, text, again, choice.voice, extra);
    else computer();
  });
}

// ---------- narrator voice ----------

let narrator: NarratorPlayer | null = null;
let contextIndex: ContextIndex | null = null;
let unitMapFor: { book: Book; stamp: string; map: number[] } | null = null;

onStopSpeaking(() => narrator?.stop());
onStopSpeaking(() => hints?.stop());

async function loadNarrator(book: Book): Promise<void> {
  narrator?.stop();
  narrator = null;
  contextIndex = null;
  unitMapFor = null;
  updateTapVoice();
  if (book.where !== "server") return;
  const player = await NarratorPlayer.load(book.id);
  if (currentBook?.id !== book.id) return;
  narrator = player;
  updateTapVoice();
  await loadContext();
  prefetchShown();
  markComputerWords();
}

async function loadContext(): Promise<void> {
  const player = narrator;
  if (!player?.hasContext || contextIndex) return;
  const ctx = await player.context();
  if (narrator === player) contextIndex = ctx;
}

/**
 * The voice taps use in the open book. With the narrator chosen: the word as read on
 * the page when the book's text was matched to the audiobook, else the word list
 * (chooseClip falls back from one to the next, then to the computer voice).
 */
function tapVoice(): TapVoice {
  if (settings.tapVoice !== "narrator" || !narrator) return "computer";
  if (narrator.hasContext) return "context";
  return narrator.hasWords ? "words" : "computer";
}

function updateTapVoice(): void {
  const box = $("tap-voice");
  if (!box) return;
  // Only books with narrator audio get the choice.
  box.hidden = !narrator;
  box.querySelectorAll<HTMLInputElement>("input[name=tap-voice]").forEach((i) => (i.checked = i.value === settings.tapVoice));
  $<HTMLInputElement>("mark-computer").checked = settings.markComputer;
  $<HTMLSelectElement>("hold-voice").value = settings.holdVoice;
  $<HTMLSelectElement>("narration-clips").value = settings.narrationClips;
  $("narration-clips-row").hidden = !narrator?.hasContext;
  // Narrator hold needs the book matched to its audiobook.
  $<HTMLOptionElement>("hold-voice-narrator").disabled = !narrator?.hasContext;
  const note = $("tap-voice-note");
  note.textContent = !narrator
    ? ""
    : settings.tapVoice === "computer"
      ? ""
      : narrator.hasContext
        ? "Words play as the narrator read them on this page (characters in their own voices). Words it can't find use the computer voice."
        : "Each word plays the narrator's best recording of it (this book's text doesn't match the audiobook). Words the narrator never says use the computer voice.";
  note.hidden = !note.textContent;
}

/** Fix words: hear what a tap plays, try another clip, or keep the computer voice for a word. */
/** The choices "Try another clip" steps through for one word: as read here, then each word-list clip. */
function clipChoices(norm: string, page: number, k: number) {
  const player = narrator!;
  const here = tapVoice() === "context" ? contextAt(contextIndex, pageWhere(page, k)?.unit ?? -1, k, norm) : null;
  const words = player.index.words?.[norm]?.length ?? 0;
  const choices = [...(here ? ["here"] : []), ...Array.from({ length: words }, (_, i) => i)];
  return { here, words, choices };
}

const narratorFixes: NarratorFixes = {
  usesComputer(word, page, k) {
    const player = narrator;
    if (!player) return false;
    const mode = tapVoice() === "computer" ? "words" : tapVoice();
    return chooseClip(mode, normalizeWord(word), player.index, contextIndex, pageWhere(page, k), player.overrides, settings.narrationClips).voice === "computer";
  },
  describe(word, page, k) {
    const player = narrator;
    if (!player) return null;
    const norm = normalizeWord(word);
    const mode = tapVoice() === "computer" ? "words" : tapVoice();
    if (player.overrides.computer.includes(norm)) return "Computer voice (set by a grown-up).";
    const c = chooseClip(mode, norm, player.index, contextIndex, pageWhere(page, k), player.overrides, settings.narrationClips);
    const { here, words } = clipChoices(norm, page, k);
    if (c.voice === "context")
      return unclear(c.clip!) ? "Narrator, as read on this page (switched on by a grown-up; it sounded unclear)." : "Narrator, as read on this page.";
    const skipped = here && !player.overrides.ctxOff.includes(here.at) ? " The recording on this page sounded unclear; Try another clip to use it anyway." : "";
    if (c.voice === "words") return `Narrator clip ${Math.min(player.overrides.alt[norm] ?? 0, words - 1) + 1} of ${words}.${skipped}`;
    return (here ? "Computer voice." : "Computer voice (the narrator never says this word clearly).") + skipped;
  },
  play(word, page, k) {
    const player = narrator;
    if (!player) return;
    const norm = normalizeWord(word);
    const mode = tapVoice() === "computer" ? "words" : tapVoice();
    const c = chooseClip(mode, norm, player.index, contextIndex, pageWhere(page, k), player.overrides, settings.narrationClips);
    stopSpeaking();
    player.unlock();
    if (c.clip) void player.play(c.clip, { limitMs: fadeLimit(contextIndex, c.at, c.clip) }).then((ok) => ok || speak(word, settings));
    else speak(word, settings);
  },
  async nextClip(word, page, k) {
    const player = narrator!;
    const norm = normalizeWord(word);
    const o = player.overrides;
    o.computer = o.computer.filter((w) => w !== norm);
    const { here, choices } = clipChoices(norm, page, k);
    if (choices.length) {
      const mode = tapVoice() === "computer" ? "words" : tapVoice();
      const now = chooseClip(mode, norm, player.index, contextIndex, pageWhere(page, k), o, settings.narrationClips);
      const at = now.voice === "context" ? choices.indexOf("here") : now.voice === "words" ? choices.indexOf(o.alt[norm] ?? 0) : -1;
      const next = choices[(at + 1) % choices.length];
      if (here) {
        o.ctxOff = o.ctxOff.filter((p) => p !== here.at && p !== "+" + here.at);
        if (next !== "here") o.ctxOff.push(here.at);
        else if (unclear(here.clip)) o.ctxOff.push("+" + here.at);
      }
      if (typeof next === "number") o.alt[norm] = next;
      if (!o.alt[norm]) delete o.alt[norm];
    }
    await player.saveOverrides();
    markComputerWords();
    return this.describe(word, page, k)!;
  },
  async toggleComputer(word, page, k) {
    const player = narrator!;
    const norm = normalizeWord(word);
    const o = player.overrides;
    o.computer = o.computer.includes(norm) ? o.computer.filter((w) => w !== norm) : [...o.computer, norm];
    await player.saveOverrides();
    markComputerWords();
    return this.describe(word, page, k)!;
  },
};

/** Why a tap on this word uses the computer voice, or "" when the narrator says it. */
function computerReason(el: HTMLElement): string {
  const player = narrator;
  if (!player) return "no narrator audio";
  const norm = normalizeWord(wordText(el));
  const mode = tapVoice();
  if (chooseClip(mode, norm, player.index, contextIndex, wordWhere(el), player.overrides, settings.narrationClips).voice !== "computer") return "";
  if (player.overrides.computer.includes(norm)) return "set by a grown-up";
  const where = wordWhere(el);
  const here = mode === "context" && where ? contextAt(contextIndex, where.unit, where.k, norm) : null;
  if (here && unclear(here.clip)) return "its recording here sounded unclear";
  if (mode === "context" && !here) return "not found in the audiobook here, and the narrator never says it elsewhere";
  return "the narrator never says this word";
}

/** Grown-ups: outline the words a tap would say with the computer voice. */
function markComputerWords(): void {
  const player = narrator;
  const on = settings.markComputer && player && tapVoice() !== "computer";
  const els = currentBook?.kind === "pages" ? $("page-words").querySelectorAll<HTMLElement>(".wb") : $("text-reader").querySelectorAll<HTMLElement>(".w");
  els.forEach((el) => {
    const why = on ? computerReason(el) : "";
    el.classList.toggle("cv", Boolean(why));
    if (why) el.dataset.why = why;
    else delete el.dataset.why;
    const text = el.dataset.text ?? el.textContent ?? "";
    el.title = why ? `${text}: computer voice (${why})` : el.classList.contains("wb") ? text : "";
  });
}

function pageWhere(page: number, k: number): { unit: number; k: number } | null {
  return contextIndex ? { unit: unitMap()[page] ?? -1, k } : null;
}

/** Book pages or paragraphs mapped onto the pack's (pages deleted since the pack was made shift the rest). */
function unitMap(): number[] {
  const book = currentBook;
  if (!book || !contextIndex) return [];
  const stamp = `${book.version ?? 0}/${book.pages?.length ?? 0}/${book.text?.length ?? 0}`;
  if (unitMapFor?.book !== book || unitMapFor.stamp !== stamp) {
    unitMapFor = { book, stamp, map: matchUnits(bookUnits(book).map((u) => u.words), contextIndex.units) };
  }
  return unitMapFor.map;
}

/** Which pack page or paragraph, and which word in it, a tapped word is. */
function wordWhere(el: HTMLElement): { unit: number; k: number } | null {
  const book = currentBook;
  if (!book || !contextIndex) return null;
  if (book.kind === "text") {
    const block = el.closest<HTMLElement>("[data-para]");
    if (!block) return null;
    return { unit: unitMap()[Number(block.dataset.para)] ?? -1, k: [...block.querySelectorAll(".w")].indexOf(el) };
  }
  return pageWhere(book.position, Number(el.dataset.k));
}

/** Fetch the clips the words now on screen would play, so the first tap is quick. */
function prefetchWords(els: Iterable<HTMLElement>): void {
  const player = narrator;
  const mode = tapVoice();
  if (!player || mode === "computer") return;
  const files = new Set<number>();
  for (const el of els) {
    const c = chooseClip(mode, normalizeWord(wordText(el)), player.index, contextIndex, wordWhere(el), player.overrides, settings.narrationClips);
    if (c.clip) files.add(c.clip[0]);
    if (files.size >= 8) break;
  }
  player.prefetch(files);
}

function prefetchShown(): void {
  if (currentBook?.kind === "pages") prefetchWords($("page-words").querySelectorAll<HTMLElement>(".wb"));
  else {
    const mid = document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest<HTMLElement>("[data-part]");
    if (mid) prefetchWords(mid.querySelectorAll<HTMLElement>(".w"));
  }
}

/** Join word texts with spaces; returns the string and where each word starts in it. */
function joinWords(texts: string[]): { spoken: string; starts: number[] } {
  const starts: number[] = [];
  let spoken = "";
  texts.forEach((t, i) => {
    if (i) spoken += " ";
    starts.push(spoken.length);
    spoken += t;
  });
  return { spoken, starts };
}

/** Speak a run of word elements, highlighting each word as the voice reaches it. */
function sayRun(container: HTMLElement | null, words: HTMLElement[], spoken: string, starts: number[]): void {
  clearHighlights();
  lastWord = null;
  container?.classList.add("reading");
  words.forEach((w) => w.classList.add("reading"));
  let current: HTMLElement | null = null;
  speak(spoken, settings, {
    onBoundary: (char) => {
      let i = starts.findIndex((s, k) => char >= s && (k === starts.length - 1 || char < starts[k + 1]));
      if (i < 0) i = 0;
      current?.classList.remove("on");
      current = words[i];
      current?.classList.add("on");
    },
    onEnd: () => {
      container?.classList.remove("reading");
      words.forEach((w) => w.classList.remove("reading", "on"));
    },
  });
}

// ---------- reading log ----------

/** A page (or text part) counts as read after it has been on screen this long, or as soon as a word on it is tapped. */
const VIEW_DWELL_MS = 3000;

let session: ReadingSession | null = null;
let viewTimer = 0;
const partTimers = new Map<number, number>();
let partObserver: IntersectionObserver | null = null;

/** Words that look like names in the open book. */
let bookNames = new Set<string>();
let namesFor = "";

function startSession(book: Book): void {
  // Text books get their names in renderText, from the rendered sentences.
  if (namesFor !== book.id && book.kind === "pages") bookNames = findNames(pageSentences(pageGroups(book)));
  namesFor = book.id;
  session?.end();
  session = new ReadingSession({ id: book.id, title: book.title, kind: book.kind });
}

function endSession(): void {
  clearTimeout(viewTimer);
  partTimers.forEach((t) => clearTimeout(t));
  partTimers.clear();
  session?.end();
  session = null;
}

function pageGroups(book: Book): string[][] {
  return (book.pages ?? []).flatMap((p) => p.bubbles.map((b) => b.words.map((w) => w.text)));
}

function countNames(words: string[]): number {
  return words.reduce((n, w) => n + Number(bookNames.has(normalizeWord(w))), 0);
}

function viewPage(index: number): void {
  const words = currentBook?.pages?.[index]?.bubbles.flatMap((b) => b.words.map((w) => w.text)) ?? [];
  if (!pageEditor?.active) session?.view(index, words.length, countNames(words));
}

function viewPart(part: HTMLElement): void {
  const words = [...part.querySelectorAll(".w")].map((w) => w.textContent ?? "");
  session?.view(Number(part.dataset.part), words.length, countNames(words), part.dataset.chapter || undefined);
}

/** Which page or text part a word is on, and how to count that place as read. */
function wordPlace(el: HTMLElement): { loc: number; ensureView: () => void } {
  const part = el.closest<HTMLElement>("[data-part]");
  if (part) return { loc: Number(part.dataset.part), ensureView: () => viewPart(part) };
  const loc = currentBook?.position ?? 0;
  return { loc, ensureView: () => viewPage(loc) };
}

function logTap(el: HTMLElement, text: string, again: boolean, voice: TapVoice | "sounds" | "none", extra?: TapExtra): void {
  if (!session || !text) return;
  const { loc, ensureView } = wordPlace(el);
  // Page words carry their number on the page, so the report can tell repeated words apart.
  const k = el.dataset.k === undefined || el.closest("[data-part]") ? undefined : Number(el.dataset.k);
  session.tap(loc, text, again, bookNames.has(normalizeWord(text)), ensureView, voice, k, extra);
}

function logHold(el: HTMLElement, text: string, words: number, voice: TapVoice): void {
  if (!session) return;
  const { loc, ensureView } = wordPlace(el);
  session.hold(loc, text, words, ensureView, voice);
}

/**
 * Press and hold: read the sentence (or bubble) as the grown-ups chose: not at all, with
 * the computer voice, or straight from the narration when the book is matched to its
 * audiobook and every word of it was found there (never stitched from word clips).
 */
function sayHold(container: HTMLElement | null, words: HTMLElement[], spoken: string, starts: number[], el: HTMLElement): void {
  if (settings.holdVoice === "off") return;
  const span = settings.holdVoice === "narrator" ? narrationSpan(words) : null;
  const player = narrator;
  if (!span || !player) {
    sayRun(container, words, spoken, starts);
    logHold(el, spoken, words.length, "computer");
    return;
  }
  clearHighlights();
  lastWord = null;
  stopSpeaking();
  player.unlock();
  const tap = ++tapSeq;
  container?.classList.add("reading");
  words.forEach((w) => w.classList.add("reading"));
  const done = () => {
    container?.classList.remove("reading");
    words.forEach((w) => w.classList.remove("reading", "on"));
  };
  void player.playSpan(span.from, span.to, { onEnd: done }).then((ok) => {
    if (tap !== tapSeq) return;
    if (ok) logHold(el, spoken, words.length, "context");
    else {
      done();
      sayRun(container, words, spoken, starts);
      logHold(el, spoken, words.length, "computer");
    }
  });
}

/** Where the narration of these words starts and ends, if every one of them was found in it. */
function narrationSpan(words: HTMLElement[]): { from: [number, number]; to: [number, number] } | null {
  if (tapVoice() !== "context" || !words.length) return null;
  const clips = words.map((w) => {
    const where = wordWhere(w);
    return where ? contextAt(contextIndex, where.unit, where.k, normalizeWord(wordText(w)))?.clip : undefined;
  });
  if (clips.some((c) => !c)) return null;
  const first = clips[0]!;
  const last = clips[clips.length - 1]!;
  return { from: [first[0], first[1]], to: [last[0], last[1] + last[2]] };
}

/** Text books: a part counts as read once it has sat in the middle of the screen for a few seconds. */
function observeParts(root: HTMLElement): void {
  partObserver?.disconnect();
  partTimers.forEach((t) => clearTimeout(t));
  partTimers.clear();
  partObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const part = entry.target as HTMLElement;
        const k = Number(part.dataset.part);
        clearTimeout(partTimers.get(k));
        partTimers.delete(k);
        if (entry.isIntersecting) {
          partTimers.set(k, window.setTimeout(() => viewPart(part), VIEW_DWELL_MS));
          prefetchWords(part.querySelectorAll<HTMLElement>(".w"));
        }
      }
    },
    { rootMargin: "-30% 0px -30% 0px" },
  );
  root.querySelectorAll<HTMLElement>("[data-part]").forEach((p) => partObserver!.observe(p));
}

/** Demo mode: a visible banner while on, so a grown-up's taps never pass for the reader's. */
function applyDemo(): void {
  const on = isDemo();
  $("demo-banner").hidden = !on;
  document.body.classList.toggle("demo-mode", on);
  $<HTMLInputElement>("demo-toggle").checked = on;
  // Sticky bars sit under the sticky banner.
  if (on) document.documentElement.style.setProperty("--demo-h", `${$("demo-banner").offsetHeight}px`);
}

// ---------- library ----------

let libraryRefresh = 0;

async function showLibrary(): Promise<void> {
  $("narrator-offer").hidden = true;
  pageZoom?.reset();
  stopSpeaking();
  endSession();
  partObserver?.disconnect();
  currentBook = null;
  updateRuler();
  document.body.classList.remove("arrows-only");
  pageEditor?.exit();
  if (trimming) stopTrimming();
  $("library-view").hidden = false;
  $("book-view").hidden = true;
  showQuickReport(false);
  document.title = "Read Aloud";
  const [books, serverUp] = await Promise.all([listBooks(), serverAvailable()]);
  const hasOfflineBooks = books.some((b) => b.offline);
  const banner = document.getElementById("offline-banner");
  if (banner) {
    if (!serverUp && hasOfflineBooks) {
      banner.textContent = "Offline mode — showing books saved on this device. Reading progress will sync when you're back on Wi-Fi.";
      banner.hidden = false;
    } else if (!serverUp) {
      banner.textContent = `Offline — can't reach ${BOOK_SERVER}. Save books offline while connected so they work on trips.`;
      banner.hidden = false;
    } else if (hasOfflineBooks && offlineAppMode() === "http-only") {
      banner.textContent =
        "Offline books are saved on this device. Tip: over plain HTTP, keep this tab open before leaving Wi-Fi (or open over HTTPS so an installed home-screen icon launches offline too).";
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }
  }
  const list = $("library-list");
  list.innerHTML = "";
  const finishedList = document.getElementById("finished-list");
  if (finishedList) finishedList.innerHTML = "";
  const finishedShelf = document.getElementById("finished-shelf") as HTMLDetailsElement | null;
  const finishedCountEl = document.getElementById("finished-count");
  // While the processing machine works on an audiobook, keep its progress on the book up to date.
  clearTimeout(libraryRefresh);
  if (books.some((b) => jobBusy(b.narratorJob)))
    libraryRefresh = window.setTimeout(() => !$("library-view").hidden && !$<HTMLDialogElement>("narrator-dialog").open && void showLibrary(), 20000);
  $("library-empty").hidden = books.length > 0;
  let finishedCount = 0;
  for (const b of books) {
    const prog = bookProgress(b);
    const li = document.createElement("li");
    li.className = "book-card";
    const open = document.createElement("button");
    open.className = "book-open";
    open.type = "button";
    const cover = document.createElement("span");
    cover.className = "book-cover";
    cover.textContent = (b.title.trim()[0] ?? "?").toUpperCase();
    const info = document.createElement("span");
    info.style.flex = "1";
    info.style.minWidth = "0";
    const name = document.createElement("span");
    name.className = "book-name";
    name.textContent = b.title;
    const meta = document.createElement("span");
    meta.className = "book-meta";
    meta.textContent =
      b.kind === "pages"
        ? `${b.comic ? "Comic" : b.snapped ? "Photos" : "Pages"} · ${b.size} page${b.size === 1 ? "" : "s"}`
        : `Text · ${Math.max(1, Math.round(b.size / 1500))} min read`;
    if (serverUp) meta.textContent += b.where === "server" ? ` · on ${BOOK_SERVER}` : " · this device only";
    if (b.offline) {
      const badge = document.createElement("span");
      badge.className = "book-offline-badge";
      badge.textContent = ` · ✓ Offline${b.offlineBytes ? ` (${formatBytes(b.offlineBytes)})` : ""}`;
      meta.append(badge);
    } else if (b.offlinePartial) {
      const badge = document.createElement("span");
      badge.className = "book-offline-badge";
      badge.textContent = ` · Offline paused (${b.offlinePartial.done}/${b.offlinePartial.total})`;
      meta.append(badge);
    }
    info.append(name, document.createElement("br"), meta);
    if (prog.label) {
      const pWrap = document.createElement("div");
      pWrap.className = "book-progress";
      const pBar = document.createElement("div");
      pBar.className = "book-progress-bar";
      pBar.setAttribute("aria-hidden", "true");
      const pFill = document.createElement("span");
      pFill.style.width = `${prog.pct}%`;
      pBar.append(pFill);
      const pLbl = document.createElement("span");
      pLbl.className = "book-progress-label";
      pLbl.textContent = prog.label;
      pWrap.append(pBar, pLbl);
      info.append(pWrap);
    }
    const narr = narratorLabel(b.narrator, b.narratorJob, bookAhead(books.map((o) => ({ id: o.id, title: o.title, job: o.narratorJob })), b.id));
    if (narr) {
      const line = document.createElement("span");
      line.className = "book-meta book-narrator";
      line.textContent = narr;
      info.append(document.createElement("br"), line);
    }
    if (b.kind === "pages") {
      // Grown-ups: when "Re-read pages" last finished (or where an unfinished run paused).
      const line = document.createElement("span");
      line.className = "book-meta grownup-only-block";
      const pausedAt = resumeCursorFor(b);
      line.textContent = pausedAt
        ? `Re-read paused at ${pausedAt}/${b.size} pages`
        : b.rereadAt
          ? `Last re-read ${rereadWhen(b.rereadAt)}`
          : "Not re-read yet";
      info.append(line);
    }
    open.append(cover, info);
    open.addEventListener("click", () => openBook(b.id));
    if (b.cover) {
      cover.textContent = "";
      cover.style.backgroundImage = `url(${b.cover})`;
    } else if (b.kind === "pages") {
      void getBook(b.id).then((full) => {
        const img = full?.pages?.[0]?.image;
        if (img) {
          cover.textContent = "";
          cover.style.backgroundImage = `url(${URL.createObjectURL(img)})`;
        }
      });
    }

    const tools = document.createElement("div");
    tools.className = "book-tools";
    const rename = toolButton("Rename", async () => {
      const t = prompt("Book title", b.title);
      if (!t?.trim()) return;
      try {
        await renameBook(b, t.trim());
      } catch (e) {
        alert(`The book was not renamed. ${(e as Error).message}`);
      }
      void showLibrary();
    });
    const download = (label: string, ext: string, make: (full: Book) => Blob | Promise<Blob>) =>
      toolButton(label, async () => {
        const full = await getBook(b.id);
        if (!full) return;
        const a = document.createElement("a");
        a.href = URL.createObjectURL(await make(full));
        a.download = bookFileName(full.title, ext);
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      });
    const exp = download("Export", ".book.json", exportBook);
    const txt = download(".txt", ".txt", bookTxt);
    const epub = download(".epub", ".epub", bookEpub);
    txt.title = "Download the text";
    epub.title = "Download as an EPUB ebook";
    const del = toolButton("Delete", async () => {
      if (!confirm(`Delete "${b.title}" from this device?`)) return;
      await deleteBook(b);
      void showLibrary();
    });
    del.classList.add("danger");
    tools.append(rename, exp, txt, epub, del);
    if (b.where === "server") {
      if (b.offline) {
        const rmOff = toolButton("Remove offline", async () => {
          if (!confirm(`Remove the offline copy of "${b.title}" from this device? (The copy on ${BOOK_SERVER} stays safe.)`)) return;
          await removeBookOffline(b.id);
          void showLibrary();
        });
        rmOff.title = `Free space on this device; keeps the book on ${BOOK_SERVER}`;
        tools.append(rmOff);
      } else if (serverUp) {
        const label = b.offlinePartial
          ? `↻ Resume offline (${b.offlinePartial.done}/${b.offlinePartial.total})`
          : "⬇ Save offline";
        const saveOff = toolButton(label, async () => {
          saveOff.disabled = true;
          saveOff.textContent = b.offlinePartial
            ? `Resuming ${b.offlinePartial.done}/${b.offlinePartial.total}…`
            : "Saving…";
          try {
            const res = await saveBookOffline(b.id, (done, total) => {
              saveOff.textContent = total ? `Saving ${done}/${total}…` : "Saving…";
            });
            alert(`Saved "${b.title}" offline (${formatBytes(res.bytes)}).`);
          } catch (e) {
            alert((e as Error).message);
          }
          void showLibrary();
        });
        saveOff.title = "Download this book onto this device so it works without Wi-Fi (keeps screen awake and resumes if interrupted)";
        tools.append(saveOff);
        if (b.offlinePartial) {
          const clearPart = toolButton("Clear partial", async () => {
            await removeBookOffline(b.id);
            void showLibrary();
          });
          tools.append(clearPart);
        }
      }
      const narrBtn = toolButton("🎙 Narrator audio…", () => openNarratorDialog(b, () => void showLibrary()));
      narrBtn.classList.add("grownup-only");
      tools.append(narrBtn);
    }
    if (b.kind === "pages") {
      const pausedAt = resumeCursorFor(b);
      const reread: HTMLButtonElement = toolButton(
        pausedAt ? `↻ Resume re-read (${pausedAt}/${b.size})` : "↻ Re-read pages",
        () => void rereadPages(b, reread),
      );
      reread.classList.add("grownup-only");
      reread.title = "Read every page again with the newest reader; words fixed by hand stay";
      if (activeReread?.bookId === b.id) {
        reread.disabled = true;
        reread.textContent = activeReread.done ? `Re-reading ${activeReread.done}/${activeReread.total}…` : "Starting the reader…";
        activeReread.btn = reread;
      }
      tools.append(reread);
    }
    if (serverUp && b.where === "device") {
      const move = toolButton(`Move to ${BOOK_SERVER}`, async () => {
        move.disabled = true;
        move.textContent = "Moving…";
        try {
          await moveToServer(b.id);
        } catch (e) {
          alert((e as Error).message);
        }
        void showLibrary();
      });
      tools.append(move);
    }
    const finishToggle = toolButton(prog.finished ? "Read again" : "Mark finished", async () => {
      try {
        await saveBookOptions(b, { finished: !prog.finished });
      } catch (e) {
        alert(`Couldn't update shelf: ${(e as Error).message}`);
      }
      void showLibrary();
    });
    if (!prog.finished) finishToggle.classList.add("grownup-only");
    tools.append(finishToggle);
    li.append(open, tools);
    if (prog.finished && finishedList) {
      finishedList.append(li);
      finishedCount++;
    } else {
      list.append(li);
    }
  }
  if (finishedShelf && finishedCountEl) {
    finishedCountEl.textContent = String(finishedCount);
    finishedShelf.hidden = finishedCount === 0;
  }
}

const REREAD_CURSOR_KEY = "read-aloud-reread-progress";

function readLocalRereadProgress(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(REREAD_CURSOR_KEY) || "{}") as Record<string, number>;
  } catch {
    return {};
  }
}

function setLocalRereadProgress(bookId: string, done: number | null): void {
  try {
    const map = readLocalRereadProgress();
    if (done && done > 0) map[bookId] = done;
    else delete map[bookId];
    localStorage.setItem(REREAD_CURSOR_KEY, JSON.stringify(map));
  } catch {}
}

function resumeCursorFor(b: Pick<BookSummary, "id" | "size" | "rereadProgress">): number {
  const n = b.rereadProgress ?? readLocalRereadProgress()[b.id] ?? 0;
  return n > 0 && n < b.size ? n : 0;
}

let activeReread: {
  bookId: string;
  title: string;
  done: number;
  total: number;
  vision: boolean;
  abort: AbortController;
  btn?: HTMLButtonElement;
} | null = null;

let rereadNotice: { kind: "done" | "paused" | "error"; text: string } | null = null;

function updateRereadBanner(note?: string): void {
  const banner = $("reread-banner");
  const status = $("reread-status");
  const cancel = $<HTMLButtonElement>("reread-cancel");
  banner.classList.remove("done", "paused", "error");
  if (activeReread) {
    banner.hidden = false;
    cancel.textContent = "Stop";
    cancel.disabled = activeReread.abort.signal.aborted;
    const vTag = activeReread.vision ? " · Apple Vision" : "";
    status.textContent =
      note ??
      (activeReread.done
        ? `↻ Re-reading "${activeReread.title}": ${activeReread.done}/${activeReread.total} pages${vTag} (keep this tab open — saves every 20 pages)`
        : `↻ Starting re-read of "${activeReread.title}"${vTag}… (keep this tab open)`);
    return;
  }
  if (rereadNotice) {
    banner.hidden = false;
    banner.classList.add(rereadNotice.kind);
    cancel.textContent = "Dismiss";
    cancel.disabled = false;
    status.textContent = rereadNotice.text;
    return;
  }
  banner.hidden = true;
}

/**
 * Grown-ups: read a page book again with today's OCR, so reader fixes made since
 * it was saved reach it too. Words fixed by hand stay (see lib/reread.ts).
 */
async function rereadPages(b: BookSummary, btn: HTMLButtonElement): Promise<void> {
  if (activeReread) return alert(`Already re-reading "${activeReread.title}" (${activeReread.done}/${activeReread.total}). Wait for it to finish or press Stop in the bar above.`);
  if (jobBusy(b.narratorJob)) return alert("Narrator audio is being made for this book. Re-read the pages after it has finished.");
  const full = await getBook(b.id);
  if (!full?.pages?.length) return;
  const { checkVisionServer, configuredVisionUrl, createOcrSession } = await import("./lib/ocr");
  const visionUrl = full.comic ? await checkVisionServer() : null;
  const hasVision = Boolean(visionUrl);
  const targetUrl = full.comic ? configuredVisionUrl() : null;
  const visionLine = full.comic
    ? visionUrl
      ? `\n\n✓ Apple Vision helper is connected (${visionUrl}).`
      : targetUrl
        ? `\n\n⚠ Apple Vision helper (${targetUrl}) is NOT running!\nComic OCR is much more accurate with Apple Vision. Start it on your Mac (\`npm run vision:serve\`), then click Cancel and try again — or click OK to continue with browser-only OCR.`
        : ""
    : "";
  const savedCursor = full.rereadProgress ?? readLocalRereadProgress()[b.id] ?? 0;
  const resumeAt = savedCursor > 0 && savedCursor < full.pages.length ? savedCursor : 0;
  const promptMsg = resumeAt
    ? `Resume re-reading "${b.title}" from page ${resumeAt + 1} of ${full.pages.length}?\n\nPages 1–${resumeAt} are already saved. Keep this tab open until it finishes (you can read other books here while it runs).${visionLine}`
    : `Read every page of "${b.title}" again with the newest reader?\n\nWords you fixed by hand stay as they are. Keep this tab open until it's done (you can read other books here while it runs, and progress saves every 20 pages).${visionLine}`;
  if (!confirm(promptMsg)) return;
  const abort = new AbortController();
  rereadNotice = null;
  activeReread = { bookId: b.id, title: b.title, done: resumeAt, total: full.pages.length, vision: hasVision, abort, btn };
  btn.disabled = true;
  btn.textContent = "Starting the reader…";
  updateRereadBanner();
  const syncOpenBook = () => {
    setLocalRereadProgress(full.id, full.rereadProgress ?? null);
    if (currentBook?.id !== full.id || !currentBook.pages || !full.pages || currentBook.pages.length !== full.pages.length) return;
    full.pages.forEach((p, i) => Object.assign(currentBook!.pages![i], { bubbles: p.bubbles, coverage: p.coverage }));
    currentBook.version = full.version;
    currentBook.base = full.base;
    currentBook.rereadAt = full.rereadAt;
    currentBook.rereadProgress = full.rereadProgress;
    if (!$("book-view").hidden) showPage(currentBook.position || 0);
  };
  let session: { readBatch: (images: Blob[]) => Promise<import("./lib/ocr").OcrPageResult[]>; close: () => Promise<void> } | null = null;
  try {
    session = await createOcrSession({ languages: ["eng"], workers: 4, comic: Boolean(full.comic), photo: Boolean(full.snapped) });
    const result = await rereadBook(
      full,
      (images) => session!.readBatch(images),
      (done, total) => {
        if (!activeReread) return;
        activeReread.done = done;
        activeReread.total = total;
        if (activeReread.btn) activeReread.btn.textContent = `Re-reading ${done}/${total}…`;
        updateRereadBanner(abort.signal.aborted ? `Stopping re-read of "${b.title}" and saving completed pages…` : undefined);
      },
      { signal: abort.signal, startAt: resumeAt, onSaved: syncOpenBook },
    );
    if (result.aborted) {
      setLocalRereadProgress(full.id, result.completed < result.pages ? result.completed : null);
      rereadNotice = {
        kind: "paused",
        text: `⏸ Paused re-read of "${b.title}" at ${result.completed}/${result.pages} pages (saved — click Resume on My books to continue).`,
      };
    } else {
      setLocalRereadProgress(full.id, null);
      const parts = [
        result.changedPages
          ? `✓ Finished re-reading "${b.title}": ${result.changedWords} word${result.changedWords === 1 ? "" : "s"} updated on ${result.changedPages} of ${result.pages} pages.`
          : `✓ Finished re-reading "${b.title}": all ${result.pages} pages checked (no changes needed).`,
      ];
      if (result.failed) parts.push(`${result.failed} page${result.failed === 1 ? "" : "s"} could not be read.`);
      if (result.changedPages && b.narrator) parts.push("Use Narrator audio… → Redo to realign narration.");
      rereadNotice = { kind: "done", text: parts.join(" ") };
    }
  } catch (e) {
    rereadNotice = { kind: "error", text: `Re-read of "${b.title}" stopped: ${(e as Error).message}` };
  } finally {
    await session?.close().catch(() => {});
    activeReread = null;
    updateRereadBanner();
  }
  if (!$("library-view").hidden) void showLibrary();
}

/** Grown-ups: re-read only the currently shown page with the newest OCR (keeping hand fixes). */
async function rereadCurrentPage(): Promise<void> {
  const book = currentBook;
  if (book?.kind !== "pages" || !book.pages?.length) return;
  if (activeReread?.bookId === book.id) return alert(`"${book.title}" is already being re-read right now.`);
  const i = book.position || 0;
  const { checkVisionServer, configuredVisionUrl, ocrPages } = await import("./lib/ocr");
  const targetUrl = book.comic ? configuredVisionUrl() : null;
  if (book.comic && targetUrl && !(await checkVisionServer())) {
    const ok = confirm(
      `⚠ Apple Vision helper (${targetUrl}) is NOT running.\n\n` +
        `Start it on your Mac (\`npm run vision:serve\`), then click Cancel and try again — or click OK to re-read page ${i + 1} with browser-only OCR.`,
    );
    if (!ok) return;
  }
  pageEditor?.exit();
  $("busy").hidden = false;
  $("busy-text").textContent = `Re-reading page ${i + 1}…`;
  try {
    const res = await rereadBookPage(book, i, (images) =>
      ocrPages(images, { languages: ["eng"], workers: 4, comic: Boolean(book.comic), photo: Boolean(book.snapped) }),
    );
    if (res.failed) {
      alert(`Page ${i + 1} could not be read again and was left as it was.`);
    } else {
      if (currentBook === book) showPage(i);
      alert(
        res.changed
          ? `Page ${i + 1} updated (${res.changedWords} word${res.changedWords === 1 ? "" : "s"} added or corrected).`
          : `Page ${i + 1}: nothing new — the newest reader found the same words.`,
      );
    }
  } catch (e) {
    alert(`Page ${i + 1} could not be re-read. ${(e as Error).message}`);
  } finally {
    $("busy").hidden = true;
  }
}

function toolButton(label: string, fn: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "btn";
  b.textContent = label;
  b.addEventListener("click", fn);
  return b;
}

// ---------- reading ----------

let currentBook: Book | null = null;
let pageUrl = "";

/** Grown-ups' per-book "arrows only": no swipe page turns, and bigger arrow buttons under the page. */
function applyArrowsOnly(): void {
  const on = Boolean(currentBook?.arrowsOnly);
  document.body.classList.toggle("arrows-only", on);
  $<HTMLInputElement>("arrows-only").checked = on;
  // Text books scroll instead of turning pages.
  $("arrows-only-row").hidden = currentBook?.kind !== "pages";
}

async function openBook(id: string): Promise<void> {
  const book = await getBook(id);
  if (!book) {
    history.replaceState(null, "", "#");
    return showLibrary();
  }
  if (trimming) stopTrimming();
  // The Grown-ups panel doesn't wait open behind a book: back on My books it takes the long press (and PIN) again.
  showGrownups(false);
  currentBook = book;
  void loadNarrator(book);
  startSession(book);
  book.opened = Date.now();
  void saveProgress(book).catch(() => {});
  if (location.hash !== `#book=${id}`) history.pushState(null, "", `#book=${id}`);
  $("library-view").hidden = true;
  $("book-view").hidden = false;
  showQuickReport(true);
  $("book-title").textContent = book.title;
  document.title = book.title;
  $("text-reader").hidden = book.kind !== "text";
  $("page-reader").hidden = book.kind !== "pages";
  $("edit-words").hidden = book.kind !== "pages";
  $("reread-page").hidden = book.kind !== "pages";
  $("reread-page").textContent = grownupLabel("↻ Re-read this page (press and hold)");
  $("delete-page").textContent =
    grownupLabel(book.kind === "pages" ? "🗑️ Delete this page (press and hold)" : "🗑️ Delete paragraphs (press and hold)");
  applyArrowsOnly();
  updateRuler();
  hints?.bookChanged();
  if (book.kind === "text") renderText(book);
  else showPage(book.position || 0);
}

const TEXT_PART_WORDS = 150;

function renderText(book: Book): void {
  const root = $("text-reader");
  hints?.reset();
  root.innerHTML = "";
  releaseFigureUrls();
  const figures = new Map((book.figures ?? []).map((f) => [f.label, f]));
  const paragraphs = (book.text ?? "").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  // For the reading log, paragraphs are grouped into parts of about a screenful;
  // a heading always starts a new part and names the chapter.
  let part: HTMLElement | null = null;
  let partWords = 0;
  let chapter = "";
  let parts = 0;
  const closePart = () => {
    if (part) part.dataset.words = String(partWords);
  };
  const newPart = () => {
    closePart();
    part = document.createElement("div");
    part.className = "part";
    part.dataset.part = String(parts++);
    part.dataset.chapter = chapter;
    partWords = 0;
    root.append(part);
    return part;
  };
  let afterFigure = false;
  for (const [pi, para] of paragraphs.entries()) {
    // A "[Figure 3]" paragraph is where a chart or picture goes: show the picture, never the marker.
    const label = figureLabel(para);
    if (label) {
      const fig = figureElement(figures.get(label), label, pi);
      (part ?? newPart()).append(fig);
      afterFigure = !fig.hidden;
      continue;
    }
    // The book's caption under a picture ("Figure 2. Rainfall by month") goes with it, not as a heading.
    const caption = afterFigure && isCaption(para);
    afterFigure = false;
    // A short line with no closing punctuation reads as a heading.
    const isHeading = !caption && para.length < 60 && !/[.!?,;:"'”’]$/.test(para) && !para.includes("\n");
    if (isHeading) chapter = para;
    const into = !part || isHeading || partWords >= TEXT_PART_WORDS ? newPart() : part;
    const block = document.createElement(isHeading ? "h2" : "p");
    block.dataset.para = String(pi);
    if (caption) block.className = "fig-caption";
    for (const sentence of segmentParagraph(para.replace(/\n/g, " "))) {
      const s = document.createElement("span");
      s.className = "s";
      for (const tok of sentence.tokens) {
        if (tok.word) {
          const w = document.createElement("span");
          w.className = "w";
          w.textContent = tok.text;
          s.append(w);
          partWords++;
        } else {
          s.append(tok.text);
        }
      }
      block.append(s);
    }
    into.append(block);
  }
  closePart();
  bookNames = findNames([...root.querySelectorAll(".s")].map((s) => [...s.querySelectorAll(".w")].map((w) => w.textContent ?? "")));
  observeParts(root);
  markComputerWords();
  requestAnimationFrame(() => {
    const max = document.documentElement.scrollHeight - innerHeight;
    window.scrollTo(0, (book.position || 0) * max);
  });
}

let pageZoom: PageZoom | null = null;
let pageEditor: PageEditor | null = null;

let pageShown = 0;
const prefetched: HTMLImageElement[] = [];

/** Start downloading the pages either side of page i (server books), so turning is quick. */
function prefetchAround(book: Book, i: number): void {
  prefetched.length = 0;
  for (const j of [i + 1, i - 1, i + 2]) {
    const src = book.pages?.[j]?.src;
    if (!src || book.pages![j].image) continue;
    const im = new Image();
    im.decoding = "async";
    im.src = src;
    prefetched.push(im);
  }
}

function showPage(index: number): void {
  const book = currentBook;
  if (!book?.pages?.length) return;
  stopSpeaking();
  pageZoom?.reset();
  const i = Math.max(0, Math.min(book.pages.length - 1, index));
  book.position = i;
  void saveProgress(book).catch(() => {});
  const page = book.pages[i];
  if (pageUrl.startsWith("blob:")) URL.revokeObjectURL(pageUrl);
  pageUrl = page.image ? URL.createObjectURL(page.image) : (page.src ?? "");
  const img = $<HTMLImageElement>("page-img");
  const layer = $("page-words");
  // Keep the word boxes hidden until this page's image is on screen, so new
  // boxes never sit over the previous page while a big image downloads.
  const shown = ++pageShown;
  layer.classList.add("waiting");
  const reveal = () => {
    if (shown !== pageShown) return;
    layer.classList.remove("waiting");
    prefetchAround(book, i);
  };
  const loaded = () => void img.decode().catch(() => {}).then(reveal);
  img.onload = img.onerror = loaded;
  img.src = pageUrl;
  if (img.complete && img.naturalWidth) loaded();
  img.alt = `Page ${i + 1}`;
  $("page-num").textContent = `${i + 1} / ${book.pages.length}`;
  $<HTMLInputElement>("goto-num").max = String(book.pages.length);
  $("goto-of").textContent = `of ${book.pages.length}`;
  updatePageCheck();
  $("snap-more").hidden = !book.snapped;
  $<HTMLButtonElement>("prev-page").disabled = i === 0;
  $<HTMLButtonElement>("next-page").disabled = i === book.pages.length - 1;

  hints?.reset();
  layer.innerHTML = "";
  let k = 0;
  page.bubbles.forEach((bubble, bi) => {
    for (const w of bubble.words) {
      const box = document.createElement("span");
      box.className = "wb";
      box.dataset.bubble = String(bi);
      // The word's number on the page, as the narrator pack counts them.
      box.dataset.k = String(k++);
      box.dataset.text = w.text;
      box.title = w.text;
      // Pad boxes a little so small comic lettering is easy to hit.
      const padX = (w.x1 - w.x0) * 0.06;
      const padY = (w.y1 - w.y0) * 0.2;
      box.style.left = `${((w.x0 - padX) / page.width) * 100}%`;
      box.style.top = `${((w.y0 - padY) / page.height) * 100}%`;
      box.style.width = `${((w.x1 - w.x0 + 2 * padX) / page.width) * 100}%`;
      box.style.height = `${((w.y1 - w.y0 + 2 * padY) / page.height) * 100}%`;
      layer.append(box);
    }
  });
  window.scrollTo(0, 0);
  prefetchWords(layer.querySelectorAll<HTMLElement>(".wb"));
  markComputerWords();
  pageEditor?.refresh();
  clearTimeout(viewTimer);
  viewTimer = window.setTimeout(() => viewPage(i), VIEW_DWELL_MS);
}

const SENTENCE_END = /[.!?…]["'\u201D\u2019)]*$/;

/** The run of words from the previous sentence end to the next one, around index i. */
function sentenceAround(words: HTMLElement[], i: number): HTMLElement[] {
  if (i < 0) return words;
  let start = i;
  while (start > 0 && !SENTENCE_END.test(words[start - 1].dataset.text ?? "")) start--;
  let end = i;
  while (end < words.length - 1 && !SENTENCE_END.test(words[end].dataset.text ?? "")) end++;
  return words.slice(start, end + 1);
}

function wordText(el: HTMLElement): string {
  return (el.dataset.text ?? el.textContent ?? "").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

/** The word a tap at x (client pixels) on el meant: one half of a box holding "evidence...so" or "blaze—or". */
function tapText(el: HTMLElement, x: number): string {
  const raw = el.dataset.text ?? el.textContent ?? "";
  const r = el.getBoundingClientRect();
  const part = r.width > 0 ? tappedPart(raw, (x - r.left) / r.width) : raw;
  return part === raw ? wordText(el) : part;
}

function initReading(): void {
  bindTapHold(
    $("text-reader"),
    ".w",
    (el, x) => trimming || tapWord(el, tapText(el, x)),
    (el) => {
      if (trimming) return;
      const sentence = el.closest<HTMLElement>(".s");
      if (!sentence) return;
      // Speak the sentence with its punctuation so the voice gets the intonation right.
      const words = [...sentence.querySelectorAll<HTMLElement>(".w")];
      const spoken = sentence.textContent ?? "";
      const starts: number[] = [];
      let from = 0;
      for (const w of words) {
        const at = spoken.indexOf(w.textContent ?? "", from);
        starts.push(at < 0 ? from : at);
        from = (at < 0 ? from : at) + (w.textContent?.length ?? 0);
      }
      sayHold(sentence, words, spoken, starts, el);
    },
  );
  bindTapHold(
    $("page-words"),
    ".wb",
    (el, x) => tapWord(el, tapText(el, x)),
    (el) => {
      let words = [...$("page-words").querySelectorAll<HTMLElement>(`.wb[data-bubble="${el.dataset.bubble}"]`)];
      // On book pages a group is a whole paragraph; read just the sentence that was pressed.
      if (!currentBook?.comic) words = sentenceAround(words, words.indexOf(el));
      // Re-join words hyphenated across bubble lines so the voice says "amazing", not "amaz ing".
      const texts = words.map((w) => w.dataset.text ?? "");
      for (let i = 0; i < texts.length - 1; i++) {
        if (/\p{L}-$/u.test(texts[i])) {
          texts[i] = texts[i].slice(0, -1) + texts[i + 1];
          texts[i + 1] = "";
        }
      }
      const { spoken, starts } = joinWords(texts);
      sayHold(null, words, spoken, starts, el);
    },
  );

  $("prev-page").addEventListener("click", () => showPage((currentBook?.position ?? 0) - 1));
  $("next-page").addEventListener("click", () => showPage((currentBook?.position ?? 0) + 1));
  pageZoom = initPageZoom($("page-stage"), $("page-frame"), (zoom) => {
    document.body.classList.toggle("page-zoomed", zoom > 1);
    $("zoom-page").setAttribute("aria-pressed", String(zoom > 1));
  });
  $("zoom-page").addEventListener("click", () => pageZoom?.set(pageZoom.zoom > 1 ? 1 : 2.5));
  initEditMode();
  initDeleting();
  $("unzoom-page").addEventListener("click", () => pageZoom?.reset());
  // Swipe between pages (not while zoomed in, where a swipe pans the page).
  let sx = 0;
  let sy = 0;
  let multi = false;
  $("page-stage").addEventListener(
    "touchstart",
    (e) => {
      multi = e.touches.length > 1;
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
    },
    { passive: true },
  );
  $("page-stage").addEventListener("touchend", (e) => {
    if (multi || currentBook?.arrowsOnly || pageZoom?.zoom !== 1 || pageZoom.gesturing || pageEditor?.active) return;
    const dx = e.changedTouches[0].clientX - sx;
    const dy = e.changedTouches[0].clientY - sy;
    if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.5) showPage((currentBook?.position ?? 0) + (dx < 0 ? 1 : -1));
  });
  document.addEventListener("keydown", (e) => {
    // Arrows still turn pages right after ticking a checkbox under the page (they do nothing in a checkbox).
    if (currentBook?.kind !== "pages" || (e.target as HTMLElement).matches("input:not([type=checkbox]), select")) return;
    if (e.key === "ArrowRight") showPage(currentBook.position + 1);
    if (e.key === "ArrowLeft") showPage(currentBook.position - 1);
  });

  let scrollTimer = 0;
  window.addEventListener("scroll", () => {
    if (currentBook?.kind !== "text") return;
    clearTimeout(scrollTimer);
    scrollTimer = window.setTimeout(() => {
      if (!currentBook) return;
      const max = document.documentElement.scrollHeight - innerHeight;
      currentBook.position = max > 0 ? scrollY / max : 0;
      void saveProgress(currentBook).catch(() => {});
    }, 400);
  });

  $("back-btn").addEventListener("click", () => {
    history.pushState(null, "", "#");
    void showLibrary();
  });
  $("settings-btn").addEventListener("click", () => {
    const open = $("settings").hidden;
    $("settings").hidden = !open;
    $("settings-btn").setAttribute("aria-expanded", String(open));
    // Grown-up settings hide again each time the menu closes.
    if (!open) $("grownup-settings").hidden = true;
  });
  $("mark-computer").addEventListener("change", () => {
    settings.markComputer = $<HTMLInputElement>("mark-computer").checked;
    saveSettings();
    markComputerWords();
  });
  $("arrows-only").addEventListener("change", () => {
    const book = currentBook;
    if (!book) return;
    const was = Boolean(book.arrowsOnly);
    book.arrowsOnly = $<HTMLInputElement>("arrows-only").checked;
    applyArrowsOnly();
    saveBookOptions(book, { arrowsOnly: book.arrowsOnly }).catch((e) => {
      book.arrowsOnly = was;
      if (currentBook === book) applyArrowsOnly();
      alert(`Couldn't save that setting: ${(e as Error).message}`);
    });
  });
  $("narration-clips").addEventListener("change", () => {
    settings.narrationClips = $<HTMLSelectElement>("narration-clips").value as ReaderSettings["narrationClips"];
    saveSettings();
    markComputerWords();
    prefetchShown();
  });
  $("hold-voice").addEventListener("change", () => {
    settings.holdVoice = $<HTMLSelectElement>("hold-voice").value as ReaderSettings["holdVoice"];
    saveSettings();
  });
  holdToUse($<HTMLButtonElement>("grownup-settings-btn"), () => {
    $("grownup-settings").hidden = false;
    $("settings").hidden = false;
    $("settings-btn").setAttribute("aria-expanded", "true");
  }, { keepOpen: true });
  $("tap-voice").addEventListener("change", (e) => {
    const input = e.target as HTMLInputElement;
    settings.tapVoice = input.value as ReaderSettings["tapVoice"];
    saveSettings();
    updateTapVoice();
    markComputerWords();
    void loadContext().then(() => {
      prefetchShown();
      markComputerWords();
    });
  });
  $("voice").addEventListener("change", () => {
    settings.voiceURI = $<HTMLSelectElement>("voice").value;
    saveSettings();
  });
  $("rate").addEventListener("input", () => {
    settings.rate = parseFloat($<HTMLInputElement>("rate").value);
    applySettings();
    saveSettings();
  });
  for (const group of ["size", "font"] as const) {
    $(group).addEventListener("click", (e) => {
      const v = (e.target as HTMLElement).closest("button")?.dataset.v;
      if (!v) return;
      (settings as unknown as Record<string, string>)[group] = v;
      applySettings();
      saveSettings();
    });
  }
  $("spacing").addEventListener("change", () => {
    settings.spacing = $<HTMLInputElement>("spacing").checked;
    applySettings();
    saveSettings();
  });
  document.getElementById("reading-ruler")?.addEventListener("change", () => {
    settings.readingRuler = $<HTMLInputElement>("reading-ruler").checked;
    applySettings();
    saveSettings();
  });
  $("slow-repeat").addEventListener("change", () => {
    settings.slowRepeat = $<HTMLInputElement>("slow-repeat").checked;
    saveSettings();
  });
  $("next-check").addEventListener("click", () => {
    const pages = currentBook?.pages ?? [];
    const from = currentBook?.position ?? 0;
    for (let k = 1; k <= pages.length; k++) {
      const j = (from + k) % pages.length;
      if (needsCheck(pages[j].coverage)) return showPage(j);
    }
  });
  // Jump straight to a page: tap the page number, type it, Go.
  $("page-num").addEventListener("click", () => {
    const input = $<HTMLInputElement>("goto-num");
    input.value = "";
    input.focus();
  });
  $("goto-page").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $<HTMLInputElement>("goto-num");
    const n = Math.round(Number(input.value));
    if (!currentBook?.pages?.length || !Number.isFinite(n) || n < 1) return;
    input.value = "";
    input.blur();
    showPage(n - 1);
  });
  $("show-boxes").addEventListener("change", () => {
    settings.showBoxes = $<HTMLInputElement>("show-boxes").checked;
    applySettings();
    saveSettings();
  });
  $("test-voice").addEventListener("click", () => speak("Hello! Tap any word and I will read it to you.", settings));
}

// ---------- fixing words (grown-ups) ----------

function initEditMode(): void {
  pageEditor = initPageEditor({
    frame: $("page-frame"),
    book: () => (currentBook?.kind === "pages" ? currentBook : null),
    onExit: () => currentBook && showPage(currentBook.position),
    say: (text) => speak(text, settings),
    narrator: () => (narrator ? narratorFixes : null),
  });
  // Press and hold, so a child poking around the Aa menu doesn't land in edit mode.
  holdToUse($<HTMLButtonElement>("edit-words"), () => pageEditor?.enter());
  holdToUse($<HTMLButtonElement>("reread-page"), () => void rereadCurrentPage());
  $("reread-cancel").addEventListener("click", () => {
    if (activeReread) {
      activeReread.abort.abort();
      updateRereadBanner(`Stopping re-read of "${activeReread.title}" after the current batch…`);
      return;
    }
    rereadNotice = null;
    updateRereadBanner();
  });
  window.addEventListener("beforeunload", (e) => {
    if (!activeReread) return;
    e.preventDefault();
    e.returnValue = "";
  });
}

/** A grown-ups button in the Aa menu: works only after a press and hold, or a tap and the grown-ups' PIN once one is set; then closes the menu. */
function holdToUse(btn: HTMLButtonElement, fn: () => void, { keepOpen = false } = {}): void {
  let label = "";
  grownupPress(
    btn,
    () =>
      void grownupGate().then((ok) => {
        if (!ok) return;
        if (!keepOpen) {
          $("settings").hidden = true;
          $("settings-btn").setAttribute("aria-expanded", "false");
        }
        fn();
      }),
    (on) => {
      if (on) label = btn.textContent ?? "";
      btn.textContent = on ? "Keep holding…" : label;
    },
  );
}

// ---------- deleting a page or paragraphs (grown-ups) ----------

let trimming = false;

async function deleteCurrentPage(): Promise<void> {
  const book = currentBook;
  if (book?.kind !== "pages" || !book.pages?.length) return;
  const i = book.position;
  const n = book.pages.length;
  if (n === 1) {
    alert("This is the only page. To remove it, delete the whole book from My books.");
    return;
  }
  const where = book.where === "server" ? "for every device" : "on this device";
  if (!confirm(`Delete page ${i + 1} of ${n} ${where}? This can't be undone.`)) return;
  pageEditor?.exit();
  $("busy").hidden = false;
  $("busy-text").textContent = "Deleting the page…";
  try {
    await removePage(book, i);
  } catch (e) {
    if (e instanceof StaleBookError) {
      // Refused before anything changed.
      alert(e.message);
      return;
    }
    // The page is gone from the open book; keep trying to save it there.
    while (confirm(`The page could not be saved as deleted (${(e as Error).message}). Try again?`)) {
      try {
        await saveBook(book);
        break;
      } catch (again) {
        e = again;
      }
    }
  } finally {
    $("busy").hidden = true;
  }
  if (currentBook === book) {
    startSession(book);
    showPage(book.position);
  }
}

function startTrimming(): void {
  if (currentBook?.kind !== "text") return;
  stopSpeaking();
  clearHighlights();
  trimming = true;
  partObserver?.disconnect();
  document.body.classList.add("trimming");
  $("trim-bar").hidden = false;
  updateTrimBar();
}

function stopTrimming(): void {
  trimming = false;
  document.body.classList.remove("trimming");
  $("trim-bar").hidden = true;
  $("text-reader").querySelectorAll(".trim-sel").forEach((el) => el.classList.remove("trim-sel"));
  if (currentBook?.kind === "text") observeParts($("text-reader"));
}

function updateTrimBar(): void {
  const n = $("text-reader").querySelectorAll(".trim-sel").length;
  $("trim-text").textContent = n ? `${n} paragraph${n === 1 ? "" : "s"} picked.` : "Tap the paragraphs to delete.";
  $<HTMLButtonElement>("trim-delete").disabled = n === 0;
  $("trim-delete").textContent = n ? `Delete ${n}` : "Delete";
}

async function deleteParagraphs(): Promise<void> {
  const book = currentBook;
  if (book?.kind !== "text") return;
  const picked = new Set([...$("text-reader").querySelectorAll<HTMLElement>(".trim-sel")].map((el) => Number(el.dataset.para)));
  if (!picked.size) return;
  const where = book.where === "server" ? "for every device" : "on this device";
  if (!confirm(`Delete ${picked.size} paragraph${picked.size === 1 ? "" : "s"} ${where}? This can't be undone.`)) return;
  const paragraphs = (book.text ?? "").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const before = book.text;
  book.text = paragraphs.filter((_, k) => !picked.has(k)).join("\n\n");
  try {
    await saveBook(book);
  } catch (e) {
    book.text = before;
    alert(`Could not delete: ${(e as Error).message}`);
    return;
  }
  stopTrimming();
  startSession(book);
  renderText(book);
}

function initDeleting(): void {
  holdToUse($<HTMLButtonElement>("delete-page"), () => {
    if (currentBook?.kind === "pages") void deleteCurrentPage();
    else startTrimming();
  });
  initFigureZoom($("text-reader"), () => trimming);
  $("text-reader").addEventListener("click", (e) => {
    if (!trimming) return;
    const block = (e.target as HTMLElement).closest<HTMLElement>("[data-para]");
    if (!block) return;
    block.classList.toggle("trim-sel");
    updateTrimBar();
  });
  $("trim-cancel").addEventListener("click", stopTrimming);
  $("trim-delete").addEventListener("click", () => void deleteParagraphs());
}

// ---------- snap a page ----------

/**
 * Photograph a page (an e-ink Kindle screen, a paper book), OCR it on the
 * device, and add it to a snapped-pages book so every word can be tapped.
 */
async function snapPage(file: File): Promise<void> {
  $("busy").hidden = false;
  $("busy-text").textContent = "Reading the page…";
  try {
    const [{ preparePhoto, cropToText }, { ocrPages }] = await Promise.all([import("./lib/snap"), import("./lib/ocr")]);
    const image = await preparePhoto(file);
    const [r] = await ocrPages([image], {
      languages: ["eng"],
      workers: 1,
      photo: true,
      onWorkerReady: () => ($("busy-text").textContent = "Finding the words…"),
    });
    if (!r.bubbles.length) {
      alert("I couldn't find any words in that photo. Try again closer, straight on, and without glare.");
      return;
    }
    // Zoom in on the text so words are big enough to tap on a phone.
    const page = await cropToText(image, r.width, r.height, r.bubbles);
    let book = currentBook?.snapped ? currentBook : null;
    if (book) {
      book.pages = [...(book.pages ?? []), page];
      book.position = book.pages.length - 1;
    } else {
      const now = new Date();
      book = {
        id: newId(),
        title: `Snapped ${now.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${now.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`,
        kind: "pages",
        created: Date.now(),
        opened: Date.now(),
        position: 0,
        snapped: true,
        pages: [page],
      };
    }
    await saveBook(book);
    if (currentBook?.id === book.id) showPage(book.position);
    else await openBook(book.id);
  } catch (e) {
    alert(`Something went wrong reading the photo: ${(e as Error).message}`);
  } finally {
    $("busy").hidden = true;
  }
}

// ---------- start ----------

function route(): void {
  const m = location.hash.match(/book=([\w-]+)/);
  if (m) {
    const justMade = /[&#]new=1/.test(location.hash);
    if (justMade) history.replaceState(null, "", `#book=${m[1]}`);
    void openBook(m[1]).then(() => offerNarrator(justMade));
  } else void showLibrary();
}

/** Right after a book is saved to the book server: a shortcut to adding its audiobook (grown-ups can dismiss it). */
function offerNarrator(show: boolean): void {
  const book = currentBook;
  $("narrator-offer").hidden = !show || book?.where !== "server";
}

/** What a bug report says the reader had open (see lib/bugreport.ts). */
function bugContext(): Record<string, unknown> {
  const book = currentBook;
  const tapped = lastWord?.el.isConnected ? lastWord : null;
  const part = tapped?.el.closest<HTMLElement>("[data-part]");
  return {
    view: book ? "book" : "library",
    book: book && { id: book.id, title: book.title, kind: book.kind, pages: book.pages?.length, comic: book.comic, snapped: book.snapped },
    pageNumber: book?.kind === "pages" ? book.position + 1 : undefined,
    lastTap: tapped && {
      word: tapped.text ?? wordText(tapped.el),
      secondsAgo: Math.round((Date.now() - tapped.at) / 1000),
      k: tapped.el.dataset.k,
      bubble: tapped.el.dataset.bubble,
      part: part?.dataset.part,
      where: wordWhere(tapped.el),
      computerVoiceBecause: computerReason(tapped.el) || undefined,
      textAround: part?.textContent?.replace(/\s+/g, " ").slice(0, 400),
    },
    narrator: narrator ? { hasContext: narrator.hasContext, context: Boolean(contextIndex) } : null,
    tapVoice: tapVoice(),
    hints: hints?.describe(),
    settings,
    session: session?.id,
    editingWords: pageEditor?.active ?? false,
    trimming,
  };
}

/**
 * The one-click "Wrong word said" report: names the last few words tapped on the page the
 * reader is on (or the text part of the last tap), and marks them on the page picture.
 */
function wrongWordReport(): { note: string; context: Record<string, unknown>; mark: string[] } {
  const book = currentBook;
  if (!book) return { note: wrongWordNote([]), context: {}, mark: [] };
  const events = recentEvents();
  const lastTap = [...events].reverse().find((e) => (e.type === "tap" || e.type === "slowtap") && e.book === book.id);
  // Page books: the page on screen. Text books scroll, so the part of the last tap.
  const loc = book.kind === "pages" ? book.position : (lastTap?.loc ?? 0);
  const taps = recentTaps(events, book.id, loc);
  const place = book.kind === "pages" ? `page ${loc + 1}` : `part ${loc + 1}`;
  const now = Date.now();
  return {
    note: wrongWordNote(taps, place),
    context: { recentTaps: taps.map((e) => ({ word: e.word, k: e.k, voice: e.voice ?? "computer", secondsAgo: Math.round((now - e.t) / 1000) })) },
    mark: book.kind === "pages" ? taps.flatMap((e) => (e.k === undefined ? [] : [String(e.k)])) : [],
  };
}

let grownupPin: { refresh: () => void } | null = null;

/** Open or close the Grown-ups panel on My books. */
function showGrownups(open: boolean): void {
  // The PIN may have been set or changed on another device since.
  if (open) grownupPin?.refresh();
  $("grownups").hidden = !open;
  // Grown-up tools on each book (narrator audio) show while the panel is open.
  document.body.classList.toggle("grownups-open", open);
}

function initReadingLog(): void {
  startAutoFlush();
  applyDemo();
  initBugReport(bugContext, { label: "🔈 Wrong word said", build: wrongWordReport });
  showQuickReport(!$("book-view").hidden);
  window.addEventListener("resize", applyDemo);
  $("demo-toggle").addEventListener("change", () => {
    setDemo($<HTMLInputElement>("demo-toggle").checked);
    applyDemo();
    // Start a fresh session so one session is never half demo, half real.
    if (currentBook) {
      startSession(currentBook);
      if (currentBook.kind === "pages") viewPage(currentBook.position);
    }
  });
  $("demo-off").addEventListener("click", () => {
    $<HTMLInputElement>("demo-toggle").checked = false;
    $<HTMLInputElement>("demo-toggle").dispatchEvent(new Event("change"));
  });
  // Grown-ups panel: press and hold, or a tap and the grown-ups' PIN once one is set, so a child tapping around doesn't open it.
  const btn = $<HTMLButtonElement>("grownups-btn");
  grownupPin = initGrownupPin($("grownups"));
  grownupPress(
    btn,
    () => {
      if (!$("grownups").hidden) {
        // Closing the panel by hand locks the grown-up tools again.
        lockGrownups();
        return showGrownups(false);
      }
      void grownupGate().then((ok) => ok && showGrownups(true));
    },
    (on) => btn.classList.toggle("holding", on),
  );
  // Putting the tablet down ends the session; picking it up again starts a new one.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") endSession();
    else if (currentBook && !session) {
      startSession(currentBook);
      const book = currentBook;
      if (book.kind === "pages") viewTimer = window.setTimeout(() => viewPage(book.position), VIEW_DWELL_MS);
      else observeParts($("text-reader"));
    }
  });
}

// ---------- custom pronunciations & quick name actions (grown-up settings) ----------

let pronProfile: PronunciationProfile = readLocalPronunciations();
let pronOnServer = true;
let lastTappedWord = "";

function updateLastWordActions(rawWord: string): void {
  const norm = cleanWordKey(rawWord);
  lastTappedWord = norm;
  const box = document.getElementById("last-word-actions");
  const lbl = document.getElementById("last-word-label");
  const nameBtn = document.getElementById("last-word-name") as HTMLButtonElement | null;
  if (!box || !lbl || !nameBtn) return;
  if (!norm) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const shown = rawWord.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "") || norm;
  lbl.textContent = `Last tapped: “${shown}”`;
  const alreadyName = bookNames.has(norm);
  nameBtn.textContent = alreadyName ? "✓ Marked as name" : "+ Mark as name";
  nameBtn.disabled = alreadyName;
}

async function markLastWordAsName(): Promise<void> {
  const norm = lastTappedWord;
  if (!norm) return;
  const btn = document.getElementById("last-word-name") as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  bookNames.add(norm);
  try {
    const r = await fetch("/api/names", { cache: "no-store" });
    const cur = r.ok ? ((await r.json()) as { names?: string[]; notNames?: string[] }) : { names: [], notNames: [] };
    const names = new Set(cur.names ?? []);
    const notNames = new Set(cur.notNames ?? []);
    names.add(norm);
    notNames.delete(norm);
    await fetch("/api/names", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ names: [...names], notNames: [...notNames] }),
    });
  } catch {
    /* offline or local-only book */
  }
  if (btn) btn.textContent = "✓ Marked as name";
}

function renderPronunciations(): void {
  const entries = Object.entries(pronProfile.entries).sort((a, b) => a[0].localeCompare(b[0]));
  const countEl = document.getElementById("pron-count");
  if (countEl) countEl.textContent = String(entries.length);
  const list = document.getElementById("pron-list");
  if (list) {
    list.replaceChildren();
    for (const [word, say] of entries) {
      const li = document.createElement("li");
      li.className = "pron-item";
      const txt = document.createElement("span");
      txt.className = "pron-item-text";
      const b = document.createElement("b");
      b.textContent = word;
      txt.append(b, document.createTextNode(` → ${say}`));
      const actions = document.createElement("span");
      actions.className = "pron-item-actions";
      const testBtn = document.createElement("button");
      testBtn.type = "button";
      testBtn.className = "btn";
      testBtn.textContent = "▶";
      testBtn.setAttribute("aria-label", `Test pronunciation for ${word}`);
      testBtn.addEventListener("click", () => speak(word, settings));
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "btn";
      rmBtn.textContent = "✕";
      rmBtn.setAttribute("aria-label", `Remove pronunciation for ${word}`);
      rmBtn.addEventListener("click", () => {
        const next = { ...pronProfile.entries };
        delete next[word];
        void updatePronunciations(next);
      });
      actions.append(testBtn, rmBtn);
      li.append(txt, actions);
      list.append(li);
    }
  }
  const note = document.getElementById("pron-note");
  if (note) {
    note.hidden = pronOnServer;
    if (!pronOnServer) note.textContent = `Saved on this device only (${BOOK_SERVER} needs a restart or connection to sync pronunciations).`;
  }
}

async function updatePronunciations(entries: Record<string, string>): Promise<void> {
  const res = await savePronunciations(entries);
  pronProfile = res.profile;
  pronOnServer = res.onServer;
  renderPronunciations();
}

function initPronunciations(): void {
  renderPronunciations();
  void syncPronunciations().then((res) => {
    pronProfile = res.profile;
    pronOnServer = res.onServer;
    renderPronunciations();
  });
  const wordIn = document.getElementById("pron-word") as HTMLInputElement | null;
  const sayIn = document.getElementById("pron-say") as HTMLInputElement | null;
  document.getElementById("last-word-name")?.addEventListener("click", () => void markLastWordAsName());
  document.getElementById("last-word-pron")?.addEventListener("click", () => {
    if (!lastTappedWord) return;
    const det = document.getElementById("pron-details") as HTMLDetailsElement | null;
    if (det) det.open = true;
    if (wordIn) wordIn.value = lastTappedWord;
    if (sayIn) {
      sayIn.value = pronProfile.entries[lastTappedWord] ?? "";
      sayIn.focus();
    }
  });
  document.getElementById("pron-test")?.addEventListener("click", () => {
    const say = cleanSayAs(sayIn?.value ?? "") || cleanWordKey(wordIn?.value ?? "");
    if (say) speak(say, settings);
  });
  document.getElementById("pron-add")?.addEventListener("click", () => {
    const word = cleanWordKey(wordIn?.value ?? "");
    const say = cleanSayAs(sayIn?.value ?? "");
    if (!word || !say) return;
    const next = { ...pronProfile.entries, [word]: say };
    if (wordIn) wordIn.value = "";
    if (sayIn) sayIn.value = "";
    void updatePronunciations(next);
  });
}

function init(): void {
  ruler = initReadingRuler();
  applySettings();
  void registerOfflineApp().then(() => {
    if (!$("library-view").hidden) void showLibrary();
  });
  window.addEventListener("online", () => {
    void flushOfflineProgress();
    if (!$("library-view").hidden) void showLibrary();
  });
  window.addEventListener("offline", () => {
    if (!$("library-view").hidden) void showLibrary();
  });
  initPronunciations();
  initNarratorDialog();
  $("narrator-offer-no").addEventListener("click", () => ($("narrator-offer").hidden = true));
  $("narrator-offer-add").addEventListener("click", () => {
    const b = currentBook;
    $("narrator-offer").hidden = true;
    if (!b) return;
    const { id, title, kind, created, opened, comic, snapped } = b;
    openNarratorDialog({ id, title, kind, created, opened, comic, snapped, size: 0, where: "server", narrator: Boolean(narrator) }, () => {});
  });
  initReadingLog();
  hints = initHints({
    book: () => currentBook,
    isName: (norm) => bookNames.has(norm),
    sayWord,
    logTap,
    stopSpeaking,
    clearHighlights,
    saveBookHints: (book, on) => saveBookOptions(book, { hints: on }),
  });
  $("no-speech").hidden = speechSupported();
  // The computer voice can occasionally go quiet in a long-open browser tab: show a reload banner instead of silent taps.
  onVoiceTrouble(() => ($("voice-trouble").hidden = false));
  $("voice-trouble-reload").addEventListener("click", () => location.reload());
  $("voice-trouble-close").addEventListener("click", () => ($("voice-trouble").hidden = true));
  void fillVoices();
  if (speechSupported()) speechSynthesis.addEventListener?.("voiceschanged", () => void fillVoices());
  initReading();
  $("import-input").addEventListener("change", async () => {
    const f = $<HTMLInputElement>("import-input").files?.[0];
    $<HTMLInputElement>("import-input").value = "";
    if (!f) return;
    try {
      const book = await importBook(f);
      void openBook(book.id);
    } catch (e) {
      alert((e as Error).message);
    }
  });
  $("snap-input").addEventListener("change", () => {
    const f = $<HTMLInputElement>("snap-input").files?.[0];
    $<HTMLInputElement>("snap-input").value = "";
    if (f) void snapPage(f);
  });
  $("sample-book-btn")?.addEventListener("click", async () => {
    const btn = $<HTMLButtonElement>("sample-book-btn");
    btn.disabled = true;
    try {
      const book = makeSampleBook(newId());
      await saveBook(book);
      void openBook(book.id);
    } catch (e) {
      alert(`Could not open the sample story. ${(e as Error).message}`);
    } finally {
      btn.disabled = false;
    }
  });
  window.addEventListener("popstate", route);
  route();
}

init();
