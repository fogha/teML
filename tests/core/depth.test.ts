import { describe, expect, test } from "vitest";
import type { Block, Inline } from "../../src/core/ast.js";
import { inlineText } from "../../src/core/ast.js";
import { capNestingDepth } from "../../src/core/depth.js";
import { Diagnostics } from "../../src/core/diagnostics.js";
import { MAX_NESTING_DEPTH } from "../../src/core/limits.js";
import { normalize } from "../../src/core/normalize.js";

function nestedQuotes(depth: number, leaf = "bottom"): Block {
  let block: Block = { type: "paragraph", children: [{ type: "text", value: leaf }] };
  for (let i = 0; i < depth; i++) block = { type: "quote", children: [block] };
  return block;
}

function depthOf(block: Block): number {
  let depth = 1;
  let node: Block | undefined = block;
  while (node?.type === "quote") {
    depth++;
    node = node.children[0];
  }
  return depth;
}

describe("capNestingDepth", () => {
  test("leaves shallow trees untouched (same array)", () => {
    const blocks = [nestedQuotes(5)];
    expect(capNestingDepth(blocks, new Diagnostics())).toBe(blocks);
  });

  test("flattens subtrees past the cap to text and warns once", () => {
    const diags = new Diagnostics();
    const [capped] = capNestingDepth([nestedQuotes(10_000)], diags);
    expect(depthOf(capped!)).toBeLessThanOrEqual(MAX_NESTING_DEPTH + 1);
    expect(diags.all().filter((d) => d.code === "nesting-too-deep")).toHaveLength(1);
    expect(JSON.stringify(capped)).toContain("bottom");
  });

  test("normalize applies the cap to programmatic ASTs", () => {
    const diags = new Diagnostics();
    const doc = normalize({ meta: {}, blocks: [nestedQuotes(5_000)] }, diags);
    expect(depthOf(doc.blocks[0]!)).toBeLessThanOrEqual(MAX_NESTING_DEPTH + 1);
    expect(diags.has("nesting-too-deep")).toBe(true);
  });

  test("deep inline nesting is flattened too", () => {
    let inline: Inline = { type: "text", value: "core" };
    for (let i = 0; i < 5_000; i++) inline = { type: "bold", children: [inline] };
    const [capped] = capNestingDepth(
      [{ type: "paragraph", children: [inline] }],
      new Diagnostics(),
    );
    if (capped?.type !== "paragraph") throw new Error("expected paragraph");
    expect(inlineText(capped.children)).toBe("core");
  });
});
