/**
 * The shared equality rule of an embedded copy (cinatra#6403, cinatra#6408).
 *
 * An agent may carry in its own flow a copy of another agent's flow: a Flow
 * object below the root whose `metadata.cinatra` records its source
 * (`packageName`, `packageVersion`, optional `embeddedDifferences`). The copy
 * equals its source when each of its steps (the entries of its
 * `$referenced_components`) equals the source flow's step, after the copy's
 * renamed step ids (`<source name>__<step>`) are read back.
 *
 * Two readers use this one rule:
 *   - the extension check of a published agent
 *     (scripts/audit/embedded-copy-gate.mjs), which compares a pinned agent's
 *     copies with the pinned source agents;
 *   - the creation review of a new agent (embedded-agent-copy.ts), which names
 *     a copy equal to the installed source as unchanged and does not review it
 *     again.
 *
 * Pure: no file, database or network read.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export const DIFFERENCES_KEY = "embeddedDifferences";

type Json = unknown;
type JsonObject = Record<string, unknown>;

export const isPlainObject = (v: unknown): v is JsonObject => v !== null && typeof v === "object" && !Array.isArray(v);

/** The source record of a copy (`metadata.cinatra`), or null. */
export const cinatraOf = (node: unknown): JsonObject | null => {
  if (!isPlainObject(node) || !isPlainObject(node.metadata)) return null;
  const cinatra = node.metadata.cinatra;
  return isPlainObject(cinatra) ? cinatra : null;
};

/** One token of a JSON Pointer. */
const token = (key: string | number) => String(key).replaceAll("~", "~0").replaceAll("/", "~1");

/**
 * The places two JSON values differ, as JSON Pointers below `at`: the first
 * place on each branch (a key on one side only, a value of another kind, an
 * array of another length, or another value). Equal values give none.
 */
export function differences(a: Json, b: Json, at = ""): string[] {
  if (isDeepStrictEqual(a, b)) return [];
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    return keys.flatMap((k) => (Object.hasOwn(a, k) && Object.hasOwn(b, k) ? differences(a[k], b[k], `${at}/${token(k)}`) : [`${at}/${token(k)}`]));
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) return a.flatMap((v, i) => differences(v, b[i], `${at}/${i}`));
  return [at];
}

/**
 * The copy's value with its renamed step ids read back: an object key or a text
 * value that is EXACTLY `prefix` + a source step id becomes that id. Nothing
 * else changes: a prompt or a key that only starts with the prefix stays as it is.
 */
export function withoutPrefix(value: Json, prefix: string, stepIds: ReadonlySet<string>): Json {
  const strip = (s: string) => (s.startsWith(prefix) && stepIds.has(s.slice(prefix.length)) ? s.slice(prefix.length) : s);
  if (typeof value === "string") return strip(value);
  if (Array.isArray(value)) return value.map((v) => withoutPrefix(v, prefix, stepIds));
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [strip(k), withoutPrefix(v, prefix, stepIds)]));
  return value;
}

/** Whether `copySteps` (the copy's `$referenced_components`) renames every step with `prefix`. */
export const isPrefixedCopy = (copySteps: JsonObject, prefix: string): boolean => {
  const keys = Object.keys(copySteps);
  return keys.length > 0 && keys.every((k) => k.startsWith(prefix));
};

/** A JSON Pointer by RFC 6901: "" or "/"-separated tokens whose only escapes are `~0` and `~1`. */
export const isJsonPointer = (path: unknown): path is string => typeof path === "string" && /^(?:\/(?:[^~/]|~[01])*)*$/.test(path);

/** The value at a JSON Pointer, or `undefined` when nothing stands there. */
export function valueAt(value: Json, pointer: string): Json {
  if (pointer === "") return value;
  let v: Json = value;
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (v === null || typeof v !== "object" || !Object.hasOwn(v, key)) return undefined;
    v = (v as JsonObject)[key];
  }
  return v;
}

/** JSON with every object's keys sorted: one text for one value. */
const canonical = (v: Json): string =>
  v === undefined
    ? "absent"
    : JSON.stringify(v, (_, x: unknown) => (isPlainObject(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

/** The content of one difference: the first 12 hex digits of the sha256 of both sides' values at its place. */
export const differenceDigest = (copyValue: Json, sourceValue: Json): string =>
  createHash("sha256").update(`copy ${canonical(copyValue)}\nsource ${canonical(sourceValue)}`).digest("hex").slice(0, 12);

/** The prefix a copy may give its steps: the source package's name without its scope, then `__`. */
export const stepPrefix = (packageName: string): string => `${packageName.slice(packageName.indexOf("/") + 1)}__`;

/** Every Flow object below the root of `doc`, in document order. */
export function nestedFlows(doc: Json): JsonObject[] {
  const out: JsonObject[] = [];
  const walk = (node: Json, root: boolean): void => {
    if (Array.isArray(node)) return node.forEach((v) => walk(v, false));
    if (!isPlainObject(node)) return;
    if (!root && node.component_type === "Flow") out.push(node);
    for (const v of Object.values(node)) walk(v, false);
  };
  walk(doc, true);
  return out;
}

export type DeclaredDifference = { step: string; path: string };

/** The copy's declared differences: `{ entries }`, or `{ problem }` when the declaration cannot be read. */
export function readDeclarations(record: JsonObject): { entries: DeclaredDifference[]; problem?: undefined } | { problem: string; entries?: undefined } {
  const raw = record[DIFFERENCES_KEY];
  if (raw === undefined) return { entries: [] };
  if (!Array.isArray(raw)) return { problem: `${DIFFERENCES_KEY} is not a list` };
  const entries: DeclaredDifference[] = [];
  for (const e of raw as unknown[]) {
    const what = JSON.stringify(e);
    if (!isPlainObject(e) || typeof e.step !== "string" || e.step === "") return { problem: `a declared difference names no step: ${what}` };
    if (!isJsonPointer(e.path)) return { problem: `a declared difference has no JSON Pointer path by RFC 6901 ("", or "/"-separated tokens whose only escapes are ~0 and ~1): ${what}` };
    if (typeof e.reason !== "string" || e.reason.trim() === "") return { problem: `a declared difference gives no reason: ${what}` };
    entries.push({ step: e.step, path: e.path });
  }
  return { entries };
}

const covers = (declared: readonly DeclaredDifference[], step: string, path: string) =>
  declared.some((d) => d.step === step && (d.path === "" || path === d.path || path.startsWith(`${d.path}/`)));

export type CopyDifference = { step: string; path: string; digest: string };

/**
 * Compare one copy with its source flow. Returns `{ found, unused, steps }`:
 * `found` the undeclared differences as `{ step, path, digest }` (`path` "" for
 * a step on one side only; `digest` binds both sides' values at that place),
 * `unused` the declarations that cover no difference. Step ids are read back
 * only when the copy renames EVERY step with the prefix; an unprefixed copy is
 * compared as it stands.
 */
export function compareCopy(
  copy: JsonObject,
  sourceFlow: unknown,
  sourcePackage: string,
  declared: readonly DeclaredDifference[],
): { found: CopyDifference[]; unused: DeclaredDifference[]; steps: number } {
  const prefix = stepPrefix(sourcePackage);
  const rawCopySteps = isPlainObject(copy.$referenced_components) ? copy.$referenced_components : {};
  const sourceSteps = isPlainObject(sourceFlow) && isPlainObject(sourceFlow.$referenced_components) ? sourceFlow.$referenced_components : {};
  // The step ids a prefixed copy renames: the source's and the copy's own (a step it adds).
  const ids = new Set([...Object.keys(sourceSteps), ...Object.keys(rawCopySteps).map((k) => k.slice(prefix.length))]);
  const copySteps = (isPrefixedCopy(rawCopySteps, prefix) ? withoutPrefix(rawCopySteps, prefix, ids) : rawCopySteps) as JsonObject;
  const all: CopyDifference[] = [];
  for (const step of [...new Set([...Object.keys(copySteps), ...Object.keys(sourceSteps)])].sort()) {
    const both = Object.hasOwn(copySteps, step) && Object.hasOwn(sourceSteps, step);
    const paths = both ? differences(copySteps[step], sourceSteps[step]) : [""];
    for (const path of paths) all.push({ step, path, digest: differenceDigest(valueAt(copySteps[step], path), valueAt(sourceSteps[step], path)) });
  }
  const found = all.filter((d) => !covers(declared, d.step, d.path));
  const unused = declared.filter((d) => !all.some((x) => covers([d], x.step, x.path)));
  return { found, unused, steps: Object.keys(sourceSteps).length };
}
