import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { bookEpub, bookFileName, bookText } from "../src/lib/bookexport";
import type { Bubble } from "../src/lib/bubbles";
import type { Book } from "../src/lib/library";

function bubble(text: string): Bubble {
  const words = text.split(" ").map((t, i) => ({ text: t, confidence: 90, x0: i * 10, y0: 0, x1: i * 10 + 8, y1: 10 }));
  return { x0: 0, y0: 0, x1: 100, y1: 10, words };
}

const base = { id: "b1", created: 0, opened: 0, position: 0 };

describe("book downloads", () => {
  it("uses a text book's text as is", () => {
    const b: Book = { ...base, title: "T", kind: "text", text: "One.\n\nTwo." };
    expect(bookText(b)).toBe("One.\n\nTwo.");
  });

  it("gives a page book one paragraph per bubble, across pages", () => {
    const b: Book = {
      ...base,
      title: "P",
      kind: "pages",
      pages: [
        { width: 10, height: 10, bubbles: [bubble("It was a dark"), bubble("and stormy night.")] },
        { width: 10, height: 10, bubbles: [] },
        { width: 10, height: 10, bubbles: [bubble("The end.")] },
      ],
    };
    expect(bookText(b)).toBe("It was a dark\n\nand stormy night.\n\nThe end.\n");
  });

  it("puts comic lettering in normal case", () => {
    const b: Book = {
      ...base,
      title: "C",
      kind: "pages",
      comic: true,
      pages: [{ width: 10, height: 10, bubbles: [bubble("I'M ZYLAR. WHO ARE YOU?"), bubble("WHAT A DAY!")] }],
    };
    expect(bookText(b)).toBe("I'm zylar. Who are you?\n\nWhat a day!\n");
  });

  it("makes safe file names from the title", () => {
    expect(bookFileName('Zylar: "Book 1" / GN', ".epub")).toBe("Zylar Book 1 GN.epub");
    expect(bookFileName("  ", ".txt")).toBe("book.txt");
  });

  it("builds an EPUB of a comic book", async () => {
    const b: Book = {
      ...base,
      title: "Comic & Co",
      kind: "pages",
      comic: true,
      pages: [{ width: 10, height: 10, bubbles: [bubble("HELLO THERE.")] }],
    };
    const zip = await JSZip.loadAsync(await (await bookEpub(b)).arrayBuffer());
    const chapter = Object.keys(zip.files).find((f) => f.endsWith(".xhtml") && f.includes("chapter"))!;
    expect(await zip.file(chapter)!.async("string")).toContain("<p>Hello there.</p>");
    expect(await zip.file("OEBPS/content.opf")!.async("string")).toContain("Comic &amp; Co");
  });
});
