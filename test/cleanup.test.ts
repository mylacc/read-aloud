import { describe, expect, it } from "vitest";
import { DEFAULT_CLEANUP, cleanPage, countWords, dropRunningHeads, joinPages } from "../src/lib/cleanup";

const off = { joinLines: false, fixHyphens: false, dropPageNumbers: false };

describe("cleanPage", () => {
  it("joins paragraph lines and fixes hyphenation", () => {
    const raw = "The quick brown fox jum-\nped over the\nlazy dog.\n\nNew para here.\n";
    expect(cleanPage(raw, DEFAULT_CLEANUP)).toBe("The quick brown fox jumped over the lazy dog.\n\nNew para here.");
  });

  it("keeps real hyphenated compounds when the next word is capitalised", () => {
    expect(cleanPage("Anglo-\nSaxon", DEFAULT_CLEANUP)).toBe("Anglo- Saxon");
  });

  it("drops page numbers and Kindle location footers", () => {
    const raw = "Some text.\n\n42\n\nLocation 1203 of 5400 · 22%\n\nPage 7 of 300\n12 mins left in chapter";
    expect(cleanPage(raw, DEFAULT_CLEANUP)).toBe("Some text.");
    expect(cleanPage("1984 was a year.", DEFAULT_CLEANUP)).toBe("1984 was a year.");
  });

  it("drops Kindle's footer read as one line", () => {
    expect(cleanPage("Text.\n4 mins left in chapter Page 89 of 338 « 25% 1 hrs 14 mins left in book", DEFAULT_CLEANUP)).toBe("Text.");
  });

  it("drops Kindle's status bar with OCR misreads", () => {
    expect(cleanPage("Text.\nLearning reading speed... Page Il of 452 « 0%", DEFAULT_CLEANUP)).toBe("Text.");
    expect(cleanPage("Text.\nLearning reading speed...\n\nPage l1 of 452 · 3%", DEFAULT_CLEANUP)).toBe("Text.");
    expect(cleanPage("Text.\nLocation 1203 of 5400 | 22%", DEFAULT_CLEANUP)).toBe("Text.");
  });

  it("keeps prose that mentions a page", () => {
    expect(cleanPage("Turn to page 11 of the guide.", DEFAULT_CLEANUP)).toBe("Turn to page 11 of the guide.");
    expect(cleanPage("I was learning reading speed tricks.", DEFAULT_CLEANUP)).toBe("I was learning reading speed tricks.");
  });

  it("keeps a one-row table's empty cells", () => {
    expect(cleanPage("$150,000\t\te Rate\t$22,854\t", DEFAULT_CLEANUP)).toBe("$150,000\t\te Rate\t$22,854\t");
  });

  it("keeps a list's items on their own lines and joins their wrapped lines", () => {
    expect(cleanPage("Limits:\n\n• $89,000 for single\nfilers\n• $146,000 for couples", DEFAULT_CLEANUP)).toBe("Limits:\n\n• $89,000 for single filers\n• $146,000 for couples");
  });

  it("keeps a table row's empty last cell", () => {
    expect(cleanPage("a\tb\tc\nd\te\t", DEFAULT_CLEANUP)).toBe("a\tb\tc\nd\te\t");
  });

  it("leaves text alone when everything is off", () => {
    expect(cleanPage("a-\nb\nc\n\n12", off)).toBe("a-\nb\nc\n\n12");
  });
});

describe("dropRunningHeads", () => {
  it("drops a title repeated at the top of neighbouring pages", () => {
    const pages = ["TAX PLANNING\nAnd finally:", "TAX  PLANNING\nMore text.", "A new chapter\nStarts here."];
    expect(dropRunningHeads(pages)).toEqual(["And finally:", "More text.", "A new chapter\nStarts here."]);
  });
});

describe("joinPages", () => {
  it("merges a paragraph that runs across a page break", () => {
    expect(joinPages(["He walked to the", "store and back."], DEFAULT_CLEANUP)).toBe("He walked to the store and back.");
    expect(joinPages(["He walked to the ware-", "house."], DEFAULT_CLEANUP)).toBe("He walked to the warehouse.");
  });

  it("keeps a table that runs over the page break as one table", () => {
    expect(joinPages(["Intro.\n\nDay\tFood\nMon\tOats", "Tue\tEggs\n\nAfter."], DEFAULT_CLEANUP)).toBe(
      "Intro.\n\nDay\tFood\nMon\tOats\nTue\tEggs\n\nAfter.",
    );
    // A different table on the next page stays separate.
    expect(joinPages(["Day\tFood\nMon\tOats", "A\tB\tC\nD\tE\tF"], DEFAULT_CLEANUP)).toBe("Day\tFood\nMon\tOats\n\nA\tB\tC\nD\tE\tF");
  });

  it("joins the halves of a table row the page break cut", () => {
    const pages = ["A\tB\tC\n$11,026\tTaxable Social\t10%", "\tSecurity\t\n$899\t24%\t10%", "Total\t\tEffectiv", "$150,000\t\te Rate\n\nAfter."];
    const isWord = (w: string) => ["effective", "rate", "e"].includes(w.toLowerCase());
    expect(joinPages(pages, DEFAULT_CLEANUP, [false, true, false, true], isWord)).toBe(
      "A\tB\tC\n$11,026\tTaxable Social Security\t10%\n$899\t24%\t10%\nTotal $150,000\t\tEffective Rate\n\nAfter.",
    );
  });

  it("separates pages that end a sentence", () => {
    expect(joinPages(["End.", "Start", "", "  "], DEFAULT_CLEANUP)).toBe("End.\n\nStart");
  });
});

describe("countWords", () => {
  it("counts whitespace-separated words", () => {
    expect(countWords("  one two\nthree ")).toBe(3);
    expect(countWords("")).toBe(0);
  });
});
