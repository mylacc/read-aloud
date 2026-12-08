import type { Book } from "./library";

export const SAMPLE_BOOK_TITLE = "The Lighthouse Fox (Sample)";

export const SAMPLE_BOOK_TEXT = [
  "Chapter 1: Footprints on the Sand",
  "",
  "At sunrise, Maya walked down the narrow wooden steps to the sunlit beach. A cool breeze swept across the harbor, and tiny waves made a gentle splash against the smooth gray stones.",
  "",
  "Near a stack of silver driftwood, she spotted fresh footprints leading straight toward the tall white lighthouse. They were smaller than a dog's prints, with neat little claws pressed into the damp sand.",
  "",
  "\"Who could be awake this early?\" Maya whispered. She tucked her red notebook into her jacket pocket and followed the trail around the rocky bend.",
  "",
  "Chapter 2: The Clever Visitor",
  "",
  "Behind the old boathouse sat a bright orange fox with a snow-white tail tip. The fox tilted its head, blinked twice in the morning light, and watched Maya without running away.",
  "",
  "Beside its paws lay a shiny brass buckle that Maya had dropped on the trail the afternoon before. When Maya stepped closer, the clever fox nudged the buckle across the pebbles and trotted lightly up the grassy dune.",
  "",
  "Maya laughed and waved as the fox wandered into the tall marsh grass. Every word in this sample story is ready to tap: tap once to hear a word, tap again to hear it slower, or press and hold to hear the whole sentence.",
].join("\n");

/** Build a ready-to-save sample text book for first-time readers. */
export function makeSampleBook(id: string, now = Date.now()): Book {
  return {
    id,
    title: SAMPLE_BOOK_TITLE,
    kind: "text",
    created: now,
    opened: now,
    text: SAMPLE_BOOK_TEXT,
    position: 0,
  };
}
