// The statics of the passthrough steps that file an artifact or save a list
// (cinatra#923, cinatra#5276, cinatra#5278): the compiler of a flow and the check
// of a package call these functions, so that both accept and refuse the same
// shapes. The grammars of the two list steps stand in ./list-bind-grammar.mjs.

import { walkPassthroughApiNodes } from "./agent-flow.mjs";
import { collectListBindNodesFromOasDocument, collectSaveManyListNodesFromOasDocument } from "./list-bind-grammar.mjs";

/**
 * @typedef {object} CollectedArtifactMaterializeNode
 * @property {string} nodeId The calling ApiNode's component id: the ledger `output_id` identity.
 * @property {string} extension
 * @property {string} declaredMime
 * @property {string} [objectTypeId] The exact `@scope/pkg:local-id` the tool materializes into (cinatra#1454).
 */
/** @typedef {{ nodes: CollectedArtifactMaterializeNode[], errors: string[] }} CollectArtifactMaterializeNodesResult */

/**
 * Byte-mirror of `TEXT_AUTHORING_COMPATIBLE_MIMES` in
 * `src/lib/artifacts/artifact-authoring.ts` (which cannot be imported from
 * this package without inverting the packages→app dependency direction).
 * Set equality is pinned by
 * `src/lib/artifacts/__tests__/run-artifact-materializer.test.ts`.
 * Declarative bindings are v1-scoped to text-authorable MIMEs — binary
 * artifacts stay on the upload/template paths.
 */
export const ARTIFACT_BINDING_AUTHORABLE_MIMES = new Set([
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
export function isArtifactMaterializeAuthorableMime(mime) {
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
 * The `objectTypeId` a TYPED `produces` entry pins for `extension`, or null when
 * the produces set is unknown/absent OR every entry for that extension is coarse
 * (`{extension}` only). Returns the FIRST typed entry's objectTypeId — the
 * publish/install typed-production contract already rejects a manifest that
 * declares two conflicting typed entries for one extension, so first-typed is
 * deterministic here. A pure helper shared by both collectors + the resolver.
 * @param {ReadonlyArray<{ extension: string, objectTypeId?: string }> | null | undefined} producesRefs
 * @param {string} extension
 * @returns {string | null}
 */
export function producesObjectTypeIdForExtension(producesRefs, extension) {
  if (producesRefs == null) return null;
  for (const ref of producesRefs) {
    if (ref.extension === extension && ref.objectTypeId !== undefined) return ref.objectTypeId;
  }
  return null;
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

/** The passthrough tool that files an artifact in a step of a flow. */
export const ARTIFACT_MATERIALIZE_TOOL = "artifact_materialize";

/** A `{{ ... }}` placeholder makes a value runtime-templated — not a literal. */
export function isTemplated(value) {
  return value.includes("{{");
}

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * @typedef {{ form: "single", errors: Array<{ field: string, message: string }> }
 *   | { form: "list", memberContentField: string, memberTitleField: string, memberKeyField?: string,
 *       memberEchoFields: string[], errors: Array<{ field: string, message: string }> }} ArtifactMaterializeForm
 * The member fields of the list form; `memberEchoFields` are echoed into each `artifacts` entry, in order.
 * `errors` is empty when the call is well formed.
 */

// THE LIST FORM OF `artifact_materialize` (cinatra#5276): its one grammar.
//
// A step is in the list form when it declares `memberContentField` or
// `memberTitleField`: its `content` then carries a list (a JSON array of
// objects), and the host files one artifact per member through the existing
// single filing, in member order, each member under its own ledger output id.
// Otherwise the step is in the single form, which this module leaves alone.
//
// The compiler's collector (`collectArtifactMaterializeNodesFromOasDocument`)
// and the runtime shaper (`shapeArtifactMaterializeInput`) both call
// `readArtifactMaterializeForm`, so they accept and refuse the same shapes.
// Pure module with no dependencies: the shaper stays import-light.
//
// MEMBER ECHO (cinatra#5278): a list-form call may name `memberEchoFields`,
// literal field names of each member. Each entry of the step's `artifacts`
// output then carries, next to the artifact id, the values of those fields of
// the SAME member it filed. Output only: nothing is stored on the artifact.

/** The most members one list-form call files: the review's own target cap. */
export const MAX_MATERIALIZE_LIST_MEMBERS = 50;

/** The most fields one list-form call echoes per member. */
export const MAX_MATERIALIZE_ECHO_FIELDS = 12;

/** The longest string value echoed from a member (in UTF-16 code units). */
export const MAX_MATERIALIZE_ECHO_STRING_LENGTH = 2000;

/** Keys every `artifacts` entry already carries; an echoed field may not take one. */
export const MATERIALIZE_LIST_OUTPUT_KEYS = ["artifactId", "representationRevisionId", "deduped"];

/** Names that would reach an object's prototype rather than an own field. */
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Fields a list-form call may not carry: every member is a new artifact with
 *  its own title, and the list form files no typed data of its own. */
const NOT_IN_LIST_FORM = [
  "title",
  "artifactId",
  "baseRepresentationRevisionId",
  "contentJsonField",
  "memberDataFields",
  "memberData",
  "memberRunIdField",
];


function isPlainFieldName(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    !value.includes("{{")
  );
}

/** A literal name of one own field. */
function isOwnFieldName(value) {
  return isPlainFieldName(value) && !value.includes(".") && !PROTOTYPE_KEYS.has(value);
}

/**
 * @returns {string[]}
 */
function readEchoFields(
  raw,
  errors,
) {
  if (raw === undefined) return [];
  const refuse = (message) => {
    errors.push({ field: "memberEchoFields", message });
    return [];
  };
  if (!Array.isArray(raw) || raw.length === 0) {
    return refuse(`must be a non-empty list of literal field names (got ${JSON.stringify(raw)})`);
  }
  if (raw.length > MAX_MATERIALIZE_ECHO_FIELDS) {
    return refuse(`names ${raw.length} fields, over the ${MAX_MATERIALIZE_ECHO_FIELDS}-field cap`);
  }
  const seen = new Set();
  for (const name of raw) {
    if (!isOwnFieldName(name)) {
      return refuse(
        "names literal own field names only: no placeholder, no dot, no surrounding " +
          `whitespace, not __proto__, constructor or prototype (got ${JSON.stringify(name)})`,
      );
    }
    if ((MATERIALIZE_LIST_OUTPUT_KEYS).includes(name)) {
      return refuse(`may not name "${name}": every artifacts entry already carries that key`);
    }
    if (seen.has(name)) return refuse(`names "${name}" twice`);
    seen.add(name);
  }
  return [...seen];
}

/**
 * Decide the form of an `artifact_materialize` call input and, for the list
 * form, check its own fields. Single calls reject list-only declarations.
 * @param {Record<string, unknown>} input
 * @returns {ArtifactMaterializeForm}
 */
export function readArtifactMaterializeForm(
  input,
) {
  const errors = [];
  if (input.memberContentField === undefined && input.memberTitleField === undefined) {
    if (input.memberEchoFields !== undefined) {
      errors.push({
        field: "memberEchoFields",
        message: "is part of the list form only: a single-form call files one artifact and echoes no member",
      });
    }
    if (input.memberKeyField !== undefined) {
      errors.push({ field: "memberKeyField", message: "is part of the list form only" });
    }
    return { form: "single", errors };
  }
  const keyField = input.memberKeyField;
  if (keyField !== undefined && !isOwnFieldName(keyField)) {
    errors.push({ field: "memberKeyField", message: "must be a literal field name" });
  }
  for (const field of ["memberContentField", "memberTitleField"]) {
    if (!isPlainFieldName(input[field])) {
      errors.push({
        field,
        message:
          "a list-form call names both memberContentField and memberTitleField as literal " +
          `field names with no surrounding whitespace (got ${JSON.stringify(input[field])})`,
      });
    }
  }
  for (const field of NOT_IN_LIST_FORM) {
    if (input[field] !== undefined) {
      errors.push({
        field,
        message:
          "is not part of the list form: every member is filed as a new artifact titled by " +
          "its own memberTitleField, with no typed data",
      });
    }
  }
  return {
    form: "list",
    memberContentField: typeof input.memberContentField === "string" ? input.memberContentField : "",
    memberTitleField: typeof input.memberTitleField === "string" ? input.memberTitleField : "",
    ...(typeof keyField === "string" ? { memberKeyField: keyField } : {}),
    memberEchoFields: readEchoFields(input.memberEchoFields, errors),
    errors,
  };
}

/** The ledger output id of member `index` of a list-form call: the pattern a
 *  fanned-out binding member takes (`${output}[${index}]`). */
export function materializeListMemberOutputId(nodeId, index) {
  return `${nodeId}[${index}]`;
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
 * @param {Record<string, unknown>} doc
 * @param {{ produces?: readonly string[] | null, producesRefs?: ReadonlyArray<{ extension: string, objectTypeId?: string }> | null }} [opts]
 * @returns {CollectArtifactMaterializeNodesResult}
 */
export function collectArtifactMaterializeNodesFromOasDocument(
  doc,
  opts,
) {
  const nodes = [];
  const errors = [];
  const producesNames =
    opts?.produces ??
    (opts?.producesRefs != null ? opts.producesRefs.map((r) => r.extension) : null);

  walkPassthroughApiNodes(doc, (node, refKey, path) => {
    const nodeId =
      typeof node.id === "string" && node.id.length > 0 ? node.id : refKey;
    const where = `${path} (ApiNode "${nodeId}")`;

    let data = node.data;
    if (typeof data === "string") {
      // The fleet authors object-shaped data blocks; a JSON string is
      // statically equivalent when it parses.
      try {
        const parsed = JSON.parse(data);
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
    const fieldError = (field, message) => {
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
        ? (["content"])
        : isAppend
          ? (["content", "artifactId", "baseRepresentationRevisionId"])
          : (["content", "title"]);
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
        extension: extension,
        declaredMime: declaredMime,
        ...(typeof objectTypeId === "string" ? { objectTypeId } : {}),
      });
    }
  });

  return { nodes, errors };
}

/**
 * The `cinatra.produces` block of a manifest, read tolerantly and fail-closed: a block that is
 * absent, or that holds one entry it cannot read, gives no entry at all.
 * @param {unknown} producesRaw
 * @returns {{ produces: string[], producesRefs: Array<{ extension: string, objectTypeId?: string }>, producesReadable: boolean }}
 */
export function readProducesRefs(producesRaw) {
  /** @type {string[]} */
  let produces = [];
  /** @type {Array<{ extension: string, objectTypeId?: string }>} */
  let producesRefs = [];
  // An ABSENT block is readable (it says "nothing"); a present block is
  // readable only when the tolerant parse below keeps every entry.
  let producesReadable = true;
  if (producesRaw !== undefined && producesRaw !== null && !Array.isArray(producesRaw)) {
    producesReadable = false;
  }
  if (Array.isArray(producesRaw)) {
    const collectedRefs = producesRaw
      .map((r) => {
        if (!r || typeof r !== "object") return null;
        const ext = r.extension;
        if (typeof ext !== "string" || ext.length === 0) return null;
        const otid = r.objectTypeId;
        return typeof otid === "string" && otid.length > 0 ? { extension: ext, objectTypeId: otid } : { extension: ext };
      })
      .filter((e) => e !== null);
    // All-or-nothing (fail-closed): a malformed entry drops the whole set so
    // a declared binding then errors rather than passing an unvalidated set.
    if (collectedRefs.length === producesRaw.length) {
      producesRefs = collectedRefs;
      produces = collectedRefs.map((r) => r.extension);
    } else {
      producesReadable = false;
    }
  }
  return { produces, producesRefs, producesReadable };
}

/**
 * Every message of the compile about the steps of a flow that file an artifact or save a list,
 * for a flow whose shape the compiler takes.
 * @param {Record<string, unknown>} document
 * @param {unknown} producesRaw The `cinatra.produces` of the package manifest.
 * @returns {string[]}
 */
export function artifactStepRefusals(document, producesRaw) {
  const { produces, producesRefs } = readProducesRefs(producesRaw);
  return [
    ...collectArtifactMaterializeNodesFromOasDocument(document, { produces, producesRefs }).errors,
    ...collectListBindNodesFromOasDocument(document).errors,
    ...collectSaveManyListNodesFromOasDocument(document).errors,
  ];
}
