// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from "vitest";
import { renderBarChart } from "../src/lib/barchart";

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

const fmt = (v: number) => String(v);

describe("renderBarChart", () => {
  it("line mode draws one line through the points it has and skips weeks with no reading", () => {
    const host = document.createElement("div");
    renderBarChart(host, {
      series: [{ name: "rate", color: "red" }],
      bars: [{ label: "a", values: [0.1] }, { label: "b", values: [null] }, { label: "c", values: [0.05] }],
      format: fmt,
      summary: "x",
      mode: "line",
    });
    expect(host.querySelectorAll("path.line")).toHaveLength(1);
    expect(host.querySelector("path.line")!.getAttribute("d")!.match(/[ML]/g)).toHaveLength(2);
    expect(host.querySelectorAll("circle.dot")).toHaveLength(2);
  });

  it("group mode puts series side by side instead of stacking them", () => {
    const host = document.createElement("div");
    renderBarChart(host, {
      series: [
        { name: "holds", color: "red" },
        { name: "taps", color: "blue" },
      ],
      bars: [{ label: "a", values: [4, 4] }],
      format: fmt,
      summary: "x",
      mode: "group",
    });
    const cols = [...host.querySelectorAll(".col path")].map((p) => p.getAttribute("d")!);
    expect(cols).toHaveLength(2);
    // Same height (both start their top at the same y), different x.
    const top = (d: string) => d.match(/V([\d.]+)/)![1];
    const left = (d: string) => d.match(/^M([\d.]+)/)![1];
    expect(top(cols[0])).toBe(top(cols[1]));
    expect(left(cols[0])).not.toBe(left(cols[1]));
  });
});
