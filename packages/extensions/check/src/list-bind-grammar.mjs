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
// that reads the flow through ./agent-flow.mjs only. The grammar of the many-save's
// list form (the third list step of the same issue) follows below and reuses
// these readers; the collectors of both steps stand at the end.

import { walkPassthroughApiNodes } from "./agent-flow.mjs";

/** @typedef {{ objectId: string, path: readonly string[] }} ListBindReference */
/**
 * @typedef {object} ListBindSpec
 * @property {ListBindReference} member
 * @property {ListBindReference} authority
 * @property {string} memberKey
 * @property {string} authorityKey
 * @property {ReadonlyArray<readonly [string, string]>} fields Member field, authority field.
 * @property {readonly string[]} requireNonBlank
 * @property {{ field: string, text: string } | null} mustContain Null when the step declares no text check.
 */
/** @typedef {{ ok: true, spec: ListBindSpec } | { ok: false, errors: Array<{ field: string, message: string }> }} ListBindInputReading */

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
]);
const REFERENCE_KEYS = new Set(["objectId", "path"]);
const MUST_CONTAIN_KEYS = new Set(["field", "text"]);

/** Names that would reach an object's prototype when written as a property. */
const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"]);




function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * A literal field name: no placeholder, no dot, no surrounding space, no prototype name.
 * @param {unknown} value
 * @returns {value is string}
 */
export function isListBindFieldName(value) {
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
  value,
  field,
  errors,
) {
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

/**
 * @returns {ListBindReference | null}
 */
function readReference(
  value,
  field,
  errors,
) {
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
  return ok ? { objectId: (objectId).trim(), path: segments } : null;
}

/**
 * Read the input of a `list_bind` step: the declared step at compile time, the
 * rendered call at run time. Unknown option names are refused, so a step the
 * compiler accepts is one the host reads in full.
 * @param {unknown} input
 * @returns {ListBindInputReading}
 */
export function readListBindInput(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: [{ field: "input", message: "must be an object" }] };
  }
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.has(key)) errors.push({ field: key, message: "is not an option of this step" });
  }
  const member = readReference(input.member, "member", errors);
  const authority = readReference(input.authority, "authority", errors);
  for (const field of ["memberKey", "authorityKey"]) {
    if (!isListBindFieldName(input[field])) {
      errors.push({ field, message: `must be a literal field name (got ${JSON.stringify(input[field])})` });
    }
  }
  const fields = [];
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
  let mustContain = null;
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
      memberKey: input.memberKey,
      authorityKey: input.authorityKey,
      fields,
      requireNonBlank,
      mustContain,
    },
  };
}

// ---------------------------------------------------------------------------
// THE LIST FORM OF THE MANY-SAVE STEP (cinatra#5278, step three): its one
// grammar.
//
// A passthrough step with `tool: "objects_save_many"` takes EITHER its
// ready-made records (`type`, `items`), read as before, OR this list form: one
// object of its run and the path of a list in it (`listFrom`), one object type
// (`type`), a field map from entry field to object field (`listFields`),
// constants by object field (`listConstants`) and, optionally, the object field
// that receives the run the host bound (`listRunField`). The host maps each
// entry to one record and saves the records exactly as ready-made ones. No other
// entry field reaches a saved object, and no run id is taken from the input. An
// input with `items` and any list option is refused.
//
// No object field may be written twice: a field map target, a constant and the
// run field are all distinct. `listRequireNonBlank` names object fields among them.
// ---------------------------------------------------------------------------

/** @typedef {string | number | boolean | null} ListSaveConstant */
/**
 * @typedef {object} ListSaveSpec
 * @property {ListBindReference} list
 * @property {string} type
 * @property {ReadonlyArray<readonly [string, string]>} fields Entry field, object field.
 * @property {ReadonlyArray<readonly [string, ListSaveConstant]>} constants
 * @property {string | null} runField
 * @property {readonly string[]} requireNonBlank
 */
/** @typedef {{ ok: true, spec: ListSaveSpec } | { ok: false, errors: Array<{ field: string, message: string }> }} ListSaveInputReading */

/** The passthrough tool whose input this list form is. */
export const OBJECTS_SAVE_MANY_TOOL = "objects_save_many";

/** The longest declared type id this grammar reads. */
const MAX_TYPE_LENGTH = 256;

/** The options only the list form has; any of them makes an input the list form. */
export const SAVE_MANY_LIST_OPTIONS = [
  "listFrom",
  "listFields",
  "listConstants",
  "listRunField",
  "listRequireNonBlank",
];

const SAVE_INPUT_KEYS = new Set(["type", ...SAVE_MANY_LIST_OPTIONS]);

/** Does the many-save input use the list form (any list option present)? */
export function isSaveManyListForm(input) {
  return isPlainObject(input) && SAVE_MANY_LIST_OPTIONS.some((key) => Object.prototype.hasOwnProperty.call(input, key));
}

/**
 * A constant's value: a flow value (text) or a literal scalar.
 * @param {unknown} value
 * @returns {value is ListSaveConstant}
 */
function isConstant(value) {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/**
 * Read the list form of a many-save input: the declared step at compile time,
 * the rendered call at run time. Unknown option names are refused, and so is
 * `items` beside a list option, so a step the compiler accepts is one the host
 * reads in full.
 * @param {unknown} input
 * @returns {ListSaveInputReading}
 */
export function readSaveManyListInput(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: [{ field: "input", message: "must be an object" }] };
  }
  for (const key of Object.keys(input)) {
    if (key === "items") {
      errors.push({
        field: "items",
        message: "may not stand beside the list form; an input gives either ready-made records or the list form",
      });
    } else if (!SAVE_INPUT_KEYS.has(key)) {
      errors.push({ field: key, message: "is not an option of this step" });
    }
  }
  const list = readReference(input.listFrom, "listFrom", errors);

  const type = input.type;
  if (
    typeof type !== "string" ||
    type.trim() === "" ||
    type !== type.trim() ||
    type.length > MAX_TYPE_LENGTH ||
    type.includes("{{") ||
    type.includes("}}")
  ) {
    errors.push({ field: "type", message: `must be a literal object type id (got ${JSON.stringify(type)})` });
  }

  // Every object field the step writes, and the option that writes it.
  const written = new Map();
  const claim = (objectField, where) => {
    const earlier = written.get(objectField);
    if (earlier !== undefined) {
      errors.push({ field: where, message: `writes the object field "${objectField}", which ${earlier} writes already` });
    } else {
      written.set(objectField, where);
    }
  };

  const fields = [];
  if (!isPlainObject(input.listFields) || Object.keys(input.listFields).length === 0) {
    errors.push({ field: "listFields", message: "must map at least one entry field to an object field" });
  } else {
    for (const [entryField, objectField] of Object.entries(input.listFields)) {
      if (!isListBindFieldName(entryField) || !isListBindFieldName(objectField)) {
        errors.push({
          field: `listFields.${entryField}`,
          message: `must map a literal field name to a literal field name (got ${JSON.stringify(objectField)})`,
        });
      } else {
        claim(objectField, `listFields.${entryField}`);
        fields.push([entryField, objectField]);
      }
    }
  }

  const constants = [];
  if (input.listConstants !== undefined) {
    if (!isPlainObject(input.listConstants)) {
      errors.push({ field: "listConstants", message: "when present, must be an object of object fields to values" });
    } else {
      for (const [objectField, value] of Object.entries(input.listConstants)) {
        if (!isListBindFieldName(objectField)) {
          errors.push({ field: `listConstants.${objectField}`, message: "must be a literal field name" });
        } else if (!isConstant(value)) {
          errors.push({
            field: `listConstants.${objectField}`,
            message: `must be a string, a finite number, a boolean or null (got ${JSON.stringify(value)})`,
          });
        } else {
          claim(objectField, `listConstants.${objectField}`);
          constants.push([objectField, value]);
        }
      }
    }
  }

  let runField = null;
  if (input.listRunField !== undefined) {
    if (!isListBindFieldName(input.listRunField)) {
      errors.push({
        field: "listRunField",
        message: `when present, must be a literal field name (got ${JSON.stringify(input.listRunField)})`,
      });
    } else {
      claim(input.listRunField, "listRunField");
      runField = input.listRunField;
    }
  }

  const requireNonBlank = readFieldNameList(input.listRequireNonBlank, "listRequireNonBlank", errors);
  for (const objectField of requireNonBlank) {
    if (!written.has(objectField) || objectField === runField) {
      errors.push({
        field: "listRequireNonBlank",
        message: `names "${objectField}", which neither the field map nor a constant writes`,
      });
    }
  }

  if (errors.length > 0 || list === null) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    spec: { list, type: type, fields, constants, runField, requireNonBlank },
  };
}

// The collectors of the two list steps, which the compiler of a flow calls.

/**
 * Validate every `list_bind` passthrough ApiNode of an OAS document
 * (cinatra#5278), top-level components and FlowNode subflows alike. The step's
 * input is read by `readListBindInput`, the same grammar the host's dispatch
 * reads, so an unknown option or a templated field name is refused here, at
 * compile time. A data block that is a non-JSON string is refused by the
 * materialize collector, which reads every passthrough node.
 */
export function collectListBindNodesFromOasDocument(doc) {
  return collectListStepErrors(doc, LIST_BIND_TOOL, readListBindInput);
}

/**
 * Validate every `objects_save_many` passthrough ApiNode of an OAS document
 * whose input uses the list form (cinatra#5278, step three), exactly as
 * `collectListBindNodesFromOasDocument` validates the binding step: by
 * `readSaveManyListInput`, the grammar the host's dispatch reads. An input of
 * ready-made records is not read here, as before.
 */
export function collectSaveManyListNodesFromOasDocument(doc) {
  return collectListStepErrors(doc, OBJECTS_SAVE_MANY_TOOL, (input) =>
    isSaveManyListForm(input) ? readSaveManyListInput(input) : { ok: true },
  );
}

function collectListStepErrors(
  doc,
  tool,
  read,
) {
  const errors = [];
  walkPassthroughApiNodes(doc, (node, refKey, path) => {
    const nodeId = typeof node.id === "string" && node.id.length > 0 ? node.id : refKey;
    let data = node.data;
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
