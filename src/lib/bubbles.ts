import { correctWord, type IsWord, type SplitWord } from "./dictionary";

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface WordBox extends Box {
  text: string;
  confidence: number;
}

export interface LineBox extends Box {
  words: WordBox[];
}

/** A group of nearby lines: a speech bubble or caption in a comic, a paragraph on a book page. */
export interface Bubble extends Box {
  words: WordBox[];
}

export function unionBox(boxes: Box[]): Box {
  return {
    x0: Math.min(...boxes.map((b) => b.x0)),
    y0: Math.min(...boxes.map((b) => b.y0)),
    x1: Math.max(...boxes.map((b) => b.x1)),
    y1: Math.max(...boxes.map((b) => b.y1)),
  };
}

/**
 * Drop OCR noise that comic art produces: low-confidence words, words with no
 * letters or digits, and stray single characters.
 */
export function keepWord(w: WordBox, minConfidence: number): boolean {
  const t = w.text.trim();
  if (!t || !/[\p{L}\p{N}]/u.test(t)) return false;
  if (w.confidence < minConfidence) return false;
  const core = t.replace(/[^\p{L}\p{N}]/gu, "");
  if (core.length === 1 && !/^[AIOaio0-9]$/.test(core) && w.confidence < 85) return false;
  return true;
}

/**
 * A word box far wider or narrower than its text could be. Tesseract sometimes
 * returns a box spanning half a line for one short word on tiny lettering, and
 * tapping it would read the wrong part of the bubble.
 */
export function plausibleBox(w: WordBox): boolean {
  const h = w.y1 - w.y0;
  const chars = [...w.text.trim()].length;
  if (h <= 0 || !chars) return false;
  const width = w.x1 - w.x0;
  // A plain capital I (or l, !, punctuation) is just a bar, far narrower than other letters.
  const minWidth = [...w.text.trim()].reduce((sum, c) => sum + (/[Iil1!|'’.,:;]/.test(c) ? 0.08 : 0.2), 0) * h;
  return width <= (chars + 1) * h * 1.5 && width >= minWidth;
}

/**
 * A bold capital I, its serifs read as a T beside it: "IT" or "TI" in a box too narrow for two
 * letters (e.g. "I THINK" read "IT THINK" with a 6 px wide, 12 px tall box).
 */
export function narrowAsI(w: WordBox): string | null {
  const m = w.text.match(/^([^\p{L}\p{N}]*)(IT|TI)([^\p{L}\p{N}]*)$/u);
  const h = w.y1 - w.y0;
  return m && h > 0 && w.x1 - w.x0 < 0.65 * h ? m[1] + "I" + m[3] : null;
}

/**
 * Cluster lines into bubbles: lines join when they are vertically close
 * (less than about one line height apart) and overlap horizontally.
 * Bubbles come back in comic reading order: top to bottom by row, left to
 * right within a row.
 */
export function groupBubbles(lines: LineBox[]): Bubble[] {
  const ls = lines.filter((l) => l.words.length);
  const parent = ls.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < ls.length; i++) {
    for (let j = i + 1; j < ls.length; j++) {
      const a = ls[i];
      const b = ls[j];
      const h = Math.max(a.y1 - a.y0, b.y1 - b.y0);
      const dy = Math.max(0, Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1));
      const dx = Math.max(0, Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1));
      if (dy < h * 0.9 && dx < h * 0.5) parent[find(i)] = find(j);
    }
  }
  const groups = new Map<number, LineBox[]>();
  ls.forEach((l, i) => {
    const r = find(i);
    groups.set(r, [...(groups.get(r) ?? []), l]);
  });
  // Lines top to bottom by where most of their words sit, not by the line's top edge: one
  // word with a tall box (a stray bar off the bubble's outline, a box reaching up into the
  // line above) lifts that edge, and its whole line would be read a line too early.
  const middle = (l: LineBox) => {
    const c = l.words.map((w) => (w.y0 + w.y1) / 2).sort((a, b) => a - b);
    return c.length % 2 ? c[c.length >> 1] : (c[c.length / 2 - 1] + c[c.length / 2]) / 2;
  };
  const bubbles: Bubble[] = [...groups.values()].map((g) => {
    g.sort((a, b) => middle(a) - middle(b));
    return { ...unionBox(g), words: g.flatMap((l) => [...l.words].sort((a, b) => a.x0 - b.x0)) };
  });
  return readingOrder(bubbles);
}

/** Top-to-bottom rows, left-to-right inside a row (rows = vertically overlapping boxes). */
export function readingOrder<T extends Box>(boxes: T[]): T[] {
  const sorted = [...boxes].sort((a, b) => a.y0 - b.y0);
  const rows: T[][] = [];
  for (const b of sorted) {
    const row = rows[rows.length - 1];
    if (row) {
      const top = Math.min(...row.map((r) => r.y0));
      const bottom = Math.max(...row.map((r) => r.y1));
      const overlap = Math.min(bottom, b.y1) - Math.max(top, b.y0);
      if (overlap > Math.min(b.y1 - b.y0, bottom - top) * 0.5) {
        row.push(b);
        continue;
      }
    }
    rows.push([b]);
  }
  return rows.flatMap((r) => r.sort((a, b) => a.x0 - b.x0));
}

export function bubbleText(b: Bubble): string {
  return b.words.map((w) => w.text).join(" ").replace(/(\p{L})- (\p{L})/gu, "$1$2");
}

/**
 * Cut OCR lines where the gap between two words is much wider than a word
 * space. Tesseract reads straight across two side-by-side bubbles; the cut
 * lets groupBubbles put each half back with its own bubble.
 * Not where words on the lines just above and just below both run across the gap's middle: two
 * bubbles have a gutter between them all the way down (touching bubbles can share a line above
 * or below, so one side isn't enough), and that is lettering inside one bubble whose gap held a
 * word nobody could read (e.g. a small unread interjection leaving a wide horizontal gap
 * mid-line, so a centered word below the gap would join neither half and become a separate bubble).
 */
export function splitLinesAtGaps(lines: LineBox[], columns = true): LineBox[] {
  const out: LineBox[] = [];
  const all = lines.flatMap((l) => l.words);
  // Two bubbles side by side read as one block (adjacent columns line after line)
  // leave a gap between their columns on line after line, too narrow for the cut above
  // when the bubbles touch: a gap of nearly two letters' height or more that the next or previous line has
  // too, at the same place, is a gutter between columns. A gap inside one bubble's lettering is a
  // word space, and centred lines don't put their word spaces one above the other.
  const hs = all.map((w) => w.y1 - w.y0).sort((a, b) => a - b);
  const letterH = hs.length ? hs[hs.length >> 1] : 0;
  const gapsOf = (l: LineBox, min: number) => {
    const ws = [...l.words].sort((a, b) => a.x0 - b.x0);
    return ws.slice(1).map((w, k) => ({ x0: ws[k].x1, x1: w.x0 })).filter((g) => g.x1 - g.x0 >= letterH * min);
  };
  const lineGaps = new Map(lines.map((l) => [l, gapsOf(l, 1.8)]));
  // Narrower gaps (a letter and a half) count only when two more lines nearby have one at the same
  // place: three word spaces never stack up in centred lettering (two touching bubbles
  // read side by side).
  const narrowGaps = new Map(lines.map((l) => [l, gapsOf(l, 1.4)]));
  const channel = (line: LineBox, x0: number, x1: number) => {
    if (!columns || !letterH || x1 - x0 < letterH * 1.4) return false;
    const cy = (line.y0 + line.y1) / 2;
    const along = (o: LineBox, gaps: Map<LineBox, { x0: number; x1: number }[]>, reach: number) => {
      if (o === line) return false;
      const dy = Math.abs((o.y0 + o.y1) / 2 - cy);
      if (dy < letterH * 0.5 || dy > letterH * reach) return false;
      return (gaps.get(o) ?? []).some((g) => Math.min(g.x1, x1) - Math.max(g.x0, x0) >= Math.min(g.x1 - g.x0, x1 - x0) * 0.5);
    };
    if (x1 - x0 >= letterH * 1.8 && lines.some((o) => along(o, lineGaps, 2.2))) return true;
    return lines.filter((o) => along(o, narrowGaps, 3.4)).length >= 2;
  };
  for (const line of lines) {
    const words = [...line.words].sort((a, b) => a.x0 - b.x0);
    const h = Math.max(1, line.y1 - line.y0);
    let run: WordBox[] = [];
    const flush = () => {
      if (run.length) out.push({ words: run, ...unionBox(run) });
      run = [];
    };
    const bridged = (a: WordBox, b: WordBox) => {
      const [x0, x1] = [a.x1, b.x0];
      const mid = (x0 + x1) / 2;
      const across = (o: WordBox) => o.x0 < mid && o.x1 > mid && Math.max(0, Math.max(line.y0, o.y0) - Math.min(line.y1, o.y1)) < h * 0.9;
      const cy = (line.y0 + line.y1) / 2;
      // Or, for a gap only a little wider than the cut, a word on the very next line up or down over
      // it: Tesseract's box for a word can fall short, leaving a gap of ~2.4 letters that
      // would reorder words on the line. (Touching bubbles can share a line with a wider
      // gap of ~5 letters.) Read surely on both sides: an unsure
      // scrap past the gap is the bubble's outline.
      const sure = [a, b].every((o) => o.confidence >= 60 && /\p{L}{2}/u.test(o.text));
      const near = (o: WordBox) =>
        sure && x1 - x0 < h * 3 && across(o) && Math.abs((o.y0 + o.y1) / 2 - cy) <= h * 1.6 && Math.abs((o.y0 + o.y1) / 2 - cy) >= h * 0.6;
      return (all.some((o) => across(o) && (o.y0 + o.y1) / 2 < line.y0) && all.some((o) => across(o) && (o.y0 + o.y1) / 2 > line.y1)) || all.some(near);
    };
    // Two bubbles side by side, one set a little lower, can come back as one line that steps down
    // between them (two adjacent short bubbles sharing a row):
    // the line's box is two letters tall, so its gap looks narrow. Words of one bubble keep one
    // baseline; a step of over half a letter with more than a word space before it is two bubbles.
    const step = (a: WordBox, b: WordBox) => {
      const wh = Math.min(a.y1 - a.y0, b.y1 - b.y0);
      return columns && wh > 0 && Math.abs((a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2) > 0.6 * wh && b.x0 - a.x1 > 1.2 * wh;
    };
    for (const w of words) {
      const prev = run[run.length - 1];
      if (prev && ((w.x0 - prev.x1 > h * 2.2 && !bridged(prev, w)) || channel(line, prev.x1, w.x0) || step(prev, w))) flush();
      run.push(w);
    }
    flush();
  }
  return out;
}

/**
 * Repair the misreads comic lettering causes in Tesseract, in place. Only
 * applied to bubbles written mostly in capitals.
 * - a lone "1", "T", "l", "|" or "TI" is the word "I" ("T MEAN" → "I MEAN", "...1" → "...I")
 * - "T'LL", "1'M" → "I'LL", "I'M"
 * - "50"/"5O" used as a word → "SO"; "0F" → "OF"; digits inside a word → letters ("6O0S" → "GOOS")
 * - short lowercase scraps in a capital-letter bubble are noise; mixed case is upcased
 * - with a word list, one-letter repairs for U read as "LI"/"L", D as "P", and so on
 * - with splitWord, a non-word run together from common words is split ("ITIS" → "IT IS")
 */
/**
 * A word read as two or three, its letters spread wider than the lettering's word spaces would be:
 * "EAST PORT, EV ER GREEN" for "EASTPORT, EVERGREEN". Pieces on one line,
 * each gap well under the bubble's usual word space and under a third of the letter height, are
 * joined when together they spell a word of six letters or more. Real words a word space apart
 * ("IN TO") stay apart.
 */
export function joinSplitWords(words: WordBox[], isWord: IsWord): void {
  const lettersOf = (t: string) => t.replace(/[^\p{L}'’]/gu, "");
  const gaps: number[] = [];
  for (let i = 1; i < words.length; i++) {
    const a = words[i - 1];
    const b = words[i];
    if (Math.abs((a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2) < 0.5 * (b.y1 - b.y0) && b.x0 > a.x1) gaps.push(b.x0 - a.x1);
  }
  if (gaps.length < 2) return;
  const usual = [...gaps].sort((p, q) => p - q)[Math.floor(gaps.length / 2)];
  for (let i = 0; i < words.length; i++) {
    for (const n of [3, 2]) {
      const run = words.slice(i, i + n);
      if (run.length < n) continue;
      const h = Math.max(...run.map((w) => w.y1 - w.y0));
      const tight = run.every((w, k) => {
        if (k === 0) return true;
        const p = run[k - 1];
        const gap = w.x0 - p.x1;
        return /^[\p{L}'’]+$/u.test(p.text) && Math.abs((p.y0 + p.y1) / 2 - (w.y0 + w.y1) / 2) < 0.5 * h && gap < 0.45 * usual && gap < h / 3;
      });
      // Every piece has letters ("PLEASE 3" is a word and a tail).
      if (!tight || !/^[^\p{L}]*\p{L}/u.test(run[0].text) || !run.every((w) => /\p{L}/u.test(w.text))) continue;
      const joined = run.map((w) => lettersOf(w.text)).join("");
      if (joined.replace(/['’]/g, "").length < 6 || !isWord(joined)) continue;
      // Two real words make a word of eight letters or more ("WEST PORT"): shorter ones are
      // often two words lettered close ("BUILT IN" is not "BUILTIN").
      if (n === 2 && run.every((w) => isWord(lettersOf(w.text))) && joined.length < 8) continue;
      const lead = run[0].text.match(/^[^\p{L}]*/u)![0];
      const trail = run[n - 1].text.match(/[^\p{L}'’]*$/u)![0];
      const w: WordBox = { text: lead + joined + trail, confidence: Math.min(...run.map((r) => r.confidence)), x0: run[0].x0, y0: Math.min(...run.map((r) => r.y0)), x1: run[n - 1].x1, y1: Math.max(...run.map((r) => r.y1)) };
      words.splice(i, n, w);
      break;
    }
  }
}

export function fixComicLettering(words: WordBox[], isWord?: IsWord, capsPage = false, splitWord?: SplitWord): void {
  const letters = words.map((w) => w.text).join("").replace(/[^\p{L}]/gu, "");
  const upper = letters.replace(/[^\p{Lu}]/gu, "").length;
  if (!capsPage && (letters.length < 4 || upper / letters.length < 0.75)) return;
  if (isWord) joinSplitWords(words, isWord);
  for (let i = words.length - 1; i >= 0; i--) {
    const w = words[i];
    // A slanted "!" after a word read as a slash ("HELLO/", "WAIT/").
    if (/^\p{Lu}[\p{Lu}'’-]+\/$/u.test(w.text)) w.text = w.text.slice(0, -1) + "!";
    // Its stroke read as a slash or an apostrophe and its dot as the "!" ("OOPS/!", "WHOA’!").
    else if (/^\p{Lu}[\p{Lu}-]*\p{Lu}[\/’']!$/u.test(w.text)) w.text = w.text.slice(0, -2) + "!";
    let t = w.text;
    const m = t.match(/^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}']*)$/u);
    // An opening quote read twice ("“\"HELLO.”") is one.
    let lead = m ? m[1].replace(/^([“"‘'])[“"‘']+/u, "$1") : "";
    // An opening quote read as a star, its closing quote read right in the bubble ("NOT *READY.”").
    if (lead === "*" && words.slice(i).some((o) => /[”"][.!?,]*$/u.test(o.text))) lead = "“";
    const core = m ? m[2] : t;
    let trail = m ? m[3] : "";
    // An apostrophe read twice ("SAM’'S") is one.
    let c = core.replace(/[’']{2,}/g, (m) => m[0]);
    // A sound between wavy marks ("~SOB~" read "7SOB¢"): the marks are no letters.
    if (!lead && /^[¢£~«»<>{}=¥§]+$/u.test(trail) && /^7\p{Lu}{2,}$/u.test(c)) {
      c = c.replace(/^7/, "");
      trail = "";
    }
    // A slanted bold I read as a slash ("THIS /S GREAT", "HERE /S.").
    if (lead.endsWith("/") && isWord && /^\p{Lu}+$/u.test(c) && isWord("I" + c) && !isWord(c)) {
      lead = lead.slice(0, -1);
      c = "I" + c;
    }
    // A wavy mark closing a word that opened with none is no whisper's mark: a trailing
    // question mark's curl read twice.
    if (trail.includes("~") && !lead.includes("~") && !words.slice(0, i).some((o) => /^[^\p{L}]*~/u.test(o.text))) trail = trail.replace(/~/g, "");
    // "I...I" with its bars read as ones ("1.I", "1.1").
    if (/^[1Il|]\.{1,3}[1Il|]$/.test(c)) c = "I...I";
    else if (/^[1Tl|]$/.test(c)) c = "I";
    // A bold italic I read as J ("WHY CAN'T J GO"): a lone J between words
    // is no word. (Not "J." of a name's initials.)
    else if (c === "J" && !lead && !trail.includes(".") && /\p{L}{2}/u.test(words[i - 1]?.text ?? "") && /\p{L}{2}/u.test(words[i + 1]?.text ?? "")) c = "I";
    // A bold capital I with its serifs read as "TI" ("TI CAN TRY"); no word is "TI".
    else if (c === "TI") c = "I";
    // "IT'S" with its bar of an I and its apostrophe unseen ("TS BEEN A DAY");
    // no word is "TS".
    else if (/^T[Ss]$/.test(c) && !trail && /\p{L}{2}/u.test(words[i - 1]?.text ?? "") && /\p{L}{2}/u.test(words[i + 1]?.text ?? "")) c = "IT'S";
    else if (/^[1Tl|]'(LL|M|VE|D)$/i.test(c)) c = "I" + c.slice(1);
    else if (c === "M" && !lead) {
      // "I'M" whose bar of an I and faint apostrophe both went unseen; a lone M is no word.
      c = "I'M";
      w.x0 -= (w.y1 - w.y0) * 0.5;
    }
    else if (/^5[0O]$/.test(c) && i + 1 < words.length && /\p{L}/u.test(words[i + 1].text)) c = "SO";
    else if (/^0F$/.test(c)) c = "OF";
    else if (
      isWord &&
      /^[0157]{2,4}$/.test(c) &&
      /\p{L}{2}/u.test(words[i - 1]?.text ?? "") &&
      /\p{L}{2}/u.test(words[i + 1]?.text ?? "") &&
      isWord(c.replace(/[0157]/g, (d) => ({ "0": "O", "1": "I", "5": "S", "7": "T" })[d]!))
    ) {
      // A short bold word read as digits between words: "WAY 700 FAR" ("TOO").
      // Only when its letters make a word: a number in a sentence ("100 METERS") makes none.
      c = c.replace(/[0157]/g, (d) => ({ "0": "O", "1": "I", "5": "S", "7": "T" })[d]!);
    } else if (/^\d{3}0S$/.test(c)) {
      // A decade ("1860S") is a number, not the letters "IBGOS".
      c = c.slice(0, -1) + "s";
    } else if (/\p{Lu}/u.test(c) && /\d/.test(c) && !/\p{Ll}/u.test(c)) {
      // Digits inside a capital-letter word are misread letters: "6O0D" → "GOOD".
      const fixed = c.replace(/[01568]/g, (d) => ({ "0": "O", "1": "I", "5": "S", "6": "G", "8": "B" })[d]!);
      if (!/\d/.test(fixed)) c = fixed;
    }
    if (/\p{Ll}/u.test(c) && /\p{Lu}/u.test(c)) {
      // A bare-bar capital I read as small l inside an all-caps word ("Sls." → "SIS.").
      if (isWord && c.includes("l") && !isWord(c.toUpperCase())) {
        const asI = c.replace(/l/g, "I").toUpperCase();
        if (isWord(asI)) c = asI;
      }
      c = c.toUpperCase();
    } else if ((/^\p{Ll}{1,3}$/u.test(c) && w.confidence < 85) || (/^\p{Ll}{4}$/u.test(c) && w.confidence < 50 && i + 1 < words.length)) {
      // (Four small letters read unsurely before the words are a whispered sound: "~sigh~ OKAY." read
      // "heal OKAY."; a small "ahem" closing a bubble is said.)
      words.splice(i, 1);
      continue;
    }
    // One-letter repairs that turn a non-word into a word ("BECALISE" → "BECAUSE").
    if (isWord && /\p{L}{2}/u.test(c)) c = correctWord(c, isWord);
    // Two words run together over a dash ("RUN--NOW"):
    // two words, the first keeping the dash, so each can be tapped and said.
    const dashed = c.match(/^(\p{Lu}[\p{Lu}'’]*)(--|—)(\p{Lu}[\p{Lu}'’]*)$/u);
    const parts = dashed && isWord && [dashed[1], dashed[3]].every((p) => isWord(p.replace(/['’]/g, "")) || isWord(p))
      ? [dashed[1] + dashed[2], dashed[3]]
      : isWord && splitWord && !isWord(c) ? splitWord(c) : null;
    if (parts) {
      // Share the box out by letters, a letter's width for each gap.
      const unit = (w.x1 - w.x0) / (lead.length + c.length + trail.length + parts.length - 1);
      let x = w.x0;
      words.splice(
        i,
        1,
        ...parts.map((p, k) => {
          const text = (k === 0 ? lead : "") + p + (k === parts.length - 1 ? trail : "");
          const box = { ...w, text, x0: x, x1: x + text.length * unit };
          x = box.x1 + unit;
          return box;
        }),
      );
      continue;
    }
    t = lead + c + trail;
    w.text = t;
  }
  // A bubble's closing "!" read as a closing quote where no quote was opened ("LET'S GO’",
  // "HELLO!’"). Not after an S: "THE DOGS’" is the plural's apostrophe.
  const opened = words.some((w) => /^[^\p{L}]*[‘“"']/u.test(w.text));
  const last = words[words.length - 1];
  if (!opened) for (const w of words) if (/\p{Lu}!+[’']$/u.test(w.text)) w.text = w.text.slice(0, -1);
  if (last && !opened) {
    if (/^[^\p{L}]*\p{Lu}*[A-RT-Z][’']$/u.test(last.text) && /\p{Lu}{2}/u.test(last.text)) last.text = last.text.slice(0, -1) + "!";
  }
  // A short unsure word first or last in the bubble, twice as tall as its lettering, is the
  // bubble's outline ("ER HELLO THERE?").
  if (words.length >= 3) {
    const hs = words.map((w) => w.y1 - w.y0).sort((a, b) => a - b);
    const mid = hs[hs.length >> 1];
    for (const k of [words.length - 1, 0]) {
      const w = words[k];
      if (w.confidence < 60 && w.text.replace(/[^\p{L}]/gu, "").length <= 2 && w.y1 - w.y0 >= 1.6 * mid) words.splice(k, 1);
    }
  }
}

/**
 * Trim bloated OCR word boxes that overlap neighboring lines vertically or adjacent
 * words horizontally inside a bubble, so every row and word stays cleanly clickable.
 */
export function trimWordOverlaps(bubbles: Bubble[]): void {
  for (const b of bubbles) {
    const ws = b.words;
    if (ws.length < 2) continue;
    const cy = ws.map((w) => (w.y0 + w.y1) / 2);
    const h = ws.map((w) => Math.max(1, w.y1 - w.y0));
    // 1. Vertical overlap between distinct lines: split at the midpoint of their original centers.
    const trimmedTop = new Float64Array(ws.length).fill(-Infinity);
    const trimmedBot = new Float64Array(ws.length).fill(Infinity);
    for (let i = 0; i < ws.length; i++) {
      for (let j = i + 1; j < ws.length; j++) {
        const ai = cy[i] <= cy[j] ? i : j;
        const ci = cy[i] <= cy[j] ? j : i;
        const a = ws[ai];
        const c = ws[ci];
        const minH = Math.min(h[ai], h[ci]);
        if (cy[ci] - cy[ai] < Math.max(2.5, 0.35 * minH)) continue;
        if (Math.min(a.x1, c.x1) <= Math.max(a.x0, c.x0)) continue;
        if (a.y1 <= c.y0) continue;
        const mid = (cy[ai] + cy[ci]) / 2;
        if (mid > a.y0 + 2) {
          a.y1 = Math.min(a.y1, mid - 0.25);
          trimmedBot[ai] = Math.min(trimmedBot[ai], a.y1);
        }
        if (mid < c.y1 - 2) {
          c.y0 = Math.max(c.y0, mid + 0.25);
          trimmedTop[ci] = Math.max(trimmedTop[ci], c.y0);
        }
      }
    }
    // Propagate trimmed line top/bottom edges to sibling words on the same visual row.
    for (let i = 0; i < ws.length; i++) {
      if (trimmedTop[i] === -Infinity && trimmedBot[i] === Infinity) continue;
      for (let j = 0; j < ws.length; j++) {
        if (j === i || Math.abs(cy[j] - cy[i]) > 2) continue;
        if (trimmedTop[i] !== -Infinity && trimmedTop[i] < ws[j].y1 - 2) ws[j].y0 = Math.max(ws[j].y0, trimmedTop[i]);
        if (trimmedBot[i] !== Infinity && trimmedBot[i] > ws[j].y0 + 2) ws[j].y1 = Math.min(ws[j].y1, trimmedBot[i]);
      }
    }
    // 2. Horizontal overlap between adjacent words on the same line.
    for (let i = 0; i < ws.length; i++) {
      for (let j = i + 1; j < ws.length; j++) {
        const minH = Math.min(h[i], h[j]);
        if (Math.abs(cy[i] - cy[j]) >= 0.5 * minH) continue;
        const a = ws[i].x0 <= ws[j].x0 ? ws[i] : ws[j];
        const c = ws[i].x0 <= ws[j].x0 ? ws[j] : ws[i];
        const ovY = Math.min(a.y1, c.y1) - Math.max(a.y0, c.y0);
        if (ovY <= 0.4 * Math.min(Math.max(1, a.y1 - a.y0), Math.max(1, c.y1 - c.y0))) continue;
        if (a.x1 <= c.x0) continue;
        if (a.x1 >= c.x1 - 1) {
          // Left word's bloated box swallowed the right word: stop before the right word.
          if (c.x0 > a.x0 + 2) a.x1 = Math.min(a.x1, c.x0 - 0.5);
        } else {
          const midX = (c.x0 + a.x1) / 2;
          if (midX > a.x0 + 2) a.x1 = midX - 0.25;
          if (midX < c.x1 - 2) c.x0 = midX + 0.25;
        }
      }
    }
    Object.assign(b, unionBox(ws));
  }
}

/**
 * Marks at a bubble's first or last word that are its outline, its tail or art beside it, read as
 * short letters (a comic in capitals): `words` are the bubble's words in reading order.
 * - A bare "A" ending the bubble and taller than its lettering: no sentence ends in "A" (a tail's
 *   root read after a closing period).
 * - A bare "A" starting the bubble alone on its line, taller than the lettering.
 * - One or two letters alone on the first or last line, unsure and either very unsure or much
 *   taller than the lettering ("AD" below a line, "BE," on a tail above). A word asking or
 *   calling out ("NO!", "ME?") stays.
 * The re-read merge drops a saved copy of these too, so an old read's junk doesn't come back.
 */
export function bubbleEdgeScraps(words: WordBox[]): WordBox[] {
  if (words.length < 3) return [];
  const hs = words.map((w) => w.y1 - w.y0).sort((a, b) => a - b);
  const mid = hs[hs.length >> 1];
  if (!(mid > 0)) return [];
  const level = (a: WordBox, b: WordBox) => Math.abs((a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2) < 0.5 * Math.min(a.y1 - a.y0, b.y1 - b.y0, mid) + 0.25 * mid;
  const out: WordBox[] = [];
  for (const [w, first] of [
    [words[0], true],
    [words[words.length - 1], false],
  ] as const) {
    const core = w.text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (!/^\p{Lu}{1,2}$/u.test(core) || /[?!]/.test(w.text)) continue;
    const h = w.y1 - w.y0;
    const alone = !words.some((o) => o !== w && level(o, w));
    const scrap =
      (core === "A" && w.text === "A" && h >= 1.25 * mid && (!first || alone)) ||
      (alone && w.confidence < 80 && (w.confidence < 50 || h >= 1.5 * mid));
    if (scrap && !out.includes(w)) out.push(w);
  }
  return out;
}
