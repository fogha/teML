import { describe, expect, test } from "vitest";
import { Diagnostics } from "../../src/core/diagnostics.js";
import {
  MAX_PIPES_PER_LINE,
  MAX_TABLE_PIPES,
  guardedParse,
  hasPathologicalDelimiterRun,
  hasPathologicalNesting,
  isStackOverflow,
  maxBracketDepth,
  pathologicalNestingFallback,
  pathologicalShape,
  tablePipeCounts,
} from "../../src/core/limits.js";
import { parseMarkdownToMdast } from "../../src/markdown/parse.js";
import { parseToMdast } from "../../src/teml/parse.js";

describe("hasPathologicalNesting", () => {
  test("is false for ordinary prose, tables, and shallow nesting", () => {
    expect(hasPathologicalNesting("# Title\n\nSome *text* with a [link](x).\n")).toBe(false);
    expect(hasPathologicalNesting("> a\n> > b\n> > > c\n")).toBe(false);
    expect(hasPathologicalNesting("- a\n  - b\n    - c\n      - d\n")).toBe(false);
  });

  test("is false for a single very long line with no nesting prefix", () => {
    expect(hasPathologicalNesting(`x${"y".repeat(100_000)}\n`)).toBe(false);
  });

  test("is true for a long chain of one-item-per-level nested lists", () => {
    let src = "";
    for (let i = 0; i < 200; i++) src += "  ".repeat(i) + "- x\n";
    expect(hasPathologicalNesting(src)).toBe(true);
  });

  test("is true for deep blockquote chains ending in a list item", () => {
    let src = "";
    for (let i = 0; i < 100; i++) src += "> ".repeat(i) + "- x\n";
    expect(hasPathologicalNesting(src)).toBe(true);
  });
});

describe("hasPathologicalDelimiterRun", () => {
  test("is false for every delimiter run with a legitimate reading", () => {
    expect(hasPathologicalDelimiterRun("**bold** *italic* ~~strike~~ ***combo***")).toBe(false);
    expect(hasPathologicalDelimiterRun("~~~\ncode fence\n~~~\n")).toBe(false);
    expect(hasPathologicalDelimiterRun("___\n")).toBe(false);
    expect(hasPathologicalDelimiterRun("---\n***\n")).toBe(false);
    // Delimiter-dense but shallow: a long table of bold cells must not trip it.
    expect(
      hasPathologicalDelimiterRun(
        Array.from({ length: 500 }, (_, i) => `| **a${i}** | **b${i}** |`).join("\n"),
      ),
    ).toBe(false);
  });

  test("is true for an unbroken run long enough to overflow the parser", () => {
    expect(hasPathologicalDelimiterRun("**".repeat(5000))).toBe(true);
    expect(hasPathologicalDelimiterRun(`text ${"_".repeat(64)} more`)).toBe(true);
    expect(hasPathologicalDelimiterRun("~".repeat(200))).toBe(true);
  });

  test("handles a multi-megabyte delimiter run without overflowing its own stack", () => {
    expect(hasPathologicalDelimiterRun("prefix" + "*".repeat(3_400_000))).toBe(true);
  });
});

describe("isStackOverflow", () => {
  test("matches parser stack exhaustion and nothing else", () => {
    expect(isStackOverflow(new RangeError("Maximum call stack size exceeded"))).toBe(true);
    expect(isStackOverflow(new RangeError("Invalid array length"))).toBe(false);
    expect(isStackOverflow(new TypeError("x is not a function"))).toBe(false);
    expect(isStackOverflow("Maximum call stack size exceeded")).toBe(false);
  });
});

describe("pathologicalNestingFallback", () => {
  test("renders the raw source as a literal code block and warns", () => {
    const d = new Diagnostics();
    const doc = pathologicalNestingFallback("some\nraw text\n", d);
    expect(doc.blocks).toEqual([{ type: "codeBlock", value: "some\nraw text\n" }]);
    expect(d.has("pathological-nesting-rejected")).toBe(true);
  });

  test("strips control characters via the standard sanitizer", () => {
    const d = new Diagnostics();
    const doc = pathologicalNestingFallback("safe\x07bell\n", d);
    expect(doc.blocks[0]).toMatchObject({ type: "codeBlock" });
    if (doc.blocks[0]?.type === "codeBlock") expect(doc.blocks[0].value).not.toContain("\x07");
  });
});

describe("bracket and table pre-scans", () => {
  test("maxBracketDepth counts unescaped nesting and resets at blank lines", () => {
    expect(maxBracketDepth("[a] [b [c]]")).toBe(2);
    expect(maxBracketDepth("\\[\\[\\[ x")).toBe(0);
    expect(maxBracketDepth("[[[\n\n[")).toBe(3);
    expect(pathologicalShape("[".repeat(65))?.code).toBe("pathological-brackets-rejected");
    expect(pathologicalShape("[".repeat(64))).toBeNull();
  });

  test("tablePipeCounts only counts blocks that have a delimiter row", () => {
    expect(tablePipeCounts("a | b | c\n\nmore | pipes")).toEqual({ line: 0, total: 0 });
    expect(tablePipeCounts("| a | b |\n| - | - |\n| 1 | 2 |")).toEqual({ line: 3, total: 9 });
    expect(tablePipeCounts("---\n| a |")).toEqual({ line: 0, total: 0 });
  });

  test("ordinary tables pass, oversized ones are rejected", () => {
    const table = (cols: number, rows: number) =>
      [
        "|a".repeat(cols) + "|",
        "|-".repeat(cols) + "|",
        ...Array(rows).fill("|a".repeat(cols) + "|"),
      ].join("\n");
    expect(pathologicalShape(table(8, 100))).toBeNull();
    expect(pathologicalShape(table(MAX_PIPES_PER_LINE, 1))?.code).toBe(
      "pathological-table-rejected",
    );
    const many = Array(Math.ceil(MAX_TABLE_PIPES / 90) + 1)
      .fill(table(8, 9))
      .join("\n\n");
    expect(pathologicalShape(many)?.code).toBe("pathological-table-rejected");
    // Pipes in prose and code never count.
    expect(pathologicalShape("x | y\n".repeat(5000))).toBeNull();
  });
});

describe("guardedParse", () => {
  test("normalizes line endings and parses ordinary input", () => {
    const seen: string[] = [];
    const out = guardedParse(
      "a\r\nb",
      new Diagnostics(),
      (n) => (seen.push(n), "parsed"),
      () => "literal",
    );
    expect(out).toBe("parsed");
    expect(seen).toEqual(["a\nb"]);
  });

  test("routes pathological shapes and stack overflows to the literal fallback", () => {
    const d = new Diagnostics();
    expect(
      guardedParse(
        "[".repeat(100),
        d,
        () => "parsed",
        () => "literal",
      ),
    ).toBe("literal");
    expect(d.has("pathological-brackets-rejected")).toBe(true);
    const d2 = new Diagnostics();
    const overflow = () => {
      throw new RangeError("Maximum call stack size exceeded");
    };
    expect(guardedParse("ok", d2, overflow, () => "literal")).toBe("literal");
    expect(d2.has("parse-overflow-rejected")).toBe(true);
    expect(() =>
      guardedParse(
        "ok",
        d2,
        () => {
          throw new Error("boom");
        },
        () => "x",
      ),
    ).toThrow("boom");
  });

  test("the mdast entry points share the guard and accept diagnostics", () => {
    const src = "[".repeat(5000);
    const d = new Diagnostics();
    expect(parseToMdast(src, d).children[0]).toMatchObject({ type: "code", value: src });
    expect(d.has("pathological-brackets-rejected")).toBe(true);
    const d2 = new Diagnostics();
    expect(parseMarkdownToMdast(src, d2).children[0]).toMatchObject({ type: "code" });
    expect(d2.has("pathological-brackets-rejected")).toBe(true);
    // The diagnostics argument stays optional.
    expect(parseMarkdownToMdast("# hi").children[0]).toMatchObject({ type: "heading" });
  });
});
