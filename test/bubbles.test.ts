import { describe, expect, it } from "vitest";
import { bubbleText, groupBubbles, joinSplitWords, keepWord, trimWordOverlaps, type LineBox } from "../src/lib/bubbles";

const line = (text: string, x0: number, y0: number): LineBox => {
  const words = text.split(" ").map((t, i) => ({ text: t, confidence: 90, x0: x0 + i * 60, x1: x0 + i * 60 + 50, y0, y1: y0 + 20 }));
  return { words, x0, y0, x1: words[words.length - 1].x1, y1: y0 + 20 };
};

describe("groupBubbles", () => {
  it("groups stacked lines into one bubble and orders bubbles like a comic", () => {
    const bubbles = groupBubbles([
      line("RIGHT SIDE", 600, 40),
      line("WHERE ARE", 100, 30),
      line("WE GOING?", 100, 54),
      line("BOTTOM", 300, 500),
    ]);
    expect(bubbles.map(bubbleText)).toEqual(["WHERE ARE WE GOING?", "RIGHT SIDE", "BOTTOM"]);
  });

  it("reads a line with one tall word box in its place, not a line early", () => {
    // The second line ends in a stray bar off the bubble's outline, whose box starts above the first line.
    const first = line("NORA IS ONE", 100, 30);
    const second = line("OF THE FIVE", 100, 54);
    second.words.push({ text: "I", confidence: 90, x0: 290, x1: 296, y0: 10, y1: 74 });
    Object.assign(second, { y0: 10, x1: 296 });
    expect(bubbleText(groupBubbles([first, second])[0])).toBe("NORA IS ONE OF THE FIVE I");
  });

  it("re-joins words hyphenated across bubble lines", () => {
    expect(bubbleText(groupBubbles([line("AMAZ-", 0, 0), line("ING!", 0, 24)])[0])).toBe("AMAZING!");
  });
});

describe("keepWord", () => {
  const w = (text: string, confidence = 90) => ({ text, confidence, x0: 0, y0: 0, x1: 1, y1: 1 });
  it("drops art noise but keeps real words", () => {
    expect(keepWord(w("HELLO"), 60)).toBe(true);
    expect(keepWord(w("I"), 60)).toBe(true);
    expect(keepWord(w("~/="), 60)).toBe(false);
    expect(keepWord(w("x", 70), 60)).toBe(false);
    expect(keepWord(w("HELLO", 40), 60)).toBe(false);
  });
});

import { fixComicLettering, splitLinesAtGaps } from "../src/lib/bubbles";

describe("splitLinesAtGaps", () => {
  it("cuts a line read across two bubbles", () => {
    const l = { words: [
      { text: "QUIET", confidence: 90, x0: 0, x1: 50, y0: 0, y1: 20 },
      { text: "DOWN,", confidence: 90, x0: 60, x1: 110, y0: 0, y1: 20 },
      { text: "NOW,", confidence: 90, x0: 200, x1: 240, y0: 0, y1: 20 },
    ], x0: 0, x1: 240, y0: 0, y1: 20 };
    expect(splitLinesAtGaps([l]).map((s) => s.words.map((w) => w.text).join(" "))).toEqual(["QUIET DOWN,", "NOW,"]);
  });
  it("keeps a line whole when lettering on the next line runs under the gap", () => {
    // A wide mid-line gap bridged by words on both the line above and the line below.
    const w = (text: string, x0: number, x1: number, y0: number) => ({ text, confidence: 90, x0, x1, y0, y1: y0 + 13 });
    const line = { words: [w("TRAIN", 86, 112, 0), w("IS", 116, 128, 0), w("ALREADY", 197, 257, 0)], x0: 86, x1: 257, y0: 0, y1: 13 };
    const below = { words: [w("GONE.", 154, 190, 17)], x0: 154, x1: 190, y0: 17, y1: 30 };
    const above = { words: [w("THIS", 150, 180, -17), w("EARLY", 186, 225, -17)], x0: 150, x1: 225, y0: -17, y1: -4 };
    expect(splitLinesAtGaps([above, line, below]).map((s) => s.words.map((x) => x.text).join(" "))).toEqual(["THIS EARLY", "TRAIN IS ALREADY", "GONE."]);
    // Lettering on one side only: touching bubbles can share a line, so cut as before.
    expect(splitLinesAtGaps([line, below]).map((s) => s.words.map((x) => x.text).join(" "))).toEqual(["TRAIN IS", "ALREADY", "GONE."]);
    expect(splitLinesAtGaps([above, line]).map((s) => s.words.map((x) => x.text).join(" "))).toEqual(["THIS EARLY", "TRAIN IS", "ALREADY"]);
  });
});

describe("fixComicLettering", () => {
  const ws = (s: string) => s.split(" ").map((text) => ({ text, confidence: 60, x0: 0, x1: 1, y0: 0, y1: 1 }));
  const fix = (s: string) => {
    const w = ws(s);
    fixComicLettering(w);
    return w.map((x) => x.text).join(" ");
  };
  it("repairs common comic-font misreads", () => {
    expect(fix("WELL, T MEAN...ER")).toBe("WELL, I MEAN...ER");
    expect(fix("...1 DON'T KNOW,")).toBe("...I DON'T KNOW,");
    expect(fix("MR. HOLLIS, T'LL HAVE A WORD")).toBe("MR. HOLLIS, I'LL HAVE A WORD");
    expect(fix("50 WHY DOES THIS")).toBe("SO WHY DOES THIS");
    expect(fix("WALKING uP THE oo OTHER PATH")).toBe("WALKING UP THE OTHER PATH");
  });
  it("leaves normal sentence-case text alone", () => {
    expect(fix("Then T said no")).toBe("Then T said no");
  });
});

describe("fixComicLettering dashes", () => {
  it("splits two words run together over a dash", () => {
    const ws = [
      { text: "YOUR", confidence: 93, x0: 0, y0: 0, x1: 40, y1: 14 },
      { text: "CHANCES--WILL", confidence: 56, x0: 50, y0: 0, x1: 190, y1: 14 },
      { text: "IMPROVE", confidence: 95, x0: 0, y0: 20, x1: 80, y1: 34 },
    ];
    const known = new Set(["your", "chances", "will", "improve"]);
    fixComicLettering(ws, (t) => known.has(t.toLowerCase()));
    expect(ws.map((w) => w.text)).toEqual(["YOUR", "CHANCES--", "WILL", "IMPROVE"]);
    expect(ws[2].x0).toBeGreaterThan(ws[1].x1);
  });
  it("leaves a dash before a non-word alone", () => {
    const ws = [{ text: "IT'S--UHHH", confidence: 80, x0: 0, y0: 0, x1: 100, y1: 14 }];
    fixComicLettering(ws, (t) => ["it's", "its"].includes(t.toLowerCase()));
    expect(ws.map((w) => w.text)).toEqual(["IT'S--UHHH"]);
  });
});

describe("fixComicLettering I'M", () => {
  it("reads a lone M as I'M when the bar and apostrophe went unseen", () => {
    const ws = [
      { text: "M", confidence: 93, x0: 30, y0: 0, x1: 44, y1: 14 },
      { text: "GONNA", confidence: 94, x0: 50, y0: 0, x1: 110, y1: 14 },
    ];
    fixComicLettering(ws);
    expect(ws.map((w) => w.text)).toEqual(["I'M", "GONNA"]);
    expect(ws[0].x0).toBe(23);
  });
});

describe("fixComicLettering: a short word read as digits", () => {
  const isWord = (t: string) => ["too", "been", "gone", "long", "about", "years", "so", "is"].includes(t.toLowerCase());
  const fixed = (t: string) => {
    const ws = t.split(" ").map((text) => ({ text, confidence: 80, x0: 0, x1: 1, y0: 0, y1: 1 }));
    fixComicLettering(ws, isWord, true);
    return ws.map((w) => w.text).join(" ");
  };
  it("reads a slash after a capital word as an exclamation mark", () => {
    expect(fixed("HOLD ON, OVER HERE/")).toBe("HOLD ON, OVER HERE!");
    expect(fixed("AND/OR THIS")).toBe("AND/OR THIS");
  });

  it("reads 700 between words as TOO, but leaves a real number", () => {
    expect(fixed("BEEN GONE 700 LONG.")).toBe("BEEN GONE TOO LONG.");
    expect(fixed("ABOUT 100 YEARS")).toBe("ABOUT 100 YEARS");
  });
  it("makes an apostrophe read twice one", () => {
    expect(fixed("HANNAH’'S STRING")).toBe("HANNAH’S STRING");
  });
});


describe("joinSplitWords", () => {
  const isWord = (t: string) => ["eastport", "evergreen", "in", "to", "into", "the", "east", "port", "ev", "er", "green", "take", "you", "go", "built", "builtin", "please", "come", "on", "tall"].includes(t.toLowerCase());
  // Words laid out left to right, 10 px tall, each after the gap given.
  const line = (spec: [string, number][]) => {
    let x = 0;
    return spec.map(([text, gap]) => {
      x += gap;
      const w = { text, confidence: 90, x0: x, x1: x + text.length * 7, y0: 0, y1: 10 };
      x = w.x1;
      return w;
    });
  };
  it("joins a word read in tight pieces", () => {
    const ws = line([["TAKE", 0], ["YOU", 7], ["TO", 7], ["EAST", 7], ["PORT,", 2], ["EV", 7], ["ER", 1], ["GREEN.", 1]]);
    joinSplitWords(ws, isWord);
    expect(ws.map((w) => w.text).join(" ")).toBe("TAKE YOU TO EASTPORT, EVERGREEN.");
  });
  it("leaves real words a word space apart, and short joins", () => {
    const ws = line([["GO", 0], ["IN", 7], ["TO", 2], ["THE", 7], ["EAST", 7], ["PORT", 7]]);
    joinSplitWords(ws, isWord);
    expect(ws.map((w) => w.text).join(" ")).toBe("GO IN TO THE EAST PORT");
  });
  it("leaves two short words lettered close, and a piece with no letters", () => {
    const ws = line([["TALL.", 0], ["BUILT", 7], ["IN", 2], ["COME", 7], ["ON", 7], ["PLEASE", 7], ["3", 1]]);
    joinSplitWords(ws, isWord);
    expect(ws.map((w) => w.text).join(" ")).toBe("TALL. BUILT IN COME ON PLEASE 3");
  });
});

describe("fixComicLettering quotes", () => {
  const at = (text: string, x0: number) => ({ text, confidence: 90, x0, y0: 0, x1: x0 + 40, y1: 14 });
  it("reads a star opening a quote whose close is read as the opening quote", () => {
    const ws = [at("NOT", 0), at("*CAMPING.”", 50), at("CAMPER.", 100)];
    fixComicLettering(ws, () => true);
    expect(ws.map((w) => w.text)).toEqual(["NOT", "“CAMPING.”", "CAMPER."]);
  });
  it("leaves a star with no closing quote after it", () => {
    const ws = [at("NOT", 0), at("*CAMPING.", 50), at("CAMPER.", 100)];
    fixComicLettering(ws, () => true);
    expect(ws.map((w) => w.text)).toEqual(["NOT", "*CAMPING.", "CAMPER."]);
  });
  it("drops stray trailing tilde, repairs lone J to I, and keeps decades as numbers", () => {
    const ws = [at("WHY", 0), at("DON'T", 50), at("J", 100), at("LIKE", 140), at("1860S", 200), at("POISONS~?", 260)];
    fixComicLettering(ws, () => true);
    expect(ws.map((w) => w.text)).toEqual(["WHY", "DON'T", "I", "LIKE", "1860s", "POISONS?"]);
  });
});

describe("trimWordOverlaps", () => {
  it("clamps bloated multi-row boxes and horizontal overlaps so middle rows stay clickable", () => {
    const b = {
      x0: 38, y0: 405, x1: 123, y1: 434,
      words: [
        { text: "SENT", confidence: 92, x0: 55.1, y0: 405.7, x1: 75.4, y1: 420.9 },
        { text: "ROBIN", confidence: 83, x0: 75.8, y0: 409.5, x1: 122.6, y1: 419.8 },
        { text: "TO", confidence: 87, x0: 110.9, y0: 405.7, x1: 122.4, y1: 420.9 },
        { text: "HER", confidence: 95, x0: 68.9, y0: 417.2, x1: 82.4, y1: 427.2 },
        { text: "INTO", confidence: 96, x0: 86.4, y0: 417.2, x1: 104.1, y1: 427.2 },
        { text: "THE", confidence: 93, x0: 108.9, y0: 417.2, x1: 122.4, y1: 427.2 },
        { text: "EYE", confidence: 96, x0: 38.3, y0: 421.7, x1: 53.6, y1: 433.8 },
        { text: "THE", confidence: 93, x0: 70.6, y0: 421.7, x1: 84.8, y1: 433.8 },
      ],
    };
    trimWordOverlaps([b]);
    const [sent, robin, to, her, , , eye, theBot] = b.words;
    // Row 1 does not overlap row 2, row 3 does not overlap row 2, and EYE aligns with THE on row 3.
    expect(sent.y1).toBeLessThan(her.y0);
    expect(her.y1).toBeLessThan(theBot.y0);
    expect(eye.y0).toBeGreaterThanOrEqual(her.y1);
    // Horizontal bloat: ROBIN no longer swallows TO.
    expect(robin.x1).toBeLessThan(to.x0);
  });
});
