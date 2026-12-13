// core/limits.ts — pre-parse guard against input shapes that make
// remark-parse/micromark's per-line container-continuation check cost
// superlinear time, applied by both teml/parse.ts and markdown/parse.ts
// before source ever reaches `unified().parse()`.
//
// Deeply chained blockquote (`>`) and/or indented-list nesting makes
// micromark re-validate the whole open-container stack for every line
// inside the nest, so cost grows with nesting depth per line. A single
// chain of ~800 one-item-per-level nested lists (~640KB, well within a
// plausible document size) measured several CPU-seconds to parse; mixing
// in blockquote prefixes reproduces the same cost. Neither containers nor
// list/blockquote nesting this deep occur in real documents, so we detect
// it cheaply (one O(n) scan, no parsing) and refuse the expensive path.
//
// The same reasoning covers the other micromark hot spots measured here:
// deeply nested link brackets, wide GFM table rows, and large total table
// content. `guardedParse` is the one entry sequence every remark-based
// frontend uses: normalize line endings, run every pre-scan, parse, and turn
// stack exhaustion into the literal fallback. The AST-size limits that apply
// to all frontends (table columns/cells, nesting depth) also live here.

import type { Diagnostics } from "./diagnostics.js";
import type { TDoc } from "./ast.js";
import { sanitizeText } from "./sanitize.js";

const LEADING_PREFIX = /^[ \t>]*/;

/**
 * Estimate how deeply a line's blockquote/indentation prefix nests, without
 * running the real (expensive) parser. Counts leading '>' characters as one
 * nesting level each and leading whitespace columns as one level per 2
 * columns (the minimum a nested list item can indent by). Overcounting is
 * safe — it only makes the guard more conservative.
 */
function linePrefixWeight(line: string): number {
  const prefix = LEADING_PREFIX.exec(line)![0];
  let quotes = 0;
  let spaces = 0;
  for (const ch of prefix) {
    if (ch === ">") quotes += 1;
    else spaces += 1;
  }
  return quotes + Math.floor(spaces / 2);
}

/** Generous ceiling: no legitimately authored document nests blockquotes
 * and/or lists anywhere near this deep. */
const MAX_PREFIX_WEIGHT = 60;

export function hasPathologicalNesting(source: string): boolean {
  for (const line of source.split("\n")) {
    if (linePrefixWeight(line) > MAX_PREFIX_WEIGHT) return true;
  }
  return false;
}

/**
 * A long unbroken run of the same emphasis delimiter nests one emphasis node
 * per pair, so `"**".repeat(5000)` builds a ~5000-deep tree and overflows the
 * stack *inside* micromark — before any of our own recursion runs. `***`
 * (bold italic), `___` (thematic break) and `~~~` (code fence) are the longest
 * runs with a legitimate reading, so a 64-char run is already far past
 * anything authored. Counting delimiters per paragraph instead would flag
 * legitimate delimiter-dense content such as a long table of bold cells.
 */
export function hasPathologicalDelimiterRun(source: string): boolean {
  let delimiter = "";
  let length = 0;
  for (const character of source) {
    if (character !== "*" && character !== "_" && character !== "~") {
      delimiter = "";
      length = 0;
      continue;
    }
    if (character === delimiter) length += 1;
    else {
      delimiter = character;
      length = 1;
    }
    if (length >= 64) return true;
  }
  return false;
}

/**
 * Render source as one literal code block instead of parsing it. Shared by
 * every guard that refuses an input shape, so degradation looks the same
 * however it was triggered.
 */
export function literalSourceFallback(
  source: string,
  diags: Diagnostics,
  code: string,
  message: string,
): TDoc {
  diags.warn(code, message);
  return { meta: {}, blocks: [{ type: "codeBlock", value: sanitizeText(source, "code") }] };
}

export function delimiterRunFallback(source: string, diags: Diagnostics): TDoc {
  return literalSourceFallback(
    source,
    diags,
    "pathological-delimiters-rejected",
    "document contains an implausibly long run of emphasis delimiters; rendered as plain text to avoid excessive parse cost",
  );
}

/** Last-resort degradation for an input that exhausted the stack inside the
 * parser despite the pre-scans above. */
export function parserOverflowFallback(source: string, diags: Diagnostics): TDoc {
  return literalSourceFallback(
    source,
    diags,
    "parse-overflow-rejected",
    "document nests inline markup too deeply for the parser; rendered as plain text",
  );
}

/** True for the stack exhaustion a pathologically nested document triggers
 * inside remark/micromark. Any other error is a real bug and must propagate. */
export function isStackOverflow(error: unknown): boolean {
  return error instanceof RangeError && /call stack/i.test(error.message);
}

/**
 * Safe fallback for documents that fail `hasPathologicalNesting`: render the
 * raw source as a single literal code block instead of handing it to
 * remark-parse. Structure is lost, but the alternative is tens of seconds
 * (or more) of blocked CPU for a hostile document.
 */
export function pathologicalNestingFallback(source: string, diags: Diagnostics): TDoc {
  return literalSourceFallback(source, diags, "pathological-nesting-rejected", NESTING_MESSAGE);
}

const NESTING_MESSAGE =
  "document contains implausibly deep blockquote/list nesting; rendered as plain text to avoid excessive parse cost";

/**
 * Deepest run of still-open `[` label starts allowed inside one paragraph.
 * micromark resolves every `]` against all open label starts before it, so
 * `[[[…x](u)](u)…` costs O(depth²): ~60 KB took 18 s. Real documents nest
 * labels at most a couple deep (`[![alt](img)](href)`).
 */
export const MAX_BRACKET_DEPTH = 64;

/**
 * Approximate label nesting with one O(n) scan. Escaped brackets are skipped;
 * a blank line ends the paragraph, so unrelated stray `[` cannot accumulate
 * across a long document. Overcounting (inside code) only makes the guard more
 * conservative.
 */
export function maxBracketDepth(source: string): number {
  let depth = 0;
  let max = 0;
  let lineHasContent = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    if (ch === 0x5c /* \ */ && source.charCodeAt(i + 1) !== 0x0a) {
      i++;
      lineHasContent = true;
      continue;
    }
    if (ch === 0x0a /* \n */) {
      if (!lineHasContent) depth = 0;
      lineHasContent = false;
      continue;
    }
    if (ch !== 0x20 && ch !== 0x09) lineHasContent = true;
    if (ch === 0x5b /* [ */) {
      depth++;
      if (depth > max) max = depth;
    } else if (ch === 0x5d /* ] */ && depth > 0) {
      depth--;
    }
  }
  return max;
}

/**
 * Widest table row allowed, in `|` characters. A GFM table row is tokenized
 * with per-cell work that grows with its width (8,000 columns took ~2 s; an
 * 800 KB row never finished), and no authored table approaches this width.
 */
export const MAX_PIPES_PER_LINE = 256;

/**
 * Most `|` characters allowed across all table-like blocks of one document.
 * micromark's GFM table support is superlinear in the *document's* total table
 * content, not per table: one 8-column table measured 0.9 s at 21 KB and 41 s
 * at 85 KB, and 64 separate 20-row tables (25 KB) still took 1.1 s. This
 * bounds the worst case to roughly a quarter second while leaving pipes in
 * prose and code (blocks without a delimiter row) uncounted.
 */
export const MAX_TABLE_PIPES = 5000;

/** A GFM delimiter row (`| --- | :-: |`), after any blockquote/indent prefix.
 * It must contain a pipe: a bare `---` is a thematic break, not a table. */
const DELIMITER_ROW = /^[ \t>]*\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/**
 * Pipe counts over blank-line-delimited blocks that contain a delimiter row —
 * an overcount of what micromark will treat as tables (a table ends at the
 * first blank line), computed in one O(n) pass.
 */
export function tablePipeCounts(source: string): { line: number; total: number } {
  let total = 0;
  let maxLine = 0;
  let blockPipes = 0;
  let blockLine = 0;
  let blockIsTable = false;
  const endBlock = () => {
    if (blockIsTable) {
      total += blockPipes;
      if (blockLine > maxLine) maxLine = blockLine;
    }
    blockPipes = 0;
    blockLine = 0;
    blockIsTable = false;
  };
  for (const line of source.split("\n")) {
    if (line.trim() === "") {
      endBlock();
      continue;
    }
    let pipes = 0;
    for (let i = 0; i < line.length; i++) if (line.charCodeAt(i) === 0x7c) pipes++;
    if (pipes === 0) continue;
    blockPipes += pipes;
    if (pipes > blockLine) blockLine = pipes;
    if (!blockIsTable && DELIMITER_ROW.test(line)) blockIsTable = true;
  }
  endBlock();
  return { line: maxLine, total };
}

/**
 * Columns one table may materialize in the AST, from any frontend. Matches the
 * HTML `colspan` ceiling; wider rows are truncated with `table-truncated`.
 */
export const MAX_TABLE_COLUMNS = 1000;
/** Total cells one table may materialize; further rows are dropped. */
export const MAX_TABLE_CELLS = 100_000;

/** Shared diagnostic for a table cut down to the limits above. */
export function tableTruncated(diags: Diagnostics, line?: number): void {
  diags.warn(
    "table-truncated",
    `table exceeds ${MAX_TABLE_COLUMNS} columns or ${MAX_TABLE_CELLS} cells; extra cells dropped`,
    line,
  );
}
/**
 * Deepest block or inline nesting the AST may carry into layout. Layout is
 * recursive, so an unbounded tree (1,200 nested `<blockquote>`) overflows the
 * stack after parsing has already succeeded. The TeML/Markdown pre-scans stop
 * at a prefix weight of 60, so this sits just above anything they let through.
 */
export const MAX_NESTING_DEPTH = 64;

type ShapeIssue = { code: string; message: string };

/** Run every cheap pre-scan; the first refused shape wins. */
export function pathologicalShape(source: string): ShapeIssue | null {
  if (hasPathologicalNesting(source)) {
    return { code: "pathological-nesting-rejected", message: NESTING_MESSAGE };
  }
  if (hasPathologicalDelimiterRun(source)) {
    return {
      code: "pathological-delimiters-rejected",
      message:
        "document contains an implausibly long run of emphasis delimiters; rendered as plain text to avoid excessive parse cost",
    };
  }
  if (maxBracketDepth(source) > MAX_BRACKET_DEPTH) {
    return {
      code: "pathological-brackets-rejected",
      message: `document nests link brackets more than ${MAX_BRACKET_DEPTH} deep; rendered as plain text to avoid excessive parse cost`,
    };
  }
  const pipes = tablePipeCounts(source);
  if (pipes.line > MAX_PIPES_PER_LINE || pipes.total > MAX_TABLE_PIPES) {
    return {
      code: "pathological-table-rejected",
      message: `document tables exceed ${MAX_PIPES_PER_LINE} columns per row or ${MAX_TABLE_PIPES} cells in total; rendered as plain text to avoid excessive parse cost`,
    };
  }
  return null;
}

/**
 * The one guard sequence every Markdown-family entry point runs: normalize
 * line endings, refuse pathological shapes with the O(n) pre-scans, and treat
 * stack exhaustion inside the parser as a last-resort refusal. `literal`
 * builds the degraded result (a code block) for whichever output type the
 * caller produces.
 */
export function guardedParse<T>(
  source: string,
  diags: Diagnostics | undefined,
  parse: (normalized: string) => T,
  literal: (normalized: string) => T,
): T {
  const normalized = source.replace(/\r\n?/g, "\n");
  const issue = pathologicalShape(normalized);
  if (issue) {
    diags?.warn(issue.code, issue.message);
    return literal(normalized);
  }
  try {
    return parse(normalized);
  } catch (error) {
    // The pre-scans cover the shapes that are cheap to trigger, but the
    // parser's own recursion is the backstop for anything they miss.
    if (!isStackOverflow(error)) throw error;
    diags?.warn(
      "parse-overflow-rejected",
      "document nests inline markup too deeply for the parser; rendered as plain text",
    );
    return literal(normalized);
  }
}

/** Literal TDoc used by `guardedParse` callers that produce a document. */
export function literalDoc(source: string): TDoc {
  return { meta: {}, blocks: [{ type: "codeBlock", value: sanitizeText(source, "code") }] };
}
