// markdown/parse.ts — CommonMark + GFM frontend (no TeML directives).
// YAML frontmatter is recognized so it never renders as a rule plus text; its
// metadata (title, theme, roles, …) is applied exactly as in TeML.

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkFrontmatter from "remark-frontmatter";
import type { Root } from "mdast";
import { Diagnostics } from "../core/diagnostics.js";
import type { TDoc } from "../core/ast.js";
import { guardedParse, literalDoc } from "../core/limits.js";
import { mdastToTDoc, type ParseContext } from "../teml/mdast-to-tdoc.js";

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkFrontmatter, ["yaml"]);

function literalRoot(source: string): Root {
  return { type: "root", children: [{ type: "code", lang: null, meta: null, value: source }] };
}

/** Parse Markdown source to mdast (no TeML extensions). Hostile input shapes
 * degrade to a literal code node; pass `diags` to learn why. */
export function parseMarkdownToMdast(source: string, diags?: Diagnostics): Root {
  return guardedParse(
    source,
    diags,
    (normalized) => processor.parse(normalized) as Root,
    literalRoot,
  );
}

export function parseMarkdown(
  source: string,
  diags: Diagnostics = new Diagnostics(),
  ctx: ParseContext = {},
): TDoc {
  return guardedParse(
    source,
    diags,
    (normalized) => mdastToTDoc(processor.parse(normalized) as Root, diags, ctx),
    literalDoc,
  );
}
