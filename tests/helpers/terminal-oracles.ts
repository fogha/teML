// tests/helpers/terminal-oracles.ts — terminal-output checks that do not reuse
// the renderer's own logic, shared by the capability matrix and property tests.

import { cellWidth } from "../../src/layout/measure.js";
import { downgradeColor, renderAnsi } from "../../src/render/ansi.js";
import { renderPlain } from "../../src/render/plain.js";
import type { Line } from "../../src/render/styledLine.js";
import type { Capabilities, ColorMode } from "../../src/terminal/capabilities.js";
import type { Color, Style } from "../../src/terminal/theme.js";

// Width: no rendered row is wider than the terminal, measured the way the
// terminal measures it.

export function widthViolations(lines: Line[], caps: Capabilities): string[] {
  const rows = renderPlain(lines).replace(/\n$/, "").split("\n");
  const out: string[] = [];
  rows.forEach((row, index) => {
    const w = cellWidth(row, { ambiguousWide: caps.ambiguousWide });
    if (w > caps.width)
      out.push(`row ${index}: ${w} cells > ${caps.width}: ${JSON.stringify(row)}`);
  });
  return out;
}

// Styling: an independent SGR / OSC 8 interpreter.

type Cell = {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  fg: string;
  bg: string;
  link: string;
};

const PLAIN: Cell = {
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  fg: "",
  bg: "",
  link: "",
};

const key = (c: Cell) =>
  `${c.bold ? "B" : ""}${c.italic ? "I" : ""}${c.underline ? "U" : ""}${c.strike ? "S" : ""} fg=${c.fg} bg=${c.bg} link=${c.link}`;

/** What one span's characters should look like on a terminal with `caps`. */
function expectedCell(style: Style, caps: Capabilities): Cell {
  const mode: ColorMode = caps.colors;
  const color = (c: Color | undefined, fg: boolean) =>
    c === undefined || mode === "none" ? "" : downgradeColor(c, mode, fg).join(";");
  const on = mode !== "none";
  return {
    bold: on && Boolean(style.bold),
    italic: on && Boolean(style.italic),
    underline: on && Boolean(style.underline),
    strike: on && Boolean(style.strike),
    fg: color(style.fg, true),
    bg: color(style.bg, false),
    // OSC 8 is only safe for a target with no C0/C1 control characters.
    link:
      style.href && caps.hyperlinks && !caps.showUrls && !/[\x00-\x1f\x7f-\x9f]/.test(style.href)
        ? style.href
        : "",
  };
}

/** Apply one SGR parameter list to the running state. */
function applySgr(state: Cell, params: number[], where: string): Cell {
  const next = { ...state };
  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    if (p === 0) Object.assign(next, { ...PLAIN, link: next.link });
    else if (p === 1) next.bold = true;
    else if (p === 22) next.bold = false;
    else if (p === 3) next.italic = true;
    else if (p === 23) next.italic = false;
    else if (p === 4) next.underline = true;
    else if (p === 24) next.underline = false;
    else if (p === 9) next.strike = true;
    else if (p === 29) next.strike = false;
    else if (p === 39) next.fg = "";
    else if (p === 49) next.bg = "";
    else if ((p >= 30 && p <= 37) || (p >= 90 && p <= 97)) next.fg = String(p);
    else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) next.bg = String(p);
    else if (p === 38 || p === 48) {
      const len = params[i + 1] === 2 ? 5 : params[i + 1] === 5 ? 3 : 0;
      if (len === 0) throw new Error(`${where}: malformed extended colour ${params.join(";")}`);
      const value = params.slice(i, i + len).join(";");
      if (p === 38) next.fg = value;
      else next.bg = value;
      i += len - 1;
    } else {
      throw new Error(`${where}: unexpected SGR parameter ${p} in ${params.join(";")}`);
    }
  }
  return next;
}

/**
 * Decode ANSI output into one style per character and compare it with what
 * the layout spans asked for. Returns the first mismatches, if any.
 */
export function styleViolations(lines: Line[], caps: Capabilities): string[] {
  const out = renderAnsi(lines, caps);
  const expected: { ch: string; cell: Cell; rowEnd?: boolean }[] = [];
  // An empty document still renders as one empty row.
  for (const line of lines.length ? lines : [[]]) {
    for (const span of line) {
      const cell = expectedCell(span.style, caps);
      for (const ch of span.text) expected.push({ ch, cell });
    }
    expected.push({ ch: "\n", cell: PLAIN, rowEnd: true });
  }

  const problems: string[] = [];
  let state = { ...PLAIN };
  let row = 0;
  let k = 0;
  for (let i = 0; i < out.length && problems.length < 5;) {
    const where = `row ${row}`;
    if (out[i] === "\x1b") {
      const sgr = /^\x1b\[([0-9;]*)m/.exec(out.slice(i, i + 64));
      if (sgr) {
        const params = sgr[1] === "" ? [0] : sgr[1]!.split(";").map(Number);
        state = applySgr(state, params, where);
        i += sgr[0].length;
        continue;
      }
      const end = out.indexOf("\x1b\\", i);
      const osc = end === -1 ? null : /^\x1b\]8;;(.*)$/s.exec(out.slice(i, end));
      if (!osc) {
        problems.push(`${where}: unexpected escape ${JSON.stringify(out.slice(i, i + 12))}`);
        break;
      }
      state = { ...state, link: osc[1]! };
      i = end + 2;
      continue;
    }
    const ch = String.fromCodePoint(out.codePointAt(i)!);
    const code = ch.codePointAt(0)!;
    if (ch !== "\n" && (code < 0x20 || (code >= 0x7f && code <= 0x9f))) {
      problems.push(`${where}: raw control character U+${code.toString(16)}`);
    }
    const want = expected[k++];
    if (!want || want.ch !== ch) {
      problems.push(
        `${where}: text diverged at ${JSON.stringify(ch)} (expected ${JSON.stringify(want?.ch)})`,
      );
      break;
    }
    if (want.rowEnd) {
      if (key(state) !== key(PLAIN))
        problems.push(`${where}: row ends with ${key(state)} still on`);
      row++;
    } else if (ch === "\n") {
      // A newline inside a span: its own "style" is invisible.
    } else if (key(state) !== key(want.cell)) {
      problems.push(
        `${where}: ${JSON.stringify(ch)} shown as ${key(state)}, expected ${key(want.cell)}`,
      );
    }
    i += ch.length;
  }
  if (problems.length === 0 && k !== expected.length) {
    problems.push(`output ended after ${k} of ${expected.length} characters`);
  }
  return problems;
}
