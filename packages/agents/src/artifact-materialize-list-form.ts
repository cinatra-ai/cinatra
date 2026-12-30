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
export const MATERIALIZE_LIST_OUTPUT_KEYS = ["artifactId", "representationRevisionId", "deduped"] as const;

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
] as const;

export type ArtifactMaterializeForm =
  | {
      form: "single";
      /** Only the list-form fields a single-form call may not carry; the
       *  single form's own fields are checked by the single-form code. */
      errors: Array<{ field: string; message: string }>;
    }
  | {
      form: "list";
      memberContentField: string;
      memberTitleField: string;
      memberKeyField?: string;
      /** The member fields echoed into each `artifacts` entry, in order. */
      memberEchoFields: string[];
      /** Empty when the list-form call is well formed. */
      errors: Array<{ field: string; message: string }>;
    };

function isPlainFieldName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    !value.includes("{{")
  );
}

/** A literal name of one own field. */
function isOwnFieldName(value: unknown): value is string {
  return isPlainFieldName(value) && !value.includes(".") && !PROTOTYPE_KEYS.has(value);
}

function readEchoFields(
  raw: unknown,
  errors: Array<{ field: string; message: string }>,
): string[] {
  if (raw === undefined) return [];
  const refuse = (message: string) => {
    errors.push({ field: "memberEchoFields", message });
    return [];
  };
  if (!Array.isArray(raw) || raw.length === 0) {
    return refuse(`must be a non-empty list of literal field names (got ${JSON.stringify(raw)})`);
  }
  if (raw.length > MAX_MATERIALIZE_ECHO_FIELDS) {
    return refuse(`names ${raw.length} fields, over the ${MAX_MATERIALIZE_ECHO_FIELDS}-field cap`);
  }
  const seen = new Set<string>();
  for (const name of raw) {
    if (!isOwnFieldName(name)) {
      return refuse(
        "names literal own field names only: no placeholder, no dot, no surrounding " +
          `whitespace, not __proto__, constructor or prototype (got ${JSON.stringify(name)})`,
      );
    }
    if ((MATERIALIZE_LIST_OUTPUT_KEYS as readonly string[]).includes(name)) {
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
 */
export function readArtifactMaterializeForm(
  input: Record<string, unknown>,
): ArtifactMaterializeForm {
  const errors: Array<{ field: string; message: string }> = [];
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
  for (const field of ["memberContentField", "memberTitleField"] as const) {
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
export function materializeListMemberOutputId(nodeId: string, index: number): string {
  return `${nodeId}[${index}]`;
}
