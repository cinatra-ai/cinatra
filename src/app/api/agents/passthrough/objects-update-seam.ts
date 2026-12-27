/**
 * The objects_update seam of the deterministic passthrough (cinatra#3564).
 *
 * A flow's ApiNode renders every leaf of its request data as a string, so a
 * write-back that renders its patch through `tojson` hands `input.data` to the
 * passthrough as JSON text. This seam parses that text back into the record the
 * objects_update handler merges, and refuses anything that is not a plain JSON
 * object with a named error (the route's shaper-throw contract answers it with
 * HTTP 400). It never returns a string `data`, never coerces, never drops a key
 * and never adds one; a call without `data` (a project move) and a call whose
 * `data` is already a plain object pass through unchanged.
 *
 * The same leaf rendering turns the version a step read (cinatra#6392,
 * `artifacts_get` answers it) into text, while objects_update takes
 * `expectedVersion` as a whole number. So an `expectedVersion` given as the
 * text of a whole number (decimal digits only) is converted to that number,
 * and any other text is refused with a named error: a check the flow asked
 * for is never dropped. A number, or no `expectedVersion`, passes unchanged
 * (the handler's schema decides). Zero dependencies.
 */

export class ObjectsUpdateDataNotAnObjectError extends Error {
  constructor(kind: string) {
    super(`objects_update input.data must be a plain JSON object (got ${kind})`);
    this.name = "ObjectsUpdateDataNotAnObjectError";
  }
}

export class ObjectsUpdateExpectedVersionNotAWholeNumberError extends Error {
  constructor() {
    super("objects_update input.expectedVersion must be a whole number or the text of one");
    this.name = "ObjectsUpdateExpectedVersionNotAWholeNumberError";
  }
}

const WHOLE_NUMBER_TEXT = /^[0-9]+$/;

function shapeExpectedVersion(raw: Record<string, unknown>): Record<string, unknown> {
  const value = raw.expectedVersion;
  if (typeof value !== "string") return raw;
  if (!WHOLE_NUMBER_TEXT.test(value)) throw new ObjectsUpdateExpectedVersionNotAWholeNumberError();
  const version = Number(value);
  if (!Number.isSafeInteger(version)) throw new ObjectsUpdateExpectedVersionNotAWholeNumberError();
  return { ...raw, expectedVersion: version };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function kindOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

export function shapeObjectsUpdateInput(input: Record<string, unknown>): Record<string, unknown> {
  const raw = shapeExpectedVersion(input);
  const data = raw.data;
  if (data === undefined || isPlainObject(data)) return raw;
  if (typeof data !== "string") throw new ObjectsUpdateDataNotAnObjectError(kindOf(data));
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new ObjectsUpdateDataNotAnObjectError("unparseable JSON text");
  }
  if (!isPlainObject(parsed)) throw new ObjectsUpdateDataNotAnObjectError(kindOf(parsed));
  return { ...raw, data: parsed };
}

/** The stable code objects_update refuses a stale `expectedVersion` with (cinatra#6392). */
export const OBJECTS_VERSION_CONFLICT_CODE = "OBJECTS_VERSION_CONFLICT";

/**
 * What a flow step shows when its objects_update was refused because the row
 * is no longer at the version the step read (cinatra#6392): a plain sentence
 * for the person, in place of the primitive's own text, which speaks to a
 * programmer. Generic: it names no type and no extension.
 */
export const OBJECTS_VERSION_CONFLICT_TEXT =
  "The item changed since this run read it; another run may be working on it. Nothing was written.";

/** True for the error objects_update throws on a stale `expectedVersion`. */
export function isObjectsVersionConflict(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === OBJECTS_VERSION_CONFLICT_CODE
  );
}
