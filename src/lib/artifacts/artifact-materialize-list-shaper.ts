// THE LIST FORM OF `artifact_materialize` (cinatra#5276): its runtime shaper.
//
// A call that names `memberContentField` and `memberTitleField` carries a list
// in `content`; it is shaped into `members` (one content and one title per
// member, in order). Which form a call is in, and what the list form may
// carry, is read by `readArtifactMaterializeForm`, the same function the
// compiler calls. A single-form call is left to the single-form shaper
// (`shapeArtifactMaterializeInput`), unchanged: this shaper answers null for
// it. Pure module (its one import is the pure list-form grammar) so it is
// unit-testable in isolation.

import {
  MAX_MATERIALIZE_LIST_MEMBERS,
  readArtifactMaterializeForm,
} from "@cinatra-ai/agents/artifact-binding";

/** The shaped input of a list-form call. It carries an empty top-level
 *  `content` and `title`: each member has its own. */
export type ShapedArtifactMaterializeListInput = {
  /** Artifact-extension package name — runtime-validated ∈ the run's produces. */
  extension: string;
  content: "";
  /** Text-authorable MIME declared by the node. */
  declaredMime: string;
  title: "";
  /** The calling ApiNode's id — each member's ledger output id derives from it. */
  nodeId: string;
  /** OPTIONAL declared-type discriminator (cinatra#1454). */
  objectTypeId?: string;
  members: Array<{ content: string; title: string }>;
};

/** `@scope/package:local-id` — mirrors the binding grammar regex. */
const OBJECT_TYPE_ID_RE = /^@[\w-]+\/[\w-]+:[\w-]+$/;

function requireNonEmptyString(raw: Record<string, unknown>, field: string): string {
  const value = raw[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(
      `artifact_materialize input.${field} must be a non-empty string (got ${JSON.stringify(value)})`,
    );
  }
  return value.trim();
}

function shapeObjectTypeId(raw: Record<string, unknown>): { objectTypeId?: string } {
  const objectTypeIdRaw = raw.objectTypeId;
  if (objectTypeIdRaw === undefined) return {};
  if (typeof objectTypeIdRaw !== "string" || !OBJECT_TYPE_ID_RE.test(objectTypeIdRaw)) {
    throw new Error(
      `artifact_materialize input.objectTypeId, when present, must be a namespaced object type id (@scope/package:local-id) (got ${JSON.stringify(objectTypeIdRaw)})`,
    );
  }
  return { objectTypeId: objectTypeIdRaw };
}

/**
 * The members of a list-form call: `content` is a JSON array (or an array) of
 * objects, 1 to MAX_MATERIALIZE_LIST_MEMBERS long; each member's content field
 * is a string and its title field a non-empty string, as the single form's
 * `content` and `title` are. Every refusal names the member index.
 */
function shapeListMembers(
  contentRaw: unknown,
  contentField: string,
  titleField: string,
): Array<{ content: string; title: string }> {
  let list: unknown = contentRaw;
  if (typeof contentRaw === "string") {
    try {
      list = JSON.parse(contentRaw);
    } catch {
      throw new Error("artifact_materialize input.content of a list-form call is not parseable JSON");
    }
  }
  if (!Array.isArray(list)) {
    throw new Error(
      `artifact_materialize input.content of a list-form call must be a list (got ${list === null ? "null" : typeof list})`,
    );
  }
  if (list.length === 0) {
    throw new Error(
      "artifact_materialize input.content of a list-form call is an empty list; nothing was filed",
    );
  }
  if (list.length > MAX_MATERIALIZE_LIST_MEMBERS) {
    throw new Error(
      `artifact_materialize input.content of a list-form call has ${list.length} members, ` +
        `over the ${MAX_MATERIALIZE_LIST_MEMBERS}-member cap; nothing was filed`,
    );
  }
  return list.map((member, index) => {
    if (typeof member !== "object" || member === null || Array.isArray(member)) {
      throw new Error(`artifact_materialize list member ${index} must be an object`);
    }
    const content = (member as Record<string, unknown>)[contentField];
    const title = (member as Record<string, unknown>)[titleField];
    if (typeof content !== "string") {
      throw new Error(`artifact_materialize list member ${index}: field "${contentField}" must be a string`);
    }
    if (typeof title !== "string" || title.trim().length === 0) {
      throw new Error(`artifact_materialize list member ${index}: field "${titleField}" must be a non-empty string`);
    }
    return { content, title: title.trim() };
  });
}

/**
 * Shape a raw passthrough `input` payload of a list-form call into the list
 * filing, or answer null for a single-form call. Throws `Error` on any
 * missing/invalid field of a list-form call — the route surfaces the message
 * as a 400 (the existing shaper-throw contract). The fields both forms share
 * are checked first, in the single-form shaper's order.
 */
export function shapeArtifactMaterializeListInput(
  raw: Record<string, unknown>,
): ShapedArtifactMaterializeListInput | null {
  const form = readArtifactMaterializeForm(raw);
  if (form.form !== "list") return null;
  const extension = requireNonEmptyString(raw, "extension");
  const declaredMime = requireNonEmptyString(raw, "declaredMime");
  const nodeId = requireNonEmptyString(raw, "node_id");

  if (form.errors.length > 0) {
    throw new Error(
      form.errors.map((e) => `artifact_materialize input.${e.field} ${e.message}`).join("; "),
    );
  }
  return {
    extension,
    content: "",
    declaredMime,
    title: "",
    nodeId,
    ...shapeObjectTypeId(raw),
    members: shapeListMembers(raw.content, form.memberContentField, form.memberTitleField),
  };
}
