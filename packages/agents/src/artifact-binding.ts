// ---------------------------------------------------------------------------
// Declarative EndNode artifact-output binding grammar (cinatra#923).
//
// SINGLE SOURCE of the binding schema. Every consumer — the OAS compiler
// (compile-time validation), the run-completion materializer
// (`@/lib/artifacts/run-artifact-materializer`), the publish-time parity
// gates (#924) and the `artifact_materialize` passthrough tool (#925) —
// parses bindings THROUGH this module so there is exactly one grammar and
// no duplicate parser to drift.
//
// A binding annotates one EndNode output in `cinatra/oas.json`:
//
//   "outputs": [{ "title": "draft", ...,
//     "cinatra": { "artifact": {
//       "extension": "@cinatra-ai/email-artifacts",      // ∈ package.json cinatra.produces
//       "objectTypeId": "@cinatra-ai/email:body",        // OPTIONAL declared-type discriminator (see below)
//       "contentFrom": "draft",       // names an EndNode output (edge-sourced per the runtime invariant)
//       "declaredMime": "text/markdown",                 // XOR mimeFrom
//       "titleFrom": "title"          // explicit — a title is never prompt-invented
//     }}}]
//
// A FAN-OUT binding (cinatra#3034, plan item 0.27) annotates an ARRAY output
// whose members are plain strings and materializes ONE artifact per member:
//
//   "outputs": [{ "title": "ideas", "type": "array",
//     "json_schema": { "items": { "type": "string" } },
//     "cinatra": { "artifact": {
//       "extension": "@cinatra-ai/blog-idea-artifact",
//       "contentFrom": "ideas",                        // the annotated list itself
//       "declaredMime": "text/plain",
//       "fanOut": { "mode": "member", "titleFrom": "first-line", "titlePrefix": "Title:" }
//     }}}]
//
// It carries NO run-level `titleFrom` — a set has no single title — and each
// member's title is read from that member's own first line behind the declared
// prefix. The member level must be DECLARED (`json_schema.items.type`) and must
// be a plain string: a bound list never leaves its members undeclared, and the
// first-line road never dissects an object member into a title.
//
// A MEMBER-FIELD fan-out (cinatra#3732) is the second road, for a list of
// STRUCTURED items (a feed's episodes, one JSON object per member):
//
//   "outputs": [{ "title": "episodes", "type": "array",
//     "json_schema": { "items": { "type": "object",
//       "properties": { "title": { "type": "string" }, ... } } },
//     "cinatra": { "artifact": {
//       "extension": "@cinatra-ai/podcast-artifacts",
//       "contentFrom": "episodes",
//       "declaredMime": "application/json",
//       "fanOut": { "mode": "member", "titleFrom": "member-field", "titleField": "title" }
//     }}}]
//
// Each member must be a DECLARED object (`json_schema.items.type` "object") and
// is filed unchanged as its own JSON body (the static MIME "application/json");
// its title is the value of the member field the binding names, which the list
// must declare as a string. A title is still never invented: a member without
// a non-empty string in that field fails alone. An empty list files nothing and
// fails nothing — for a feed, nothing new is a normal result.
//
// `objectTypeId` (cinatra#1454, completing the #1788 direction on the binding
// side — symmetric with `cinatra.produces`'s SemanticArtifactRef.objectTypeId)
// names the EXACT `@scope/pkg:local-id` object type the bound output
// materializes into. The umbrella `${extension}:artifact` type is RETIRED
// (#1824): a claim-based artifact pack registers its DECLARED types
// (e.g. `@cinatra-ai/email:body`), never an `:artifact` umbrella, so the
// materializer resolves a binding to its declared type. The field is OPTIONAL:
// a single-artifact-safe-type pack resolves from `{extension}` alone; an
// AMBIGUOUS multi-type pack REQUIRES it (the materializer fails closed, never
// guesses — see `resolveArtifactBindingObjectType`).
//
// Every field is an explicit reference to a sourced flow output; the host
// materializes the artifact deterministically at run completion. This module
// is dependency-light on purpose (zod only): it must be importable from CI
// validators and host code alike without pulling any server-only surface.
// ---------------------------------------------------------------------------

import { z } from "zod";

import {
  forEachNestedObject,
  HOST_PASSTHROUGH_URL,
  isHostPassthroughUrl,
  NESTING_KEYS,
  readFlowControlTopology,
  walkPassthroughApiNodes,
} from "../../extensions/check/src/agent-flow.mjs";
import { HOLDING_KEYS, isFlowDefinition, isFlowKind } from "../../extensions/check/src/context-slots.mjs";
import {
  ARTIFACT_BINDING_AUTHORABLE_MIMES,
  ARTIFACT_MATERIALIZE_TOOL,
  BINDING_OBJECT_TYPE_ID_RE,
  isTemplated,
  producesObjectTypeIdForExtension,
} from "../../extensions/check/src/artifact-materialize.mjs";

// The statics of the `artifact_materialize` step (cinatra#925, cinatra#5276),
// of the `list_bind` step and of the many-save's list form (cinatra#5278) stand
// in the check package, which the check of a package reads too (cinatra#7704).
// The host reaches them through this module's own entry, so the host dispatch
// and the shaper read the same functions.
export {
  ARTIFACT_BINDING_AUTHORABLE_MIMES,
  ARTIFACT_MATERIALIZE_JSON_DOCUMENT_MIME_RE,
  ARTIFACT_MATERIALIZE_TOOL,
  BINDING_OBJECT_TYPE_ID_RE,
  collectArtifactMaterializeNodesFromOasDocument,
  isArtifactMaterializeAuthorableMime,
  MAX_MATERIALIZE_ECHO_FIELDS,
  MAX_MATERIALIZE_ECHO_STRING_LENGTH,
  MAX_MATERIALIZE_LIST_MEMBERS,
  materializeListMemberOutputId,
  producesObjectTypeIdForExtension,
  readArtifactMaterializeForm,
  type ArtifactMaterializeForm,
  type CollectArtifactMaterializeNodesResult,
  type CollectedArtifactMaterializeNode,
} from "../../extensions/check/src/artifact-materialize.mjs";
export {
  collectListBindNodesFromOasDocument,
  collectSaveManyListNodesFromOasDocument,
  isListBindFieldName,
  isSaveManyListForm,
  LIST_BIND_MAX_ENTRIES,
  LIST_BIND_TOOL,
  OBJECTS_SAVE_MANY_TOOL,
  readListBindInput,
  readSaveManyListInput,
  SAVE_MANY_LIST_OPTIONS,
  type ListBindInputReading,
  type ListBindReference,
  type ListBindSpec,
  type ListSaveConstant,
  type ListSaveInputReading,
  type ListSaveSpec,
} from "../../extensions/check/src/list-bind-grammar.mjs";

/**
 * A fanned-out member takes the ledger identity `${output}[${index}]`
 * (run-artifact-materializer). An output that carries that shape in its OWN
 * name would share the ledger's (run, output, extension, content-hash)
 * identity with a member of a sibling fan-out, so the shape is RESERVED: a
 * bound output may never be named that way.
 */
export const FAN_OUT_MEMBER_IDENTITY_RE = /\[\d+\]$/;

/**
 * The fan-out block of a binding (cinatra#3034, plan item 0.27). `mode` is
 * `member` — one artifact per member of the bound array. `titleFrom` picks the
 * title source, and a title is never invented and never taken from a sibling
 * output:
 *   - `first-line` — the member's own first line, behind `titlePrefix`, IS the
 *     title (a list of plain-text members);
 *   - `member-field` (cinatra#3732) — the value of the member's own field named
 *     by `titleField` IS the title (a list of object members, each filed
 *     unchanged as its own JSON body).
 */
export const artifactFanOutSchema = z.discriminatedUnion("titleFrom", [
  z
    .object({
      mode: z.literal("member"),
      titleFrom: z.literal("first-line"),
      /** Literal marker the member's first line must open with; stripped from the title. */
      titlePrefix: z.string().min(1),
    })
    .strict(),
  z
    .object({
      mode: z.literal("member"),
      titleFrom: z.literal("member-field"),
      /** The member's own field whose string value is the title. */
      titleField: z.string().min(1),
    })
    .strict(),
]);

export type ArtifactOutputFanOut = z.infer<typeof artifactFanOutSchema>;

export const artifactOutputBindingSchema = z
  .object({
    /** Artifact-extension package name — must be ∈ `cinatra.produces`. */
    extension: z.string().min(1),
    /**
     * OPTIONAL exact declared-type discriminator (`@scope/pkg:local-id`,
     * cinatra#1454). When present it pins the bound output to ONE claimed type
     * of the extension (symmetric with `cinatra.produces`); when absent the
     * materializer resolves a single-artifact-safe-type pack from `extension`
     * alone and FAILS CLOSED on an ambiguous multi-type pack. Never the retired
     * `${extension}:artifact` umbrella (#1824).
     */
    objectTypeId: z
      .string()
      .regex(BINDING_OBJECT_TYPE_ID_RE, {
        message:
          "objectTypeId must be a namespaced object type id (@scope/package:local-id)",
      })
      .optional(),
    /** EndNode output name that carries the artifact CONTENT. One of the three
     *  content sources — XOR `fileFrom` / `filePattern` (cinatra#3030). */
    contentFrom: z.string().min(1).optional(),
    /**
     * THE FILE CONTENT SOURCE (cinatra#3030, plan item 0.22): the path, relative
     * to the run's `outputs` folder, of ONE file the run emitted. XOR
     * `contentFrom` / `filePattern`.
     *
     * A file source names bytes the agent WROTE rather than a value it
     * returned, so it titles itself (the file's own name, or its first line
     * behind `titleFromFirstLine`) and never carries `titleFrom`.
     */
    fileFrom: z.string().min(1).optional(),
    /**
     * THE FILE FAN-OUT (cinatra#3030, plan item 0.27): one artifact per file of
     * the run's `outputs` folder matching this pattern. `*` matches any run of
     * characters inside one path segment, `**` crosses segments, `?` matches
     * one character. XOR `contentFrom` / `fileFrom`.
     */
    filePattern: z.string().min(1).optional(),
    /**
     * A file-sourced binding's title comes from the file's FIRST LINE rather
     * than its name (item 0.27: "a title comes from a declared member field,
     * the first line of a text member, or the file name"). Only legal on a file
     * source; a file whose first line is empty falls back to the file's name,
     * which is always something the agent itself chose.
     */
    titleFromFirstLine: z.boolean().optional(),
    /** Static MIME. XOR `mimeFrom`. Must be text-authorable (v1). */
    declaredMime: z.string().min(1).optional(),
    /** EndNode output name that carries the MIME at run time. XOR `declaredMime`. */
    mimeFrom: z.string().min(1).optional(),
    /**
     * EndNode output name that carries the artifact TITLE. Required on a
     * SCALAR binding; forbidden on a fan-out one (XOR with `fanOut`), where
     * each member supplies its own title.
     */
    titleFrom: z.string().min(1).optional(),
    /**
     * Fan-out over the members of the bound ARRAY output (cinatra#3034).
     * Present → one artifact per member; absent → the scalar binding.
     */
    fanOut: artifactFanOutSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    // ---- EXACTLY ONE CONTENT SOURCE (cinatra#3030, item 0.22) -------------
    // An output value, one named file, or a file pattern. Two sources would
    // make "what are these bytes" unanswerable, and none binds nothing.
    const contentSources = (
      [
        ["contentFrom", value.contentFrom],
        ["fileFrom", value.fileFrom],
        ["filePattern", value.filePattern],
      ] as ReadonlyArray<readonly [string, string | undefined]>
    ).filter(([, v]) => v !== undefined);
    if (contentSources.length !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          contentSources.length === 0
            ? "exactly one content source is required: contentFrom, fileFrom or filePattern"
            : `exactly one content source is allowed; this binding declares ${contentSources
                .map(([k]) => k)
                .join(" and ")}`,
      });
    }
    const isFileSource = value.fileFrom !== undefined || value.filePattern !== undefined;

    const hasDeclared = value.declaredMime !== undefined;
    const hasFrom = value.mimeFrom !== undefined;
    if (isFileSource) {
      // A FILE MAY LEAVE ITS FORM TO THE LADDER. `mimeFrom` names an EndNode
      // output, which a file source does not read, so it is refused outright
      // rather than silently ignored.
      if (hasFrom) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["mimeFrom"],
          message:
            "a file-sourced binding may not carry mimeFrom — declare declaredMime, or leave the form to the detection ladder",
        });
      }
    } else if (hasDeclared === hasFrom) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "exactly one of declaredMime / mimeFrom is required",
      });
    }

    const hasTitleFrom = value.titleFrom !== undefined;
    const hasFanOut = value.fanOut !== undefined;
    if (isFileSource) {
      // A FILE TITLES ITSELF (item 0.27). `titleFrom` names an output the file
      // source never reads, and `fanOut` fans a LIST out — a file pattern is
      // already the file fan-out.
      if (hasTitleFrom) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["titleFrom"],
          message:
            "a file-sourced binding must not carry titleFrom — the file's own name, or its first line behind titleFromFirstLine, is the title",
        });
      }
      if (hasFanOut) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["fanOut"],
          message:
            "a file-sourced binding must not carry fanOut — filePattern IS the file fan-out",
        });
      }
    } else {
      if (value.titleFromFirstLine !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["titleFromFirstLine"],
          message:
            "titleFromFirstLine is only meaningful on a file source (fileFrom / filePattern)",
        });
      }
      if (hasTitleFrom === hasFanOut) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: hasFanOut
            ? "a fan-out binding must not carry titleFrom — each member's title comes from its own first line"
            : "titleFrom is required (or declare fanOut, whose members title themselves)",
        });
      }
    }
    if (
      value.declaredMime !== undefined &&
      !ARTIFACT_BINDING_AUTHORABLE_MIMES.has(value.declaredMime)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["declaredMime"],
        message:
          `declaredMime "${value.declaredMime}" is not text-authorable; allowed: ` +
          `${[...ARTIFACT_BINDING_AUTHORABLE_MIMES].join(", ")} (binary artifacts ` +
          "use the upload/template paths)",
      });
    }
  });

export type ArtifactOutputBinding = z.infer<typeof artifactOutputBindingSchema>;

/**
 * A `cinatra.produces` entry — structural mirror of `@cinatra-ai/objects`
 * `SemanticArtifactRef` and the agent-produces-reader leaf. Passed to the
 * collectors as `producesRefs` so a binding/materialize `objectTypeId` can be
 * cross-checked against the TYPED produces declaration (cinatra#1454): a coarse
 * `{extension}` produces entry may be NARROWED by an explicit binding
 * objectTypeId, but a TYPED produces entry and an explicit binding objectTypeId
 * must AGREE (a contradiction is fail-closed at compile/publish time).
 */
export type SemanticArtifactProducesRef = { extension: string; objectTypeId?: string };

export type CollectedArtifactBinding = {
  /** EndNode component id the annotated output lives on. */
  nodeId: string;
  /** The annotated EndNode output name — the ledger `output_id` identity. */
  outputId: string;
  binding: ArtifactOutputBinding;
};

export type CollectArtifactBindingsResult = {
  /** Fully valid bindings only — a binding with any error is NOT returned here. */
  bindings: CollectedArtifactBinding[];
  /** Human-readable errors, one per invalid annotation/reference. */
  errors: string[];
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Collect + validate every `outputs[].cinatra.artifact` annotation on the
 * TOP-LEVEL EndNode components of an OAS Flow document (matching the scope
 * of the EndNode output-source runtime-invariant scan — subflow EndNodes do not surface
 * outputs through the run-completion sentinel and cannot bind).
 *
 * Validation performed here (grammar + graph-local references):
 *   - schema shape (strict; declaredMime XOR mimeFrom; authorable MIME);
 *   - `contentFrom` / `titleFrom` / `mimeFrom` each name a REAL output of
 *     the SAME EndNode (the output-source runtime invariant then guarantees those outputs are
 *     edge-sourced);
 *   - when `produces` is provided (compile/install time — the sibling
 *     package.json is readable): `binding.extension ∈ produces`.
 *
 * Registry/manifest checks (extension installed, accepts intersection) are
 * deliberately NOT here: a package publishes fine against a registry it
 * cannot see into; the materializer re-validates at run time.
 */
export function collectArtifactBindingsFromOasDocument(
  doc: Record<string, unknown>,
  opts?: {
    produces?: readonly string[] | null;
    /** Full typed `produces` entries (cinatra#1454). When provided, a binding
     *  `objectTypeId` that CONTRADICTS a typed produces entry for the same
     *  extension is rejected; the extension-name parity set is derived from
     *  these when `produces` is not separately supplied. */
    producesRefs?: readonly SemanticArtifactProducesRef[] | null;
  },
): CollectArtifactBindingsResult {
  const bindings: CollectedArtifactBinding[] = [];
  const errors: string[] = [];
  // Extension-name parity set: prefer an explicit `produces` list; else derive
  // from `producesRefs` (so a single fuller source suffices at each caller).
  const producesNames: readonly string[] | null =
    opts?.produces ??
    (opts?.producesRefs != null ? opts.producesRefs.map((r) => r.extension) : null);
  const refs = isPlainObject(doc.$referenced_components)
    ? (doc.$referenced_components as Record<string, unknown>)
    : {};

  for (const [nodeId, componentRaw] of Object.entries(refs)) {
    if (!isPlainObject(componentRaw)) continue;
    if (componentRaw.component_type !== "EndNode") continue;
    const outputsRaw = Array.isArray(componentRaw.outputs)
      ? componentRaw.outputs
      : [];
    const outputTitles = new Set(
      outputsRaw
        .filter(isPlainObject)
        .map((o) => o.title)
        .filter((t): t is string => typeof t === "string"),
    );

    for (const outputRaw of outputsRaw) {
      if (!isPlainObject(outputRaw)) continue;
      const title = typeof outputRaw.title === "string" ? outputRaw.title : null;
      const annotation = isPlainObject(outputRaw.cinatra)
        ? (outputRaw.cinatra as Record<string, unknown>)
        : null;
      const artifactRaw = annotation?.artifact;
      if (artifactRaw === undefined || artifactRaw === null) continue;

      const where = `$referenced_components.${nodeId}.outputs[${title ?? "<untitled>"}].cinatra.artifact`;
      if (title === null) {
        errors.push(`${where}: the annotated output has no string "title"`);
        continue;
      }
      const parsed = artifactOutputBindingSchema.safeParse(artifactRaw);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          const path = issue.path.length > 0 ? `.${issue.path.join(".")}` : "";
          errors.push(`${where}${path}: ${issue.message}`);
        }
        continue;
      }
      const binding = parsed.data;

      // The member-identity shape is reserved (see
      // FAN_OUT_MEMBER_IDENTITY_RE): a bound output named `x[0]` would alias a
      // fanned-out member of `x` in the materialization ledger.
      if (FAN_OUT_MEMBER_IDENTITY_RE.test(title)) {
        errors.push(
          `${where}: a bound output may not be named "${title}" — a trailing ` +
            "[index] is reserved for the members of a fanned-out list",
        );
        continue;
      }

      let referenceError = false;
      for (const [field, ref] of [
        // A FILE-SOURCED binding reads no output, so it names none to check
        // (cinatra#3030): its content source is a path in the run's outputs
        // folder, which only exists at run time.
        ...(binding.contentFrom !== undefined
          ? ([["contentFrom", binding.contentFrom]] as const)
          : []),
        ...(binding.titleFrom !== undefined
          ? ([["titleFrom", binding.titleFrom]] as const)
          : []),
        ...(binding.mimeFrom !== undefined
          ? ([["mimeFrom", binding.mimeFrom]] as const)
          : []),
      ] as ReadonlyArray<readonly [string, string]>) {
        if (!outputTitles.has(ref)) {
          errors.push(
            `${where}.${field}: "${ref}" does not name an output of EndNode ` +
              `"${nodeId}" (outputs: [${[...outputTitles].join(", ")}])`,
          );
          referenceError = true;
        }
      }
      if (referenceError) continue;

      // ------------------------------------------------------------------
      // Fan-out member-shape disclosure (cinatra#3034, plan item 0.27). The
      // fan-out binds the ANNOTATED list itself, that list is an array, and
      // its member level is DECLARED: a plain string on the first-line road,
      // so a member is never an object the host would have to dissect; an
      // object declaring its string title field on the member-field road
      // (cinatra#3732), filed unchanged as its own JSON body.
      // ------------------------------------------------------------------
      if (binding.fanOut !== undefined) {
        if (binding.contentFrom !== title) {
          errors.push(
            `${where}.contentFrom: a fan-out binding must name its OWN output ` +
              `("${title}"), not "${binding.contentFrom}" — the annotated list IS the fanned-out list`,
          );
          continue;
        }
        if (outputRaw.type !== "array") {
          errors.push(
            `${where}: fanOut requires an output of type "array" (output "${title}" ` +
              `declares type "${String(outputRaw.type ?? "<none>")}")`,
          );
          continue;
        }
        const schema = isPlainObject(outputRaw.json_schema)
          ? (outputRaw.json_schema as Record<string, unknown>)
          : null;
        const items = schema !== null && isPlainObject(schema.items)
          ? (schema.items as Record<string, unknown>)
          : null;
        if (items === null) {
          errors.push(
            `${where}: the bound list "${title}" leaves its member level undeclared ` +
              "(json_schema.items) — a bound structured list declares its members",
          );
          continue;
        }
        if (binding.fanOut.titleFrom === "member-field") {
          // One error per violation, each naming the output.
          const memberFieldErrors: string[] = [];
          const titleField = binding.fanOut.titleField;
          if (items.type !== "object") {
            memberFieldErrors.push(
              `${where}: a member-field fanOut requires declared object members ` +
                `(json_schema.items.type "object"; "${title}" declares "${String(items.type ?? "<none>")}")`,
            );
          } else {
            const properties = isPlainObject(items.properties)
              ? (items.properties as Record<string, unknown>)
              : null;
            const field =
              properties !== null &&
              Object.prototype.hasOwnProperty.call(properties, titleField) &&
              isPlainObject(properties[titleField])
                ? (properties[titleField] as Record<string, unknown>)
                : null;
            if (field === null) {
              memberFieldErrors.push(
                `${where}.fanOut.titleField: "${titleField}" is not a declared property of the ` +
                  `members of "${title}" (json_schema.items.properties) — the title is read from a field the list declares`,
              );
            } else if (field.type !== "string") {
              memberFieldErrors.push(
                `${where}.fanOut.titleField: the title field "${titleField}" must be declared type "string" ` +
                  `("${title}" declares "${String(field.type ?? "<none>")}")`,
              );
            }
          }
          if (binding.declaredMime !== "application/json") {
            memberFieldErrors.push(
              `${where}.declaredMime: a member-field fanOut files each member as its own JSON body — ` +
                `the MIME must be the static "application/json" (${
                  binding.declaredMime === undefined
                    ? `the binding declares mimeFrom "${String(binding.mimeFrom)}"`
                    : `the binding declares "${binding.declaredMime}"`
                })`,
            );
          }
          if (memberFieldErrors.length > 0) {
            errors.push(...memberFieldErrors);
            continue;
          }
        } else if (items.type !== "string") {
          errors.push(
            `${where}: fanOut members must be declared plain string members ` +
              `(json_schema.items.type "string"; "${title}" declares "${String(items.type ?? "<none>")}")`,
          );
          continue;
        }
      }

      // Parity is FAIL-CLOSED against a known produces set (codex round 0):
      // an EMPTY array (package.json readable but `cinatra.produces`
      // absent/malformed) rejects every binding — a binding without its
      // declared production is a contract violation, never a skip. Only
      // null/undefined (the produces set is UNKNOWN — e.g. the builder path
      // with no package.json on disk) skips the check.
      if (producesNames != null && !producesNames.includes(binding.extension)) {
        errors.push(
          `${where}.extension: "${binding.extension}" is not declared in ` +
            `package.json cinatra.produces ([${producesNames.join(", ")}]) — ` +
            "declared production and bindings must agree",
        );
        continue;
      }

      // Typed-produces AGREEMENT (cinatra#1454): when the manifest declares a
      // TYPED produces entry for this extension, an explicit binding
      // `objectTypeId` must equal it — the binding may NARROW a coarse
      // `{extension}` produces entry but must never CONTRADICT a typed one.
      const producesType = producesObjectTypeIdForExtension(opts?.producesRefs, binding.extension);
      if (
        producesType != null &&
        binding.objectTypeId !== undefined &&
        binding.objectTypeId !== producesType
      ) {
        errors.push(
          `${where}.objectTypeId: "${binding.objectTypeId}" contradicts the typed ` +
            `cinatra.produces entry for "${binding.extension}" (declares type "${producesType}") — ` +
            "a binding may narrow a coarse produces entry but must agree with a typed one",
        );
        continue;
      }

      bindings.push({ nodeId, outputId: title, binding });
    }
  }

  return { bindings, errors };
}

// ---------------------------------------------------------------------------
// Binding → declared-type resolution (cinatra#1454).
//
// The materializer + create-from-template seams resolve a binding/produces
// `{extension, objectTypeId?}` to the EXACT declared object type it
// materializes into. The retired umbrella `${extension}:artifact` (#1824) is
// GONE: a claim-based pack registers its declared types (host-owned, e.g.
// `@cinatra-ai/email:body`), so resolution names the declared type.
//
// PURE + host-agnostic on purpose: the caller supplies the extension's
// EFFECTIVE artifact-safe declared type ids (the host sources these from the
// org-chain DB claim registry via winner arbitration, intersected with a
// currently-registered host type — see
// `src/lib/artifacts/resolve-bound-artifact-type`). This function only decides
// WHICH declared type the binding targets, fail-closed:
//   - explicit `objectTypeId` (binding first, else the typed produces entry) →
//     must be one of the extension's artifact-safe declared types;
//   - no explicit id → resolve iff the extension has EXACTLY ONE artifact-safe
//     declared type (the single-claim fallback); 0 or >1 fails closed (never a
//     guess — an ambiguous multi-type pack REQUIRES an explicit objectTypeId).
// ---------------------------------------------------------------------------

export type ResolveArtifactBindingObjectTypeInput = {
  /** The bound artifact-extension package name. */
  extension: string;
  /** The OAS binding's explicit `objectTypeId` (highest precedence). */
  bindingObjectTypeId?: string;
  /** The matching `cinatra.produces` entry's `objectTypeId`, if typed. */
  producesObjectTypeId?: string;
  /** The extension's EFFECTIVE artifact-safe declared type ids (projection
   *  `artifact-safe`), each already intersected with a registered host type. */
  declaredArtifactSafeTypeIds: readonly string[];
};

export type ResolveArtifactBindingObjectTypeResult =
  | { ok: true; objectTypeId: string; source: "explicit" | "single-claim-fallback" }
  | { ok: false; error: string };

/**
 * Resolve a binding/produces reference to its declared object type id.
 * PURE — see the module note above. Never throws.
 */
export function resolveArtifactBindingObjectType(
  input: ResolveArtifactBindingObjectTypeInput,
): ResolveArtifactBindingObjectTypeResult {
  const declared = input.declaredArtifactSafeTypeIds;
  // Precedence: an explicit binding objectTypeId wins; else the typed produces
  // entry. (A binding objectTypeId that contradicts a typed produces entry is
  // rejected upstream at compile/publish — collectArtifactBindingsFromOasDocument.)
  const explicit = input.bindingObjectTypeId ?? input.producesObjectTypeId;
  if (explicit !== undefined) {
    if (!declared.includes(explicit)) {
      return {
        ok: false,
        error:
          `objectTypeId "${explicit}" is not an artifact-safe declared type of extension ` +
          `"${input.extension}" (declares: [${declared.join(", ") || "none"}])`,
      };
    }
    return { ok: true, objectTypeId: explicit, source: "explicit" };
  }
  if (declared.length === 1) {
    return { ok: true, objectTypeId: declared[0]!, source: "single-claim-fallback" };
  }
  if (declared.length === 0) {
    return {
      ok: false,
      error:
        `extension "${input.extension}" declares no artifact-safe object type — ` +
        "cannot materialize a binding (declare a produces/binding objectTypeId over an artifact-safe claim)",
    };
  }
  return {
    ok: false,
    error:
      `extension "${input.extension}" declares ${declared.length} artifact-safe object types ` +
      `([${declared.join(", ")}]); the binding must set an explicit objectTypeId to disambiguate ` +
      "(fail-closed — the materializer never guesses)",
  };
}

/** The host's image tool on the passthrough route (cinatra#3032): a prompt in, a
 *  picture filed under the extension the call names. */
export const ARTIFACT_IMAGE_TOOL = "artifact_image_generate";

/** The host's page capture tool on the passthrough route (cinatra#4223): a page
 *  url in, a PNG of that page filed under the extension the call names. */
export const ARTIFACT_PAGE_CAPTURE_TOOL = "artifact_page_capture";

/** The filing tools the image-node collector recognizes, each with the string
 *  inputs that tool trims and refuses when blank. A Map, so a `data.tool` such
 *  as "constructor" never reads a prototype member. */
const FILING_TOOL_REQUIRED_TEXT = new Map<string, readonly string[]>([
  [ARTIFACT_IMAGE_TOOL, ["title", "prompt"]],
  [ARTIFACT_PAGE_CAPTURE_TOOL, ["title", "url"]],
]);

/** The definition file of an agent package, relative to its folder: the one flow the install compiles. */
export const AGENT_DEFINITION_FILE = "cinatra/oas.json";

// The walk over a flow's components and the environment placeholder a flow may
// carry live in the common extension check, which judges a flow in CI and before
// it is submitted by the same rules (cinatra#7020). They are given out here for
// this module's readers.
export {
  describeRefusedEnvironmentPlaceholders,
  findOtherPassthroughUrlForms,
  findRefusedEnvironmentPlaceholders,
  findRefusedEnvironmentPlaceholdersInDocument,
  forEachNestedObject,
  HOST_PASSTHROUGH_URL,
  isHostPassthroughUrl,
  isOtherPassthroughUrlForm,
  NESTING_KEYS,
  readFlowControlTopology,
} from "../../extensions/check/src/agent-flow.mjs";

// ---------------------------------------------------------------------------
// The context marker (cinatra#5996): THE ONE READING of "this step is the
// host's context step". The step that wraps a context sub-flow carries
// `metadata.cinatra.purpose` = `<prefix><slotId>`, and its `subflow` holds
// the flow of the context step: in place, or by a reference in either form the
// loader accepts (`{ "$component_ref": id }` or the bare id). The
// compiler, the server's context verifier and the copied-step audit
// share this marker grammar. It sits in this
// module because all of them can load it without a new module on a route. The
// loader writes the same two prefixes in its own language
// (docker/wayflow/context_subflow_injection.py); a test compares them.
// ---------------------------------------------------------------------------

export type ContextMarkerFamily = "author-placed" | "loader-injected";
export type ContextMarker = {
  slotId: string;
  family: ContextMarkerFamily;
  /** The id of the flow the marker wraps (its `subflow` reference, in either form), or null. */
  flowId: string | null;
  /** The marker node itself (the same object as in the document). */
  node: Record<string, unknown>;
};

/** Each marker family and the prefix its markers carry. The loader stamps the
 *  step it injects with the second one at mount, after install (cinatra#1194),
 *  so installed bytes do not carry it today. */
export const CONTEXT_MARKER_PREFIXES: Readonly<Record<ContextMarkerFamily, string>> = {
  "author-placed": "author-placed-context-resolution-for-",
  "loader-injected": "loader-injected-context-resolution-for-",
};

/** Visits `value` and every value it holds, at every depth: each object and
 *  array of any nesting (under every key, payload included) and each scalar,
 *  each object once. `visit` returning false leaves out what the visited value
 *  holds. */
export function forEachValueDeep(value: unknown, visit: (value: unknown, key: string | null, holder: object | null) => boolean | void): void {
  const seen = new WeakSet<object>();
  const go = (v: unknown, key: string | null, holder: object | null): void => {
    if (v !== null && typeof v === "object") {
      if (seen.has(v)) return;
      seen.add(v);
    }
    if (visit(v, key, holder) === false || v === null || typeof v !== "object") return;
    if (Array.isArray(v)) v.forEach((item) => go(item, null, v));
    else for (const [k, child] of Object.entries(v)) go(child, k, v);
  };
  go(value, null, null);
}

/** Each value a structural holder holds, through lists of any nesting
 *  (`forEachValueDeep`): an object (a reference `{ "$component_ref": id }` or a
 *  component written in place; not entered) or a string (a bare id: the holder's
 *  value itself or an item of a list, never a value under a key). */
export function forEachHeldValue(held: unknown, visit: (value: unknown) => void): void {
  forEachValueDeep(held, (v, key) => {
    if (Array.isArray(v)) return true;
    if (isPlainObject(v) || (typeof v === "string" && key === null)) visit(v);
    return false;
  });
}

/** The id a component reference names, in either form the loader accepts
 *  (context_subflow_injection.py `_component_ref`): `{ "$component_ref": id }`
 *  or the bare id. Else null: a flow written in place, or no reference. */
export function componentRefId(value: unknown): string | null {
  if (typeof value === "string") return value;
  const ref = isPlainObject(value) ? value["$component_ref"] : undefined;
  return typeof ref === "string" ? ref : null;
}

/** The component a `subflow` value holds: the flow written in place, or the
 *  entry a reference in either form names in the first of `scopes` that holds
 *  it. Null when it holds none: a reference that no scope resolves, an object
 *  whose `$component_ref` is no string, or a value that is no object. */
export function resolveHeldComponent(value: unknown, scopes: readonly Record<string, unknown>[]): Record<string, unknown> | null {
  const id = componentRefId(value);
  const held = id !== null ? scopes.find((s) => Object.prototype.hasOwnProperty.call(s, id))?.[id] : isPlainObject(value) && !("$component_ref" in value) ? value : undefined;
  return isPlainObject(held) ? held : null;
}

/** One object of a flow with the scopes its own references resolve in. */
export type WalkedComponent = {
  component: Record<string, unknown>;
  scopes: readonly Record<string, unknown>[];
  /** The nearest component id, for a message. */
  owner: string;
  /** It is a reference that resolves nowhere. */
  unresolved: boolean;
};

/** The keys under which a component holds another one: the loader's own list. */
const HOLDS: ReadonlySet<string> = new Set(HOLDING_KEYS);

/** A held value with each bare id in it (through lists) written as a reference object. */
function asReferences(held: unknown): unknown {
  if (typeof held === "string") return { $component_ref: held };
  return Array.isArray(held) ? held.map(asReferences) : held;
}

/** A component's scopes: its own `$referenced_components` before those around it. */
function scopesOf(component: Record<string, unknown>, around: readonly Record<string, unknown>[]): readonly Record<string, unknown>[] {
  const own = component.$referenced_components;
  return isPlainObject(own) ? [own, ...around] : around;
}

/**
 * Where an object of the walk stands: a component, the map of a component's
 * `$referenced_components`, or data: anything below another key (a step's
 * payload), and whatever a reference written there leads to.
 */
type Place = "component" | "definitions" | "payload";

/**
 * Every object under `value`, each once, with the scopes its references resolve
 * in, as the compile resolves them: the nearest enclosing
 * `$referenced_components` first, then `outer`. A reference is followed in
 * either form: a reference object, or a bare id that a component writes under
 * one of the keys that hold components. A string in a step's payload stays a
 * string, also below a reference written there. Everything a component holds
 * is read first, so an object that data refers to as well is read as the
 * component it is. `value` is a component.
 * The publishing-route check and the rewrite-step check read a flow through
 * this one walk. The first reads every object. With `heldOnly` only what a
 * component holds is read, its `$referenced_components` and those keys, so
 * nothing in a step's payload is read or followed.
 */
export function* walkComponents(value: unknown, outer: readonly Record<string, unknown>[], owner: string, heldOnly = false): Generator<WalkedComponent> {
  const seen = new Set<object>();
  type Entry = [unknown, readonly Record<string, unknown>[], string, Place];
  const components: Entry[] = [[value, outer, owner, "component"]];
  const data: Entry[] = [];
  while (components.length > 0 || data.length > 0) {
    const [next, around, held, place] = components.pop() ?? data.pop()!;
    if (!next || typeof next !== "object" || seen.has(next)) continue;
    seen.add(next);
    if (Array.isArray(next)) {
      for (const item of next) (place === "payload" ? data : components).push([item, around, held, place]);
      continue;
    }
    const component = next as Record<string, unknown>;
    const scopes = scopesOf(component, around);
    const who = typeof component.component_type === "string" && typeof component.id === "string" ? component.id : held;
    const refers = Object.prototype.hasOwnProperty.call(component, "$component_ref");
    let target: unknown;
    if (refers) {
      const ref = component.$component_ref;
      const scope = typeof ref === "string" ? scopes.find((s) => Object.prototype.hasOwnProperty.call(s, ref)) : undefined;
      target = scope ? scope[ref as string] : undefined;
    }
    yield { component, scopes, owner: who, unresolved: refers && (!target || typeof target !== "object") };
    if (target && typeof target === "object") {
      if (place === "payload") data.push([target, scopes, who, "payload"]);
      else components.push([target, scopes, who, "component"]);
    }
    for (const [key, child] of Object.entries(component)) {
      if (place === "definitions") components.push([child, scopes, who, "component"]);
      else if (place === "component" && HOLDS.has(key)) components.push([asReferences(child), scopes, who, "component"]);
      else if (place === "component" && key === "$referenced_components") components.push([child, scopes, who, "definitions"]);
      else if (!heldOnly) data.push([child, scopes, who, "payload"]);
    }
  }
}

const LLM_BRIDGE_PATH = "/api/llm-bridge";

/**
 * Accepts:
 *   - "/api/llm-bridge"                       (exact relative form)
 *   - "{{CINATRA_BASE_URL}}/api/llm-bridge"   (template literal, the authored
 *                                              shape in the OAS files)
 *   - any absolute URL ending in "/api/llm-bridge"
 *
 * The `-stream` variant is not supported because that route does not exist.
 */
export function targetsLlmBridge(url: unknown): boolean {
  if (typeof url !== "string") return false;
  if (url === LLM_BRIDGE_PATH) return true;
  if (url.endsWith(`{{CINATRA_BASE_URL}}${LLM_BRIDGE_PATH}`)) return true;
  return url.endsWith(LLM_BRIDGE_PATH);
}

const FILING_TOOLS: ReadonlySet<unknown> = new Set([ARTIFACT_MATERIALIZE_TOOL, ARTIFACT_IMAGE_TOOL, ARTIFACT_PAGE_CAPTURE_TOOL]);

/**
 * cinatra#7341 — `metadata.cinatra.rewriteStep` on a filing step names the model
 * step that wrote the item it files. Checked here: the declaring step files an
 * item, and the name is one existing model step that neither publishes nor asks
 * a person. Not checked here (the next stage): that the named step's output
 * reaches the filed text, and that no publishing step lies between; the rerun
 * checks the steps it takes before it runs them.
 */
export function checkRewriteSteps(
  document: Record<string, unknown>,
  registry: Record<string, unknown> = {},
): { ok: true } | { ok: false; error: string } {
  type Component = Record<string, unknown>;
  const flagsOf = (component: Component | null): Component =>
    isPlainObject(component?.metadata) && isPlainObject(component.metadata.cinatra) ? component.metadata.cinatra : {};
  // Every node some flow lists, with the scopes its references resolve in, and every component that declares.
  const steps = new Map<Component, readonly Component[]>();
  const declaring = new Set<Component>();
  let unread = false;
  const note = (component: Component | null) => {
    if (component && Object.prototype.hasOwnProperty.call(flagsOf(component), "rewriteStep")) declaring.add(component);
  };
  for (const { component, scopes, unresolved } of walkComponents(document, [registry], "flow", true)) {
    if (unresolved) unread = true;
    note(component);
    // A flow as the loader reads it: by its kind, or by its shape when it has none.
    const isFlow = isFlowKind(component) || (component.component_type == null && isFlowDefinition(component));
    if (!isFlow || !Array.isArray(component.nodes)) continue;
    for (const entry of component.nodes) {
      // An entry is a node in place or a reference to one, in either form.
      const node = resolveHeldComponent(entry, scopes);
      if (!node) unread = true;
      else if (!steps.has(node)) steps.set(node, scopesOf(node, scopes));
    }
  }
  const agentOf = (node: Component, scopes: readonly Component[]) =>
    node.component_type === "AgentNode" ? resolveHeldComponent(node.agent, scopes) : null;
  for (const [node, scopes] of steps) {
    const agent = agentOf(node, scopes);
    if (node.component_type === "AgentNode" && !agent) unread = true;
    note(node);
    note(agent);
  }

  for (const component of declaring) {
    const refuse = (why: string) => ({
      ok: false as const, error: `REWRITE_STEP_INVALID: ${why} (node ${JSON.stringify(component.id ?? "")})`,
    });
    if (unread) return refuse("graph cannot be read whole");
    let data = component.data;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch {
        return refuse("invalid filing data");
      }
    }
    if (!steps.has(component) || component.component_type !== "ApiNode" || !isHostPassthroughUrl(component.url) || !isPlainObject(data)) {
      return refuse("rewriteStep requires a filing step");
    }
    if (!FILING_TOOLS.has(data.tool)) return refuse("rewriteStep requires a filing tool");
    const name = flagsOf(component).rewriteStep;
    if (typeof name !== "string" || !name.trim()) return refuse("rewriteStep must be a non-empty string");
    const named = [...steps].filter(([node]) => node.id === name);
    if (named.length !== 1) return refuse(named.length ? "ambiguous rewriteStep" : "unknown rewriteStep");
    const [writer, scopes] = named[0]!;
    const kind = writer.component_type;
    if (kind !== "LlmNode" && kind !== "AgentNode" && !(kind === "ApiNode" && targetsLlmBridge(writer.url))) {
      return refuse("rewriteStep must name a model step");
    }
    const own = flagsOf(writer);
    const leaf = flagsOf(agentOf(writer, scopes));
    if (own.publishes === true || leaf.publishes === true) return refuse("rewriteStep publishes");
    // As the compile merges them (mergeParentLeafCinatra): the step's own value over its agent's.
    if (kind === "AgentNode" && ((own.requiresApproval ?? leaf.requiresApproval) === true ||
        (own.hitlOwnedBy ?? leaf.hitlOwnedBy) === "childAgent")) {
      return refuse("rewriteStep asks for human input");
    }
  }
  return { ok: true };
}

/** The marker this one object carries, or null. A marker names its slot: a
 *  bare prefix is none. */
export function readContextMarker(value: unknown): ContextMarker | null {
  if (!isPlainObject(value)) return null;
  const metadata = value["metadata"];
  const cinatra = isPlainObject(metadata) ? metadata["cinatra"] : undefined;
  const purpose = isPlainObject(cinatra) ? cinatra["purpose"] : undefined;
  if (typeof purpose !== "string") return null;
  for (const family of ["author-placed", "loader-injected"] as const) {
    const prefix = CONTEXT_MARKER_PREFIXES[family];
    if (!purpose.startsWith(prefix) || purpose.length === prefix.length) continue;
    return {
      slotId: purpose.slice(prefix.length),
      family,
      flowId: componentRefId(value["subflow"]),
      node: value,
    };
  }
  return null;
}

/** The flows that are the host's context steps, as the objects the document
 *  holds: each flow that a marked FlowNode wraps through its `subflow`, by a
 *  reference in either form or written in place, and that no structural holder
 *  of any other kind or place (any key of NESTING_KEYS, through lists of any
 *  nesting: `forEachHeldValue`) reaches. Only structural
 *  nesting is read (NESTING_KEYS), so a marker inside a step's payload is data
 *  and names no flow. A reference is the entry of the nearest enclosing
 *  `$referenced_components`, so a flow of the same id elsewhere is another
 *  flow; a reference that no enclosing scope resolves marks nothing. The compiler leaves out the context pause of
 *  these flows when it looks for a real pause. */
export function readContextFlows(document: unknown): ReadonlySet<object> {
  const marked = new Set<object>();
  const wrappedOtherwise = new Set<object>();
  // Every component a holder's value reaches, through lists of any nesting
  // (`forEachHeldValue`).
  const reached = (held: unknown, scopes: readonly Record<string, unknown>[], add: (flow: Record<string, unknown>) => void): void =>
    forEachHeldValue(held, (v) => {
      const flow = resolveHeldComponent(v, scopes);
      if (flow) add(flow);
    });
  const walk = (value: unknown, outer: readonly Record<string, unknown>[]): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, outer);
      return;
    }
    if (!isPlainObject(value)) return;
    const own = value["$referenced_components"];
    const scopes = isPlainObject(own) ? [own, ...outer] : outer;
    const isContextStep = value["component_type"] === "FlowNode" && readContextMarker(value) !== null;
    // Every structural holder (NESTING_KEYS, the one list) is read: the marker's
    // own `subflow` marks its flow; a flow any other holder reaches (another
    // step's subflow, a parallel branch, a tool's or an agent's flow, ...) is
    // used elsewhere too, and is no context step (fail closed).
    // Only the marker's own `subflow`, as one reference or a flow in place,
    // marks; anything deeper in it, and every other holder, is a use elsewhere.
    for (const key of NESTING_KEYS) {
      if (key === "$referenced_components") continue;
      const own = isContextStep && key === "subflow" ? resolveHeldComponent(value[key], scopes) : null;
      if (own) marked.add(own);
      else reached(value[key], scopes, (flow) => wrappedOtherwise.add(flow));
    }
    for (const key of NESTING_KEYS) {
      if (key === "$referenced_components") for (const entry of Object.values(isPlainObject(own) ? own : {})) walk(entry, scopes);
      else walk(value[key], scopes);
    }
  };
  walk(document, []);
  return new Set([...marked].filter((flow) => !wrappedOtherwise.has(flow)));
}

/** Every context marker a document carries, at any depth and in any position,
 *  payload included, in walk order for the copied-step audit. */
export function readContextMarkers(document: unknown): ContextMarker[] {
  const out: ContextMarker[] = [];
  const walk = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    const marker = readContextMarker(value);
    if (marker) out.push(marker);
    for (const child of Object.values(value)) walk(child);
  };
  walk(document);
  return out;
}

export type CollectedArtifactImageNode = {
  /** The calling ApiNode's component id — the ledger `output_id` identity. */
  nodeId: string;
  extension: string;
  objectTypeId?: string;
};

/**
 * cinatra#3035: collect every passthrough ApiNode that files a picture through
 * the host's image tool (`artifact_image_generate`) or, since cinatra#4223, its
 * page capture tool (`artifact_page_capture`) — the fourth
 * materialization road. Each tool refuses an extension the running package does
 * not declare in `cinatra.produces`, so a step that calls it with a literal,
 * declared extension and names itself as the ledger's node reaches that entry.
 *
 * Statics only, walked like the materialize collector (top-level components and
 * FlowNode subflows). A node counts ONLY when `data.tool` is one of the two
 * literal filing tools, `data.input` is an object, `input.extension` is a
 * literal the known produces list names (a null list skips the parity),
 * `input.node_id` is a literal equal to the node's own id, and `input.title` and
 * the tool's subject input (`input.prompt` for the image tool, `input.url` for
 * the page capture tool) are strings that are not blank once trimmed. A node that
 * does not meet them resolves nothing — there is no error list, so no package gains a finding; a
 * produces entry kept only by such a node stays refused by the existing
 * unmaterialized finding.
 */
export function collectArtifactImageNodesFromOasDocument(
  doc: Record<string, unknown>,
  opts?: { produces?: readonly string[] | null },
): { nodes: CollectedArtifactImageNode[] } {
  const nodes: CollectedArtifactImageNode[] = [];
  const producesNames: readonly string[] | null = opts?.produces ?? null;

  walkPassthroughApiNodes(doc, (node, refKey) => {
    const nodeId =
      typeof node.id === "string" && node.id.length > 0 ? node.id : refKey;

    let data: unknown = node.data;
    if (typeof data === "string") {
      try {
        const parsed: unknown = JSON.parse(data);
        if (isPlainObject(parsed)) data = parsed;
      } catch {
        return;
      }
    }
    if (!isPlainObject(data) || typeof data.tool !== "string") return;
    const requiredText = FILING_TOOL_REQUIRED_TEXT.get(data.tool);
    if (requiredText === undefined) return;

    const input = data.input;
    if (!isPlainObject(input)) return;

    const extension = input.extension;
    if (typeof extension !== "string" || extension.length === 0 || isTemplated(extension)) {
      return;
    }
    if (producesNames != null && !producesNames.includes(extension)) return;

    const declaredNodeId = input.node_id;
    if (
      typeof declaredNodeId !== "string" ||
      isTemplated(declaredNodeId) ||
      declaredNodeId !== nodeId
    ) {
      return;
    }

    for (const field of requiredText) {
      const value = input[field];
      // The filing tool trims each one and refuses a blank one.
      if (typeof value !== "string" || value.trim().length === 0) return;
    }

    const objectTypeId = input.objectTypeId;
    nodes.push({
      nodeId,
      extension,
      ...(typeof objectTypeId === "string" &&
      objectTypeId.length > 0 &&
      !isTemplated(objectTypeId)
        ? { objectTypeId }
        : {}),
    });
  });

  return { nodes };
}

// The artifact-review marker of a step. The common extension check judges a review
// step by it, so the reading lives there (cinatra#7020).
export { readArtifactReviewTargetsInput } from "../../extensions/check/src/agent-flow-review.mjs";

// ---------------------------------------------------------------------------
// The EXECUTED artifact-binding declaration, persisted (cinatra#3208).
//
// Until #3208 the run-completion materializer re-derived a run's bindings by
// re-reading the PACKAGE REGISTRY for the run's (packageName, packageVersion)
// pair, while execution itself was bound to the immutable template-version
// snapshot installed on `agent_templates`. Two authorities, and nothing bound
// them together: when the registry's copy of a version diverged from the copy
// the template was compiled from, materialization resolved a declaration the
// run never executed and failed the run after all of the model work was done
// (the measured symptom: `titleFrom` output `ideaBatchTitle` did not resolve,
// named by a RETIRED scalar declaration, on a run whose executed declaration
// is the fan-out one).
//
// This is the serialized form of the declaration the compile that produced the
// installed template actually found — the normalized bindings plus the typed
// `cinatra.produces` refs they were validated against. It is persisted on
// `agent_templates.artifact_bindings` (JSON-as-text, the `gated_steps` /
// `lifecycle_config` convention) by every install/recompile writer, ALWAYS in
// the same write as `package_version` so the materializer's version-pin guard
// can trust the two together, and read back by the materializer INSTEAD of the
// registry.
//
// `null` (an absent column, or a value that does not survive the grammar
// below) is three-valued exactly as `has_artifact_bindings` is: unknown, fall
// through to the pre-#3208 registry read. A compile that could not see its
// sibling package.json also persists `null`, because binding-to-`produces`
// parity was then never established and the persisted set would be missing the
// typed produces refs the materializer resolves declared types through.
// ---------------------------------------------------------------------------

/** Serialized-form version tag — a grammar change bumps it and older rows read as unknown. */
export const ARTIFACT_BINDING_DECLARATION_VERSION = 1;

export const semanticArtifactProducesRefSchema = z
  .object({ extension: z.string().min(1), objectTypeId: z.string().min(1).optional() })
  .strict();

export const collectedArtifactBindingSchema = z
  .object({
    nodeId: z.string().min(1),
    outputId: z.string().min(1),
    binding: artifactOutputBindingSchema,
  })
  .strict();

export const persistedArtifactBindingDeclarationSchema = z
  .object({
    v: z.literal(ARTIFACT_BINDING_DECLARATION_VERSION),
    bindings: z.array(collectedArtifactBindingSchema),
    producesRefs: z.array(semanticArtifactProducesRefSchema),
  })
  .strict();

export type PersistedArtifactBindingDeclaration = {
  bindings: CollectedArtifactBinding[];
  producesRefs: SemanticArtifactProducesRef[];
};

/**
 * Serialize the executed declaration for the `agent_templates.artifact_bindings`
 * column. Deterministic (no wall-clock, fixed key order) so reinstalling the
 * same tarball writes a byte-identical value.
 */
export function serializeArtifactBindingDeclaration(
  declaration: PersistedArtifactBindingDeclaration,
): string {
  return JSON.stringify({
    v: ARTIFACT_BINDING_DECLARATION_VERSION,
    bindings: declaration.bindings.map((entry) => ({
      nodeId: entry.nodeId,
      outputId: entry.outputId,
      binding: entry.binding,
    })),
    producesRefs: declaration.producesRefs.map((ref) =>
      ref.objectTypeId === undefined
        ? { extension: ref.extension }
        : { extension: ref.extension, objectTypeId: ref.objectTypeId },
    ),
  });
}

/**
 * Parse a persisted declaration back. FAIL-CLOSED: anything that is not a
 * well-formed declaration of the CURRENT grammar version returns `null`
 * ("unknown"), and every caller then keeps its pre-#3208 behavior rather than
 * materializing against a half-understood declaration.
 */
export function parseArtifactBindingDeclaration(
  raw: string | null | undefined,
): PersistedArtifactBindingDeclaration | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = persistedArtifactBindingDeclarationSchema.safeParse(json);
  if (!parsed.success) return null;
  return { bindings: parsed.data.bindings, producesRefs: parsed.data.producesRefs };
}

// ---------------------------------------------------------------------------
// THE FILE CONTENT SOURCE'S OWN HELPERS (cinatra#3030, epic #3023 W6; plan
// items 0.22 and 0.27). Pure, dependency-free, and shared by the host's pickup
// so the grammar and the road that reads it can never drift apart.
// ---------------------------------------------------------------------------

/** Every character a regular expression treats as syntax. */
const REGEX_META = /[.*+?^${}()|[\]\\]/g;

/**
 * Does one run-folder path match a binding's `filePattern`?
 *
 * The grammar is deliberately small: `**` crosses path segments, `*` matches a
 * run of characters WITHIN one segment, `?` matches exactly one such character,
 * and every other character is literal. The pattern is translated to an anchored
 * regular expression with every literal escaped first, so a pattern can never
 * smuggle regular-expression syntax of its own into the match.
 */
export function fileMatchesBindingPattern(pattern: string, relPath: string): boolean {
  if (typeof pattern !== "string" || pattern.length === 0) return false;
  if (typeof relPath !== "string" || relPath.length === 0) return false;
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    out += ch.replace(REGEX_META, "\\$&");
    i += 1;
  }
  return new RegExp(`^${out}$`).test(relPath);
}

/**
 * A file's own name as its title — "a title comes from [...] the file name"
 * (item 0.27). The extension is kept: it is part of what the agent named the
 * file, and dropping it would make two files of the same stem one title.
 */
export function fileNameTitle(relPath: string): string {
  const segments = String(relPath).split("/");
  const name = segments[segments.length - 1] ?? "";
  return name.trim().length > 0 ? name.trim() : String(relPath);
}

/**
 * A text file's FIRST LINE as its title (item 0.27). Never invented: an empty
 * or whitespace-only first line returns the empty string and the caller falls
 * back to the file's name.
 */
export function firstLineTitle(text: string): string {
  const first = String(text).split("\n", 1)[0] ?? "";
  return first.replace(/^\uFEFF/, "").trim();
}
