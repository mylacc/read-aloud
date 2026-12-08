import { execSync } from "node:child_process";
import { configDefaults, defineConfig } from "vitest/config";

/** Build stamp embedded for diagnostics and optional bug reports. */
function buildStamp(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  if (process.env.EBOOKS_COMMIT) return `${date} ${process.env.EBOOKS_COMMIT}`;
  try {
    const commit = execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    const dirty = execSync("git status --porcelain", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim() ? "+" : "";
    return `${date} ${commit}${dirty}`;
  } catch {
    return date;
  }
}

export default defineConfig({
  define: { __BUILD__: JSON.stringify(buildStamp()) },
  server: { port: 5178, strictPort: true },
  build: {
    rollupOptions: {
      input: {
        main: "index.html",
        reader: "reader.html",
        review: "review.html",
        practice: "practice.html",
        sounds: "sounds.html",
      },
    },
  },
  test: { environment: "jsdom", testTimeout: 15000, exclude: [...configDefaults.exclude] },
});
