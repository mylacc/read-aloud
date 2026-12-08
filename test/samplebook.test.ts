import { describe, expect, it } from "vitest";
import { makeSampleBook, SAMPLE_BOOK_TEXT, SAMPLE_BOOK_TITLE } from "../src/lib/samplebook";
import { segmentParagraph } from "../src/lib/segment";

describe("makeSampleBook", () => {
  it("creates a valid text book ready for the reader", () => {
    const book = makeSampleBook("sample-test-1", 1_700_000_000_000);
    expect(book.id).toBe("sample-test-1");
    expect(book.title).toBe(SAMPLE_BOOK_TITLE);
    expect(book.kind).toBe("text");
    expect(book.position).toBe(0);
    expect(book.created).toBe(1_700_000_000_000);
    expect(book.opened).toBe(1_700_000_000_000);
    expect(book.text).toBe(SAMPLE_BOOK_TEXT);
  });

  it("segments cleanly into multiple sentences and tappable words", () => {
    const paragraphs = SAMPLE_BOOK_TEXT.split(/\n\n+/);
    expect(paragraphs.length).toBeGreaterThanOrEqual(6);
    const words = paragraphs.flatMap((p) =>
      segmentParagraph(p).flatMap((s) => s.tokens.filter((t) => t.word).map((t) => t.text)),
    );
    expect(words.length).toBeGreaterThan(120);
    expect(words).toContain("lighthouse");
    expect(words).toContain("footprints");
  });
});
