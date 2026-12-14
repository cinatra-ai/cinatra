import type { ComponentType } from "react";
import type {
  FieldRendererProps,
  FieldRendererContext,
} from "@cinatra-ai/sdk-ui/field-renderer-props";
import { GENERATED_FIELD_RENDERER_BINDINGS } from "@/lib/generated/agent-bindings";

// ---------------------------------------------------------------------------
// Public props contract (cinatra#1625, epic #1620 S8 — M3)
// ---------------------------------------------------------------------------
//
// The normalized props every field renderer receives — `FieldRendererProps` and
// its `FieldRendererContext` / `RendererMode` / `GmailSendAsAliasOption`
// supporting types — now live in the design package as the stable PUBLIC MIRROR
// (`@cinatra-ai/sdk-ui/field-renderer-props`), so a claiming extension can import
// its renderer's props type through a first-party dep it is actually allowed to
// resolve (an extension may import ONLY `@cinatra-ai/sdk-extensions` +
// `@cinatra-ai/sdk-ui`; the host-internal `@cinatra-ai/agents` is not
// resolvable from an extension). This module RE-EXPORTS them verbatim so the
// in-core importers of `@cinatra-ai/agents` keep resolving unchanged — the SDK
// leaf is the single source of truth, this is the host mirror.
export type {
  FieldRendererProps,
  FieldRendererContext,
  RendererMode,
  GmailSendAsAliasOption,
} from "@cinatra-ai/sdk-ui/field-renderer-props";

// ---------------------------------------------------------------------------
// Namespace validation
// ---------------------------------------------------------------------------

/**
 * Validates that a renderer ID is in `@scope/package:local-id` format.
 * Exported so DB migrations can reuse the namespace validator.
 */
export const RENDERER_NAMESPACE_RE = /^@[\w-]+\/[\w-]+:[\w-]+$/;

export type FieldRendererCondition = (
  fieldName: string,
  schema: Record<string, unknown>,
  context: FieldRendererContext,
) => boolean;

export type FieldRendererEntry = {
  id: string;                                 // unique, e.g. "gmail-sender"
  priority: number;                           // higher priority wins on ties
  condition: FieldRendererCondition;
  renderer: ComponentType<FieldRendererProps>;
  /**
   * Manifest-declared mid-run HITL classification (cinatra#151 Stage 5).
   * `true` when the binding's `cinatra.fieldRenderers` entry sets
   * `midRunHitl: true` — the HITL panel surfaces consult this (via
   * orchestrator-mid-run-hitl.ts) to buffer values for an outer Continue
   * instead of submitting per interaction. Absent for host-internal entries
   * and bindings without the flag.
   */
  midRunHitl?: boolean;
  /**
   * The A2UI mid-run translator kind the binding's `cinatra.fieldRenderers`
   * entry declares (`a2uiTranslator`), when it declares one (cinatra#5444).
   * A binding that declares one is a mid-run OUTPUT step; the HITL surfaces
   * read this through orchestrator-mid-run-hitl.ts instead of an id suffix.
   * Absent for host-internal entries and bindings without a translator.
   */
  a2uiTranslator?: string;
  /**
   * MAY THIS RENDERER BE MOUNTED WHERE THE READER HAS NO COOKIE SESSION?
   * (cinatra#2930, lifecycle-b W3; convergence.)
   *
   * A lifecycle card can be drawn on a surface whose reader is proven by a
   * CREDENTIAL rather than by a session — the site widget, whose frame is
   * same-origin to the Cinatra app. The card's own requests carry that
   * credential with `credentials: "omit"`. A renderer mounted INSIDE the card
   * does not: one that calls its own `"use server"` action, or that resolves
   * further renderers out of this registry, reaches the server on whatever
   * ambient Cinatra cookie the browser happens to hold — which can belong to a
   * DIFFERENT person.
   *
   * ABSENT MEANS UNSAFE, deliberately, and that is the whole value of putting
   * the answer HERE rather than in a list of renderer ids. A wire id does not
   * determine which component is mounted: manifest bindings map an arbitrary id
   * (`@…/email-drafting-agent:output`) onto a host kind
   * (`email-drafts-review`), and an extension binding loads a component this
   * repository has never seen. Any predicate over the id is therefore guessing.
   * The flag travels with the ENTRY, so every binding of a kind inherits its
   * kind's answer and anything unrecognized stays unsafe by construction.
   *
   * A repository test (`hitl-screen-credential-safety.test.ts`) pins every
   * `true` against the component's own source.
   */
  credentialSafe?: boolean;
  /**
   * DOES THE COMPONENT THIS ENTRY MOUNTS DRAW A SUBMIT CONTROL OF ITS OWN?
   * (cinatra#3532.)
   *
   * `true` is a DECLARATION, read off the component's own source: this entry's
   * renderer draws the control that passes the field, so a setup surface leaves
   * the send to it and draws none of its own — which is what the run page has
   * always done for the schema floor and for the grouped setup form.
   *
   * ABSENT MEANS THE ENTRY DECLARES NONE, and the setup surfaces read it that
   * way: the product's own Continue is drawn beside the field and the renderer
   * is told through the shared props contract (`hideSubmit`) not to draw one,
   * so there is exactly one control. That is already what every conversation
   * host does for every setup renderer (`cardOwnsTheSetupSend`); the reason it
   * cannot default the other way is the failure that opened #3532 — a pack's
   * field renderer that draws no control left the Run wizard with no way to
   * pass the field at all, and "nothing is declared" must never be the reason a
   * person cannot go on.
   *
   * It travels with the ENTRY, never with a predicate over the id, for the same
   * reason `credentialSafe` does: a binding id says nothing about which
   * component is mounted.
   */
  drawsOwnSubmit?: boolean;
  /** cinatra#3035: this kind's component commits a pick as `userResponse`, and a gate drawn by it holds the card's Continue until a pick is made. */
  holdsContinueUntilPicked?: boolean;
  /**
   * The declaration this entry was made from, as one string (cinatra#5849).
   * The caller knows it; the registry does not (a renderer made from it is a new
   * function every time). The entry with this id from the same source again
   * changes nothing: the mounted entry, and so its component, stays and no
   * reader is told. A different or absent source replaces it.
   */
  source?: string;
};

class FieldRendererRegistryImpl {
  private entries: FieldRendererEntry[] = [];
  // A screen that read the registry before a runtime binding arrived reads it
  // again when it changes (cinatra#5849): every change moves the version, and a
  // subscriber hears of it once per change burst, after the call that made it
  // (never inside another component's render).
  private version = 0;
  private readonly listeners = new Set<() => void>();
  private notifyQueued = false;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getVersion = (): number => this.version;

  private changed(): void {
    this.version += 1;
    if (this.notifyQueued || this.listeners.size === 0) return;
    this.notifyQueued = true;
    queueMicrotask(() => {
      this.notifyQueued = false;
      for (const listener of [...this.listeners]) listener();
    });
  }

  register(entry: FieldRendererEntry): void {
    // The same declaration again keeps the mounted entry (see `source`).
    if (
      entry.source !== undefined &&
      this.entries.some((e) => e.id === entry.id && e.source === entry.source)
    ) {
      return;
    }
    // Warn in development when the ID is not in @scope/package:local-id format.
    if (process.env.NODE_ENV !== "production" && !RENDERER_NAMESPACE_RE.test(entry.id)) {
      console.warn(
        `Field renderer ID '${entry.id}' is not namespaced. Use '@scope/package:local-id' format.`,
      );
    }
    // Idempotent: replace-by-id so ensureDefaultFieldRenderersRegistered()
    // can be called multiple times safely (hot reload, multiple entry points).
    this.entries = this.entries.filter((e) => e.id !== entry.id);
    this.entries.push(entry);
    this.entries.sort((a, b) => b.priority - a.priority);
    this.changed();
  }

  resolve(
    fieldName: string,
    schema: Record<string, unknown>,
    context: FieldRendererContext,
  ): FieldRendererEntry | null {
    for (const entry of this.entries) {
      if (entry.condition(fieldName, schema, context)) return entry;
    }
    return null;
  }

  list(): readonly FieldRendererEntry[] {
    return this.entries;
  }

  clear(): void {
    this.entries = [];
    this.changed();
  }
}

export const fieldRendererRegistry = new FieldRendererRegistryImpl();

// ---------------------------------------------------------------------------
// Kind facts (cinatra#5445)
// ---------------------------------------------------------------------------
//
// What a step IS comes from the binding KIND its agent declares
// (`cinatra.fieldRenderers[].kind`, validated against KNOWN_FIELD_RENDERER_KINDS
// in scripts/extensions/agent-binding-kinds.mjs), never from the end of the
// step's renderer id: an id is a name an extension chooses. The facts below
// are host-neutral kind names and draw nothing, so the run panels and the gate
// submit module read them without loading the renderer component table.

/** The binding kinds whose step is a flow's setup form (cinatra#5445). */
export const SETUP_FORM_BINDING_KINDS: ReadonlySet<string> = new Set(["wayflow-setup-form"]);

// The declared kind of each binding that arrived at runtime (packages
// installed after the build; see use-runtime-field-renderer-bindings.ts).
// Build-time bindings are read from the generated map directly.
const runtimeBindingKinds = new Map<string, string>();

/**
 * Record the declared kind of each runtime binding (cinatra#5445). Called with
 * the same validated bindings the runtime registration receives; a later
 * declaration of an id replaces the earlier one, like the registry does.
 */
export function noteFieldRendererBindingKinds(
  bindings: ReadonlyArray<{ readonly id: string; readonly kind: string }>,
): void {
  for (const b of bindings) {
    if (typeof b?.id === "string" && typeof b?.kind === "string") {
      runtimeBindingKinds.set(b.id, b.kind);
    }
  }
}

/** The kind a binding declares for this exact renderer id, if any. */
export function declaredBindingKind(xRenderer: string): string | undefined {
  return (
    runtimeBindingKinds.get(xRenderer) ??
    GENERATED_FIELD_RENDERER_BINDINGS.find((b) => b.id === xRenderer)?.kind
  );
}

/**
 * Whether a binding declares this exact renderer id a setup form (cinatra#5445).
 * Strict id equality, like the mid-run lookup: a bare alias and an id that only
 * ends like a declared one do not count.
 */
export function hasSetupFormBinding(xRenderer: string): boolean {
  const kind = declaredBindingKind(xRenderer);
  return kind !== undefined && SETUP_FORM_BINDING_KINDS.has(kind);
}

/** Whether a gate's Continue still waits for a pick: its entry declares the hold and the buffered `userResponse` is not a non-empty string (cinatra#3035). */
export function continueAwaitsAPick(
  entry: FieldRendererEntry | null | undefined,
  buffered: Record<string, unknown>,
): boolean {
  if (entry?.holdsContinueUntilPicked !== true) return false;
  const pick = buffered.userResponse;
  return !(typeof pick === "string" && pick.length > 0);
}
