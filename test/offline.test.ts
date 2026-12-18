// @vitest-environment jsdom
import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { clearPendingProgress, formatBytes, friendlyOfflineError, queuePendingProgress, readPendingProgress } from "../src/lib/offline";

afterEach(() => {
  localStorage.clear();
});

describe("offline PWA & reading progress queue", () => {
  it("queues and clears offline reading progress cleanly", () => {
    expect(readPendingProgress()).toEqual({});
    queuePendingProgress("book1", 42, 1000);
    queuePendingProgress("book2", 7, 2000);
    expect(readPendingProgress()).toEqual({
      book1: { position: 42, opened: 1000 },
      book2: { position: 7, opened: 2000 },
    });
    clearPendingProgress("book1");
    expect(readPendingProgress()).toEqual({ book2: { position: 7, opened: 2000 } });
  });

  it("formats offline download sizes cleanly", () => {
    expect(formatBytes(512 * 1024)).toBe("512 KB");
    expect(formatBytes(4.5 * 1024 * 1024)).toBe("4.5 MB");
    expect(formatBytes(48 * 1024 * 1024)).toBe("48 MB");
  });

  it("formats friendly messages when an offline download is interrupted by screen sleep", () => {
    const partial = friendlyOfflineError(new TypeError("Failed to fetch"), 90, 196);
    expect(partial).toContain("90 of 196 pages");
    expect(partial).toContain("screen turned off");
    expect(partial).toContain("Resume offline");

    const zero = friendlyOfflineError(new TypeError("Failed to fetch"), 0, 196);
    expect(zero).toContain("screen turned off");
  });

  it("ships valid PWA manifest, PNG icons (192 & 512), and Service Worker", () => {
    const manifest = JSON.parse(fs.readFileSync("public/manifest.webmanifest", "utf8")) as {
      start_url: string;
      display: string;
      icons: { src: string; sizes: string; type: string }[];
    };
    expect(manifest.start_url).toBe("./reader.html");
    expect(manifest.display).toBe("standalone");
    expect(manifest.icons.map((i) => i.sizes)).toEqual(expect.arrayContaining(["192x192", "512x512"]));
    expect(fs.statSync("public/icon-192.png").size).toBeGreaterThan(200);
    expect(fs.statSync("public/icon-512.png").size).toBeGreaterThan(500);
    const sw = fs.readFileSync("public/sw.js", "utf8");
    expect(sw).toContain("read-aloud-shell-v1");
    expect(sw).toContain("./reader.html");
    expect(sw).toContain("./pron.txt");
  });
});
