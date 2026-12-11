// Every fixture under every terminal capability combination.
//
// The snapshot suites render the corpus under four fixed variants, so bugs
// that live in the other combinations (16/256-colour downgrade, ambiguous-width
// terminals, ASCII-only terminals, inline URLs) went unnoticed. This suite
// checks two properties instead of exact bytes, so it covers every
// combination without a snapshot per combination:
//
//   1. Width: no rendered row is wider than the requested width, measured the
//      way the target terminal measures it.
//   2. Styling: decoding the ANSI output with a small SGR/OSC 8 interpreter
//      gives every character exactly the style its layout span asked for, and
//      every row ends with all attributes off. That catches attributes leaking
//      into later spans, colours landing in the wrong slot, and unclosed links.

import { describe, expect, test } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Diagnostics, normalize, type TDoc } from "../../src/core/index.js";
import { parseTeml } from "../../src/teml/parse.js";
import { parseMarkdown } from "../../src/markdown/parse.js";
import { htmlToDoc } from "../../src/html/index.js";
import { layoutDocument } from "../../src/layout/layout.js";
import type { Line } from "../../src/render/styledLine.js";
import type { Capabilities } from "../../src/terminal/capabilities.js";
import { loadTheme, type Color, type Style, type Theme } from "../../src/terminal/theme.js";
import { styleViolations, widthViolations } from "../helpers/terminal-oracles.js";

const ROOT = join(process.cwd(), "fixtures");
const SOURCES: { dir: string; ext: string; parse: (source: string, d: Diagnostics) => TDoc }[] = [
  { dir: "teml", ext: ".teml", parse: (s, d) => normalize(parseTeml(s, d)) },
  { dir: "adversarial", ext: ".teml", parse: (s, d) => normalize(parseTeml(s, d)) },
  { dir: "markdown", ext: ".md", parse: (s, d) => normalize(parseMarkdown(s, d)) },
  { dir: "html", ext: ".html", parse: (s, d) => normalize(htmlToDoc(s, d)) },
];

const FIXTURES = SOURCES.flatMap(({ dir, ext, parse }) =>
  readdirSync(join(ROOT, dir))
    .filter((file) => file.endsWith(ext))
    .sort()
    .map((file) => ({
      name: `${dir}/${file}`,
      doc: () => parse(readFileSync(join(ROOT, dir, file), "utf8"), new Diagnostics()),
    })),
);

// The built-in themes only use named colours, so the hex → 256/16 downgrade
// paths never ran against real documents. This variant swaps every named
// colour for a hex value, including bright ones and backgrounds.
const HEX: Record<string, string> = {
  black: "#000000",
  red: "#b00000",
  green: "#00a000",
  yellow: "#c0c000",
  blue: "#0000b0",
  magenta: "#a000a0",
  cyan: "#00a0a0",
  white: "#c0c0c0",
  brightBlack: "#808080",
  brightRed: "#ff3030",
  brightGreen: "#30ff30",
  brightYellow: "#ffff30",
  brightBlue: "#3030ff",
  brightMagenta: "#ff30ff",
  brightCyan: "#30ffff",
  brightWhite: "#ffffff",
};

function hexTheme(): Theme {
  const theme = loadTheme("dark");
  const toHex = (color: Color | undefined): Color | undefined =>
    color === undefined ? undefined : ((HEX[color] ?? color) as Color);
  const roles: Record<string, Style> = {};
  for (const [role, style] of Object.entries(theme.roles)) {
    roles[role] = { ...style, fg: toHex(style.fg), bg: toHex(style.bg) };
  }
  return { ...theme, name: "dark-hex", roles };
}

const THEMES: Record<string, () => Theme> = { dark: () => loadTheme("dark"), hex: hexTheme };

function capsOf(over: Partial<Capabilities>): Capabilities {
  return {
    colors: "truecolor",
    unicode: true,
    hyperlinks: true,
    width: 80,
    ambiguousWide: false,
    ...over,
  };
}

function layout(doc: TDoc, caps: Capabilities, theme: Theme): Line[] {
  return layoutDocument(doc, { width: caps.width, theme, caps, diags: new Diagnostics() });
}

// ---------------------------------------------------------------- the matrix

const WIDTH_MATRIX: Partial<Capabilities>[] = [];
for (const width of [20, 33, 80])
  for (const unicode of [true, false])
    for (const ambiguousWide of [false, true])
      WIDTH_MATRIX.push({ width, unicode, ambiguousWide, colors: "none" });

const STYLE_MATRIX: { theme: string; caps: Partial<Capabilities> }[] = [];
for (const theme of Object.keys(THEMES))
  for (const colors of ["truecolor", "ansi256", "ansi16", "none"] as const)
    for (const link of [
      { hyperlinks: true },
      { hyperlinks: true, showUrls: true },
      { hyperlinks: false },
    ])
      STYLE_MATRIX.push({ theme, caps: { colors, ...link } });

const label = (caps: Partial<Capabilities>) =>
  Object.entries(caps)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(" ");

describe("capability matrix", () => {
  test.each(FIXTURES)("$name stays within the width in every terminal", ({ doc }) => {
    const parsed = doc();
    const failures: string[] = [];
    for (const over of WIDTH_MATRIX) {
      const caps = capsOf(over);
      const bad = widthViolations(layout(parsed, caps, THEMES.dark!()), caps);
      if (bad.length) failures.push(`[${label(over)}] ${bad.slice(0, 3).join("; ")}`);
    }
    expect(failures).toEqual([]);
  });

  test.each(FIXTURES)("$name renders every span with exactly its style", ({ doc }) => {
    const parsed = doc();
    const failures: string[] = [];
    for (const { theme, caps: over } of STYLE_MATRIX) {
      const caps = capsOf(over);
      const bad = styleViolations(layout(parsed, caps, THEMES[theme]!()), caps);
      if (bad.length) failures.push(`[theme=${theme} ${label(over)}] ${bad.join("; ")}`);
    }
    expect(failures).toEqual([]);
  });
});
