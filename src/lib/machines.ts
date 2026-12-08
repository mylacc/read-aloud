/**
 * What the app calls the two machines behind it, in messages people read. Generic
 * by default; an install can name its own in .env.local (VITE_BOOK_SERVER_NAME,
 * VITE_PROCESSING_MACHINE_NAME, see .env.example).
 */

/** The machine running server/server.py, where saved books live ("the book server"). */
export const BOOK_SERVER: string = import.meta.env.VITE_BOOK_SERVER_NAME?.trim() || "the book server";

/** The machine running the narrator worker (tools/narrator/worker.py). */
export const PROCESSOR: string = import.meta.env.VITE_PROCESSING_MACHINE_NAME?.trim() || "the processing computer";

/** "the book server" → "The book server", for the start of a sentence. */
export function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
