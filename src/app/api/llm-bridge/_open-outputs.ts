import "server-only";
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

const TYPE_FITS: Record<string, (value: unknown) => boolean> = {
  object: isObject,
  array: Array.isArray,
  string: (value) => typeof value === "string",
  number: (value) => typeof value === "number",
  integer: (value) => Number.isInteger(value),
  boolean: (value) => typeof value === "boolean",
  null: (value) => value === null,
};

function typeOf(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

/**
 * Where `value` first leaves its declaration, or null. It reads what an
 * enforced schema would have held: types, required members, `enum`, `const`,
 * list entries and branches. Every other keyword, `$ref` included, and a field
 * the declaration does not name are not judged. The text names declared
 * outputs and types only, never a word of the answer.
 */
function misfit(value: unknown, declared: unknown, at: string): string | null {
  if (!isObject(declared)) return null;

  const types = (Array.isArray(declared.type) ? declared.type : [declared.type]).filter(
    (type): type is string => typeof type === "string",
  );
  if (types.length > 0 && !types.some((type) => TYPE_FITS[type]?.(value) ?? true)) {
    return `${at} is of type ${typeOf(value)}, not ${types.join(" or ")}`;
  }
  const allowed = Array.isArray(declared.enum) ? declared.enum : "const" in declared ? [declared.const] : null;
  if (allowed && !allowed.some((entry) => JSON.stringify(entry) === JSON.stringify(value))) {
    return `${at} is not one of its declared values`;
  }
  for (const branches of [declared.anyOf, declared.oneOf]) {
    if (Array.isArray(branches) && branches.length > 0 && branches.every((branch) => misfit(value, branch, at))) {
      return `${at} fits none of its declared shapes`;
    }
  }
  for (const branch of Array.isArray(declared.allOf) ? declared.allOf : []) {
    const found = misfit(value, branch, at);
    if (found) return found;
  }

  if (isObject(value)) {
    for (const name of Array.isArray(declared.required) ? declared.required : []) {
      if (typeof name === "string" && !Object.hasOwn(value, name)) return `${at}.${name} is missing`;
    }
    for (const [name, member] of Object.entries(isObject(declared.properties) ? declared.properties : {})) {
      const found = Object.hasOwn(value, name) ? misfit(value[name], member, `${at}.${name}`) : null;
      if (found) return found;
    }
  }
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) {
      const entryAt = `${at}[${index}]`;
      if (isObject(entry) && Object.keys(entry).length === 0) return `${entryAt} is an entry without any field`;
      const found = misfit(entry, Array.isArray(declared.items) ? declared.items[index] : declared.items, entryAt);
      if (found) return found;
    }
  }
  return null;
}

/** One bounded line of printable ASCII: it reaches the run's error and the logs. */
function sentence(reason: string): string {
  return `The step stopped: ${reason.replace(/[^\x20-\x7e]/g, "?").slice(0, REASON_MAX)}.`;
}

/**
 * The step's answer as JSON text, and the sentence that stops the step when the
 * answer does not hold the declared outputs. The JSON may stand in a code fence
 * or between other text (`parseStructuredJson`); `text` is then the JSON alone.
 */
export function readOpenOutputs(raw: string, schema: OpenOutputSchema): { text: string; mismatch: string | null } {
  const answer = parseStructuredJson<unknown>(raw);
  const outputs = isObject(schema.properties) ? schema.properties : {};
  if (!isObject(answer)) {
    const names = Object.keys(outputs).join(", ");
    return { text: raw, mismatch: sentence(`its answer is not a JSON object with the declared outputs ${names}`) };
  }
  const text = JSON.stringify(answer);
  for (const [name, declared] of Object.entries(outputs)) {
    const found = Object.hasOwn(answer, name) ? misfit(answer[name], declared, name) : `${name} is missing`;
    if (found) return { text, mismatch: sentence(`its answer does not fit the declared output "${name}": ${found}`) };
  }
  return { text, mismatch: null };
}
