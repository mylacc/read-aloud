import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { extractEpub, resolvePath } from "../src/lib/epub";
import { makeEpub } from "./fixtures";

describe("resolvePath", () => {
  it("resolves relative hrefs and strips fragments", () => {
    expect(resolvePath("OEBPS/content.opf", "text/ch%201.xhtml#x")).toBe("OEBPS/text/ch 1.xhtml");
    expect(resolvePath("OEBPS/text/nav.xhtml", "../img/a.png")).toBe("OEBPS/img/a.png");
    expect(resolvePath("content.opf", "./a.xhtml")).toBe("a.xhtml");
  });
});

describe("extractEpub structured", () => {
  it("reads metadata, spine order and TOC titles", async () => {
    const r = await extractEpub(await makeEpub(), "structured");
    expect(r.title).toBe("Test Book");
    expect(r.author).toBe("Ada Writer");
    expect(r.chapters.map((c) => c.title)).toEqual(["Chapter One (nav)", "The Second"]);
    expect(r.emptyDocs).toBe(1); // the cover image page
  });

  it("produces clean paragraphs, headings, lists and tables", async () => {
    const r = await extractEpub(await makeEpub(), "structured");
    const ch1 = r.chapters[0].text;
    expect(ch1).toBe(
      ["Chapter One", "It was a bright cold day in April.", "Line one\nLine two", "• apples", "• pears", "a\tb"].join("\n\n"),
    );
    expect(r.chapters[1].text).toBe("The Second\n\nLoose paragraph with no p tag.\n\nSecond chapter text.");
    expect(r.text.startsWith("Test Book\nby Ada Writer\n\n\nChapter One")).toBe(true);
    expect(r.text).not.toContain("Non-linear note");
    expect(r.text).not.toContain("p{}");
  });

  it("falls back to the NCX for EPUB 2 books", async () => {
    const r = await extractEpub(await makeEpub({ ncxOnly: true }), "structured");
    expect(r.chapters[0].title).toBe("Chapter One (ncx)");
  });
});

describe("extractEpub raw", () => {
  it("keeps every spine document including non-linear ones", async () => {
    const r = await extractEpub(await makeEpub(), "raw");
    expect(r.text).toContain("Non-linear note.");
    expect(r.text).toContain("It was a bright cold day");
    expect(r.text.startsWith("Test Book")).toBe(false);
  });
});

describe("extractEpub errors", () => {
  it("rejects files that are not EPUBs", async () => {
    const zip = new JSZip();
    zip.file("hello.txt", "hi");
    await expect(extractEpub(await zip.generateAsync({ type: "uint8array" }), "raw")).rejects.toThrow(/Not an EPUB/);
  });

  it("rejects DRM-encrypted EPUBs", async () => {
    const zip = await JSZip.loadAsync(await makeEpub());
    zip.file(
      "META-INF/encryption.xml",
      `<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/></EncryptedData></encryption>`,
    );
    await expect(extractEpub(await zip.generateAsync({ type: "uint8array" }), "structured")).rejects.toThrow(/DRM/);
  });
});
