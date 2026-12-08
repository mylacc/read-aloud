/**
 * Small SVG charts for the reading report: bars (one series, a stack, or
 * side by side) and lines for rates over time. Thin columns with a rounded
 * top, hairline grid, a tooltip per column on hover and keyboard focus, and a
 * table view underneath for every value.
 */

export interface Series {
  name: string;
  /** CSS colour, usually a custom property: "var(--series-1)". */
  color: string;
}

export interface Bar {
  label: string;
  /** One value per series; null means no data for this bar. */
  values: (number | null)[];
  /** Extra line for the tooltip ("12 taps of 300 words"). */
  note?: string;
}

export interface BarChartOptions {
  series: Series[];
  bars: Bar[];
  /** Tick and tooltip value format. */
  format: (v: number) => string;
  /** Column headers for the table view. */
  tableHeads?: string[];
  height?: number;
  /**
   * "stack" (default): one column per bar, series stacked into a total.
   * "group": series side by side, for counts that shouldn't be added up.
   * "line": a line per series through the points, for a rate over time;
   * null points are skipped and the line joins the points either side.
   */
  mode?: "stack" | "group" | "line";
  /** Accessible summary of what the chart shows. */
  summary: string;
}

const SVG = "http://www.w3.org/2000/svg";

function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

/** Round up to 1, 2, 2.5 or 5 times a power of ten. */
export function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}

/** A column with a 4px rounded top and a square foot on the baseline. */
function columnPath(x: number, y: number, w: number, h: number, round: boolean): string {
  const r = round ? Math.min(4, w / 2, h) : 0;
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

export function renderBarChart(host: HTMLElement, opts: BarChartOptions): void {
  host.innerHTML = "";
  host.classList.add("chart");
  const wrap = document.createElement("div");
  wrap.className = "chart-plot";
  host.append(wrap);

  if (opts.series.length > 1) {
    const legend = document.createElement("div");
    legend.className = "chart-legend";
    for (const s of opts.series) {
      const item = document.createElement("span");
      const key = document.createElement("i");
      key.style.background = s.color;
      item.append(key, document.createTextNode(s.name));
      legend.append(item);
    }
    host.prepend(legend);
  }

  const tip = document.createElement("div");
  tip.className = "chart-tip";
  tip.hidden = true;
  wrap.append(tip);

  const draw = () => {
    wrap.querySelector("svg")?.remove();
    const width = Math.max(260, wrap.clientWidth || 600);
    const height = opts.height ?? 200;
    const m = { top: 12, right: 8, bottom: 30, left: 44 };
    const plotW = width - m.left - m.right;
    const plotH = height - m.top - m.bottom;
    const mode = opts.mode ?? "stack";
    // What each column reaches up to: the stack's total, or its tallest value.
    const totals = opts.bars.map((b) =>
      mode === "stack" ? b.values.reduce<number>((t, v) => t + (v ?? 0), 0) : Math.max(0, ...b.values.map((v) => v ?? 0)),
    );
    const max = niceMax(Math.max(0, ...totals));
    const y = (v: number) => m.top + plotH - (v / max) * plotH;

    const svg = el("svg", { width, height, viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": opts.summary });
    // Grid and y ticks.
    // Steps that land on round numbers: 5% in 1s, 20 in 5s, 2.5% in 0.5s.
    const mant = max / 10 ** Math.floor(Math.log10(max));
    const steps = Math.abs(mant - 2) < 1e-9 ? 4 : 5;
    for (let k = 0; k <= steps; k++) {
      const v = (max / steps) * k;
      const gy = Math.round(y(v)) + 0.5;
      svg.append(el("line", { x1: m.left, x2: width - m.right, y1: gy, y2: gy, class: k === 0 ? "axis" : "grid" }));
      const t = el("text", { x: m.left - 6, y: gy + 4, "text-anchor": "end", class: "tick" });
      t.textContent = opts.format(v);
      svg.append(t);
    }

    const n = opts.bars.length;
    const band = plotW / Math.max(1, n);
    const barW = Math.max(3, Math.min(24, band * 0.6));
    const labelEvery = Math.ceil((n * 64) / plotW);
    const cxAt = (i: number) => m.left + band * (i + 0.5);
    if (mode === "line") {
      // Lines go under the columns so the dots and hit areas sit on top.
      opts.series.forEach((ser, s) => {
        const pts = opts.bars.flatMap((b, i) => (b.values[s] === null ? [] : [`${cxAt(i)},${y(b.values[s]!)}`]));
        if (pts.length > 1) svg.append(el("path", { d: `M${pts.join("L")}`, fill: "none", stroke: ser.color, class: "line" }));
      });
    }
    const groupW = Math.max(3, Math.min(16, (band * 0.7) / Math.max(1, opts.series.length)));
    opts.bars.forEach((bar, i) => {
      const cx = cxAt(i);
      const g = el("g", { class: "col", tabindex: 0, "aria-label": `${bar.label}: ${describe(bar)}` });
      // Hit area: the whole band, not just the painted column.
      g.append(el("rect", { x: cx - band / 2, y: m.top, width: band, height: plotH, class: "hit" }));
      let base = 0;
      const last = bar.values.reduce<number>((k, v, s) => (v ? s : k), -1);
      bar.values.forEach((v, s) => {
        if (mode === "line") {
          if (v !== null) g.append(el("circle", { cx, cy: y(v), r: 3.5, fill: opts.series[s].color, class: "dot" }));
          return;
        }
        if (!v) return;
        if (mode === "group") {
          const k = opts.series.length;
          const x = cx - (k * groupW + (k - 1) * 2) / 2 + s * (groupW + 2);
          g.append(el("path", { d: columnPath(x, y(v), groupW, Math.max(1, y(0) - y(v)), true), fill: opts.series[s].color }));
          return;
        }
        const top = y(base + v);
        const bottom = y(base) - (base > 0 ? 2 : 0); // 2px surface gap between stacked segments
        const h = Math.max(1, bottom - top);
        g.append(el("path", { d: columnPath(cx - barW / 2, top, barW, h, s === last), fill: opts.series[s].color }));
        base += v;
      });
      if (i % labelEvery === 0) {
        const t = el("text", { x: cx, y: height - 10, "text-anchor": "middle", class: "tick" });
        t.textContent = bar.label.replace(/^(Pages?|Parts?) /, "");
        svg.append(t);
      }
      const show = () => {
        tip.replaceChildren();
        const head = document.createElement("div");
        head.className = "tip-head";
        head.textContent = bar.label;
        tip.append(head);
        bar.values.forEach((v, s) => {
          const row = document.createElement("div");
          row.className = "tip-row";
          const key = document.createElement("i");
          key.style.background = opts.series[s].color;
          const val = document.createElement("b");
          val.textContent = v === null ? "no reading" : opts.format(v);
          row.append(key, val, document.createTextNode(` ${opts.series[s].name}`));
          tip.append(row);
        });
        if (bar.note) {
          const note = document.createElement("div");
          note.className = "tip-note";
          note.textContent = bar.note;
          tip.append(note);
        }
        tip.hidden = false;
        const left = Math.min(Math.max(0, cx - tip.offsetWidth / 2), width - tip.offsetWidth);
        tip.style.left = `${left}px`;
        tip.style.top = `${Math.max(0, y(totals[i]) - tip.offsetHeight - 8)}px`;
        g.classList.add("hover");
      };
      const hide = () => {
        tip.hidden = true;
        g.classList.remove("hover");
      };
      g.addEventListener("pointerenter", show);
      g.addEventListener("pointerleave", hide);
      g.addEventListener("focus", show);
      g.addEventListener("blur", hide);
      svg.append(g);
    });
    wrap.prepend(svg);
  };

  const describe = (bar: Bar) =>
    bar.values.map((v, s) => `${v === null ? "no reading" : opts.format(v)} ${opts.series[s].name}`).join(", ");

  draw();
  let last = wrap.clientWidth;
  new ResizeObserver(() => {
    if (Math.abs(wrap.clientWidth - last) > 4) {
      last = wrap.clientWidth;
      draw();
    }
  }).observe(wrap);

  // Table view: every value without hovering.
  const details = document.createElement("details");
  details.className = "chart-table";
  const sum = document.createElement("summary");
  sum.textContent = "Show as a table";
  const table = document.createElement("table");
  const head = table.createTHead().insertRow();
  for (const h of opts.tableHeads ?? ["", ...opts.series.map((s) => s.name), ""]) {
    const th = document.createElement("th");
    th.textContent = h;
    head.append(th);
  }
  const body = table.createTBody();
  for (const bar of opts.bars) {
    const row = body.insertRow();
    row.insertCell().textContent = bar.label;
    for (const v of bar.values) row.insertCell().textContent = v === null ? "—" : opts.format(v);
    row.insertCell().textContent = bar.note ?? "";
  }
  details.append(sum, table);
  host.append(details);
}
