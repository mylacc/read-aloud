import { bubbleText } from "./bubbles";
import type { Book } from "./library";
import { speakable } from "./speech";

// Plain text and EPUB downloads of a saved reader book (the book list's .txt / .epub buttons).

/**
 * The book's text. Page books use what OCR read: one paragraph per bubble (a
 * paragraph on a book page), in reading order. Comic lettering is put in
 * normal case, the way the reader speaks it.
 */
export function bookText(b: Book): string {
  if (b.kind === "text") return b.text ?? "";
  const paras: string[] = [];
  for (const p of b.pages ?? [])
    for (const bubble of p.bubbles) {
      const t = bubbleText(bubble).trim();
      if (t) paras.push(b.comic ? speakable(t) : t);
    }
  return paras.join("\n\n") + (paras.length ? "\n" : "");
}

/** A file name from the book title, with the given extension. */
export function bookFileName(title: string, ext: string): string {
  return (title.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "book") + ext;
}

export function bookTxt(b: Book): Blob {
  return new Blob([bookText(b)], { type: "text/plain;charset=utf-8" });
}

export async function bookEpub(b: Book): Promise<Blob> {
  const { buildEpub } = await import("./epubwriter");
  const bytes = await buildEpub(bookText(b), { title: b.title });
  return new Blob([bytes as BlobPart], { type: "application/epub+zip" });
}
