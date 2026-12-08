import { describe, expect, it } from "vitest";
import { segmentParagraph, tokenize } from "../src/lib/segment";
import { speakable } from "../src/lib/speech";

describe("tokenize", () => {
  it("keeps contractions and hyphenated words as one tappable word", () => {
    const words = tokenize("Don't stop, well-known cat's toy.").filter((t) => t.word).map((t) => t.text);
    expect(words).toEqual(["Don't", "stop", "well-known", "cat's", "toy"]);
  });

  it("round-trips the original text", () => {
    const s = "“Hello,” she said — twice!";
    expect(tokenize(s).map((t) => t.text).join("")).toBe(s);
  });
});

describe("segmentParagraph", () => {
  it("splits sentences", () => {
    expect(segmentParagraph("The cat sat. Then it ran! Why?").map((s) => s.text)).toEqual(["The cat sat.", "Then it ran!", "Why?"]);
  });
});

describe("speakable", () => {
  it("turns comic all-caps into normal case", () => {
    expect(speakable("WHERE ARE WE GOING? I DON'T KNOW.")).toBe("Where are we going? I don't know.");
    expect(speakable("Normal text with NASA in it")).toBe("Normal text with NASA in it");
  });
});
