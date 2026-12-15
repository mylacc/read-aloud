import type { BookFigure } from "./lib/bookfigures";

// Pictures in text books (charts, photos, tables kept as images): shown in the
// text where their "[Figure 3]" paragraph is, scaled to fit the column, and
// opened full screen with a tap. In the full-screen view a tap zooms in on that
// spot and another fits the picture again; pinch zoom works as on any page.

let objectUrls: string[] = [];

/** Free the image URLs made for the book shown before. */
export function releaseFigureUrls(): void {
  for (const u of objectUrls) URL.revokeObjectURL(u);
  objectUrls = [];
}

function figureUrl(f: BookFigure): string | undefined {
  if (f.image) {
    const u = URL.createObjectURL(f.image);
    objectUrls.push(u);
    return u;
  }
  return f.src;
}

/**
 * The element for a "[Figure 3]" paragraph. Without a picture (books saved
 * before pictures were kept) it is an empty, hidden block: the marker is never
 * shown or read, and paragraph numbers stay the same for the narrator.
 */
export function figureElement(f: BookFigure | undefined, label: string, para: number): HTMLElement {
  const el = document.createElement("figure");
  el.className = "fig";
  el.dataset.para = String(para);
  const url = f && figureUrl(f);
  if (!f || !url) {
    el.hidden = true;
    return el;
  }
  const img = document.createElement("img");
  img.src = url;
  img.alt = label;
  img.title = "Tap to see it bigger";
  // Width and height keep the space while the picture loads, so the saved reading place holds.
  img.width = f.width;
  img.height = f.height;
  img.loading = "lazy";
  img.decoding = "async";
  el.append(img);
  return el;
}

/** Open a tapped picture full screen (not while `busy()`, e.g. while picking paragraphs to delete). */
export function initFigureZoom(root: HTMLElement, busy: () => boolean): void {
  let dialog: HTMLDialogElement | null = null;
  root.addEventListener("click", (e) => {
    const img = (e.target as HTMLElement).closest<HTMLImageElement>(".fig img");
    if (!img || busy()) return;
    dialog ??= makeDialog();
    open(dialog, img);
  });
}

function makeDialog(): HTMLDialogElement {
  const d = document.createElement("dialog");
  d.className = "fig-zoom";
  d.innerHTML = `<div class="fig-zoom-stage"><img alt=""></div><button type="button" class="fig-zoom-close" aria-label="Close">✕</button>`;
  const stage = d.querySelector<HTMLElement>(".fig-zoom-stage")!;
  const img = d.querySelector("img")!;
  d.querySelector(".fig-zoom-close")!.addEventListener("click", () => d.close());
  // A tap on the dark area around the picture closes it.
  stage.addEventListener("click", (e) => {
    if (e.target === stage && !d.classList.contains("zoomed")) d.close();
  });
  img.addEventListener("click", (e) => {
    if (d.classList.contains("zoomed")) {
      d.classList.remove("zoomed");
      img.style.width = "";
      return;
    }
    // Zoom so the picture is at least twice its fitted size (or its full detail), centred on the tap.
    const r = img.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width;
    const fy = (e.clientY - r.top) / r.height;
    const width = Math.max(img.naturalWidth, r.width * 2);
    d.classList.add("zoomed");
    img.style.width = `${width}px`;
    const height = (width * r.height) / r.width;
    stage.scrollTo(fx * width - stage.clientWidth / 2, fy * height - stage.clientHeight / 2);
  });
  d.addEventListener("close", () => {
    d.classList.remove("zoomed");
    img.style.width = "";
  });
  document.body.append(d);
  return d;
}

function open(d: HTMLDialogElement, from: HTMLImageElement): void {
  const img = d.querySelector("img")!;
  img.src = from.currentSrc || from.src;
  img.alt = from.alt;
  d.showModal();
}
