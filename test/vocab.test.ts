import { describe, expect, it } from "vitest";
import { PronDict } from "../src/lib/phonics";
import {
  applyPracticeResult,
  availablePatterns,
  enrichVocabWords,
  filterPracticeDeck,
  formatSyllables,
  pickQuizRound,
  type RawVocabWord,
} from "../src/lib/vocab";

const SAMPLE_DICT = new PronDict(
  [
    "cat ka1t*",
    "cake kA1k*",
    "dragon dra1gun",
    "said se1d*",
    "night nI1t*",
    "castle ka1sul*",
    "planet pla1nit",
    "well we1l*",
    "known nO1n*",
  ].join("\n"),
);

function makeRaw(word: string, overrides: Partial<RawVocabWord> = {}): RawVocabWord {
  return {
    norm: word.toLowerCase(),
    word,
    taps: 2,
    sessions: 1,
    repeated: false,
    books: ["Sample Comic"],
    lastTapped: 1_700_000_000_000,
    pats: [],
    miss: [],
    stars: 0,
    practiced: 0,
    lastPracticed: 0,
    mastered: false,
    score: 5,
    ...overrides,
  };
}

describe("vocab practice companion logic", () => {
  it("tracks 3-star mastery progression and reset cleanly", () => {
    const s1 = applyPracticeResult(undefined, "correct", 100);
    expect(s1).toEqual({ stars: 1, practiced: 1, lastPracticed: 100, mastered: false });

    const h1 = applyPracticeResult(s1, "hint", 200);
    expect(h1).toEqual({ stars: 1, practiced: 2, lastPracticed: 200, mastered: false });

    const s2 = applyPracticeResult(h1, "correct", 300);
    const s3 = applyPracticeResult(s2, "correct", 400);
    expect(s3).toEqual({ stars: 3, practiced: 4, lastPracticed: 400, mastered: true });

    const reset = applyPracticeResult(s3, "reset", 500);
    expect(reset).toEqual({ stars: 0, practiced: 4, lastPracticed: 500, mastered: false });
  });

  it("enriches words with phonics chunks, syllables, red-word tags, and newer local progress", () => {
    const raw = [
      makeRaw("dragon", { sessions: 2, repeated: true, lastPracticed: 100 }),
      makeRaw("said", { lastPracticed: 100 }),
      makeRaw("cat", { stars: 3, mastered: true, lastPracticed: 500 }),
    ];
    const enriched = enrichVocabWords(raw, SAMPLE_DICT, {
      updated: 300,
      words: {
        dragon: { stars: 2, practiced: 2, lastPracticed: 300, mastered: false },
      },
    });
    const dragon = enriched.find((w) => w.norm === "dragon")!;
    const said = enriched.find((w) => w.norm === "said")!;
    const cat = enriched.find((w) => w.norm === "cat")!;

    expect(dragon.kind).toBe("phonics");
    expect(dragon.stars).toBe(2);
    expect(dragon.syllableParts.length).toBe(2);
    expect(dragon.hintSummary).toContain("Syllables:");

    expect(said.kind).toBe("red");
    expect(said.hintSummary.toLowerCase()).toContain("red word");

    expect(cat.mastered).toBe(true);
    expect(filterPracticeDeck(enriched, "todo").map((w) => w.norm)).toEqual(["dragon", "said"]);
    expect(filterPracticeDeck(enriched, "repeated").map((w) => w.norm)).toEqual(["dragon"]);
    expect(filterPracticeDeck(enriched, "mastered").map((w) => w.norm)).toEqual(["cat"]);
  });

  it("builds a distinct 4-choice Listen & Pick round containing the target", () => {
    const words = enrichVocabWords(
      [makeRaw("dragon"), makeRaw("planet"), makeRaw("castle"), makeRaw("night"), makeRaw("cat")],
      SAMPLE_DICT,
    );
    const round = pickQuizRound(words, "dragon", 4, () => 0.42);
    expect(round).not.toBeNull();
    expect(round!.target.norm).toBe("dragon");
    expect(round!.choices).toHaveLength(4);
    const norms = round!.choices.map((c) => c.norm);
    expect(new Set(norms).size).toBe(4);
    expect(norms).toContain("dragon");
  });

  it("respects taught patterns from HintProfile, filters by OG pattern, and formats hyphenated syllables", () => {
    const raw = [makeRaw("cat"), makeRaw("night"), makeRaw("cake"), makeRaw("well-known")];
    // Only cons + short a + a_e ticked: night (igh) and well-known (ow-long, silent) must not be sounded out.
    const enriched = enrichVocabWords(raw, SAMPLE_DICT, undefined, ["cons", "a-short", "a_e"]);
    const byNorm = new Map(enriched.map((w) => [w.norm, w]));

    expect(byNorm.get("cat")!.canSoundOut).toBe(true);
    expect(byNorm.get("cake")!.canSoundOut).toBe(true);
    expect(byNorm.get("night")!.canSoundOut).toBe(false);
    expect(byNorm.get("night")!.missingPatterns).toEqual(["igh"]);
    expect(byNorm.get("night")!.hintSummary).toContain("Pattern not taught yet");

    expect(filterPracticeDeck(enriched, "all", "igh").map((w) => w.norm)).toEqual(["night"]);
    expect(filterPracticeDeck(enriched, "all", "a_e").map((w) => w.norm)).toEqual(["cake"]);
    expect(availablePatterns(enriched).some((p) => p.id === "igh" && p.count === 1)).toBe(true);
    expect(formatSyllables(byNorm.get("well-known")!.sounded, "well-known")).toBe("well-known");
  });
});
