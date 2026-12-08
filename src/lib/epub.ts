import JSZip from "jszip";

export type EpubMode = "structured" | "raw";

export interface EpubChapter {
  title: string;
  href: string;
  text: string;
}

export interface EpubResult {
  title: string;
  author: string;
  chapters: EpubChapter[];
  text: string;
  /** Spine documents with no text at all (cover pages, image-only pages). */
  emptyDocs: number;
}

const SKIP_TAGS = new Set(["script", "style", "head", "title", "svg", "math", "object", "iframe", "noscript"]);
const HEADING = /^h[1-6]$/;
const LEAF_BLOCKS = new Set(["p", "pre", "dt", "dd", "figcaption", "caption", "address", "summary"]);
const CONTAINERS = new Set([
  "body", "div", "section", "article", "main", "header", "footer", "aside", "nav", "blockquote",
  "figure", "ul", "ol", "dl", "li", "table", "thead", "tbody", "tfoot", "details", "hgroup", "center",
]);

function localName(el: Element): string {
  return (el.localName || el.nodeName).toLowerCase();
}

function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i + 1);
}

/** Resolve an href relative to a base file path inside the zip. */
export function resolvePath(base: string, href: string): string {
  const clean = decodeURIComponent(href.split("#")[0]);
  const parts = (dirname(base) + clean).split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "..") out.pop();
    else if (p !== "." && p !== "") out.push(p);
  }
  return out.join("/");
}

function parseXml(text: string): Document {
  return new DOMParser().parseFromString(text, "application/xml");
}

function parseXhtml(text: string): Document {
  const doc = new DOMParser().parseFromString(text, "application/xhtml+xml");
  // Many EPUBs ship slightly broken XHTML; fall back to the forgiving HTML parser.
  if (doc.getElementsByTagName("parsererror").length) {
    return new DOMParser().parseFromString(text, "text/html");
  }
  return doc;
}

function byLocalName(root: Document | Element, name: string): Element[] {
  return Array.from(root.getElementsByTagName("*")).filter((e) => localName(e) === name);
}

const BR = "\u0000";

/** Text of an element with inline whitespace collapsed and <br> kept as a newline. */
function inlineText(el: Element): string {
  let out = "";
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      out += node.nodeValue ?? "";
      return;
    }
    if (node.nodeType !== 1) return;
    const e = node as Element;
    const tag = localName(e);
    if (SKIP_TAGS.has(tag)) return;
    if (tag === "br") {
      out += BR;
      return;
    }
    if (tag === "img") {
      const alt = e.getAttribute("alt")?.trim();
      // Drop-cap images usually carry the letter as alt text.
      if (alt && alt.length <= 2) out += alt;
      return;
    }
    e.childNodes.forEach(walk);
  };
  walk(el);
  return out
    .replace(/\s+/g, " ")
    .split(BR)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

function hasBlockChild(el: Element): boolean {
  for (const c of Array.from(el.children)) {
    const t = localName(c);
    if (HEADING.test(t) || LEAF_BLOCKS.has(t) || CONTAINERS.has(t) || t === "tr" || t === "hr") return true;
  }
  return false;
}

interface Block {
  kind: "heading" | "para";
  text: string;
}

function collectBlocks(el: Element, out: Block[], listDepth = 0): void {
  const tag = localName(el);
  if (SKIP_TAGS.has(tag)) return;
  if (HEADING.test(tag)) {
    const t = inlineText(el);
    if (t) out.push({ kind: "heading", text: t.replace(/\n/g, " ") });
    return;
  }
  if (tag === "tr") {
    const cells = Array.from(el.children).map((c) => inlineText(c).replace(/\n/g, " "));
    const row = cells.filter(Boolean).join("\t");
    if (row) out.push({ kind: "para", text: row });
    return;
  }
  if (tag === "li" && !hasBlockChild(el)) {
    const t = inlineText(el);
    if (t) out.push({ kind: "para", text: "  ".repeat(Math.max(0, listDepth - 1)) + "• " + t });
    return;
  }
  if (LEAF_BLOCKS.has(tag) || !hasBlockChild(el)) {
    const t = inlineText(el);
    if (t) out.push({ kind: "para", text: t });
    return;
  }
  const depth = tag === "ul" || tag === "ol" ? listDepth + 1 : listDepth;
  // Text sitting directly in a container next to block children.
  let loose = "";
  const flush = () => {
    const t = loose.replace(/\s+/g, " ").trim();
    if (t) out.push({ kind: "para", text: t });
    loose = "";
  };
  el.childNodes.forEach((node) => {
    if (node.nodeType === 3) loose += node.nodeValue ?? "";
    else if (node.nodeType === 1) {
      const child = node as Element;
      const ct = localName(child);
      if (HEADING.test(ct) || LEAF_BLOCKS.has(ct) || CONTAINERS.has(ct) || ct === "tr") {
        flush();
        collectBlocks(child, out, depth);
      } else if (ct !== "hr") {
        loose += inlineText(child) + " ";
      }
    }
  });
  flush();
}

function bodyOf(doc: Document): Element | null {
  return byLocalName(doc, "body")[0] ?? doc.documentElement;
}

export function structuredText(doc: Document): { text: string; firstHeading: string } {
  const body = bodyOf(doc);
  if (!body) return { text: "", firstHeading: "" };
  const blocks: Block[] = [];
  collectBlocks(body, blocks);
  const firstHeading = blocks.find((b) => b.kind === "heading")?.text ?? "";
  return { text: blocks.map((b) => b.text).join("\n\n"), firstHeading };
}

export function rawText(doc: Document): string {
  const body = bodyOf(doc);
  if (!body) return "";
  return (body.textContent ?? "")
    .split("\n")
    .map((l) => l.replace(/[ \t ]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function readTocTitles(zip: JSZip, opfPath: string, opf: Document): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const items = byLocalName(opf, "item");
  const add = (base: string, href: string | null, label: string) => {
    if (!href || !label) return;
    const key = resolvePath(base, href);
    if (!titles.has(key)) titles.set(key, label.replace(/\s+/g, " ").trim());
  };

  // EPUB 3 navigation document.
  const navItem = items.find((i) => (i.getAttribute("properties") ?? "").split(/\s+/).includes("nav"));
  if (navItem) {
    const navPath = resolvePath(opfPath, navItem.getAttribute("href") ?? "");
    const navText = await zip.file(navPath)?.async("string");
    if (navText) {
      const nav = parseXhtml(navText);
      const tocNav =
        byLocalName(nav, "nav").find((n) => (n.getAttribute("epub:type") ?? n.getAttribute("type")) === "toc") ??
        byLocalName(nav, "nav")[0];
      if (tocNav) for (const a of byLocalName(tocNav, "a")) add(navPath, a.getAttribute("href"), a.textContent ?? "");
    }
  }

  // EPUB 2 NCX.
  const spine = byLocalName(opf, "spine")[0];
  const ncxId = spine?.getAttribute("toc");
  const ncxItem =
    items.find((i) => i.getAttribute("id") === ncxId) ??
    items.find((i) => i.getAttribute("media-type") === "application/x-dtbncx+xml");
  if (ncxItem) {
    const ncxPath = resolvePath(opfPath, ncxItem.getAttribute("href") ?? "");
    const ncxText = await zip.file(ncxPath)?.async("string");
    if (ncxText) {
      const ncx = parseXml(ncxText);
      for (const np of byLocalName(ncx, "navpoint")) {
        const label = byLocalName(np, "text")[0]?.textContent ?? "";
        add(ncxPath, byLocalName(np, "content")[0]?.getAttribute("src") ?? null, label);
      }
    }
  }
  return titles;
}

/** Extract the text of an EPUB (2 or 3) in reading (spine) order. No OCR involved. */
export async function extractEpub(data: Blob | ArrayBuffer | Uint8Array, mode: EpubMode): Promise<EpubResult> {
  const zip = await JSZip.loadAsync(data);
  const container = await zip.file("META-INF/container.xml")?.async("string");
  if (!container) throw new Error("Not an EPUB: META-INF/container.xml is missing.");
  const opfPath = byLocalName(parseXml(container), "rootfile")[0]?.getAttribute("full-path");
  if (!opfPath) throw new Error("EPUB container does not name a package file.");
  const opfText = await zip.file(opfPath)?.async("string");
  if (!opfText) throw new Error(`EPUB package file ${opfPath} is missing.`);
  const opf = parseXml(opfText);

  if (byLocalName(opf, "encryption").length || zip.file("META-INF/encryption.xml")) {
    const enc = await zip.file("META-INF/encryption.xml")?.async("string");
    // Font obfuscation is common and harmless; anything else means DRM.
    if (enc && /EncryptedData/.test(enc) && !/obfuscation|font/i.test(enc)) {
      throw new Error("This EPUB is DRM-protected. Only DRM-free EPUBs can be read directly.");
    }
  }

  const title = byLocalName(opf, "title")[0]?.textContent?.trim() ?? "";
  const author = byLocalName(opf, "creator")
    .map((c) => c.textContent?.trim())
    .filter(Boolean)
    .join(", ");

  const manifest = new Map<string, { href: string; type: string }>();
  for (const item of byLocalName(opf, "item")) {
    const id = item.getAttribute("id");
    const href = item.getAttribute("href");
    if (id && href) manifest.set(id, { href: resolvePath(opfPath, href), type: item.getAttribute("media-type") ?? "" });
  }

  const tocTitles = mode === "structured" ? await readTocTitles(zip, opfPath, opf) : new Map<string, string>();
  const chapters: EpubChapter[] = [];
  let emptyDocs = 0;

  for (const ref of byLocalName(opf, "itemref")) {
    const item = manifest.get(ref.getAttribute("idref") ?? "");
    if (!item) continue;
    if (mode === "structured" && ref.getAttribute("linear") === "no") continue;
    if (!/html|xml/.test(item.type) && !/\.x?html?$/i.test(item.href)) continue;
    const src = await zip.file(item.href)?.async("string");
    if (src == null) continue;
    const doc = parseXhtml(src);
    let text: string;
    let heading = "";
    if (mode === "structured") {
      const s = structuredText(doc);
      text = s.text;
      heading = s.firstHeading;
    } else {
      text = rawText(doc);
    }
    if (!text.trim()) {
      emptyDocs++;
      continue;
    }
    const tocTitle = tocTitles.get(item.href);
    // Keep the chapter title in the text when the document itself has no heading.
    if (mode === "structured" && tocTitle && !heading) text = `${tocTitle}\n\n${text}`;
    chapters.push({ title: tocTitle ?? heading, href: item.href, text });
  }

  let text: string;
  if (mode === "structured") {
    const header = [title, author && `by ${author}`].filter(Boolean).join("\n");
    text = [header, ...chapters.map((c) => c.text)].filter(Boolean).join("\n\n\n");
  } else {
    text = chapters.map((c) => c.text).join("\n\n");
  }
  return { title, author, chapters, text, emptyDocs };
}
