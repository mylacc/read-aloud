import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { buildEpub, escapeXml, listHtml, splitSections, tableHtml } from "../src/lib/epubwriter";
import { extractEpub } from "../src/lib/epub";

const words = (n: number, w = "word") => Array.from({ length: n }, () => w).join(" ");

describe("splitSections", () => {
  it("splits at chapter headings and folds a short subtitle into the title", () => {
    const s = splitSections("Chapter 1\n\nThe Storm\n\nIt rained.\n\n* * *\n\nLater.\n\nChapter 2\n\nSun at last.", "Book");
    expect(s.map((x) => x.title)).toEqual(["Chapter 1: The Storm", "Chapter 2"]);
    expect(s[0].paragraphs).toEqual(["It rained.", "", "Later."]);
  });

  it("splits at big breaks and drops a leading title/author header", () => {
    const s = splitSections("My Book\nby Ann\n\n\nOne\n\nFirst text.\n\n\nTwo\n\nSecond text.", "My Book");
    expect(s.map((x) => x.title)).toEqual(["One", "Two"]);
  });

  it("cuts long unstructured text into sections", () => {
    const text = Array.from({ length: 40 }, () => words(200) + ".").join("\n\n");
    const s = splitSections(text, "Plain");
    expect(s.length).toBe(3);
    expect(s.map((x) => x.title)).toEqual(["Section 1", "Section 2", "Section 3"]);
  });

  it("keeps short text as one section named after the book", () => {
    expect(splitSections("Just a little text.", "Tiny")).toEqual([{ title: "Tiny", paragraphs: ["Just a little text."] }]);
  });
});

describe("buildEpub", () => {
  it("writes a well-formed EPUB 3 that round-trips through the importer", async () => {
    const bytes = await buildEpub("Chapter 1\n\nTom & Jerry <run>.\u0007\n\nChapter 2\n\nÜber “quotes”.", {
      title: "Cats & Mice",
      author: "Ann Writer",
      identifier: "urn:uuid:00000000-0000-4000-8000-000000000000",
      modified: new Date("2026-10-13T12:00:00.123Z"),
    });
    const zip = await JSZip.loadAsync(bytes);
    const names = Object.keys(zip.files);
    expect(names[0]).toBe("mimetype");
    expect(await zip.file("mimetype")!.async("string")).toBe("application/epub+zip");
    // Stored, not deflated: bytes 30.. of the zip spell the mimetype in plain text.
    expect(new TextDecoder().decode(bytes.slice(30, 38 + 20))).toBe("mimetypeapplication/epub+zip");

    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    expect(opf).toContain("<dc:title>Cats &amp; Mice</dc:title>");
    expect(opf).toContain('<meta property="dcterms:modified">2026-10-13T12:00:00Z</meta>');
    expect(opf).toContain('properties="nav"');

    for (const name of names.filter((n) => n.endsWith(".xhtml") || n.endsWith(".opf") || n.endsWith(".xml"))) {
      const doc = new DOMParser().parseFromString(await zip.file(name)!.async("string"), "application/xml");
      expect(doc.getElementsByTagName("parsererror").length, name).toBe(0);
    }

    const r = await extractEpub(new File([bytes as BlobPart], "out.epub"), "structured");
    expect(r.title).toBe("Cats & Mice");
    expect(r.author).toBe("Ann Writer");
    // The title page comes first in the spine, then one document per chapter.
    expect(r.chapters.map((c) => c.title)).toEqual(["Cats & Mice", "Chapter 1", "Chapter 2"]);
    expect(r.chapters[0].text).toBe("Cats & Mice\n\nAnn Writer");
    expect(r.chapters[1].text).toBe("Chapter 1\n\nTom & Jerry <run>.");
    expect(r.chapters[2].text).toBe("Chapter 2\n\nÜber “quotes”.");
  });

  it("writes tables and pictures, with the book's caption, and lists images in the manifest", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const text = "Chapter 1\n\nIntro.\n\nFarm\tYield\nMiller\t120\nHansen\t95\n\n[Figure 1]\n\nFigure 2. Rainfall by month.\n\n[Figure 9]\n\nEnd.";
    const bytes = await buildEpub(text, { title: "T", images: { "Figure 1": { data: png, width: 300, height: 200 }, "Table 4": { data: png, width: 1, height: 1 } } });
    const zip = await JSZip.loadAsync(bytes);
    const ch = await zip.file("OEBPS/chapter-001.xhtml")!.async("string");
    expect(ch).toContain("<thead><tr><th>Farm</th><th>Yield</th></tr></thead>");
    expect(ch).toContain("<tr><td>Miller</td><td>120</td></tr>");
    expect(ch).toContain(
      '<figure><img src="images/figure-1.png" alt="Figure 2. Rainfall by month." width="300" height="200"/><figcaption>Figure 2. Rainfall by month.</figcaption></figure>',
    );
    // A marker with no picture stays as text; an unused picture is left out.
    expect(ch).toContain("<p>[Figure 9]</p>");
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    expect(opf).toContain('<item id="img1" href="images/figure-1.png" media-type="image/png"/>');
    expect(opf).not.toContain("table-4");
    expect(zip.file("OEBPS/images/figure-1.png")).not.toBeNull();
    const doc = new DOMParser().parseFromString(ch, "application/xml");
    expect(doc.getElementsByTagName("parsererror").length).toBe(0);
  });

  it("keeps a table row's empty first cell in its column", () => {
    const [sec] = splitSections("Intro.\n\nA\tB\tC\n\tx\t\n1\t2\t3");
    expect(sec.paragraphs[1]).toBe("A\tB\tC\n\tx\t\n1\t2\t3");
  });

  it("writes bulleted and numbered lists", () => {
    expect(listHtml("• One\n• Two & three")).toBe("<ul>\n<li>One</li>\n<li>Two &amp; three</li>\n</ul>");
    expect(listHtml("3. Mix\n4. Bake")).toBe('<ol start="3">\n<li>Mix</li>\n<li>Bake</li>\n</ol>');
    expect(listHtml("a) Mix\nb) Bake")).toBe('<ol type="a">\n<li>Mix</li>\n<li>Bake</li>\n</ol>');
  });

  it("takes a row of words or years over numbers as the header", () => {
    expect(tableHtml("Farm\t1921\t1922\nMiller\t120\t135\nHansen\t95\t110")).toContain("<thead><tr><th>Farm</th><th>1921</th><th>1922</th></tr></thead>");
    expect(tableHtml("Ann\t1\nBob\t2\nCy\t3")).not.toContain("<thead>");
  });

  it("escapes markup and strips characters XML forbids", () => {
    expect(escapeXml('a<b>&"\u0001')).toBe("a&lt;b&gt;&amp;&quot;");
  });
});
