// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { renameBook, saveBook, saveProgress, type Book } from "../src/lib/library";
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
