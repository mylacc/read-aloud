/**
 * Zoom for the page reader: pinch, double-tap on the page (not on a word), ctrl+wheel or
 * trackpad pinch, and the magnifier button. Zooming widens the page frame inside a scrolling
 * stage, so the word boxes (positioned in % of the frame) stay on their words at any zoom.
 */

const MAX_ZOOM = 5;
const TAP_ZOOM = 2.5;

export interface PageZoom {
  readonly zoom: number;
  /** True while two fingers are (or just were) on the page; taps and swipes should be ignored. */
  readonly gesturing: boolean;
  set(zoom: number, clientX?: number, clientY?: number): void;
  reset(): void;
}

export function initPageZoom(stage: HTMLElement, frame: HTMLElement, onChange: (zoom: number) => void): PageZoom {
  let zoom = 1;
  let fitWidth = 0;
  let pinch: { dist: number; zoom: number } | null = null;
  let pinchEndedAt = 0;
  let lastTap = { at: 0, x: 0, y: 0 };
  let lastTouchZoomAt = 0;

  /** Page point (fractions of the frame) under a screen point. */
  function pageAt(clientX: number, clientY: number): { fx: number; fy: number } {
    const r = frame.getBoundingClientRect();
    return { fx: (clientX - r.left) / r.width, fy: (clientY - r.top) / r.height };
  }

  function set(next: number, clientX?: number, clientY?: number): void {
    next = Math.max(1, Math.min(MAX_ZOOM, next));
    if (next === zoom) return;
    const s0 = stage.getBoundingClientRect();
    const cx = clientX ?? s0.left + s0.width / 2;
    const cy = clientY ?? s0.top + Math.min(s0.height, innerHeight - s0.top) / 2;
    const { fx, fy } = pageAt(cx, cy);
    if (zoom === 1) fitWidth = frame.getBoundingClientRect().width;
    zoom = next;

    if (zoom === 1) {
      stage.classList.remove("zoomed");
      stage.style.top = "";
      frame.style.width = "";
      onChange(zoom);
      return;
    }
    if (!stage.classList.contains("zoomed")) {
      // The stage becomes a full-width scroller under the toolbar.
      const bar = document.querySelector<HTMLElement>(".reading-bar");
      stage.style.top = `${bar ? bar.getBoundingClientRect().bottom : 0}px`;
      stage.classList.add("zoomed");
    }
    frame.style.width = `${fitWidth * zoom}px`;
    // Keep the pinched (or tapped) point under the finger.
    const f = frame.getBoundingClientRect();
    stage.scrollLeft += f.left + fx * f.width - cx;
    stage.scrollTop += f.top + fy * f.height - cy;
    onChange(zoom);
  }

  const dist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const mid = (t: TouchList) => [(t[0].clientX + t[1].clientX) / 2, (t[0].clientY + t[1].clientY) / 2] as const;

  stage.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length === 2) pinch = { dist: dist(e.touches), zoom };
    },
    { passive: true },
  );
  stage.addEventListener(
    "touchmove",
    (e) => {
      if (!pinch || e.touches.length !== 2) return;
      e.preventDefault();
      const [x, y] = mid(e.touches);
      set(pinch.zoom * (dist(e.touches) / pinch.dist), x, y);
    },
    { passive: false },
  );
  stage.addEventListener("touchend", (e) => {
    if (pinch) {
      if (e.touches.length < 2) {
        pinch = null;
        pinchEndedAt = Date.now();
        if (zoom < 1.15) set(1);
      }
      return;
    }
    // Double-tap on the page (not a word) zooms in there, or back out.
    if (e.changedTouches.length !== 1 || Date.now() - pinchEndedAt < 400) return;
    if ((e.target as HTMLElement).closest(".wb, [data-no-zoom]")) return;
    const t = e.changedTouches[0];
    const now = Date.now();
    if (now - lastTap.at < 320 && Math.hypot(t.clientX - lastTap.x, t.clientY - lastTap.y) < 40) {
      e.preventDefault();
      lastTap.at = 0;
      lastTouchZoomAt = now;
      set(zoom > 1 ? 1 : TAP_ZOOM, t.clientX, t.clientY);
    } else {
      lastTap = { at: now, x: t.clientX, y: t.clientY };
    }
  });
  stage.addEventListener("dblclick", (e) => {
    if (Date.now() - lastTouchZoomAt < 800 || (e.target as HTMLElement).closest(".wb, [data-no-zoom]")) return;
    set(zoom > 1 ? 1 : TAP_ZOOM, e.clientX, e.clientY);
  });
  // Trackpad pinch and ctrl+scroll on a computer.
  stage.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      set(zoom * Math.exp(-e.deltaY / 100), e.clientX, e.clientY);
    },
    { passive: false },
  );

  return {
    get zoom() {
      return zoom;
    },
    get gesturing() {
      return pinch !== null || Date.now() - pinchEndedAt < 400;
    },
    set,
    reset: () => set(1),
  };
}
