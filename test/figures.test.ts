import { describe, expect, it } from "vitest";
import type { LineBox, WordBox } from "../src/lib/bubbles";
import { cleanPage, DEFAULT_CLEANUP } from "../src/lib/cleanup";
import {
  findBullets,
  findFigures,
  findGrids,
  findRules,
  findTextTables,
  inkMap,
  joinWrapped,
  placeRegions,
  withoutRegions,
  type InkMap,
} from "../src/lib/figures";

function blank(w: number, h: number): InkMap {
  return { w, h, ink: new Uint8Array(w * h) };
}

function fill(m: InkMap, x0: number, y0: number, x1: number, y1: number): void {
  for (let y = y0; y < y1; y++) m.ink.fill(1, y * m.w + x0, y * m.w + x1);
}

function word(text: string, x0: number, y0: number, w = text.length * 9, h = 16, confidence = 95): WordBox {
  return { text, confidence, x0, y0, x1: x0 + w, y1: y0 + h };
}

function line(words: WordBox[]): LineBox {
  return {
    words,
    x0: Math.min(...words.map((t) => t.x0)),
    y0: Math.min(...words.map((t) => t.y0)),
    x1: Math.max(...words.map((t) => t.x1)),
    y1: Math.max(...words.map((t) => t.y1)),
  };
}

/** A line of prose: words with ordinary spaces. */
function prose(y: number, n = 10): LineBox {
  return line(Array.from({ length: n }, (_, i) => word("word", 40 + i * 44, y)));
}

describe("inkMap", () => {
  it("treats the commonest brightness as background, on light and dark pages", () => {
    for (const [bg, fg] of [
      [250, 20],
      [20, 220],
    ]) {
      const w = 10;
      const rgba = new Uint8Array(w * w * 4).fill(bg);
      for (let i = 0; i < 10; i++) rgba.fill(fg, i * 4, i * 4 + 3);
      const m = inkMap(rgba, w, w);
      expect(m.ink.slice(0, 10).every((v) => v === 1)).toBe(true);
      expect(m.ink.slice(10).every((v) => v === 0)).toBe(true);
    }
  });

  it("takes the background from inside the page when black bars are wider than it", () => {
    // 20px wide: 6px of white page in the middle, black bars either side.
    const w = 20;
    const h = 4;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 7; x < 13; x++) rgba.fill(255, (y * w + x) * 4, (y * w + x) * 4 + 4);
    rgba.fill(0, (w + 9) * 4, (w + 9) * 4 + 3); // one black letter pixel
    const m = inkMap(rgba, w, h, { x: 7, y: 0, w: 6, h });
    expect([...m.ink].filter(Boolean)).toHaveLength(1);
    expect(m.ink[w + 9]).toBe(1);
  });
});

describe("rules and grids", () => {
  it("finds a ruled 3x2 table and calls it clean", () => {
    const m = blank(400, 300);
    for (const y of [50, 90, 130, 170]) fill(m, 50, y, 351, y + 2);
    for (const x of [50, 200, 350]) fill(m, x, 50, x + 2, 172);
    const grids = findGrids(findRules(m, true, 40, 4), findRules(m, false, 40, 4), 6);
    expect(grids).toHaveLength(1);
    expect(grids[0].rows).toHaveLength(4);
    expect(grids[0].cols).toHaveLength(3);
    expect(grids[0].clean).toBe(true);
  });

  it("closes the last row of a table cut off by a page break", () => {
    // Rules at the top and between rows, none along the cut: the column rules run on to it.
    const m = blank(400, 300);
    for (const y of [50, 90, 130]) fill(m, 50, y, 351, y + 2);
    for (const x of [50, 200, 350]) fill(m, x, 50, x + 2, 172);
    const [grid] = findGrids(findRules(m, true, 40, 4), findRules(m, false, 40, 4), 6);
    expect(grid.rows).toHaveLength(4);
    expect(grid.rows[3]).toBeGreaterThan(165);
    expect(grid.clean).toBe(true);
  });

  it("takes the single row left of a table on the next page, and a rule read in pieces", () => {
    // Column rules from the cut at the top down to one closing rule, which OCR's ink split in two.
    const m = blank(400, 300);
    fill(m, 50, 120, 200, 122);
    fill(m, 200, 120, 351, 122);
    for (const x of [50, 200, 350]) fill(m, x, 10, x + 2, 122);
    const [grid] = findGrids(findRules(m, true, 40, 4), findRules(m, false, 40, 4), 6);
    expect(grid.rows).toHaveLength(2);
    expect(grid.openTop).toBe(true);
    expect(grid.clean).toBe(true);
  });

  it("is not clean when a cell is merged", () => {
    const m = blank(400, 300);
    for (const y of [50, 90, 130, 170]) fill(m, 50, y, 351, y + 2);
    fill(m, 50, 50, 52, 172);
    fill(m, 350, 50, 352, 172);
    fill(m, 200, 90, 202, 172); // the top row spans both columns
    const grids = findGrids(findRules(m, true, 40, 4), findRules(m, false, 40, 4), 6);
    expect(grids).toHaveLength(1);
    expect(grids[0].clean).toBe(false);
  });

  it("does not take solid bars or a plain box for a table", () => {
    const m = blank(400, 300);
    fill(m, 60, 100, 120, 250);
    fill(m, 160, 60, 220, 250);
    fill(m, 20, 20, 380, 22);
    fill(m, 20, 278, 380, 280);
    fill(m, 20, 20, 22, 280);
    fill(m, 378, 20, 380, 280);
    const hs = findRules(m, true, 40, 4);
    expect(hs.every((r) => r.thick <= 4)).toBe(true);
    expect(findGrids(hs, findRules(m, false, 40, 4), 6)).toHaveLength(0);
  });
});

describe("findTextTables", () => {
  it("finds aligned columns and leaves prose alone", () => {
    const rows = [
      ["Item", "March", "April"],
      ["Flour", "$1.20", "$1.25"],
      ["Butter", "$0.80", "$0.85"],
      ["Eggs", "$0.30", "$0.28"],
    ];
    const table = rows.map((r, i) => line(r.map((c, j) => word(c, 40 + j * 200, 100 + i * 28))));
    const lines = [prose(40), prose(62), ...table, prose(230), prose(252)];
    const found = findTextTables(lines, 16);
    expect(found).toHaveLength(1);
    expect(found[0].rows).toEqual(rows);
    expect(findTextTables([prose(40), prose(62), prose(84), prose(106)], 16)).toHaveLength(0);
  });

  it("joins columns OCR read as separate blocks", () => {
    const left = [0, 1, 2].map((i) => line([word(`Name${i}`, 40, 100 + i * 28)]));
    const right = [0, 1, 2].map((i) => line([word(`${i}0`, 400, 100 + i * 28)]));
    expect(findTextTables([...left, ...right], 16)[0].rows).toEqual([
      ["Name0", "00"],
      ["Name1", "10"],
      ["Name2", "20"],
    ]);
  });
});

describe("findTextTables on small, messy captures", () => {
  const cols = [40, 200, 360];
  const row = (y: number, cells: string[], at = cols) => line(cells.flatMap((c, j) => (c ? c.split(" ").map((t, k) => word(t, at[j] + k * 50, y, 44)) : [])));

  it("keeps a row whose gap OCR closed up, and the header above with narrower gaps", () => {
    const lines = [
      line([word("Day", 40, 72, 30), word("Food", 210, 72, 40), word("Time", 370, 72, 40)]),
      row(100, ["Monday", "Oats", "45 min"]),
      row(128, ["Tuesday", "Eggs", "30 min"]),
      row(156, ["Wednesday", "Soup", "50 min"]),
      line([word("Thursday", 40, 184, 80), word("~~", 130, 176, 10, 30, 40), word("Toast", 200, 184, 44), word("40min", 360, 184, 50)]),
      prose(240),
    ];
    expect(findTextTables(lines, 16)[0].rows).toEqual([
      ["Day", "Food", "Time"],
      ["Monday", "Oats", "45 min"],
      ["Tuesday", "Eggs", "30 min"],
      ["Wednesday", "Soup", "50 min"],
      ["Thursday", "Toast", "40min"],
    ]);
  });

  it("puts the lines of a wrapped cell in the row they are centred on", () => {
    const lines = [
      row(92, ["Monday", "Oats", "45 min"]),
      row(120, ["Tuesday", "Eggs", "30 min"]),
      row(151, ["", "Toast with", ""]),
      row(160, ["Wednesday", "", "50 min"]),
      row(169, ["", "peanut butter", ""]),
      row(200, ["Thursday", "Soup", "20 min"]),
    ];
    expect(findTextTables(lines, 16)[0].rows).toEqual([
      ["Monday", "Oats", "45 min"],
      ["Tuesday", "Eggs", "30 min"],
      ["Wednesday", "Toast with peanut butter", "50 min"],
      ["Thursday", "Soup", "20 min"],
    ]);
  });

  it("continues a table from the previous page, even a single row", () => {
    const carry: [number, number][] = [
      [40, 140],
      [200, 300],
      [360, 460],
    ];
    const found = findTextTables([row(40, ["Sunday", "Pasta", "20 min"]), prose(90), prose(112)], 16, carry);
    expect(found).toHaveLength(1);
    expect(found[0].rows).toEqual([["Sunday", "Pasta", "20 min"]]);
    // Prose at the top of a page does not continue it.
    expect(findTextTables([prose(40), prose(62)], 16, carry)).toHaveLength(0);
  });
});

describe("findBullets", () => {
  it("finds a dot OCR left out or folded into the first word", () => {
    const m = blank(400, 100);
    fill(m, 40, 26, 48, 34); // a dot, centred on a 16px line at y 22-38
    fill(m, 72, 22, 140, 38); // the text
    const folded = line([word("$89,000", 40, 22, 100, 16, 2)]);
    const [l] = findBullets(m, [folded], 16);
    expect(l.words.map((w) => w.text)).toEqual(["•", "$89,000"]);
    expect(l.words[1].x0).toBe(72);
    // A plain line has none.
    const plain = blank(400, 100);
    fill(plain, 72, 22, 140, 38);
    expect(findBullets(plain, [line([word("Text", 72, 22, 68)])], 16)[0].words).toHaveLength(1);
  });
});

describe("joinWrapped", () => {
  const isWord = (w: string) => ["effective", "rate", "assessment", "jane", "and"].includes(w.toLowerCase());
  it("joins a number or word a narrow cell broke without a hyphen", () => {
    expect(joinWrapped("$38,08", "6", isWord)).toBe("$38,086");
    expect(joinWrapped("Effectiv", "e Rate", isWord)).toBe("Effective Rate");
    expect(joinWrapped("Assessmen", "t", isWord)).toBe("Assessment");
  });
  it("keeps the space between whole words and whole numbers", () => {
    expect(joinWrapped("Joe and", "Jane", isWord)).toBe("Joe and Jane");
    expect(joinWrapped("$34,700", "2025", isWord)).toBe("$34,700 2025");
  });
});

describe("findFigures", () => {
  const content = { x0: 0, y0: 0, x1: 600, y1: 800 };

  it("finds a chart between paragraphs but not the text", () => {
    const m = blank(600, 800);
    const words: WordBox[] = [];
    // Two paragraphs of text: ink under each word.
    for (const y of [40, 62, 84, 600, 622]) {
      for (const t of prose(y).words) {
        fill(m, t.x0, t.y0 + 2, t.x1, t.y1 - 2);
        words.push(t);
      }
    }
    // A bar chart with axes and a confident label.
    fill(m, 60, 200, 62, 450);
    fill(m, 60, 448, 500, 450);
    for (const [x, top] of [
      [90, 300],
      [190, 250],
      [290, 350],
    ])
      fill(m, x, top, x + 60, 448);
    const label = word("1923", 80, 455);
    words.push(label);
    fill(m, label.x0, label.y0 + 2, label.x1, label.y1 - 2);
    const figs = findFigures(m, words, 16, [], content);
    expect(figs).toHaveLength(1);
    expect(figs[0].y0).toBeGreaterThan(150);
    expect(figs[0].y1).toBeLessThan(600);
  });

  it("finds nothing on a page of text", () => {
    const m = blank(600, 800);
    const words: WordBox[] = [];
    for (let y = 40; y < 700; y += 22)
      for (const t of prose(y).words) {
        fill(m, t.x0, t.y0 + 2, t.x1, t.y1 - 2);
        words.push(t);
      }
    expect(findFigures(m, words, 16, [], content)).toHaveLength(0);
  });
});

describe("placing tables and figures in the text", () => {
  it("drops region words and puts each region before the paragraph below it", () => {
    const lines = [prose(40), line([word("garble", 100, 300, 60, 16, 10)]), prose(600)];
    const box = { x0: 50, y0: 200, x1: 500, y1: 500 };
    expect(withoutRegions(lines, [box])).toHaveLength(2);
    const text = placeRegions(
      [
        { text: "Before.", y0: 40 },
        { text: "After.", y0: 600 },
      ],
      [
        { kind: "figure", box, width: 450, height: 300, image: new Blob([]) },
        { kind: "table", box: { x0: 50, y0: 650, x1: 500, y1: 700 }, rows: [["a", "1"], ["b", "2"]], width: 0, height: 0 },
      ],
    );
    expect(text).toBe("Before.\n\n[Figure]\n\nAfter.\n\na\t1\nb\t2");
  });

  it("keeps table rows when cleanup joins lines", () => {
    expect(cleanPage("One\ntwo.\n\na\t1\nb\t2", DEFAULT_CLEANUP)).toBe("One two.\n\na\t1\nb\t2");
  });
});
