import { describe, expect, it } from "vitest";
import {
  bookUnits,
  chooseClip,
  emptyOverrides,
  matchUnits,
  unitKey,
  type Clip,
  type ContextIndex,
  type NarratorIndex,
} from "../src/lib/narrator";
import { timeStretch } from "../src/lib/narratorplayer";

const index: NarratorIndex = {
  version: 1,
  files: ["w-000.m4a", "a-000.m4a"],
  words: { rabbit: [[0, 100, 400], [1, 50, 380]], garden: [[0, 700, 500]] },
  context: "context-1.json",
};

const ctx: ContextIndex = {
  version: 1,
  units: [
    { key: "now run along", words: ["now", "run", "along"], clips: [[2, 0, 300], 0, [2, 700, 350]] },
    { key: "the rabbit ran", words: ["the", "rabbit", "ran"], clips: [0, [3, 10, 400], [3, 500, 300]] },
  ],
};

describe("bookUnits", () => {
  it("numbers text-book words per paragraph the way the reader renders them", () => {
    const units = bookUnits({ kind: "text", text: "Once upon a time.\n\n'Now my dears,' said old Mrs. Rabbit, 'don't go.'" });
    expect(units.map((u) => u.words)).toEqual([
      ["Once", "upon", "a", "time"],
      ["Now", "my", "dears", "said", "old", "Mrs", "Rabbit", "don't", "go"],
    ]);
  });

  it("numbers page-book words bubble by bubble", () => {
    const w = (text: string) => ({ text, x0: 0, y0: 0, x1: 1, y1: 1 });
    const page = { width: 1, height: 1, bubbles: [{ x0: 0, y0: 0, x1: 1, y1: 1, words: [w("HI,"), w("ZYLAR!")] }, { x0: 0, y0: 0, x1: 1, y1: 1, words: [w("RUN")] }] };
    expect(bookUnits({ kind: "pages", pages: [page] as never })[0].words).toEqual(["HI,", "ZYLAR!", "RUN"]);
  });
});

describe("matchUnits", () => {
  it("keeps units in place, and finds them again after one was deleted", () => {
    const units = [{ key: unitKey(["a", "b"]) }, { key: unitKey(["c"]) }, { key: unitKey(["d", "e"]) }];
    expect(matchUnits([["A", "b"], ["c"], ["d", "e"]], units)).toEqual([0, 1, 2]);
    expect(matchUnits([["A", "b"], ["d", "e"], ["new"]], units)).toEqual([0, 2, -1]);
  });
});

describe("chooseClip", () => {
  const none = emptyOverrides();

  it("uses the computer voice when asked, or when the word has no clip", () => {
    expect(chooseClip("computer", "rabbit", index, ctx, null, none)).toEqual({ voice: "computer" });
    expect(chooseClip("words", "lettuce", index, ctx, null, none)).toEqual({ voice: "computer" });
  });

  it("plays the word list clip, or the one a grown-up picked instead", () => {
    expect(chooseClip("words", "rabbit", index, ctx, null, none).clip).toEqual([0, 100, 400]);
    const alt = { ...none, alt: { rabbit: 1 } };
    expect(chooseClip("words", "rabbit", index, ctx, null, alt).clip).toEqual([1, 50, 380]);
    expect(chooseClip("words", "rabbit", index, ctx, null, { ...none, alt: { rabbit: 5 } }).clip).toEqual([1, 50, 380]);
    expect(chooseClip("words", "rabbit", index, ctx, null, { ...none, computer: ["rabbit"] }).voice).toBe("computer");
  });

  it("plays the word as read in the story, falling back to the word list", () => {
    expect(chooseClip("context", "rabbit", index, ctx, { unit: 1, k: 1 }, none)).toEqual({ voice: "context", clip: [3, 10, 400], at: "1:1" });
    // A word fixed by hand shifted the numbering by one: still found.
    expect(chooseClip("context", "rabbit", index, ctx, { unit: 1, k: 2 }, none).clip).toEqual([3, 10, 400]);
    // Not aligned there: word list, else computer.
    expect(chooseClip("context", "run", index, ctx, { unit: 0, k: 1 }, none).voice).toBe("computer");
    expect(chooseClip("context", "garden", index, ctx, { unit: 0, k: 1 }, none)).toEqual({ voice: "words", clip: [0, 700, 500] });
    // A grown-up turned this one off.
    expect(chooseClip("context", "rabbit", index, ctx, { unit: 1, k: 1 }, { ...none, ctxOff: ["1:1"] }).clip).toEqual([0, 100, 400]);
    // No pack unit for this page.
    const c: Clip | undefined = chooseClip("context", "rabbit", index, ctx, { unit: -1, k: 1 }, none).clip;
    expect(c).toEqual([0, 100, 400]);
  });
});

describe("timeStretch", () => {
  it("slows a tone down without changing its pitch", () => {
    const sr = 24000;
    const tone = Float32Array.from({ length: sr / 2 }, (_, i) => Math.sin((2 * Math.PI * 200 * i) / sr));
    const slow = timeStretch(tone, sr, 0.7);
    expect(slow.length / tone.length).toBeGreaterThan(1.35);
    expect(slow.length / tone.length).toBeLessThan(1.5);
    // Count zero crossings in the middle: still ~200 Hz.
    const mid = slow.subarray(Math.round(slow.length * 0.25), Math.round(slow.length * 0.75));
    let crossings = 0;
    for (let i = 1; i < mid.length; i++) if (mid[i - 1] < 0 !== mid[i] < 0) crossings++;
    const hz = crossings / 2 / (mid.length / sr);
    expect(hz).toBeGreaterThan(185);
    expect(hz).toBeLessThan(215);
  });
});

describe("unclear in-context clips", () => {
  const u: ContextIndex = { version: 1, units: [{ key: "x", words: ["stop", "thief"], clips: [[5, 0, 300, 0], [5, 400, 300]] }] };
  const none = emptyOverrides();
  it("skips a clip Whisper couldn't hear the word in, unless a grown-up switched it on", () => {
    expect(chooseClip("context", "stop", index, u, { unit: 0, k: 0 }, none).voice).toBe("computer");
    expect(chooseClip("context", "stop", index, u, { unit: 0, k: 0 }, { ...none, ctxOff: ["+0:0"] })).toEqual({ voice: "context", clip: [5, 0, 300, 0], at: "0:0" });
    expect(chooseClip("context", "thief", index, u, { unit: 0, k: 1 }, none).voice).toBe("context");
  });
});

describe("narration words: as read on the page, or a clean clip", () => {
  const idx: NarratorIndex = { version: 1, files: [], words: { rabbit: [[0, 0, 400]], stop: [[0, 500, 300]] }, clean: ["rabbit", "stop"] };
  const c: ContextIndex = { version: 1, units: [{ key: "x", words: ["rabbit", "stop"], clips: [[7, 0, 300], [7, 400, 300]], q: [1] }] };
  const none = emptyOverrides();
  it("plays the page by default", () => {
    expect(chooseClip("context", "rabbit", idx, c, { unit: 0, k: 0 }, none).voice).toBe("context");
  });
  it("swaps narration words for a clean clip, but never dialogue", () => {
    expect(chooseClip("context", "rabbit", idx, c, { unit: 0, k: 0 }, none, "clean")).toEqual({ voice: "words", clip: [0, 0, 400] });
    expect(chooseClip("context", "stop", idx, c, { unit: 0, k: 1 }, none, "clean").voice).toBe("context");
  });
});
