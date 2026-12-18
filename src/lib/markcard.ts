/**
 * Shared Orton-Gillingham / Animals / Wilson word marking card builder.
 * Used both as a floating popover beside tapped words in the reader (hints.ts)
 * and inline inside Word Practice flashcards (practice.ts).
 */

import { cardWords, markWord, type MarkTerms, type SoundedWord } from "./phonics";

export interface MarksCardHandle {
  element: HTMLElement;
  /** Light the letter cells covering these character ranges (empty clears all). */
  mark(ranges: [number, number][]): void;
  clear(): void;
}

export function buildMarksCard(
  shown: string,
  s: SoundedWord,
  terms: MarkTerms,
  options: { inline?: boolean } = {},
): MarksCardHandle {
  const marks = markWord(s);
  const words = cardWords(s, marks, terms);
  const letters = shown.length === s.word.length ? shown : s.word;
  const schwaSet = new Set(marks.schwas);

  const card = document.createElement("div");
  card.className = options.inline ? "cv-card inline" : "cv-card";
  if (!options.inline) card.setAttribute("role", "status");
  card.classList.toggle("no-cv", !words.cv);

  const head = document.createElement("div");
  head.className = "cv-head";
  head.textContent = words.head;

  const row = document.createElement("div");
  row.className = "cv-word";
  const cells: { from: number; to: number; node: HTMLElement }[] = [];

  s.syllables.forEach((sy, i) => {
    if (i && !(sy.from > 0 && s.word[sy.from - 1] === "-")) {
      row.append(Object.assign(document.createElement("span"), { className: "cv-split", textContent: "/" }));
    }
    const syl = document.createElement("div");
    syl.className = "cv-syl";
    const cellsRow = document.createElement("div");
    cellsRow.className = "cv-cells";
    for (let at = sy.from; at < sy.to; ) {
      const label = marks.labels.find((l) => l.from <= at && at < l.to);
      const to = Math.min(sy.to, label ? label.to : at + 1);
      const cell = document.createElement("span");
      cell.className = "cv-cell";
      const top = document.createElement("span");
      top.className = "cv-l";
      const mark = marks.vowels.find((v) => v.at === at);
      if (mark) top.classList.add(mark.mark);
      else if (schwaSet.has(at)) top.classList.add("schwa");
      if (label?.label === "e") top.classList.add("silent");
      top.textContent = letters.slice(at, to);
      const under = document.createElement("span");
      under.className = "cv-u";
      // C or V goes under the letters. A silent e is struck out instead, and an ending taught whole
      // (-tion, -ed, -n't, the le of ta-ble) is named by its syllable's type.
      under.textContent = words.cv && label && label.from === at && (label.label === "C" || label.label === "V") ? label.label : "";
      if (words.marked) {
        const box = marks.glued.find(([a, b]) => a <= at && to <= b);
        // Inside a glued sound the box says it all: ng there isn't underlined as well.
        if (!box && marks.teams.some(([a, b]) => a <= at && to <= b)) top.classList.add("team");
        if (box) cell.classList.add("glued", ...(box[0] === at ? ["glued-first"] : []), ...(box[1] === to ? ["glued-last"] : []));
      }
      cell.append(top, under);
      cellsRow.append(cell);
      cells.push({ from: at, to, node: cell });
      at = to;
    }
    const type = document.createElement("div");
    type.className = "cv-type";
    type.textContent = words.types[i];
    syl.append(cellsRow, type);
    row.append(syl);
  });

  if (head.textContent) card.append(head);
  card.append(row);

  return {
    element: card,
    mark(ranges) {
      for (const c of cells) c.node.classList.toggle("on", ranges.some(([a, b]) => c.from >= a && c.to <= b));
    },
    clear() {
      for (const c of cells) c.node.classList.remove("on");
    },
  };
}
