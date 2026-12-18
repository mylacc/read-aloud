import type { Bubble, WordBox } from "./bubbles";
import type { IsWord } from "./dictionary";

/** Pairs of letters that comic OCR routinely confuses with each other (symmetric). */
export const VISUAL_CONFUSIONS = new Set<string>([
  "hm", "mh", "hn", "nh", "hb", "bh",
  "fp", "pf", "fe", "ef", "ft", "tf", "fw", "wf",
  "cg", "gc", "ce", "ec", "co", "oc",
  "od", "do", "oq", "qo",
  "br", "rb", "bd", "db", "be", "eb",
  "dp", "pd", "dv", "vd", "dy", "yd",
  "ar", "ra", "ao", "oa",
  "il", "li", "it", "ti", "ij", "ji",
  "uv", "vu", "uj", "ju",
  "wm", "mw", "kr", "rk", "nm", "mn", "ty", "yt", "vy", "yv",
]);

const FUNC_WORDS = new Set([
  "the", "to", "of", "in", "is", "it", "at", "on", "my",
  "and", "for", "not", "you", "our", "his", "her", "are", "was",
]);

const coreOf = (t: string) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

function isVisualOneOff(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = -1;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    if (diff !== -1) return false;
    diff = i;
  }
  return diff !== -1 && VISUAL_CONFUSIONS.has(a[diff] + b[diff]);
}

function matchCase(template: string, word: string): string {
  if (template === template.toUpperCase()) return word.toUpperCase();
  if (/^\p{Lu}/u.test(template)) return word[0].toUpperCase() + word.slice(1).toLowerCase();
  return word.toLowerCase();
}

function replaceCore(text: string, replacement: string): string {
  const c = coreOf(text);
  const at = text.indexOf(c);
  if (at < 0) return text;
  return text.slice(0, at) + matchCase(c, replacement) + text.slice(at + c.length);
}

/**
 * Harvest words that appear confidently across multiple pages of a book (character names,
 * places, and recurring domain terms).
 */
export function harvestBookGlossary(pages: { bubbles: Bubble[] }[]): Map<string, number> {
  const pageSets = new Map<string, Set<number>>();
  pages.forEach((pg, pi) => {
    for (const b of pg.bubbles) {
      for (const w of b.words) {
        if (w.confidence < 80) continue;
        const c = coreOf(w.text).replace(/['’]s$/i, "");
        if (c.length < 4 || !/^\p{L}+$/u.test(c)) continue;
        if (!/^\p{Lu}/u.test(c)) continue;
        const lo = c.toLowerCase();
        let set = pageSets.get(lo);
        if (!set) pageSets.set(lo, (set = new Set()));
        set.add(pi);
      }
    }
  });
  const glossary = new Map<string, number>();
  for (const [word, set] of pageSets) {
    if (set.size >= 3) glossary.set(word, set.size);
  }
  return glossary;
}

/**
 * Use a book's own recurring names and terms to fix single-page OCR slips:
 * 1) 1-letter visual confusion near a frequent book name ("HARVEY" → "MARVEY" / vice versa),
 * 2) run-together name + function word ("MARCUSIS" → "MARCUS IS"),
 * 3) split long name ("A LOU ETTE" → "ALOUETTE", "MARI BEL" → "MARIBEL").
 * Returns the number of words modified.
 */
export function applyBookGlossary(
  pages: { bubbles: Bubble[] }[],
  isWord: IsWord,
  common: Set<string>,
  minPages = 3,
): number {
  if (pages.length < minPages) return 0;
  const glossary = harvestBookGlossary(pages);
  if (!glossary.size) return 0;

  const counts = new Map<string, number>();
  for (const pg of pages) {
    for (const b of pg.bubbles) {
      for (const w of b.words) {
        const lo = coreOf(w.text).replace(/['’]s$/i, "").toLowerCase();
        if (lo) counts.set(lo, (counts.get(lo) ?? 0) + 1);
      }
    }
  }

  let fixed = 0;
  for (const pg of pages) {
    for (const b of pg.bubbles) {
      // 1) Repair 1-letter visual OCR slip against a unique frequent book glossary entry.
      for (const w of b.words) {
        const rawCore = coreOf(w.text);
        const poss = rawCore.match(/^(\p{L}+)(['’]s)$/iu);
        const stem = poss ? poss[1] : rawCore;
        if (stem.length < 4 || !/^\p{L}+$/u.test(stem) || !/^\p{Lu}/u.test(stem)) continue;
        const lo = stem.toLowerCase();
        if (common.has(lo) || glossary.has(lo)) continue;
        const dictWord = isWord(stem);
        if (dictWord && ((counts.get(lo) ?? 0) > 1 || w.confidence >= 80)) continue;
        const minHits = dictWord ? 5 : 3;
        const matches: string[] = [];
        for (const [g, nPages] of glossary) {
          if (nPages >= minHits && !common.has(g) && isVisualOneOff(lo, g)) matches.push(g);
        }
        if (matches.length === 1) {
          const target = poss ? matches[0] + poss[2] : matches[0];
          w.text = replaceCore(w.text, target);
          fixed++;
          continue;
        }
        // 1b) A recurring book name's last letter lost, a slanted S read as a full stop or not at all:
        // ("VALENTIN." for VALENTINS in bold italic lettering). No word, at least five letters, and
        // only one glossary name it is the prefix of.
        if (dictWord || poss || lo.length < 5) continue;
        const longer = [...glossary].filter(([g, nPages]) => nPages >= minHits && !common.has(g) && g.length === lo.length + 1 && g.startsWith(lo)).map(([g]) => g);
        if (longer.length === 1) {
          // The full stop after it was that letter.
          const dot = w.text.endsWith(rawCore + ".") && !w.text.endsWith("..");
          w.text = replaceCore(dot ? w.text.slice(0, -1) : w.text, longer[0]);
          fixed++;
        }
      }

      // 2) Split run-together glossary name + function word ("CLARAIS" → "CLARA IS").
      for (let i = b.words.length - 1; i >= 0; i--) {
        const w = b.words[i];
        const c = coreOf(w.text);
        if (c.length < 6 || !/^\p{Lu}+$/u.test(c) || isWord(c)) continue;
        const lo = c.toLowerCase();
        if (glossary.has(lo)) continue;
        let parts: [string, string] | null = null;
        for (const fn of FUNC_WORDS) {
          if (lo.startsWith(fn) && lo.length - fn.length >= 4 && glossary.has(lo.slice(fn.length))) {
            parts = [c.slice(0, fn.length), c.slice(fn.length)];
            break;
          }
          if (lo.endsWith(fn) && lo.length - fn.length >= 4 && glossary.has(lo.slice(0, -fn.length))) {
            parts = [c.slice(0, -fn.length), c.slice(-fn.length)];
            break;
          }
        }
        if (!parts) continue;
        const at = w.text.indexOf(c);
        const lead = w.text.slice(0, at);
        const trail = w.text.slice(at + c.length);
        const midX = w.x0 + ((w.x1 - w.x0) * parts[0].length) / c.length;
        const first: WordBox = { ...w, text: lead + parts[0], x1: midX - 0.5 };
        const second: WordBox = { ...w, text: parts[1] + trail, x0: midX + 0.5 };
        b.words.splice(i, 1, first, second);
        fixed++;
      }

      // 3) Rejoin a long glossary name split across 2-3 adjacent boxes ("MARI BEL" → "MARIBEL").
      const sameLine = (a: WordBox, c: WordBox) => {
        const h = Math.min(a.y1 - a.y0, c.y1 - c.y0);
        return h > 0 && Math.abs((a.y0 + a.y1) / 2 - (c.y0 + c.y1) / 2) < 0.5 * h && c.x0 >= a.x1 - 0.2 * h && c.x0 - a.x1 <= 0.85 * h;
      };
      for (let i = 0; i < b.words.length; i++) {
        for (const span of [3, 2] as const) {
          if (i + span > b.words.length) continue;
          const run = b.words.slice(i, i + span);
          if (!run.every((w, k) => k === 0 || sameLine(run[k - 1], w))) continue;
          const cores = run.map((w) => coreOf(w.text));
          if (!cores.every((c) => /^\p{Lu}+$/u.test(c))) continue;
          // No internal punctuation between pieces.
          if (run.slice(0, -1).some((w) => /[^\p{L}]$/u.test(w.text)) || run.slice(1).some((w) => /^[^\p{L}]/u.test(w.text))) continue;
          const joined = cores.join("").toLowerCase();
          if (joined.length < 6 || common.has(joined) || !glossary.has(joined)) continue;
          // For 2-word joins, at least one piece must not be a common English word.
          if (span === 2 && cores.every((c) => common.has(c.toLowerCase()))) continue;
          const lead = run[0].text.match(/^[^\p{L}]*/u)![0];
          const trail = run[span - 1].text.match(/[^\p{L}]*$/u)![0];
          const merged: WordBox = {
            text: lead + cores.join("") + trail,
            confidence: Math.min(...run.map((r) => r.confidence)),
            x0: Math.min(...run.map((r) => r.x0)),
            y0: Math.min(...run.map((r) => r.y0)),
            x1: Math.max(...run.map((r) => r.x1)),
            y1: Math.max(...run.map((r) => r.y1)),
          };
          b.words.splice(i, span, merged);
          fixed++;
          break;
        }
      }
    }
  }
  return fixed;
}
