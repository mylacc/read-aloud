import { describe, expect, it } from "vitest";
import type { Bubble, WordBox } from "../src/lib/bubbles";
import { makeIsWord } from "../src/lib/dictionary";
import { applyBookGlossary, harvestBookGlossary } from "../src/lib/glossary";

const w = (text: string, x0: number, y0 = 10, x1 = x0 + text.length * 10, y1 = y0 + 20, confidence = 92): WordBox => ({
  text,
  confidence,
  x0,
  y0,
  x1,
  y1,
});

const page = (words: WordBox[]): { bubbles: Bubble[] } => ({
  bubbles: [{ words }],
});

describe("book glossary", () => {
  const isWord = makeIsWord(new Set("the to of in my and he she said ran house horse".split(" ")));
  const common = new Set("the to of in my and he she said ran house horse".split(" "));

  it("harvests proper nouns that appear confidently on at least 3 pages", () => {
    const pages = [
      page([w("HARVEY", 10), w("ORLANDO", 80)]),
      page([w("HARVEY'S", 10), w("ORLANDO", 80)]),
      page([w("HARVEY", 10), w("CELESTE", 80)]),
      page([w("MARCUS", 10)]),
    ];
    const g = harvestBookGlossary(pages);
    expect(g.get("harvey")).toBe(3);
    expect(g.has("orlando")).toBe(false); // only 2 pages
    expect(g.has("celeste")).toBe(false); // only 1 page
  });

  it("fixes 1-letter visual OCR slips against recurring book names while sparing real common words", () => {
    const pages = [
      page([w("HARVEY", 10), w("CLARA", 80), w("MARIBEL", 160)]),
      page([w("HARVEY", 10), w("CLARA", 80), w("MARIBEL", 160)]),
      page([w("HARVEY", 10), w("CLARA", 80), w("MARIBEL", 160)]),
      page([w("MARVEY,", 10, 10, 70, 30, 70), w("HORSE", 90, 10, 140, 30, 88)]),
    ];
    const fixed = applyBookGlossary(pages, isWord, common);
    expect(fixed).toBe(1);
    expect(pages[3].bubbles[0].words.map((x) => x.text)).toEqual(["HARVEY,", "HORSE"]);
  });

  it("splits run-together glossary name + function word and rejoins split long names", () => {
    const pages = [
      page([w("CLARA", 10), w("MARIBEL", 90), w("ALOUETTE", 190)]),
      page([w("CLARA", 10), w("MARIBEL", 90), w("ALOUETTE", 190)]),
      page([w("CLARA", 10), w("MARIBEL", 90), w("ALOUETTE", 190)]),
      page([
        w("CLARATO", 10, 10, 90, 30, 75),
        w("MARI", 10, 45, 50, 65, 85),
        w("BEL!", 56, 45, 100, 65, 85),
        w("A", 10, 80, 22, 100, 80),
        w("LOU", 28, 80, 58, 100, 80),
        w("ETTE", 64, 80, 104, 100, 80),
      ]),
    ];
    const fixed = applyBookGlossary(pages, isWord, common);
    expect(fixed).toBe(3);
    expect(pages[3].bubbles[0].words.map((x) => x.text)).toEqual([
      "CLARA",
      "TO",
      "MARIBEL!",
      "ALOUETTE",
    ]);
  });
});
