import "server-only";
import { dereference, validate, type OutputUnit, type Schema } from "@cfworker/json-schema";
import { parseStructuredJson } from "@cinatra-ai/llm/structured-json";

/**
 * A model step with an OPEN output (cinatra#7092).
 *
 * A step may declare an output as an object, or a list of objects, without
 * naming the fields, because the fields depend on what the caller asked for.
 * The structured-output surface of a provider has no such shape: every object
 * level must be closed, and a closed level without fields permits only `{}`.
 * The flow loader therefore sends such a step's schema as `open_output_schema`
 * (docker/wayflow/agent_loader.py, _derive_bridge_output_schemas). No provider
 * is asked to enforce it: the outputs are described in the request's system
 * text, and the answer is read and checked here. An answer that does not fit
 * stops the step; the model is not asked a second time, because a step may
 * have acted through its tools already.
 */
export type OpenOutputSchema = Record<string, unknown>;

/** The code of the 422 answer; the flow loader stops the step on it at once. */
export const STEP_OUTPUT_MISMATCH = "STEP_OUTPUT_MISMATCH";

const REASON_MAX = 900;
/** Deeper than any declared output, and well inside what every reader of the answer, the flow runtime included, can take. */
const DEPTH_MAX = 100;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The system text of the step, followed by the outputs it must answer. Only the flow's own schema goes in. */
export function systemWithOpenOutputs(system: string | undefined, schema: OpenOutputSchema): string {
  const outputs = [
    "Your final answer is one JSON object and nothing else: no other text and no code fence.",
    `It follows this JSON Schema and holds every property the schema requires: ${JSON.stringify(schema)}`,
    "Where the schema names no fields for an object, the task decides the fields: fill in every field the task asks for.",
    "Never put an object without fields in a list. When there is nothing to list, answer an empty list.",
  ].join("\n");
  return system ? `${system}\n\n${outputs}` : outputs;
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Keywords whose value is data or a map of names, never a schema. */
const NO_SCHEMA = new Set(["const", "default", "dependentRequired", "enum", "examples", "required", "type"]);
/** Keywords whose value maps free names to schemas. */
const SCHEMAS_BY_NAME = new Set(["$defs", "definitions", "dependencies", "dependentSchemas", "properties"]);

/** Keywords that run a regular expression on the answer. */
const PATTERNS = new Set(["format", "pattern", "patternProperties"]);

/**
 * A copy of the schema without the keywords of PATTERNS. The answer is a model's
 * text, and a flow's pattern, or the library's own one for the format `url`, can
 * hold the server for minutes on it. They are described to the model and not
 * judged. An object with `patternProperties` counts as open: which of its fields
 * are declared is not known here. An empty map stays as the mark of it.
 */
function withoutPatterns(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutPatterns);
  if (!isObject(schema)) return schema;
  const copy: Record<string, unknown> = {};
  for (const [keyword, value] of Object.entries(schema)) {
    if (PATTERNS.has(keyword)) continue;
    if (NO_SCHEMA.has(keyword)) copy[keyword] = structuredClone(value);
    else if (SCHEMAS_BY_NAME.has(keyword) && isObject(value)) {
      copy[keyword] = Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, withoutPatterns(sub)]));
    } else copy[keyword] = withoutPatterns(value);
  }
  if ("patternProperties" in schema) {
    copy.patternProperties = {};
    delete copy.additionalProperties;
    delete copy.unevaluatedProperties;
  }
  // A schema that lost a pattern fits more values. Where fitting more would
  // refuse an answer, the keyword is not judged either.
  const lost = (keyword: string) => JSON.stringify(schema[keyword]) !== JSON.stringify(copy[keyword]);
  if (lost("not")) delete copy.not;
  if (lost("if")) for (const keyword of ["if", "then", "else"]) delete copy[keyword];
  if (lost("contains")) delete copy.maxContains;
  if (lost("oneOf")) {
    copy.allOf = [...list(copy.allOf), { anyOf: copy.oneOf }];
    delete copy.oneOf;
  }
  return copy;
}

type Lookup = Record<string, Schema | boolean>;

function judge(value: unknown, schema: unknown, lookup: Lookup) {
  return validate(value, schema as Schema, "2020-12", lookup);
}

/** Keywords that can declare fields of a level under a condition; which ones apply is not worked out here. */
const FIELDS_ON_CONDITION = ["dependencies", "dependentSchemas", "if", "patternProperties"];

/** The schemas that apply beside this one's own keywords: all of them at once, and in groups of which one applies. */
function beside(schema: Record<string, unknown>, lookup: Lookup): { all: unknown[]; oneOfThese: unknown[][] } {
  // The library notes the resolved address of a reference; one it does not know is refused by `judge`.
  const referred = typeof schema.$ref === "string" ? [Reflect.get(lookup, String(schema.__absolute_ref__)) as unknown] : [];
  return {
    all: [...referred, ...list(schema.allOf)],
    oneOfThese: [list(schema.anyOf), list(schema.oneOf)].filter((group) => group.length > 0),
  };
}

/** Whether a branch can stand for a value of this kind at all: `null` beside an object says nothing on its fields. */
function mayBe(schema: unknown, kind: "array" | "object"): boolean {
  if (!isObject(schema)) return schema !== false;
  const types = Array.isArray(schema.type) ? schema.type : schema.type === undefined ? [kind] : [schema.type];
  const values = "const" in schema ? [schema.const] : Array.isArray(schema.enum) ? schema.enum : null;
  return types.includes(kind) && (values === null || values.some((value) => typeOf(value) === kind));
}

/**
 * What a schema says on the fields of an object: every name it gives anywhere on
 * this level, whether it closes the level to all others, and whether names may
 * be missing here (`unsure`).
 */
function fieldsOf(schema: unknown, lookup: Lookup): { names: string[]; closed: boolean; unsure: boolean } {
  if (!isObject(schema)) return { names: [], closed: false, unsure: false };
  const { all, oneOfThese } = beside(schema, lookup);
  const every = all.map((other) => fieldsOf(other, lookup));
  const groups = oneOfThese.map((group) => group.filter((branch) => mayBe(branch, "object")).map((branch) => fieldsOf(branch, lookup)));
  const others = [...every, ...groups.flat()];
  return {
    names: [...Object.keys(isObject(schema.properties) ? schema.properties : {}), ...others.flatMap(({ names }) => names)],
    closed:
      schema.additionalProperties === false ||
      schema.unevaluatedProperties === false ||
      every.some(({ closed }) => closed) ||
      groups.some((group) => group.length > 0 && group.every(({ closed }) => closed)),
    unsure: FIELDS_ON_CONDITION.some((keyword) => keyword in schema) || others.some(({ unsure }) => unsure),
  };
}

/** The schema of one field or list entry, put together from every schema of its level; `undefined` when none speaks of it. */
function below(schema: unknown, step: string | number, lookup: Lookup): unknown {
  if (!isObject(schema)) return undefined;
  let own: unknown;
  if (typeof step === "string") {
    own = isObject(schema.properties) && Object.hasOwn(schema.properties, step) ? schema.properties[step] : schema.additionalProperties;
  } else {
    const positions = Array.isArray(schema.items) ? schema.items : list(schema.prefixItems);
    own = step < positions.length ? positions[step] : Array.isArray(schema.items) ? schema.additionalItems : schema.items;
  }
  const { all, oneOfThese } = beside(schema, lookup);
  const said = (schemas: unknown[]) => schemas.filter(isObject);
  const kind = typeof step === "string" ? "object" : "array";
  const groups = oneOfThese
    .map((group) => group.filter((branch) => mayBe(branch, kind)).map((branch) => below(branch, step, lookup)))
    // A branch that leaves the field open leaves its inside open too; one that closes it out has no say.
    .map((group) => group.filter((branch) => branch !== false).map((branch) => (isObject(branch) ? branch : {})))
    .filter((group) => group.length > 0);
  const parts = [...said([own]), ...said(all.map((other) => below(other, step, lookup))), ...groups.map((anyOf) => ({ anyOf }))];
  if (parts.length === 0) return own === false ? false : undefined;
  return parts.length === 1 ? parts[0] : { allOf: parts };
}

/**
 * `value` without its undeclared fields, on every level. No provider holds the
 * model to this schema, so an extra field is ordinary: it does not stop the
 * step, and it does not reach the next one. Removed is only a field that a
 * closed level names NOWHERE, in no branch and in no schema beside it. A field
 * that some branch names is never taken away to make another branch fit: the
 * answer stays as it is, and the check refuses it by the output's name.
 */
function declaredPart(value: unknown, schema: unknown, lookup: Lookup): unknown {
  if (!isObject(schema) || (!isObject(value) && !Array.isArray(value))) return value;
  const { names, closed, unsure } = fieldsOf(schema, lookup);
  if (unsure) return value;
  if (Array.isArray(value)) return value.map((entry, index) => declaredPart(entry, below(schema, index, lookup), lookup));
  const kept: Record<string, unknown> = Object.create(null);
  for (const [name, member] of Object.entries(value)) {
    if (!closed || names.includes(name)) kept[name] = declaredPart(member, below(schema, name, lookup), lookup);
  }
  return kept;
}

/** Whether a parsed answer is nested deeper than DEPTH_MAX. It does not call itself: a deep answer would end the call stack. */
function isTooDeep(answer: unknown): boolean {
  let level: unknown[] = [answer];
  for (let depth = 0; level.length > 0; depth += 1) {
    if (depth > DEPTH_MAX) return true;
    level = level.flatMap((value) => (typeof value === "object" && value !== null ? Object.values(value) : []));
  }
  return false;
}

/** The way to the first list entry without any field, on any depth, or null. */
function emptyEntry(value: unknown): string[] | null {
  if (!isObject(value) && !Array.isArray(value)) return null;
  for (const [step, member] of Object.entries(value)) {
    if (Array.isArray(value) && isObject(member) && Object.keys(member).length === 0) return [step];
    const below = emptyEntry(member);
    if (below) return [step, ...below];
  }
  return null;
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

/** Errors that only say that a level below, or a schema beside, did not fit; the reason follows them. */
const ONLY_LEADS_ON = new Set([
  "$ref", "$recursiveRef", "additionalItems", "additionalProperties", "allOf", "dependentSchemas", "if", "items",
  "prefixItems", "properties", "propertyNames", "unevaluatedItems", "unevaluatedProperties",
]);

/**
 * What the first error says, in words of the DECLARATION only. The library's
 * own sentences can quote the answer (a field's name), so just the declared
 * types and the declared name of a missing field are read from them.
 */
function reasonOf({ keyword, error }: OutputUnit, at: string, value: unknown): string {
  const quoted = /"([^]*)"\.$/;
  switch (keyword) {
    case "required":
      return `${at ? `${at}.` : ""}${quoted.exec(error)?.[1] ?? "a required field"} is missing`;
    case "type":
      return `${at} is of type ${typeOf(value)}, not ${quoted.exec(error.slice(error.indexOf("Expected")))?.[1]?.replaceAll('", "', " or ")}`;
    case "enum":
    case "const":
      return `${at} is not one of its declared values`;
    case "anyOf":
      return `${at} fits none of its declared shapes`;
    case "oneOf":
      return `${at} does not fit exactly one of its declared shapes`;
    case "false":
      return `${at} is not declared`;
    default:
      return `${at} does not hold the declared ${keyword}`;
  }
}

/** The place in the answer. A field's name is shown only when the schema declares that name. */
function placeOf(steps: string[], answer: unknown, lookup: Lookup): { at: string; value: unknown } {
  const names = new Set(
    Object.values(lookup).flatMap((schema) => (isObject(schema) && isObject(schema.properties) ? Object.keys(schema.properties) : [])),
  );
  let at = "";
  let value = answer;
  for (const step of steps) {
    if (Array.isArray(value)) at += `[${step}]`;
    else at += `${at ? "." : ""}${names.has(step) ? step : "(a field the schema does not name)"}`;
    value = (value as Record<string, unknown>)[step];
  }
  return { at, value };
}

/** Where the answer first leaves its declaration, as the output's name and a reason, or null. */
function misfit(answer: unknown, schema: Schema, lookup: Lookup): { output: string; reason: string } | null {
  const { valid, errors } = judge(answer, schema, lookup);
  const error = valid ? undefined : (errors.find(({ keyword }) => !ONLY_LEADS_ON.has(keyword)) ?? errors[0]);
  const steps = error
    ? error.instanceLocation.split("/").slice(1).map((step) => decodeURI(step).replaceAll("~1", "/").replaceAll("~0", "~"))
    : emptyEntry(answer);
  if (!steps) return null;
  const { at, value } = placeOf(steps, answer, lookup);
  const reason = error ? reasonOf(error, at, value) : `${at} is an entry without any field`;
  // A missing output has no place in the answer; the reason starts with its name.
  const output = steps.length > 0 ? placeOf(steps.slice(0, 1), answer, lookup).at : reason.replace(/ is missing$/, "");
  return { output, reason };
}

/** One bounded line of printable ASCII: it reaches the run's error and the logs. */
function sentence(reason: string): string {
  return `The step stopped: ${reason.replace(/[^\x20-\x7e]/g, "?").slice(0, REASON_MAX)}.`;
}

/**
 * Reads the step's answer. The JSON may stand in a code fence or between other
 * text (`parseStructuredJson`). `said` is that JSON as the model wrote it; in it
 * the route looks for a failure the step reports. `text` is what goes on to the
 * next step: the JSON without undeclared fields. `mismatch` is the sentence that
 * stops the step when the answer does not hold the declared outputs.
 */
export function readOpenOutputs(
  raw: string,
  schema: OpenOutputSchema,
): { said: string; text: string; mismatch: string | null } {
  const parsed = parseStructuredJson<unknown>(raw);
  if (!isObject(parsed)) {
    const names = Object.keys(isObject(schema.properties) ? schema.properties : {}).join(", ");
    return { said: raw, text: raw, mismatch: sentence(`its answer is not a JSON object with the declared outputs ${names}`) };
  }
  if (isTooDeep(parsed)) {
    return { said: raw, text: raw, mismatch: sentence(`its answer is nested deeper than ${DEPTH_MAX} levels`) };
  }
  const said = JSON.stringify(parsed);
  try {
    const checked = withoutPatterns(schema) as Schema;
    const lookup = dereference(checked);
    // Objects without a prototype: the library asks `name in object`, and an inherited name is no field.
    const bare: unknown = JSON.parse(said, (_name, value) =>
      isObject(value) ? Object.assign(Object.create(null), value) : value,
    );
    const answer = declaredPart(bare, checked, lookup);
    const found = misfit(answer, checked, lookup);
    return {
      said,
      text: JSON.stringify(answer),
      mismatch: found && sentence(`its answer does not fit the declared output "${found.output}": ${found.reason}`),
    };
  } catch {
    // A reference that leads nowhere, or a schema that leads back to itself. The library's text is not passed on: it can quote the answer.
    return { said, text: said, mismatch: sentence("its declared outputs cannot be checked") };
  }
}
