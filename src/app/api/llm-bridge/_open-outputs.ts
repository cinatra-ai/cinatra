import "server-only";
import { validate, type Schema } from "@cfworker/json-schema";
import { parseStructuredJson } from "@cinatra-ai/llm/structured-json";

/**
 * The schema of a model step with an OPEN output (cinatra#7092): an object, or a
 * list of objects, whose fields the step does not name, because they depend on
 * what the caller asked for. A provider that enforces a schema permits only `{}`
 * there. The flow loader therefore sends such a schema as `open_output_schema`
 * (docker/wayflow/agent_loader.py, _plain_schema), and no provider is given it:
 * the outputs are described in the system text, and the answer is checked here.
 */
export type OpenOutputSchema = Record<string, unknown>;

/** The code of the 422 answer; the flow loader stops the step on it at once. */
export const STEP_OUTPUT_MISMATCH = "STEP_OUTPUT_MISMATCH";

const REASON_MAX = 900;
/** Deeper than any declared output, and well inside what every reader of the answer, the flow runtime included, can take. */
const DEPTH_MAX = 100;

/** Keywords of one value, judged by the JSON Schema library. */
const JUDGED = ["const", "enum", "maxItems", "maxLength", "maximum", "minItems", "minLength", "minimum", "uniqueItems"];
/**
 * Every keyword of a PLAIN schema, the loader's list. `format` and `pattern` are
 * described to the model and not judged: their expressions run on a model's text,
 * and some hold the server for minutes on it.
 */
const PLAIN = new Set([
  ...JUDGED, "additionalProperties", "default", "description", "examples", "format", "items", "pattern", "properties",
  "required", "title", "type",
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether the schema is one this module checks. The loader sends no other; the route leaves another unread, as before. */
export function isPlainSchema(schema: unknown): schema is OpenOutputSchema {
  if (!isObject(schema) || schema.type === undefined || !Object.keys(schema).every((keyword) => PLAIN.has(keyword))) return false;
  const { properties = {}, required = [], additionalProperties: extra = true, items } = schema;
  return (
    isObject(properties) &&
    Object.values(properties).every(isPlainSchema) &&
    Array.isArray(required) &&
    (typeof extra === "boolean" || (isObject(extra) && Object.keys(extra).length === 0) || isPlainSchema(extra)) &&
    (items === undefined || isPlainSchema(items))
  );
}

/** The system text of the step, followed by the outputs it must answer. Only the flow's own schema goes in. */
export function systemWithOpenOutputs(system: string | undefined, schema: OpenOutputSchema): string {
  const outputs = [
    "Your final answer is one JSON object and nothing else: no other text and no code fence.",
    `It follows this JSON Schema and holds every property the schema requires: ${JSON.stringify(schema)}`,
    "Where the schema names no fields for an object, the task decides the fields: fill in every field the task asks for.",
    "Leave out a field that is not required when there is nothing to say in it. Write null only where the type allows it.",
    "Never put an object without fields in a list. When there is nothing to list, answer an empty list.",
  ].join("\n");
  return system ? `${system}\n\n${outputs}` : outputs;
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

function typeOf(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

/** Where the answer first leaves its declaration, in words of the declaration only: never a word of the answer. */
class Misfit extends Error {}

/**
 * `value` as it goes on to the next step; throws a Misfit where it does not hold
 * its declaration. No provider holds the model to this schema, so a field that a
 * closed level does not name is ordinary: it does not stop the step and does not
 * reach the next one. Its level is noted in `removed`, for the log. An open level
 * keeps every field. `schema` is undefined below a field nobody declared.
 */
function checked(value: unknown, schema: OpenOutputSchema | undefined, at: string, removed: Set<string>): unknown {
  if (schema) {
    const types = [schema.type].flat();
    if (!types.includes(typeOf(value)) && !(types.includes("integer") && Number.isInteger(value))) {
      throw new Misfit(`${at} is of type ${typeOf(value)}, not ${types.join(" or ")}`);
    }
    const judged = Object.fromEntries(Object.entries(schema).filter(([keyword]) => JUDGED.includes(keyword)));
    const { valid, errors } = validate(value, judged as Schema, "2020-12");
    if (!valid) throw new Misfit(`${at} does not hold the declared ${errors[0]!.keyword}`);
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) => {
      const kept = checked(entry, schema?.items as OpenOutputSchema | undefined, `${at}[${index}]`, removed);
      if (isObject(kept) && Object.keys(kept).length === 0) throw new Misfit(`${at}[${index}] is an entry without any field`);
      return kept;
    });
  }
  if (!isObject(value)) return value;
  const within = at ? `${at}.` : "";
  const missing = ((schema?.required ?? []) as string[]).find((name) => !Object.hasOwn(value, name));
  if (missing !== undefined) throw new Misfit(`${within}${missing} is missing`);
  const named = (schema?.properties ?? {}) as Record<string, OpenOutputSchema>;
  const extra = schema?.additionalProperties;
  // Without a prototype, a field named `__proto__` is a field like every other.
  const kept: Record<string, unknown> = Object.create(null);
  for (const [name, member] of Object.entries(value)) {
    if (Object.hasOwn(named, name)) kept[name] = checked(member, named[name], `${within}${name}`, removed);
    else if (extra === false) removed.add(at || "the answer");
    else {
      const other = isObject(extra) && extra.type !== undefined ? extra : undefined;
      kept[name] = checked(member, other, `${within}(a field the schema does not name)`, removed);
    }
  }
  return kept;
}

/** One bounded line of printable ASCII: it reaches the run's error and the logs. */
function sentence(reason: string): string {
  return `The step stopped: ${reason.replace(/[^\x20-\x7e]/g, "?").slice(0, REASON_MAX)}.`;
}

const EMPTY_ANSWER = "the model gave an empty answer";
const TOO_DEEP = `its answer is nested deeper than ${DEPTH_MAX} levels`;

/** Whether the schema requires at least one output. */
export function requiresOutputs(schema: unknown): schema is Record<string, unknown> & { required: string[] } {
  return isObject(schema) && Array.isArray(schema.required) && schema.required.length > 0;
}

/** Whether one text named `name` is all the step declares. */
function takesPlainText(properties: unknown, name = "output"): boolean {
  if (!isObject(properties) || Object.keys(properties).join() !== name) return false;
  const only = properties[name];
  return isObject(only) && only.type === "string";
}

/**
 * For a step with `output_schema`: the sentence that stops it when its answer is
 * empty or holds none of the outputs its root requires. One missing output does
 * not stop it: the loader requires every declared output, and a step can be told
 * to leave one out, for example when nothing changed. Types are not checked here.
 * `prose` says that the answer was plain text: the route puts it under `output`,
 * and that is an answer only where one text named `output` is all the step declares.
 */
export function requiredOutputMismatch(text: string, answer: unknown, schema: unknown, prose: boolean): string | null {
  if (!requiresOutputs(schema)) return null;
  const { required, properties } = schema;
  if (!text.trim()) return sentence(EMPTY_ANSWER);
  if ((!prose || takesPlainText(properties)) && isObject(answer) && required.some((name) => Object.hasOwn(answer, String(name)))) return null;
  return sentence(`its answer holds none of the declared outputs ${required.join(", ")}`);
}

/**
 * Reads the step's answer. The JSON may stand in a code fence or between other
 * text (`parseStructuredJson`). `said` is that JSON, parsed, or the words where
 * there is none; in it the route looks for a failure the step reports, before
 * any `mismatch`. `text` is what goes on to the next step, `removed` names the
 * levels that lost an undeclared field, and `mismatch` is the sentence that stops
 * the step when the answer does not hold its declared outputs.
 */
export function readOpenOutputs(
  raw: string,
  schema: OpenOutputSchema,
): { said: unknown; text: string; removed: string[]; mismatch: string | null } {
  const stopped = (said: unknown, reason: string) => ({ said, text: raw, removed: [], mismatch: sentence(reason) });
  if (!raw.trim()) {
    return requiresOutputs(schema) ? stopped(raw, EMPTY_ANSWER) : { said: raw, text: raw, removed: [], mismatch: null };
  }
  const parsed = parseStructuredJson<unknown>(raw);
  if (!isObject(parsed)) {
    const names = Object.keys((schema.properties ?? {}) as object).join(", ");
    return stopped(raw, `its answer is not a JSON object with the declared outputs ${names}`);
  }
  if (isTooDeep(parsed)) return stopped(parsed, TOO_DEEP);
  const removed = new Set<string>();
  try {
    const text = JSON.stringify(checked(parsed, schema, "", removed));
    return { said: parsed, text, removed: [...removed], mismatch: null };
  } catch (err) {
    if (!(err instanceof Misfit)) throw err;
    return stopped(parsed, `its answer does not fit the declared outputs: ${err.message}`);
  }
}

/**
 * The answer of a step that reads media. This road hands the model's words on
 * under `text`, so a step that requires no output, or declares one text named
 * `text`, takes any words.
 * Every other step that requires outputs is held to what the model itself
 * answered: that JSON is judged and goes on to the next step, never the `text`
 * the road puts around it.
 */
export function readMediaAnswer(
  raw: string,
  schema: unknown,
  openSchema: OpenOutputSchema | undefined,
): { said: unknown; answer: Record<string, unknown>; removed: string[]; mismatch: string | null } {
  const words = { text: raw };
  if (!requiresOutputs(openSchema ?? schema)) return { said: raw, answer: words, removed: [], mismatch: null };
  if (openSchema) {
    const { said, text, removed, mismatch } = readOpenOutputs(raw, openSchema);
    return { said, answer: mismatch ? words : JSON.parse(text), removed, mismatch };
  }
  if (takesPlainText((schema as OpenOutputSchema).properties, "text")) {
    return { said: raw, answer: words, removed: [], mismatch: requiredOutputMismatch(raw, words, schema, false) };
  }
  // No provider holds the model to the schema here: the JSON may stand in a code fence.
  const own = raw.trim() ? parseStructuredJson<unknown>(raw) : null;
  if (isTooDeep(own)) return { said: own, answer: words, removed: [], mismatch: sentence(TOO_DEEP) };
  const mismatch = requiredOutputMismatch(raw, own, schema, false);
  return isObject(own)
    ? { said: own, answer: own, removed: [], mismatch }
    : { said: raw, answer: words, removed: [], mismatch };
}
