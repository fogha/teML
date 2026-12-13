import { test, expect } from "vitest";
import { doc, text } from "../../src/core/ast.js";
import { Diagnostics } from "../../src/core/diagnostics.js";
import { layoutDocument } from "../../src/layout/layout.js";
import { cellWidth } from "../../src/layout/measure.js";
import { lineWidth } from "../../src/render/styledLine.js";
import { renderPlain } from "../../src/render/plain.js";
import { loadTheme } from "../../src/terminal/theme.js";
import type { Capabilities } from "../../src/terminal/capabilities.js";

const caps = (over: Partial<Capabilities> = {}): Capabilities => ({
  colors: "truecolor",
  unicode: true,
  hyperlinks: false,
  width: 40,
  ambiguousWide: false,
  ...over,
});

test("nested list adds 2-cell indent per level", () => {
  const d = doc([
    {
      type: "list",
      ordered: false,
      start: 1,
      items: [
        {
          blocks: [
            { type: "paragraph", children: [text("outer")] },
            {
              type: "list",
              ordered: false,
              start: 1,
              items: [{ blocks: [{ type: "paragraph", children: [text("inner")] }] }],
            },
          ],
        },
      ],
    },
  ]);
  const out = renderPlain(
    layoutDocument(d, {
      width: 40,
      theme: loadTheme("dark"),
      caps: caps(),
      diags: new Diagnostics(),
    }),
  );
  const lines = out.split("\n").filter(Boolean);
  expect(lines.some((l) => l.startsWith("• outer"))).toBe(true);
  expect(lines.some((l) => l.startsWith("  • inner"))).toBe(true);
});

test("code block has padding and right-aligned language", () => {
  const d = doc([{ type: "codeBlock", language: "bash", value: "echo hi" }]);
  const lines = layoutDocument(d, {
    width: 30,
    theme: loadTheme("dark"),
    caps: caps({ width: 30 }),
    diags: new Diagnostics(),
  });
  expect(lines.length).toBeGreaterThanOrEqual(3);
  const plain = renderPlain(lines);
  const top = plain.split("\n")[0] ?? "";
  expect(top.trimEnd().endsWith("bash")).toBe(true);
});

test("card viewport width invariant", () => {
  const d = doc([
    {
      type: "container",
      name: "card",
      attrs: { title: "T" },
      children: [{ type: "paragraph", children: [text("body text")] }],
    },
  ]);
  const width = 50;
  const lines = layoutDocument(d, {
    width,
    theme: loadTheme("dark"),
    caps: caps({ width }),
    diags: new Diagnostics(),
  });
  const widths = lines.map((l) => lineWidth(l));
  expect(widths.every((w) => w === width)).toBe(true);
});

test("card title too long for the width is truncated, not overflowed", () => {
  const d = doc([
    {
      type: "container",
      name: "card",
      attrs: { title: "Nested in a card" },
      children: [{ type: "paragraph", children: [text("x")] }],
    },
  ]);
  const width = 20;
  const lines = layoutDocument(d, {
    width,
    theme: loadTheme("dark"),
    caps: caps({ width }),
    diags: new Diagnostics(),
  });
  const widths = lines.map((l) => lineWidth(l));
  expect(widths.every((w) => w === width)).toBe(true);
  const top = renderPlain([lines[0] ?? []]);
  expect(top).toContain("…");
});

test("kv aligns values by terminal cells, not UTF-16 length", () => {
  const d = doc([{ type: "leaf", name: "kv", attrs: { 名前: "wide", ab: "narrow" } }]);
  const out = renderPlain(
    layoutDocument(d, {
      width: 40,
      theme: loadTheme("mono"),
      caps: caps({ width: 40 }),
      diags: new Diagnostics(),
    }),
  );
  const [first, second] = out.split("\n");
  // "名前" is 2 UTF-16 units but 4 terminal cells, so the values only line up
  // when the padding is measured in cells. Compare columns, not string offsets.
  const columnOf = (line: string | undefined, value: string) =>
    cellWidth((line ?? "").slice(0, (line ?? "").indexOf(value)), { ambiguousWide: false });
  expect(columnOf(first, "wide")).toBe(columnOf(second, "narrow"));
});

test("ascii fallback uses + borders", () => {
  const d = doc([
    {
      type: "container",
      name: "card",
      attrs: { title: "X" },
      children: [{ type: "paragraph", children: [text("hi")] }],
    },
  ]);
  const out = renderPlain(
    layoutDocument(d, {
      width: 30,
      theme: loadTheme("dark"),
      caps: caps({ unicode: false, width: 30 }),
      diags: new Diagnostics(),
    }),
  );
  expect(out.includes("+")).toBe(true);
  expect(out.includes("┌")).toBe(false);
});

test("ambiguous-wide terminals get ASCII decorations that stay within the width", () => {
  const d = doc([
    { type: "heading", level: 1, children: [text("Title")] },
    { type: "thematicBreak" },
    {
      type: "container",
      name: "card",
      attrs: { title: "Box" },
      children: [{ type: "paragraph", children: [text("hello")] }],
    },
    { type: "quote", children: [{ type: "paragraph", children: [text("quoted")] }] },
    {
      type: "table",
      align: [null, null],
      rows: [
        { header: true, cells: [[text("a")], [text("b")]] },
        { header: false, cells: [[text("1")], [text("2")]] },
      ],
    },
  ]);
  for (const width of [20, 31, 80]) {
    const lines = layoutDocument(d, {
      width,
      theme: loadTheme("dark"),
      caps: caps({ ambiguousWide: true, width }),
      diags: new Diagnostics(),
    });
    for (const line of lines) {
      expect(lineWidth(line, { ambiguousWide: true })).toBeLessThanOrEqual(width);
    }
    expect(renderPlain(lines)).not.toMatch(/[─-◿]/);
  }
});
