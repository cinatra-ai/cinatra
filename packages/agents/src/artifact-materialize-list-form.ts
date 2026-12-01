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

/** The most members one list-form call files: the review's own target cap. */
export const MAX_MATERIALIZE_LIST_MEMBERS = 50;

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
  | { form: "single"; errors: [] }
  | {
      form: "list";
      memberContentField: string;
      memberTitleField: string;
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

/**
 * Decide the form of an `artifact_materialize` call input and, for the list
 * form, check its own fields. The single form is reported with no errors: its
 * fields are checked by the existing single-form code, unchanged.
 */
export function readArtifactMaterializeForm(
  input: Record<string, unknown>,
): ArtifactMaterializeForm {
  if (input.memberContentField === undefined && input.memberTitleField === undefined) {
    return { form: "single", errors: [] };
  }
  const errors: Array<{ field: string; message: string }> = [];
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
    errors,
  };
}

/** The ledger output id of member `index` of a list-form call: the pattern a
 *  fanned-out binding member takes (`${output}[${index}]`). */
export function materializeListMemberOutputId(nodeId: string, index: number): string {
  return `${nodeId}[${index}]`;
}
