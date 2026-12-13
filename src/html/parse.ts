// html/parse.ts — standards-tolerant HTML parse via parse5 + linkedom (Milestone 5).

import { parse, serialize } from "parse5";
import { parseHTML } from "linkedom";

/**
 * Deepest element nesting kept from the parse5 tree. parse5's serializer is
 * recursive, so a document nested a few thousand levels deep would overflow
 * the stack before mapping (which flattens far shallower, at
 * `MAX_NESTING_DEPTH`) ever ran. Subtrees below this depth are replaced by
 * their text content.
 */
export const MAX_PARSE_DEPTH = 512;

/** The slice of parse5's default tree-adapter node shape this module touches. */
interface P5Node {
  nodeName: string;
  childNodes?: P5Node[];
  content?: P5Node;
  value?: string;
  parentNode?: P5Node | null;
}

/** Concatenated text of a subtree, in document order, without recursion. */
function subtreeText(root: P5Node): string {
  let out = "";
  const stack: P5Node[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.nodeName === "#text") {
      out += node.value ?? "";
      continue;
    }
    const kids = node.childNodes ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return out;
}

/** Replace every subtree deeper than `MAX_PARSE_DEPTH` with its text. */
function capTreeDepth(tree: P5Node): void {
  const stack: Array<[P5Node, number]> = [[tree, 0]];
  while (stack.length) {
    const [node, depth] = stack.pop()!;
    if (depth >= MAX_PARSE_DEPTH) {
      if (node.childNodes?.length) {
        const value = subtreeText(node);
        node.childNodes = value ? [{ nodeName: "#text", value, parentNode: node }] : [];
      }
      if (node.content) node.content.childNodes = [];
      continue;
    }
    for (const child of node.childNodes ?? []) stack.push([child, depth + 1]);
    if (node.content) stack.push([node.content, depth + 1]);
  }
}

/**
 * Source nesting beyond which HTML is not parsed at all. parse5's tree
 * builder rescans its open-element stack for many start tags, so its cost is
 * quadratic in nesting depth (10,000 nested `<div>`s took ~0.4 s, 20,000
 * nested `<div><blockquote>` pairs ~6 s). Real documents stay far below this.
 */
export const MAX_SOURCE_DEPTH = 4096;

const VOID_OR_OPTIONAL_END = new Set([
  // Void elements never nest.
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
  // Elements whose end tag is optional are routinely left open; counting them
  // would turn a long flat list or table into a false "deep" verdict.
  "p",
  "li",
  "dt",
  "dd",
  "tr",
  "td",
  "th",
  "thead",
  "tbody",
  "tfoot",
  "option",
  "optgroup",
  "rb",
  "rt",
  "rp",
  "colgroup",
  "caption",
  "html",
  "head",
  "body",
]);

/**
 * Cheap O(n) estimate of the deepest element nesting in an HTML source: start
 * tags push, end tags pop, void and optional-end elements are ignored. It is
 * an estimate (no tokenizer states), used only to refuse pathological input
 * before parse5 sees it.
 */
export function estimatedHtmlDepth(source: string): number {
  const tag = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)[^>]*?(\/?)>/g;
  let depth = 0;
  let max = 0;
  let match: RegExpExecArray | null;
  while ((match = tag.exec(source))) {
    const name = match[2]!.toLowerCase();
    if (VOID_OR_OPTIONAL_END.has(name)) continue;
    if (match[1]) depth = Math.max(0, depth - 1);
    else if (!match[3]) {
      depth++;
      if (depth > max) max = depth;
    }
  }
  return max;
}

/** Parse HTML into a linkedom Document (WHATWG-tolerant via parse5). */
export function parseHtml(source: string): Document {
  const normalized = source.replace(/\r\n?/g, "\n");
  const tree = parse(normalized);
  capTreeDepth(tree as unknown as P5Node);
  const html = serialize(tree);
  const { document } = parseHTML(html);
  return document as Document;
}
