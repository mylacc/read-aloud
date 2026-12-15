import { describe, expect, it } from "vitest";
import { contentBoxOf } from "../src/lib/snap";

/** An RGBA image filled by a colour function. */
function img(w: number, h: number, at: (x: number, y: number) => [number, number, number]): Uint8ClampedArray {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [r, g, b] = at(x, y);
      d.set([r, g, b, 255], (y * w + x) * 4);
    }
  return d;
}

describe("contentBoxOf", () => {
  it("drops a Kindle black bar on the right, page-turn arrow and all, then the white margin", () => {
    // 200x100: white page in x<110 with art at 10..99 x 10..89, black bar beyond, a grey arrow on the bar.
    const d = img(200, 100, (x, y) => {
      if (x >= 110) return x >= 190 && y >= 45 && y <= 54 ? [200, 200, 200] : [0, 0, 0];
      if (x >= 10 && x < 100 && y >= 10 && y < 90) return [40, 120, 200];
      return [255, 255, 255];
    });
    expect(contentBoxOf(d, 200, 100)).toEqual({ x0: 10, y0: 10, x1: 99, y1: 89, bars: { x0: 0, y0: 0, x1: 109, y1: 99 } });
  });

  it("still trims plain black bars around a page", () => {
    // Art right up to the page edges, black bars left and right.
    const d = img(100, 100, (x, y) => (x >= 20 && x < 80 ? ((x + y) % 2 ? [250, 250, 250] : [40, 90, 200]) : [0, 0, 0]));
    const b = contentBoxOf(d, 100, 100)!;
    expect([b.x0, b.x1]).toEqual([20, 79]);
  });

  it("keeps a mostly black page whole", () => {
    const d = img(100, 100, (x, y) => (x === 50 && y === 50 ? [255, 255, 255] : [5, 5, 5]));
    expect(contentBoxOf(d, 100, 100)).toMatchObject({ x0: 50, y0: 50, x1: 50, y1: 50, bars: { x0: 0, x1: 99 } });
  });

  it("keeps the ends of the lines on a dark-theme page", () => {
    // 200x100 black page, grey text lines (rows 10+8k, 3 px tall) from x=5 to x=194; short lines
    // leave the columns near the edges over 85% black, but their letters run down the whole page.
    const d = img(200, 100, (x, y) => {
      const line = Math.floor((y - 10) / 8);
      const inLine = y >= 10 && y < 90 && (y - 10) % 8 < 3;
      const end = line % 3 === 0 ? 194 : 120;
      return inLine && x >= 5 && x <= end ? [180, 180, 180] : [0, 0, 0];
    });
    const b = contentBoxOf(d, 200, 100)!;
    expect([b.x0, b.x1]).toEqual([5, 194]);
  });

  it("keeps a dark-theme page's running head and the short last lines of a poem", () => {
    // 200x100 black page: a grey head at x 60..195 on rows 2..4, prose 10..60, a poem at x 30..60 on rows 70..95.
    const d = img(200, 100, (x, y) => {
      const head = y >= 2 && y <= 4 && x >= 60 && x <= 195;
      const prose = y >= 10 && y < 60 && (y - 10) % 8 < 3 && x >= 10 && x <= 150;
      const poem = y >= 70 && y <= 95 && (y - 70) % 8 < 3 && x >= 30 && x <= 60;
      return head || prose || poem ? [170, 170, 170] : [0, 0, 0];
    });
    expect(contentBoxOf(d, 200, 100)).toMatchObject({ x0: 10, y0: 2, x1: 195, y1: 95 });
  });

  it("keeps a dark-theme paragraph above a white chart", () => {
    // 200x100 black page: four grey lines at x 10..190 on rows 5..25 (under BAR_SPREAD of a
    // column), then a white chart at x 60..140 on rows 35..95. Peeling the black columns down
    // to the chart would take the paragraph into the "content" as part of the picture.
    const d = img(200, 100, (x, y) => {
      const para = y >= 5 && y < 25 && (y - 5) % 5 < 2 && x >= 10 && x <= 190;
      const chart = y >= 35 && y <= 95 && x >= 60 && x <= 140;
      return chart ? [255, 255, 255] : para ? [170, 170, 170] : [0, 0, 0];
    });
    expect(contentBoxOf(d, 200, 100)).toMatchObject({ x0: 10, y0: 5, x1: 190, y1: 95, bars: { x0: 0, y0: 0, x1: 199, y1: 99 } });
  });
});
