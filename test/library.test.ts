// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { bookProgress, renameBook, rereadBook, rereadBookPage, saveBook, saveProgress, type Book, type BookSummary } from "../src/lib/library";
import { setDemo } from "../src/lib/readinglog";

function pageBook(n: number): Book {
  return {
    id: "book1",
    title: "Test",
    kind: "pages",
    created: 1,
    opened: 1,
    position: 0,
    where: "server",
    pages: Array.from({ length: n }, () => ({ image: new Blob(["x"], { type: "image/png" }), width: 1, height: 1, bubbles: [] })),
  };
}

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

describe("saveBook to the book server", () => {
  it("sends every page, reports progress, then the book", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      const m = url.match(/pages\/(\d+)$/);
      return ok(m ? { src: `/p/${m[1]}` } : { ok: true });
    });
    const progress: [number, number][] = [];
    await saveBook(pageBook(5), (d, t) => progress.push([d, t]));
    expect(calls.at(-1)).toBe("/api/books/book1");
    expect(calls.filter((c) => c.includes("/pages/")).sort()).toHaveLength(5);
    expect(progress[0]).toEqual([0, 5]);
    expect(progress.at(-1)).toEqual([5, 5]);
  });

  it("retries a page that fails once, and resumes without resending pages", async () => {
    let failed = false;
    let metaTries = 0;
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      if (url.endsWith("/pages/2") && !failed) {
        failed = true;
        return new Response("{}", { status: 500 });
      }
      if (url === "/api/books/book1" && ++metaTries === 1)
        return new Response(JSON.stringify({ error: "disk full" }), { status: 507 });
      return ok({ src: url });
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const book = pageBook(3);
    await expect(saveBook(book)).rejects.toThrow("disk full");
    expect(calls.filter((c) => c.endsWith("/pages/2"))).toHaveLength(2);
    calls.length = 0;
    await saveBook(book);
    expect(calls).toEqual(["/api/books/book1"]);
    vi.useRealTimers();
  });
});

describe("demo mode keeps the reader's place", () => {
  afterEach(() => localStorage.clear());

  it("skips progress saves and stores the real place in full saves", async () => {
    const bodies: { url: string; body?: string }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      bodies.push({ url, body: init?.body as string | undefined });
      return ok({ ok: true });
    });
    const book = { ...pageBook(0), id: "demo1", position: 3, opened: 10, pages: [] };
    await saveProgress(book); // a real reading save: page 3
    setDemo(true);
    book.position = 7;
    book.opened = 20;
    await saveProgress(book);
    expect(bodies.filter((c) => c.url.endsWith("/progress"))).toHaveLength(1);
    await saveBook(book);
    const meta = JSON.parse(bodies.find((c) => c.url.endsWith("/api/books/demo1") && c.body)!.body!);
    expect(meta.position).toBe(3);
    expect(meta.opened).toBe(10);
    // Demo off: the next page turn saves from there on.
    setDemo(false);
    book.position = 8;
    await saveProgress(book);
    expect(JSON.parse(bodies.at(-1)!.body!).position).toBe(8);
  });
});

describe("renameBook", () => {
  it("changes only the title of the book server copy as it is now, keeping newer word fixes", async () => {
    const srv = { ...pageBook(2), version: 7, pageRev: 1, pages: [{ bubbles: [{ text: "new" }] }, { bubbles: [] }] } as unknown as Book;
    delete (srv as Partial<Book>).where;
    const puts: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        puts.push(JSON.parse(init.body as string));
        return ok({ ok: true });
      }
      return ok(srv);
    });
    await renameBook({ id: "book1", where: "server" }, "New name");
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ title: "New name", version: 8, pageRev: 1, pages: [{ bubbles: [{ text: "new" }] }, { bubbles: [] }] });
  });
});

describe("rereadBook checkpoints and rereadBookPage", () => {
  it("saves checkpoints periodically, flushes partial work on abort, and stamps rereadAt only when finished", async () => {
    const pages = Array.from({ length: 10 }, (_, i) => ({ src: `/api/books/b3/pages/${i}`, width: 10, height: 10, bubbles: [] }));
    let serverMeta = { id: "b3", title: "Book 3", kind: "pages", version: 1, pageRev: 0, pages: structuredClone(pages) } as Record<string, unknown>;
    const puts: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("/pages/")) return new Response("img", { status: 200 });
      if (init?.method === "PUT") {
        serverMeta = JSON.parse(init.body as string);
        puts.push(structuredClone(serverMeta));
        return ok({ ok: true });
      }
      if (url.endsWith("words.txt")) return new Response("", { status: 404 });
      return ok(structuredClone(serverMeta));
    });
    const book = { id: "b3", title: "Book 3", kind: "pages", where: "server", version: 1, pageRev: 0, pages: structuredClone(pages) } as unknown as Book;
    const abort = new AbortController();
    const res = await rereadBook(
      book,
      async (imgs) => imgs.map(() => ({ width: 10, height: 10, bubbles: [{ x0: 0, y0: 0, x1: 8, y1: 8, words: [{ text: "HI", confidence: 95, x0: 0, y0: 0, x1: 8, y1: 8 }] }] })),
      (done) => {
        if (done >= 8) abort.abort();
      },
      { signal: abort.signal, checkpointEvery: 4 },
    );
    expect(res.aborted).toBe(true);
    expect(res.completed).toBe(8);
    expect(res.changedPages).toBe(8);
    expect(puts.length).toBeGreaterThanOrEqual(2);
    // Aborted run saved partial pages + resume cursor without marking the whole book finished.
    expect(puts.at(-1)?.rereadAt).toBeUndefined();
    expect(puts.at(-1)?.rereadProgress).toBe(8);
    expect((puts.at(-1)?.pages as { bubbles: unknown[] }[]).slice(0, 8).every((p) => p.bubbles.length === 1)).toBe(true);
    expect((puts.at(-1)?.pages as { bubbles: unknown[] }[])[8].bubbles).toHaveLength(0);
    // Resuming from startAt=8 reads only pages 9-10, clears rereadProgress, and stamps rereadAt.
    const seenCounts: number[] = [];
    const resumed = await rereadBook(
      book,
      async (imgs) => {
        seenCounts.push(imgs.length);
        return imgs.map(() => ({ width: 10, height: 10, bubbles: [{ x0: 0, y0: 0, x1: 8, y1: 8, words: [{ text: "END", confidence: 95, x0: 0, y0: 0, x1: 8, y1: 8 }] }] }));
      },
      undefined,
      { startAt: book.rereadProgress },
    );
    expect(seenCounts).toEqual([2]);
    expect(resumed.completed).toBe(10);
    expect(resumed.changedPages).toBe(2);
    expect(puts.at(-1)?.rereadProgress).toBeUndefined();
    expect(puts.at(-1)?.rereadAt).toBeTypeOf("number");
    expect((puts.at(-1)?.pages as { bubbles: unknown[] }[]).every((p) => p.bubbles.length === 1)).toBe(true);
  });

  it("rereadBookPage updates only the requested page", async () => {
    const pages = Array.from({ length: 3 }, (_, i) => ({ src: `/api/books/b4/pages/${i}`, width: 10, height: 10, bubbles: [] }));
    let serverMeta = { id: "b4", title: "Book 4", kind: "pages", version: 2, pageRev: 0, pages: structuredClone(pages) } as Record<string, unknown>;
    const puts: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("/pages/")) return new Response("img", { status: 200 });
      if (init?.method === "PUT") {
        serverMeta = JSON.parse(init.body as string);
        puts.push(structuredClone(serverMeta));
        return ok({ ok: true });
      }
      if (url.endsWith("words.txt")) return new Response("", { status: 404 });
      return ok(structuredClone(serverMeta));
    });
    const book = { id: "b4", title: "Book 4", kind: "pages", where: "server", version: 2, pageRev: 0, pages: structuredClone(pages) } as unknown as Book;
    const r = await rereadBookPage(book, 1, async () => [
      { width: 10, height: 10, bubbles: [{ x0: 0, y0: 0, x1: 8, y1: 8, words: [{ text: "HELLO", confidence: 95, x0: 0, y0: 0, x1: 8, y1: 8 }] }] },
    ]);
    expect(r).toEqual({ changed: true, changedWords: 1, failed: false });
    expect(puts).toHaveLength(1);
    expect(puts[0].version).toBe(3);
    expect(book.pages![1].bubbles[0].words[0].text).toBe("HELLO");
    expect(book.pages![0].bubbles).toHaveLength(0);
  });
});

describe("bookProgress", () => {
  const summary = (over: Partial<BookSummary>): BookSummary => ({
    id: "b1",
    title: "Space Explorer",
    kind: "pages",
    created: 1,
    opened: 1,
    size: 196,
    where: "server",
    ...over,
  });

  it("reports page progress and percent for an in-progress comic", () => {
    const p = bookProgress(summary({ position: 64, size: 196 }));
    expect(p.finished).toBe(false);
    expect(p.pct).toBe(33);
    expect(p.label).toBe("Page 65 of 196 · 33%");
  });

  it("auto-marks a comic as finished on its last couple of pages unless explicitly unread", () => {
    expect(bookProgress(summary({ position: 194, size: 196 }))).toEqual({ pct: 100, label: "Finished", finished: true });
    expect(bookProgress(summary({ position: 195, size: 196, finished: false })).finished).toBe(false);
    expect(bookProgress(summary({ position: 10, size: 196, finished: true }))).toEqual({ pct: 100, label: "Finished", finished: true });
  });

  it("computes progress for text books from scroll fraction", () => {
    const mid = bookProgress(summary({ kind: "text", size: 5000, position: 0.42 }));
    expect(mid.finished).toBe(false);
    expect(mid.pct).toBe(42);
    expect(mid.label).toBe("42% read");

    const end = bookProgress(summary({ kind: "text", size: 5000, position: 0.97 }));
    expect(end.finished).toBe(true);
    expect(end.pct).toBe(100);
  });

  it("handles unopened books cleanly", () => {
    const fresh = bookProgress(summary({ position: 0, size: 196 }));
    expect(fresh).toEqual({ pct: 0, label: "", finished: false });
  });
});
