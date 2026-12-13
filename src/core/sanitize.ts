// core/sanitize.ts — S-1/S-3. Every string entering the AST passes through here.
// This is the ingestion chokepoint: after this, the pipeline trusts its text.

// Invisible format characters a document could use to disguise text: C0/C1
// controls, ZWSP, LRM/RLM/ALM and the other bidi embeddings/isolates, the line
// and paragraph separators, BOM/ZWNBSP, word joiner and invisible math
// operators (U+2060–2064), and interlinear annotation controls (U+FFF9–FFFB).
// Tag characters (U+E0000–E007F) are astral and handled by stripTagChars so
// emoji tag sequences (subdivision flags) survive.
const STRIP =
  /[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u2028\u2029\ufeff\ufff9-\ufffb]/g;
const TAG_CHARS = /[\u{e0000}-\u{e007f}]/u;
const TAG_SEQUENCE_OR_TAG = /(\u{1f3f4}[\u{e0020}-\u{e007e}]+\u{e007f})|[\u{e0000}-\u{e007f}]/gu;
const PICTO = /\p{Extended_Pictographic}/u;
/** What may sit between an emoji and the ZWJ that joins it to the next one:
 * presentation selectors (🏳️‍🌈, ❤️‍🔥) and skin-tone modifiers (👩🏽‍💻). */
function isEmojiTrailer(c: string): boolean {
  const cp = c.codePointAt(0) ?? 0;
  return cp === 0xfe0e || cp === 0xfe0f || (cp >= 0x1f3fb && cp <= 0x1f3ff);
}
const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const ALLOWED = new Set(["http", "https", "mailto"]);

export type SanitizeOpts = {
  /** Allow file: scheme links (CLI --allow-file-links). */
  allowFile?: boolean;
  /** Document base for relative resolution (handled in href.ts). */
  base?: string;
  /**
   * Ignore a `base` declared by the document itself (frontmatter). The Reader
   * sets this: it confines navigation to its own fixed root, so a document
   * must not be able to re-point where its relative links resolve.
   */
  ignoreDocumentBase?: boolean;
};

function isControlCodePoint(cp: number): boolean {
  return (
    cp < 0x20 ||
    cp === 0x7f ||
    (cp >= 0x80 && cp <= 0x9f) ||
    cp === 0x200b ||
    cp === 0x200e ||
    cp === 0x200f ||
    (cp >= 0x202a && cp <= 0x202e) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    (cp >= 0x2066 && cp <= 0x2069) ||
    cp === 0x061c ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    cp === 0xfeff ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    (cp >= 0xe0000 && cp <= 0xe007f)
  );
}

/**
 * Remove Unicode tag characters (U+E0000–E007F) except inside an emoji tag
 * sequence: U+1F3F4 followed by tag specs (U+E0020–E007E) and terminated by
 * CANCEL TAG (U+E007F), as in the England/Scotland/Wales flags. Anywhere else
 * tags are invisible and can smuggle hidden text.
 */
function stripTagChars(s: string): string {
  if (!TAG_CHARS.test(s)) return s;
  return s.replace(TAG_SEQUENCE_OR_TAG, (_match, flag: string | undefined) => flag ?? "");
}

/**
 * Strip control characters, C1 controls, bidi controls and stray zero-width
 * characters. Keeps \n. In prose mode tabs collapse to a space; in code mode
 * tabs expand to 4 spaces. ZWJ survives only between pictographic neighbors
 * (emoji sequences), looking past a presentation selector or skin-tone
 * modifier on its left.
 */
export function sanitizeText(s: string, mode: "prose" | "code" = "prose"): string {
  const chars = Array.from(s);
  let joined = "";
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === "\u200d") {
      let p = i - 1;
      while (p >= 0 && isEmojiTrailer(chars[p]!)) p--;
      const prev = chars[p] ?? "";
      const next = chars[i + 1] ?? "";
      if (PICTO.test(prev) && PICTO.test(next)) joined += c;
      continue;
    }
    joined += c;
  }
  let out = stripTagChars(joined.replace(STRIP, ""));
  out = mode === "code" ? out.replace(/\t/g, "    ") : out.replace(/\t/g, " ");
  return out;
}

/**
 * Sanitize a single-line display label — a filename, a warning payload, a
 * status-bar fragment. Unlike `sanitizeText` this drops newlines and collapses
 * whitespace runs, because a label must not be able to forge an extra screen
 * row or a second stderr line. Navigation and link targets keep their raw
 * string; only labels pass through here.
 */
export function sanitizeLabel(s: string): string {
  return sanitizeText(s, "prose").replace(/\s+/g, " ").trim();
}

/**
 * Remove control characters from text composed outside the ingestion path.
 * This is a renderer's last-resort guard, not an ingress sanitizer: it changes
 * no whitespace, so already-laid-out text keeps its columns. `sanitizeText` and
 * `sanitizeLabel` remain the ingress chokepoints.
 */
export function stripControlChars(s: string): string {
  return stripTagChars(s.replace(STRIP, ""));
}

/**
 * Vet a link target. Returns a safe href or null (drop the link, keep its text).
 * Relative paths and #anchors are allowed; file: only behind the flag.
 */
export function sanitizeHref(href: string, opts: SanitizeOpts = {}): string | null {
  // Vet exactly the string we hand back. Consumers that act on a link (a
  // terminal's OSC 8 handler, an OS opener, a browser) strip surrounding
  // whitespace before reading the scheme, so vetting the untrimmed form would
  // let " javascript:alert(1)" through as a "relative" path.
  const target = href.trim();
  for (const ch of target) {
    const cp = ch.codePointAt(0)!;
    if (isControlCodePoint(cp)) return null;
  }
  const m = SCHEME.exec(target);
  if (!m) {
    // A backslash terminates the scheme match above, but consumers that
    // normalize separators still see a scheme. Anything with a backslash ahead
    // of its first colon is unvettable rather than relative.
    const colon = target.indexOf(":");
    if (colon !== -1 && target.slice(0, colon).includes("\\")) return null;
    return target; // relative or #anchor
  }
  const scheme = m[1].toLowerCase();
  if (ALLOWED.has(scheme)) return target;
  if (scheme === "file" && opts.allowFile) return target;
  return null;
}
