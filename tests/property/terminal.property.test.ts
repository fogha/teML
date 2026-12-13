// Properties of the terminal edge: input decoding, ANSI styling, and
// damage-diffed painting.

import { describe, expect, test } from "vitest";
import { fc, caps, line, style } from "./arbitraries.js";
import { createInputDecoder, type TerminalInputEvent } from "../../src/terminal/client/input.js";
import { diffFrames, linesToScreen, type ScreenFrame } from "../../src/render/screen.js";
import type { Line } from "../../src/render/styledLine.js";
import { downgradeColor } from "../../src/render/ansi.js";
import type { Color } from "../../src/terminal/theme.js";
import { styleViolations } from "../helpers/terminal-oracles.js";

// ------------------------------------------------------------ input decoding

const ESC = "\x1b";
const INPUT_TOKENS = [
  "a",
  "Z",
  " ",
  "é",
  "漢",
  "🙂",
  "\r",
  "\n",
  "\t",
  "\x7f",
  "\x03",
  `${ESC}[A`,
  `${ESC}[1;5C`,
  `${ESC}OP`,
  `${ESC}[5~`,
  `${ESC}[15;2~`,
  `${ESC}[Z`,
  `${ESC}[13u`,
  `${ESC}[<0;10;5M`,
  `${ESC}[<64;3;3M`,
  `${ESC}[?1;2c`,
  `${ESC}[200~pasted ${ESC}[A text${ESC}[201~`,
  `${ESC}a`,
  `${ESC}${ESC}[B`,
];

const keystrokes = fc
  .array(fc.constantFrom(...INPUT_TOKENS), { minLength: 1, maxLength: 12 })
  .map((parts) => parts.join(""));

/** Split points, as sorted unique offsets into the string. */
const splits = (text: string) =>
  fc
    .uniqueArray(fc.integer({ min: 1, max: Math.max(1, text.length - 1) }), { maxLength: 6 })
    .map((cuts) => cuts.filter((c) => c < text.length).sort((a, b) => a - b));

function decode(chunks: (string | Buffer)[]): TerminalInputEvent[] {
  const decoder = createInputDecoder();
  const events = chunks.flatMap((chunk) => decoder.push(chunk));
  events.push(...decoder.flush());
  // A run of typed characters may arrive as one event or several; that is
  // transport framing, not meaning.
  const merged: TerminalInputEvent[] = [];
  for (const event of events) {
    const last = merged.at(-1);
    if (event.type === "char" && last?.type === "char") last.char += event.char;
    else merged.push(event.type === "char" ? { ...event } : event);
  }
  return merged;
}

function cut(text: string, at: number[]): string[] {
  const out: string[] = [];
  let from = 0;
  for (const c of at) {
    out.push(text.slice(from, c));
    from = c;
  }
  out.push(text.slice(from));
  return out;
}

describe("input decoder", () => {
  test("splitting the input into arbitrary string chunks never changes the events", () => {
    fc.assert(
      fc.property(
        keystrokes.chain((text) => fc.tuple(fc.constant(text), splits(text))),
        ([text, at]) => {
          expect(decode(cut(text, at))).toEqual(decode([text]));
        },
      ),
    );
  });

  test("splitting raw bytes, even inside a UTF-8 character, never changes the events", () => {
    fc.assert(
      fc.property(
        keystrokes.chain((text) => {
          const bytes = Buffer.from(text, "utf8");
          return fc.tuple(
            fc.constant(text),
            fc
              .uniqueArray(fc.integer({ min: 1, max: Math.max(1, bytes.length - 1) }), {
                maxLength: 6,
              })
              .map((c) => c.filter((x) => x < bytes.length).sort((a, b) => a - b)),
          );
        }),
        ([text, at]) => {
          const bytes = Buffer.from(text, "utf8");
          const chunks: Buffer[] = [];
          let from = 0;
          for (const c of at) {
            chunks.push(bytes.subarray(from, c));
            from = c;
          }
          chunks.push(bytes.subarray(from));
          expect(decode(chunks)).toEqual(decode([text]));
        },
      ),
    );
  });

  test("arbitrary bytes never throw and never leave input stuck", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (bytes) => {
        const decoder = createInputDecoder();
        decoder.push(Buffer.from(bytes));
        decoder.flush();
        // Whatever came before, a following plain key must get through, even
        // when a dangling UTF-8 lead byte is still waiting for continuation.
        const after = [...decoder.push(Buffer.from("q")), ...decoder.flush()];
        expect(after.some((e) => e.type === "char" && e.char.endsWith("q"))).toBe(true);
      }),
    );
  });
});

// ------------------------------------------------------------ ANSI styling

describe("renderAnsi", () => {
  test("every character carries exactly its span's style, and rows end reset", () => {
    fc.assert(
      fc.property(fc.array(line, { minLength: 1, maxLength: 4 }), caps, (lines, c) => {
        expect(styleViolations(lines, c)).toEqual([]);
      }),
    );
  });
});

// ------------------------------------------------------------ painting

/** A minimal terminal: a grid of rows that only `clear` and row writes
 * change. After a resize its contents are unknown (the emulator may reflow,
 * scroll, or blank them), so they start as garbage the diff must overwrite. */
function paint(
  before: ScreenFrame,
  after: ScreenFrame,
  ops: ReturnType<typeof diffFrames>,
): Line[] {
  const resized = before.cols !== after.cols || before.rows !== after.rows;
  let rows: Line[] = resized
    ? Array.from({ length: after.rows }, () => [
        { text: "?".repeat(after.cols), style: { bold: true } },
      ])
    : before.lines.slice();
  for (const op of ops) {
    if (op.type === "clear") rows = Array.from({ length: after.rows }, () => []);
    else rows[op.row] = op.line;
  }
  return rows;
}

/** What a viewer sees: characters with their visible style, per cell run. */
const visible = (l: Line) =>
  l
    .filter((s) => s.text !== "")
    .map((s) =>
      JSON.stringify([
        s.text,
        s.style.fg,
        s.style.bg,
        !!s.style.bold,
        !!s.style.italic,
        !!s.style.underline,
        !!s.style.strike,
        s.style.href,
      ]),
    )
    .join("");

/** The same text with fresh styles: a focus move or highlight change. */
const restyled = (lines: Line[]) =>
  fc
    .array(style, { minLength: lines.flat().length, maxLength: lines.flat().length })
    .map((styles) => {
      let i = 0;
      return lines.map((l) => l.map((s) => ({ text: s.text, style: styles[i++]! })));
    });

describe("diffFrames", () => {
  test("applying the diff to the previous screen shows exactly the next frame", () => {
    const size = fc.record({
      cols: fc.integer({ min: 1, max: 30 }),
      rows: fc.integer({ min: 1, max: 8 }),
    });
    const lines = fc.array(line, { maxLength: 8 });
    const pair = fc.record({ a: lines, sa: size, sb: size }).chain(({ a, sa, sb }) =>
      fc.record({
        a: fc.constant(a),
        b: fc.oneof(lines, restyled(a)),
        before: fc.constant(sa),
        // Same size, a height-only resize, or any resize.
        after: fc.oneof(
          fc.constant(sa),
          fc.constant({ cols: sa.cols, rows: sb.rows }),
          fc.constant(sb),
        ),
      }),
    );
    fc.assert(
      fc.property(pair, ({ a, b, before: sa, after: sb }) => {
        const before = linesToScreen(a, sa.cols, sa.rows);
        const after = linesToScreen(b, sb.cols, sb.rows);
        const shown = paint(before, after, diffFrames(before, after));
        expect(shown.map(visible)).toEqual(after.lines.map(visible));
      }),
    );
  });
});

// ------------------------------------------------------------ colour downgrade

/** The 16-colour palette ansi.ts documents, in SGR order 30–37 then 90–97. */
const PALETTE16: [number, number, number][] = [
  [0, 0, 0],
  [128, 0, 0],
  [0, 128, 0],
  [128, 128, 0],
  [0, 0, 128],
  [128, 0, 128],
  [0, 128, 128],
  [192, 192, 192],
  [128, 128, 128],
  [255, 0, 0],
  [0, 255, 0],
  [255, 255, 0],
  [0, 0, 255],
  [255, 0, 255],
  [0, 255, 255],
  [255, 255, 255],
];

describe("downgradeColor", () => {
  test("a 16-colour downgrade picks a nearest palette entry, in the right SGR slot", () => {
    const rgb = fc.tuple(fc.nat(255), fc.nat(255), fc.nat(255));
    fc.assert(
      fc.property(rgb, fc.boolean(), ([r, g, b], fg) => {
        const hex = `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
        const codes = downgradeColor(hex as Color, "ansi16", fg);
        expect(codes).toHaveLength(1);
        const code = codes[0]! - (fg ? 0 : 10);
        const index =
          code >= 30 && code <= 37 ? code - 30 : code >= 90 && code <= 97 ? code - 82 : -1;
        expect(index, `code ${codes[0]}`).toBeGreaterThanOrEqual(0);
        const dist = ([x, y, z]: [number, number, number]) =>
          (x - r) ** 2 + (y - g) ** 2 + (z - b) ** 2;
        expect(dist(PALETTE16[index]!)).toBe(Math.min(...PALETTE16.map(dist)));
      }),
    );
  });
});

/** What a 256-colour index displays, per the xterm palette layout: 16–231 is
 * a 6×6×6 cube (16 and 231 are its black and white corners), 232–255 a ramp
 * of grays 8 + 10k. */
function decode256(n: number): { gray: number } | { levels: [number, number, number] } {
  if (n >= 232 && n <= 255) return { gray: 8 + 10 * (n - 232) };
  const i = n - 16;
  return { levels: [Math.floor(i / 36), Math.floor(i / 6) % 6, i % 6] };
}

/** The gray a cube corner or ramp entry shows, or null for a colour. */
function grayOf(n: number): number | null {
  const shown = decode256(n);
  if ("gray" in shown) return shown.gray;
  const [r, g, b] = shown.levels;
  if (r === 0 && g === 0 && b === 0) return 0;
  if (r === 5 && g === 5 && b === 5) return 255;
  return null;
}

const hexOf = (r: number, g: number, b: number) =>
  `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}` as Color;

describe("downgradeColor to 256 colours", () => {
  test("a gray lands on the gray ramp within one step of its brightness", () => {
    fc.assert(
      fc.property(fc.nat(255), fc.boolean(), (v, fg) => {
        const [kind, five, n] = downgradeColor(hexOf(v, v, v), "ansi256", fg);
        expect([kind, five]).toEqual([fg ? 38 : 48, 5]);
        const gray = grayOf(n!);
        expect(gray, `index ${n}`).not.toBeNull();
        // Ramp steps are 10 apart; the black/white corners sit 8 and 17 away.
        const nearest = Math.min(
          ...[0, 255, ...Array.from({ length: 24 }, (_, k) => 8 + 10 * k)].map((x) =>
            Math.abs(x - v),
          ),
        );
        expect(Math.abs(gray! - v)).toBe(nearest);
      }),
    );
  });

  test("a colour lands in the cube, each channel brighter never mapping darker", () => {
    const rgb = fc
      .tuple(fc.nat(255), fc.nat(255), fc.nat(255))
      .filter(([r, g, b]) => !(r === g && g === b));
    fc.assert(
      fc.property(rgb, fc.nat(2), fc.nat(255), ([r, g, b], channel, raised) => {
        const levels = (c: [number, number, number]) => {
          const shown = decode256(downgradeColor(hexOf(...c), "ansi256", true)[2]!);
          return "levels" in shown ? shown.levels : null; // ramp grays are not cube entries
        };
        const before = levels([r, g, b]);
        expect(before, "non-gray colours use the 6x6x6 cube").not.toBeNull();
        const up: [number, number, number] = [r, g, b];
        up[channel] = Math.max(up[channel]!, raised);
        const after = levels(up);
        if (after) expect(after[channel]!).toBeGreaterThanOrEqual(before![channel]!);
        // The extremes of a channel are the extremes of the cube.
        for (const [value, level] of [
          [0, 0],
          [255, 5],
        ] as const) {
          const probe: [number, number, number] = [r, g, b];
          probe[channel] = value;
          const shown = levels(probe);
          if (shown) expect(shown[channel]).toBe(level);
        }
      }),
    );
  });
});
