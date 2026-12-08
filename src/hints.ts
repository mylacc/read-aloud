/**
 * Sound-it-out hints in the reader: turns a tap into the next rung of the
 * Orton-Gillingham ladder (lib/hintladder.ts), lights up the word's grapheme
 * chunks or syllables as their recorded sounds play (lib/phonograms.ts), and
 * holds the grown-ups' settings for it.
 *
 * Off unless a grown-up switches it on for the book. Whenever a hint can't be
 * given (the dictionary or the sounds haven't loaded, a clip is missing) the
 * word is said as it always was: a tap is never ignored.
 */

import type { WordBox } from "./lib/bubbles";
import { explainPlan, GLOW_FIRST_MS, glowsFirst, HintLadder, planWord, type HintKind, type HintProfile, type WordPlan } from "./lib/hintladder";
import { readLocalProfile, saveProfile, syncProfile, tickPatterns, type StoredProfile } from "./lib/hintprofile";
import type { Book } from "./lib/library";
import { BOOK_SERVER } from "./lib/machines";
import { onAdjacentLine } from "./lib/misclicks";
import { cardWords, loadPronDict, MARK_TERMS, markWord, PATTERNS, type MarkTerms, type PronDict, type SoundedWord } from "./lib/phonics";
import { PhonogramPlayer, type SoundGroup } from "./lib/phonograms";
import { normalizeWord, type TapExtra } from "./lib/readinglog";

/** Quiet between two chunk sounds on the first tap, ms. */
const SOUND_GAP_MS = 260;
/** Quiet between two syllables, ms. */
const SYLLABLE_GAP_MS = 450;
/** Sounds run together overlap by this much, ms. */
const BLEND_OVERLAP_MS = 40;
/** The card of Cs and Vs stays this long after its sounds end, to be looked at. */
const CARD_LINGER_MS = 6000;

export interface HintHost {
  book(): Book | null;
  /** The book's own guess that a word is a name. */
  isName(norm: string): boolean;
  /** Say the whole word as a tap always did (narrator or computer voice), and log the tap. */
  sayWord(el: HTMLElement, text: string, tap: { again: boolean; slow: boolean; extra: TapExtra }): void;
  /** Log a tap that didn't say the word: it played sounds, or glowed and was cancelled. */
  logTap(el: HTMLElement, text: string, again: boolean, voice: "sounds" | "none", extra: TapExtra): void;
  /** Cut off whatever is being said. */
  stopSpeaking(): void;
  clearHighlights(): void;
  saveBookHints(book: Book, on: boolean): Promise<void>;
}

export interface Hints {
  /** Handle a tap on a word. False when hints are off or not ready: the caller says the word. */
  tap(el: HTMLElement, text: string): boolean;
  /** A book was opened (or its options changed): show its switch, load what hints need. */
  bookChanged(): void;
  /** The words on screen were redrawn. */
  reset(): void;
  /** Stop a hint that is playing. */
  stop(): void;
  /** For bug reports. */
  describe(): Record<string, unknown>;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- lighting up part of a word ----------

interface Marker {
  /** Light these letter ranges of the word (none: all off). */
  mark(ranges: [number, number][]): void;
  clear(): void;
}

/** How wide a letter is next to its neighbours, roughly, for words that are pictures (comic pages). */
function letterWidth(ch: string): number {
  if (/[iljI1.,'’!:;|]/.test(ch)) return 0.5;
  if (/[ftr]/.test(ch)) return 0.7;
  if (/[mwMW]/.test(ch)) return 1.45;
  if (/\p{Lu}/u.test(ch)) return 1.15;
  return 1;
}

/**
 * Split a word on screen into pieces at `cuts` (letter positions in its core, the
 * word without edge punctuation) so pieces can be lit separately. `syllableStarts`
 * get a divider. Returns null when the letters on screen don't match the word.
 */
function markerFor(el: HTMLElement, coreLength: number, cuts: number[], syllableStarts: number[]): Marker | null {
  const isBox = el.classList.contains("wb");
  const raw = isBox ? (el.dataset.text ?? "") : (el.textContent ?? "");
  const lead = /^[^\p{L}\p{N}]*/u.exec(raw)![0].length;
  const trail = /[^\p{L}\p{N}]*$/u.exec(raw.slice(lead))![0].length;
  if (raw.length - lead - trail !== coreLength) return null;
  const edges = [...new Set([0, coreLength, ...cuts.filter((c) => c > 0 && c < coreLength)])].sort((a, b) => a - b);
  const pieces: { from: number; to: number; node: HTMLElement }[] = [];
  const nodes: Node[] = [];
  if (isBox) {
    // The box is the word plus 6% padding each side (see showPage); letters share its width by rough letter widths.
    const widths = [...raw].map(letterWidth);
    const total = widths.reduce((a, b) => a + b, 0) || 1;
    const x = (i: number) => (0.06 + widths.slice(0, lead + i).reduce((a, b) => a + b, 0) / total) / 1.12;
    for (let i = 0; i + 1 < edges.length; i++) {
      const node = document.createElement("i");
      node.className = "g";
      node.style.left = `${x(edges[i]) * 100}%`;
      node.style.width = `${(x(edges[i + 1]) - x(edges[i])) * 100}%`;
      pieces.push({ from: edges[i], to: edges[i + 1], node });
      nodes.push(node);
    }
    el.append(...nodes);
  } else {
    if (lead) nodes.push(document.createTextNode(raw.slice(0, lead)));
    for (let i = 0; i + 1 < edges.length; i++) {
      const node = document.createElement("span");
      node.className = "g";
      node.textContent = raw.slice(lead + edges[i], lead + edges[i + 1]);
      pieces.push({ from: edges[i], to: edges[i + 1], node });
      nodes.push(node);
    }
    if (trail) nodes.push(document.createTextNode(raw.slice(raw.length - trail)));
    el.replaceChildren(...nodes);
  }
  for (const p of pieces) p.node.classList.toggle("g-syl", syllableStarts.includes(p.from));
  el.classList.add("hinting");
  return {
    mark(ranges) {
      for (const p of pieces) p.node.classList.toggle("g-on", ranges.some(([a, b]) => p.from >= a && p.to <= b));
    },
    clear() {
      el.classList.remove("hinting");
      if (isBox) for (const p of pieces) p.node.remove();
      else if (pieces.some((p) => p.node.parentNode === el)) el.textContent = raw;
    },
  };
}

// ---------- the card of Cs and Vs ----------

/**
 * A card beside the tapped word showing what a teacher writes under it: the letters with
 * C and V below them, the word split into syllables with each one's type, a short or long
 * mark over a single vowel, a silent e struck out, and the split pattern (VC/CV) on top.
 * `terms` picks whose words it uses; Wilson's has no Cs and Vs but underlines letter teams
 * and boxes glued sounds. `shown` is the word as it looks on the page (capitals kept).
 */
function marksCard(el: HTMLElement, shown: string, s: SoundedWord, terms: MarkTerms): Marker & { remove(): void } {
  const marks = markWord(s);
  const words = cardWords(s, marks, terms);
  const letters = shown.length === s.word.length ? shown : s.word;
  const card = document.createElement("div");
  card.className = "cv-card";
  card.setAttribute("role", "status");
  const head = document.createElement("div");
  head.className = "cv-head";
  head.textContent = words.head;
  card.classList.toggle("no-cv", !words.cv);
  const row = document.createElement("div");
  row.className = "cv-word";
  const cells: { from: number; to: number; node: HTMLElement }[] = [];
  s.syllables.forEach((sy, i) => {
    if (i) row.append(Object.assign(document.createElement("span"), { className: "cv-split", textContent: "/" }));
    const syl = document.createElement("div");
    syl.className = "cv-syl";
    const cellsRow = document.createElement("div");
    cellsRow.className = "cv-cells";
    for (let at = sy.from; at < sy.to; ) {
      const label = marks.labels.find((l) => l.from <= at && at < l.to);
      const to = Math.min(sy.to, label ? label.to : at + 1);
      const cell = document.createElement("span");
      cell.className = "cv-cell";
      const top = document.createElement("span");
      top.className = "cv-l";
      const mark = marks.vowels.find((v) => v.at === at);
      if (mark) top.classList.add(mark.mark);
      if (label?.label === "e") top.classList.add("silent");
      top.textContent = letters.slice(at, to);
      const under = document.createElement("span");
      under.className = "cv-u";
      // C or V goes under the letters. A silent e is struck out instead, and an ending taught whole
      // (-tion, -ed, the le of ta-ble) is named by its syllable's type.
      under.textContent = words.cv && label && label.from === at && (label.label === "C" || label.label === "V") ? label.label : "";
      if (words.marked) {
        const box = marks.glued.find(([a, b]) => a <= at && to <= b);
        // Inside a glued sound the box says it all: ng there isn't underlined as well.
        if (!box && marks.teams.some(([a, b]) => a <= at && to <= b)) top.classList.add("team");
        if (box) cell.classList.add("glued", ...(box[0] === at ? ["glued-first"] : []), ...(box[1] === to ? ["glued-last"] : []));
      }
      cell.append(top, under);
      cellsRow.append(cell);
      cells.push({ from: at, to, node: cell });
      at = to;
    }
    const type = document.createElement("div");
    type.className = "cv-type";
    type.textContent = words.types[i];
    syl.append(cellsRow, type);
    row.append(syl);
  });
  if (head.textContent) card.append(head);
  card.append(row);
  document.body.append(card);
  // Above the word when there is room, otherwise below it; never off the side of the screen.
  const r = el.getBoundingClientRect();
  const w = card.offsetWidth;
  const h = card.offsetHeight;
  const left = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2));
  const bar = document.querySelector(".reading-bar")?.getBoundingClientRect().bottom ?? 0;
  const top = r.top - h - 12 >= bar + 4 ? r.top - h - 12 : Math.min(innerHeight - h - 8, r.bottom + 12);
  card.style.left = `${left}px`;
  card.style.top = `${Math.max(8, top)}px`;
  return {
    mark(ranges) {
      for (const c of cells) c.node.classList.toggle("on", ranges.some(([a, b]) => c.from >= a && c.to <= b));
    },
    clear() {
      for (const c of cells) c.node.classList.remove("on");
    },
    remove() {
      card.remove();
    },
  };
}

// ---------- where words sit ----------

function boxOf(el: HTMLElement): WordBox {
  const r = el.getBoundingClientRect();
  return { text: "", x0: r.left, y0: r.top, x1: r.right, y1: r.bottom, confidence: 100 } as WordBox;
}

/** Is `b` the word just above, below, before or after `a`? */
function nextTo(a: HTMLElement, b: HTMLElement | undefined): boolean {
  if (!b || !b.isConnected || a === b) return false;
  const [p, q] = [boxOf(a), boxOf(b)];
  if (onAdjacentLine(p, q)) return true;
  const h = (p.y1 - p.y0 + q.y1 - q.y0) / 2;
  const sameLine = Math.abs((p.y0 + p.y1) / 2 - (q.y0 + q.y1) / 2) < 0.6 * h;
  const gap = Math.max(p.x0, q.x0) - Math.min(p.x1, q.x1);
  return sameLine && gap < 1.5 * h;
}

// ---------- the hints ----------

export function initHints(host: HintHost): Hints {
  const ladder = new HintLadder();
  let profile: StoredProfile = readLocalProfile();
  let onServer = true;
  let dict: PronDict | null = null;
  let player: PhonogramPlayer | null = null;
  let loadStarted = false;
  /** Names a grown-up marked on the reading report, and words they marked as not names. */
  let handNames = new Set<string>();
  let notNames = new Set<string>();
  /** Keys for the words on screen, so the ladder can tell them apart. */
  let keys = new WeakMap<HTMLElement, string>();
  let byKey = new Map<string, HTMLElement>();
  let nextKey = 0;
  let marker: Marker | null = null;
  /** The card of Cs and Vs on screen, and the timer that takes it away. */
  let card: (Marker & { remove(): void }) | null = null;
  let cardTimer = 0;
  /** A short word glowing before it is said (see glowsFirst). */
  let glowing: { el: HTMLElement; text: string; timer: number; again: boolean; extra: TapExtra } | null = null;
  let last: { word: string; isName: boolean; plan: WordPlan; kind: HintKind } | null = null;

  const on = () => Boolean(host.book()?.hints);

  function keyOf(el: HTMLElement): string {
    let k = keys.get(el);
    if (!k) {
      k = String(++nextKey);
      keys.set(el, k);
      byKey.set(k, el);
    }
    return k;
  }

  function load(): void {
    if (loadStarted) return;
    loadStarted = true;
    void loadPronDict().then((d) => {
      dict = d;
      if (!d) loadStarted = false; // try again on the next tap
      updateNote();
    });
    void PhonogramPlayer.load().then((p) => {
      player = p;
      updateNote();
    });
    void fetch("/api/names", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((lists: { names?: string[]; notNames?: string[] } | null) => {
        handNames = new Set(lists?.names ?? []);
        notNames = new Set(lists?.notNames ?? []);
      })
      .catch(() => {});
  }

  function isName(norm: string): boolean {
    return handNames.has(norm) || (host.isName(norm) && !notNames.has(norm));
  }

  function removeCard(): void {
    clearTimeout(cardTimer);
    card?.remove();
    card = null;
  }

  function stopSounds(): void {
    player?.stop();
    marker?.clear();
    marker = null;
    removeCard();
  }

  function cancelGlow(log: boolean): void {
    const g = glowing;
    if (!g) return;
    glowing = null;
    clearTimeout(g.timer);
    g.el.classList.remove("on");
    // Tapped, lit, and then taken back by the next tap: still a tap in the log, said by no voice.
    if (log) host.logTap(g.el, g.text, g.again, "none", g.extra);
  }

  /** The groups of sounds for a rung, each lighting its letters as it starts. */
  function groupsFor(kind: HintKind, s: SoundedWord, m: Marker | null): { groups: SoundGroup[]; gapMs: number; innerGapMs: number } {
    if (kind === "syllables") {
      return {
        groups: s.syllables.map((sy) => ({ clips: sy.chunks.flatMap((i) => s.chunks[i].clips), onStart: () => m?.mark([[sy.from, sy.to]]) })),
        gapMs: SYLLABLE_GAP_MS,
        innerGapMs: -BLEND_OVERLAP_MS,
      };
    }
    const groups = s.chunks.filter((c) => c.clips.length).map((c) => ({ clips: c.clips, onStart: () => m?.mark(c.spans) }));
    return kind === "blend" ? { groups, gapMs: -BLEND_OVERLAP_MS, innerGapMs: -BLEND_OVERLAP_MS } : { groups, gapMs: SOUND_GAP_MS, innerGapMs: 0 };
  }

  function tap(el: HTMLElement, text: string): boolean {
    if (!on()) return false;
    load();
    if (!dict) return false;
    const norm = normalizeWord(text);
    const named = isName(norm);
    const plan = planWord(norm, dict, profile, named);
    const now = Date.now();
    if (glowing) {
      // A second tap on a word that is about to speak changes nothing.
      if (glowing.el === el) return true;
      // A tap on another word takes it back before it speaks (the point of the glow: the
      // first tap most likely missed). It stays in the log, said by no voice.
      cancelGlow(true);
    }
    const t = ladder.tap(keyOf(el), plan, now, (other) => nextTo(el, byKey.get(other)));
    const extra: TapExtra = { step: t.step, of: plan.steps.length, hint: t.kind };
    if (plan.why) extra.why = plan.why;
    if (plan.patterns.length) extra.pats = plan.patterns.join(",");
    if (plan.missing.length) extra.miss = plan.missing.join(",");
    last = { word: norm, isName: named, plan, kind: t.kind };
    updateLast();
    const sayIt = (why?: string) => host.sayWord(el, text, { again: t.again, slow: t.repeat, extra: why ? { ...extra, hint: "word", why } : extra });

    if (t.kind === "word") {
      if (t.step === 1 && plan.steps.length === 1 && glowsFirst(norm, t.kind, profile)) {
        host.stopSpeaking();
        host.clearHighlights();
        el.classList.add("on");
        const timer = window.setTimeout(() => {
          glowing = null;
          sayIt();
        }, GLOW_FIRST_MS);
        glowing = { el, text, timer, again: t.again, extra };
      } else sayIt();
      return true;
    }

    // A hint: the word's sounds, never the word.
    const s = plan.sounded!;
    host.stopSpeaking();
    host.clearHighlights();
    if (!player) return sayIt("nosound"), true;
    player.unlock();
    const cuts = [...s.chunks.flatMap((c) => c.spans.flat()), ...s.syllables.flatMap((sy) => [sy.from, sy.to])];
    const inPlace = markerFor(el, s.word.length, cuts, t.kind === "syllables" ? s.syllables.slice(1).map((sy) => sy.from) : []);
    if (!inPlace) el.classList.add("on");
    // The stronger hint can also show the word marked up the way it is taught: Cs and Vs, the split, syllable types.
    const shownCard = t.kind !== "sounds" && profile.marks ? marksCard(el, text, s, profile.terms) : null;
    card = shownCard;
    const m: Marker | null =
      inPlace || shownCard
        ? {
            mark: (ranges) => (inPlace?.mark(ranges), shownCard?.mark(ranges)),
            clear: () => (inPlace?.clear(), shownCard?.clear()),
          }
        : null;
    const { groups, gapMs, innerGapMs } = groupsFor(t.kind, s, m);
    const started = player.play(groups, {
      gapMs,
      innerGapMs,
      onEnd: (finished) => {
        if (marker === m) marker = null;
        m?.clear();
        if (!inPlace) el.classList.remove("on");
        if (finished) ladder.settle(Date.now());
        // The card stays a little while after the sounds, to be read; a stopped hint takes it away at once.
        if (card === shownCard && shownCard) {
          if (finished) cardTimer = window.setTimeout(removeCard, CARD_LINGER_MS);
          else removeCard();
        }
      },
    });
    if (!started) {
      m?.clear();
      removeCard();
      return sayIt("nosound"), true;
    }
    marker = m;
    host.logTap(el, text, t.again, "sounds", extra);
    return true;
  }

  // ---------- grown-up settings ----------

  /**
   * Tell a grown-up what the last tap did and why: a word said straight away looks the same
   * whether it is a name, a red word or a lesson short ("animal's": schwa and 's not ticked).
   */
  function updateLast(): void {
    const box = $("hint-last");
    if (!box) return;
    if (!last || !dict || !on()) {
      box.hidden = true;
      return;
    }
    // Planned again with today's ticks, so the line follows the checklist.
    const note = explainPlan(last.word, planWord(last.word, dict, profile, last.isName));
    $("hint-last-text").textContent = `Last word tapped: ${note.text}`;
    const tick = $<HTMLButtonElement>("hint-last-tick");
    tick.hidden = !note.missing.length;
    tick.textContent = note.missing.length === 1 ? "Tick it" : `Tick those ${note.missing.length}`;
    tick.dataset.patterns = note.missing.join(",");
    box.hidden = false;
  }

  function updateNote(): void {
    updateLast();
    const note = $("hint-note");
    if (!note) return;
    const lines: string[] = [];
    if (on()) {
      if (!profile.known.length) lines.push("No patterns are ticked yet, so every word is still said straight away. Tick what has been taught.");
      const standins = player?.standins ?? [];
      const all = player ? Object.keys(player.index.clips).length : 0;
      if (player && standins.length === all) lines.push("The sounds are computer-made stand-ins until someone records the real ones.");
      else if (standins.length) lines.push(`${standins.length} of the ${all} sounds are still computer-made stand-ins (${standins.join(", ")}).`);
      if (player?.index.credit) lines.push(`${player.index.credit}.`);
      if (!onServer) lines.push(`These settings are kept on this device only: ${BOOK_SERVER} needs a restart before it can keep them for every device.`);
    }
    note.textContent = lines.join(" ");
    note.hidden = !lines.length;
    // ▶ buttons show whose voice a sound is: a person's recording, or a computer-made stand-in.
    const standin = new Set(player?.standins ?? []);
    for (const hear of $("hint-patterns").querySelectorAll<HTMLButtonElement>("button[data-clip]")) {
      const made = !player || standin.has(hear.dataset.clip!);
      hear.classList.toggle("standin", made);
      hear.classList.toggle("person", !made);
      hear.title = !player ? "Hear this sound" : made ? "Hear this sound (computer-made stand-in)" : "Hear this sound (a person's recording)";
    }
    $("hint-voices").hidden = !player || standin.size === 0 || standin.size === Object.keys(player.index.clips).length;
    $("hint-known-count").textContent = `${profile.known.length} of ${PATTERNS.length}`;
  }

  function showSettings(): void {
    const book = host.book();
    $<HTMLInputElement>("hints-on").checked = Boolean(book?.hints);
    $("hint-options").hidden = !book?.hints;
    $<HTMLSelectElement>("hint-steps").value = String(profile.maxSteps);
    $<HTMLInputElement>("hint-glow").checked = profile.glowFirst;
    $<HTMLInputElement>("hint-marks").checked = profile.marks;
    $<HTMLSelectElement>("hint-terms").value = profile.terms;
    $("hint-terms-row").hidden = !profile.marks;
    const known = new Set(profile.known);
    for (const box of $("hint-patterns").querySelectorAll<HTMLInputElement>("input[data-pattern]")) box.checked = known.has(box.dataset.pattern!);
    for (const all of $("hint-patterns").querySelectorAll<HTMLInputElement>("input[data-group]")) {
      const ids = PATTERNS.filter((p) => p.group === all.dataset.group).map((p) => p.id);
      const ticked = ids.filter((id) => known.has(id)).length;
      all.checked = ticked === ids.length;
      all.indeterminate = ticked > 0 && ticked < ids.length;
    }
    updateNote();
  }

  function change(next: Partial<HintProfile>): void {
    profile = { ...profile, ...next, updated: Date.now() };
    ladder.reset();
    showSettings();
    void saveProfile(profile).then((r) => {
      onServer = r.onServer;
      updateNote();
    });
  }

  function buildChecklist(): void {
    const host_ = $("hint-patterns");
    const groups = [...new Set(PATTERNS.map((p) => p.group))];
    for (const group of groups) {
      const set = document.createElement("fieldset");
      set.className = "hint-group";
      const legend = document.createElement("legend");
      const all = document.createElement("input");
      all.type = "checkbox";
      all.dataset.group = group;
      const label = document.createElement("label");
      label.className = "check";
      label.append(all, document.createTextNode(group));
      legend.append(label);
      set.append(legend);
      for (const p of PATTERNS.filter((x) => x.group === group)) {
        const row = document.createElement("div");
        row.className = "hint-row";
        const l = document.createElement("label");
        l.className = "check";
        const box = document.createElement("input");
        box.type = "checkbox";
        box.dataset.pattern = p.id;
        l.append(box, document.createTextNode(p.label));
        row.append(l);
        if (p.clip) {
          const hear = document.createElement("button");
          hear.type = "button";
          hear.className = "btn hint-hear";
          hear.textContent = "▶";
          hear.dataset.clip = p.clip;
          hear.title = "Hear this sound";
          hear.setAttribute("aria-label", `Hear the sound for ${p.label}`);
          hear.addEventListener("click", () => {
            load();
            host.stopSpeaking();
            player?.unlock();
            player?.play([{ clips: [p.clip!] }], { gapMs: 0 });
          });
          row.append(hear);
        }
        set.append(row);
      }
      host_.append(set);
    }
    host_.addEventListener("change", (e) => {
      const box = e.target as HTMLInputElement;
      const { pattern, group } = box.dataset;
      if (!pattern && !group) return;
      change({ known: tickPatterns(profile.known, { pattern, group }, box.checked) });
    });
  }

  buildChecklist();
  $("hints-on").addEventListener("change", () => {
    const book = host.book();
    if (!book) return;
    const was = Boolean(book.hints);
    const want = $<HTMLInputElement>("hints-on").checked;
    book.hints = want;
    ladder.reset();
    if (want) load();
    showSettings();
    host.saveBookHints(book, want).catch((e) => {
      book.hints = was;
      if (host.book() === book) showSettings();
      alert(`Couldn't save that setting: ${(e as Error).message}`);
    });
  });
  $("hint-last-tick")?.addEventListener("click", () => {
    let known = profile.known;
    for (const pattern of ($("hint-last-tick").dataset.patterns ?? "").split(",").filter(Boolean)) known = tickPatterns(known, { pattern }, true);
    change({ known });
  });
  $("hint-steps").addEventListener("change", () => change({ maxSteps: $<HTMLSelectElement>("hint-steps").value === "1" ? 1 : 2 }));
  $("hint-glow").addEventListener("change", () => change({ glowFirst: $<HTMLInputElement>("hint-glow").checked }));
  $("hint-marks").addEventListener("change", () => change({ marks: $<HTMLInputElement>("hint-marks").checked }));
  for (const t of MARK_TERMS) $("hint-terms").append(Object.assign(document.createElement("option"), { value: t.id, textContent: t.label }));
  $("hint-terms").addEventListener("change", () => change({ terms: $<HTMLSelectElement>("hint-terms").value as MarkTerms }));
  void syncProfile().then((r) => {
    profile = r.profile;
    onServer = r.onServer;
    showSettings();
  });

  return {
    tap,
    bookChanged() {
      ladder.reset();
      cancelGlow(false);
      stopSounds();
      if (on()) load();
      showSettings();
    },
    reset() {
      ladder.reset();
      cancelGlow(false);
      stopSounds();
      keys = new WeakMap();
      byKey = new Map();
    },
    stop: stopSounds,
    describe() {
      return {
        on: on(),
        known: profile.known,
        maxSteps: profile.maxSteps,
        glowFirst: profile.glowFirst,
        marks: profile.marks,
        terms: profile.terms,
        dictionary: Boolean(dict),
        sounds: player ? player.index.source : null,
        last: last && { word: last.word, said: last.kind, steps: last.plan.steps, why: last.plan.why, patterns: last.plan.patterns, missing: last.plan.missing },
      };
    },
  };
}
