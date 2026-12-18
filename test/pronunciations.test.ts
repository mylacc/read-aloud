// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanPronunciations, cleanSayAs, cleanWordKey } from "../src/lib/pronunciations";
import { applyPronunciations, getCustomPronunciations, setCustomPronunciations, speakable, spellDotted } from "../src/lib/speech";

afterEach(() => {
  setCustomPronunciations({});
});

describe("custom pronunciation overrides", () => {
  it("cleans word keys, phonetic spellings, and stored payloads safely", () => {
    expect(cleanWordKey("  Quinoa! ")).toBe("quinoa");
    expect(cleanWordKey("Clara’s")).toBe("clara's");
    expect(cleanSayAs("  Keen-wah   ")).toBe("Keen-wah");

    const cleaned = cleanPronunciations({
      entries: { "Quinoa!": "Keen-wah", "": "ignored", "Siobhan": "  Shih-vawn ", "bad": 123 },
      updated: 42,
    });
    expect(cleaned).toEqual({
      entries: { quinoa: "Keen-wah", siobhan: "Shih-vawn" },
      updated: 42,
    });
  });

  it("applies custom overrides to spoken text while keeping boundary offsets aligned", () => {
    setCustomPronunciations({ quinoa: "Keen-wah", siobhan: "Shih-vawn" });
    expect(getCustomPronunciations()).toEqual({ quinoa: "Keen-wah", siobhan: "Shih-vawn" });

    const text = "Siobhan ordered quinoa today.";
    const res = applyPronunciations(text);
    expect(res.said).toBe("Shih-vawn ordered Keen-wah today.");

    // Offset of "today" in the respelled string maps back to "today" in the original string.
    const idxSaid = res.said.indexOf("today");
    const idxOrig = text.indexOf("today");
    expect(res.position(idxSaid)).toBe(idxOrig);
  });

  it("inherits base custom pronunciations for possessives with straight or curly apostrophes", () => {
    setCustomPronunciations({ siobhan: "Shih-vawn", zylar: "Zye-lar" });
    expect(applyPronunciations("Siobhan's map and Zylar’s lantern").said).toBe("Shih-vawn's map and Zye-lar's lantern");
  });

  it("handles dotted acronyms and stretched A screams cleanly", () => {
    expect(spellDotted("R.O.F.L.")).toBe("R O F L.");
    expect(speakable("AAAA!")).toBe("Ahh!");
    expect(speakable("ADHD")).toBe("ADHD");
  });
});
