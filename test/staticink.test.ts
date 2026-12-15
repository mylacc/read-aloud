import { describe, expect, it } from "vitest";
import { blankStaticInk, findStaticInk, luminance } from "../src/lib/staticink";

const W = 200;
const H = 100;

/** A dark-theme e-reader page with light "text" blocks. */
function page(draw: (fill: (x0: number, y0: number, x1: number, y1: number, v?: number) => void) => void): Uint8ClampedArray {
  const d = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) d[i * 4 + 3] = 255;
  draw((x0, y0, x1, y1, v = 220) => {
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const o = (y * W + x) * 4;
        d[o] = d[o + 1] = d[o + 2] = v;
      }
  });
  return d;
}

/** A line of text: letter strokes that fall differently on every page. */
function textLine(fill: (x0: number, y0: number, x1: number, y1: number) => void, n: number, x0: number, x1: number, y0: number, y1: number) {
  for (let x = x0; x < x1; x++) if ((x * 7 + n * 11) % 5 < 2) fill(x, y0, x + 1, y1);
}

/** Page n: a toolbar (same on every page), a moving slider thumb, and text where text always starts. */
const withToolbar = (n: number) =>
  page((fill) => {
    fill(10, 3, 60, 10); // navigation bar label
    fill(80, 3, 140, 10); // title
    fill(0, 13, W, 14, 120); // separator line
    fill(20, 90, 180, 91, 120); // slider track
    fill(20 + n * 15, 87, 26 + n * 15, 94); // slider thumb: moves
    textLine(fill, n, 15, 180, 17, 22); // first text line, just under the bar, at the same height on every page
    textLine(fill, n, 30, 170, 40, 45); // body text
  });

describe("reading-app toolbars on screenshots", () => {
  it("finds the ink every page shares, and not the text or the moving slider thumb", () => {
    const pages = Array.from({ length: 8 }, (_, n) => withToolbar(n));
    const ink = findStaticInk(pages, W, H)!;
    expect(ink).not.toBeNull();
    expect(ink.bg).toEqual([0, 0, 0]);
    const at = (x: number, y: number) => ink.value[y * W + x];
    expect(at(30, 5)).toBeGreaterThan(0); // toolbar text
    expect(at(100, 13)).toBeGreaterThan(0); // separator
    expect(at(100, 90)).toBeGreaterThan(0); // slider track
    expect(at(30, 18)).toBe(0); // first line of text
    expect(at(40, 89)).toBe(0); // thumb
  });

  it("paints the toolbar out and leaves the page's own text", () => {
    const pages = Array.from({ length: 8 }, (_, n) => withToolbar(n));
    const ink = findStaticInk(pages, W, H)!;
    const p = withToolbar(2);
    const textBefore = [...Array(165).keys()].map((i) => p[(19 * W + 15 + i) * 4]);
    expect(blankStaticInk(p, W, H, ink)).toBeGreaterThan(0);
    const lum = (x: number, y: number) => luminance(p[(y * W + x) * 4], p[(y * W + x) * 4 + 1], p[(y * W + x) * 4 + 2]);
    expect(lum(30, 5)).toBe(0);
    expect(lum(100, 13)).toBe(0);
    expect(lum(52, 88)).toBe(0); // the slider thumb, which moves, goes with the track it sits on
    // The first text line starts 3 px under the bar: its middle row is kept.
    expect([...Array(165).keys()].map((i) => p[(19 * W + 15 + i) * 4])).toEqual(textBefore);
  });

  it("finds nothing on ordinary book pages, and leaves a page without the toolbar alone", () => {
    const plain = Array.from({ length: 8 }, (_, n) => page((fill) => fill(20, 30 + n * 4, 180, 36 + n * 4)));
    expect(findStaticInk(plain, W, H)).toBeNull();
    const ink = findStaticInk(Array.from({ length: 8 }, (_, n) => withToolbar(n)), W, H)!;
    const noBar = page((fill) => fill(10, 5, 150, 12)); // a bright block where the bar would be: not the bar's shape
    expect(blankStaticInk(noBar, W, H, ink)).toBe(0);
    expect(findStaticInk([withToolbar(1), withToolbar(2), withToolbar(3)], W, H)).toBeNull(); // too few pages to tell
  });
});
