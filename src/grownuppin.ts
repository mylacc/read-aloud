/**
 * Grown-ups' PIN, the part on screen: the "enter the PIN" dialog that follows a grown-up
 * long press, and the set / change / turn off row in the Grown-ups panel on My books.
 * The rules live in lib/grownuppin.ts.
 */
import "./grownuppin.css";
import { BOOK_SERVER } from "./lib/machines";
import { loadPin, makePin, pinProblem, savePin, tryPin, tryWait, UNLOCK_MS, type PinState } from "./lib/grownuppin";

let unlockedUntil = 0;

/** How long a grown-up button is held when no PIN is set. */
export const HOLD_MS = 800;

// ---------- the PIN in force, as last seen ----------

let seen: PinState | null = null;
/** What a tap just found, so the prompt that follows doesn't ask the book server twice. */
let tapped: PinState | null = null;

/** The PIN in force right now; the grown-up buttons' labels follow it. */
async function currentPin(): Promise<PinState> {
  seen = await loadPin();
  relabel();
  return seen;
}

// ---------- grown-up buttons ----------

const HOLD_LABEL = "(press and hold)";
const PIN_LABEL = "(PIN)";
const buttons = new Set<HTMLButtonElement>();

/** A grown-up button's label: "(press and hold)" while that is the lock, "(PIN)" once a PIN is. */
export function grownupLabel(text: string): string {
  return seen?.pin ? text.replace(HOLD_LABEL, PIN_LABEL) : text.replace(PIN_LABEL, HOLD_LABEL);
}

function relabel(): void {
  for (const btn of buttons) {
    const text = grownupLabel(btn.textContent ?? "");
    if (text !== btn.textContent) btn.textContent = text;
  }
}

/**
 * A grown-up button. With no PIN it works only after a press and hold, so a child tapping
 * around doesn't set it off; once a PIN is set the PIN is the lock and a plain tap is enough
 * (holding still works). `run` should pass through grownupGate() before opening anything.
 * `holding` is told while a needed hold is under way, for "Keep holding…" feedback.
 */
export function grownupPress(btn: HTMLButtonElement, run: () => void, holding?: (on: boolean) => void): void {
  buttons.add(btn);
  // A long press on a touchscreen would otherwise select the button's words (or open the
  // callout menu) and cancel the press.
  btn.classList.add("grownup-press");
  btn.addEventListener("touchstart", (e) => e.preventDefault(), { passive: false });
  btn.addEventListener("contextmenu", (e) => e.preventDefault());
  let timer = 0;
  let held = false;
  let shown = false;
  const stop = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = 0;
    if (shown) holding?.(false);
    shown = false;
  };
  const tap = async () => {
    if (Date.now() < unlockedUntil) return run();
    const state = await currentPin();
    if (!state.pin) return;
    tapped = state;
    run();
    tapped = null;
  };
  btn.addEventListener("pointerdown", () => {
    stop();
    held = false;
    // With a PIN set a tap is enough, so there is nothing to keep holding for.
    shown = !seen?.pin;
    if (shown) holding?.(true);
    timer = window.setTimeout(() => {
      stop();
      held = true;
      run();
    }, HOLD_MS);
  });
  btn.addEventListener("pointerup", (e) => {
    const pressing = timer !== 0;
    stop();
    const r = btn.getBoundingClientRect();
    const outside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    if (pressing && !held && !outside) void tap();
  });
  for (const ev of ["pointerleave", "pointercancel"]) btn.addEventListener(ev, stop);
  // Keyboard (Enter or Space) has no pointer: it counts as a tap.
  btn.addEventListener("click", (e) => {
    if (e.detail === 0) void tap();
  });
}

type Answer = { done: true } | { say: string };

interface Ask {
  title: string;
  message: string;
  /** Shown under "Forgot the PIN?". */
  forgot?: string;
  submit: (pin: string) => Answer | Promise<Answer>;
}

let dialog: HTMLDialogElement | null = null;

/** The PIN dialog. Resolves true once submit says done, false when it is closed or cancelled. */
function askPin(ask: Ask): Promise<boolean> {
  dialog?.remove();
  const d = (dialog = document.createElement("dialog"));
  d.className = "pin-dialog";
  d.innerHTML = `
    <form method="dialog" class="pin-form">
      <h2></h2>
      <p class="pin-msg" role="status"></p>
      <input class="pin-input" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="8" autocomplete="off" aria-label="PIN" />
      <div class="pin-buttons">
        <button type="button" class="btn pin-cancel">Cancel</button>
        <button type="submit" class="btn primary">OK</button>
      </div>
      <details class="pin-forgot" hidden><summary>Forgot the PIN?</summary><p class="help"></p></details>
    </form>`;
  const q = <T extends HTMLElement>(sel: string) => d.querySelector<T>(sel)!;
  const input = q<HTMLInputElement>(".pin-input");
  q("h2").textContent = ask.title;
  q(".pin-msg").textContent = ask.message;
  if (ask.forgot) {
    q(".pin-forgot").hidden = false;
    q(".pin-forgot p").textContent = ask.forgot;
  }
  document.body.append(d);
  return new Promise((resolve) => {
    let done = false;
    d.addEventListener("close", () => {
      d.remove();
      if (dialog === d) dialog = null;
      resolve(done);
    });
    q(".pin-cancel").addEventListener("click", () => d.close());
    q("form").addEventListener("submit", (e) => {
      e.preventDefault();
      const pin = input.value.trim();
      input.value = "";
      if (!pin) return;
      void Promise.resolve(ask.submit(pin)).then((answer) => {
        if ("done" in answer) {
          done = true;
          d.close();
        } else {
          q(".pin-msg").textContent = answer.say;
          input.focus();
        }
      });
    });
    d.showModal();
    input.focus();
  });
}

function waitText(ms: number): string {
  return `Too many wrong tries. Try again in ${Math.ceil(ms / 1000)} seconds.`;
}

function forgotText(where: PinState["where"]): string {
  return where === "server"
    ? `The PIN is kept on ${BOOK_SERVER}. Delete the file grownup-pin.json in its data folder, then set a new PIN under Grown-ups on My books.`
    : "The PIN is kept on this device only. Clearing this site's data in the browser's settings removes it, along with any books saved only on this device.";
}

/**
 * After a grown-up button is pressed: true to go ahead. With no PIN set that is at once
 * (press and hold is the whole lock, as before); with one, only after the right PIN, or
 * within a couple of minutes of the last time it was typed.
 */
export async function grownupGate(): Promise<boolean> {
  if (Date.now() < unlockedUntil) return true;
  const { pin, where } = tapped ?? (await currentPin());
  if (!pin) return true;
  const wait = tryWait();
  const ok = await askPin({
    title: "Grown-ups only",
    message: wait ? waitText(wait) : "Type the grown-up PIN.",
    forgot: forgotText(where),
    submit: (typed) => {
      const result = tryPin(pin, typed);
      if (result === "ok") return { done: true };
      return { say: result === "wait" ? waitText(tryWait()) : "That's not the PIN. Try again." };
    },
  });
  if (ok) unlockedUntil = Date.now() + UNLOCK_MS;
  return ok;
}

/** Lock again now (the next grown-up long press asks for the PIN). */
export function lockGrownups(): void {
  unlockedUntil = 0;
}

/** Ask for a new PIN twice and save it. */
async function chooseNewPin(where: PinState["where"]): Promise<boolean> {
  let first = "";
  return askPin({
    title: "New grown-up PIN",
    message: "Pick a PIN of 4 to 8 digits.",
    submit: async (typed) => {
      if (!first) {
        const problem = pinProblem(typed);
        if (problem) return { say: problem };
        first = typed;
        return { say: "Type it once more to be sure." };
      }
      if (typed !== first) {
        first = "";
        return { say: "Those two didn't match. Pick the PIN again." };
      }
      try {
        await savePin(makePin(typed), where);
      } catch (e) {
        first = "";
        return { say: `The PIN was not saved (${(e as Error).message}). Pick it again.` };
      }
      return { done: true };
    },
  });
}

/**
 * The PIN row in the Grown-ups panel. The panel itself opens only through grownupGate, so
 * changing or turning off the PIN here needs no second check.
 */
export function initGrownupPin(panel: HTMLElement): { refresh: () => void } {
  const row = document.createElement("div");
  row.className = "pin-row";
  row.innerHTML = `
    <span class="pin-state"></span>
    <button type="button" class="btn pin-set"></button>
    <button type="button" class="btn pin-off" hidden>Turn off</button>`;
  const help = document.createElement("p");
  help.className = "help";
  panel.append(row, help);
  const q = <T extends HTMLElement>(sel: string) => row.querySelector<T>(sel)!;
  let state: PinState = { pin: null, where: "device" };
  const refresh = async () => {
    state = await currentPin();
    const everywhere = state.where === "server" ? `kept on ${BOOK_SERVER}, so it is the same on every device` : "kept on this device only";
    q(".pin-state").textContent = state.pin ? "🔒 Grown-up PIN is on" : "🔓 No grown-up PIN";
    q(".pin-set").textContent = state.pin ? "Change PIN" : "Set a PIN";
    q(".pin-off").hidden = !state.pin;
    help.textContent = state.pin
      ? `A tap, then the PIN, opens the grown-up tools here and in a book's Aa menu. The PIN is ${everywhere}.`
      : `Press and hold is all that guards the grown-up tools. With a PIN, they ask for it too (${everywhere}).`;
  };
  q(".pin-set").addEventListener("click", async () => {
    await chooseNewPin(state.where);
    void refresh();
  });
  q(".pin-off").addEventListener("click", async () => {
    if (!confirm("Turn the grown-up PIN off? Press and hold alone will open the grown-up tools again.")) return;
    try {
      await savePin(null, state.where);
      lockGrownups();
    } catch (e) {
      alert(`The PIN is still on. ${(e as Error).message}`);
    }
    void refresh();
  });
  // Putting the device down locks it again.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") lockGrownups();
  });
  void refresh();
  return { refresh: () => void refresh() };
}
