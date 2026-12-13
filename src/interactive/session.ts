// interactive/session.ts — the state machine behind `teml run` (M-interactive
// step 5). Consumes decoded Commands (from protocol.ts), owns a mutable
// working copy of the document, and emits SessionEvents. No terminal I/O and
// no direct JSON handling here — the CLI (step 7) owns stdin/stdout framing.
//
// Values live directly on the document: focusable leafs' `attrs.value`/
// `attrs.checked` are mutated in place as the user types/toggles, and
// re-rendered through InteractiveLayoutCache. Static document blocks stay
// cached while the top-level subtree containing an edited/focused widget is
// replaced, avoiding a second value map and keeping large viewport sessions
// proportional to visible/changed rows.

import type { Diagnostics, SanitizeOpts, TDoc } from "../core/index.js";
import { sanitizeText } from "../core/index.js";
import { sanitizeLabel } from "../core/sanitize.js";
import { parseValidationRules, validateValue } from "../core/validate.js";
import { documentCompilers } from "../document/frontends.js";
import type { LayoutOpts } from "../layout/layout.js";
import { graphemes } from "../layout/measure.js";
import { hitAt, type WidgetHit } from "../layout/hits.js";
import {
  graphemeToTextareaVisual,
  keepTextareaCursorVisible as clampTextareaScroll,
  textareaVisibleRows,
  textareaVisualLines,
  textareaVisualToGrapheme,
} from "../layout/textarea.js";
import {
  clampScrollRow,
  ensureRowVisible,
  scrollByPage,
  sliceDocumentLines,
} from "../layout/viewport.js";
import { renderAnsi } from "../render/ansi.js";
import { renderPlain } from "../render/plain.js";
import {
  clampTerminalHeight,
  clampTerminalWidth,
  type Capabilities,
} from "../terminal/capabilities.js";
import type { Theme } from "../terminal/theme.js";
import { nextFocusId, prevFocusId, type FocusableWidget } from "./focus.js";
import {
  applyUpdateProps,
  collectInteractiveWidgets,
  validateUpdateProps,
  type MutationTarget,
  type UpdatableWidget,
} from "./updatable.js";
import { WidgetState } from "./widget-state.js";
import {
  applyScrollDelta,
  normalizeKey,
  routeKey,
  type InputContext,
  type NormalizedKey,
} from "./input-routing.js";
import { InteractiveLayoutCache } from "./layout-cache.js";
import {
  applyCanvasOperations,
  reconcileCanvasSurfaces,
  type CanvasSurface,
} from "../layout/canvas.js";
import { containsFootnoteContent, countBlocks, parseMutationFragment } from "./mutation.js";
import { radioOptionIndex } from "./radio.js";
import type {
  Command,
  DocFormat,
  FrameFormat,
  FrameMode,
  FramePatch,
  KeyModifiers,
  KeyName,
  ProtocolCapability,
  ScrollRegionMeta,
  SessionEvent,
  ViewportMeta,
} from "./protocol.js";
import {
  checkCanvasCommand,
  checkMarkupBudget,
  checkUpdateCommand,
  ENGINE_CAPABILITIES,
  MAX_DOCUMENT_BLOCKS,
  MAX_MUTATION_TARGET_CHILDREN,
  protocolMetadata,
} from "./protocol.js";

/** The parts of LayoutOpts that stay fixed for the lifetime of a session. */
export type SessionLayoutConfig = {
  width: number;
  /** Terminal content height. Oversized documents emit a viewport slice. */
  height?: number;
  theme: Theme;
  caps: Capabilities;
  wrapCode?: boolean;
  showUrls?: boolean;
  fields?: LayoutOpts["fields"];
};

export type SessionOptions = {
  diags: Diagnostics;
  layout: SessionLayoutConfig;
  /** Reused for both the initial doc and any `render` command's markup. */
  sanitize?: SanitizeOpts;
  /** Pre-negotiated frame payload (the `--frames` CLI flag). Equivalent to a
   * `configure` command sent before the session starts: negotiation is
   * already done, so a later `configure` is rejected. */
  frames?: FrameFormat;
  /** Pre-negotiated delivery mode (the `--mode` CLI flag). */
  mode?: FrameMode;
};

function isChecked(attrs: Record<string, string>): boolean {
  return attrs.checked?.trim().toLowerCase() === "true";
}

/** Rendered frames end with exactly one trailing "\n" (renderPlain/renderAnsi
 * join rows with "\n" and append one), so strip it and split into rows. */
function splitRows(rendered: string): string[] {
  return rendered.endsWith("\n") ? rendered.slice(0, -1).split("\n") : rendered.split("\n");
}

function widgetValue(w: FocusableWidget): string {
  if (w.name === "checkbox") return String(isChecked(w.attrs));
  return w.attrs.value ?? "";
}

export class InteractiveSession {
  private diags: Diagnostics;
  private layout: SessionLayoutConfig;
  private sanitizeOpts: SanitizeOpts;
  private doc: TDoc;
  private documentBlockCount: number;
  private focusables: FocusableWidget[];
  private updatables: UpdatableWidget[];
  private mutationTargets: MutationTarget[];
  /** Which block owns each widget id, so a duplicate never displaces a live widget. */
  private idOwners: Map<string, Record<string, string>>;
  private focusedId: string | null;
  /** Transient, id-keyed editing/selection state. Consolidated in one object so
   * the session's carry-over and pruning lifecycle is visible in a single
   * place — see widget-state.ts for per-field semantics. */
  private widgetState = new WidgetState();
  /** Row ranges from the most recently rendered frame, for `pointer` commands. */
  private lastHits: WidgetHit[] = [];
  /** Cached full layout plus independently replaceable widget subtrees. */
  private layoutCache: InteractiveLayoutCache | undefined;
  private canvasRuntime: Map<string, CanvasSurface> | undefined;
  private canvasDirty = true;
  private dirtyWidgetIds = new Set<string>();
  private scrollOffset = 0;
  private lastFrameOffset = 0;
  private lastFrameRows = 0;
  private ensureFocusedVisible = true;
  private seq = 0;
  private done = false;
  /** Negotiated frame payload — v1 default is both renderings. */
  private framesFormat: FrameFormat = "both";
  /** Negotiated frame mode — v1 default is complete re-renders. */
  private frameMode: FrameMode = "full";
  /** Rows of the most recently emitted frame, per format — the base for
   * patches-mode diffs. `null` for formats the last frame didn't carry. */
  private prevRows: { plain: string[] | null; ansi: string[] | null } = {
    plain: null,
    ansi: null,
  };
  /** Why negotiation is closed, or `null` while `configure` is still accepted.
   * The cause is kept (not just the fact) so a rejection can name it: a host
   * told only "configure must be the first command" after passing `--frames`
   * has no way to tell that its own first command was not the problem. */
  private configureLock: "startup-flags" | "configure" | "command" | null = null;
  /** Capability metadata is additive, but only negotiated sessions emit it so
   * the original default-v1 transcript remains byte-identical. */
  private advertiseCapabilities = false;
  /** Last rendered validation messages, so a reveal that adds (or clears) an
   * error row can mark exactly the widgets whose row count changed dirty. */
  private lastFieldErrors: ReadonlyMap<string, string> = new Map();

  constructor(doc: TDoc, opts: SessionOptions) {
    this.diags = opts.diags;
    // Establish exclusive ownership once, before indexes retain AST references.
    // Per-command edits mutate this private copy (docs/architecture.md).
    this.layout = structuredClone(opts.layout);
    this.sanitizeOpts = { ...opts.sanitize };
    this.doc = structuredClone(doc);
    this.documentBlockCount = countBlocks(this.doc.blocks);
    if (this.documentBlockCount > MAX_DOCUMENT_BLOCKS) {
      // The budget bounds *growth*: every mutation path below rejects while the
      // count is over the limit. An oversized startup document still renders,
      // because per-frame cost is bounded by the viewport, not the block count.
      this.diags.warn(
        "document-blocks-over-budget",
        `document has ${this.documentBlockCount} blocks, above the ${MAX_DOCUMENT_BLOCKS}-block mutation budget; structural mutations will be rejected`,
      );
    }
    const identity = collectInteractiveWidgets(this.doc, this.diags);
    this.focusables = identity.focusables;
    this.updatables = identity.updatables;
    this.mutationTargets = identity.mutationTargets;
    this.idOwners = identity.owners;
    this.focusedId = this.focusables[0]?.id ?? null;
    this.markDefaultsUntouched(this.focusables);
    if (opts.frames) {
      this.framesFormat = opts.frames;
    }
    if (opts.mode) {
      this.frameMode = opts.mode;
    }
    if (opts.frames || opts.mode) {
      this.configureLock = "startup-flags";
      this.advertiseCapabilities = true;
    }
    this.initializeRadioPending(this.currentWidget());
  }

  /** (Re)populate untouchedDefault: every input with a non-empty value
   * counts as an untouched default until the user edits it. */
  private markDefaultsUntouched(widgets: FocusableWidget[]): void {
    this.widgetState.untouchedDefault.clear();
    for (const w of widgets) {
      if ((w.name === "input" || w.name === "textarea") && (w.attrs.value ?? "") !== "") {
        this.widgetState.untouchedDefault.add(w.id);
      }
    }
  }

  /** True once an `exit` command has been processed; the host should stop sending commands. */
  isDone(): boolean {
    return this.done;
  }

  getFocusedId(): string | null {
    return this.focusedId;
  }

  getLayoutSize(): { width: number; height?: number } {
    return { width: this.layout.width, height: this.layout.height };
  }

  /** Snapshot of every focusable widget's current value ("true"/"false" for checkboxes). */
  values(): Record<string, string> {
    return Object.fromEntries(
      this.focusables.filter((w) => w.name !== "scroll").map((w) => [w.id, widgetValue(w)]),
    );
  }

  /**
   * What a `::button`'s `submit` attribute targets.
   *
   * `requested` distinguishes "this is not a submit button" from "this is a
   * submit button whose form does not exist": the first keeps today's `click`,
   * the second must be a reported error rather than a silently ignored click.
   */
  private submitTarget(w: FocusableWidget): { requested: boolean; form?: string } {
    const raw = w.attrs.submit?.trim();
    if (raw === undefined || raw.toLowerCase() === "false") return { requested: false };
    if (raw === "" || raw.toLowerCase() === "true") return { requested: true, form: w.form };
    return { requested: true, form: raw };
  }

  /**
   * The single place any validation rule is interpreted. Called from two
   * sites only — `activateFocused` to gate a submit, and `frame()` to build the
   * messages layout draws — so the gate and the display can never disagree
   * about a rule (docs/architecture.md: the session validates, layout does not).
   *
   * Bounded by form membership, so a document with no `:::form` never runs a
   * rule and keeps byte-identical output.
   */
  private computeFieldErrors(): Map<string, string> {
    const errors = new Map<string, string>();
    const formIds = this.formIds();
    if (formIds.size === 0) return errors;
    for (const w of this.focusables) {
      if (!w.form || !formIds.has(w.form)) continue;
      if (!this.widgetState.revealedFields.has(w.id)) continue;
      if (w.name !== "input" && w.name !== "textarea") continue;
      const rule = parseValidationRules(w.attrs);
      if (!rule) continue;
      const message = validateValue(rule, widgetValue(w));
      if (message) errors.set(w.id, message);
    }
    return errors;
  }

  /** Ids of every `:::form` currently present in the document. */
  private formIds(): Set<string> {
    const ids = new Set<string>();
    for (const w of this.focusables) {
      if (w.form) ids.add(w.form);
    }
    return ids;
  }

  /** Hide a field's message as soon as the user edits it: the correction is the
   * signal, so the error should not survive the keystroke that fixes it. */
  private markEdited(w: FocusableWidget): void {
    this.widgetState.revealedFields.delete(w.id);
    this.markWidgetDirty(w.id);
  }

  getCapabilities(): readonly ProtocolCapability[] {
    return ENGINE_CAPABILITIES;
  }

  /** Render and return the very first frame. Call once before reading any commands. */
  start(): SessionEvent[] {
    return [this.frame(true)];
  }

  /** Process one decoded command, returning the events it produces (in order). */
  handle(command: Command): SessionEvent[] {
    if (this.done) return [];
    if (command.type !== "configure") this.configureLock ??= "command";
    switch (command.type) {
      case "configure":
        return this.handleConfigure(command.frames, command.mode);
      case "key":
        return this.handleKey(command.key, command.modifiers);
      case "char":
        return this.handleChar(command.char);
      case "pointer":
        return this.handlePointer(command.row, command.col);
      case "scroll":
        return this.handleScroll(command.rows);
      case "resize":
        return this.handleResize(command.width, command.height);
      case "render":
        return this.handleRender(command.markup, command.format);
      case "update":
        return this.handleUpdate(command.id, command.props);
      case "replace":
        return this.handleReplace(command.target, command.markup, command.format);
      case "append":
        return this.handleAppend(command.target, command.markup, command.format);
      case "remove":
        return this.handleRemove(command.target);
      case "canvas":
        return this.handleCanvas(command.id, command.ops);
      case "exit":
        this.done = true;
        return [{ type: "exit" }];
    }
  }

  private canvases(): Map<string, CanvasSurface> {
    if (this.canvasDirty || !this.canvasRuntime) {
      this.canvasRuntime = reconcileCanvasSurfaces(this.doc, this.canvasRuntime, this.diags);
      this.canvasDirty = false;
    }
    return this.canvasRuntime;
  }

  private handleCanvas(
    rawId: string,
    rawOps: Parameters<typeof applyCanvasOperations>[1],
  ): SessionEvent[] {
    // Same operation validation as decodeCommand: in-process callers must not
    // be able to draw NaN rectangles or inject arbitrary fill strings.
    const checked = checkCanvasCommand(rawId, rawOps);
    if (!checked.ok) return [{ type: "error", message: checked.error }, this.frame()];
    const { id, ops } = checked;
    const surface = this.canvases().get(id);
    if (!surface) {
      return [{ type: "error", message: `unknown canvas id '${sanitizeLabel(id)}'` }, this.frame()];
    }
    const applied = applyCanvasOperations(surface, ops);
    if (!applied.ok) return [{ type: "error", message: applied.error }, this.frame()];
    // Only the top-level block holding this canvas needs a new layout.
    this.markWidgetDirty(id);
    return [this.frame()];
  }

  /** Negotiate the frame payload and mode. Only valid before any other
   * command; the ack frame is itself emitted in the newly negotiated format —
   * and always in full, so the host re-syncs from a clean base. */
  private handleConfigure(frames: FrameFormat, mode: FrameMode | undefined): SessionEvent[] {
    if (this.configureLock) {
      return [{ type: "error", message: this.configureRejection(frames, mode) }, this.frame(true)];
    }
    this.framesFormat = frames;
    this.frameMode = mode ?? "full";
    this.configureLock = "configure";
    this.advertiseCapabilities = true;
    return [this.frame(true)];
  }

  /** Explain a rejected `configure`: the cause, then every requested setting
   * the session is *not* honoring. Without the second half a host that asked
   * for `mode: "patches"` and kept receiving full frames had nothing in the
   * error to connect the two. */
  private configureRejection(frames: FrameFormat, mode: FrameMode | undefined): string {
    const cause =
      this.configureLock === "startup-flags"
        ? "the --frames/--mode startup flags already negotiated this session"
        : this.configureLock === "configure"
          ? "an earlier configure already negotiated this session"
          : "another command already started the session";
    // Only settings the host actually asked for: `mode` is optional, so an
    // omitted one must not be reported as a rejected "full".
    const ignored: string[] = [];
    if (frames !== this.framesFormat) ignored.push(`frames=${frames} (still ${this.framesFormat})`);
    if (mode !== undefined && mode !== this.frameMode) {
      ignored.push(`mode=${mode} (still ${this.frameMode})`);
    }
    const detail = ignored.length > 0 ? `; ignored ${ignored.join(", ")}` : "";
    return `configure rejected: ${cause}${detail}`;
  }

  /** Re-layout the existing document at live terminal dimensions. Widget
   * values, focus, cursor positions, selections, and negotiation stay intact.
   * Width changes invalidate every host row, so resize is always a full-frame
   * resynchronization point even when patches mode is active. */
  private handleResize(width: number, height?: number): SessionEvent[] {
    const nextWidth = clampTerminalWidth(width);
    if (nextWidth !== this.layout.width) this.layoutCache = undefined;
    this.layout.width = nextWidth;
    this.layout.caps = { ...this.layout.caps, width: nextWidth };
    if (height !== undefined) {
      this.layout.height = clampTerminalHeight(height);
    }
    this.ensureFocusedVisible = true;
    return [this.frame(true, true)];
  }

  private currentWidget(): FocusableWidget | undefined {
    if (this.focusedId == null) return undefined;
    return this.focusables.find((w) => w.id === this.focusedId);
  }

  private inputContext(): InputContext {
    return this.currentWidget()?.name ?? "global";
  }

  private initializeRadioPending(widget: FocusableWidget | undefined): void {
    if (widget?.name !== "radio" || this.widgetState.radioPending.has(widget.id)) return;
    const selected = radioOptionIndex(widget.options ?? [], widget.attrs.value);
    this.widgetState.radioPending.set(widget.id, selected >= 0 ? selected : 0);
  }

  private markWidgetDirty(id: string | null | undefined): void {
    if (!id) return;
    this.dirtyWidgetIds.add(id);
    if (id === this.focusedId) this.ensureFocusedVisible = true;
  }

  private setFocusedId(id: string | null): void {
    if (id === this.focusedId) return;
    const previous = this.currentWidget();
    if (previous?.name === "radio") this.widgetState.radioPending.delete(previous.id);
    this.markWidgetDirty(this.focusedId);
    this.focusedId = id;
    this.initializeRadioPending(this.currentWidget());
    this.markWidgetDirty(id);
    this.ensureFocusedVisible = true;
  }

  private keepFocusedWidgetVisible(
    hits: readonly WidgetHit[],
    totalRows: number,
    visibleRows: number,
    activeRow?: number,
  ): void {
    if (!this.focusedId) return;
    const focused = hits.filter((hit) => hit.id === this.focusedId);
    if (focused.length === 0) return;
    const first = Math.min(...focused.map((hit) => hit.row));
    const last = Math.max(...focused.map((hit) => hit.row));
    this.scrollOffset = ensureRowVisible(this.scrollOffset, first, totalRows, visibleRows);
    if (last - first + 1 <= visibleRows) {
      this.scrollOffset = ensureRowVisible(this.scrollOffset, last, totalRows, visibleRows);
    } else if (activeRow !== undefined) {
      this.scrollOffset = ensureRowVisible(this.scrollOffset, activeRow, totalRows, visibleRows);
    }
  }

  /** Cursor position for a given input, lazily defaulting to (and caching) end-of-value. */
  private cursorFor(w: FocusableWidget): number {
    const len = graphemes(w.attrs.value ?? "").length;
    let pos = this.widgetState.cursor.get(w.id);
    if (pos == null || pos > len) {
      pos = len;
      this.widgetState.cursor.set(w.id, pos);
    }
    return pos;
  }

  private moveCursor(w: FocusableWidget, delta: number): void {
    const len = graphemes(w.attrs.value ?? "").length;
    const pos = this.cursorFor(w);
    this.widgetState.cursor.set(w.id, Math.max(0, Math.min(len, pos + delta)));
  }

  private textareaContentWidth(id: string, hits: readonly WidgetHit[] = this.lastHits): number {
    const hit = hits.find(
      (candidate) => candidate.id === id && candidate.kind === "textareaContent",
    );
    return Math.max(1, hit ? hit.colEnd - hit.colStart : this.layout.width - 4);
  }

  private textareaGeometry(
    w: FocusableWidget,
    hits: readonly WidgetHit[] = this.lastHits,
  ): {
    value: string;
    lines: ReturnType<typeof textareaVisualLines>;
    rows: number;
  } {
    const value = w.attrs.value ?? "";
    const lines = textareaVisualLines(value, this.textareaContentWidth(w.id, hits), {
      ambiguousWide: this.layout.caps.ambiguousWide,
    });
    return {
      value,
      lines,
      rows: textareaVisibleRows(w.attrs, lines.length),
    };
  }

  private keepTextareaCursorVisible(
    w: FocusableWidget,
    hits: readonly WidgetHit[] = this.lastHits,
  ): number {
    const geometry = this.textareaGeometry(w, hits);
    const cursor = graphemeToTextareaVisual(geometry.value, this.cursorFor(w), geometry.lines, {
      ambiguousWide: this.layout.caps.ambiguousWide,
    });
    const current = this.widgetState.textareaScrollOffsets.get(w.id) ?? 0;
    this.widgetState.textareaScrollOffsets.set(
      w.id,
      clampTextareaScroll(current, cursor.line, geometry.lines.length, geometry.rows),
    );
    return cursor.line;
  }

  private handleKey(key: KeyName, modifiers?: KeyModifiers): SessionEvent[] {
    const routed = routeKey(this.inputContext(), normalizeKey(key, modifiers));
    if (routed.target === "noop") return [this.frame()];
    if (routed.target === "widget") return this.handleWidgetKey(routed.key);
    return this.handleGlobalKey(routed.key.key);
  }

  private handleGlobalKey(key: KeyName): SessionEvent[] {
    switch (key) {
      case "tab":
      case "down":
        this.setFocusedId(nextFocusId(this.focusables, this.focusedId ?? undefined) ?? null);
        return [this.frame()];
      case "shiftTab":
      case "up":
        this.setFocusedId(prevFocusId(this.focusables, this.focusedId ?? undefined) ?? null);
        return [this.frame()];
      case "escape":
        this.setFocusedId(null);
        return [this.frame()];
      case "pageUp":
        return this.pageViewport(-1);
      case "pageDown":
        return this.pageViewport(1);
      default:
        // routeKey sends only focus, Escape, and paging keys here; reserved
        // keys such as f1–f12 are routed to `noop` before reaching this switch.
        return [this.frame()];
    }
  }

  private handleWidgetKey(key: NormalizedKey): SessionEvent[] {
    const widget = this.currentWidget();
    if (!widget) return [this.frame()];
    switch (widget.name) {
      case "button":
      case "checkbox":
        return key.key === "enter" ? this.activateFocused() : [this.frame()];
      case "input":
        return this.handleInputKey(widget, key);
      case "radio":
        return this.handleRadioKey(widget, key.key);
      case "textarea":
        return this.handleTextareaKey(widget, key);
      case "scroll":
        if (key.key === "pageUp" || key.key === "pageDown") {
          return this.scrollFocusedRegion(
            (key.key === "pageUp" ? -1 : 1) *
              Math.max(1, (this.widgetState.scrollRegionRuntime.get(widget.id)?.rows ?? 1) - 1),
          );
        }
        return [this.frame()];
    }
  }

  private handleInputKey(widget: FocusableWidget, key: NormalizedKey): SessionEvent[] {
    switch (key.key) {
      case "enter":
        return this.activateFocused();
      case "backspace":
        return this.backspaceFocused();
      case "delete":
        return this.deleteFocused();
      case "left":
        if (this.widgetState.untouchedDefault.delete(widget.id))
          this.widgetState.cursor.set(widget.id, 0);
        else this.moveCursor(widget, -1);
        break;
      case "right":
        if (this.widgetState.untouchedDefault.delete(widget.id)) {
          this.widgetState.cursor.set(widget.id, graphemes(widget.attrs.value ?? "").length);
        } else {
          this.moveCursor(widget, 1);
        }
        break;
      case "home":
        this.widgetState.untouchedDefault.delete(widget.id);
        this.widgetState.cursor.set(widget.id, 0);
        break;
      case "end":
        this.widgetState.untouchedDefault.delete(widget.id);
        this.widgetState.cursor.set(widget.id, graphemes(widget.attrs.value ?? "").length);
        break;
      default:
        return [this.frame()];
    }
    this.markWidgetDirty(widget.id);
    return [this.frame()];
  }

  private handleRadioKey(widget: FocusableWidget, key: KeyName): SessionEvent[] {
    const options = widget.options ?? [];
    if (options.length === 0) return [this.frame()];
    this.initializeRadioPending(widget);
    const current = this.widgetState.radioPending.get(widget.id) ?? 0;
    if (key === "enter") return this.confirmRadio(widget);
    const delta = key === "left" || key === "up" ? -1 : key === "right" || key === "down" ? 1 : 0;
    if (delta !== 0) {
      this.widgetState.radioPending.set(
        widget.id,
        Math.max(0, Math.min(options.length - 1, current + delta)),
      );
      this.markWidgetDirty(widget.id);
    }
    return [this.frame()];
  }

  private handleTextareaKey(widget: FocusableWidget, key: NormalizedKey): SessionEvent[] {
    if (key.ctrl && key.key === "enter") {
      this.setFocusedId(nextFocusId(this.focusables, widget.id) ?? null);
      return [this.frame()];
    }
    switch (key.key) {
      case "enter":
        return this.insertText(widget, "\n");
      case "backspace":
        return this.backspaceFocused();
      case "delete":
        return this.deleteFocused();
      case "left":
      case "right": {
        if (this.widgetState.untouchedDefault.delete(widget.id)) {
          this.widgetState.cursor.set(
            widget.id,
            key.key === "left" ? 0 : graphemes(widget.attrs.value ?? "").length,
          );
        } else {
          this.moveCursor(widget, key.key === "left" ? -1 : 1);
        }
        this.updateTextareaPreferredColumn(widget);
        this.keepTextareaCursorVisible(widget);
        this.markWidgetDirty(widget.id);
        return [this.frame()];
      }
      case "up":
      case "down":
        this.moveTextareaVertically(widget, key.key === "up" ? -1 : 1);
        return [this.frame()];
      case "home":
      case "end":
        this.moveTextareaLineEdge(widget, key.key === "home" ? "start" : "end");
        return [this.frame()];
      case "pageUp":
      case "pageDown":
        return this.pageTextarea(widget, key.key === "pageUp" ? -1 : 1);
      default:
        return [this.frame()];
    }
  }

  private handleChar(char: string): SessionEvent[] {
    const w = this.currentWidget();
    if (!w) return [this.frame()];

    if (w.name === "button" || w.name === "checkbox") {
      // Space activates focused controls, same as Enter; other characters are ignored.
      return char === " " ? this.activateFocused() : [this.frame()];
    }
    if (w.name === "radio") return char === " " ? this.confirmRadio(w) : [this.frame()];
    if (w.name === "scroll") return [this.frame()];

    const normalized = char.replace(/\r\n?/g, "\n");
    const clean =
      w.name === "textarea"
        ? sanitizeText(normalized)
        : sanitizeText(normalized).replace(/\n/g, "");
    if (clean === "") return [this.frame()];
    return this.insertText(w, clean);
  }

  private insertText(w: FocusableWidget, clean: string): SessionEvent[] {
    const inserted = graphemes(clean);

    if (this.widgetState.untouchedDefault.delete(w.id)) {
      // The default was "selected" — typing overwrites it outright, like a browser.
      const value = clean;
      w.attrs.value = value;
      this.widgetState.cursor.set(w.id, inserted.length);
      if (w.name === "textarea") {
        this.updateTextareaPreferredColumn(w);
        this.keepTextareaCursorVisible(w);
      }
      this.markWidgetDirty(w.id);
      this.markEdited(w);
      return [{ type: "change", id: w.id, value }, this.frame()];
    }

    const chars = graphemes(w.attrs.value ?? "");
    const pos = this.cursorFor(w);
    chars.splice(pos, 0, ...inserted);
    const value = chars.join("");
    w.attrs.value = value;
    this.widgetState.cursor.set(w.id, pos + inserted.length);
    if (w.name === "textarea") {
      this.updateTextareaPreferredColumn(w);
      this.keepTextareaCursorVisible(w);
    }
    this.markWidgetDirty(w.id);
    this.markEdited(w);
    return [{ type: "change", id: w.id, value }, this.frame()];
  }

  private backspaceFocused(): SessionEvent[] {
    const w = this.currentWidget();
    if (!w || (w.name !== "input" && w.name !== "textarea")) return [this.frame()];

    if (this.widgetState.untouchedDefault.delete(w.id)) {
      // The default was "selected" — Backspace clears it in one press, like a browser.
      w.attrs.value = "";
      this.widgetState.cursor.set(w.id, 0);
      if (w.name === "textarea") this.widgetState.textareaScrollOffsets.set(w.id, 0);
      this.markWidgetDirty(w.id);
      this.markEdited(w);
      return [{ type: "change", id: w.id, value: "" }, this.frame()];
    }

    const chars = graphemes(w.attrs.value ?? "");
    const pos = this.cursorFor(w);
    if (pos === 0) return [this.frame()];
    chars.splice(pos - 1, 1);
    const value = chars.join("");
    w.attrs.value = value;
    this.widgetState.cursor.set(w.id, pos - 1);
    if (w.name === "textarea") {
      this.updateTextareaPreferredColumn(w);
      this.keepTextareaCursorVisible(w);
    }
    this.markWidgetDirty(w.id);
    this.markEdited(w);
    return [{ type: "change", id: w.id, value }, this.frame()];
  }

  private deleteFocused(): SessionEvent[] {
    const w = this.currentWidget();
    if (!w || (w.name !== "input" && w.name !== "textarea")) return [this.frame()];

    if (this.widgetState.untouchedDefault.delete(w.id)) {
      w.attrs.value = "";
      this.widgetState.cursor.set(w.id, 0);
      if (w.name === "textarea") this.widgetState.textareaScrollOffsets.set(w.id, 0);
      this.markWidgetDirty(w.id);
      this.markEdited(w);
      return [{ type: "change", id: w.id, value: "" }, this.frame()];
    }

    const chars = graphemes(w.attrs.value ?? "");
    const pos = this.cursorFor(w);
    if (pos >= chars.length) return [this.frame()];
    chars.splice(pos, 1);
    const value = chars.join("");
    w.attrs.value = value;
    if (w.name === "textarea") {
      this.updateTextareaPreferredColumn(w);
      this.keepTextareaCursorVisible(w);
    }
    this.markWidgetDirty(w.id);
    this.markEdited(w);
    return [{ type: "change", id: w.id, value }, this.frame()];
  }

  private updateTextareaPreferredColumn(w: FocusableWidget): void {
    const geometry = this.textareaGeometry(w);
    const visual = graphemeToTextareaVisual(geometry.value, this.cursorFor(w), geometry.lines, {
      ambiguousWide: this.layout.caps.ambiguousWide,
    });
    this.widgetState.preferredCol.set(w.id, visual.col);
  }

  private moveTextareaVertically(w: FocusableWidget, direction: 1 | -1): void {
    this.widgetState.untouchedDefault.delete(w.id);
    const geometry = this.textareaGeometry(w);
    const measure = { ambiguousWide: this.layout.caps.ambiguousWide };
    const current = graphemeToTextareaVisual(
      geometry.value,
      this.cursorFor(w),
      geometry.lines,
      measure,
    );
    const preferred = this.widgetState.preferredCol.get(w.id) ?? current.col;
    const targetLine = Math.max(0, Math.min(geometry.lines.length - 1, current.line + direction));
    this.widgetState.cursor.set(
      w.id,
      textareaVisualToGrapheme(geometry.value, targetLine, preferred, geometry.lines, measure),
    );
    this.widgetState.preferredCol.set(w.id, preferred);
    this.keepTextareaCursorVisible(w);
    this.markWidgetDirty(w.id);
  }

  private moveTextareaLineEdge(w: FocusableWidget, edge: "start" | "end"): void {
    this.widgetState.untouchedDefault.delete(w.id);
    const geometry = this.textareaGeometry(w);
    const current = graphemeToTextareaVisual(geometry.value, this.cursorFor(w), geometry.lines, {
      ambiguousWide: this.layout.caps.ambiguousWide,
    });
    const line = geometry.lines[current.line];
    if (line) this.widgetState.cursor.set(w.id, edge === "start" ? line.start : line.end);
    this.updateTextareaPreferredColumn(w);
    this.keepTextareaCursorVisible(w);
    this.markWidgetDirty(w.id);
  }

  private pageTextarea(w: FocusableWidget, direction: 1 | -1): SessionEvent[] {
    const geometry = this.textareaGeometry(w);
    const current = this.widgetState.textareaScrollOffsets.get(w.id) ?? 0;
    const delta = direction * Math.max(1, geometry.rows - 1);
    const result = applyScrollDelta(current, delta, geometry.lines.length, geometry.rows);
    this.widgetState.textareaScrollOffsets.set(w.id, result.next);
    if (result.consumed !== 0) this.markWidgetDirty(w.id);
    if (result.residual !== 0) this.applyDocumentScroll(result.residual);
    return [this.frame()];
  }

  private confirmRadio(w: FocusableWidget): SessionEvent[] {
    const options = w.options ?? [];
    if (options.length === 0) return [this.frame()];
    this.initializeRadioPending(w);
    const index = Math.max(
      0,
      Math.min(options.length - 1, this.widgetState.radioPending.get(w.id) ?? 0),
    );
    const value = options[index]!.value;
    if (w.attrs.value === value) return [this.frame()];
    w.attrs.value = value;
    this.markWidgetDirty(w.id);
    this.markEdited(w);
    return [{ type: "change", id: w.id, value }, this.frame()];
  }

  private pageViewport(direction: 1 | -1): SessionEvent[] {
    const visibleRows = this.layout.height;
    if (!this.layoutCache || visibleRows === undefined) return [this.frame()];
    const totalRows = this.layoutCache.physicalLines().length;
    if (totalRows <= visibleRows) return [this.frame()];
    this.scrollOffset = scrollByPage(this.scrollOffset, direction, totalRows, visibleRows);
    this.ensureFocusedVisible = false;
    return [this.frame()];
  }

  private applyDocumentScroll(rows: number): number {
    const visibleRows = this.layout.height;
    if (!this.layoutCache || visibleRows === undefined) return rows;
    const totalRows = this.layoutCache.physicalLines().length;
    if (totalRows <= visibleRows) return rows;
    const result = applyScrollDelta(this.scrollOffset, rows, totalRows, visibleRows);
    this.scrollOffset = result.next;
    this.ensureFocusedVisible = false;
    return result.residual;
  }

  private handleScroll(rows: number): SessionEvent[] {
    const widget = this.currentWidget();
    if (widget?.name === "scroll") return this.scrollFocusedRegion(rows);
    if (widget?.name === "textarea") {
      const geometry = this.textareaGeometry(widget);
      const current = this.widgetState.textareaScrollOffsets.get(widget.id) ?? 0;
      const result = applyScrollDelta(current, rows, geometry.lines.length, geometry.rows);
      this.widgetState.textareaScrollOffsets.set(widget.id, result.next);
      if (result.consumed !== 0) this.markWidgetDirty(widget.id);
      if (result.residual !== 0) this.applyDocumentScroll(result.residual);
      return [this.frame()];
    }
    this.applyDocumentScroll(rows);
    return [this.frame()];
  }

  private scrollFocusedRegion(rows: number): SessionEvent[] {
    const widget = this.currentWidget();
    if (widget?.name !== "scroll") {
      this.applyDocumentScroll(rows);
      return [this.frame()];
    }
    const state = this.widgetState.scrollRegionRuntime.get(widget.id);
    if (!state) {
      this.applyDocumentScroll(rows);
      return [this.frame()];
    }
    const result = applyScrollDelta(state.offset, rows, state.total, state.rows);
    state.offset = result.next;
    if (result.consumed !== 0) this.markWidgetDirty(widget.id);
    if (result.residual !== 0) this.applyDocumentScroll(result.residual);
    return [this.frame()];
  }

  private activateFocused(): SessionEvent[] {
    const w = this.currentWidget();
    if (!w) return [this.frame()];
    switch (w.name) {
      case "button": {
        const target = this.submitTarget(w);
        if (target.requested) return this.submitForm(target.form);
        return [{ type: "click", id: w.id, values: this.values() }, this.frame()];
      }
      case "checkbox": {
        const checked = !isChecked(w.attrs);
        w.attrs.checked = String(checked);
        this.markWidgetDirty(w.id);
        return [{ type: "toggle", id: w.id, checked }, this.frame()];
      }
      case "input":
        // Enter commits the value (already live via "change" events) and
        // moves on, never submitting: even inside a `:::form`, submission is
        // an explicit `::button{submit}` activation (see submitForm).
        this.setFocusedId(nextFocusId(this.focusables, this.focusedId ?? undefined) ?? null);
        return [this.frame()];
      case "radio":
        return this.confirmRadio(w);
      case "textarea":
      case "scroll":
        return [this.frame()];
    }
  }

  /**
   * Activate a submit button in `formId`. On success it emits `submit` *instead
   * of* `click`, so an activation is exactly one event and a host implementing
   * both handlers cannot double-fire. On failure it reveals the form's fields
   * (so the error rows render) and answers with `error`, naming failing ids and
   * never any value — a masked field must not leak through the error channel.
   * `error` already completes its command, so host loops keep their discipline.
   */
  private submitForm(formId: string | undefined): SessionEvent[] {
    if (formId === undefined) {
      return [
        {
          type: "error",
          message: "submit: this button is not inside a :::form and names none",
        },
        this.frame(),
      ];
    }
    if (!this.focusables.some((w) => w.form === formId)) {
      return [
        { type: "error", message: `submit: no form '${formId}' in this document` },
        this.frame(),
      ];
    }
    for (const w of this.focusables) {
      if (w.form === formId) this.widgetState.revealedFields.add(w.id);
    }
    const errors = this.computeFieldErrors();
    if (errors.size > 0) {
      return [
        {
          type: "error",
          message: `form '${formId}' is invalid: ${[...errors.keys()].join(", ")}`,
        },
        this.frame(),
      ];
    }
    return [{ type: "submit", form: formId, values: this.values() }, this.frame()];
  }

  /** Resolve a click at `(row, col)` (0-indexed into the last frame) to a widget,
   * focus it, and activate it if it's a button/checkbox (matches Enter). */
  private handlePointer(row: number, col: number): SessionEvent[] {
    if (row >= this.lastFrameRows) return [this.frame()];
    const hit = hitAt(this.lastHits, this.lastFrameOffset + row, col);
    if (!hit) return [this.frame()];
    const renderedFocusedId = this.focusedId;
    this.setFocusedId(hit.id);
    const w = this.currentWidget();
    if (w?.name === "button" || w?.name === "checkbox") return this.activateFocused();
    if (w?.name === "radio" && hit.kind === "radioOption" && hit.value !== undefined) {
      const index = radioOptionIndex(w.options ?? [], hit.value);
      if (index >= 0) {
        this.widgetState.radioPending.set(w.id, index);
        this.markWidgetDirty(w.id);
        return this.confirmRadio(w);
      }
    }
    if (w?.name === "textarea" && hit.kind === "textareaContent") {
      const line = Number(hit.value);
      if (Number.isInteger(line)) {
        const geometry = this.textareaGeometry(w);
        let visualCol = col - hit.colStart;
        // A focused textarea paints a one-cell caret into its content. That
        // cell is presentation-only, so clicks after it must be translated
        // back into the underlying text's cell coordinates.
        if (renderedFocusedId === w.id && !this.widgetState.untouchedDefault.has(w.id)) {
          const renderedCursor = graphemeToTextareaVisual(
            geometry.value,
            this.cursorFor(w),
            geometry.lines,
            { ambiguousWide: this.layout.caps.ambiguousWide },
          );
          if (renderedCursor.line === line && visualCol > renderedCursor.col) {
            visualCol -= 1;
          }
        }
        this.widgetState.untouchedDefault.delete(w.id);
        this.widgetState.cursor.set(
          w.id,
          textareaVisualToGrapheme(geometry.value, line, visualCol, geometry.lines, {
            ambiguousWide: this.layout.caps.ambiguousWide,
          }),
        );
        this.updateTextareaPreferredColumn(w);
        this.keepTextareaCursorVisible(w);
        this.markWidgetDirty(w.id);
      }
    }
    return [this.frame()];
  }

  private handleUpdate(rawId: string, rawProps: Record<string, string>): SessionEvent[] {
    // In-process callers reach here without decodeCommand, so the wire's
    // shape/budget checks are repeated with the same messages.
    const checked = checkUpdateCommand(rawId, rawProps);
    if (!checked.ok) return [{ type: "error", message: checked.error }, this.frame()];
    const { id, props } = checked;
    const widget = this.updatables.find((candidate) => candidate.id === id);
    if (!widget) {
      return [{ type: "error", message: `unknown update id '${sanitizeLabel(id)}'` }, this.frame()];
    }
    if (Object.keys(props).length === 0) {
      return [
        { type: "error", message: 'update command needs at least one prop in "props"' },
        this.frame(),
      ];
    }
    const validated = validateUpdateProps(widget, props);
    if (!validated.ok) {
      return [{ type: "error", message: sanitizeLabel(validated.error) }, this.frame()];
    }
    applyUpdateProps(widget, validated.sanitized);
    this.markWidgetDirty(id);
    return [this.frame()];
  }

  private mutationTarget(id: string): MutationTarget | undefined {
    return this.mutationTargets.find((candidate) => candidate.id === id);
  }

  private mutationError(target: string, detail?: string): SessionEvent[] {
    const message =
      detail ??
      (this.focusables.some((widget) => widget.id === target) ||
      this.updatables.some((widget) => widget.id === target)
        ? `target '${target}' is not a mutation container`
        : `unknown mutation target '${target}'`);
    return [{ type: "error", message: sanitizeLabel(message) }, this.frame()];
  }

  private parsedMutationFragment(
    operation: "append" | "replace",
    markup: string,
    format: DocFormat | undefined,
    context: { inScroll?: boolean } = {},
  ): ReturnType<typeof parseMutationFragment> {
    const budget = checkMarkupBudget(operation, markup);
    if (!budget.ok) return budget;
    return parseMutationFragment(markup, format, this.sanitizeOpts, this.diags, context);
  }

  /** Copy user-edited widget values (and checkbox/radio selections) from a
   * previous document's focusables onto the same-id widgets in a freshly
   * parsed/reconciled document. This is the single place live values are
   * re-glued after the AST is regenerated — see docs/architecture.md. */
  private carryWidgetValues(
    previousFocusables: FocusableWidget[],
    nextFocusables: FocusableWidget[],
  ): void {
    const previousById = new Map(previousFocusables.map((widget) => [widget.id, widget] as const));
    for (const widget of nextFocusables) {
      const previous = previousById.get(widget.id);
      if (!previous) continue;
      if (widget.name === "input" && previous.name === "input") {
        widget.attrs.value = previous.attrs.value;
      }
      if (widget.name === "textarea" && previous.name === "textarea") {
        widget.attrs.value = previous.attrs.value;
      }
      if (widget.name === "checkbox" && previous.name === "checkbox") {
        widget.attrs.checked = previous.attrs.checked;
      }
      if (widget.name === "radio" && previous.name === "radio") {
        const value = previous.attrs.value;
        if (value && (widget.options ?? []).some((option) => option.value === value)) {
          widget.attrs.value = value;
        }
      }
    }
  }

  /** Commit one accepted document transition. Full renders reset editing defaults
   * and scroll; mutations retain them. Only safe appends keep incremental layout. */
  private transitionDocument(
    doc: TDoc,
    blockCount: number,
    policy: { kind: "render" } | { kind: "mutation"; dirtyTarget?: string },
  ): void {
    // Follow a visible focus target when content above it grows. If the user
    // deliberately scrolled away, preserve that reading position instead.
    const focusWasVisible = this.lastHits.some(
      (hit) =>
        hit.id === this.focusedId &&
        hit.row >= this.lastFrameOffset &&
        hit.row < this.lastFrameOffset + this.lastFrameRows,
    );
    const previousFocusables = this.focusables;
    const previousUntouched = new Set(this.widgetState.untouchedDefault);
    this.doc = doc;
    this.documentBlockCount = blockCount;
    this.canvasDirty = true;
    const previousRadioPending = new Map(this.widgetState.radioPending);
    const identity = collectInteractiveWidgets(this.doc, this.diags, this.idOwners);
    this.idOwners = identity.owners;
    const nextFocusables = identity.focusables;
    const previousById = new Map(previousFocusables.map((widget) => [widget.id, widget] as const));
    this.carryWidgetValues(previousFocusables, nextFocusables);

    const previousFocus = this.focusedId;
    this.focusables = nextFocusables;
    this.updatables = identity.updatables;
    this.mutationTargets = identity.mutationTargets;
    // Re-home focus only when the focused widget disappeared (or nothing could
    // be focused before). A null focus the user chose with Escape survives a
    // mutation, so a streamed append neither steals focus nor scrolls away
    // from the reading position; a full render still starts focused.
    const focusIntentionallyCleared =
      this.focusedId == null && previousFocusables.length > 0 && policy.kind === "mutation";
    if (
      !focusIntentionallyCleared &&
      (this.focusedId == null || !nextFocusables.some((widget) => widget.id === this.focusedId))
    ) {
      this.focusedId = nextFocusables[0]?.id ?? null;
    }
    if (this.focusedId !== previousFocus || policy.kind === "render" || focusWasVisible)
      this.ensureFocusedVisible = true;

    const survivingIds = new Set(nextFocusables.map((widget) => widget.id));
    this.widgetState.pruneTransient(survivingIds);

    this.widgetState.untouchedDefault.clear();
    for (const widget of nextFocusables) {
      if (widget.name !== "input" && widget.name !== "textarea") continue;
      const previous = previousById.get(widget.id);
      const sameKind = previous?.name === widget.name;
      if (
        (policy.kind === "render" && (widget.attrs.value ?? "") !== "") ||
        (policy.kind === "mutation" && sameKind && previousUntouched.has(widget.id)) ||
        (!sameKind && (widget.attrs.value ?? "") !== "")
      ) {
        this.widgetState.untouchedDefault.add(widget.id);
      }
    }
    this.widgetState.radioPending.clear();
    for (const widget of nextFocusables) {
      if (
        policy.kind === "render" ||
        widget.name !== "radio" ||
        previousById.get(widget.id)?.name !== "radio"
      )
        continue;
      const pending = previousRadioPending.get(widget.id);
      const optionCount = widget.options?.length ?? 0;
      if (pending !== undefined && optionCount > 0) {
        this.widgetState.radioPending.set(
          widget.id,
          Math.max(0, Math.min(optionCount - 1, pending)),
        );
      }
    }
    this.initializeRadioPending(this.currentWidget());
    if (policy.kind === "mutation" && policy.dirtyTarget) {
      this.markWidgetDirty(policy.dirtyTarget);
    } else {
      this.layoutCache = undefined;
      this.dirtyWidgetIds.clear();
    }
    if (policy.kind === "render") this.scrollOffset = 0;
  }

  private handleAppend(
    targetId: string,
    markup: string,
    format: DocFormat | undefined,
  ): SessionEvent[] {
    const target = this.mutationTarget(targetId);
    if (!target) return this.mutationError(targetId);
    const parsed = this.parsedMutationFragment("append", markup, format, {
      inScroll: target.name === "scroll",
    });
    if (!parsed.ok) {
      return this.mutationError(targetId, `append failed for '${targetId}': ${parsed.error}`);
    }
    if (target.block.children.length + parsed.blocks.length > MAX_MUTATION_TARGET_CHILDREN) {
      return this.mutationError(
        targetId,
        `append would exceed the ${MAX_MUTATION_TARGET_CHILDREN}-child target limit`,
      );
    }
    const appendedBlockCount = countBlocks(parsed.blocks);
    if (this.documentBlockCount + appendedBlockCount > MAX_DOCUMENT_BLOCKS) {
      return this.mutationError(
        targetId,
        `append would exceed the ${MAX_DOCUMENT_BLOCKS}-block document limit`,
      );
    }

    target.block.children = [...target.block.children, ...parsed.blocks];
    const forceFull = containsFootnoteContent(parsed.blocks);
    this.transitionDocument(this.doc, this.documentBlockCount + appendedBlockCount, {
      kind: "mutation",
      dirtyTarget: forceFull ? undefined : targetId,
    });
    return [this.frame(forceFull)];
  }

  private handleReplace(
    targetId: string,
    markup: string,
    format: DocFormat | undefined,
  ): SessionEvent[] {
    const target = this.mutationTarget(targetId);
    if (!target) return this.mutationError(targetId);
    const parsed = this.parsedMutationFragment("replace", markup, format);
    if (!parsed.ok) {
      return this.mutationError(targetId, `replace failed for '${targetId}': ${parsed.error}`);
    }
    const removedBlockCount = countBlocks([target.block]);
    const nextCount = this.documentBlockCount - removedBlockCount + countBlocks(parsed.blocks);
    if (nextCount > MAX_DOCUMENT_BLOCKS) {
      return this.mutationError(
        targetId,
        `replace would exceed the ${MAX_DOCUMENT_BLOCKS}-block document limit`,
      );
    }

    target.parent.splice(target.index, 1, ...parsed.blocks);
    this.transitionDocument(this.doc, nextCount, { kind: "mutation" });
    return [this.frame(true)];
  }

  private handleRemove(targetId: string): SessionEvent[] {
    const target = this.mutationTarget(targetId);
    if (!target) return this.mutationError(targetId);
    const removedBlockCount = countBlocks([target.block]);
    target.parent.splice(target.index, 1);
    this.transitionDocument(this.doc, this.documentBlockCount - removedBlockCount, {
      kind: "mutation",
    });
    return [this.frame(true)];
  }

  private handleRender(markup: string, format: DocFormat | undefined): SessionEvent[] {
    const budget = checkMarkupBudget("render", markup);
    if (!budget.ok) return [{ type: "error", message: budget.error }, this.frame(true)];
    let newDoc: TDoc;
    try {
      newDoc = documentCompilers[format ?? "teml"].document(markup, this.diags, {
        sanitize: this.sanitizeOpts,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return [{ type: "error", message: `render failed: ${msg}` }, this.frame(true)];
    }

    const renderedBlockCount = countBlocks(newDoc.blocks);
    if (renderedBlockCount > MAX_DOCUMENT_BLOCKS) {
      return [
        {
          type: "error",
          message: `render would exceed the ${MAX_DOCUMENT_BLOCKS}-block document limit`,
        },
        this.frame(true),
      ];
    }
    this.transitionDocument(newDoc, renderedBlockCount, { kind: "render" });

    // A swapped document invalidates the host's row state — re-sync in full.
    return [this.frame(true)];
  }

  private frame(forceFull = false, reflow = false): SessionEvent {
    const focused = this.currentWidget();
    const isText = focused?.name === "input" || focused?.name === "textarea";
    const selectionActive = isText && this.widgetState.untouchedDefault.has(focused.id);
    const cursorPos = isText && !selectionActive ? this.cursorFor(focused) : undefined;
    const hits: WidgetHit[] = [];
    // Single validation site: the same map gates submit (activateFocused) and
    // feeds layout. `formIds()` is empty for form-free documents, so this
    // returns immediately and output stays byte-identical.
    const fieldErrors = this.computeFieldErrors();
    for (const id of new Set([...this.lastFieldErrors.keys(), ...fieldErrors.keys()])) {
      if (this.lastFieldErrors.get(id) !== fieldErrors.get(id)) this.markWidgetDirty(id);
    }
    this.lastFieldErrors = fieldErrors;
    const opts: LayoutOpts = {
      width: this.layout.width,
      theme: this.layout.theme,
      caps: this.layout.caps,
      wrapCode: this.layout.wrapCode,
      showUrls: this.layout.showUrls,
      diags: this.diags,
      focusedId: this.focusedId ?? undefined,
      cursorPos,
      selectionActive,
      radioPending: this.widgetState.radioPending,
      textareaScrollOffsets: this.widgetState.textareaScrollOffsets,
      scrollRegionRuntime: this.widgetState.scrollRegionRuntime,
      canvas: this.canvases(),
      fields: this.layout.fields,
      fieldErrors,
      hits,
    };
    if (!this.layoutCache) {
      this.layoutCache = new InteractiveLayoutCache(this.doc, opts);
    } else {
      this.layoutCache.update(opts, this.dirtyWidgetIds);
    }
    this.dirtyWidgetIds.clear();

    let activeRow: number | undefined;
    if (focused?.name === "textarea" && !selectionActive) {
      let cursorLine: number;
      if (reflow) {
        const previousOffset = this.widgetState.textareaScrollOffsets.get(focused.id) ?? 0;
        cursorLine = this.keepTextareaCursorVisible(focused, this.layoutCache.hits());
        if ((this.widgetState.textareaScrollOffsets.get(focused.id) ?? 0) !== previousOffset) {
          this.layoutCache.update(opts, new Set([focused.id]));
        }
      } else {
        const geometry = this.textareaGeometry(focused, this.layoutCache.hits());
        cursorLine = graphemeToTextareaVisual(
          geometry.value,
          this.cursorFor(focused),
          geometry.lines,
          { ambiguousWide: this.layout.caps.ambiguousWide },
        ).line;
      }
      activeRow = this.layoutCache
        .hits()
        .find(
          (hit) =>
            hit.id === focused.id &&
            hit.kind === "textareaContent" &&
            hit.value === String(cursorLine),
        )?.row;
    }

    const physical = this.layoutCache.physicalLines();
    const totalRows = physical.length;
    const visibleRows = this.layout.height;
    const viewportActive = visibleRows !== undefined && totalRows > visibleRows;
    let lines = physical;
    let viewport: ViewportMeta | undefined;
    if (viewportActive) {
      this.scrollOffset = clampScrollRow(this.scrollOffset, totalRows, visibleRows);
      if (this.ensureFocusedVisible) {
        this.keepFocusedWidgetVisible(this.layoutCache.hits(), totalRows, visibleRows, activeRow);
      }
      lines = sliceDocumentLines(physical, this.scrollOffset, visibleRows);
      viewport = {
        offset: this.scrollOffset,
        height: lines.length,
        total: totalRows,
      };
    } else {
      this.scrollOffset = 0;
    }
    this.ensureFocusedVisible = false;
    this.lastHits = this.layoutCache.hits();
    this.lastFrameOffset = this.scrollOffset;
    this.lastFrameRows = viewport?.height ?? totalRows;
    this.seq += 1;
    // Only the negotiated payload is rendered at all (null for the rest).
    const plain = this.framesFormat !== "ansi" ? renderPlain(lines) : null;
    const ansi = this.framesFormat !== "plain" ? renderAnsi(lines, this.layout.caps) : null;
    const rows = {
      plain: plain === null ? null : splitRows(plain),
      ansi: ansi === null ? null : splitRows(ansi),
    };
    const visibleStart = viewport?.offset ?? 0;
    const visibleEnd = visibleStart + (viewport?.height ?? totalRows);
    const scrollRegions: ScrollRegionMeta[] = [];
    for (const widget of this.focusables) {
      if (widget.name !== "scroll") continue;
      const state = this.widgetState.scrollRegionRuntime.get(widget.id);
      if (!state) continue;
      const regionHits = this.lastHits.filter(
        (hit) => hit.id === widget.id && hit.kind === "scroll",
      );
      if (
        regionHits.length === 0 ||
        regionHits.every((hit) => hit.row < visibleStart || hit.row >= visibleEnd)
      ) {
        continue;
      }
      scrollRegions.push({
        id: widget.id,
        offset: state.offset,
        height: state.rows,
        total: state.total,
      });
    }

    // Patches mode diffs against the previously emitted frame — but only when
    // that frame is a trustworthy base in the negotiated format. Anything
    // uncertain (first frame, negotiation change, document swap, error path)
    // forces a full frame so the host can never desync.
    const canPatch =
      this.frameMode === "patches" &&
      !forceFull &&
      (rows.plain === null || this.prevRows.plain !== null) &&
      (rows.ansi === null || this.prevRows.ansi !== null);
    if (canPatch) return this.patchFrame(rows, viewport, scrollRegions);

    this.prevRows = rows;
    return {
      type: "frame",
      seq: this.seq,
      focusedId: this.focusedId,
      plain,
      ansi,
      ...(viewport ? { viewport } : {}),
      ...(scrollRegions.length > 0 ? { scrollRegions } : {}),
      ...(this.advertiseCapabilities ? protocolMetadata() : {}),
    };
  }

  /** Diff freshly rendered rows against the previous frame, per negotiated
   * format; a changed row in either format ships both payloads (per the
   * negotiation) so hosts repaint a row wholesale. Truncation/extension is
   * expressed by `rows`, not by patches. */
  private patchFrame(
    rows: { plain: string[] | null; ansi: string[] | null },
    viewport?: ViewportMeta,
    scrollRegions: ScrollRegionMeta[] = [],
  ): SessionEvent {
    const newRows = rows.plain ?? rows.ansi ?? [];
    const patches: FramePatch[] = [];
    for (let row = 0; row < newRows.length; row++) {
      const plainChanged = rows.plain !== null && this.prevRows.plain?.[row] !== rows.plain[row];
      const ansiChanged = rows.ansi !== null && this.prevRows.ansi?.[row] !== rows.ansi[row];
      if (plainChanged || ansiChanged) {
        patches.push({ row, plain: rows.plain?.[row] ?? null, ansi: rows.ansi?.[row] ?? null });
      }
    }
    this.prevRows = rows;
    return {
      type: "frame",
      seq: this.seq,
      focusedId: this.focusedId,
      rows: newRows.length,
      patches,
      ...(viewport ? { viewport } : {}),
      ...(scrollRegions.length > 0 ? { scrollRegions } : {}),
    };
  }
}
