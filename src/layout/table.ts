// layout/table.ts — table column sizing and layout (M6).

import { inlineText, type Align, type Block, type Inline } from "../core/index.js";
import type { Span, Line } from "../render/styledLine.js";
import { lineWidth } from "../render/styledLine.js";
import { resolveRole } from "../terminal/theme.js";
import { inlineToSpans } from "./inline.js";
import type { LayoutOpts } from "./opts.js";
import { cellWidth, truncateToWidth, type MeasureOpts } from "./measure.js";
import { wrapSpans } from "./wrap.js";

export const COLUMN_FLOOR = 5;

const B = {
  u: {
    tl: "┌",
    tr: "┐",
    bl: "└",
    br: "┘",
    h: "─",
    v: "│",
    t: "┬",
    m: "┼",
    b: "┴",
    ml: "├",
    mr: "┤",
  },
  a: {
    tl: "+",
    tr: "+",
    bl: "+",
    br: "+",
    h: "-",
    v: "|",
    t: "+",
    m: "+",
    b: "+",
    ml: "+",
    mr: "+",
  },
};

/**
 * Deterministic column width distribution (design doc §9.1 / M6).
 * `available` is the total cell-content width budget (excluding border chrome).
 */
export function columnWidths(
  minW: number[],
  maxW: number[],
  available: number,
  floor = COLUMN_FLOOR,
): number[] {
  const n = minW.length;
  if (n === 0) return [];
  if (available <= 0) return minW.map(() => Math.max(1, floor));

  const sumMax = maxW.reduce((a, x) => a + x, 0);
  if (sumMax <= available) return maxW.map((w, i) => Math.max(1, w, minW[i]!));

  const sumMin = minW.reduce((a, x) => a + x, 0);
  if (sumMin <= available) {
    const remainder = available - sumMin;
    const flex = maxW.map((mx, i) => Math.max(0, mx - minW[i]!));
    const totalFlex = flex.reduce((a, x) => a + x, 0);
    if (totalFlex <= 0) return minW.map((w) => Math.max(1, w));

    const widths = minW.map((w) => Math.max(1, w));
    const fractions: number[] = [];
    let assigned = 0;
    for (let i = 0; i < n; i++) {
      const share = (flex[i]! / totalFlex) * remainder;
      const add = Math.floor(share);
      fractions[i] = share - add;
      widths[i]! += add;
      assigned += add;
    }
    const left = remainder - assigned;
    const order = Array.from({ length: n }, (_, i) => i).sort(
      (a, b) => fractions[b]! - fractions[a]! || a - b,
    );
    for (let k = 0; k < left; k++) widths[order[k % n]!]!++;
    return widths;
  }

  return shrinkWidest(
    minW.map((w) => Math.max(1, w)),
    available,
    floor,
  ).map((w) => Math.max(1, w));
}

/**
 * Repeatedly take one cell from the widest column (lowest index on ties) until
 * the total fits `target` or every column is at `floor` — computed directly as
 * a water level instead of one decrement per step, which was O(excess × n) and
 * quadratic for wide tables. Mutates and returns `widths`.
 */
function shrinkWidest(widths: number[], target: number, floor: number): number[] {
  let total = 0;
  let peak = 0;
  for (const w of widths) {
    total += w;
    if (w > peak) peak = w;
  }
  const need = total - target;
  if (need <= 0 || peak <= floor) return widths;
  const cut = (level: number): number => {
    let removed = 0;
    for (const w of widths) if (w > level) removed += w - level;
    return removed;
  };
  if (cut(floor) <= need) {
    for (let i = 0; i < widths.length; i++) widths[i] = Math.min(widths[i]!, floor);
    return widths;
  }
  // Smallest level L > floor with cut(L) <= need (cut is non-increasing in L).
  let lo = floor + 1;
  let hi = peak;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (cut(mid) <= need) hi = mid;
    else lo = mid + 1;
  }
  const level = lo;
  let remaining = need - cut(level);
  for (let i = 0; i < widths.length; i++) widths[i] = Math.min(widths[i]!, level);
  // The leftover steps each take the first column still at the water level.
  for (let i = 0; i < widths.length && remaining > 0; i++) {
    if (widths[i] === level) {
      widths[i] = level - 1;
      remaining--;
    }
  }
  return widths;
}

function measureOpts(opts: LayoutOpts): MeasureOpts {
  return { ambiguousWide: opts.caps.ambiguousWide };
}

function borders(caps: LayoutOpts["caps"]) {
  return caps.unicode ? B.u : B.a;
}

function alignPad(line: Line, colW: number, align: Align, m: MeasureOpts): Line {
  const w = lineWidth(line, m);
  if (w > colW) return truncateLine(line, colW, m);
  if (w === colW) return line;
  const pad = colW - w;
  if (align === "right") return [{ text: " ".repeat(pad), style: {} }, ...line];
  if (align === "center") {
    const left = Math.floor(pad / 2);
    return [
      { text: " ".repeat(left), style: {} },
      ...line,
      { text: " ".repeat(pad - left), style: {} },
    ];
  }
  return [...line, { text: " ".repeat(pad), style: {} }];
}

function truncateLine(line: Line, colW: number, m: MeasureOpts): Line {
  const plain = line.map((s) => s.text).join("");
  const style = line.find((s) => s.text.trim())?.style ?? {};
  return [{ text: truncateToWidth(plain, colW, "…", m), style }];
}

function cellLines(
  inlines: Inline[],
  colW: number,
  opts: LayoutOpts,
  header: boolean,
  m: MeasureOpts,
): Line[] {
  const spans = inlineToSpans(inlines, opts, header ? { bold: true } : {});
  if (colW < COLUMN_FLOOR) {
    const plain = inlineText(inlines);
    const style = header ? { bold: true } : {};
    return [[{ text: truncateToWidth(plain, colW, "…", m), style }]];
  }
  const wrapped = wrapSpans(spans, colW, m);
  return wrapped.length ? wrapped : [[]];
}

function tableRule(
  l: string,
  mid: string,
  r: string,
  widths: number[],
  indent: number,
  H: string,
  borderStyle: Span["style"],
  outerW?: number,
  m?: MeasureOpts,
): Line {
  let text = l + widths.map((w) => H.repeat(w + 2)).join(mid) + r;
  if (outerW != null && m) {
    const max = Math.max(1, outerW - indent);
    if (cellWidth(text, m) > max) text = truncateToWidth(text, max, "…", m);
  }
  return [
    { text: " ".repeat(indent), style: {} },
    { text, style: borderStyle },
  ];
}

/** Shrink column content widths until border chrome fits outerW. */
function enforceViewport(widths: number[], outerW: number, cols: number): number[] {
  const chrome = cols * 3 + 1;
  return shrinkWidest(
    widths.map((x) => Math.max(1, x)),
    outerW - chrome,
    1,
  );
}

function clampRow(line: Line, outerW: number, indent: number, m: MeasureOpts): Line {
  const w = lineWidth(line, m);
  const max = Math.max(1, outerW);
  if (w <= max) return line;
  const plain = line.map((s) => s.text).join("");
  const style = line.find((s) => s.text.trim())?.style ?? {};
  return [
    { text: " ".repeat(indent), style: {} },
    { text: truncateToWidth(plain, max, "…", m), style },
  ];
}

export function layoutTable(
  b: Extract<Block, { type: "table" }>,
  opts: LayoutOpts,
  indent: number,
): Line[] {
  const { width, theme, caps, diags } = opts;
  const m = measureOpts(opts);
  const borderStyle = resolveRole(theme, "border", diags);
  const bd = borders(caps);
  const outerW = Math.max(1, width - indent);
  // Loops rather than Math.max(...spread): a spread of a very large array
  // overflows the call stack.
  let cols = 0;
  for (const r of b.rows) if (r.cells.length > cols) cols = r.cells.length;
  if (cols === 0) return [];

  const minW = new Array<number>(cols).fill(Number.POSITIVE_INFINITY);
  const maxW = new Array<number>(cols).fill(1);
  for (const r of b.rows) {
    for (let c = 0; c < cols; c++) {
      const w = cellWidth(inlineText(r.cells[c] ?? []), m);
      minW[c] = Math.min(minW[c]!, w || 1);
      if (w > maxW[c]!) maxW[c] = w;
    }
  }
  for (let c = 0; c < cols; c++) minW[c] = Math.max(1, minW[c]!);
  const chrome = cols * 3 + 1;
  const avail = Math.max(cols, outerW - chrome);
  const widths = enforceViewport(columnWidths(minW, maxW, avail), outerW, cols);

  const H = bd.h;
  const V = bd.v;
  const lines: Line[] = [tableRule(bd.tl, bd.t, bd.tr, widths, indent, H, borderStyle, outerW, m)];

  b.rows.forEach((row, ri) => {
    const perCell = row.cells.map((cell, c) => cellLines(cell, widths[c]!, opts, row.header, m));
    let rowH = 1;
    for (const cl of perCell) if (cl.length > rowH) rowH = cl.length;
    const alignAt = (c: number): Align => b.align[c] ?? null;

    for (let li = 0; li < rowH; li++) {
      const spans: Span[] = [{ text: V + " ", style: borderStyle }];
      for (let c = 0; c < cols; c++) {
        // Ragged rows are legal input: a row may have fewer cells than the
        // widest row, so its missing columns render as empty cells.
        const cellLine = perCell[c]?.[li] ?? [];
        spans.push(...alignPad(cellLine, widths[c]!, alignAt(c), m));
        spans.push({ text: c < cols - 1 ? ` ${V} ` : " " + V, style: borderStyle });
      }
      lines.push(clampRow([{ text: " ".repeat(indent), style: {} }, ...spans], outerW, indent, m));
    }

    if (row.header && ri === 0) {
      lines.push(tableRule(bd.ml, bd.m, bd.mr, widths, indent, H, borderStyle, outerW, m));
    }
  });

  lines.push(tableRule(bd.bl, bd.b, bd.br, widths, indent, H, borderStyle, outerW, m));
  return lines;
}
