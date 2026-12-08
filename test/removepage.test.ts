import { describe, expect, it } from "vitest";
import { currentLoc, positionAfterRemoval } from "../src/lib/removepage";
import { computeStats } from "../src/lib/readingstats";
import type { ReadingEvent } from "../src/lib/readinglog";
import { exactDuplicates, repeatedPages } from "../src/lib/files";

describe("currentLoc", () => {
  const removals = [{ index: 2, at: 100 }];
  it("moves later pages up and drops the deleted page for events before the delete", () => {
    expect(currentLoc(1, 50, removals)).toBe(1);
    expect(currentLoc(2, 50, removals)).toBeNull();
    expect(currentLoc(3, 50, removals)).toBe(2);
  });
  it("leaves events after the delete alone", () => {
    expect(currentLoc(2, 150, removals)).toBe(2);
  });
  it("applies several deletes in the order they happened", () => {
    // Pages 0..5. Delete page 1 (old 1), then page 3 (which was old page 4).
    const two = [{ index: 3, at: 200 }, { index: 1, at: 100 }];
    expect([0, 1, 2, 3, 4, 5].map((l) => currentLoc(l, 0, two))).toEqual([0, null, 1, 2, null, 3]);
    // Read between the deletes: numbered after the first one.
    expect([0, 1, 2, 3, 4].map((l) => currentLoc(l, 150, two))).toEqual([0, 1, 2, null, 3]);
  });
});

describe("positionAfterRemoval", () => {
  it("keeps the reader on the same page, or the one that took the deleted page's place", () => {
    expect(positionAfterRemoval(5, 2, 9)).toBe(4);
    expect(positionAfterRemoval(2, 2, 9)).toBe(2);
    expect(positionAfterRemoval(1, 2, 9)).toBe(1);
    expect(positionAfterRemoval(9, 9, 9)).toBe(8);
  });
});

describe("computeStats with deleted pages", () => {
  let n = 0;
  const ev = (e: Partial<ReadingEvent> & Pick<ReadingEvent, "type" | "t">): ReadingEvent => ({
    id: `e${n++}`,
    session: "s1",
    book: "b1",
    ...e,
  });
  const events = [
    ev({ type: "session_start", t: 1000, title: "Sample Book", kind: "pages" }),
    ev({ type: "view", t: 1001, loc: 0, words: 10 }),
    ev({ type: "view", t: 1002, loc: 1, words: 20 }),
    ev({ type: "view", t: 1003, loc: 2, words: 20 }), // the repeat of page 2
    ev({ type: "tap", t: 1004, loc: 2, word: "cat", norm: "cat" }),
    ev({ type: "view", t: 1005, loc: 3, words: 30 }),
    ev({ type: "tap", t: 1006, loc: 3, word: "dog", norm: "dog" }),
  ];
  it("shows older events against today's pages and keeps the book totals", () => {
    const before = computeStats(events).books[0];
    const after = computeStats(events, {}, {}, { b1: [{ index: 2, at: 5000 }] }).books[0];
    expect(after.wordsSeen).toBe(before.wordsSeen);
    expect(after.taps).toBe(before.taps);
    expect(before.locs.map((l) => [l.from, l.wordsSeen, l.taps])).toEqual([[0, 10, 0], [1, 20, 0], [2, 20, 1], [3, 30, 1]]);
    expect(after.locs.map((l) => [l.from, l.wordsSeen, l.taps])).toEqual([[0, 10, 0], [1, 20, 0], [2, 30, 1]]);
  });
});

describe("duplicate pages at import", () => {
  it("finds byte-for-byte copies of an earlier image", async () => {
    const a = new Blob([new Uint8Array([1, 2, 3])]);
    const b = new Blob([new Uint8Array([1, 2, 4])]);
    const c = new Blob([new Uint8Array([9])]);
    expect(await exactDuplicates([a, b, new Blob([new Uint8Array([1, 2, 3])]), c, new Blob([new Uint8Array([1, 2, 4])])])).toEqual([2, 4]);
    expect(await exactDuplicates([a, b, c])).toEqual([]);
  });
  it("spots neighbouring pages that read the same, but not short or different ones", () => {
    const page = "Zylar looked at the monster. It was very big and very green.";
    expect(repeatedPages([page, page.toUpperCase() + "  ", "Something else entirely happens on this page now."])).toEqual([[0, 1]]);
    expect(repeatedPages(["Chapter 2", "Chapter 2"])).toEqual([]);
    expect(repeatedPages(["", ""])).toEqual([]);
  });
});

describe("removePage on the book server", () => {
  async function setup(contents: string[]) {
    const { vi } = await import("vitest");
    // A tiny stand-in for the book server: page images by file number, and the last metadata PUT.
    const images = new Map<number, string>(contents.map((c, i) => [i + 1, c]));
    const state = { meta: null as null | { pages: { file?: number; bubbles: { c: string }[] }[]; pageRev?: number }, puts: [] as number[] };
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = url.split("?")[0];
      const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
      if (path === "/api/health") return json({ ok: true });
      const m = path.match(/^\/api\/books\/bk1\/pages\/(\d+)$/);
      if (m && (init?.method ?? "GET") === "GET") return new Response(images.get(Number(m[1])) ?? "", { status: 200 });
      if (m && init?.method === "PUT") {
        images.set(Number(m[1]), await (init.body as Blob).text());
        state.puts.push(Number(m[1]));
        return json({ src: path });
      }
      if (path === "/api/books/bk1" && init?.method === "PUT") {
        state.meta = JSON.parse(init.body as string);
        for (const k of [...images.keys()]) if (k > state.meta!.pages.length) images.delete(k);
        return json({ ok: true });
      }
      if (path === "/api/books/bk1" && state.meta) return json(state.meta);
      return new Response("{}", { status: 404 });
    });
    const book = {
      id: "bk1",
      title: "Sample Book",
      kind: "pages" as const,
      created: 0,
      opened: 0,
      position: 0,
      where: "server" as const,
      pages: contents.map((c, i) => ({ src: `/api/books/bk1/pages/${i + 1}`, width: 10, height: 10, bubbles: [{ c }] as never })),
    };
    /** What each page shows now: its image, and the words saved with it. */
    const shown = () =>
      state.meta!.pages.map((p, i) => `${images.get(p.file ?? i + 1)}/${p.bubbles[0].c}`);
    return { book, state, images, shown, done: () => vi.unstubAllGlobals() };
  }

  it("moves one image, not every later page", async () => {
    const { removePage } = await import("../src/lib/library");
    const t = await setup(["A", "B", "B2", "C", "D", "E"]);
    t.book.position = 4;
    await removePage(t.book, 2);
    t.done();
    expect(t.shown()).toEqual(["A/A", "B/B", "C/C", "D/D", "E/E"]);
    expect(t.state.puts).toEqual([3]);
    expect(t.images.size).toBe(5);
    expect(t.state.meta!.pageRev).toBe(1);
    expect(t.book.position).toBe(3);
    expect(t.book.pages[2].src).toBe("/api/books/bk1/pages/6?v=1".replace("6", String(t.state.meta!.pages[2].file ?? 3)));
  });

  it("keeps pages right through several deletes, and file 1 always holds the cover", async () => {
    const { removePage } = await import("../src/lib/library");
    const t = await setup(["A", "A2", "B", "C", "D"]);
    await removePage(t.book, 1);
    expect(t.shown()).toEqual(["A/A", "B/B", "C/C", "D/D"]);
    await removePage(t.book, 0);
    expect(t.shown()).toEqual(["B/B", "C/C", "D/D"]);
    expect(t.images.get(1)).toBe("B");
    await removePage(t.book, 2);
    t.done();
    expect(t.shown()).toEqual(["B/B", "C/C"]);
    expect(t.images.size).toBe(2);
  });
});
