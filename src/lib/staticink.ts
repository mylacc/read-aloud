import type { Box } from "./bubbles";

// A reading app's own toolbars captured with every page. Browser-based e-readers often show a
// library bar along the top and a progress slider along the bottom while the pointer is over
// the page; a whole book captured that way has them on every screenshot. The page reader then
// took each for a picture, and the top bar swallowed the first line of text under it. They are
// found by what no book page has: ink that sits on exactly the same pixels on page after page.
// Pictures are looked for (and cropped) on the page with those pixels painted over in the
// background colour, and words read on them are dropped. The text itself is read from the page
// as captured, because painting over bright toolbar text can shift Tesseract's page binarization.

/** Ink pixels shared by most of a book's screenshots, near the top and bottom edges. */
export interface StaticInk {
  width: number;
  height: number;
  /** Per pixel: 0 for none, else the shared ink's luminance + 1. */
  value: Uint8Array;
  /** The page background, painted over the toolbar. */
  bg: [number, number, number];
  /** How many pixels are static ink (for messages and tests). */
  pixels: number;
}

/** A page made ready to read. */
export interface PreparedPage {
  /** The page with its toolbar painted over, for finding pictures and cropping them. */
  image: Blob;
  /** True for a word read on the toolbar (navigation bar, running title, progress label). */
  onToolbar: (word: Box) => boolean;
}

/** Share of a word's box covered by toolbar ink that makes it the toolbar's word: letters cover a quarter or more. */
const ON_TOOLBAR = 0.1;

/** For telling words on the toolbar apart from the book's: how much of a box is static ink. */
function toolbarTest(ink: StaticInk): (b: Box) => boolean {
  const { width: w, height: h } = ink;
  // Summed-area table of the static ink.
  const sum = new Int32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += ink.value[y * w + x] ? 1 : 0;
      sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + row;
    }
  }
  return (b) => {
    const x0 = Math.max(0, Math.floor(b.x0)), y0 = Math.max(0, Math.floor(b.y0));
    const x1 = Math.min(w, Math.ceil(b.x1)), y1 = Math.min(h, Math.ceil(b.y1));
    if (x1 <= x0 || y1 <= y0) return false;
    const n = sum[y1 * (w + 1) + x1] - sum[y0 * (w + 1) + x1] - sum[y1 * (w + 1) + x0] + sum[y0 * (w + 1) + x0];
    return n >= (x1 - x0) * (y1 - y0) * ON_TOOLBAR;
  };
}

/** Only these top and bottom fractions of a page are searched: toolbars sit along the edges. */
const BAND = 0.25;
/** Luminance difference from the background that counts as ink. */
const INK = 40;
/** Same pixel on two pages: luminance within this. */
const SAME = 12;
/**
 * Share of the sampled pages that must show the ink. Justified text starts and ends its
 * lines at the same pixels on every page, so some letter edges agree on many pages too.
 */
const SHARE = 0.8;
/** A piece of static ink smaller than this (pixels) is letters that happened to line up, not a toolbar. */
const MIN_PIECE = 40;
/** Pixels around the toolbar's ink also painted (anti-aliased edges). */
const GROW = 3;
/**
 * Ink joined to the toolbar's, within this many rows of it, is the toolbar too: a progress
 * slider's coloured fill and its thumb move from page to page, and a toolbar caught sliding
 * in sits a few pixels off. The book's text keeps a line gap away, so it is never joined.
 */
const REACH = 24;
/** Fewer static pixels than this is a coincidence, not a toolbar. */
const MIN_PIXELS = 400;

export const luminance = (r: number, g: number, b: number) => (r * 299 + g * 587 + b * 114) / 1000;

/** Rows a toolbar can be in: the top and bottom bands. */
function inBand(y: number, h: number): boolean {
  return y < h * BAND || y >= h * (1 - BAND);
}

/**
 * Find the static ink of a set of same-size pages, from their RGBA pixels (at least
 * 4 pages; a sample of a book's pages is enough). Null when there is none.
 */
export function findStaticInk(pages: Uint8ClampedArray[], width: number, height: number): StaticInk | null {
  const k = pages.length;
  if (k < 4) return null;
  const need = Math.ceil(k * SHARE);
  // Background: the commonest colour in the bands of the first page.
  const counts = new Map<number, number>();
  const first = pages[0];
  for (let y = 0; y < height; y += 2) {
    if (!inBand(y, height)) continue;
    for (let x = 0; x < width; x += 2) {
      const o = (y * width + x) * 4;
      const key = (first[o] << 16) | (first[o + 1] << 8) | first[o + 2];
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  let bgKey = 0;
  let best = -1;
  for (const [key, n] of counts) if (n > best) [bgKey, best] = [key, n];
  const bg: [number, number, number] = [(bgKey >> 16) & 255, (bgKey >> 8) & 255, bgKey & 255];
  const bgLum = luminance(...bg);

  const value = new Uint8Array(width * height);
  const lum = new Float32Array(k);
  let pixels = 0;
  for (let y = 0; y < height; y++) {
    if (!inBand(y, height)) continue;
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const o = i * 4;
      let inkPages = 0;
      for (let j = 0; j < k; j++) {
        const p = pages[j];
        lum[j] = luminance(p[o], p[o + 1], p[o + 2]);
        if (Math.abs(lum[j] - bgLum) > INK) inkPages++;
      }
      if (inkPages < need) continue;
      // The value most pages agree on.
      for (let j = 0; j < k; j++) {
        if (Math.abs(lum[j] - bgLum) <= INK) continue;
        let agree = 0;
        for (let m = 0; m < k; m++) if (Math.abs(lum[m] - lum[j]) <= SAME) agree++;
        if (agree >= need) {
          value[i] = Math.min(255, Math.round(lum[j]) + 1);
          pixels++;
          break;
        }
      }
    }
  }
  pixels -= dropSmallPieces(value, width, height);
  return pixels >= MIN_PIXELS ? { width, height, value, bg, pixels } : null;
}

/** Clear the pieces of static ink (8-connected) under MIN_PIECE pixels; returns how many pixels went. */
function dropSmallPieces(value: Uint8Array, width: number, height: number): number {
  const seen = new Uint8Array(value.length);
  let dropped = 0;
  const piece: number[] = [];
  for (let start = 0; start < value.length; start++) {
    if (!value[start] || seen[start]) continue;
    piece.length = 0;
    seen[start] = 1;
    piece.push(start);
    for (let n = 0; n < piece.length; n++) {
      const i = piece[n];
      const x = i % width;
      const y = (i - x) / width;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || xx >= width || yy < 0 || yy >= height) continue;
          const j = yy * width + xx;
          if (value[j] && !seen[j]) {
            seen[j] = 1;
            piece.push(j);
          }
        }
    }
    if (piece.length < MIN_PIECE) {
      for (const i of piece) value[i] = 0;
      dropped += piece.length;
    }
  }
  return dropped;
}

/**
 * Paint a page's toolbar over with the background, in place: the static ink where this
 * page shows it, and a few pixels around it. Returns how many pixels were painted.
 * A page of another size, or one whose pixels there differ (no toolbar on it), is left alone.
 */
export function blankStaticInk(rgba: Uint8ClampedArray, width: number, height: number, ink: StaticInk): number {
  if (width !== ink.width || height !== ink.height) return 0;
  // Any ink there counts: the toolbar can be caught part way through fading in or out.
  const bgLum = luminance(...ink.bg);
  const hit = new Uint8Array(width * height);
  let any = 0;
  for (let i = 0; i < hit.length; i++) {
    if (!ink.value[i]) continue;
    const o = i * 4;
    if (Math.abs(luminance(rgba[o], rgba[o + 1], rgba[o + 2]) - bgLum) > INK / 2) {
      hit[i] = 1;
      any++;
    }
  }
  // A page without the toolbar can still have ink on some of its pixels; one with it shows nearly all.
  if (any < ink.pixels * 0.6) return 0;
  // Take in the ink joined to it, near it.
  const near = nearStatic(ink);
  const queue: number[] = [];
  for (let i = 0; i < hit.length; i++) if (hit[i]) queue.push(i);
  for (let n = 0; n < queue.length; n++) {
    const i = queue[n];
    const x = i % width;
    for (const j of [x > 0 ? i - 1 : -1, x < width - 1 ? i + 1 : -1, i - width, i + width]) {
      if (j < 0 || j >= hit.length || hit[j] || !near[(j - (j % width)) / width]) continue;
      const o = j * 4;
      if (Math.abs(luminance(rgba[o], rgba[o + 1], rgba[o + 2]) - bgLum) <= INK / 2) continue;
      hit[j] = 1;
      queue.push(j);
    }
  }
  let painted = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!hit[y * width + x]) continue;
      for (let dy = -GROW; dy <= GROW; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= height || !inBand(yy, height)) continue;
        for (let dx = -GROW; dx <= GROW; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          const o = (yy * width + xx) * 4;
          if (rgba[o] === ink.bg[0] && rgba[o + 1] === ink.bg[1] && rgba[o + 2] === ink.bg[2]) continue;
          rgba[o] = ink.bg[0];
          rgba[o + 1] = ink.bg[1];
          rgba[o + 2] = ink.bg[2];
          rgba[o + 3] = 255;
          painted++;
        }
      }
    }
  }
  return painted;
}

const nearCache = new WeakMap<StaticInk, Uint8Array>();

/**
 * Rows within REACH of a row with static ink. Across the whole width: a slider's track
 * is static only where its moving fill never reaches on most pages, so the fill and the
 * thumb can be far along the row from it (joined to it all the same).
 */
function nearStatic(ink: StaticInk): Uint8Array {
  let near = nearCache.get(ink);
  if (near) return near;
  const { width: w, height: h } = ink;
  const rows = new Uint8Array(h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (ink.value[y * w + x]) {
        rows[y] = 1;
        break;
      }
  near = new Uint8Array(h);
  for (let y = 0; y < h; y++) if (rows[y]) near.fill(1, Math.max(0, y - REACH), Math.min(h, y + REACH + 1));
  nearCache.set(ink, near);
  return near;
}

// ---------- in the browser ----------

/** Up to this many pages, spread through the book, are compared. */
const SAMPLES = 16;

async function pixels(blob: Blob): Promise<ImageData> {
  const bmp = await createImageBitmap(blob);
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.drawImage(bmp, 0, 0);
  bmp.close();
  return g.getImageData(0, 0, c.width, c.height);
}

/**
 * For the screenshots of one book: a function that prepares a page by painting out the
 * reading app's toolbars (null for a page without them), or null when the book's pages
 * have none (most books).
 */
export async function toolbarBlanker(images: Blob[]): Promise<((img: Blob) => Promise<PreparedPage | null>) | null> {
  if (images.length < 4) return null;
  const picks = [...new Set(Array.from({ length: Math.min(SAMPLES, images.length) }, (_, i) => Math.floor(((i + 0.5) * images.length) / Math.min(SAMPLES, images.length))))];
  const read = [];
  for (const i of picks) {
    try {
      read.push(await pixels(images[i]));
    } catch {
      /* an unreadable page is reported when it is read */
    }
  }
  // The commonest page size; a screenshot of another size can't share the toolbar's pixels.
  const sizes = new Map<string, number>();
  for (const r of read) sizes.set(`${r.width}x${r.height}`, (sizes.get(`${r.width}x${r.height}`) ?? 0) + 1);
  const [size] = [...sizes].sort((a, b) => b[1] - a[1])[0] ?? [];
  if (!size) return null;
  const [width, height] = size.split("x").map(Number);
  const ink = findStaticInk(read.filter((r) => r.width === width && r.height === height).map((r) => r.data), width, height);
  if (!ink) return null;
  const onToolbar = toolbarTest(ink);
  return async (img) => {
    const p = await pixels(img);
    if (!blankStaticInk(p.data, p.width, p.height, ink)) return null;
    const c = new OffscreenCanvas(p.width, p.height);
    c.getContext("2d")!.putImageData(p, 0, 0);
    return { image: await c.convertToBlob({ type: "image/png" }), onToolbar };
  };
}
