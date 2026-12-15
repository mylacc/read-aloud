import type { WordBox } from "./bubbles";
import type { IsWord } from "./dictionary";
import { VISUAL_CONFUSIONS } from "./glossary";

/** Quantized log-frequency score (0–9) of an adjacent English word pair. */
export type BigramScore = (prev: string, next: string) => number;

export function makeBigramScore(table: Map<string, number>): BigramScore {
  return (a, b) => table.get(`${a.toLowerCase()} ${b.toLowerCase()}`) ?? 0;
}

let loadingBigrams: Promise<BigramScore> | null = null;

/** Load public/bigrams.txt for contextual OCR rescoring; offline, returns 0. */
export function loadBigrams(): Promise<BigramScore> {
  if (typeof fetch !== "function" || typeof window === "undefined") return Promise.resolve(() => 0);
  loadingBigrams ??= fetch(`${import.meta.env.BASE_URL}bigrams.txt`)
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
    .then((text) => {
      const map = new Map<string, number>();
      for (const line of text.split("\n")) {
        const tab = line.indexOf("\t");
        if (tab <= 0) continue;
        const sc = Number(line.slice(tab + 1));
        if (sc > 0) map.set(line.slice(0, tab), sc);
      }
      return makeBigramScore(map);
    })
    .catch(() => () => 0);
  return loadingBigrams;
}

const coreOf = (t: string) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
const normTok = (t: string) => coreOf(t).replace(/[‘’]/g, "'").toLowerCase();

function matchCase(template: string, word: string): string {
  if (template === template.toUpperCase()) return word.toUpperCase();
  if (/^\p{Lu}/u.test(template)) return word[0].toUpperCase() + word.slice(1).toLowerCase();
  return word.toLowerCase();
}

function replaceCoreText(text: string, replacement: string): string {
  const c = coreOf(text);
  const at = text.indexOf(c);
  if (at < 0) return text;
  return text.slice(0, at) + matchCase(c, replacement) + text.slice(at + c.length);
}

function visualNeighbors(word: string, isWord: IsWord, common: Set<string>): string[] {
  const lo = word.toLowerCase();
  if (lo.length < 3 || !/^[a-z]+$/.test(lo)) return [];
  const out = new Set<string>();
  for (let i = 0; i < lo.length; i++) {
    const ch = lo[i];
    for (const pair of VISUAL_CONFUSIONS) {
      if (pair[0] !== ch) continue;
      const cand = lo.slice(0, i) + pair[1] + lo.slice(i + 1);
      if (cand !== lo && (common.has(cand) || isWord(cand))) out.add(cand);
    }
  }
  return [...out];
}

/**
 * Rescore uncertain words in a bubble using local English bigrams:
 * - Source A: competing real words actually proposed by another OCR pass (including eng_comic)
 *   override when they beat the kept word by >= +3 in local bigram score.
 * - Source B: a 1-letter visual confusion neighbor ("COME MERE" → "COME HERE", "ANY DAY" → "AND DAY")
 *   overrides only when the kept word has 0 bigram support in context, confidence < 88, and the
 *   common visual neighbor scores >= 4 in context.
 */
export function rescoreWordsWithBigrams(
  words: WordBox[],
  alts: Map<WordBox, WordBox[]>,
  bg: BigramScore,
  isWord: IsWord,
  common: Set<string>,
  caps = false,
  trustedAlts?: Map<WordBox, WordBox[]>,
): void {
  const endsSentence = (t: string) => /[.!?…]["'”’)]*$/.test(t);
  const windowScore = (i: number, cand: string): number => {
    const prev = i > 0 && !endsSentence(words[i - 1].text) ? normTok(words[i - 1].text) : "";
    const next = i + 1 < words.length && !endsSentence(words[i].text) ? normTok(words[i + 1].text) : "";
    return (prev ? bg(prev, cand) : 0) + (next ? bg(cand, next) : 0);
  };

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const c = coreOf(w.text);
    const lo = normTok(w.text);
    if (lo.length < 2 || !/^[a-z']+$/i.test(lo)) continue;
    const baseScore = windowScore(i, lo);

    // Source A: competing real-word proposals from other OCR passes / eng_comic / Apple Vision.
    const trusted = trustedAlts?.get(w) ?? [];
    const seen = alts.get(w) ?? [];
    let bestText: string | null = null;
    let bestScore = baseScore;
    let bestConf = w.confidence;
    for (const [list, isTrusted] of [
      [trusted, true],
      [seen, false],
    ] as const) {
      for (const o of list) {
        const oc = coreOf(o.text);
        const olo = normTok(o.text);
        if (!olo || olo === lo || !/^[a-z']+$/i.test(olo) || !isWord(oc)) continue;
        if (caps && /\p{Ll}/u.test(oc)) continue;
        if (o.confidence < 60) continue;
        const sc = windowScore(i, olo);
        // Trusted Vision proposals can override even high-confidence Tesseract misreads when
        // local bigram context strongly prefers them (>= +4 margin, e.g. "OUR WATER" -> "OUR LETTER").
        const margin = isTrusted && w.confidence >= 88 && isWord(c) ? 4 : isWord(c) ? 3 : 2;
        const allowed = isTrusted || w.confidence < 88 || !isWord(c);
        if (allowed && sc >= baseScore + margin) {
          if (sc > bestScore || (sc === bestScore && o.confidence > bestConf)) {
            bestScore = sc;
            bestConf = o.confidence;
            bestText = oc;
          }
        }
      }
    }
    if (bestText) {
      w.text = replaceCoreText(w.text, bestText);
      w.confidence = Math.max(w.confidence, bestConf);
      continue;
    }

    // Source B: pure 1-letter visual confusion ("COME MERE" → "COME HERE", "ANY DAY" → "AND DAY").
    // Only when current word has zero contextual bigram support and the common visual neighbor is strong.
    if (w.confidence < 88 && baseScore === 0 && lo.length >= 3) {
      const neighbors = visualNeighbors(lo, isWord, common).filter((n) => common.has(n));
      let bestN: string | null = null;
      let bestNScore = 0;
      for (const n of neighbors) {
        const sc = windowScore(i, n);
        if (sc >= 4 && sc > bestNScore) {
          bestNScore = sc;
          bestN = n;
        }
      }
      if (bestN) {
        w.text = replaceCoreText(w.text, bestN);
      }
    }
  }
}
