// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FREE_TRIES, loadPin, makePin, pinMatches, pinProblem, savePin, sha256, tryPin, tryWait, WAIT_MS, type PinRecord } from "../src/lib/grownuppin";

const KEY = "read-aloud.grownupPin";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** A book server that keeps a PIN (or `undefined`: one too old to, answering 404). */
function server(start: PinRecord | null | undefined) {
  const s = { pin: start, puts: 0, down: false };
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    if (s.down) throw new TypeError("Failed to fetch");
    if (s.pin === undefined) return json({ error: "not found" }, 404);
    if (init?.method === "PUT") {
      s.puts++;
      s.pin = JSON.parse(init.body as string).pin;
      return json({ ok: true, pin: s.pin });
    }
    return json({ pin: s.pin });
  });
  return s;
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe("grown-ups' PIN", () => {
  it("hashes with real SHA-256", () => {
    expect(sha256("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    // Two blocks, and the length that just spills into a second one.
    expect(sha256("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
    expect(sha256("a".repeat(56))).toBe("b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a");
  });

  it("takes 4 to 8 digits and nothing else", () => {
    expect(pinProblem("2468")).toBeNull();
    expect(pinProblem("24681357")).toBeNull();
    for (const bad of ["", "246", "246813579", "24a8", "24 68"]) expect(pinProblem(bad)).toBeTruthy();
  });

  it("keeps a salted hash, never the digits", () => {
    const rec = makePin("2468");
    expect(JSON.stringify(rec)).not.toContain("2468");
    expect(pinMatches(rec, "2468")).toBe(true);
    expect(pinMatches(rec, "2469")).toBe(false);
    expect(makePin("2468").hash).not.toBe(rec.hash);
  });

  it("with no PIN anywhere there is nothing to ask for", async () => {
    server(null);
    expect(await loadPin()).toEqual({ pin: null, where: "server" });
    server(undefined);
    expect(await loadPin()).toEqual({ pin: null, where: "device" });
  });

  it("a PIN set on one device is the PIN on every device", async () => {
    const s = server(null);
    await savePin(makePin("2468"), "server");
    expect(s.pin && pinMatches(s.pin, "2468")).toBe(true);
    expect(s.pin).not.toHaveProperty("shared");
    localStorage.clear(); // another device
    const { pin, where } = await loadPin();
    expect(where).toBe("server");
    expect(pin && pinMatches(pin, "2468")).toBe(true);
  });

  it("still locks when the book server can't be reached", async () => {
    const s = server(makePin("2468"));
    await loadPin();
    s.down = true;
    const { pin, where } = await loadPin();
    expect(pin && pinMatches(pin, "2468")).toBe(true);
    expect(where).toBe("server");
    await expect(savePin(null, where)).rejects.toThrow();
    expect(localStorage.getItem(KEY)).not.toBeNull();
  });

  it("forgotten PIN: once its file is gone from the book server, devices let go of their copy", async () => {
    const s = server(makePin("2468"));
    await loadPin();
    s.pin = null; // grownup-pin.json deleted
    expect((await loadPin()).pin).toBeNull();
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(s.puts).toBe(0);
  });

  it("without a book server that keeps PINs, the PIN stays on the device", async () => {
    server(undefined);
    await savePin(makePin("2468"), "device");
    const { pin, where } = await loadPin();
    expect(where).toBe("device");
    expect(pin && pinMatches(pin, "2468")).toBe(true);
  });

  it("a device's own PIN moves to the book server once it can keep one", async () => {
    server(undefined);
    await savePin(makePin("2468"), "device");
    const s = server(null);
    expect((await loadPin()).where).toBe("server");
    expect(s.pin && pinMatches(s.pin, "2468")).toBe(true);
    // The server's PIN wins over a different one set on another device meanwhile.
    localStorage.setItem(KEY, JSON.stringify(makePin("1111")));
    const { pin } = await loadPin();
    expect(pin && pinMatches(pin, "2468")).toBe(true);
    expect(s.puts).toBe(1);
  });

  it("wrong tries run out, then each one costs a wait", () => {
    const rec = makePin("2468");
    const t0 = 1_000_000;
    for (let k = 1; k < FREE_TRIES; k++) expect(tryPin(rec, String(1000 + k), t0)).toBe("wrong");
    expect(tryPin(rec, "9999", t0)).toBe("wait");
    expect(tryWait(t0 + 1000)).toBe(WAIT_MS - 1000);
    // Even the right PIN waits its turn.
    expect(tryPin(rec, "2468", t0 + 1000)).toBe("wait");
    expect(tryPin(rec, "0000", t0 + WAIT_MS)).toBe("wait");
    expect(tryWait(t0 + WAIT_MS + 1)).toBe(WAIT_MS - 1);
    expect(tryPin(rec, "2468", t0 + 2 * WAIT_MS)).toBe("ok");
    expect(tryPin(rec, "0000", t0 + 2 * WAIT_MS)).toBe("wrong");
  });
});
