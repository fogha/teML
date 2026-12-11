import { test, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Diagnostics, inlineText, normalize } from "../../src/core/index.js";
import { parseMarkdown } from "../../src/markdown/parse.js";
import { serializeMarkdown } from "../../src/markdown/serialize.js";
import { parseTeml } from "../../src/teml/parse.js";
import { sanitizeText } from "../../src/core/sanitize.js";
import { parseGuardBudgetMs } from "../budget.js";

const MD_DIR = join(process.cwd(), "fixtures/markdown");

test("Markdown hostile: unsafe links and controls stripped", async () => {
  const source = await readFile(join(MD_DIR, "09-hostile.md"), "utf8");
  const d = new Diagnostics();
  const doc = normalize(parseMarkdown(source, d));
  const dump = JSON.stringify(doc);
  expect(dump).not.toContain("javascript:");
  expect(dump).not.toMatch(/\\u001b/);
  expect(d.all().some((w) => w.code === "link-dropped")).toBe(true);
});

test("Markdown serialize: deterministic output has no control chars", async () => {
  const source = await readFile(join(MD_DIR, "10-kitchen-sink.md"), "utf8");
  const d = new Diagnostics();
  const doc = normalize(parseMarkdown(source));
  const out = serializeMarkdown(doc, d);
  expect(out).toBe(serializeMarkdown(doc, new Diagnostics()));
  for (const ch of out) {
    const c = ch.charCodeAt(0);
    expect(c === 9 || c === 10 || c === 13 || (c >= 32 && c !== 127)).toBe(true);
  }
});

test("TeML→Markdown: alert degraded to labeled blockquote", () => {
  const d = new Diagnostics();
  const doc = normalize(parseTeml(":::warning\ncareful\n:::\n", d));
  const md = serializeMarkdown(doc, d);
  expect(md).toContain("> **WARNING:**");
  expect(md).toContain("> careful");
  expect(d.all().some((w) => w.code === "markdown-lossy-conversion")).toBe(true);
});

test("TeML→Markdown: card degraded to heading and body", () => {
  const d = new Diagnostics();
  const doc = normalize(parseTeml(':::card{title="Card"}\nBody line\n:::\n', d));
  const md = serializeMarkdown(doc, d);
  expect(md).toContain("## Card");
  expect(md).toContain("Body line");
  expect(d.all().some((w) => w.message.includes("card container"))).toBe(true);
});

test("TeML→Markdown: kv leaf degraded to GFM table", () => {
  const d = new Diagnostics();
  const doc = normalize(parseTeml('::kv{Key="value"}\n', d));
  const md = serializeMarkdown(doc, d);
  expect(md).toContain("| Key | Value |");
  expect(md).toContain("| Key | value |");
  expect(d.all().some((w) => w.message.includes("kv leaf"))).toBe(true);
});

test("TeML→Markdown: image leaf safe and unsafe", () => {
  const d1 = new Diagnostics();
  const safe = normalize(parseTeml('::image{src="https://x.dev/a.png" alt="Logo"}\n', d1));
  expect(serializeMarkdown(safe, d1)).toContain("![Logo](https://x.dev/a.png)");

  const d2 = new Diagnostics();
  const unsafe = normalize(parseTeml('::image{src="javascript:evil()" alt="X"}\n', d2));
  const md = serializeMarkdown(unsafe, d2);
  expect(md).toContain("[Image: X]");
  expect(md).not.toContain("javascript:");
  expect(d2.all().some((w) => w.message.includes("unsafe or missing src"))).toBe(true);
});

test("TeML→Markdown: break leaf and kbd span", () => {
  const d = new Diagnostics();
  const doc = normalize(parseTeml("Line :kbd[Ctrl+C]\n\n::break\n", d));
  const md = serializeMarkdown(doc, d);
  expect(md).toContain("`Ctrl+C`");
  expect(md).toContain("---");
});

test("TeML→Markdown: custom span role degrades to plain text", () => {
  const d = new Diagnostics();
  const doc = normalize(parseTeml(":status[deploy]{role=custom}\n", d));
  const md = serializeMarkdown(doc, d);
  expect(md).toContain("deploy");
  expect(md).not.toContain(":status");
  expect(d.all().some((w) => w.message.includes("custom span role"))).toBe(true);
});

test("TeML→Markdown→TeML: content-stable after degradation", () => {
  const d = new Diagnostics();
  const src = `:::card{title="Ops"}\n:success[ok] detail\n:::\n\n::kv{Env="prod"}\n`;
  const doc1 = normalize(parseTeml(src, d));
  const md = serializeMarkdown(doc1, d);
  const doc2 = normalize(parseMarkdown(md, d));
  expect(
    inlineText(
      doc2.blocks.flatMap((b) => ("children" in b && b.type === "paragraph" ? b.children : [])),
    ),
  ).toContain("ok");
  expect(JSON.stringify(doc2)).toContain("Ops");
  expect(doc2.blocks.some((b) => b.type === "table")).toBe(true);
});

test("Markdown code spans and link destinations preserve semantics across round trips", () => {
  for (const source of [
    "``a`b``",
    "`C:\\temp`",
    "[x](<https://example.com/a b>)",
    "[x](https://example.com/a_(b))",
  ]) {
    const before = normalize(parseMarkdown(source));
    const serialized = serializeMarkdown(before, new Diagnostics());
    const after = normalize(parseMarkdown(serialized));
    expect(after, `${source} -> ${serialized}`).toEqual(before);
  }
});

test("Markdown link href safety rechecked on serialize", () => {
  const d = new Diagnostics();
  const doc: ReturnType<typeof normalize> = normalize({
    meta: {},
    blocks: [
      {
        type: "paragraph",
        children: [
          { type: "link", href: "https://ok.dev", children: [{ type: "text", value: "ok" }] },
        ],
      },
    ],
  });
  expect(serializeMarkdown(doc, d)).toContain("(https://ok.dev)");

  const docBad = normalize({
    meta: {},
    blocks: [
      {
        type: "paragraph",
        children: [
          {
            type: "link",
            href: sanitizeText("https://ok.dev"),
            children: [{ type: "text", value: "x" }],
          },
        ],
      },
    ],
  });
  // Force unsafe href past normalize by constructing directly
  docBad.blocks[0] = {
    type: "paragraph",
    children: [
      { type: "link", href: "javascript:alert(1)", children: [{ type: "text", value: "x" }] },
    ],
  };
  const d2 = new Diagnostics();
  const out = serializeMarkdown(docBad, d2);
  expect(out).not.toContain("javascript:");
  expect(d2.all().some((w) => w.code === "link-dropped")).toBe(true);
});

test("plain Markdown with pathologically deep list nesting degrades instead of hanging", () => {
  // Plain .md files go through remark-parse without remark-directive, so
  // this is a distinct, format-agnostic attack from the TeML container-fence
  // one: a chain of one-item-per-level nested lists costs O(depth) per line
  // in remark's list-continuation check with no `:::` syntax involved.
  let src = "";
  for (let i = 0; i < 800; i++) src += "  ".repeat(i) + "- x\n";
  const d = new Diagnostics();
  const t0 = Date.now();
  const doc = parseMarkdown(src, d);
  expect(Date.now() - t0).toBeLessThan(parseGuardBudgetMs(2000));
  expect(d.has("pathological-nesting-rejected")).toBe(true);
  expect(doc.blocks).toEqual([{ type: "codeBlock", value: src }]);
});

test("Markdown frontmatter is stripped and applied as document metadata", () => {
  const d = new Diagnostics();
  const doc = parseMarkdown("---\ntitle: Notes\ntheme: mono\n---\n\n# Hello\n", d);
  expect(doc.meta.title).toBe("Notes");
  expect(doc.meta.theme).toBe("mono");
  expect(doc.blocks).toHaveLength(1);
  expect(doc.blocks[0]).toMatchObject({ type: "heading" });
  expect(JSON.stringify(doc.blocks)).not.toContain("title:");
});

test("Markdown: nested link brackets and huge tables fall back to literal text quickly", () => {
  for (const src of [
    "[".repeat(20_000) + "x" + "](u)".repeat(20_000),
    "|a".repeat(8000) + "|\n" + "|-".repeat(8000) + "|\n",
  ]) {
    const d = new Diagnostics();
    const t0 = Date.now();
    const doc = parseMarkdown(src, d);
    expect(Date.now() - t0).toBeLessThan(parseGuardBudgetMs(2000));
    expect(d.has("pathological-brackets-rejected") || d.has("pathological-table-rejected")).toBe(
      true,
    );
    expect(doc.blocks).toEqual([{ type: "codeBlock", value: src }]);
  }
});

test("Markdown serializer escapes line starts, raw HTML, references and tildes", () => {
  for (const value of [
    "1. not a list",
    "2) nor this",
    "> not a quote",
    "a <b>tag</b>",
    "AT&T &amp;",
    "~x~",
    "one\n- two\n=== three",
  ]) {
    const original = normalize({
      meta: {},
      blocks: [{ type: "paragraph", children: [{ type: "text", value }] }],
    });
    const out = serializeMarkdown(original, new Diagnostics());
    const reparsed = normalize(parseMarkdown(out, new Diagnostics()));
    expect(reparsed, `${JSON.stringify(value)} -> ${out}`).toEqual(original);
  }
});

test("Markdown list items that open with a nested list, or are empty, keep their markers", () => {
  for (const source of ["- - a\n- b\n", "1. - a\n2. b\n", "-\n- b\n", "- -\n- b\n"]) {
    const doc = normalize(parseMarkdown(source, new Diagnostics()));
    const out = serializeMarkdown(doc, new Diagnostics());
    expect(out).toBe(source);
    expect(normalize(parseMarkdown(out, new Diagnostics()))).toEqual(doc);
  }
});

test("a Markdown document that opens with a thematic break does not serialize into frontmatter", () => {
  const doc = normalize(parseMarkdown("***\n\nalpha\n\n---\n\n- beta\n", new Diagnostics()));
  const out = serializeMarkdown(doc, new Diagnostics());
  expect(out.startsWith("***")).toBe(true);
  expect(normalize(parseMarkdown(out, new Diagnostics()))).toEqual(doc);
});

// Upstream micromark-extension-frontmatter 2.0.0: an unclosed opening "---"
// fence breaks the block after it, so this list parses as a paragraph. This
// test documents the bug and starts failing once upstream fixes it; then
// delete it (and the "***" restriction in the property generators).
test.fails("upstream: a list after a leading '---' rule parses as a list", () => {
  const doc = normalize(parseMarkdown("---\n\n- a\n", new Diagnostics()));
  expect(doc.blocks.map((b) => b.type)).toEqual(["thematicBreak", "list"]);
});
