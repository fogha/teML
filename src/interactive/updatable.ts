// interactive/updatable.ts — addressable display widgets and `update` validation.

import type { Block, TDoc } from "../core/index.js";
import type { Diagnostics } from "../core/diagnostics.js";
import { radioOptions } from "./radio.js";
import type { FocusableWidget } from "./focus.js";
import {
  isFocusableContainer,
  isFocusableLeaf,
  isMutationContainer,
  isUpdatableLeaf,
  sanitizeAttrKey,
  sanitizeAttrValue,
  UPDATABLE_MUTABLE_ATTRS,
} from "../teml/directives.js";

export type UpdatableWidget = {
  id: string;
  name: "progress" | "metric";
  attrs: Record<string, string>;
  block: Extract<Block, { type: "leaf" }>;
};

export type MutationTarget = {
  id: string;
  name: string;
  attrs: Record<string, string>;
  block: Extract<Block, { type: "container" }>;
  parent: Block[];
  index: number;
};

function isNonNegativeNumberString(raw: string): boolean {
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n >= 0;
}

/** Validate and sanitize an `update` props object without mutating the widget. */
export function validateUpdateProps(
  widget: UpdatableWidget,
  props: Record<string, string>,
): { ok: true; sanitized: Record<string, string> } | { ok: false; error: string } {
  const allowlist = UPDATABLE_MUTABLE_ATTRS[widget.name];
  const sanitized: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(props)) {
    const key = sanitizeAttrKey(rawKey);
    if (!key || !allowlist?.includes(key)) {
      return {
        ok: false,
        error: `unknown update prop '${rawKey}' for ${widget.name} '${widget.id}'`,
      };
    }
    const value = sanitizeAttrValue(rawValue);
    if (widget.name === "progress" && (key === "value" || key === "max")) {
      if (value !== "" && !isNonNegativeNumberString(value)) {
        return {
          ok: false,
          error: `invalid update prop '${key}' for progress '${widget.id}'`,
        };
      }
    }
    sanitized[key] = value;
  }
  return { ok: true, sanitized };
}

/** Apply a previously validated props object to the live document block. */
export function applyUpdateProps(widget: UpdatableWidget, sanitized: Record<string, string>): void {
  for (const [key, value] of Object.entries(sanitized)) {
    widget.block.attrs[key] = value;
  }
}

/**
 * A duplicate id is made inert by blanking `attrs.id`: layout reads the id to
 * draw focus and record hits, so an ambiguous widget must not carry it into a
 * frame. The blanking lasts for one collection only. The original id is kept
 * here and restored before the next walk, so a duplicate becomes live again
 * once the widget that owned its id is removed.
 */
const INERT_IDS = new WeakMap<Record<string, string>, string>();

function claimedId(attrs: Record<string, string>): string | undefined {
  const original = INERT_IDS.get(attrs);
  if (original !== undefined) {
    INERT_IDS.delete(attrs);
    if ((attrs.id ?? "") === "") attrs.id = original;
  }
  return attrs.id?.trim();
}

type Claim = {
  id: string;
  kind: "focusLeaf" | "focusContainer" | "updatable" | "form" | "mutation";
  block: Extract<Block, { type: "leaf" | "container" }>;
  parent: Block[];
  index: number;
  /** A focusable container that is also a mutation target. */
  mutable: boolean;
  options?: ReturnType<typeof radioOptions>;
  /** Nearest enclosing `:::form` claim (undefined inside an id-less form). */
  form?: Claim;
};

const DUPLICATE_WARNINGS: Record<Claim["kind"], readonly [code: string, noun: string]> = {
  focusLeaf: ["focus-duplicate-id", "focusable"],
  focusContainer: ["focus-duplicate-id", "focusable"],
  updatable: ["update-duplicate-id", "updatable"],
  form: ["form-duplicate-id", "form"],
  mutation: ["mutation-duplicate-id", "mutation target"],
};

/** Every id claim in document order, before duplicates are resolved. */
function walkClaims(
  blocks: Block[],
  claims: Claim[],
  diags: Diagnostics | undefined,
  mutationAllowed: boolean,
  form: Claim | undefined,
): void {
  const walk = (children: Block[], nextMutationAllowed = mutationAllowed, nextForm = form): void =>
    walkClaims(children, claims, diags, nextMutationAllowed, nextForm);

  for (let index = 0; index < blocks.length; index++) {
    const b = blocks[index]!;
    const base = { parent: blocks, index, mutable: false, form };
    switch (b.type) {
      case "leaf": {
        const focusable = isFocusableLeaf(b.name);
        if (!focusable && !isUpdatableLeaf(b.name)) break;
        const id = claimedId(b.attrs);
        if (!id) {
          if (focusable) {
            diags?.warn(
              "focus-missing-id",
              `::${b.name} has no id; it cannot receive keyboard focus`,
            );
          } else {
            diags?.warn(
              "update-missing-id",
              `::${b.name} has no id; it cannot receive live updates`,
            );
          }
          break;
        }
        claims.push({ ...base, id, kind: focusable ? "focusLeaf" : "updatable", block: b });
        break;
      }
      case "list":
        for (const item of b.items) walk(item.blocks);
        break;
      case "quote":
        walk(b.children);
        break;
      case "footnoteDefinition":
        walk(b.children, false);
        break;
      case "container": {
        const mutable = mutationAllowed && isMutationContainer(b.name);
        if (!isFocusableContainer(b.name)) {
          const id = claimedId(b.attrs);
          let claim: Claim | undefined;
          // A form id shares the one widget id namespace, so a form/field
          // collision or a duplicate form id is rejected rather than silently
          // merging two forms' fields under one submit target.
          if (b.name === "form" && id) claim = { ...base, id, kind: "form", block: b };
          else if (mutable && id) claim = { ...base, id, kind: "mutation", block: b };
          if (claim) claims.push(claim);
          // A field's form is the nearest enclosing :::form, so the context
          // has to survive intermediate containers (card, grid, details…).
          walk(b.children, mutationAllowed, b.name === "form" ? claim : form);
          break;
        }
        const id = claimedId(b.attrs);
        if (!id) {
          diags?.warn(
            "focus-missing-id",
            `:::${b.name} has no id; it cannot receive keyboard focus`,
          );
          break;
        }
        const options = b.name === "radio" ? radioOptions(b) : undefined;
        if (b.name === "radio" && options?.length === 0) break;
        const claim: Claim = {
          ...base,
          id,
          kind: "focusContainer",
          block: b,
          mutable,
          ...(options ? { options } : {}),
        };
        // A focusable container is one focus target; its content is not
        // separately addressable.
        claims.push(claim);
        break;
      }
      case "definitionList":
        for (const item of b.items) {
          for (const def of item.definitions) walk(def);
        }
        break;
      default:
        break;
    }
  }
}

/**
 * Collect focusable and updatable widgets in one document-order pass.
 *
 * Ids form one namespace. When several blocks claim an id, the block that
 * owned it in `previousOwners` (the `owners` of the previous collection over
 * the same document) keeps it, so content inserted earlier in the document
 * cannot take over a live widget's id and value. Otherwise the first claim in
 * document order wins. Losing claims stay inert for this collection only.
 */
export function collectInteractiveWidgets(
  doc: TDoc,
  diags?: Diagnostics,
  previousOwners?: ReadonlyMap<string, Record<string, string>>,
): {
  focusables: FocusableWidget[];
  updatables: UpdatableWidget[];
  mutationTargets: MutationTarget[];
  /** Attribute object of the block that owns each claimed id. */
  owners: Map<string, Record<string, string>>;
} {
  const claims: Claim[] = [];
  walkClaims(doc.blocks, claims, diags, true, undefined);

  const preferredPresent = new Set(
    claims
      .filter((claim) => previousOwners?.get(claim.id) === claim.block.attrs)
      .map((claim) => claim.id),
  );
  const live = new Set<Claim>();
  const owners = new Map<string, Record<string, string>>();
  for (const claim of claims) {
    const wins =
      !owners.has(claim.id) &&
      (!preferredPresent.has(claim.id) || previousOwners?.get(claim.id) === claim.block.attrs);
    if (wins) {
      live.add(claim);
      owners.set(claim.id, claim.block.attrs);
      continue;
    }
    const [code, noun] = DUPLICATE_WARNINGS[claim.kind];
    diags?.warn(code, `duplicate ${noun} id '${claim.id}'`);
    INERT_IDS.set(claim.block.attrs, claim.block.attrs.id ?? claim.id);
    claim.block.attrs.id = "";
  }

  const focusables: FocusableWidget[] = [];
  const updatables: UpdatableWidget[] = [];
  const mutationTargets: MutationTarget[] = [];
  for (const claim of claims) {
    if (!live.has(claim)) continue;
    const { id, block, parent, index } = claim;
    const form = claim.form && live.has(claim.form) ? claim.form.id : undefined;
    if (block.type === "leaf") {
      if (claim.kind === "focusLeaf") {
        focusables.push({
          id,
          name: block.name as FocusableWidget["name"],
          attrs: block.attrs,
          ...(form ? { form } : {}),
        });
      } else {
        updatables.push({
          id,
          name: block.name as UpdatableWidget["name"],
          attrs: block.attrs,
          block,
        });
      }
      continue;
    }
    const target: MutationTarget = {
      id,
      name: block.name,
      attrs: block.attrs,
      block,
      parent,
      index,
    };
    if (claim.kind === "focusContainer") {
      focusables.push({
        id,
        name: block.name as FocusableWidget["name"],
        attrs: block.attrs,
        block,
        ...(claim.options ? { options: claim.options } : {}),
        ...(form ? { form } : {}),
      });
      if (claim.mutable) mutationTargets.push(target);
    } else if (claim.kind === "mutation") {
      mutationTargets.push(target);
    }
  }
  return { focusables, updatables, mutationTargets, owners };
}
