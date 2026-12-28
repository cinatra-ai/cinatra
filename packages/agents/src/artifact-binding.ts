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

import { readArtifactMaterializeForm } from "./artifact-materialize-list-form";

// The list form's grammar (cinatra#5276) reaches the host through this
// module's own entry, so the runtime shaper and the list filing read the
// same function the collector below calls.
export {
  MAX_MATERIALIZE_ECHO_FIELDS,
  MAX_MATERIALIZE_ECHO_STRING_LENGTH,
  MAX_MATERIALIZE_LIST_MEMBERS,
  materializeListMemberOutputId,
  readArtifactMaterializeForm,
  type ArtifactMaterializeForm,
} from "./artifact-materialize-list-form";

import {
  isSaveManyListForm,
  LIST_BIND_TOOL,
  OBJECTS_SAVE_MANY_TOOL,
  readListBindInput,
  readSaveManyListInput,
} from "./list-bind-grammar";

// The grammars of the list_bind step and of the many-save's list form
// (cinatra#5278) reach the host through this module's own entry, so the host
// dispatch reads the same functions the collectors below call.
export {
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
} from "./list-bind-grammar";

/**
 * Byte-mirror of `TEXT_AUTHORING_COMPATIBLE_MIMES` in
 * `src/lib/artifacts/artifact-authoring.ts` (which cannot be imported from
 * this package without inverting the packages→app dependency direction).
 * Set equality is pinned by
 * `src/lib/artifacts/__tests__/run-artifact-materializer.test.ts`.
 * Declarative bindings are v1-scoped to text-authorable MIMEs — binary
 * artifacts stay on the upload/template paths.
 */
export const ARTIFACT_BINDING_AUTHORABLE_MIMES: ReadonlySet<string> = new Set([
  "text/markdown",
  "text/plain",
  "text/html",
  "application/json",
  "application/xml",
]);

/**
 * The JSON document FORM an `artifact_materialize` node may also declare
 * (cinatra#6285): an `application/<x>+json` structured-suffix type (RFC 6839).
 * Byte-mirror of the rule of `isJsonDocumentMime` in
 * `src/lib/artifacts/artifact-content-channel.ts`; agreement with the write's
 * rule (`src/lib/artifacts/declared-json-authoring.ts`) is pinned by
 * `src/lib/artifacts/__tests__/declared-json-authoring-6285.test.ts`. This
 * grammar knows no installed type: the write admits such a mime only when the
 * resolved artifact type declares it, and only for content that parses as
 * JSON. EndNode bindings stay on the closed set above.
 */
export const ARTIFACT_MATERIALIZE_JSON_DOCUMENT_MIME_RE =
  /^application\/[a-z0-9][a-z0-9!#$&^_.+-]*\+json$/;

/** Whether an `artifact_materialize` node may declare this mime. */
export function isArtifactMaterializeAuthorableMime(mime: string): boolean {
  return (
    ARTIFACT_BINDING_AUTHORABLE_MIMES.has(mime) ||
    ARTIFACT_MATERIALIZE_JSON_DOCUMENT_MIME_RE.test(mime)
  );
}

/**
 * Namespaced object-type id shape (`@scope/package:local-id`) — byte-mirror of
 * `CLAIMED_OBJECT_TYPE_ID_RE` (`@cinatra-ai/objects/claims`) and the produces
 * reader's `semanticArtifactRefSchema.objectTypeId` regex
 * (`@cinatra-ai/extensions/agent-produces-reader`). Kept inline so this leaf
 * stays import-light; equivalence is pinned by the binding grammar test.
 */
export const BINDING_OBJECT_TYPE_ID_RE = /^@[\w-]+\/[\w-]+:[\w-]+$/;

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

/**
 * The `objectTypeId` a TYPED `produces` entry pins for `extension`, or null when
 * the produces set is unknown/absent OR every entry for that extension is coarse
 * (`{extension}` only). Returns the FIRST typed entry's objectTypeId — the
 * publish/install typed-production contract already rejects a manifest that
 * declares two conflicting typed entries for one extension, so first-typed is
 * deterministic here. A pure helper shared by both collectors + the resolver.
 */
export function producesObjectTypeIdForExtension(
  producesRefs: readonly SemanticArtifactProducesRef[] | null | undefined,
  extension: string,
): string | null {
  if (producesRefs == null) return null;
  for (const ref of producesRefs) {
    if (ref.extension === extension && ref.objectTypeId !== undefined) return ref.objectTypeId;
  }
  return null;
}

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

// ---------------------------------------------------------------------------
// Deterministic `artifact_materialize` passthrough-tool nodes (cinatra#925).
//
// Mid-flow / conditional artifact emission: an ApiNode targets the
// deterministic passthrough route with an object-shaped data block
//
//   "data": { "tool": "artifact_materialize", "agent_run_id": "{{ cinatra_run_id }}",
//     "input": {
//       "extension": "@cinatra-ai/blog-post-artifact",  // LITERAL, ∈ cinatra.produces
//       "content": "{{ draft }}",                        // flow variable
//       "title": "{{ title }}",                          // flow variable
//       "declaredMime": "text/markdown",                 // LITERAL, text-authorable
//       "node_id": "<this ApiNode's id>",                // LITERAL — ledger identity
//       "contentJsonField": "body"                       // optional LITERAL: parse-then-project
//     } }
//
// The host materializes through the SAME core + idempotency ledger as the
// run-completion path (`path:'materialize_tool'`, ledger `output_id` = the
// calling node id). This collector is the compile-time validator: statics
// only (grammar + produces parity); registry checks (extension installed,
// accepts) stay at run time, exactly like the EndNode bindings above.
// ---------------------------------------------------------------------------

export const ARTIFACT_MATERIALIZE_TOOL = "artifact_materialize";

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

/** cinatra#5542: the one form of a step `url` that calls the host's passthrough route. */
export const HOST_PASSTHROUGH_URL = "{{CINATRA_BASE_URL}}/api/agents/passthrough";

/** True when a step's `url` calls the host's passthrough route: the exact string, compared whole. The publish check,
 *  the artifact collectors and the runtime lint all read a step through this one function. */
export function isHostPassthroughUrl(url: unknown): boolean {
  return url === HOST_PASSTHROUGH_URL;
}

const PASSTHROUGH_SEGMENT = "/agents/passthrough";
const BASE_URL_PREFIX = "{{cinatra_base_url}}";

/** True when a `url` names the passthrough path in any other form, or calls the host on a path known only at run
 *  time. The flow service sends the run's token to every call on the base host and the passthrough headers to every
 *  such call whose URL contains `/agents/passthrough` (docker/wayflow/agent_loader.py), so this reads wider:
 *  - percent-decoded until stable (at most three times), control and space characters removed, case-folded,
 *    backslashes read as slashes; the segment anywhere in that text (path, query or fragment) is refused, because the
 *    flow service's own test reads the whole URL;
 *  - the path resolved as a URL parser resolves it (`new URL`: `.` and `..` segments removed), `;` path parameters
 *    and doubled slashes folded; the segment in that path is refused;
 *  - a `{{` template in the path of a base-host or relative URL is refused: it can render to any host route.
 *  A URL whose host is a template input, or a template in the query, is read at run time only (cinatra#5686). */
export function isOtherPassthroughUrlForm(url: unknown): boolean {
  if (typeof url !== "string" || isHostPassthroughUrl(url)) return false;
  let text = url;
  for (let i = 0; i < 3; i++) {
    let next: string;
    try {
      next = decodeURIComponent(text);
    } catch {
      break;
    }
    if (next === text) break;
    text = next;
  }
  text = text.replace(/[\u0000-\u0020\u007f]/g, "").toLowerCase().replace(/\\/g, "/");
  if (text.includes(PASSTHROUGH_SEGMENT)) return true;
  const rest = text.startsWith(BASE_URL_PREFIX) ? text.slice(BASE_URL_PREFIX.length) : text;
  const pathPart = rest.split(/[?#]/, 1)[0] ?? "";
  const onHost = rest !== text || !/^[a-z][a-z0-9+.-]*:/.test(rest);
  if (onHost && pathPart.includes("{{")) return true;
  let resolved: string;
  try {
    resolved = new URL(pathPart, "http://host.invalid").pathname;
  } catch {
    return false;
  }
  return resolved.replace(/;[^/]*/g, "").replace(/\/{2,}/g, "/").includes(PASSTHROUGH_SEGMENT);
}

/**
 * The keys through which a component holds other components (Agent Spec: a
 * flow's start node, nodes and edges with their end nodes, an AgentNode's agent,
 * an agent's tools and toolboxes, a FlowNode's subflow, a ParallelFlowNode's
 * subflows, a ToolNode's tool, a tool's flow, a multi-agent pattern's agents)
 * and `$referenced_components`. Every other key is payload.
 */
export const NESTING_KEYS = [
  "$referenced_components",
  "start_node",
  "nodes",
  "control_flow_connections",
  "data_flow_connections",
  "from_node",
  "to_node",
  "source_node",
  "destination_node",
  "subflow",
  "subflows",
  "flow",
  "agent",
  "agents",
  "tools",
  "toolboxes",
  "tool",
  "workers",
  "group_manager",
  "first_agent",
  "relationships",
] as const;

/** Every object a flow document holds through the nesting keys, with where it is written and its holder; a
 *  `$referenced_components` entry also gets its name. A node's payload (data, metadata, headers, ...) is never
 *  entered, so an object that only looks like a component inside it is not visited. */
export function forEachNestedObject(
  document: unknown,
  visit: (value: Record<string, unknown>, path: string, holder: string, refName?: string) => void,
): void {
  function collect(value: unknown, path: string, holder: string, refName?: string): void {
    if (Array.isArray(value)) {
      value.forEach((v, i) => collect(v, `${path}[${i}]`, holder));
      return;
    }
    if (!isPlainObject(value)) return;
    visit(value, path, holder, refName);
    for (const key of NESTING_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const child = value[key];
      const childPath = `${path}.${key}`;
      if (key === "$referenced_components") {
        if (isPlainObject(child)) {
          for (const [name, entry] of Object.entries(child)) collect(entry, `${childPath}.${name}`, childPath, name);
        }
      } else {
        collect(child, childPath, childPath);
      }
    }
  }
  collect(document, "$", "$");
}

// ---------------------------------------------------------------------------
// The context marker (cinatra#5996): THE ONE READING of "this step is the
// host's context step". The step that wraps a context sub-flow carries
// `metadata.cinatra.purpose` = `<prefix><slotId>`, and its `subflow` holds
// the flow of the context step: in place, or by a reference in either form the
// loader accepts (`{ "$component_ref": id }` or the bare id). The
// compiler (readContextFlows) and the server's context verifier (src/lib/
// artifacts/context-attestation.ts, context-route-support.ts: readContextMarker
// and readContextMarkers) ask here. It sits in this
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

/** cinatra#6415: the runtime library's catch nodes; only the loader writes one. */
export const CATCH_NODE_KINDS: ReadonlySet<string> = new Set(["PluginCatchExceptionNode", "CatchExceptionNode"]);

/** The flows a node holds: a `subflow` (FlowNode, MapNode), a ParallelFlowNode's `subflows`, a catch node's `flow`. */
export function heldFlows(node: Record<string, unknown>): unknown[] {
  const out: unknown[] = [node.subflow];
  if (Array.isArray(node.subflows)) out.push(...node.subflows);
  if (typeof node.component_type === "string" && CATCH_NODE_KINDS.has(node.component_type)) out.push(node.flow);
  return out;
}

const LLM_BRIDGE_PATH = "/api/llm-bridge";

/**
 * Accepts:
 *   - "/api/llm-bridge"                       (exact relative form)
 *   - "{{CINATRA_BASE_URL}}/api/llm-bridge"   (template literal: the shape
 *                                              agent files write)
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

/** The words of an expression that never name a variable. */
const EXPRESSION_WORDS: ReadonlySet<string> = new Set([
  "and", "or", "not", "in", "is", "if", "else", "true", "false", "none", "True", "False", "None",
]);
const WORD_AT = /\w+/y;

/** The filing text without its complete comments, removed first since their removal can join parts of a name. */
function withoutComments(content: string): string {
  const parts: string[] = [];
  let cursor = 0;
  while (true) {
    const open = content.indexOf("{#", cursor);
    if (open === -1) break;
    const close = content.indexOf("#}", open + 2);
    if (close === -1) break;
    parts.push(content.slice(cursor, open));
    cursor = close + 2;
  }
  parts.push(content.slice(cursor));
  return parts.join("");
}

/** The variables the placeholders of a template read: each word of each "{{ }}" that is no word of the language, no
 * attribute, filter or test name, no keyword argument, and not part of a string. Statements ("{% %}") are not read
 * here: the caller refuses a text that holds one. */
function* placeholderNames(template: string): Generator<string> {
  // One pass over every "{{ }}". A pack writes this text, so nothing is searched again.
  let at = 0;
  while (at < template.length) {
    // In "{{{ name }}" the placeholder starts one brace later.
    if (template[at] !== "{" || template[at + 1] !== "{" || template[at + 2] === "{") {
      at += 1;
      continue;
    }
    const names: string[] = [];
    let depth = 0;
    let before = ""; // the word or mark before this one
    let test = false; // after "is": the next word names a test
    let closed = false;
    for (at += 2; at < template.length && !closed; ) {
      const char = template[at];
      WORD_AT.lastIndex = at;
      const word = WORD_AT.exec(template)?.[0];
      if (word === undefined) {
        if (depth <= 0 && char === "}" && template[at + 1] === "}") {
          closed = true;
          at += 2;
        } else if (char === '"' || char === "'") {
          for (at += 1; at < template.length && template[at] !== char; at += 1) if (template[at] === "\\") at += 1;
          at += 1;
          before = char;
        } else {
          if (char === "(" || char === "[" || char === "{") depth += 1;
          if (char === ")" || char === "]" || char === "}") depth -= 1;
          if (!/\s/.test(char)) before = char;
          at += 1;
        }
        continue;
      }
      at += word.length;
      const previous = before;
      before = word;
      if (test) {
        test = word === "not";
      } else if (word === "is") {
        test = true;
      } else if (!/^\d/.test(word) && previous !== "." && previous !== "|" && !EXPRESSION_WORDS.has(word)) {
        // "name=" is a keyword argument; "==" compares.
        let next = at;
        while (/\s/.test(template[next] ?? "")) next += 1;
        if (template[next] !== "=" || template[next + 1] === "=") names.push(word);
      }
    }
    if (closed) yield* names;
  }
}

/** Check rewriteStep against the graph of node occurrences. A shared flow has
 * no unique enclosing input mapping, so never expand it a second time. */
export function checkRewriteSteps(
  document: Record<string, unknown>,
  registry: Record<string, unknown> = {},
): { ok: true } | { ok: false; error: string } {
  type Component = Record<string, unknown>;
  // These hold flows too, but how their ports map to the flows inside is not known here: no data path is followed
  // into, out of or through one.
  const hasUnreadPorts = ({ component_type: kind }: Component): boolean =>
    kind === "MapNode" || kind === "ParallelFlowNode" || (typeof kind === "string" && CATCH_NODE_KINDS.has(kind));
  type Step = {
    id: string;
    node: Component;
    flags: Component;
    publishes: boolean;
    asks: boolean;
    inputs: Map<string, { source: Step; output: string }[]>;
    boundary: Step[];
  };
  const flagsOf = (node: Component | null): Component =>
    isPlainObject(node?.metadata) && isPlainObject(node.metadata.cinatra) ? node.metadata.cinatra : {};
  const declarations: Step[] = [];
  const byId = new Map<string, Step | null>();
  const seen = new Set([document]);
  // Maintain the nearest visible definition during depth-first traversal.
  // Copying or searching every ancestor per flow would cost quadratic time.
  const visible: Component = Object.create(null);
  const scopes = [visible, registry];
  const pending: ({ flow: Component; parent?: Step } | (() => void))[] = [{ flow: document }];
  // Defer graph errors until we know that some node actually opted in.
  let problem: string | undefined;
  while (pending.length) {
    const task = pending.pop()!;
    if (typeof task === "function") {
      task();
      continue;
    }
    const { flow, parent } = task;
    const own = flow.$referenced_components;
    if (isPlainObject(own)) {
      const shadowed = new Map<string, unknown>();
      for (const [key, value] of Object.entries(own)) {
        if (Object.hasOwn(visible, key)) shadowed.set(key, visible[key]);
        visible[key] = value;
      }
      pending.push(() => {
        for (const key of Object.keys(own)) delete visible[key];
        for (const [key, value] of shadowed) visible[key] = value;
      });
    }
    const local = new Map<string, Step>();
    for (const held of Array.isArray(flow.nodes) ? flow.nodes : []) {
      const node = resolveHeldComponent(held, scopes);
      const key = componentRefId(held) ?? node?.id;
      if (!node || typeof key !== "string") {
        problem ??= "unresolved node";
        continue;
      }
      if (typeof node.component_type !== "string") problem ??= "unresolved node type";
      const flags = flagsOf(node);
      const agent = node.component_type === "AgentNode" ? resolveHeldComponent(node.agent, scopes) : null;
      if (node.component_type === "AgentNode" && node.agent != null && !agent) problem ??= "unresolved agent";
      // The model a model step or a step's agent names, in either reference form, read with that component's own
      // definitions first.
      const thinker = node.component_type === "LlmNode" ? node : agent;
      const model = thinker?.llm_config;
      if (model !== undefined && model !== null) {
        const held = thinker!.$referenced_components;
        if (!resolveHeldComponent(model, isPlainObject(held) ? [held, ...scopes] : scopes)) problem ??= "unresolved model";
      }
      // A step is named by its own id, as the runtime names it; edges name the reference.
      const id = typeof node.id === "string" ? node.id : key;
      const leaf = flagsOf(agent);
      const step: Step = {
        id, node, flags, inputs: new Map(), boundary: [],
        publishes: flags.publishes === true || leaf.publishes === true,
        // As the compile merges them (mergeParentLeafCinatra): the step's own value over its agent's.
        asks: (flags.requiresApproval ?? leaf.requiresApproval) === true ||
          (flags.hitlOwnedBy ?? leaf.hitlOwnedBy) === "childAgent",
      };
      local.set(key, step);
      byId.set(id, byId.has(id) ? null : step);
      if (Object.hasOwn(flags, "rewriteStep")) declarations.push(step);
      if (parent && node.component_type === "StartNode") step.boundary.push(parent);
      if (parent && node.component_type === "EndNode") parent.boundary.push(step);
      // Every node that holds flows is read, so no declaration inside one goes unchecked.
      if (node.component_type === "FlowNode" || hasUnreadPorts(node)) {
        const flows = heldFlows(node).filter((value) => value !== undefined && value !== null);
        if (!flows.length) problem ??= "unresolved sub-flow";
        for (const value of flows) {
          const child = resolveHeldComponent(value, scopes);
          if (!child || !Array.isArray(child.nodes)) problem ??= "unresolved sub-flow";
          else if (seen.has(child)) problem ??= "sub-flow used more than once";
          else {
            seen.add(child);
            pending.push({ flow: child, parent: step });
          }
        }
      }
    }
    const lookup = (held: unknown) => local.get(componentRefId(held) ?? "");
    for (const written of Array.isArray(flow.data_flow_connections) ? flow.data_flow_connections : []) {
      // An edge may be written as a reference to one defined beside it, as the graph reader of the other checks takes it.
      const edge = resolveHeldComponent(written, scopes);
      const source = lookup(edge?.source_node);
      const dest = lookup(edge?.destination_node);
      if (!edge || !source || !dest) {
        problem ??= "unresolved data edge node";
        continue;
      }
      const port = edge.destination_input as string;
      const edges = dest.inputs.get(port) ?? [];
      edges.push({ source, output: edge.source_output as string });
      dest.inputs.set(port, edges);
    }
  }

  for (const filing of declarations) {
    const refuse = (why: string) => ({
      ok: false as const, error: `REWRITE_STEP_INVALID: ${why} (node ${JSON.stringify(filing.id)})`,
    });
    if (problem) return refuse(problem);
    let data = filing.node.data;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch {
        return refuse("invalid filing data");
      }
    }
    if (filing.node.component_type !== "ApiNode" || !isHostPassthroughUrl(filing.node.url) || !isPlainObject(data)) {
      return refuse("rewriteStep requires a filing step");
    }
    const field = data.tool === ARTIFACT_MATERIALIZE_TOOL ? "content"
      : data.tool === ARTIFACT_IMAGE_TOOL ? "prompt"
      : data.tool === ARTIFACT_PAGE_CAPTURE_TOOL ? "url" : null;
    if (!field) return refuse("rewriteStep requires a filing tool");
    const id = filing.flags.rewriteStep;
    if (typeof id !== "string" || !id.trim()) return refuse("rewriteStep must be a non-empty string");
    const writer = byId.get(id);
    if (!writer) return refuse(writer === null ? "ambiguous rewriteStep" : "unknown rewriteStep");
    const kind = writer.node.component_type;
    if (kind !== "LlmNode" && kind !== "AgentNode" && !(kind === "ApiNode" && targetsLlmBridge(writer.node.url))) {
      return refuse("rewriteStep must name a model step");
    }
    if (writer.publishes) return refuse("rewriteStep publishes");
    if (kind === "AgentNode" && writer.asks) return refuse("rewriteStep asks for human input");

    // Walk input ports backwards. Keep paths through publishers separate so
    // a clean path cannot mask a second, publishing path to the same writer.
    const stack: [Step, string, boolean][] = [];
    const content = isPlainObject(data.input) ? data.input[field] : undefined;
    if (typeof content === "string") {
      const template = withoutComments(content);
      // A statement binds names in many forms (for, set, with, macro, call) and can quote a placeholder (raw), so
      // which names of such a text are inputs is not known here.
      if (template.includes("{%")) return refuse("filing text with a template statement cannot be read");
      for (const name of placeholderNames(template)) stack.push([filing, name, false]);
    }
    // Each incoming edge list identifies one (step, input) port. Ordinary
    // steps depend on all inputs, so expand them only once per path state.
    const clean = new Set<object>();
    const published = new Set<object>();
    let reached = false;
    while (stack.length) {
      const [step, port, dirty] = stack.pop()!;
      const incoming = step.inputs.get(port);
      const visited = dirty ? published : clean;
      if (!incoming || visited.has(incoming)) continue;
      visited.add(incoming);
      for (const { source, output } of incoming) {
        if (source === writer) {
          if (dirty) return refuse("a step between rewriteStep and filing publishes");
          reached = true;
        } else if (hasUnreadPorts(source.node) ||
            (source.node.component_type === "StartNode" && source.boundary.some((outer) => hasUnreadPorts(outer.node)))) {
          return refuse("graph cannot be read whole");
        } else if (source.node.component_type === "FlowNode" || source.node.component_type === "StartNode") {
          for (const next of source.boundary) stack.push([next, output, dirty || source.publishes || next.publishes]);
        } else if (!visited.has(source)) {
          visited.add(source);
          for (const input of source.inputs.keys()) stack.push([source, input, dirty || source.publishes]);
        }
      }
    }
    if (!reached) return refuse(`rewriteStep does not feed input.${field}`);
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
 *  payload included, in walk order: the server's verifier refuses a slot such
 *  a marker names, as the loader injects no step for it. */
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

/** The ids of the components whose `url` is another passthrough form, each once (forEachNestedObject's walk). */
export function findOtherPassthroughUrlForms(document: unknown): string[] {
  const ids = new Set<string>();
  forEachNestedObject(document, (comp, path) => {
    if (typeof comp.component_type === "string" && isOtherPassthroughUrlForm(comp.url)) {
      ids.add(typeof comp.id === "string" ? comp.id : path);
    }
  });
  return [...ids];
}

export type CollectedArtifactMaterializeNode = {
  /** The calling ApiNode's component id — the ledger `output_id` identity. */
  nodeId: string;
  extension: string;
  declaredMime: string;
  /** OPTIONAL declared-type discriminator (cinatra#1454) — the exact
   *  `@scope/pkg:local-id` the tool materializes into; resolved the same way as
   *  an EndNode binding (single-artifact-safe-type fallback else fail-closed). */
  objectTypeId?: string;
};

export type CollectArtifactMaterializeNodesResult = {
  /** Fully valid materialize nodes only. */
  nodes: CollectedArtifactMaterializeNode[];
  /** Human-readable errors, one per invalid node/field. */
  errors: string[];
};

/** A `{{ ... }}` placeholder makes a value runtime-templated — not a literal. */
function isTemplated(value: string): boolean {
  return value.includes("{{");
}

function walkPassthroughApiNodes(
  doc: Record<string, unknown>,
  visit: (node: Record<string, unknown>, refKey: string, path: string) => void,
): void {
  function go(value: unknown, refKey: string, path: string): void {
    if (!isPlainObject(value)) return;
    if (value.component_type === "ApiNode") {
      const url = value.url;
      if (isHostPassthroughUrl(url)) {
        visit(value, refKey, path);
      }
    }
    const refs = value.$referenced_components;
    if (isPlainObject(refs)) {
      for (const [k, v] of Object.entries(refs)) {
        go(v, k, `${path}.$referenced_components.${k}`);
      }
    }
    // Subflow on a FlowNode.
    if (isPlainObject(value.subflow)) {
      go(value.subflow, refKey, `${path}.subflow`);
    }
  }
  go(doc, "$", "$");
}

/**
 * Collect + validate every `artifact_materialize` passthrough ApiNode of an
 * OAS document (top-level components AND FlowNode subflows — the tool fires
 * mid-flow, so unlike EndNode bindings there is no top-level-only scoping).
 *
 * Fail-closed statics (codex round 0 of the #925 lane):
 *   - `data.tool` on ANY passthrough-route ApiNode must be a LITERAL string —
 *     a templated/dynamic tool selection cannot be compile-validated and
 *     could resolve to `artifact_materialize` at run time unvalidated;
 *   - string-shaped `data` is accepted only when it parses to a JSON object
 *     (then validated identically); an unparseable string mentioning the
 *     tool is rejected;
 *   - `input.node_id` must be a LITERAL equal to the ApiNode's own component
 *     id — it is the idempotency-ledger `output_id`; a free-form literal
 *     would let two distinct materialize nodes share one ledger identity and
 *     silently collapse same-byte outputs into one artifact;
 *   - `input.extension` / `input.declaredMime` / `input.contentJsonField`
 *     must be LITERAL (extension additionally ∈ `produces` when the produces
 *     set is known — same fail-closed parity semantics as the EndNode
 *     bindings: an empty known set rejects; only null/unknown skips);
 *   - `input.content` / `input.title` must be present non-empty strings
 *     (flow-variable placeholders expected);
 *   - a list-form call (cinatra#5276, `memberContentField` +
 *     `memberTitleField`) follows `readArtifactMaterializeForm` and needs only
 *     `input.content` (the list).
 */
export function collectArtifactMaterializeNodesFromOasDocument(
  doc: Record<string, unknown>,
  opts?: {
    produces?: readonly string[] | null;
    /** Full typed `produces` entries (cinatra#1454) — see the binding collector. */
    producesRefs?: readonly SemanticArtifactProducesRef[] | null;
  },
): CollectArtifactMaterializeNodesResult {
  const nodes: CollectedArtifactMaterializeNode[] = [];
  const errors: string[] = [];
  const producesNames: readonly string[] | null =
    opts?.produces ??
    (opts?.producesRefs != null ? opts.producesRefs.map((r) => r.extension) : null);

  walkPassthroughApiNodes(doc, (node, refKey, path) => {
    const nodeId =
      typeof node.id === "string" && node.id.length > 0 ? node.id : refKey;
    const where = `${path} (ApiNode "${nodeId}")`;

    let data: unknown = node.data;
    if (typeof data === "string") {
      // The fleet authors object-shaped data blocks; a JSON string is
      // statically equivalent when it parses.
      try {
        const parsed: unknown = JSON.parse(data);
        if (isPlainObject(parsed)) data = parsed;
      } catch {
        // fall through — handled below
      }
      if (typeof data === "string") {
        // FAIL CLOSED on ANY string data block that does not parse to an
        // object (codex round 1): a fully-templated block (e.g.
        // "{{ passthrough_payload }}") could resolve to an
        // artifact_materialize call at run time with every static check
        // skipped. The fleet authors object-shaped blocks, so nothing
        // existing reddens.
        errors.push(
          `${where}.data: a passthrough data block must be object-shaped (or a ` +
            "parseable JSON string) so the tool selection is statically validatable " +
            `(got a non-JSON string)`,
        );
        return;
      }
    }
    if (!isPlainObject(data)) return; // no data block — cannot select a tool

    const tool = data.tool;
    if (typeof tool !== "string" || tool.length === 0 || isTemplated(tool)) {
      errors.push(
        `${where}.data.tool: passthrough tool selection must be a literal string ` +
          `(got ${JSON.stringify(tool)}) — a templated/dynamic tool cannot be compile-validated`,
      );
      return;
    }
    if (tool !== ARTIFACT_MATERIALIZE_TOOL) return;

    const input = data.input;
    if (!isPlainObject(input)) {
      errors.push(
        `${where}.data.input: required object with {extension, content, declaredMime, title, node_id}`,
      );
      return;
    }

    let valid = true;
    const fieldError = (field: string, message: string): void => {
      errors.push(`${where}.data.input.${field}: ${message}`);
      valid = false;
    };

    const extension = input.extension;
    if (typeof extension !== "string" || extension.length === 0 || isTemplated(extension)) {
      fieldError(
        "extension",
        `must be a literal artifact-extension package name (got ${JSON.stringify(extension)})`,
      );
    } else if (producesNames != null && !producesNames.includes(extension)) {
      fieldError(
        "extension",
        `"${extension}" is not declared in package.json cinatra.produces ` +
          `([${producesNames.join(", ")}]) — declared production and materialization must agree`,
      );
    }

    // OPTIONAL objectTypeId discriminator (cinatra#1454): literal, namespaced,
    // and — when the manifest declares a TYPED produces entry for this
    // extension — in AGREEMENT with it (may narrow a coarse entry, never
    // contradict a typed one). Mirrors the EndNode-binding grammar.
    const objectTypeId = input.objectTypeId;
    if (objectTypeId !== undefined) {
      if (
        typeof objectTypeId !== "string" ||
        objectTypeId.length === 0 ||
        isTemplated(objectTypeId) ||
        !BINDING_OBJECT_TYPE_ID_RE.test(objectTypeId)
      ) {
        fieldError(
          "objectTypeId",
          `when present, must be a literal namespaced object type id (@scope/package:local-id) (got ${JSON.stringify(objectTypeId)})`,
        );
      } else if (typeof extension === "string") {
        const producesType = producesObjectTypeIdForExtension(opts?.producesRefs, extension);
        if (producesType != null && producesType !== objectTypeId) {
          fieldError(
            "objectTypeId",
            `"${objectTypeId}" contradicts the typed cinatra.produces entry for "${extension}" ` +
              `(declares type "${producesType}") — narrowing a coarse entry is allowed, contradicting a typed one is not`,
          );
        }
      }
    }

    const declaredMime = input.declaredMime;
    if (
      typeof declaredMime !== "string" ||
      declaredMime.length === 0 ||
      isTemplated(declaredMime)
    ) {
      fieldError(
        "declaredMime",
        `must be a literal MIME type (got ${JSON.stringify(declaredMime)})`,
      );
    } else if (!isArtifactMaterializeAuthorableMime(declaredMime)) {
      fieldError(
        "declaredMime",
        `"${declaredMime}" is not text-authorable; allowed: ` +
          `${[...ARTIFACT_BINDING_AUTHORABLE_MIMES].join(", ")}, or an application/<x>+json ` +
          "type the target declares (binary artifacts use the upload/template paths)",
      );
    }

    // THE SAME-ARTIFACT REVISION'S CALL GRAMMAR (cinatra#3030, item 0.30). A
    // call that names an existing artifact AND the revision it read APPENDS the
    // next revision instead of creating a second artifact. The pair is together
    // or not at all — an append that does not name what it read cannot be
    // checked, and a base without an artifact names nothing — and an append
    // carries no title: the artifact already has the one its creator gave it.
    // Without this the runtime accepts an append the compiler refuses, which
    // makes the road unreachable from a published package.
    //
    // THE LIST FORM (cinatra#5276): one grammar, read by the same function the
    // runtime shaper calls. A list-form call carries the list in `content` and
    // no title, append pair or projection of its own.
    const form = readArtifactMaterializeForm(input);
    for (const formError of form.errors) fieldError(formError.field, formError.message);
    const hasArtifactId = input.artifactId !== undefined;
    const hasBase = input.baseRepresentationRevisionId !== undefined;
    if (form.form === "single" && hasArtifactId !== hasBase) {
      fieldError(
        hasArtifactId ? "baseRepresentationRevisionId" : "artifactId",
        "an append names the artifact it revises AND the revision it read — " +
          "declare both (artifactId + baseRepresentationRevisionId) or neither",
      );
    }
    const isAppend = hasArtifactId && hasBase;
    const requiredStrings =
      form.form === "list"
        ? (["content"] as const)
        : isAppend
          ? (["content", "artifactId", "baseRepresentationRevisionId"] as const)
          : (["content", "title"] as const);
    for (const field of requiredStrings) {
      const value = input[field];
      if (typeof value !== "string" || value.length === 0) {
        fieldError(
          field,
          `must be a non-empty string (a flow-variable placeholder such as "{{ ${field} }}")`,
        );
      }
    }

    const declaredNodeId = input.node_id;
    if (
      typeof declaredNodeId !== "string" ||
      declaredNodeId.length === 0 ||
      isTemplated(declaredNodeId)
    ) {
      fieldError(
        "node_id",
        `must be a literal string equal to this ApiNode's id ("${nodeId}") — ` +
          `it is the idempotency-ledger output identity (got ${JSON.stringify(declaredNodeId)})`,
      );
    } else if (declaredNodeId !== nodeId) {
      fieldError(
        "node_id",
        `"${declaredNodeId}" must equal this ApiNode's id ("${nodeId}") — two ` +
          "materialize nodes sharing one ledger identity would silently collapse " +
          "same-byte outputs into one artifact",
      );
    }

    const contentJsonField = input.contentJsonField;
    if (contentJsonField !== undefined) {
      if (
        typeof contentJsonField !== "string" ||
        contentJsonField.length === 0 ||
        isTemplated(contentJsonField)
      ) {
        fieldError(
          "contentJsonField",
          `when present, must be a literal field name (got ${JSON.stringify(contentJsonField)})`,
        );
      }
    }

    if (valid) {
      nodes.push({
        nodeId,
        extension: extension as string,
        declaredMime: declaredMime as string,
        ...(typeof objectTypeId === "string" ? { objectTypeId } : {}),
      });
    }
  });

  return { nodes, errors };
}

/**
 * Validate every `list_bind` passthrough ApiNode of an OAS document
 * (cinatra#5278), top-level components and FlowNode subflows alike. The step's
 * input is read by `readListBindInput`, the same grammar the host's dispatch
 * reads, so an unknown option or a templated field name is refused here, at
 * compile time. A data block that is a non-JSON string is refused by the
 * materialize collector, which reads every passthrough node.
 */
export function collectListBindNodesFromOasDocument(doc: Record<string, unknown>): { errors: string[] } {
  return collectListStepErrors(doc, LIST_BIND_TOOL, readListBindInput);
}

/**
 * Validate every `objects_save_many` passthrough ApiNode of an OAS document
 * whose input uses the list form (cinatra#5278, step three), exactly as
 * `collectListBindNodesFromOasDocument` validates the binding step: by
 * `readSaveManyListInput`, the grammar the host's dispatch reads. An input of
 * ready-made records is not read here, as before.
 */
export function collectSaveManyListNodesFromOasDocument(doc: Record<string, unknown>): { errors: string[] } {
  return collectListStepErrors(doc, OBJECTS_SAVE_MANY_TOOL, (input) =>
    isSaveManyListForm(input) ? readSaveManyListInput(input) : { ok: true },
  );
}

function collectListStepErrors(
  doc: Record<string, unknown>,
  tool: string,
  read: (input: unknown) => { ok: true } | { ok: false; errors: Array<{ field: string; message: string }> },
): { errors: string[] } {
  const errors: string[] = [];
  walkPassthroughApiNodes(doc, (node, refKey, path) => {
    const nodeId = typeof node.id === "string" && node.id.length > 0 ? node.id : refKey;
    let data: unknown = node.data;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch {
        return;
      }
    }
    if (!isPlainObject(data) || data.tool !== tool) return;
    const reading = read(data.input);
    if (reading.ok) return;
    for (const e of reading.errors) {
      errors.push(`${path} (ApiNode "${nodeId}").data.input.${e.field}: ${e.message}`);
    }
  });
  return { errors };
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

/**
 * cinatra#3035: the flow's control topology as the OAS compiler reads it — the
 * `control_flow_connections` adjacency (a repeated edge listed once) and the ids
 * reachable from `start_node`, in breadth-first order. `compileOasAgentJson`
 * numbers its approval steps from this order, so a reader that asks which nodes
 * execute, and in what order, reads the same one.
 */
export function readFlowControlTopology(doc: Record<string, unknown>): {
  adjacency: Map<string, string[]>;
  reachable: string[];
} {
  const adjacency = new Map<string, string[]>();
  const edges = Array.isArray(doc.control_flow_connections) ? doc.control_flow_connections : [];
  for (const edge of edges) {
    const e = edge as { from_node?: { $component_ref?: string }; to_node?: { $component_ref?: string } } | null;
    const fromId = e?.from_node?.$component_ref;
    const toId = e?.to_node?.$component_ref;
    if (!fromId || !toId) continue;
    if (!adjacency.has(fromId)) adjacency.set(fromId, []);
    const neighbors = adjacency.get(fromId)!;
    if (!neighbors.includes(toId)) neighbors.push(toId);
  }
  const startId = (doc.start_node as { $component_ref?: unknown } | null | undefined)?.$component_ref;
  const reachable: string[] = [];
  if (typeof startId !== "string") return { adjacency, reachable };
  const visited = new Set<string>();
  const queue: string[] = [startId];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    reachable.push(id);
    for (const n of adjacency.get(id) ?? []) if (!visited.has(n)) queue.push(n);
  }
  return { adjacency, reachable };
}

/**
 * The artifact-review marker exactly as the compiler puts it on an
 * InputMessageNode step (cinatra#1796): `metadata.cinatra.artifactReview.targetsInput`
 * when it is a non-empty string, otherwise undefined.
 */
export function readArtifactReviewTargetsInput(component: unknown): string | undefined {
  const raw = (component as
    | { metadata?: { cinatra?: { artifactReview?: { targetsInput?: unknown } } } }
    | null
    | undefined)?.metadata?.cinatra?.artifactReview?.targetsInput;
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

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

// ---------------------------------------------------------------------------
// cinatra#5062: the one environment placeholder a flow may carry.
//
// The flow service (docker/wayflow/agent_loader.py, `_substitute_placeholders`)
// fills `{{CINATRA_BASE_URL}}` from its environment and refuses a flow that
// carries any other `{{UPPER_CASE}}` placeholder: a flow is data that comes
// with an extension and must not read that service's environment. The host
// refuses the same flows first (this compile and OAS-RUNTIME-017 in
// validate-oas-runtime-invariants.ts), so a refused flow is never imported,
// installed or published. The form below is the loader's form, character for
// character. Lower-case and spaced `{{ name }}` forms are template inputs the
// flow engine renders itself; they never match. These live here, beside this
// module's other flow-document readers, not in a module of their own: both
// users (oas-compiler.ts and validate-oas-runtime-invariants.ts) already
// import this module, so the locked routes' module graphs do not grow
// (scripts/audit/route-graph-ratchet.mjs), and no test mocks it wholesale.
// ---------------------------------------------------------------------------

export const ALLOWED_FLOW_ENVIRONMENT_PLACEHOLDER = "CINATRA_BASE_URL";

const ENVIRONMENT_PLACEHOLDER_FORM = /\{\{([A-Z_][A-Z0-9_]*)\}\}/g;

/**
 * The environment placeholder names other than the base URL that `text`
 * carries, each once, in order of first appearance.
 */
export function findRefusedEnvironmentPlaceholders(text: string): string[] {
  const refused = new Set<string>();
  for (const match of text.matchAll(ENVIRONMENT_PLACEHOLDER_FORM)) {
    const name = match[1];
    if (name && name !== ALLOWED_FLOW_ENVIRONMENT_PLACEHOLDER) refused.add(name);
  }
  return [...refused];
}

/**
 * The refused names in a parsed flow document, its keys included. The
 * document is read as JSON text, so a name written with a JSON escape in the
 * file is read in its decoded form (stricter than the loader, which reads the
 * raw text).
 */
export function findRefusedEnvironmentPlaceholdersInDocument(document: unknown): string[] {
  const text: string | undefined = JSON.stringify(document);
  return typeof text === "string" ? findRefusedEnvironmentPlaceholders(text) : [];
}

/** A refusal names at most this many placeholders, then the count of the rest (as the loader does). */
const MAX_LISTED_NAMES = 10;

/** The refusal sentence; it names the flow and the placeholders, never a value. */
export function describeRefusedEnvironmentPlaceholders(flowLabel: string, names: string[]): string {
  let listed = names.slice(0, MAX_LISTED_NAMES).map((name) => `{{${name}}}`).join(", ");
  if (names.length > MAX_LISTED_NAMES) listed += ` and ${names.length - MAX_LISTED_NAMES} more`;
  return (
    `${flowLabel}: the flow carries ${listed}; the only environment placeholder a flow may ` +
    `carry is {{${ALLOWED_FLOW_ENVIRONMENT_PLACEHOLDER}}} (cinatra#5062). The flow service ` +
    `refuses to load it. Remove the placeholder, or pass the value as a flow input.`
  );
}
