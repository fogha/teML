// layout/layout.ts — the heart. AST → styled lines. Blocks stack vertically
// with exactly one blank line between top-level blocks (policy: only
// layoutDocument inserts blanks). Every block degrades under ascii/narrow.

import {
  inlineText,
  buildFootnoteIndex,
  footnoteAppendixOrder,
  footnoteNumber,
} from "../core/index.js";
import type { Block, TDoc } from "../core/index.js";
import type { Capabilities } from "../terminal/capabilities.js";
import { decoration, mergeStyle, resolveRole } from "../terminal/theme.js";
import { cellWidth, padEnd, truncateToWidth, type MeasureOpts } from "./measure.js";
import type { Line, Span } from "../render/styledLine.js";
import { lineWidth, padLine } from "../render/styledLine.js";
import { wrapSpans } from "./wrap.js";
import { inlineToSpans } from "./inline.js";
import { layoutTable } from "./table.js";
import {
  layoutDetails,
  layoutEvent,
  layoutFigure,
  layoutGrid,
  layoutRow,
  layoutMetric,
  layoutProgress,
} from "./dashboard.js";
import {
  layoutButton,
  layoutCheckbox,
  layoutInput,
  layoutRadio,
  layoutTextarea,
} from "./interactive.js";
import { collectWidgetHits, visualHeight } from "./hits.js";
import { renderCanvas } from "./canvas-render.js";
import { isAlertContainer } from "../teml/directives.js";
import type { LayoutOpts } from "./opts.js";
import { layoutScroll } from "./scroll.js";

export type { LayoutOpts } from "./opts.js";

const B = {
  u: { tl: "┌", tr: "┐", bl: "└", br: "┘", h: "─", v: "│" },
  a: { tl: "+", tr: "+", bl: "+", br: "+", h: "-", v: "|" },
};

function measureOpts(opts: LayoutOpts): MeasureOpts {
  return { ambiguousWide: opts.caps.ambiguousWide };
}

function borders(caps: Capabilities) {
  return caps.unicode ? B.u : B.a;
}

export { inlineToSpans };

function semanticStart(opts: LayoutOpts): number {
  return opts.regions?.headings.length ?? 0;
}

function shiftSemanticRows(opts: LayoutOpts, startIndex: number, rowOffset: number): void {
  if (!opts.regions || rowOffset === 0) return;
  for (let i = startIndex; i < opts.regions.headings.length; i++) {
    opts.regions.headings[i]!.row += rowOffset;
  }
}

/**
 * Every box-drawing, block, and geometric glyph layout uses for decoration
 * (U+2500–U+25FF, "•", "…") is East Asian Width "Ambiguous". When the terminal
 * renders those as two cells, layout's one-glyph-per-cell decoration math
 * (rules, borders, bars, gutters) would produce lines twice the target width,
 * so decorations degrade to their ASCII forms instead. Applied at both layout
 * entry points; nested calls see the already-degraded caps and skip the copy.
 */
function decorationSafe(opts: LayoutOpts): LayoutOpts {
  if (!opts.caps.unicode || !opts.caps.ambiguousWide) return opts;
  return { ...opts, caps: { ...opts.caps, unicode: false } };
}

// ---- blocks → lines -------------------------------------------------------

export function layoutBlock(b: Block, rawOpts: LayoutOpts, indent = 0): Line[] {
  const opts = decorationSafe(rawOpts);
  const { width, theme, caps, diags } = opts;
  const m = measureOpts(opts);
  switch (b.type) {
    case "paragraph":
      return wrapSpans(inlineToSpans(b.children, opts), Math.max(1, width - indent), m);

    case "heading": {
      opts.regions?.headings.push({
        id: `heading-${opts.regions.headings.length + 1}`,
        level: b.level,
        row: 0,
        text: inlineText(b.children),
      });
      const role = `heading${b.level}` as const;
      const style = resolveRole(theme, role, diags);
      const raw = inlineText(b.children);
      const label = b.level === 1 ? raw.toUpperCase() : raw;
      const lines = wrapSpans([{ text: label, style }], Math.max(1, width - indent), m);
      const ruleCh = caps.unicode ? (b.level === 1 ? "═" : "─") : b.level === 1 ? "=" : "-";
      if (b.level <= 2) {
        lines.push([
          { text: " ".repeat(indent), style: {} },
          {
            text: ruleCh.repeat(Math.max(1, width - indent)),
            style: resolveRole(theme, "border", diags),
          },
        ]);
      }
      return lines.map((line) =>
        indent > 0 ? [{ text: " ".repeat(indent), style: {} }, ...line] : line,
      );
    }

    case "thematicBreak":
      return [
        [
          { text: " ".repeat(indent), style: {} },
          {
            text: (caps.unicode ? "─" : "-").repeat(Math.max(1, width - indent)),
            style: resolveRole(theme, "border", diags),
          },
        ],
      ];

    case "list":
      return layoutList(b, opts, indent);

    case "quote": {
      const gutter = caps.unicode ? "▎ " : "> ";
      const gutterW = cellWidth(gutter, m);
      const inner = layoutBlocks(
        b.children,
        { ...opts, width: Math.max(1, width - indent - gutterW) },
        true,
        0,
      );
      const gutterStyle = resolveRole(theme, "muted", diags);
      return inner.map((line) => [
        { text: " ".repeat(indent), style: {} },
        { text: gutter, style: gutterStyle },
        ...line.map((s) => ({ ...s, style: { ...gutterStyle, ...s.style } })),
      ]);
    }

    case "codeBlock": {
      const style = resolveRole(theme, "codeBlock", diags);
      const muted = resolveRole(theme, "muted", diags);
      const lines: Line[] = [];
      const codePad = " ";
      const codePadW = cellWidth(codePad, m);
      const innerW = Math.max(1, width - indent - codePadW);

      if (b.language) {
        const lang = b.language;
        const langW = cellWidth(lang, m);
        const padW = Math.max(codePadW, innerW - langW);
        lines.push([
          { text: " ".repeat(indent), style: {} },
          { text: codePad + " ".repeat(Math.max(0, padW - codePadW)), style: {} },
          { text: lang, style: muted },
        ]);
      } else {
        lines.push([{ text: " ".repeat(indent) + codePad, style: {} }]);
      }

      for (const src of b.value.split("\n")) {
        const body = codePad + src;
        if (opts.wrapCode) {
          const codeSpans: Span[] = [{ text: body, style }];
          const wrapped = wrapSpans(codeSpans, innerW, m);
          for (const wl of wrapped) {
            lines.push([{ text: " ".repeat(indent), style: {} }, ...wl]);
          }
        } else if (cellWidth(body, m) > innerW) {
          diags.warn("code-truncated", `code line truncated at width ${width}`);
          lines.push([
            { text: " ".repeat(indent), style: {} },
            { text: truncateToWidth(body, innerW, "…", m), style },
          ]);
        } else {
          lines.push([
            { text: " ".repeat(indent), style: {} },
            { text: body, style },
          ]);
        }
      }

      lines.push([{ text: " ".repeat(indent) + codePad, style: {} }]);
      return lines;
    }

    case "container":
      return layoutContainer(b, opts, indent);

    case "leaf":
      return layoutLeaf(b, opts, indent);

    case "table":
      return layoutTable(b, opts, indent);

    case "definitionList":
      return layoutDefinitionList(b, opts, indent);

    case "footnoteDefinition":
      return [];
  }
}

function taskMarker(checked: boolean, caps: Capabilities): string {
  if (caps.unicode) return checked ? "☑ " : "☐ ";
  return checked ? "[x] " : "[ ] ";
}

function layoutDefinitionList(
  b: Extract<Block, { type: "definitionList" }>,
  opts: LayoutOpts,
  indent: number,
): Line[] {
  const { width } = opts;
  const m = measureOpts(opts);
  const lines: Line[] = [];
  const termStyle = mergeStyle({}, { bold: true });

  for (const item of b.items) {
    const termSpans = inlineToSpans(item.term, opts, termStyle);
    lines.push(
      ...wrapSpans(termSpans, Math.max(1, width - indent), m).map((line) =>
        indent > 0 ? [{ text: " ".repeat(indent), style: {} }, ...line] : line,
      ),
    );
    const defIndent = indent + 2;
    for (const def of item.definitions) {
      const rowOffset = visualHeight(lines);
      const regionStart = semanticStart(opts);
      const definitionLines = layoutBlocks(
        def,
        { ...opts, width: Math.max(1, width - 2) },
        true,
        defIndent,
      );
      shiftSemanticRows(opts, regionStart, rowOffset);
      lines.push(...definitionLines);
    }
  }
  return lines;
}

function layoutList(b: Extract<Block, { type: "list" }>, opts: LayoutOpts, indent: number): Line[] {
  const { width, theme, caps, diags } = opts;
  const m = measureOpts(opts);
  const lines: Line[] = [];
  b.items.forEach((item, i) => {
    let marker: string;
    if (item.checked === true || item.checked === false) {
      marker = taskMarker(item.checked, caps);
    } else {
      marker = b.ordered ? `${b.start + i}. ` : caps.unicode ? "• " : "* ";
    }
    const markerW = cellWidth(marker, m);
    const baseIndent = indent;
    const contentW = Math.max(1, width - baseIndent - markerW);

    item.blocks.forEach((block, bi) => {
      if (block.type === "list") {
        const rowOffset = visualHeight(lines);
        const regionStart = semanticStart(opts);
        const nested = layoutList(block, opts, baseIndent + markerW);
        shiftSemanticRows(opts, regionStart, rowOffset);
        lines.push(...nested);
        return;
      }
      const rowOffset = visualHeight(lines);
      const regionStart = semanticStart(opts);
      const inner = layoutBlock(block, { ...opts, width: contentW }, 0);
      shiftSemanticRows(opts, regionStart, rowOffset);
      inner.forEach((line, j) => {
        const showMarker = bi === 0 && j === 0;
        const prefix: Span = {
          text: showMarker ? marker : " ".repeat(markerW),
          style: resolveRole(theme, "listMarker", diags),
        };
        lines.push([{ text: " ".repeat(baseIndent), style: {} }, prefix, ...line]);
      });
    });
  });
  return lines;
}

function layoutContainer(
  b: Extract<Block, { type: "container" }>,
  opts: LayoutOpts,
  indent: number,
): Line[] {
  const { width, theme, caps, diags } = opts;
  const m = measureOpts(opts);
  if (b.name === "card") return layoutCard(b, opts, indent);
  if (b.name === "grid" || b.name === "row") {
    return (b.name === "grid" ? layoutGrid : layoutRow)(
      b,
      opts,
      indent,
      layoutBlock,
      () => semanticStart(opts),
      (start, offset) => shiftSemanticRows(opts, start, offset),
    );
  }
  if (b.name === "details") return layoutDetails(b, opts, indent, layoutBlocks);
  if (b.name === "figure") return layoutFigure(b, opts, indent, layoutBlocks);
  if (b.name === "radio") return layoutRadio(b, opts, indent);
  if (b.name === "form") return layoutForm(b, opts, indent);
  if (b.name === "scroll") return layoutScroll(b, opts, indent, layoutBlocks);

  const dec = decoration(theme, b.name);
  if (dec && isAlertContainer(b.name)) {
    const roleStyle = resolveRole(theme, b.name, diags);
    const gutter = (caps.unicode ? dec.gutterUnicode : dec.gutterAscii) + " ";
    const gutterW = cellWidth(gutter, m);
    const label = caps.unicode ? dec.labelUnicode : dec.labelAscii;
    const title = b.attrs.title;
    const headerText = title ? `${label}: ${title}` : label;
    const regionStart = semanticStart(opts);
    const inner = layoutBlocks(
      b.children,
      { ...opts, width: Math.max(1, width - indent - gutterW) },
      true,
      0,
    );
    const headerSpans: Span[] = [
      { text: gutter, style: roleStyle },
      { text: headerText, style: roleStyle },
    ];
    const headerLines = wrapSpans(headerSpans, Math.max(1, width - indent), m);
    const out: Line[] = headerLines.map((line) => [
      { text: " ".repeat(indent), style: {} },
      ...line,
    ]);
    shiftSemanticRows(opts, regionStart, visualHeight(headerLines));
    for (const line of inner) {
      out.push([
        { text: " ".repeat(indent), style: {} },
        { text: gutter, style: roleStyle },
        ...line,
      ]);
    }
    return out;
  }
  const regionStart = semanticStart(opts);
  const inner = layoutBlocks(b.children, opts, true, indent);
  shiftSemanticRows(opts, regionStart, 1);
  return [
    [
      { text: " ".repeat(indent), style: {} },
      { text: `[${b.name}]`, style: resolveRole(theme, "muted", diags) },
    ],
    ...inner,
  ];
}

function layoutForm(
  b: Extract<Block, { type: "container" }>,
  opts: LayoutOpts,
  indent: number,
): Line[] {
  const { width, theme, caps, diags } = opts;
  const m = measureOpts(opts);
  const muted = resolveRole(theme, "muted", diags);
  const label = b.attrs.label?.trim() || b.attrs.id?.trim() || "";
  const header = `${caps.unicode ? "▸" : ">"}${label ? ` ${label}` : ""}`;
  const ruleCh = caps.unicode ? "─" : "-";
  const headerW = cellWidth(header, m);
  const line: Line = [
    { text: " ".repeat(indent), style: {} },
    { text: header, style: muted },
  ];
  // Pad the rule to the group width, but never let a long label swallow it.
  const rule = Math.max(0, width - indent - headerW - 1);
  if (rule > 0) line.push({ text: ` ${ruleCh.repeat(rule)}`, style: muted });
  return [
    line,
    ...layoutBlocks(
      b.children,
      { ...opts, width: Math.max(1, width - indent - 2) },
      true,
      indent + 2,
    ),
  ];
}

function layoutCard(
  b: Extract<Block, { type: "container" }>,
  opts: LayoutOpts,
  indent: number,
): Line[] {
  const { width, theme, caps, diags } = opts;
  const m = measureOpts(opts);
  const bd = borders(caps);
  const borderStyle = resolveRole(theme, "border", diags);
  const outerW = Math.max(1, width - indent);
  const innerWidth = Math.max(1, outerW - 4);
  const regionStart = semanticStart(opts);
  const inner = layoutBlocks(b.children, { ...opts, width: innerWidth }, true, 0);
  shiftSemanticRows(opts, regionStart, 1);

  // Reserve "┌─" (2) + "┐" (1) so the title itself is truncated instead of
  // letting topFill clamp to 0 while an oversized title still overflows outerW.
  const maxTitleW = Math.max(0, outerW - 3);
  const rawTitle = b.attrs.title ? ` ${b.attrs.title} ` : "";
  const title =
    cellWidth(rawTitle, m) > maxTitleW ? truncateToWidth(rawTitle, maxTitleW, "…", m) : rawTitle;
  const titleW = cellWidth(title, m);
  const topFill = Math.max(0, outerW - 2 - 1 - titleW);
  const top: Line = title
    ? [
        { text: " ".repeat(indent), style: {} },
        { text: bd.tl + bd.h, style: borderStyle },
        { text: title, style: resolveRole(theme, "cardTitle", diags) },
        { text: bd.h.repeat(topFill) + bd.tr, style: borderStyle },
      ]
    : [
        { text: " ".repeat(indent), style: {} },
        { text: bd.tl + bd.h.repeat(Math.max(0, outerW - 2)) + bd.tr, style: borderStyle },
      ];

  const rows: Line[] = inner.map((line) => {
    let content = line;
    let lw = lineWidth(content, m);
    if (lw > innerWidth) {
      const plain = content.map((s) => s.text).join("");
      content = [
        { text: truncateToWidth(plain, innerWidth, "…", m), style: content[0]?.style ?? {} },
      ];
      lw = lineWidth(content, m);
    }
    const pad = Math.max(0, innerWidth - lw);
    return [
      { text: " ".repeat(indent), style: {} },
      { text: bd.v + " ", style: borderStyle },
      ...content,
      { text: " ".repeat(pad), style: {} },
      { text: " " + bd.v, style: borderStyle },
    ];
  });
  const bottom: Line = [
    { text: " ".repeat(indent), style: {} },
    { text: bd.bl + bd.h.repeat(Math.max(0, outerW - 2)) + bd.br, style: borderStyle },
  ];
  return [top, ...rows, bottom];
}

function layoutLeaf(b: Extract<Block, { type: "leaf" }>, opts: LayoutOpts, indent: number): Line[] {
  const { width, theme, diags } = opts;
  const m = measureOpts(opts);
  const pad = " ".repeat(indent);
  const innerW = Math.max(1, width - indent);
  switch (b.name) {
    case "kv": {
      const entries = Object.entries(b.attrs);
      const keyW = Math.max(0, ...entries.map(([k]) => cellWidth(k, m)));
      return entries.map(([k, v]) => {
        // Keys are measured in terminal cells, so they have to be padded in
        // cells too — String.padEnd counts UTF-16 units and misaligns any key
        // containing wide or multi-unit graphemes.
        const key = padEnd(k, keyW + 2, m);
        const row = pad + key + v;
        if (cellWidth(row, m) > innerW) {
          return [
            {
              text: truncateToWidth(row, innerW, "…", m),
              style: resolveRole(theme, "muted", diags),
            },
          ];
        }
        return [
          { text: pad, style: {} },
          { text: key, style: resolveRole(theme, "muted", diags) },
          { text: v, style: {} },
        ];
      });
    }
    case "image": {
      const label = `[Image: ${b.attrs.alt ?? b.attrs.src ?? "image"}]`;
      return [
        [
          { text: pad, style: {} },
          {
            text: truncateToWidth(label, innerW, "…", m),
            style: resolveRole(theme, "muted", diags),
          },
        ],
      ];
    }
    case "canvas": {
      const surface = opts.canvas?.get(b.attrs.id?.trim() ?? "");
      if (surface) return renderCanvas(surface, innerW, opts.caps);
      return [
        [
          { text: pad, style: {} },
          {
            text: truncateToWidth(
              `[Canvas: ${b.attrs.label ?? b.attrs.id ?? "canvas"}]`,
              innerW,
              "…",
              m,
            ),
            style: resolveRole(theme, "muted", diags),
          },
        ],
      ];
    }
    case "metric":
      return layoutMetric(b, opts, indent);
    case "progress":
      return layoutProgress(b, opts, indent);
    case "event":
      return layoutEvent(b, opts, indent);
    case "button":
      return layoutButton(b, opts, indent);
    case "input":
      return layoutInput(b, opts, indent);
    case "checkbox":
      return layoutCheckbox(b, opts, indent);
    case "textarea":
      return layoutTextarea(b, opts, indent);
    case "option":
      return [
        [
          { text: pad, style: {} },
          {
            text: `( ) ${b.attrs.label ?? b.attrs.value ?? "option"}`,
            style: resolveRole(theme, "muted", diags),
          },
        ],
      ];
    case "break":
      return [[]];
    default:
      opts.diags.warn("unknown-directive", `unknown leaf directive ::${b.name}`);
      return [
        [
          { text: pad, style: {} },
          { text: `[${b.name}]`, style: resolveRole(theme, "muted", diags) },
        ],
      ];
  }
}

/**
 * The footnote appendix exactly as layoutDocument appends it (including the
 * separating blank line when content precedes it). Exported so incremental
 * layout (interactive/layout-cache.ts) can rebuild the static suffix without
 * laying out the whole document a second time. Requires `opts.footnotes`.
 */
export function layoutFootnoteSuffix(opts: LayoutOpts, afterContent: boolean): Line[] {
  const appendix = layoutFootnoteAppendix(decorationSafe(opts));
  if (appendix.length === 0) return [];
  return afterContent ? [[], ...appendix] : appendix;
}

function layoutFootnoteAppendix(opts: LayoutOpts): Line[] {
  const index = opts.footnotes;
  if (!index || index.order.size === 0) return [];

  const { width, theme, caps, diags } = opts;
  const borderStyle = resolveRole(theme, "border", diags);
  const muted = resolveRole(theme, "muted", diags);
  const ruleCh = caps.unicode ? "─" : "-";
  const lines: Line[] = [
    [{ text: ruleCh.repeat(Math.max(1, width)), style: borderStyle }],
    [{ text: "Footnotes", style: mergeStyle(muted, { bold: true }) }],
    [],
  ];

  for (const id of footnoteAppendixOrder(index)) {
    const num = footnoteNumber(index, id)!;
    const def = index.definitions.get(id);
    if (!def) continue;
    lines.push(
      clampFootnoteLine([{ text: `${num}. [${id}]`, style: muted }], width, 0, measureOpts(opts)),
    );
    for (const line of layoutBlocks(
      def.children,
      { ...opts, width: Math.max(1, width - 4) },
      true,
      4,
    )) {
      lines.push(clampFootnoteLine(line, width, 0, measureOpts(opts)));
    }
    lines.push([]);
  }
  if (lines[lines.length - 1]?.length === 0) lines.pop();
  return lines;
}

function clampFootnoteLine(line: Line, outerW: number, indent: number, m: MeasureOpts): Line {
  const w = lineWidth(line, m);
  const max = Math.max(1, outerW);
  if (w <= max) return line;
  const plain = line.map((s) => s.text).join("");
  const style = line.find((s) => s.text.trim())?.style ?? {};
  return [
    { text: " ".repeat(indent), style: {} },
    { text: truncateToWidth(plain, max - indent, "…", m), style },
  ];
}

function layoutBlocks(
  blocks: Block[],
  opts: LayoutOpts,
  blankBetween: boolean,
  indent = 0,
): Line[] {
  const out: Line[] = [];
  let visualRow = 0;
  blocks.forEach((b, i) => {
    if (i > 0 && blankBetween) {
      out.push([]);
      visualRow += 1;
    }
    const regionStart = semanticStart(opts);
    const lines = layoutBlock(b, opts, indent);
    shiftSemanticRows(opts, regionStart, visualRow);
    out.push(...lines);
    visualRow += visualHeight(lines);
  });
  return out;
}

export function layoutDocument(docNode: TDoc, opts: LayoutOpts): Line[] {
  const footnotes = buildFootnoteIndex(docNode.blocks, opts.diags);
  const layoutOpts: LayoutOpts = { ...decorationSafe(opts), footnotes };
  const visible = docNode.blocks.filter((b) => b.type !== "footnoteDefinition");
  const out: Line[] = [];
  let visualRow = 0;
  visible.forEach((b, i) => {
    if (i > 0) {
      out.push([]);
      visualRow += 1;
    }
    const regionStart = semanticStart(layoutOpts);
    const lines = layoutBlock(b, layoutOpts, 0);
    shiftSemanticRows(layoutOpts, regionStart, visualRow);
    out.push(...lines);
    visualRow += visualHeight(lines);
  });
  out.push(...layoutFootnoteSuffix(layoutOpts, out.length > 0));
  if (layoutOpts.hits) {
    layoutOpts.hits.splice(
      0,
      layoutOpts.hits.length,
      ...collectWidgetHits(out, { ambiguousWide: layoutOpts.caps.ambiguousWide }),
    );
  }
  return out;
}

export { padLine };
