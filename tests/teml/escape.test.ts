import { test, expect } from "vitest";
import {
  clampListStart,
  codeFenceLength,
  escapeLineStarts,
  escapeTemlText,
} from "../../src/teml/escape.js";

test("escapeTemlText: prose specials and role prefix", () => {
  expect(escapeTemlText("*bold `_[]{}_#|", "prose")).toBe("\\*bold \\`\\_\\[\\]\\{\\}\\_\\#\\|");
  expect(escapeTemlText("see :success[ok]", "prose")).toBe("see \\:success\\[ok\\]");
  expect(escapeTemlText("alerted at 17:41", "prose")).toBe("alerted at 17\\:41");
  // The backslash itself is escaped, so the colon still needs its own escape
  // or `\\:escaped` would re-parse as a literal `\` plus a directive.
  expect(escapeTemlText("already\\:escaped", "prose")).toBe("already\\\\\\:escaped");
});

test("escapeTemlText: raw HTML, character references and tildes are inert", () => {
  expect(escapeTemlText("<b> &amp; ~x~", "prose")).toBe("\\<b> \\&amp; \\~x\\~");
});

test("escapeTemlText: link context", () => {
  expect(escapeTemlText("label *[`", "link")).toBe("label \\*\\[\\`");
});

test("escapeTemlText: attribute values use character references", () => {
  expect(escapeTemlText('say "hi"', "attr")).toBe("say &quot;hi&quot;");
  expect(escapeTemlText("back\\slash", "attr")).toBe("back\\slash");
  expect(escapeTemlText("a&b\nc", "attr")).toBe("a&amp;b&#10;c");
});

test("escapeTemlText: code inline", () => {
  expect(escapeTemlText("a`b\\c", "codeInline")).toBe("a\\`b\\\\c");
});

test("escapeTemlText: table cells get full inline escaping on one line", () => {
  expect(escapeTemlText("a | b", "tableCell")).toBe("a \\| b");
  expect(escapeTemlText("*x*\n<y>", "tableCell")).toBe("\\*x\\* \\<y>");
});

test("escapeLineStarts: block markers at the start of every line", () => {
  expect(escapeLineStarts("1. a\n2) b\n- c\n+ d\n> e\n=== f\n:::g")).toBe(
    "1\\. a\n2\\) b\n\\- c\n\\+ d\n\\> e\n\\=== f\n\\:::g",
  );
  expect(escapeLineStarts("mid 1. and - stay")).toBe("mid 1. and - stay");
  // A lone colon at line start opens a serialized inline span; only fences escape.
  expect(escapeLineStarts(":success[ok]")).toBe(":success[ok]");
  expect(escapeLineStarts("\\- already")).toBe("\\- already");
});

test("clampListStart keeps ordered-list numbers in CommonMark range", () => {
  expect(clampListStart(-4, 2)).toBe(0);
  expect(clampListStart(0, 2)).toBe(0);
  expect(clampListStart(7, 2)).toBe(7);
  expect(clampListStart(2e9, 3)).toBe(999_999_997);
});

test("codeFenceLength: grows with backtick runs", () => {
  expect(codeFenceLength("plain")).toBe(3);
  expect(codeFenceLength("has ``` inside")).toBe(4);
  expect(codeFenceLength("````")).toBe(5);
});
