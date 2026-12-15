import { describe, expect, it } from "vitest";
import { fixComicLettering, narrowAsI, plausibleBox, type WordBox } from "../src/lib/bubbles";
import { describeCoverage, needsCheck } from "../src/lib/coverage";
import { isScrap, rescueWords } from "../src/lib/ocr";

const word = (text: string, x0: number, y0: number, confidence = 90, w = text.length * 8, h = 12): WordBox => ({
  text,
  confidence,
  x0,
  y0,
  x1: x0 + w,
  y1: y0 + h,
});
const isWord = (t: string) => ["because", "i", "don't", "know", "mr", "brunner", "busted"].includes(t.toLowerCase().replace(/[^a-z']/g, ""));

describe("rescueWords", () => {
  const have = [word("BECAUSE...", 100, 100)];
  const inBubble = (w: WordBox) => w.y0 < 200;

  it("adds page words that no bubble read found", () => {
    const got = rescueWords(have, [word("KNOW,", 100, 130, 70), word("BECAUSE", 102, 101, 95)], inBubble, isWord);
    expect(got.map((w) => w.text)).toEqual(["KNOW,"]);
  });

  it("leaves out a word inside a bubble that is several lines tall", () => {
    const got = rescueWords(have, [word("A", 100, 130, 85, 76, 82), word("I", 160, 130, 90, 8, 12)], inBubble, isWord);
    expect(got.map((w) => w.text)).toEqual(["I"]);
  });

  it("needs a real word or a confident read inside a bubble, and more out in the art", () => {
    const got = rescueWords(
      [],
      [word("XQZT", 100, 130, 70), word("NY", 100, 300, 80), word("BUSTED!", 100, 330, 75)],
      inBubble,
      isWord,
    );
    expect(got.map((w) => w.text)).toEqual(["BUSTED!"]);
  });

  it("lets the page read finish a word the bubble read cut off at the bubble's edge", () => {
    const stub = word("ALB", 100, 130, 92);
    const got = rescueWords([stub], [word("ALBERT!", 100, 130, 95)], inBubble, isWord);
    expect(got).toEqual([]);
    expect([stub.text, stub.x1]).toEqual(["ALBERT!", 156]);
  });

  it("keeps a lone I out in the art only when it starts a line of words", () => {
    const have = [word("WANT", 120, 300)];
    const got = rescueWords(have, [word("I", 106, 300, 95, 4, 12), word("I", 400, 300, 95, 4, 12)], inBubble, isWord);
    expect(got.map((w) => w.x0)).toEqual([106]);
  });

  it("keeps the more confident of two page reads of the same word", () => {
    const got = rescueWords([], [word("KNOW", 100, 130, 70), word("KNOW,", 101, 130, 92)], inBubble, isWord);
    expect(got.map((w) => [w.text, w.confidence])).toEqual([["KNOW,", 92]]);
  });
});

describe("plausibleBox", () => {
  it("keeps a plain capital I, which is only a thin bar", () => {
    expect(plausibleBox(word("I", 80, 100, 95, 5, 29))).toBe(true);
    expect(plausibleBox(word("A", 80, 100, 95, 5, 29))).toBe(false);
  });

  it("rejects a short word whose box spans half a line", () => {
    expect(plausibleBox(word("DOES", 80, 719, 90, 70, 7))).toBe(false);
    expect(plausibleBox(word("DOES", 80, 719, 90, 21, 7))).toBe(true);
  });
});

describe("fixComicLettering digits", () => {
  it("turns digits inside a capital word back into letters", () => {
    const ws = [word("THEY", 0, 0), word("WERE", 40, 0), word("6O0S--", 80, 0), word("HALF-8ACK", 140, 0)];
    fixComicLettering(ws);
    expect(ws.map((w) => w.text)).toEqual(["THEY", "WERE", "GOOS--", "HALF-BACK"]);
  });
});

describe("coverage", () => {
  const ok = { bubbles: 14, unread: 0, rescued: 4, lowConfidence: 3, confidence: 88 };
  it("flags pages with an unreadable bubble or low confidence", () => {
    expect(needsCheck(ok)).toBe(false);
    expect(needsCheck({ ...ok, unread: 1 })).toBe(true);
    expect(needsCheck({ ...ok, confidence: 72 })).toBe(true);
    expect(needsCheck(undefined)).toBe(false);
  });
  it("describes a page briefly", () => {
    expect(describeCoverage({ ...ok, unread: 1 })).toBe("14 bubbles · 1 unreadable · 3 unsure words · 88%");
  });
});

describe("isScrap", () => {
  const bubble = (...ws: WordBox[]) => ({ x0: 0, y0: 0, x1: 100, y1: 20, words: ws });
  const words = (t: string) => ["an", "no", "busted", "oh", "um"].includes(t.toLowerCase().replace(/[^a-z]/g, ""));
  it("drops two-letter scraps from pale art but keeps short real bubbles", () => {
    expect(isScrap(bubble(word("AN", 0, 0, 83)), words)).toBe(true);
    expect(isScrap(bubble(word("7]", 0, 0, 90)), words)).toBe(true);
    expect(isScrap(bubble(word("NO!", 0, 0, 95)), words)).toBe(false);
    expect(isScrap(bubble(word("BUSTED!", 0, 0, 70)), words)).toBe(false);
    expect(isScrap(bubble(word("OH,", 0, 0, 80), word("UM...", 30, 0, 90)), words)).toBe(false);
    // A bar in the art read as a sure "I" next to a scrap.
    expect(isScrap(bubble(word("I", 0, 0, 95), word("74", 10, 0, 73)), (t) => t === "I")).toBe(true);
  });
});

describe("words next to a reported word", () => {
  const inBubble = (w: WordBox) => w.y0 < 200;

  it(`keeps a small "a" on a line of words that only the whole-page read found`, () => {
    // "found a shiny brass key" on a black caption no bubble read covered.
    const have = [word("found", 100, 300, 95), word("me", 140, 300, 95), word("shiny", 190, 300, 95)];
    const got = rescueWords(have, [word("a", 166, 300, 94, 8, 12), word("a", 600, 500, 94, 8, 12)], inBubble, isWord);
    expect(got.map((w) => [w.text, w.x0])).toEqual([["a", 166]]);
  });

  it("leaves out a bar on a bubble's own outline", () => {
    // "IF THE | GAMBLE", the bar at the bubble's right edge, on the line of "THE".
    const have = [word("IF", 195, 611, 90), word("THE", 210, 611, 95)];
    const bar = word("I", 241, 611, 93, 3, 12);
    expect(rescueWords(have, [bar], () => false, isWord).map((w) => w.text)).toEqual(["I"]);
    expect(rescueWords(have, [bar], () => false, isWord, [{ x0: 89, y0: 547, x1: 243, y1: 664 }])).toEqual([]);
  });

  it(`reads "IT" or "TI" in a box too narrow for two letters as "I"`, () => {
    // "ABOUT A YEAR, I THINK": the box was 6 px wide and 12 tall.
    expect(narrowAsI(word("IT", 87, 1348, 48, 6, 12))).toBe("I");
    expect(narrowAsI(word("TI", 87, 1348, 57, 6, 12))).toBe("I");
    expect(narrowAsI(word("IT", 87, 1348, 95, 14, 12))).toBeNull(); // a real "IT"
    expect(narrowAsI(word("IF", 87, 1348, 95, 6, 12))).toBeNull();
  });

  it(`takes "TI" in capital lettering for "I"`, () => {
    const ws = [word("I", 0, 0), word("SUPPOSE", 20, 0), word("TI", 90, 0), word("COULD", 110, 0)];
    fixComicLettering(ws);
    expect(ws.map((w) => w.text).join(" ")).toBe("I SUPPOSE I COULD");
  });
});
