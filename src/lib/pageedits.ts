/**
 * Grown-up corrections to OCR'd page words: add a box the OCR missed, fix or
 * delete a misread word, and choose which bubble a word is read with.
 *
 * All functions work in page pixel coordinates and return a new bubble list,
 * leaving the input untouched. Bubble boxes are recomputed from their words.
 */
import { readingOrder, unionBox, type Box, type Bubble, type WordBox } from "./bubbles";

/** A word box typed in by hand rather than found by OCR. */
export interface EditedWord extends WordBox {
  manual?: boolean;
}

/** Where a word sits: bubble index and word index inside it. */
export interface WordRef {
  bubble: number;
  word: number;
}

/** Attach new words to this bubble index, or start a new bubble with "new". */
export type BubbleChoice = number | "new";

export function splitWords(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

/**
 * Lay words out left to right across a box, each as wide as its share of the
 * letters, with a one-letter gap between words.
 */
export function layoutWords(box: Box, words: string[], manual = true): EditedWord[] {
  if (!words.length) return [];
  const units = words.reduce((n, w) => n + w.length, 0) + (words.length - 1);
  const per = (box.x1 - box.x0) / Math.max(1, units);
  let x = box.x0;
  return words.map((text, i) => {
    const x0 = x;
    const x1 = i === words.length - 1 ? box.x1 : x0 + text.length * per;
    x = x1 + per;
    return { text, confidence: 100, x0, x1, y0: box.y0, y1: box.y1, ...(manual ? { manual: true } : {}) };
  });
}

/** Gap between two boxes (0 when they touch or overlap). */
export function boxDistance(a: Box, b: Box): number {
  const dx = Math.max(0, Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1));
  const dy = Math.max(0, Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1));
  return Math.hypot(dx, dy);
}

/** Index of the bubble closest to a box, or -1 when the page has none. */
export function nearestBubble(bubbles: Bubble[], box: Box): number {
  let best = -1;
  let bestD = Infinity;
  const cx = (box.x0 + box.x1) / 2;
  const cy = (box.y0 + box.y1) / 2;
  bubbles.forEach((b, i) => {
    // Ties (several bubbles touching the box) go to the one whose centre is closest.
    const d = boxDistance(b, box) * 1000 + Math.hypot((b.x0 + b.x1) / 2 - cx, (b.y0 + b.y1) / 2 - cy) / 1000;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  });
  return best;
}

/** True when b sits on the same line as a (more than half of the shorter one overlaps vertically). */
function sameLine(a: Box, b: Box): boolean {
  const overlap = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  return overlap > Math.min(a.y1 - a.y0, b.y1 - b.y0) * 0.5;
}

/** Where a word belongs in a bubble's reading order (lines top to bottom, words left to right). */
export function insertIndex(words: WordBox[], w: Box): number {
  const i = words.findIndex((o) => (sameLine(o, w) ? w.x0 < o.x0 : w.y0 < o.y0));
  return i < 0 ? words.length : i;
}

function bubbleOf(words: WordBox[]): Bubble {
  return { ...unionBox(words), words };
}

/** Put a new bubble where comic reading order places it, without reshuffling the others. */
function insertBubble(bubbles: Bubble[], nb: Bubble): Bubble[] {
  const i = bubbles.findIndex((b) => readingOrder([b, nb])[0] === nb);
  const out = [...bubbles];
  out.splice(i < 0 ? out.length : i, 0, nb);
  return out;
}

/** Add words into a bubble (or a new one), each at its reading position. */
function placeWords(bubbles: Bubble[], words: WordBox[], choice: BubbleChoice): Bubble[] {
  if (!words.length) return bubbles;
  if (choice === "new" || !bubbles[choice]) return insertBubble(bubbles, bubbleOf(words));
  const into = [...bubbles[choice].words];
  for (const w of words) into.splice(insertIndex(into, w), 0, w);
  return bubbles.map((b, i) => (i === choice ? bubbleOf(into) : b));
}

/**
 * Add a hand-drawn box holding one or more words. Several words are split
 * into one box each across the drawn area. With no choice, the words join the
 * nearest bubble (or start one on an empty page).
 */
export function addWords(bubbles: Bubble[], box: Box, text: string, choice?: BubbleChoice): Bubble[] {
  const words = layoutWords(normalise(box), splitWords(text));
  if (!words.length) return bubbles;
  const near = nearestBubble(bubbles, box);
  return placeWords(bubbles, words, choice ?? (near < 0 ? "new" : near));
}

/** Remove a word; a bubble left with no words is removed too. */
export function deleteWord(bubbles: Bubble[], ref: WordRef): Bubble[] {
  const b = bubbles[ref.bubble];
  if (!b?.words[ref.word]) return bubbles;
  const words = b.words.filter((_, i) => i !== ref.word);
  if (!words.length) return bubbles.filter((_, i) => i !== ref.bubble);
  return bubbles.map((x, i) => (i === ref.bubble ? bubbleOf(words) : x));
}

/**
 * Correct a word's text. Typing several words splits the box into one box per
 * word; clearing the text deletes it. Optionally move it to another bubble
 * (or a new one) at the same time.
 */
export function editWord(bubbles: Bubble[], ref: WordRef, text: string, choice?: BubbleChoice): Bubble[] {
  const old = bubbles[ref.bubble]?.words[ref.word] as EditedWord | undefined;
  if (!old) return bubbles;
  const parts = splitWords(text);
  if (!parts.length) return deleteWord(bubbles, ref);
  const target = choice ?? ref.bubble;
  if (target === ref.bubble && parts.length === 1) {
    if (parts[0] === old.text) return bubbles;
    const words = bubbles[ref.bubble].words.map((w, i) => (i === ref.word ? { ...w, text: parts[0], confidence: 100 } : w));
    return bubbles.map((b, i) => (i === ref.bubble ? bubbleOf(words) : b));
  }
  const replacement = layoutWords(old, parts, !!old.manual).map((w) => ({ ...w, confidence: 100 }));
  if (target === ref.bubble) {
    const words = [...bubbles[ref.bubble].words];
    words.splice(ref.word, 1, ...replacement);
    return bubbles.map((b, i) => (i === ref.bubble ? bubbleOf(words) : b));
  }
  // Moving to another bubble: take it out first, then fix up the target index if a bubble wandered.
  const without = deleteWord(bubbles, ref);
  let to: BubbleChoice = target;
  if (to !== "new" && without.length < bubbles.length && to > ref.bubble) to -= 1;
  return placeWords(without, replacement, to);
}

/** Find the word under a page point, allowing some slop around small boxes. */
export function wordAt(bubbles: Bubble[], x: number, y: number, slop = 0): WordRef | null {
  let best: WordRef | null = null;
  let bestD = Infinity;
  bubbles.forEach((b, bi) =>
    b.words.forEach((w, wi) => {
      const d = boxDistance(w, { x0: x, y0: y, x1: x, y1: y });
      if (d <= slop && d < bestD) {
        bestD = d;
        best = { bubble: bi, word: wi };
      }
    }),
  );
  return best;
}

/** A box with x0 ≤ x1 and y0 ≤ y1, whichever way it was dragged. */
export function normalise(b: Box): Box {
  return { x0: Math.min(b.x0, b.x1), y0: Math.min(b.y0, b.y1), x1: Math.max(b.x0, b.x1), y1: Math.max(b.y0, b.y1) };
}

/** Typical word height on a page, for sizing a box made with a single tap. */
export function typicalWordHeight(bubbles: Bubble[], pageHeight: number): number {
  const hs = bubbles.flatMap((b) => b.words.map((w) => w.y1 - w.y0)).sort((a, b) => a - b);
  return hs.length ? hs[Math.floor(hs.length / 2)] : Math.round(pageHeight * 0.025);
}

// ---------- unsynced edits ----------

/**
 * Edits to server books are kept on the device until the book server confirms
 * them, so a fix made while the book server is unreachable is not lost and is sent
 * again the next time the book is opened.
 */
export interface PendingEdits {
  /** Page index → that page's corrected bubbles. */
  pages: Record<string, Bubble[]>;
  at: number;
  /** The book's pageRev when the fixes were made: word boxes are in that version's page pixels. */
  rev: number;
}

// v2 added rev; v1 fixes may be in coordinates of page images that have since been cropped.
const PENDING_PREFIX = "read-aloud.pageEdits.v2.";

type KV = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function store(): KV | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

export function readPending(bookId: string, kv: KV | null = store()): PendingEdits | null {
  try {
    const raw = kv?.getItem(PENDING_PREFIX + bookId);
    const data = raw ? (JSON.parse(raw) as PendingEdits) : null;
    return data && typeof data.pages === "object" ? data : null;
  } catch {
    return null;
  }
}

export function writePending(bookId: string, page: number, bubbles: Bubble[], rev = 0, kv: KV | null = store()): void {
  const old = readPending(bookId, kv);
  const data = old && old.rev === rev ? old : { pages: {}, at: 0, rev };
  data.pages[String(page)] = bubbles;
  data.at = Date.now();
  try {
    kv?.setItem(PENDING_PREFIX + bookId, JSON.stringify(data));
  } catch {
    /* storage full or unavailable: the book server save is still attempted */
  }
}

/** Books with word fixes this device has not had confirmed by the book server yet: id, pages and when. */
export function pendingSummary(kv: (KV & Pick<Storage, "key" | "length">) | null = store() as Storage | null): string[] {
  const out: string[] = [];
  try {
    for (let i = 0; kv && i < kv.length; i++) {
      const key = kv.key(i);
      if (!key?.startsWith(PENDING_PREFIX)) continue;
      const id = key.slice(PENDING_PREFIX.length);
      const data = readPending(id, kv);
      if (data) out.push(`${id}: page ${Object.keys(data.pages).map((n) => Number(n) + 1).join(", ")} (rev ${data.rev}, ${new Date(data.at).toISOString()})`);
    }
  } catch {
    /* storage unavailable */
  }
  return out;
}

/** Forget pending edits once saved, unless newer edits arrived since `upTo`. */
export function clearPending(bookId: string, upTo = Infinity, kv: KV | null = store()): void {
  const data = readPending(bookId, kv);
  if (data && data.at <= upTo) kv?.removeItem(PENDING_PREFIX + bookId);
}

/**
 * Overlay pending edits onto a freshly loaded book's pages. Returns true if any applied.
 * Nothing applies when the book's pages have moved or changed size since (pageRev differs).
 */
export function applyPending(pages: { bubbles: Bubble[] }[] | undefined, pending: PendingEdits | null, rev = 0): boolean {
  if (!pages || !pending || pending.rev !== rev) return false;
  let applied = false;
  for (const [k, bubbles] of Object.entries(pending.pages)) {
    const p = pages[Number(k)];
    if (p && Array.isArray(bubbles)) {
      p.bubbles = bubbles;
      applied = true;
    }
  }
  return applied;
}
