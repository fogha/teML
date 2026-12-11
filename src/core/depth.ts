// core/depth.ts — AST nesting cap applied during normalization, so every
// frontend (and every programmatic AST) reaches the recursive layout and
// render passes with bounded depth. Frontends cap earlier where they can
// (HTML mapping, the Markdown/TeML pre-scans); this is the backstop.

import type { Block, Inline } from "./ast.js";
import type { Diagnostics } from "./diagnostics.js";
import { MAX_NESTING_DEPTH } from "./limits.js";

type Node = Block | Inline;

/** Direct child nodes of any AST node. Table cells and list items count as one
 * level, matching how layout recurses into them. */
function childNodes(node: Node): Node[] {
  switch (node.type) {
    case "list":
      return node.items.flatMap((item) => item.blocks);
    case "table":
      return node.rows.flatMap((row) => row.cells.flat());
    case "definitionList":
      return node.items.flatMap((item) => [...item.term, ...item.definitions.flat()]);
    default:
      return "children" in node ? (node.children as Node[]) : [];
  }
}

/** Iterative depth probe: true when any path is deeper than `max` levels. */
function deeperThan(blocks: readonly Block[], max: number): boolean {
  const stack: { node: Node; depth: number }[] = blocks.map((node) => ({ node, depth: 1 }));
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    if (depth > max) return true;
    for (const child of childNodes(node)) stack.push({ node: child, depth: depth + 1 });
  }
  return false;
}

/** Plain text of a subtree without recursion (the subtree may be very deep). */
function plainText(root: Node): string {
  const parts: string[] = [];
  const stack: Node[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === "text" || node.type === "code" || node.type === "codeBlock") {
      parts.push(node.value);
    } else if (node.type === "footnoteRef") {
      parts.push(`[${node.id}]`);
    } else {
      const children = childNodes(node);
      if (node.type !== "paragraph" && node.type !== "heading" && children.length) parts.push(" ");
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
    }
  }
  return parts.join("").replace(/\s+/g, " ").trim();
}

function capInlines(nodes: Inline[], depth: number): Inline[] {
  return nodes.map((node) => {
    if (!("children" in node)) return node;
    if (depth >= MAX_NESTING_DEPTH) return { type: "text", value: plainText(node) };
    return { ...node, children: capInlines(node.children, depth + 1) };
  });
}

function capBlock(block: Block, depth: number): Block {
  const children = childNodes(block);
  if (depth >= MAX_NESTING_DEPTH && children.length) {
    const value = plainText(block);
    return { type: "paragraph", children: value ? [{ type: "text", value }] : [] };
  }
  const next = depth + 1;
  switch (block.type) {
    case "heading":
    case "paragraph":
      return { ...block, children: capInlines(block.children, next) };
    case "quote":
    case "container":
    case "footnoteDefinition":
      return { ...block, children: capBlocks(block.children, next) };
    case "list":
      return {
        ...block,
        items: block.items.map((item) => ({ ...item, blocks: capBlocks(item.blocks, next) })),
      };
    case "table":
      return {
        ...block,
        rows: block.rows.map((row) => ({
          ...row,
          cells: row.cells.map((cell) => capInlines(cell, next)),
        })),
      };
    case "definitionList":
      return {
        ...block,
        items: block.items.map((item) => ({
          term: capInlines(item.term, next),
          definitions: item.definitions.map((def) => capBlocks(def, next)),
        })),
      };
    default:
      return block;
  }
}

function capBlocks(blocks: Block[], depth: number): Block[] {
  return blocks.map((block) => capBlock(block, depth));
}

/**
 * Flatten anything nested deeper than MAX_NESTING_DEPTH into plain-text
 * paragraphs. Returns the input unchanged (same array) when it is within the
 * cap, which is the overwhelmingly common case.
 */
export function capNestingDepth(blocks: Block[], diags?: Diagnostics): Block[] {
  if (!deeperThan(blocks, MAX_NESTING_DEPTH)) return blocks;
  diags?.warnOnce(
    "nesting-too-deep",
    `document nests more than ${MAX_NESTING_DEPTH} levels deep; deeper content was flattened to plain text`,
  );
  return capBlocks(blocks, 1);
}
