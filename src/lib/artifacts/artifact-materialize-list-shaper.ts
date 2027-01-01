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
  MAX_MATERIALIZE_ECHO_STRING_LENGTH,
  MAX_MATERIALIZE_LIST_MEMBERS,
  readArtifactMaterializeForm,
} from "@cinatra-ai/agents/artifact-binding";

/** A value echoed from a member into its `artifacts` entry (cinatra#5278). */
export type MaterializeEchoValue = string | number | boolean | null;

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
  /** `echo` is present only when the call names `memberEchoFields`. */
  members: Array<{ content: string; title: string; memberKey?: string; echo?: Record<string, MaterializeEchoValue> }>;
};

/** `@scope/package:local-id` — mirrors the binding grammar regex. */
const OBJECT_TYPE_ID_RE = /^@[\w-]+\/[\w-]+:[\w-]+$/;

// A member key: 1 to 512 characters (Unicode mode counts scalar values), at least
// one of them a letter or a number. It holds letters, marks, numbers, the plain
// space between them and . _ : / @ + # ' - (contact ids, e-mail addresses, and an
// id joined with a day). Everything else is refused, and so are the letters and
// marks that Unicode calls default-ignorable and the two hieroglyphs named BLANK.
const MEMBER_KEY_RE =
  /^(?! )(?=.*[\p{L}\p{N}])(?:(?![\p{Default_Ignorable_Code_Point}\u{13441}\u{13442}])[\p{L}\p{M}\p{N} ._:/@+#'-]){1,512}(?<! )$/u;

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
 * The echoed fields of one member (cinatra#5278): each named field must be an
 * own field of the member holding a scalar (string, number, boolean or null);
 * a string is at most MAX_MATERIALIZE_ECHO_STRING_LENGTH long. A missing field,
 * an object or a list is refused naming the member index and the field, so a
 * misspelt field name or nested data never reaches the step's output.
 */
function shapeMemberEcho(
  member: Record<string, unknown>,
  index: number,
  echoFields: readonly string[],
): Record<string, MaterializeEchoValue> {
  const echo: Record<string, MaterializeEchoValue> = {};
  for (const field of echoFields) {
    const where = `artifact_materialize list member ${index}: echoed field "${field}"`;
    if (!Object.prototype.hasOwnProperty.call(member, field)) {
      throw new Error(`${where} is missing; nothing was filed`);
    }
    const value = member[field];
    if (typeof value === "string") {
      if (value.length > MAX_MATERIALIZE_ECHO_STRING_LENGTH) {
        throw new Error(
          `${where} is ${value.length} characters long, over the ${MAX_MATERIALIZE_ECHO_STRING_LENGTH}-character cap; nothing was filed`,
        );
      }
    } else if (!(value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)))) {
      throw new Error(
        `${where} must be a string, a finite number, a boolean or null (got ${Array.isArray(value) ? "a list" : typeof value}); nothing was filed`,
      );
    }
    echo[field] = value as MaterializeEchoValue;
  }
  return echo;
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
  echoFields: readonly string[],
  keyField?: string,
): ShapedArtifactMaterializeListInput["members"] {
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
  const keys = new Set<string>();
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
    const shaped: ShapedArtifactMaterializeListInput["members"][number] = { content, title: title.trim() };
    if (keyField !== undefined) {
      const key = Object.hasOwn(member, keyField) ? member[keyField] : undefined;
      if (typeof key !== "string" || !MEMBER_KEY_RE.test(key) || keys.has(key)) {
        throw new Error(`artifact_materialize list member ${index}: invalid memberKeyField; nothing was filed`);
      }
      keys.add(key);
      shaped.memberKey = key;
    }
    if (echoFields.length) shaped.echo = shapeMemberEcho(member, index, echoFields);
    return shaped;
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
  if (form.form !== "list") {
    if (form.errors.length > 0) {
      throw new Error(
        form.errors.map((e) => `artifact_materialize input.${e.field} ${e.message}`).join("; "),
      );
    }
    return null;
  }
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
    members: shapeListMembers(
      raw.content,
      form.memberContentField,
      form.memberTitleField,
      form.memberEchoFields,
      form.memberKeyField,
    ),
  };
}
