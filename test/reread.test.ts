import { describe, expect, it } from "vitest";
import type { Bubble, WordBox } from "../src/lib/bubbles";
import { makeIsWord } from "../src/lib/dictionary";
import { mergeReread } from "../src/lib/reread";

const w = (text: string, x0: number, y0 = 0, extra: Partial<WordBox & { manual: boolean }> = {}): WordBox => ({ text, confidence: 90, x0, y0, x1: x0 + 40, y1: y0 + 20, ...extra });
const bubble = (...words: WordBox[]): Bubble => ({ x0: Math.min(...words.map((v) => v.x0)), y0: Math.min(...words.map((v) => v.y0)), x1: Math.max(...words.map((v) => v.x1)), y1: Math.max(...words.map((v) => v.y1)), words });
const text = (bs: Bubble[]) => bs.map((b) => b.words.map((v) => v.text).join(" "));

describe("mergeReread", () => {
  it("takes the new read: missing words appear and misreads are corrected", () => {
    const saved = [bubble(w("WHY", 0), w("WOULD", 50), w("WANT", 150))];
    const fresh = [bubble(w("WHY", 0), w("WOULD", 50), w("I", 100), w("WANT", 150), w("WAR,", 200, 30))];
    const m = mergeReread(saved, fresh);
    expect(text(m.bubbles)).toEqual(["WHY WOULD I WANT WAR,"]);
    expect(m.changed).toBe(2);
  });

  it("keeps words fixed by hand, and drops what the new read has in their place", () => {
    const saved = [bubble(w("YOU", 0), w("DARE", 50, 0, { manual: true }))];
    const fresh = [bubble(w("YOU", 0), w("PARE", 50))];
    expect(text(mergeReread(saved, fresh).bubbles)).toEqual(["YOU DARE"]);
  });

  it("keeps a saved word the new read missed", () => {
    const saved = [bubble(w("IT", 0), w("IS", 50), w("I", 100))];
    const fresh = [bubble(w("IT", 0), w("IS", 50))];
    const m = mergeReread(saved, fresh);
    expect(text(m.bubbles)).toEqual(["IT IS I"]);
    expect(m.changed).toBe(0);
  });

  it("keeps a longer real word the new read missed even if it was read unsurely, but not a short one", () => {
    const words = makeIsWord(new Set(["they", "definitely", "wouldn't", "want", "me", "pal"]));
    const saved = [bubble(w("They", 0), w("definitely", 50), w("wouldn't", 100, 0, { confidence: 47 }), w("want", 150), w("pal", 250, 0, { confidence: 40 }))];
    const fresh = [bubble(w("They", 0), w("definitely", 50), w("want", 150))];
    expect(text(mergeReread(saved, fresh, words).bubbles)).toEqual(["They definitely wouldn't want"]);
  });

  it("keeps a longer misread the new read missed, repaired where a new read would repair it", () => {
    const words = makeIsWord(new Set(["this", "is", "much", "too", "easy"]));
    const saved = [bubble(w("This", 0), w("is", 50), w("mueh", 100), w("too", 150), w("gg", 250), w("sorry...l", 300, 0, { confidence: 29 }))];
    const fresh = [bubble(w("This", 0), w("is", 50), w("too", 150))];
    // "sorry...l": the bare-bar capital I of read as a small l.
    expect(text(mergeReread(saved, fresh, words).bubbles)).toEqual(["This is much too sorry...I"]);
  });

  it("keeps the saved word when the new read lost letters of it", () => {
    const saved = [bubble(w("YOU", 0), w("STOLE", 50), w("MARK'S", 100))];
    const fresh = [bubble(w("YOU", 0), w("TOLE", 55), w("MARK", 100))];
    expect(text(mergeReread(saved, fresh).bubbles)).toEqual(["YOU STOLE MARK'S"]);
  });

  const isWord = makeIsWord(new Set(["in", "your", "dreams", "bright", "train", "rain", "so", "the", "didn't", "grove"]));

  it("replaces an old misread that is no word, even with more letters", () => {
    const saved = [bubble(w("INY", 0, 0, { x1: 50 }), w("YOUR", 40), w("BRIGHT", 0, 30), w("RAIN.", 17, 60))];
    const fresh = [bubble(w("IN", 0), w("YOUR", 40), w("BRIGHT", 0, 30), w("TRAIN.", 0, 60))];
    expect(text(mergeReread(saved, fresh, isWord).bubbles)).toEqual(["IN YOUR BRIGHT TRAIN."]);
  });

  it("keeps a saved real word over an unsure new read that is no word", () => {
    const saved = [bubble(w("SO", 0), w("THE", 50), w("DIDN'T", 100))];
    const fresh = [bubble(w("SO", 0), w("THE", 50), w("VIDNT", 100, 0, { confidence: 40 }))];
    expect(text(mergeReread(saved, fresh, isWord).bubbles)).toEqual(["SO THE DIDN'T"]);
  });

  it("takes a confident new read that is no word, such as a name", () => {
    const saved = [bubble(w("GROVE", 0))];
    const fresh = [bubble(w("BAXTER", 0, 0, { confidence: 92 }))];
    expect(text(mergeReread(saved, fresh, isWord).bubbles)).toEqual(["BAXTER"]);
  });

  it("keeps a whole saved bubble the new read did not find, in reading order", () => {
    const saved = [bubble(w("FIRST", 0, 0)), bubble(w("SECOND", 0, 100)), bubble(w("THIRD", 0, 200))];
    const fresh = [bubble(w("FIRST", 0, 0)), bubble(w("THIRD", 0, 200))];
    expect(text(mergeReread(saved, fresh).bubbles)).toEqual(["FIRST", "SECOND", "THIRD"]);
  });

  it("lets fresh Roman numeral III replace saved Ill", () => {
    const words = makeIsWord(new Set(["pont", "alexandre", "ill"]));
    const saved = [bubble(w("Pont", 0), w("Alexandre", 50), w("Ill", 150))];
    const fresh = [bubble(w("Pont", 0), w("Alexandre", 50), w("III", 150, 0, { confidence: 65 }))];
    expect(text(mergeReread(saved, fresh, words).bubbles)).toEqual(["Pont Alexandre III"]);
  });

  it("does not let a saved word spanning two fresh words beat one of them (mew vs me when)", () => {
    const words = makeIsWord(new Set(["around", "me", "mew", "when"]));
    const saved = [bubble(w("around", 0, 0, { x1: 80 }), w("mew", 90, 0, { x1: 190 }), w("when", 160, 0, { x1: 260 }))];
    const fresh = [bubble(w("around", 0, 0, { x1: 80 }), w("me", 90, 0, { x1: 150 }), w("when", 160, 0, { x1: 260 }))];
    expect(text(mergeReread(saved, fresh, words).bubbles)).toEqual(["around me when"]);
  });

  it("keeps a saved real word over a sure fresh misread with a symbol in it (QUEST/ON)", () => {
    const words = makeIsWord(new Set(["only", "one", "question", "quest", "on", "per", "again"]));
    const saved = [bubble(w("ONLY", 0), w("ONE", 50), w("QUESTION", 100, 0, { x1: 180 }), w("PER", 190))];
    const fresh = [bubble(w("ONLY", 0), w("ONE", 50), w("QUEST/ON", 100, 0, { x1: 180, confidence: 92 }), w("PER", 190))];
    expect(text(mergeReread(saved, fresh, words).bubbles)).toEqual(["ONLY ONE QUESTION PER"]);
    // A sure fresh name the word list lacks still replaces a saved real word misread for it.
    const named = [bubble(w("ALARIOS", 0, 0, { x1: 80, confidence: 90 }))];
    expect(text(mergeReread([bubble(w("AGAIN", 0, 0, { x1: 80 }))], named, words).bubbles)).toEqual(["ALARIOS"]);
  });

  it("takes a fresh I over a saved IT in an I-wide box, and doesn't put a saved word in twice", () => {
    const words = makeIsWord(new Set("year i it think before that was into".split(" ")));
    const at = (t: string, x0: number, y0: number, x1: number, y1: number, confidence = 90) => w(t, x0, y0, { x1, y1, confidence });
    const saved = [bubble(at("YEAR.", 41, 1348, 79, 1360), at("IT", 87, 1348, 93, 1360), at("THINK.", 99, 1348, 141, 1360), at("BEFORE", 44, 1364, 96, 1376), at("THAT,", 102, 1365, 138, 1377), at("I", 45, 1381, 52, 1392), at("WAS", 58, 1381, 88, 1392), at("WO...", 83, 1373, 157, 1404), at("INTO...", 95, 1381, 136, 1392))];
    const fresh = [bubble(at("YEAR.", 41, 1348, 79, 1360), at("I", 87, 1348, 93, 1360), at("THINK.", 99, 1348, 141, 1360), at("BEFORE", 44, 1364, 96, 1376), at("THAT,", 102, 1365, 138, 1377), at("I", 45, 1381, 52, 1392), at("WAS", 58, 1381, 88, 1392), at("WO...", 83, 1373, 157, 1404, 40), at("INTO...", 95, 1381, 136, 1392))];
    expect(text(mergeReread(saved, fresh, words).bubbles)).toEqual(["YEAR. I THINK. BEFORE THAT, I WAS WO... INTO..."]);
    // A saved "IT" in a box two letters wide stays, with its dots too ("SEE IT....").
    expect(text(mergeReread([bubble(w("IT", 0, 0, { x1: 24 }))], [bubble(w("I", 0, 0, { x1: 8 }))], words).bubbles)).toEqual(["IT"]);
    expect(text(mergeReread([bubble(w("IT....", 286, 1374, { x1: 314, y1: 1386 }))], [bubble(w("I....", 286, 1374, { x1: 314, y1: 1386 }))], words).bubbles)).toEqual(["IT...."]);
  });

  it("lets a saved word beat a fresh piece of it that is no word, even when a neighbour's box reaches in (SAY)", () => {
    const words = makeIsWord(new Set(["don't", "say", "that"]));
    const box = (t: string, x0: number, x1: number) => w(t, x0, 960, { x1, y1: 972 });
    const saved = [bubble(box("DON'T", 70, 109), box("SAY", 114, 140), box("THAT!", 145, 183))];
    const fresh = [bubble(box("N'T", 88, 121)), bubble(box("Y", 132, 140), box("THAT!", 145, 183))];
    expect(text(mergeReread(saved, fresh, words).bubbles)).toEqual(["DON'T", "SAY THAT!"]);
  });

  describe("never worse than the saved page (a dry run over a whole book)", () => {
    const words = makeIsWord(new Set("try fry on fried tried hearing fro song belong supposed sup posed to arose a rose turn harmless arm less look is he what every to no".split(" ")));
    const common = new Set(["try", "fry", "on", "tried", "hearing", "belong", "supposed", "to", "a", "turn", "look", "is", "he", "what", "every", "no"]);
    const at = (t: string, x0: number, x1: number, confidence = 90, y0 = 0) => w(t, x0, y0, { x1, y1: y0 + 24, confidence });
    const merge = (sv: WordBox[], fr: WordBox[]) => text(mergeReread([bubble(...sv)], [bubble(...fr)], words, common).bubbles);

    it("keeps a saved real word over a new real word that is no surer (try/fry, hearing/fro)", () => {
      expect(merge([at("try", 0, 40, 92), at("on", 50, 80)], [at("fry", 0, 40, 92), at("on", 50, 80)])).toEqual(["try on"]);
      expect(merge([at("hearing", 0, 80, 95)], [at("fro", 0, 80, 63)])).toEqual(["hearing"]);
    });
    it("takes the new word when it is an everyday word and the saved one isn't, or the saved one was unsure", () => {
      expect(merge([at("fried", 0, 50, 84)], [at("tried", 0, 50, 83)])).toEqual(["tried"]);
      expect(merge([at("Song", 0, 50, 37)], [at("belong.", 0, 70, 95)])).toEqual(["belong."]);
    });
    it("keeps a saved word the new read split into close pieces, but not into two words a space apart", () => {
      expect(merge([at("is", 0, 20), at("supposed", 30, 166, 96)], [at("is", 0, 20), at("sup", 30, 81, 96), at("posed", 86, 161, 94)])).toEqual(["is supposed"]);
      expect(merge([at("look", 0, 70), at("harmless.", 80, 255, 91)], [at("look", 0, 70), at("arm", 102, 171, 96), at("less.", 183, 255, 94)])).toEqual(["look harmless."]);
      expect(merge([at("turn", 0, 63), at("arose", 67, 172, 95)], [at("turn", 0, 63), at("a", 76, 94, 95), at("rose", 104, 172, 95)])).toEqual(["turn a rose"]);
    });
    it("puts back saved words a new non-word runs together", () => {
      expect(merge([at("What", 0, 50), at("is", 60, 80), at("he?", 90, 120)], [at("What", 0, 50), at("_ishe?", 60, 120, 85)])).toEqual(["What is he?"]);
    });
    it("keeps a saved word the new read missed when only its neighbour's box reaches over it (\"told I you\")", () => {
      const isW = makeIsWord(new Set(["told", "i", "you"]));
      const sv = [at("told", 0, 60, 92), at("I", 70, 78, 95), at("you,", 88, 140)];
      const fr = [at("I", 40, 78, 90), at("you,", 88, 140)];
      expect(text(mergeReread([bubble(...sv)], [bubble(...fr)], isW).bubbles)).toEqual(["told I you,"]);
    });
    it("doesn't let a saved scrap inside a new word's box stand in for it (\"told\" over a stray \"I\")", () => {
      const isW = makeIsWord(new Set(["told", "i", "you"]));
      const sv = [at("told", 334, 394, 91), w("I", 340, 6, { x1: 344, y1: 25, confidence: 95 }), at("you,", 403, 456, 95)];
      const fr = [at("told", 334, 394, 91), at("you,", 403, 456, 95)];
      expect(text(mergeReread([bubble(...sv)], [bubble(...fr)], isW).bubbles)).toEqual(["told you,"]);
    });
    it("keeps a saved name read surely over a new non-word read less surely (\"Ella!\" re-read \"L..d\")", () => {
      expect(merge([at("Ella!", 373, 427, 96), at("I", 439, 443, 92)], [at("L..d", 373, 427, 61), at("I", 439, 443, 92)])).toEqual(["Ella! I"]);
      // A sure new spelling of a name still replaces an unsure saved one.
      expect(merge([at("Myhk", 0, 60, 50)], [at("Maya!", 0, 70, 95)])).toEqual(["Maya!"]);
    });
    it("takes a sure new word over an unsure saved one crammed into the same box (\"MR. BO\" for \"MR. B\")", () => {
      const isW = makeIsWord(new Set(["mr", "b", "bo", "is"]));
      const box = (t: string, x0: number, x1: number, c: number) => w(t, x0, 766, { x1, y1: 777, confidence: c });
      const sv = [box("MR.", 130, 160, 92), box("BO", 165, 178, 57), box("IS", 184, 194, 96)];
      const fr = [box("MR.", 130, 160, 92), box("B", 165, 178, 90), box("IS", 184, 194, 96)];
      expect(text(mergeReread([bubble(...sv)], [bubble(...fr)], isW).bubbles)).toEqual(["MR. B IS"]);
      // A saved word wide enough for its letters stays over a new piece of it.
      const sv2 = [box("MR.", 130, 160, 92), box("BO", 165, 186, 57), box("IS", 192, 202, 96)];
      const fr2 = [box("MR.", 130, 160, 92), w("B", 165, 766, { x1: 186, y1: 777, confidence: 90 }), box("IS", 192, 202, 96)];
      expect(text(mergeReread([bubble(...sv2)], [bubble(...fr2)], isW).bubbles)).toEqual(["MR. BO IS"]);
    });
    it("takes a longer real word read unsurely over a sure saved piece of it (\"BLE\" of \"RESPONSIBLE\")", () => {
      const isW = makeIsWord(new Set(["one", "responsible", "for"]));
      const sv = [at("ONE", 661, 689, 95), at("BLE", 765, 791, 92)];
      const fr = [at("ONE", 661, 689, 96), at("RESPONSIBLE", 694, 791, 56)];
      expect(text(mergeReread([bubble(...sv)], [bubble(...fr)], isW).bubbles)).toEqual(["ONE RESPONSIBLE"]);
    });
    it("puts back saved words a new word's box reaches over, in order (\"but I can try.\")", () => {
      const isW = makeIsWord(new Set(["but", "i", "can", "try"]));
      const sv = [at("but", 641, 691, 96), at("I", 704, 710, 94), at("can", 723, 783, 94), at("try.", 794, 846, 87)];
      const fr = [at("but", 641, 691, 90), at("try.", 704, 846, 90)];
      expect(text(mergeReread([bubble(...sv)], [bubble(...fr)], isW).bubbles)).toEqual(["but I can try."]);
    });
    it("prefers the surer of two saved copies, keeps saved words a new run-together word mostly spells, drops saved pieces of a new word", () => {
      const isW = makeIsWord(new Set(["soy", "man", "hitched", "ride", "on", "a", "line", "i"]));
      // Saved twice, "Man." at 39 and "Marty." at 96; the new read says "Man." again.
      const svDup = [at("Soy,", 0, 100, 43), at("Man.", 0, 140, 39, 40), at("Marty.", 0, 100, 96, 40)];
      expect(text(mergeReread([bubble(...svDup)], [bubble(at("Soy,", 0, 100, 43), at("Man.", 0, 140, 39, 40))], isW).bubbles)).toEqual(["Soy, Marty."]);
      // "arideon" over a saved "ride" "on".
      expect(text(mergeReread([bubble(at("hitched", 0, 70), at("ride", 90, 130), at("on", 140, 160))], [bubble(at("hitched", 0, 70), at("arideon", 75, 160, 70))], isW).bubbles)).toEqual(["hitched ride on"]);
      // A new "Madeline!" over saved "Mad" "el" "line" "I".
      const svSplit = [at("Mad", 0, 20, 60), at("el", 25, 40, 60), at("line", 45, 80, 80), at("I", 85, 90, 80)];
      expect(text(mergeReread([bubble(...svSplit)], [bubble(at("Madeline!", 0, 95, 90))], isW).bubbles)).toEqual(["Madeline!"]);
    });
    it("adds no new junk: a lone unsure mark, or a scrap over a word read again beside it", () => {
      expect(merge([at("to", 0, 30)], [at("7", 200, 210, 42), at("to", 0, 30)])).toEqual(["to"]);
      expect(merge([at("EVERY", 100, 180, 94), at("NO", 200, 250)], [at("EVERY", 100, 180, 94), at("RY", 160, 190, 77), at("NO", 200, 250)])).toEqual(["EVERY NO"]);
    });
    it("trims overlapping word boxes kept from an older read", () => {
      const sv = [
        { text: "SENT", confidence: 92, x0: 55.1, y0: 405.7, x1: 75.4, y1: 420.9 },
        { text: "ROBIN", confidence: 83, x0: 75.8, y0: 409.5, x1: 122.6, y1: 419.8 },
        { text: "TO", confidence: 87, x0: 110.9, y0: 405.7, x1: 122.4, y1: 420.9 },
        { text: "HER", confidence: 95, x0: 68.9, y0: 417.2, x1: 82.4, y1: 427.2 },
      ];
      const fr = [
        { text: "SENT", confidence: 92, x0: 55.1, y0: 405.7, x1: 75.4, y1: 417.4 },
        { text: "TO", confidence: 87, x0: 110.9, y0: 405.7, x1: 122.4, y1: 417.4 },
        { text: "HER", confidence: 95, x0: 68.9, y0: 417.9, x1: 82.4, y1: 424.7 },
      ];
      const merged = mergeReread([bubble(...sv)], [bubble(...fr)], () => true).bubbles[0].words;
      const robin = merged.find((x) => x.text === "ROBIN")!;
      const to = merged.find((x) => x.text === "TO")!;
      const her = merged.find((x) => x.text === "HER")!;
      expect(robin.x1).toBeLessThan(to.x0);
      expect(robin.y1).toBeLessThan(her.y0);
    });
    it("preserves reading order of a completely hand-transcribed sideways page", () => {
      const saved = [
        bubble({ text: "SECOND", confidence: 100, x0: 20, y0: 200, x1: 80, y1: 220 }),
        bubble({ text: "FIRST", confidence: 100, x0: 20, y0: 20, x1: 80, y1: 40 }),
      ];
      expect(text(mergeReread(saved, []).bubbles)).toEqual(["SECOND", "FIRST"]);
    });
  });
});
