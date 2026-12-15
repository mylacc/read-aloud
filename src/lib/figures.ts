import type { Box, LineBox, WordBox } from "./bubbles";

/**
 * Tables and figures on book pages. OCR reads prose well but garbles ruled
 * tables (the cell borders confuse its layout analysis) and ignores charts and
 * pictures. These helpers work on the page pixels plus the OCR word boxes:
 *  - ruled tables: a clean grid of horizontal and vertical rules,
 *  - borderless tables: three or more lines split into the same aligned columns,
 *  - figures: a big patch of ink that OCR did not read as text.
 * Everything here is pure so it can be tested without a browser.
 */

export interface InkMap {
  w: number;
  h: number;
  /** 1 where the pixel is clearly not page background. */
  ink: Uint8Array;
}

/** A table or picture on a page, in the page image's pixels. */
export interface PageFigure {
  kind: "table" | "figure";
  box: Box;
  /** A table read cleanly, row by row. Absent when the region is kept as an image. */
  rows?: string[][];
  /** Native-resolution PNG crop of the region, when it is kept as an image. */
  image?: Blob;
  /** A table read as text: each column's left and right edge. */
  cols?: [number, number][];
  /** A ruled table the page break cut: no rule along its top or bottom edge. */
  openTop?: boolean;
  openBottom?: boolean;
  width: number;
  height: number;
}

/** Marker line a page's text carries where an image figure goes; numbered when pages are joined. */
export const FIGURE_MARKER = /^\[(Figure|Table)\]$/gm;

function luminance(r: number, g: number, b: number): number {
  return (r * 77 + g * 150 + b * 29) >> 8;
}

/**
 * Ink is anything clearly different from the page background, which is the
 * most common brightness on the page (so white, sepia and dark reading themes
 * all work), or clearly more colourful than it (pale chart colours).
 * Pixels outside `area` count as background.
 */
export function inkMap(rgba: Uint8Array | Uint8ClampedArray, w: number, h: number, area?: { x: number; y: number; w: number; h: number }): InkMap {
  const n = w * h;
  const lum = new Uint8Array(n);
  const chroma = new Uint8Array(n);
  const hist = new Uint32Array(256);
  const ax0 = area ? area.x : 0;
  const ay0 = area ? area.y : 0;
  const ax1 = area ? area.x + area.w : w;
  const ay1 = area ? area.y + area.h : h;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    lum[i] = luminance(r, g, b);
    chroma[i] = Math.max(r, g, b) - Math.min(r, g, b);
  }
  // Background comes from inside the area only: black bars beside a narrow
  // Kindle page can cover more of the capture than the page itself.
  for (let y = Math.max(0, ay0); y < Math.min(h, ay1); y++) for (let x = Math.max(0, ax0); x < Math.min(w, ax1); x++) hist[lum[y * w + x]]++;
  let bg = 255;
  let best = -1;
  for (let v = 0; v < 256; v++) {
    let s = 0;
    for (let d = -2; d <= 2; d++) s += hist[Math.min(255, Math.max(0, v + d))];
    if (s > best) {
      best = s;
      bg = v;
    }
  }
  const inArea = (i: number) => {
    const x = i % w;
    const y = (i - x) / w;
    return x >= ax0 && x < ax1 && y >= ay0 && y < ay1;
  };
  let cs = 0;
  let cn = 0;
  for (let i = 0; i < n; i += 7)
    if (Math.abs(lum[i] - bg) <= 3 && inArea(i)) {
      cs += chroma[i];
      cn++;
    }
  const bgChroma = cn ? cs / cn : 0;
  const ink = new Uint8Array(n);
  for (let y = Math.max(0, ay0); y < Math.min(h, ay1); y++)
    for (let x = Math.max(0, ax0); x < Math.min(w, ax1); x++) {
      const i = y * w + x;
      if (Math.abs(lum[i] - bg) > 60 || Math.abs(chroma[i] - bgChroma) > 60) ink[i] = 1;
    }
  return { w, h, ink };
}

export interface Rule {
  /** y of a horizontal rule, x of a vertical one (centre of its thickness). */
  pos: number;
  /** Extent along the rule. */
  from: number;
  to: number;
  thick: number;
}

/**
 * Straight thin lines at least `minLen` long. Solid shapes (bars in a chart,
 * a photo) are thicker than `maxThick` and are not rules.
 */
export function findRules(m: InkMap, horizontal: boolean, minLen: number, maxThick: number): Rule[] {
  const lines = horizontal ? m.h : m.w;
  const len = horizontal ? m.w : m.h;
  const at = horizontal ? (a: number, b: number) => m.ink[a * m.w + b] : (a: number, b: number) => m.ink[b * m.w + a];
  type Open = { first: number; last: number; from: number; to: number };
  const out: Rule[] = [];
  const close = (o: Open) => {
    const thick = o.last - o.first + 1;
    if (thick <= maxThick) out.push({ pos: (o.first + o.last) / 2, from: o.from, to: o.to, thick });
  };
  let open: Open[] = [];
  for (let a = 0; a <= lines; a++) {
    const runs: [number, number][] = [];
    if (a < lines) {
      let start = -1;
      let lastInk = -1;
      for (let b = 0; b <= len; b++) {
        const on = b < len && at(a, b) === 1;
        if (on) {
          if (start < 0) start = b;
          lastInk = b;
        } else if (start >= 0 && b - lastInk > 2) {
          // Up to two missing pixels (antialiasing, a faint scan) do not break a rule.
          if (lastInk - start + 1 >= minLen) runs.push([start, lastInk]);
          start = -1;
        }
      }
    }
    const next: Open[] = [];
    const used = new Set<Open>();
    for (const [s, e] of runs) {
      const o = open.find((q) => !used.has(q) && Math.min(q.to, e) - Math.max(q.from, s) >= 0.8 * Math.min(q.to - q.from, e - s));
      if (o) {
        used.add(o);
        o.last = a;
        o.from = Math.min(o.from, s);
        o.to = Math.max(o.to, e);
        next.push(o);
      } else next.push({ first: a, last: a, from: s, to: e });
    }
    for (const o of open) if (!used.has(o)) close(o);
    open = next;
  }
  // Double rules (a thick-thin border) count once.
  out.sort((p, q) => p.pos - q.pos);
  const merged: Rule[] = [];
  for (const r of out) {
    const prev = merged.find((q) => Math.abs(q.pos - r.pos) <= maxThick + 3 && Math.min(q.to, r.to) - Math.max(q.from, r.from) > 0.8 * Math.min(q.to - q.from, r.to - r.from));
    if (prev) {
      prev.from = Math.min(prev.from, r.from);
      prev.to = Math.max(prev.to, r.to);
      prev.thick = Math.max(prev.thick, r.thick);
    } else merged.push({ ...r });
  }
  return merged;
}

export interface Grid {
  box: Box;
  /** y of each horizontal rule, top to bottom. */
  rows: number[];
  /** x of each vertical rule, left to right. */
  cols: number[];
  /** Every rule spans the whole table: no merged or missing cells. */
  clean: boolean;
  /** Thickest rule, for insetting cell crops. */
  thick: number;
  /** The table runs on past the top or bottom (a page break cut it): no rule closes that edge. */
  openTop: boolean;
  openBottom: boolean;
}

/** Rules on the same line (a rule read in pieces, or doubled) as one. */
function collinear(rules: Rule[], tol: number): Rule[] {
  const out: Rule[] = [];
  for (const r of [...rules].sort((a, b) => a.pos - b.pos)) {
    const same = out.find((q) => Math.abs(q.pos - r.pos) <= tol && r.from <= q.to + tol && r.to >= q.from - tol);
    if (same) {
      same.from = Math.min(same.from, r.from);
      same.to = Math.max(same.to, r.to);
      same.thick = Math.max(same.thick, r.thick);
    } else out.push({ ...r });
  }
  return out;
}

/**
 * Tables drawn with rules: sets of crossing horizontal and vertical rules
 * with at least two rows and two columns of cells. A plain box (two of each)
 * is a frame around text or a picture, not a table.
 */
export function findGrids(hs: Rule[], vs: Rule[], tol: number): Grid[] {
  const all = [...hs.map((r) => ({ r, h: true })), ...vs.map((r) => ({ r, h: false }))];
  const parent = all.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < hs.length; i++)
    for (let j = 0; j < vs.length; j++) {
      const h = hs[i];
      const v = vs[j];
      if (v.pos >= h.from - tol && v.pos <= h.to + tol && h.pos >= v.from - tol && h.pos <= v.to + tol) parent[find(i)] = find(hs.length + j);
    }
  const groups = new Map<number, { r: Rule; h: boolean }[]>();
  all.forEach((x, i) => {
    const k = find(i);
    groups.set(k, [...(groups.get(k) ?? []), x]);
  });
  const grids: Grid[] = [];
  for (const g of groups.values()) {
    const h = collinear(g.filter((x) => x.h).map((x) => x.r), tol);
    const v = collinear(g.filter((x) => !x.h).map((x) => x.r), tol);
    if (!h.length || v.length < 3) continue;
    const box = {
      x0: Math.min(...h.map((r) => r.from), ...v.map((r) => r.pos)),
      x1: Math.max(...h.map((r) => r.to), ...v.map((r) => r.pos)),
      y0: Math.min(...v.map((r) => r.from), ...h.map((r) => r.pos)),
      y1: Math.max(...v.map((r) => r.to), ...h.map((r) => r.pos)),
    };
    const clean =
      h.every((r) => r.from <= box.x0 + tol && r.to >= box.x1 - tol) && v.every((r) => r.from <= box.y0 + tol && r.to >= box.y1 - tol);
    const rows = h.map((r) => r.pos).sort((a, b) => a - b);
    // A table cut by a page break has no rule along the cut, but its column
    // rules still run to the edge: that open edge closes the outer row.
    const openBottom = box.y1 - rows[rows.length - 1] > 2 * tol;
    const openTop = rows[0] - box.y0 > 2 * tol;
    if (openBottom) rows.push(box.y1);
    if (openTop) rows.unshift(box.y0);
    // Two rows and two columns, or a single row of a table cut by the page break
    // (a plain box round text or a picture has neither).
    if (h.length < 3 && !openTop && !openBottom) continue;
    if (rows.length < 2) continue;
    grids.push({
      box,
      rows,
      cols: v.map((r) => r.pos).sort((a, b) => a - b),
      clean,
      thick: Math.max(...g.map((x) => x.r.thick)),
      openTop,
      openBottom,
    });
  }
  return grids;
}

export interface Cell {
  text: string;
  x0: number;
  x1: number;
}

/** Cut a line into cells at gaps wider than `gap`. */
export function splitCells(line: LineBox, gap: number): Cell[] {
  const words = [...line.words].sort((a, b) => a.x0 - b.x0);
  const cells: { words: WordBox[] }[] = [];
  for (const w of words) {
    const last = cells[cells.length - 1];
    if (last && w.x0 - last.words[last.words.length - 1].x1 <= gap) last.words.push(w);
    else cells.push({ words: [w] });
  }
  return cells.map((c) => ({
    text: c.words.map((w) => w.text).join(" "),
    x0: c.words[0].x0,
    x1: c.words[c.words.length - 1].x1,
  }));
}

/** Lines that sit at the same height (OCR often reads table columns as separate blocks) joined into one. */
export function mergeRows(lines: LineBox[]): LineBox[] {
  const out: LineBox[] = [];
  for (const l of [...lines].sort((a, b) => a.y0 - b.y0)) {
    const cy = (l.y0 + l.y1) / 2;
    const same = out.find((o) => Math.abs(cy - (o.y0 + o.y1) / 2) < Math.min(l.y1 - l.y0, o.y1 - o.y0) * 0.5);
    if (same) {
      same.words = [...same.words, ...l.words].sort((a, b) => a.x0 - b.x0);
      same.x0 = Math.min(same.x0, l.x0);
      same.y0 = Math.min(same.y0, l.y0);
      same.x1 = Math.max(same.x1, l.x1);
      same.y1 = Math.max(same.y1, l.y1);
    } else out.push({ ...l, words: [...l.words] });
  }
  return out;
}

export interface TextTable {
  rows: string[][];
  box: Box;
  /** Each column's left and right edge, for fitting more rows to it (on this page or the next). */
  cols: [number, number][];
  /** Mean OCR confidence of each row's words. */
  conf: number[];
}

function spread(v: number[]): number {
  return Math.max(...v) - Math.min(...v);
}

/**
 * A line cut into the given table columns, or null when it does not fit
 * them: a word outside every column, or two columns with only an ordinary
 * word space between them (prose, a caption). Unlike splitCells this keeps a
 * row whose wide gap OCR closed up ("40min") and leaves empty cells empty.
 */
export function fitColumns(line: LineBox, cols: [number, number][], lineH: number): string[] | null {
  return placeWords(line, cols, lineH)?.map((ws) => ws.map((w) => w.text).join(" ")) ?? null;
}

function placeWords(line: LineBox, cols: [number, number][], lineH: number): WordBox[][] | null {
  const tol = Math.max(1.2 * lineH, 8);
  const minGap = Math.max(0.8 * lineH, 6);
  // A doubtful mark that isn't a letter or digit is a speck or a rule, not cell text.
  const words = line.words.filter((w) => w.confidence >= 60 || /[\p{L}\p{N}]/u.test(w.text)).sort((a, b) => a.x0 - b.x0);
  // Cut the line at wide gaps, then give each piece the column it lies under.
  // Cell text never reaches into the next column, so a piece under two
  // columns is a line of prose, not a row; a wrapped cell can be wider than
  // the rows the columns were measured on, so overlap is enough.
  const pieces: WordBox[][] = [];
  for (const w of words) {
    const last = pieces[pieces.length - 1];
    if (last && w.x0 - last[last.length - 1].x1 < minGap) last.push(w);
    else pieces.push([w]);
  }
  const cells: WordBox[][] = cols.map(() => []);
  let prev = -1;
  for (const p of pieces) {
    const x0 = p[0].x0;
    const x1 = p[p.length - 1].x1;
    const under = cols.flatMap(([a, b], n) => (Math.min(b, x1) > Math.max(a, x0) ? [n] : []));
    if (under.length > 1) return null;
    let col = under[0] ?? -1;
    if (col < 0) {
      let best = tol;
      cols.forEach(([a, b], n) => {
        const d = x1 < a ? a - x1 : x0 - b;
        if (d <= best) {
          best = d;
          col = n;
        }
      });
    }
    if (col < 0 || col < prev) return null;
    cells[col].push(...p);
    prev = col;
  }
  return cells;
}

const filled = (cells: string[]) => cells.filter(Boolean).length;
/**
 * Row spacing goes by the middle word's centre, not the line box: a tall
 * stray mark (a rule read as "~~", a misread from the line above) stretches
 * a line's box.
 */
function mid(l: LineBox): number {
  const c = l.words.map((w) => (w.y0 + w.y1) / 2).sort((a, b) => a - b);
  return c[c.length >> 1];
}

/**
 * Drop doubtful words that sit on top of a surer word from another line:
 * on small pages Tesseract sometimes reads a two-line cell twice, once as
 * its own lines and once as garbage squeezed into the row beside it.
 */
function withoutGhosts(lines: LineBox[]): LineBox[] {
  const area = (b: Box) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
  return lines
    .map((l) => {
      const words = l.words.filter(
        (w) =>
          w.confidence >= 50 ||
          !lines.some((o) => o !== l && o.words.some((v) => v.confidence > w.confidence && area({ x0: Math.max(w.x0, v.x0), y0: Math.max(w.y0, v.y0), x1: Math.min(w.x1, v.x1), y1: Math.min(w.y1, v.y1) }) > 0.5 * area(w))),
      );
      if (words.length === l.words.length) return l;
      return {
        words,
        x0: Math.min(...words.map((w) => w.x0)),
        y0: Math.min(...words.map((w) => w.y0)),
        x1: Math.max(...words.map((w) => w.x1)),
        y1: Math.max(...words.map((w) => w.y1)),
      };
    })
    .filter((l) => l.words.length);
}

/**
 * Split OCR lines whose words sit at clearly different heights: Tesseract
 * can run a one-line cell and the two lines of the wrapped cell beside it
 * into one "line", out of reading order.
 */
function splitByHeight(lines: LineBox[], lineH: number): LineBox[] {
  return lines.flatMap((l) => {
    const ws = [...l.words].sort((a, b) => mid({ ...a, words: [a] }) - mid({ ...b, words: [b] }));
    const groups: WordBox[][] = [];
    for (const w of ws) {
      const g = groups[groups.length - 1];
      const c = (w.y0 + w.y1) / 2;
      if (g && c - (g[g.length - 1].y0 + g[g.length - 1].y1) / 2 <= 0.4 * lineH) g.push(w);
      else groups.push([w]);
    }
    if (groups.length < 2) return [l];
    return groups.map((g) => ({
      words: g.sort((a, b) => a.x0 - b.x0),
      x0: Math.min(...g.map((w) => w.x0)),
      y0: Math.min(...g.map((w) => w.y0)),
      x1: Math.max(...g.map((w) => w.x1)),
      y1: Math.max(...g.map((w) => w.y1)),
    }));
  });
}

/**
 * Borderless tables: lines that each split into the same number of cells at
 * wide gaps, with every column lined up (by its left edge, right edge or
 * centre): three or more such lines, or two with three or more columns.
 * Justified prose never has gaps that wide. Once a table is found, the lines
 * around it that fit its columns join it too: a header with narrower gaps, a
 * row whose gap OCR closed up ("40min"), and the lines of a cell that wraps,
 * which go to the row whose first cell they sit nearest (above or below it,
 * as cells are often centred in their row).
 *
 * `carry` is the columns of a table that ran to the bottom of the previous
 * page: lines at the top of this page that fit them continue it, even one.
 */
export function findTextTables(input: LineBox[], lineH: number, carry?: [number, number][]): TextTable[] {
  const lines = mergeRows(splitByHeight(withoutGhosts(input), lineH)).sort((a, b) => mid(a) - mid(b));
  const gap = Math.max(1.6 * lineH, 12);
  const tol = Math.max(1.2 * lineH, 8);
  const rowGap = 3 * lineH;
  const tight = (a: LineBox, b: LineBox) => b.y0 - a.y1 < 0.7 * lineH;
  const cells = lines.map((l) => splitCells(l, gap));
  const tables: TextTable[] = [];
  const used = new Set<number>();
  const fits = (i: number, cols: [number, number][]) => !used.has(i) && placeWords(lines[i], cols, lineH) !== null;

  /** The table in lines[from..to) (all fit `cols`), or null; marks the lines it takes. */
  const build = (from: number, to: number, cols: [number, number][]): TextTable | null => {
    const placed = lines.slice(from, to).map((l) => placeWords(l, cols, lineH)!);
    const isRow = placed.map((p) => p[0].length > 0 && p.filter((c) => c.length).length >= 2);
    const first = isRow.indexOf(true);
    const last = isRow.lastIndexOf(true);
    if (first < 0) return null;
    // Wrapped cell lines before the first row or after the last are part of the table only when set tight against it.
    let s = first;
    while (s > 0 && tight(lines[from + s - 1], lines[from + s])) s--;
    let e = last + 1;
    while (e < placed.length && tight(lines[from + e - 1], lines[from + e])) e++;
    const rowAt = Array.from({ length: e - s }, (_, n) => n + s).filter((n) => isRow[n]);
    const groups = new Map<number, WordBox[][]>(rowAt.map((r) => [r, cols.map(() => [])]));
    for (let n = s; n < e; n++) {
      const m = mid(lines[from + n]);
      const r = rowAt.reduce((b, r) => (Math.abs(mid(lines[from + r]) - m) < Math.abs(mid(lines[from + b]) - m) ? r : b));
      placed[n].forEach((ws, c) => groups.get(r)![c].push(...ws));
      used.add(from + n);
    }
    const all = [...groups.values()];
    const ls = lines.slice(from + s, from + e);
    return {
      rows: all.map((row) => row.map((ws) => ws.map((w) => w.text).join(" "))),
      conf: all.map((row) => {
        const ws = row.flat();
        return ws.length ? ws.reduce((a, w) => a + w.confidence, 0) / ws.length : 0;
      }),
      box: { x0: Math.min(...ls.map((l) => l.x0)), y0: Math.min(...ls.map((l) => l.y0)), x1: Math.max(...ls.map((l) => l.x1)), y1: Math.max(...ls.map((l) => l.y1)) },
      cols: cols.map(([a, b], c) => {
        const ws = all.flatMap((row) => row[c]);
        return ws.length ? [Math.min(a, ...ws.map((w) => w.x0)), Math.max(b, ...ws.map((w) => w.x1))] : [a, b];
      }),
    };
  };

  if (carry?.length) {
    let end = 0;
    while (end < lines.length && (end === 0 || mid(lines[end]) - mid(lines[end - 1]) <= rowGap) && fits(end, carry)) end++;
    const t = end ? build(0, end, carry) : null;
    if (t) tables.push(t);
  }

  let i = 0;
  while (i < lines.length) {
    const k = cells[i].length;
    let j = i + 1;
    if (k >= 2) while (j < lines.length && cells[j].length === k && mid(lines[j]) - mid(lines[j - 1]) <= rowGap) j++;
    const run = cells.slice(i, j);
    const aligned =
      k >= 2 &&
      !used.has(i) &&
      (run.length >= 3 || (run.length === 2 && k >= 3)) &&
      Array.from({ length: k }, (_, n) => {
        const col = run.map((r) => r[n]);
        return spread(col.map((c) => c.x0)) <= tol || spread(col.map((c) => c.x1)) <= tol || spread(col.map((c) => (c.x0 + c.x1) / 2)) <= tol;
      }).every(Boolean);
    // A bulleted or numbered list with the text set well clear of its markers is not a table.
    if (!aligned || run.every((r) => /^(?:[•·●▪■◦‣∙*–-]|\(?\d{1,3}[.)]|\(?[a-z][.)])$/i.test(r[0].text))) {
      i++;
      continue;
    }
    const cols = Array.from({ length: k }, (_, n): [number, number] => [Math.min(...run.map((r) => r[n].x0)), Math.max(...run.map((r) => r[n].x1))]);
    if (!run.every((_, n) => fits(i + n, cols))) {
      i++;
      continue;
    }
    // Take in the fitting lines on either side: a header, wrapped cells, rows OCR read differently.
    let top = i;
    while (top > 0 && mid(lines[top]) - mid(lines[top - 1]) <= rowGap && fits(top - 1, cols)) top--;
    let end = j;
    while (end < lines.length && mid(lines[end]) - mid(lines[end - 1]) <= rowGap && fits(end, cols)) end++;
    const t = build(top, end, cols);
    if (t) tables.push(t);
    i = Math.max(j, end);
  }
  return tables.sort((a, b) => a.box.y0 - b.box.y0);
}

function inside(b: Box, x: number, y: number): boolean {
  return x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1;
}

/**
 * Figures: patches of ink at least three lines tall that OCR did not read as
 * confident text (charts, diagrams, photos, maps). Text the reader can read is
 * masked out first, so a figure's own labels do not stop it being found, and
 * a block of readable text is never mistaken for a picture.
 */
export function findFigures(m: InkMap, words: WordBox[], lineH: number, exclude: Box[], content: Box, looksLikeText?: (w: WordBox) => boolean): Box[] {
  const { w, h } = m;
  const masked = new Uint8Array(w * h);
  const mask = (b: Box, pad: number) => {
    const x0 = Math.max(0, Math.floor(b.x0 - pad));
    const x1 = Math.min(w - 1, Math.ceil(b.x1 + pad));
    for (let y = Math.max(0, Math.floor(b.y0 - pad)); y <= Math.min(h - 1, Math.ceil(b.y1 + pad)); y++) masked.fill(1, y * w + x0, y * w + x1 + 1);
  };
  // Tesseract can be unsure of words it read right ("$89,000" at 2% on a dark
  // page), so a word that reads as a word or a number counts as text too.
  const textWords = words.filter((t) => (t.confidence >= 40 || looksLikeText?.(t)) && t.y1 - t.y0 <= 3 * lineH);
  for (const t of textWords) mask(t, 2);
  for (const b of exclude) mask(b, 2);

  const g = Math.max(4, Math.round(lineH / 2));
  const gw = Math.ceil(w / g);
  const gh = Math.ceil(h / g);
  const count = new Uint16Array(gw * gh);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (m.ink[i] && !masked[i]) count[Math.floor(y / g) * gw + Math.floor(x / g)]++;
    }
  const minInk = Math.max(2, g * g * 0.02);
  const on = new Uint8Array(gw * gh);
  for (let i = 0; i < on.length; i++) on[i] = count[i] >= minInk ? 1 : 0;
  // Join the parts of a figure (bars with gaps between them) across two cells.
  const r = 2;
  const grown = new Uint8Array(gw * gh);
  for (let y = 0; y < gh; y++)
    for (let x = 0; x < gw; x++)
      if (on[y * gw + x])
        for (let dy = -r; dy <= r; dy++)
          for (let dx = -r; dx <= r; dx++) {
            const yy = y + dy;
            const xx = x + dx;
            if (yy >= 0 && yy < gh && xx >= 0 && xx < gw) grown[yy * gw + xx] = 1;
          }

  const seen = new Uint8Array(gw * gh);
  const out: Box[] = [];
  const contentW = content.x1 - content.x0;
  for (let s = 0; s < grown.length; s++) {
    if (!grown[s] || seen[s]) continue;
    const stack = [s];
    seen[s] = 1;
    let x0 = gw;
    let y0 = gh;
    let x1 = -1;
    let y1 = -1;
    let cells = 0;
    while (stack.length) {
      const c = stack.pop()!;
      const cx = c % gw;
      const cy = (c - cx) / gw;
      if (on[c]) {
        cells++;
        x0 = Math.min(x0, cx);
        y0 = Math.min(y0, cy);
        x1 = Math.max(x1, cx);
        y1 = Math.max(y1, cy);
      }
      for (const [nx, ny] of [
        [cx - 1, cy],
        [cx + 1, cy],
        [cx, cy - 1],
        [cx, cy + 1],
      ]) {
        if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
        const ni = ny * gw + nx;
        if (grown[ni] && !seen[ni]) {
          seen[ni] = 1;
          stack.push(ni);
        }
      }
    }
    if (x1 < 0) continue;
    const box = { x0: x0 * g, y0: y0 * g, x1: Math.min(w, (x1 + 1) * g), y1: Math.min(h, (y1 + 1) * g) };
    const bw = box.x1 - box.x0;
    const bh = box.y1 - box.y0;
    if (bh < Math.max(3 * lineH, 40) || bw < Math.max(0.12 * contentW, 4 * lineH) || cells < 20) continue;
    if (bw > 0.98 * w && bh > 0.98 * h) continue;
    // Mostly readable words: a block of text, not a picture.
    const wordArea = textWords
      .filter((t) => t.confidence >= 60 && inside(box, (t.x0 + t.x1) / 2, (t.y0 + t.y1) / 2))
      .reduce((a, t) => a + (t.x1 - t.x0) * (t.y1 - t.y0), 0);
    if (wordArea > 0.35 * bw * bh) continue;
    out.push(box);
  }
  return out;
}

/**
 * Grow a region to take in the words that belong to it (axis labels, a
 * legend, garbled reads of a picture): every word whose centre is inside the
 * region or within `pad` of it. Returns the grown box.
 */
export function claimWords(box: Box, words: WordBox[], pad: number): Box {
  const near = { x0: box.x0 - pad, y0: box.y0 - pad, x1: box.x1 + pad, y1: box.y1 + pad };
  const out = { ...box };
  for (const t of words)
    if (inside(near, (t.x0 + t.x1) / 2, (t.y0 + t.y1) / 2)) {
      out.x0 = Math.min(out.x0, t.x0);
      out.y0 = Math.min(out.y0, t.y0);
      out.x1 = Math.max(out.x1, t.x1);
      out.y1 = Math.max(out.y1, t.y1);
    }
  return out;
}

/** Drop the words that fall inside any region; lines left empty go too. */
export function withoutRegions(lines: LineBox[], regions: Box[]): LineBox[] {
  const out: LineBox[] = [];
  for (const l of lines) {
    const words = l.words.filter((t) => !regions.some((b) => inside(b, (t.x0 + t.x1) / 2, (t.y0 + t.y1) / 2)));
    if (!words.length) continue;
    if (words.length === l.words.length) out.push(l);
    else
      out.push({
        words,
        x0: Math.min(...words.map((t) => t.x0)),
        y0: Math.min(...words.map((t) => t.y0)),
        x1: Math.max(...words.map((t) => t.x1)),
        y1: Math.max(...words.map((t) => t.y1)),
      });
  }
  return out;
}

/**
 * Join two pieces of one table cell that a line or page break split. A
 * narrow cell can break a number ("$22,85" / "4") or a word ("Effectiv" /
 * "e Rate") without a hyphen; those join without a space, anything else
 * with one.
 */
export function joinWrapped(a: string, b: string, isWord?: (w: string) => boolean): string {
  a = a.trimEnd();
  b = b.trimStart();
  if (!a || !b) return a + b;
  // A thousands group cut short ("22,85" + "4") is one number.
  if (/\d,\d{0,2}$/.test(a) && /^\d/.test(b)) return a + b;
  const last = a.match(/(\p{L}+)$/u)?.[1];
  const next = b.match(/^(\p{L}+)/u)?.[1];
  if (isWord && last && next && !isWord(last) && isWord(last + next)) return a + b;
  return `${a} ${b}`;
}

/**
 * Bullets OCR left out. Tesseract usually drops a list's "•" (a small dot
 * well left of the text), so look for one in the ink: a small round blob
 * just left of a line's first word, centred on the line, with nothing else
 * there. Lines that have one get a "•" word in front.
 */
export function findBullets(m: InkMap, lines: LineBox[], lineH: number): LineBox[] {
  return lines.map((l) => {
    const sorted = [...l.words].sort((a, b) => a.x0 - b.x0);
    const first = sorted[0];
    if (!first || /^[•·●▪■◦‣∙]/.test(first.text)) return l;
    // A bullet OCR did see, as a stray dot or degree sign set apart from the text.
    if (/^[.·°∙]$/.test(first.text) && sorted[1] && sorted[1].x0 - first.x1 >= 0.5 * lineH)
      return { ...l, words: l.words.map((w) => (w === first ? { ...w, text: "•" } : w)) };
    const h = l.y1 - l.y0;
    const y0 = Math.max(0, Math.round(l.y0 - 0.2 * h));
    const y1 = Math.min(m.h - 1, Math.round(l.y1 + 0.2 * h));
    // From well left of the line to the end of its first word: Tesseract
    // sometimes folds the dot into the first word ("$89,000" read from "•  $89,000").
    const x0 = Math.max(0, Math.round(l.x0 - 4 * lineH));
    const x1 = Math.min(m.w - 1, Math.round(first.x1));
    const col = (x: number) => {
      let n = 0;
      for (let y = y0; y <= y1; y++) n += m.ink[y * m.w + x];
      return n;
    };
    let a = x0;
    while (a <= x1 && !col(a)) a++;
    let b = a;
    while (b + 1 <= x1 && col(b + 1)) b++;
    let c = b + 1;
    while (c <= x1 && !col(c)) c++;
    if (a > x1 || c > x1 || c - b - 1 < 0.4 * lineH) return l;
    // The first mark must be a small round dot centred on the line.
    let n = 0;
    let by0 = Infinity;
    let by1 = -1;
    for (let y = y0; y <= y1; y++)
      for (let x = a; x <= b; x++)
        if (m.ink[y * m.w + x]) {
          n++;
          by0 = Math.min(by0, y);
          by1 = Math.max(by1, y);
        }
    const bw = b - a + 1;
    const bh = by1 - by0 + 1;
    const cy = (by0 + by1) / 2;
    const dot =
      bw <= 0.6 * lineH && bh <= 0.6 * lineH && bw <= 2.5 * bh && bh <= 2.5 * bw && n >= 0.45 * bw * bh && cy > l.y0 + 0.15 * h && cy < l.y1 - 0.1 * h;
    if (!dot) return l;
    const bullet: WordBox = { text: "•", confidence: 90, x0: a, y0: by0, x1: b + 1, y1: by1 + 1 };
    const words = l.words.map((w) => (w === first && w.x0 < c ? { ...w, x0: c } : w));
    return { ...l, words: [bullet, ...words], x0: Math.min(l.x0, a) };
  });
}

/** A table as text: one row per line, cells separated by tabs. */
export function tableText(rows: string[][]): string {
  return rows.map((r) => r.map((c) => c.replace(/\s+/g, " ").trim()).join("\t")).join("\n");
}

/** A page as read, for telling the reading app's own toolbars apart from the book's pictures. */
export interface FigurePlaces {
  width: number;
  height: number;
  /** The page's picture regions, in the order of its "[Figure]"/"[Table]" markers. */
  figures?: { box: Box }[];
}

/** How far apart (fraction of the page) two boxes on different pages can be and still be "the same place". */
const SAME_PLACE = 0.025;

/**
 * The picture regions that are part of the screen, not the book: a reading
 * app's toolbar or progress slider captured with every page. Those sit in the
 * same box on page after page, which a book's own charts don't. A region counts
 * as furniture when the same box comes back on at least 3 pages and either it is
 * a band along the top or bottom edge, or it is on a fifth of all the pages.
 * Keys are "page:figure" (0-based, figure in marker order).
 */
export function pageFurniture(pages: FigurePlaces[]): Set<string> {
  const boxes = pages.flatMap((p, i) =>
    p.width > 0 && p.height > 0
      ? (p.figures ?? []).map((f, k) => ({
          key: `${i}:${k}`,
          page: i,
          x0: f.box.x0 / p.width,
          y0: f.box.y0 / p.height,
          x1: f.box.x1 / p.width,
          y1: f.box.y1 / p.height,
        }))
      : [],
  );
  const out = new Set<string>();
  if (pages.length < 3) return out;
  const near = (a: number, b: number) => Math.abs(a - b) <= SAME_PLACE;
  for (const b of boxes) {
    const onPages = new Set([b.page]);
    for (const o of boxes)
      if (o.page !== b.page && near(o.x0, b.x0) && near(o.y0, b.y0) && near(o.x1, b.x1) && near(o.y1, b.y1)) onPages.add(o.page);
    if (onPages.size < 3) continue;
    const edgeBand = (b.y0 <= 0.05 || b.y1 >= 0.95) && b.y1 - b.y0 <= 0.25 && b.x1 - b.x0 >= 0.5;
    if (edgeBand || onPages.size >= pages.length / 5) out.add(b.key);
  }
  return out;
}

/**
 * Regions without those lying (almost) wholly inside a bigger picture on the same page:
 * part of it, already in its crop (e.g. chart rows detected separately as tables).
 */
export function withoutNested<T extends { kind: string; box: Box }>(regions: T[]): T[] {
  const area = (b: Box) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
  const overlap = (a: Box, b: Box) => area({ x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) });
  return regions.filter((r) => !regions.some((o) => o !== r && o.kind === "figure" && area(o.box) > area(r.box) && overlap(r.box, o.box) >= 0.8 * area(r.box)));
}

/** A page's text without the markers of the given figures (by marker order), and their paragraphs. */
export function dropMarkers(text: string, drop: (k: number) => boolean): string {
  let k = 0;
  return text
    .split("\n\n")
    .filter((para) => !(/^\[(?:Figure|Table)\]$/.test(para) && drop(k++)))
    .join("\n\n");
}

/**
 * Put tables and figure markers between a page's paragraphs by position:
 * each goes before the first paragraph that starts below it.
 */
export function placeRegions(paragraphs: { text: string; y0: number }[], figures: PageFigure[]): string {
  const items = [
    ...paragraphs.map((p) => ({ y: p.y0, text: p.text, fig: 1 })),
    ...figures.map((f) => ({ y: f.box.y0, text: f.rows ? tableText(f.rows) : f.kind === "table" ? "[Table]" : "[Figure]", fig: 0 })),
  ];
  // Stable: at equal heights a figure comes first.
  items.sort((a, b) => a.y - b.y || a.fig - b.fig);
  return items.map((i) => i.text).join("\n\n");
}
