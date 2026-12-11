// Properties of the text primitives every renderer path relies on: wrapping,
// truncation, clipping, sanitizing, and link vetting. Each property is checked
// against an oracle that does not reuse the code under test.

import { describe, expect, test } from "vitest";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { fc, displayText, prose, line, GRAPHEMES } from "./arbitraries.js";
import { wrapSpans } from "../../src/layout/wrap.js";
import { cellWidth, graphemes, truncateToWidth } from "../../src/layout/measure.js";
import { clipLine } from "../../src/render/screen.js";
import { lineWidth } from "../../src/render/styledLine.js";
import { sanitizeHref, sanitizeText } from "../../src/core/sanitize.js";
import { processHref } from "../../src/core/href.js";

const nonSpace = (s: string) => graphemes(s).filter((g) => g !== " ");

describe("wrapSpans", () => {
  test("every wrapped line fits the width", () => {
    fc.assert(
      fc.property(
        prose,
        fc.integer({ min: 1, max: 60 }),
        fc.boolean(),
        (text, width, ambiguousWide) => {
          const m = { ambiguousWide };
          for (const l of wrapSpans([{ text, style: {} }], width, m)) {
            expect(lineWidth(l, m)).toBeLessThanOrEqual(width);
          }
        },
      ),
    );
  });

  test("wrapping keeps every visible grapheme, in order, when each one fits", () => {
    fc.assert(
      fc.property(
        prose,
        fc.integer({ min: 2, max: 60 }),
        fc.boolean(),
        (text, width, ambiguousWide) => {
          const m = { ambiguousWide };
          fc.pre(graphemes(text).every((g) => cellWidth(g, m) <= width));
          const out = wrapSpans([{ text, style: {} }], width, m)
            .map((l) => l.map((s) => s.text).join(""))
            .join("");
          expect(nonSpace(out)).toEqual(nonSpace(text));
        },
      ),
    );
  });
});

describe("truncateToWidth and clipLine", () => {
  test("truncation never exceeds the budget and keeps a prefix", () => {
    fc.assert(
      fc.property(
        displayText(40),
        fc.integer({ min: 0, max: 50 }),
        fc.boolean(),
        (text, max, ambiguousWide) => {
          const m = { ambiguousWide };
          const out = truncateToWidth(text, max, "…", m);
          if (cellWidth(text, m) <= max) {
            expect(out).toBe(text);
            return;
          }
          expect(out.endsWith("…")).toBe(true);
          expect(text.startsWith(out.slice(0, -1))).toBe(true);
          // The ellipsis alone may not fit a 0- or 1-cell budget; anything wider must.
          if (max >= cellWidth("…", m)) expect(cellWidth(out, m)).toBeLessThanOrEqual(max);
        },
      ),
    );
  });

  test("a clipped screen row is exactly the terminal width", () => {
    fc.assert(
      fc.property(line, fc.integer({ min: 1, max: 80 }), fc.boolean(), (l, cols, ambiguousWide) => {
        const m = { ambiguousWide };
        expect(lineWidth(clipLine(l, cols, m), m)).toBe(cols);
      }),
    );
  });
});

// Independent of sanitize.ts's own tables: everything a terminal or a bidi
// renderer could act on invisibly.
const FORBIDDEN =
  /[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u202a-\u202e\u2028\u2029\u2060-\u2064\u2066-\u2069\ufeff\ufff9-\ufffb]/u;
const DANGEROUS = [
  "\x1b",
  "\x1b[31m",
  "\x07",
  "\t",
  "\r",
  "\n",
  "\u009b",
  "\u200b",
  "\u200d",
  "\u202e",
  "\u2066",
  "\u2028",
  "\ufeff",
  "\u{e0041}",
  "🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}",
  "👩",
  "x",
];
const hostile = fc
  .array(fc.oneof(fc.constantFrom(...DANGEROUS), fc.string({ unit: "binary", maxLength: 4 })), {
    maxLength: 20,
  })
  .map((parts) => parts.join(""));

describe("sanitizeText", () => {
  test("output carries no controls or invisible formatting, and is stable", () => {
    fc.assert(
      fc.property(
        hostile,
        fc.constantFrom("prose", "code") as fc.Arbitrary<"prose" | "code">,
        (s, mode) => {
          const once = sanitizeText(s, mode);
          expect(once).not.toMatch(FORBIDDEN);
          expect(sanitizeText(once, mode)).toBe(once);
        },
      ),
    );
  });
});

// Structured so dangerous shapes are common, not lucky: invisible lead-in,
// then a scheme in any case (possibly split by whitespace or a backslash),
// then a body.
const href = fc
  .tuple(
    fc.constantFrom("", "", " ", "\t", "\n", "\x00", "\u0085", "\ufeff"),
    fc.oneof(
      fc.mixedCase(
        fc.constantFrom("javascript:", "data:", "vbscript:", "file:", "http:", "https:", "mailto:"),
      ),
      fc.constantFrom(
        "java\tscript:",
        "java\nscript:",
        "java\\script:",
        "\\\\evil.test\\",
        "/\\evil.test",
        "//evil.test/",
        "",
        "a:",
        ":",
      ),
    ),
    fc.oneof(
      fc.constantFrom(
        "alert(1)",
        "//evil.test/x",
        "%0a",
        "%2e%2e/",
        "../",
        "#x",
        "?q",
        "x@example.test",
      ),
      fc.string({ maxLength: 6 }),
    ),
  )
  .map((parts) => parts.join(""));

describe("sanitizeHref", () => {
  test("a browser resolving the vetted href only ever reaches an allowed scheme", () => {
    fc.assert(
      fc.property(href, fc.boolean(), (h, allowFile) => {
        const out = sanitizeHref(h, { allowFile });
        if (out === null) return;
        const allowed = new Set(["http:", "https:", "mailto:", ...(allowFile ? ["file:"] : [])]);
        let protocol: string;
        try {
          protocol = new URL(out, "https://base.test/dir/").protocol;
        } catch {
          return; // unresolvable: a browser would not follow it either
        }
        expect(allowed.has(protocol)).toBe(true);
      }),
    );
  });
});

// Sibling-prefix escapes ("docs-evil" next to "docs"), traversal in plain and
// percent-encoded form, and absolute or protocol-relative leads.
const segment = fc.constantFrom(
  "..",
  "..",
  "docs",
  "docs-evil",
  "docs.",
  "a",
  "%2e%2e",
  "%2E%2e",
  "",
  "b.teml",
);
const relative = fc
  .tuple(
    fc.constantFrom("", "../", "/", "/srv/", "//other.test/"),
    fc.array(segment, { minLength: 1, maxLength: 5 }),
  )
  .map(([lead, segs]) => lead + segs.join("/"));

describe("processHref confinement", () => {
  test("with a URL base, every accepted link stays under the base path", () => {
    const base = "https://example.test/docs/";
    fc.assert(
      fc.property(relative, (h) => {
        const out = processHref(h, { base });
        if (out === null) return;
        // Kept-as-written forms ("", "#x", "?q") resolve against the base.
        const url = new URL(out, base);
        expect(url.origin).toBe("https://example.test");
        expect(url.pathname === "/docs" || url.pathname.startsWith("/docs/")).toBe(true);
      }),
    );
  });

  test("with a file base, every accepted link stays under the base directory", () => {
    const base = "/srv/docs/";
    fc.assert(
      fc.property(relative, (h) => {
        const out = processHref(h, { base, allowFile: true });
        if (out === null || !out.startsWith("file:")) return;
        const rel = path.relative("/srv/docs", fileURLToPath(out));
        expect(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)).toBe(false);
      }),
    );
  });
});

// ------------------------------------------------------------ completeness
// The properties above prove that output is safe; these prove that safe
// input is not thrown away or mangled on the way.

/** East-Asian widths stated independently of string-width: [narrow, wide]
 * terminal. Ambiguous ("A") characters are the ones that differ. */
const WIDTHS: Record<string, [number, number]> = {
  a: [1, 1],
  Z: [1, 1],
  "7": [1, 1],
  "-": [1, 1],
  "/": [1, 1],
  ".": [1, 1],
  " ": [1, 1],
  漢: [2, 2],
  字: [2, 2],
  Ａ: [2, 2],
  "🙂": [2, 2],
  "👩\u200d💻": [2, 2],
  "🇫🇷": [2, 2],
  "e\u0301": [1, 1],
  "±": [1, 2],
  "→": [1, 2],
  "…": [1, 2],
  "°": [1, 2],
  "§": [1, 2],
  "─": [1, 2],
  é: [1, 2],
  ß: [1, 2],
};

describe("cellWidth", () => {
  test("matches the East-Asian width table for narrow and ambiguous-wide terminals", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...Object.keys(WIDTHS)), { maxLength: 20 }),
        fc.boolean(),
        (gs, ambiguousWide) => {
          const expected = gs.reduce((w, g) => w + WIDTHS[g]![ambiguousWide ? 1 : 0], 0);
          expect(cellWidth(gs.join(""), { ambiguousWide })).toBe(expected);
        },
      ),
    );
  });
});

describe("wrapSpans is greedy", () => {
  test("no line could have taken the next line's first word", () => {
    const word = fc
      .array(fc.constantFrom(...GRAPHEMES), { minLength: 1, maxLength: 8 })
      .map((g) => g.join(""));
    fc.assert(
      fc.property(
        fc.array(word, { minLength: 1, maxLength: 20 }),
        fc.integer({ min: 16, max: 60 }),
        fc.boolean(),
        (words, width, ambiguousWide) => {
          const m = { ambiguousWide };
          const rows = wrapSpans([{ text: words.join(" "), style: {} }], width, m).map((l) =>
            l.map((s) => s.text).join(""),
          );
          for (let i = 0; i + 1 < rows.length; i++) {
            const next = rows[i + 1]!.trimStart().split(" ")[0]!;
            expect(cellWidth(rows[i]!.trimEnd(), m) + 1 + cellWidth(next, m)).toBeGreaterThan(
              width,
            );
          }
        },
      ),
    );
  });
});

describe("sanitizeHref completeness", () => {
  test("well-formed web and mail links are kept whatever the scheme's case", () => {
    const path = fc.stringMatching(/^[a-z0-9/_.-]{0,12}$/);
    fc.assert(
      fc.property(
        fc.mixedCase(fc.constantFrom("http", "https")),
        path,
        fc.mixedCase(fc.constant("mailto")),
        (web, p, mail) => {
          expect(sanitizeHref(`${web}://example.test/${p}`)).not.toBeNull();
          expect(sanitizeHref(`${mail}:someone@example.test`)).not.toBeNull();
        },
      ),
    );
  });
});

const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
// Presentation selectors U+FE0E/U+FE0F and skin tones U+1F3FB–U+1F3FF.
const isTrailer = (c: string) => {
  const cp = c.codePointAt(0)!;
  return cp === 0xfe0e || cp === 0xfe0f || (cp >= 0x1f3fb && cp <= 0x1f3ff);
};

describe("sanitizeText joiners", () => {
  test("a surviving ZWJ always joins two emoji, and real ZWJ sequences survive", () => {
    const piece = fc.constantFrom(
      "\u200d",
      "\ufe0f",
      "\u{1f3fd}",
      "x",
      " ",
      "漢",
      "\u{1f469}",
      "\u{1f4bb}",
      "\u{1f3f3}",
      "\u{1f308}",
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 12 }), (parts) => {
        const out = [...sanitizeText(parts.join(""))];
        out.forEach((c, i) => {
          if (c !== "\u200d") return;
          let p = i - 1;
          while (p >= 0 && isTrailer(out[p]!)) p--;
          expect(PICTOGRAPHIC.test(out[p] ?? "")).toBe(true);
          expect(PICTOGRAPHIC.test(out[i + 1] ?? "")).toBe(true);
        });
      }),
    );
    for (const seq of ["\u{1f3f3}\ufe0f\u200d\u{1f308}", "\u{1f469}\u{1f3fd}\u200d\u{1f4bb}"]) {
      expect(sanitizeText(seq)).toBe(seq);
    }
  });
});
