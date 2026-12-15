import { createWorker, PSM, type Worker, type Page } from "tesseract.js";
import {
  bubbleText,
  fixComicLettering,
  groupBubbles,
  keepWord,
  narrowAsI,
  plausibleBox,
  readingOrder,
  splitLinesAtGaps,
  trimWordOverlaps,
  unionBox,
  type Box, type Bubble, type LineBox, type WordBox } from "./bubbles";
import { detectBubbles, dilate, lightTextToDark, stretchPaleInk, type BubbleRegion } from "./comic";
import { loadBigrams, rescoreWordsWithBigrams } from "./bigrams";
import { applyBookGlossary } from "./glossary";
import type { PageCoverage } from "./coverage";
import { barAsI, paredTo, phrasePForD, commonerWord, correctWord, parenAsW, ellAsI, illAsIll, loadCommonWords, loadDictionary, loadSplitWord, rareDReadAsP, rareRForA, restoreApostrophe, romanThree, showsAReadAsR, showsDReadAsP, slantAsSlash, soAsFifty, swapCE, swapHN, swapOA, swapRA, swapRNM, digitsAsLetters, jAsU, type IsWord } from "./dictionary";
import {
  claimWords,
  findBullets,
  findFigures,
  findGrids,
  findRules,
  findTextTables,
  inkMap,
  placeRegions,
  joinWrapped,
  withoutNested,
  withoutRegions,
  type Grid,
  type PageFigure,
  type Rule,
  type TextTable,
} from "./figures";
import { isPageNumberLine } from "./cleanup";
import { linesToText } from "./layout";
import { contentBox } from "./snap";
import type { PreparedPage } from "./staticink";

export interface OcrPageResult {
  index: number;
  text: string;
  /** Tesseract mean confidence, 0–100. */
  confidence: number;
  /** Word boxes grouped into paragraphs (books) or speech bubbles (comics), in the original image's pixels. */
  bubbles: Bubble[];
  width: number;
  height: number;
  /** Comic pages: how much of the page OCR managed to read. */
  coverage?: PageCoverage;
  /** Comic pages: marks read as a letter and judged art (a bubble's outline read "I"), so a
   *  re-read doesn't put back an old read's word there (see mergeReread). */
  art?: WordBox[];
  /** Book pages: pictures and unreadable tables, in the order of the "[Figure]"/"[Table]" markers in `text`. */
  figures?: PageFigure[];
  /** Book pages: the page starts (top) or ends (bottom) inside a table row cut by the page break. */
  rowCut?: { top: boolean; bottom: boolean };
  /** The page could not be read at all (an empty or damaged image file); the other pages still are. */
  error?: string;
}

/** Why a page image failed, in words: the browser's own "source image could not be decoded" means a bad file. */
export function describePageError(e: unknown, bytes: number): string {
  const msg = String((e as Error)?.message ?? e);
  if (bytes === 0) return "the image file is empty (0 bytes)";
  if (/decode|InvalidState|Error attempting to read image/i.test(`${(e as Error)?.name} ${msg}`))
    return `the image is damaged or not a picture (${bytes.toLocaleString("en")} bytes)`;
  return msg;
}


export interface OcrOptions {
  languages: string[];
  workers: number;
  /** Graphic novel mode: find speech bubbles, read each one separately, ignore the artwork. */
  comic?: boolean;
  /** Phone photo of a screen or page: drop low-confidence words and non-text noise around the edges. */
  photo?: boolean;
  onWorkerReady?: (ready: number, total: number) => void;
  onPage?: (result: OcrPageResult, done: number, total: number) => void;
  signal?: AbortSignal;
  /** Book pages: take a reading app's toolbars out of a page before it is read (see staticink.ts). */
  prepare?: (img: Blob, index: number) => Promise<PreparedPage | null>;
}

/** A store of Tesseract reads that checking tools put on globalThis.__ocrCache (see Pool.recognize). */
interface OcrCache {
  get(key: string): Promise<Page | null>;
  put(key: string, page: Page): Promise<void>;
}

async function sha256(blob: Blob): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The parts of a read the reader uses: text, confidence, and blocks down to words with their boxes. */
function slimPage(p: Page): Page {
  const box = (b: { x0: number; y0: number; x1: number; y1: number }) => ({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 });
  return {
    text: p.text,
    confidence: p.confidence,
    blocks: (p.blocks ?? []).map((bl) => ({
      text: bl.text,
      confidence: bl.confidence,
      bbox: box(bl.bbox),
      paragraphs: bl.paragraphs.map((pa) => ({
        text: pa.text,
        confidence: pa.confidence,
        bbox: box(pa.bbox),
        lines: pa.lines.map((l) => ({ text: l.text, confidence: l.confidence, bbox: box(l.bbox), words: l.words.map((w) => ({ text: w.text, confidence: w.confidence, bbox: box(w.bbox) })) })),
      })),
    })),
  } as unknown as Page;
}

type PoolWorkerOpts = { langPath?: string; cachePath?: string; workerPath?: string; corePath?: string; workerBlobURL?: boolean };

/** A small pool of Tesseract workers where each job can choose its page segmentation mode. */
class Pool {
  private idle: { worker: Worker; psm: string }[] = [];
  private waiting: ((w: { worker: Worker; psm: string }) => void)[] = [];
  private all: Worker[] = [];

  constructor(private readonly cacheTag = "") {}

  async start(n: number, langs: string, onReady?: (r: number, n: number) => void, workerOpts?: PoolWorkerOpts): Promise<void> {
    let ready = 0;
    await Promise.all(
      Array.from({ length: n }, async () => {
        const worker = workerOpts ? await createWorker(langs, 1, workerOpts) : await createWorker(langs, 1);
        this.all.push(worker);
        // A new worker's page mode is tesseract.js's default (single block), not AUTO:
        // leave it unknown so the first job sets its own. Assuming AUTO made a whole-page
        // read that happened to be a worker's first job run as one block, dropping words
        // ("HAHA", "TINY") on some reads of a page and not others.
        this.release({ worker, psm: "" });
        onReady?.(++ready, n);
      }),
    );
  }

  private release(w: { worker: Worker; psm: string }): void {
    const next = this.waiting.shift();
    if (next) next(w);
    else this.idle.push(w);
  }

  async recognize(image: Blob, psm: string, tessOpts?: Record<string, string | number | boolean>): Promise<Page> {
    // Checking tools only (never set in the app): reads kept by the exact image and mode, so a
    // whole-library check re-runs the rules on the same reads instead of reading every page again.
    const cache = (globalThis as { __ocrCache?: OcrCache }).__ocrCache;
    if (cache) {
      const extra = tessOpts ? "-" + Object.entries(tessOpts).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(",") : "";
      const key = `${this.cacheTag}${psm}${extra}-${await sha256(image)}`;
      const hit = await cache.get(key);
      if (hit) return hit;
      // The kept form, so a first run and a cached run see the very same read.
      const data = slimPage(await this.read(image, psm, tessOpts));
      await cache.put(key, data);
      return data;
    }
    return this.read(image, psm, tessOpts);
  }

  private later: (() => Promise<void>) | null = null;

  /** Start the workers on the first read that needs one. */
  startLater(n: number, langs: string, workerOpts?: PoolWorkerOpts): void {
    let started: Promise<void> | null = null;
    this.later = () => (started ??= this.start(n, langs, undefined, workerOpts));
  }

  private async read(image: Blob, psm: string, tessOpts?: Record<string, string | number | boolean>): Promise<Page> {
    if (this.later) await this.later();
    const w = this.idle.pop() ?? (await new Promise<{ worker: Worker; psm: string }>((r) => this.waiting.push(r)));
    try {
      if (w.psm !== psm) {
        await w.worker.setParameters({ tessedit_pageseg_mode: psm as PSM });
        w.psm = psm;
      }
      const { data } = await w.worker.recognize(image, (tessOpts ?? {}) as Record<string, never>, { text: true, blocks: true });
      return data;
    } finally {
      this.release(w);
    }
  }

  async stop(): Promise<void> {
    await Promise.all(this.all.map((w) => w.terminate().catch(() => {})));
    this.all = [];
  }
}

/** How much of a's box lies in b's (pixels). */
function within(a: Box, b: Box): number {
  return Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
}

function overlap(a: WordBox, b: WordBox): number {
  const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const inter = ix * iy;
  const union = (a.x1 - a.x0) * (a.y1 - a.y0) + (b.x1 - b.x0) * (b.y1 - b.y0) - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Merge two OCR reads of the same bubble. Where both found a word in the
 * same place but disagree, prefer a real word over a non-word, then the more
 * confident read. Words only the second read found are added when they are
 * real words or read confidently ("WAIT...UM...MAYBE" is not in the word list),
 * or when `sure` says so (read the same way by several reads).
 */
export function mergeReads(primary: LineBox[], other: LineBox[], isWord: IsWord, sure: (w: WordBox) => boolean = () => false, caps = false): LineBox[] {
  const others = other.flatMap((l) => l.words);
  const used = new Set<WordBox>();
  const letters = (t: string) => t.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
  const worthAdding = (o: WordBox) => (o.confidence >= 60 && (isWord(o.text) || o.confidence >= 75)) || sure(o);
  /**
   * The words of the other read that share out one word box of the first read: tight lettering
   * read as one word by one read and as its two or three words by another. White
   * on teal: "THEPROFESSORIS" against "THEPROFESSOR" "IS", and "AND" given a box over all of
   * "AND SO IS" against "AND" "SO" "IS". The wide box won, the words inside it counted as pieces
   * of it and were dropped, and a tap on "SO" said "and". Taken only when the first read's word
   * is no word and the others spell exactly its letters, or when one of the others is the same
   * word in a much narrower box (so the box was too wide for its word), and every one of them
   * is a word worth adding by itself. Not when the first read has one of those words itself,
   * beside the wide box (the word would be there twice: "if if you you"),
   * and a name is not cut into scraps: the pieces of a non-word are real words, or long
   * ("Tessa!" stayed whole against "Tes" "Sa").
   */
  const mine = primary.flatMap((l) => l.words);
  const sharedOut = (w: WordBox): WordBox[] | null => {
    const width = w.x1 - w.x0;
    const inside = others
      .filter((o) => !used.has(o) && within(o, w) > 0.6 * (o.x1 - o.x0) * (o.y1 - o.y0) && Math.min(o.y1, w.y1) - Math.max(o.y0, w.y0) > 0.5 * (w.y1 - w.y0))
      .sort((p, q) => p.x0 - q.x0);
    if (inside.length < 2 || !inside.every(worthAdding)) return null;
    if (inside.some((o) => mine.some((m) => m !== w && overlap(m, o) > 0.3))) return null;
    if (inside.some((o, i) => i > 0 && o.x0 < inside[i - 1].x1 - 0.1 * width)) return null;
    if (inside.reduce((sum, o) => sum + o.x1 - o.x0, 0) < 0.75 * width) return null;
    const pieces = inside.some((o) => isWord(o.text)) && inside.every((o) => isWord(o.text) || letters(o.text).length >= 6);
    const sameLetters = !isWord(w.text) && pieces && inside.map((o) => letters(o.text)).join("") === letters(w.text);
    const tooWide = inside.some((o) => o.text === w.text && o.x1 - o.x0 < 0.7 * width);
    return sameLetters || tooWide ? inside : null;
  };
  for (const line of primary) {
    line.words = line.words.flatMap((w) => {
      const shared = sharedOut(w);
      if (shared) {
        for (const o of shared) used.add(o);
        return shared;
      }
      return [w];
    });
  }
  for (const line of primary) {
    line.words = line.words.map((w) => {
      if (used.has(w)) return w;
      let best: WordBox | null = null;
      let bestO = 0.3;
      for (const o of others) {
        const ov = overlap(w, o);
        // Not a word whose box reaches over two lines: it is the word of the other line ("ANNOUNCED"
        // in a box over "MARCUS" too, would have replaced "MARCUS").
        if (ov > bestO && (!caps || o.y1 - o.y0 <= (w.y1 - w.y0) * 1.6)) {
          best = o;
          bestO = ov;
        }
      }
      if (!best && !isWord(w.text)) {
        // A stroke crossing the line (the tail of the bubble above) can give this read's word a
        // box three lines tall, too unlike the other read's to count as the same place: "si" in
        // such a box kept "still" out. A real word of the other read lying
        // inside the box, with this non-word's letters in it in order, is what it says.
        // Or this read's non-word is a piece of the other read's real word, inside its box: "E" of
        // "WHEN", boxes too unlike to count as one place, so neither read's word
        // replaced the other and "WHEN" was dropped as overlapping "E".
        const whole = others.filter(
          (o) =>
            !used.has(o) &&
            o.confidence >= 60 &&
            isWord(o.text) &&
            (within(o, w) > 0.6 * (o.x1 - o.x0) * (o.y1 - o.y0) || (caps && within(w, o) > 0.6 * (w.x1 - w.x0) * (w.y1 - w.y0))) &&
            letters(o.text).length > letters(w.text).length &&
            hasInOrder(letters(o.text), letters(w.text)),
        );
        if (whole.length === 1) {
          used.add(whole[0]);
          return whole[0];
        }
      }
      if (!best) return w;
      used.add(best);
      if (best.text === w.text) return w;
      const wOk = isWord(w.text);
      const oOk = isWord(best.text);
      // An unsure real word against a sure read with its letters and more: the sure read saw a
      // letter the other lost ("BUTT" at 41 against "BUTIT" at 82, which lettering splits into "BUT
      // IT").
      // Only when the longer read is two words run together ("YOUW" at 87 for a bold "YOU" is no
      // "YOU W"; "TIS" is no "T IS").
      const twoWords = (t: string) => {
        const c = t.replace(/[^\p{L}']/gu, "");
        for (let i = 1; i < c.length; i++) {
          const [a, b] = [c.slice(0, i), c.slice(i)];
          if ([a, b].every((p) => (p.length >= 2 || /^[AaIi]$/.test(p)) && isWord(p))) return true;
        }
        return false;
      };
      const lost = (real: WordBox, more: WordBox) =>
        real.confidence < 50 && more.confidence >= 75 && letters(more.text).length > letters(real.text).length && hasInOrder(letters(more.text), letters(real.text)) && twoWords(more.text);
      if (oOk && !wOk && !lost(best, w)) return { ...w, text: best.text, confidence: best.confidence };
      // (Nor when this read has the missing word beside it, under the longer read's box: "A" and
      // "CORRIDOR," against "ACORRIDOR,".)
      if (wOk && !oOk && lost(w, best) && !mine.some((m) => m !== w && within(m, best) > 0.3 * (m.x1 - m.x0) * (m.y1 - m.y0)))
        return { ...w, text: best.text, confidence: best.confidence };
      if (oOk === wOk && best.confidence > w.confidence + 15) return { ...w, text: best.text, confidence: best.confidence };
      return w;
    });
  }
  for (const o of others) {
    if (used.has(o) || ((o.confidence < 60 || (!isWord(o.text) && o.confidence < 75)) && !sure(o))) continue;
    // Nor a piece of a word the first read has ("p" of "photographic", read on its own). A first-read
    // box far taller than the word, reaching over the line above or below, holds no other line's word
    // ("ANNOUNCED" read by the sparse read with a box over "MARCUS" too hid "MARCUS"),
    // unless it is that same word, near enough ("gove" in a box two lines tall and "gave").
    const area = (o.x1 - o.x0) * (o.y1 - o.y0);
    const oh = o.y1 - o.y0;
    const sameRow = (w: WordBox) => w.y1 - w.y0 <= oh * 1.6 || ((o.y0 + o.y1) / 2 > w.y0 + oh * 0.6 && (o.y0 + o.y1) / 2 < w.y1 - oh * 0.6);
    const level = (w: WordBox) => Math.abs((w.y0 + w.y1) / 2 - (o.y0 + o.y1) / 2) < 0.5 * Math.min(oh, w.y1 - w.y0);
    if (primary.some((l) => l.words.some((w) => (overlap(w, o) > 0.1 || within(o, w) > area * 0.5) && (!caps || sameRow(w) || editDistance(letters(w.text), letters(o.text)) <= Math.max(1, 0.35 * Math.max(letters(w.text).length, letters(o.text).length)))))) continue;
    // Put it in the line it sits on, or start a new one.
    const cy = (o.y0 + o.y1) / 2;
    const line = primary.find((l) => cy >= l.y0 && cy <= l.y1 && (!caps || l.words.some(level)));
    if (line) {
      line.words.push(o);
      line.words.sort((p, q) => p.x0 - q.x0);
      line.x0 = Math.min(line.x0, o.x0);
      line.x1 = Math.max(line.x1, o.x1);
    } else {
      primary.push({ words: [o], x0: o.x0, y0: o.y0, x1: o.x1, y1: o.y1 });
    }
  }
  return primary;
}

/** Threshold a canvas to pure black and white at Otsu's level. */
function binarize(ctx: OffscreenCanvasRenderingContext2D, w: number, h: number): void {
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const level = otsuLevel(d);
  for (let i = 0; i < d.length; i += 4) {
    const v = d[i] <= level ? 0 : 255;
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  ctx.putImageData(img, 0, 0);
}

/** Lines of word boxes from a Tesseract page, scaled and offset back to original-image pixels. */
function linesFrom(data: Page, scale: number, dx = 0, dy = 0, filter?: (w: WordBox) => boolean): LineBox[] {
  const lines: LineBox[] = [];
  for (const block of data.blocks ?? []) {
    for (const para of block.paragraphs) {
      for (const line of para.lines) {
        const words = line.words
          .map((w) => ({
            text: w.text,
            confidence: w.confidence,
            x0: w.bbox.x0 / scale + dx,
            y0: w.bbox.y0 / scale + dy,
            x1: w.bbox.x1 / scale + dx,
            y1: w.bbox.y1 / scale + dy,
          }))
          .filter((w) => w.text.trim() !== "" && (!filter || filter(w)));
        if (!words.length) continue;
        lines.push({
          words,
          x0: Math.min(...words.map((w) => w.x0)),
          y0: Math.min(...words.map((w) => w.y0)),
          x1: Math.max(...words.map((w) => w.x1)),
          y1: Math.max(...words.map((w) => w.y1)),
        });
      }
    }
  }
  return lines;
}

/** Where detection ran: page x = detection x / ds + ox (likewise y). */
export interface Frame {
  ds: number;
  ox: number;
  oy: number;
}

export type FoundBubble = BubbleRegion & { frame: Frame };

/**
 * Detect bubbles on copies of the page 700 and 900px wide: smaller for speed
 * on big pages, enlarged on small ones (Kindle captures can be ~550px wide),
 * so the shape tests and gutter widths work the same at every page size. On
 * tiny lettering a bubble can pass the tests at one size and fail at the
 * other, so both sizes are tried and the second only adds new bubbles.
 * The width is measured inside any border, so black bars don't shrink the page.
 */
export function findBubbles(bmp: ImageBitmap, box = contentBox(bmp, 4)): FoundBubble[] {
  const found: FoundBubble[] = [];
  type Rect = { x0: number; y0: number; x1: number; y1: number };
  const boxArea = (a: Rect) => Math.max(0, a.x1 - a.x0) * Math.max(0, a.y1 - a.y0);
  /** How much of a lies inside b. */
  const covered = (a: Rect, b: Rect) =>
    (Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0))) / Math.max(1, boxArea(a));
  /** Found by its pale lettering on a coloured fill (not a traced black box or a grey balloon). */
  const isLettering = (r: BubbleRegion) => !!r.inverted && !r.blackFill && !r.greyFill;
  const pageBox = (r: FoundBubble) => ({
    x0: r.x0 / r.frame.ds + r.frame.ox,
    y0: r.y0 / r.frame.ds + r.frame.oy,
    x1: r.x1 / r.frame.ds + r.frame.ox,
    y1: r.y1 / r.frame.ds + r.frame.oy,
  });
  for (const target of [700, 900]) {
    const ds = Math.min(2.5, target / box.w);
    const small = new OffscreenCanvas(Math.max(1, Math.round(box.w * ds)), Math.max(1, Math.round(box.h * ds)));
    const sctx = small.getContext("2d", { willReadFrequently: true })!;
    sctx.imageSmoothingQuality = "high";
    sctx.drawImage(bmp, box.x, box.y, box.w, box.h, 0, 0, small.width, small.height);
    const frame = { ds, ox: box.x, oy: box.y };
    const before = found.slice();
    const known = before.map(pageBox);
    for (const r of detectBubbles(sctx.getImageData(0, 0, small.width, small.height))) {
      const f = { ...r, frame };
      const b = pageBox(f);
      const cx = (b.x0 + b.x1) / 2;
      const cy = (b.y0 + b.y1) / 2;
      const same = before.filter((_, i) => {
        const k = known[i];
        const kx = (k.x0 + k.x1) / 2;
        const ky = (k.y0 + k.y1) / 2;
        return (cx >= k.x0 && cx <= k.x1 && cy >= k.y0 && cy <= k.y1) || (kx >= b.x0 && kx <= b.x1 && ky >= b.y0 && ky <= b.y1);
      });
      // Found at the first size only by its lettering on black, and here as a whole black box:
      // the box is the better crop (caption, its "Focus." clipped to "Foc").
      if (same.length && !f.blackFill && !f.greyFill && same.every((k) => k.blackFill || k.greyFill)) {
        for (const k of same) found.splice(found.indexOf(k), 1);
        found.push(f);
        continue;
      }
      // Pale lettering on a coloured box is found letter by letter. At the first size thin letters
      // break into specks too small to count, so a box's lettering can come apart at a gap they
      // leave (read as two halves with interleaved lines or clipped edges). Found here whole,
      // holding nearly all of each piece and little else, the whole box takes their place when the
      // pieces are few, apart, and together fill most of the space they span.
      const pieces = same.map(pageBox);
      const union = pieces.reduce((u, k) => ({ x0: Math.min(u.x0, k.x0), y0: Math.min(u.y0, k.y0), x1: Math.max(u.x1, k.x1), y1: Math.max(u.y1, k.y1) }), pieces[0] ?? b);
      const apart = pieces.every((k, i) => pieces.every((o, j) => j <= i || covered(k, o) + covered(o, k) < 0.2));
      const fill = pieces.reduce((s, k) => s + boxArea(k), 0) / Math.max(1, boxArea(union));
      if (same.length > 1 && same.length <= 3 && apart && fill >= 0.6 && isLettering(f) && same.every(isLettering) && pieces.every((k) => covered(k, b) >= 0.85) && boxArea(b) <= boxArea(union) * 1.25) {
        for (const k of same) found.splice(found.indexOf(k), 1);
        found.push(f);
        continue;
      }
      if (same.length) continue;
      found.push(f);
    }
  }
  return found;
}

/**
 * Cut one bubble out of the page for OCR: greyscale, everything outside the
 * bubble outline blanked to white, enlarged so the lettering is ~30px tall.
 * `frame` says where the region was detected; sx..sh are in page pixels.
 */
export function bubbleCrop(
  bmp: CanvasImageSource,
  r: BubbleRegion,
  frame: Frame,
  width: number,
  height: number,
  opts: { nudge?: number; maxUp?: number } = {},
): { canvas: OffscreenCanvas; sx: number; sy: number; sw: number; sh: number; up: number } {
  // A white margin around the bubble: Tesseract misreads text that touches the image edge.
  const pad = 2;
  const { ds, ox: fx, oy: fy } = frame;
  const rx = r.x0 / ds + fx;
  const ry = r.y0 / ds + fy;
  const rw = Math.min(width - rx, (r.x1 - r.x0) / ds);
  const rh = Math.min(height - ry, (r.y1 - r.y0) / ds);
  const sx = Math.max(0, rx - pad);
  const sy = Math.max(0, ry - pad);
  const sw = Math.min(width - sx, rw + 2 * pad);
  const sh = Math.min(height - sy, rh + 2 * pad);
  // Comic lettering reads best enlarged to roughly 1400px across; small pages
  // (lettering only 6-8px tall) need more than 5x.
  const up = Math.min(opts.maxUp ?? 8, Math.max(1, 1400 / sw));
  const c = new OffscreenCanvas(Math.round(sw * up), Math.round(sh * up));
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingQuality = "high";
  ctx.filter = "grayscale(1)";
  // Only the region's own box: the outline and art just outside it stay white,
  // so they can't be read as "(" or "|" at the ends of lines.
  ctx.drawImage(bmp, rx, ry, rw, rh, (rx - sx) * up, (ry - sy) * up, rw * up, rh * up);
  ctx.filter = "none";
  if (r.inverted || r.paleInk) {
    // Light lettering on a coloured fill (or pale coloured lettering on white): normalize
    // contrast to black on white using the bubble's own pixels before the outside is blanked.
    const bx = Math.round((rx - sx) * up);
    const by = Math.round((ry - sy) * up);
    const bw = Math.max(1, Math.min(c.width - bx, Math.round(rw * up)));
    const bh = Math.max(1, Math.min(c.height - by, Math.round(rh * up)));
    const img = ctx.getImageData(bx, by, bw, bh);
    const inside = new Uint8Array(bw * bh);
    const rbw = r.x1 - r.x0;
    for (let y = 0; y < bh; y++) {
      const ly = Math.floor((y / up) * ds);
      if (ly >= r.y1 - r.y0) continue;
      for (let x = 0; x < bw; x++) {
        const lx = Math.floor((x / up) * ds);
        if (lx < rbw && !r.exterior[ly * rbw + lx]) inside[y * bw + x] = 1;
      }
    }
    if (r.inverted) lightTextToDark(img.data, inside);
    else stretchPaleInk(img.data, inside);
    ctx.putImageData(img, bx, by);
  }
  // Blank everything outside the bubble outline (art, panel borders, tails).
  const bw = r.x1 - r.x0;
  const bh = r.y1 - r.y0;
  const mask = new OffscreenCanvas(bw, bh);
  const m = mask.getContext("2d")!;
  const md = m.createImageData(bw, bh);
  for (let i = 0; i < r.exterior.length; i++) if (r.exterior[i]) md.data.set([255, 255, 255, 255], i * 4);
  m.putImageData(md, 0, 0);
  const ox = ((rx - sx) * up) | 0;
  const oy = ((ry - sy) * up) | 0;
  const mw = (bw / ds) * up;
  const mh = (bh / ds) * up;
  // The outline is already exterior; nudge the mask a little each way to catch its
  // antialiased edge. Scaled to the page: on a small page the lettering sits a
  // pixel or two from the outline, and a whole-pixel nudge clips it.
  const nudge = (opts.nudge ?? Math.min(1 / ds, width / 1100)) * up;
  // Draw the same mask onto a separate layer too, so we know exactly which pixels were blanked.
  const blanked = new OffscreenCanvas(c.width, c.height);
  const bctx = blanked.getContext("2d", { willReadFrequently: true })!;
  bctx.fillStyle = "#fff";
  bctx.fillRect(0, 0, c.width, c.height);
  bctx.clearRect((rx - sx) * up, (ry - sy) * up, rw * up, rh * up);
  for (const [ddx, ddy] of [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]]) {
    ctx.drawImage(mask, ox + ddx * nudge, oy + ddy * nudge, mw, mh);
    bctx.drawImage(mask, ox + ddx * nudge, oy + ddy * nudge, mw, mh);
  }
  const outside = new Uint8Array(c.width * c.height);
  const bd = bctx.getImageData(0, 0, c.width, c.height).data;
  for (let i = 0; i < outside.length; i++) outside[i] = bd[i * 4 + 3] > 128 ? 1 : 0;
  clearEdgeInk(ctx, c.width, c.height, outside, Math.max(2, Math.round(up * 1.5)));
  return { canvas: c, sx, sy, sw, sh, up };
}

/**
 * Whiten dark marks that touch the blanked-out area: what is left of the
 * bubble outline, soft drop shadows ("Ahem."), spiky burst edges,
 * or a tail stub. These hug the blanked area or wrap around the bubble's perimeter;
 * a letter that merely touches it (where two bubbles were split apart) has most of
 * its ink further in, and stays.
 */
function clearEdgeInk(ctx: OffscreenCanvasRenderingContext2D, w: number, h: number, outside: Uint8Array, band: number): void {
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const n = w * h;
  const level = otsuLevel(d, (i) => !outside[i]);
  const near = dilate(outside, w, h, band);
  const dark = (i: number) => !outside[i] && d[i * 4] <= level;
  const seen = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (seen[i] || !dark(i)) continue;
    const x = i % w;
    const touches = (x > 0 && outside[i - 1]) || (x < w - 1 && outside[i + 1]) || (i >= w && outside[i - w]) || (i + w < n && outside[i + w]);
    if (!touches) continue;
    // Collect this dark component (8-connected).
    const comp: number[] = [i];
    seen[i] = 1;
    let cx0 = x;
    let cy0 = (i - x) / w;
    let cx1 = x;
    let cy1 = cy0;
    for (let k = 0; k < comp.length; k++) {
      const p = comp[k];
      const px = p % w;
      const py = (p - px) / w;
      if (px < cx0) cx0 = px;
      if (px > cx1) cx1 = px;
      if (py < cy0) cy0 = py;
      if (py > cy1) cy1 = py;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const q = p + dy * w + dx;
          if (px + dx < 0 || px + dx >= w || q < 0 || q >= n || seen[q] || !dark(q)) continue;
          seen[q] = 1;
          comp.push(q);
        }
      }
    }
    let hugging = 0;
    let veryDark = 0;
    for (const p of comp) {
      hugging += near[p];
      if (d[p * 4] < 80) veryDark++;
    }
    const cw = cx1 - cx0 + 1;
    const ch = cy1 - cy0 + 1;
    // A hollow soft-grey ring wrapping most of the crop (virtually no black ink) is a
    // bubble drop shadow ("Ahem."), never a black outline or lettering.
    const shadowRing = cw > w * 0.65 && ch > h * 0.65 && comp.length < cw * ch * 0.45 && veryDark < comp.length * 0.05;
    if (hugging > comp.length * 0.6 || shadowRing) for (const p of comp) d.set([255, 255, 255], p * 4);
  }
  ctx.putImageData(img, 0, 0);
}

/** Otsu's threshold over the red channel of the pixels `use` selects. */
function otsuLevel(d: Uint8ClampedArray, use: (i: number) => boolean = () => true): number {
  const hist = new Array<number>(256).fill(0);
  let total = 0;
  for (let i = 0; i < d.length / 4; i++) {
    if (!use(i)) continue;
    hist[d[i * 4]]++;
    total++;
  }
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let level = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) {
      best = between;
      level = t;
    }
  }
  return level;
}

/** A book page's reading plus what the next page needs to continue a table. */
type BookPage = Omit<OcrPageResult, "index"> & {
  /** The page's own Tesseract result, kept so the page can be re-read with a table carried in. */
  data: Page;
  /** Columns of a table that runs to the bottom of the page. */
  tail?: [number, number][];
};

async function readBookPage(pool: Pool, img: Blob, photo = false, carry?: [number, number][], cached?: Page, prep?: PreparedPage | null): Promise<BookPage> {
  // A page with a reading app's toolbars (prep): pictures are found on it with them painted
  // out; its text is read as captured, without the words on the toolbars (see staticink.ts).
  const bmp = await createImageBitmap(prep?.image ?? img);
  const { width, height } = bmp;
  const data = cached ?? (await pool.recognize(img, PSM.AUTO));
  const keep = (w: WordBox) => (!photo || keepWord(w, 50)) && !prep?.onToolbar(w);
  let lines = linesFrom(data, 1, 0, 0, photo || prep ? keep : undefined);
  const hadLines = lines.length > 0;
  // Phone photos have uneven light and edges that would look like pictures.
  let figures: PageFigure[] = [];
  if (!photo && hadLines) {
    try {
      ({ figures, lines } = await findPageFigures(pool, bmp, lines, carry));
    } catch (e) {
      console.warn("Table/figure detection failed", e);
    }
    lines = withoutRegions(lines, figures.map((f) => f.box));
  }
  bmp.close();
  const text = hadLines
    ? linesToText(lines.map((l) => ({ ...l, text: l.words.map((w) => w.text).join(" ") })))
    : (data.text ?? "");
  const bubbles = paragraphsFromText(lines, text);
  // A table is the last thing on the page when only a page number or footer
  // is below it (one that OCR may have misread, so anything in the bottom strip).
  const last = figures[figures.length - 1];
  const footer = (l: LineBox) => l.y0 > height * 0.9 || isPageNumberLine(l.words.map((w) => w.text).join(" "));
  const tail = last?.cols && !lines.some((l) => l.y0 > last.box.y1 && !footer(l)) ? last.cols : undefined;
  // A ruled table cut through a row at the page break: the row goes on over the page.
  const header = (l: LineBox) => l.y1 < height * 0.1;
  const first = figures[0];
  const rowCut = {
    top: !!first?.openTop && !lines.some((l) => l.y1 < first.box.y0 && !header(l)),
    bottom: !!(tail && last.openBottom),
  };
  if (!figures.length) return { text, confidence: data.confidence ?? 0, bubbles, width, height, data };
  const paragraphs = text ? text.split("\n\n").map((t, i) => ({ text: t, y0: bubbles[i]?.y0 ?? Infinity })) : [];
  return {
    text: placeRegions(paragraphs, figures),
    confidence: data.confidence ?? 0,
    bubbles,
    width,
    height,
    figures: figures.filter((f) => f.image),
    rowCut,
    data,
    tail,
  };
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : 0;
}

/** Native-resolution PNG of part of the page. */
async function cropPng(bmp: ImageBitmap, b: Box): Promise<Blob> {
  const c = new OffscreenCanvas(Math.max(1, Math.round(b.x1 - b.x0)), Math.max(1, Math.round(b.y1 - b.y0)));
  c.getContext("2d")!.drawImage(bmp, Math.round(b.x0), Math.round(b.y0), c.width, c.height, 0, 0, c.width, c.height);
  return c.convertToBlob({ type: "image/png" });
}

/**
 * Read a ruled table cell by cell (each crop inside its borders, enlarged on
 * small captures). Returns null unless most cells read confidently, so a
 * doubtful table is kept as a picture instead of as wrong numbers.
 */
async function readGrid(pool: Pool, bmp: ImageBitmap, grid: Grid, up: number, dark: boolean, isWord: IsWord): Promise<{ rows: string[][]; filled: number } | null> {
  const inset = Math.ceil(grid.thick / 2) + 2;
  const pad = 12;
  const jobs: Promise<{ text: string; conf: number }>[][] = [];
  for (let r = 0; r + 1 < grid.rows.length; r++) {
    const row: Promise<{ text: string; conf: number }>[] = [];
    for (let c = 0; c + 1 < grid.cols.length; c++) {
      const x0 = Math.round(grid.cols[c] + inset);
      const y0 = Math.round(grid.rows[r] + inset);
      const w = Math.round(grid.cols[c + 1] - inset) - x0;
      const h = Math.round(grid.rows[r + 1] - inset) - y0;
      if (w < 4 || h < 4) {
        row.push(Promise.resolve({ text: "", conf: 100 }));
        continue;
      }
      const canvas = new OffscreenCanvas(Math.round(w * up) + 2 * pad, Math.round(h * up) + 2 * pad);
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.imageSmoothingQuality = "high";
      // Light text on a dark reading theme reads far better turned dark-on-white.
      ctx.filter = dark ? "grayscale(1) invert(1)" : "grayscale(1)";
      ctx.drawImage(bmp, x0, y0, w, h, pad, pad, Math.round(w * up), Math.round(h * up));
      row.push(
        canvas
          .convertToBlob({ type: "image/png" })
          .then((b) => pool.recognize(b, PSM.SINGLE_BLOCK))
          .then((d) => {
            const ls = linesFrom(d, 1).map((l) => l.words.filter((t) => t.confidence >= 20)).filter((l) => l.length);
            const words = ls.flat();
            return {
              // A narrow cell wraps mid-number or mid-word ("$22,85 / 4", "Effectiv / e Rate").
              text: ls.map((l) => l.map((t) => t.text).join(" ")).reduce((a, b) => (a ? joinWrapped(a, b, isWord) : b), ""),
              conf: words.length ? words.reduce((s, t) => s + t.confidence, 0) / words.length : 100,
            };
          }),
      );
    }
    jobs.push(row);
  }
  const cells = await Promise.all(jobs.map((row) => Promise.all(row)));
  const flat = cells.flat();
  const filled = flat.filter((c) => c.text).length / Math.max(1, flat.length);
  const read = flat.filter((c) => c.text);
  const conf = read.length ? read.reduce((s, c) => s + c.conf, 0) / read.length : 0;
  if (filled < 0.5 || conf < 65) return { rows: [], filled };
  return { rows: cells.map((row) => row.map((c) => c.text)), filled };
}

/**
 * Read a borderless table again from an enlarged crop. On small captures
 * (a Kindle page can be ~550px wide) Tesseract runs the lines of a wrapped
 * cell into the row beside it and invents words between them; at twice the
 * size it keeps them apart. The new reading is used when its words are more
 * confident.
 */
async function rereadTable(pool: Pool, bmp: ImageBitmap, t: TextTable, up: number, lineH: number, dark: boolean): Promise<TextTable | null> {
  const pad = Math.round(lineH * 0.5);
  const x0 = Math.max(0, Math.floor(t.box.x0 - pad));
  const y0 = Math.max(0, Math.floor(t.box.y0 - pad));
  const w = Math.min(bmp.width, Math.ceil(t.box.x1 + pad)) - x0;
  const h = Math.min(bmp.height, Math.ceil(t.box.y1 + pad)) - y0;
  const c = new OffscreenCanvas(Math.round(w * up), Math.round(h * up));
  const ctx = c.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.filter = dark ? "grayscale(1) invert(1)" : "grayscale(1)";
  ctx.drawImage(bmp, x0, y0, w, h, 0, 0, c.width, c.height);
  const data = await pool.recognize(await c.convertToBlob({ type: "image/png" }), PSM.AUTO);
  const again = linesFrom(data, up, x0, y0);
  const [table] = findTextTables(again, median(again.map((l) => l.y1 - l.y0)) || lineH, t.cols);
  if (!table || table.box.y0 > t.box.y0 + lineH) return null;
  // Row by row when both readings found the same rows, keeping the surer one.
  if (table.rows.length === t.rows.length)
    return { ...table, rows: table.rows.map((r, i) => (table.conf[i] > t.conf[i] ? r : t.rows[i])), conf: table.conf.map((c, i) => Math.max(c, t.conf[i])) };
  const mean = (c: number[]) => c.reduce((a, b) => a + b, 0) / Math.max(1, c.length);
  return mean(table.conf) > mean(t.conf) + 3 ? table : null;
}

/**
 * A borderless table's box grown to take in the horizontal rules just above
 * and below it (a book table ruled only across the top, under the header and
 * at the bottom), so the rules are not mistaken for a picture.
 */
function withRules(box: Box, hs: Rule[], lineH: number): Box {
  const out = { ...box };
  const w = box.x1 - box.x0;
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of hs) {
      const across = Math.min(r.to, out.x1) - Math.max(r.from, out.x0) >= 0.8 * w;
      const near = r.pos >= out.y0 - 1.5 * lineH && r.pos <= out.y1 + 1.5 * lineH;
      if (!across || !near || (r.pos - r.thick >= out.y0 && r.pos + r.thick <= out.y1)) continue;
      out.y0 = Math.min(out.y0, r.pos - r.thick);
      out.y1 = Math.max(out.y1, r.pos + r.thick);
      out.x0 = Math.min(out.x0, r.from);
      out.x1 = Math.max(out.x1, r.to);
      grew = true;
    }
  }
  return out;
}

/**
 * Tables and figures on a book page. Ruled tables are read cell by cell and
 * borderless ones from the word positions; either comes out as a real table
 * when every cell lines up, otherwise as a picture. Charts, diagrams and
 * photos are cropped at the capture's own resolution.
 */
async function findPageFigures(pool: Pool, bmp: ImageBitmap, ocrLines: LineBox[], carry?: [number, number][]): Promise<{ figures: PageFigure[]; lines: LineBox[] }> {
  const isWord = await loadDictionary();
  const { width: w, height: h } = bmp;
  const lineH = median(ocrLines.map((l) => l.y1 - l.y0)) || 16;
  const page = contentBox(bmp, 4);
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  const pixels = ctx.getImageData(0, 0, w, h).data;
  const ink = inkMap(pixels, w, h, page);
  // A dark reading theme (light text on black): sample the page's brightness.
  let sum = 0;
  let n = 0;
  for (let y = page.y; y < page.y + page.h; y += 7)
    for (let x = page.x; x < page.x + page.w; x += 7) {
      const p = (y * w + x) * 4;
      sum += (pixels[p] + pixels[p + 1] + pixels[p + 2]) / 3;
      n++;
    }
  const dark = n > 0 && sum / n < 100;
  const content = { x0: page.x, y0: page.y, x1: page.x + page.w, y1: page.y + page.h };
  const lines = findBullets(ink, ocrLines, lineH);
  const words = lines.flatMap((l) => l.words);
  const looksLikeText = (t: WordBox) => {
    const bare = t.text.replace(/^[("“‘]+|[)"”’.,;:!?]+$/g, "");
    return bare.length >= 2 && (/^[$€£]?\d[\d,.]*%?$/.test(bare) || isWord(bare));
  };

  const out: PageFigure[] = [];
  const maxThick = Math.max(3, Math.round(lineH * 0.35));
  const minLen = Math.max(30, 3 * lineH);
  const hs = findRules(ink, true, minLen, maxThick);
  const grids = findGrids(hs, findRules(ink, false, minLen, maxThick), maxThick + 3);
  const up = w < 1600 ? 2 : 1;
  for (const grid of grids) {
    const box = { x0: grid.box.x0 - maxThick, y0: grid.box.y0 - maxThick, x1: grid.box.x1 + maxThick, y1: grid.box.y1 + maxThick };
    const read = grid.clean ? await readGrid(pool, bmp, grid, up, dark, isWord) : null;
    if (read?.rows.length) {
      const cols = grid.cols.slice(1).map((x, n): [number, number] => [grid.cols[n], x]);
      out.push({ kind: "table", box, rows: read.rows, cols, openTop: grid.openTop, openBottom: grid.openBottom, width: box.x1 - box.x0, height: box.y1 - box.y0 });
    }
    // A grid with mostly empty cells is graph paper or a chart's gridlines.
    else out.push({ kind: read && read.filled < 0.3 ? "figure" : "table", box, width: 0, height: 0 });
  }

  const inGrid = (l: LineBox) => out.some((f) => (l.y0 + l.y1) / 2 >= f.box.y0 && (l.y0 + l.y1) / 2 <= f.box.y1);
  // A table carried over from the previous page can only continue above any ruled table.
  const textLines = lines.filter((l) => !inGrid(l));
  const top = Math.min(...textLines.map((l) => l.y0));
  const head = carry && out.every((f) => f.box.y0 > top) ? carry : undefined;
  for (const found of findTextTables(textLines, lineH, head)) {
    const t = up > 1 ? ((await rereadTable(pool, bmp, found, up, lineH, dark)) ?? found) : found;
    const box = withRules(t.box, hs, lineH);
    out.push({ kind: "table", box, rows: t.rows, cols: t.cols, width: box.x1 - box.x0, height: box.y1 - box.y0 });
  }

  for (const b of findFigures(ink, words, lineH, out.map((f) => f.box), content, looksLikeText)) {
    const box = claimWords(b, words, lineH * 0.5);
    out.push({ kind: "figure", box, width: 0, height: 0 });
  }

  // A table or picture inside a bigger picture is part of it.
  const regions = withoutNested(out);
  // Pictures get a crop with a small margin, clipped to the page.
  const m = Math.round(lineH * 0.4);
  for (const f of regions) {
    if (f.rows) continue;
    const box = { x0: Math.max(0, f.box.x0 - m), y0: Math.max(0, f.box.y0 - m), x1: Math.min(w, f.box.x1 + m), y1: Math.min(h, f.box.y1 + m) };
    f.box = box;
    f.image = await cropPng(bmp, box);
    f.width = Math.round(box.x1 - box.x0);
    f.height = Math.round(box.y1 - box.y0);
  }
  return { figures: regions.sort((a, b) => a.box.y0 - b.box.y0), lines };
}

/**
 * Comic page: detect speech bubbles, OCR each bubble crop on its own (art
 * blanked out, upscaled so lettering is ~30px tall), then keep confident
 * words from a whole-page pass that fall outside any bubble (captions,
 * signs, sound effects).
 */
async function readComicPage(pool: Pool, img: Blob, comicPool?: Pool, visionUrl?: string | null): Promise<Omit<OcrPageResult, "index">> {
  const [isWord, bigrams, common] = await Promise.all([loadDictionary(), loadBigrams(), loadCommonWords()]);
  const bmp = await createImageBitmap(img);
  const { width, height } = bmp;

  const page = contentBox(bmp, 4);
  const regions = findBubbles(bmp, page);
  /** Words unreadLetters found where no read had any (see below). */
  const unreadWords = new Set<WordBox>();

  /** Words turned from "50" to "so", to get a capital where they start a sentence. */
  const soWords = new Set<WordBox>();
  /** Marks read as letters and dropped as art (see OcrPageResult.art). */
  const art: WordBox[] = [];
  // Stylized's lettering is on every balloon he speaks on a page, but a short balloon can show too
  // little of it ("NOW THAT IT IS MENDED..." gave one sign, "THRT"): each
  // region's reads wait until every region has said whether its own reads show the lettering.
  const stylizedVotes: boolean[] = [];
  let invertedWaiting = regions.length;
  let invertedRelease = () => {};
  const invertedReady = new Promise<void>((done) => (invertedRelease = done));
  const crops = regions.map(async (r) => {
    const { ds, ox, oy } = r.frame;
    // Read it four ways: greyscale, thresholded to black and white, and greyscale
    // as sparse text (finds lines the block reader skips), plus greyscale enlarged
    // less (blurry low-resolution lettering sometimes reads better smaller). Each
    // read gets some words the others miss or misread, so merge them word by word.
    const big = bubbleCrop(bmp, r, r.frame, width, height);
    const grey = await big.canvas.convertToBlob({ type: "image/png" });
    binarize(big.canvas.getContext("2d")!, big.canvas.width, big.canvas.height);
    let reads: { d: Page; c: typeof big }[];
    let bw2: Blob | null = null;
    let fastClean = false;
    if (!r.inverted && !r.tinted && !r.own && !r.paleInk) {
      const greyRead = { d: await pool.recognize(grey, PSM.SINGLE_BLOCK), c: big };
      const gWords = linesFrom(greyRead.d, big.up, big.sx, big.sy).flatMap((l) => l.words);
      const meanConf = gWords.length ? gWords.reduce((s, w) => s + w.confidence, 0) / gWords.length : 0;
      const allClean =
        gWords.length >= 2 &&
        meanConf >= 90 &&
        gWords.every((w) => {
          if (w.confidence < 78 || !plausibleBox(w)) return false;
          if (SYMBOL_FOR_LETTERS.test(w.text) || /[|/\\~*@#[\]{}^_<>]/.test(w.text) || /\?$/.test(w.text)) return false;
          const c = w.text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
          if (!c || !/^[\p{L}'’-]+$/u.test(c) || !isWord(c) || restoreApostrophe(w.text)) return false;
          return c.length >= 2 || (/^[AIa]$/.test(c) && w.confidence >= 88);
        }) &&
        !hasUncoveredInk(big, gWords);
      if (allClean) {
        reads = [greyRead];
        fastClean = true;
      } else {
        const small = bubbleCrop(bmp, r, r.frame, width, height, { maxUp: 4 });
        bw2 = await big.canvas.convertToBlob({ type: "image/png" });
        const rest = await Promise.all([
          pool.recognize(bw2, PSM.SINGLE_BLOCK).then((d) => ({ d, c: big })),
          pool.recognize(grey, PSM.SPARSE_TEXT).then((d) => ({ d, c: big })),
          ...(small.up < big.up - 0.5
            ? [small.canvas.convertToBlob({ type: "image/png" }).then((b) => pool.recognize(b, PSM.SINGLE_BLOCK)).then((d) => ({ d, c: small }))]
            : []),
        ]);
        reads = [greyRead, ...rest];
      }
    } else {
      const small = bubbleCrop(bmp, r, r.frame, width, height, { maxUp: 4 });
      bw2 = await big.canvas.convertToBlob({ type: "image/png" });
      reads = await Promise.all([
        pool.recognize(grey, PSM.SINGLE_BLOCK).then((d) => ({ d, c: big })),
        pool.recognize(bw2, PSM.SINGLE_BLOCK).then((d) => ({ d, c: big })),
        pool.recognize(grey, PSM.SPARSE_TEXT).then((d) => ({ d, c: big })),
        ...(small.up < big.up - 0.5
          ? [small.canvas.convertToBlob({ type: "image/png" }).then((b) => pool.recognize(b, PSM.SINGLE_BLOCK)).then((d) => ({ d, c: small }))]
          : []),
      ]);
    }
    // Split-off bubbles show their neighbour too; keep only words centred on this one.
    const owns = (w: WordBox) => {
      if (!r.own) return true;
      const bw = r.x1 - r.x0;
      const lx = Math.floor(((w.x0 + w.x1) / 2 - ox) * ds - r.x0);
      const ly = Math.floor(((w.y0 + w.y1) / 2 - oy) * ds - r.y0);
      return lx >= 0 && ly >= 0 && lx < bw && ly < r.y1 - r.y0 && r.own[ly * bw + lx] === 1;
    };
    // Pale-coloured regions can be artwork, so they need more confident words. Bubbles
    // found by their white lettering are surer than that, but still need some confidence.
    // A contraction missing its apostrophe is kept with it put back ("HELL" read with
    // almost no confidence → "HE'LL"), and a bar read for a plain capital I becomes I;
    // linesFrom hands the filter a fresh word, so it can be changed here.
    // Words joined by an ellipsis read as one token ("Hmm...Milo's", "Sooooo...where") are no
    // dictionary word, and Tesseract reads them unsure (30-49 on a black caption),
    // so a caption box or a merge of reads dropped its whole first line. Read the
    // same way by two or more of the reads, with a real word in it, it is the lettering:
    // marks in art don't come out as the same word read after read. A long real word is the
    // same: "consequences," read at 31, 40 and 31 by three reads of a black
    // caption was dropped, and the line read "Whatever the it's wrong".
    // A W read as a bracket and a letter ("(VORRIED") is repaired in every read first, so reads
    // that misread it differently still agree on the word.
    const raw = reads.map(({ d, c }) => linesFrom(d, c.up, c.sx, c.sy).flatMap((l) => l.words));
    for (const w of raw.flat()) w.text = parenAsW(w.text, isWord) ?? jAsU(w.text, isWord) ?? w.text;
    // A slanted "!" closing the bubble, read as an S by one read and as a comma or an apostrophe
    // by two or more others ("WE FOUND THE HIDDEN TRAIL!" read "TRAILS" over "TRAIL,",
    // "TRAIL,", "TRAIL’"): it is the "!". (Mended in `keep`.)
    const bangs: WordBox[] = [];
    {
      const lasts = raw.map((ws) => ws[ws.length - 1]).filter(Boolean);
      for (const w of lasts) {
        const stem = w.text.match(/^(\p{Lu}{2,})S$/u)?.[1];
        if (!stem || !isWord(stem)) continue;
        const marks = lasts.filter((o) => o !== w && overlap(o, w) > 0.5 && new RegExp(`^${stem}[,’'/]$`, "u").test(o.text)).length;
        if (marks >= 2) bangs.push(w);
      }
    }
    const same = (t: string) => t.replace(/[‘’]/g, "'").toLowerCase();
    const sure = (w: WordBox) => {
      const parts = w.text.split(/[^\p{L}'’]+/u).filter(Boolean);
      const len = parts.length === 1 && isWord(parts[0]) ? parts[0].replace(/['’]/g, "").length : 0;
      const agree = raw.filter((ws) => ws.some((o) => same(o.text) === same(w.text) && overlap(o, w) > 0.5)).length;
      // A four-letter word needs three reads behind it: "fact," read at 28, 15 and 28 on a
      // black caption was dropped, and the whole-page read's "facet," took its place.
      // (Not a contraction read without its apostrophe: "HELL" three times over is "HE'LL".)
      if (len === 4) return agree >= 3 && !restoreApostrophe(w.text);
      const longWord = len >= 5;
      if (!longWord && (parts.length < 2 || parts.some((p) => p.replace(/['’]/g, "").length < 2) || !parts.some((p) => isWord(p)))) return false;
      return agree >= 2;
    };
    // Stylized's black balloons (A read as R, D as P or V): their words mended before the reads are
    // weighed, so "VARE," at 66 is "DARE," and is kept like any real word ("IF YOU DARE").
    // Two such words in one read show the lettering, or one a single letter from a word ("VARE"):
    // a lone word two letters from one ("FRPES", a word read short, is not "FADES")
    // shows nothing.
    // A last Y mended to D shows nothing by itself: a stray read of a dark patch ("NERY" by a
    // jacket's button) mends to a word as readily. (It still counts as one letter
    // off once another balloon shows the lettering: "YOU SHOULY KNOW".)
    const lastYOnly = (c: string, t: string) => /Y$/.test(c) && t.length === c.length && c.slice(0, -1) === t.slice(0, -1);
    const invertedSign = (w: WordBox): number => {
      const c = w.text.replace(/[^\p{L}]/gu, "");
      // A hyphened word is mended whole ("RE-ROUTEV" is "RE-ROUTED").
      const hy = w.text.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
      if (/^\p{Lu}+-\p{Lu}+$/u.test(hy) && !isWord(hy)) {
        const t = swapRA(hy, isWord);
        if (t) return [...hy].filter((ch, i) => ch !== t[i]).length === 1 ? 2 : 1;
      }
      if (showsAReadAsR(w.text, isWord) || rareRForA(w.text)) return 1;
      const t = c.length >= 4 && /^\p{Lu}+$/u.test(c) && !isWord(c) ? swapRA(c, isWord) : null;
      return t === null || lastYOnly(c, t) ? 0 : [...c].filter((ch, i) => ch !== t[i]).length === 1 ? 2 : 1;
    };
    // Or two reads spelling a word differently that mend to the same word ("PEFENPERS," and
    // "VEFENVERS," are "DEFENDERS,").
    const mendedBy = new Map<string, Set<string>>();
    for (const ws of raw)
      for (const w of ws) {
        const c = w.text.replace(/[^\p{L}]/gu, "");
        const t = c.length >= 5 && /^\p{Lu}+$/u.test(c) && !isWord(c) ? swapRA(c, isWord) : null;
        if (t) (mendedBy.get(t) ?? mendedBy.set(t, new Set()).get(t)!).add(c);
      }
    const agreed = [...mendedBy.values()].some((spellings) => spellings.size >= 2);
    const signs = r.inverted ? Math.max(agreed ? 2 : 0, ...raw.map((ws) => ws.reduce((n, w) => n + invertedSign(w), 0))) : 0;
    // A word one letter from a word that way ("THRT"), not two ("FRPES" is no "FADES"):
    // enough once another balloon on the page shows the lettering.
    const oneOff = r.inverted && raw.some((ws) => ws.some((w) => {
      const c = w.text.replace(/[^\p{L}]/gu, "");
      const t = c.length >= 4 && /^\p{Lu}+$/u.test(c) && !isWord(c) ? swapRA(c, isWord) : null;
      return t !== null && t.length === c.length && [...c].filter((ch, i) => ch !== t[i]).length === 1;
    }));
    stylizedVotes.push(signs >= 2);
    if (--invertedWaiting === 0) invertedRelease();
    await invertedReady;
    const stylized = signs >= 2 || (oneOff && stylizedVotes.some(Boolean));
    // Only a word with that lettering's own misreads (an R for an A, a P or V for a D): an N for
    // an H alone is left to the page's mending, which knows "NEEL" is "NEED" ("WE HEEL YOU").
    const mendable = (w: WordBox) => /[RPV]|Y$/.test(w.text.replace(/[^\p{L}]/gu, ""));
    // Stylized's bold lettering reads unsure, but a word two or more reads give the same once
    // mended is his word: "OLP" at 7, 32 and 0 is "OLD" ("HE FOUND AN OLD MAP").
    const mended = (t: string) => rareRForA(t) ?? swapRA(t, isWord) ?? t;
    const mendedSure = (w: WordBox) => {
      const core = w.text.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
      if (!stylized || core.length < 3 || !isWord(core)) return false;
      // (A read's box may reach over two lines and still hold the word: "PEFENPERS," over "TOO LATE,
      // DEFENDERS.")
      const holds = (o: WordBox) => overlap(o, w) > 0.5 || within(o, w) >= 0.8 * (w.x1 - w.x0) * (w.y1 - w.y0);
      const agree = raw.filter((ws) => ws.some((o) => holds(o) && same(mended(o.text)) === same(w.text) && mended(o.text) !== o.text)).length;
      return agree >= 2;
    };
    // A sound drawn out in hyphened letters ("BLA-A-A!") is no word and reads
    // unsurely, but three reads or more with its letters alike say it is lettering.
    const stutter = (w: WordBox) => {
      const m = w.text.match(/^[^\p{L}]*(\p{Lu}{2,})((?:-\p{Lu})+)[^\p{L}]*$/u);
      if (!m || !m[2].split("-").filter(Boolean).every((ch) => ch === m[1].slice(-1))) return false;
      // (Its closing "!" may be read as an S: "BLA-A-AS".)
      const key = w.text.replace(/[^\p{L}]/gu, "");
      const alike = (o: WordBox) => [key, key + "S"].includes(o.text.replace(/[^\p{L}]/gu, ""));
      return raw.filter((ws) => ws.some((o) => alike(o) && overlap(o, w) > 0.5)).length >= 3;
    };
    // A short word one read has unsurely where two other reads or more have only some of its
    // letters, in capitals ("N", "NN" for the "IN" of "ONE MAN IN PARTICULAR"):
    // those reads saw lettering there too, and lost a letter of it. Only in a line of words
    // read surely, though, not alone in the art ("THE HE" on a skyscraper).
    const partlySeen = (w: WordBox) => {
      const t = w.text.replace(/[^\p{L}]/gu, "");
      if (!/^\p{Lu}{2,3}$/u.test(t) || !isWord(t)) return false;
      const part = (o: WordBox) => {
        const u = o.text.replace(/[^\p{L}]/gu, "");
        return /^\p{Lu}+$/u.test(u) && u !== t && !isWord(u) && [...u].every((ch) => t.includes(ch)) && overlap(o, w) > 0.5;
      };
      const h = w.y1 - w.y0, cy = (w.y0 + w.y1) / 2;
      const inLine = raw.some((ws) => ws.some((o) => o.confidence >= 80 && /\p{L}{2}/u.test(o.text) && overlap(o, w) === 0 &&
        Math.abs((o.y0 + o.y1) / 2 - cy) < 0.6 * h && Math.max(o.x0 - w.x1, w.x0 - o.x1) < 3 * h));
      return inLine && raw.filter((ws) => !ws.includes(w) && ws.some(part)).length >= 2;
    };
    // A lone digit one read made of a mark another read has inside a word ("4" for the "!" of
    // "DYLAN!") or that two other reads have as the bubble's outline ("/", "\\") is no word
    // ("DYLAN! 4 HELP", "4 WELCOME TO CABIN FOUR").
    const strayDigit = (w: WordBox) => {
      if (!/^\p{N}$/u.test(w.text)) return false;
      const area = (w.x1 - w.x0) * (w.y1 - w.y0);
      const others = raw.filter((ws) => !ws.includes(w));
      // (Not a read that has a mark of its own there too: its word's box only ran over it, "AFTER I
      // BEAT" with an "I" read "1".)
      return others.some((ws) => ws.some((o) => /\p{L}{2}/u.test(o.text) && within(o, w) >= 0.8 * area) &&
          !ws.some((o) => !/\p{L}{2}/u.test(o.text) && within(o, w) >= 0.5 * area)) ||
        others.filter((ws) => ws.some((o) => /^[/\\|]+$/.test(o.text) && overlap(o, w) > 0.5)).length >= 2;
    };
    // A scrap of two letters or fewer on the bubble's outline: reads unsure, on a line other reads
    // give as dashes ("———"), or narrower than a letter ("VA NO PROBLEM. ... RIGHT? BY").
    const outlineScrap = (w: WordBox) => {
      const letters = w.text.replace(/[^\p{L}]/gu, "");
      if (!letters || letters.length > 2 || w.confidence >= 75) return false;
      const h = w.y1 - w.y0;
      if (letters.length === 2 && !/I/.test(letters) && !isWord(letters) && w.x1 - w.x0 < 0.6 * h) return true;
      const level = (o: WordBox) => Math.min(o.y1, w.y1) - Math.max(o.y0, w.y0) > 0.5 * Math.min(h, o.y1 - o.y0);
      return w.confidence < 50 && raw.filter((ws) => ws.some((o) => /[—–]{2}/.test(o.text) && level(o))).length >= 2;
    };
    const keep = (w: WordBox) => {
      if (strayDigit(w) || outlineScrap(w)) return false;
      if (stylized && mendable(w)) w.text = rareRForA(w.text) ?? swapRA(w.text, isWord) ?? w.text;
      w.text = parenAsW(w.text, isWord) ?? jAsU(w.text, isWord) ?? barAsI(w.text, isWord, w.confidence) ?? narrowAsI(w) ?? w.text;
      // A lone bold I read as a T by most reads, narrower than a T, where another read has the "I"
      // ("AND T DIDN'T").
      if (/^T$/.test(w.text) && w.x1 - w.x0 < 0.6 * (w.y1 - w.y0) && raw.some((ws) => !ws.includes(w) && ws.some((o) => o.text === "I" && overlap(o, w) > 0.5))) w.text = "I";
      // A slanted bold I read as a slash: "/S" is "IS" ("THIS /S AN EMERGENCY").
      const slashed = w.text.match(/^\/(\p{Lu}+)([^\p{L}]*)$/u);
      if (slashed && isWord("I" + slashed[1]) && !isWord(slashed[1])) w.text = "I" + slashed[1] + slashed[2];
      // An A beside a dark balloon's outline read as its left stroke: "\\RE" is "ARE";
      // not before one letter, a stroke of art and a letter ("\\N" by a teddy's eye).
      const stroked = w.text.match(/^\\(\p{Lu}{2,})([^\p{L}]*)$/u);
      if (stroked && isWord("A" + stroked[1])) w.text = "A" + stroked[1] + stroked[2];
      if (bangs.some((b) => b.text === w.text && overlap(b, w) > 0.5)) w.text = w.text.slice(0, -1) + "!";
      // A slanted capital I read surely as a slash ("/ do not!") stays until
      // the words around it are known: see slantAsSlash below.
      // Only right before a word on its line: a slash out at the bubble's edge is its outline
      // (one page got "idea. I Eleanor" from one).
      if (w.text === "/" && w.confidence >= 80) {
        const h = w.y1 - w.y0;
        // A word space away at most, and as tall as that word: the bubble's edge or tail stands
        // further off or taller ("I Maybe that's what...", "I Yeah, but...").
        const before = raw.some((ws) =>
          ws.some((o) => {
            const oh = o.y1 - o.y0;
            return /\p{L}{2}/u.test(o.text) && Math.abs((o.y0 + o.y1) / 2 - (w.y0 + w.y1) / 2) < 0.5 * h && o.x0 - w.x1 >= 0 && o.x0 - w.x1 <= 0.6 * h && h >= 0.75 * oh && h <= 1.3 * oh;
          }),
        );
        return before && plausibleBox(w) && owns(w);
      }
      // Agreed on, it counts as read surely from here on (later steps drop unsure words).
      if (mendedSure(w) || stutter(w) || partlySeen(w)) w.confidence = Math.max(w.confidence, 60);
      else if (!keepWord(w, r.inverted ? 45 : r.tinted || r.paleInk ? 60 : 25) && !(sure(w) && keepWord(w, 25))) {
        // A piece of a word with letters read as a symbol ("w¢" of "would") is set aside, not
        // merged with the other reads: secondLook reads it again with the word beside it.
        if (SYMBOL_FOR_LETTERS.test(w.text) && /\p{L}/u.test(w.text) && w.confidence >= 50 && plausibleBox(w) && owns(w)) asidePieces.push(w);
        const fixed = restoreApostrophe(w.text);
        if (!fixed) return false;
        w.text = fixed;
      }
      return plausibleBox(w) && owns(w);
    };
    const asidePieces: WordBox[] = [];
    // The read the others are merged into: the one with the most of the bubble read surely as real
    // words, not the one surest of what little it read. The sparse read often reads fewer words
    // more surely (one comic: "E" for "WHEN", "STI" for "STILL", lines dropped) and was taken first.
    const coreOf = (w: WordBox) => w.text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    const readWords = new Map(reads.map((rd) => [rd, linesFrom(rd.d, rd.c.up, rd.c.sx, rd.c.sy).flatMap((l) => l.words)]));
    // A name ("ZYLAR") is no dictionary word, but two or more reads reading it the same say it is
    // a word: otherwise a read that split it into a word and a letter ("PER Y.") scored higher.
    // By its letters: "GREENFI/ELD," read alike three times is the place name.
    const lettersKey = (w: WordBox) => w.text.replace(/[^\p{L}]/gu, "");
    const readsWith = new Map<string, number>();
    for (const ws of readWords.values()) for (const t of new Set(ws.map(lettersKey))) readsWith.set(t, (readsWith.get(t) ?? 0) + 1);
    const wordLetters = (rd: (typeof reads)[number]) =>
      readWords.get(rd)!.reduce((sum, w) => {
        const core = coreOf(w);
        const key = lettersKey(w);
        if (/^[\p{L}'’.…-]+$/u.test(core) && isWord(core)) return sum + key.length * (w.confidence / 100);
        // A name of capitals two or more reads have alike.
        return sum + (key.length >= 3 && /^\p{Lu}+$/u.test(key) && readsWith.get(key)! >= 2 ? key.length * (w.confidence / 100) : 0);
      }, 0);
    const scores = new Map(reads.map((rd) => [rd, wordLetters(rd)]));
    // Surest first, as before, unless that read has clearly less of the bubble than another.
    reads.sort((a, b) => (b.d.confidence ?? 0) - (a.d.confidence ?? 0));
    const fullest = [...reads].sort((a, b) => scores.get(b)! - scores.get(a)!)[0];
    // The rules below marked (caps) were made for lettering in capitals (graphic
    // novels) and checked on whole books of it; lettering in small letters (novels) reads as before.
    const regionLetters = raw.flat().map((w) => w.text).join("").replace(/[^\p{L}]/gu, "");
    // (A scrap of art read "A NY" is no lettering in capitals: words of three letters or more count.)
    const longWords = raw.flat().filter((w) => w.text.replace(/[^\p{L}]/gu, "").length >= 3).length;
    const caps = longWords >= (fastClean ? 1 : 4) && regionLetters.length >= 6 && regionLetters.replace(/[^\p{Lu}]/gu, "").length / regionLetters.length >= 0.75;
    // (caps)
    // In light lettering on dark, only when the surest read lost whole words, not a few letters:
    // the boxes of the surest read there serve the close-up reads better ("LATER THAT DAY" on
    // came out "PAY" from the fuller read's boxes); a sparse read of two words of
    // eight in a black balloon is no read to merge into.
    const count = (rd: (typeof reads)[number]) => readWords.get(rd)!.length;
    if (caps && (!r.inverted || count(fullest) >= 1.5 * count(reads[0])) && scores.get(reads[0])! < 0.85 * scores.get(fullest)!) reads.unshift(...reads.splice(reads.indexOf(fullest), 1));
    const lineSet = ({ d, c }: (typeof reads)[number]) => linesFrom(d, c.up, c.sx, c.sy, keep);
    let lines = lineSet(reads[0]);
    for (const other of reads.slice(1)) lines = mergeReads(lines, lineSet(other), isWord, (w) => sure(w) || mendedSure(w), caps);
    // Light lettering on dark/coloured fills often has glow or JPEG haloing that defeats global
    // Otsu thresholding: run one pass with Tesseract's built-in Sauvola local adaptive thresholding
    // (thresholding_method=1) as a gap-fill only — never overwriting already-found words or
    // altering the primary read votes.
    if (r.inverted && lines.length > 0) {
      const sv = await pool.recognize(grey, PSM.SINGLE_BLOCK, { thresholding_method: "1" });
      const have = lines.flatMap((l) => l.words);
      for (const o of linesFrom(sv, big.up, big.sx, big.sy).flatMap((l) => l.words)) {
        if (stylized && mendable(o)) o.text = rareRForA(o.text) ?? swapRA(o.text, isWord) ?? o.text;
        o.text = parenAsW(o.text, isWord) ?? jAsU(o.text, isWord) ?? barAsI(o.text, isWord, o.confidence) ?? narrowAsI(o) ?? o.text;
        const c = coreOf(o);
        if (c.length < 3 || !/^[\p{L}'’-]+$/u.test(c) || !isWord(c) || (caps && /\p{Ll}/u.test(c))) continue;
        if (!plausibleBox(o) || !owns(o)) continue;
        const echoed = c.length >= 6 && raw.some((ws) => ws.some((x) => overlap(x, o) > 0.5 && same(stylized ? mended(x.text) : x.text) === same(o.text)));
        if (o.confidence < 60 && !echoed) continue;
        const area = (o.x1 - o.x0) * (o.y1 - o.y0);
        if (have.some((w) => overlap(w, o) > 0.1 || within(o, w) > area * 0.5)) continue;
        if (echoed) o.confidence = Math.max(o.confidence, 60);
        const cy = (o.y0 + o.y1) / 2;
        const oh = o.y1 - o.y0;
        const line = lines.find((l) => cy >= l.y0 && cy <= l.y1 && (!caps || l.words.some((w) => Math.abs((w.y0 + w.y1) / 2 - cy) < 0.5 * Math.min(oh, w.y1 - w.y0))));
        if (line) {
          line.words.push(o);
          line.words.sort((p, q) => p.x0 - q.x0);
          line.x0 = Math.min(line.x0, o.x0);
          line.x1 = Math.max(line.x1, o.x1);
        } else {
          lines.push({ words: [o], x0: o.x0, y0: o.y0, x1: o.x1, y1: o.y1 });
        }
        have.push(o);
      }
    }
    // A word some reads have in two pieces and others whole can come out twice, each piece taking
    // the whole word ("WHETHER WHETHER YOU SURVIVE": "WHE" "THER" twice, "WHETHER"
    // twice). Side by side, the same word, and one read's box of it spans both: one word.
    for (const l of lines)
      l.words = l.words.filter((w, i) => {
        const next = l.words[i + 1];
        if (!next || next.text !== w.text || !/\p{L}{2}/u.test(w.text)) return true;
        const x0 = Math.min(w.x0, next.x0);
        const x1 = Math.max(w.x1, next.x1);
        const h = Math.min(w.y1 - w.y0, next.y1 - next.y0);
        const whole = raw.some((ws) => ws.some((o) => o.text === w.text && o.x0 <= x0 + 0.2 * h && o.x1 >= x1 - 0.2 * h && o.x1 - o.x0 <= x1 - x0 + 0.4 * h));
        if (whole) Object.assign(next, { x0, x1, y0: Math.min(w.y0, next.y0), y1: Math.max(w.y1, next.y1), confidence: Math.max(w.confidence, next.confidence) });
        return !whole;
      });
    // A few words, every one unsure and no two reads alike on any: texture read as letters ("PTT LIE"
    // from ice, other reads "PNT Ld", "Pi Ls").
    {
      const kept = lines.flatMap((l) => l.words);
      // By letters only: a sound with marks round it read "#SOB¢", "7SOB¢" and "SOB §" is alike.
      const key = (t: string) => t.replace(/[^\p{L}]/gu, "").toLowerCase();
      const alike = (w: WordBox) => raw.filter((ws) => ws.some((o) => key(o.text) === key(w.text) && overlap(o, w) > 0.3)).length >= 2;
      // (Marks and lone letters beside them, "[A", count for nothing either way.)
      const wordy = kept.filter((w) => /\p{L}{2}/u.test(w.text));
      if (wordy.length && kept.length <= 4 && wordy.every((w) => w.confidence < 60 && !alike(w))) lines = [];
    }
    const extraAlts: WordBox[] = [];
    // Optional comic-trained int8 model (public/tessdata/comic/eng.traineddata.gz, when present):
    // runs after stock + Sauvola + texture rejection to fill missed words, repair unsure non-words
    // or low-confidence misreads, and upgrade punctuation/possessives without resurrecting art scraps.
    if (comicPool && !fastClean && bw2 && lines.length > 0) {
      const [cm1, cm2] = await Promise.all([
        comicPool.recognize(grey, PSM.SINGLE_BLOCK),
        comicPool.recognize(bw2, PSM.SINGLE_BLOCK),
      ]);
      const cmWords = [...linesFrom(cm1, big.up, big.sx, big.sy), ...linesFrom(cm2, big.up, big.sx, big.sy)]
        .flatMap((l) => l.words)
        .sort((a, b) => b.confidence - a.confidence);
      const have = lines.flatMap((l) => l.words);
      for (const o of cmWords) {
        if (stylized && mendable(o)) o.text = rareRForA(o.text) ?? swapRA(o.text, isWord) ?? o.text;
        o.text = parenAsW(o.text, isWord) ?? jAsU(o.text, isWord) ?? barAsI(o.text, isWord, o.confidence) ?? narrowAsI(o) ?? o.text;
        const c = coreOf(o);
        if (c.length < 2 || !/^[\p{L}'’-]+$/u.test(c) || !isWord(c) || (caps && /\p{Ll}/u.test(c))) continue;
        if (!plausibleBox(o) || !owns(o)) continue;
        extraAlts.push({ ...o });
        const hit = have.find((w) => overlap(w, o) > 0.5);
        if (hit) {
          const hc = coreOf(hit);
          if (hc.toLowerCase() === c.toLowerCase() && hit.text.endsWith("?") && o.text.endsWith("!") && o.confidence >= 75) {
            hit.text = hit.text.slice(0, -1) + "!";
          } else if (c.toLowerCase() === hc.toLowerCase() + "'s" || c.toLowerCase() === hc.toLowerCase() + "’s") {
            if (o.confidence >= 70) hit.text = o.text;
          } else if (c.length >= 4 && !isWord(hc) && hit.confidence < 80 && o.confidence >= 80) {
            hit.text = o.text;
            hit.confidence = o.confidence;
          } else if (c.length >= 3 && hit.confidence < 65 && o.confidence >= hit.confidence + 20 && o.confidence >= 82 && (c.length >= hc.length || stylized)) {
            hit.text = o.text;
            hit.confidence = o.confidence;
          }
          continue;
        }
        if (c.length < 3 || have.filter((w) => coreOf(w).length >= 3 && w.confidence >= 70).length < 2) continue;
        const echoed = c.length >= 5 && raw.some((ws) => ws.some((x) => overlap(x, o) > 0.5 && same(stylized ? mended(x.text) : x.text) === same(o.text)));
        if (o.confidence < 75 && !echoed) continue;
        const area = (o.x1 - o.x0) * (o.y1 - o.y0);
        if (have.some((w) => overlap(w, o) > 0.1 || within(o, w) > area * 0.5)) continue;
        const cy = (o.y0 + o.y1) / 2;
        const oh = o.y1 - o.y0;
        const line = lines.find((l) => cy >= l.y0 && cy <= l.y1 && (!caps || l.words.some((w) => Math.abs((w.y0 + w.y1) / 2 - cy) < 0.5 * Math.min(oh, w.y1 - w.y0))));
        if (line) {
          line.words.push(o);
          line.words.sort((p, q) => p.x0 - q.x0);
          line.x0 = Math.min(line.x0, o.x0);
          line.x1 = Math.max(line.x1, o.x1);
        } else {
          lines.push({ words: [o], x0: o.x0, y0: o.y0, x1: o.x1, y1: o.y1 });
        }
        have.push(o);
      }
    }
    // A word whose front (or end) every kept read lost to a misread piece beside it, where another
    // read's piece there makes it whole: "OFS" "TROY", one read "DES]" "TROY" ("TO DESTROY HIM.",
    // the bold italic DES read as OFS). The piece and the word touch, the whole is a real
    // word of six letters or more, and the kept piece is no word. (caps)
    for (const l of caps ? lines : [])
      for (let i = 0; i + 1 < l.words.length; i++) {
        const [a, b] = [l.words[i], l.words[i + 1]];
        const h = Math.min(a.y1 - a.y0, b.y1 - b.y0);
        if (b.x0 - a.x1 > 0.3 * h || Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) < 0.5 * h) continue;
        const plain = (t: string) => t.replace(/[^\p{L}'’]/gu, "");
        const pieceFirst = !isWord(plain(a.text)) && isWord(plain(b.text));
        if (!pieceFirst && !(isWord(plain(a.text)) && !isWord(plain(b.text)))) continue;
        const [piece, word] = pieceFirst ? [a, b] : [b, a];
        const whole = raw
          .flat()
          .filter((o) => o.text !== piece.text && overlap(o, piece) > 0.3 && /\p{L}/u.test(o.text))
          .map((o) => (pieceFirst ? plain(o.text) + plain(word.text) : plain(word.text) + plain(o.text)))
          .find((t) => t.replace(/['’]/g, "").length >= 6 && isWord(t));
        if (!whole) continue;
        const lead = a.text.match(/^[^\p{L}]*/u)![0];
        const trail = b.text.match(/[^\p{L}'’]*$/u)![0];
        l.words.splice(i, 2, { text: lead + whole + trail, confidence: word.confidence, x0: a.x0, y0: Math.min(word.y0, piece.y1 - (word.y1 - word.y0)), x1: b.x1, y1: word.y1 });
      }
    // A gap where no word was kept, but two or more reads saw letters, and one of them read a real
    // word of four letters or more there: that word, though read too unsurely to add on its own
    // ("AFRAID" at 53, where the others read "RFRA" and "RERPID"). (caps)
    if (caps) {
      const kept = lines.flatMap((l) => l.words);
      const free = (o: WordBox) => !kept.some((w) => overlap(w, o) > 0.1 || within(o, w) > 0.5 * (o.x1 - o.x0) * (o.y1 - o.y0));
      // Or a real word three reads have letter for letter, however unsure ("BUT" at 0 three times on
      // its own line over "IT'S TIME TO" in a black balloon).
      const readAlike = (o: WordBox) => raw.filter((ws) => ws.some((x) => x.text === o.text && overlap(x, o) > 0.5)).length;
      const gapWords = raw
        .flat()
        .filter((o) => {
          const c = o.text.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
          return ((o.confidence >= 45 && c.length >= 4) || readAlike(o) >= 3) && /^[\p{Lu}'’-]+$/u.test(c) && isWord(c) && free(o);
        })
        .sort((a, b) => b.confidence - a.confidence);
      for (const o of gapWords) {
        if (!free(o) || raw.filter((ws) => ws.some((x) => overlap(x, o) > 0.3 && /\p{L}{2}/u.test(x.text))).length < 2) continue;
        const oh = o.y1 - o.y0;
        const line = lines.find((l) => l.words.some((w) => Math.abs((w.y0 + w.y1) / 2 - (o.y0 + o.y1) / 2) < 0.5 * Math.min(oh, w.y1 - w.y0)));
        if (!line) {
          if (readAlike(o) < 3) continue;
          lines.push({ words: [o], x0: o.x0, y0: o.y0, x1: o.x1, y1: o.y1 });
          lines.sort((p, q) => p.y0 - q.y0);
          kept.push(o);
          continue;
        }
        line.words.push(o);
        line.words.sort((p, q) => p.x0 - q.x0);
        line.x0 = Math.min(line.x0, o.x0);
        line.x1 = Math.max(line.x1, o.x1);
        kept.push(o);
      }
    }
    // A non-word kept where another read had a real word a letter or two off, read too unsurely to
    // keep on its own ("WRL" at 57, "WILL" at 23), is that word. (caps)
    for (const l of caps ? lines : [])
      for (const w of l.words) {
        const c = w.text.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
        // Only an unsure one: a name read surely ("BAXTER") is no "GROVE".
        if (c.length < 3 || isWord(c) || w.confidence >= 70) continue;
        // Or a word once this lettering's usual slips are mended: "DIR" at 48 where another read
        // had "OID." for "DID.".
        const mended = (o: WordBox) => correctWord(o.text.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ""), isWord);
        const near = raw
          .flat()
          .filter((o) => {
            const oc = mended(o);
            return overlap(o, w) > 0.3 && oc.length >= 3 && /^[\p{L}'’]+$/u.test(oc) && isWord(oc) && editDistance(oc.toLowerCase(), c.toLowerCase()) <= 2;
          })
          .sort((a, b) => b.confidence - a.confidence)[0];
        if (near) w.text = w.text.replace(c, mended(near));
      }

    // A coloured patch can be art (a highlight on hair, an eye): lettering sits inside its box
    // with room round it, so a word filling the patch to two of its edges was read off the art
    // ("of" on a character's hair). And a lone word read unsurely there is art too ("walk"
    // off an eye): a caption is several words, or read surely.
    if (r.tinted || r.paleInk) {
      const R = { x0: r.x0 / ds + ox, y0: r.y0 / ds + oy, x1: r.x1 / ds + ox, y1: r.y1 / ds + oy };
      const edges = (w: WordBox) =>
        [Math.abs(w.x0 - R.x0), Math.abs(w.y0 - R.y0), Math.abs(R.x1 - w.x1), Math.abs(R.y1 - w.y1)].filter((d) => d <= 1.5).length;
      for (const l of lines) l.words = l.words.filter((w) => edges(w) < 2);
      lines = lines.filter((l) => l.words.length);
      const all = lines.flatMap((l) => l.words);
      if (all.length === 1 && all[0].confidence < 60) lines = [];
    }
    // A lone non-word read unsurely, and differently by every read, is a sound effect drawn in
    // the art or a mark, not lettering: "TREMBLE" drawn over the art read "TR,",
    // "TR," and "Tet.", and a tap on it said "Tet". Lettering reads the same letters read after
    // read, give or take its punctuation ("WOO-+HOO!", "WOO-HOO/", "WOO-HOO!"). Likewise a short
    // one alone on a line of a box ("Ld" off the strip of coloured tiles over a caption).
    const lettersOf = (t: string) => t.replace(/[^\p{L}]/gu, "").toLowerCase();
    const unsureMark = (w: WordBox) =>
      w.confidence < 60 && !isWord(w.text) && raw.filter((ws) => ws.some((o) => lettersOf(o.text) === lettersOf(w.text))).length < 2;
    const lone = lines.flatMap((l) => l.words);
    if (lone.length === 1 && unsureMark(lone[0])) lines = [];
    // A region's only word, even a real one, read unsurely by one read alone: the others read
    // something else there ("Lie" at 39 against "LiF", "Lice" in a sliver of a bubble).
    else if (caps && lone.length === 1 && lone[0].confidence < 60 && raw.filter((ws) => ws.some((o) => lettersOf(o.text) === lettersOf(lone[0].text))).length < 2) lines = [];
    lines = lines.filter((l) => !(l.words.length === 1 && lettersOf(l.words[0].text).length <= 3 && unsureMark(l.words[0])));
    // Any word read very unsurely (under 30) by one read alone, its letters in no other read, is
    // what that read made of the art or of lettering the others read differently: "KUNDPREDTH" (27),
    // "ernest" (26, over "happened?"). The page reads may have it.
    for (const l of caps ? lines : []) l.words = l.words.filter((w) => !(w.confidence < 30 && raw.filter((ws) => ws.some((o) => lettersOf(o.text) === lettersOf(w.text))).length < 2));
    // An unsure non-word alone on its line, its box twice as tall as the lettering or more, spans
    // lines: art or a stray mark, not a word ("ATTN" at 34 over "--BUT I" and "WISH"). (caps)
    if (caps) {
      const hs = lines.flatMap((l) => l.words.map((w) => w.y1 - w.y0)).sort((a, b) => a - b);
      const mid = hs[Math.floor(hs.length / 2)] ?? 0;
      lines = lines.filter((l) => !(l.words.length === 1 && l.words[0].confidence < 50 && !isWord(l.words[0].text) && l.words[0].y1 - l.words[0].y0 > 2 * mid));
    }
    // A small "i" on its own is no English word (the word is "I"), unless read surely ("What i"
    // over "happened?").
    // A dollar sign in a small-letter word is its s, when that makes a word ("lunch i$ ready"):
    // not a lone "i" to drop.
    for (const l of lines)
      for (const w of l.words) {
        const s = w.text.replace(/\$/g, "s");
        if (s !== w.text && /\p{Ll}/u.test(w.text) && isWord(s.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ""))) w.text = s;
      }
    for (const l of lines) l.words = l.words.filter((w) => !(/^[^\p{L}]*i[^\p{L}]*$/u.test(w.text) && w.confidence < 85));
    lines = lines.filter((l) => l.words.length);
    // Lettering no read made a word of: a short last line ("UP." under "PARTNERED"),
    // read by none of the four reads. Letter-sized ink in the bubble's crop that no word's box
    // covers, on a row of its own, is read again on its own as one line; a sure real word is kept.
    const unread = caps ? await unreadLetters(pool, big, lines, raw.flat(), isWord) : [];
    for (const u of unread.flatMap((l) => l.words)) unreadWords.add(u);
    lines.push(...unread);
    // Did OCR see lettering here at all (even unreadable), or is this a pale patch of art?
    const sawText = reads.some(({ d }) => (d.text ?? "").replace(/[^\p{L}]/gu, "").length >= 3);
    // Any read, before merging picks the best spelling: does this lettering's D read as P?
    const dAsP = reads.some(({ d }) => (d.text ?? "").split(/\s+/).some((t) => showsDReadAsP(t, isWord)));
    // The words that show it ("SPERK", "SERRCH"): one four-letter word alone is not enough, as a word
    // cut off at a bubble's edge can mend into another real word.
    const aAsRWords = [...new Set(reads.flatMap(({ d }) => (d.text ?? "").split(/\s+/).filter((t) => showsAReadAsR(t, isWord)).map((t) => t.replace(/[^\p{L}]/gu, ""))))];
    // Is a page point inside the bubble's shape, not just its box? A box round a big bubble
    // takes in art past its curved edge ("NAME" read off a raised hand).
    // At least 40% of the word: carving can round a bubble's shape off through its
    // outermost lettering ("HAHA," on its top line is half in), while art past the
    // edge is mostly out ("NAME", a fifth in).
    const inShape = (w: WordBox) => {
      const bw = r.x1 - r.x0;
      const at = (x: number, y: number) => {
        const lx = Math.floor((x - ox) * ds - r.x0);
        const ly = Math.floor((y - oy) * ds - r.y0);
        return lx < 0 || ly < 0 || lx >= bw || ly >= r.y1 - r.y0 || r.exterior[ly * bw + lx] !== 1;
      };
      let k = 0;
      for (let i = 0; i < 5; i++) for (let j = 0; j < 3; j++) if (at(w.x0 + ((w.x1 - w.x0) * (i + 0.5)) / 5, w.y0 + ((w.y1 - w.y0) * (j + 0.5)) / 3)) k++;
      return k >= 6;
    };
    // A real word against a longer real word it is the start or the end of, when two or more reads
    // agree on the longer one: the short read lost letters. "SEE IT...." came back
    // "IT...." twice (at 51 and 54) and "I...." once (at 81), and the surer "I...." won.
    {
      const lettersIn = (t: string) => t.replace(/[^\p{L}'’]/gu, "");
      for (const l of lines)
        for (const w of l.words) {
          const mine = lettersIn(w.text).toLowerCase();
          if (!mine || !isWord(mine)) continue;
          const tally = new Map<string, { n: number; word: WordBox; text: string }>();
          for (const ws of raw) {
            const o = ws.find((x) => overlap(x, w) > 0.5 && x.confidence >= 45);
            if (!o) continue;
            // As it would be kept: a bold I read "IT" in a box too narrow for two letters is "I".
            const text = narrowAsI(o) ?? o.text;
            const seen = tally.get(same(text)) ?? { n: 0, word: o, text };
            tally.set(same(text), { ...seen, n: seen.n + 1 });
          }
          const own = tally.get(same(w.text))?.n ?? 0;
          const longer = [...tally.values()].find(({ n, text }) => {
            const t = lettersIn(text).toLowerCase();
            return n >= 2 && n > own && t.length > mine.length && (t.startsWith(mine) || t.endsWith(mine)) && /^[^\p{L}]*[\p{L}'’]+[^\p{L}]*$/u.test(text) && isWord(t);
          });
          if (longer) w.text = longer.text;
        }
    }
    // A mark a quarter the height of the lettering, read as a letter or a digit, is no word: the
    // "2" in "BREAK 2 CAMP AT ONCE" was a speck 3 px tall between lines 12 px tall.
    const tall = median(lines.flatMap((l) => l.words.filter((w) => w.text.replace(/[^\p{L}\p{N}]/gu, "").length >= 3).map((w) => w.y1 - w.y0)));
    if (tall > 0) {
      for (const l of lines) l.words = l.words.filter((w) => w.text.replace(/[^\p{L}\p{N}]/gu, "").length > 2 || !/[\p{L}\p{N}]/u.test(w.text) || w.y1 - w.y0 >= 0.4 * tall);
      // Nor is a bar several lines tall an "I": the bubble's own edge ("Only I the judges").
      for (const l of lines) l.words = l.words.filter((w) => !/^[^\p{L}\p{N}]*I[^\p{L}\p{N}]*$/u.test(w.text) || w.y1 - w.y0 <= 2.2 * tall);
      // Nor a bar under two-thirds of the lettering's height: a capital I is as tall as the capitals
      // ("YOU'VE ALREADY I BEEN GONE", a 5 px tick beside 11 px lettering).
      if (caps) for (const l of lines) l.words = l.words.filter((w) => !/^[^\p{L}\p{N}]*I[^\p{L}\p{N}]*$/u.test(w.text) || w.y1 - w.y0 >= 0.65 * tall);
      lines = lines.filter((l) => l.words.length);
    }
    // A bubble's outline or tail at its left or right edge, read as a lone "I" or "A" at the end of a
    // line: "BACK I TO MY FAMILY" (a bar on the edge a little taller than the line),
    // "GOING TO A BE LATE" (the tail's root, a line's width from the words). An "I" level
    // with the word beside it, or an "A" a word space from it, is lettering. (caps)
    if (caps) {
      const [ex0, ex1] = [r.x0 / ds + ox, r.x1 / ds + ox];
      const all = lines.flatMap((l) => l.words);
      for (const l of lines)
        l.words = l.words.filter((w) => {
          const core = w.text.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
          if (core !== "I" && core !== "A") return true;
          const h = w.y1 - w.y0;
          const cx = (w.x0 + w.x1) / 2;
          // The words level with it, on its line or a line read apart.
          const row = all.filter((o) => o !== w && Math.min(o.y1, w.y1) - Math.max(o.y0, w.y0) > 0.5 * Math.min(h, o.y1 - o.y0) && /\p{L}/u.test(o.text));
          const left = row.filter((o) => o.x1 <= cx).sort((p, q) => q.x1 - p.x1)[0];
          const right = row.filter((o) => o.x0 >= cx).sort((p, q) => p.x0 - q.x0)[0];
          // Touching the edge: its outer side within a few pixels of the bubble's.
          if (Math.min(Math.abs(w.x0 - ex0), Math.abs(w.x1 - ex1)) > Math.max(3, 0.25 * h) || (left && right) || (!left && !right)) return true;
          const o = (left ?? right)!;
          const lettering = core === "I" ? Math.abs(o.y0 - w.y0) <= 0.15 * h && Math.abs(o.y1 - w.y1) <= 0.15 * h && w.x1 - w.x0 >= 0.35 * h : Math.max(o.x0 - w.x1, w.x0 - o.x1) <= 1.5 * h;
          if (!lettering) art.push(w);
          return lettering;
        });
      lines = lines.filter((l) => l.words.length);
    }
    // "I guess..." read "lguess...": the bubble's first word, a real word in
    // small letters where a sentence starts, that two or more reads have with an l or I stuck to
    // its front. That is the word "I" before it.
    {
      const top = [...lines].sort((p, q) => p.y0 - q.y0)[0];
      const first = top && [...top.words].sort((p, q) => p.x0 - q.x0)[0];
      const bare = (t: string) => t.replace(/[^\p{L}'’]/gu, "");
      if (first && /^\p{Ll}/u.test(first.text) && bare(first.text).length >= 3 && isWord(bare(first.text))) {
        const glued = raw.flatMap((ws) => ws.filter((o) => overlap(o, first) > 0.4 && /^[lI]/.test(bare(o.text)) && bare(o.text).slice(1) === bare(first.text)));
        if (glued.length >= 2) {
          const h = first.y1 - first.y0;
          const x0 = Math.min(first.x0, ...glued.map((o) => o.x0));
          const bar: WordBox = { text: "I", confidence: Math.max(...glued.map((o) => o.confidence)), x0, y0: first.y0, x1: x0 + h * 0.5, y1: first.y1 };
          first.x0 = Math.max(first.x0, bar.x1 + h * 0.1);
          top.words.unshift(bar);
          top.x0 = Math.min(top.x0, x0);
        }
      }
    }
    // A word one read alone had, lying outside the bubble's shape, is a cut-off neighbour's
    // lettering inside the box ("RA" of "RACE?" beside "DIVE-BOMBED"). (caps)
    if (caps) {
      for (const l of lines) l.words = l.words.filter((w) => inShape(w) || raw.filter((ws) => ws.some((o) => overlap(o, w) > 0.3 && lettersOf(o.text) === lettersOf(w.text))).length >= 2);
      lines = lines.filter((l) => l.words.length);
    }
    // "so" read as "50" by some reads and "$0" by another.
    for (const l of lines)
      for (const w of l.words) {
        const so = soAsFifty(w.text, raw.flatMap((ws) => ws.filter((o) => overlap(o, w) > 0.5).map((o) => o.text)));
        if (so) {
          w.text = so;
          soWords.add(w);
        }
      }
    // A black balloon found by its white lettering is read only when lettered in capitals (Stylized's).
    // A novel's black captions in small letters it found with their ends clipped
    // ("Dig deep. Foe" for "Focus."); those read as before, from the whole-page reads.
    if ((r.blackFill || r.greyFill) && !caps) return { region: { x0: r.x0 / ds + ox, y0: r.y0 / ds + oy, x1: r.x1 / ds + ox, y1: r.y1 / ds + oy }, lines: [] as typeof lines, sawText: false, dAsP: false, aAsRWords: [] as string[], inShape, caps, pieces: [] as WordBox[], raw: [] as typeof raw, alts: [] as WordBox[], stylized: false, inverted: Boolean(r.inverted), paleInk: Boolean(r.paleInk), owns, dropped: true };
    return { region: { x0: r.x0 / ds + ox, y0: r.y0 / ds + oy, x1: r.x1 / ds + ox, y1: r.y1 / ds + oy }, lines, sawText, dAsP, aAsRWords, inShape, caps, pieces: asidePieces, raw, alts: extraAlts, stylized, inverted: Boolean(r.inverted), paleInk: Boolean(r.paleInk), owns };
  });

  // Whole page passes, upscaled when the page is small: they pick up text outside
  // bubbles (captions, signs, sound effects) and anything a bubble read missed.
  // Like detection, scaled by the page's own width, not counting black bars around it.
  const { x: px, y: py, w: cw, h: ch } = page;
  const pageScale = cw < 1600 ? Math.min(2.5, 2000 / cw) : 1;
  const full = new OffscreenCanvas(Math.round(cw * pageScale), Math.round(ch * pageScale));
  const fctx = full.getContext("2d")!;
  fctx.imageSmoothingQuality = "high";
  fctx.filter = "grayscale(1)";
  fctx.drawImage(bmp, px, py, cw, ch, 0, 0, full.width, full.height);
  const fullBlob = await full.convertToBlob({ type: "image/png" });

  const [allResults, pageAuto, pageSparse, comicPageRead] = await Promise.all([
    Promise.all(crops),
    pool.recognize(fullBlob, PSM.AUTO),
    pool.recognize(fullBlob, PSM.SPARSE_TEXT),
    comicPool ? comicPool.recognize(fullBlob, PSM.AUTO) : Promise.resolve(null),
  ]);
  const pageReads = [pageAuto, pageSparse];
  // A black balloon in small letters is set aside as if never found (see the region read).
  for (let i = allResults.length - 1; i >= 0; i--) if ((allResults[i] as { dropped?: boolean }).dropped) regions.splice(i, 1);
  const bubbleResults = allResults.filter((b) => !(b as { dropped?: boolean }).dropped);

  const regionOf = (w: WordBox) => {
    const cx = (w.x0 + w.x1) / 2;
    const cy = (w.y0 + w.y1) / 2;
    const h = w.y1 - w.y0;
    // A bubble running off the page edge is found short of the edge, and the starts of its
    // lines can lie past its box ("had" before "already"): a word right
    // beside a word of one of its lines, on that line, is the bubble's too.
    const beside = ({ lines }: (typeof bubbleResults)[number]) =>
      lines.some((l) =>
        l.words.some((o) => {
          const oh = o.y1 - o.y0;
          const gap = Math.max(o.x0, w.x0) - Math.min(o.x1, w.x1);
          return Math.abs((o.y0 + o.y1) / 2 - cy) < Math.min(h, oh) * 0.5 && gap >= 0 && gap <= Math.max(h, oh) * 0.8 && /\p{L}{2}/u.test(o.text);
        }),
      );
    return bubbleResults.find(({ region: r, inShape, lines }) => {
      if (cx < r.x0 || cx > r.x1 || cy < r.y0 || cy > r.y1) return false;
      if (inShape(w)) return true;
      // The shape can miss lettering (a letter touching the outline lets the outside in),
      // so a word on or next to the bubble's own lines still counts: a line the bubble read
      // dropped ("IT GOING?") sits a line below the rest. Far past its last line, away
      // from its words, it's art ("NAME" on a raised hand, off to the side of the lines above).
      const h = w.y1 - w.y0;
      const near = lines.flatMap((l) => l.words).filter((o) => Math.abs((o.y0 + o.y1) / 2 - cy) < Math.max(h, o.y1 - o.y0) * 2.5);
      return near.length > 0 && w.x1 > Math.min(...near.map((o) => o.x0)) - h && w.x0 < Math.max(...near.map((o) => o.x1)) + h;
    }) ?? bubbleResults.find(beside);
  };
  const comicPageWords = comicPageRead
    ? linesFrom(comicPageRead, pageScale, px, py)
        .flatMap((l) => l.words)
        .filter((w) => w.text.replace(/[^\p{L}]/gu, "").length >= 4 && bubbleResults.some((b) => b.lines.length > 0 && within(w, b.region) > 0))
    : [];
  const pageWords = [...pageReads.flatMap((d) => linesFrom(d, pageScale, px, py)).flatMap((l) => l.words), ...comicPageWords];
  for (const w of pageWords) w.text = barAsI(w.text, isWord, w.confidence) ?? narrowAsI(w) ?? w.text;
  // Reads that disagree between two real words a letter apart: the common word of the two wins
  // (see commonerWord). Counting the reads was tried first and got as many wrong as right.
  const coreOf = (t: string) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  const pageReadWords = pageReads.map((d) => linesFrom(d, pageScale, px, py).flatMap((l) => l.words));
  for (const b of bubbleResults) {
    for (const w of b.lines.flatMap((l) => l.words)) {
      const mine = coreOf(w.text);
      const others = [...b.raw, ...pageReadWords].flatMap((read) => read.filter((x) => overlap(x, w) > 0.5 && x.confidence >= 60).map((x) => coreOf(x.text)));
      const better = commonerWord(mine, others, common, isWord);
      if (better) w.text = w.text.replace(mine, better);
    }
  }
  // A bubble whose top runs along a panel's border opens into the white gutter, and detection
  // can cut it into slivers that slice through its words: read on their own they come out as
  // junk ("N'T", "Y", "BEF" for "DON'T SAY ... BE"; "WN", "~I'MAYL" for "DON'T",
  // "I'M A YOUNG"), while both whole-page reads have every word right. A region is cut
  // when a word both page reads agree on runs across its left or right edge (a whole bubble's
  // box has room round its lettering). In a cut region a word read differently from the page
  // reads' word at its place (one's middle inside the other) takes the page reads' word, and
  // its lines are grouped with the other cut regions' and the rescued words, so a line running
  // across two slivers is read as one.
  const plainCore = (t: string) => coreOf(t).replace(/[‘’]/g, "'").toLowerCase();
  const [readA = [], readB = []] = pageReadWords;
  // (A name both read surely, "TIMBUKTU?", counts too, in capital lettering.)
  const pageCapsEarly = bubbleResults.filter((b) => b.caps).length > bubbleResults.length / 2;
  const agreed = readA.filter((p) => {
    const c = coreOf(p.text);
    if (!/^[\p{L}'’]+$/u.test(c)) return false;
    const q = readB.find((o) => overlap(o, p) > 0.5 && plainCore(o.text) === plainCore(p.text));
    if (!q) return false;
    return isWord(c) ? Math.max(p.confidence, q.confidence) >= 80 : pageCapsEarly && c.length >= 3 && Math.min(p.confidence, q.confidence) >= 80;
  });
  const across = (p: WordBox, x: number) => p.x0 < x - 1 && p.x1 > x + 1;
  const cut = new Set(
    bubbleResults.filter(({ region: r, lines }) => {
      if (!lines.some((l) => l.words.length)) return false;
      return agreed.some((p) => {
        const cy = (p.y0 + p.y1) / 2;
        return cy > r.y0 && cy < r.y1 && (across(p, r.x0) || across(p, r.x1));
      });
    }),
  );
  const usedPage = new Set<WordBox>();
  // Most of the page's lettering in capitals (see "(caps)" in the bubble reads above).
  const pageCaps = bubbleResults.filter((b) => b.caps).length > bubbleResults.length / 2;
  // A page word mostly inside the region: a tiny region's junk ("2" on a purple caption)
  // doesn't take the caption's "ACADEMY," from outside it.
  const mostlyIn = (p: WordBox, r: { x0: number; y0: number; x1: number; y1: number }) => {
    const ix = Math.max(0, Math.min(p.x1, r.x1) - Math.max(p.x0, r.x0));
    const iy = Math.max(0, Math.min(p.y1, r.y1) - Math.max(p.y0, r.y0));
    return ix * iy >= 0.6 * (p.x1 - p.x0) * (p.y1 - p.y0);
  };
  /** Cut regions where the page reads' words were taken: only their lines are regrouped together. */
  const swapped = new Set<(typeof bubbleResults)[number]>();
  const midIn = (a: WordBox, b: WordBox) => {
    const cx = (a.x0 + a.x1) / 2;
    const cy = (a.y0 + a.y1) / 2;
    return cx >= b.x0 && cx <= b.x1 && cy >= b.y0 && cy <= b.y1;
  };
  const allRead = bubbleResults.flatMap((b) => b.lines.flatMap((l) => l.words));
  // A page word some other word of a bubble read already is (overlapping regions read the same
  // line twice) isn't added again: "none of of us us".
  const readElsewhere = (p: WordBox, w: WordBox) => allRead.some((o) => o !== w && plainCore(o.text) === plainCore(p.text) && (midIn(p, o) || midIn(o, p)));
  // Outside cut regions, the same for a word no read made sense of: "127" for "HOW'D",
  // "(TOR" for "TRAITOR", "EIHA W" for "CANYON TAKE", where both whole-page
  // reads agree on real words. A real word, a name read surely, stays as read.
  // Words run together ("ISMY") are no junk: fixComicLettering splits them, and taking the page
  // reads' words in their place lost the ones the page reads misread ("1S").
  const splitWord = await loadSplitWord();
  const junk = (w: WordBox) => {
    const c = coreOf(w.text);
    return !/^[\p{L}'’.…-]+$/u.test(c) || (!isWord(c) && w.confidence < 85 && !splitWord(c));
  };
  for (const b of bubbleResults) {
    const isCut = cut.has(b);
    const lineH = median(b.lines.flatMap((l) => l.words.map((w) => w.y1 - w.y0)));
    for (const l of b.lines)
      l.words = l.words.flatMap((w) => {
        // Or a word the page reads have with letters it lost ("(TOR." for "TRAITOR.").
        const grows = (p: WordBox) => {
          const a = coreOf(p.text).toLowerCase();
          const b = coreOf(w.text).toLowerCase();
          // A real word only: page reads also run words together ("Lookathow").
          return a.length > b.length && hasInOrder(a, b) && isWord(a);
        };
        // (caps) outside cut regions.
        if (!isCut && (!b.caps || (!junk(w) && !agreed.some((p) => midIn(w, p) && grows(p))))) return [w];
        // Outside cut regions a name the page reads agree on stands in only for a word with no
        // letters to go by ("127" for "TIMBUKTU?"), not for a misread with letters of its own
        // ("KUNDPREDTH" for "FLOOR"'s neighbour).
        const fewLetters = coreOf(w.text).replace(/[^\p{L}]/gu, "").length <= 2;
        // A second piece of a word already taken from the page reads goes ("C" of "DON'T").
        // Only lettering the size of the region's own: a stray "I" read off a tiny region
        // sat inside a page read's 44px-tall box round "from".
        const sameSize = (p: WordBox) => plausibleBox(p) && p.y1 - p.y0 < lineH * (b.caps ? 2 : 1.6) && p.y1 - p.y0 > lineH * 0.6;
        const mine = agreed
          .filter((p) => (midIn(p, w) || midIn(w, p)) && sameSize(p) && !readElsewhere(p, w) && (isCut || isWord(coreOf(p.text)) || fewLetters) && (isCut || mostlyIn(p, b.region)))
          .sort((p, q) => p.x0 - q.x0);
        if (mine.length === 1 && plainCore(mine[0].text) === plainCore(w.text)) return [w];
        if (!mine.length) {
          // In a cut region, a fragment of a word another region read whole goes ("Lie" in a sliver
          // over the "LIGHT" of "LIGHT AHEAD.").
          const whole = isCut && b.caps && agreed.some((p) => (midIn(p, w) || midIn(w, p)) && readElsewhere(p, w) && plainCore(p.text) !== plainCore(w.text));
          return whole ? [] : [w];
        }
        const fresh = mine.filter((p) => !usedPage.has(p));
        if (isCut) swapped.add(b);
        fresh.forEach((p) => usedPage.add(p));
        return fresh.map((p) => ({ ...p }));
      });
  }
  const extra = rescueWords(
    bubbleResults.flatMap((b) => b.lines.flatMap((l) => l.words)),
    pageWords,
    (w) => regionOf(w) !== undefined,
    isWord,
    bubbleResults.map((b) => b.region),
    pageCaps,
    art,
  );
  const outside: WordBox[] = [];
  for (const w of extra) {
    const home = regionOf(w);
    // A word the page reads give one of Stylized's balloons is mended like the balloon's own reads
    // ("INEVITRBLE." read alike by both page reads, where the balloon's reads lost the line).
    if (home?.stylized && /[RPV]|Y$/.test(w.text.replace(/[^\p{L}]/gu, ""))) w.text = rareRForA(w.text) ?? swapRA(w.text, isWord) ?? w.text;
    if (home) home.lines.push({ words: [w], x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 });
    else outside.push(w);
  }

  // Overlapping bubbles can still arrive as one region, read across both columns;
  // cut lines at wide gaps and regroup, so each bubble keeps its own words.
  // A word box over two lines ("REVENGE" and "AGAINST" reaching down over "ME.")
  // gives up a line found under or over it by unreadLetters, so the lines read in order.
  for (const b of bubbleResults) {
    const ws = b.lines.flatMap((l) => l.words);
    const lh = median(ws.map((w) => w.y1 - w.y0));
    for (const u of ws.filter((w) => unreadWords.has(w))) {
      const cy = (u.y0 + u.y1) / 2;
      for (const w of ws) {
        if (w === u || cy <= w.y0 || cy >= w.y1 || w.y1 - w.y0 < lh * 1.5) continue;
        if (cy > (w.y0 + w.y1) / 2) w.y1 = Math.min(w.y1, u.y0);
        else w.y0 = Math.max(w.y0, u.y1);
      }
    }
    for (const l of b.lines) if (l.words.length) Object.assign(l, unionBox(l.words));
  }
  const bubbles: Bubble[] = [];
  for (const b of bubbleResults) if (!swapped.has(b)) bubbles.push(...groupBubbles(splitLinesAtGaps(joinLines(b.lines), b.caps)));
  const loose = [...[...swapped].flatMap((b) => b.lines), ...outside.map((w) => ({ words: [w], x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 }))];
  bubbles.push(...groupBubbles(splitLinesAtGaps(joinLines(loose), pageCaps)));
  // A small bubble inside a bigger one, each word of it a copy of the bigger one's word at its place
  // or on one of its lines: a sliver region over the bubble's side read words the bubble's own read
  // missed ("THAT AWAY" inside "PUT THE HEAVY CRATE AWAY..."). Its words go into their lines.
  for (const small of [...bubbles]) {
    if (small.words.length > 4) continue;
    const area = (b: Box) => (b.x1 - b.x0) * (b.y1 - b.y0);
    const inside = (o: Bubble) => small.x0 >= o.x0 - 2 && small.x1 <= o.x1 + 2 && small.y0 >= o.y0 - 2 && small.y1 <= o.y1 + 2 && area(small) < 0.5 * area(o);
    const big = bubbles.find((o) => o !== small && o.words.length > small.words.length && inside(o));
    if (!big) continue;
    const onLine = (w: WordBox) => big.words.filter((o) => Math.min(o.y1, w.y1) - Math.max(o.y0, w.y0) > 0.5 * Math.min(o.y1 - o.y0, w.y1 - w.y0));
    const copy = (w: WordBox) => big.words.some((o) => o.text === w.text && overlap(o, w) > 0.3);
    const fits = (w: WordBox) => onLine(w).length > 0 && !big.words.some((o) => overlap(o, w) > 0.1);
    // Only real words, beside a copy that shows it read the bigger bubble again: a lone mark inside
    // a bubble ("I", "4", "/A\\") is art.
    const real = (w: WordBox) => {
      const c = w.text.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
      return c.length >= 2 && isWord(c);
    };
    // Or two real words or more, a word space or two from the bubble's own word on their line: the
    // rest of a line the bubble's read stopped short of ("~sigh~ SURE YOU DID, CLEVER FOX.", its
    // "YOU DID," from the page read made a bubble of its own).
    const near = (w: WordBox) => onLine(w).some((o) => Math.max(o.x0 - w.x1, w.x0 - o.x1) <= 2 * (w.y1 - w.y0));
    const rest = small.words.length >= 2 && small.words.some(near);
    if (!small.words.every((w) => copy(w) || (fits(w) && real(w))) || small.words.every(copy) || (!small.words.some(copy) && !rest)) continue;
    for (const w of small.words) {
      if (copy(w)) continue;
      const line = onLine(w);
      const cx = (w.x0 + w.x1) / 2;
      const before = line.filter((o) => (o.x0 + o.x1) / 2 < cx).sort((p, q) => q.x1 - p.x1)[0];
      const after = line.filter((o) => (o.x0 + o.x1) / 2 > cx).sort((p, q) => p.x0 - q.x0)[0];
      big.words.splice(before ? big.words.indexOf(before) + 1 : big.words.indexOf(after), 0, w);
    }
    Object.assign(big, unionBox(big.words));
    bubbles.splice(bubbles.indexOf(small), 1);
  }
  // Lowercase scraps are noise when the lettering is all capitals.
  const pageLetters = bubbles.flatMap((b) => b.words.map((w) => w.text)).join("").replace(/[^\p{L}]/gu, "");
  const capsPage = pageLetters.length > 20 && pageLetters.replace(/[^\p{Lu}]/gu, "").length / pageLetters.length > 0.75;
  // Lettering whose D reads as P shows it in non-words ("KINGPOM"); on such a page a rare
  // real word is the misread too ("PARE" → "DARE").
  // Lettering whose A reads as R ("SPERK", "SERRCH": Stylized's balloons) reads its D as P too.
  const aAsRWords = new Set(bubbleResults.flatMap((b) => b.aAsRWords));
  const aAsR = capsPage && (aAsRWords.size >= 2 || [...aAsRWords].some((t) => t.length >= 5));
  const dAsP = capsPage && (aAsR || bubbleResults.some((b) => b.dAsP));
  if (aAsR) for (const b of bubbles) for (const w of b.words) w.text = rareRForA(w.text) ?? swapRA(w.text, isWord) ?? w.text;
  for (const b of bubbles) fixComicLettering(b.words, isWord, capsPage, splitWord);
  // A name lettered with a gap in it ("MAR TIN") that the page reads whole
  // elsewhere ("CHARLIE'S"): one word. Six letters or more, on one line, no wider apart than a letter is tall.
  const coreOf6 = (t: string) => t.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "").replace(/['’]S$/iu, "").toLowerCase();
  const wholes = new Set(bubbles.flatMap((b) => b.words.map((w) => coreOf6(w.text))).filter((t) => t.length >= 6 && /^\p{L}+$/u.test(t)));
  for (const b of bubbles)
    for (let i = b.words.length - 2; i >= 0; i--) {
      const [p, q] = [b.words[i], b.words[i + 1]];
      const h = Math.min(p.y1 - p.y0, q.y1 - q.y0);
      const lead = p.text.match(/^[^\p{L}]*(\p{L}+)$/u);
      const head = q.text.match(/^(\p{L}+)/u);
      if (!lead || !head || Math.abs((p.y0 + p.y1) / 2 - (q.y0 + q.y1) / 2) > 0.5 * h || q.x0 < p.x1 || q.x0 - p.x1 > h) continue;
      if (!wholes.has((lead[1] + head[1]).toLowerCase()) || !wholes.has(coreOf6(p.text + q.text))) continue;
      b.words.splice(i, 2, { ...p, text: p.text + q.text, confidence: Math.min(p.confidence, q.confidence), x1: q.x1, y0: Math.min(p.y0, q.y0), y1: Math.max(p.y1, q.y1) });
    }
  if (dAsP) for (const b of bubbles) b.words.forEach((w, i) => (w.text = rareDReadAsP(w.text, b.words[i - 1]?.text) ?? w.text));
  if (capsPage) for (const b of bubbles) b.words.forEach((w, i) => (w.text = paredTo(w.text, b.words[i + 1]?.text) ?? w.text));
  if (capsPage) for (const b of bubbles) b.words.forEach((w, i) => (w.text = phrasePForD(w.text, b.words[i - 1]?.text) ?? w.text));
  const inverted = regions.filter((r) => r.inverted).map((r) => ({ x0: r.x0 / r.frame.ds + r.frame.ox, y0: r.y0 / r.frame.ds + r.frame.oy, x1: r.x1 / r.frame.ds + r.frame.ox, y1: r.y1 / r.frame.ds + r.frame.oy }));
  // Set-aside word pieces where nothing else was read, once each (the surest).
  const pieces: WordBox[] = [];
  for (const p of bubbleResults.flatMap((b) => b.pieces).sort((a, b) => b.confidence - a.confidence))
    if (!bubbles.some((b) => b.words.some((o) => overlap(o, p) > 0)) && !pieces.some((o) => overlap(o, p) > 0)) pieces.push(p);
  await secondLook(
    pool,
    bmp,
    bubbles.map((b) => b.words),
    isWord,
    pieces,
    (w) => inverted.some((r) => (w.x0 + w.x1) / 2 >= r.x0 && (w.x0 + w.x1) / 2 <= r.x1 && (w.y0 + w.y1) / 2 >= r.y0 && (w.y0 + w.y1) / 2 <= r.y1),
    aAsR ? (t) => rareRForA(t) ?? swapRA(t, isWord) : undefined,
  );
  // A c read as e (or e as c) that the close-up didn't fix either ("merey" for "mercy"), or rn
  // as m ("eoncems" for "concerns"), or an h as n ("pnotographic"), or an a as o ("gove").
  for (const b of bubbles) for (const w of b.words) w.text = swapCE(w.text, isWord) ?? swapRNM(w.text, isWord) ?? swapHN(w.text, isWord) ?? swapOA(w.text, isWord) ?? w.text;
  // Roman numeral "III" read as "Ill" after a capitalised name ("Pont Alexandre Ill").
  // In lettering with small letters: slanted "I" and "!" read as a slash, "I'll" read "Ill".
  if (!capsPage)
    for (const b of bubbles)
      b.words.forEach((w, i) => {
        const [prev, next] = [b.words[i - 1]?.text, b.words[i + 1]?.text];
        w.text = slantAsSlash(w.text, prev, next) ?? illAsIll(w.text, prev, next) ?? w.text;
        if (soWords.has(w) && (!prev || /[.!?…]["'”’)]*$/.test(prev))) w.text = "S" + w.text.slice(1);
      });
  // An unsure read lying inside a surer real word of its bubble (a partial duplicate box): drop it.
  for (const b of bubbles)
    b.words = b.words.filter((w) => {
      if (w.confidence >= 50) return true;
      const area = (w.x1 - w.x0) * (w.y1 - w.y0);
      const part = b.words.some((o) => o !== w && o.confidence > w.confidence + 20 && isWord(o.text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")) && within(w, o) >= 0.8 * area);
      if (part) art.push(w);
      return !part;
    });
  // A slash that turned out to be no "I" is a stroke of the art.
  for (const b of bubbles) b.words = b.words.filter((w) => w.text !== "/");
  for (const b of bubbles) b.words.forEach((w, i) => (w.text = romanThree(w.text, b.words[i - 1]?.text) ?? w.text));
  // A drawn-out word read as digits ("500000...Where" for "Sooooo...where").
  for (const b of bubbles) for (const w of b.words) w.text = digitsAsLetters(w.text) ?? w.text;
  // A bare-bar capital I read as a small l ("l...l was just trying", "lzzy").
  for (const b of bubbles) for (const w of b.words) w.text = ellAsI(w.text, isWord, w.confidence) ?? w.text;
  // A balloon the detector missed can have only its first line in the
  // whole-page reads. Look below short runs for another centred line in
  // the same lettering. Ignore ink already covered by a different balloon.
  if (capsPage) for (const b of bubbles) {
    if (!b.words.length || b.words.length > 4 || !b.words.every((w) => outside.includes(w))) continue;
    const last = b.words.at(-1)!;
    if (!/^[A-Z]+$/.test(last.text.replace(/^--/, "")) || last.confidence < 80) continue;
    const h = median(b.words.map((w) => w.y1 - w.y0));
    if (h < 5 || h > 40 || b.x1 - b.x0 < 4 * h) continue;
    const sx = Math.max(0, b.x0 - 4 * h);
    const sy = b.y0;
    const up = 48 / h;
    const canvas = new OffscreenCanvas(Math.ceil((b.x1 + 4 * h - sx) * up), Math.ceil((b.y1 + 3.5 * h - sy) * up));
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(bmp, -sx * up, -sy * up, width * up, height * up);
    const rows = await unreadLetters(pool, { canvas, sx, sy, up }, [b], bubbles.flatMap((o) => o.words), isWord, true);
    for (const row of rows.sort((a, b) => a.y0 - b.y0)) {
      const gap = row.y0 - b.y1;
      if (gap < -0.2 * h || gap > h || Math.abs(row.x0 + row.x1 - b.x0 - b.x1) > 2 * h) continue;
      if (row.words.some((w) => !/^[A-Z]{3,}[.!?]?$/.test(w.text) || (w.confidence < 80 && !w.text.endsWith("!")))) continue;
      b.words.push(...row.words);
      Object.assign(b, unionBox(b.words));
    }
  }
  if (capsPage) {
    const lettering = median(bubbles.flatMap((b) => b.words.map((w) => w.y1 - w.y0)));
    for (const b of bubbles) {
      const [w, more] = b.words;
      if (!w || more || !outside.includes(w) || !/^[A-Z]{2}$/.test(w.text) || w.y1 - w.y0 <= 1.8 * lettering) continue;
      const pair = await repeatedSound(pool, bmp, w, isWord);
      if (pair.length && pair.some((o) => within(w, o) > 0.7 * (w.x1 - w.x0) * (w.y1 - w.y0)) &&
          !bubbles.some((other) => other !== b && pair.some((o) => within(o, other) > 0))) {
        art.push(w);
        b.words = pair;
        Object.assign(b, unionBox(pair));
      }
    }
    checkComicBoxes(bubbles, pageReadWords, isWord);
  }
  // An e-reader status bar ("Page 11 of 452 · 0%") along the bottom is not lettering.
  const statusBar = (b: Bubble) => b.y0 > height * 0.85 && isPageNumberLine(b.words.map((w) => w.text).join(" "));
  // On a page lettered in capitals, a bubble of only lowercase words is texture in the art ("flat").
  const lowercaseScrap = (b: Bubble) => capsPage && b.words.every((w) => !/\p{Lu}/u.test(w.text));
  // A lone letter less than half as tall as the bubble's lettering is a speck: the dot of a quote
  // or a fleck of the outline ("J IT’S THE ONLY WORK").
  for (const b of capsPage ? bubbles : []) {
    if (b.words.length < 3) continue;
    const hs = b.words.map((w) => w.y1 - w.y0).sort((p, q) => p - q);
    const mid = hs[hs.length >> 1];
    b.words = b.words.filter((w) => !(w.text.replace(/[^\p{L}\p{N}]/gu, "").length === 1 && w.y1 - w.y0 < 0.5 * mid));
  }
  // A short word at either end of a line, or alone on one, much taller than the bubble's lettering:
  // the outline, its tail or a stray mark read as letters. Unsure, or a lone letter.
  for (const b of capsPage ? bubbles : []) {
    if (b.words.length < 3) continue;
    const hs = b.words.map((w) => w.y1 - w.y0).sort((p, q) => p - q);
    const mid = hs[hs.length >> 1];
    const line = (w: WordBox, o: WordBox) => o !== w && Math.abs((w.y0 + w.y1) / 2 - (o.y0 + o.y1) / 2) < 0.5 * mid;
    b.words = b.words.filter((w) => {
      const n = w.text.replace(/[^\p{L}\p{N}]/gu, "").length;
      const h = w.y1 - w.y0;
      // A box far wider than its few letters is a real word whose box ran over other lines.
      if (n === 0 || n > 3 || h < 1.35 * mid || w.x1 - w.x0 > n * h) return true;
      const edge = !b.words.some((o) => line(w, o) && o.x1 <= w.x0 + 2) || !b.words.some((o) => line(w, o) && o.x0 >= w.x1 - 2);
      // A real word of two letters or more whose box only runs past a line it stands in stays.
      const inLine = b.words.some((o) => o !== w && Math.min(o.y1, w.y1) - Math.max(o.y0, w.y0) > 0.6 * (o.y1 - o.y0));
      // Keep a word lying inside the box of the word before it.
      if (b.words.some((o) => line(w, o) && o.x0 < w.x0 && Math.min(o.x1, w.x1) - w.x0 > 0.5 * (w.x1 - w.x0))) return true;
      if (n > 1 && inLine && isWord(w.text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))) return true;
      // Reported as art so a re-read doesn't put the old read's copy back.
      const scrap = edge && (w.confidence < 65 || (n === 1 && h >= 1.6 * mid));
      if (scrap) art.push(w);
      return !scrap;
    });
  }
  // A word's start read again as a word of its own, its box over the word's: "A" over "AN"
  // ("HE'S A AN INVENTOR"). The overlapping piece goes.
  for (const b of capsPage ? bubbles : [])
    b.words = b.words.filter((w, i) => {
      const next = b.words[i + 1];
      if (!next) return true;
      const a = w.text.replace(/[^\p{L}]/gu, "").toLowerCase();
      const n = next.text.replace(/[^\p{L}]/gu, "").toLowerCase();
      const h = next.y1 - next.y0;
      const over = Math.min(w.x1, next.x1) - Math.max(w.x0, next.x0);
      // Overlapping, or touching with no word space when the next box holds only the letters after
      // the echo (the "AN" box held only its N). "BE" right before a narrow "BETTER" is a word.
      const touching = over > -0.15 * h && next.x1 - next.x0 < (n.length - a.length + 0.5) * 0.6 * h;
      const echo = a.length >= 1 && a.length < n.length && n.startsWith(a) && (over > 0.3 * (w.x1 - w.x0) || touching) && Math.abs((w.y0 + w.y1) / 2 - (next.y0 + next.y1) / 2) < 0.5 * h;
      if (echo) next.x0 = Math.min(next.x0, w.x0);
      return !echo;
    });
  // Two letters of a word beside it read again as a word of their own, a word space off: "DROPPED
  // DR BY", "ANYTHING NG WRONG", "WOULDN'T LD HURT", "MANY MO MOUNTAINS".
  // Not an everyday word ("WE WERE", "SO SOON"), which lettering says that way.
  for (const b of capsPage ? bubbles : [])
    b.words = b.words.filter((w, i) => {
      const a = w.text.replace(/[^\p{L}]/gu, "");
      if (a.length !== 2 || /\p{Ll}/u.test(a) || common.has(a.toLowerCase())) return true;
      const h = w.y1 - w.y0;
      return ![b.words[i - 1], b.words[i + 1]].some((o) => {
        if (!o) return false;
        const t = o.text.replace(/[^\p{L}]/gu, "");
        const gap = Math.max(o.x0, w.x0) - Math.min(o.x1, w.x1);
        return t.length >= 4 && t.includes(a) && gap < 1.5 * h && Math.abs((w.y0 + w.y1) / 2 - (o.y0 + o.y1) / 2) < 0.5 * h;
      });
    });
  // The same word twice in one place: the boxes over each other ("HIS HERD HERD", "WELL, WELL,"),
  // or one a sliver touching the other's top or bottom ("THEY KEPT IT ‘QUIET, QUIET.",
  // "MANY "YEARS! YEARS!"). The surer one stays. A word said twice on two lines
  // has two boxes of the lettering's height ("VERY, / VERY BAD"; "NOPE, / NOPE!").
  // (caps)
  for (const b of capsPage ? bubbles : [])
    b.words = b.words.filter((w, i) => {
      const a = w.text.replace(/[^\p{L}]/gu, "").toLowerCase();
      if (a.length < 4) return true;
      return !b.words.some((o, j) => {
        if (j === i || o.text.replace(/[^\p{L}]/gu, "").toLowerCase() !== a) return false;
        const h = Math.min(w.y1 - w.y0, o.y1 - o.y0);
        const tall = Math.max(w.y1 - w.y0, o.y1 - o.y0);
        const across = Math.min(w.x1, o.x1) - Math.max(w.x0, o.x0);
        const apart = Math.max(w.y0, o.y0) - Math.min(w.y1, o.y1);
        // (Not a box with no height, which places nothing: "WITH THIS... THIS. THING".)
        const onePlace = h >= 2 && (-apart > 0.5 * h || (h < 0.6 * tall && apart <= 0.1 * tall));
        return across > 0.7 * Math.min(w.x1 - w.x0, o.x1 - o.x0) && onePlace && (o.confidence > w.confidence || (o.confidence === w.confidence && j < i));
      });
    });
  // Two crops of the same balloon may have read all but a line in common.
  // Discard a contained copy only if every word matches at the same position.
  for (let i = bubbles.length - 1; i >= 0; i--) {
    const small = bubbles[i].words;
    // Keep short replies so a saved extra word doesn't get dropped on re-read.
    if (small.length < 5 || !capsPage) continue;
    const duplicate = bubbles.some((b, j) => (b.words.length > small.length || (b.words.length === small.length && j < i)) &&
      b.words.some((o, start) => o.text === small[0].text && small.every((w, k) => {
        const other = b.words[start + k];
        return other?.text === w.text && overlap(w, other) > 0.5;
      })));
    if (duplicate) bubbles.splice(i, 1);
  }
  // A one-word bubble that is a word of another bubble, read again in the same place by the
  // read of a bubble touching it ("SHE" of "YES, SHE DID OPEN THAT BOX" as a bubble of its
  // own).
  for (let i = bubbles.length - 1; i >= 0; i--) {
    const [w, more] = bubbles[i].words;
    if (!w || more) continue;
    const a = w.text.replace(/[^\p{L}]/gu, "").toLowerCase();
    const twin = (o: WordBox) => o.text.replace(/[^\p{L}]/gu, "").toLowerCase() === a && overlap(o, w) > 0.8;
    if (a && bubbles.some((b, j) => j !== i && b.words.length > 1 && b.words.some(twin))) bubbles.splice(i, 1);
  }
  // On a page lettered in capitals, a bubble of one unsure non-word three times as tall as the
  // page's lettering is art read as letters ("NEA" from a hand on a wing).
  const pageHs = bubbles.flatMap((b) => b.words.map((w) => w.y1 - w.y0)).sort((p, q) => p - q);
  const pageH = pageHs[pageHs.length >> 1] ?? 0;
  // A bubble of one short word five times as tall is a piece of a sound effect, however surely read;
  // twice as tall, an unsure one is art. A word asking or calling out ("HUH?") is lettering.
  const tallScrap = (b: Bubble) =>
    capsPage &&
    b.words.length === 1 &&
    ((pageHs.length >= 20 && b.words[0].confidence < 40 && !isWord(b.words[0].text) && b.words[0].y1 - b.words[0].y0 > 3 * pageH) ||
      (pageHs.length >= 8 && b.words[0].text.replace(/[^\p{L}]/gu, "").length <= 3 && !/[?!]$/.test(b.words[0].text) && b.words[0].y1 - b.words[0].y0 > (b.words[0].confidence < 65 ? 2 : 5) * pageH));
  for (let i = bubbles.length - 1; i >= 0; i--) {
    if (tallScrap(bubbles[i])) art.push(...bubbles[i].words);
    if (!bubbles[i].words.length || isScrap(bubbles[i], isWord) || statusBar(bubbles[i]) || lowercaseScrap(bubbles[i]) || tallScrap(bubbles[i])) bubbles.splice(i, 1);
  }
  const ordered = readingOrder(bubbles);
  // Optional local Apple Vision pass (tools/vision-ocr, macOS only): runs AFTER all Tesseract
  // cleanup/secondLook/dropHalves/readingOrder passes finish so Vision never interferes with
  // Tesseract's internal repairs, and only targets bubbles that still have low-conf, non-dict,
  // inverted, or pale-ink text.
  const visionAlts: WordBox[] = [];
  if (visionUrl) {
    const vCore = (w: WordBox) => w.text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    const touches = (a: WordBox, b: WordBox) => {
      if (overlap(a, b) > 0.1) return true;
      const aa = Math.max(1, (a.x1 - a.x0) * (a.y1 - a.y0));
      const ba = Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));
      if (within(a, b) > aa * 0.25 || within(b, a) > ba * 0.25) return true;
      const h = Math.min(a.y1 - a.y0, b.y1 - b.y0);
      const sameRow = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > 0.45 * h;
      const xOv = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
      return sameRow && xOv > 0.2 * Math.min(a.x1 - a.x0, b.x1 - b.x0);
    };
    const isCleanProper = (c: string, conf: number) =>
      c.length >= 4 &&
      /^\p{Lu}[\p{Lu}'’-]+$/u.test(c) &&
      !/^['’]|['’]$/.test(c) &&
      conf >= 95 &&
      !/(.)\1\1/u.test(c) &&
      !/[BCDFGHJKLMNPQRSTVWXZ]{4}/u.test(c);
    const isValidVisionWord = (o: WordBox) => {
      const c = vCore(o);
      if (/^['’]|['’]$/.test(c)) return false;
      return isWord(c) || isCleanProper(c, o.confidence);
    };
    for (const b of ordered) {
      if (!b.words.length) continue;
      const bbox = unionBox(b.words);
      // Match the originating bubble region (if any) to get its exact mask, stylized & inverted flags.
      const br = bubbleResults.find(
        (r) =>
          !r.dropped &&
          b.words.filter((w) => {
            const cx = (w.x0 + w.x1) / 2;
            const cy = (w.y0 + w.y1) / 2;
            return cx >= r.region.x0 - 4 && cx <= r.region.x1 + 4 && cy >= r.region.y0 - 4 && cy <= r.region.y1 + 4;
          }).length >= Math.ceil(b.words.length * 0.6),
      );
      const needsVision =
        Boolean(br?.inverted || br?.paleInk) ||
        b.words.some((w) => {
          const c = vCore(w);
          return (
            w.confidence < 80 ||
            (c.length >= 2 && !isWord(c)) ||
            (c.length === 1 && b.words.length >= 4) ||
            (b.words.length <= 4 && w.confidence < 90) ||
            /\?$/.test(w.text) ||
            /[|/\\~*@#[\]{}^_<>]/.test(w.text)
          );
        });
      if (!needsVision) continue;
      const hs = b.words.map((w) => w.y1 - w.y0).sort((p, q) => p - q);
      const medH = hs[hs.length >> 1] || 14;
      const reg = br ? br.region : { x0: bbox.x0 - medH, y0: bbox.y0 - medH, x1: bbox.x1 + medH, y1: bbox.y1 + medH };
      const sx = Math.max(0, Math.floor(Math.min(reg.x0, bbox.x0) - 4));
      const sy = Math.max(0, Math.floor(Math.min(reg.y0, bbox.y0) - 4));
      const ex = Math.min(width, Math.ceil(Math.max(reg.x1, bbox.x1) + 4));
      const ey = Math.min(height, Math.ceil(Math.max(reg.y1, bbox.y1) + 4));
      const sw = ex - sx;
      const sh = ey - sy;
      if (sw < 16 || sh < 12) continue;
      const vUp = Math.min(3, Math.max(1.5, 600 / Math.max(1, sw)));
      const vc = new OffscreenCanvas(Math.max(1, Math.round(sw * vUp)), Math.max(1, Math.round(sh * vUp)));
      const vctx = vc.getContext("2d")!;
      vctx.imageSmoothingQuality = "high";
      vctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, vc.width, vc.height);
      const vBlob = await vc.convertToBlob({ type: "image/png" });
      const vLines = await recognizeWithVision(visionUrl, vBlob, vUp, sx, sy);
      const isCaps = br ? br.caps : capsPage;
      const isStylized = Boolean(br?.stylized);
      const vWords = vLines
        .flatMap((l) => l.words)
        .map((o) => {
          if (isStylized && /[RPV]|Y$/.test(o.text.replace(/[^\p{L}]/gu, ""))) {
            o.text = rareRForA(o.text) ?? swapRA(o.text, isWord) ?? o.text;
          }
          o.text = parenAsW(o.text, isWord) ?? jAsU(o.text, isWord) ?? barAsI(o.text, isWord, o.confidence) ?? o.text;
          return o;
        })
        .filter((o) => {
          const c = vCore(o);
          if (c.length < 1 || !/^[\p{L}\p{N}'’-]+$/u.test(c)) return false;
          if (isCaps && /\p{Ll}/u.test(c)) return false;
          if (!plausibleBox(o)) return false;
          if (br && !br.owns(o)) return false;
          // Stay inside this bubble (don't steal words from neighboring bubbles).
          const cx = (o.x0 + o.x1) / 2;
          const cy = (o.y0 + o.y1) / 2;
          if (cx < reg.x0 - 4 || cx > reg.x1 + 4 || cy < reg.y0 - 4 || cy > reg.y1 + 4) return false;
          return !ordered.some((ob) => ob !== b && ob.words.some((ow) => overlap(ow, o) > 0.25));
        });
      if (!vWords.length) continue;

      // 1) Split a run-together / non-dict Tesseract word when 2+ Vision words lie inside it on the same row.
      b.words = b.words.flatMap((hit) => {
        const hc = vCore(hit);
        if ((isWord(hc) && hit.confidence >= 80) || /\.{2,}|…/.test(hit.text)) return [hit];
        // Never split an abnormally tall multi-line box.
        if (hit.y1 - hit.y0 > 1.8 * medH) return [hit];
        const inside = vWords
          .filter(
            (o) =>
              o.confidence >= 85 &&
              isValidVisionWord(o) &&
              within(o, hit) > 0.45 * (o.x1 - o.x0) * (o.y1 - o.y0) &&
              Math.abs((o.y0 + o.y1) / 2 - (hit.y0 + hit.y1) / 2) < 0.6 * medH,
          )
          .sort((p, q) => p.x0 - q.x0);
        const joined = inside.map((o) => vCore(o).toLowerCase()).join("");
        const lettersMatch = joined === hc.toLowerCase();
        const allReal = inside.every((o) => isWord(vCore(o)));
        const hasCommonPiece = inside.some((o) => common.has(vCore(o).toLowerCase()));
        if (
          inside.length >= 2 &&
          hasCommonPiece &&
          (lettersMatch || allReal) &&
          inside.every((o, k) => k === 0 || (o.x0 >= inside[k - 1].x1 - 4 && Math.abs((o.y0 + o.y1) / 2 - (inside[k - 1].y0 + inside[k - 1].y1) / 2) < 0.5 * medH))
        ) {
          return inside;
        }
        return [hit];
      });

      // 1b) Rejoin 2-3 adjacent Tesseract pieces when a single confident Vision word spans them
      // and matches their concatenated letters ("NO THING" → "NOTHING").
      // Never glue valid common English phrases ("THERE IS" → "THEREIS") into non-dictionary tokens.
      for (const o of vWords) {
        const oc = vCore(o);
        if (oc.length < 5 || !isValidVisionWord(o) || o.confidence < 90) continue;
        const oLo = oc.toLowerCase();
        const oIsReal = isWord(oc);
        for (let i = 0; i < b.words.length; i++) {
          let merged = false;
          for (const span of [3, 2] as const) {
            if (i + span > b.words.length) continue;
            const run = b.words.slice(i, i + span);
            if (run.slice(0, -1).some((w) => /[.!?,;:…]$/.test(w.text))) continue;
            const runCores = run.map((w) => vCore(w).toLowerCase());
            const joined = runCores.join("");
            if (joined !== oLo) continue;
            // If the merged token isn't in the dictionary, only merge when the pieces don't form
            // a valid English bigram phrase (blocks "THERE IS" → "THEREIS").
            if (!oIsReal) {
              const allCommon = runCores.every((c) => common.has(c));
              const hasBigram = runCores.some((c, k) => k > 0 && bigrams(runCores[k - 1], c) > 0);
              if (hasBigram || (span === 2 && allCommon)) continue;
            }
            const insideAll = run.every((w) => {
              const wa = Math.max(1, (w.x1 - w.x0) * (w.y1 - w.y0));
              return within(w, o) > 0.35 * wa || overlap(w, o) > 0.15;
            });
            if (!insideAll) continue;
            const lead = run[0].text.match(/^[^\p{L}\p{N}]*/u)![0];
            const trail = run[span - 1].text.match(/[^\p{L}\p{N}]*$/u)![0];
            b.words.splice(i, span, {
              text: lead + oc + trail,
              confidence: o.confidence,
              x0: Math.min(...run.map((w) => w.x0), o.x0),
              y0: Math.min(...run.map((w) => w.y0), o.y0),
              x1: Math.max(...run.map((w) => w.x1), o.x1),
              y1: Math.max(...run.map((w) => w.y1), o.y1),
            });
            merged = true;
            break;
          }
          if (merged) break;
        }
      }

      // 2) Repair overlapping words and fill missed words.
      const sureHave = b.words.filter((w) => vCore(w).length >= 3 && w.confidence >= 70).length;
      const vCleanReal = vWords.filter((o) => vCore(o).length >= 2 && isWord(vCore(o)) && o.confidence >= 85).length;
      const canAdd = sureHave >= 1 || vCleanReal >= 2;
      let added = false;
      for (const o of vWords) {
        const c = vCore(o);
        if (!isValidVisionWord(o)) continue;
        if (isWord(c)) visionAlts.push({ ...o });
        const hit = b.words.find((w) => overlap(w, o) > 0.4 || touches(w, o));
        if (hit) {
          const hc = vCore(hit);
          const hLo = hc.toLowerCase();
          const cLo = c.toLowerCase();
          const sameBare = hLo.replace(/['’]/g, "") === cLo.replace(/['’]/g, "");
          if (hLo === cLo && hit.text.endsWith("?") && o.text.endsWith("!") && o.confidence >= 80) {
            hit.text = hit.text.slice(0, -1) + "!";
          } else if (
            (cLo === hLo + "'s" || cLo === hLo + "’s" || (sameBare && /['’]/.test(c) && !/['’]/.test(hc))) &&
            o.confidence >= 80
          ) {
            // Upgrade possessives & contractions when bare letters match (leave "ITS" for bigram context).
            if (hLo !== "its") hit.text = o.text;
          } else if (c.length >= 3 && c.length >= hc.length && !isWord(hc) && isWord(c) && hit.confidence < 85 && o.confidence >= 80) {
            hit.text = o.text;
            hit.confidence = o.confidence;
          } else if (
            c.length >= 2 &&
            c.length >= hc.length &&
            isWord(c) &&
            hit.confidence < 75 &&
            o.confidence >= 90 &&
            hLo !== cLo &&
            (!isWord(hc) || !common.has(hLo))
          ) {
            hit.text = o.text;
            hit.confidence = o.confidence;
          }
          continue;
        }
        if (!canAdd || o.confidence < 85 || c.length < 2) continue;
        if (b.words.some((w) => touches(w, o))) continue;
        const cLo = c.toLowerCase();
        const nearTwin = b.words.some((w) => {
          const h = Math.min(w.y1 - w.y0, o.y1 - o.y0);
          const sameRow = Math.min(w.y1, o.y1) - Math.max(w.y0, o.y0) > 0.45 * h;
          if (!sameRow) return false;
          const gap = Math.max(o.x0 - w.x1, w.x0 - o.x1);
          if (gap > 0.6 * h) return false;
          const wLo = vCore(w).toLowerCase();
          if (wLo.length >= cLo.length + 2 && (wLo.endsWith(cLo) || wLo.startsWith(cLo))) return true;
          if (wLo.length === cLo.length && wLo.length >= 3) {
            let diffs = 0;
            for (let k = 0; k < wLo.length; k++) if (wLo[k] !== cLo[k]) diffs++;
            if (diffs <= 1) return true;
          }
          return false;
        });
        if (nearTwin) continue;
        b.words.push(o);
        added = true;
      }
      // Keep words sorted top-to-bottom by line, left-to-right within each line.
      if (added) {
        const bLines: WordBox[][] = [];
        for (const w of [...b.words].sort((p, q) => (p.y0 + p.y1) / 2 - (q.y0 + q.y1) / 2)) {
          const cy = (w.y0 + w.y1) / 2;
          const wh = w.y1 - w.y0;
          const row = bLines.find((r) => {
            const rcy = r.reduce((s, x) => s + (x.y0 + x.y1) / 2, 0) / r.length;
            const rh = r.reduce((s, x) => s + (x.y1 - x.y0), 0) / r.length;
            return Math.abs(cy - rcy) < 0.55 * Math.min(wh, rh);
          });
          if (row) row.push(w);
          else bLines.push([w]);
        }
        bLines.sort((p, q) => Math.min(...p.map((w) => w.y0)) - Math.min(...q.map((w) => w.y0)));
        for (const row of bLines) row.sort((p, q) => p.x0 - q.x0);
        b.words = bLines.flat();
      }
      // 2b) Drop stray 1-letter Tesseract ghost ("WALKED A WITH OUR FRIEND") when Vision
      // cleanly matches neighboring words, sees no ink in that gap, and bigrams strongly prefer the pair.
      if (b.words.length >= 4) {
        const matchedCount = b.words.filter((w) => vWords.some((o) => overlap(w, o) > 0.35 && vCore(w).toLowerCase() === vCore(o).toLowerCase())).length;
        if (matchedCount >= 3) {
          for (let i = b.words.length - 2; i >= 1; i--) {
            const w = b.words[i];
            const c = vCore(w);
            if (c.length !== 1 || /^[I]$/i.test(c) || /[.!?…,:;]$/.test(w.text) || w.confidence >= 78) continue;
            if (vWords.some((o) => touches(w, o))) continue;
            const prev = b.words[i - 1];
            const next = b.words[i + 1];
            const prevLo = vCore(prev).toLowerCase();
            const nextLo = vCore(next).toLowerCase();
            if (!prevLo || !nextLo) continue;
            const prevOk = vWords.some((o) => touches(prev, o) && vCore(o).toLowerCase() === prevLo);
            const nextOk = vWords.some((o) => touches(next, o) && vCore(o).toLowerCase() === nextLo);
            const badBefore = new Set(["with", "to", "of", "in", "for", "from", "at", "on", "by", "into", "about", "the", "our", "my", "his", "her", "your", "their"]);
            if (prevOk && nextOk && ((bigrams(prevLo, nextLo) >= 3 && bigrams(c.toLowerCase(), nextLo) === 0) || (c.toLowerCase() === "a" && badBefore.has(nextLo)))) {
              b.words.splice(i, 1);
            }
          }
        }
      }
    }

    // 3) Full-page Apple Vision rescue (1 fast RGB call per page): repairs clipped opening/closing
    // bubble words ("m still looking for it" → "I'm still looking for it") and rescues any
    // complete multi-word speech bubble missed by bubble segmentation.
    if (visionFailures < 3) {
      const fpScale = Math.min(1, 768 / Math.max(1, width, height));
      const fpc = new OffscreenCanvas(Math.max(1, Math.round(width * fpScale)), Math.max(1, Math.round(height * fpScale)));
      const fpctx = fpc.getContext("2d")!;
      fpctx.imageSmoothingQuality = "high";
      fpctx.drawImage(bmp, 0, 0, width, height, 0, 0, fpc.width, fpc.height);
      const fpBlob = await fpc.convertToBlob({ type: "image/png" });
      const fpLines = await recognizeWithVision(visionUrl, fpBlob, fpScale, 0, 0);
      const fpWords = fpLines.flatMap((l) => l.words).filter((o) => plausibleBox(o));
      // 3a) Repair clipped first/last word of a bubble when full-page Vision reads the complete word.
      for (const b of ordered) {
        if (!b.words.length) continue;
        for (const edgeIdx of [0, b.words.length - 1]) {
          const w = b.words[edgeIdx];
          const wc = vCore(w);
          const wLo = wc.toLowerCase();
          if (!wc || wc.length > 3 || isWord(wc)) continue;
          const match = fpWords.find((o) => {
            const oc = vCore(o);
            const oLo = oc.toLowerCase();
            if (o.confidence < 90 || oc.length <= wc.length || !isWord(oc)) return false;
            if (capsPage && /\p{Ll}/u.test(oc)) return false;
            if (!oLo.endsWith(wLo) && !oLo.startsWith(wLo)) return false;
            const h = Math.min(w.y1 - w.y0, o.y1 - o.y0);
            const sameRow = Math.min(w.y1, o.y1) - Math.max(w.y0, o.y0) > 0.4 * h;
            const xClose = Math.max(o.x0 - w.x1, w.x0 - o.x1) < 0.8 * h;
            return sameRow && xClose;
          });
          if (match) {
            const trail = w.text.match(/[^\p{L}\p{N}]*$/u)![0];
            w.text = vCore(match) + (/[.!?,;:…]$/.test(match.text) ? "" : trail);
            w.x0 = Math.min(w.x0, match.x0);
            w.y0 = Math.min(w.y0, match.y0);
            w.x1 = Math.max(w.x1, match.x1);
            w.y1 = Math.max(w.y1, match.y1);
            w.confidence = Math.max(w.confidence, match.confidence);
          }
        }
      }
      // 3b) Rescue completely missed speech bubbles (>= 3 clean real dictionary words at normal lettering height).
      const missedLines = fpLines
        .map((l) => {
          const kept = l.words.filter((o) => {
            const c = vCore(o);
            const h = o.y1 - o.y0;
            if (!c || o.confidence < 90 || !isWord(c)) return false;
            if (capsPage && /\p{Ll}/u.test(c)) return false;
            if (pageH > 0 && (h < 0.55 * pageH || h > 1.85 * pageH)) return false;
            return !ordered.some((b) => b.words.some((w) => touches(w, o)));
          });
          return kept.length ? { words: kept, ...unionBox(kept) } : null;
        })
        .filter((l): l is LineBox => Boolean(l));
      if (missedLines.length) {
        const rescued = groupBubbles(missedLines).filter((b) => {
          const realLong = b.words.filter((w) => vCore(w).length >= 2 && isWord(vCore(w)));
          const letters = b.words.map((w) => vCore(w)).join("").length;
          return realLong.length >= 3 && letters >= 12 && !statusBar(b) && !lowercaseScrap(b);
        });
        if (rescued.length) {
          ordered.push(...rescued);
          const reordered = readingOrder(ordered);
          ordered.splice(0, ordered.length, ...reordered);
        }
      }
    }
  }
  bmp.close();
  // Contextual English bigram rescoring: resolves real-word-for-real-word OCR slips
  // ("COME MERE" → "COME HERE", "ANY DAY" → "AND DAY", "OUR WATER" → "OUR LETTER")
  // using competing OCR passes (including eng_comic & Apple Vision) and 1-letter visual neighbors.
  const allRawAlts = bubbleResults.flatMap((r) => [...r.raw.flat(), ...r.alts]);
  const cleanCoreWord = (t: string) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  // Strict same-word box match for Vision bigram/LLM overrides: requires genuine IoU overlap
  // and comparable word length so a short nearby word ("you") can never replace a long word ("outstanding").
  const vSameBox = (a: WordBox, b: WordBox) => {
    if (overlap(a, b) <= 0.45) return false;
    const la = cleanCoreWord(a.text).length;
    const lb = cleanCoreWord(b.text).length;
    return Math.abs(la - lb) <= 2;
  };
  for (const b of ordered) {
    const alts = new Map<WordBox, WordBox[]>();
    const trusted = new Map<WordBox, WordBox[]>();
    for (const w of b.words) {
      const hits = allRawAlts.filter((o) => overlap(w, o) > 0.45);
      if (hits.length) alts.set(w, hits);
      const vHits = visionAlts.filter((o) => vSameBox(w, o));
      if (vHits.length) trusted.set(w, vHits);
    }
    rescoreWordsWithBigrams(b.words, alts, bigrams, isWord, common, capsPage, trusted);
  }
  // 4) Cleanup comic border artifacts & tiny mixed-case background sign scraps on all-caps pages.
  for (let bi = ordered.length - 1; bi >= 0; bi--) {
    const b = ordered[bi];
    // Drop isolated mixed-case background sign scraps on all-caps comic pages.
    if (capsPage && b.words.length <= 5 && /^[a-z]{2,}$/.test(b.words[0].text)) {
      const hasBubble = bubbleResults.some(
        (r) =>
          !r.dropped &&
          b.words.every((w) => {
            const cx = (w.x0 + w.x1) / 2;
            const cy = (w.y0 + w.y1) / 2;
            return cx >= r.region.x0 && cx <= r.region.x1 && cy >= r.region.y0 && cy <= r.region.y1;
          }),
      );
      if (!hasBubble) {
        ordered.splice(bi, 1);
        continue;
      }
    }
    for (let i = 0; i < b.words.length; i++) {
      const w = b.words[i];
      // Strip stray decorative border '*' at start/end of comic words ("*HE", "STORM.*")
      // while leaving censored words ("F***") untouched.
      if (/^\*(?=\p{L})/u.test(w.text)) w.text = w.text.replace(/^\*+/, "");
      if (/(?<=[.!?,;:"'”’\p{L}])\*+$/u.test(w.text) && !/\*{2,}/.test(w.text)) w.text = w.text.replace(/\*+$/, "");
      // "DAY I." → "DAY 1." (plain bar 1 read as capital I after DAY/PART/BOOK/CHAPTER/LEVEL).
      if (i > 0 && /^I[.!?,:;]*$/.test(w.text)) {
        const prev = b.words[i - 1].text.replace(/[^\p{L}]/gu, "").toUpperCase();
        if (["DAY", "PART", "BOOK", "CHAPTER", "LEVEL", "STAGE", "ROUND", "PHASE"].includes(prev) && (/[.!?,:;]$/.test(w.text) || i === b.words.length - 1)) {
          w.text = "1" + w.text.slice(1);
        }
      }
    }
  }
  // 5) Constrained on-device LLM disambiguation (macOS FoundationModels via vision-ocr POST /choose):
  // Only invoked for rare unresolved real-word disagreements between Tesseract and Apple Vision
  // where the model can ONLY pick A or B (zero hallucination possible).
  if (visionUrl && visionAlts.length) {
    const cleanCore = (t: string) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    const pending: { w: WordBox; altText: string; sentence: string; a: string; b: string }[] = [];
    for (const b of ordered) {
      if (b.words.length < 3) continue;
      for (let i = 0; i < b.words.length; i++) {
        if (pending.length >= 6) break;
        const w = b.words[i];
        const wc = cleanCore(w.text);
        const wLo = wc.toLowerCase();
        if (wc.length < 2 || !/^[a-z']+$/i.test(wLo) || !isWord(wc)) continue;
        const vHit = visionAlts.find((o) => {
          if (!vSameBox(w, o)) return false;
          const oc = cleanCore(o.text);
          const oLo = oc.toLowerCase();
          if (oc.length < 3 || !/^[a-z']+$/i.test(oLo) || oLo === wLo || !isWord(oc)) return false;
          if (capsPage && /\p{Ll}/u.test(oc)) return false;
          if (Math.abs(oc.length - wc.length) > 2) return false;
          // Skip obvious left-edge Vision truncations ("THAT" vs "HAT", "AT" vs "A").
          if (wc.length > oc.length && (wLo.endsWith(oLo) || wLo.startsWith(oLo))) return false;
          return true;
        });
        if (!vHit) continue;
        const prevLo = i > 0 ? cleanCore(b.words[i - 1].text).toLowerCase() : "";
        const nextLo = i + 1 < b.words.length ? cleanCore(b.words[i + 1].text).toLowerCase() : "";
        const bgScore = (prevLo ? bigrams(prevLo, wLo) : 0) + (nextLo ? bigrams(wLo, nextLo) : 0);
        if (bgScore >= 6 && w.confidence >= 88) continue;
        const sent = b.words.map((x, idx) => (idx === i ? "___" : x.text)).join(" ");
        pending.push({ w, altText: cleanCore(vHit.text), sentence: sent, a: wc, b: cleanCore(vHit.text) });
      }
    }
    if (pending.length) {
      const choices = await chooseWithLocalLlm(
        visionUrl,
        pending.map((p) => ({ sentence: p.sentence, a: p.a, b: p.b })),
      );
      if (choices) {
        pending.forEach((p, idx) => {
          if (choices[idx] !== "B") return;
          const c = cleanCore(p.w.text);
          const at = p.w.text.indexOf(c);
          if (at < 0) return;
          const repl =
            c === c.toUpperCase()
              ? p.altText.toUpperCase()
              : /^\p{Lu}/u.test(c)
                ? p.altText[0].toUpperCase() + p.altText.slice(1).toLowerCase()
                : p.altText.toLowerCase();
          p.w.text = p.w.text.slice(0, at) + repl + p.w.text.slice(at + c.length);
        });
      }
    }
  }
  trimWordOverlaps(ordered);
  const allWords = ordered.flatMap((b) => b.words);
  const confidence = allWords.length ? allWords.reduce((s, w) => s + w.confidence, 0) / allWords.length : 0;
  const coverage: PageCoverage = {
    bubbles: bubbleResults.filter((b) => b.lines.some((l) => l.words.length)).length,
    unread: bubbleResults.filter((b) => b.sawText && !b.lines.some((l) => l.words.length)).length,
    rescued: extra.length,
    lowConfidence: allWords.filter((w) => w.confidence < 60).length,
    confidence,
  };
  return { text: ordered.map(bubbleText).join("\n\n"), confidence, bubbles: ordered, width, height, coverage, art };
}

/**
 * A large two-letter fragment outside a balloon can be the middle of a
 * repeated sound effect. Isolate bright yellow lettering, allowing
 * for a small tilt. Require the same whole word on both lines.
 */
async function repeatedSound(pool: Pool, bmp: ImageBitmap, w: WordBox, isWord: IsWord): Promise<WordBox[]> {
  const h = w.y1 - w.y0;
  const up = 48 / h;
  const canvas = new OffscreenCanvas(380, 210);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.translate(190, 105);
  ctx.rotate(0.07);
  ctx.scale(up, up);
  ctx.translate(-w.x0 - h, -w.y0);
  ctx.drawImage(bmp, 0, 0);
  const toPage = ctx.getTransform().inverse();
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data;
  let ink = 0;
  for (let i = 0; i < d.length; i += 4) {
    const yellow = Math.min(d[i], d[i + 1]);
    const bright = yellow > 180 && d[i + 2] < yellow - 60;
    if (bright) ink++;
    d[i] = d[i + 1] = d[i + 2] = bright ? 0 : 255;
  }
  if (ink < 0.08 * canvas.width * canvas.height) return [];
  ctx.putImageData(img, 0, 0);
  const page = await pool.recognize(await canvas.convertToBlob({ type: "image/png" }), PSM.SINGLE_BLOCK);
  const words = linesFrom(page, 1).flatMap((l) => l.words);
  const [a, b] = words;
  if (words.length !== 2 || a.text !== b.text || !isWord(a.text) || !a.text.includes(w.text) || a.text.length < 4 || a.y1 - b.y0 > 0.25 * (a.y1 - a.y0)) return [];
  return words.map((o) => {
    // With the crop rotated, the two other corners give the vertical bounds.
    const start = toPage.transformPoint({ x: o.x0, y: o.y0 });
    const end = toPage.transformPoint({ x: o.x1, y: o.y1 });
    const top = toPage.transformPoint({ x: o.x1, y: o.y0 });
    const bottom = toPage.transformPoint({ x: o.x0, y: o.y1 });
    return { ...o, x0: start.x, y0: top.y, x1: end.x, y1: bottom.y };
  });
}

/** Check suspicious word boundaries against the independent whole-page reads. */
function checkComicBoxes(bubbles: Bubble[], reads: WordBox[][], isWord: IsWord): void {
  const page = reads.flat();
  for (const b of bubbles) {
    for (let i = 0; i < b.words.length; i++) {
      const w = b.words[i];
      const next = b.words[i + 1];
      const h = w.y1 - w.y0;
      const level = (p: WordBox) => Math.abs(p.y0 + p.y1 - w.y0 - w.y1) < h * 0.6;
      const agrees = (p: WordBox) => reads.every((r) => r.some((o) => o.text === p.text && o.confidence >= 85 && overlap(o, p) > 0.7));

      // A split COUNT / ING was corrected to COUNTING twice. Only join boxes
      // when the page reads see one word spanning both, never two real repeats.
      if (next && w.text === next.text && /^[A-Z]{4,}$/.test(w.text) && level(next)) {
        const both = unionBox([w, next]);
        const whole = page.find((p) => p.text === w.text && overlap(p, { ...w, ...both }) > 0.8 && agrees(p));
        if (whole) {
          Object.assign(w, whole);
          b.words.splice(i + 1, 1);
        }
      }
      // The joined read supplied AND...WELL to the box for AND... alone.
      if (next && level(next) && w.text.endsWith("..." + next.text)) {
        const first = w.text.slice(0, -next.text.length);
        if (reads.every((r) => r.some((p) => p.text === first && overlap(p, w) > 0.45))) w.text = first;
      }
      // Only the last letter of a word was boxed. Restore the missing tap area
      // without extending it over another word.
      if (/^[A-Z]{3,}$/.test(w.text) && w.x1 - w.x0 < h * w.text.length * 0.5) {
        const full = page.find((p) => p.text === w.text && level(p) && Math.abs(p.x1 - w.x1) < h * 0.25 &&
          p.x0 < w.x0 - h && agrees(p) && !b.words.some((o) => o !== w && overlap(p, o) > 0.1));
        if (full) {
          w.x0 = full.x0;
          b.x0 = Math.min(b.x0, w.x0);
        }
      }
      // A digit clipped from the left edge of a caption ("2 PART"):
      // a page word ends there and the same following word anchors the line.
      if (/^\d$/.test(w.text) && next && level(next) && !b.words.some((o) => level(o) && o.x0 < w.x0)) {
        for (const read of reads) {
          const full = read.find((p, j) => /^[A-Z]{3,}$/.test(p.text) && isWord(p.text) && p.confidence >= 60 &&
            level(p) && p.x0 < w.x0 - h && Math.abs(p.x1 - w.x1) < h * 0.25 &&
            read[j + 1]?.text === next.text && overlap(read[j + 1], next) > 0.4);
          if (full) {
            Object.assign(w, full);
            Object.assign(b, unionBox(b.words));
            break;
          }
        }
      }
    }
  }
}

/** Quick check on a binarized bubble crop: are there letter-sized dark blobs outside all word boxes? */
function hasUncoveredInk(crop: { canvas: OffscreenCanvas; sx: number; sy: number; up: number }, words: WordBox[]): boolean {
  if (!words.length) return true;
  const { canvas, sx, sy, up } = crop;
  const W = canvas.width;
  const H = canvas.height;
  const toCrop = (w: WordBox) => ({ x0: (w.x0 - sx) * up, y0: (w.y0 - sy) * up, x1: (w.x1 - sx) * up, y1: (w.y1 - sy) * up });
  const boxes = words.map(toCrop);
  const hs = boxes.map((b) => b.y1 - b.y0).sort((a, b) => a - b);
  const lh = hs[hs.length >> 1];
  if (!lh) return true;
  const data = canvas.getContext("2d")!.getImageData(0, 0, W, H).data;
  const dark = (i: number) => data[i * 4] < 128;
  const seen = new Uint8Array(W * H);
  const pad = lh * 0.15;
  const covered = (cx: number, cy: number) => boxes.some((w) => cx >= w.x0 - pad && cx <= w.x1 + pad && cy >= w.y0 - pad && cy <= w.y1 + pad);
  const stack: number[] = [];
  let free = 0;
  for (let i = 0; i < W * H; i++) {
    if (seen[i] || !dark(i)) continue;
    let x0 = W, y0 = H, x1 = 0, y1 = 0, n = 0;
    stack.push(i);
    seen[i] = 1;
    while (stack.length) {
      const p = stack.pop()!;
      const x = p % W;
      const y = (p - x) / W;
      n++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, p - W, p + W]) if (q >= 0 && q < W * H && !seen[q] && dark(q)) { seen[q] = 1; stack.push(q); }
    }
    const bh = y1 - y0 + 1;
    const bw = x1 - x0 + 1;
    if (bh >= lh * 0.55 && bh <= lh * 1.3 && bw <= lh * 2.5 && n >= lh * 0.6 && !covered((x0 + x1) / 2, (y0 + y1) / 2)) {
      if (++free >= 2 || bw >= lh * 1.5) return true;
    }
  }
  return false;
}

/**
 * Lines of lettering in a bubble crop (already thresholded black on white) that none of the reads
 * gave a word for: dark letter-sized blobs no word box covers, grouped into rows, each row read
 * again alone (PSM single line). Only real words read surely come back, in page pixels.
 */
async function unreadLetters(pool: Pool, crop: { canvas: OffscreenCanvas; sx: number; sy: number; up: number }, lines: LineBox[], anyRead: WordBox[], isWord: IsWord, allowSingle = false): Promise<LineBox[]> {
  const words = lines.flatMap((l) => l.words);
  if (words.length < 2 && !allowSingle) return [];
  const { canvas, sx, sy, up } = crop;
  const W = canvas.width;
  const H = canvas.height;
  const toCrop = (w: WordBox) => ({ x0: (w.x0 - sx) * up, y0: (w.y0 - sy) * up, x1: (w.x1 - sx) * up, y1: (w.y1 - sy) * up });
  const hs = words.map(toCrop).map((b) => b.y1 - b.y0).sort((a, b) => a - b);
  const lh = hs[hs.length >> 1];
  if (!lh) return [];
  // Lettering is read if any of the reads put a word box of a line's height over it (a box over two
  // lines, "PARTNERED" with "UP." under it in one box, says nothing about which line it read).
  const boxes = [...words, ...anyRead].map(toCrop).filter((b) => b.y1 - b.y0 <= lh * 1.4);
  const data = canvas.getContext("2d")!.getImageData(0, 0, W, H).data;
  const dark = (i: number) => data[i * 4] < 128;
  const seen = new Uint8Array(W * H);
  const blobs: { x0: number; y0: number; x1: number; y1: number }[] = [];
  const stack: number[] = [];
  for (let i = 0; i < W * H; i++) {
    if (seen[i] || !dark(i)) continue;
    let x0 = W, y0 = H, x1 = 0, y1 = 0, n = 0;
    stack.push(i);
    seen[i] = 1;
    while (stack.length) {
      const p = stack.pop()!;
      const x = p % W;
      const y = (p - x) / W;
      n++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, p - W, p + W]) if (q >= 0 && q < W * H && !seen[q] && dark(q)) { seen[q] = 1; stack.push(q); }
    }
    const bh = y1 - y0 + 1;
    const bw = x1 - x0 + 1;
    // A letter: most of the line's height, not much wider than a few letters, enough ink.
    if (bh >= lh * 0.55 && bh <= lh * 1.3 && bw <= lh * 2.5 && n >= lh * 0.6) blobs.push({ x0, y0, x1, y1 });
  }
  const pad = lh * 0.15;
  const inBox = (b: { x0: number; y0: number; x1: number; y1: number }, w: { x0: number; y0: number; x1: number; y1: number }) => {
    const cx = (b.x0 + b.x1) / 2;
    const cy = (b.y0 + b.y1) / 2;
    return cx >= w.x0 - pad && cx <= w.x1 + pad && cy >= w.y0 - pad && cy <= w.y1 + pad;
  };
  const covered = new Set(blobs.filter((b) => boxes.some((w) => inBox(b, w))));
  const free = blobs.filter((b) => !covered.has(b));
  // Rows: blobs level with each other and close together (a word space at most apart).
  const rows: { x0: number; y0: number; x1: number; y1: number; n: number }[] = [];
  for (const b of free.sort((a, c) => a.x0 - c.x0)) {
    const cy = (b.y0 + b.y1) / 2;
    const row = rows.find((r) => Math.abs((r.y0 + r.y1) / 2 - cy) < lh * 0.4 && b.x0 - r.x1 < lh * 1.2);
    if (row) Object.assign(row, { x0: Math.min(row.x0, b.x0), y0: Math.min(row.y0, b.y0), x1: Math.max(row.x1, b.x1), y1: Math.max(row.y1, b.y1), n: row.n + 1 });
    else rows.push({ ...b, n: 1 });
  }
  const out: LineBox[] = [];
  // Two letters or more: two blobs, or one as wide as two letters (bold "DO." under "ALL DEFENDERS",
  // its D and O run together).
  for (const row of rows.filter((r) => r.n >= 2 || r.x1 - r.x0 >= 1.5 * lh)) {
    // Not beside a word already read on its row: that is a word's own stray stroke.
    const cy = (row.y0 + row.y1) / 2;
    if (boxes.some((w) => Math.abs((w.y0 + w.y1) / 2 - cy) < lh * 0.5 && Math.max(w.x0, row.x0) - Math.min(w.x1, row.x1) < lh * 0.6)) continue;
    const m = Math.round(lh * 0.5);
    const cx0 = Math.max(0, Math.floor(row.x0 - m));
    const cy0 = Math.max(0, Math.floor(row.y0 - m));
    const cw = Math.min(W, Math.ceil(row.x1 + m)) - cx0;
    const ch = Math.min(H, Math.ceil(row.y1 + m)) - cy0;
    // Read at about 36px and 48px lettering, where Tesseract reads best (the crop is often far
    // bigger). A real word both sizes read alike is kept; one read alone has to be sure.
    const readAt = async (px: number, skew = 0) => {
      const k = Math.min(1, px / lh);
      const padX = 20 + (skew ? Math.ceil(ch * k * Math.abs(skew) * 0.6) : 0);
      const sub = new OffscreenCanvas(Math.round(cw * k) + padX * 2, Math.round(ch * k) + 40);
      const sctx = sub.getContext("2d")!;
      sctx.fillStyle = "#fff";
      sctx.fillRect(0, 0, sub.width, sub.height);
      sctx.imageSmoothingQuality = "high";
      if (skew) {
        sctx.save();
        sctx.translate(sub.width / 2, sub.height / 2);
        sctx.transform(1, 0, skew, 1, 0, 0);
        sctx.translate(-sub.width / 2, -sub.height / 2);
        sctx.drawImage(canvas, cx0, cy0, cw, ch, padX, 20, cw * k, ch * k);
        sctx.restore();
      } else {
        sctx.drawImage(canvas, cx0, cy0, cw, ch, padX, 20, cw * k, ch * k);
      }
      // Only the row: the foot of the line above, in its margin, made the read come back empty
      // ("HIM." under a bold "DESTROY").
      const top = 20 + Math.max(0, row.y0 - 0.2 * lh - cy0) * k;
      const foot = 20 + Math.min(ch, row.y1 + 0.3 * lh - cy0) * k;
      sctx.fillRect(0, 0, sub.width, top);
      sctx.fillRect(0, foot, sub.width, sub.height - foot);
      const d = await pool.recognize(await sub.convertToBlob({ type: "image/png" }), PSM.SINGLE_LINE);
      return linesFrom(d, 1)
        .flatMap((l) => l.words)
        .map((w) => ({ ...w, x0: ((w.x0 - padX) / k + cx0) / up + sx, x1: ((w.x1 - padX) / k + cx0) / up + sx, y0: ((w.y0 - 20) / k + cy0) / up + sy, y1: ((w.y1 - 20) / k + cy0) / up + sy }));
    };
    const [a, b] = [await readAt(36), await readAt(48)];
    const coreOf = (t: string) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    const real = (w: WordBox) => {
      const c = coreOf(w.text);
      return /^[\p{L}'’]+$/u.test(c) && c.length >= 2 && isWord(c);
    };
    const same = (w: WordBox, o: WordBox) => coreOf(w.text).toLowerCase() === coreOf(o.text).toLowerCase();
    // (Not the word of a box over two lines read again: its own letters count as unread, as that box
    // says nothing of which line it read: "DEFENDERS" over "DO.".)
    const again = (w: WordBox) => words.some((o) => same(w, o) && (w.x0 + w.x1) / 2 > o.x0 && (w.x0 + w.x1) / 2 < o.x1 && (w.y0 + w.y1) / 2 > o.y0 && (w.y0 + w.y1) / 2 < o.y1);
    let got = a.filter((w) => real(w) && !again(w) && (w.confidence >= 85 || b.some((o) => same(w, o) && Math.max(w.confidence, o.confidence) >= 60)));
    // Two sizes that disagree get a third, smaller one, and a real word two of the three read alike
    // ("HIM." under "TO DESTROY", read at 36px only).
    if (!got.length && a.some((w) => real(w) && !again(w))) {
      const c = await readAt(28);
      got = a.filter((w) => real(w) && !again(w) && c.some((o) => same(w, o) && Math.max(w.confidence, o.confidence) >= 60));
    }
    // At the foot of an undetected balloon, an italic exclamatory word may have a faint
    // exclamation point. Require three matching reads of the letters.
    if (allowSingle && !got.length && a.length === 1 && b.length === 1 && real(a[0]) && same(a[0], b[0]) && /^[A-Z]{4,}!$/.test(b[0].text)) {
      const check = await readAt(32);
      if (check.length === 1 && same(b[0], check[0])) got = b;
    }
    // Heavy italic emphasis words that failed upright reads ("LIVE", "CARRY"): retry de-slanted (+0.18).
    if (!got.length) {
      const [sa, sb] = [await readAt(36, 0.18), await readAt(48, 0.18)];
      got = sa.filter((w) => real(w) && !again(w) && (w.confidence >= 85 || sb.some((o) => same(w, o) && Math.max(w.confidence, o.confidence) >= 65)));
    }
    if (got.length) out.push({ words: got, x0: Math.min(...got.map((w) => w.x0)), y0: Math.min(...got.map((w) => w.y0)), x1: Math.max(...got.map((w) => w.x1)), y1: Math.max(...got.map((w) => w.y1)) });
  }
  return out;
}

/** Symbols that stand for misread letters inside a word ("w¢ld": the "ou" of "would" read as a cent sign). */
const SYMBOL_FOR_LETTERS = /[¢©®°£€¥§¬]/u;

/**
 * A word a bubble read lost letters of in every way it was read ("livin" for "living", its g
 * lost to the line below; "IRRESPONS/BLE"), read again on its own as one line of ~40px
 * lettering. The new reading replaces it only when it is a real word with the same letters
 * plus one or two more, so names (not in the dictionary either) and other words stay as read;
 * with that check, an unsure reading is still good enough ("IRRESPONSIBLE..." at 41).
 * An initial read as another capital ("I. REX") is read again with the word after it
 * ("T. REX"). Light lettering on a dark caption box is turned dark on white first.
 */
async function secondLook(
  pool: Pool,
  bmp: ImageBitmap,
  groups: WordBox[][],
  isWord: IsWord,
  scrapWords: WordBox[],
  onDark: (w: WordBox) => boolean,
  /** The page's own mending of its lettering (Stylized's A read as R), for words read close up. */
  mend?: (t: string) => string | null,
): Promise<void> {
  const words = groups.flat();
  const letters = (t: string) => t.replace(/[^\p{L}]/gu, "").toLowerCase();
  const core = (t: string) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  /**
   * The box read again as one line of ~40px lettering (or `size`), dark on white; words come back
   * in page pixels. `bold` thickens the strokes by that many pixels each way.
   */
  const closeUp = async (
    b: { x0: number; y0: number; x1: number; y1: number },
    dark: boolean,
    size = 40,
    bold = 0,
    opts?: { skew?: number; rotateAuto?: boolean },
  ): Promise<WordBox[] | null> => {
    const h = b.y1 - b.y0;
    const m = h * 0.35;
    const sx = Math.max(0, b.x0 - m);
    const sy = Math.max(0, b.y0 - m);
    const sw = Math.min(bmp.width - sx, b.x1 - b.x0 + 2 * m);
    const sh = Math.min(bmp.height - sy, h + 2 * m);
    if (sw <= 0 || sh <= 0 || h <= 0) return null;
    const up = size / h;
    const skew = opts?.skew ?? 0;
    const padX = 20 + (skew ? Math.ceil(sh * up * Math.abs(skew) * 0.6) : 0);
    const c = new OffscreenCanvas(Math.round(sw * up) + padX * 2, Math.round(sh * up) + 40);
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = dark ? "#000" : "#fff";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.imageSmoothingQuality = "high";
    ctx.filter = "grayscale(1)";
    if (skew) {
      ctx.save();
      ctx.translate(c.width / 2, c.height / 2);
      ctx.transform(1, 0, skew, 1, 0, 0);
      ctx.translate(-c.width / 2, -c.height / 2);
      ctx.drawImage(bmp, sx, sy, sw, sh, padX, 20, sw * up, sh * up);
      ctx.restore();
    } else {
      ctx.drawImage(bmp, sx, sy, sw, sh, padX, 20, sw * up, sh * up);
    }
    if (dark) {
      ctx.filter = "invert(1)";
      ctx.drawImage(c, 0, 0);
    }
    if (bold) {
      // Each pixel takes the darkest within `bold` of it: the lettering's strokes grow.
      const copy = new OffscreenCanvas(c.width, c.height);
      copy.getContext("2d")!.drawImage(c, 0, 0);
      ctx.filter = "none";
      ctx.globalCompositeOperation = "darken";
      for (let dx = -bold; dx <= bold; dx++) for (let dy = -bold; dy <= bold; dy++) if (dx || dy) ctx.drawImage(copy, dx, dy);
      ctx.globalCompositeOperation = "source-over";
    }
    const data = await pool.recognize(
      await c.convertToBlob({ type: "image/png" }),
      PSM.SINGLE_LINE,
      opts?.rotateAuto ? { rotateAuto: true } : undefined,
    );
    return linesFrom(data, 1)
      .flatMap((l) => l.words)
      .map((r) => ({ ...r, x0: sx + (r.x0 - padX) / up, x1: sx + (r.x1 - padX) / up, y0: sy + (r.y0 - 20) / up, y1: sy + (r.y1 - 20) / up }));
  };
  const sameLine = (a: WordBox, b: WordBox) => Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > 0.5 * Math.min(a.y1 - a.y0, b.y1 - b.y0) && b.x0 > a.x0;
  // A word that lost a letter next to a wide gap on its line ("animal preserve" read as
  // "animal eserve", its p unread): the gap has ink where the letter is, so the word is
  // read again with the gap. How much darker than paper the gap is.
  const ink = (x0: number, y0: number, x1: number, y1: number) => {
    const w = Math.round(x1 - x0);
    const h = Math.round(y1 - y0);
    if (w < 2 || h < 2) return 0;
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(bmp, x0, y0, w, h, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    let dark = 0;
    for (let i = 0; i < d.length; i += 4) if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] < 110) dark++;
    return dark / (w * h);
  };
  /**
   * The word's box widened over an inked gap wider than a word space before it (and after
   * it, if `after`). A real word only takes letters from the gap before it: the gap after
   * it belongs to the next word just as well ("animal" + the p of "preserve" is no word,
   * but another p could be).
   */
  const withGaps = (g: WordBox[], i: number, after: boolean) => {
    const w = g[i];
    const h = w.y1 - w.y0;
    const box = { x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 };
    const prev = g[i - 1];
    const next = g[i + 1];
    if (prev && sameLine(prev, w) && w.x0 - prev.x1 > h * 0.8 && ink(prev.x1 + h * 0.15, w.y0, w.x0 - 1, w.y1) > 0.08) box.x0 = prev.x1 + h * 0.15;
    if (after && next && sameLine(w, next) && next.x0 - w.x1 > h * 0.8 && ink(w.x1 + 1, w.y0, next.x0 - h * 0.15, w.y1) > 0.08) box.x1 = next.x0 - h * 0.15;
    return box.x0 !== w.x0 || box.x1 !== w.x1 ? box : null;
  };
  const replaceCore = (w: WordBox, text: string) => {
    const c0 = core(w.text);
    const at = w.text.indexOf(c0);
    w.text = w.text.slice(0, at) + core(text) + w.text.slice(at + c0.length);
  };
  const jobs: Promise<void>[] = [];
  /** Words a close-up over a gap found beside the word it was for, added once every read is in. */
  const found: { g: WordBox[]; w: WordBox; before: WordBox[]; after: WordBox[] }[] = [];
  for (const g of groups) {
    g.forEach((w, i) => {
      const nonWord = letters(w.text).length >= 3 && /^[\p{L}'’/-]+$/u.test(core(w.text)) && !isWord(core(w.text));
      const realWord = /\p{L}{2}/u.test(w.text) && isWord(core(w.text));
      if (!nonWord && !realWord) return;
      const wide = w.y1 - w.y0 > 0 ? withGaps(g, i, nonWord) : null;
      if (!nonWord && !wide) return;
      jobs.push(
        (async () => {
          const was = letters(w.text);
          // A real word with the same letters plus one or two more ("livin" → "living";
          // over a gap, "eserve" → "preserve", "reserve" → "preserve").
          const grown = (r: WordBox, min: number) => {
            const now = letters(r.text);
            return r.confidence >= min && now.length > was.length && now.length <= was.length + 2 && isWord(core(r.text)) && (nonWord ? hasInOrder(now, was) : now.endsWith(was));
          };
          if (wide) {
            const read = (await closeUp(wide, onDark(w))) ?? [];
            const best = read.filter((r) => grown(r, nonWord ? 30 : 60)).sort((a, b) => b.confidence - a.confidence)[0];
            if (best) {
              replaceCore(w, best.text);
              // As wide as the word read, not the whole gap: the gap can hold a word the bubble
              // reads missed ("being" read with "ridiculous..." after it on a
              // black caption), and a box over both made a tap on that word say "being". Such
              // words, read as real words, are added beside it.
              w.x0 = Math.max(wide.x0, Math.min(w.x0, best.x0));
              w.x1 = Math.min(wide.x1, Math.max(w.x1, best.x1));
              const other = (r: WordBox) => r !== best && letters(r.text).length >= 2 && r.confidence >= 50 && isWord(core(r.text));
              const before = read.filter((r) => other(r) && r.x1 <= best.x0 + 2);
              const after = read.filter((r) => other(r) && r.x0 >= best.x1 - 2);
              if (before.length || after.length) found.push({ g, w, before, after });
              return;
            }
          }
          if (!nonWord) return;
          const best = (await closeUp(w, onDark(w)))
            ?.filter((r) => {
              const now = letters(r.text);
              if (now.length > was.length) return grown(r, 30);
              // Or one letter misread the same way in every read ("ethie" for "ethic"), seen right
              // on its own, surely: same length, one letter different.
              return r.confidence >= 70 && isWord(core(r.text)) && now.length === was.length && now.length >= 4 && [...now].filter((ch, k) => ch !== was[k]).length === 1;
            })
            .sort((a, b) => b.confidence - a.confidence)[0];
          if (best) return replaceCore(w, best.text);
          // A line's first word that lost its first letter to the bubble's edge ("nless" for
          // "Unless…"; no read's box takes the U in): read again with a
          // letter's room to its left, it is taken when that makes a real word ending in what was read.
          const prevWord = g[i - 1];
          if (!prevWord || !sameLine(prevWord, w)) {
            const h = w.y1 - w.y0;
            const led = await closeUp({ x0: Math.max(0, w.x0 - h * 1.2), y0: w.y0, x1: w.x1, y1: w.y1 }, onDark(w));
            const hit = led?.filter((r) => r.confidence >= 60 && isWord(core(r.text)) && letters(r.text).length === was.length + 1 && letters(r.text).endsWith(was)).sort((p, q) => q.confidence - p.confidence)[0];
            if (hit) {
              replaceCore(w, hit.text);
              w.x0 = Math.max(0, w.x0 - h * 0.9);
              return;
            }
          }
          // Thin lettering every read misread the same way, even close up ("DUTY." read "oury." by
          // all four reads of one bubble and at 40px, "purty." at other sizes) can read
          // right larger with its strokes thickened. Only an unsure non-word, and only a sure real
          // word at most two letters off: a name read surely stays as it is.
          if (w.confidence >= 80) return;
          // Heavy comic italics or tilted crops that misread upright can read cleanly when
          // horizontally de-slanted (+0.18 shear) or auto-deskewed via Tesseract's gradient check.
          const wantsCaps = /^\p{Lu}+$/u.test(core(w.text).replace(/[^\p{L}]/gu, ""));
          for (const opts of [{ skew: 0.18 }, { rotateAuto: true }]) {
            const read = await closeUp(w, onDark(w), 48, 0, opts);
            const hit = read?.length === 1 ? read[0] : null;
            if (
              hit &&
              hit.confidence >= 80 &&
              isWord(core(hit.text)) &&
              (!wantsCaps || !/\p{Ll}/u.test(core(hit.text))) &&
              editDistance(letters(hit.text), was) <= 2
            ) {
              return replaceCore(w, hit.text);
            }
          }
          for (const size of [56, 72, 88]) {
            const read = await closeUp(w, onDark(w), size, Math.round(size / 20));
            const hit = read?.length === 1 ? read[0] : null;
            if (hit && hit.confidence >= 85 && isWord(core(hit.text)) && editDistance(letters(hit.text), was) <= 2) return replaceCore(w, hit.text);
          }
        })(),
      );
    });
  }
  // An initial ("T. REX") whose letter was misread as another bar-like capital ("I. REX"):
  // the next word on its line gives the close-up read enough context to see it right.
  const initials = groups.flatMap((g) =>
    g.flatMap((w, i) => {
      const next = g[i + 1];
      return next && /^\p{Lu}\.$/u.test(w.text) && /\p{L}{2}/u.test(next.text) && sameLine(w, next) ? [{ w, next }] : [];
    }),
  );
  // A word broken in two by letters read as a symbol ("would" as "w¢ ld",
  // its "u" unread and "ld" then made "Id"): the piece and the word beside it on its line are read
  // again together, and the read replaces the word when it is one real word with at least the
  // letters of both.
  const pieces = scrapWords.flatMap((w) => {
    const g = groups.flat();
    const h = w.y1 - w.y0;
    // Next to each other, or with lettering between them that no read made a word of (the "ou").
    const near = (a: WordBox, b: WordBox) => {
      const gap = b.x0 - a.x1;
      return gap <= h * 0.6 || (gap <= h * 2.5 && ink(a.x1 + 1, Math.min(a.y0, b.y0), b.x0 - 1, Math.max(a.y1, b.y1)) > 0.08);
    };
    const after = g.filter((o) => sameLine(w, o) && near(w, o)).sort((a, b) => a.x0 - b.x0)[0];
    const before = g.filter((o) => sameLine(o, w) && near(o, w)).sort((a, b) => b.x1 - a.x1)[0];
    return after ? [{ w, word: after, first: w, last: after }] : before ? [{ w, word: before, first: before, last: w }] : [];
  });
  // A D read as P in light lettering on a dark caption, making another real word ("LATER THAT
  // PAY"): read again with the word before it, it reads right ("THAT DAY",
  // 92). Taken only from a clean read of the same two words, the second the D word.
  const pForD = groups.flatMap((g) =>
    g.flatMap((w, i) => {
      const prev = g[i - 1];
      const c = core(w.text);
      if (!prev || !sameLine(prev, w) || !onDark(w) || !/^\p{Lu}+$/u.test(c) || !/P/.test(c)) return [];
      const ds = [...c.matchAll(/P/g)].map((m) => c.slice(0, m.index) + "D" + c.slice(m.index! + 1)).filter((d) => isWord(d));
      return ds.length ? [{ w, prev, ds }] : [];
    }),
  );
  // A word read as its two ends, its middle letters in an inked gap no read made anything of
  // ("CA ON" for "CANYON"): the ends and the gap are read again together, and
  // a real word beginning and ending with what was read takes their place.
  const ends = groups.flatMap((g) =>
    g.flatMap((w, i) => {
      const prev = g[i - 1];
      if (!prev || !sameLine(prev, w)) return [];
      const h = Math.min(prev.y1 - prev.y0, w.y1 - w.y0);
      const a = core(prev.text);
      const gap = w.x0 - prev.x1;
      if (!/^\p{L}{1,4}$/u.test(a) || isWord(a) || !/^\p{L}/u.test(core(w.text)) || gap < h * 1.2 || gap > h * 6) return [];
      return ink(prev.x1 + 1, w.y0, w.x0 - 1, w.y1) > 0.08 ? [{ g, prev, w }] : [];
    }),
  );
  // A word read as two unsure halves a narrow space apart, the second no word:
  // read the two again together; one real word with the letters of both takes their place.
  const halves = groups.flatMap((g) =>
    g.flatMap((w, i) => {
      const prev = g[i - 1];
      if (!prev || !sameLine(prev, w) || prev.confidence >= 60 || w.confidence >= 60 || isWord(core(w.text))) return [];
      const h = Math.min(prev.y1 - prev.y0, w.y1 - w.y0);
      if (!/^\p{L}{2,}$/u.test(core(prev.text)) || !/^\p{L}{2,}/u.test(core(w.text)) || w.x0 - prev.x1 > h * 0.8) return [];
      return [{ g, prev, w }];
    }),
  );
  // A lone digit between words, which no sentence of words has as a number: a bold word read as
  // one figure ("YES," read "3," in "WELL, YES, INDEED."). Read again on its own,
  // a real word replaces it.
  const figures = groups.flatMap((g) =>
    g.flatMap((w, i) => {
      const [prev, next] = [g[i - 1], g[i + 1]];
      return /^\d$/.test(core(w.text)) && prev && next && /\p{L}{2}/u.test(prev.text) && /\p{L}{2}/u.test(next.text) && /\p{Lu}{2}/u.test(prev.text + next.text) ? [w] : [];
    }),
  );
  // The word before it on its line, if any.
  const before = (w: WordBox) => groups.find((g) => g.includes(w))?.find((o, i, g) => g[i + 1] === w && sameLine(o, w));
  const joined: { g: WordBox[]; prev: WordBox }[] = [];
  // A line's first word with inked room before it, as far as the bubble's lettering reaches on
  // other lines: a word every read missed there ("HOW'D WE GET ALL"). The room
  // and the word are read again together; real words read before the word are put in.
  // Likewise a line's last word with inked room after it ("JEALOUSY AND").
  const lead = groups.flatMap((g) => {
    const left = Math.min(...g.map((o) => o.x0));
    const right = Math.max(...g.map((o) => o.x1));
    return g.flatMap((w, i) => {
      const h = w.y1 - w.y0;
      if (g.length < 4 || !/\p{L}{2}/u.test(w.text)) return [];
      const out: { g: WordBox[]; w: WordBox; box: { x0: number; y0: number; x1: number; y1: number }; after: boolean }[] = [];
      if (!g.slice(0, i).some((o) => sameLine(o, w)) && w.x0 - left >= h * 1.5 && ink(left, w.y0, w.x0 - h * 0.2, w.y1) > 0.08) out.push({ g, w, box: { x0: left, y0: w.y0, x1: w.x1, y1: w.y1 }, after: false });
      if (!g.slice(i + 1).some((o) => sameLine(w, o)) && right - w.x1 >= h * 1.5 && ink(w.x1 + h * 0.2, w.y0, right, w.y1) > 0.08) out.push({ g, w, box: { x0: w.x0, y0: w.y0, x1: right, y1: w.y1 }, after: true });
      return out;
    });
  });
  const led: { g: WordBox[]; w: WordBox; add: WordBox[]; after: boolean }[] = [];
  await Promise.all([
    ...jobs,
    ...ends.map(async ({ g, prev, w }) => {
      const read = await closeUp({ x0: prev.x0, y0: Math.min(prev.y0, w.y0), x1: w.x1, y1: Math.max(prev.y1, w.y1) }, onDark(w));
      // (However unsurely read: it has to begin and end with the letters read, and be a real word.)
      if (!read || read.length !== 1 || read[0].confidence < 40 || !isWord(core(read[0].text))) return;
      const [a, b, r] = [letters(prev.text), letters(w.text), letters(read[0].text)];
      if (r.length < a.length + b.length + 1 || !r.startsWith(a) || !r.endsWith(b)) return;
      w.text = prev.text.match(/^[^\p{L}\p{N}]*/u)![0] + core(read[0].text) + w.text.match(/[^\p{L}\p{N}]*$/u)![0];
      w.x0 = prev.x0;
      w.y0 = Math.min(prev.y0, w.y0);
      w.y1 = Math.max(prev.y1, w.y1);
      joined.push({ g, prev });
    }),
    ...halves.map(async ({ g, prev, w }) => {
      const read = await closeUp({ x0: prev.x0, y0: Math.min(prev.y0, w.y0), x1: w.x1, y1: Math.max(prev.y1, w.y1) }, onDark(w));
      if (!read || read.length !== 1 || read[0].confidence < 60 || !isWord(core(read[0].text))) return;
      if (letters(read[0].text).length < letters(prev.text).length + letters(w.text).length) return;
      w.text = prev.text.match(/^[^\p{L}\p{N}]*/u)![0] + core(read[0].text) + w.text.match(/[^\p{L}\p{N}]*$/u)![0];
      w.confidence = read[0].confidence;
      w.x0 = prev.x0;
      w.y0 = Math.min(prev.y0, w.y0);
      w.y1 = Math.max(prev.y1, w.y1);
      joined.push({ g, prev });
    }),
    ...figures.map(async (w) => {
      const h = w.y1 - w.y0;
      for (const box of [w, { ...w, x0: w.x0 - h * 0.6, x1: w.x1 + h * 0.6 }, { ...w, x0: Math.max(before(w)?.x1 ?? 0, w.x0 - h * 1.5) }]) {
        const read = await closeUp(box, onDark(w));
        const hit = read?.length === 1 ? read[0] : null;
        if (hit && hit.confidence >= 60 && letters(hit.text).length >= 2 && isWord(core(hit.text))) {
          replaceCore(w, hit.text);
          w.x0 = Math.min(w.x0, Math.max(box.x0, hit.x0));
          return;
        }
      }
    }),
    ...lead.map(async ({ g, w, box, after }) => {
      for (const opts of [undefined, { skew: 0.18 }] as const) {
        const read = await closeUp(box, onDark(w), opts ? 48 : 40, 0, opts);
        if (mend) for (const r of read ?? []) r.text = mend(r.text) ?? r.text;
        if (!read || read.length < 2 || letters((after ? read[0] : read.at(-1)!).text) !== letters(w.text)) continue;
        // Scraps of the bubble's outline at the far end of the room: unsure non-words there are left out.
        const scrap = (r: WordBox) => r.confidence < 50 && !isWord(core(r.text));
        let add = after ? read.slice(1) : read.slice(0, -1);
        if (after) while (add.length > 1 && scrap(add.at(-1)!)) add = add.slice(0, -1);
        else while (add.length > 1 && scrap(add[0])) add = add.slice(1);
        // Real words, in the group's own case (a bubble's outline or tail reads "A.", "Ah", "i", "our"),
        // of three letters or more when one alone ("NO", "ER"), and none the group has beside them already.
        const ls = g.map((o) => o.text).join("").replace(/[^\p{L}]/gu, "");
        const caps = ls.length >= 8 && ls.replace(/[^\p{Lu}]/gu, "").length >= 0.75 * ls.length;
        const h = w.y1 - w.y0;
        // (Any bubble's: a word another bubble has under it, or a piece of one, is that bubble's.)
        const there = (r: WordBox) =>
          words.some((o) => (g.includes(o) ? letters(o.text) === letters(r.text) : letters(o.text).includes(letters(r.text))) && Math.abs((o.y0 + o.y1) / 2 - (w.y0 + w.y1) / 2) < 2.5 * h && Math.min(o.x1, r.x1) > Math.max(o.x0, r.x0));
        const fits = (r: WordBox, k: number) =>
          (r.confidence >= 60 || (r.confidence >= 50 && letters(r.text).length >= 6)) &&
          isWord(core(r.text)) &&
          (!caps || !/\p{Ll}/u.test(r.text)) &&
          (letters(r.text).length >= (add.length === 1 ? 3 : 2) || (/^[AI]$/i.test(letters(r.text)) && k > 0 && k < add.length - 1)) &&
          !there(r) &&
          (after ? r.x0 >= w.x1 - 2 : r.x1 <= w.x0 + 2);
        if (add.every(fits)) {
          led.push({ g, w, add, after });
          return;
        }
      }
    }),
    ...pieces.map(async ({ w, word, first, last }) => {
      const read = await closeUp({ x0: first.x0, y0: Math.min(first.y0, last.y0), x1: last.x1, y1: Math.max(first.y1, last.y1) }, onDark(word));
      if (!read || read.length !== 1 || read[0].confidence < 50 || !isWord(core(read[0].text))) return;
      if (letters(read[0].text).length < letters(w.text).length + letters(word.text).length) return;
      word.text = first.text.match(/^[^\p{L}\p{N}]*/u)![0] + core(read[0].text) + last.text.match(/[^\p{L}\p{N}]*$/u)![0];
      word.x0 = first.x0;
      word.x1 = last.x1;
      word.y0 = Math.min(first.y0, last.y0);
      word.y1 = Math.max(first.y1, last.y1);
    }),
    ...pForD.map(async ({ w, prev, ds }) => {
      const read = await closeUp({ x0: prev.x0, y0: Math.min(prev.y0, w.y0), x1: w.x1, y1: Math.max(prev.y1, w.y1) }, true);
      if (!read || read.length !== 2 || letters(read[0].text) !== letters(prev.text)) return;
      const d = core(read[1].text).replace(/^[^\p{L}]+/u, "");
      if (read[1].confidence >= 60 && ds.includes(d)) replaceCore(w, d);
    }),
    ...initials.map(async ({ w, next }) => {
      const read = await closeUp({ x0: w.x0, y0: Math.min(w.y0, next.y0), x1: next.x1, y1: Math.max(w.y1, next.y1) }, onDark(w));
      // Only a clean read of the same two words: a capital and its stop, then the next word.
      if (!read || read.length !== 2 || letters(read[1].text) !== letters(next.text)) return;
      const m = read[0].text.match(/^(\p{Lu})\.?$/u);
      if (m && read[0].confidence >= 60) w.text = m[1] + ".";
    }),
  ]);
  for (const { g, prev } of joined) if (g.includes(prev)) g.splice(g.indexOf(prev), 1);
  for (const { g, w, add, after } of led)
    if (g.includes(w)) g.splice(g.indexOf(w) + (after ? 1 : 0), 0, ...add.map((r) => ({ ...r, text: r.text.replace(/^[^\p{L}\p{N}“"‘']+/u, ""), y0: w.y0, y1: w.y1 })));
  for (const { g, w, before, after } of found) {
    const at = g.indexOf(w);
    if (at >= 0) g.splice(at, 1, ...before, w, ...after);
  }
  // A cent sign left in a word is its c ("I ¢an say") when that makes a word.
  for (const g of groups)
    for (const w of g) {
      const c = w.text.replace(/¢/g, "c");
      if (c !== w.text && isWord(core(c))) w.text = c;
    }
}

/** Levenshtein distance: the fewest letters added, dropped or changed to make a into b. */
export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

/** Are all of part's letters in whole, in order? */
function hasInOrder(whole: string, part: string): boolean {
  let i = 0;
  for (const ch of whole) if (ch === part[i]) i++;
  return i === part.length;
}

/**
 * Words from the whole-page reads that no bubble read found. Inside a
 * detected bubble (a line or word its own read dropped) a word needs to be a
 * dictionary word or read confidently; out in the artwork, where OCR finds
 * texture that looks like letters ("NY" on a school crest), the bar is higher.
 * Two page reads often find the same word; the more confident one wins.
 * Inside a bubble a word also has to be about the lettering's size: a box
 * several lines tall ("A" over half a bubble) is a shape in the outline or art.
 */
export function rescueWords(have: WordBox[], page: WordBox[], inBubble: (w: WordBox) => boolean, isWord: IsWord, bubbleBoxes: Box[] = [], caps = false, art: WordBox[] = []): WordBox[] {
  const letterH = median(have.map((h) => h.y1 - h.y0));
  // A box over two lines ("ACADEMY," read with a box reaching over "NEXT DAY" under it)
  // takes no other line's word.
  const lettersLower = (t: string) => t.replace(/[^\p{L}]/gu, "").toLowerCase();
  const taken = (w: WordBox, list: WordBox[]) =>
    list.some((h) => {
      const cx = (w.x0 + w.x1) / 2;
      const cy = (w.y0 + w.y1) / 2;
      if (caps && h.y1 - h.y0 > 1.6 * (w.y1 - w.y0) && editDistance(lettersLower(h.text), lettersLower(w.text)) > 2) return false;
      // Nor a word whose box only grazes this one's top or bottom: another line. (caps)
      if (caps && Math.min(h.y1, w.y1) - Math.max(h.y0, w.y0) < 0.5 * (w.y1 - w.y0) && lettersLower(h.text) !== lettersLower(w.text)) return false;
      return overlap(w, h) > 0.1 || (cx >= h.x0 && cx <= h.x1 && cy >= h.y0 && cy <= h.y1);
    });
  // The words beside w on its line (from the bubble reads and the page read), not w itself nor
  // another read of the same mark.
  const besideOnLine = (w: WordBox) => {
    const h = w.y1 - w.y0;
    return [...have, ...page].filter((o) => {
      const ov = Math.min(o.y1, w.y1) - Math.max(o.y0, w.y0);
      const ocx = (o.x0 + o.x1) / 2;
      return o !== w && (ocx < w.x0 || ocx > w.x1) && ov > 0.5 * Math.min(o.y1 - o.y0, h) && Math.max(o.x0 - w.x1, w.x0 - o.x1) <= 4 * h;
    });
  };
  // An "I" much taller than the capitals beside it on its line is a bubble's outline, not a word.
  // Measured against its own line's words, since lettering size differs between bubbles; with no
  // word beside it, against the page's lettering. Never in small letters ("I am so"),
  // where a capital stands taller than the words beside it anyway.
  const realBeside = (w: WordBox) =>
    besideOnLine(w).filter((o) => {
      const l = o.text.replace(/[^\p{L}]/gu, "");
      return l.length >= 2 && isWord(l.toLowerCase());
    });
  const tallBar = (w: WordBox) => {
    const beside = realBeside(w);
    if (beside.some((o) => /\p{Ll}/u.test(o.text))) return false;
    // The middle height, since a word of the next bubble can sit on the same line.
    const lineH = median(beside.map((o) => o.y1 - o.y0));
    return w.y1 - w.y0 > 1.4 * (lineH || letterH);
  };
  // An "I" with words on both sides of it on its line is inside the line, not at its end on a
  // bubble's edge ("THE ONLY WAY I COULD", where two bubbles touch).
  const midLine = (w: WordBox) => {
    const beside = besideOnLine(w);
    return beside.some((o) => o.x1 <= w.x0 + 1) && beside.some((o) => o.x0 >= w.x1 - 1);
  };
  // An "I" whose top and bottom are those of a word beside it is a letter of that line ("I COULD
  // THINK" starting a line at a caption's edge); an outline is cut off by
  // the bubble's curve, not by the line.
  // A bar much thinner than a lettered "I" (5 px by 28 for 20 px lettering, "GET I ME";
  // a lettered "I" is about half as wide as it is tall) is never a letter.
  const lettered = (w: WordBox) => {
    const t = 0.15 * (w.y1 - w.y0);
    if (w.x1 - w.x0 < 0.35 * (w.y1 - w.y0)) return false;
    return realBeside(w).some((o) => Math.abs(o.y0 - w.y0) <= t && Math.abs(o.y1 - w.y1) <= t);
  };
  // An "I" in the space between two words of a line, with no room for a word of its own there: the
  // gap between them is a word space, and the "I" a speck or glint in it. A real "I" between two
  // words takes a space either side and its own width, about a letter's height in all.
  const squeezed = (w: WordBox) => {
    const h = w.y1 - w.y0;
    const beside = realBeside(w);
    const left = beside.filter((o) => o.x1 <= w.x1).sort((a, b) => b.x1 - a.x1)[0];
    const right = beside.filter((o) => o.x0 >= w.x0).sort((a, b) => a.x0 - b.x0)[0];
    return !!left && !!right && right.x0 - left.x1 < 0.8 * h;
  };
  const out: WordBox[] = [];
  for (const w of [...page].sort((a, b) => b.confidence - a.confidence)) {
    const letters = w.text.replace(/[^\p{L}]/gu, "");
    const core = w.text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    const ok =
      plausibleBox(w) &&
      (inBubble(w)
        ? keepWord(w, core === "a" ? 85 : 45) && (letters.length >= 2 || /^[AIa]$/.test(core)) && (isWord(core) || w.confidence >= 80) && (!letterH || w.y1 - w.y0 <= 2 * letterH)
        : keepWord(w, 70) && letters.length >= 2 && (isWord(core) || w.confidence >= 88));
    if (!ok) continue;
    // A mark read as a lone "A" in a bubble, smaller than the lettering or too narrow for an A: a
    // speck by the bubble's edge ("TONIGHT. A I KNOW IT.", an A 5 px by 8 beside 11 px lettering).
    // (caps)
    if (caps && core === "A" && inBubble(w) && w.confidence < 85 && letterH && (w.y1 - w.y0 < 0.8 * letterH || w.x1 - w.x0 < 0.5 * (w.y1 - w.y0))) {
      art.push(w);
      continue;
    }
    // A bubble's outline read as an "I" at the end of a line: a bar on the bubble's left or right
    // edge, taller than the capitals ("AND I LEMONADE", 19 px by 11 px lettering). (caps)
    if (caps && core === "I" && inBubble(w)) {
      const cx = (w.x0 + w.x1) / 2;
      const cy = (w.y0 + w.y1) / 2;
      const h = w.y1 - w.y0;
      if ((letterH && tallBar(w)) || squeezed(w) || (!midLine(w) && !lettered(w) && bubbleBoxes.some((r) => cy >= r.y0 && cy <= r.y1 && Math.min(Math.abs(cx - r.x0), Math.abs(cx - r.x1)) <= Math.max(3, h * 0.4)))) {
        art.push(w);
        continue;
      }
    }
    // A bubble read cut short at the bubble's edge ("ALB" for "ALBERT!"): the page read
    // has the whole word, so it replaces the stub. At the left edge it is the word's end
    // that is left ("scope" for "telescope" in a bubble running off).
    const stub = have.find((h) => overlap(w, h) > 0.1);
    const hl = stub?.text.replace(/[^\p{L}]/gu, "") ?? "";
    const sh = stub ? stub.y1 - stub.y0 : 0;
    const cutShort =
      stub &&
      // A lone letter that is no word counts too ("M," for "FORM," at a bubble's cut-off left edge),
      // when the page read's word is a real one. (Not digits: "15" is "IS" and the
      // page read's "To." is wrong.)
      (hl.length >= 2 || (hl.length === 1 && !/^[AIai]$/.test(hl) && isWord(letters))) &&
      ((letters.startsWith(hl) && w.x0 <= stub.x0 + sh * 0.5) || (letters.toLowerCase().endsWith(hl.toLowerCase()) && w.x1 >= stub.x1 - sh * 0.5)) &&
      ((!isWord(hl) && letters.length > hl.length && w.confidence >= 80) || (letters.length >= hl.length + 2 && w.confidence >= 90)) &&
      !have.some((h) => h !== stub && overlap(w, h) > 0);
    if (stub && cutShort) {
      Object.assign(stub, { text: w.text, confidence: w.confidence, x0: Math.min(stub.x0, w.x0), x1: Math.max(stub.x1, w.x1) });
      continue;
    }
    if (taken(w, have) || taken(w, out)) continue;
    out.push(w);
  }
  // A lone "I" or "A" out in the art is usually texture, but not on a line of words
  // ("I WANT TO SEE IT!" in a bubble detection missed). In lettering with small letters the
  // word is "a": "found a shiny brass key", "to light a lantern inside" both lost theirs
  // on a black caption, which only the whole-page reads had.
  for (const w of page) {
    const core = w.text.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
    if (!/^[AIa]$/.test(core) || w.confidence < 85 || inBubble(w) || !plausibleBox(w) || taken(w, have) || taken(w, out)) continue;
    if (caps && core === "I" && letterH && w.y1 - w.y0 < 0.65 * letterH) continue;
    // Nor one much taller than the capitals: a bubble's outline beside its line ("AND I LEMONADE",
    // a bar 19 px tall by 11 px lettering).
    if (caps && core === "I" && letterH && tallBar(w)) continue;
    const h = w.y1 - w.y0;
    // Nor a bubble's own outline, read as a bar at the end of one of its lines ("IF THE I
    // GAMBLE", "THE TRAIL OF I LANTERNS"): a bar on a bubble's left or right edge.
    const cx = (w.x0 + w.x1) / 2;
    const cy = (w.y0 + w.y1) / 2;
    if (core === "I" && bubbleBoxes.some((r) => cy >= r.y0 && cy <= r.y1 && Math.min(Math.abs(cx - r.x0), Math.abs(cx - r.x1)) <= Math.max(3, h * 0.4))) continue;
    const onLine = [...have, ...out].some((o) => {
      const oh = o.y1 - o.y0;
      return Math.abs((o.y0 + o.y1) / 2 - (w.y0 + w.y1) / 2) < Math.min(h, oh) * 0.5 && Math.max(o.x0, w.x0) - Math.min(o.x1, w.x1) <= Math.max(h, oh) * 1.2 && /\p{L}{2}/u.test(o.text);
    });
    if (onLine) out.push(w);
  }
  return out;
}

/**
 * A "bubble" that is just a scrap like "AN", "(CD" or "7]": OCR reading a
 * patch of pale art. Real bubbles that short ("NO!") are read confidently.
 */
export function isScrap(b: Bubble, isWord: IsWord): boolean {
  const letters = b.words.map((w) => w.text).join("").replace(/[^\p{L}]/gu, "");
  if (letters.length >= 3) return false;
  // A bar in the art reads as a very sure "I", so one letter alone doesn't count.
  return !b.words.some((w) => w.confidence >= 90 && isWord(w.text) && w.text.replace(/[^\p{L}]/gu, "").length >= 2);
}

/** Merge one-word lines that sit on the same text line back into lines. */
function joinLines(lines: LineBox[]): LineBox[] {
  const out: LineBox[] = [];
  for (const l of [...lines].sort((a, b) => a.y0 - b.y0)) {
    const h = l.y1 - l.y0;
    const cy = (l.y0 + l.y1) / 2;
    const same = out.find((o) => {
      const oh = o.y1 - o.y0;
      const ocy = (o.y0 + o.y1) / 2;
      return Math.abs(cy - ocy) < Math.min(h, oh) * 0.5;
    });
    if (same) {
      same.words = [...same.words, ...l.words].sort((a, b) => a.x0 - b.x0);
      Object.assign(same, unionBox([same, l]));
    } else out.push({ ...l, words: [...l.words] });
  }
  return out;
}

const localAssets = new Map<string, Promise<string | null>>();

/** Check once whether a local tessdata asset (model or worker runtime) is served alongside the app. */
function findLocalAsset(subdir: string, file: string, minBytes: number): Promise<string | null> {
  if (typeof fetch !== "function" || typeof window === "undefined") return Promise.resolve(null);
  const key = `${subdir}/${file}`;
  let p = localAssets.get(key);
  if (!p) {
    p = (async () => {
      const dir = `${import.meta.env.BASE_URL}tessdata/${subdir}`;
      try {
        const r = await fetch(`${dir}/${file}`, { method: "HEAD" });
        const ct = (r.headers.get("content-type") ?? "").toLowerCase();
        const len = Number(r.headers.get("content-length") ?? "0");
        if (r.ok && !ct.includes("text/html") && (len === 0 || len > minBytes)) return dir;
      } catch {}
      return null;
    })();
    localAssets.set(key, p);
  }
  return p;
}

/** Configured URL for the optional local macOS Apple Vision helper, or null if disabled. */
export function configuredVisionUrl(): string | null {
  if (typeof window === "undefined") return null;
  if ((globalThis as { __DISABLE_VISION?: boolean }).__DISABLE_VISION) return null;
  const override = (globalThis as { __VISION_URL?: string }).__VISION_URL;
  if (override) return override.replace(/\/$/, "");
  let url = "http://127.0.0.1:8098";
  try {
    const saved = localStorage.getItem("ebooks-vision-url");
    if (saved === "off") return null;
    if (saved) url = saved.replace(/\/$/, "");
  } catch {}
  return url;
}

/** Probe for the optional local macOS Apple Vision OCR helper (tools/vision-ocr). */
export async function checkVisionServer(): Promise<string | null> {
  if (typeof fetch !== "function") return null;
  const override = (globalThis as { __VISION_URL?: string }).__VISION_URL;
  if (override) return override.replace(/\/$/, "");
  const url = configuredVisionUrl();
  if (!url) return null;
  try {
    const r = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(450) });
    if (r.ok) {
      const j = (await r.json()) as { ok?: boolean };
      if (j?.ok) return url;
    }
  } catch {}
  return null;
}

const findVisionServer = checkVisionServer;

let visionFailures = 0;

/** Run Apple Vision OCR on a single PNG bubble crop via the local macOS helper. */
async function recognizeWithVision(url: string, blob: Blob, scale: number, dx: number, dy: number): Promise<LineBox[]> {
  if (visionFailures >= 3) return [];
  try {
    const r = await fetch(`${url}/ocr`, {
      method: "POST",
      headers: { "Content-Type": blob.type || "image/png" },
      body: blob,
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) {
      visionFailures++;
      return [];
    }
    visionFailures = 0;
    const data = (await r.json()) as { lines?: { words?: WordBox[] }[] };
    const out: LineBox[] = [];
    for (const l of data.lines ?? []) {
      const words = (l.words ?? [])
        .map((w) => ({
          text: w.text.trim(),
          confidence: w.confidence,
          x0: w.x0 / scale + dx,
          y0: w.y0 / scale + dy,
          x1: w.x1 / scale + dx,
          y1: w.y1 / scale + dy,
        }))
        .filter((w) => w.text !== "");
      if (words.length) out.push({ words, ...unionBox(words) });
    }
    return out;
  } catch {
    visionFailures++;
    return [];
  }
}

let llmDisabled = false;

/** Constrained A/B disambiguation via macOS on-device FoundationModels (vision-ocr POST /choose). */
async function chooseWithLocalLlm(
  url: string,
  items: { sentence: string; a: string; b: string }[],
): Promise<string[] | null> {
  if (llmDisabled || !items.length) return null;
  try {
    const r = await fetch(`${url}/choose`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      if (r.status === 404) llmDisabled = true;
      return null;
    }
    const data = (await r.json()) as { available?: boolean; choices?: string[] };
    if (!data.available || !Array.isArray(data.choices)) {
      llmDisabled = true;
      return null;
    }
    return data.choices;
  } catch {
    return null;
  }
}

export interface OcrSession {
  readBatch(images: Blob[]): Promise<OcrPageResult[]>;
  close(): Promise<void>;
}

/**
 * Open a reusable pool of Tesseract.js workers so a long multi-batch re-read
 * spawns and loads WASM models once instead of tearing down workers every few pages.
 */
export async function createOcrSession(opts: OcrOptions): Promise<OcrSession> {
  const langs = opts.languages.length ? opts.languages.join("+") : "eng";
  const n = Math.max(1, opts.workers);
  const pool = new Pool();
  const [runtimePath, stockLangPath, comicLangPath, visionUrl] = await Promise.all([
    findLocalAsset("runtime", "worker.min.js", 10_000),
    langs === "eng" ? findLocalAsset("stock", "eng.traineddata.gz", 100_000) : Promise.resolve(null),
    opts.comic && langs === "eng" ? findLocalAsset("comic", "eng.traineddata.gz", 100_000) : Promise.resolve(null),
    opts.comic && langs === "eng" ? findVisionServer() : Promise.resolve(null),
  ]);
  if (visionUrl) visionFailures = 0;
  const runtimeOpts: PoolWorkerOpts = runtimePath
    ? { workerPath: `${runtimePath}/worker.min.js`, corePath: runtimePath, workerBlobURL: false }
    : {};
  const stockOpts: PoolWorkerOpts | undefined = stockLangPath
    ? { ...runtimeOpts, langPath: stockLangPath, cachePath: "tessdata-stock" }
    : runtimePath
      ? runtimeOpts
      : undefined;
  const comicPool = comicLangPath ? new Pool("comic-") : undefined;
  const comicOpts: PoolWorkerOpts | undefined = comicLangPath
    ? { ...runtimeOpts, langPath: comicLangPath, cachePath: "tessdata-comic" }
    : undefined;
  const abort = () => {
    void pool.stop();
    if (comicPool) void comicPool.stop();
  };
  opts.signal?.addEventListener("abort", abort, { once: true });
  try {
    // With kept reads (checking tools), workers start only when a read is not kept.
    if ((globalThis as { __ocrCache?: OcrCache }).__ocrCache) {
      pool.startLater(n, langs, stockOpts);
      if (comicPool) comicPool.startLater(Math.min(2, n), langs, comicOpts);
    } else {
      await Promise.all([
        pool.start(n, langs, opts.onWorkerReady, stockOpts),
        comicPool ? comicPool.start(Math.min(2, n), langs, undefined, comicOpts) : Promise.resolve(),
      ]);
    }
  } catch (e) {
    opts.signal?.removeEventListener("abort", abort);
    await Promise.all([pool.stop(), comicPool ? comicPool.stop() : Promise.resolve()]);
    throw e;
  }

  return {
    async readBatch(images: Blob[]): Promise<OcrPageResult[]> {
      const results: OcrPageResult[] = new Array(images.length);
      const book: BookPage[] = [];
      let done = 0;
      // Prepared once; a page read again (after a failure, or for a table's columns) uses the same.
      const prepared = new Map<number, PreparedPage | null>();
      const prepare = async (index: number) => {
        if (!opts.prepare || opts.comic) return null;
        if (!prepared.has(index)) prepared.set(index, await opts.prepare(images[index], index));
        return prepared.get(index) ?? null;
      };
      const readPage = async (index: number): Promise<Omit<OcrPageResult, "index">> => {
        const img = images[index];
        try {
          if (opts.comic) return await readComicPage(pool, img, comicPool, visionUrl);
          const { data: _, tail: __, ...rest } = (book[index] = await readBookPage(pool, img, opts.photo, undefined, undefined, await prepare(index)));
          return rest;
        } catch (e) {
          // Cancelling stops the workers mid-page; that is not this page's fault.
          if (opts.signal?.aborted) throw e;
          // One bad file (an empty or cut-off screenshot) should not lose the whole book.
          return { text: "", confidence: 0, bubbles: [], width: 0, height: 0, error: describePageError(e, img.size) };
        }
      };
      // Each page decodes its full-size image as soon as it starts, so only start a
      // few more than there are workers. Starting every page at once held a whole
      // book of decoded screenshots in memory and the last pages failed to decode.
      let next = 0;
      await Promise.all(
        Array.from({ length: Math.min(images.length, n + 1) }, async () => {
          while (next < images.length) {
            if (opts.signal?.aborted) return;
            const index = next++;
            const r = { index, ...(await readPage(index)) };
            results[index] = r;
            opts.onPage?.(r, ++done, images.length);
          }
        }),
      );
      // A page that failed may only have failed for lack of memory: try each once more on its own.
      for (const [index, r] of results.entries()) {
        if (!r?.error || opts.signal?.aborted) continue;
        const again = await readPage(index);
        if (again.error) continue;
        results[index] = { index, ...again };
        opts.onPage?.(results[index], done, images.length);
      }
      // Pages are read in parallel, so a table that runs over a page break is
      // only continued once both pages are in: the next page is re-read with the
      // table's columns (its Tesseract result is reused, so this is quick).
      for (let i = 1; i < book.length; i++) {
        const tail = book[i - 1]?.tail;
        if (!tail || !book[i] || opts.signal?.aborted) continue;
        const again = await readBookPage(pool, images[i], opts.photo, tail, book[i].data, await prepare(i));
        if (again.text === book[i].text) continue;
        book[i] = again;
        const { data: _, tail: __, ...rest } = again;
        results[i] = { index: i, ...rest };
        opts.onPage?.(results[i], done, images.length);
      }
      return results;
    },
    async close(): Promise<void> {
      opts.signal?.removeEventListener("abort", abort);
      await Promise.all([pool.stop(), comicPool ? comicPool.stop() : Promise.resolve()]);
    },
  };
}

/**
 * OCR a list of page images in the browser with a pool of Tesseract.js
 * workers (defaults to 4). Results come back in page order.
 */
export async function ocrPages(images: Blob[], opts: OcrOptions): Promise<OcrPageResult[]> {
  const n = Math.max(1, Math.min(opts.workers, opts.comic ? opts.workers : images.length || 1));
  const session = await createOcrSession({ ...opts, workers: n });
  try {
    const results = await session.readBatch(images);
    if (opts.comic && results.length >= 3) {
      const [isWord, common] = await Promise.all([loadDictionary(), loadCommonWords()]);
      if (applyBookGlossary(results, isWord, common) > 0) {
        for (const r of results) r.text = r.bubbles.map(bubbleText).join("\n\n");
      }
    }
    return results;
  } finally {
    await session.close();
  }
}

/** Split page lines into the same paragraphs linesToText found (it marks them with blank lines). */
function paragraphsFromText(lines: LineBox[], text: string): Bubble[] {
  const sorted = [...lines].sort((a, b) => a.y0 - b.y0);
  const counts = text.split("\n\n").map((p) => p.split("\n").length);
  const out: Bubble[] = [];
  let i = 0;
  for (const c of counts) {
    const group = sorted.slice(i, i + c);
    i += c;
    if (!group.length) continue;
    out.push({
      words: group.flatMap((l) => l.words),
      x0: Math.min(...group.map((l) => l.x0)),
      y0: Math.min(...group.map((l) => l.y0)),
      x1: Math.max(...group.map((l) => l.x1)),
      y1: Math.max(...group.map((l) => l.y1)),
    });
  }
  return out;
}
