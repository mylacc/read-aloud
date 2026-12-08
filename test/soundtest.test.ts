import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PronDict, SOUNDS } from "../src/lib/phonics";
import { resolveTestWords, SOUND_GROUPS, SOUND_TEST_WORDS } from "../src/lib/soundtest";

const dictText = fs.readFileSync(path.resolve(__dirname, "../public/pron.txt"), "utf8");
const dict = new PronDict(dictText);

describe("soundtest", () => {
  it("decodes every test word cleanly and covers all 47 sounds", () => {
    const { words, covered, missing } = resolveTestWords(dict);
    expect(words.map((w) => w.entry.word)).toEqual(SOUND_TEST_WORDS.map((w) => w.word));
    expect(missing).toEqual([]);
    expect(covered.size).toBe(SOUNDS.length);
  });

  it("groups every sound in SOUNDS exactly once without duplicates", () => {
    const grouped = SOUND_GROUPS.flatMap((g) => g.ids);
    const allIds = SOUNDS.map((s) => s.id);
    expect(new Set(grouped).size).toBe(grouped.length);
    expect(new Set(grouped)).toEqual(new Set(allIds));
  });
});
