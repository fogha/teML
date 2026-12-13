import { test, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Align, Block, Inline, Meta, TDoc } from "../../src/core/ast.js";
import { Diagnostics, normalize } from "../../src/core/index.js";
import { parseTeml } from "../../src/teml/parse.js";
import { serializeTeml } from "../../src/teml/serialize.js";
import { isShorthandInlineRole } from "../../src/teml/directives.js";

const FIXTURES_DIR = join(process.cwd(), "fixtures/teml");

function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function randText(rng: () => number): string {
  const alphabet = "abc *_[]:`{}#|\\:<>&\n\t";
  const len = 1 + Math.floor(rng() * 12);
  let out = "";
  for (let i = 0; i < len; i++) out += pick(rng, [...alphabet, ..."xyz012"]);
  return out.replace(/\x00/g, "");
}

function genInline(rng: () => number, depth: number): Inline {
  const kind = Math.floor(rng() * 9);
  if (depth <= 0 || kind === 0) return { type: "text", value: randText(rng) };
  switch (kind) {
    case 1:
      return { type: "bold", children: [genInline(rng, depth - 1)] };
    case 2:
      return { type: "italic", children: [genInline(rng, depth - 1)] };
    case 3:
      return { type: "strike", children: [genInline(rng, depth - 1)] };
    case 4:
      return { type: "code", value: randText(rng) };
    case 5:
      return {
        type: "link",
        href: rng() > 0.5 ? "https://example.com/p" : "/docs",
        children: [genInline(rng, 0)],
      };
    case 6: {
      const role = pick(rng, [
        "success",
        "warning",
        "error",
        "info",
        "muted",
        "highlight",
        "kbd",
        "custom",
      ]);
      if (isShorthandInlineRole(role)) return { type: "span", role, children: [genInline(rng, 0)] };
      return { type: "span", role, children: [genInline(rng, 0)] };
    }
    default:
      return { type: "text", value: randText(rng) };
  }
}

function genInlines(rng: () => number): Inline[] {
  const n = 1 + Math.floor(rng() * 3);
  return Array.from({ length: n }, () => genInline(rng, 2));
}

function genBlock(rng: () => number, depth: number): Block {
  const kind = Math.floor(rng() * 10);
  switch (kind) {
    case 0:
      return {
        type: "heading",
        level: pick(rng, [1, 2, 3, 4] as const),
        children: genInlines(rng),
      };
    case 1:
      return { type: "paragraph", children: genInlines(rng) };
    case 2:
      return { type: "thematicBreak" };
    case 3:
      return {
        type: "codeBlock",
        language: rng() > 0.5 ? "js" : undefined,
        value: randText(rng) + (rng() > 0.7 ? "\n`tick``" : ""),
      };
    case 4:
      return {
        type: "list",
        ordered: rng() > 0.5,
        start: 1 + Math.floor(rng() * 3),
        items: [
          { blocks: [genBlock(rng, depth - 1)] },
          { blocks: [genBlock(rng, depth - 1), genBlock(rng, depth - 1)] },
        ],
      };
    case 5:
      return { type: "quote", children: [genBlock(rng, depth - 1)] };
    case 6: {
      const align: Align[] = ["left", "center", "right", null];
      return {
        type: "table",
        align: [pick(rng, align), pick(rng, align)],
        rows: [
          { header: true, cells: [genInlines(rng), genInlines(rng)] },
          { header: false, cells: [genInlines(rng), genInlines(rng)] },
        ],
      };
    }
    case 7: {
      const name = pick(rng, ["card", "info", "warning", "note"]);
      const attrs = name === "card" ? { title: randText(rng) } : {};
      const children =
        depth > 0 ? [genBlock(rng, depth - 1), genBlock(rng, depth - 1)] : [genBlock(rng, 0)];
      return { type: "container", name, attrs, children };
    }
    case 8: {
      const name = pick(rng, ["kv", "image", "break"]);
      if (name === "kv") {
        return {
          type: "leaf",
          name,
          attrs: { [randText(rng).replace(/\s/g, "_") || "K"]: randText(rng) },
        };
      }
      if (name === "image") {
        return {
          type: "leaf",
          name,
          attrs: { src: "https://example.com/x.png", alt: randText(rng) },
        };
      }
      return { type: "leaf", name: "break", attrs: {} };
    }
    default:
      return { type: "paragraph", children: genInlines(rng) };
  }
}

function genMeta(rng: () => number): Meta {
  if (rng() > 0.7) return {};
  return {
    title: randText(rng),
    theme: pick(rng, ["dark", "mono", "auto"]),
    lang: rng() > 0.5 ? "en" : undefined,
    roles: rng() > 0.5 ? { accent: { fg: "brightCyan", bold: true } } : undefined,
  };
}

function genDoc(rng: () => number): TDoc {
  const blocks = Array.from({ length: 1 + Math.floor(rng() * 4) }, () => genBlock(rng, 2));
  return { meta: genMeta(rng), blocks };
}

test("TeML round-trip fuzz: 200 seeded valid ASTs", () => {
  const rng = seededRng(0x4d34);
  for (let i = 0; i < 200; i++) {
    const ast1 = normalize(genDoc(rng));
    const ast2 = normalize(parseTeml(serializeTeml(ast1), new Diagnostics()));
    expect(ast2, `iteration ${i}`).toEqual(ast1);
  }
});

test("inline code and link destinations preserve semantics across round trips", () => {
  for (const source of [
    "``a`b``",
    "`C:\\temp`",
    "[x](<https://example.com/a b>)",
    "[x](https://example.com/a_(b))",
  ]) {
    const before = normalize(parseTeml(source));
    const serialized = serializeTeml(before);
    const after = normalize(parseTeml(serialized));
    expect(after, `${source} -> ${serialized}`).toEqual(before);
  }
});

test("serializeTeml: frontmatter includes lang and roles", () => {
  const doc: TDoc = {
    meta: {
      title: "T",
      lang: "en",
      roles: { accent: { fg: "brightCyan", bold: true } },
    },
    blocks: [{ type: "paragraph", children: [{ type: "text", value: "hi" }] }],
  };
  const out = serializeTeml(doc);
  expect(out.startsWith("---\n")).toBe(true);
  expect(out).toContain("lang: en");
  expect(out).toContain("roles:");
  expect(out).toContain("accent:");
});

test("interactive composite widgets round-trip, including textarea newlines", () => {
  const original = normalize({
    meta: {},
    blocks: [
      {
        type: "container",
        name: "radio",
        attrs: { id: "plan", value: "pro" },
        children: [
          { type: "leaf", name: "option", attrs: { value: "free", label: "Free" } },
          { type: "leaf", name: "option", attrs: { value: "pro", label: "Pro" } },
        ],
      },
      {
        type: "leaf",
        name: "textarea",
        attrs: { id: "bio", rows: "3", value: "first\nsecond\\literal" },
      },
    ],
  });
  const serialized = serializeTeml(original);
  expect(serialized).toContain('value="first\\nsecond\\\\literal"');
  expect(normalize(parseTeml(serialized, new Diagnostics()))).toEqual(original);
});

test("serializeTeml: nested container fence depth", () => {
  const doc = normalize(parseTeml(`::::card{title="Outer"}\n:::warning\ninner\n:::\n::::\n`));
  const out = serializeTeml(doc);
  expect(out).toMatch(/^::::card/m);
  expect(out).toContain(":::warning");
});

test("serializeTeml: table alignment separators", async () => {
  const doc = normalize(parseTeml(await readFile(join(FIXTURES_DIR, "09-tables.teml"), "utf8")));
  const out = serializeTeml(doc);
  expect(out).toContain(":---");
  expect(out).toContain(":---:");
  expect(out).toContain("---:");
});

// Strings that each exercise one escaping rule: line-start block markers,
// inline openers, character references, raw HTML, directive syntax, quotes
// and newlines inside attribute values.
const TRICKY = [
  "1. not a list",
  "2) not a list either",
  "- dash",
  "+ plus",
  "* star",
  "> not a quote",
  "# not a heading",
  "=== setext?",
  "--- rule?",
  ":::card",
  "::break",
  "a <b>tag</b> here",
  "AT&T &amp; &copy; &#65;",
  "~strike~ ~~more~~",
  "under_score_and *star*",
  "pipe | pipe",
  'quote " and \\ backslash',
  "colon:word and 17:41",
  "[link](x) ![img](y) [^fn]",
  "`tick` and ``two``",
  "{braces} and :status[x]{role=a}",
  "line one\n1. second line\n- third\n> fourth",
];

test("tricky strings round-trip in prose, headings, links, cells and attributes", () => {
  for (const value of TRICKY) {
    const flat = value.replace(/\n/g, " ");
    const original = normalize({
      meta: {},
      blocks: [
        { type: "paragraph", children: [{ type: "text", value }] },
        { type: "heading", level: 2, children: [{ type: "text", value: flat }] },
        {
          type: "paragraph",
          children: [
            {
              type: "link",
              href: "https://example.com/",
              children: [{ type: "text", value: flat }],
            },
          ],
        },
        {
          type: "table",
          align: [null],
          rows: [
            { header: true, cells: [[{ type: "text", value: "h" }]] },
            { header: false, cells: [[{ type: "text", value: flat }]] },
          ],
        },
        { type: "container", name: "card", attrs: { title: value }, children: [] },
        { type: "leaf", name: "textarea", attrs: { id: "t", value } },
        {
          type: "list",
          ordered: true,
          start: 1,
          items: [{ blocks: [{ type: "paragraph", children: [{ type: "text", value }] }] }],
        },
      ],
    });
    const serialized = serializeTeml(original);
    const reparsed = normalize(parseTeml(serialized, new Diagnostics()));
    expect(reparsed, `${JSON.stringify(value)} ->\n${serialized}`).toEqual(original);
    // And the serialization is a fixed point.
    expect(serializeTeml(reparsed)).toBe(serialized);
  }
});

test("ordered lists with a zero or negative start serialize as ordered lists", () => {
  for (const start of [0, -3]) {
    const original = normalize({
      meta: {},
      blocks: [
        {
          type: "list",
          ordered: true,
          start,
          items: [{ blocks: [{ type: "paragraph", children: [{ type: "text", value: "x" }] }] }],
        },
      ],
    });
    const reparsed = normalize(parseTeml(serializeTeml(original)));
    expect(reparsed.blocks[0]).toMatchObject({ type: "list", ordered: true, start: 0 });
  }
});

test("list items that open with a nested list, or are empty, keep their markers", () => {
  for (const source of ["- - a\n- b\n", "1. - a\n2. b\n", "-\n- b\n", "- -\n- b\n"]) {
    const doc = normalize(parseTeml(source, new Diagnostics()));
    const out = serializeTeml(doc);
    expect(out).toBe(source);
    expect(normalize(parseTeml(out, new Diagnostics()))).toEqual(doc);
  }
});

test("a document that opens with a thematic break does not serialize into frontmatter", () => {
  const doc = normalize(parseTeml("***\n\nalpha\n\n---\n\n- beta\n", new Diagnostics()));
  const out = serializeTeml(doc);
  expect(out.startsWith("***")).toBe(true);
  expect(normalize(parseTeml(out, new Diagnostics()))).toEqual(doc);
});
