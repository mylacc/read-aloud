import { describe, expect, it } from "vitest";
import type { WordBox } from "../src/lib/bubbles";
import { makeIsWord } from "../src/lib/dictionary";
import { makeBigramScore, rescoreWordsWithBigrams } from "../src/lib/bigrams";

const w = (text: string, confidence = 75, x0 = 0): WordBox => ({
  text,
  confidence,
  x0,
  y0: 0,
  x1: x0 + 40,
  y1: 20,
});

describe("bigram rescoring", () => {
  const isWord = makeIsWord(new Set(["our", "water", "letter", "come", "mere", "here", "join", "me", "any", "and", "day", "not", "hot", "today"]));
  const common = new Set(["our", "water", "letter", "come", "mere", "here", "join", "me", "any", "and", "day", "not", "hot", "today"]);
  const bg = makeBigramScore(
    new Map([
      ["our letter", 6],
      ["our water", 2],
      ["come here", 7],
      ["me and", 7],
      ["and day", 5],
      ["is not", 7],
      ["is hot", 5],
    ]),
  );

  it("picks a competing OCR pass proposal when it beats the kept word by >= +3 in context", () => {
    const words = [w("OUR", 95, 0), w("WATER.", 72, 50)];
    const alts = new Map<WordBox, WordBox[]>([[words[1], [w("LETTER.", 80, 50)]]]);
    rescoreWordsWithBigrams(words, alts, bg, isWord, common, true);
    expect(words.map((x) => x.text)).toEqual(["OUR", "LETTER."]);
  });

  it("repairs 1-letter visual confusion swaps when base bigram score is 0 and neighbor is strong", () => {
    const words1 = [w("COME", 92, 0), w("MERE!", 70, 50)];
    rescoreWordsWithBigrams(words1, new Map(), bg, isWord, common, true);
    expect(words1.map((x) => x.text)).toEqual(["COME", "HERE!"]);

    const words2 = [w("ME", 92, 0), w("ANY", 76, 40), w("DAY.", 90, 90)];
    rescoreWordsWithBigrams(words2, new Map(), bg, isWord, common, true);
    expect(words2.map((x) => x.text)).toEqual(["ME", "AND", "DAY."]);
  });

  it("does not flip a valid word that already has positive bigram support", () => {
    const words = [w("IS", 95, 0), w("HOT", 75, 40)];
    rescoreWordsWithBigrams(words, new Map(), bg, isWord, common, true);
    expect(words.map((x) => x.text)).toEqual(["IS", "HOT"]);
  });

  it("respects sentence boundaries so punctuation does not leak bigrams across sentences", () => {
    const words = [w("COME.", 95, 0), w("MERE", 70, 60)];
    rescoreWordsWithBigrams(words, new Map(), bg, isWord, common, true);
    expect(words.map((x) => x.text)).toEqual(["COME.", "MERE"]);
  });

  it("lets trusted Apple Vision proposals override even high-confidence Tesseract misreads with >= +4 bigram margin", () => {
    const words = [w("OUR", 95, 0), w("WATER.", 92, 50)];
    const trusted = new Map<WordBox, WordBox[]>([[words[1], [w("LETTER.", 100, 50)]]]);
    rescoreWordsWithBigrams(words, new Map(), bg, isWord, common, true, trusted);
    expect(words.map((x) => x.text)).toEqual(["OUR", "LETTER."]);
  });
});
