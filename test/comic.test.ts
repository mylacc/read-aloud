import { describe, expect, it } from "vitest";
import { darkCaptionBoxes, detectBubbles, lightTextToDark, stretchPaleInk, type Pixels } from "../src/lib/comic";

function canvas(w: number, h: number, bg: [number, number, number]): Pixels & { set(x: number, y: number, c: [number, number, number]): void } {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([...bg, 255], i * 4);
  return { width: w, height: h, data, set: (x, y, c) => data.set([...c, 255], (y * w + x) * 4) };
}

const WHITE: [number, number, number] = [255, 255, 255];
const INK: [number, number, number] = [10, 10, 10];

function ellipse(img: ReturnType<typeof canvas>, cx: number, cy: number, rx: number, ry: number, withText: boolean) {
  for (let y = cy - ry - 2; y <= cy + ry + 2; y++) {
    for (let x = cx - rx - 2; x <= cx + rx + 2; x++) {
      const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
      if (d <= 1) img.set(x, y, WHITE);
      else if (d <= 1.15) img.set(x, y, INK); // outline
    }
  }
  if (withText) for (let x = cx - rx / 2; x < cx + rx / 2; x += 3) for (let y = cy - 3; y <= cy + 3; y++) img.set(x, y, INK);
}

describe("detectBubbles", () => {
  it("finds lettered white bubbles on coloured art and skips empty or huge white areas", () => {
    const img = canvas(400, 300, [150, 190, 230]);
    ellipse(img, 100, 70, 60, 30, true);
    ellipse(img, 300, 80, 50, 25, true);
    ellipse(img, 200, 220, 40, 20, false); // white blob without lettering (a highlight in the art)
    const found = detectBubbles(img).sort((a, b) => a.x0 - b.x0);
    expect(found.length).toBe(2);
    expect(found[0].x0).toBeGreaterThanOrEqual(38);
    expect(found[0].x1).toBeLessThanOrEqual(163);
    // Lettering is inside the bubble, so it is not marked exterior.
    const r = found[0];
    const bw = r.x1 - r.x0;
    expect(r.exterior[(70 - r.y0) * bw + (100 - r.x0)]).toBe(0);
    // A corner of the bounding box is outside the ellipse.
    expect(r.exterior[0]).toBe(1);
  });

  it("ignores a white page background", () => {
    const img = canvas(200, 200, WHITE);
    for (let x = 50; x < 150; x += 3) img.set(x, 100, INK);
    expect(detectBubbles(img)).toEqual([]);
  });
});

describe("detectBubbles captions", () => {
  it("finds a pale yellow caption box and marks it tinted", () => {
    const img = canvas(400, 300, [150, 110, 90]);
    for (let y = 200; y < 260; y++) for (let x = 20; x < 260; x++) img.set(x, y, [255, 243, 168]);
    for (let x = 40; x < 220; x += 3) for (let y = 226; y < 234; y++) img.set(x, y, INK);
    ellipse(img, 300, 80, 50, 25, true);
    const found = detectBubbles(img).sort((a, b) => a.x0 - b.x0);
    expect(found.map((f) => f.tinted)).toEqual([true, false]);
  });
});

describe("touching bubbles", () => {
  it("splits two bubbles joined at a narrow neck", () => {
    const img = canvas(800, 500, [150, 190, 230]);
    // Two filled ellipses whose edges overlap slightly, sharing one outline-free white region.
    for (const [cx, rx] of [[110, 80], [280, 85]] as const) {
      for (let y = 40; y <= 160; y++) for (let x = cx - rx; x <= cx + rx; x++) if (((x - cx) / rx) ** 2 + ((y - 100) / 55) ** 2 <= 1) img.set(x, y, WHITE);
      for (let x = cx - 40; x < cx + 40; x += 3) for (let y = 97; y <= 103; y++) img.set(x, y, INK);
    }
    // Neck: a short white bridge between them.
    for (let x = 185; x <= 200; x++) for (let y = 95; y <= 105; y++) img.set(x, y, WHITE);
    const found = detectBubbles(img).sort((a, b) => a.x0 - b.x0);
    expect(found.length).toBe(2);
    expect(found[0].x1).toBeLessThan(205);
    expect(found[1].x0).toBeGreaterThan(180);
  });
});

describe("a stack of overlapping bubbles", () => {
  it("keeps bubbles stacked down a panel, each overlapping the next, instead of dropping them", () => {
    // Four staggered speech bubbles forming one staircase-shaped white region.
    const img = canvas(700, 500, [150, 120, 90]);
    for (const [cx, cy] of [[150, 100], [215, 140], [150, 180], [225, 222]] as const) {
      for (let y = cy - 24; y <= cy + 24; y++) for (let x = cx - 75; x <= cx + 75; x++) if (((x - cx) / 75) ** 2 + ((y - cy) / 24) ** 2 <= 1) img.set(x, y, WHITE);
    }
    for (const [cx, cy] of [[150, 100], [215, 140], [150, 180], [225, 222]] as const) {
      for (let x = cx - 40; x < cx + 40; x += 3) for (let y = cy - 3; y <= cy + 3; y++) img.set(x, y, INK);
    }
    const found = detectBubbles(img);
    // Every line of lettering sits inside a found region, not in its exterior.
    for (const [cx, cy] of [[150, 100], [215, 140], [150, 180], [225, 222]] as const) {
      const home = found.find((r) => cx >= r.x0 && cx < r.x1 && cy >= r.y0 && cy < r.y1 && !r.exterior[(cy - r.y0) * (r.x1 - r.x0) + (cx + 1 - r.x0)]);
      expect(home, `lettering at ${cx},${cy}`).toBeTruthy();
    }
  });
});

describe("bubbles breaking out of a panel", () => {
  it("carves a lettered bubble out of the white gutter it touches", () => {
    const img = canvas(700, 900, WHITE); // page margin / gutters
    // Two panels with black borders, gutter between them.
    for (const [px, py, pw, ph] of [[20, 20, 660, 400], [20, 440, 660, 440]] as const) {
      for (let y = py; y < py + ph; y++) for (let x = px; x < px + pw; x++) {
        const border = x < px + 3 || x >= px + pw - 3 || y < py + 3 || y >= py + ph - 3;
        img.set(x, y, border ? INK : [150, 120, 90]);
      }
    }
    // A bubble straddling the top border of panel 2, open to the gutter.
    ellipse(img, 300, 450, 90, 45, true);
    const found = detectBubbles(img);
    expect(found.length).toBe(1);
    expect(found[0].x0).toBeGreaterThan(190);
    expect(found[0].x1).toBeLessThan(410);
  });
});

describe("bubbles with long tails", () => {
  it("trims a thin tail so the bubble still counts as a bubble", () => {
    const img = canvas(700, 900, [150, 120, 90]);
    ellipse(img, 300, 200, 90, 40, true);
    // Long thin white tail running down from the bubble.
    for (let y = 238; y < 420; y++) for (let x = 300 - 4; x <= 300 + 4; x++) img.set(x, y, WHITE);
    const found = detectBubbles(img);
    expect(found.length).toBe(1);
    expect(found[0].y1).toBeLessThan(270);
  });
});

describe("one lumpy bubble", () => {
  it("does not split an oval whose thickness only dips a little", () => {
    const img = canvas(400, 300, [150, 190, 230]);
    // A wide oval with a waist about 70% as thick as the rest: lumpy, but not two bubbles.
    for (let y = 60; y <= 140; y++) {
      for (let x = 60; x <= 340; x++) {
        const t = Math.abs(x - 200) / 140;
        const half = 40 * Math.sqrt(Math.max(0, 1 - t * t)) * (0.68 + 0.32 * Math.min(1, t * 3));
        if (Math.abs(y - 100) <= half) img.set(x, y, WHITE);
      }
    }
    for (let x = 100; x < 300; x += 3) for (let y = 97; y <= 103; y++) img.set(x, y, INK);
    expect(detectBubbles(img).length).toBe(1);
  });
});

describe("bubbles lettered in white on a colour", () => {
  const TEAL: [number, number, number] = [120, 195, 180];
  function tealBubble(img: ReturnType<typeof canvas>, x0: number, y0: number, lines: number) {
    for (let y = y0; y < y0 + 16 + lines * 16; y++) for (let x = x0; x < x0 + 200; x++) img.set(x, y, TEAL);
    // Rows of white letter-like strokes, 10px tall.
    for (let l = 0; l < lines; l++)
      for (let x = x0 + 12; x < x0 + 188; x += 6) for (let y = y0 + 12 + l * 16; y < y0 + 22 + l * 16; y++) for (let k = 0; k < 3; k++) img.set(x + k, y, WHITE);
  }

  it("finds a teal bubble with white lettering and marks it for inverting", () => {
    const img = canvas(400, 300, [60, 60, 80]);
    tealBubble(img, 40, 40, 3);
    const found = detectBubbles(img).filter((r) => r.inverted);
    expect(found.length).toBe(1);
    const r = found[0];
    expect(r.x0).toBeLessThanOrEqual(52);
    expect(r.x1).toBeGreaterThanOrEqual(228);
    expect(r.tinted).toBe(true);
    // The lettering is inside, not blanked as outside.
    const bw = r.x1 - r.x0;
    expect(r.exterior[(53 - r.y0) * bw + (53 - r.x0)]).toBe(0);
  });

  it("does not read the sky around a white bubble as a coloured bubble", () => {
    const img = canvas(400, 300, [150, 190, 230]);
    ellipse(img, 200, 150, 60, 30, true);
    expect(detectBubbles(img).filter((r) => r.inverted)).toEqual([]);
  });

  it("turns light lettering on a mid-grey fill into black on white", () => {
    // Fill 150, lettering 240, something darker (art) 60.
    const values = [150, 150, 150, 150, 150, 240, 60];
    const data = new Uint8ClampedArray(values.flatMap((v) => [v, v, v, 255]));
    lightTextToDark(data, new Uint8Array(values.length).fill(1));
    expect(data[0]).toBe(255);
    expect(data[5 * 4]).toBe(0);
    expect(data[6 * 4]).toBe(255);
  });
});

describe("bubbles with big lettering", () => {
  it("finds a bubble joined to the page margin even when its letters punch big holes", () => {
    const img = canvas(700, 600, WHITE); // page margin
    for (let y = 120; y < 580; y++) for (let x = 20; x < 680; x++) img.set(x, y, [150, 120, 90]); // a panel
    // A wide bubble across the top of the page, open to the margin, lettered large.
    ellipse(img, 330, 90, 260, 70, false);
    for (const ly of [62, 100])
      for (let x = 140; x < 520; x += 13) for (let y = ly; y < ly + 22; y++) for (let k = 0; k < 7; k++) img.set(x + k, y, INK);
    const found = detectBubbles(img);
    expect(found.some((f) => f.x0 <= 140 && f.x1 >= 520 && f.y0 <= 62 && f.y1 >= 122)).toBe(true);
  });
});

describe("black caption boxes", () => {
  const CREAM: [number, number, number] = [250, 240, 200];
  it("finds a black box lettered in a light colour, even with a panel border running into it", () => {
    const img = canvas(700, 500, [200, 90, 90]);
    for (let x = 0; x < 700; x++) for (let y = 20; y < 26; y++) img.set(x, y, INK); // panel border
    for (let y = 26; y < 130; y++) for (let x = 20; x < 330; x++) img.set(x, y, INK);
    for (const ly of [50, 90]) for (let x = 40; x < 300; x += 12) for (let y = ly; y < ly + 18; y++) for (let k = 0; k < 6; k++) img.set(x + k, y, CREAM);
    const found = darkCaptionBoxes(img);
    expect(found.length).toBe(1);
    const [b] = found;
    expect(b.inverted).toBe(true);
    expect([b.x0 <= 22, b.x1 >= 328, b.y0 <= 28, b.y1 >= 128, b.x1 < 360]).toEqual([true, true, true, true, true]);
    expect(detectBubbles(img).filter((r) => r.inverted).length).toBe(1);
  });

  it("finds a box with big lettering whose edge touches thick line art", () => {
    const img = canvas(700, 760, [220, 230, 160]);
    // A head drawn in thick black lines, its top right up against the box.
    for (let y = 0; y < 760; y++)
      for (let x = 0; x < 700; x++) {
        const d = Math.hypot((x - 350) / 300, (y - 455) / 290);
        if (d <= 1 && d >= 0.965) img.set(x, y, INK);
      }
    for (let y = 35; y < 166; y++) for (let x = 150; x < 650; x++) img.set(x, y, INK);
    for (let x = 180; x < 620; x += 33) for (let y = 70; y < 114; y++) for (let k = 0; k < 22; k++) img.set(x + k, y, CREAM);
    const found = darkCaptionBoxes(img);
    expect(found.length).toBe(1);
    const [b] = found;
    expect([b.x0 <= 152, b.x1 >= 648, b.y0 <= 37, b.y1 >= 164, b.y1 < 200]).toEqual([true, true, true, true, true]);
  });

  it("skips a dark striped shirt", () => {
    const img = canvas(700, 500, [200, 90, 90]);
    for (let y = 100; y < 300; y++) for (let x = 100; x < 400; x++) img.set(x, y, (y >> 3) % 2 ? CREAM : INK);
    expect(darkCaptionBoxes(img)).toEqual([]);
  });
});

describe("pale coloured lettering on white bubbles", () => {
  it("detects a white bubble lettered in pale tinted ink and stretches its contrast", () => {
    const img = canvas(400, 300, [140, 110, 170]);
    const TINT: [number, number, number] = [165, 160, 200];
    ellipse(img, 200, 150, 70, 40, false);
    for (let x = 155; x < 245; x += 9) for (let y = 135; y < 165; y += 14) for (let dx = 0; dx < 4; dx++) for (let dy = 0; dy < 7; dy++) img.set(x + dx, y + dy, TINT);
    const found = detectBubbles(img);
    expect(found.length).toBe(1);
    expect(found[0].paleInk).toBe(true);
    const values = [254, 254, 254, 254, 254, 165, 170];
    const data = new Uint8ClampedArray(values.flatMap((v) => [v, v, v, 255]));
    stretchPaleInk(data, new Uint8Array(values.length).fill(1));
    expect(data[0]).toBe(255);
    expect(data[5 * 4]).toBe(0);
  });
});
