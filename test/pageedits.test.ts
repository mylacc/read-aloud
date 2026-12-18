import { afterEach, describe, expect, it, vi } from "vitest";
import { bubbleText, type Bubble, type WordBox } from "../src/lib/bubbles";
import {
  addWords,
  applyPending,
  clearPending,
  deleteWord,
  editWord,
  insertIndex,
  layoutWords,
  nearestBubble,
  readPending,
  typicalWordHeight,
  wordAt,
  writePending,
} from "../src/lib/pageedits";

const word = (text: string, x0: number, y0: number, w = 50, h = 20): WordBox => ({ text, confidence: 90, x0, y0, x1: x0 + w, y1: y0 + h });
/** A bubble from lines of words: each line 24px below the last, words 60px apart. */
const bubble = (x0: number, y0: number, ...lines: string[]): Bubble => {
  const words = lines.flatMap((l, li) => l.split(" ").map((t, i) => word(t, x0 + i * 60, y0 + li * 24)));
  return {
    words,
    x0: Math.min(...words.map((w) => w.x0)),
    y0: Math.min(...words.map((w) => w.y0)),
    x1: Math.max(...words.map((w) => w.x1)),
    y1: Math.max(...words.map((w) => w.y1)),
  };
};
const texts = (bs: Bubble[]) => bs.map(bubbleText);

describe("layoutWords", () => {
  it("splits a drawn box into one box per word, sized by letters", () => {
    const ws = layoutWords({ x0: 0, y0: 10, x1: 110, y1: 30 }, ["HI", "THERE"]);
    expect(ws.map((w) => w.text)).toEqual(["HI", "THERE"]);
    // 2 + 1 gap + 5 = 8 letters across 110px.
    expect(ws[0].x0).toBe(0);
    expect(ws[0].x1).toBeCloseTo(27.5);
    expect(ws[1].x0).toBeCloseTo(41.25);
    expect(ws[1].x1).toBe(110);
    expect(ws.every((w) => w.y0 === 10 && w.y1 === 30 && w.manual)).toBe(true);
  });
});

describe("addWords", () => {
  const page = [bubble(100, 100, "WHERE ARE", "WE GOING?"), bubble(600, 100, "OVER HERE")];

  it("joins the nearest bubble, in reading order", () => {
    // A missed word at the end of the first line of bubble 1.
    const out = addWords(page, { x0: 220, y0: 100, x1: 270, y1: 120 }, "YOU");
    expect(texts(out)).toEqual(["WHERE ARE YOU WE GOING?", "OVER HERE"]);
    expect(out[0].x1).toBe(270);
    expect(page[0].words).toHaveLength(4); // input untouched
  });

  it("puts a word on a new line under the others", () => {
    const out = addWords(page, { x0: 100, y0: 148, x1: 150, y1: 168 }, "NOW");
    expect(bubbleText(out[0])).toBe("WHERE ARE WE GOING? NOW");
  });

  it("splits several typed words into separate boxes", () => {
    const out = addWords(page, { x0: 600, y0: 124, x1: 760, y1: 144 }, "  QUICK,  COME! ");
    expect(texts(out)[1]).toBe("OVER HERE QUICK, COME!");
    expect(out[1].words.slice(2).map((w) => w.text)).toEqual(["QUICK,", "COME!"]);
  });

  it("uses the bubble the grown-up picked", () => {
    const out = addWords(page, { x0: 220, y0: 100, x1: 270, y1: 120 }, "TOO", 1);
    expect(texts(out)).toEqual(["WHERE ARE WE GOING?", "TOO OVER HERE"]);
  });

  it("can start a new bubble, placed in comic reading order", () => {
    const out = addWords(page, { x0: 50, y0: 20, x1: 120, y1: 40 }, "BOOM", "new");
    expect(texts(out)).toEqual(["BOOM", "WHERE ARE WE GOING?", "OVER HERE"]);
    const late = addWords(page, { x0: 50, y0: 900, x1: 120, y1: 920 }, "END", "new");
    expect(texts(late)).toEqual(["WHERE ARE WE GOING?", "OVER HERE", "END"]);
  });

  it("starts a bubble on a page with none, and ignores blank text", () => {
    expect(texts(addWords([], { x0: 0, y0: 0, x1: 40, y1: 20 }, "HI"))).toEqual(["HI"]);
    expect(addWords(page, { x0: 0, y0: 0, x1: 40, y1: 20 }, "   ")).toBe(page);
  });

  it("accepts a box dragged up and to the left", () => {
    const out = addWords([], { x0: 90, y0: 40, x1: 10, y1: 20 }, "HI");
    expect(out[0]).toMatchObject({ x0: 10, y0: 20, x1: 90, y1: 40 });
  });
});

describe("nearestBubble and insertIndex", () => {
  it("prefers a bubble the box is inside", () => {
    const bs = [bubble(0, 0, "A B C D"), bubble(300, 0, "E")];
    expect(nearestBubble(bs, { x0: 200, y0: 0, x1: 220, y1: 20 })).toBe(0);
    expect(nearestBubble(bs, { x0: 330, y0: 40, x1: 350, y1: 60 })).toBe(1);
    expect(nearestBubble([], { x0: 0, y0: 0, x1: 1, y1: 1 })).toBe(-1);
  });

  it("inserts between words on a line", () => {
    const b = bubble(0, 0, "ONE THREE");
    expect(insertIndex(b.words, { x0: 40, y0: 2, x1: 55, y1: 18 })).toBe(1);
    expect(insertIndex(b.words, { x0: -40, y0: 2, x1: -5, y1: 18 })).toBe(0);
  });
});

describe("editWord and deleteWord", () => {
  const page = [bubble(100, 100, "WHERE ARF", "WE GOING?"), bubble(600, 100, "OVER HERE")];

  it("corrects a misread word", () => {
    const out = editWord(page, { bubble: 0, word: 1 }, "ARE");
    expect(bubbleText(out[0])).toBe("WHERE ARE WE GOING?");
    expect(out[0].words[1]).toMatchObject({ x0: 160, x1: 210, confidence: 100 });
    expect(bubbleText(page[0])).toBe("WHERE ARF WE GOING?");
  });

  it("splits a box when two words were read as one", () => {
    const glued = [bubble(0, 0, "WEGO HOME")];
    const out = editWord(glued, { bubble: 0, word: 0 }, "WE GO");
    expect(bubbleText(out[0])).toBe("WE GO HOME");
    expect(out[0].words[0].x0).toBe(0);
    expect(out[0].words[1].x1).toBe(50);
  });

  it("deletes a word when the text is cleared, and an emptied bubble", () => {
    expect(bubbleText(editWord(page, { bubble: 0, word: 3 }, "")[0])).toBe("WHERE ARF WE");
    const lone = [bubble(0, 0, "~~"), ...page];
    expect(texts(deleteWord(lone, { bubble: 0, word: 0 }))).toEqual(texts(page));
  });

  it("recomputes the bubble box after a delete", () => {
    const out = deleteWord(page, { bubble: 0, word: 3 });
    expect(out[0].x1).toBe(210);
  });

  it("moves a word to another bubble, keeping its place on the page", () => {
    const out = editWord(page, { bubble: 0, word: 2 }, "WE", 1);
    expect(texts(out)).toEqual(["WHERE ARF GOING?", "OVER HERE WE"]);
  });

  it("moves the only word of a bubble to a later bubble", () => {
    const bs = [bubble(0, 0, "HEY"), ...page];
    const out = editWord(bs, { bubble: 0, word: 0 }, "HEY", 2);
    expect(texts(out)).toEqual(["WHERE ARF WE GOING?", "HEY OVER HERE"]);
  });

  it("ignores a stale reference", () => {
    expect(editWord(page, { bubble: 5, word: 0 }, "X")).toBe(page);
    expect(deleteWord(page, { bubble: 0, word: 9 })).toBe(page);
  });
});

describe("wordAt and typicalWordHeight", () => {
  const page = [bubble(100, 100, "HI THERE")];
  it("finds the word under a point, with slop", () => {
    expect(wordAt(page, 170, 110)).toEqual({ bubble: 0, word: 1 });
    expect(wordAt(page, 155, 110)).toBeNull();
    expect(wordAt(page, 155, 110, 6)).toEqual({ bubble: 0, word: 0 });
  });
  it("uses the median word height, or a fraction of the page", () => {
    expect(typicalWordHeight(page, 1000)).toBe(20);
    expect(typicalWordHeight([], 1000)).toBe(25);
  });
});

describe("pending edits (device copy until the book server confirms)", () => {
  const kv = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  };

  it("stores, overlays and clears per-page fixes", () => {
    const s = kv();
    const fixed = [bubble(0, 0, "FIXED")];
    writePending("b1", 2, fixed, 0, s);
    const pending = readPending("b1", s);
    expect(Object.keys(pending!.pages)).toEqual(["2"]);
    const pages = [{ bubbles: [] }, { bubbles: [] }, { bubbles: [bubble(0, 0, "FIXT")] }] as { bubbles: Bubble[] }[];
    expect(applyPending(pages, pending)).toBe(true);
    expect(bubbleText(pages[2].bubbles[0])).toBe("FIXED");
    clearPending("b1", Infinity, s);
    expect(readPending("b1", s)).toBeNull();
  });

  it("drops fixes made before the page images changed", () => {
    const s = kv();
    writePending("b1", 0, [bubble(0, 0, "OLD")], 1, s);
    const pages = [{ bubbles: [] }] as { bubbles: Bubble[] }[];
    expect(applyPending(pages, readPending("b1", s), 3)).toBe(false);
    expect(pages[0].bubbles).toEqual([]);
    // A fix made against the new images starts afresh instead of mixing versions.
    writePending("b1", 1, [], 3, s);
    expect(Object.keys(readPending("b1", s)!.pages)).toEqual(["1"]);
  });

  it("keeps edits made after the save started", () => {
    const s = kv();
    writePending("b1", 0, [], 0, s);
    const at = readPending("b1", s)!.at;
    clearPending("b1", at - 1, s);
    expect(readPending("b1", s)).not.toBeNull();
  });

  it("ignores pages the book doesn't have and junk in storage", () => {
    const s = kv();
    writePending("b1", 7, [], 0, s);
    expect(applyPending([{ bubbles: [] }], readPending("b1", s))).toBe(false);
    s.setItem("read-aloud.pageEdits.v2.b2", "{not json");
    expect(readPending("b2", s)).toBeNull();
    expect(readPending("missing", null)).toBeNull();
  });
});

describe("savePageEdits", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
    localStorage.clear();
  });

  const serverBook = () => ({
    id: "srv1",
    title: "Comic",
    kind: "pages" as const,
    created: 1,
    opened: 1,
    position: 0,
    comic: true,
    where: "server" as const,
    pages: [{ src: "/api/books/srv1/pages/1", width: 800, height: 1200, bubbles: [bubble(0, 0, "HELLO")] }],
  });

  /** The book as the server returns it. */
  const storedBook = (change: (b: ReturnType<typeof serverBook>) => void = () => {}) => {
    const { where: _w, ...b } = serverBook();
    change(b as ReturnType<typeof serverBook>);
    return b;
  };

  /** A fake book server holding one stored book; records each PUT body. */
  const fakeServer = (stored: object) => {
    const puts: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/health") return new Response(JSON.stringify({ ok: true }));
        if (init?.method === "PUT") {
          const body = JSON.parse(String(init.body));
          puts.push(body);
          Object.assign(stored, body);
          return new Response(JSON.stringify({ ok: true }));
        }
        return new Response(JSON.stringify(stored));
      }),
    );
    return puts;
  };

  it("keeps changes another device saved since the book was opened", async () => {
    const lib = await import("../src/lib/library");
    const stored = { ...storedBook(), pages: [...serverBook().pages, { src: "x", width: 800, height: 1200, bubbles: [bubble(0, 0, "OLD")] }] };
    const puts = fakeServer(stored);
    const b = (await lib.getBook("srv1"))!;
    // Meanwhile another device fixes page 2 and renames the book.
    Object.assign(stored, { title: "Renamed", version: 1, pages: [stored.pages[0], { ...stored.pages[1], bubbles: [bubble(0, 0, "NEW")] }] });
    b.pages![0].bubbles = editWord(b.pages![0].bubbles, { bubble: 0, word: 0 }, "HI");
    expect(await lib.savePageEdits(b, 0)).toBe(true);
    const sent = puts[0] as { title: string; version: number; pages: { bubbles: Bubble[] }[] };
    expect(sent.title).toBe("Renamed");
    expect(sent.version).toBe(2);
    expect(sent.pages.map((p) => bubbleText(p.bubbles[0]))).toEqual(["HI", "NEW"]);
    // This device's copy caught up, so a later whole-book save is not refused.
    expect(bubbleText(b.pages![1].bubbles[0])).toBe("NEW");
    await lib.saveBook(b);
    expect(puts).toHaveLength(2);
  });

  it("refuses a page fix after the page images changed, and a whole-book save from an old copy", async () => {
    const lib = await import("../src/lib/library");
    const stored = storedBook();
    const puts = fakeServer(stored);
    const b = (await lib.getBook("srv1"))!;
    Object.assign(stored, { pageRev: 3, pages: [{ ...stored.pages[0], width: 700 }] }); // cropped elsewhere
    b.pages![0].bubbles = editWord(b.pages![0].bubbles, { bubble: 0, word: 0 }, "HI");
    await expect(lib.savePageEdits(b, 0)).rejects.toBeInstanceOf(lib.StaleBookError);
    expect(readPending("srv1")).toBeNull();
    await expect(lib.saveBook({ ...b, title: "New title" })).rejects.toBeInstanceOf(lib.StaleBookError);
    await expect(lib.removePage({ ...b, pages: [...b.pages!, ...b.pages!] }, 0)).rejects.toBeInstanceOf(lib.StaleBookError);
    expect(puts).toHaveLength(0);
  });

  it("drops a fix left on the device when the book's images changed since", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 503 })));
    let lib = await import("../src/lib/library");
    const b = serverBook();
    b.pages[0].bubbles = editWord(b.pages[0].bubbles, { bubble: 0, word: 0 }, "HELLO!");
    expect(await lib.savePageEdits(b, 0)).toBe(false);
    vi.resetModules();
    const puts = fakeServer(storedBook((s) => Object.assign(s, { pageRev: 2 })));
    lib = await import("../src/lib/library");
    const opened = await lib.getBook("srv1");
    expect(bubbleText(opened!.pages![0].bubbles[0])).toBe("HELLO");
    expect(readPending("srv1")).toBeNull();
    expect(puts).toHaveLength(0);
  });

  it("sends the corrected words to the book server and forgets the device copy", async () => {
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, body: String(init?.body ?? "") });
        if (!init?.method) return new Response(JSON.stringify(storedBook()));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );
    const { savePageEdits } = await import("../src/lib/library");
    const b = serverBook();
    b.pages[0].bubbles = addWords(b.pages[0].bubbles, { x0: 60, y0: 0, x1: 110, y1: 20 }, "THERE");
    expect(await savePageEdits(b, 0)).toBe(true);
    const put = calls.find((c) => c.url === "/api/books/srv1" && c.body);
    const sent = JSON.parse(put!.body);
    expect(bubbleText(sent.pages[0].bubbles[0])).toBe("HELLO THERE");
    expect(sent.pages[0].src).toBeUndefined();
    expect(readPending("srv1")).toBeNull();
  });

  it("keeps the fix on the device when the book server is down, and re-applies it on open", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 503 })));
    const { savePageEdits } = await import("../src/lib/library");
    const b = serverBook();
    b.pages[0].bubbles = editWord(b.pages[0].bubbles, { bubble: 0, word: 0 }, "HELLO!");
    expect(await savePageEdits(b, 0)).toBe(false);
    expect(bubbleText(readPending("srv1")!.pages["0"][0])).toBe("HELLO!");

    // Next open: the server still has the old words; the device copy wins and is sent again.
    vi.resetModules();
    const puts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/health") return new Response(JSON.stringify({ ok: true }));
        if (init?.method === "PUT") {
          puts.push(String(init.body));
          return new Response(JSON.stringify({ ok: true }));
        }
        const { where: _w, ...stored } = serverBook();
        return new Response(JSON.stringify(stored));
      }),
    );
    const lib = await import("../src/lib/library");
    const opened = await lib.getBook("srv1");
    expect(bubbleText(opened!.pages![0].bubbles[0])).toBe("HELLO!");
    await vi.waitFor(() => expect(puts).toHaveLength(1));
    await vi.waitFor(() => expect(readPending("srv1")).toBeNull());
  });
});
