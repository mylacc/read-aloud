import type { Bubble } from "./bubbles";

/**
 * Prepare a phone photo of a page (or of an e-ink Kindle screen) for OCR and
 * for display: apply EXIF rotation, shrink to a sensible size, and boost
 * contrast in greyscale, which suits e-ink's grey-on-grey.
 */
export async function preparePhoto(file: Blob, maxSide = 2200): Promise<Blob> {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const canvas = new OffscreenCanvas(Math.round(bmp.width * scale), Math.round(bmp.height * scale));
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.filter = "grayscale(1) contrast(1.35) brightness(1.05)";
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  return canvas.convertToBlob({ type: "image/jpeg", quality: 0.88 });
}

/**
 * Big screenshot pages (a 1764x2620 PNG is ~8 MB) make a 130-page book a
 * gigabyte to upload. Re-encode anything over `maxBytes` as a good JPEG,
 * same size in pixels, so the word boxes still line up.
 */
export async function compactPage(image: Blob, maxBytes = 1_500_000): Promise<Blob> {
  if (image.size <= maxBytes) return image;
  const bmp = await createImageBitmap(image);
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  canvas.getContext("2d")!.drawImage(bmp, 0, 0);
  bmp.close();
  const jpeg = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
  return jpeg.size < image.size ? jpeg : image;
}

/** Crop a page image to the area that holds text (plus a margin) and shift the word boxes to match. */
export async function cropToText(
  image: Blob,
  width: number,
  height: number,
  bubbles: Bubble[],
): Promise<{ image: Blob; width: number; height: number; bubbles: Bubble[] }> {
  if (!bubbles.length) return { image, width, height, bubbles };
  const x0 = Math.min(...bubbles.map((b) => b.x0));
  const y0 = Math.min(...bubbles.map((b) => b.y0));
  const x1 = Math.max(...bubbles.map((b) => b.x1));
  const y1 = Math.max(...bubbles.map((b) => b.y1));
  const margin = Math.max(24, (x1 - x0) * 0.05);
  const cx = Math.max(0, Math.floor(x0 - margin));
  const cy = Math.max(0, Math.floor(y0 - margin));
  const cw = Math.min(width, Math.ceil(x1 + margin)) - cx;
  const ch = Math.min(height, Math.ceil(y1 + margin)) - cy;
  const bmp = await createImageBitmap(image);
  const canvas = new OffscreenCanvas(cw, ch);
  canvas.getContext("2d")!.drawImage(bmp, cx, cy, cw, ch, 0, 0, cw, ch);
  bmp.close();
  const shift = <T extends { x0: number; y0: number; x1: number; y1: number }>(b: T): T => ({
    ...b,
    x0: b.x0 - cx,
    y0: b.y0 - cy,
    x1: b.x1 - cx,
    y1: b.y1 - cy,
  });
  return {
    image: await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 }),
    width: cw,
    height: ch,
    // Words left outside the crop (OCR reading the page-turn arrow as "<" or ">") are dropped.
    bubbles: bubbles
      .map((b) => ({ ...shift(b), words: b.words.map(shift).filter((w) => w.x1 > 0 && w.y1 > 0 && w.x0 < cw && w.y0 < ch) }))
      .filter((b) => b.words.length),
  };
}

/**
 * The part of a page image that isn't plain border: first any black bars
 * along the edges (a Kindle capture of a page narrower than the window, even
 * with the small page-turn arrow drawn on the bar), then a plain margin in the
 * colour of the remaining corner (usually white), plus a small margin.
 */
export function contentBox(bmp: ImageBitmap, margin = 12): { x: number; y: number; w: number; h: number } {
  const { width, height } = bmp;
  const s = Math.min(1, 400 / Math.max(width, height));
  const c = new OffscreenCanvas(Math.max(1, Math.round(width * s)), Math.max(1, Math.round(height * s)));
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  const b = contentBoxOf(d, c.width, c.height);
  if (!b) return { x: 0, y: 0, w: width, h: height };
  // The margin never reaches back into a black bar on a light page. On a dark-theme page the
  // "bars" are just its black margin, so the text keeps its margin instead of touching the edge.
  const i = (b.bars.y0 * c.width + b.bars.x0) * 4;
  const darkPage = d[i] + d[i + 1] + d[i + 2] < 90;
  const bars = darkPage ? { x0: 0, y0: 0, x1: c.width - 1, y1: c.height - 1 } : b.bars;
  const x = Math.max(Math.ceil(bars.x0 / s), Math.floor(b.x0 / s) - margin);
  const y = Math.max(Math.ceil(bars.y0 / s), Math.floor(b.y0 / s) - margin);
  const x1 = Math.min(Math.floor((bars.x1 + 1) / s), width, Math.ceil((b.x1 + 1) / s) + margin);
  const y1 = Math.min(Math.floor((bars.y1 + 1) / s), height, Math.ceil((b.y1 + 1) / s) + margin);
  return { x, y, w: x1 - x, h: y1 - y };
}

/** A row or column counts as black bar when this share of it is near-black (the page-turn arrow is small). */
const BAR_SHARE = 0.85;
/**
 * ...and when what isn't black sits in one short stretch of it (the arrow). On a dark-theme
 * page a column through the ends of the lines is mostly black too, but its letters are spread
 * down the whole page: peeling those as "bar" cut the words off both sides of 65 pages of
 * a dark-theme ebook.
 */
const BAR_SPREAD = 0.2;
/**
 * The page-turn arrow is narrow: past this share of the width (or height) of peeled "bar"
 * lines carrying anything, the bars are a dark-theme page's margin with text in it (for
 * example, columns left and right of a white chart that are black except for a short
 * paragraph above the chart).
 */
const ARROW_SHARE = 0.08;

type Bounds = { x0: number; y0: number; x1: number; y1: number };

/**
 * Content bounds (inclusive, in these pixels) of RGBA data, with the area
 * inside any black bars, or null if it is all border.
 */
export function contentBoxOf(d: Uint8ClampedArray, w: number, h: number): (Bounds & { bars: Bounds }) | null {
  const dark = (x: number, y: number) => {
    const i = (y * w + x) * 4;
    return d[i] + d[i + 1] + d[i + 2] < 90;
  };
  const isBar = (len: number, darkAt: (i: number) => boolean) => {
    let n = 0;
    let first = -1;
    let last = -1;
    for (let i = 0; i < len; i++) {
      if (darkAt(i)) n++;
      else {
        if (first < 0) first = i;
        last = i;
      }
    }
    return n >= len * BAR_SHARE && (first < 0 || last - first < len * BAR_SPREAD);
  };
  const colBar = (x: number, y0: number, y1: number) => isBar(y1 - y0 + 1, (i) => dark(x, y0 + i));
  const rowBar = (y: number, x0: number, x1: number) => isBar(x1 - x0 + 1, (i) => dark(x0 + i, y));
  // 1. Peel black bars off each edge.
  let [l, t, r, btm] = [0, 0, w - 1, h - 1];
  /** Peeled lines with anything on them, across the columns and across the rows. */
  let inkCols = 0;
  let inkRows = 0;
  const anyInk = (len: number, at: (i: number) => [number, number]) => {
    for (let i = 0; i < len; i++) if (!dark(...at(i))) return 1;
    return 0;
  };
  for (; l < r && colBar(l, t, btm); l++) inkCols += anyInk(btm - t + 1, (i) => [l, t + i]);
  for (; r > l && colBar(r, t, btm); r--) inkCols += anyInk(btm - t + 1, (i) => [r, t + i]);
  for (; t < btm && rowBar(t, l, r); t++) inkRows += anyInk(r - l + 1, (i) => [l + i, t]);
  for (; btm > t && rowBar(btm, l, r); btm--) inkRows += anyInk(r - l + 1, (i) => [l + i, btm]);
  const textInBars = inkCols > w * ARROW_SHARE || inkRows > h * ARROW_SHARE;
  // A mostly black page (a night scene) is content, not bars. So is a dark-theme page (mostly
  // black inside the "bars"): its margin is as black as any bar, and a row or column through
  // one short line of text (a running head, the last line of a poem) looks like bar too.
  let inside = 0;
  for (let y = t; y <= btm; y++) for (let x = l; x <= r; x++) inside += Number(dark(x, y));
  const darkPage = inside >= (r - l + 1) * (btm - t + 1) * 0.6;
  if (r - l < w * 0.3 || btm - t < h * 0.3 || darkPage || textInBars) [l, t, r, btm] = [0, 0, w - 1, h - 1];
  // 2. Inside the bars, trim a plain margin the colour of the corner.
  const i0 = (t * w + l) * 4;
  const [br, bg, bb] = [d[i0], d[i0 + 1], d[i0 + 2]];
  let [x0, y0, x1, y1] = [r + 1, btm + 1, l - 1, t - 1];
  for (let y = t; y <= btm; y++)
    for (let x = l; x <= r; x++) {
      const i = (y * w + x) * 4;
      if (Math.abs(d[i] - br) + Math.abs(d[i + 1] - bg) + Math.abs(d[i + 2] - bb) > 40) {
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x);
        y1 = Math.max(y1, y);
      }
    }
  if (x1 < x0) return null;
  return { x0, y0, x1, y1, bars: { x0: l, y0: t, x1: r, y1: btm } };
}

/**
 * Trim blank page margins (scanned or exported comic pages often have large
 * white bands) and shift the word boxes to match. Keeps a small margin.
 */
export async function trimMargins(
  image: Blob,
  width: number,
  height: number,
  bubbles: Bubble[],
): Promise<{ image: Blob; width: number; height: number; bubbles: Bubble[] }> {
  const bmp = await createImageBitmap(image);
  const box = contentBox(bmp);
  bmp.close();
  // Not worth re-encoding for a sliver.
  if (box.w * box.h > width * height * 0.9) return { image, width, height, bubbles };
  return cropBox(image, box.x, box.y, box.w, box.h, bubbles);
}

async function cropBox(
  image: Blob,
  cx: number,
  cy: number,
  cw: number,
  ch: number,
  bubbles: Bubble[],
): Promise<{ image: Blob; width: number; height: number; bubbles: Bubble[] }> {
  const bmp = await createImageBitmap(image);
  const canvas = new OffscreenCanvas(cw, ch);
  canvas.getContext("2d")!.drawImage(bmp, cx, cy, cw, ch, 0, 0, cw, ch);
  bmp.close();
  const shift = <T extends { x0: number; y0: number; x1: number; y1: number }>(b: T): T => ({
    ...b,
    x0: b.x0 - cx,
    y0: b.y0 - cy,
    x1: b.x1 - cx,
    y1: b.y1 - cy,
  });
  const type = image.type === "image/png" ? "image/png" : "image/jpeg";
  return {
    image: await canvas.convertToBlob({ type, quality: 0.9 }),
    width: cw,
    height: ch,
    // Words left outside the crop (OCR reading the page-turn arrow as "<" or ">") are dropped.
    bubbles: bubbles
      .map((b) => ({ ...shift(b), words: b.words.map(shift).filter((w) => w.x1 > 0 && w.y1 > 0 && w.x0 < cw && w.y0 < ch) }))
      .filter((b) => b.words.length),
  };
}
