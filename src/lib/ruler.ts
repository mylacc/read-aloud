/**
 * Optional Reading Focus Ruler for text books.
 *
 * Displays a gentle horizontal reading band over the text column that never
 * blocks word taps (`pointer-events: none` on the band), while offering:
 * - Auto-alignment to any tapped word's line (`moveToElement(el)`)
 * - Touch/pointer drag handle on the right edge so the reader can glide it
 *   smoothly down a page on a touchscreen without scrolling the page.
 */

export interface ReadingRuler {
  /** Show or hide the ruler (only active in text books when enabled in Aa settings). */
  setActive(active: boolean): void;
  /** Center the reading band over a tapped word or line element. */
  moveToElement(el: HTMLElement): void;
  /** Re-clamp height/position after font size or viewport changes. */
  refresh(): void;
}

const MIN_BAND_PX = 38;
const MAX_BAND_PX = 96;

export function initReadingRuler(): ReadingRuler {
  const overlay = document.createElement("div");
  overlay.className = "reading-ruler";
  overlay.hidden = true;
  overlay.setAttribute("aria-hidden", "true");

  const topShade = document.createElement("div");
  topShade.className = "ruler-shade ruler-top";
  const band = document.createElement("div");
  band.className = "ruler-band";
  const bottomShade = document.createElement("div");
  bottomShade.className = "ruler-shade ruler-bottom";

  const handle = document.createElement("button");
  handle.type = "button";
  handle.className = "ruler-handle";
  handle.setAttribute("aria-label", "Move reading ruler");
  handle.title = "Drag to move reading ruler";
  handle.textContent = "⋮";
  band.append(handle);

  overlay.append(topShade, band, bottomShade);
  document.body.append(overlay);

  let active = false;
  let centerY = Math.round(window.innerHeight * 0.36);
  let bandHeight = 52;

  function computeBandHeight(): number {
    const sample = document.querySelector<HTMLElement>("#text-reader p");
    if (sample) {
      const lh = parseFloat(getComputedStyle(sample).lineHeight);
      if (Number.isFinite(lh) && lh > 16) {
        return Math.max(MIN_BAND_PX, Math.min(MAX_BAND_PX, Math.round(lh * 1.18)));
      }
    }
    return 52;
  }

  function layout(): void {
    if (!active) return;
    const barBottom = document.querySelector(".reading-bar")?.getBoundingClientRect().bottom ?? 52;
    const minY = barBottom + bandHeight / 2 + 4;
    const maxY = Math.max(minY, window.innerHeight - bandHeight / 2 - 8);
    centerY = Math.max(minY, Math.min(maxY, centerY));
    const top = Math.round(centerY - bandHeight / 2);
    const bottom = top + bandHeight;
    topShade.style.height = `${Math.max(0, top)}px`;
    band.style.top = `${top}px`;
    band.style.height = `${bandHeight}px`;
    bottomShade.style.top = `${bottom}px`;
  }

  let dragging = false;
  let pointerId = -1;
  let dragOffset = 0;

  handle.addEventListener("pointerdown", (e) => {
    dragging = true;
    pointerId = e.pointerId;
    dragOffset = e.clientY - centerY;
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("dragging");
    e.preventDefault();
  });

  handle.addEventListener("pointermove", (e) => {
    if (!dragging || e.pointerId !== pointerId) return;
    centerY = e.clientY - dragOffset;
    layout();
  });

  const endDrag = (e: PointerEvent) => {
    if (!dragging || e.pointerId !== pointerId) return;
    dragging = false;
    pointerId = -1;
    handle.classList.remove("dragging");
  };
  handle.addEventListener("pointerup", endDrag);
  handle.addEventListener("pointercancel", endDrag);

  handle.addEventListener("keydown", (e) => {
    if (!active) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      centerY += Math.round(bandHeight * 0.85);
      layout();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      centerY -= Math.round(bandHeight * 0.85);
      layout();
    }
  });

  window.addEventListener("resize", layout);

  return {
    setActive(on: boolean) {
      active = on;
      overlay.hidden = !on;
      if (on) {
        bandHeight = computeBandHeight();
        layout();
      }
    },
    moveToElement(el: HTMLElement) {
      if (!active) return;
      const r = el.getBoundingClientRect();
      if (r.height > 0) {
        bandHeight = computeBandHeight();
        centerY = r.top + r.height / 2;
        layout();
      }
    },
    refresh() {
      if (!active) return;
      bandHeight = computeBandHeight();
      layout();
    },
  };
}
