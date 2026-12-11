import { parseFragment } from "parse5";
// html/map.ts — DOM → TDoc semantic mapper (Milestone 5).

import type { Block, DefinitionItem, Inline, ListItem, Meta, TDoc } from "../core/ast.js";
import { inlineText } from "../core/ast.js";
import type { Diagnostics } from "../core/diagnostics.js";
import { sanitizeLabel, sanitizeText } from "../core/sanitize.js";
import { processHref, type SanitizeOpts } from "../core/href.js";
import { DIRECTIVE_REGISTRY } from "../teml/directives.js";
import {
  MAX_NESTING_DEPTH,
  MAX_TABLE_CELLS,
  MAX_TABLE_COLUMNS,
  tableTruncated,
} from "../core/limits.js";
import {
  findContainerRule,
  findSpanRole,
  titleFromSelectors,
  type Profile,
} from "./profiles/loader.js";

export type MapOptions = {
  profile?: Profile;
  sanitize?: SanitizeOpts;
  /** @internal AST nesting depth of the nodes being mapped. */
  depth?: number;
};

/** HTML's own ceilings for table cell spans (WHATWG tables processing model). */
const MAX_COLSPAN = 1000;
const MAX_ROWSPAN = 65534;

/** Options for mapping one AST level further down. */
function nested(opts: MapOptions): MapOptions {
  return { ...opts, depth: (opts.depth ?? 0) + 1 };
}

function tooDeep(opts: MapOptions): boolean {
  return (opts.depth ?? 0) >= MAX_NESTING_DEPTH;
}

function warnTooDeep(diags: Diagnostics): void {
  diags.warnOnce(
    "nesting-too-deep",
    `HTML nests more than ${MAX_NESTING_DEPTH} levels deep; deeper content was flattened to plain text`,
  );
}

/** Plain text of nodes, used once the nesting cap is reached. linkedom stores
 * the tree as a flat linked list, so textContent does not recurse per level. */
function flattenedText(nodes: Node[]): string {
  return sanitizeText(collapseWhitespace(nodes.map((n) => n.textContent ?? "").join(" "))).trim();
}

/** Parse a table span attribute, clamped to [1, max] like the HTML spec. */
function spanAttr(raw: string | undefined, max: number): number {
  const n = parseInt(raw ?? "1", 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, max);
}

const VOID = new Set(["br", "hr", "img", "meta", "link"]);
const BLOCK_WRAPPERS = new Set([
  "div",
  "section",
  "article",
  "aside",
  "main",
  "header",
  "body",
  "html",
  "figcaption",
  "form",
]);
const DATA_TEML_CONTAINERS = new Set(["grid", "row", "details", "figure", "scroll"]);
const DATA_TEML_LEAFS = new Set(["metric", "progress", "event"]);
const PROGRESS_ROLE_CLASSES: Record<string, string> = {
  "text-success": "success",
  "text-warning": "warning",
  "text-danger": "error",
  "text-info": "info",
};
const PLACEHOLDER_TAGS = new Set(["video", "iframe", "object", "embed"]);
/** input[type] values that map to a button leaf instead of a text input. */
const INPUT_BUTTON_TYPES = new Set(["submit", "button"]);
/** input[type] values not represented by any v1 interactive leaf (skipped). */
const INPUT_UNSUPPORTED_TYPES = new Set(["hidden"]);

function tagName(el: Element): string {
  return el.tagName.toLowerCase();
}

function getAttrs(el: Element): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const attr of el.attributes) {
    const name = attr.name.toLowerCase();
    if (name.startsWith("on")) continue;
    attrs[name] = attr.value;
  }
  return attrs;
}

function textOfElement(el: Element): string {
  return el.textContent ?? "";
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ");
}

function copyDataDirectiveAttrs(
  el: Element,
  allowed: readonly string[] | undefined,
): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (!allowed) return attrs;
  for (const key of allowed) {
    const raw = el.getAttribute(`data-${key}`);
    if (raw == null || raw === "") continue;
    attrs[key] = sanitizeText(raw);
  }
  return attrs;
}

function dataTemlDirective(el: Element): string | undefined {
  const raw = el.getAttribute("data-teml")?.trim().toLowerCase();
  return raw || undefined;
}

function inferProgressRole(el: Element): string | undefined {
  const dataRole = el.getAttribute("data-role")?.trim();
  if (dataRole) return sanitizeText(dataRole);
  for (const cls of (el.getAttribute("class") ?? "").split(/\s+/)) {
    const role = PROGRESS_ROLE_CLASSES[cls];
    if (role) return role;
  }
  return undefined;
}

function progressLabel(el: Element): string | undefined {
  const aria = el.getAttribute("aria-label")?.trim();
  if (aria) return sanitizeText(aria);
  const title = el.getAttribute("title")?.trim();
  if (title) return sanitizeText(title);
  const text = collapseWhitespace(textOfElement(el)).trim();
  if (text) return sanitizeText(text);
  return undefined;
}

function directChild(el: Element, tag: string): Element | undefined {
  for (const child of el.children) {
    if (tagName(child) === tag) return child;
  }
  return undefined;
}

function childNodesExcluding(el: Element, excludeTags: Set<string>): Node[] {
  const nodes: Node[] = [];
  for (const child of el.childNodes) {
    if (child.nodeType === 1 && excludeTags.has(tagName(child as Element))) continue;
    nodes.push(child);
  }
  return nodes;
}

function mapImageLeaf(el: Element, opts: MapOptions, diags: Diagnostics): Block {
  const attrs = getAttrs(el);
  const alt = sanitizeText(attrs.alt ?? "");
  const rawSrc = attrs.src ?? "";
  const href = rawSrc ? processHref(rawSrc, opts.sanitize) : null;
  if (href) {
    return { type: "leaf", name: "image", attrs: { src: href, ...(alt ? { alt } : {}) } };
  }
  if (rawSrc) {
    diags.warn("link-dropped", `unsafe image src '${sanitizeLabel(rawSrc).slice(0, 40)}' dropped`);
  }
  const label = alt || sanitizeText(rawSrc) || "image";
  return {
    type: "paragraph",
    children: [{ type: "text", value: `[Image: ${label}]` }],
  };
}

function mapInlineImage(el: Element, opts: MapOptions, diags: Diagnostics): Inline[] {
  const attrs = getAttrs(el);
  const alt = sanitizeText(attrs.alt ?? "");
  const rawSrc = attrs.src ?? "";
  const href = rawSrc ? processHref(rawSrc, opts.sanitize) : null;
  if (href) {
    return [{ type: "link", href, children: [{ type: "text", value: alt || "image" }] }];
  }
  if (rawSrc) {
    diags.warn("link-dropped", `unsafe image src '${sanitizeLabel(rawSrc).slice(0, 40)}' dropped`);
  }
  const label = alt || sanitizeText(rawSrc) || "image";
  return [{ type: "text", value: `[Image: ${label}]` }];
}

function mapNativeProgressLeaf(el: Element): Block {
  const attrs = getAttrs(el);
  const leafAttrs: Record<string, string> = {};
  const id = el.getAttribute("id")?.trim();
  if (id) leafAttrs.id = sanitizeText(id);
  const label = progressLabel(el);
  if (label) leafAttrs.label = label;
  if (attrs.value) leafAttrs.value = sanitizeText(attrs.value);
  if (attrs.max) leafAttrs.max = sanitizeText(attrs.max);
  const role = inferProgressRole(el);
  if (role) leafAttrs.role = role;
  return { type: "leaf", name: "progress", attrs: leafAttrs };
}

type DocumentIndex = { byId: Map<string, Element>; labelFor: Map<string, Element> };
const documentIndexes = new WeakMap<Document, DocumentIndex>();

/** One pass over the document builds both lookups, so per-control label and
 * id resolution is O(1) instead of a full-document scan per input. The first
 * occurrence wins, as with the linear scans this replaces. Attribute equality
 * is used throughout (no CSS-selector interpolation). */
function documentIndex(owner: Document): DocumentIndex {
  let index = documentIndexes.get(owner);
  if (index) return index;
  index = { byId: new Map(), labelFor: new Map() };
  for (const el of owner.querySelectorAll("[id]")) {
    const id = el.getAttribute("id");
    if (id != null && !index.byId.has(id)) index.byId.set(id, el);
  }
  for (const label of owner.querySelectorAll("label")) {
    const target = label.getAttribute("for");
    if (target != null && !index.labelFor.has(target)) index.labelFor.set(target, label);
  }
  documentIndexes.set(owner, index);
  return index;
}

/** Find an element by id via the per-document index. */
function findElementById(owner: Document, id: string): Element | undefined {
  return documentIndex(owner).byId.get(id);
}

/** Find a <label for="id"> via the per-document index. */
function findLabelFor(el: Element, id: string): Element | undefined {
  const owner = el.ownerDocument;
  if (!owner) return undefined;
  return documentIndex(owner).labelFor.get(id);
}

function inInlineRow(el: Element): boolean {
  return el.closest('[data-teml="row"]') !== null;
}

/** True when a <label for="id"> targets a control we map to an interactive leaf
 *  (so mapBlocks can skip emitting the label itself as separate flow text). */
function isConsumedLabel(el: Element): boolean {
  if (inInlineRow(el)) return false;
  const forId = el.getAttribute("for");
  if (!forId) return false;
  const owner = el.ownerDocument;
  const target = owner ? findElementById(owner, forId) : undefined;
  if (!target) return false;
  if (tagName(target) === "textarea") return true;
  if (tagName(target) !== "input") return false;
  const type = (getAttrs(target).type ?? "text").toLowerCase();
  return !INPUT_UNSUPPORTED_TYPES.has(type);
}

/** Resolve a human-readable label for an <input>: linked <label>, aria-label, placeholder, then name. */
function inputLabel(el: Element, attrs: Record<string, string>): string | undefined {
  if (inInlineRow(el)) return undefined;
  if (attrs.id) {
    const labelEl = findLabelFor(el, attrs.id);
    const text = labelEl ? collapseWhitespace(textOfElement(labelEl)).trim() : "";
    if (text) return sanitizeText(text);
  }
  if (el.parentElement && tagName(el.parentElement) === "label") {
    const text = collapseWhitespace(textOfElement(el.parentElement)).trim();
    if (text) return sanitizeText(text);
  }
  const fallback = attrs["aria-label"] || attrs.placeholder || attrs.name;
  return fallback ? sanitizeText(fallback) : undefined;
}

function copyFieldGeometry(attrs: Record<string, string>, out: Record<string, string>): void {
  for (const key of ["width", "padding", "margin", "align"]) {
    if (attrs[key]) out[key] = sanitizeText(attrs[key]);
  }
}

function mapNativeCheckbox(el: Element, attrs: Record<string, string>): Block {
  const leafAttrs: Record<string, string> = {};
  if (attrs.id) leafAttrs.id = sanitizeText(attrs.id);
  const label = inputLabel(el, attrs);
  if (label) leafAttrs.label = label;
  leafAttrs.checked = el.hasAttribute("checked") ? "true" : "false";
  return { type: "leaf", name: "checkbox", attrs: leafAttrs };
}

function mapNativeRadio(el: Element, attrs: Record<string, string>): Block {
  const groupId = sanitizeText(attrs.name || attrs.id || "");
  const value = sanitizeText(attrs.value || "on");
  const label = inputLabel(el, attrs) || value;
  return {
    type: "container",
    name: "radio",
    attrs: {
      ...(groupId ? { id: groupId } : {}),
      ...(el.hasAttribute("checked") ? { value } : {}),
    },
    children: [{ type: "leaf", name: "option", attrs: { value, label } }],
  };
}

function mapNativeButton(el: Element, attrs: Record<string, string>): Block {
  const leafAttrs: Record<string, string> = {};
  if (attrs.id) leafAttrs.id = sanitizeText(attrs.id);
  const text = collapseWhitespace(textOfElement(el)).trim();
  const label = text || attrs.value;
  if (label) leafAttrs.label = sanitizeText(label);
  // A submit control inside a <form> becomes TeML's form submit. Outside a
  // form there is nothing to submit, so it stays an ordinary button.
  if ((attrs.type ?? "").toLowerCase() === "submit" && el.closest("form")) {
    leafAttrs.submit = "true";
  }
  if (attrs["data-variant"] === "secondary") leafAttrs.variant = "secondary";
  copyFieldGeometry(attrs, leafAttrs);
  return { type: "leaf", name: "button", attrs: leafAttrs };
}

/** HTML constraint attributes → TeML validation attributes. A JS regex literal
 * is not a JSON Schema pattern, so only the HTML-native constraint attributes
 * are carried across. */
function validationAttrs(attrs: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (attrs.required !== undefined) out.required = "true";
  if (attrs.minlength) out.minLength = sanitizeText(attrs.minlength);
  if (attrs.maxlength) out.maxLength = sanitizeText(attrs.maxlength);
  if (attrs.pattern) out.pattern = sanitizeText(attrs.pattern);
  return out;
}

/** Map <input>: checkbox/button-like types delegate to their own leaf; hidden/radio are skipped (v1 scope). */
function mapNativeInput(el: Element): Block | null {
  const attrs = getAttrs(el);
  const type = (attrs.type ?? "text").toLowerCase();
  if (INPUT_UNSUPPORTED_TYPES.has(type)) return null;
  if (type === "radio") return mapNativeRadio(el, attrs);
  if (type === "checkbox") return mapNativeCheckbox(el, attrs);
  if (INPUT_BUTTON_TYPES.has(type)) return mapNativeButton(el, attrs);

  const leafAttrs: Record<string, string> = {};
  if (attrs.id) leafAttrs.id = sanitizeText(attrs.id);
  const label = inputLabel(el, attrs);
  if (label) leafAttrs.label = label;
  if (attrs.placeholder) leafAttrs.placeholder = sanitizeText(attrs.placeholder);
  if (attrs.value) leafAttrs.value = sanitizeText(attrs.value);
  // `type="password"` must not render its value in cleartext. TeML's mask is a
  // display transform only, so the value still reaches hosts — but it never
  // reaches the screen.
  if (type === "password") leafAttrs.mask = "password";
  copyFieldGeometry(attrs, leafAttrs);
  return { type: "leaf", name: "input", attrs: { ...leafAttrs, ...validationAttrs(attrs) } };
}

function mapNativeTextarea(el: Element): Block {
  const attrs = getAttrs(el);
  const leafAttrs: Record<string, string> = {};
  if (attrs.id) leafAttrs.id = sanitizeText(attrs.id);
  const label = inputLabel(el, attrs);
  if (label) leafAttrs.label = label;
  if (attrs.placeholder) leafAttrs.placeholder = sanitizeText(attrs.placeholder);
  if (attrs.rows) leafAttrs.rows = sanitizeText(attrs.rows);
  if (attrs["data-auto-grow"] !== undefined) {
    leafAttrs.autoGrow = sanitizeText(attrs["data-auto-grow"] || "true");
  }
  if (attrs["data-max-rows"]) leafAttrs.maxRows = sanitizeText(attrs["data-max-rows"]);
  // linkedom preserves encoded RCDATA in textContent. Read the textarea through
  // the existing WHATWG parser so restored prompts decode entities exactly once.
  const fragment = parseFragment(el.outerHTML);
  const textarea = fragment.childNodes.find((node) => node.nodeName === "textarea");
  const text =
    textarea && "childNodes" in textarea
      ? textarea.childNodes.map((node) => ("value" in node ? node.value : "")).join("")
      : "";
  const value = sanitizeText(text.replace(/\r\n?/g, "\n"));
  if (value) leafAttrs.value = value;
  const constraints = validationAttrs(attrs);
  delete constraints.pattern; // a textarea does not take one
  copyFieldGeometry(attrs, leafAttrs);
  return { type: "leaf", name: "textarea", attrs: { ...leafAttrs, ...constraints } };
}

function coalesceRadioGroups(blocks: Block[], diags: Diagnostics): Block[] {
  const out: Block[] = [];
  const byId = new Map<string, Extract<Block, { type: "container" }>>();
  for (const block of blocks) {
    if (block.type !== "container" || block.name !== "radio") {
      out.push(block);
      continue;
    }
    const id = block.attrs.id?.trim();
    if (!id) {
      diags.warn("radio-missing-name", "HTML radio without name/id cannot form a group");
      out.push(block);
      continue;
    }
    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, block);
      out.push(block);
      continue;
    }
    existing.children.push(...block.children);
    if (block.attrs.value) {
      if (existing.attrs.value) {
        diags.warn(
          "radio-multiple-checked",
          `HTML radio group '${id}' has multiple checked options; the first wins`,
        );
      } else {
        existing.attrs.value = block.attrs.value;
      }
    }
  }
  return out;
}

function mapNativeDetails(el: Element, opts: MapOptions, diags: Diagnostics): Block {
  const summaryEl = directChild(el, "summary");
  const attrs: Record<string, string> = {
    open: el.hasAttribute("open") ? "true" : "false",
  };
  if (summaryEl) {
    const summary = collapseWhitespace(textOfElement(summaryEl)).trim();
    if (summary) attrs.summary = sanitizeText(summary);
  }
  return {
    type: "container",
    name: "details",
    attrs,
    children: mapBlocks(childNodesExcluding(el, new Set(["summary"])), nested(opts), diags),
  };
}

function mapNativeFigure(el: Element, opts: MapOptions, diags: Diagnostics): Block {
  const captionEl = directChild(el, "figcaption");
  const attrs: Record<string, string> = {};
  if (captionEl) {
    const caption = collapseWhitespace(textOfElement(captionEl)).trim();
    if (caption) attrs.caption = sanitizeText(caption);
  }
  return {
    type: "container",
    name: "figure",
    attrs,
    children: mapBlocks(childNodesExcluding(el, new Set(["figcaption"])), nested(opts), diags),
  };
}

function mapDataTemlBlock(
  el: Element,
  directive: string,
  opts: MapOptions,
  diags: Diagnostics,
): Block[] | null {
  if (DATA_TEML_CONTAINERS.has(directive)) {
    const spec =
      DIRECTIVE_REGISTRY.containers[directive as keyof typeof DIRECTIVE_REGISTRY.containers];
    const allowed = "attrs" in spec ? spec.attrs : undefined;
    const attrs = copyDataDirectiveAttrs(el, allowed);
    return [
      {
        type: "container",
        name: directive,
        attrs,
        children: mapBlocks([...el.childNodes], nested(opts), diags),
      },
    ];
  }
  if (DATA_TEML_LEAFS.has(directive)) {
    const spec = DIRECTIVE_REGISTRY.leafs[directive as keyof typeof DIRECTIVE_REGISTRY.leafs];
    const allowed = "attrs" in spec ? spec.attrs : undefined;
    const attrs = copyDataDirectiveAttrs(el, allowed);
    const text = collapseWhitespace(textOfElement(el)).trim();
    if (directive === "metric" && !attrs.value && text) attrs.value = sanitizeText(text);
    if (directive === "event" && !attrs.title && text) attrs.title = sanitizeText(text);
    return [{ type: "leaf", name: directive, attrs }];
  }
  diags.warn("unknown-directive", `unknown HTML data-teml directive '${sanitizeLabel(directive)}'`);
  return mapBlocks([...el.childNodes], opts, diags);
}

function extractMeta(document: Document | Element): Meta {
  const meta: Meta = {};
  const owner = elOwnerDocument(document);
  const titleEl = owner?.querySelector("title");
  const title = titleEl?.textContent?.trim();
  if (title) meta.title = sanitizeText(title);
  const metaTitle = owner?.querySelector('meta[name="title"]')?.getAttribute("content")?.trim();
  if (metaTitle && !meta.title) meta.title = sanitizeText(metaTitle);
  return meta;
}

function isDomDocument(node: Document | Element): node is Document {
  return (node as Document).nodeType === 9;
}

function elOwnerDocument(node: Document | Element): Document | null {
  if (isDomDocument(node)) return node;
  return node.ownerDocument;
}

export function htmlToDocFromRoot(
  root: Element,
  opts: MapOptions = {},
  diags: Diagnostics,
  document?: Document,
): TDoc {
  const meta = document ? extractMeta(document) : extractMeta(root);
  const blocks = mapBlocks(collectBlockNodes(root), opts, diags);
  return { meta, blocks };
}

function collectBlockNodes(root: Element): Node[] {
  const nodes: Node[] = [];
  for (const child of root.childNodes) nodes.push(child);
  return nodes;
}

/**
 * `lineBreak` is what `<br>` becomes: "\n" (a hard break, as Markdown's
 * `break` maps) in flowing text, and a space where a hard break cannot be laid
 * out — headings, definition terms and table cells.
 */
function mapInlineNodes(
  nodes: Node[],
  opts: MapOptions,
  diags: Diagnostics,
  lineBreak = "\n",
): Inline[] {
  if (tooDeep(opts)) {
    warnTooDeep(diags);
    const value = sanitizeText(collapseWhitespace(nodes.map((n) => n.textContent ?? "").join("")));
    return value ? [{ type: "text", value }] : [];
  }
  const out: Inline[] = [];
  for (const n of nodes) {
    if (n.nodeType === 3) {
      const raw = n.textContent ?? "";
      if (raw === "") continue;
      const value = sanitizeText(collapseWhitespace(raw));
      if (value === "") continue;
      out.push({ type: "text", value });
      continue;
    }
    if (n.nodeType !== 1) continue;
    const el = n as Element;
    const kids = () => mapInlineNodes([...el.childNodes], nested(opts), diags, lineBreak);
    switch (tagName(el)) {
      case "strong":
      case "b":
        out.push({ type: "bold", children: kids() });
        break;
      case "em":
      case "i":
        out.push({ type: "italic", children: kids() });
        break;
      case "u":
        out.push({ type: "underline", children: kids() });
        break;
      case "code":
        out.push({ type: "code", value: sanitizeText(textOfElement(el), "code") });
        break;
      case "br":
        out.push({ type: "text", value: lineBreak });
        break;
      case "a": {
        const href = processHref(getAttrs(el).href ?? "", opts.sanitize);
        if (href) out.push({ type: "link", href, children: kids() });
        else {
          const rawHref = getAttrs(el).href;
          if (rawHref)
            diags.warn(
              "link-dropped",
              `unsafe link '${sanitizeLabel(rawHref).slice(0, 40)}' dropped`,
            );
          out.push(...kids());
        }
        break;
      }
      case "del":
      case "s":
      case "strike":
        out.push({ type: "strike", children: kids() });
        break;
      case "kbd":
        out.push({ type: "span", role: "kbd", children: kids() });
        break;
      case "mark":
        out.push({ type: "span", role: "highlight", children: kids() });
        break;
      case "span": {
        const role = findSpanRole(el, opts.profile);
        if (role) out.push({ type: "span", role, children: kids() });
        else out.push(...kids());
        break;
      }
      case "img":
        out.push(...mapInlineImage(el, opts, diags));
        break;
      default:
        out.push(...kids());
    }
  }
  return out;
}

function inlineTextOf(nodes: Inline[]): string {
  return inlineText(nodes);
}

function mapBlocks(nodes: Node[], opts: MapOptions, diags: Diagnostics): Block[] {
  if (tooDeep(opts)) {
    warnTooDeep(diags);
    const value = flattenedText(nodes);
    return value ? [{ type: "paragraph", children: [{ type: "text", value }] }] : [];
  }
  const blocks: Block[] = [];
  let inlineRun: Node[] = [];

  const flushInline = () => {
    if (!inlineRun.length) return;
    const children = mapInlineNodes(inlineRun, opts, diags);
    inlineRun = [];
    if (inlineTextOf(children).trim()) blocks.push({ type: "paragraph", children });
  };

  for (const n of nodes) {
    if (n.nodeType === 3) {
      inlineRun.push(n);
      continue;
    }
    if (n.nodeType !== 1) continue;
    const el = n as Element;
    const tag = tagName(el);

    // Spec rule 1: an explicit `data-teml` bridge wins over every native and
    // profile mapping of the same element, so `<p data-teml="metric">` is a
    // metric, not a paragraph.
    const temlDirective = dataTemlDirective(el);
    if (temlDirective) {
      flushInline();
      blocks.push(...(mapDataTemlBlock(el, temlDirective, opts, diags) ?? []));
      continue;
    }

    const hMatch = /^h([1-6])$/.exec(tag);
    if (hMatch) {
      flushInline();
      let level = parseInt(hMatch[1]!, 10);
      if (level > 4) {
        diags.warn("heading-clamped", `h${level} clamped to 4`);
        level = 4;
      }
      blocks.push({
        type: "heading",
        level: level as 1 | 2 | 3 | 4,
        children: mapInlineNodes([...el.childNodes], opts, diags, " "),
      });
      continue;
    }

    if (tag === "p") {
      flushInline();
      const children = mapInlineNodes([...el.childNodes], opts, diags);
      if (inlineTextOf(children).trim()) blocks.push({ type: "paragraph", children });
      continue;
    }

    if (tag === "hr") {
      flushInline();
      blocks.push({ type: "thematicBreak" });
      continue;
    }

    if (tag === "pre") {
      flushInline();
      const codeEl = el.querySelector("code");
      const langMatch = codeEl ? /language-([\w-]+)/.exec(getAttrs(codeEl).class ?? "") : null;
      // The whole <pre> is the code block: text outside a nested <code> (a
      // shell prompt before the output, say) is part of it, not a wrapper.
      const value = sanitizeText((el.textContent ?? "").replace(/^\n|\n$/g, ""), "code");
      blocks.push({ type: "codeBlock", language: langMatch?.[1], value });
      continue;
    }

    if (tag === "ul" || tag === "ol") {
      flushInline();
      const items: ListItem[] = [];
      for (const child of el.children) {
        if (tagName(child) !== "li") continue;
        items.push(mapListItem(child, nested(opts), diags));
      }
      // HTML allows any integer start, including 0 and negatives.
      const start = parseInt(getAttrs(el).start ?? "1", 10);
      blocks.push({
        type: "list",
        ordered: tag === "ol",
        start: Number.isSafeInteger(start) ? start : 1,
        items,
      });
      continue;
    }

    if (tag === "blockquote") {
      flushInline();
      blocks.push({ type: "quote", children: mapBlocks([...el.childNodes], nested(opts), diags) });
      continue;
    }

    if (tag === "table") {
      flushInline();
      blocks.push(mapTable(el, opts, diags));
      continue;
    }

    if (tag === "dl") {
      flushInline();
      blocks.push(...mapDl(el, nested(opts), diags));
      continue;
    }

    if (tag === "img") {
      flushInline();
      blocks.push(mapImageLeaf(el, opts, diags));
      continue;
    }

    if (tag === "button") {
      flushInline();
      blocks.push(mapNativeButton(el, getAttrs(el)));
      continue;
    }

    if (tag === "input") {
      flushInline();
      const mapped = mapNativeInput(el);
      if (mapped) blocks.push(mapped);
      continue;
    }

    if (tag === "textarea") {
      flushInline();
      blocks.push(mapNativeTextarea(el));
      continue;
    }

    if (tag === "label" && inInlineRow(el)) {
      const nestedControl = [...el.children].find((child) => {
        if (tagName(child) === "textarea") return true;
        if (tagName(child) !== "input") return false;
        return !INPUT_UNSUPPORTED_TYPES.has((getAttrs(child).type ?? "text").toLowerCase());
      });
      if (nestedControl) {
        flushInline();
        const children = mapInlineNodes(
          [...el.childNodes].filter((node) => node !== nestedControl),
          opts,
          diags,
        );
        if (inlineTextOf(children).trim()) blocks.push({ type: "paragraph", children });
        const mapped =
          tagName(nestedControl) === "textarea"
            ? mapNativeTextarea(nestedControl)
            : mapNativeInput(nestedControl);
        if (mapped) blocks.push(mapped);
        continue;
      }
    }

    if (tag === "label") {
      const nestedControl = [...el.children].find((child) => {
        if (tagName(child) === "textarea") return true;
        if (tagName(child) !== "input") return false;
        return !INPUT_UNSUPPORTED_TYPES.has((getAttrs(child).type ?? "text").toLowerCase());
      });
      if (nestedControl) {
        flushInline();
        const mapped =
          tagName(nestedControl) === "textarea"
            ? mapNativeTextarea(nestedControl)
            : mapNativeInput(nestedControl);
        if (mapped) blocks.push(mapped);
        continue;
      }
    }

    if (tag === "label" && isConsumedLabel(el)) {
      // Already surfaced as the target input's `label` attr; skip to avoid duplicating it as flow text.
      continue;
    }

    if (tag === "details") {
      flushInline();
      blocks.push(mapNativeDetails(el, opts, diags));
      continue;
    }

    if (tag === "figure") {
      flushInline();
      blocks.push(mapNativeFigure(el, opts, diags));
      continue;
    }

    if (tag === "progress" || tag === "meter") {
      flushInline();
      blocks.push(mapNativeProgressLeaf(el));
      continue;
    }

    const containerRule = findContainerRule(el, opts.profile);
    if (containerRule) {
      flushInline();
      const attrs: Record<string, string> = {};
      if (containerRule.titleFrom) {
        const title = titleFromSelectors(el, containerRule.titleFrom, diags);
        if (title) attrs.title = sanitizeText(title);
      }
      let children = mapBlocks([...el.childNodes], nested(opts), diags);
      if (
        attrs.title &&
        children[0]?.type === "heading" &&
        inlineText(children[0].children).trim() === attrs.title
      ) {
        children = children.slice(1);
      }
      blocks.push({
        type: "container",
        name: containerRule.directive,
        attrs,
        children,
      });
      continue;
    }

    // A <form> becomes a real grouping so the host gets one atomic `submit`
    // for the whole form instead of a per-button `click`.
    if (tag === "form") {
      flushInline();
      const formAttrs = getAttrs(el);
      const id = sanitizeText(formAttrs.id || formAttrs.name || "");
      const attrs: Record<string, string> = {};
      if (id) attrs.id = id;
      if (formAttrs["aria-label"]) attrs.label = sanitizeText(formAttrs["aria-label"]);
      blocks.push({
        type: "container",
        name: "form",
        attrs,
        children: mapBlocks([...el.childNodes], nested(opts), diags),
      });
      continue;
    }

    if (BLOCK_WRAPPERS.has(tag)) {
      flushInline();
      blocks.push(...mapBlocks([...el.childNodes], opts, diags));
      continue;
    }

    if (tag === "canvas") {
      flushInline();
      const source = getAttrs(el);
      const attrs: Record<string, string> = {};
      if (source.id) attrs.id = sanitizeText(source.id);
      if (source.width) attrs.width = sanitizeText(source.width);
      if (source.height) attrs.height = sanitizeText(source.height);
      const renderer = source["data-renderer"] ?? source.renderer;
      if (renderer) attrs.renderer = sanitizeText(renderer);
      const label = source["aria-label"] || textOfElement(el).trim();
      if (label) attrs.label = sanitizeText(label);
      blocks.push({ type: "leaf", name: "canvas", attrs });
      continue;
    }

    if (PLACEHOLDER_TAGS.has(tag)) {
      flushInline();
      diags.warn("placeholder", `<${tag}> converted to placeholder`);
      blocks.push({ type: "paragraph", children: [{ type: "text", value: `[${tag}]` }] });
      continue;
    }

    if (VOID.has(tag)) {
      inlineRun.push(el);
      continue;
    }

    inlineRun.push(el);
  }

  flushInline();
  return coalesceRadioGroups(blocks, diags);
}

function mapListItem(el: Element, opts: MapOptions, diags: Diagnostics): ListItem {
  const input = el.querySelector(':scope > input[type="checkbox"]');
  if (input) {
    const checked = input.hasAttribute("checked");
    const clone = el.cloneNode(true) as Element;
    clone.querySelectorAll(':scope > input[type="checkbox"]').forEach((n) => n.remove());
    return { blocks: mapBlocks([...clone.childNodes], opts, diags), checked };
  }
  return { blocks: mapBlocks([...el.childNodes], opts, diags) };
}

function mapDl(el: Element, opts: MapOptions, diags: Diagnostics): Block[] {
  const items: DefinitionItem[] = [];
  let pendingTerm: Inline[] | null = null;
  let pendingDefs: Block[][] = [];

  const flushTerm = () => {
    if (pendingTerm && pendingDefs.length) {
      items.push({ term: pendingTerm, definitions: pendingDefs });
    }
    pendingTerm = null;
    pendingDefs = [];
  };

  for (const child of el.children) {
    const tag = tagName(child);
    if (tag === "dt") {
      flushTerm();
      pendingTerm = mapInlineNodes([...child.childNodes], opts, diags, " ");
    } else if (tag === "dd") {
      if (!pendingTerm) continue;
      pendingDefs.push(mapBlocks([...child.childNodes], opts, diags));
    }
  }
  flushTerm();

  if (items.length === 0) return [];
  return [{ type: "definitionList", items }];
}

/** A cell's rowspan reaching into later rows: `width` columns starting at
 * `col`, through `lastRow`. Kept as one record instead of one entry per
 * covered cell so a huge span costs nothing until rows actually reach it. */
type RowSpan = { col: number; width: number; firstRow: number; lastRow: number; content: Inline[] };

function mapTable(el: Element, opts: MapOptions, diags: Diagnostics): Block {
  const trs: { tr: Element; inHead: boolean }[] = [];
  const collectRows = (node: Element, inHead: boolean) => {
    for (const child of node.children) {
      const tag = tagName(child);
      if (tag === "thead") collectRows(child, true);
      else if (tag === "tbody" || tag === "tfoot") collectRows(child, false);
      else if (tag === "tr") trs.push({ tr: child, inHead });
    }
  };
  collectRows(el, false);

  const rows: { header: boolean; cells: Inline[][] }[] = [];
  const cellOpts = nested(opts);
  let spans: RowSpan[] = [];
  let totalCells = 0;
  let truncated = false;

  for (const [rowIndex, { tr, inHead }] of trs.entries()) {
    // Materialized width and total size are both capped, so neither huge
    // spans nor huge tables can allocate without bound.
    const rowLimit = Math.min(MAX_TABLE_COLUMNS, MAX_TABLE_CELLS - totalCells);
    if (rowLimit <= 0) {
      truncated = true;
      break;
    }
    spans = spans.filter((span) => span.lastRow >= rowIndex);
    const carried = new Map(spans.map((span) => [span.col, span]));
    const cells: Inline[][] = [];
    let header = inHead;

    const takeCarry = () => {
      for (let span = carried.get(cells.length); span; span = carried.get(cells.length)) {
        for (let c = 0; c < span.width && cells.length < rowLimit; c++) {
          cells.push(rowIndex === span.firstRow + 1 && c === 0 ? span.content : []);
        }
        if (cells.length >= rowLimit) return;
      }
    };

    takeCarry();
    for (const cell of tr.children) {
      if (tagName(cell) !== "th" && tagName(cell) !== "td") continue;
      if (cells.length >= rowLimit) {
        truncated = true;
        break;
      }
      if (tagName(cell) === "th") header = true;
      takeCarry();
      if (cells.length >= rowLimit) {
        truncated = true;
        break;
      }
      const colspan = spanAttr(getAttrs(cell).colspan, MAX_COLSPAN);
      // A rowspan never reaches past the table's last row.
      const rowspan = Math.min(
        spanAttr(getAttrs(cell).rowspan, MAX_ROWSPAN),
        trs.length - rowIndex,
      );
      if (colspan > 1 || rowspan > 1) {
        diags.warnOnce("table-span-flattened", "table colspan/rowspan flattened");
      }
      const col = cells.length;
      const width = Math.min(colspan, rowLimit - col);
      if (width < colspan) truncated = true;
      const content = mapInlineNodes([...cell.childNodes], cellOpts, diags, " ");
      cells.push(content);
      for (let c = 1; c < width; c++) cells.push([]);
      if (rowspan > 1) {
        spans.push({ col, width, firstRow: rowIndex, lastRow: rowIndex + rowspan - 1, content });
      }
    }
    totalCells += cells.length;
    rows.push({ header, cells });
  }

  if (truncated) tableTruncated(diags);
  return { type: "table", align: [], rows };
}

export function htmlToDoc(
  root: Element,
  opts: MapOptions = {},
  diags: Diagnostics,
  document?: Document,
): TDoc {
  return htmlToDocFromRoot(root, opts, diags, document);
}
