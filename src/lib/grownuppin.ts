/**
 * The grown-ups' PIN: press and hold alone stopped keeping a child out of the grown-up
 * tools, so once a PIN is set those long presses also ask for it.
 *
 * One PIN for every device: it is kept on the book server (GET/PUT /api/grownup-pin, the
 * file grownup-pin.json in its data folder) as a salted hash, never the digits. Each device
 * keeps a copy so the lock still holds when the server can't be reached. Without a book
 * server (or with one too old to keep a PIN) the PIN lives on the device alone.
 *
 * Forgotten PIN: delete grownup-pin.json on the book server. Devices drop their copy the
 * next time they see the server has none.
 *
 * This keeps a child out; it is not security. Anyone on the network can read the hash, and
 * four digits fall to guessing in a blink.
 */

export interface PinRecord {
  salt: string;
  /** sha256(salt + ":" + pin), hex. */
  hash: string;
  /** Device copy only: this record came from (or went to) the book server. */
  shared?: boolean;
}

export interface PinState {
  pin: PinRecord | null;
  /** Where a new PIN would be kept. */
  where: "server" | "device";
}

const KEY = "read-aloud.grownupPin";
const TRIES_KEY = "read-aloud.grownupPinTries";
const API = "/api/grownup-pin";

/** Wrong tries in a row before guessing has to wait, and for how long. */
export const FREE_TRIES = 5;
export const WAIT_MS = 60_000;
/** After the right PIN, further long presses go straight through for this long (cut short when the device is put down). */
export const UNLOCK_MS = 2 * 60_000;

// ---------- hashing ----------

const K = new Uint32Array(64);
{
  // The first 32 bits of the fractional parts of the cube roots of the first 64 primes.
  let n = 0;
  for (let p = 2; n < 64; p++) {
    let prime = true;
    for (let d = 2; d * d <= p; d++) if (p % d === 0) prime = false;
    if (prime) K[n++] = (Math.cbrt(p) % 1) * 2 ** 32;
  }
}

/**
 * SHA-256, hex. crypto.subtle only exists on https pages and the book server is plain http
 * on the home network, so this is done by hand.
 */
export function sha256(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const blocks = ((bytes.length + 8) >> 6) + 1;
  const data = new Uint8Array(blocks * 64);
  data.set(bytes);
  data[bytes.length] = 0x80;
  const view = new DataView(data.buffer);
  view.setUint32(data.length - 8, Math.floor(bytes.length / 2 ** 29));
  view.setUint32(data.length - 4, (bytes.length << 3) >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rot = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < data.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rot(w[i - 15], 7) ^ rot(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rot(w[i - 2], 17) ^ rot(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
    h[5] += f;
    h[6] += g;
    h[7] += hh;
  }
  return [...h].map((x) => x.toString(16).padStart(8, "0")).join("");
}

// ---------- the PIN itself ----------

/** What's wrong with a new PIN, or null when it will do. */
export function pinProblem(pin: string): string | null {
  return /^\d{4,8}$/.test(pin) ? null : "Use 4 to 8 digits.";
}

export function makePin(pin: string, salt = randomSalt()): PinRecord {
  return { salt, hash: sha256(`${salt}:${pin}`) };
}

export function pinMatches(rec: PinRecord, pin: string): boolean {
  return sha256(`${rec.salt}:${pin}`) === rec.hash;
}

function randomSalt(): string {
  return [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function asRecord(x: unknown): PinRecord | null {
  const r = x as PinRecord | null;
  return r && typeof r.salt === "string" && typeof r.hash === "string" && /^[0-9a-f]{64}$/.test(r.hash) ? { salt: r.salt, hash: r.hash } : null;
}

// ---------- where it is kept ----------

function readLocal(): PinRecord | null {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null");
    const rec = asRecord(raw);
    return rec && { ...rec, shared: raw.shared === true };
  } catch {
    return null;
  }
}

function writeLocal(rec: PinRecord | null): void {
  try {
    if (rec) localStorage.setItem(KEY, JSON.stringify(rec));
    else localStorage.removeItem(KEY);
  } catch {
    /* private mode: the book server's copy still counts */
  }
}

/** The book server's PIN; undefined when there is no book server, it can't be reached, or it is too old to keep one. */
async function serverPin(): Promise<PinRecord | null | undefined> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 5000);
  try {
    const r = await fetch(API, { cache: "no-store", signal: ctl.signal });
    if (!r.ok) return undefined;
    const data = await r.json();
    return data && typeof data === "object" && "pin" in data ? asRecord(data.pin) : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(t);
  }
}

async function putServer(rec: PinRecord | null): Promise<void> {
  const r = await fetch(API, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pin: rec && { salt: rec.salt, hash: rec.hash } }),
  });
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
}

/** The PIN in force right now (null: none set, so press and hold is enough). */
export async function loadPin(): Promise<PinState> {
  const local = readLocal();
  const server = await serverPin();
  if (server === undefined) return { pin: local, where: local?.shared ? "server" : "device" };
  if (server) {
    writeLocal({ ...server, shared: true });
    return { pin: server, where: "server" };
  }
  if (local && !local.shared) {
    // Set on this device before the book server could keep one: from now on it is everyone's.
    try {
      await putServer(local);
      writeLocal({ ...local, shared: true });
    } catch {
      return { pin: local, where: "device" };
    }
    return { pin: local, where: "server" };
  }
  // Turned off on another device, or the forgotten PIN's file was deleted on the server.
  if (local) writeLocal(null);
  return { pin: null, where: "server" };
}

/** Set, change (rec) or turn off (null) the PIN. Throws when it belongs on the book server and the server didn't take it. */
export async function savePin(rec: PinRecord | null, where: PinState["where"]): Promise<void> {
  if (where === "server") await putServer(rec);
  writeLocal(rec && { salt: rec.salt, hash: rec.hash, shared: where === "server" });
  clearTries();
}

// ---------- guessing ----------

interface Tries {
  fails: number;
  until: number;
}

function readTries(): Tries {
  try {
    const t = JSON.parse(localStorage.getItem(TRIES_KEY) ?? "null");
    if (t && typeof t.fails === "number" && typeof t.until === "number") return t;
  } catch {
    /* start over */
  }
  return { fails: 0, until: 0 };
}

function clearTries(): void {
  try {
    localStorage.removeItem(TRIES_KEY);
  } catch {
    /* nothing kept */
  }
}

/** How long (ms) until another try is allowed; 0 = go ahead. */
export function tryWait(now = Date.now()): number {
  // A clock set back can't stretch the wait past its length.
  return Math.min(WAIT_MS, Math.max(0, readTries().until - now));
}

/**
 * One try at the PIN. After FREE_TRIES wrong ones in a row every further wrong try costs
 * a WAIT_MS wait, so tapping through 0000, 0001, ... gets nowhere.
 */
export function tryPin(rec: PinRecord, pin: string, now = Date.now()): "ok" | "wrong" | "wait" {
  if (tryWait(now)) return "wait";
  if (pinMatches(rec, pin)) {
    clearTries();
    return "ok";
  }
  const fails = readTries().fails + 1;
  try {
    localStorage.setItem(TRIES_KEY, JSON.stringify({ fails, until: fails >= FREE_TRIES ? now + WAIT_MS : 0 }));
  } catch {
    /* no storage: no waits */
  }
  return fails >= FREE_TRIES ? "wait" : "wrong";
}
