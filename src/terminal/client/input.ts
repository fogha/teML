import { StringDecoder } from "node:string_decoder";
import { TERMINAL_CONTROL } from "../../render/ansi.js";

export type TerminalKey =
  | "tab"
  | "shiftTab"
  | "enter"
  | "escape"
  | "backspace"
  | "up"
  | "down"
  | "left"
  | "right"
  | "pageUp"
  | "pageDown"
  | "home"
  | "end"
  | "delete"
  | "f1"
  | "f2"
  | "f3"
  | "f4"
  | "f5"
  | "f6"
  | "f7"
  | "f8"
  | "f9"
  | "f10"
  | "f11"
  | "f12";

export type TerminalKeyModifiers = {
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
};

export type TerminalInputEvent =
  | { type: "key"; key: TerminalKey; modifiers?: TerminalKeyModifiers }
  | { type: "char"; char: string }
  | { type: "pointer"; row: number; col: number; button: number }
  | { type: "wheel"; delta: -1 | 1 }
  | { type: "resize"; cols: number; rows: number }
  | { type: "interrupt" }
  | { type: "end" };

export type InputDecoder = {
  push(chunk: string | Buffer): TerminalInputEvent[];
  /** Resolve a pending standalone Escape key. */
  flush(): TerminalInputEvent[];
  reset(): void;
};

const ESC = TERMINAL_CONTROL.escByte;
const SGR_MOUSE_RE = new RegExp(`^${ESC}\\[<(\\d+);(\\d+);(\\d+)([Mm])`);
const SS3_KEYS: Record<string, TerminalKey> = {
  [`${ESC}OA`]: "up",
  [`${ESC}OB`]: "down",
  [`${ESC}OC`]: "right",
  [`${ESC}OD`]: "left",
  [`${ESC}OH`]: "home",
  [`${ESC}OF`]: "end",
  [`${ESC}OP`]: "f1",
  [`${ESC}OQ`]: "f2",
  [`${ESC}OR`]: "f3",
  [`${ESC}OS`]: "f4",
};
const CSI_FINAL_KEYS: Partial<Record<string, TerminalKey>> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  H: "home",
  F: "end",
  Z: "shiftTab",
};
const TILDE_KEYS: Partial<Record<number, TerminalKey>> = {
  1: "home",
  3: "delete",
  4: "end",
  5: "pageUp",
  6: "pageDown",
  11: "f1",
  12: "f2",
  13: "f3",
  14: "f4",
  15: "f5",
  17: "f6",
  18: "f7",
  19: "f8",
  20: "f9",
  21: "f10",
  23: "f11",
  24: "f12",
};
const CSI_U_KEYS: Partial<Record<number, TerminalKey>> = {
  8: "backspace",
  9: "tab",
  13: "enter",
  27: "escape",
  127: "backspace",
};
const CSI_RE = new RegExp(`^${ESC}\\[([0-9;]*)([A-Za-z~])`);
// ECMA-48 CSI grammar: parameter bytes 0x30–0x3F (digits, `;`, `:`, and the
// private markers `<=>?`), then intermediate bytes 0x20–0x2F, then one final
// byte 0x40–0x7E. Recognizing the whole grammar lets replies such as a DA
// report (`ESC[?1;2c`) be consumed instead of stalling the buffer.
const COMPLETE_CSI_RE = new RegExp(`^${ESC}\\[[\\x30-\\x3f]*[\\x20-\\x2f]*[\\x40-\\x7e]`);
const PARTIAL_CSI_RE = new RegExp(`^${ESC}\\[[\\x30-\\x3f]*[\\x20-\\x2f]*$`);
const CSI_PREFIX_RE = new RegExp(`^${ESC}\\[[\\x30-\\x3f]*[\\x20-\\x2f]*`);
const PASTE_START = `${ESC}[200~`;
const PASTE_END = `${ESC}[201~`;

/** Length of the longest suffix of `text` that could begin `marker`. */
function partialSuffix(text: string, marker: string): number {
  for (let length = Math.min(marker.length - 1, text.length); length > 0; length--) {
    if (marker.startsWith(text.slice(-length))) return length;
  }
  return 0;
}

function xtermModifiers(parameter: number | undefined): TerminalKeyModifiers | undefined {
  if (parameter == null || parameter < 2 || parameter > 8) return undefined;
  const mask = parameter - 1;
  const modifiers: TerminalKeyModifiers = {};
  if ((mask & 1) !== 0) modifiers.shift = true;
  if ((mask & 2) !== 0) modifiers.alt = true;
  if ((mask & 4) !== 0) modifiers.ctrl = true;
  return modifiers;
}

function csiKey(
  input: string,
): { length: number; event: Extract<TerminalInputEvent, { type: "key" }> } | undefined {
  const match = CSI_RE.exec(input);
  if (!match) return undefined;
  const [whole, parametersText, final] = match;
  const parameters =
    parametersText === ""
      ? []
      : parametersText.split(";").map((part) => Number.parseInt(part || "1", 10));
  const key =
    final === "~"
      ? TILDE_KEYS[parameters[0] ?? 0]
      : final === "u"
        ? CSI_U_KEYS[parameters[0] ?? 0]
        : final === "Z" && parameters.length === 0
          ? "shiftTab"
          : CSI_FINAL_KEYS[final];
  if (!key) return undefined;
  const modifierParameter =
    final === "~"
      ? parameters.length > 1
        ? parameters[parameters.length - 1]
        : undefined
      : parameters.length > 1
        ? parameters[parameters.length - 1]
        : undefined;
  const modifiers = xtermModifiers(modifierParameter);
  return {
    length: whole.length,
    event: { type: "key", key, ...(modifiers ? { modifiers } : {}) },
  };
}

/** First code point of `text` without materializing the whole string. */
function firstCodePoint(text: string): string {
  return String.fromCodePoint(text.codePointAt(0)!);
}

/** Alt+key arrives as ESC followed by the key's own byte. */
const ALT_CONTROL_KEYS: Partial<Record<string, TerminalKey>> = {
  "\r": "enter",
  "\n": "enter",
  "\u007f": "backspace",
  "\b": "backspace",
};

export function createInputDecoder(): InputDecoder {
  let pending = "";
  let inPaste = false;

  const decode = (final: boolean): TerminalInputEvent[] => {
    const events: TerminalInputEvent[] = [];
    while (pending.length > 0) {
      if (inPaste) {
        // Bracketed paste is literal text: newlines and escapes inside it are
        // content, never keys, so it is delivered as `char` insertions. Text is
        // streamed as it arrives (bounded memory); only a possible partial end
        // marker is held back, and a flush never ends the paste early.
        const end = pending.indexOf(PASTE_END);
        if (end >= 0) {
          if (end > 0) events.push({ type: "char", char: pending.slice(0, end) });
          pending = pending.slice(end + PASTE_END.length);
          inPaste = false;
          continue;
        }
        const keep = partialSuffix(pending, PASTE_END);
        if (pending.length > keep) {
          events.push({ type: "char", char: pending.slice(0, pending.length - keep) });
          pending = pending.slice(pending.length - keep);
        }
        break;
      }

      if (pending.startsWith(PASTE_START)) {
        pending = pending.slice(PASTE_START.length);
        inPaste = true;
        continue;
      }

      const mouse = SGR_MOUSE_RE.exec(pending);
      if (mouse) {
        const [whole, buttonText, colText, rowText, state] = mouse;
        const button = Number(buttonText);
        if (state === "M") {
          if (button === 64) events.push({ type: "wheel", delta: -1 });
          else if (button === 65) events.push({ type: "wheel", delta: 1 });
          else
            events.push({
              type: "pointer",
              row: Math.max(0, Number(rowText) - 1),
              col: Math.max(0, Number(colText) - 1),
              button,
            });
        }
        pending = pending.slice(whole.length);
        continue;
      }

      const ss3Sequence = Object.keys(SS3_KEYS).find((sequence) => pending.startsWith(sequence));
      if (ss3Sequence) {
        events.push({ type: "key", key: SS3_KEYS[ss3Sequence]! });
        pending = pending.slice(ss3Sequence.length);
        continue;
      }

      const parsedKey = csiKey(pending);
      if (parsedKey) {
        events.push(parsedKey.event);
        pending = pending.slice(parsedKey.length);
        continue;
      }

      if (!final && (pending === ESC || pending === `${ESC}O` || PARTIAL_CSI_RE.test(pending))) {
        break;
      }

      const first = firstCodePoint(pending);
      if (first === ESC) {
        if (pending.startsWith(`${ESC}[`)) {
          const unknown = COMPLETE_CSI_RE.exec(pending);
          if (unknown) {
            // A complete sequence without a key meaning (terminal replies,
            // focus reports, private modes) is dropped, never typed.
            pending = pending.slice(unknown[0].length);
            continue;
          }
          // Truncated or malformed: report the Escape, drop only the
          // sequence-shaped prefix, and keep decoding whatever follows it.
          events.push({ type: "key", key: "escape" });
          pending = pending.slice(CSI_PREFIX_RE.exec(pending)![0].length);
          continue;
        }
        if (pending.startsWith(`${ESC}O`) && pending.length >= 3) {
          pending = pending.slice(3);
          continue;
        }
        const next = pending.length > 1 ? firstCodePoint(pending.slice(1)) : undefined;
        const altKey = next === undefined ? undefined : ALT_CONTROL_KEYS[next];
        if (altKey) {
          events.push({ type: "key", key: altKey, modifiers: { alt: true } });
          pending = pending.slice(1 + next!.length);
          continue;
        }
        if (next !== undefined && next >= " " && next !== "\u007f") {
          // Alt+character (ESC prefix). The protocol's `alt` modifier only
          // applies to named keys, so the character is delivered on its own
          // rather than as a stray Escape (which clears focus) plus text.
          events.push({ type: "char", char: next });
          pending = pending.slice(1 + next.length);
          continue;
        }
        events.push({ type: "key", key: "escape" });
      } else if (first === "\u0003") events.push({ type: "interrupt" });
      else if (first === "\t") events.push({ type: "key", key: "tab" });
      else if (first === "\r" || first === "\n") events.push({ type: "key", key: "enter" });
      else if (first === "\u007f" || first === "\b") events.push({ type: "key", key: "backspace" });
      else events.push({ type: "char", char: first });
      pending = pending.slice(first.length);
    }
    return events;
  };

  // Raw stdin reads can end inside a multi-byte UTF-8 character (a large
  // paste spans many reads), so bytes are decoded as one stream: an
  // incomplete sequence waits for the next chunk instead of becoming U+FFFD,
  // however long the gap between reads.
  let utf8 = new StringDecoder("utf8");
  return {
    push(chunk) {
      pending += typeof chunk === "string" ? chunk : utf8.write(chunk);
      return decode(false);
    },
    // Called by the escape timer, so it only settles escape ambiguity. An
    // incomplete UTF-8 sequence can never be a key on its own and stays
    // buffered until the rest of the character arrives.
    flush() {
      return decode(true);
    },
    reset() {
      pending = "";
      inPaste = false;
      utf8 = new StringDecoder("utf8");
    },
  };
}
