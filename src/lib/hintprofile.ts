/**
 * The grown-ups' sound-it-out settings that belong to the reader, not to one
 * book: the patterns ticked as known and how many hints come before the word.
 *
 * They live on the book server (/api/hints) so every device agrees, with a copy
 * on the device so the reader works offline and against a book server that
 * doesn't have that route yet. Whichever copy was changed last wins.
 */

import { DEFAULT_PROFILE, type HintProfile } from "./hintladder";
import { MARK_TERMS, PATTERNS } from "./phonics";

export interface StoredProfile extends HintProfile {
  /** When a grown-up last changed it (ms); 0 for the defaults. */
  updated: number;
}

const KEY = "read-aloud.hints.v1";
const IDS = new Set(PATTERNS.map((p) => p.id));

/** Whatever was stored, made safe: known pattern ids only (defaulting to all patterns on when unset), 1 or 2 steps. */
export function cleanProfile(raw: unknown): StoredProfile {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<StoredProfile>;
  const known = Array.isArray(r.known)
    ? [...new Set(r.known.filter((k): k is string => typeof k === "string" && IDS.has(k)))]
    : [...DEFAULT_PROFILE.known];
  return {
    known,
    maxSteps: r.maxSteps === 1 ? 1 : DEFAULT_PROFILE.maxSteps,
    glowFirst: r.glowFirst === true,
    marks: r.marks !== false,
    terms: MARK_TERMS.find((t) => t.id === r.terms)?.id ?? DEFAULT_PROFILE.terms,
    updated: typeof r.updated === "number" && Number.isFinite(r.updated) ? r.updated : 0,
  };
}

export function readLocalProfile(): StoredProfile {
  try {
    return cleanProfile(JSON.parse(localStorage.getItem(KEY) ?? "null"));
  } catch {
    return cleanProfile(null);
  }
}

function writeLocal(p: StoredProfile): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* storage unavailable: the settings last until the page closes */
  }
}

async function put(p: StoredProfile): Promise<boolean> {
  try {
    const r = await fetch("/api/hints", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(p) });
    return r.ok;
  } catch {
    return false;
  }
}

/**
 * Bring the device's copy and the book server's together. `onServer` is false
 * when the server couldn't be reached or doesn't keep these settings yet.
 */
export async function syncProfile(): Promise<{ profile: StoredProfile; onServer: boolean }> {
  const local = readLocalProfile();
  try {
    const r = await fetch("/api/hints", { cache: "no-store" });
    if (!r.ok) return { profile: local, onServer: false };
    const raw: unknown = await r.json();
    const remote = cleanProfile(raw);
    // A book server from before a setting existed doesn't send it back: this device's choice stands.
    const has = (key: string) => !!raw && typeof raw === "object" && key in raw;
    if (!has("marks")) remote.marks = local.marks;
    if (!has("terms")) remote.terms = local.terms;
    if (remote.updated === 0 && local.updated === 0) {
      // Neither device nor server has saved a custom checklist yet: default all patterns on.
      return { profile: cleanProfile(null), onServer: true };
    }
    if (remote.updated >= local.updated) {
      writeLocal(remote);
      return { profile: remote, onServer: true };
    }
    return { profile: local, onServer: await put(local) };
  } catch {
    return { profile: local, onServer: false };
  }
}

/** Save a change a grown-up just made. Resolves to whether the book server has it too. */
export async function saveProfile(p: HintProfile): Promise<{ profile: StoredProfile; onServer: boolean }> {
  const profile = cleanProfile({ ...p, updated: Date.now() });
  writeLocal(profile);
  return { profile, onServer: await put(profile) };
}

/**
 * The known patterns after a grown-up ticks or unticks one pattern, a whole
 * category, or every pattern at once. Kept in checklist order.
 */
export function tickPatterns(known: string[], target: { pattern?: string; group?: string; all?: boolean }, on: boolean): string[] {
  if (target.all) return on ? PATTERNS.map((p) => p.id) : [];
  const ids = target.pattern ? [target.pattern] : PATTERNS.filter((p) => p.group === target.group).map((p) => p.id);
  const set = new Set(known);
  for (const id of ids) {
    if (on) set.add(id);
    else set.delete(id);
  }
  return PATTERNS.map((p) => p.id).filter((id) => set.has(id));
}
