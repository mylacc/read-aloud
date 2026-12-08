import { joinWrapped } from "./figures";
import { listItems } from "./layout";
export interface CleanupOptions {
  /** Join the lines of a paragraph into one line. */
  joinLines: boolean;
  /** Re-join words split with a hyphen at a line break ("exam-\nple"). */
  fixHyphens: boolean;
  /** Drop lines that are only a page number or a Kindle "Location x of y" footer. */
  dropPageNumbers: boolean;
}

export const DEFAULT_CLEANUP: CleanupOptions = {
  joinLines: true,
  fixHyphens: true,
  dropPageNumbers: true,
};

const PAGE_NUMBER_LINE =
  /^\s*(?:(?:page\s*)?\d{1,4}(?:\s*(?:[o0]f|\/)\s*\d{1,5})?|location\s+\d+\s+[o0]f\s+\d+.*|\d{1,3}\s*%|\d+\s*mins?\s+left\s+in\s+(?:chapter|book).*)\s*$/i;

/** A line that is only a page number or a Kindle footer. */
/** Kindle's footer as one OCR line: "4 mins left in chapter  Page 89 of 338 • 25%  1 hrs 14 mins left in book". */
const KINDLE_FOOTER = /\b\d+\s*(?:hrs?|mins?)\b.*\bleft in (?:chapter|book)\b|^\W*(?:page|location)\s+\d+\s+[o0]f\s+\d+\b/i;

/** A footer number as OCR reads it: "11" often comes back as "Il" or "l1". */
const NUM = "[\\dIl|!]{1,6}";
/** The pieces of an e-reader status bar, in any order. */
const KINDLE_FOOTER_PARTS = new RegExp(
  [
    "learning\\s+reading\\s+speed",
    `(?:page|location|loc)\\s*${NUM}\\s+[o0]f\\s+${NUM}`,
    `${NUM}\\s*%`,
    `${NUM}\\s*(?:hrs?|mins?)(?:\\s+${NUM}\\s*mins?)?\\s+left\\s+in\\s+(?:chapter|book)`,
  ].join("|"),
  "gi",
);

/** A line made only of status-bar pieces and separators ("Learning reading speed... Page Il of 452 « 0%"). */
function isKindleStatusBar(line: string): boolean {
  if (line.length > 120) return false;
  const rest = line.replace(KINDLE_FOOTER_PARTS, "");
  return rest !== line && /^[\W_]*$/u.test(rest);
}

export function isPageNumberLine(line: string): boolean {
  return PAGE_NUMBER_LINE.test(line) || (line.length <= 120 && KINDLE_FOOTER.test(line)) || isKindleStatusBar(line);
}

/** A paragraph that is a table: two or more lines, each with tab-separated cells. */
export function isTable(p: string): boolean {
  const lines = p.split("\n");
  return lines.length >= 2 && lines.every((l) => l.includes("\t"));
}

/** Clean the OCR text of one page. */
export function cleanPage(text: string, opts: CleanupOptions): string {
  let lines = text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/ +$/g, ""));
  if (opts.dropPageNumbers) lines = lines.filter((l) => !isPageNumberLine(l));
  // Tabs stay: they are a table row's empty cells.
  let out = lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^[ \n]+|[ \n]+$/g, "");
  if (opts.fixHyphens) out = out.replace(/(\p{L})[-­]\n(\p{Ll})/gu, "$1$2");
  if (opts.joinLines) {
    out = out
      .split(/\n\s*\n/)
      .map((p) => {
        const lines = p.split("\n");
        // A table (every line has tab-separated cells) keeps its rows.
        if (lines.every((l) => l.includes("\t"))) return p;
        const rows = lines.map((l) => l.trim()).filter(Boolean);
        // A list keeps one item per line; an item's wrapped lines join it.
        const item = listItems(rows);
        if (!item[0]) return rows.join(" ");
        return rows.reduce((out, l, i) => (i === 0 ? l : out + (item[i] ? "\n" : " ") + l), "");
      })
      .filter(Boolean)
      .join("\n\n");
  }
  return out;
}

/**
 * Drop a running head (the book or chapter title Kindle prints above every
 * page): a page's first line that is also the first line of the page before
 * or after it. Works on raw OCR text, before lines are joined.
 */
export function dropRunningHeads(pages: string[]): string[] {
  const first = (p: string) => {
    const line = p.split("\n").find((l) => l.trim()) ?? "";
    return line.length <= 100 ? line.replace(/\s+/g, " ").trim().toLowerCase() : "";
  };
  const heads = pages.map(first);
  return pages.map((p, i) => {
    const h = heads[i];
    if (!h || (h !== heads[i - 1] && h !== heads[i + 1])) return p;
    return p.replace(/^\s*[^\n]*\n?/, "");
  });
}

const ENDS_SENTENCE = /[.!?:;"'”’)\]…]$/;

/**
 * Join cleaned pages into one document. When a paragraph runs over a page
 * break (page ends mid-sentence, next page starts lowercase) the two halves
 * are merged instead of separated by a blank line.
 */
export function joinPages(
  pages: string[],
  opts: CleanupOptions,
  /** rowCut[i]: page i starts inside the table row page i-1 ended in (a ruled table cut through a row). */
  rowCut: boolean[] = [],
  isWord?: (w: string) => boolean,
): string {
  let out = "";
  for (const [i, raw] of pages.entries()) {
    const page = raw.replace(/^[ \n]+|[ \n]+$/g, "");
    if (!page) continue;
    if (!out) {
      out = page;
      continue;
    }
    // A table that runs over the page break stays one table.
    const cut = out.lastIndexOf("\n\n");
    const lastPara = cut < 0 ? out : out.slice(cut + 2);
    const firstPara = page.split(/\n\s*\n/)[0];
    if (isTable(lastPara + "\n" + firstPara) && columns(lastPara) === columns(firstPara)) {
      if (!rowCut[i]) {
        out += "\n" + page;
        continue;
      }
      // The row cut by the page break: its two halves become one row, cell by cell.
      const end = out.lastIndexOf("\n") + 1;
      const top = out.slice(end).split("\t");
      const nl = page.indexOf("\n");
      const bottom = (nl < 0 ? page : page.slice(0, nl)).split("\t");
      const row = top.map((c, n) => joinWrapped(c, bottom[n] ?? "", isWord));
      out = out.slice(0, end) + row.join("\t") + (nl < 0 ? "" : page.slice(nl));
      continue;
    }
    // So does a list.
    if (opts.joinLines && listItems([...lastPara.split("\n"), ...firstPara.split("\n")]).every(Boolean)) {
      out += "\n" + page;
      continue;
    }
    const continues = opts.joinLines && !ENDS_SENTENCE.test(out) && /^\p{Ll}/u.test(page);
    if (continues && opts.fixHyphens && /\p{L}-$/u.test(out)) out = out.slice(0, -1) + page;
    else out += continues ? " " + page : "\n\n" + page;
  }
  return out;
}

function columns(table: string): number {
  return Math.max(...table.split("\n").map((l) => l.split("\t").length));
}

export function countWords(text: string): number {
  const m = text.trim().match(/\S+/g);
  return m ? m.length : 0;
}
