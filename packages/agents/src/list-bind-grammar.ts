// THE FLOW STEP THAT BINDS ONE LIST TO ANOTHER BY A KEY (cinatra#5278): its one
// grammar.
//
// A passthrough step with `tool: "list_bind"` names two objects of its run, the
// path of a list in each, the key field of each list and a field map. The host
// pairs every entry of the MEMBER list (a list a model wrote) with exactly one
// entry of the AUTHORITY list (a reviewed list) by key, and the authority's
// mapped values overwrite the member's.
//
// Two rules a flow author must know. The member's key field keeps the member's
// own value unless the flow maps it to the authority's key field in `fields`.
// `mustContain` with a blank text (empty or only white space, after the flow
// value is rendered) is refused, never read as "no check": a flow that wants no
// text check leaves `mustContain` out.
//
// Every name comes from the step's declared input; this module knows no field
// of any package. The compiler's collector (`collectListBindNodesFromOasDocument`)
// and the host's dispatch (`src/lib/extension-scoped-tools.ts`) both call
// `readListBindInput`, so they accept and refuse the same shapes. Pure module
// with no dependencies.

/** The passthrough tool name of the step. */
export const LIST_BIND_TOOL = "list_bind";

/**
 * The most entries either list may hold. It is the host's list cap for one
 * fanned-out filing (`MAX_FAN_OUT_MEMBERS` in the run artifact materializer,
 * 50), so a bound list always fits one list filing. That constant lives in a
 * host module with database imports, which this pure module cannot import.
 */
export const LIST_BIND_MAX_ENTRIES = 50;

/** The longest declared field name or path this grammar reads. */
const MAX_NAME_LENGTH = 128;

/** The input keys of the step, and of its two object references. */
const INPUT_KEYS = new Set([
  "member",
  "authority",
  "memberKey",
  "authorityKey",
  "fields",
  "requireNonBlank",
  "mustContain",
  "dropWhenBlank",
]);
const REFERENCE_KEYS = new Set(["objectId", "path"]);
const MUST_CONTAIN_KEYS = new Set(["field", "text"]);

/** Names that would reach an object's prototype when written as a property. */
const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export type ListBindReference = {
  /** The object's id; a flow value (a placeholder) in the declared step. */
  objectId: string;
  /** The field names leading from the object's data to the list. */
  path: readonly string[];
};

export type ListBindSpec = {
  member: ListBindReference;
  authority: ListBindReference;
  memberKey: string;
  authorityKey: string;
  /** `[memberField, authorityField]` pairs, in declared order. */
  fields: ReadonlyArray<readonly [string, string]>;
  requireNonBlank: readonly string[];
  /** Null when the step declares no text check. */
  mustContain: { field: string; text: string } | null;
  dropWhenBlank: readonly string[];
};

export type ListBindInputReading =
  | { ok: true; spec: ListBindSpec }
  | { ok: false; errors: Array<{ field: string; message: string }> };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A literal field name: no placeholder, no dot, no surrounding space, no prototype name. */
export function isListBindFieldName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_NAME_LENGTH &&
    value === value.trim() &&
    !value.includes("{{") &&
    !value.includes("}}") &&
    !value.includes(".") &&
    !RESERVED_NAMES.has(value)
  );
}

function readFieldNameList(
  value: unknown,
  field: string,
  errors: Array<{ field: string; message: string }>,
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isListBindFieldName)) {
    errors.push({ field, message: `when present, must be a list of literal field names (got ${JSON.stringify(value)})` });
    return [];
  }
  if (new Set(value).size !== value.length) {
    errors.push({ field, message: "names one field twice" });
    return [];
  }
  return [...value];
}

function readReference(
  value: unknown,
  field: string,
  errors: Array<{ field: string; message: string }>,
): ListBindReference | null {
  if (!isPlainObject(value)) {
    errors.push({ field, message: "must be an object {objectId, path}" });
    return null;
  }
  let ok = true;
  for (const key of Object.keys(value)) {
    if (!REFERENCE_KEYS.has(key)) {
      errors.push({ field: `${field}.${key}`, message: "is not an option of this step" });
      ok = false;
    }
  }
  const objectId = value.objectId;
  if (typeof objectId !== "string" || objectId.trim() === "") {
    errors.push({
      field: `${field}.objectId`,
      message: `must be a non-empty string, such as a flow value "{{ name }}" (got ${JSON.stringify(objectId)})`,
    });
    ok = false;
  }
  const path = value.path;
  const segments = typeof path === "string" ? path.split(".") : [];
  if (segments.length === 0 || !segments.every(isListBindFieldName)) {
    errors.push({
      field: `${field}.path`,
      message: `must be a literal path of field names joined by dots (got ${JSON.stringify(path)})`,
    });
    ok = false;
  }
  return ok ? { objectId: (objectId as string).trim(), path: segments } : null;
}

/**
 * Read the input of a `list_bind` step: the declared step at compile time, the
 * rendered call at run time. Unknown option names are refused, so a step the
 * compiler accepts is one the host reads in full.
 */
export function readListBindInput(input: unknown): ListBindInputReading {
  const errors: Array<{ field: string; message: string }> = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: [{ field: "input", message: "must be an object" }] };
  }
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.has(key)) errors.push({ field: key, message: "is not an option of this step" });
  }
  const member = readReference(input.member, "member", errors);
  const authority = readReference(input.authority, "authority", errors);
  for (const field of ["memberKey", "authorityKey"] as const) {
    if (!isListBindFieldName(input[field])) {
      errors.push({ field, message: `must be a literal field name (got ${JSON.stringify(input[field])})` });
    }
  }
  const fields: Array<readonly [string, string]> = [];
  if (!isPlainObject(input.fields) || Object.keys(input.fields).length === 0) {
    errors.push({ field: "fields", message: "must map at least one member field to an authority field" });
  } else {
    for (const [memberField, authorityField] of Object.entries(input.fields)) {
      if (!isListBindFieldName(memberField) || !isListBindFieldName(authorityField)) {
        errors.push({
          field: `fields.${memberField}`,
          message: `must map a literal field name to a literal field name (got ${JSON.stringify(authorityField)})`,
        });
      } else {
        fields.push([memberField, authorityField]);
      }
    }
  }
  const requireNonBlank = readFieldNameList(input.requireNonBlank, "requireNonBlank", errors);
  const dropWhenBlank = readFieldNameList(input.dropWhenBlank, "dropWhenBlank", errors);
  let mustContain: ListBindSpec["mustContain"] = null;
  if (input.mustContain !== undefined) {
    const value = input.mustContain;
    if (!isPlainObject(value)) {
      errors.push({ field: "mustContain", message: "when present, must be an object {field, text}" });
    } else {
      for (const key of Object.keys(value)) {
        if (!MUST_CONTAIN_KEYS.has(key)) {
          errors.push({ field: `mustContain.${key}`, message: "is not an option of this step" });
        }
      }
      if (!isListBindFieldName(value.field)) {
        errors.push({ field: "mustContain.field", message: `must be a literal field name (got ${JSON.stringify(value.field)})` });
      }
      if (typeof value.text !== "string") {
        errors.push({
          field: "mustContain.text",
          message: `must be a string, such as a flow value "{{ name }}" (got ${JSON.stringify(value.text)})`,
        });
      } else if (value.text.trim() === "") {
        // A literal blank in the flow file (compile time) or a flow value that
        // rendered blank (run time): refused, never read as "no check".
        errors.push({
          field: "mustContain.text",
          message: "is blank; a step that wants no text check leaves mustContain out",
        });
      }
      if (isListBindFieldName(value.field) && typeof value.text === "string" && value.text.trim() !== "") {
        mustContain = { field: value.field, text: value.text };
      }
    }
  }
  if (errors.length > 0 || member === null || authority === null) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    spec: {
      member,
      authority,
      memberKey: input.memberKey as string,
      authorityKey: input.authorityKey as string,
      fields,
      requireNonBlank,
      mustContain,
      dropWhenBlank,
    },
  };
}
