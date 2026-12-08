import JSZip from "jszip";

export const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

export interface PageImage {
  name: string;
  blob: Blob;
}

/** Natural sort so page-2 comes before page-10. */
export function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

export function mimeFor(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return MIME[ext] ?? "application/octet-stream";
}

/** Pull every image out of a ZIP, skipping macOS metadata, in natural filename order. */
export async function imagesFromZip(data: Blob | ArrayBuffer | Uint8Array): Promise<PageImage[]> {
  const zip = await JSZip.loadAsync(data);
  const entries = Object.values(zip.files).filter((f) => {
    if (f.dir) return false;
    const base = f.name.split("/").pop() ?? "";
    return IMAGE_EXT.test(base) && !base.startsWith(".") && !f.name.startsWith("__MACOSX/");
  });
  entries.sort((a, b) => naturalCompare(a.name, b.name));
  return Promise.all(
    entries.map(async (f) => {
      const bytes = await f.async("uint8array");
      return { name: f.name, blob: new Blob([bytes as BlobPart], { type: mimeFor(f.name) }) };
    }),
  );
}

export type InputKind = "image" | "zip" | "epub" | "unsupported";

export function classify(file: { name: string; type?: string }): InputKind {
  const n = file.name.toLowerCase();
  if (n.endsWith(".epub")) return "epub";
  if (n.endsWith(".zip")) return "zip";
  if (IMAGE_EXT.test(n)) return "image";
  return "unsupported";
}

/** Indexes of images that are byte-for-byte copies of an earlier one in the list. */
export async function exactDuplicates(blobs: Blob[]): Promise<number[]> {
  const out: number[] = [];
  const kept: { size: number; bytes?: Promise<Uint8Array>; blob: Blob }[] = [];
  const bytesOf = (k: (typeof kept)[number]) => (k.bytes ??= k.blob.arrayBuffer().then((b) => new Uint8Array(b)));
  for (const [i, blob] of blobs.entries()) {
    // Empty files are not pages at all; OCR flags each one rather than calling it a copy.
    if (!blob.size) continue;
    const entry: (typeof kept)[number] = { size: blob.size, blob };
    let dup = false;
    for (const k of kept) {
      if (k.size !== blob.size) continue;
      const [a, b] = await Promise.all([bytesOf(k), bytesOf(entry)]);
      if (a.every((x, j) => x === b[j])) {
        dup = true;
        break;
      }
    }
    if (dup) out.push(i);
    else kept.push(entry);
  }
  return out;
}

/** Same words in the same order, ignoring case, punctuation and spacing. */
function wordsOf(text: string): string {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
}

/**
 * Pairs of neighbouring pages whose OCR text is the same: usually a page
 * captured twice (the page didn't turn) even when the images differ slightly.
 * Pages with only a few words (blank, a chapter number) are never matched.
 */
export function repeatedPages(texts: string[], minWords = 8): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 1; i < texts.length; i++) {
    const a = wordsOf(texts[i - 1]);
    if (a && a === wordsOf(texts[i]) && a.split(" ").length >= minWords) out.push([i - 1, i]);
  }
  return out;
}
