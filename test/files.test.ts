import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { classify, imagesFromZip } from "../src/lib/files";

describe("imagesFromZip", () => {
  it("returns images in natural order and skips junk", async () => {
    const zip = new JSZip();
    for (const n of ["page-10.png", "page-2.png", "page-1.jpg", "notes.txt", "__MACOSX/page-1.png", "sub/.hidden.png"]) {
      zip.file(n, new Uint8Array([1, 2, 3]));
    }
    const imgs = await imagesFromZip(await zip.generateAsync({ type: "uint8array" }));
    expect(imgs.map((i) => i.name)).toEqual(["page-1.jpg", "page-2.png", "page-10.png"]);
    expect(imgs[0].blob.type).toBe("image/jpeg");
  });
});

describe("classify", () => {
  it("sorts inputs by extension", () => {
    expect(classify({ name: "a.EPUB" })).toBe("epub");
    expect(classify({ name: "caps.zip" })).toBe("zip");
    expect(classify({ name: "x.webp" })).toBe("image");
    expect(classify({ name: "x.pdf" })).toBe("unsupported");
  });
});

describe("exactDuplicates with empty files", () => {
  it("does not call a second empty file a copy (OCR flags each one instead)", async () => {
    const { exactDuplicates } = await import("../src/lib/files");
    const empty = () => new Blob([], { type: "image/png" });
    expect(await exactDuplicates([new Blob(["a"]), empty(), empty(), new Blob(["a"])])).toEqual([3]);
  });
});

describe("imagesFromZip with a capture that starts part way in", () => {
  it("keeps page order when the numbers start at 9", async () => {
    const zip = new JSZip();
    for (const n of [12, 9, 10, 11]) zip.file(`page-${String(n).padStart(4, "0")}.png`, `p${n}`);
    const imgs = await imagesFromZip(await zip.generateAsync({ type: "uint8array" }));
    expect(imgs.map((i) => i.name)).toEqual(["page-0009.png", "page-0010.png", "page-0011.png", "page-0012.png"]);
  });
});
