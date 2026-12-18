/**
 * Custom pronunciation overrides managed by grown-ups ("quinoa" → "Keen-wah").
 *
 * Syncs with /api/pronunciations on the book server so every device agrees, with
 * a localStorage mirror for offline reading (and graceful fallback if the server
 * container hasn't been restarted yet).
 */

import { setCustomPronunciations } from "./speech";

export interface PronunciationProfile {
  /** Lower-case word → phonetic spelling spoken by the computer voice. */
  entries: Record<string, string>;
  /** Last modification timestamp (ms); 0 for defaults. */
  updated: number;
}

const KEY = "read-aloud.pronunciations.v1";

/** Normalize one word key ("Quinoa!" → "quinoa"). Letters and apostrophes only. */
export function cleanWordKey(word: string): string {
  return word
    .normalize("NFKC")
    .replace(/[‘’ʼ]/g, "'")
    .trim()
    .toLowerCase()
    .replace(/^[^a-z]+|[^a-z']+$/g, "");
}

/** Normalize one phonetic replacement ("  Keen-wah  " → "Keen-wah"). */
export function cleanSayAs(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 60);
}

export function cleanPronunciations(raw: unknown): PronunciationProfile {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<PronunciationProfile>;
  const entries: Record<string, string> = {};
  if (r.entries && typeof r.entries === "object") {
    for (const [k, v] of Object.entries(r.entries)) {
      if (typeof v !== "string") continue;
      const word = cleanWordKey(k);
      const say = cleanSayAs(v);
      if (word && word.length <= 40 && say) entries[word] = say;
    }
  }
  return {
    entries,
    updated: typeof r.updated === "number" && Number.isFinite(r.updated) ? r.updated : 0,
  };
}

export function readLocalPronunciations(): PronunciationProfile {
  try {
    return cleanPronunciations(JSON.parse(localStorage.getItem(KEY) ?? "null"));
  } catch {
    return { entries: {}, updated: 0 };
  }
}

function writeLocal(p: PronunciationProfile): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* storage unavailable */
  }
}

async function put(p: PronunciationProfile): Promise<boolean> {
  try {
    const r = await fetch("/api/pronunciations", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(p),
    });
    return r.ok;
  } catch {
    return false;
  }
}

export async function syncPronunciations(): Promise<{ profile: PronunciationProfile; onServer: boolean }> {
  const local = readLocalPronunciations();
  setCustomPronunciations(local.entries);
  try {
    const r = await fetch("/api/pronunciations", { cache: "no-store" });
    if (!r.ok) return { profile: local, onServer: false };
    const remote = cleanPronunciations(await r.json());
    if (remote.updated >= local.updated) {
      writeLocal(remote);
      setCustomPronunciations(remote.entries);
      return { profile: remote, onServer: true };
    }
    return { profile: local, onServer: await put(local) };
  } catch {
    return { profile: local, onServer: false };
  }
}

export async function savePronunciations(entries: Record<string, string>): Promise<{ profile: PronunciationProfile; onServer: boolean }> {
  const profile = cleanPronunciations({ entries, updated: Date.now() });
  writeLocal(profile);
  setCustomPronunciations(profile.entries);
  return { profile, onServer: await put(profile) };
}
