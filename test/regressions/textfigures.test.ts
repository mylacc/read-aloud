// @vitest-environment jsdom
// Regression tests for keeping charts/pictures in imported text books and filtering
// repeated reading-app toolbars and nested table/chart regions.
import { afterEach, describe, expect, it, vi } from "vitest";
import { figureLabel, keptFigures } from "../../src/lib/bookfigures";
import { exportBook, getBook, importBook, saveBook, type Book } from "../../src/lib/library";
import { figureElement } from "../../src/figureview";
import { dropMarkers, pageFurniture, withoutNested } from "../../src/lib/figures";

const png = (s: string) => new Blob([s], { type: "image/png" });
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

describe("text books show their charts and pictures", () => {
  it("the importer keeps the picture of every marker still in the text, in reading order", () => {
    const text = "Intro.\n\n[Figure 2]\n\nMiddle.\n\n[Table 1]\n\n[Figure 1]\n\nA line about [Figure 3] in a sentence.";
    const assets = new Map([
      ["Figure 1", { image: png("f1"), width: 10, height: 5 }],
      ["Figure 2", { image: png("f2"), width: 20, height: 5 }],
      ["Figure 3", { image: png("f3"), width: 30, height: 5 }],
      ["Table 1", { image: png("t1"), width: 40, height: 5 }],
      ["Figure 4", { image: png("f4"), width: 50, height: 5 }], // edited out of the text before saving
    ]);
    const kept = keptFigures(text, assets);
    expect(kept.map((f) => f.label)).toEqual(["Figure 2", "Table 1", "Figure 1"]);
    expect(kept[0]).toMatchObject({ width: 20, height: 5 });
    expect(figureLabel(" [Figure 12] ")).toBe("Figure 12");
    expect(figureLabel("[Figure]")).toBeNull();
    expect(figureLabel("See [Figure 2].")).toBeNull();
  });

  it("the reader shows a picture, never the marker text, and hides a marker with no picture", () => {
    const shown = figureElement({ label: "Figure 10", src: "/api/books/b1/figures/1", width: 300, height: 200 }, "Figure 10", 7);
    const img = shown.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("/api/books/b1/figures/1");
    expect([img.width, img.height]).toEqual([300, 200]);
    expect(shown.dataset.para).toBe("7");
    expect(shown.hidden).toBe(false);
    expect(shown.textContent).toBe("");

    const missing = figureElement(undefined, "Figure 11", 8);
    expect(missing.hidden).toBe(true);
    expect(missing.textContent).toBe("");
    expect(missing.dataset.para).toBe("8");
  });

  it("saving to the book server uploads the pictures before the book, and loading points at them", async () => {
    const calls: { url: string; body?: unknown }[] = [];
    let stored: Book | undefined;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body });
      if (url === "/api/health") return ok({ ok: true, api: 4 });
      const m = url.match(/figures\/(\d+)$/);
      if (m) return ok({ src: `/api/books/tb1/figures/${m[1]}` });
      if (url === "/api/books/tb1" && init?.method === "PUT") {
        stored = JSON.parse(init.body as string);
        return ok({ ok: true });
      }
      if (url === "/api/books/tb1") return ok(stored);
      return new Response("{}", { status: 404 });
    });
    const book: Book = {
      id: "tb1",
      title: "Charts",
      kind: "text",
      created: 1,
      opened: 1,
      position: 0,
      where: "server",
      text: "Before.\n\n[Figure 1]\n\nAfter.\n\n[Figure 2]",
      figures: [
        { label: "Figure 1", image: png("one"), width: 10, height: 10 },
        { label: "Figure 2", image: png("two"), width: 20, height: 10 },
      ],
    };
    await saveBook(book);
    const order = calls.map((c) => c.url).filter((u) => u !== "/api/health");
    expect(order).toEqual(["/api/books/tb1/figures/1", "/api/books/tb1/figures/2", "/api/books/tb1"]);
    // Images travel on their own: the stored book lists only labels and sizes.
    expect(stored?.figures).toEqual([
      { label: "Figure 1", width: 10, height: 10 },
      { label: "Figure 2", width: 20, height: 10 },
    ]);

    // A save that changes nothing about the pictures does not send them again.
    calls.length = 0;
    await saveBook(book);
    expect(calls.filter((c) => c.url.includes("/figures/"))).toEqual([]);

    vi.stubGlobal("fetch", async (url: string) => (url === "/api/health" ? ok({ ok: true, api: 4 }) : ok(stored)));
    const loaded = await getBook("tb1");
    expect(loaded?.figures?.map((f) => f.src)).toEqual([`/api/books/tb1/figures/1?v=${stored?.version}`, `/api/books/tb1/figures/2?v=${stored?.version}`]);
  });

  it("an old book server that can't keep pictures stops the save with a clear message, before sending anything", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      return ok({ ok: true, api: 3 });
    });
    const book: Book = {
      id: "tb2",
      title: "Charts",
      kind: "text",
      created: 1,
      opened: 1,
      position: 0,
      where: "server",
      text: "[Figure 1]",
      figures: [{ label: "Figure 1", image: png("one"), width: 10, height: 10 }],
    };
    await expect(saveBook(book)).rejects.toThrow(/Restart the book server/);
    expect(calls).toEqual(["/api/health"]);
  });

  it("export and import carry the pictures", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.startsWith("data:")) return new Response(await (await fetch_data(url)).arrayBuffer());
      return ok({ ok: true, api: 4, src: url });
    });
    const book: Book = {
      id: "tb3",
      title: "Charts",
      kind: "text",
      created: 1,
      opened: 1,
      position: 0,
      where: "server",
      base: "3/0/0",
      text: "[Figure 1]",
      figures: [{ label: "Figure 1", image: png("one"), width: 10, height: 10 }],
    };
    const file = await exportBook(book);
    const data = JSON.parse(await file.text());
    expect(data.base).toBeUndefined();
    expect(data.figures[0]).toMatchObject({ label: "Figure 1", width: 10, height: 10 });
    expect(data.figures[0].image).toMatch(/^data:image\/png;base64,/);
    const back = await importBook(file);
    expect(back.figures?.[0].label).toBe("Figure 1");
    expect(await back.figures?.[0].image?.text()).toBe("one");
  });
});

/** jsdom's fetch can't read data: URLs; decode them by hand. */
async function fetch_data(url: string): Promise<Blob> {
  const [head, b64] = url.split(",");
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new Blob([bytes], { type: head.slice(5).split(";")[0] });
}

describe("a reading app's toolbars captured with every page are not pictures", () => {
  // Typical top navigation bar and bottom progress slider boxes on 2248x1348 browser captures.
  const toolbar = { x0: 24, y0: 4, x1: 2236, y1: 196 };
  const slider = { x0: 24, y0: 1124, x1: 2056, y1: 1316 };
  const page = (...boxes: { x0: number; y0: number; x1: number; y1: number }[]) => ({ width: 2248, height: 1348, figures: boxes.map((box) => ({ box })) });

  it("drops the bar and slider on every page and keeps the book's own chart", () => {
    const chart = { x0: 300, y0: 420, x1: 1900, y1: 1050 };
    const pages = [page(toolbar, slider), page(toolbar, { ...slider, y0: 1103 }), page(toolbar, chart, slider), page(toolbar, slider), page(toolbar, slider)];
    const furniture = pageFurniture(pages);
    expect([...furniture].sort()).toEqual(["0:0", "0:1", "1:0", "1:1", "2:0", "2:2", "3:0", "3:1", "4:0", "4:1"]);
    expect(furniture.has("2:1")).toBe(false);
  });

  it("keeps a chart that happens to fill the same spot on two pages, and judges nothing in a two-page import", () => {
    const chart = { x0: 300, y0: 420, x1: 1900, y1: 1050 };
    expect(pageFurniture([page(chart), page(chart), page(), page(), page()]).size).toBe(0);
    expect(pageFurniture([page(toolbar), page(toolbar)]).size).toBe(0);
  });

  it("a table read from a chart's rows is part of the chart, not a second picture", () => {
    const chart = { kind: "figure", box: { x0: 592, y0: 422, x1: 1658, y1: 1178 } };
    const t1 = { kind: "table", box: { x0: 809.5, y0: 496.5, x1: 1661, y1: 1182 } };
    const t2 = { kind: "table", box: { x0: 663, y0: 534, x1: 834, y1: 1182 } };
    expect(withoutNested([chart, t1, t2])).toEqual([chart]);
    // Side by side, or a small picture beside a table, both stay; so does a picture inside a table.
    const photo = { kind: "figure", box: { x0: 100, y0: 100, x1: 400, y1: 300 } };
    const table = { kind: "table", box: { x0: 450, y0: 100, x1: 900, y1: 300 } };
    const big = { kind: "table", box: { x0: 0, y0: 0, x1: 1000, y1: 1000 } };
    expect(withoutNested([photo, table])).toEqual([photo, table]);
    expect(withoutNested([big, photo])).toEqual([big, photo]);
  });

  it("takes the dropped markers' paragraphs out of the page text, numbering the rest", () => {
    const text = "[Figure]\n\nFirst paragraph of the page.\n\n[Figure]\n\nMore text.\n\n[Figure]";
    expect(dropMarkers(text, (k) => k !== 1)).toBe("First paragraph of the page.\n\n[Figure]\n\nMore text.");
  });
});
