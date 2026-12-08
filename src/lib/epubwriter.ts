import JSZip from "jszip";
import { isTable } from "./cleanup";
import { BULLET, LIST_ITEM, listItems } from "./layout";

// Builds an EPUB 3 from the cleaned plain text, entirely in the browser.

export interface EpubSection {
  title: string;
  /** Paragraphs; "" marks a scene break. */
  paragraphs: string[];
}

export interface EpubOptions {
  title: string;
  author?: string;
  /** BCP 47 tag for dc:language. */
  language?: string;
  /** Fixed values make the output reproducible in tests. */
  identifier?: string;
  modified?: Date;
  /** Pictures for the "[Figure 3]" / "[Table 2]" marker paragraphs, keyed "Figure 3". */
  images?: Record<string, EpubImage>;
}

export interface EpubImage {
  /** PNG bytes. */
  data: Uint8Array;
  width: number;
  height: number;
}

const IMAGE_MARKER = /^\[((?:Figure|Table) \d+)\]$/;

const CHAPTER_WORD =
  /^(?:chapter|part|book|volume|prologue|epilogue|introduction|preface|foreword|afterword|interlude|appendix|acknowledg(?:e)?ments?|contents|dedication|author'?s note)\b/i;
const BARE_NUMBER = /^(?:\d{1,3}|[IVXLC]{1,7})\.?$/;
const SCENE_BREAK = /^(?:[*~#•·—-]\s*){1,5}$/;
const MAX_HEADING = 80;
/** A single untitled run of text longer than this is cut into sections. */
const SECTION_WORDS = 3000;

function words(s: string): number {
  return s.split(/\s+/).filter(Boolean).length;
}

function isHeading(para: string): boolean {
  if (para.includes("\n") || para.length > MAX_HEADING) return false;
  const t = para.trim();
  return CHAPTER_WORD.test(t) || BARE_NUMBER.test(t);
}

/** A short line with no sentence ending, used as the title of a chunk that follows a big break. */
function looksLikeTitle(para: string): boolean {
  const t = para.trim();
  return !t.includes("\n") && t.length <= MAX_HEADING && !/[.,;:!?"”’)\]]$/.test(t) && words(t) <= 10;
}

/**
 * Split cleaned text into chapters: at chapter-style headings ("Chapter 3", "Part II", "Prologue", "12"),
 * and at big breaks (two or more blank lines, which is how EPUB imports separate chapters).
 * Text with neither is cut into sections of about SECTION_WORDS words at paragraph boundaries.
 */
export function splitSections(text: string, bookTitle = ""): EpubSection[] {
  const chunks = text
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    // Tabs are table cells (a row can start or end with an empty one), so only spaces count as blank.
    .split(/\n *\n(?: *\n)+/)
    .map((c) =>
      c
        .split(/\n *\n/)
        .map((p) => p.replace(/^[ \n]+|[ \n]+$/g, ""))
        .filter(Boolean),
    )
    .filter((c) => c.length);

  const bigBreaks = chunks.length > 1;
  const sections: EpubSection[] = [];
  for (const paras of chunks) {
    let current: EpubSection | null = null;
    paras.forEach((p, i) => {
      const heading = isHeading(p) || (i === 0 && bigBreaks && looksLikeTitle(p) && paras.length > 1);
      if (heading) {
        current = { title: p.replace(/\s+/g, " "), paragraphs: [] };
        sections.push(current);
        return;
      }
      if (!current) {
        current = { title: "", paragraphs: [] };
        sections.push(current);
      }
      const sec: EpubSection = current;
      // "Chapter 3" followed by a short subtitle line becomes "Chapter 3: The Storm".
      const numbered = /^(?:chapter|part|book)\b/i.test(sec.title) || BARE_NUMBER.test(sec.title);
      if (!sec.paragraphs.length && numbered && i < paras.length - 1 && looksLikeTitle(p) && words(p) <= 8) {
        sec.title = `${sec.title}: ${p}`;
        return;
      }
      sec.paragraphs.push(SCENE_BREAK.test(p) ? "" : p);
    });
  }

  // A leading untitled chunk that only repeats the book title / "by Author" header adds nothing.
  if (sections.length > 1 && !sections[0].title) {
    const head = sections[0].paragraphs.join("\n").trim();
    if (head.split("\n").length <= 3 && (head.startsWith(bookTitle) || words(head) <= 12)) sections.shift();
  }

  const out: EpubSection[] = [];
  for (const s of sections) {
    if (s.title || words(s.paragraphs.join(" ")) <= SECTION_WORDS * 1.5) {
      out.push(s);
      continue;
    }
    let part: string[] = [];
    let count = 0;
    for (const p of s.paragraphs) {
      part.push(p);
      count += words(p);
      if (count >= SECTION_WORDS) {
        out.push({ title: "", paragraphs: part });
        part = [];
        count = 0;
      }
    }
    if (part.length) {
      // Fold a short tail into the previous section rather than leaving a stub.
      if (count < SECTION_WORDS / 3 && out.length && !out[out.length - 1].title) out[out.length - 1].paragraphs.push(...part);
      else out.push({ title: "", paragraphs: part });
    }
  }
  if (!out.length) out.push({ title: "", paragraphs: [] });
  let n = 0;
  for (const s of out) if (!s.title) s.title = out.length === 1 ? bookTitle || "Text" : `Section ${++n}`;
  return out;
}

export function escapeXml(s: string): string {
  return (
    s
      // Characters XML 1.0 does not allow at all (OCR output occasionally has stray control codes).
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
  );
}

function uuid(): string {
  // crypto.randomUUID needs a secure context, which the book server app (plain http on the LAN) is not.
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function xhtml(title: string, lang: string, body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${lang}" lang="${lang}">
<head>
<meta charset="UTF-8"/>
<title>${escapeXml(title)}</title>
<link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
${body}
</body>
</html>
`;
}

const NUMERIC = /^[-+−–(]?[$€£¥]?\d[\d.,:%]*\)?%?$/;

/** A tab-separated paragraph as a table. The first row is a header when it has words over a body with numbers. */
export function tableHtml(p: string): string {
  const rows = p.split("\n").map((l) => l.split("\t").map((c) => c.trim()));
  const cols = Math.max(...rows.map((r) => r.length));
  for (const r of rows) while (r.length < cols) r.push("");
  const body = rows.slice(1);
  // Years over a column of other numbers ("1921 1922 1923") are headings too.
  const year = (c: string) => /^(?:1[5-9]|20)\d\d$/.test(c);
  const label = (c: string, j: number) => c !== "" && (!NUMERIC.test(c) || (year(c) && !body.some((r) => year(r[j]))));
  const header = rows.length > 2 && rows[0].every(label) && body.some((r) => r.some((c) => NUMERIC.test(c)));
  const tr = (r: string[], tag: string) => `<tr>${r.map((c) => `<${tag}>${escapeXml(c)}</${tag}>`).join("")}</tr>`;
  const cells = (header ? body : rows).map((r) => tr(r, "td")).join("\n");
  return `<table>\n${header ? `<thead>${tr(rows[0], "th")}</thead>\n` : ""}<tbody>\n${cells}\n</tbody>\n</table>`;
}

export function imageFile(label: string): string {
  return `images/${label.toLowerCase().replace(/\s+/g, "-")}.png`;
}

/** A paragraph that is a list: one item per line, each starting with a bullet or number. */
function isList(p: string): boolean {
  const lines = p.split("\n");
  const item = listItems(lines);
  return item.every(Boolean) && (lines.length >= 2 || BULLET.test(lines[0]));
}

/** A list paragraph as <ul> (bullets) or <ol> (numbers and letters, starting where the book's does). */
export function listHtml(p: string): string {
  const lines = p.split("\n");
  const num = lines[0].match(/^\(?(\d{1,3})[.)]/);
  const tag = BULLET.test(lines[0]) || /^[*–-]\s/.test(lines[0]) ? "ul" : "ol";
  const letter = /^\(?[a-z][.)]/i.test(lines[0]) && !num;
  const attrs = tag === "ol" ? (letter ? ' type="a"' : num && num[1] !== "1" ? ` start="${num[1]}"` : "") : "";
  const items = lines.map((l) => `<li>${escapeXml(l.replace(LIST_ITEM, ""))}</li>`).join("\n");
  return `<${tag}${attrs}>\n${items}\n</${tag}>`;
}

/** A caption under a picture: "Figure 2. Rainfall by month", "Table 3: Prices", "Fig. 4". */
const CAPTION = /^(?:fig(?:ure)?\.?|table|chart|map|plate|diagram|illustration)\s*[\dIVXLC]+\b/i;

function paragraphsHtml(paras: string[], images: Record<string, EpubImage>, used: Set<string>): string {
  const out: string[] = [];
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i];
    const marker = IMAGE_MARKER.exec(p);
    const img = marker && images[marker[1]];
    if (marker && img) {
      used.add(marker[1]);
      // The book's own caption, when one follows, goes with the picture and describes it.
      const next = paras[i + 1];
      const caption = next && !next.includes("\n") && next.length <= 400 && CAPTION.test(next) ? next : "";
      if (caption) i++;
      out.push(
        `<figure><img src="${imageFile(marker[1])}" alt="${escapeXml(caption || marker[1])}" width="${img.width}" height="${img.height}"/>` +
          (caption ? `<figcaption>${escapeXml(caption)}</figcaption>` : "") +
          `</figure>`,
      );
    } else if (p === "") out.push(`<hr class="scene"/>`);
    else if (isTable(p)) out.push(tableHtml(p));
    else if (isList(p)) out.push(listHtml(p));
    else out.push(`<p>${p.split("\n").map(escapeXml).join("<br/>")}</p>`);
  }
  return out.join("\n");
}

const CSS = `body { margin: 0 5%; line-height: 1.5; }
h1 { text-align: center; margin: 2em 0 1em; }
p { margin: 0 0 0.8em; }
hr.scene { border: none; text-align: center; margin: 1.5em 0; }
hr.scene::after { content: "* * *"; }
.titlepage { text-align: center; margin-top: 30%; }
.titlepage .author { font-style: italic; margin-top: 1em; }
figure { margin: 1em 0; text-align: center; }
figure img { max-width: 100%; height: auto; }
figcaption { font-size: 0.9em; font-style: italic; margin-top: 0.4em; }
table { border-collapse: collapse; margin: 1em auto; font-size: 0.9em; }
th, td { border: 1px solid #999; padding: 0.2em 0.5em; text-align: left; vertical-align: top; }
`;

/** Build the EPUB file. Returns the zip bytes. */
export async function buildEpub(text: string, opts: EpubOptions): Promise<Uint8Array> {
  const title = opts.title.trim() || "Untitled";
  const author = opts.author?.trim() ?? "";
  const lang = opts.language || "en";
  const id = opts.identifier ?? `urn:uuid:${uuid()}`;
  const modified = (opts.modified ?? new Date()).toISOString().replace(/\.\d{3}Z$/, "Z");
  const sections = splitSections(text, title);
  const files = sections.map((_, i) => `chapter-${String(i + 1).padStart(3, "0")}.xhtml`);

  const zip = new JSZip();
  // The mimetype entry must come first and be stored uncompressed.
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`,
  );

  const images = opts.images ?? {};
  const used = new Set<string>();
  const chapters = sections.map(
    (s) => `<section epub:type="chapter">\n<h1>${escapeXml(s.title)}</h1>\n${paragraphsHtml(s.paragraphs, images, used)}\n</section>`,
  );
  const imageLabels = [...used];

  const manifest = [
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    `<item id="css" href="style.css" media-type="text/css"/>`,
    `<item id="titlepage" href="titlepage.xhtml" media-type="application/xhtml+xml"/>`,
    ...files.map((f, i) => `<item id="ch${i + 1}" href="${f}" media-type="application/xhtml+xml"/>`),
    ...imageLabels.map((l, i) => `<item id="img${i + 1}" href="${imageFile(l)}" media-type="image/png"/>`),
  ];
  const spine = [`<itemref idref="titlepage"/>`, ...files.map((_, i) => `<itemref idref="ch${i + 1}"/>`)];
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="${lang}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXml(id)}</dc:identifier>
    <dc:title>${escapeXml(title)}</dc:title>
    <dc:language>${lang}</dc:language>
${author ? `    <dc:creator>${escapeXml(author)}</dc:creator>\n` : ""}    <meta property="dcterms:modified">${modified}</meta>
  </metadata>
  <manifest>
    ${manifest.join("\n    ")}
  </manifest>
  <spine>
    ${spine.join("\n    ")}
  </spine>
</package>
`,
  );

  zip.file("OEBPS/style.css", CSS);
  zip.file(
    "OEBPS/nav.xhtml",
    xhtml(
      title,
      lang,
      `<nav epub:type="toc" id="toc">
<h1>Contents</h1>
<ol>
${sections.map((s, i) => `<li><a href="${files[i]}">${escapeXml(s.title)}</a></li>`).join("\n")}
</ol>
</nav>
<nav epub:type="landmarks" hidden="">
<ol>
<li><a epub:type="titlepage" href="titlepage.xhtml">Title page</a></li>
<li><a epub:type="bodymatter" href="${files[0]}">Start</a></li>
</ol>
</nav>`,
    ),
  );
  zip.file(
    "OEBPS/titlepage.xhtml",
    xhtml(
      title,
      lang,
      `<section class="titlepage" epub:type="titlepage">
<h1>${escapeXml(title)}</h1>
${author ? `<p class="author">${escapeXml(author)}</p>` : ""}
</section>`,
    ),
  );
  sections.forEach((s, i) => zip.file(`OEBPS/${files[i]}`, xhtml(s.title, lang, chapters[i])));
  // PNGs are already compressed.
  for (const l of imageLabels) zip.file(`OEBPS/${imageFile(l)}`, images[l].data, { compression: "STORE" });

  return zip.generateAsync({
    type: "uint8array",
    mimeType: "application/epub+zip",
    compression: "DEFLATE",
    compressionOptions: { level: 9 },
  });
}

/** Map a Tesseract language code to a BCP 47 tag. */
export function ocrLangToBcp47(code: string | undefined): string {
  const map: Record<string, string> = {
    eng: "en", deu: "de", fra: "fr", spa: "es", ita: "it", por: "pt", nld: "nl", swe: "sv", pol: "pl",
    rus: "ru", ukr: "uk", tur: "tr", ara: "ar", hin: "hi", jpn: "ja", kor: "ko", chi_sim: "zh-Hans",
  };
  return (code && map[code]) || "en";
}
