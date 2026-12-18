import { describe, expect, it } from "vitest";
import { suggestNames, type NameLists } from "../src/lib/names";
import type { ReadingEvent } from "../src/lib/readinglog";

function tap(word: string, norm: string, i: number): ReadingEvent {
  return { id: `e${i}`, type: "tap", t: 1000 + i, session: "s1", book: "b1", word, norm };
}

describe("suggestNames", () => {
  const dict = new Set(["shield", "dragon", "the"]);
  const inDict = (w: string) => dict.has(w);

  it("surfaces repeated non-dictionary tapped words sorted by tap count", () => {
    const events: ReadingEvent[] = [
      tap("Maribel", "maribel", 1),
      tap("MARIBEL", "maribel", 2),
      tap("Maribel", "maribel", 3),
      tap("Zylar", "zylar", 4),
      tap("Zylar", "zylar", 5),
      tap("Zylar", "zylar", 6),
      tap("Zylar", "zylar", 7),
      tap("shield", "shield", 8),
      tap("shield", "shield", 9),
      tap("shield", "shield", 10),
      tap("shield", "shield", 11),
      tap("Baxter", "baxter", 12),
      tap("Baxter", "baxter", 13),
    ];
    const lists: NameLists = { names: [], notNames: [] };
    const got = suggestNames(events, inDict, lists, 3);
    expect(got).toEqual([
      { norm: "zylar", shown: "Zylar", taps: 4 },
      { norm: "maribel", shown: "Maribel", taps: 3 },
    ]);
  });

  it("excludes words already marked as names or notNames and non-tap events", () => {
    const events: ReadingEvent[] = [
      tap("Zylar", "zylar", 1),
      tap("Zylar", "zylar", 2),
      tap("Zylar", "zylar", 3),
      tap("Alouette", "alouette", 4),
      tap("Alouette", "alouette", 5),
      tap("Alouette", "alouette", 6),
      tap("Orland", "orland", 7),
      tap("Orland", "orland", 8),
      tap("Orland", "orland", 9),
      { id: "o1", type: "open", t: 2000, session: "s1", book: "b1" },
    ];
    const lists: NameLists = { names: ["zylar"], notNames: ["alouette"] };
    expect(suggestNames(events, inDict, lists, 3)).toEqual([{ norm: "orland", shown: "Orland", taps: 3 }]);
  });
});
