import { describe, expect, it } from "vitest";
import { linesToText, type OcrLine } from "../src/lib/layout";

// 40px pitch, 30px tall lines, left margin 100, right margin ~900, ~20px per char.
const line = (text: string, row: number, x0 = 100, x1 = 900): OcrLine => ({ text, x0, x1, y0: row * 40, y1: row * 40 + 30 });

describe("linesToText", () => {
  it("breaks paragraphs at indents", () => {
    const text = linesToText([
      line("First paragraph runs along the full width of", 0),
      line("the page and ends here.", 1, 100, 560),
      line("Second paragraph starts with an indent and", 2, 160),
      line("keeps going.", 3, 100, 340),
    ]);
    expect(text).toBe(
      "First paragraph runs along the full width of\nthe page and ends here.\n\nSecond paragraph starts with an indent and\nkeeps going.",
    );
  });

  it("breaks paragraphs at vertical gaps", () => {
    const text = linesToText([line("Heading", 0, 100, 900), line("Body text line one", 2), line("body text line two", 3)]);
    expect(text).toBe("Heading\n\nBody text line one\nbody text line two");
  });

  it("does not break full-width lines that end in punctuation", () => {
    const text = linesToText([line("A full line ending a sentence.", 0), line("Next sentence same paragraph", 1)]);
    expect(text).toBe("A full line ending a sentence.\nNext sentence same paragraph");
  });
});

describe("lists", () => {
  it("keeps one item per line, with an item's wrapped lines under it", () => {
    const text = linesToText([
      line("Covered taxpayers cannot deduct above these thresholds:", 0, 100, 700),
      line("• $89,000 for single filers", 1, 160, 500),
      line("• $146,000 for married filing jointly, a figure that adjusts", 2, 160, 900),
      line("every year with inflation", 3, 200, 500),
      line("However, many people can still contribute to a Roth.", 4, 140, 900),
      line("This line goes on in the same paragraph.", 5, 100, 700),
    ]);
    expect(text).toBe(
      "Covered taxpayers cannot deduct above these thresholds:\n\n" +
        "• $89,000 for single filers\n• $146,000 for married filing jointly, a figure that adjusts\nevery year with inflation\n\n" +
        "However, many people can still contribute to a Roth.\nThis line goes on in the same paragraph.",
    );
  });

  it("takes numbered lines as a list only when there are several", () => {
    expect(linesToText([line("Steps:", 0, 100, 300), line("1. Mix", 1, 160, 300), line("2. Bake", 2, 160, 300)])).toBe("Steps:\n\n1. Mix\n2. Bake");
    // A wrapped sentence that happens to start with a number stays prose.
    expect(linesToText([line("The rule was set out in Chapter", 0), line("7. It applies to everyone.", 1)])).toBe("The rule was set out in Chapter\n7. It applies to everyone.");
  });
});
