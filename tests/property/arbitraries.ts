// tests/property/arbitraries.ts — shared fast-check generators.
//
// Property tests run a fresh random seed each time; a failure prints the seed
// and the shrunk counterexample. Reproduce one with
//   TEML_FC_SEED=<seed> pnpm exec vitest run --config vitest.invariants.config.ts tests/property
// and raise the effort locally with TEML_FC_RUNS=<n>.

import fc from "fast-check";
import { vi } from "vitest";
import type { Line, Span } from "../../src/render/styledLine.js";
import type { Capabilities } from "../../src/terminal/capabilities.js";
import type { Style } from "../../src/terminal/theme.js";

const seed = Number(process.env.TEML_FC_SEED);
const runs = Number(process.env.TEML_FC_RUNS);
fc.configureGlobal({
  ...(Number.isFinite(seed) && process.env.TEML_FC_SEED ? { seed } : {}),
  ...(Number.isFinite(runs) && runs > 0 ? { numRuns: runs } : {}),
});

// Deep runs (TEML_FC_RUNS) outlast vitest's 5 s default.
vi.setConfig({ testTimeout: 120_000 });

export { fc };

/** Per-test run count for expensive properties; TEML_FC_RUNS overrides it. */
export const numRuns = (n: number) => ({ numRuns: Number.isFinite(runs) && runs > 0 ? runs : n });

/** Graphemes with every interesting terminal width: narrow, wide, zero-width
 * combining, ZWJ sequences, flags, and East-Asian "ambiguous" characters. */
export const GRAPHEMES = [
  "a",
  "Z",
  "7",
  "-",
  "/",
  ".",
  "漢",
  "字",
  "Ａ",
  "🙂",
  "👩\u200d💻",
  "🇫🇷",
  "e\u0301",
  "±",
  "→",
  "…",
  "°",
  "§",
  "─",
  "é",
  "ß",
] as const;

/** Display text as it looks after ingestion: no controls, no tabs. */
export const displayText = (maxGraphemes = 40) =>
  fc
    .array(fc.oneof({ weight: 6, arbitrary: fc.constantFrom(...GRAPHEMES) }, fc.constant(" ")), {
      maxLength: maxGraphemes,
    })
    .map((parts) => parts.join(""));

/** Words separated by single spaces; some words are much longer than a line. */
export const prose = fc
  .array(
    fc.oneof(
      {
        weight: 5,
        arbitrary: fc.array(fc.constantFrom(...GRAPHEMES), { minLength: 1, maxLength: 8 }),
      },
      {
        weight: 1,
        arbitrary: fc.array(fc.constantFrom(...GRAPHEMES), { minLength: 30, maxLength: 90 }),
      },
    ),
    { minLength: 1, maxLength: 12 },
  )
  .map((words) => words.map((w) => w.join("")).join(" "));

const NAMED = [
  "red",
  "green",
  "blue",
  "cyan",
  "magenta",
  "yellow",
  "black",
  "white",
  "brightRed",
  "brightCyan",
  "brightBlack",
  "brightWhite",
] as const;

export const color = fc.oneof(
  fc.constantFrom(...NAMED),
  fc
    .tuple(
      fc.integer({ min: 0, max: 255 }),
      fc.integer({ min: 0, max: 255 }),
      fc.integer({ min: 0, max: 255 }),
    )
    .map(([r, g, b]) => `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`),
);

export const style: fc.Arbitrary<Style> = fc.record(
  {
    bold: fc.boolean(),
    italic: fc.boolean(),
    underline: fc.boolean(),
    strike: fc.boolean(),
    fg: color,
    bg: color,
    href: fc.constantFrom(
      "https://example.test/a",
      "mailto:a@example.test",
      "https://e.test/\u009b31m",
    ),
  },
  { requiredKeys: [] },
) as fc.Arbitrary<Style>;

export const span: fc.Arbitrary<Span> = fc.record({ text: displayText(12), style });
export const line: fc.Arbitrary<Line> = fc.array(span, { maxLength: 6 });

export const caps: fc.Arbitrary<Capabilities> = fc.record({
  colors: fc.constantFrom("none", "ansi16", "ansi256", "truecolor"),
  unicode: fc.boolean(),
  hyperlinks: fc.boolean(),
  showUrls: fc.boolean(),
  width: fc.integer({ min: 10, max: 120 }),
  ambiguousWide: fc.boolean(),
}) as fc.Arbitrary<Capabilities>;
