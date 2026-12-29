import "server-only";

// THE OBJECTS PORT OF THE EXTENSION TOOL (cinatra#3089).
//
// A declared step module of an AGENT package is handed this port beside its
// data, artifacts, review and clock ports. It can read the objects of its own
// run's lineage and save records of the types its package depends on, and
// nothing more:
//
//   * THE CALLER is the one the run resolves to — its package, its pinned
//     version and its own manifest block — and it must be of the agent kind.
//   * THE READ admits by PROVENANCE: one object of the run's organisation whose
//     run is the bound run or an ancestor of it through the parent-run link.
//     A run that another run started (cinatra#6834) also reads the records of
//     its starter that its own inputs name by id, and no other record of it.
//   * THE SAVE admits by DECLARATION: the same dependency admission the artifact
//     reads use, a type this process holds, and an identity the type's own key
//     gives the record. It then goes through the host's own objects save, the
//     same handler the passthrough's generic branch calls, under the run's
//     actor WITH the bound run, so the stored row and its stamped run are the
//     bound run and every gate of that save refuses as it does for any caller.
//
// Nothing in this file names a package, a table, a type or a state.

import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { withActorContext } from "@cinatra-ai/llm/actor-context";
import type { ArbitrableClaim } from "@cinatra-ai/objects/claims";
import { objectTypeRegistry } from "@cinatra-ai/objects/registry";

import type { ActorContext } from "@/lib/authz/actor-context";
import {
  admitsArtifactType,
  resolveArtifactDependencyAdmission,
  type ArtifactDependencyAdmission,
} from "@/lib/artifacts/extension-artifact-admission";
import { EXTENSION_ARTIFACT_CONTENT_MAX_BYTES } from "@/lib/artifacts/extension-artifact-reads";
import {
  EXTENSION_TOOL_RUN_IDENTITY_KEYS,
  ExtensionToolRefusal,
  type ExtensionToolObjectsPort,
} from "@/lib/extension-tool-dispatch";
import { withAttribution, type ExtensionToolAttribution } from "@/lib/extension-tool-attribution";
import { AuthzError } from "@/lib/authz/errors";

/** The longest walk up the parent-run link a read follows. */
const MAX_ANCESTOR_HOPS = 16;

/** Keys the host sets on a saved record, and that a module may not name anywhere in `data`. */
const HOST_SET_DATA_KEYS: readonly string[] = [
  "externalId",
  "external_id",
  "cinatraAgentRunId",
  ...EXTENSION_TOOL_RUN_IDENTITY_KEYS,
];

/** The one marker that asks for the bound run: `{ boundRun: true }`. */
const BOUND_RUN_MARKER_KEY = "boundRun";

/** What the port reads of one object row. */
export type ExtensionObjectsPortRow = {
  id: string;
  type: string;
  version: number;
  data: unknown;
  runId: string | null;
  orgId: string | null;
};

/** What the port reads of one run row. */
export type ExtensionObjectsPortRun = {
  orgId?: string | null;
  parentRunId?: string | null;
  /** The run whose tool call started this one, never its parent. */
  startedByRunId?: string | null;
  inputParams?: unknown;
};

/** What the port reads of one registered type. */
export type ExtensionObjectsPortType = {
  identityKey?: (data: Record<string, unknown>) => string | null;
};

type GetHandler = (request: {
  primitiveName: string;
  input: { objectId: string };
  actor: PrimitiveActorContext;
  mode: "agentic";
}) => unknown;

type SaveHandler = (request: {
  primitiveName: string;
  input: { typeHint: string; rawData: Record<string, unknown> };
  actor: PrimitiveActorContext;
  mode: "agentic";
}) => unknown;

/** One injection point per outside read; each defaults to the shipped read. */
export type ExtensionObjectsPortDeps = {
  readClaims?: (orgId: string) => readonly ArbitrableClaim[];
  resolveType?: (typeId: string) => ExtensionObjectsPortType | null | undefined;
  readObject?: (
    id: string,
    scope: { orgId: string | null },
    actor?: ActorContext,
  ) => ExtensionObjectsPortRow | null | Promise<ExtensionObjectsPortRow | null>;
  readRun?: (id: string) => Promise<ExtensionObjectsPortRun | null>;
  collectHandlers?: () => Promise<Record<string, unknown>>;
  audit?: (event: Record<string, unknown>) => Promise<void>;
  /** The id `objects_save` mints for a record of this identity in this organisation. */
  objectIdForIdentity?: (
    type: string,
    data: Record<string, unknown>,
    orgId: string,
  ) => string | null | Promise<string | null>;
};

export type ExtensionObjectsPortInput = {
  /** The CALLER, resolved from the run — never from the request. */
  packageName: string;
  packageVersion: string | null;
  cinatra: Record<string, unknown>;
  /** The bound run. */
  run: { id: string; orgId: string; runBy: string | null };
  /** The run's own actor context, as the passthrough built it. */
  actor?: ActorContext | undefined;
  /** Whose code holds this port, on the `extension_tool` road (cinatra#4154). */
  attribution?: ExtensionToolAttribution;
  /**
   * The run's primitive actor exactly as the passthrough built it for
   * `objects_save` (cinatra#5668): when given, the save writes under it, with
   * the bound run, instead of an actor derived from `actor`.
   */
  saveActor?: PrimitiveActorContext;
};

/** How many values a run's inputs may have, themselves included, to name a record. Inputs with more name nothing. */
export const MAX_NAMING_VALUES = 100_000;

/**
 * Is `id` one whole text value of the inputs, at any depth? A key, or a part of a text, names nothing.
 * A loop and not a recursion: stored inputs can be nested deeper than the call stack.
 * The answer comes when every value was counted, so it does not depend on where the id
 * stands. Values are counted before they are kept, so no more than the limit are kept.
 */
function namesId(inputs: unknown, id: string): boolean {
  const open: unknown[] = [inputs];
  let count = 1;
  let named = false;
  while (open.length > 0) {
    const value = open.pop();
    if (value === id) named = true;
    if (typeof value !== "object" || value === null) continue;
    if (Array.isArray(value)) {
      count += value.length;
      if (count > MAX_NAMING_VALUES) return false;
      for (const entry of value) open.push(entry);
      continue;
    }
    for (const key in value) {
      count += 1;
      if (count > MAX_NAMING_VALUES) return false;
      open.push((value as Record<string, unknown>)[key]);
    }
  }
  return named;
}

async function defaultReadObject(
  id: string,
  scope: { orgId: string | null },
  actor?: ActorContext,
): Promise<ExtensionObjectsPortRow | null> {
  const { getObjectById } = await import("@/lib/objects-store");
  return getObjectById(id, scope, actor);
}

async function defaultReadRun(id: string): Promise<ExtensionObjectsPortRun | null> {
  const { readAgentRunById } = await import("@cinatra-ai/agents");
  return readAgentRunById(id);
}

async function defaultCollectHandlers(): Promise<Record<string, unknown>> {
  const { collectAllPrimitiveHandlers } = await import("@/lib/primitive-handlers");
  return collectAllPrimitiveHandlers();
}

async function defaultObjectIdForIdentity(
  type: string,
  data: Record<string, unknown>,
  orgId: string,
): Promise<string | null> {
  const { objectIdForIdentity } = await import("@cinatra-ai/objects/mcp-handlers");
  return objectIdForIdentity(type, data, orgId);
}

async function defaultAudit(event: Record<string, unknown>): Promise<void> {
  const { logAuditEvent } = await import("@/lib/authz/audit");
  await logAuditEvent(event as Parameters<typeof logAuditEvent>[0]);
}

/**
 * The reason a denied audit row records: one fixed word, never text from the
 * thrown value (cinatra#4471). A failing read inside a call can carry a file
 * path or an install id in its message, and the audit sanitizer drops keys,
 * not values. "refused" for a stated refusal of this port, "failed" for any
 * other throw, and for a value whose class check throws.
 */
function deniedReason(e: unknown): "refused" | "failed" {
  try {
    return e instanceof ExtensionToolRefusal ? "refused" : "failed";
  } catch {
    return "failed";
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isBoundRunMarker(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  const keys = Object.keys(v);
  return (
    keys.length === 1 &&
    keys[0] === BOUND_RUN_MARKER_KEY &&
    Object.prototype.hasOwnProperty.call(v, BOUND_RUN_MARKER_KEY) &&
    v[BOUND_RUN_MARKER_KEY] === true
  );
}

/**
 * Read a module's request ONCE, as plain data, into a copy the port alone
 * holds: plain objects (of the object prototype or none) and arrays of
 * strings, numbers, booleans and null. An accessor, another prototype (a class
 * instance, a date, a map), a function (a `toJSON` among them), a symbol, a
 * bigint, a `__proto__` key and a cycle are refused, so what the port checks is
 * exactly what the save receives, and nothing in it can change or serialize
 * into something else afterwards. Whatever else fails while reading the
 * request is refused too.
 */
function toPlainData(value: unknown, call: "objects.read" | "objects.save"): unknown {
  const refuse = (what: string) =>
    new ExtensionToolRefusal(`extension_tool: ${call}: the request is no plain data — ${what}`);
  const path = new Set<object>();
  const copy = (v: unknown): unknown => {
    if (v === null || v === undefined) return v;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
    if (typeof v !== "object") throw refuse(`a value of type ${typeof v}`);
    if (path.has(v)) throw refuse("a value that contains itself");
    path.add(v);
    const proto: unknown = Object.getPrototypeOf(v);
    let out: unknown[] | Record<string, unknown>;
    if (Array.isArray(v)) {
      if (proto !== Array.prototype) throw refuse("an array of another prototype");
      const list: unknown[] = [];
      for (let i = 0; i < v.length; i++) {
        const d = Object.getOwnPropertyDescriptor(v, i);
        if (d && !("value" in d)) throw refuse("an accessor");
        list.push(copy(d?.value));
      }
      out = list;
    } else {
      if (proto !== Object.prototype && proto !== null) throw refuse("an object of another prototype");
      const record: Record<string, unknown> = {};
      for (const key of Object.keys(v)) {
        if (key === "__proto__") throw refuse("a `__proto__` key");
        const d = Object.getOwnPropertyDescriptor(v, key);
        if (!d) continue;
        if (!("value" in d)) throw refuse("an accessor");
        record[key] = copy(d.value);
      }
      out = record;
    }
    path.delete(v);
    return out;
  };
  try {
    return copy(value);
  } catch (e) {
    if (e instanceof ExtensionToolRefusal) throw e;
    throw refuse("it could not be read");
  }
}

/**
 * Refuse a host-set key or a misplaced run marker at any depth of `value`.
 * The top level is read by the caller, which alone may substitute the marker.
 */
function refuseNestedRunIdentity(value: unknown, seen: Set<object>): void {
  if (typeof value !== "object" || value === null || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) refuseNestedRunIdentity(item, seen);
    return;
  }
  for (const [key, inner] of Object.entries(value)) {
    refuseDataKey(key);
    refuseNestedRunIdentity(inner, seen);
  }
}

function refuseDataKey(key: string): void {
  if (HOST_SET_DATA_KEYS.includes(key)) {
    throw new ExtensionToolRefusal(
      `extension_tool: objects.save: \`${key}\` is set by the host and may not stand anywhere in \`data\``,
    );
  }
  if (key === BOUND_RUN_MARKER_KEY) {
    throw new ExtensionToolRefusal(
      "extension_tool: objects.save: `boundRun` may stand only as the whole value of a top-level " +
        "field, exactly `{ boundRun: true }`",
    );
  }
}

/** A key of a read's `identity` that the host sets, or the run marker: refused at any depth. */
function refuseIdentityKey(key: string): void {
  if (HOST_SET_DATA_KEYS.includes(key) || key === BOUND_RUN_MARKER_KEY) {
    throw new ExtensionToolRefusal(
      `extension_tool: objects.read: \`${key}\` is set by the host and may not stand anywhere in \`identity\``,
    );
  }
}

function refuseNestedIdentityKeys(value: unknown, seen: Set<object>): void {
  if (typeof value !== "object" || value === null || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) refuseNestedIdentityKeys(item, seen);
    return;
  }
  for (const [key, inner] of Object.entries(value)) {
    refuseIdentityKey(key);
    refuseNestedIdentityKeys(inner, seen);
  }
}

/** The host's access refusal (404-hidden or 403); a class check that throws is no refusal. */
function isAuthzRefusal(e: unknown): boolean {
  try {
    return e instanceof AuthzError;
  } catch {
    return false;
  }
}

/** One record that passed the single save's checks, as its write takes it. */
type PreparedSave = {
  type: string;
  actor: ActorContext;
  admission: ArtifactDependencyAdmission | undefined;
  rawData: Record<string, unknown>;
};

/** What the single save answers for one record. */
export type SavedObject = { objectId: unknown; type: unknown; isNew: unknown };

/** The port's calls, bound to the run; the module is handed `read` and `save`. */
function buildExtensionObjectsPort(input: ExtensionObjectsPortInput, deps: ExtensionObjectsPortDeps) {
  const resolveType = deps.resolveType ?? ((typeId: string) => objectTypeRegistry.resolve(typeId));
  const readObject = deps.readObject ?? defaultReadObject;
  const readRun = deps.readRun ?? defaultReadRun;
  const collectHandlers = deps.collectHandlers ?? defaultCollectHandlers;
  const objectIdForIdentity = deps.objectIdForIdentity ?? defaultObjectIdForIdentity;
  const audit = withAttribution(deps.audit ?? defaultAudit, input.attribution);
  const run = input.run;

  function auditRow(
    operation: "objects_read" | "objects_save",
    decision: "allowed" | "denied",
    resourceId: string | undefined,
    metadata: Record<string, unknown>,
    admission?: ArtifactDependencyAdmission,
  ): Promise<void> {
    return audit({
      organizationId: run.orgId,
      actorPrincipalId: run.runBy ?? undefined,
      actorPrincipalType: "a2a",
      authSource: "agent",
      resourceType: "object",
      operation,
      runId: run.id,
      ...(resourceId ? { resourceId } : {}),
      decision,
      metadata: {
        extension: input.packageName,
        extensionVersion: input.packageVersion,
        ...(admission
          ? {
              admittedPackages: admission.admittedPackages,
              declarationDigest: admission.declarationDigest,
            }
          : {}),
        ...metadata,
      },
    }).catch(() => {});
  }

  /** The caller rule both calls share; the run's actor context, once admitted. */
  function admittedActor(call: "objects.read" | "objects.save"): ActorContext {
    if (input.cinatra.kind !== "agent") {
      throw new ExtensionToolRefusal(
        `extension_tool: ${call}: ${input.packageName} is no agent package — the objects port ` +
          `serves only an agent package's own step modules`,
      );
    }
    if (!input.actor) {
      throw new ExtensionToolRefusal(
        `extension_tool: ${call}: the run carries no actor context to read or save under`,
      );
    }
    return input.actor;
  }

  /** Is `row` of the bound run, of an ancestor of it, or a record of its starter that its inputs name? */
  async function readable(row: ExtensionObjectsPortRow): Promise<boolean> {
    if (!row.runId) return false;
    if (row.runId === run.id) return true;
    const bound = await readRun(run.id);
    if (!bound || bound.orgId !== run.orgId) return false;
    return (await isAncestor(bound, row.runId)) || (await namedByStarter(bound, row));
  }

  /** Is `runId` an ancestor of the bound run in the run's organisation? */
  async function isAncestor(bound: ExtensionObjectsPortRun, runId: string): Promise<boolean> {
    const seen = new Set<string>([run.id]);
    let next = bound.parentRunId ?? null;
    for (let hop = 0; hop < MAX_ANCESTOR_HOPS && next; hop++) {
      if (seen.has(next)) return false;
      seen.add(next);
      const ancestor = await readRun(next);
      if (!ancestor || ancestor.orgId !== run.orgId) return false;
      if (next === runId) return true;
      next = ancestor.parentRunId ?? null;
    }
    return false;
  }

  /**
   * Is `row` a record of the run that started the bound run, which the bound run's
   * inputs name (cinatra#6834)? Only the direct starter counts: not its own starter,
   * not its parents, and no other run it started.
   */
  async function namedByStarter(bound: ExtensionObjectsPortRun, row: ExtensionObjectsPortRow): Promise<boolean> {
    if (!row.runId || bound.startedByRunId !== row.runId) return false;
    if (!namesId(bound.inputParams, row.id)) return false;
    return (await readRun(row.runId))?.orgId === run.orgId;
  }

  async function read(request: Record<string, unknown>): Promise<unknown> {
    let objectId = "";
    let actor: ActorContext;
    try {
      actor = admittedActor("objects.read");
      const plain = toPlainData(request, "objects.read");
      if (!isPlainObject(plain)) {
        throw new ExtensionToolRefusal("extension_tool: objects.read: the request must be a plain object");
      }
      objectId = typeof plain.objectId === "string" ? plain.objectId : "";
      if (objectId.trim() === "") {
        throw new ExtensionToolRefusal(
          "extension_tool: objects.read: `objectId` must be a non-empty string",
        );
      }
    } catch (e) {
      await auditRow("objects_read", "denied", objectId || undefined, {
        reason: deniedReason(e),
      });
      throw e;
    }

    const row = await readObject(objectId, { orgId: run.orgId }, actor);
    if (!row || row.orgId !== run.orgId || !(await readable(row))) {
      // ONE sentence for a missing object, an object outside the lineage (also one of
      // the starter that the inputs do not name) and an
      // object of another organisation: no answer says whether it exists.
      await auditRow("objects_read", "denied", objectId, { reason: "not-in-lineage" });
      throw new ExtensionToolRefusal(
        `extension_tool: objects.read: ${objectId} is not an object of this run or of a run it ` +
          `descends from`,
      );
    }
    const bytes = Buffer.byteLength(JSON.stringify(row.data) ?? "", "utf8");
    if (bytes > EXTENSION_ARTIFACT_CONTENT_MAX_BYTES) {
      await auditRow("objects_read", "denied", objectId, { reason: "over-cap", bytes });
      throw new ExtensionToolRefusal(
        `extension_tool: objects.read: ${objectId} is larger than the ` +
          `${EXTENSION_ARTIFACT_CONTENT_MAX_BYTES}-byte cap`,
      );
    }
    await auditRow("objects_read", "allowed", objectId, { objectType: row.type });
    return { objectId: row.id, type: row.type, version: row.version, data: row.data };
  }

  /**
   * ONE RECORD BY ITS IDENTITY, from any run of the organisation (cinatra#6285).
   *
   * The caller names a type and the record's identity fields. The type must be
   * one the caller's own pinned declaration admits (the save's admission) and
   * one this process holds with an identity key. The id is the one
   * `objects_save` mints for that identity in the run's organisation, so a
   * record of another organisation is never named. The row is then read by the
   * host's own `objects_get`, under the actor the passthrough built for the run
   * (its org role and the run's scope ceiling included): nothing is answered
   * that `objects_get` would not answer that actor. A missing record and one the
   * actor may not read are refused in one sentence.
   */
  async function readByIdentity(request: Record<string, unknown>): Promise<unknown> {
    let type = "";
    let identity: Record<string, unknown>;
    let admission: ArtifactDependencyAdmission | undefined;
    let actor: ActorContext;
    try {
      admission = resolveArtifactDependencyAdmission({
        packageName: input.packageName,
        packageVersion: input.packageVersion,
        cinatra: input.cinatra,
        orgId: run.orgId,
        ...(deps.readClaims ? { readClaims: deps.readClaims } : {}),
      });
      actor = admittedActor("objects.read");
      if (!input.saveActor) {
        throw new ExtensionToolRefusal(
          "extension_tool: objects.read: the run carries no actor context to read under",
        );
      }
      const plain = toPlainData(request, "objects.read");
      if (!isPlainObject(plain)) {
        throw new ExtensionToolRefusal("extension_tool: objects.read: the request must be a plain object");
      }
      type = typeof plain.type === "string" ? plain.type : "";
      if (type.trim() === "") {
        throw new ExtensionToolRefusal("extension_tool: objects.read: `type` must be a non-empty string");
      }
      if (!isPlainObject(plain.identity)) {
        throw new ExtensionToolRefusal("extension_tool: objects.read: `identity` must be a plain object");
      }
      identity = plain.identity;
      // The identity is the type's own fields: a host-set key or a run marker
      // could name a record by a key the flow never saved it under.
      for (const [key, value] of Object.entries(identity)) {
        refuseIdentityKey(key);
        refuseNestedIdentityKeys(value, new Set<object>([identity]));
      }
      if (!admitsArtifactType(admission, type)) {
        throw new ExtensionToolRefusal(
          `extension_tool: objects.read: ${input.packageName} declares no artifact dependency that ` +
            `owns "${type}"`,
        );
      }
      const definition = resolveType(type);
      if (!definition) {
        throw new ExtensionToolRefusal(
          `extension_tool: objects.read: "${type}" is not a type this process holds`,
        );
      }
      if (typeof definition.identityKey !== "function") {
        throw new ExtensionToolRefusal(
          `extension_tool: objects.read: "${type}" declares no identity key, so no record can be read by its identity`,
        );
      }
    } catch (e) {
      await auditRow("objects_read", "denied", type || undefined, { reason: deniedReason(e) }, admission);
      throw e;
    }
    const objectId = await objectIdForIdentity(type, identity, run.orgId);
    if (typeof objectId !== "string" || objectId === "") {
      await auditRow("objects_read", "denied", type, { reason: "refused" }, admission);
      throw new ExtensionToolRefusal(
        `extension_tool: objects.read: the identity key of "${type}" gives these fields no identity`,
      );
    }
    const notFound = async () => {
      await auditRow("objects_read", "denied", objectId, { reason: "not-found", objectType: type }, admission);
      return new ExtensionToolRefusal(
        `extension_tool: objects.read: no object of the type "${type}" with this identity can be read in this organisation`,
      );
    };

    const handlers = await collectHandlers();
    const handler = handlers["objects_get"];
    if (typeof handler !== "function") {
      throw new Error("extension_tool: objects.read: the host's objects read is not registered");
    }
    // The actor the passthrough built for the run, with the bound run: the same
    // one a save of this run writes under, its org role and scope ceiling included.
    const getActor: PrimitiveActorContext & { runId: string } = { ...input.saveActor!, runId: run.id };
    let answer: unknown;
    try {
      answer = await withActorContext(actor, () =>
        (handler as GetHandler)({
          primitiveName: "objects_get",
          input: { objectId },
          actor: getActor,
          mode: "agentic",
        }),
      );
    } catch (e) {
      // A row the actor may not read is answered as a missing one (404-hidden).
      if (isAuthzRefusal(e)) throw await notFound();
      throw e;
    }
    const object = isPlainObject(answer) && isPlainObject(answer.object) ? answer.object : null;
    if (!object || object.id !== objectId || object.type !== type) throw await notFound();
    const bytes = Buffer.byteLength(JSON.stringify(object.data) ?? "", "utf8");
    if (bytes > EXTENSION_ARTIFACT_CONTENT_MAX_BYTES) {
      await auditRow("objects_read", "denied", objectId, { reason: "over-cap", bytes }, admission);
      throw new ExtensionToolRefusal(
        `extension_tool: objects.read: ${objectId} is larger than the ` +
          `${EXTENSION_ARTIFACT_CONTENT_MAX_BYTES}-byte cap`,
      );
    }
    await auditRow("objects_read", "allowed", objectId, { objectType: type, byIdentity: true }, admission);
    return { objectId, type, version: object.version, data: object.data };
  }

  /** The single save's checks of one record: (a) to (e) below. Throws the refusal, audited, or returns what (f) writes. */
  async function prepareSave(request: Record<string, unknown>): Promise<PreparedSave> {
    let type = "";
    let actor: ActorContext;
    let admission: ArtifactDependencyAdmission | undefined;
    let rawData: Record<string, unknown>;
    try {
      // (a) THE ADMISSION — the same one, and the same "admitted to NOBODY"
      // rule, the artifact reads use. Resolved first, so every save's audit
      // row names it, whatever refuses the save.
      admission = resolveArtifactDependencyAdmission({
        packageName: input.packageName,
        packageVersion: input.packageVersion,
        cinatra: input.cinatra,
        orgId: run.orgId,
        ...(deps.readClaims ? { readClaims: deps.readClaims } : {}),
      });
      actor = admittedActor("objects.save");
      const plain = toPlainData(request, "objects.save");
      if (!isPlainObject(plain)) {
        throw new ExtensionToolRefusal("extension_tool: objects.save: the request must be a plain object");
      }
      type = typeof plain.type === "string" ? plain.type : "";
      if (type.trim() === "") {
        throw new ExtensionToolRefusal("extension_tool: objects.save: `type` must be a non-empty string");
      }
      const data = plain.data;
      if (!isPlainObject(data)) {
        throw new ExtensionToolRefusal("extension_tool: objects.save: `data` must be a plain object");
      }

      if (!admitsArtifactType(admission, type)) {
        throw new ExtensionToolRefusal(
          `extension_tool: objects.save: ${input.packageName} declares no artifact dependency that ` +
            `owns "${type}"`,
        );
      }

      // (b) A type this process holds — the save would otherwise classify it
      // by a model, which may name another type.
      const definition = resolveType(type);
      if (!definition) {
        throw new ExtensionToolRefusal(
          `extension_tool: objects.save: "${type}" is not a type this process holds`,
        );
      }

      // (c) and (d) THE RUN IS BOUND, NOT PASSED.
      rawData = {};
      const seen = new Set<object>([data]);
      for (const [key, value] of Object.entries(data)) {
        refuseDataKey(key);
        if (isBoundRunMarker(value)) {
          rawData[key] = run.id;
          continue;
        }
        refuseNestedRunIdentity(value, seen);
        rawData[key] = value;
      }

      // (e) THE IDENTITY, on exactly the data the save will see.
      if (typeof definition.identityKey !== "function") {
        throw new ExtensionToolRefusal(
          `extension_tool: objects.save: "${type}" declares no identity key, so a saved record ` +
            `could not be told apart from its retry`,
        );
      }
      let key: unknown;
      try {
        key = definition.identityKey({ ...rawData, cinatraAgentRunId: run.id });
      } catch {
        key = null;
      }
      if (typeof key !== "string" || key.trim() === "") {
        throw new ExtensionToolRefusal(
          `extension_tool: objects.save: the identity key of "${type}" gives this record no identity`,
        );
      }
    } catch (e) {
      await auditRow(
        "objects_save",
        "denied",
        type || undefined,
        { reason: deniedReason(e) },
        admission,
      );
      throw e;
    }
    return { type, actor, admission, rawData };
  }

  /** The single save's write of one checked record: (f) below. */
  async function commitSave(prepared: PreparedSave): Promise<SavedObject> {
    const { type, actor, admission, rawData } = prepared;
    // (f) THE SAVE — the generic branch's own handler, under the run's actor
    // with the bound run; whatever it throws reaches the module unchanged.
    const handlers = await collectHandlers();
    const handler = handlers["objects_save"];
    if (typeof handler !== "function") {
      throw new Error("extension_tool: objects.save: the host's objects save is not registered");
    }
    // With `saveActor`, the handler gets the actor the passthrough built for
    // `objects_save` (its org role and OBO ceiling included), with the bound run.
    const handlerActor: PrimitiveActorContext & { runId: string } = input.saveActor
      ? { ...input.saveActor, runId: run.id }
      : {
          actorType: actor.principalType === "HumanUser" ? "human" : "system",
          userId: actor.principalType === "HumanUser" ? actor.principalId : undefined,
          source: "a2a",
          orgId: actor.organizationId,
          platformRole: actor.platformRole,
          runId: run.id,
        };
    await auditRow("objects_save", "allowed", type, {}, admission);
    const result = await withActorContext(actor, () =>
      (handler as SaveHandler)({
        primitiveName: "objects_save",
        input: { typeHint: type, rawData },
        actor: handlerActor,
        mode: "agentic",
      }),
    );
    const saved = isPlainObject(result) ? result : {};
    return { objectId: saved.objectId, type: saved.type, isNew: saved.isNew };
  }

  async function save(request: Record<string, unknown>): Promise<unknown> {
    return commitSave(await prepareSave(request));
  }

  return { read, readByIdentity, save, prepareSave, commitSave };
}

/**
 * Create the objects port for one call of a declared module, bound to the run.
 * Creating it reads nothing; each call reads what it needs.
 */
export function createExtensionObjectsPort(
  input: ExtensionObjectsPortInput,
  deps: ExtensionObjectsPortDeps = {},
): ExtensionToolObjectsPort {
  const { read, save } = buildExtensionObjectsPort(input, deps);
  return { read, save };
}

/**
 * The read of one record by its identity for a flow step (cinatra#6285),
 * bound to the run as `createExtensionObjectsPort` binds the port. It needs
 * `saveActor`, the actor the passthrough built for the run; without it the read
 * is refused, never made under a wider actor.
 */
export function readExtensionObjectByIdentity(
  input: ExtensionObjectsPortInput,
  request: Record<string, unknown>,
  deps: ExtensionObjectsPortDeps = {},
): Promise<unknown> {
  return buildExtensionObjectsPort(input, deps).readByIdentity(request);
}

/** The most records one `objects_save_many` call takes. */
export const EXTENSION_OBJECTS_SAVE_MANY_MAX_ITEMS = 100;

/** A write of `objects_save_many` failed after every record passed the checks. */
export class ExtensionObjectsSaveManyWriteFailure extends Error {
  constructor(
    /** The record whose write failed. */
    readonly index: number,
    /** The records written before it, in order: they stay written. */
    readonly saved: readonly SavedObject[],
    /** What the single save's write threw. */
    readonly failure: unknown,
  ) {
    super(`objects_save_many: the write of item ${index} failed`);
    this.name = "ExtensionObjectsSaveManyWriteFailure";
  }
}

/**
 * MANY RECORDS OF ONE TYPE FOR A FLOW STEP (cinatra#5668): the single save,
 * once per record, with nothing of its own. Every record first passes the
 * single save's checks (`prepareSave`), in order; the first refusal refuses
 * the call, naming the item, and nothing is written. Then each record is
 * written by the single save's write (`commitSave`), in order, under
 * `saveActor`, the actor the passthrough built for `objects_save`.
 *
 * There is no transaction across records: each write is the host save's own.
 * A write that fails leaves the records before it written, and the failure
 * names them. A later record with the identity of an earlier one updates it,
 * exactly as two single saves would.
 */
export function createExtensionObjectsSaveMany(
  input: ExtensionObjectsPortInput & { saveActor: PrimitiveActorContext },
  deps: ExtensionObjectsPortDeps = {},
): (request: { type: unknown; items: unknown }) => Promise<{ type: string; saved: SavedObject[] }> {
  const port = buildExtensionObjectsPort(input, deps);
  return async ({ type, items }) => {
    if (!Array.isArray(items) || items.length < 1 || items.length > EXTENSION_OBJECTS_SAVE_MANY_MAX_ITEMS) {
      throw new ExtensionToolRefusal(
        `objects_save_many: \`items\` must be a list of 1 to ${EXTENSION_OBJECTS_SAVE_MANY_MAX_ITEMS} records`,
      );
    }
    const prepared: PreparedSave[] = [];
    for (let i = 0; i < items.length; i++) {
      try {
        prepared.push(await port.prepareSave({ type, data: items[i] }));
      } catch (e) {
        if (e instanceof ExtensionToolRefusal) {
          throw new ExtensionToolRefusal(`objects_save_many: item ${i}: ${e.message}`);
        }
        throw e;
      }
    }
    const saved: SavedObject[] = [];
    for (let i = 0; i < prepared.length; i++) {
      try {
        saved.push(await port.commitSave(prepared[i]!));
      } catch (e) {
        throw new ExtensionObjectsSaveManyWriteFailure(i, [...saved], e);
      }
    }
    return { type: prepared[0]!.type, saved };
  };
}
