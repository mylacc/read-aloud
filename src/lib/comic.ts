/** Minimal ImageData shape so detection can be tested without a canvas. */
export interface Pixels {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface BubbleRegion {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /**
   * One byte per pixel of the region's bounding box (row-major, width x1-x0):
   * 1 where the pixel is outside the bubble and should be blanked before OCR.
   */
  exterior: Uint8Array;
  /** A coloured caption box rather than a white bubble. */
  tinted: boolean;
  /**
   * Light lettering on a coloured fill (the teal Iris-message bubbles): OCR
   * must turn it into dark-on-white first.
   */
  inverted?: boolean;
  /** Found by its white lettering on a black fill (a black balloon): read only if lettered in capitals. */
  blackFill?: boolean;
  /** Found by its dark lettering on a grey see-through fill: read only if lettered in capitals. */
  greyFill?: boolean;
  /** Pale coloured lettering on a white bubble (needs contrast stretch before OCR). */
  paleInk?: boolean;
  /**
   * Set when touching bubbles were split apart: 1 where the pixel belongs to
   * this bubble (same layout as exterior). The exterior then leaves the
   * neighbour visible, so a cut never runs through lettering near the neck;
   * OCR keeps only the words centred on this bubble's own pixels.
   */
  own?: Uint8Array;
}

/**
 * Find speech bubbles and caption boxes: connected regions of one flat, light
 * colour (white bubbles, pale caption boxes) that are compact (fill most of
 * their bounding box), mid-sized, and contain dark marks (the lettering).
 * Bubbles lettered in white on a colour are found from their lettering
 * instead (see lightLetteringBubbles). Works on a downscaled page for speed.
 */
export function detectBubbles(img: Pixels): BubbleRegion[] {
  const { width: W, height: H, data } = img;
  const n = W * H;
  const light = new Uint8Array(n);
  const dark = new Uint8Array(n);
  const pale = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    if (lum > 200 && chroma < 120) light[i] = 1;
    if (lum < 110) dark[i] = 1;
    // Pale coloured lettering on white paper (e.g. turquoise/lavender dialogue): darker
    // than white paper and tinted, unlike soft neutral-grey art shading.
    if (lum >= 110 && lum < 205 && chroma >= 16) pale[i] = 1;
  }
  // Region growing: a pixel joins when it is light and close in colour to the seed.
  const near = (p: number, sr: number, sg: number, sb: number) =>
    Math.abs(data[p * 4] - sr) + Math.abs(data[p * 4 + 1] - sg) + Math.abs(data[p * 4 + 2] - sb) < 45;

  const label = new Int32Array(n).fill(-1);
  const regions: BubbleRegion[] = [];
  const stack = new Int32Array(n);
  let next = 0;
  const infos: { id: number; x0: number; y0: number; x1: number; y1: number; area: number; sr: number; sg: number; sb: number }[] = [];
  for (let start = 0; start < n; start++) {
    if (!light[start] || label[start] !== -1) continue;
    const sr = data[start * 4];
    const sg = data[start * 4 + 1];
    const sb = data[start * 4 + 2];
    // Flood fill one region.
    let sp = 0;
    stack[sp++] = start;
    label[start] = next;
    let area = 0;
    let x0 = W;
    let y0 = H;
    let x1 = 0;
    let y1 = 0;
    while (sp) {
      const p = stack[--sp];
      area++;
      const x = p % W;
      const y = (p - x) / W;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      const nb = [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1];
      for (const q of nb) {
        if (q >= 0 && light[q] && label[q] === -1 && near(q, sr, sg, sb)) {
          label[q] = next;
          stack[sp++] = q;
        }
      }
    }
    infos.push({ id: next++, x0, y0, x1, y1, area, sr, sg, sb });
  }
  // Every region is labelled before any is judged, so a bubble can be carved together with
  // the other light regions inside it (see edgeBubble).
  for (const { id, x0, y0, x1, y1, area, sr, sg, sb } of infos) {
    const tinted = Math.max(sr, sg, sb) - Math.min(sr, sg, sb) > 25 || Math.min(sr, sg, sb) < 215;
    const pureWhite = !tinted && Math.min(sr, sg, sb) >= 232;
    const inRegion = (lx: number, ly: number) => label[(y0 + ly) * W + x0 + lx] === id;
    const accepted = acceptRegion(x0, y0, x1, y1, area, inRegion, undefined, 0.6, false, pureWhite);
    if (accepted) {
      // Bubbles that touch form one region; split them at the narrow neck.
      for (const part of splitAtNecks(accepted.ext, x1 - x0 + 1, y1 - y0 + 1)) {
        regions.push({ x0: x0 + part.x0, y0: y0 + part.y0, x1: x0 + part.x1, y1: y0 + part.y1, exterior: part.exterior, own: part.own, tinted, ...(accepted.paleInk ? { paleInk: true } : {}) });
      }
    } else if (area >= n * 0.0005) {
      // Bubbles that break out of their panel merge with the white gutters and page margin.
      // Carve round, thick shapes out of the region; thin gutter strips fall away.
      // A region reaching the page edge or covering much of the page is the margin and
      // gutters (with bubbles attached); anything else is one bubble with a long tail.
      const background = x0 === 0 || y0 === 0 || x1 === W - 1 || y1 === H - 1 || (x1 - x0 + 1) * (y1 - y0 + 1) > n * 0.3;
      // A bubble cut off by the page edge reaches the edge too, without being margin: a
      // small region at the edge is first carved as one bubble, its lettering filled in.
      // Carved as margin, only letter-sized holes are filled, and lettering blurred into one
      // big hole by the downscale leaves a ring that carves into pieces ("Focus on your
      // studies" cut down its middle).
      // Downscaling greys the paper next to letters and the outline, and a bubble's white can
      // come out as two regions, pure white and the paler grey round its lettering: carved as
      // one bubble, it takes in the light regions lying inside its box, so the lettering is
      // enclosed by them together.
      const edgeBubble =
        background && (x1 - x0 + 1) * (y1 - y0 + 1) < n * 0.15 && x1 - x0 + 1 < W * 0.6 && y1 - y0 + 1 < H * 0.6;
      const mine = new Set([id]);
      if (edgeBubble) {
        for (const o of infos) {
          const neutral = Math.max(o.sr, o.sg, o.sb) - Math.min(o.sr, o.sg, o.sb) <= 25 && Math.min(o.sr, o.sg, o.sb) >= 215;
          if (o.id !== id && !tinted && neutral && o.x0 >= x0 && o.y0 >= y0 && o.x1 <= x1 && o.y1 <= y1) mine.add(o.id);
        }
      }
      let carved = 0;
      const pushCarved = (part: { x0: number; y0: number; x1: number; y1: number; area: number; mask: Uint8Array }, allowWide = false): BubbleRegion | null => {
        const pw = part.x1 - part.x0;
        // Count lettering only well inside the carved shape, not on its edge next to the outline.
        const inner = erode(part.mask, pw, part.y1 - part.y0, 3);
        const ok = acceptRegion(
          part.x0,
          part.y0,
          part.x1 - 1,
          part.y1 - 1,
          part.area,
          (lx, ly) => part.mask[ly * pw + lx] === 1,
          (lx, ly) => inner[ly * pw + lx] === 1,
          0.6,
          allowWide,
          pureWhite && !background,
        );
        if (!ok) return null;
        // Carving rounds the shape off and can clip lettering near the edge, so for OCR
        // only blank what lies clearly outside: the shape grown by a few pixels.
        const g = 4;
        const gx0 = Math.max(0, part.x0 - g);
        const gy0 = Math.max(0, part.y0 - g);
        const gx1 = Math.min(W, part.x1 + g);
        const gy1 = Math.min(H, part.y1 + g);
        const gw = gx1 - gx0;
        const gh = gy1 - gy0;
        const padded = new Uint8Array(gw * gh);
        for (let y = 0; y < part.y1 - part.y0; y++)
          for (let x = 0; x < pw; x++) padded[(y + part.y0 - gy0) * gw + (x + part.x0 - gx0)] = part.mask[y * pw + x];
        // A bubble has no holes: whatever the shape encloses is its lettering, and blanking
        // it would erase letters. Carving can leave holes there when lettering is too big or
        // too joined-up to count as letter-sized (descenders touching the line below on a
        // small page): the core shrinks away from it, and the hole is
        // what's left. Only what the box edge reaches without crossing the shape is outside.
        const grown = dilate(padded, gw, gh, g);
        return { x0: gx0, y0: gy0, x1: gx1, y1: gy1, exterior: outsideOf(grown, gw, gh), tinted, ...(ok.paleInk ? { paleInk: true } : {}) };
      };
      for (const fillHoles of edgeBubble ? [true, false] : [!background]) {
        if (carved) break;
        for (const part of carveBubbles(label, fillHoles ? mine : new Set([id]), W, x0, y0, x1, y1, fillHoles)) {
          const r = pushCarved(part);
          if (!r) continue;
          // Bubbles overlapping in a row, carved as one shape, still meet at narrow necks
          // ("I'M MARCUS..." | "AND YOU MUST BE..." | "I HEAR..."): split there.
          // Only where the cut runs along ink, the outlines where two bubbles overlap: one bubble that
          // narrows in the middle ("That concludes the meeting.") has only paper
          // at its waist.
          const rw = r.x1 - r.x0;
          const split = splitAtNecks(r.exterior, rw, r.y1 - r.y0);
          let across = 0;
          if (split.length > 1) {
            const owner = new Int32Array(rw * (r.y1 - r.y0));
            split.forEach((q, k) => {
              const qw = q.x1 - q.x0;
              for (let y = q.y0; y < q.y1; y++) for (let x = q.x0; x < q.x1; x++) if (q.own?.[(y - q.y0) * qw + x - q.x0]) owner[y * rw + x] = k + 1;
            });
            for (let y = 0; y < r.y1 - r.y0; y++)
              for (let x = 0; x + 1 < rw; x++) {
                const a = owner[y * rw + x];
                const b2 = owner[y * rw + x + 1];
                if (!a || !b2 || a === b2) continue;
                const gx = r.x0 + x;
                const gy = r.y0 + y;
                if (gx >= 0 && gy >= 0 && gx < W && gy < H && (dark[gy * W + gx] || dark[gy * W + gx + 1])) across++;
              }
          }
          const pieces = split.length > 1 && across >= 8 ? split : [r];
          if (pieces.length > 1)
            for (const q of pieces) regions.push({ x0: r.x0 + q.x0, y0: r.y0 + q.y0, x1: r.x0 + q.x1, y1: r.y0 + q.y1, exterior: q.exterior, own: q.own, tinted, ...(r.paleInk ? { paleInk: true } : {}) });
          else regions.push(r);
          carved++;
        }
      }
      if (!carved && !background) {
        // Bubbles stacked down a panel, each overlapping the next, make one staircase
        // shape: too ragged to pass as one bubble, too thin to carve, and the overlaps
        // are as thick as the bubbles, so there is no neck to split at. Keep it whole
        // when it is still mostly white with lettering inside; the read is regrouped into
        // bubbles by its line gaps afterwards.
        const stack = acceptRegion(x0, y0, x1, y1, area, inRegion, undefined, 0.45, false, pureWhite);
        if (stack) {
          for (const part of splitAtNecks(stack.ext, x1 - x0 + 1, y1 - y0 + 1)) {
            regions.push({ x0: x0 + part.x0, y0: y0 + part.y0, x1: x0 + part.x1, y1: y0 + part.y1, exterior: part.exterior, own: part.own, tinted, ...(stack.paleInk ? { paleInk: true } : {}) });
          }
        }
      }
      if (background) {
        // Clouds overlapping each other and the margin carve as one shape far too big
        // for a bubble (or not at all): find the bubbles left in it by their lettering.
        const bw = x1 - x0 + 1;
        const bh = y1 - y0 + 1;
        const mine = new Uint8Array(bw * bh);
        for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) mine[y * bw + x] = inRegion(x, y) ? 1 : 0;
        const found = regions.slice();
        const inked = (p: number) => dark[(y0 + Math.floor(p / bw)) * W + x0 + (p % bw)] === 1;
        const wide = Math.max(12, Math.round(W * 0.05));
        const tall = Math.round(H * 0.045);
        let blocks = letterBlocks(mine, bw, bh, wide, inked, tall <= wide);
        // A narrow page's bubble can be lettered bigger than 5% of the page width (33px
        // "fun!" with its descender on a 564x789 page): its letters drop out and the block
        // shrinks to a few middle lines. Look again allowing letters up to 4.5% of the page
        // height, and let a block found that way replace the smaller ones inside it. Only
        // those, and only when the lettering was being cut off: the smaller blocks' letters
        // are near the limit and the new block's typical letter is past it. Otherwise the
        // looser look can merge marks that aren't lettering, or a bubble of small lettering
        // with a big-lettered neighbour ("I'M GOING TO CHECK!" next to "I WANT TO SEE IT!").
        // Bold lettering cut off the other way: its tall letters (b, d, l, capitals) are past
        // the limit but its typical letter isn't, so the bubble falls apart into the blocks
        // either side of a column of tall letters ("volc|anoes" down
        // a page). Then the blocks inside hold well under the new block's letters; two
        // neighbouring bubbles each found whole hold nearly all of them.
        if (tall > wide) {
          const centredIn = (a: { x0: number; y0: number; x1: number; y1: number }, b: typeof a) =>
            (a.x0 + a.x1) / 2 >= b.x0 && (a.x0 + a.x1) / 2 <= b.x1 && (a.y0 + a.y1) / 2 >= b.y0 && (a.y0 + a.y1) / 2 <= b.y1;
          const bigger = letterBlocks(mine, bw, bh, tall, inked).filter((g) => {
            const inside = blocks.filter((b) => centredIn(b, g));
            if (!inside.length) return false;
            if (g.letterH > wide * 0.95 && inside.every((b) => b.letterH >= wide * 0.85)) return true;
            const had = inside.reduce((s, b) => s + b.letters, 0);
            return g.letterH >= wide * 0.8 && had < g.letters * 0.6;
          });
          blocks = [...bigger, ...blocks.filter((b) => !bigger.some((g) => centredIn(b, g)))];
        }
        for (const b of blocks) {
          const cx = x0 + (b.x0 + b.x1) / 2;
          const cy = y0 + (b.y0 + b.y1) / 2;
          if (found.some((r) => cx >= r.x0 && cx <= r.x1 && cy >= r.y0 && cy <= r.y1)) continue;
          regions.push({ x0: x0 + b.x0, y0: y0 + b.y0, x1: x0 + b.x1, y1: y0 + b.y1, exterior: b.exterior, tinted });
        }
        // Single-panel bubbles whose lettering exceeds 5% of page width
        // can shatter into small shreds under normal carving and miss letterBlocks. Re-carve
        // with taller inked holes only to replace shattered shreds with a much larger whole bubble.
        for (const part of carveBubbles(label, new Set([id]), W, x0, y0, x1, y1, false, dark, Math.round(W * 0.12))) {
          const pw = part.x1 - part.x0;
          const ph = part.y1 - part.y0;
          if (pw <= W * 0.65 || pw * ph <= n * 0.2) continue;
          const whole = pushCarved(part, true);
          if (!whole) continue;
          const inside = regions.filter((r) => {
            const cx = (r.x0 + r.x1) / 2;
            const cy = (r.y0 + r.y1) / 2;
            return cx >= whole.x0 && cx <= whole.x1 && cy >= whole.y0 && cy <= whole.y1;
          });
          const covered = inside.reduce((s, r) => s + (r.x1 - r.x0) * (r.y1 - r.y0), 0);
          if (covered * 2 >= (whole.x1 - whole.x0) * (whole.y1 - whole.y0)) continue;
          for (const r of inside) regions.splice(regions.indexOf(r), 1);
          regions.push(whole);
        }
      }
    }
  }
  {
    // A bubble whose white comes out as several light regions, each carved alone, is read in
    // pieces with its words clipped at the cuts: join the pieces (see joinCutParts).
    const parts: CarvedPart[] = [];
    regions.forEach((r, i) => {
      const small = Math.max(r.x1 - r.x0, r.y1 - r.y0) <= W * 0.1;
      if (!r.own && !r.tinted) parts.push({ x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1, area: 0, mask: r.exterior.map((v) => (v ? 0 : 1)), from: [i], small });
    });
    const joinedParts = joinCutParts(parts, dark, W).filter((q) => q.from!.length > 1);
    const drop = new Set(joinedParts.flatMap((q) => q.from!));
    const kept = regions.filter((_, i) => !drop.has(i));
    for (const q of joinedParts) {
      const g = 4;
      const gx0 = Math.max(0, q.x0 - g);
      const gy0 = Math.max(0, q.y0 - g);
      const gx1 = Math.min(W, q.x1 + g);
      const gy1 = Math.min(H, q.y1 + g);
      const gw = gx1 - gx0;
      const gh = gy1 - gy0;
      const qw = q.x1 - q.x0;
      const padded = new Uint8Array(gw * gh);
      for (let y = q.y0; y < q.y1; y++) for (let x = q.x0; x < q.x1; x++) padded[(y - gy0) * gw + x - gx0] = q.mask[(y - q.y0) * qw + x - q.x0];
      kept.push({ x0: gx0, y0: gy0, x1: gx1, y1: gy1, exterior: outsideOf(dilate(padded, gw, gh, g), gw, gh), tinted: false });
    }
    regions.splice(0, regions.length, ...kept);
  }
  const overlap = (a: BubbleRegion, b: BubbleRegion) =>
    Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  // The two light regions of one bubble (see edgeBubble) can each pass as the bubble; read
  // twice, its words would come out twice. Of two white bubbles whose shapes are mostly one,
  // keep the bigger.
  const shape = (r: BubbleRegion) => r.exterior.reduce((k, v) => k + (v ? 0 : 1), 0);
  const inside = (r: BubbleRegion, x: number, y: number) =>
    x >= r.x0 && y >= r.y0 && x < r.x1 && y < r.y1 && r.exterior[(y - r.y0) * (r.x1 - r.x0) + x - r.x0] === 0;
  const shared = (a: BubbleRegion, b: BubbleRegion) => {
    let k = 0;
    const aw = a.x1 - a.x0;
    for (let y = Math.max(a.y0, b.y0); y < Math.min(a.y1, b.y1); y++)
      for (let x = Math.max(a.x0, b.x0); x < Math.min(a.x1, b.x1); x++) if (a.exterior[(y - a.y0) * aw + x - a.x0] === 0 && inside(b, x, y)) k++;
    return k;
  };
  const sizes = regions.map(shape);
  const gone = new Set<number>();
  for (let i = 0; i < regions.length; i++) {
    const a = regions[i];
    if (a.own || a.tinted) continue;
    for (let j = 0; j < regions.length; j++) {
      const b = regions[j];
      if (j === i || gone.has(j) || b.own || b.tinted || sizes[j] < sizes[i] || (sizes[j] === sizes[i] && j > i)) continue;
      if (overlap(a, b) && shared(a, b) >= sizes[i] * 0.8) {
        gone.add(i);
        break;
      }
    }
  }
  // A bubble of a split stack (see `own`) can lose a patch of its own white to a light region of
  // its own lettering: downscaling greys the paper round dense letters, that patch is labelled
  // apart, and carved as a little bubble of its own it took "HWORK." out of "THE CORRIDOR IS A
  // PATCHWORK.", the split bubble reading "A PATC S BEEN". A small region lying
  // inside a split bubble's box, and against its own part, is that bubble's: it goes back into it.
  for (let i = 0; i < regions.length; i++) {
    const a = regions[i];
    if (gone.has(i) || a.own || a.tinted) continue;
    const aw = a.x1 - a.x0;
    for (let j = 0; j < regions.length; j++) {
      const b = regions[j];
      if (j === i || gone.has(j) || !b.own || b.tinted || sizes[j] < 2 * sizes[i]) continue;
      const bw = b.x1 - b.x0;
      const ownAt = (x: number, y: number) => x >= b.x0 && y >= b.y0 && x < b.x1 && y < b.y1 && b.own![(y - b.y0) * bw + x - b.x0] === 1;
      let inBox = 0;
      let against = 0;
      for (let y = a.y0; y < a.y1; y++)
        for (let x = a.x0; x < a.x1; x++) {
          if (a.exterior[(y - a.y0) * aw + x - a.x0]) continue;
          if (x >= b.x0 && y >= b.y0 && x < b.x1 && y < b.y1) inBox++;
          if (!ownAt(x, y) && (ownAt(x - 2, y) || ownAt(x + 2, y) || ownAt(x, y - 2) || ownAt(x, y + 2))) against++;
        }
      if (inBox < 0.8 * sizes[i] || against < 1.5 * Math.sqrt(sizes[i])) continue;
      for (let y = Math.max(a.y0, b.y0); y < Math.min(a.y1, b.y1); y++)
        for (let x = Math.max(a.x0, b.x0); x < Math.min(a.x1, b.x1); x++) {
          if (a.exterior[(y - a.y0) * aw + x - a.x0]) continue;
          b.own![(y - b.y0) * bw + x - b.x0] = 1;
          b.exterior[(y - b.y0) * bw + x - b.x0] = 0;
        }
      // What the bubble now walls in is its own too: a paler patch inside it that reached the box
      // edge only through the notch would otherwise still be blanked, letters and all.
      const bh = b.y1 - b.y0;
      const walled = outsideOf(dilate(b.own!, bw, bh, 4), bw, bh);
      for (let k = 0; k < bw * bh; k++) if (!walled[k]) b.exterior[k] = 0;
      gone.add(i);
      break;
    }
  }
  for (let i = regions.length - 1; i >= 0; i--) if (gone.has(i)) regions.splice(i, 1);
  for (const r of regions) blankCutLettering(r, W, H, dark);
  // A white bubble never sits inside a coloured one; lettering found there is the
  // white bubble's own outline, and reading it twice would repeat its text.
  // Pale-ink white candidates do not block real light-lettering bubbles (e.g. a bright
  // glow patch inside a smoky coloured balloon); if a light-lettering bubble covers a
  // pale-ink candidate, the light-lettering bubble wins.
  const white = regions.filter((r) => !r.paleInk);
  const boxArea = (r: BubbleRegion) => (r.x1 - r.x0) * (r.y1 - r.y0);
  const darkBoxes = darkCaptionBoxes(img);
  // Dark lettering on a grey see-through balloon is found the same way as light lettering.
  for (const c of [...darkBoxes, ...lightLetteringBubbles(img, false, [...white, ...darkBoxes]), ...lightLetteringBubbles(img, true)]) {
    if (white.some((w) => overlap(w, c) > Math.min(boxArea(w), boxArea(c)) * 0.2)) continue;
    // A black balloon is found both as a dark box and by its white lettering; its traced
    // shape (the dark box) is the better crop, and reading it twice would repeat its text.
    if (!darkBoxes.includes(c) && darkBoxes.some((d) => regions.includes(d) && overlap(d, c) > Math.min(boxArea(d), boxArea(c)) * 0.5)) continue;
    for (let i = regions.length - 1; i >= 0; i--) {
      if (regions[i].paleInk && overlap(regions[i], c) > Math.min(boxArea(regions[i]), boxArea(c)) * 0.2) regions.splice(i, 1);
    }
    regions.push(c);
  }
  return regions;

  /**
   * Shape and content checks for a candidate bubble with bounding box x0..x1, y0..y1
   * (inclusive) whose pixels satisfy inRegion. Returns its exterior mask, or null.
   */
  function acceptRegion(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    area: number,
    inRegion: (lx: number, ly: number) => boolean,
    inkCounts: (lx: number, ly: number) => boolean = () => true,
    minFill = 0.6,
    allowWide = false,
    allowPale = false,
  ): { ext: Uint8Array; paleInk: boolean } | null {
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    const boxArea = bw * bh;
    // Size: bigger than a speck, smaller than a whole page/panel background.
    // A single-panel bottom speech bubble can span ~96% of
    // the panel's width while only taking ~35% of its height.
    if (boxArea < n * 0.0005 || boxArea > n * (allowWide ? 0.45 : 0.3) || bw < 12 || bh < 8) return null;
    if (allowWide ? (bw > W * 0.95 && bh > H * 0.5) || (bh > H * 0.95 && bw > W * 0.5) : bw > W * 0.95 || bh > H * 0.95) return null;

    // Exterior = pixels in the box reachable from the box edge without crossing the region.
    const ext = new Uint8Array(boxArea);
    let ep = 0;
    const pushExt = (lx: number, ly: number) => {
      const li = ly * bw + lx;
      if (ext[li] || inRegion(lx, ly)) return;
      ext[li] = 1;
      stack[ep++] = li;
    };
    for (let lx = 0; lx < bw; lx++) {
      pushExt(lx, 0);
      pushExt(lx, bh - 1);
    }
    for (let ly = 0; ly < bh; ly++) {
      pushExt(0, ly);
      pushExt(bw - 1, ly);
    }
    while (ep) {
      const li = stack[--ep];
      const lx = li % bw;
      const ly = (li - lx) / bw;
      if (lx > 0) pushExt(lx - 1, ly);
      if (lx < bw - 1) pushExt(lx + 1, ly);
      if (ly > 0) pushExt(lx, ly - 1);
      if (ly < bh - 1) pushExt(lx, ly + 1);
    }
    let interior = 0;
    let darkInside = 0;
    for (let ly = 0; ly < bh; ly++) {
      for (let lx = 0; lx < bw; lx++) {
        if (ext[ly * bw + lx]) continue;
        interior++;
        if (dark[(y0 + ly) * W + x0 + lx] && inkCounts(lx, ly)) darkInside++;
      }
    }
    // Bubbles are compact (ellipse ≈ 0.79 of its box, rectangle ≈ 1) and mostly one colour.
    if (interior / boxArea < minFill) return null;
    if (area / interior < 0.55) return null;
    // Lettering inside, but not a mostly-dark region.
    const inkRatio = darkInside / interior;
    if (inkRatio >= 0.01 && inkRatio <= 0.35) return { ext, paleInk: false };
    // Pale coloured lettering on a white bubble (e.g. turquoise/lavender dialogue): count
    // tinted ink well inside the outline so coloured borders/smoke never pass as text.
    if (allowPale && inkRatio < 0.01 && bw >= 24 && bh >= 16) {
      const nearEdge = dilate(ext, bw, bh, 3);
      let paleInside = 0;
      let coreArea = 0;
      for (let ly = 0; ly < bh; ly++) {
        for (let lx = 0; lx < bw; lx++) {
          const li = ly * bw + lx;
          if (nearEdge[li] || !inkCounts(lx, ly)) continue;
          coreArea++;
          if (pale[(y0 + ly) * W + x0 + lx]) paleInside++;
        }
      }
      if (coreArea > 0) {
        const paleRatio = paleInside / coreArea;
        if (paleRatio >= 0.03 && paleRatio <= 0.45) return { ext, paleInk: true };
      }
    }
    return null;
  }
}


/**
 * A bubble cut off by the page edge, joined to a whole one, shows only the start of its
 * lines ("Box…", "me…" beside "…held accountable."). Read as part of
 * the whole bubble, the stubs garble its lines ("FC: ac countable. Mi"). For a region at
 * the page edge: lettering that runs into the edge, and the letters joined to it in lines
 * and a block, is blanked. Never most of the region's lettering: a bubble whose own lines
 * reach the edge keeps them.
 */
function blankCutLettering(r: BubbleRegion, W: number, H: number, dark: Uint8Array): void {
  const at = { left: r.x0 === 0, top: r.y0 === 0, right: r.x1 === W, bottom: r.y1 === H };
  if (!at.left && !at.top && !at.right && !at.bottom) return;
  const bw = r.x1 - r.x0;
  const bh = r.y1 - r.y0;
  const n = bw * bh;
  // Inside the shape as if it went on past the page edge: cut letters there are enclosed.
  const inside = new Uint8Array(n);
  for (let i = 0; i < n; i++) inside[i] = r.exterior[i] ? 0 : 1;
  const out = outsideOf(inside, bw, bh, { left: !at.left, top: !at.top, right: !at.right, bottom: !at.bottom });
  const ink = (i: number) => !out[i] && dark[(r.y0 + Math.floor(i / bw)) * W + r.x0 + (i % bw)] === 1;
  const maxH = Math.max(12, Math.round(W * 0.05), Math.round(H * 0.045));
  const seen = new Uint8Array(n);
  const queue = new Int32Array(n);
  const marks: { x0: number; y0: number; x1: number; y1: number; edge: boolean; pixels: Int32Array }[] = [];
  for (let s = 0; s < n; s++) {
    if (seen[s] || !ink(s)) continue;
    let qt = 0;
    queue[qt++] = s;
    seen[s] = 1;
    let x0 = bw;
    let y0 = bh;
    let x1 = 0;
    let y1 = 0;
    for (let qh = 0; qh < qt; qh++) {
      const p = queue[qh];
      const x = p % bw;
      const y = (p - x) / bw;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x + 1);
      y1 = Math.max(y1, y + 1);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (x + dx < 0 || x + dx >= bw || y + dy < 0 || y + dy >= bh) continue;
          const q = p + dy * bw + dx;
          if (!seen[q] && ink(q)) {
            seen[q] = 1;
            queue[qt++] = q;
          }
        }
      }
    }
    // Letter-sized marks only: not specks, not art.
    if (y1 - y0 < 3 || y1 - y0 > maxH || x1 - x0 > maxH * 7) continue;
    const edge = (at.left && x0 === 0) || (at.top && y0 === 0) || (at.right && x1 === bw) || (at.bottom && y1 === bh);
    marks.push({ x0, y0, x1, y1, edge, pixels: queue.slice(0, qt) });
  }
  if (!marks.some((m) => m.edge)) return;
  // Join marks into lines and blocks, as letterBlocks does.
  const parent = marks.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < marks.length; i++) {
    for (let j = i + 1; j < marks.length; j++) {
      const a = marks[i];
      const b = marks[j];
      const h = Math.max(a.y1 - a.y0, b.y1 - b.y0);
      const gx = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1);
      const gy = Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1);
      if ((gy < 0 && gx <= h * 1.2) || (gx < 0 && gy <= h * 0.9)) parent[find(i)] = find(j);
    }
  }
  const cut = new Set(marks.flatMap((m, i) => (m.edge ? [find(i)] : [])));
  const gone = marks.filter((_, i) => cut.has(find(i)));
  if (gone.length * 2 >= marks.length) return;
  const ext = r.exterior;
  for (const m of gone) {
    for (const p of m.pixels) {
      const x = p % bw;
      const y = (p - x) / bw;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (x + dx >= 0 && x + dx < bw && y + dy >= 0 && y + dy < bh) ext[p + dy * bw + dx] = 1;
    }
  }
}

/**
 * How dark a lettering fill may be: a mid-tone, or a deep but strongly coloured
 * one (the dark purple "WOODFIELD" place caption, luminance ~68). Dark greys and
 * shadows, with little colour, still don't count.
 */
/** A balloon this dark (luminance) is black: its lettering is white, and it has no colour to check. */
const BLACK_LETTERING = 40;
/** In the second pass (see lightLetteringBubbles), a letter whose surroundings' median is this dark
 * stands on black too: a dark teal balloon, luminance about 43 round its lettering, with a glowing
 * white outline that raised the mean, was found in pieces ("YOU AR", "VALUA"). */
const BLACK_FILL = 50;

/**
 * A grey see-through balloon with dark lettering ("ZYLAR, GOOD LUCK ON YOUR JOURNEY."):
 * a mid grey with little colour, too dark to be found as a white bubble.
 */
function greyFill([r, g, b]: readonly number[]): boolean {
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  return lum >= 110 && lum <= 205 && Math.max(r, g, b) - Math.min(r, g, b) < 25;
}

function minFillLum([r, g, b]: readonly number[]): number {
  return Math.max(r, g, b) - Math.min(r, g, b) >= 70 ? BLACK_LETTERING : 70;
}

/**
 * Bubbles lettered in white (or a pale colour) on a mid-tone coloured fill,
 * like the translucent teal Iris-message bubbles. Their fill is textured and
 * see-through, so it can't be traced as one flat region the way white bubbles
 * are; instead this finds the lettering: letter-sized strokes clearly brighter
 * than their surroundings, joined into lines and blocks. A block is a bubble
 * when the background between its letters is mostly one coloured fill.
 */
export function lightLetteringBubbles(img: Pixels, dark = false, others: BubbleRegion[] = []): BubbleRegion[] {
  const plain = lettering(img, dark, false);
  if (dark) return plain;
  // Read again with letters on black found by the median of their surroundings too (see
  // BLACK_FILL). A bubble that comes out bigger takes the place of the one bubble it grew from;
  // one over two or more (or grown into a bubble found otherwise, `others`) joined them through the
  // art between (the title's lines, "ARE SOLD" with "PUBLISHER.EXAMPLE"),
  // and those stay as they were. One grown by less than a quarter only crops its lettering
  // differently (the credits on one title page read in another order), and stays as it was.
  const area = (r: BubbleRegion) => (r.x1 - r.x0) * (r.y1 - r.y0);
  const overlap = (a: BubbleRegion, b: BubbleRegion) =>
    Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const out = plain.slice();
  for (const r of lettering(img, false, true)) {
    const under = plain.filter((p) => overlap(p, r) > 0);
    if (!under.length || others.some((o) => overlap(o, r) > 0 && !under.some((u) => overlap(o, u)))) continue;
    if (under.length > 1) {
      // Pieces of one coloured balloon, each on the fill the whole has, are joined (a navy balloon
      // over a lantern's glow found in three, "WE WILL FIND IT"). Not on black:
      // a title's lines on dark art are alike too ("A TITLE ON DARK ART").
      if (r.blackFill) continue;
      const f = fillOf.get(r);
      const same = (u: BubbleRegion) => { const g = fillOf.get(u); return !!f && !!g && Math.abs(f[0] - g[0]) + Math.abs(f[1] - g[1]) + Math.abs(f[2] - g[2]) < 40; };
      if (!under.every(same)) continue;
      out.splice(0, out.length, ...out.filter((o) => !under.includes(o)), r);
      continue;
    }
    if (area(r) >= area(under[0]) * 1.25 && (lettersIn.get(r) ?? 0) >= (lettersIn.get(under[0]) ?? 0) + 3) out[out.indexOf(under[0])] = r;
  }
  return out;
}

/** How many letters a bubble found by its lettering was found from. */
const lettersIn = new WeakMap<BubbleRegion, number>();
/** The fill a bubble found by its lettering was found on. */
const fillOf = new WeakMap<BubbleRegion, [number, number, number]>();

function lettering(img: Pixels, dark: boolean, byMedian: boolean): BubbleRegion[] {
  const { width: W, height: H, data } = img;
  const n = W * H;
  const lum = new Float32Array(n);
  for (let i = 0; i < n; i++) lum[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  // Local mean brightness (box filter via an integral image).
  const R = Math.max(4, Math.round(W * 0.01));
  const sum = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) {
      row += lum[y * W + x];
      sum[(y + 1) * (W + 1) + x + 1] = sum[y * (W + 1) + x + 1] + row;
    }
  }
  const mean = (x: number, y: number) => {
    const xa = Math.max(0, x - R);
    const ya = Math.max(0, y - R);
    const xb = Math.min(W, x + R + 1);
    const yb = Math.min(H, y + R + 1);
    return (sum[yb * (W + 1) + xb] - sum[ya * (W + 1) + xb] - sum[yb * (W + 1) + xa] + sum[ya * (W + 1) + xa]) / ((xb - xa) * (yb - ya));
  };
  // Bright strokes: light, and well above the brightness around them (so the
  // inside of a white bubble or a glow, bright everywhere, doesn't count).
  const stroke = new Uint8Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (dark ? lum[i] < 100 && mean(x, y) - lum[i] > 35 : lum[i] > 185 && lum[i] - mean(x, y) > 28) stroke[i] = 1;
  }

  // Letter-sized connected strokes (8-connected: small italic lettering breaks up otherwise).
  interface Comp { x0: number; y0: number; x1: number; y1: number; bg: [number, number, number]; byMedian?: boolean }
  const wall = dilate(stroke, W, H, 1);
  const comps: Comp[] = [];
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  // By the page's height, or its width for a wide, short panel (a 1214x530 strip's
  // caption letters are 20px).
  const maxH = Math.max(12, H * 0.035, W * 0.02);
  for (let s = 0; s < n; s++) {
    if (!stroke[s] || seen[s]) continue;
    let sp = 0;
    stack[sp++] = s;
    seen[s] = 1;
    let size = 0;
    let x0 = W;
    let y0 = H;
    let x1 = 0;
    let y1 = 0;
    while (sp) {
      const p = stack[--sp];
      size++;
      const x = p % W;
      const y = (p - x) / W;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const qx = x + dx;
        const qy = y + dy;
        if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
        const q = qy * W + qx;
        if (stroke[q] && !seen[q]) {
          seen[q] = 1;
          stack[sp++] = q;
        }
      }
    }
    const h = y1 - y0 + 1;
    const w = x1 - x0 + 1;
    if (size < 6 || h < 4 || h > maxH || w > h * 20) continue;
    // What it is drawn on: lettering sits on a coloured mid-tone, not on a
    // bright face or a white bubble.
    const m = Math.max(2, Math.round(h / 3));
    let br = 0;
    let bg = 0;
    let bb = 0;
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (let y = Math.max(0, y0 - m); y <= Math.min(H - 1, y1 + m); y++) {
      for (let x = Math.max(0, x0 - m); x <= Math.min(W - 1, x1 + m); x++) {
        const i = y * W + x;
        if (wall[i]) continue;
        br += data[i * 4];
        bg += data[i * 4 + 1];
        bb += data[i * 4 + 2];
        rs.push(data[i * 4]);
        gs.push(data[i * 4 + 1]);
        bs.push(data[i * 4 + 2]);
      }
    }
    const k = rs.length;
    if (!k) continue;
    const lumOf = (c: readonly number[]) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
    let back: [number, number, number] = [br / k, bg / k, bb / k];
    // Or white lettering on a black balloon (a villain's voice): letters on black.
    // By the median too: the mean takes in the glow round a dark balloon's white outline beside
    // the letter, and the letters at its sides were lost ("WHO DESTROYED MY").
    const mid = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1];
    const median: [number, number, number] = [mid(rs), mid(gs), mid(bs)];
    const onBlack = !dark && (lumOf(back) < BLACK_LETTERING || (byMedian && lumOf(median) < BLACK_FILL));
    const flipped = onBlack && lumOf(back) >= BLACK_LETTERING;
    if (flipped) back = median;
    const backLum = lumOf(back);
    if (dark ? !greyFill(back) : !onBlack && (backLum < minFillLum(back) || backLum > 205 || Math.max(...back) - Math.min(...back) < 30)) continue;
    comps.push({ x0, y0, x1: x1 + 1, y1: y1 + 1, bg: back, byMedian: flipped });
  }

  // Join letters into blocks: neighbours on a line, and lines just above/below.
  const parent = comps.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < comps.length; i++) {
    const a = comps[i];
    const ha = a.y1 - a.y0;
    for (let j = i + 1; j < comps.length; j++) {
      const b = comps[j];
      const h = Math.max(ha, b.y1 - b.y0);
      const gx = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1);
      const gy = Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1);
      const sameFill = Math.abs(a.bg[0] - b.bg[0]) + Math.abs(a.bg[1] - b.bg[1]) + Math.abs(a.bg[2] - b.bg[2]) < 60;
      // A letter found on black only by the median joins letters up to twice its size (and they it),
      // not the art beside a balloon (a skeleton's bones by "SURRENDER.").
      const alike = !(a.byMedian || b.byMedian) || h <= Math.min(ha, b.y1 - b.y0) * 2;
      if (sameFill && alike && ((gy < 0 && gx <= h * 1.2) || (gx < 0 && gy <= h * 0.9))) parent[find(i)] = find(j);
    }
  }
  const blocks = new Map<number, Comp[]>();
  comps.forEach((c, i) => {
    const k = find(i);
    if (!blocks.has(k)) blocks.set(k, []);
    blocks.get(k)!.push(c);
  });

  const found: BubbleRegion[] = [];
  for (const members of blocks.values()) {
    const hs = members.map((c) => c.y1 - c.y0).sort((a, b) => a - b);
    const hMed = hs[hs.length >> 1];
    if (hMed < 5) continue;
    let bx0 = W;
    let by0 = H;
    let bx1 = 0;
    let by1 = 0;
    let letters = 0;
    for (const c of members) {
      // Specks much smaller than the block's lettering don't widen it.
      if (c.y1 - c.y0 < hMed * 0.5) continue;
      letters++;
      bx0 = Math.min(bx0, c.x0);
      by0 = Math.min(by0, c.y0);
      bx1 = Math.max(bx1, c.x1);
      by1 = Math.max(by1, c.y1);
    }
    if (letters < 4 || bx1 - bx0 < hMed * 2.5) continue;
    // Lettering is regular: most marks are about the same height, and there are
    // more of them across than down. Texture (water, sparkle, lightning) isn't.
    const even = members.filter((c) => c.y1 - c.y0 >= hMed * 0.6 && c.y1 - c.y0 <= hMed * 1.5).length;
    if (even < members.length * 0.7 || bx1 - bx0 < (by1 - by0) * 0.8) continue;
    // Wider at the sides: a letter right against the bubble's edge can miss joining
    // its line, and should still fall inside the crop.
    const pad = Math.max(2, Math.round(hMed * 0.6));
    const side = Math.max(3, Math.round(hMed * 1.3));
    const x0 = Math.max(0, bx0 - side);
    const y0 = Math.max(0, by0 - pad);
    const x1 = Math.min(W, bx1 + side);
    const y1 = Math.min(H, by1 + pad);
    // The background between the letters: one mid-tone, coloured fill.
    const hr = new Uint32Array(256);
    const hg = new Uint32Array(256);
    const hb = new Uint32Array(256);
    let count = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = y * W + x;
      if (wall[i]) continue;
      hr[data[i * 4]]++;
      hg[data[i * 4 + 1]]++;
      hb[data[i * 4 + 2]]++;
      count++;
    }
    if (count < 20) continue;
    const median = (hist: Uint32Array) => {
      let seenCount = 0;
      for (let v = 0; v < 256; v++) if ((seenCount += hist[v]) >= count / 2) return v;
      return 255;
    };
    const fr = median(hr);
    const fg = median(hg);
    const fb = median(hb);
    const fillLum = 0.299 * fr + 0.587 * fg + 0.114 * fb;
    const blackFill = !dark && fillLum < BLACK_LETTERING;
    if (dark ? !greyFill([fr, fg, fb]) : !blackFill && (fillLum < minFillLum([fr, fg, fb]) || fillLum > 200 || Math.max(fr, fg, fb) - Math.min(fr, fg, fb) < 30)) continue;
    const far = (i: number) => Math.abs(data[i * 4] - fr) + Math.abs(data[i * 4 + 1] - fg) + Math.abs(data[i * 4 + 2] - fb) > 70;
    let flat = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = y * W + x;
      if (!wall[i] && !far(i)) flat++;
    }
    // The translucent fill varies; a block with plenty of letters can be less even.
    if (flat < count * (letters >= 20 ? 0.4 : 0.6)) continue;
    // A grey balloon is small and stands on art: the fill ends just past its lettering. Where the
    // same fill goes on around the block, the block is part of a bigger tan caption box whose
    // lettering came out in pieces ("CAN / YOU HEAR ME?" read as two).
    if (dark) {
      const m2 = Math.max(3, Math.round(hMed * 1.5));
      let ring = 0;
      let same = 0;
      for (let y = Math.max(0, y0 - m2); y < Math.min(H, y1 + m2); y++)
        for (let x = Math.max(0, x0 - m2); x < Math.min(W, x1 + m2); x++) {
          if (x >= x0 && x < x1 && y >= y0 && y < y1) continue;
          const i = y * W + x;
          if (wall[i]) continue;
          ring++;
          if (!far(i)) same++;
        }
      if (ring && same > ring * 0.4) continue;
    }
    // Black running off the page: a caption cut by the page edge, its words cut too ("variori."
    // for "Then vanish." along a page's top); the page next to it has them whole.
    if (blackFill && (x0 === 0 || y0 === 0 || x1 === W || y1 === H)) continue;
    // Outside: art reachable from the box edge through pixels unlike the fill,
    // never through the lettering.
    const bw = x1 - x0;
    const bh = y1 - y0;
    const exterior = new Uint8Array(bw * bh);
    let sp = 0;
    const push = (lx: number, ly: number) => {
      const li = ly * bw + lx;
      const i = (y0 + ly) * W + x0 + lx;
      if (exterior[li] || wall[i] || !far(i)) return;
      exterior[li] = 1;
      stack[sp++] = li;
    };
    for (let lx = 0; lx < bw; lx++) {
      push(lx, 0);
      push(lx, bh - 1);
    }
    for (let ly = 0; ly < bh; ly++) {
      push(0, ly);
      push(bw - 1, ly);
    }
    while (sp) {
      const li = stack[--sp];
      const lx = li % bw;
      const ly = (li - lx) / bw;
      if (lx > 0) push(lx - 1, ly);
      if (lx < bw - 1) push(lx + 1, ly);
      if (ly > 0) push(lx, ly - 1);
      if (ly < bh - 1) push(lx, ly + 1);
    }
    const region: BubbleRegion = dark
      ? { x0, y0, x1, y1, exterior, tinted: true, greyFill: true }
      : { x0, y0, x1, y1, exterior, tinted: true, inverted: true, ...(blackFill ? { blackFill: true } : {}) };
    lettersIn.set(region, letters);
    fillOf.set(region, [fr, fg, fb]);
    found.push(region);
  }
  mergeTouching(found);
  return found;
}

/**
 * Black caption boxes with light lettering ("Is he smiling... at me?"): a
 * near-black, nearly rectangular region with letter-sized light holes. Panel
 * borders are black too and often run into the box, so lines thinner than a
 * few pixels are opened away first. lightLetteringBubbles skips these: its
 * fill must be a mid-tone colour, so dark art and shadows don't qualify.
 */
export function darkCaptionBoxes(img: Pixels): BubbleRegion[] {
  const { width: W, height: H, data } = img;
  const n = W * H;
  const black = new Uint8Array(n);
  const lightPx = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    if (lum < 60 && Math.max(r, g, b) - Math.min(r, g, b) < 40) black[i] = 1;
    if (lum > 150) lightPx[i] = 1;
  }
  const rad = Math.max(2, Math.round(W * 0.004));
  const opened = dilate(erode(black, W, H, rad), W, H, rad);
  // Caption lettering can be big: a one-line box across a close-up ("Why is it a secret?").
  const maxLetter = Math.max(12, Math.round(W * 0.075));
  const seen = new Uint8Array(n);
  const queue = new Int32Array(n);
  const found: BubbleRegion[] = [];
  /** One connected piece of `mask` from s (page pixel numbers in queue[0..count)) and its box. */
  const component = (mask: Uint8Array, s: number) => {
    let qh = 0;
    let qt = 0;
    queue[qt++] = s;
    seen[s] = 1;
    let x0 = W;
    let y0 = H;
    let x1 = 0;
    let y1 = 0;
    while (qh < qt) {
      const p = queue[qh++];
      const x = p % W;
      const y = (p - x) / W;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1]) {
        if (q >= 0 && mask[q] && !seen[q]) {
          seen[q] = 1;
          queue[qt++] = q;
        }
      }
    }
    return { count: qt, x0, y0, x1, y1 };
  };
  for (let s = 0; s < n; s++) {
    if (!opened[s] || seen[s]) continue;
    const c = component(opened, s);
    const bw = c.x1 - c.x0 + 1;
    const bh = c.y1 - c.y0 + 1;
    if (bw * bh > n * 0.3 && c.count >= n * 0.002) {
      // A box whose edge touches thick line art (the top of a head drawn right up
      // against it) comes out as one huge piece with the art. Open that piece much
      // harder: the box's margins around its lettering survive, art lines don't.
      const own = new Uint8Array(bw * bh);
      for (let i = 0; i < c.count; i++) {
        const p = queue[i];
        own[(Math.floor(p / W) - c.y0) * bw + (p % W) - c.x0] = 1;
      }
      const openHard = (src: Uint8Array, strict: boolean) => {
        const hard = dilate(erode(src, bw, bh, rad * 3), bw, bh, rad * 3);
        const mask = new Uint8Array(n);
        for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (hard[y * bw + x] && src[y * bw + x]) mask[(c.y0 + y) * W + c.x0 + x] = 1;
        const pieces: number[] = [];
        for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) if (mask[y * W + x]) pieces.push(y * W + x);
        for (const p of pieces) seen[p] = 0;
        for (const p of pieces) if (!seen[p]) consider(component(mask, p), strict);
      };
      openHard(own, false);
      // A box drawn against the panel border is in this piece too, and its lettering leaves
      // only thin black between the lines, which the hard opening cuts into strips that are
      // no box ("He's being ridiculous..."). Opened again with its
      // letter-high holes filled, it comes out as one solid block. Filled, a box can also
      // fuse with dark art beside it, which then takes part of it (a cloak), so a
      // box found this way must be whole, its lettering not running on past its edges, and
      // must not overlap a box already found.
      const filled = own.slice();
      for (const h of letterHoles(filled, bw, bh, maxLetter, bw)) for (const p of h.pixels) filled[p] = 1;
      openHard(filled, true);
      continue;
    }
    consider(c);
  }
  return found;

  /**
   * Is this opened piece (its pixels in queue[0..count)) a caption box? Adds it to found if so.
   * `strict`: only a whole box that overlaps none found already (see the hole-filled opening).
   */
  function consider({ count, x0, y0, x1, y1 }: { count: number; x0: number; y0: number; x1: number; y1: number }, strict = false): void {
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    if (bw * bh < n * 0.002 || bw * bh > n * 0.3 || bw < 30 || bh < 12) return;
    // Opening also widened the gaps in the lettering until lines ran together; take
    // the box's own black pixels back (in or near the opened shape with its holes
    // filled, so no long borders).
    const core = new Uint8Array(bw * bh);
    for (let i = 0; i < count; i++) {
      const p = queue[i];
      core[(Math.floor(p / W) - y0) * bw + (p % W) - x0] = 1;
    }
    for (const c of letterHoles(core, bw, bh, bh, bw)) for (const p of c.pixels) core[p] = 1;
    const near = dilate(core, bw, bh, rad + 1);
    const shape = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) shape[y * bw + x] = near[y * bw + x] && black[(y0 + y) * W + x0 + x] ? 1 : 0;
    const letters = letterHoles(shape, bw, bh, maxLetter, maxLetter * 7);
    for (const c of letters) for (const p of c.pixels) shape[p] = 1;
    // Panel borders thicker than the opening still hang off the box as strips: trim
    // rows and columns the shape covers less than half of, from each side.
    let tx0 = 0;
    let ty0 = 0;
    let tx1 = bw;
    let ty1 = bh;
    const rowFill = (y: number) => {
      let c = 0;
      for (let x = tx0; x < tx1; x++) c += shape[y * bw + x];
      return c / (tx1 - tx0);
    };
    const colFill = (x: number) => {
      let c = 0;
      for (let y = ty0; y < ty1; y++) c += shape[y * bw + x];
      return c / (ty1 - ty0);
    };
    for (let pass = 0; pass < 2; pass++) {
      while (ty1 - ty0 > 1 && rowFill(ty0) < 0.5) ty0++;
      while (ty1 - ty0 > 1 && rowFill(ty1 - 1) < 0.5) ty1--;
      while (tx1 - tx0 > 1 && colFill(tx0) < 0.5) tx0++;
      while (tx1 - tx0 > 1 && colFill(tx1 - 1) < 0.5) tx1--;
    }
    const tw = tx1 - tx0;
    const th = ty1 - ty0;
    if (tw < 30 || th < 12 || tw * th < n * 0.002) return;
    let area = 0;
    let lit = 0;
    for (let y = ty0; y < ty1; y++)
      for (let x = tx0; x < tx1; x++) {
        if (!shape[y * bw + x]) continue;
        area++;
        if (lightPx[(y0 + y) * W + x0 + x]) lit++;
      }
    // A box: fills its bounding box, holds lettering, and is mostly black. Letters are
    // light, compact marks side by side on a line; the light stripes of a dark striped
    // shirt are long and thin.
    const marks = letters.filter((c) => {
      const cx = (c.x0 + c.x1) / 2;
      const cy = (c.y0 + c.y1) / 2;
      const h = c.y1 - c.y0;
      return h >= 5 && c.x1 - c.x0 <= h * 3 && cx >= tx0 && cx < tx1 && cy >= ty0 && cy < ty1 &&
        [...c.pixels].some((p) => lightPx[(y0 + Math.floor(p / bw)) * W + x0 + (p % bw)]);
    });
    const onALine = marks.some((a) => marks.some((b) => {
      if (a === b) return false;
      const h = Math.max(a.y1 - a.y0, b.y1 - b.y0);
      return Math.max(a.y0, b.y0) < Math.min(a.y1, b.y1) && Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1) <= h * 1.2;
    }));
    // Captions are lettered across the box, in marks of one height.
    const hs = marks.map((c) => c.y1 - c.y0).sort((a, b) => a - b);
    const hMed = hs[hs.length >> 1] ?? 0;
    const even = marks.filter((c) => c.y1 - c.y0 >= hMed * 0.6 && c.y1 - c.y0 <= hMed * 1.5).length;
    const span = marks.length ? Math.max(...marks.map((c) => c.x1)) - Math.min(...marks.map((c) => c.x0)) : 0;
    if (area < tw * th * 0.8 || marks.length < 3 || !onALine || even < marks.length * 0.7 || span < tw * 0.5) return;
    if (lit < area * 0.03 || lit > area * 0.45) return;
    if (strict) {
      const X0 = x0 + tx0;
      const Y0 = y0 + ty0;
      const X1 = x0 + tx1;
      const Y1 = y0 + ty1;
      if (found.some((f) => f.x0 < X1 && X0 < f.x1 && f.y0 < Y1 && Y0 < f.y1)) return;
      // Black with light marks in it just past an edge: the box's lettering goes on there.
      const band = Math.max(4, Math.round(maxLetter * 0.5));
      const runsOn = (bx0: number, by0: number, bx1: number, by1: number) => {
        let all = 0;
        let ink = 0;
        let lit = 0;
        for (let y = Math.max(0, by0); y < Math.min(H, by1); y++)
          for (let x = Math.max(0, bx0); x < Math.min(W, bx1); x++) {
            all++;
            ink += black[y * W + x];
            lit += lightPx[y * W + x];
          }
        return all > 0 && ink / all > 0.5 && lit / all > 0.03;
      };
      if (runsOn(X1, Y0, X1 + band, Y1) || runsOn(X0 - band, Y0, X0, Y1) || runsOn(X0, Y1, X1, Y1 + band) || runsOn(X0, Y0 - band, X1, Y0)) return;
    }
    // Opening rounded the corners off; grow the shape back so they aren't blanked.
    const grown = dilate(shape, bw, bh, rad);
    const exterior = new Uint8Array(tw * th);
    for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) exterior[y * tw + x] = grown[(ty0 + y) * bw + tx0 + x] ? 0 : 1;
    found.push({ x0: x0 + tx0, y0: y0 + ty0, x1: x0 + tx1, y1: y0 + ty1, exterior, tinted: true, inverted: true });
  }
}

/**
 * One bubble's lettering can come out as several blocks (a wide gap between
 * lines). Join blocks whose boxes overlap into one region whose inside is the
 * union of theirs.
 */
function mergeTouching(regions: BubbleRegion[]): void {
  for (let merged = true; merged; ) {
    merged = false;
    for (let i = 0; i < regions.length && !merged; i++) {
      for (let j = i + 1; j < regions.length && !merged; j++) {
        const a = regions[i];
        const b = regions[j];
        if (a.x0 >= b.x1 || b.x0 >= a.x1 || a.y0 >= b.y1 || b.y0 >= a.y1) continue;
        const x0 = Math.min(a.x0, b.x0);
        const y0 = Math.min(a.y0, b.y0);
        const x1 = Math.max(a.x1, b.x1);
        const y1 = Math.max(a.y1, b.y1);
        const w = x1 - x0;
        const exterior = new Uint8Array(w * (y1 - y0)).fill(1);
        for (const r of [a, b]) {
          const rw = r.x1 - r.x0;
          for (let y = r.y0; y < r.y1; y++)
            for (let x = r.x0; x < r.x1; x++) if (!r.exterior[(y - r.y0) * rw + x - r.x0]) exterior[(y - y0) * w + x - x0] = 0;
        }
        regions[i] = a.greyFill && b.greyFill ? { x0, y0, x1, y1, exterior, tinted: true, greyFill: true } : { x0, y0, x1, y1, exterior, tinted: true, inverted: true, ...(a.blackFill && b.blackFill ? { blackFill: true } : {}) };
        const fa = fillOf.get(a);
        const fb = fillOf.get(b);
        if (fa && fb) fillOf.set(regions[i], fa.map((v, k) => (v + fb[k]) / 2) as [number, number, number]);
        regions.splice(j, 1);
        merged = true;
      }
    }
  }
}

/**
 * Turn light lettering on a coloured fill into black on white, in place, for
 * OCR. `data` is greyscale RGBA; `inside` marks the bubble's own pixels, whose
 * typical (median) level is the fill. The fill and anything darker become
 * white, the brightest lettering black, with a linear ramp between.
 */
export function lightTextToDark(data: Uint8ClampedArray, inside: Uint8Array): void {
  const hist = new Uint32Array(256);
  let count = 0;
  for (let i = 0; i < inside.length; i++) {
    if (!inside[i]) continue;
    hist[data[i * 4]]++;
    count++;
  }
  if (!count) return;
  const level = (q: number) => {
    let seen = 0;
    for (let v = 0; v < 256; v++) if ((seen += hist[v]) >= count * q) return v;
    return 255;
  };
  const fill = level(0.5);
  const text = Math.max(fill + 20, level(0.98));
  for (let i = 0; i < data.length; i += 4) {
    const t = Math.min(1, Math.max(0, (data[i] - fill) / (text - fill)));
    data[i] = data[i + 1] = data[i + 2] = Math.round(255 * (1 - t));
  }
}

/**
 * Stretch pale coloured lettering on a white bubble (e.g. turquoise/lavender text)
 * to crisp black on white, in place, for OCR. `data` is greyscale RGBA.
 */
export function stretchPaleInk(data: Uint8ClampedArray, inside: Uint8Array): void {
  const hist = new Uint32Array(256);
  let count = 0;
  for (let i = 0; i < inside.length; i++) {
    if (!inside[i]) continue;
    hist[data[i * 4]]++;
    count++;
  }
  if (!count) return;
  const level = (q: number) => {
    let seen = 0;
    for (let v = 0; v < 256; v++) if ((seen += hist[v]) >= count * q) return v;
    return 255;
  };
  const paper = Math.max(200, level(0.8));
  const ink = Math.min(paper - 20, level(0.03));
  const span = paper - ink;
  for (let i = 0; i < data.length; i += 4) {
    const t = Math.min(1, Math.max(0, (data[i] - ink) / span));
    data[i] = data[i + 1] = data[i + 2] = Math.round(255 * t);
  }
}

/**
 * Split a region made of several touching bubbles. A distance transform of
 * the filled bubble shape has one peak per bubble and a low "neck" where two
 * bubbles meet; thresholding below the peaks but above the neck separates
 * them, and every pixel then goes to the nearest core (geodesically).
 */
export function splitAtNecks(
  exterior: Uint8Array,
  bw: number,
  bh: number,
): { x0: number; y0: number; x1: number; y1: number; exterior: Uint8Array; own?: Uint8Array }[] {
  const whole = [{ x0: 0, y0: 0, x1: bw, y1: bh, exterior }];
  const n = bw * bh;
  // Chamfer distance to the outside (two passes, 3/4 weights).
  const d = new Float32Array(n);
  const BIG = 1e9;
  for (let i = 0; i < n; i++) d[i] = exterior[i] ? 0 : BIG;
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= bw || y >= bh ? 0 : d[y * bw + x]);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const i = y * bw + x;
      if (!d[i]) continue;
      d[i] = Math.min(d[i], at(x - 1, y) + 3, at(x, y - 1) + 3, at(x - 1, y - 1) + 4, at(x + 1, y - 1) + 4);
    }
  }
  for (let y = bh - 1; y >= 0; y--) {
    for (let x = bw - 1; x >= 0; x--) {
      const i = y * bw + x;
      if (!d[i]) continue;
      d[i] = Math.min(d[i], at(x + 1, y) + 3, at(x, y + 1) + 3, at(x + 1, y + 1) + 4, at(x - 1, y + 1) + 4);
    }
  }
  let max = 0;
  let interior = 0;
  for (let i = 0; i < n; i++) {
    if (d[i] > max) max = d[i];
    if (d[i]) interior++;
  }
  if (max < 9) return whole;

  const label = new Int32Array(n);
  const queue = new Int32Array(n);
  for (const frac of [0.45, 0.6, 0.75]) {
    const t = max * frac;
    label.fill(0);
    let count = 0;
    const sizes: number[] = [];
    for (let i = 0; i < n; i++) {
      if (d[i] <= t || label[i]) continue;
      count++;
      let qh = 0;
      let qt = 0;
      queue[qt++] = i;
      label[i] = count;
      let size = 0;
      while (qh < qt) {
        const p = queue[qh++];
        size++;
        const x = p % bw;
        for (const q of [x > 0 ? p - 1 : -1, x < bw - 1 ? p + 1 : -1, p - bw, p + bw]) {
          if (q >= 0 && q < n && d[q] > t && !label[q]) {
            label[q] = count;
            queue[qt++] = q;
          }
        }
      }
      sizes.push(size);
    }
    // Real bubbles leave sizeable cores; specks from irregular outlines don't count.
    const big = sizes.map((sz, k) => (sz >= Math.max(20, interior * 0.04) ? k + 1 : 0)).filter(Boolean);
    if (big.length < 2) continue;

    // Grow the big cores back over the whole interior, nearest core first (BFS from all cores at once).
    const owner = new Int32Array(n);
    let qh = 0;
    let qt = 0;
    for (let i = 0; i < n; i++) {
      if (big.includes(label[i])) {
        owner[i] = label[i];
        queue[qt++] = i;
      }
    }
    while (qh < qt) {
      const p = queue[qh++];
      const x = p % bw;
      for (const q of [x > 0 ? p - 1 : -1, x < bw - 1 ? p + 1 : -1, p - bw, p + bw]) {
        if (q >= 0 && q < n && !exterior[q] && !owner[q]) {
          owner[q] = owner[p];
          queue[qt++] = q;
        }
      }
    }
    // A real neck is much thinner than both bubbles. A single oval whose
    // thickness only dips a little (lumpy outline, small page) is left whole.
    const peak = new Map<number, number>();
    let neck = 0;
    for (let i = 0; i < n; i++) {
      const k = owner[i];
      if (!k) continue;
      peak.set(k, Math.max(peak.get(k) ?? 0, d[i]));
      const x = i % bw;
      for (const q of [x < bw - 1 ? i + 1 : -1, i + bw < n ? i + bw : -1]) {
        if (q >= 0 && owner[q] && owner[q] !== k) neck = Math.max(neck, Math.min(d[i], d[q]));
      }
    }
    if (neck > Math.min(...peak.values()) * 0.7) continue;
    return big.map((k) => {
      let px0 = bw;
      let py0 = bh;
      let px1 = 0;
      let py1 = 0;
      for (let i = 0; i < n; i++) {
        if (owner[i] !== k) continue;
        const x = i % bw;
        const y = (i - x) / bw;
        if (x < px0) px0 = x;
        if (y < py0) py0 = y;
        if (x > px1) px1 = x;
        if (y > py1) py1 = y;
      }
      const w = px1 - px0 + 1;
      const h = py1 - py0 + 1;
      const ext = new Uint8Array(w * h);
      const own = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (py0 + y) * bw + px0 + x;
          ext[y * w + x] = exterior[i];
          own[y * w + x] = owner[i] === k ? 1 : 0;
        }
      }
      return { x0: px0, y0: py0, x1: px1 + 1, y1: py1 + 1, exterior: ext, own };
    });
  }
  return whole;
}

/**
 * 1 for each pixel not in mask that the box edge reaches without crossing mask (4-connected),
 * starting only from the sides in `from`.
 */
function outsideOf(
  mask: Uint8Array,
  w: number,
  h: number,
  from = { left: true, top: true, right: true, bottom: true },
): Uint8Array {
  const out = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let qt = 0;
  const push = (p: number) => {
    if (out[p] || mask[p]) return;
    out[p] = 1;
    queue[qt++] = p;
  };
  for (let x = 0; x < w; x++) {
    if (from.top) push(x);
    if (from.bottom) push((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    if (from.left) push(y * w);
    if (from.right) push(y * w + w - 1);
  }
  for (let qh = 0; qh < qt; qh++) {
    const p = queue[qh];
    const x = p % w;
    if (x > 0) push(p - 1);
    if (x < w - 1) push(p + 1);
    if (p >= w) push(p - w);
    if (p + w < w * h) push(p + w);
  }
  return out;
}

/** Square dilation of a 0/1 mask by radius r (separable max filter). */
export function dilate(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r) && !v; k++) v = mask[y * w + k];
      tmp[y * w + x] = v;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r) && !v; k++) v = tmp[k * w + x];
      out[y * w + x] = v;
    }
  }
  return out;
}

/** Square erosion by radius r; anything outside the array counts as background. */
function erode(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = x - r >= 0 && x + r < w ? 1 : 0;
      for (let k = x - r; k <= x + r && v; k++) v = mask[y * w + k];
      tmp[y * w + x] = v;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = y - r >= 0 && y + r < h ? 1 : 0;
      for (let k = y - r; k <= y + r && v; k++) v = tmp[k * w + x];
      out[y * w + x] = v;
    }
  }
  return out;
}

/** Chamfer (3/4) distance from each mask pixel to the nearest non-mask pixel. */
function chamfer(mask: Uint8Array, w: number, h: number): Float32Array {
  const d = new Float32Array(w * h);
  for (let i = 0; i < d.length; i++) d[i] = mask[i] ? 1e9 : 0;
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : d[y * w + x]);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (d[i]) d[i] = Math.min(d[i], at(x - 1, y) + 3, at(x, y - 1) + 3, at(x - 1, y - 1) + 4, at(x + 1, y - 1) + 4);
    }
  for (let y = h - 1; y >= 0; y--)
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (d[i]) d[i] = Math.min(d[i], at(x + 1, y) + 3, at(x, y + 1) + 3, at(x + 1, y + 1) + 4, at(x - 1, y + 1) + 4);
    }
  return d;
}

interface Hole {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  pixels: Int32Array;
}

/**
 * The holes in mask (4-connected runs of 0s not reaching the edge) no taller
 * than maxH and no wider than maxW: inside a light region those are its
 * letters and words, not panels of art.
 */
function letterHoles(mask: Uint8Array, w: number, h: number, maxH: number, maxW: number): Hole[] {
  const seen = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  const holes: Hole[] = [];
  for (let s = 0; s < mask.length; s++) {
    if (mask[s] || seen[s]) continue;
    let qh = 0;
    let qt = 0;
    queue[qt++] = s;
    seen[s] = 1;
    let x0 = w;
    let y0 = h;
    let x1 = 0;
    let y1 = 0;
    let edge = false;
    while (qh < qt) {
      const p = queue[qh++];
      const x = p % w;
      const y = (p - x) / w;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) edge = true;
      for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1]) {
        if (q >= 0 && !mask[q] && !seen[q]) {
          seen[q] = 1;
          queue[qt++] = q;
        }
      }
    }
    if (edge || y1 - y0 + 1 > maxH || x1 - x0 + 1 > maxW) continue;
    holes.push({ x0, y0, x1: x1 + 1, y1: y1 + 1, pixels: queue.slice(0, qt) });
  }
  return holes;
}

/**
 * Bubbles inside a light region too tangled to carve (clouds overlapping each
 * other and the page margin): found from their lettering instead, the
 * letter-sized holes in the region joined into lines and blocks the way
 * lightLetteringBubbles joins light strokes. Boxes are in region-box pixels;
 * inside is the region plus its letters, so art in the box is blanked.
 */
function letterBlocks(
  region: Uint8Array,
  bw: number,
  bh: number,
  maxH: number,
  isDark: (p: number) => boolean,
  growTall = false,
): { x0: number; y0: number; x1: number; y1: number; exterior: Uint8Array; letterH: number; letters: number }[] {
  // Letters are inked: a speck of paper texture is only a little darker than the paper.
  const enclosed = letterHoles(region, bw, bh, bh, bw);
  const holes = enclosed.filter((c) => c.y1 - c.y0 <= maxH && c.x1 - c.x0 <= maxH * 7).filter((c) => {
    if (c.y1 - c.y0 < 4 || c.pixels.length < 6) return false;
    let ink = 0;
    for (const p of c.pixels) if (isDark(p)) ink++;
    return ink >= c.pixels.length * 0.25;
  });
  const parent = holes.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < holes.length; i++) {
    const a = holes[i];
    for (let j = i + 1; j < holes.length; j++) {
      const b = holes[j];
      const h = Math.max(a.y1 - a.y0, b.y1 - b.y0);
      const gx = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1);
      const gy = Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1);
      if ((gy < 0 && gx <= h * 1.2) || (gx < 0 && gy <= h * 0.9)) parent[find(i)] = find(j);
    }
  }
  const groups = new Map<number, Hole[]>();
  holes.forEach((c, i) => {
    const k = find(i);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(c);
  });
  const inside = region.slice();
  for (const c of holes) for (const p of c.pixels) inside[p] = 1;
  const out: { x0: number; y0: number; x1: number; y1: number; exterior: Uint8Array; letterH: number; letters: number }[] = [];
  for (const members of groups.values()) {
    const hs = members.map((c) => c.y1 - c.y0).sort((a, b) => a - b);
    const hMed = hs[hs.length >> 1];
    if (hMed < 5) continue;
    let bx0 = bw;
    let by0 = bh;
    let bx1 = 0;
    let by1 = 0;
    let letters = 0;
    for (const c of members) {
      if (c.y1 - c.y0 < hMed * 0.5) continue;
      letters++;
      bx0 = Math.min(bx0, c.x0);
      by0 = Math.min(by0, c.y0);
      bx1 = Math.max(bx1, c.x1);
      by1 = Math.max(by1, c.y1);
    }
    // Lettering: several marks of about one height, in lines wider than the block is tall.
    const even = members.filter((c) => c.y1 - c.y0 >= hMed * 0.6 && c.y1 - c.y0 <= hMed * 1.5).length;
    if (letters < 3 || bx1 - bx0 < hMed * 2 || even < members.length * 0.7 || bx1 - bx0 < (by1 - by0) * 0.8) continue;
    // Two lines touching at the edge of the block ("sappy" into "apologies!")
    // make one inked hole taller than maxH that sits right beside the block rather than
    // inside it; grow the block over any such adjacent >maxH inked holes so they aren't clipped off.
    if (growTall && hMed >= 18) for (let grew = true; grew; ) {
      grew = false;
      for (const c of enclosed) {
        const ch = c.y1 - c.y0;
        const cw = c.x1 - c.x0;
        if (ch <= maxH || ch > hMed * 3.2 || cw > hMed * 7) continue;
        if (c.x0 >= bx0 && c.y0 >= by0 && c.x1 <= bx1 && c.y1 <= by1) continue;
        const gx = Math.max(c.x0, bx0) - Math.min(c.x1, bx1);
        const gy = Math.max(c.y0, by0) - Math.min(c.y1, by1);
        if (gy >= 0 || gx > hMed * 0.8) continue;
        let ink = 0;
        for (const p of c.pixels) if (isDark(p)) ink++;
        if (ink < c.pixels.length * 0.25) continue;
        bx0 = Math.min(bx0, c.x0);
        by0 = Math.min(by0, c.y0);
        bx1 = Math.max(bx1, c.x1);
        by1 = Math.max(by1, c.y1);
        grew = true;
      }
    }
    const pad = Math.max(2, Math.round(hMed * 0.6));
    const side = Math.max(3, Math.round(hMed * 1.3));
    const x0 = Math.max(0, bx0 - side);
    const y0 = Math.max(0, by0 - pad);
    const x1 = Math.min(bw, bx1 + side);
    const y1 = Math.min(bh, by1 + pad);
    const w = x1 - x0;
    const exterior = new Uint8Array(w * (y1 - y0));
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) exterior[(y - y0) * w + x - x0] = inside[y * bw + x] ? 0 : 1;
    // Anything else the region encloses within the block is lettering too: letters that
    // touch the line below ("dropped" into "friends'") make one hole too tall to count
    // as a letter, but blanking it would erase the words.
    for (const c of enclosed) {
      if (c.x0 < x0 || c.y0 < y0 || c.x1 > x1 || c.y1 > y1) continue;
      for (const p of c.pixels) exterior[(Math.floor(p / bw) - y0) * w + (p % bw) - x0] = 0;
    }
    out.push({ x0, y0, x1, y1, exterior, letterH: hMed, letters });
  }
  return out;
}

/**
 * Pull bubble-shaped parts out of a large light region (page margin plus
 * gutters plus any bubbles that break their panel borders). Lettering is
 * closed over first so it doesn't punch holes; then only parts thicker than a
 * gutter survive, and each is rebuilt to its full shape (morphological opening).
 */
type CarvedPart = { x0: number; y0: number; x1: number; y1: number; area: number; mask: Uint8Array; from?: number[]; small?: boolean };

/**
 * Join carved parts that are one bubble cut apart by its own lettering. Lettering big for its
 * bubble, running close to the outline, leaves no core thick enough to span it, and the bubble
 * carves into pieces, each read alone with its words clipped ("PUT THAT HEAVY CRATE AWAY..."
 * in five pieces, "~huff~ ALMOST THERE." in two). Between two such pieces
 * lie letters; between two bubbles lies outline, a stroke as tall as the bubbles themselves.
 */
export function joinCutParts(parts: CarvedPart[], dark: Uint8Array, W: number): CarvedPart[] {
  const H = dark.length / W;
  const r = Math.max(4, Math.round(W * 0.006));
  // Taller than the biggest lettering (see carveBubbles), or longer than a word: outline.
  const letterMax = Math.max(12, Math.round(W * 0.05));
  for (let joined = true; joined && parts.length > 1; ) {
    joined = false;
    for (let i = 0; i < parts.length && !joined; i++)
      for (let j = i + 1; j < parts.length && !joined; j++) {
        const a = parts[i];
        const b = parts[j];
        if (a.x0 - r >= b.x1 || b.x0 - r >= a.x1 || a.y0 - r >= b.y1 || b.y0 - r >= a.y1) continue;
        // Only pieces smaller than a bubble (a tenth of the page wide or tall): two whole bubbles, one overlapping the other, also have
        // lettering between them and their outline can hide inside their shapes.
        if (!a.small || !b.small) continue;
        // Pieces, not a bubble and a scrap beside it: a bubble found whole has its lettering already.
        const boxOf = (q: CarvedPart) => (q.x1 - q.x0) * (q.y1 - q.y0);
        const unionBox = (Math.max(a.x1, b.x1) - Math.min(a.x0, b.x0)) * (Math.max(a.y1, b.y1) - Math.min(a.y0, b.y0));
        if (Math.max(boxOf(a), boxOf(b)) > 0.7 * unionBox) continue;
        // Side by side, not one inside the other: a paler patch inside a bubble found whole is
        // left to the de-duplication below.
        const boxOverlap = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
        if (boxOverlap > 0.5 * Math.min(boxOf(a), boxOf(b))) continue;
        const ux0 = Math.max(0, Math.min(a.x0, b.x0) - r);
        const uy0 = Math.max(0, Math.min(a.y0, b.y0) - r);
        const ux1 = Math.min(W, Math.max(a.x1, b.x1) + r);
        const uy1 = Math.min(H, Math.max(a.y1, b.y1) + r);
        const uw = ux1 - ux0;
        const uh = uy1 - uy0;
        const place = (q: CarvedPart) => {
          const m = new Uint8Array(uw * uh);
          const qw = q.x1 - q.x0;
          for (let y = q.y0; y < q.y1; y++)
            for (let x = q.x0; x < q.x1; x++) if (q.mask[(y - q.y0) * qw + x - q.x0]) m[(y - uy0) * uw + x - ux0] = 1;
          return m;
        };
        const ma = place(a);
        const mb = place(b);
        const ga = dilate(ma, uw, uh, r);
        const gb = dilate(mb, uw, uh, r);
        // Dark strokes in the box, each with its height and width.
        const comp = new Int32Array(uw * uh).fill(-1);
        const ext: { h: number; w: number }[] = [];
        const stack: number[] = [];
        let letters = 0;
        let outline = 0;
        let zone = 0;
        for (let k = 0; k < uw * uh; k++) {
          if (!ga[k] || !gb[k]) continue;
          zone++;
          const kx = k % uw;
          const ky = (k - kx) / uw;
          if (!dark[(uy0 + ky) * W + ux0 + kx]) continue;
          if (comp[k] < 0) {
            const id = ext.length;
            let cx0 = kx;
            let cx1 = kx;
            let cy0 = ky;
            let cy1 = ky;
            comp[k] = id;
            stack.push(k);
            while (stack.length) {
              const p = stack.pop()!;
              const px = p % uw;
              const py = (p - px) / uw;
              cx0 = Math.min(cx0, px);
              cx1 = Math.max(cx1, px);
              cy0 = Math.min(cy0, py);
              cy1 = Math.max(cy1, py);
              // 8-connected: a thin outline steps diagonally.
              for (let dy = -1; dy <= 1; dy++)
                for (let dx = -1; dx <= 1; dx++) {
                  const nx = px + dx;
                  const ny = py + dy;
                  if (nx < 0 || ny < 0 || nx >= uw || ny >= uh) continue;
                  const q = ny * uw + nx;
                  if (comp[q] >= 0 || !dark[(uy0 + ny) * W + ux0 + nx]) continue;
                  comp[q] = id;
                  stack.push(q);
                }
            }
            ext.push({ h: cy1 - cy0 + 1, w: cx1 - cx0 + 1 });
          }
          const e = ext[comp[k]];
          if (e.h > letterMax || e.w > letterMax * 3) outline++;
          else letters++;
        }
        if (letters < 8 || outline > letters) continue;
        // One shape: both pieces, closed over the letters between them.
        const both = new Uint8Array(uw * uh);
        for (let k = 0; k < both.length; k++) both[k] = ma[k] | mb[k];
        const shape = erode(dilate(both, uw, uh, r * 2), uw, uh, r * 2);
        let sx0 = uw;
        let sy0 = uh;
        let sx1 = 0;
        let sy1 = 0;
        for (let k = 0; k < shape.length; k++) {
          if (!shape[k]) continue;
          const x = k % uw;
          const y = (k - x) / uw;
          sx0 = Math.min(sx0, x);
          sy0 = Math.min(sy0, y);
          sx1 = Math.max(sx1, x);
          sy1 = Math.max(sy1, y);
        }
        const w = sx1 - sx0 + 1;
        const mask = new Uint8Array(w * (sy1 - sy0 + 1));
        for (let y = sy0; y <= sy1; y++) for (let x = sx0; x <= sx1; x++) mask[(y - sy0) * w + x - sx0] = shape[y * uw + x];
        parts[i] = { x0: ux0 + sx0, y0: uy0 + sy0, x1: ux0 + sx1 + 1, y1: uy0 + sy1 + 1, area: a.area + b.area, mask, from: [...(a.from ?? []), ...(b.from ?? [])], small: true };
        parts.splice(j, 1);
        joined = true;
      }
  }
  return parts;
}

function carveBubbles(
  label: Int32Array,
  ids: Set<number>,
  W: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  fillHoles: boolean,
  dark?: Uint8Array,
  inkedMaxH = 0,
): { x0: number; y0: number; x1: number; y1: number; area: number; mask: Uint8Array }[] {
  // Work in the region's box plus a margin, so closing and erosion behave at its edges.
  const H = label.length / W;
  const pad = 4;
  // Thicker than a gutter: about 0.85% of the page width from the nearest edge.
  const rpx = Math.max(5, Math.round(W * 0.0085));
  // A single bubble cut off by the page edge goes on past it: carved as if the page ended
  // there, its shape would round off well inside the edge and leave the lettering next to
  // it outside, to be blanked ("Focus"). Its edge row is repeated
  // out past the page instead, far enough that the edge doesn't count.
  const beyond = fillHoles ? rpx * 4 + pad : 0;
  x0 = x0 - pad < 0 ? -beyond : x0 - pad;
  y0 = y0 - pad < 0 ? -beyond : y0 - pad;
  x1 = x1 + pad > W - 1 ? W - 1 + beyond : x1 + pad;
  y1 = y1 + pad > H - 1 ? H - 1 + beyond : y1 + pad;
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  const raw = new Uint8Array(bw * bh);
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  for (let y = 0; y < bh; y++)
    for (let x = 0; x < bw; x++) raw[y * bw + x] = ids.has(label[clamp(y0 + y, 0, H - 1) * W + clamp(x0 + x, 0, W - 1)]) ? 1 : 0;
  if (fillHoles) {
    // A single bubble (with a tail): fill in its lettering so the shape is solid.
    const outside = new Uint8Array(bw * bh);
    const q: number[] = [];
    for (let x = 0; x < bw; x++) q.push(x, (bh - 1) * bw + x);
    for (let y = 0; y < bh; y++) q.push(y * bw, y * bw + bw - 1);
    while (q.length) {
      const p = q.pop()!;
      if (outside[p] || raw[p]) continue;
      outside[p] = 1;
      const x = p % bw;
      if (x > 0) q.push(p - 1);
      if (x < bw - 1) q.push(p + 1);
      if (p >= bw) q.push(p - bw);
      if (p + bw < bw * bh) q.push(p + bw);
    }
    for (let i = 0; i < raw.length; i++) raw[i] = outside[i] ? 0 : 1;
  } else {
    // Margin and gutters with bubbles attached: filling every hole would fill the
    // panels too, but the bubbles' lettering must not punch holes, or big lettering
    // leaves no part thick enough to survive. Fill letter-sized enclosed holes, and
    // when requested also taller inked ones (for large single-panel lettering).
    const smallH = Math.max(12, Math.round(W * 0.05));
    const tallH = Math.max(smallH, inkedMaxH);
    for (const c of letterHoles(raw, bw, bh, tallH, Math.round(W * 0.35))) {
      if (c.y1 - c.y0 > smallH) {
        if (!dark) continue;
        let ink = 0;
        for (const p of c.pixels) {
          const px = x0 + (p % bw);
          const py = y0 + Math.floor(p / bw);
          if (px >= 0 && px < W && py >= 0 && py < H && dark[py * W + px]) ink++;
        }
        if (ink < c.pixels.length * 0.25) continue;
      }
      for (const p of c.pixels) raw[p] = 1;
    }
  }
  const closed = erode(dilate(raw, bw, bh, 2), bw, bh, 2);
  const d = chamfer(closed, bw, bh);
  const core = new Uint8Array(bw * bh);
  for (let i = 0; i < core.length; i++) core[i] = d[i] > rpx * 3 ? 1 : 0;
  const opened = dilate(core, bw, bh, rpx);
  const seen = new Uint8Array(bw * bh);
  const queue = new Int32Array(bw * bh);
  const parts: { x0: number; y0: number; x1: number; y1: number; area: number; mask: Uint8Array }[] = [];
  for (let i = 0; i < core.length; i++) {
    if (!opened[i] || !closed[i] || seen[i]) continue;
    // One connected part of (opened ∩ closed).
    let qh = 0;
    let qt = 0;
    queue[qt++] = i;
    seen[i] = 1;
    const pixels: number[] = [];
    while (qh < qt) {
      const p = queue[qh++];
      pixels.push(p);
      const x = p % bw;
      for (const q of [x > 0 ? p - 1 : -1, x < bw - 1 ? p + 1 : -1, p - bw, p + bw]) {
        if (q >= 0 && q < core.length && !seen[q] && opened[q] && closed[q]) {
          seen[q] = 1;
          queue[qt++] = q;
        }
      }
    }
    // Only what is on the page (box x, y here are page pixels).
    const onPage = pixels.filter((p) => {
      const x = x0 + (p % bw);
      const y = y0 + Math.floor(p / bw);
      return x >= 0 && y >= 0 && x < W && y < H;
    });
    if (!onPage.length) continue;
    let bx0 = W;
    let by0 = H;
    let bx1 = 0;
    let by1 = 0;
    let area = 0;
    for (const p of onPage) {
      const x = x0 + (p % bw);
      const y = y0 + Math.floor(p / bw);
      bx0 = Math.min(bx0, x);
      by0 = Math.min(by0, y);
      bx1 = Math.max(bx1, x);
      by1 = Math.max(by1, y);
      if (raw[p]) area++;
    }
    const w = bx1 - bx0 + 1;
    const mask = new Uint8Array(w * (by1 - by0 + 1));
    for (const p of onPage) mask[(y0 + Math.floor(p / bw) - by0) * w + (x0 + (p % bw) - bx0)] = 1;
    parts.push({ x0: bx0, y0: by0, x1: bx1 + 1, y1: by1 + 1, area, mask });
  }
  return parts;
}
