// @vitest-environment jsdom
/**
 * Fixed bug reports whose cause was not the page read itself (see pages.test.ts for those).
 * One `it` per issue, named "#N ...". How to add one: test/regressions/README.md.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { unionBox, type Bubble, type LineBox, type WordBox } from "../../src/lib/bubbles";
import { makeIsWord, restoreApostrophe } from "../../src/lib/dictionary";
import { renameBook, rereadBook, type Book, type BookSummary } from "../../src/lib/library";
import { rereadWhen } from "../../src/lib/when";
import { mergeReread } from "../../src/lib/reread";
import { grownupGate, grownupLabel, grownupPress, HOLD_MS, lockGrownups } from "../../src/grownuppin";
import { makePin } from "../../src/lib/grownuppin";
import { emptyOverrides, wordClip, type NarratorIndex } from "../../src/lib/narrator";
import { speakable, tappedPart } from "../../src/lib/speech";
import { mergeReads } from "../../src/lib/ocr";
import { initNarratorDialog, openNarratorDialog } from "../../src/narratoradd";
import { readFileSync } from "node:fs";


const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

describe("fixed bug reports (app logic)", () => {
  it("Rename not working: renaming a book changes only its title on the book server", async () => {
    // Renaming used to open and save the whole book, which also resent unconfirmed word
    // fixes; that resend could land after the rename and put the old title back.
    const onServer = { id: "b1", title: "Old name", kind: "pages", version: 7, pageRev: 2, pages: [{ bubbles: [{ text: "fixed" }] }] };
    const calls: { url: string; method: string; body?: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body as string) : undefined });
      return ok(init?.method === "PUT" ? { ok: true } : onServer);
    });
    await renameBook({ id: "b1", where: "server" }, "New name");
    const puts = calls.filter((c) => c.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0].url).toBe("/api/books/b1");
    expect(puts[0].body).toMatchObject({ title: "New name", version: 8, pageRev: 2, pages: [{ bubbles: [{ text: "fixed" }] }] });
    expect(calls.some((c) => c.url.includes("/pages/"))).toBe(false);
  });

  it(`"He'll" and "--so" aren't highlighted: a contraction read without its apostrophe is kept`, () => {
    // Comic lettering's apostrophe is a faint tick: "HE'LL" read as a very unsure "HELL" and
    // the word was dropped. Today's Tesseract reads that page's HE'LL well enough on its own
    // so this checks the repair directly.
    expect(restoreApostrophe('"HELL')).toBe(`"HE'LL`);
    expect(restoreApostrophe("YOURE,")).toBe("YOU'RE,");
    expect(restoreApostrophe("FLOOR")).toBeNull();
  });

  it("Brain was rain: re-reading a page replaces an old misread that is not a word", () => {
    const w = (text: string, x0: number, y0 = 0, x1 = x0 + 40): WordBox => ({ text, confidence: 90, x0, y0, x1, y1: y0 + 20 });
    const bubble = (...words: WordBox[]): Bubble => ({ ...unionBox(words), words });
    const isWord = makeIsWord(new Set(["in", "your", "dreams", "clever", "brain", "rain"]));
    // A page as saved by an older reader, and as read today.
    const saved = [bubble(w("INY", 0, 0, 50), w("YOUR", 40), w("CLEVER", 0, 30), w("RAIN.", 17, 60))];
    const fresh = [bubble(w("IN", 0), w("YOUR", 40), w("CLEVER", 0, 30), w("BRAIN.", 0, 60))];
    const merged = mergeReread(saved, fresh, isWord).bubbles.flatMap((b) => b.words.map((x) => x.text));
    expect(merged).toEqual(["IN", "YOUR", "CLEVER", "BRAIN."]);
  });

  it("Accountable was spelled as AC capable: re-reading drops junk an old read took from a cut-off bubble", () => {
    const w = (text: string, confidence: number, x0: number, y0: number, x1: number, y1: number): WordBox => ({ text, confidence, x0, y0, x1, y1 });
    const bubble = (...words: WordBox[]): Bubble => ({ ...unionBox(words), words });
    const isWord = makeIsWord(new Set(["you", "will", "not", "be", "held", "accountable", "a"]));
    // A page (958 px wide) as saved before the fix: "Box… me…" of a bubble cut off by
    // the page edge read as "FC:", "Mi" and a page-tall "A". Today's read has nothing there.
    const saved = [
      bubble(w("you", 96, 516, 620, 581, 653), w("will", 95, 593, 614, 649, 645), w("not", 95, 663, 615, 719, 647), w("be", 95, 732, 614, 773, 645), w("held", 90, 786, 614, 858, 647),
        w("FC:", 75, 902, 605, 958, 659), w("ac", 88, 575, 662, 614, 686), w("countable.", 94, 616, 655, 799, 688), w("Mi", 46, 916, 653, 958, 679), w("A", 61, 848, 651, 892, 738)),
    ];
    const fresh = [bubble(w("you", 96, 516, 620, 581, 653), w("will", 96, 593, 614, 649, 645), w("not", 94, 663, 615, 719, 647), w("be", 96, 732, 614, 773, 645), w("held", 96, 786, 614, 858, 647), w("accountable.", 85, 576, 656, 799, 688))];
    const merged = mergeReread(saved, fresh, isWord).bubbles.flatMap((b) => b.words.map((x) => x.text));
    expect(merged).toEqual(["you", "will", "not", "be", "held", "accountable."]);
  });

  it("Please fix: re-reading keeps the new read's word order when no saved word goes back in", () => {
    const w = (text: string, x0: number, y0: number, x1: number, y1: number): WordBox => ({ text, confidence: 95, x0, y0, x1, y1 });
    const bubble = (...words: WordBox[]): Bubble => ({ ...unionBox(words), words });
    // "one" was read with a box reaching above its line.
    const saved = [bubble(w("A!", 185, 25, 222, 74), w("was", 291, 31, 356, 54), w("the", 367, 25, 419, 56), w("one", 431, 31, 492, 56))];
    const fresh = [bubble(w("Yes.", 102, 25, 171, 56), w("Owen", 185, 25, 280, 56), w("was", 291, 30, 356, 54), w("the", 367, 25, 419, 56), w("one", 431, 4, 492, 56))];
    const merged = mergeReread(saved, fresh).bubbles.flatMap((b) => b.words.map((x) => x.text));
    expect(merged).toEqual(["Yes.", "Owen", "was", "the", "one"]);
  });

  it(`"BRRGRIN": re-reading takes the mended Stylized word over the saved misread, however unsure`, () => {
    // A page as saved: Stylized's A read as R. Today's read mends them ("BARGAIN", "ASHES"), but
    // less surely than the saved misreads were read, and the saved ones stayed.
    const w = (text: string, confidence: number, x0: number, x1: number, y0: number): WordBox => ({ text, confidence, x0, x1, y0, y1: y0 + 11 });
    const bubble = (...words: WordBox[]): Bubble => ({ ...unionBox(words), words });
    const isWord = makeIsWord(new Set("as soon the bargain is done to ashes rashes then we".split(" ")));
    const saved = [bubble(w("THE", 93, 746, 772, 1206), w("BRRGRIN", 85, 780, 842, 1206), w("TO", 94, 834, 852, 1249), w("RASHES,", 82, 652, 704, 1264), w("THEN", 95, 713, 748, 1264))];
    const fresh = [bubble(w("THE", 93, 746, 772, 1206), w("BARGAIN", 64, 780, 842, 1206), w("TO", 91, 834, 852, 1249), w("ASHES,", 60, 653, 704, 1264), w("THEN", 95, 713, 748, 1264))];
    const merged = mergeReread(saved, fresh, isWord).bubbles.flatMap((b) => b.words.map((x) => x.text));
    expect(merged).toEqual(["THE", "BARGAIN", "TO", "ASHES,", "THEN"]);
  });

  it(`"CHILDREN": re-reading takes "JAIL!" over a saved "JAILS" whose S was the "!"`, () => {
    // A page as saved: "IT WAS YOU WHO INFILTRATED MY JAILS". Today's read has "JAIL!", and the
    // saved word, with a letter more, stayed.
    const w = (text: string, confidence: number, x0: number, x1: number): WordBox => ({ text, confidence, x0, x1, y0: 500, y1: 512 });
    const bubble = (...words: WordBox[]): Bubble => ({ ...unionBox(words), words });
    const isWord = makeIsWord(new Set("my jail jails".split(" ")));
    const saved = [bubble(w("MY", 95, 100, 120), w("JAILS", 80, 126, 170))];
    const fresh = [bubble(w("MY", 95, 100, 120), w("JAIL!", 60, 126, 168))];
    expect(mergeReread(saved, fresh, isWord).bubbles.flatMap((b) => b.words.map((x) => x.text))).toEqual(["MY", "JAIL!"]);
    // A real plural the new read has whole stays as read.
    expect(mergeReread([bubble(w("MY", 95, 100, 120), w("JAILS", 80, 126, 170))], [bubble(w("MY", 95, 100, 120), w("JAILS", 90, 126, 170))], isWord).bubbles.flatMap((b) => b.words.map((x) => x.text))).toEqual(["MY", "JAILS"]);
  });

  it(`"yarm": re-reading drops a saved small-letter non-word from a page lettered in capitals`, () => {
    // A page as saved: the whispered "~yawn~" between IS and ALREADY read "=yarm—" (45).
    // Today's read has nothing there, and a four-letter "word" the new read has nothing for was kept.
    const w = (text: string, confidence: number, x0: number, x1: number, y0 = 846): WordBox => ({ text, confidence, x0, x1, y0, y1: y0 + 12 });
    const bubble = (...words: WordBox[]): Bubble => ({ ...unionBox(words), words });
    const isWord = makeIsWord(new Set("this annie bell girl is already dead".split(" ")));
    const saved = [bubble(w("THIS", 90, 150, 180, 830), w("ANNIE", 96, 186, 225, 830), w("BELL", 96, 231, 262, 830), w("GIRL", 93, 86, 112), w("IS", 88, 116, 128), w("=yarm—", 45, 135, 192), w("ALREADY", 95, 197, 257)), bubble(w("DEAD.", 94, 154, 190, 862))];
    const fresh = [bubble(w("THIS", 90, 150, 180, 830), w("ANNIE", 96, 186, 225, 830), w("BELL", 96, 231, 262, 830), w("GIRL", 93, 86, 112), w("IS", 88, 116, 128), w("ALREADY", 95, 197, 257), w("DEAD.", 94, 154, 190, 862))];
    const merged = mergeReread(saved, fresh, isWord).bubbles.flatMap((b) => b.words.map((x) => x.text));
    expect(merged).toEqual(["THIS", "ANNIE", "BELL", "GIRL", "IS", "ALREADY", "DEAD."]);
    // On a page lettered in small letters, a saved non-word the new read missed still stays ("mueh" → "much").
    const lower = makeIsWord(new Set(["much", "too", "and", "the", "rest", "of", "it", "was", "fine"]));
    const prose = (t: string, x0: number) => w(t, 70, x0, x0 + 40, 0);
    const keptSaved = [bubble(prose("too", 0), prose("mueh", 50), prose("and", 100), prose("the", 150), prose("rest", 200), prose("of", 250), prose("it", 300), prose("was", 350), prose("fine", 400))];
    const keptFresh = [bubble(prose("too", 0), prose("and", 100), prose("the", 150), prose("rest", 200), prose("of", 250), prose("it", 300), prose("was", 350), prose("fine", 400))];
    expect(mergeReread(keptSaved, keptFresh, lower).bubbles.flatMap((b) => b.words.map((x) => x.text))).toContain("much");
  });

  it(`Re-reading takes "Sooooo...Where" over a saved "500000...Where" (no report)`, () => {
    // The word list skips digits, so the old misread passed as a real word and was kept.
    const w = (text: string, confidence: number, x0: number): WordBox => ({ text, confidence, x0, y0: 57, x1: x0 + 190, y1: 85 });
    const bubble = (...words: WordBox[]): Bubble => ({ ...unionBox(words), words });
    const isWord = makeIsWord(new Set(["where", "did"]));
    const saved = [bubble(w("500000...Where", 28, 427))];
    const fresh = [bubble(w("Sooooo...Where", 28, 427))];
    const merged = mergeReread(saved, fresh, isWord).bubbles.flatMap((b) => b.words.map((x) => x.text));
    expect(merged).toEqual(["Sooooo...Where"]);
  });

  it(`"evidence...so" and "blaze—or": a tap on one of two words joined by an ellipsis or a dash says that word`, () => {
    // The page keeps such a pair as one word box (the read and the narrator match it that
    // way), and a tap said both, with "dot dot dot" or "dash" between on some voices.
    expect(tappedPart("evidence...so", 0.2)).toBe("evidence");
    expect(tappedPart("evidence...so", 0.95)).toBe("so");
    expect(tappedPart("a...unique", 0.8)).toBe("unique");
    expect(tappedPart("nearby—the", 0.2)).toBe("nearby");
    expect(tappedPart("overwhelming—especially", 0.8)).toBe("especially");
    expect(tappedPart("dangerous—especially", 0.2)).toBe("dangerous");
    expect(tappedPart("mender—and", 0.2)).toBe("mender");
    expect(tappedPart("blaze—or", 0.3)).toBe("blaze");
    expect(tappedPart("blaze—or", 0.9)).toBe("or");
    expect(tappedPart("pin—and", 0.45)).toBe("pin"); // on the dash: the nearer word
    expect(tappedPart("pin—and", 0.75)).toBe("and");
    expect(tappedPart("Hmm...Milo's", 1)).toBe("Milo's");
    expect(tappedPart("so--find", 0)).toBe("so");
    // One word stays as it is: a hyphenated word, or an ellipsis at one end only.
    expect(tappedPart("fire-resistant!", 0.9)).toBe("fire-resistant!");
    expect(tappedPart("...All", 0.1)).toBe("...All");
    expect(tappedPart("ridiculous...", 0.9)).toBe("ridiculous...");
  });

  it(`"AHHHHHHH" "YEEEEEAAAAAAHHH" "Yyyyyyyeeeees": stretched comic words speak naturally and match narrator clips`, () => {
    // Voices spell out or mangle runs of 3+ identical letters, and the narrator only has the base word.
    expect(speakable("AHHHHHHH!")).toBe("Ah!");
    expect(speakable("YEEEEEAAAAAAHHH!")).toBe("Yeah!");
    expect(speakable("Yyyyyyyeeeees!")).toBe("Yes!");
    expect(speakable("Sooooo")).toBe("So");
    expect(speakable("Hmmmmm...")).toBe("Hmm...");
    const index: NarratorIndex = {
      version: 1,
      files: ["a.m4a"],
      words: {
        ah: [[0, 100, 200]],
        yeah: [[0, 400, 250]],
        yes: [[0, 700, 220]],
      },
    };
    const ov = emptyOverrides();
    expect(wordClip(index, "ahhhhhhh", ov)).toEqual([0, 100, 200]);
    expect(wordClip(index, "yeeeeeaaaaaahhh", ov)).toEqual([0, 400, 250]);
    expect(wordClip(index, "yyyyyyyeeeees", ov)).toEqual([0, 700, 220]);
    expect(wordClip(index, "iii", ov)).toBeNull();
  });

  it(`"Pont Alexandre III": Roman numeral III is spoken as "three", not "Iii"`, () => {
    expect(speakable("III")).toBe("three");
    expect(speakable("Pont Alexandre III is a famous bridge")).toBe("Pont Alexandre three is a famous bridge");
  });

  it(`"A-ARE": a stuttered word is said as the word, by the computer voice and by the narrator`, () => {
    // "A-ARE WE VERY H-HIGH?": the computer voice said the letter A and then "are".
    expect(speakable("A-ARE")).toBe("Are");
    expect(speakable("H-HIGH?")).toBe("High?");
    expect(speakable("W-W-WHAT")).toBe("What");
    expect(speakable("A-ARE WE VERY H-HIGH?")).toBe("Are we very high?"); // press and hold reads the sentence
    expect(speakable("Th-the")).toBe("the");
    // Not stutters: other hyphenated words, a doubled word, a real prefix, a letter and its word.
    expect(speakable("HALF-BACK!")).toBe("Half-back!");
    expect(speakable("fire-resistant")).toBe("fire-resistant");
    expect(speakable("NO-NO")).toBe("No-no");
    expect(speakable("RE-READ")).toBe("Re-read");
    expect(speakable("D-DAY")).toBe("D-day");
    expect(speakable("T-SHIRT")).toBe("T-shirt");
    // With a narrator, the tap plays the narrator's clip of the word.
    const index: NarratorIndex = { version: 1, files: ["a.m4a"], words: { are: [[0, 100, 200]], high: [[0, 400, 250]], read: [[0, 700, 220]] } };
    expect(wordClip(index, "a-are", emptyOverrides())).toEqual([0, 100, 200]);
    expect(wordClip(index, "h-high", emptyOverrides())).toEqual([0, 400, 250]);
    expect(wordClip(index, "re-read", emptyOverrides())).toBeNull();
  });

  it(`"AND" said for "SO": words another read has apart are not lost inside one read's wide box`, () => {
    // The reads of a teal bubble as Tesseract gave them (text, confidence, x0, x1).
    const isWord = makeIsWord(new Set("is in san francisco and so the".split(" ")));
    const w = (text: string, confidence: number, x0: number, x1: number, y0 = 705): WordBox => ({ text, confidence, x0, x1, y0, y1: y0 + 14 });
    const line = (...words: WordBox[]): LineBox => ({ words, ...unionBox(words) });
    const texts = (lines: LineBox[]) => lines.map((l) => l.words.map((x) => x.text).join(" "));
    // The surest read: "THEPROFESSORIS" in one box, and "AND" boxed over "AND SO IS".
    const first = () => [line(w("THEPROFESSORIS", 73, 399, 507), w("IN", 96, 509, 522)), line(w("SAN", 96, 366, 392, 723), w("FRANCISCO,", 76, 394, 461, 723), w("AND", 76, 464, 522, 723), w("THE", 91, 525, 547, 723))];
    const apart = [line(w("THEPROFESSOR", 92, 399, 494), w("IS", 93, 495, 507), w("IN", 95, 509, 522)), line(w("SAN", 96, 366, 392, 723), w("FRANCISCO,", 94, 394, 461, 723), w("AND", 85, 464, 490, 723), w("SO", 67, 492, 508, 723), w("IS", 67, 510, 522, 723), w("THE", 96, 525, 547, 723))];
    expect(texts(mergeReads(first(), apart, isWord))).toEqual(["THEPROFESSOR IS IN", "SAN FRANCISCO, AND SO IS THE"]);
    // The boxes are the narrow ones, so a tap on "SO" is a tap on "SO".
    const merged = mergeReads(first(), apart, isWord).flatMap((l) => l.words);
    expect(merged.find((x) => x.text === "AND")).toMatchObject({ x0: 464, x1: 490 });
    // Unsure pieces don't break up a word: the other read must be worth adding word by word.
    const unsure = [line(w("SAN", 96, 366, 392, 723), w("FRANCISCO,", 94, 394, 461, 723), w("AND", 58, 464, 490, 723), w("SO", 55, 492, 508, 723), w("IS", 55, 510, 522, 723), w("THE", 96, 525, 547, 723))];
    expect(texts(mergeReads(first(), unsure, isWord))[1]).toBe("SAN FRANCISCO, AND THE");
    // And a real word is not split into words that merely fit inside it.
    const whole = [line(w("TOGETHER", 90, 100, 200))];
    const pieces = [line(w("TO", 90, 100, 122), w("GET", 90, 124, 160), w("HER", 90, 162, 200))];
    expect(texts(mergeReads(whole, pieces, makeIsWord(new Set(["together", "to", "get", "her"]))))).toEqual(["TOGETHER"]);
    // Nor a name into scraps ("Tessa!" against "Tes" "Sa").
    const name = [line(w("Tessa!", 80, 100, 180))];
    const scraps = [line(w("Tes", 90, 100, 140), w("Sa", 90, 142, 180))];
    expect(texts(mergeReads(name, scraps, makeIsWord(new Set(["thanks"]))))).toEqual(["Tessa!"]);
    // A word the first read has itself, beside the wide box, is not put in twice.
    const both = [line(w("if", 80, 100, 160), w("you", 90, 130, 160))];
    const narrow = [line(w("if", 90, 100, 125), w("you", 90, 130, 160))];
    expect(texts(mergeReads(both, narrow, makeIsWord(new Set(["if", "you"]))))).toEqual(["if you"]);
    // Re-reading the saved page: the old wide "AND" gives way to the three words.
    const saved = [{ ...unionBox([w("AND", 76, 464, 522, 723)]), words: [w("SAN", 96, 366, 392, 723), w("FRANCISCO,", 76, 394, 461, 723), w("AND", 76, 464, 522, 723), w("THE", 91, 525, 547, 723)] }];
    const fresh = [{ ...unionBox(apart[1].words), words: apart[1].words }];
    expect(mergeReread(saved, fresh, isWord).bubbles.flatMap((b) => b.words.map((x) => x.text))).toEqual(["SAN", "FRANCISCO,", "AND", "SO", "IS", "THE"]);
  });

  it(`"figuring": "still" before it is not lost to another read's "si" in a box three lines tall`, () => {
    // A page as Tesseract gave it: the tail of the bubble above crosses the line.
    const isWord = makeIsWord(new Set(["still", "figuring", "that", "sit"]));
    const w = (text: string, confidence: number, x0: number, y0: number, x1: number, y1: number): WordBox => ({ text, confidence, x0, y0, x1, y1 });
    const line = (...words: WordBox[]): LineBox => ({ words, ...unionBox(words) });
    const first = () => [line(w("si", 80, 405, 278, 457, 374)), line(w("figuring", 48, 252, 350, 433, 388), w("that", 96, 445, 350, 510, 382))];
    const other = [line(w("still", 87, 411, 312, 466, 343)), line(w("figuring", 87, 304, 350, 433, 388), w("that", 96, 445, 350, 510, 382))];
    const merged = mergeReads(first(), other, isWord).flatMap((l) => l.words);
    expect(merged.map((x) => x.text)).toEqual(["still", "figuring", "that"]);
    // With its own box, so a tap lands on the word.
    expect(merged[0]).toMatchObject({ y0: 312, y1: 343 });
    // A real word inside the box that doesn't hold the letters read is another word, left alone.
    const unlike = [line(w("that", 87, 411, 312, 466, 343))];
    expect(mergeReads(first(), unlike, isWord)[0].words.map((x) => x.text)).toEqual(["si"]);
  });

  describe("Re-reading a graphic novel drops what the old read made of art and split words", () => {
    // Boxes as the saved page and today's read have them (book server pixels).
    const b = (t: string): WordBox => {
      const m = t.match(/^(.*)@(\d+)\[(\d+),(\d+),(\d+),(\d+)\]$/)!;
      return { text: m[1], confidence: +m[2], x0: +m[3], y0: +m[4], x1: +m[5], y1: +m[6] };
    };
    const bubble = (...ws: string[]): Bubble => {
      const words = ws.map(b);
      return { ...unionBox(words), words };
    };
    const common = new Set(["is", "right", "mom", "we", "a", "new", "the", "no", "oh", "to", "me", "back", "my", "take", "of", "and"]);
    const isWord = makeIsWord(new Set([...common, "milo", "can't", "stay", "i'm", "i", "ad", "pi", "create", "path", "anew", "in", "gav", "ferry", "was", "course", "father.", "father", "hendrik", "thought", "abandoned", "with", "hero's", "final", "breath"]));
    const text = (bs: Bubble[]) => bs.map((x) => x.words.map((w) => w.text).join(" "));

    it(`"I'M" and "MOM": "RIGHT, I'M MOM." loses the "I'M" split off the M of "MOM."`, () => {
      const saved = [bubble("MILO@96[684,29,720,40]", "IS@90[726,29,737,40]", "RIGHT,@93[744,29,788,41]", "I'M@93[789,29,807,40]", "MOM.@94[807,29,836,40]", "WE@96[668,42,685,54]", "CAN'T@89[692,42,736,54]", "STAY.@93[742,42,778,54]")];
      const fresh = [bubble("MILO@96[684,29,720,40]", "IS@90[726,29,737,40]", "RIGHT,@93[744,29,788,41]", "MOM.@94[795,29,836,40]", "WE@96[668,42,685,54]", "CAN'T@89[692,42,736,54]", "STAY.@93[742,42,778,54]")];
      expect(text(mergeReread(saved, fresh, isWord, common).bubbles)).toEqual(["MILO IS RIGHT, MOM. WE CAN'T STAY."]);
      // A lone "A" glued to the word before it is a word (heroLine: "WITH A HERO'S").
      const heroLine = [bubble("PESSSTROY@80[40,786,160,801]", "WITH@89[129,802,160,817]", "A@95[160,803,166,816]", "HERO'S@71[171,802,213,818]", "FINAL@90[60,818,100,830]", "BREATH@90[105,818,160,830]")];
      const heroLineFresh = [bubble("PESSSTROY@80[40,786,160,801]", "WITH@89[129,802,166,817]", "HERO'S@71[171,802,213,818]", "FINAL@90[60,818,100,830]", "BREATH@90[105,818,160,830]")];
      expect(text(mergeReread(heroLine, heroLineFresh, isWord, common).bubbles)).toEqual(["PESSSTROY WITH A HERO'S FINAL BREATH"]);
      // Nor is a word glued to a saved box over several lines a piece of it (tallName).
      const tallName = [bubble("HENDRIK@96[350,51,362,82]", "FATHER.@95[298,70,350,80]", "WAS@96[373,56,404,67]", "THOUGHT@95[373,69,442,80]", "ABANDONED@96[275,83,368,94]")];
      const tallNameFresh = [bubble("HENDRIK@96[300,51,362,82]", "WAS@96[373,56,404,67]", "THOUGHT@95[373,69,442,80]", "ABANDONED@96[275,83,368,94]")];
      expect(text(mergeReread(tallName, tallNameFresh, isWord, common).bubbles)[0]).toContain("FATHER.");
    });

    it(`"A": an outline the new read judged art is not put back as "A" or "I"`, () => {
      const saved = [bubble("TAKE@96[467,169,502,181]", "ME@96[509,169,529,180]", "BACK@95[536,169,576,181]", "I@93[580,169,589,185]", "TO@93[470,183,490,194]", "MY@95[496,183,518,194]")];
      const fresh = [bubble("TAKE@96[467,169,502,181]", "ME@96[509,169,529,180]", "BACK@95[536,169,576,181]", "TO@93[470,183,490,194]", "MY@95[496,183,518,194]")];
      expect(text(mergeReread(saved, fresh, isWord, common, [b("I@93[580,169,589,185]")]).bubbles)).toEqual(["TAKE ME BACK TO MY"]);
      // Without the new read's word on it, the saved "I" stays: a read can miss a word.
      expect(text(mergeReread(saved, fresh, isWord, common).bubbles)).toEqual(["TAKE ME BACK I TO MY"]);
    });

    it(`"2AKKE": a bubble of one scrap the new read finds nothing in goes ("AD" too)`, () => {
      const fresh = [bubble("WE@96[668,42,685,54]", "CAN'T@89[692,42,736,54]")];
      for (const scrap of ["2AKKE@34[766,293,817,306]", "AD@91[504,1116,549,1133]"])
        expect(text(mergeReread([...fresh, bubble(scrap)], fresh, isWord, common).bubbles)).toEqual(["WE CAN'T"]);
      // "NO!" alone stays, and so does a sure word of three letters or more.
      expect(text(mergeReread([...fresh, bubble("NO!@60[504,1116,539,1133]")], fresh, isWord, common).bubbles)).toEqual(["WE CAN'T", "NO!"]);
      expect(text(mergeReread([...fresh, bubble("PATH@90[504,1116,549,1133]")], fresh, isWord, common).bubbles)).toEqual(["WE CAN'T", "PATH"]);
      // A sound read unsurely stays: "NUZZL" at 48 for NUZZLE.
      expect(text(mergeReread([...fresh, bubble("NUZZL@48[56,142,129,154]")], fresh, isWord, common).bubbles)).toEqual(["WE CAN'T", "NUZZL"]);
    });

    it(`"GAV": the new "L.A.--GAVIN'S" and "A NEW" win over a saved "A.--GAV" and "ANEW"`, () => {
      const saved = [bubble("IN@93[578,459,591,470]", "A.--GAV@68[598,459,711,470]", "FERRY.@95[621,473,667,484]"), bubble("CREATE@96[49,744,104,755]", "ANEW@95[125,743,167,755]", "PATH@96[170,743,215,755]")];
      const fresh = [bubble("IN@93[578,459,591,470]", "L.A.--GAVIN'S@75[598,459,710,471]", "FERRY.@95[621,473,667,484]"), bubble("CREATE@96[49,744,104,755]", "A@96[110,744,120,755]", "NEW@96[125,743,167,755]", "PATH@96[170,743,215,755]")];
      expect(text(mergeReread(saved, fresh, isWord, common).bubbles)).toEqual(["IN L.A.--GAVIN'S FERRY.", "CREATE A NEW PATH"]);
    });

  });

  it("Re-read pages: a request the network drops is tried again, and the book records when it was re-read", async () => {
    // A book of over 1,500 pages stopped an hour in on one "Failed to fetch" and saved nothing.
    vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true, advanceTimeDelta: 1000 });
    const pages = [0, 1, 2].map((i) => ({ src: `/api/books/b2/pages/${i + 1}`, width: 10, height: 10, bubbles: [] as Bubble[] }));
    const onServer = { id: "b2", title: "Part 2", kind: "pages", version: 3, pageRev: 1, pages: pages.map(({ width, height }) => ({ width, height, bubbles: [] })) };
    let dropped = 0;
    let put: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith("/pages/2") && dropped < 2) {
        dropped++;
        throw new TypeError("Failed to fetch");
      }
      if (url.includes("/pages/")) return new Response(new Blob(["img"]), { status: 200 });
      if (init?.method === "PUT") {
        put = JSON.parse(init.body as string);
        return ok({ ok: true });
      }
      if (url.endsWith("words.txt")) return new Response("", { status: 404 });
      return ok(onServer);
    });
    const book = { id: "b2", title: "Part 2", kind: "pages", where: "server", version: 3, pageRev: 1, pages } as unknown as Book;
    const before = Date.now();
    let result;
    try {
      result = await rereadBook(book, async (images) => images.map(() => ({ bubbles: [], width: 10, height: 10, text: "", confidence: 90 }) as never));
    } finally {
      vi.useRealTimers();
    }
    expect(dropped).toBe(2);
    expect(result.failed).toBe(0);
    // Saved even though no word changed, stamped with when it finished.
    expect(put?.rereadAt).toBeGreaterThanOrEqual(before);
    expect(put?.version).toBe(4);
    expect(rereadWhen(new Date(2026, 10, 9, 16, 5).getTime(), new Date(2026, 10, 9, 20))).toMatch(/^today /);
    expect(rereadWhen(new Date(2026, 10, 8, 16, 5).getTime(), new Date(2026, 10, 9, 20))).toMatch(/^yesterday /);
  });

  it("Grown-up PIN: once a PIN is set, a grown-up long press opens nothing until the PIN is typed", async () => {
    // Press and hold was the only lock on the grown-up tools (Grown-ups on My books; Grown-up
    // settings, Fix words and Delete in the Aa menu) and the reader's child had learned it.
    // Every one of those long presses now waits on grownupGate().
    localStorage.clear();
    // jsdom has no <dialog> methods.
    const proto = HTMLDialogElement.prototype as unknown as { showModal?: () => void; close?: () => void };
    proto.showModal = function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    proto.close = function (this: HTMLDialogElement) {
      this.removeAttribute("open");
      this.dispatchEvent(new Event("close"));
    };
    let onServer: unknown = null;
    vi.stubGlobal("fetch", async () => ok({ pin: onServer }));
    const settle = () => new Promise((r) => setTimeout(r, 0));
    const type = async (pin: string) => {
      document.querySelector<HTMLInputElement>(".pin-dialog .pin-input")!.value = pin;
      document.querySelector<HTMLFormElement>(".pin-dialog form")!.dispatchEvent(new Event("submit", { cancelable: true }));
      await settle();
    };

    // No PIN set: press and hold is the whole lock, as it always was.
    expect(await grownupGate()).toBe(true);
    expect(document.querySelector(".pin-dialog")).toBeNull();

    onServer = makePin("2468");
    let opened: boolean | undefined;
    void grownupGate().then((ok) => (opened = ok));
    await settle();
    expect(document.querySelector(".pin-dialog")).not.toBeNull();
    await type("1234");
    expect(opened).toBeUndefined();
    expect(document.querySelector(".pin-msg")!.textContent).toMatch(/not the PIN/);
    // Cancel: still shut.
    document.querySelector<HTMLButtonElement>(".pin-cancel")!.click();
    await settle();
    expect(opened).toBe(false);

    opened = undefined;
    void grownupGate().then((ok) => (opened = ok));
    await settle();
    await type("2468");
    expect(opened).toBe(true);
    expect(document.querySelector(".pin-dialog")).toBeNull();
    // For a couple of minutes the next long press goes straight through; locking ends that.
    expect(await grownupGate()).toBe(true);
    lockGrownups();
    opened = undefined;
    void grownupGate().then((ok) => (opened = ok));
    await settle();
    expect(opened).toBeUndefined();
    expect(document.querySelector(".pin-dialog")).not.toBeNull();
  });

  it("Grown-up buttons on a touchscreen: a long press presses the button, and with a PIN a tap is enough", async () => {
    // A long press on a touchscreen selected the button's words instead of pressing it. The
    // buttons now refuse selection, and once a PIN is the lock a plain tap opens its prompt.
    localStorage.clear();
    lockGrownups();
    let onServer: unknown = null;
    vi.stubGlobal("fetch", async () => ok({ pin: onServer }));
    const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));
    const btn = document.createElement("button");
    btn.textContent = "Fix words (press and hold)";
    document.body.append(btn);
    let runs = 0;
    const feedback: boolean[] = [];
    grownupPress(btn, () => runs++, (on) => feedback.push(on));
    const fire = (type: string) => btn.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));

    // The browser's own long-press (select the word, callout menu) is switched off.
    expect(btn.classList.contains("grownup-press")).toBe(true);
    expect(fire("touchstart")).toBe(false);
    expect(fire("contextmenu")).toBe(false);

    // No PIN: a tap does nothing, a hold works.
    await grownupGate();
    fire("pointerdown");
    fire("pointerup");
    await settle();
    expect(runs).toBe(0);
    expect(feedback).toEqual([true, false]);
    fire("pointerdown");
    await settle(HOLD_MS + 50);
    fire("pointerup");
    await settle();
    expect(runs).toBe(1);
    // A finger that slides off before the time is up presses nothing.
    fire("pointerdown");
    fire("pointercancel");
    await settle(HOLD_MS + 50);
    expect(runs).toBe(1);

    // PIN set: the label says so, a tap is enough (once, not again as a hold), and holding still works.
    onServer = makePin("2468");
    fire("pointerdown");
    fire("pointerup");
    await settle();
    expect(runs).toBe(2);
    expect(btn.textContent).toBe("Fix words (PIN)");
    expect(grownupLabel("Delete this page (press and hold)")).toBe("Delete this page (PIN)");
    feedback.length = 0;
    fire("pointerdown");
    await settle(HOLD_MS + 50);
    fire("pointerup");
    await settle();
    expect(runs).toBe(3);
    expect(feedback).toEqual([]);
    // Keyboard: Enter or Space arrives as a click with no pointer.
    btn.click();
    await settle();
    expect(runs).toBe(4);
    btn.remove();
  });

  it("Narrator audio box: Upload and start says it is working at once and can't start a second upload (no report)", async () => {
    // Pressing Upload and start changed nothing on screen until the first 16 MB piece was
    // sent, so it looked like the press was missed. Picking files again while it ran also
    // turned the button back on, and once the job was done the same files could be sent again.
    const html = readFileSync(`${process.cwd()}/reader.html`, "utf8");
    document.body.innerHTML = html.match(/<dialog id="narrator-dialog"[\s\S]*?<\/dialog>/)![0];
    const proto = HTMLDialogElement.prototype as unknown as { showModal?: () => void; close?: () => void };
    proto.showModal = function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    const settle = () => new Promise((r) => setTimeout(r, 0));
    const puts: string[] = [];
    let release: (r: Response) => void = () => {};
    let refuse = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        puts.push(url.split("/").pop()!);
        if (refuse) return new Response("", { status: 403, statusText: "Forbidden" });
        // The first piece hangs until the test lets it go, like a slow upload over Wi-Fi.
        if (url.endsWith("/f000.part0000")) return new Promise<Response>((r) => (release = r));
        return ok({});
      }
      if (init?.method === "DELETE") return ok({});
      return ok({ parts: {} });
    });
    const pick = async () => {
      const input = document.getElementById("nd-files") as HTMLInputElement;
      Object.defineProperty(input, "files", { value: [new File(["audio"], "chapter 1.m4a")], configurable: true });
      input.dispatchEvent(new Event("change"));
      await settle();
    };
    const start = document.getElementById("nd-start") as HTMLButtonElement;
    const status = document.getElementById("nd-status")!;
    const book: BookSummary = { id: "b1", title: "A book", kind: "pages", created: 0, size: 0, where: "server" } as BookSummary;
    initNarratorDialog();
    openNarratorDialog(book, () => {});
    await settle();
    await pick();
    expect(start.disabled).toBe(false);

    start.click();
    // Straight away, before any piece has gone: off, and saying so.
    expect(start.disabled).toBe(true);
    expect(start.textContent).toBe("Uploading…");
    expect(status.textContent).toMatch(/^Uploading…/);
    start.click();
    start.dispatchEvent(new Event("click"));
    await settle();
    // Picking the files again mid-upload does not turn it back on, and a press does nothing.
    await pick();
    expect(start.disabled).toBe(true);
    start.click();
    await settle();
    expect(puts.filter((p) => p === "plan.json")).toHaveLength(1);
    expect(puts.filter((p) => p === "f000.part0000")).toHaveLength(1);

    release(ok({}));
    for (let i = 0; i < 5; i++) await settle();
    expect(puts.filter((p) => p === "job.json")).toHaveLength(1);
    // Done: the files it sent are cleared, so nothing can send them a second time.
    expect(start.disabled).toBe(true);
    expect(document.getElementById("nd-list")!.children).toHaveLength(0);

    // A failed upload turns the button back on, with its usual name, to carry on.
    delete book.narratorJob;
    openNarratorDialog(book, () => {});
    await settle();
    await pick();
    refuse = true;
    start.click();
    expect(start.disabled).toBe(true);
    for (let i = 0; i < 5; i++) await settle();
    expect(status.textContent).toMatch(/^Upload stopped/);
    expect(start.disabled).toBe(false);
    expect(start.textContent).toBe("Upload and start");
  });
});
