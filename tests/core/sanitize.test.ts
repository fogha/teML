import { test, expect } from "vitest";
import { sanitizeHref, sanitizeLabel, sanitizeText } from "../../src/core/sanitize.js";

test("sanitizeText strips ESC and controls, keeps newline", () => {
  expect(sanitizeText("a\x1b[31mb")).toBe("a[31mb");
  expect(sanitizeText("a\x07b\nc")).toBe("ab\nc");
  expect(sanitizeText("a\x7fb\u009bc")).toBe("abc");
});

test("sanitizeText strips bidi and zero-width, keeps emoji ZWJ", () => {
  expect(sanitizeText("a\u202eb\u2066c")).toBe("abc");
  expect(sanitizeText("a\u200bb")).toBe("ab");
  expect(sanitizeText("👩\u200d💻")).toBe("👩\u200d💻");
  expect(sanitizeText("a\u200db")).toBe("ab");
});

test("sanitizeText tab handling by mode", () => {
  expect(sanitizeText("a\tb")).toBe("a b");
  expect(sanitizeText("a\tb", "code")).toBe("a    b");
  expect(sanitizeText("a\t\nb", "code")).toBe("a    \nb");
});

test("sanitizeHref allowlist and control rejection", () => {
  expect(sanitizeHref("https://x.dev")).toBe("https://x.dev");
  expect(sanitizeHref("http://x.dev")).toBe("http://x.dev");
  expect(sanitizeHref("mailto:a@b")).toBe("mailto:a@b");
  expect(sanitizeHref("docs/a.teml")).toBe("docs/a.teml");
  expect(sanitizeHref("#anchor")).toBe("#anchor");
  expect(sanitizeHref("javascript:alert(1)")).toBeNull();
  expect(sanitizeHref("file:///etc/passwd")).toBeNull();
  expect(sanitizeHref("file:///a", { allowFile: true })).toBe("file:///a");
  expect(sanitizeHref("ht\x1btps://x")).toBeNull();
  expect(sanitizeHref("https://x/\x7f")).toBeNull();
});

test("sanitizeHref vets the trimmed href a consumer would actually open", () => {
  expect(sanitizeHref(" javascript:alert(1)")).toBeNull();
  expect(sanitizeHref("\tjavascript:alert(1)\n")).toBeNull();
  expect(sanitizeHref("  JavaScript:alert(1)")).toBeNull();
  // What comes back is the exact string that was vetted.
  expect(sanitizeHref("  https://x.dev/a  ")).toBe("https://x.dev/a");
  expect(sanitizeHref(" #anchor ")).toBe("#anchor");
});

test("sanitizeHref rejects a backslash ahead of the scheme separator", () => {
  expect(sanitizeHref("java\\script:alert(1)")).toBeNull();
  expect(sanitizeHref("\\\\host\\share:x")).toBeNull();
  // Backslashes with no scheme separator behind them stay a relative path.
  expect(sanitizeHref("docs\\a.teml")).toBe("docs\\a.teml");
});

test("sanitizeText strips line and paragraph separators", () => {
  expect(sanitizeText("a\u2028b\u2029c")).toBe("abc");
  expect(sanitizeHref("https://x.dev/\u2028a")).toBeNull();
});

// A display label is one line: unlike document text it must not be able to
// forge an extra screen row or stderr line. Navigation keeps the raw string.
test("sanitizeLabel strips controls and flattens a label to one line", () => {
  expect(sanitizeLabel("\x1b[31mevil.md")).toBe("[31mevil.md");
  expect(sanitizeLabel("a\x07b")).toBe("ab");
  expect(sanitizeLabel("a\r\nb")).toBe("a b");
  expect(sanitizeLabel("a\u2028b\u2029c")).toBe("abc");
  expect(sanitizeLabel("  spaced\tname  ")).toBe("spaced name");
  expect(sanitizeLabel("a\x7fb\u009bc")).toBe("abc");
  expect(sanitizeLabel("👩\u200d💻.md")).toBe("👩\u200d💻.md");
});

test("sanitizeText strips invisible format characters and stray tag characters", () => {
  expect(sanitizeText("a\u061cb\ufeffc\u2060d\u2064e")).toBe("abcde");
  expect(sanitizeText("x\ufff9y\ufffbz")).toBe("xyz");
  // Tag characters smuggle invisible ASCII ("hi") unless they form a flag.
  expect(sanitizeText("ok\u{e0068}\u{e0069}")).toBe("ok");
  expect(sanitizeLabel("\u{e0001}name")).toBe("name");
});

test("emoji flag tag sequences survive sanitization", () => {
  const scotland = "\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}";
  expect(sanitizeText(`flag ${scotland}`)).toBe(`flag ${scotland}`);
  expect(sanitizeLabel(scotland)).toBe(scotland);
});

test("sanitizeHref rejects targets hiding invisible format characters", () => {
  for (const ch of ["\u061c", "\ufeff", "\u2060", "\ufff9", "\u{e0041}"]) {
    expect(sanitizeHref(`https://exa${ch}mple.com/`)).toBeNull();
  }
});

test("sanitizeHref matches URL schemes case-insensitively", () => {
  expect(sanitizeHref("HTTPS://example.com/a")).toBe("HTTPS://example.com/a");
  expect(sanitizeHref("MailTo:someone@example.com")).toBe("MailTo:someone@example.com");
  expect(sanitizeHref("JavaScript:alert(1)")).toBeNull();
  expect(sanitizeHref("FILE:///etc/passwd")).toBeNull();
});

test("sanitizeText keeps ZWJ only when both neighbours are pictographic", () => {
  expect(sanitizeText("👩\u200dx")).toBe("👩x");
  expect(sanitizeText("x\u200d👩")).toBe("x👩");
  expect(sanitizeText("👩\u200d\u200d💻")).toBe("👩💻");
});

test("sanitizeText keeps ZWJ sequences whose emoji carry a selector or skin tone", () => {
  // 🏳️‍🌈 ❤️‍🔥 👩🏽‍💻 👁️‍🗨️: the ZWJ follows U+FE0F or a skin-tone modifier.
  for (const seq of [
    "\u{1f3f3}\ufe0f\u200d\u{1f308}",
    "\u2764\ufe0f\u200d\u{1f525}",
    "\u{1f469}\u{1f3fd}\u200d\u{1f4bb}",
    "\u{1f441}\ufe0f\u200d\u{1f5e8}\ufe0f",
  ]) {
    expect(sanitizeText(seq)).toBe(seq);
  }
  // A selector or modifier alone does not license a joiner in plain text.
  expect(sanitizeText("x\ufe0f\u200dy")).toBe("x\ufe0fy");
  expect(sanitizeText("x\u{1f3fd}\u200d\u{1f469}")).toBe("x\u{1f3fd}\u{1f469}");
});
