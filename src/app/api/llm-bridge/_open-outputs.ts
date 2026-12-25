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
 * are declared is not known here.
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

/**
 * `value` without the fields a CLOSED object (`additionalProperties: false`)
 * does not declare, on every level. No provider holds the model to this schema,
 * so an extra field is ordinary: it does not stop the step, and it does not
 * reach the next one. Where a schema offers branches and none fits the value as
 * it is, the branch that fits with the fewest fields removed decides.
 */
function declaredPart(value: unknown, declared: unknown, lookup: Lookup): unknown {
  if (!isObject(declared)) return value;
  let part = value;
  if (isObject(part)) {
    const members = isObject(declared.properties) ? declared.properties : {};
    const kept: Record<string, unknown> = Object.create(null);
    for (const [name, member] of Object.entries(part)) {
      if (Object.hasOwn(members, name)) kept[name] = declaredPart(member, members[name], lookup);
      else if (declared.additionalProperties !== false) kept[name] = declaredPart(member, declared.additionalProperties, lookup);
    }
    part = kept;
  } else if (Array.isArray(part)) {
    const positions = Array.isArray(declared.items) ? declared.items : list(declared.prefixItems);
    const rest = Array.isArray(declared.items) ? declared.additionalItems : declared.items;
    part = part.map((entry, index) => declaredPart(entry, index < positions.length ? positions[index] : rest, lookup));
  }
  if (typeof declared.$ref === "string") {
    // The library notes the resolved address on the schema; an address it does not know is refused by `judge`.
    part = declaredPart(part, Reflect.get(lookup, String(declared.__absolute_ref__)), lookup);
  }
  for (const branch of list(declared.allOf)) part = declaredPart(part, branch, lookup);
  for (const branches of [list(declared.anyOf), list(declared.oneOf)]) {
    if (branches.some((branch) => judge(part, branch, lookup).valid)) continue;
    const fitting = branches
      .map((branch) => ({ branch, part: declaredPart(part, branch, lookup) }))
      .filter((option) => judge(option.part, option.branch, lookup).valid)
      .map((option) => ({ part: option.part, size: JSON.stringify(option.part).length }))
      .sort((one, other) => other.size - one.size);
    if (fitting[0]) part = fitting[0].part;
  }
  return part;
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
    // A reference that leads nowhere, or nesting without end. The library's text is not passed on: it can quote the answer.
    return { said, text: said, mismatch: sentence("its declared outputs cannot be checked") };
  }
}
