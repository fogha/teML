// teml/escape.ts — context-aware TeML text escaping (inverse of parse).
// The Markdown serializer shares the line-start, code-span and destination
// rules; both formats are CommonMark underneath.

export type EscapeContext = "prose" | "link" | "attr" | "codeInline" | "codeFence" | "tableCell";

/**
 * Characters that open or close an inline construct wherever they appear:
 * emphasis/strike (`* _ ~`), code (`` ` ``), links/footnotes (`[ ]`), directive
 * attributes (`{ }`), table cells (`|`), raw HTML/autolinks (`<`), character
 * references (`&`), and `#`. Every one is ASCII punctuation, so a backslash
 * escape is always valid CommonMark.
 */
const INLINE_SPECIAL = /[\\*`[\]{}_#|<&~]/g;

/** Escape the inline-special characters of a text run. A `:` that could start
 * an inline directive (`:name[…]`) is escaped too. */
function escapeInline(s: string): string {
  return s.replace(INLINE_SPECIAL, "\\$&").replace(/:(?=[a-zA-Z0-9])/g, "\\:");
}

/**
 * Directive attribute values are decoded as HTML character references by
 * remark-directive (`parse-entities`, attribute mode) and do not understand
 * backslash escapes, so the quote, the ampersand and line breaks are written as
 * references. Backslashes need no escaping.
 */
export function escapeAttrValue(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/\r\n?|\n/g, "&#10;");
}

/** Escape text so re-parsing yields the same literal / structure. */
export function escapeTemlText(s: string, ctx: EscapeContext = "prose"): string {
  switch (ctx) {
    case "prose":
    case "link":
      return escapeInline(s);
    case "tableCell":
      // A row is one physical line; a break inside a cell cannot survive.
      return escapeInline(s.replace(/\n/g, " "));
    case "attr":
      return escapeAttrValue(s);
    case "codeInline": {
      const out = s.replace(/\\/g, "\\\\").replace(/`/g, "\\`");
      return out;
    }
    case "codeFence":
      return s;
  }
}

/**
 * Escape markers that only mean something at the start of a line: list
 * bullets (`-`, `+`), ordered-list numbers (`1.`, `1)`), blockquotes (`>`),
 * setext underlines (`=`, `-`) and leaf/container fences (`::`, not a lone
 * `:` that opens a serialized inline span). Applied to every
 * line of an already serialized paragraph, because text after a hard break
 * starts a line too. Lines whose first character is already escaped (or is
 * inline markup such as `**`) are left alone.
 */
export function escapeLineStarts(serialized: string): string {
  return serialized
    .split("\n")
    .map((line) =>
      line.replace(/^( *)([-+>=]|:(?=:))/, "$1\\$2").replace(/^( *)(\d{1,9})([.)])/, "$1$2\\$3"),
    )
    .join("\n");
}

/** CommonMark ordered-list numbers are 0–999,999,999; anything else would
 * serialize as a different construct (`-1.` is a bullet). */
export function clampListStart(start: number, items: number): number {
  const max = 999_999_999 - Math.max(0, items - 1);
  return Math.min(Math.max(0, Math.trunc(start) || 0), max);
}

function longestBacktickRun(value: string): number {
  let max = 0;
  const re = /`+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(value))) max = Math.max(max, match[0].length);
  return max;
}

export function serializeCodeSpan(raw: string): string {
  // CommonMark turns line endings inside a code span into spaces, so emitting
  // one raw would only risk starting a new block.
  const value = raw.replace(/\n/g, " ");
  const delimiter = "`".repeat(longestBacktickRun(value) + 1);
  const padded =
    value.startsWith("`") ||
    value.endsWith("`") ||
    (value.startsWith(" ") && value.endsWith(" ") && value.trim().length > 0);
  const padding = padded ? " " : "";
  return `${delimiter}${padding}${value}${padding}${delimiter}`;
}

export function serializeLinkDestination(href: string): string {
  // Destinations decode backslash escapes and character references, so both
  // `\` and `&` are escaped to keep the target byte-for-byte.
  const escaped = href.replace(/[\\&]/g, "\\$&");
  if (!/[\s()<>]/.test(href)) return escaped;
  return `<${escaped.replace(/</g, "\\<").replace(/>/g, "\\>")}>`;
}

/** Minimum fence length for a code block (>=3, longer if content contains backticks). */
export function codeFenceLength(value: string): number {
  return Math.max(3, longestBacktickRun(value) + 1);
}
