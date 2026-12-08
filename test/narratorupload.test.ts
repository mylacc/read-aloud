import { describe, expect, it } from "vitest";
import { bookAhead, CHUNK, id3Track, narratorLabel, partName, selectAudio, uploadAudiobook, type Picked } from "../src/lib/narratorupload";

const f = (path: string, size = 10, track?: number): Picked => ({ path, track, file: Object.assign(new Blob([new Uint8Array(size)]), { name: path.split("/").pop()! }) });

describe("selectAudio", () => {
  it("keeps audio files in natural order and drops covers, cue sheets and hidden files", () => {
    const got = selectAudio([f("Book/Chapter 10.mp3"), f("Book/cover.jpg"), f("Book/Chapter 2.mp3"), f("Book/.DS_Store"), f("Book/book.cue"), f("Book/._Chapter 1.mp3"), f("Book/Chapter 1.mp3")]);
    expect(got.map((p) => p.path)).toEqual(["Book/Chapter 1.mp3", "Book/Chapter 2.mp3", "Book/Chapter 10.mp3"]);
  });
  it("orders by track number when every file has one", () => {
    expect(selectAudio([f("b.mp3", 1, 1), f("a.mp3", 1, 2)]).map((p) => p.path)).toEqual(["b.mp3", "a.mp3"]);
  });
  it("refuses Audible files with a plain message", () => {
    expect(() => selectAudio([f("x.mp3"), f("Book.aax")])).toThrow(/Audible/);
  });
});

describe("id3Track", () => {
  it("reads TRCK from an ID3v2.3 tag", async () => {
    const text = [0, ...new TextEncoder().encode("7/12")];
    const frame = [..."TRCK"].map((c) => c.charCodeAt(0)).concat([0, 0, 0, text.length, 0, 0], text);
    const head = [0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, frame.length];
    expect(await id3Track(new Blob([new Uint8Array([...head, ...frame, 0xff, 0xfb])]))).toBe(7);
    expect(await id3Track(new Blob([new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0])]))).toBeUndefined();
  });
});

describe("uploadAudiobook", () => {
  function fakeServer(start: { plan?: unknown; parts: Record<string, number>; job?: unknown }, failOnce = "") {
    const calls: string[] = [];
    let failed = false;
    const impl = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url.split("/").pop()}`);
      if (method === "GET") return new Response(JSON.stringify(start));
      if (failOnce && url.endsWith(failOnce) && !failed) {
        failed = true;
        throw new TypeError("network down");
      }
      return new Response("{}");
    }) as typeof fetch;
    return { impl, calls };
  }
  const book = [f("a.mp3", CHUNK + 5), f("b.mp3", 3)];

  it("sends a plan, every chunk, then the job", async () => {
    const s = fakeServer({ parts: {} });
    const seen: number[] = [];
    await uploadAudiobook("bk1", book, "story", (d) => seen.push(d), s.impl);
    expect(s.calls).toEqual(["GET narrator-inbox", "DELETE narrator-inbox", "PUT plan.json", `PUT ${partName(0, 0)}`, `PUT ${partName(0, 1)}`, `PUT ${partName(1, 0)}`, "PUT job.json"]);
    expect(seen.at(-1)).toBe(CHUNK + 8);
  });

  it("carries on an interrupted upload of the same files, and retries a dropped chunk", async () => {
    const plan = { files: [{ name: "a.mp3", size: CHUNK + 5 }, { name: "b.mp3", size: 3 }], mode: "story" };
    const s = fakeServer({ plan, parts: { [partName(0, 0)]: CHUNK } }, partName(1, 0));
    await uploadAudiobook("bk1", book, "story", () => {}, s.impl);
    expect(s.calls).toEqual(["GET narrator-inbox", `PUT ${partName(0, 1)}`, `PUT ${partName(1, 0)}`, `PUT ${partName(1, 0)}`, "PUT job.json"]);
  });
});

describe("narratorLabel", () => {
  it("says where the narrator audio is", () => {
    expect(narratorLabel(false, { state: "transcribing", pct: 40, minutesLeft: 90 })).toBe("Narrator: listening to the audiobook 40% (about 90 min left)");
    expect(narratorLabel(true, undefined)).toBe("Narrator ready");
    expect(narratorLabel(true, { state: "failed", reason: "no audio" })).toBe("Narrator failed: no audio");
  });

  it("says which book the processing computer is finishing first, and how far a later step is", () => {
    const books = [
      { id: "a", title: "Fox", job: { state: "lining up the words", pct: 76, minutesLeft: 18 } },
      { id: "b", title: "Midwatch", job: { state: "queued" } },
      { id: "c", title: "Chronicle", job: { state: "done" } },
    ];
    expect(bookAhead(books, "b")).toBe("Fox");
    expect(bookAhead(books, "a")).toBeUndefined();
    expect(narratorLabel(false, { state: "queued" }, bookAhead(books, "b"))).toBe("Narrator: waiting its turn (the processing computer is finishing “Fox” first)");
    expect(narratorLabel(false, { state: "queued" })).toBe("Narrator: waiting for the processing computer");
    expect(narratorLabel(false, books[0].job)).toBe("Narrator: lining up the words 76% (about 18 min left)");
    expect(narratorLabel(false, { state: "uploading" })).toBe("Narrator: uploading…");
  });
});
