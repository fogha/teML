import { buildFootnoteIndex, type Block, type TDoc } from "../core/index.js";
import { collectWidgetHits, type WidgetHit } from "../layout/hits.js";
import { layoutBlock, layoutFootnoteSuffix } from "../layout/layout.js";
import type { LayoutOpts } from "../layout/opts.js";
import { physicalLines } from "../render/screen.js";
import type { Line } from "../render/styledLine.js";
import {
  isFocusableContainer,
  isFocusableLeaf,
  isMutationContainer,
  isUpdatableLeaf,
} from "../teml/directives.js";

/** One independently re-laid-out segment of the document. Usually a whole
 * top-level block; a top-level `:::form` is split into its header and one
 * segment per child, because form layout is exactly "header line, then each
 * child laid out alone at indent 2 with blank lines between" — so typing into
 * a form that wraps the whole page relays one field, not the whole form. */
type BlockRecord = {
  block: Block;
  /** Indent and width reduction the parent layout applies to this segment. */
  indent: number;
  widthInset: number;
  rawStart: number;
  rawLength: number;
  physicalStart: number;
  physicalLength: number;
};

/** Containers whose layout decomposes into independently cached children. */
function isSegmentedContainer(block: Block): block is Extract<Block, { type: "container" }> {
  return block.type === "container" && block.name === "form";
}

function collectWidgetIds(block: Block, out: string[]): void {
  switch (block.type) {
    case "leaf": {
      // Canvas leaves are registered so a drawing batch relays only its block.
      if (!isFocusableLeaf(block.name) && !isUpdatableLeaf(block.name) && block.name !== "canvas")
        return;
      const id = block.attrs.id?.trim();
      if (id) out.push(id);
      return;
    }
    case "list":
      for (const item of block.items) {
        for (const child of item.blocks) collectWidgetIds(child, out);
      }
      return;
    case "quote":
    case "footnoteDefinition":
      for (const child of block.children) collectWidgetIds(child, out);
      return;
    case "container": {
      if (isFocusableContainer(block.name) || isMutationContainer(block.name)) {
        const id = block.attrs.id?.trim();
        if (id) out.push(id);
      }
      // Descendants of focusable containers (e.g. a canvas or field inside a
      // scroll region) belong to the same segment, so register them too.
      for (const child of block.children) collectWidgetIds(child, out);
      return;
    }
    case "definitionList":
      for (const item of block.items) {
        for (const definition of item.definitions) {
          for (const child of definition) collectWidgetIds(child, out);
        }
      }
      return;
    default:
      return;
  }
}

/**
 * Caches the laid-out document while allowing the segment (see BlockRecord)
 * that contains an edited/focused widget or canvas to be replaced. Static
 * blocks are never laid out again, so a viewport frame for a long document
 * costs roughly the visible row count rather than the document row count.
 */
export class InteractiveLayoutCache {
  private doc: TDoc;
  private records: BlockRecord[] = [];
  /** Segment indexes holding each id. Canvas ids live in their own namespace
   * and may coincide with a widget id, so one id can map to several segments. */
  private blockByWidget = new Map<string, number[]>();
  private footnotes: ReturnType<typeof buildFootnoteIndex>;
  private raw: Line[] = [];
  private physical: Line[] = [];
  private widgetHits: WidgetHit[] = [];
  private focusedId: string | undefined;
  private cursorPos: number | undefined;
  private selectionActive: boolean | undefined;

  constructor(doc: TDoc, opts: LayoutOpts) {
    this.doc = doc;
    this.footnotes = buildFootnoteIndex(doc.blocks, opts.diags);
    this.rebuild(opts);
    this.rememberInteractiveOpts(opts);
  }

  rawLines(): Line[] {
    return this.raw;
  }

  physicalLines(): Line[] {
    return this.physical;
  }

  hits(): WidgetHit[] {
    return this.widgetHits;
  }

  update(opts: LayoutOpts, dirtyWidgetIds: ReadonlySet<string>): void {
    const effectiveDirty = new Set(dirtyWidgetIds);
    if (opts.focusedId !== this.focusedId) {
      if (this.focusedId) effectiveDirty.add(this.focusedId);
      if (opts.focusedId) effectiveDirty.add(opts.focusedId);
    } else if (
      opts.focusedId &&
      (opts.cursorPos !== this.cursorPos || opts.selectionActive !== this.selectionActive)
    ) {
      effectiveDirty.add(opts.focusedId);
    }
    if (effectiveDirty.size === 0) {
      this.rememberInteractiveOpts(opts);
      return;
    }
    const indexes = new Set<number>();
    for (const id of effectiveDirty) {
      const owners = this.blockByWidget.get(id);
      if (owners == null) {
        // A focusable inside a footnote appendix or another non-standard
        // layout location cannot be replaced as a visible top-level block.
        this.rebuild(opts);
        this.rememberInteractiveOpts(opts);
        return;
      }
      for (const index of owners) indexes.add(index);
    }

    for (const index of [...indexes].sort((a, b) => a - b)) {
      this.relayoutBlock(index, opts);
    }
    this.rememberInteractiveOpts(opts);
  }

  private rememberInteractiveOpts(opts: LayoutOpts): void {
    this.focusedId = opts.focusedId;
    this.cursorPos = opts.cursorPos;
    this.selectionActive = opts.selectionActive;
  }

  private rebuild(opts: LayoutOpts): void {
    this.records = [];
    this.blockByWidget.clear();
    this.raw = [];
    this.physical = [];

    const separator = (): void => {
      this.raw.push([]);
      this.physical.push([]);
    };
    const addSegment = (block: Block, indent: number, widthInset: number): void => {
      const index = this.records.length;
      const rawStart = this.raw.length;
      const physicalStart = this.physical.length;
      const rawLines = this.layoutSegment(block, indent, widthInset, opts);
      const physical = physicalLines(rawLines);
      this.raw.push(...rawLines);
      this.physical.push(...physical);
      this.records.push({
        block,
        indent,
        widthInset,
        rawStart,
        rawLength: rawLines.length,
        physicalStart,
        physicalLength: physical.length,
      });

      const ids: string[] = [];
      collectWidgetIds(block, ids);
      for (const id of ids) {
        const owners = this.blockByWidget.get(id);
        if (!owners) this.blockByWidget.set(id, [index]);
        else if (owners.at(-1) !== index) owners.push(index);
      }
    };

    const visible = this.doc.blocks.filter((block) => block.type !== "footnoteDefinition");
    for (let index = 0; index < visible.length; index++) {
      if (index > 0) separator();
      const block = visible[index]!;
      if (!isSegmentedContainer(block)) {
        addSegment(block, 0, 0);
        continue;
      }
      // Mirrors layoutForm at indent 0: the header alone (a childless copy
      // renders exactly that line), then each child at indent 2 in a width
      // reduced by 2, separated by blank lines.
      addSegment({ ...block, children: [] }, 0, 0);
      block.children.forEach((child, childIndex) => {
        if (childIndex > 0) separator();
        addSegment(child, 2, 2);
      });
    }

    // Footnote definitions are rendered as an appendix by layoutDocument.
    // Build that static suffix with the same function layoutDocument uses, so
    // it stays byte-identical without a second whole-document layout and
    // without becoming part of the incremental widget replacement model.
    if (this.footnotes.order.size > 0) {
      const suffix = layoutFootnoteSuffix(
        { ...opts, footnotes: this.footnotes, hits: undefined },
        this.raw.length > 0,
      );
      this.raw.push(...suffix);
      this.physical.push(...physicalLines(suffix));
    }

    this.widgetHits = collectWidgetHits(this.raw, {
      ambiguousWide: opts.caps.ambiguousWide,
    });
  }

  private layoutSegment(
    block: Block,
    indent: number,
    widthInset: number,
    opts: LayoutOpts,
  ): ReturnType<typeof layoutBlock> {
    const blockOpts: LayoutOpts = {
      ...opts,
      width: widthInset > 0 ? Math.max(1, opts.width - widthInset) : opts.width,
      footnotes: this.footnotes,
      hits: undefined,
    };
    return layoutBlock(block, blockOpts, indent);
  }

  private relayoutBlock(index: number, opts: LayoutOpts): void {
    const record = this.records[index]!;
    const nextRaw = this.layoutSegment(record.block, record.indent, record.widthInset, opts);
    const nextPhysical = physicalLines(nextRaw);
    const rawDelta = nextRaw.length - record.rawLength;
    const physicalDelta = nextPhysical.length - record.physicalLength;
    const oldPhysicalEnd = record.physicalStart + record.physicalLength;

    this.raw.splice(record.rawStart, record.rawLength, ...nextRaw);
    this.physical.splice(record.physicalStart, record.physicalLength, ...nextPhysical);

    this.widgetHits = this.widgetHits
      .filter((hit) => hit.row < record.physicalStart || hit.row >= oldPhysicalEnd)
      .map((hit) =>
        hit.row >= oldPhysicalEnd && physicalDelta !== 0
          ? { ...hit, row: hit.row + physicalDelta }
          : hit,
      );
    this.widgetHits.push(
      ...collectWidgetHits(nextRaw, { ambiguousWide: opts.caps.ambiguousWide }).map((hit) => ({
        ...hit,
        row: hit.row + record.physicalStart,
      })),
    );
    this.widgetHits.sort((a, b) => a.row - b.row || a.colStart - b.colStart);

    record.rawLength = nextRaw.length;
    record.physicalLength = nextPhysical.length;
    if (rawDelta !== 0 || physicalDelta !== 0) {
      for (let later = index + 1; later < this.records.length; later++) {
        this.records[later]!.rawStart += rawDelta;
        this.records[later]!.physicalStart += physicalDelta;
      }
    }
  }
}
