/**
 * Grown-ups' "Re-read pages": read a saved page book again with today's OCR,
 * so books made before a reader fix get it too.
 *
 * The new read wins, with two exceptions that keep what is already right:
 * - words a grown-up fixed by hand (Fix words) stay exactly as they are, and
 *   anything the new read found in their place is dropped;
 * - a saved word the new read has nothing at all for stays too (a read can
 *   miss a word the last one found), if it looks like a word: a real word
 *   read with some confidence, or anything four letters long (but no small-letter
 *   non-word on a page lettered in capitals), about the size
 *   of the page's other words. Junk
 *   an old read took from art or a cut-off bubble ("FC:", "Mi", a page-tall "A")
 *   goes;
 * - a saved real word stays over a new read of the same place that lost some
 *   of its letters ("TOLE" for "STOLE"), or that is no word at all and not read
 *   confidently ("VIDNT" for "DIDN'T"), or no word with a symbol or digit in it
 *   or fewer letters, however confidently ("QUEST/ON" for "QUESTION"). A saved
 *   non-word gets no such help, so an old misread ("INY" for "IN") is replaced.
 */
import { bubbleEdgeScraps, trimWordOverlaps, unionBox, type Bubble, type WordBox } from "./bubbles";
import type { PageCoverage } from "./coverage";
import { digitsAsLetters, ellAsI, phrasePForD, rareRForA, swapCE, swapHN, swapOA, swapRA, swapRNM, type IsWord } from "./dictionary";

/** Fixed by hand: Fix words marks the words it lays out, and gives every word it touches full confidence. */
export const handFixed = (w: WordBox & { manual?: boolean }) => Boolean(w.manual) || w.confidence === 100;

const area = (b: WordBox) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
const overlap = (a: WordBox, b: WordBox) =>
  area({ text: "", confidence: 0, x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) });

/** The two boxes are the same word's place: they overlap, or one's middle is inside the other. */
function samePlace(a: WordBox, b: WordBox): boolean {
  if (overlap(a, b) > 0.2 * Math.min(area(a), area(b))) return true;
  const inside = (p: WordBox, q: WordBox) => {
    const cx = (p.x0 + p.x1) / 2;
    const cy = (p.y0 + p.y1) / 2;
    return cx >= q.x0 && cx <= q.x1 && cy >= q.y0 && cy <= q.y1;
  };
  return inside(a, b) || inside(b, a);
}

/** Words in reading order: lines top to bottom, words left to right. */
function readingSort(words: WordBox[]): WordBox[] {
  const lines: { cy: number; h: number; words: WordBox[] }[] = [];
  for (const w of [...words].sort((a, b) => a.y0 + a.y1 - (b.y0 + b.y1))) {
    const cy = (w.y0 + w.y1) / 2;
    const h = w.y1 - w.y0;
    const line = lines.find((l) => Math.abs(cy - l.cy) < 0.5 * Math.min(h, l.h));
    if (line) line.words.push(w);
    else lines.push({ cy, h, words: [w] });
  }
  return lines.flatMap((l) => l.words.sort((a, b) => a.x0 - b.x0));
}

export interface RereadPage {
  bubbles: Bubble[];
  /** Words the new read added or changed, for the summary. */
  changed: number;
}

/** Merge a page's saved bubbles with a fresh read of the same image (see the file comment). */
export function mergeReread(saved: Bubble[], fresh: Bubble[], isWord: IsWord = () => true, common?: Set<string>, art: WordBox[] = []): RereadPage {
  const savedWords = saved.flatMap((b) => b.words);
  const fixed = savedWords.filter(handFixed);
  const letters = (t: string) => t.replace(/[^\p{L}]/gu, "");
  // A saved "IT" or "TI" in a box only one letter wide was a bold capital I misread
  // ("IT THINK"): a new "I" there lost no letters. (Punctuation widens the box: "IT...." is
  // a real "IT", and stays over a new "I....".)
  const iWide = (s: WordBox) => {
    const m = s.text.match(/^[^\p{L}]*(IT|TI)([^\p{L}]*)$/u);
    return m !== null && s.x1 - s.x0 < (0.65 + 0.3 * m[2].length) * (s.y1 - s.y0);
  };
  const lostLetters = (s: WordBox, w: WordBox) =>
    letters(s.text).length > letters(w.text).length && letters(s.text).includes(letters(w.text)) && !(letters(w.text) === "I" && iWide(s)) && !besideIt(s, w);
  // A saved word read unsurely, in the very box of a much surer new word, and too narrow for its
  // letters, gives way: "BO" at 57 in the box of a "B" at 90 ("MR. B.").
  const crammed = (s: WordBox, w: WordBox) =>
    s.confidence < 60 && w.confidence >= s.confidence + 25 && iou(s, w) >= 0.9 && s.x1 - s.x0 < 0.7 * letters(s.text).length * (s.y1 - s.y0);
  // Unless the letters it lacks are the new word beside it: a saved "ANEW" over a new "NEW" with
  // "A" read before it ("CREATE A NEW PATH").
  const besideIt = (s: WordBox, w: WordBox) =>
    allFresh.some((f) => {
      if (f === w || !level(f, w) || Math.max(f.x0 - w.x1, w.x0 - f.x1) > w.y1 - w.y0) return false;
      const [a, b] = f.x0 < w.x0 ? [f, w] : [w, f];
      return lower(a.text) + lower(b.text) === lower(s.text);
    });
  // A saved word with digits among its letters is a misread however real its letters look: the
  // word list skips digits, so "500000...Where" passed as a word and beat "Sooooo...Where".
  const digitsIn = (t: string) => /\p{L}/u.test(t) && /\d/.test(t);
  const allFresh = fresh.flatMap((b) => b.words);
  // Another new word on w's own line (its middle level with w's): a saved box reaching down over
  // the next line ("hearing") spans no words.
  const level = (a: WordBox, b: WordBox) => Math.abs((a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2) < 0.5 * Math.min(a.y1 - a.y0, b.y1 - b.y0);
  const spansMultiple = (s: WordBox, w: WordBox) => allFresh.some((f) => f !== w && level(f, w) && samePlace(s, f));
  // A slash, bar or digit between letters makes no word, though the parts either side may be words.
  const known = (t: string) => (isWord(t) && !/\p{L}[/\\|\d]+\p{L}/u.test(t)) || /^I{2,3}[.,!?;:]?$/.test(t);
  // A sure fresh non-word replaces a saved real word only when it could be a name the word list
  // lacks: plain letters, and no shorter. A symbol or digit inside it is a misread, however sure
  // ("QUEST/ON" over a saved "QUESTION"): a re-read must not make a word worse.
  const nameLike = (s: WordBox, w: WordBox) => {
    const core = w.text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    return /^[\p{L}'’]+$/u.test(core) && letters(w.text).length >= letters(s.text).length;
  };
  const lower = (t: string) => letters(t).toLowerCase();
  const sameLine = (a: WordBox, b: WordBox) => Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > 0.5 * Math.min(a.y1 - a.y0, b.y1 - b.y0);
  const inOrder = (whole: string, part: string) => {
    let i = 0;
    for (const ch of whole) if (ch === part[i]) i++;
    return i === part.length;
  };
  // Is the saved word, read again as another real word one for one, better kept? Two real words
  // can't tell which is right ("try" re-read "fry", "not" re-read "hot", "hearing" re-read "fro"):
  // the new one wins only over an unsure saved word, by being much surer, or by being an everyday
  // word where the saved one isn't ("fried" → "tried", "hews" → "news").
  const keepRealWord = (s: WordBox, w: WordBox) => {
    if (!isWord(s.text) || !isWord(w.text) || lower(s.text) === lower(w.text) || s.confidence < 60) return false;
    // One word for one: a saved scrap inside a new word's box ("I" inside "told"),
    // or a new word mostly outside the saved one ("all" over the top of "me?"), is
    // not the same word read differently.
    const ix = Math.max(0, Math.min(s.x1, w.x1) - Math.max(s.x0, w.x0));
    const iy = Math.max(0, Math.min(s.y1, w.y1) - Math.max(s.y0, w.y0));
    if (ix * iy >= 0.8 * area(s) && area(s) < 0.5 * area(w)) return false;
    if (ix * iy < 0.5 * area(w)) return false;
    if (w.confidence > s.confidence + 10) return false;
    // A new read with the saved word's letters and more found what the old read lost ("RAIN." →
    // "BRAIN.", "A!" → "Owen"); a saved bold-I "IT" gives way to "I" (see iWide).
    if (lower(w.text).length > lower(s.text).length && inOrder(lower(w.text), lower(s.text))) return false;
    if (lower(w.text) === "i" && iWide(s)) return false;
    const c = (t: string) =>
      t
        .replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "")
        .replace(/’/g, "'")
        .toLowerCase();
    return !(common && common.has(c(w.text)) && !common.has(c(s.text)));
  };
  /** Fresh words given other words before the merge (none: dropped). */
  const replaced = new Map<WordBox, WordBox[]>();
  // A saved real word the new read split into pieces, with letters lost or the pieces close
  // together ("supposed" re-read "sup posed", "harmless." re-read "arm less.")
  // stays whole. Pieces a word space apart with all its letters are two words ("arose"
  // → "a rose").
  for (const sw of savedWords) {
    if (!known(sw.text) || sw.confidence < 60) continue;
    const parts = allFresh.filter((f) => !replaced.has(f) && samePlace(sw, f) && sameLine(sw, f)).sort((a, b) => a.x0 - b.x0);
    if (parts.length < 2 || parts.some((f) => f.text === sw.text)) continue;
    const joined = parts.map((f) => lower(f.text)).join("");
    const whole = lower(sw.text);
    const h = sw.y1 - sw.y0;
    const gaps = parts.slice(1).map((f, k) => f.x0 - parts[k].x1);
    const close = gaps.every((g) => g < (joined === whole ? 0.3 : 0.6) * h);
    const inside = parts.every((f) => f.x0 >= sw.x0 - h * 0.5 && f.x1 <= sw.x1 + h * 0.5);
    if (joined.length < 2 || !inOrder(whole, joined) || !close || !inside) continue;
    replaced.set(parts[0], [{ ...sw }]);
    for (const f of parts.slice(1)) replaced.set(f, []);
  }
  // A new non-word over saved real words that spell it ("_ishe?" over "is" "he?"): those.
  for (const w of allFresh) {
    if (replaced.has(w) || known(w.text)) continue;
    const under: WordBox[] = [];
    for (const sw of savedWords.filter((o) => samePlace(w, o) && sameLine(w, o)).sort((a, b) => a.x0 - b.x0))
      if (!under.some((u) => u.text === sw.text && samePlace(u, sw))) under.push(sw);
    // Or all but a letter or two of it: "arideon" over a saved "ride" "on".
    const spelt = under.map((u) => lower(u.text)).join("");
    if (under.length < 2 || !under.every((u) => known(u.text)) || !inOrder(lower(w.text), spelt) || lower(w.text).length - spelt.length > 2) continue;
    // Not a name read whole and sure, in plain letters, over an old split into a rare word.
    const plain = /^\p{L}+$/u.test(w.text.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ""));
    if (w.confidence >= 95 && plain && common?.size && under.some((u) => !common.has(lower(u.text)))) continue;
    replaced.set(
      w,
      under.map((u) => ({ ...u })),
    );
  }
  // New junk the saved page didn't have: an unsure non-word of two letters or less, or no letters,
  // where nothing was saved ("7", "3", "pr", "NN." in the art); or an unsure non-word over saved
  // words the new read has anyway ("RY" over a saved "EVERY" read again beside it, "2°" over "Either").
  const represented = (sw: WordBox) => allFresh.some((f) => f.text === sw.text && samePlace(sw, f));
  for (const w of allFresh) {
    if (replaced.has(w) || known(w.text) || w.confidence >= 80) continue;
    const under = savedWords.filter((o) => samePlace(w, o));
    if (!under.length && letters(w.text).length <= 2 && !savedWords.some((o) => o.text === w.text)) replaced.set(w, []);
    else if (under.length && under.every((o) => known(o.text) && represented(o))) replaced.set(w, []);
  }
  // A saved name the word list lacks, read surely in plain letters ("Ella!" at 96),
  // stays over a new non-word read less surely or with marks inside it ("L..d" at 61).
  const plainCore = (t: string) => /^[\p{L}'’]+$/u.test(t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""));
  // Unless the saved letters are the tail or the middle of a longer real word now read over them:
  // the old read saw only that piece ("BLE" of "RESPONSIBLE"), and the new
  // read has the piece's letters and more, however unsurely.
  const pieceOfWord = (s: WordBox, w: WordBox) => {
    const ix = Math.max(0, Math.min(s.x1, w.x1) - Math.max(s.x0, w.x0));
    const iy = Math.max(0, Math.min(s.y1, w.y1) - Math.max(s.y0, w.y0));
    return known(w.text) && lower(w.text).length >= lower(s.text).length + 3 && lower(w.text).includes(lower(s.text)) && ix * iy >= 0.8 * area(s);
  };
  const surerName = (w: WordBox) =>
    known(w.text) || !plainCore(w.text) || w.confidence < 80
      ? savedWords.find(
          (s) =>
            samePlace(w, s) &&
            !known(s.text) &&
            plainCore(s.text) &&
            letters(s.text).length >= 3 &&
            s.confidence >= 85 &&
            s.confidence > w.confidence + 10 &&
            !(known(w.text) && w.confidence >= 80) &&
            !pieceOfWord(s, w) &&
            !allFresh.some((f) => f !== w && f.text === s.text && samePlace(s, f)),
        )
      : undefined;
  // A new word the saved page has at its place too is confirmed, whatever else lies there.
  // (Its best fit there: a tall saved box over two lines, "hearing", fits the
  // new "since" read wrongly in its place better than the saved "since" on the next line does.)
  const iou = (a: WordBox, b: WordBox) => {
    const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
    const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
    return (ix * iy) / Math.max(1, area(a) + area(b) - ix * iy);
  };
  // (Not by a copy saved twice over a much surer reading of the same place: "Man." at 39 beside
  // "Marty." at 96.)
  const confirmed = (w: WordBox) => {
    const there = savedWords.filter((o) => samePlace(o, w)).sort((a, b) => iou(b, w) - iou(a, w));
    return there[0]?.text === w.text && !there.some((o) => iou(o, w) >= 0.5 && o.confidence > there[0].confidence + 30);
  };
  // A saved word the new one is the mending of, in stylized A-as-R lettering ("BRRGRIN" for
  // "BARGAIN", "RASHES" for "ASHES"): the old read lacked the
  // mending, so the new word wins whatever the confidences.
  const mendedFrom = (w: WordBox) =>
    savedWords.some((s) => samePlace(w, s) && [swapRA(s.text, isWord), rareRForA(s.text)].some((t) => t !== null && lower(t) === lower(w.text) && lower(t) !== lower(s.text)));
  // A saved word ending in an S where the new word ends in "!" in its place: the "!" read as an S
  // ("MY TRAILS" for "MY TRAIL!"), which the new read saw in several reads.
  const bangAsS = (w: WordBox) =>
    /^\p{Lu}[\p{Lu}'’-]*!$/u.test(w.text) && savedWords.some((s) => samePlace(w, s) && s.text === w.text.slice(0, -1) + "S");
  const surer = (w: WordBox) =>
    confirmed(w) || mendedFrom(w) || bangAsS(w)
      ? undefined
      : (surerName(w) ??
        savedWords.find(
          (s) =>
            samePlace(w, s) &&
            s.text !== w.text &&
            known(s.text) &&
            !(digitsIn(s.text) && !digitsIn(w.text)) &&
            // Only a real word is guarded from a saved word spanning it and its neighbour ("mew" over
            // "me" and "when"); a fresh piece that is no word ("Y" of "SAY", whose
            // neighbour "N'T" read with a box reaching into "SAY") gives way to the saved word.
            !(known(w.text) && spansMultiple(s, w)) &&
            // Nor a saved word another new word already is, at its place: it would be there twice
            // ("BEFORE THAT, I WAS THAT, INTO...", over a junk box across two lines).
            !allFresh.some((f) => f !== w && f.text === s.text && samePlace(s, f)) &&
            !longerCompound(s, w) &&
            !crammed(s, w) &&
            (lostLetters(s, w) || (!known(w.text) && (w.confidence < 80 || !nameLike(s, w))) || (!spansMultiple(s, w) && keepRealWord(s, w))),
        ));
  // A saved word joined by dashes or dots, whose letters the new read has in order with two or more
  // it lost: "U.S.--PARK'S" over a saved "S.--PAR". The new read is the fuller one.
  const longerCompound = (s: WordBox, w: WordBox) =>
    /\p{L}[-.–—]+\p{L}/u.test(s.text) && lower(w.text).length >= lower(s.text).length + 2 && inOrder(lower(w.text), lower(s.text)) && /[-.–—]/.test(w.text);
  const bubbles: WordBox[][] = fresh
    .map((b) => b.words.filter((w) => !fixed.some((f) => samePlace(w, f))).flatMap((w) => replaced.get(w) ?? [surer(w) ?? { ...w }]))
    .filter((ws) => ws.length);
  // A completely hand-transcribed page already has a reading order. Sorting
  // it by screen coordinates would reverse sideways dialogue.
  if (!bubbles.length && fixed.length && fixed.length === savedWords.length) {
    return { bubbles: saved.map((b) => ({ ...b, words: b.words.map((w) => ({ ...w })) })), changed: 0 };
  }
  const freshWords = bubbles.flat();
  const changed = freshWords.filter((w) => !savedWords.some((s) => samePlace(w, s) && s.text === w.text)).length;
  // Hand fixes, and saved words the new read has nothing for, go back into the bubble around them.
  const heights = savedWords.map((w) => w.y1 - w.y0).sort((a, b) => a - b);
  const lettering = heights[heights.length >> 1] ?? 0;
  // What OCR makes of art is short ("Mi", "pal", "gg"), sure of itself or not. A word of four
  // letters or more is no accident, even read unsurely ("wouldn't" at 47) or misread
  // ("mueh", "sorry...l"): better kept than a gap in the sentence.
  // Except on a page lettered in capitals, a non-word in small letters: the new read drops such
  // scraps too, and an old read's misread of a mark or of small lettering stayed for good
  // (e.g. a whispered sound effect misread as symbols, which today's read leaves unread).
  const pageLetters = letters(savedWords.map((w) => w.text).join(""));
  const capsPage = pageLetters.length > 20 && pageLetters.replace(/[^\p{Lu}]/gu, "").length / pageLetters.length > 0.75;
  // Also drop a real word in small letters read under 50 on a caps page (whisper marks misread).
  // Keep sound words inside their marks ("—groan—") however unsurely read.
  const soundMarks = (t: string) => /^[~—–*-]|[~—–*-]$/u.test(t);
  const smallScrap = (w: WordBox) => capsPage && !/\p{Lu}/u.test(w.text) && (!isWord(w.text) || (w.confidence < 50 && !soundMarks(w.text)));
  // Bigger lettering than the page's own is art, unless it is a real word of three letters or more
  // read with some confidence: a shouted "MOM!", a tall "That's", the
  // author's name on the cover. A page-tall "A" is still art.
  const wordLike = (w: WordBox) =>
    /\p{L}/u.test(w.text) &&
    ((isWord(w.text) && w.confidence >= 60) || (letters(w.text).length >= 4 && !smallScrap(w))) &&
    (heights.length < 3 || w.y1 - w.y0 <= lettering * (isWord(w.text) && w.confidence >= 60 && letters(w.text).length >= 3 ? 3 : 1.6));
  // A saved word is read again when a new word at its place is its own: the saved word that new
  // word lies over most (or a copy of it). A new word that is its neighbour's, its box reaching
  // over, doesn't stand for it: "told" in "told I you", "hearing",
  // "choice" were lost under the boxes of the words beside them.
  const cover = (a: WordBox, b: WordBox) => {
    const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
    const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
    return ix * iy;
  };
  const ownWord = (f: WordBox) => {
    const there = savedWords.filter((o) => samePlace(f, o));
    return there.find((o) => o.text === f.text) ?? there.sort((a, b) => cover(f, b) / area(b) - cover(f, a) / area(a))[0];
  };
  const readAgain = (sw: WordBox) =>
    freshWords.some((f) => {
      if (!samePlace(sw, f)) return false;
      const own = ownWord(f);
      // A saved word lying almost wholly inside the saved word the new one is was a scrap of it
      // (an "I" inside "told"); side by side under one new box, words are words ("I can"
      // under a new "try." reaching over them).
      // And a saved piece of the new word itself: "line" and "I" of "Madeline!".
      const pieceOf = cover(f, sw) >= 0.8 * area(sw) && lower(f.text).includes(lower(sw.text));
      // On a page lettered in capitals, a saved word of two letters or more glued to the saved copy
      // of the new word on its line, and half under the new word's box, was a piece of that word the
      // old read split off. (Not a lone "A" or "I", nor beside a box reaching over other lines.)
      const gluedTo = (o: WordBox) => letters(sw.text).length >= 2 && level(o, sw) && Math.max(o.x0 - sw.x1, sw.x0 - o.x1) <= 0.15 * (sw.y1 - sw.y0);
      const glued = capsPage && !!own && own !== sw && own.text === f.text && gluedTo(own) && cover(f, sw) >= 0.5 * area(sw);
      return !own || own === sw || (own.text === sw.text && samePlace(own, sw)) || !known(sw.text) || cover(own, sw) >= 0.8 * area(sw) || pieceOf || glued;
    });
  // A mark the new read saw as the same letter and judged art (a bubble's outline read "I", the
  // root of its tail read "A") is not put back as the old read's word.
  // A saved bubble of one word where the new read judged a mark art, whatever letters it made of
  // it, was art too (one read's "SAD" off a texture is another's "PAD").
  const alone = (sw: WordBox) => saved.some((b) => b.words.length === 1 && b.words[0] === sw);
  const seenAsArt = (sw: WordBox) => art.some((a) => (lower(a.text) === lower(sw.text) || alone(sw)) && samePlace(a, sw));
  // A saved bubble that is one word, no everyday word, of two letters or with a digit among its
  // letters, where the new read finds nothing at all, was art ("AD", "LA", "2AKKE").
  // ("NO!" or "OH" alone stay, and so does an unsure sound word.)
  const loneScrap = (w: WordBox) => {
    const b = saved.find((sb) => sb.words.includes(w))!;
    return (
      b.words.length === 1 &&
      (letters(w.text).length <= 2 || /\p{L}\d|\d\p{L}/u.test(w.text)) &&
      !!common?.size &&
      !common.has(lower(w.text)) &&
      !allFresh.some((f) => samePlace(f, { ...unionBox(b.words), text: "", confidence: 0 }))
    );
  };
  // Likewise a bubble of one short word, everyday or not, twice the page's lettering height, with
  // nothing new anywhere near it. A word asking or calling out ("HUH?", "NO!") stays.
  const tallLone = (w: WordBox) => {
    const b = saved.find((sb) => sb.words.includes(w))!;
    const box = unionBox(b.words);
    const h = w.y1 - w.y0;
    const near = { ...box, x0: box.x0 - 2 * h, y0: box.y0 - 2 * h, x1: box.x1 + 2 * h, y1: box.y1 + 2 * h, text: "", confidence: 0 };
    return (
      capsPage &&
      heights.length >= 8 &&
      b.words.length === 1 &&
      letters(w.text).length <= 3 &&
      !/[?!]/.test(w.text) &&
      h >= 1.8 * lettering &&
      !allFresh.some((f) => cover(f, near) > 0)
    );
  };
  // A bubble's tail or outline the old read took for a short word at the bubble's start or end,
  // by the same rule the new read drops them by.
  const edgeScraps = new Set(capsPage ? saved.flatMap((b) => bubbleEdgeScraps(b.words)) : []);
  // A saved bubble of one or two short words, all of them unsure, with nothing new anywhere near:
  // art read as letters. A word asking, calling out or ending a sentence stays.
  const unsureLone = (w: WordBox) => {
    const b = saved.find((sb) => sb.words.includes(w))!;
    if (!capsPage || b.words.length > 2) return false;
    if (!b.words.every((o) => o.confidence < 80 && letters(o.text).length <= 4 && !/[?!\d]|\.$/.test(o.text) && !soundMarks(o.text))) return false;
    const box = unionBox(b.words);
    const h = Math.max(...b.words.map((o) => o.y1 - o.y0));
    const near = { ...box, x0: box.x0 - 2 * h, y0: box.y0 - 2 * h, x1: box.x1 + 2 * h, y1: box.y1 + 2 * h, text: "", confidence: 0 };
    return !allFresh.some((f) => cover(f, near) > 0);
  };
  const keep = savedWords.filter((w) => handFixed(w) || (wordLike(w) && !readAgain(w) && !seenAsArt(w) && !loneScrap(w) && !tallLone(w) && !edgeScraps.has(w) && !unsureLone(w)));
  // Only a bubble that takes a saved word back is put in reading order again; the others keep
  // the new read's own order (a word box a little taller than its line must not jump ahead:
  // "Owen the one was").
  const grown = new Set<WordBox[]>();
  for (const kept of keep) {
    // A kept misread gets the repairs a new read of it would ("mueh" → "much", "pnotographic" →
    // "photographic", "sorry...l" → "sorry...I"); hand fixes stay as typed.
    const fixed = handFixed(kept)
      ? null
      : (swapCE(kept.text, isWord) ?? swapRNM(kept.text, isWord) ?? swapHN(kept.text, isWord) ?? swapOA(kept.text, isWord) ?? digitsAsLetters(kept.text) ?? ellAsI(kept.text, isWord, kept.confidence));
    const w = fixed ? { ...kept, text: fixed } : kept;
    // Home: the new bubble holding its saved bubble-mates, else the one around it, else its own.
    const was = saved.find((b) => b.words.includes(kept))!;
    const cx = (w.x0 + w.x1) / 2;
    const cy = (w.y0 + w.y1) / 2;
    const home =
      bubbles.find((ws) => ws.some((v) => v !== w && was.words.some((m) => m !== kept && (m === v || samePlace(m, v))))) ??
      bubbles.find((ws) => {
        const box = unionBox(ws);
        return cx >= box.x0 && cx <= box.x1 && cy >= box.y0 && cy <= box.y1;
      });
    if (home) {
      // A new word whose box reached over the word put back gives up that side of its box, so the
      // two read in order and a tap finds each ("I can" under a new "try." box).
      for (const v of home)
        if (cx > v.x0 && cx < v.x1 && cy > v.y0 && cy < v.y1) {
          if (cx < (v.x0 + v.x1) / 2) v.x0 = Math.max(v.x0, w.x1);
          else v.x1 = Math.min(v.x1, w.x0);
        }
      home.push(w);
      grown.add(home);
    } else bubbles.splice(bubbles.filter((ws) => unionBox(ws).y0 <= w.y0).length, 0, [w]);
  }
  for (const ws of bubbles) {
    const sorted = grown.has(ws) ? readingSort(ws) : ws;
    sorted.forEach((w, i) => {
      // A saved "LUCKY PUCK" kept as a real word over the new "DUCK".
      const d = handFixed(w) || !capsPage ? null : phrasePForD(w.text, sorted[i - 1]?.text);
      if (d) w.text = d;
    });
  }
  const out = bubbles.map((ws) => {
    const words = grown.has(ws) ? readingSort(ws) : ws;
    return { ...unionBox(words), words };
  });
  trimWordOverlaps(out);
  return { bubbles: out, changed };
}

/** What re-reading one page found. */
export interface PageRead {
  width: number;
  height: number;
  bubbles: Bubble[];
  coverage?: PageCoverage;
  /** Marks the new read saw as a letter and judged art (see OcrPageResult.art). */
  art?: WordBox[];
  error?: string;
}
