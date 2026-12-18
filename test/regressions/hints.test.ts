// @vitest-environment jsdom
/**
 * Sound-it-out hints (the Orton-Gillingham hint ladder, asked for 2026-11-11; no bug report).
 * One `it` per rule of the request, so a later change can't quietly drop one.
 * How these fit with the bug-report tests: test/regressions/README.md.
 */
import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WordBox } from "../../src/lib/bubbles";
import { DEFAULT_PROFILE, explainPlan, glowsFirst, HintLadder, LADDER_WINDOW_MS, planWord, type WordPlan } from "../../src/lib/hintladder";
import { cleanProfile, tickPatterns } from "../../src/lib/hintprofile";
import { hintEpisodes, hintStats, lessonsToRepeat, misclickSplit, redMisclicksHigh, saidOutright, solvedShare } from "../../src/lib/hintstats";
import { findMisclicks } from "../../src/lib/misclicks";
import { buildMarksCard } from "../../src/lib/markcard";
import { cardWords, isRedWord, markWord, PATTERNS, PronDict, SOUNDS, soundOut, studyWord } from "../../src/lib/phonics";
import { schedule } from "../../src/lib/phonograms";
import { ReadingSession, recentEvents, type ReadingEvent } from "../../src/lib/readinglog";
import { computeStats } from "../../src/lib/readingstats";

const dict = new PronDict(fs.readFileSync("public/pron.txt", "utf8"));
const ALL = PATTERNS.map((p) => p.id);
const everything = { known: ALL, maxSteps: 2 as const };
const plan = (word: string, known: string[] = ALL, maxSteps: 1 | 2 = 2, isName = false) => planWord(word, dict, { known, maxSteps }, isName);
/** "n igh t": the grapheme chunks of a word, as the reader lights them. */
const chunks = (word: string) => studyWord(word, dict).sounded?.chunks.map((c) => c.g).join(" ");
const syllables = (word: string) => studyWord(word, dict).sounded?.syllables.map((s) => word.slice(s.from, s.to)).join("·");
const patterns = (word: string) => studyWord(word, dict).sounded?.patterns;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("sound-it-out hints: spelling lined up with a pronunciation dictionary", () => {
  it("splits a word into the grapheme chunks that make its sounds", () => {
    expect(chunks("cat")).toBe("c a t");
    expect(chunks("night")).toBe("n igh t");
    expect(chunks("ship")).toBe("sh i p");
    expect(chunks("queen")).toBe("qu ee n");
    expect(chunks("catch")).toBe("c a tch");
    expect(chunks("bridge")).toBe("b r i dge");
    expect(chunks("station")).toBe("s t a tion");
    // Silent e is one chunk with its vowel: the two letters light up together.
    const cake = studyWord("cake", dict).sounded!;
    expect(cake.chunks.map((c) => c.g)).toEqual(["c", "a_e", "k"]);
    expect(cake.chunks[1].spans).toEqual([[1, 2], [3, 4]]);
    expect(cake.chunks[1].clips).toEqual(["ay"]);
  });

  it("names the pattern each chunk teaches, blends included", () => {
    expect(patterns("cat")).toEqual(["cons", "a-short"]);
    expect(patterns("night")).toEqual(["cons", "igh"]);
    expect(patterns("stop")).toEqual(["cons", "o-short", "blend-i"]);
    expect(patterns("jumped")).toEqual(["cons", "u-short", "blend-f", "ed"]);
    expect(patterns("table")).toEqual(["cons", "open", "cle"]);
    expect(patterns("hoped")).toContain("o_e");
    expect(patterns("kind")).toContain("old-ind");
    // "sink" ends in the taught -nk, "cats" in an added -s: neither is an ending blend.
    expect(patterns("sink")).not.toContain("blend-f");
    expect(patterns("cats")).not.toContain("blend-f");
  });

  it("splits longer words into syllables", () => {
    expect(syllables("rabbit")).toBe("rab·bit");
    expect(syllables("fantastic")).toBe("fan·tas·tic");
    expect(syllables("robot")).toBe("ro·bot");
    expect(syllables("lemon")).toBe("lem·on");
    expect(syllables("table")).toBe("ta·ble");
    expect(syllables("sandwich")).toBe("sand·wich");
    expect(syllables("safely")).toBe("safe·ly");
    expect(syllables("night")).toBe("night");
    // Unstressed short vowels stay closed, doubled consonants before another consonant stay intact, and silent-t C+le splits cleanly.
    expect(syllables("dislike")).toBe("dis·like");
    expect(syllables("without")).toBe("with·out");
    expect(syllables("display")).toBe("dis·play");
    expect(syllables("discuss")).toBe("dis·cuss");
    expect(syllables("classroom")).toBe("class·room");
    expect(syllables("classmate")).toBe("class·mate");
    expect(syllables("castle")).toBe("cas·tle");
    expect(syllables("whistle")).toBe("whis·tle");
    expect(syllables("triple")).toBe("tri·ple");
  });

  it("decodes expanded OG phonograms, contractions, and hyphenated compounds while keeping true red words", () => {
    expect(patterns("put")).toContain("u-oo");
    expect(patterns("full")).toContain("u-oo");
    expect(patterns("great")).toContain("ea-long-a");
    expect(patterns("break")).toContain("ea-long-a");
    expect(patterns("touch")).toContain("ou-other");
    expect(patterns("soup")).toContain("ou-other");
    expect(patterns("soul")).toContain("ou-other");
    expect(patterns("four")).toContain("or");
    expect(patterns("chef")).toContain("ch-sh");
    expect(patterns("parachute")).toContain("ch-sh");
    for (const w of ["rhyme", "doubt", "debt", "castle", "whistle", "listen", "often", "half", "calm", "autumn", "hour", "honor", "sword", "whole", "sign", "climb"]) {
      expect(patterns(w), w).toContain("silent");
    }
    for (const w of ["don't", "won't", "isn't", "didn't", "haven't"]) {
      expect(patterns(w), w).toContain("apos");
    }
    // True OG red words stay red.
    for (const w of ["you", "could", "would", "should", "who", "said", "the"]) {
      expect(isRedWord(w, dict), w).toBe(true);
    }
    // Hyphenated compounds join their decodable parts cleanly.
    const wellKnown = studyWord("well-known", dict).sounded!;
    expect(wellKnown.word).toBe("well-known");
    expect(wellKnown.syllables.map((sy) => wellKnown.word.slice(sy.from, sy.to))).toEqual(["well-", "known"]);
    expect(studyWord("half-sister", dict).sounded?.patterns).toContain("silent");
  });

  it("works for words no one listed by hand: most of the dictionary sounds out, the same way every time", () => {
    const words = fs.readFileSync("public/pron.txt", "utf8").trim().split("\n").map((l) => l.split(" ")[0]);
    expect(words.length).toBeGreaterThan(40000);
    const clips = new Set(SOUNDS.map((s) => s.id));
    let regular = 0;
    for (const w of words) {
      const s = studyWord(w, dict).sounded;
      if (!s) continue;
      regular++;
      // Every letter belongs to exactly one chunk, and every sound has a recorded clip.
      const letters = s.chunks.flatMap((c) => c.spans.flatMap(([a, b]) => Array.from({ length: b - a }, (_, i) => a + i))).sort((a, b) => a - b);
      if (letters.length !== w.length || letters.some((x, i) => x !== i)) throw new Error(`letters of "${w}" not covered once`);
      for (const c of s.chunks) for (const clip of c.clips) if (!clips.has(clip)) throw new Error(`"${w}" needs a sound with no clip: ${clip}`);
      if (s.syllables[0].from !== 0 || s.syllables[s.syllables.length - 1].to !== w.length) throw new Error(`syllables of "${w}" don't span it`);
    }
    expect(regular / words.length).toBeGreaterThan(0.85);
    expect(soundOut("cat", dict.lookup("cat")!.phones)).toEqual(studyWord("cat", dict).sounded);
  });

  it("the sounds built into the app cover every clip a hint can ask for", () => {
    const index = JSON.parse(fs.readFileSync("public/phonograms/index.json", "utf8")) as { clips: Record<string, [number, number]> };
    for (const s of SOUNDS) expect(index.clips[s.id], `clip for ${s.id}`).toBeTruthy();
    // Every pattern's "hear it" clip exists too.
    for (const p of PATTERNS) if (p.clip) expect(index.clips[p.clip], `clip for pattern ${p.id}`).toBeTruthy();
  });
});

describe("sound-it-out hints: what a teacher writes under the word", () => {
  const marks = (word: string) => markWord(studyWord(word, dict).sounded!);
  const shape = (word: string) => marks(word).labels.map((l) => l.label).join("");
  const over = (word: string) => marks(word).vowels.map((v) => `${word[v.at]} ${v.mark}`);

  it("labels the letters C and V: a digraph is one consonant, a vowel team one vowel, a doubled consonant two", () => {
    expect(shape("cat")).toBe("CVC");
    expect(shape("stop")).toBe("CCVC");
    expect(shape("ship")).toBe("CVC");
    expect(shape("night")).toBe("CVC");
    expect(shape("cake")).toBe("CVCe");
    expect(shape("rabbit")).toBe("CVCCVC");
    // Every letter of the word sits under exactly one label (an apostrophe has none).
    for (const word of ["rabbit", "fantastic", "station", "table", "safely", "jumped"]) {
      const covered = marks(word).labels.flatMap((l) => Array.from({ length: l.to - l.from }, (_, i) => l.from + i));
      expect(covered, word).toEqual(Array.from(word, (_, i) => i));
    }
  });

  it("names where a word splits by its pattern", () => {
    expect(marks("rabbit").splits).toEqual(["VC/CV"]);
    expect(marks("napkin").splits).toEqual(["VC/CV"]);
    expect(marks("tiger").splits).toEqual(["V/CV"]);
    expect(marks("lemon").splits).toEqual(["VC/V"]);
    expect(marks("lion").splits).toEqual(["V/V"]);
    expect(marks("table").splits).toEqual(["V/Cle"]);
    expect(marks("fantastic").splits).toEqual(["VC/CV", "VC/CV"]);
    expect(marks("cat").splits).toEqual([]);
  });

  it("gives each syllable its type", () => {
    expect(marks("cat").types).toEqual(["closed"]);
    expect(marks("me").types).toEqual(["open"]);
    expect(marks("cake").types).toEqual(["silent-e"]);
    expect(marks("hoped").types).toEqual(["silent-e"]);
    expect(marks("night").types).toEqual(["team"]);
    expect(marks("tiger").types).toEqual(["open", "r"]);
    expect(marks("table").types).toEqual(["open", "cle"]);
    expect(marks("rabbit").types).toEqual(["closed", "closed"]);
    expect(marks("station").types).toEqual(["open", "ending"]);
    // Edge cases: y_e silent-e, w+ar r-controlled, heart r-controlled, and non-suffix -ed words.
    expect(marks("type").types).toEqual(["silent-e"]);
    expect(marks("style").types).toEqual(["silent-e"]);
    expect(marks("rhyme").types).toEqual(["silent-e"]);
    expect(marks("warm").types).toEqual(["r"]);
    expect(marks("heart").types).toEqual(["r"]);
    expect(shape("heart")).toBe("CVC");
    expect(marks("hundred").types).toEqual(["closed", "closed"]);
    expect(marks("wicked").types).toEqual(["closed", "closed"]);
    expect(marks("sacred").types).toEqual(["open", "closed"]);
    expect(marks("landed").types).toEqual(["closed", "ending"]);
    expect(marks("didn't").types).toEqual(["closed", "ending"]);
  });

  it("records schwa vowel positions separately and renders them on the OG card", () => {
    expect(marks("rabbit").schwas).toEqual([4]);
    expect(marks("lemon").schwas).toEqual([3]);
    expect(marks("cat").schwas).toEqual([]);
    const card = buildMarksCard("rabbit", studyWord("rabbit", dict).sounded!, "og", { inline: true });
    expect(card.element.classList.contains("inline")).toBe(true);
    expect(card.element.querySelectorAll(".cv-l.schwa").length).toBe(1);
    const cake = studyWord("cake", dict).sounded!;
    const cakeCard = buildMarksCard("cake", cake, "og", { inline: true });
    cakeCard.mark(cake.chunks[1].spans);
    const litLetters = [...cakeCard.element.querySelectorAll(".cv-cell.on .cv-l")].map((n) => n.textContent);
    expect(litLetters).toEqual(["a", "e"]);
  });

  it("marks a single vowel short or long, and leaves teams, weak vowels and y alone", () => {
    expect(over("cat")).toEqual(["a short"]);
    expect(over("cake")).toEqual(["a long"]);
    expect(over("tiger")).toEqual(["i long"]);
    expect(over("robot")).toEqual(["o long", "o short"]);
    expect(over("kind")).toEqual(["i long"]);
    expect(over("night")).toEqual([]);
    // The i of "rabbit" is a weak vowel: neither mark is true of it.
    expect(over("rabbit")).toEqual(["a short"]);
    expect(over("happy")).toEqual(["a short"]);
  });
});

describe("sound-it-out hints: the card's wording can be Orton-Gillingham, animal names or Wilson", () => {
  const card = (word: string, terms: "og" | "animals" | "wilson") => {
    const s = studyWord(word, dict).sounded!;
    return cardWords(s, markWord(s), terms);
  };

  it("Orton-Gillingham, the default: split patterns and plain syllable types, C and V under the letters", () => {
    expect(DEFAULT_PROFILE.terms).toBe("og");
    expect(card("rabbit", "og")).toEqual({ head: "VC/CV", types: ["closed", "closed"], cv: true, marked: false });
    expect(card("tiger", "og")).toEqual({ head: "V/CV", types: ["open", "r-controlled"], cv: true, marked: false });
    expect(card("cake", "og")).toEqual({ head: "CVCe", types: ["silent e"], cv: true, marked: false });
    expect(card("fantastic", "og").head).toBe("VC/CV");
  });

  it("animal names: each split is named for its animal, with magic e and bossy r", () => {
    expect(card("rabbit", "animals").head).toBe("rabbit  VC/CV");
    expect(card("tiger", "animals")).toEqual({ head: "tiger  V/CV", types: ["open", "bossy r"], cv: true, marked: false });
    expect(card("lemon", "animals").head).toBe("camel  VC/V");
    expect(card("lion", "animals").head).toBe("lion  V/V");
    expect(card("table", "animals")).toEqual({ head: "turtle  V/Cle", types: ["open", "consonant-le"], cv: true, marked: false });
    expect(card("cake", "animals").types).toEqual(["magic e"]);
    // A split with no animal keeps its plain pattern.
    expect(card("pumpkin", "animals").head).toBe("VCC/CV");
  });

  it("Wilson: syllables are marked c, o, v-e, r, d and -le, with no Cs and Vs", () => {
    expect(card("rabbit", "wilson")).toEqual({ head: "", types: ["c  closed", "c  closed"], cv: false, marked: true });
    expect(card("tiger", "wilson").types).toEqual(["o  open", "r  r-controlled"]);
    expect(card("cake", "wilson").types).toEqual(["v-e"]);
    expect(card("night", "wilson").types).toEqual(["d  double vowel"]);
    expect(card("table", "wilson").types).toEqual(["o  open", "-le"]);
    expect(card("station", "wilson").types).toEqual(["o  open", "suffix"]);
  });

  it("finds the letter teams to underline and the glued sounds to box", () => {
    const m = (word: string) => markWord(studyWord(word, dict).sounded!);
    expect(m("ship").teams).toEqual([[0, 2]]);
    expect(m("night").teams).toEqual([[1, 4]]);
    expect(m("rabbit").teams).toEqual([]);
    expect(m("sing").glued).toEqual([[1, 4]]);
    expect(m("pink").glued).toEqual([[1, 4]]);
    expect(m("ball").glued).toEqual([[1, 4]]);
    expect(m("ham").glued).toEqual([[1, 3]]);
    expect(m("kind").glued).toEqual([[1, 4]]);
    expect(m("child").glued).toEqual([[2, 5]]);
    expect(m("cold").glued).toEqual([[1, 4]]);
    expect(m("bolt").glued).toEqual([[1, 4]]);
    expect(m("most").glued).toEqual([[1, 4]]);
    expect(m("cat").glued).toEqual([]);
    expect(cleanProfile({ terms: "wilson" }).terms).toBe("wilson");
    expect(cleanProfile({ terms: "klingon" }).terms).toBe("og");
  });
});

describe("sound-it-out hints: the ladder", () => {
  it("tap 1 plays the chunk sounds, tap 2 a stronger hint, the last tap the word", () => {
    // More than one syllable: the stronger hint is the syllable split.
    expect(plan("rabbit").steps).toEqual(["sounds", "syllables", "word"]);
    // One syllable: its sounds run together.
    expect(plan("jumped").steps).toEqual(["sounds", "blend", "word"]);
    // No stronger hint exists for a two-sound word: the second tap says it.
    expect(plan("at").steps).toEqual(["sounds", "word"]);
    const ladder = new HintLadder();
    const p = plan("rabbit");
    expect(ladder.tap("w1", p, 0)).toMatchObject({ step: 1, kind: "sounds", again: false });
    expect(ladder.tap("w1", p, 3000)).toMatchObject({ step: 2, kind: "syllables", again: true });
    expect(ladder.tap("w1", p, 6000)).toMatchObject({ step: 3, kind: "word", again: true, repeat: false });
    // Tapping on after the word says the word again (slower, if that setting is on).
    expect(ladder.tap("w1", p, 8000)).toMatchObject({ step: 3, kind: "word", repeat: true });
  });

  it("max hint steps 1 goes from the sounds straight to the word", () => {
    expect(plan("rabbit", ALL, 1).steps).toEqual(["sounds", "word"]);
    expect(plan("jumped", ALL, 1).steps).toEqual(["sounds", "word"]);
  });

  it("the second tap only counts within about 10 s of the hint; later it starts over", () => {
    const ladder = new HintLadder();
    const p = plan("night");
    ladder.tap("w1", p, 0);
    // The 10 s run from when the hint finished playing.
    ladder.settle(2500);
    expect(ladder.tap("w1", p, 2500 + LADDER_WINDOW_MS)).toMatchObject({ step: 2, again: true });
    ladder.settle(15000);
    expect(ladder.tap("w1", p, 15001 + LADDER_WINDOW_MS)).toMatchObject({ step: 1, kind: "sounds", again: false });
  });

  it("a different word always starts at its own first hint", () => {
    const ladder = new HintLadder();
    ladder.tap("w1", plan("night"), 0);
    expect(ladder.tap("w2", plan("cake"), 5000)).toMatchObject({ step: 1, kind: "sounds", again: false });
  });

  it("says the word right away for names, red words, untaught patterns and words it can't map", () => {
    const said = (p: WordPlan) => [p.steps, p.why];
    expect(said(plan("zylar", ALL, 2, true))).toEqual([["word"], "name"]);
    // Red words: common and not decodable.
    for (const w of ["said", "the", "of", "one", "you", "two", "could", "people"]) expect(said(plan(w)), w).toEqual([["word"], "red"]);
    // An irregular word that isn't common.
    expect(said(plan("yacht"))).toEqual([["word"], "irregular"]);
    // Decodable, but not with what she has been taught: igh isn't ticked.
    const night = plan("night", ["cons", "a-short"]);
    expect(said(night)).toEqual([["word"], "pattern"]);
    expect(night.missing).toEqual(["igh"]);
    // An OCR misread or made-up word has no pronunciation to line up.
    expect(said(plan("zxqv"))).toEqual([["word"], "unmapped"]);
    expect(said(plan("r2d2"))).toEqual([["word"], "unmapped"]);
    // Said two ways: the page can't tell which.
    expect(said(plan("read"))).toEqual([["word"], "ambiguous"]);
    // With everything deselected, every word is said; by default all patterns start ticked on.
    expect(plan("cat", []).steps).toEqual(["word"]);
    expect(DEFAULT_PROFILE.known).toEqual(ALL);
  });

  it(`Why wasn't the word "animal's" sounded out: grown-ups are told which unticked patterns a said word needs`, () => {
    // The checklist as it was in the report: every group ticked but the last, "More sounds and endings".
    const taught = PATTERNS.filter((p) => p.group !== "More sounds and endings").map((p) => p.id);
    const before = plan("animal's", taught);
    expect([before.steps, before.why, before.missing]).toEqual([["word"], "pattern", ["schwa", "apos"]]);
    // The app answers the question itself: the two lessons by the names they have in the checklist.
    const note = explainPlan("animal's", before);
    expect(note.missing).toEqual(["schwa", "apos"]);
    expect(note.text).toContain("“animal's” was said, not sounded out");
    expect(note.text).toContain("2 patterns that aren't ticked yet");
    for (const id of note.missing) expect(note.text).toContain(PATTERNS.find((p) => p.id === id)!.label);
    // Ticking what it names is all it takes (the button under the sentence does this).
    let known = taught;
    for (const pattern of note.missing) known = tickPatterns(known, { pattern }, true);
    const after = plan("animal's", known);
    expect(after.steps).toEqual(["sounds", "syllables", "word"]);
    expect(explainPlan("animal's", after)).toEqual({ text: "“animal's” is sounded out (a · n · i · m · a · l · s), then given in syllables, then said.", missing: [] });
    // One lesson short reads as one; the other reasons are named too, with nothing to tick.
    expect(explainPlan("night", plan("night", ["cons", "a-short"])).text).toContain("a pattern that isn't ticked yet. igh (night).");
    expect(explainPlan("zylar", plan("zylar", ALL, 2, true))).toEqual({ text: "“zylar” was said, not sounded out: it is a name in this book.", missing: [] });
    expect(explainPlan("said", plan("said")).text).toContain("red word");
    expect(explainPlan("eould've", plan("eould've")).text).toContain("isn't in the pronunciation dictionary");
    expect(explainPlan("read", plan("read")).text).toContain("two ways");
    expect(explainPlan("cat", plan("cat")).text).toBe("“cat” is sounded out (c · a · t), then its sounds are run together, then said.");
  });

  it("a misclick never becomes a hint step: catching the word next door keeps the first word's place", () => {
    const ladder = new HintLadder();
    const [night, cake] = [plan("night"), plan("cake")];
    const nextDoor = () => true;
    expect(ladder.tap("night", night, 0)).toMatchObject({ step: 1 });
    // Reaching for "night" again, the finger lands on "cake" on the line below...
    expect(ladder.tap("cake", cake, 4000, nextDoor)).toMatchObject({ step: 1, again: false });
    // ...and goes straight back: "night" carries on at its second hint, not from the start.
    expect(ladder.tap("night", night, 5000, nextDoor)).toMatchObject({ step: 2, kind: "blend", again: true, afterSlip: true });

    // Not a slip when the other word isn't next door, or wasn't just tapped: both start over.
    const far = new HintLadder();
    far.tap("night", night, 0);
    far.tap("cake", cake, 4000, () => false);
    expect(far.tap("night", night, 5000, () => false)).toMatchObject({ step: 1, afterSlip: false });
    const slow = new HintLadder();
    slow.tap("night", night, 0);
    slow.tap("cake", cake, 1000, nextDoor);
    expect(slow.tap("night", night, 6000, nextDoor)).toMatchObject({ step: 1, afterSlip: false });
  });

  it("the glow-first delay is off unless switched on, and only for short words that are said outright", () => {
    expect(DEFAULT_PROFILE.glowFirst).toBe(false);
    expect(glowsFirst("the", "word", { glowFirst: false })).toBe(false);
    expect(glowsFirst("the", "word", { glowFirst: true })).toBe(true);
    expect(glowsFirst("to", "word", { glowFirst: true })).toBe(true);
    expect(glowsFirst("because", "word", { glowFirst: true })).toBe(false);
    expect(glowsFirst("cat", "sounds", { glowFirst: true })).toBe(false);
  });

  it("chunk sounds play one after another with a gap; a blend runs them together", () => {
    const len = () => 300;
    const apart = schedule([{ clips: ["k"] }, { clips: ["a"] }, { clips: ["t"] }], len, 260);
    expect(apart.starts).toEqual([[0], [560], [1120]]);
    const blended = schedule([{ clips: ["k"] }, { clips: ["a"] }, { clips: ["t"] }], len, -40);
    expect(blended.starts).toEqual([[0], [260], [520]]);
    expect(blended.end).toBe(820);
  });

  it("ticking a category ticks every pattern in it, and unticking it clears them", () => {
    // The category box did nothing: its handler gave up at the first pattern outside the category.
    const soft = tickPatterns(["cons", "a-short"], { group: "Soft c and g" }, true);
    expect(soft).toEqual(["cons", "a-short", "c-soft", "g-soft"]);
    const vowels = tickPatterns(soft, { group: "Short vowels" }, true);
    expect(vowels).toEqual(["cons", "a-short", "e-short", "i-short", "o-short", "u-short", "c-soft", "g-soft"]);
    // Unticking the category clears all of it and nothing else.
    expect(tickPatterns(vowels, { group: "Short vowels" }, false)).toEqual(["cons", "c-soft", "g-soft"]);
    // One pattern on its own still ticks alone.
    expect(tickPatterns(["cons"], { pattern: "igh" }, true)).toEqual(["cons", "igh"]);
    expect(tickPatterns(["cons", "igh"], { pattern: "igh" }, false)).toEqual(["cons"]);
    // Select all / deselect all toggle the entire checklist cleanly.
    expect(tickPatterns([], { all: true }, true)).toEqual(ALL);
    expect(tickPatterns(ALL, { all: true }, false)).toEqual([]);
    // Every category has patterns to tick.
    for (const group of new Set(PATTERNS.map((p) => p.group))) expect(tickPatterns([], { group }, true).length, group).toBeGreaterThan(0);
  });

  it("grown-up settings survive a round trip, and junk in them is dropped", () => {
    expect(cleanProfile({ known: ["cons", "igh", "nope", 5, "cons"], maxSteps: 1, glowFirst: true, marks: false, updated: 7 })).toEqual({ known: ["cons", "igh"], maxSteps: 1, glowFirst: true, marks: false, terms: "og", updated: 7 });
    // All patterns and the Cs and Vs default on unless a grown-up switches them off.
    expect(cleanProfile("garbage")).toEqual({ known: ALL, maxSteps: 2, glowFirst: false, marks: true, terms: "og", updated: 0 });
    // An explicit Deselect all ([]) is preserved.
    expect(cleanProfile({ known: [], updated: 10 }).known).toEqual([]);
  });
});

// ---------- the log and the report ----------

let n = 0;
const ev = (type: ReadingEvent["type"], word: string, t: number, extra: Partial<ReadingEvent> = {}): ReadingEvent => ({
  id: `h${n++}`,
  type,
  t,
  session: "s1",
  book: "b1",
  loc: 0,
  word: word.toUpperCase(),
  norm: word,
  ...extra,
});
const DAY = 86400000;
const T0 = new Date(2026, 10, 2, 16).getTime(); // a Monday afternoon

/** The events one worked-on word leaves: its hints, and the word when `needed`. */
function episode(word: string, t: number, needed: boolean, pats: string, k = 0): ReadingEvent[] {
  const base = { pats, of: 3, k };
  const out = [ev("tap", word, t, { ...base, step: 1, hint: "sounds", voice: "sounds" }), ev("slowtap", word, t + 4000, { ...base, step: 2, hint: "blend", voice: "sounds" })];
  if (needed) out.push(ev("slowtap", word, t + 8000, { ...base, step: 3, hint: "word", voice: "computer" }));
  return out;
}

describe("sound-it-out hints: logging and the reading report", () => {
  it("each tap is logged with its ladder step and the patterns in the word", () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
    const session = new ReadingSession({ id: "b9", title: "T", kind: "pages" });
    const p = plan("night");
    session.tap(2, "NIGHT", false, false, () => {}, "sounds", 4, { step: 1, of: p.steps.length, hint: "sounds", pats: p.patterns.join(",") });
    session.tap(2, "NIGHT", true, false, () => {}, "sounds", 4, { step: 2, of: 3, hint: "blend", pats: p.patterns.join(",") });
    session.tap(2, "SAID", false, false, () => {}, "computer", 5, { step: 1, of: 1, hint: "word", why: "red" });
    const [first, second, said] = recentEvents().slice(-3);
    expect(first).toMatchObject({ type: "tap", norm: "night", k: 4, voice: "sounds", step: 1, of: 3, hint: "sounds", pats: "cons,igh" });
    // Further rungs are re-taps of the same request for help, never a second word tapped.
    expect(second).toMatchObject({ type: "slowtap", step: 2, hint: "blend" });
    expect(said).toMatchObject({ type: "tap", norm: "said", hint: "word", why: "red" });
    // A book without hints logs exactly what it always did.
    session.tap(2, "NIGHT", false, false, () => {}, "computer", 4);
    const plain = recentEvents().slice(-1)[0];
    expect(plain.step).toBeUndefined();
    expect(plain.hint).toBeUndefined();
  });

  it("a hinted word counts once as a word tapped, however many rungs it took", () => {
    const view = ev("view", "", T0, { words: 200, names: 0, word: undefined, norm: undefined });
    const stats = computeStats([view, ...episode("night", T0 + 1000, true, "cons,igh"), ...episode("cake", T0 + 60000, false, "cons,a_e", 1)]);
    expect(stats.totals.taps).toBe(2);
    expect(stats.totals.slowTaps).toBe(3);
  });

  it("the report splits hinted words into solved with hints and needed the word, per word and per pattern, week by week", () => {
    const week2 = T0 + 7 * DAY;
    const events = [
      ...episode("night", T0, true, "cons,igh"),
      ...episode("light", T0 + 100000, true, "cons,igh", 1),
      ...episode("cake", T0 + 200000, false, "cons,a_e", 2),
      ...episode("night", week2, false, "cons,igh"),
      ...episode("light", week2 + 100000, false, "cons,igh", 1),
      // Said on the first tap: never a hinted word.
      ev("tap", "said", week2 + 200000, { step: 1, of: 1, hint: "word", why: "red" }),
      ev("tap", "through", week2 + 300000, { step: 1, of: 1, hint: "word", why: "pattern", miss: "ough" }),
      // Demo-mode taps and taps from books without hints are left out.
      ...episode("ship", week2 + 400000, true, "cons,i-short,sh", 3).map((e) => ({ ...e, demo: true })),
      ev("tap", "ship", week2 + 500000),
    ];
    const stats = hintStats(hintEpisodes(events));
    expect([stats.solved, stats.needed]).toEqual([3, 2]);
    const night = stats.words.find((w) => w.norm === "night")!;
    expect(night.history).toEqual([false, true]); // needed the word first, solved it the week after
    expect(stats.words[0].needed).toBeGreaterThanOrEqual(stats.words[stats.words.length - 1].needed);
    const igh = stats.patterns.find((p) => p.id === "igh")!;
    expect([igh.solved, igh.needed]).toEqual([2, 2]);
    // The trend: nothing solved with igh in the first week, everything in the second.
    const byWeek = [...igh.weeks.entries()].sort((a, b) => a[0] - b[0]).map(([, o]) => solvedShare(o));
    expect(byWeek).toEqual([0, 1]);
    expect(solvedShare(stats.patterns.find((p) => p.id === "a_e")!)).toBe(1);
    const said = saidOutright(events);
    expect(Object.fromEntries(said.why)).toEqual({ red: 1, pattern: 1 });
    expect(Object.fromEntries(said.missing)).toEqual({ ough: 1 });
  });

  it("the report flags a ticked pattern that keeps needing the word across several words: a lesson to repeat", () => {
    const now = T0 + 20 * DAY;
    let t = T0;
    const eps = (word: string, pats: string, results: boolean[]) => results.flatMap((solved, i) => episode(word, (t += 60000), !solved, pats, i));
    const events = [
      // igh keeps needing the word, in four different words.
      ...eps("night", "cons,igh", [false, false, true]),
      ...eps("light", "cons,igh", [false, false]),
      ...eps("fight", "cons,igh", [false]),
      ...eps("bright", "cons,blend-i,igh", [false, true]),
      // Short a is fine: the consonants it shares with igh words must not be blamed either.
      ...eps("cat", "cons,a-short", [true, true, true]),
      ...eps("map", "cons,a-short", [true, true, false]),
      ...eps("hat", "cons,a-short", [true, true]),
      // sh fails just as often, but only ever in one word: that is a hard word, not a lesson.
      ...eps("ship", "cons,i-short,sh", [false, false, false, false, false, false]),
    ];
    const flagged = lessonsToRepeat(hintEpisodes(events), now);
    expect(flagged.map((f) => f.id)).toEqual(["igh"]);
    expect(flagged[0]).toMatchObject({ solved: 2, needed: 6, words: ["light", "night", "bright", "fight"] });
    expect(flagged[0].neededShare).toBe(0.75);
    expect(flagged[0].otherShare).toBeLessThan(0.6);
    // A month on with no more trouble, the flag is gone.
    expect(lessonsToRepeat(hintEpisodes(events), now + 40 * DAY)).toEqual([]);
    // Too little to go on: nothing is flagged from a handful of hints.
    expect(lessonsToRepeat(hintEpisodes(eps("night", "cons,igh", [false, false])), now)).toEqual([]);
  });

  it("in the report too, the word caught by mistake is the misclick, not the word being worked on", () => {
    const w = (text: string, x0: number, y0: number): WordBox => ({ text, x0, y0, x1: x0 + 60, y1: y0 + 20, confidence: 90 });
    //   NIGHT  FALLS      (words 0, 1)
    //   OVER   CAKE       (words 2, 3)
    const words = [w("NIGHT", 100, 100), w("FALLS", 170, 100), w("OVER", 30, 130), w("CAKE", 100, 130)];
    const pats = "cons,igh";
    const events = [
      // A quick second tap on "night" lands on "cake" below it, then finds "night": all inside two seconds.
      ev("tap", "night", 1000, { k: 0, step: 1, of: 3, hint: "sounds", pats }),
      ev("tap", "cake", 2500, { k: 3, step: 1, of: 3, hint: "sounds", pats: "cons,a_e" }),
      ev("slowtap", "night", 3500, { k: 0, step: 2, of: 3, hint: "blend", pats }),
    ];
    const found = findMisclicks(events, () => words);
    expect([...found.values()].map((m) => `${m.word}→${m.meant}`)).toEqual(["CAKE→NIGHT"]);
    // The slip is left out of the hinted words; "night" keeps its episode and its second hint.
    const eps = hintEpisodes(events, found);
    expect(eps.map((e) => [e.norm, e.hints, e.solved])).toEqual([["night", 2, true]]);
    // Without hints, a tap followed by the word below is still the misclick it always was.
    const plain = [ev("tap", "night", 1000, { k: 0 }), ev("tap", "cake", 2000, { k: 3 })];
    expect([...findMisclicks(plain, () => words).values()].map((m) => m.word)).toEqual(["NIGHT"]);
  });

  it("the report compares the misclick rate of red words with other words", () => {
    expect(isRedWord("said", dict)).toBe(true);
    expect(isRedWord("the", dict)).toBe(true);
    expect(isRedWord("cat", dict)).toBe(false);
    expect(isRedWord("zylar", dict)).toBe(false); // not a red word: not a dictionary word at all
    const taps = [
      ...["the", "the", "said", "you", "cat", "night", "rabbit", "cake"].map((word, i) => ev("tap", word, T0 + i * 10000)),
      // A slow re-tap and a text-book tap don't count.
      ev("slowtap", "the", T0 + 90000),
      ev("tap", "the", T0 + 95000, { book: "textbook" }),
    ];
    const missed = new Set([taps[0].id, taps[4].id]);
    const split = misclickSplit(taps, missed, (norm) => isRedWord(norm, dict), (e) => e.book === "b1");
    expect([split.red.misclicks, split.red.taps]).toEqual([1, 4]);
    expect([split.other.misclicks, split.other.taps]).toEqual([1, 4]);
    expect(split.red.rate).toBe(0.25);
    expect([split.short.misclicks, split.short.taps]).toEqual([2, 4]); // the, the, you, cat
    expect(split.redWords[0]).toEqual({ norm: "the", taps: 2, misclicks: 1 });
    expect(split.weeks).toHaveLength(1);
    // Four taps are too few to call the rate high, whatever it is.
    expect(redMisclicksHigh(split)).toBe(false);
  });
});
