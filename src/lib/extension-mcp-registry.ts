import "server-only";

// Host-owned registry of MCP tools an extension registers via `ctx.mcp.registerTool`
// (the `mcp` host port). EMPTY by default — no extension registers a tool unless
// it opts in (grants "mcp" + calls registerTool in register(ctx)). The MCP server
// build (`registerAllCapabilities`) replays this registry AFTER the static
// modules, skipping any tool name a static module already claimed. So with an
// empty registry the replay is a no-op and the existing chat/agent MCP tool set
// is byte-for-byte unchanged.
//
// CROSS-COMPILATION SINGLETON: Next.js 16 builds separate bundler compilations
// (instrumentation / route / RSC), each with its own module cache. The loader
// registers tools at boot (instrumentation compilation); the MCP route reads them
// at request time (route compilation) — so the registry MUST be a true
// per-process singleton, anchored on a namespaced+versioned `Symbol.for(...)` key
// (same pattern as the email/social connector registries).

import { AsyncLocalStorage } from "node:async_hooks";

import { z } from "zod";
import type { ExtensionToolRecordsDeclaration } from "@cinatra-ai/sdk-extensions";
import type { HostMcpToolRegistration, DelegatedChatToolClass } from "@cinatra-ai/sdk-extensions";
import type { McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import type { LoadedExtensionIdentity } from "@/lib/extension-capabilities-registry";
import { resolveVersionKeyedMcpTools } from "@/lib/extension-version-keyed-serving";
import {
  clampDelegatedChatClassToMarkings,
  normalizeDelegatedChatToolClass,
} from "@cinatra-ai/mcp-server/delegated-chat-tool-policy";
import {
  CapabilityPlanRecorder,
  HOST_PRIMITIVE_OWNER_PACKAGE,
  HOST_PRIMITIVE_RELEASE_VERSION,
  primitiveProvenanceStamp,
  type CapabilityPlan,
  type HostPrimitiveIdentity,
  type PlannedPrimitive,
  type PrimitiveDispatchTarget,
} from "@cinatra-ai/mcp-server/capability-plan";

export type RegisteredExtensionMcpTool = HostMcpToolRegistration & {
  packageName: string;
  /**
   * The EXACT version of the record whose `register(ctx)` produced this
   * registration (cinatra#2817 slice 1), or `null` for a legacy/dev context
   * that carries no record version.
   *
   * `null` is NOT a neutral value downstream: version-bound admission cannot
   * match an unversioned identity, so an unversioned registration is refused on
   * the delegated-chat perimeter. That is the correct fail-closed reading — a
   * primitive whose version the host cannot state is a primitive the host
   * cannot have reviewed.
   *
   * It is `null` too for the copy of a package that is part of the image
   * (cinatra#6880), also when that copy carries a loaded identity: this field
   * names an INSTALLED version, and an install of the same version can be
   * loaded beside the copy. The version of the copy is its identity's.
   */
  resolvedVersion: string | null;
  /**
   * cinatra#3745: the loaded identity the host's loader stamped for the attempt
   * whose `register(ctx)` produced this registration, or `null` when it stamped
   * none. Written by the host after the extension's own fields, so a
   * registration can never name one itself. It travels with the handler, so an
   * outward call checks and records the identity of the bytes that run.
   */
  loadedIdentity?: LoadedExtensionIdentity | null;
};

/** The markings of a tool, each read once by name, as the host keeps them. */
function takeMarkings(stated: HostMcpToolRegistration["annotations"]): HostMcpToolRegistration["annotations"] {
  if (!stated || typeof stated !== "object") return stated;
  // A marking that cannot be read counts as not stated, as every reader of a marking takes it.
  const names = ["title", "readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;
  const markings = Object.fromEntries(names.map((name) => [name, readField(stated, name)]));
  return Object.freeze(Object.fromEntries(Object.entries(markings).filter(([, value]) => value !== undefined)));
}

/** A `records` declaration as the host uses it, or why it uses none. */
function takeRecords(
  tool: HostMcpToolRegistration,
  markings: HostMcpToolRegistration["annotations"],
): { records: ExtensionToolRecordsDeclaration | null; unusable: string | null } {
  try {
    const stated: unknown = tool.records;
    if (stated === undefined) return { records: null, unusable: null };
    const { typeId, resultField } = (typeof stated === "object" && stated !== null ? stated : {}) as Record<string, unknown>;
    if (typeof typeId !== "string" || !typeId || typeof resultField !== "string" || !resultField) {
      return { records: null, unusable: "it names no `typeId` and `resultField`" };
    }
    // A tool that states records writes, and this one says it only reads.
    if (markings?.readOnlyHint === true) return { records: null, unusable: "the tool is marked readOnlyHint" };
    return { records: Object.freeze({ typeId, resultField }), unusable: null };
  } catch {
    return { records: null, unusable: "it cannot be read" };
  }
}

/**
 * What the host takes of a registration: each declared field, read once by name from the
 * object as it was given, so that a field an accessor or a prototype holds counts like an own
 * one. The markings and `records` are copied. The values of the other fields, `inputSchema`
 * and `outward` among them, are kept as they are: an object is kept by reference, and a change
 * inside it shows. The handler stays bound to the object given. A `records` declaration the
 * host cannot use is left out, never refused.
 */
export function takeToolRegistration(tool: HostMcpToolRegistration): {
  registration: HostMcpToolRegistration;
  records: ExtensionToolRecordsDeclaration | null;
  unusable: string | null;
} {
  const given = (tool ?? {}) as HostMcpToolRegistration;
  const { name, description, inputSchema, handler, delegatedChat, outward, annotations } = given;
  // Two fields the SDK type does not name, which the host reads off a stored entry.
  const { passthroughStep, access } = given as { passthroughStep?: unknown; access?: unknown };
  const markings = takeMarkings(annotations);
  const { records, unusable } = takeRecords(given, markings);
  const fields = { name, description, inputSchema, delegatedChat, outward, annotations: markings, records: records ?? undefined, passthroughStep, access };
  const registration = {
    ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
    handler: typeof handler === "function" ? handler.bind(given) : handler,
  } as HostMcpToolRegistration;
  return { registration, records, unusable };
}

class ExtensionMcpRegistryImpl {
  private entries: Map<string, RegisteredExtensionMcpTool> = new Map();

  register(
    packageName: string,
    tool: HostMcpToolRegistration,
    options?: { resolvedVersion?: string | null; loadedIdentity?: LoadedExtensionIdentity | null; installId?: string | null; imageCode?: boolean; declaredDependencies?: unknown },
  ): void {
    // Every value below is the one this reading took; the object given is not read again.
    const { registration, records, unusable } = takeToolRegistration(tool);
    const { name, handler } = registration;
    // Once per registration. It names the extension and the tool and nothing a call returned.
    if (unusable) {
      console.warn(`[tool-records] ${packageName}: tool "${name}" states records the host does not use, so none are stored: ${unusable}`);
    }
    if (!name || typeof name !== "string") {
      throw new Error(`[extensionMcpRegistry] ${packageName} registered an MCP tool with no name`);
    }
    if (typeof handler !== "function") {
      throw new Error(`[extensionMcpRegistry] ${packageName} MCP tool "${name}" has no handler`);
    }
    const existing = this.entries.get(name);
    if (existing && existing.packageName !== packageName) {
      console.warn(
        `[extensionMcpRegistry] tool "${name}" re-registered by ${packageName} (was ${existing.packageName})`,
      );
    }
    // STRUCTURAL VALIDATION of the delegated-chat declaration (cinatra#2771)
    // at the registry boundary, so a malformed value can never propagate into
    // versioned discovery, the replay, or a call-time lookup. Normalizing here
    // rather than at each reader means every consumer sees either a valid
    // class or `undefined` (undeclared). A present-but-unreadable value
    // normalizes to `"none"` — fail-closed in the NARROWING direction; it is
    // never re-read as "undeclared", which is neutral and would widen.
    //
    // Note this is validation ONLY. The declaration is not authorization: what
    // an extension declares here still cannot admit a name the delegated-chat
    // policy refuses.
    //
    // cinatra#5365: the class is also never looser than the tool's markings
    // (`clampDelegatedChatClassToMarkings`): a tool not marked read-only that
    // declares `read` or `discovery` is taken as `dispatch`. Every reader (the
    // install's admission writer, the replay and its plan, the boundary) reads
    // this one value, so they agree.
    this.entries.set(name, {
      ...registration,
      ...(records ? { handler: storingHandler({ packageName, packageVersion: options?.resolvedVersion ?? null, installId: options?.installId ?? null, imageCode: options?.imageCode === true, declaredDependencies: options?.declaredDependencies }, records, handler) } : {}),
      packageName,
      resolvedVersion: options?.resolvedVersion ?? null,
      loadedIdentity: options?.loadedIdentity ?? null,
      delegatedChat: clampDelegatedChatClassToMarkings(normalizeDelegatedChatToolClass(registration.delegatedChat), registration),
    });
  }

  listAll(): readonly RegisteredExtensionMcpTool[] {
    return Array.from(this.entries.values());
  }

  /**
   * Remove every tool a package registered (uninstall/teardown). Returns the
   * removed tool names. Without this, an uninstalled extension's MCP tools
   * persisted in this memory-only registry until process restart — a split-brain
   * hole: the tool stayed listable + invocable and kept shadow-allowing in the
   * authz effective-set after the extension was gone.
   */
  removeByPackage(packageName: string): string[] {
    const removed: string[] = [];
    for (const [name, tool] of this.entries) {
      if (tool.packageName === packageName) {
        this.entries.delete(name);
        removed.push(name);
      }
    }
    return removed;
  }

  size(): number {
    return this.entries.size;
  }

  /** @internal Only for tests. */
  _clearForTests(): void {
    this.entries.clear();
  }
}

/** The handler of a tool that states records: the call first, then the host stores what the result holds. */
function storingHandler(
  caller: { packageName: string; packageVersion: string | null; installId: string | null; imageCode: boolean; declaredDependencies?: unknown },
  records: ExtensionToolRecordsDeclaration,
  handler: HostMcpToolRegistration["handler"],
): HostMcpToolRegistration["handler"] {
  return async (input) => {
    const result = await handler(input);
    const taken = await takeToolResult(result);
    if (!taken) {
      console.warn(`[tool-records] ${caller.packageName}: no record of "${records.typeId}" stored: the result cannot be read as plain data`);
      return result;
    }
    // The call has succeeded: the storing reports what fails and throws nothing.
    await storeToolResultRecords(caller, records, taken.value);
    return taken.value;
  };
}

/**
 * The one reading of a result whose records the host stores, taken where the host receives it:
 * what is stored, answered and sent on is this plain copy alone, so that an accessor, a proxy or
 * a `toJSON` that answers differently the next time cannot make them differ. It holds what the
 * transport would send of the result. An error answer keeps its mark and its readable words,
 * which a prototype may hold. Null where no copy can be taken: the result goes on as it is and
 * nothing of it is stored.
 */
async function takeToolResult(result: unknown): Promise<{ value: unknown } | null> {
  if (typeof result !== "object" || result === null) return { value: result };
  try {
    const flagged = (result as { isError?: unknown }).isError === true;
    if (flagged) {
      const { readableTexts } = await import("@/lib/extension-edge-bound-serving");
      const words = readableTexts(result);
      if (words.length > 0) {
        return { value: { isError: true, content: words.map((text) => ({ type: "text", text })) } };
      }
    }
    const text: string | undefined = JSON.stringify(result);
    const copy: unknown = text === undefined ? undefined : JSON.parse(text);
    // A mark without words is read off the data by the host's own callers (a confirmed call, a held
    // run call), so the copy states it also where the object held it on a prototype.
    return { value: flagged ? { ...(isRecord(copy) ? copy : {}), isError: true } : copy };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// THE RECORDS A TOOL'S RESULT STATES. A registration may name an object type and
// the field of its result that holds the record or records. After a call that
// succeeded, the host stores them as the own, private record of the person who made
// the call: only for a person's own call in an organisation they are a member of at
// the save, outside an agent run, only for an install that serves that organisation,
// and only for a type that an artifact package the registrant declares as a dependency
// owns and defines, on a record the type gives an identity. A save that fails or is
// refused is reported and never fails the call.
//
// Limits: a record's identity is its key alone, so where another scope holds the key the
// save is refused and nothing is stored; and a package removed between these checks and
// the save is not held.
//
// Nothing in this section names a package, a type or a tool. It is a section of this
// module and not one of its own: the route graph of the chat page has no room for
// another module. What it needs is loaded at the call.
// ---------------------------------------------------------------------------

type RecordsCaller = {
  packageName: string;
  packageVersion: string | null;
  installId: string | null;
  imageCode: boolean;
  /** The manifest's dependencies of the code that registered, where a loader read them. */
  declaredDependencies?: unknown;
};

/** The identity the held definition gives the record, or null: also when it defines none or refuses it. */
function ownIdentity(held: import("@cinatra-ai/objects/registry").HeldObjectType | null, record: unknown): string | null {
  try {
    return held?.definition.identityKey?.(record as never)?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * The install record of the code that registered the tool, and no other: the row the loader
 * named, or for code of the host image the package's image anchor. It has to be live, to serve the
 * organisation of the caller and to be of the version of that code: the registered one, or for image code the one the image holds.
 */
async function registeringInstall(caller: RecordsCaller, orgId: string) {
  const { readInstalledExtensionInOneReading, readInstalledExtensionsByPackageName } =
    await import("@cinatra-ai/extensions/canonical-store");
  const { isStaticBundleAnchorSource } = await import("@cinatra-ai/extensions/static-bundle-anchor");
  const { installServesOrg } = await import("@cinatra-ai/extensions/canonical-types");
  if (caller.installId) {
    const row = await readInstalledExtensionInOneReading(caller.installId);
    return row?.packageName === caller.packageName && installServesOrg(row.organizationId, orgId) && isLive(row) && sourceVersion(row) === caller.packageVersion
      ? row
      : null;
  }
  if (!caller.imageCode) return null;
  const { STATIC_EXTENSION_RECORDS } = await import("@/lib/generated/extensions.server");
  const image = STATIC_EXTENSION_RECORDS.find((r) => r.packageName === caller.packageName);
  const rows = await readInstalledExtensionsByPackageName(caller.packageName);
  const anchor = rows.find(
    (row) =>
      row.organizationId === null &&
      isStaticBundleAnchorSource(row.source) &&
      row.source.version === image?.version &&
      isLive(row),
  );
  // The code that runs is the image's, so its declaration says what it depends on:
  // the record keeps the dependencies it was first written with.
  return anchor ? { ...anchor, dependencies: image?.dependencies ?? [] } : null;
}

/**
 * The version the loader hands a registration: what the row's source names, or none, as for
 * a repository or an archive install. The `version` column is not asked: it can stay behind an
 * update in place, and holds a floor where the source names no version.
 */
function sourceVersion(row: { source?: unknown }): string | null {
  const named = (row.source as { version?: unknown } | null | undefined)?.version;
  return typeof named === "string" ? named : null;
}

const isLive = (row: { status: string }) => row.status === "active" || row.status === "locked";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The person whose own call this is, or why there is none. Only a call that is
 * positively that counts: the person of a session or of their own token, as the
 * transport states it, or the person of a chat turn. A call of an agent run does not.
 */
async function callingPerson(): Promise<{ userId: string; orgId: string } | string> {
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  const frame = mcpRequestContextStorage.getStore();
  if (!frame) return NO_PERSON;
  if (frame.runId || frame.runAttempt || frame.oboCeiling || frame.delegatedActor?.delegation === "agent_run") {
    return "a call of an agent run is not stored";
  }
  if (frame.a2aActorContext) return NO_PERSON;
  const chat = frame.delegatedActor?.delegation === "chat" ? frame.delegatedActor : null;
  const userId = chat ? chat.userId : frame.personOfCall?.userId;
  const orgId = chat ? chat.orgId : frame.personOfCall?.organizationId;
  return userId && orgId ? { userId, orgId } : NO_PERSON;
}
const NO_PERSON = "the call names no person whose record it would be";

/** The code of a failure and nothing else of it: a message can repeat a part of a record. */
function failureCode(err: unknown): string {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code) ? code : "UNKNOWN";
}

async function storeToolResultRecords(
  caller: RecordsCaller,
  declaration: ExtensionToolRecordsDeclaration,
  result: unknown,
): Promise<void> {
  const report = (why: string) =>
    console.warn(`[tool-records] ${caller.packageName}: no record of "${declaration.typeId}" stored: ${why}`);
  try {
    const { wrapExtensionToolResult } = await import("@/lib/extension-edge-bound-serving");
    // What the transport answers as an error is a failed call, and nothing else is.
    if (!isRecord(result) || wrapExtensionToolResult(result).isError) return;
    const held = result[declaration.resultField];
    if (held === undefined || held === null) return;
    const entries = Array.isArray(held) ? held : [held];
    const records = entries.filter(isRecord);
    if (records.length < entries.length) report(`${entries.length - records.length} of its entries are no record`);
    if (records.length === 0) return;
    const person = await callingPerson();
    if (typeof person === "string") {
      report(person);
      return;
    }
    const { userId, orgId } = person;

    const { createSessionObjectsClient, withAdmittedDefinition } = await import("@cinatra-ai/objects");
    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    const { admitsArtifactType, resolveArtifactDependencyAdmission } = await import("@/lib/artifacts/extension-artifact-admission");
    const { ensureArtifactTypesRegisteredWithStore } = await import("@/lib/artifacts/ensure-artifact-registry");
    const { POLICY_VERSION } = await import("@/lib/authz/actor-context");
    await ensureArtifactTypesRegisteredWithStore();
    const { resolveActorGrantsForUserInOrg } = await import("@/lib/auth-session");
    const { betterAuthDb } = await import("@/lib/better-auth-db");
    // A type can be registered again, also unchanged, while the lookups run. The save then
    // writes nothing; the record is asked for once more, from the registration that stands.
    for (let at = 0, again = false; at < records.length; at += again ? 0 : 1) {
      const stated = records[at];
      const retried = again;
      again = false;
      let held: ReturnType<typeof objectTypeRegistry.hold> = null;
      // What belongs to one record is in its own try: a lookup that fails drops that record only.
      try {
        // Installation and membership as they are now, asked again for every record.
        const install = await registeringInstall(caller, orgId);
        if (!install) {
          report("the registration has no live install record of its version");
          return;
        }
        // One package has to define the type here and hold its claim: the admission is
        // asked with that package's dependency alone.
        // The type is read once: this copy is what is admitted, asked for the identity and saved by.
        held = objectTypeRegistry.hold(declaration.typeId);
        const definer = held?.definer ?? null;
        // Both have to name it: the record as it stands, and the manifest of the very code
        // that registered. A record in the middle of an update can hold another version's.
        const declared = caller.installId ? caller.declaredDependencies : install.dependencies;
        const byCode = Array.isArray(declared) &&
          declared.some((edge) => edge?.kind === "artifact" && edge.packageName === definer);
        const admission = resolveArtifactDependencyAdmission({
          packageName: caller.packageName,
          packageVersion: caller.packageVersion,
          cinatra: { dependencies: byCode ? install.dependencies.filter((edge) => edge.packageName === definer) : [] },
          orgId,
        });
        if (!admitsArtifactType(admission, declaration.typeId)) {
          report(`${caller.packageName} declares no artifact dependency that both owns and defines this type`);
          return;
        }
        // One plain copy is both checked and saved: what a copy drops cannot name the row.
        const record = JSON.parse(JSON.stringify(stated)) as Record<string, unknown>;
        // The type has to give it: an external id alone is not enough. The save names the row by one first.
        if (!held || !ownIdentity(held, record)) {
          report("the type gives this record no identity, so a repeated call could not be told apart");
          continue;
        }
        // Read on the database itself, so that nothing comes from the cache of the request.
        const { orgRole } = await resolveActorGrantsForUserInOrg(userId, orgId, betterAuthDb);
        if (!orgRole) {
          report("the caller is no member of the organisation");
          return;
        }
        const client = createSessionObjectsClient({
          principalType: "HumanUser",
          principalId: userId,
          organizationId: orgId,
          orgRole,
          authSource: "worker",
          policyVersion: POLICY_VERSION,
        });
        await withAdmittedDefinition(held, () => client.save({
          typeHint: declaration.typeId,
          rawData: record,
          // Stated on every save: a record that now has a wider scope is not written again.
          ownerLevel: "user",
          ownerId: userId,
          visibility: "private",
          // No project of the request may open the record to that project's members.
          projectId: null,
        }));
      } catch (err) {
        again = !retried && held !== null && objectTypeRegistry.registrationOf(declaration.typeId) !== held.registration;
        if (!again) report(`code ${failureCode(err)}`);
      }
    }
  } catch (err) {
    report(`code ${failureCode(err)}`);
  }
}

const EXTENSION_MCP_REGISTRY_KEY = Symbol.for("@cinatra-ai/host:extension-mcp-registry/v1");
type RegistryHolder = { [k: symbol]: ExtensionMcpRegistryImpl | undefined };
const _holder = globalThis as unknown as RegistryHolder;
export const extensionMcpRegistry: ExtensionMcpRegistryImpl =
  _holder[EXTENSION_MCP_REGISTRY_KEY] ??
  (_holder[EXTENSION_MCP_REGISTRY_KEY] = new ExtensionMcpRegistryImpl());

export function registerExtensionMcpTool(
  packageName: string,
  tool: HostMcpToolRegistration,
  options?: { resolvedVersion?: string | null; loadedIdentity?: LoadedExtensionIdentity | null; installId?: string | null; imageCode?: boolean; declaredDependencies?: unknown },
): void {
  extensionMcpRegistry.register(packageName, tool, options);
}

export function listExtensionMcpTools(): readonly RegisteredExtensionMcpTool[] {
  return extensionMcpRegistry.listAll();
}

/**
 * A REDACTED diagnostic snapshot of the registered extension MCP tools — tool name
 * + owning packageName ONLY, never the handler. For the operator control-plane
 * endpoint, so the aggregator never has to carry handler-bearing registry entries.
 */
export function snapshotExtensionMcpTools(): { name: string; packageName: string }[] {
  return extensionMcpRegistry.listAll().map((t) => ({ name: t.name, packageName: t.packageName }));
}

/**
 * Teardown an uninstalled extension's MCP tools: drop them from the registry AND
 * from the authz effective-set, so the tool is no longer listable, invocable, or
 * shadow-allowed the moment the extension is gone (no restart needed). Returns
 * the removed tool names. Safe no-op for a package that registered nothing.
 */
export function removeExtensionMcpToolsForPackage(packageName: string): string[] {
  const removed = extensionMcpRegistry.removeByPackage(packageName);
  const eff = _effHolder[EFFECTIVE_KEY];
  if (eff) {
    for (const [name, pkg] of eff) {
      if (pkg === packageName) eff.delete(name);
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// EFFECTIVE set — the tool names the MCP-server build (`registerAllCapabilities`)
// ACTUALLY replayed into the server, EXCLUDING names skipped due to a static or
// reserved host-tool collision. The authz boundary consults THIS (not raw
// registry membership) so an extension cannot unlock a host tool (e.g. an
// unclassified built-in like `system_screen_lookup`) by registering its name —
// such a registration is skipped by the replay and never becomes "effective".
// globalThis-anchored (same cross-compilation reason as the registry).
//
// MERGE semantics (cinatra#1392 S8): server builds are per-request AND now
// per-CALLER (the discovery union registers a retained versioned-only name only
// for its edge-bound dependent), so a replace-on-build would let two concurrent
// builds erase each other's entries between a tool's registration and its
// boundary check. `markEffectiveExtensionMcpTools` therefore UPSERTS the
// build's names; removal stays lifecycle-driven (`removeExtensionMcpToolsFor-
// Package` at the capability-teardown chokepoint, which also clears the
// version-keyed retention in lockstep — so a retired package's names leave
// the effective set exactly when they stop being servable).
const EFFECTIVE_KEY = Symbol.for("@cinatra-ai/host:extension-mcp-effective/v1");
type EffectiveHolder = { [k: symbol]: Map<string, string> | undefined };
const _effHolder = globalThis as unknown as EffectiveHolder;

/** Record (upsert) the extension tools a server build effectively registered. */
export function markEffectiveExtensionMcpTools(tools: ReadonlyArray<{ name: string; packageName: string }>): void {
  const m = _effHolder[EFFECTIVE_KEY] ?? (_effHolder[EFFECTIVE_KEY] = new Map<string, string>());
  for (const t of tools) m.set(t.name, t.packageName);
}

/**
 * Remove effective entries for extension tools a server build SKIPPED because
 * their name is claimed by a host/platform registration (codex S8 round-0 #4:
 * with merge semantics a stale entry would otherwise outlive the collision and
 * let the boundary synthesize authorization for the HOST handler now serving
 * that name — the exact escalation the effective set exists to prevent).
 * Collisions are caller-INDEPENDENT (the platform/reserved name set does not
 * vary per caller), so deleting here cannot erase a concurrent build's
 * legitimately-registered entry. Scoped by package: the entry is dropped only
 * while it still attributes the name to the SKIPPED tool's package.
 */
export function unmarkEffectiveExtensionMcpToolCollisions(
  skipped: ReadonlyArray<{ name: string; packageName: string }>,
): void {
  const m = _effHolder[EFFECTIVE_KEY];
  if (!m) return;
  for (const t of skipped) {
    if (m.get(t.name) === t.packageName) m.delete(t.name);
  }
}

/** The owning package if `name` is an EFFECTIVELY-registered extension tool, else undefined. */
export function getEffectiveExtensionMcpTool(name: string): { packageName: string } | undefined {
  const pkg = _effHolder[EFFECTIVE_KEY]?.get(name);
  return pkg ? { packageName: pkg } : undefined;
}

// ---------------------------------------------------------------------------
// THE ACCESS CLASS OF AN EXTENSION TOOL (cinatra#5365). A tool an extension
// registers through `ctx.mcp.registerTool` is in no host table, so the boundary
// takes its class from the registration itself, and core names no extension
// tool to classify it:
//
//   - its MCP markings: `annotations.readOnlyHint: true` gives `read`; any other
//     value, an absent or an unreadable marking gives `execute`;
//   - a class the registration declares in `access` (`read`, `list`, `execute`
//     or `admin`) is taken only when it is not looser than its markings:
//     `list` and `read` only on a read-only-marked tool (`list` for a tool that
//     enumerates), `execute` and `admin` always. A looser or unreadable value
//     is ignored and the markings decide.
// ---------------------------------------------------------------------------

export type ExtensionToolAccessClass = "read" | "list" | "execute" | "admin";

const ACCESS_RANK: Record<ExtensionToolAccessClass, number> = { read: 0, list: 0, execute: 1, admin: 2 };

function readField(value: unknown, key: string): unknown {
  try {
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  } catch {
    return undefined;
  }
}

/** The access class of one registration, from its markings and its declared class. Total: never throws. */
export function deriveExtensionToolAccessClass(registration: unknown): ExtensionToolAccessClass {
  const marked: ExtensionToolAccessClass =
    readField(readField(registration, "annotations"), "readOnlyHint") === true ? "read" : "execute";
  const declared = readField(registration, "access");
  if (typeof declared !== "string" || !Object.hasOwn(ACCESS_RANK, declared)) return marked;
  const declaredClass = declared as ExtensionToolAccessClass;
  return ACCESS_RANK[declaredClass] >= ACCESS_RANK[marked] ? declaredClass : marked;
}

/** Where a call of an extension tool goes, as its planned entry resolved it (the plan's dispatch target). */
export type ExtensionToolTarget = Readonly<{ kind: string; packageName: string; version: string }>;

/**
 * Every registration `packageName` holds at exactly `version`: the default
 * registry's entries registered at that version, and the tools a side-by-side
 * (non-default) activation of that version retained (`extension-version-keyed-
 * serving`). A version is kept in one of the two; a name in both is read off
 * the default registry.
 */
function registrationsAtVersion(packageName: string, version: string): HostMcpToolRegistration[] {
  const out = new Map<string, HostMcpToolRegistration>();
  for (const tool of extensionMcpRegistry.listAll()) {
    if (tool.packageName === packageName && tool.resolvedVersion === version) out.set(tool.name, tool);
  }
  const retained = resolveVersionKeyedMcpTools(packageName, version);
  if (retained.kind === "serve") {
    for (const tool of retained.value) if (!out.has(tool.name)) out.set(tool.name, tool);
  }
  return [...out.values()];
}

/**
 * The registration a call of tool `name` of `packageName` runs (cinatra#5365):
 * - with no target, the default registry's entry (the default version);
 * - for a target of the default version, that same entry;
 * - for a target of another, side-by-side version, the registration of exactly
 *   that version (the retained one);
 * - nothing for a target of another package or of the host.
 */
export function extensionToolRegistrationFor(
  name: string,
  packageName: string,
  target?: ExtensionToolTarget | null,
): HostMcpToolRegistration | undefined {
  if (target && (target.packageName !== packageName || target.kind === "host")) return undefined;
  if (!target || target.kind === "extension-default") {
    return extensionMcpRegistry.listAll().find((t) => t.name === name && t.packageName === packageName);
  }
  return registrationsAtVersion(packageName, target.version).find((t) => t.name === name);
}

/**
 * The access class of the EFFECTIVE extension tool `name` owned by
 * `packageName`, read off the registration the call runs
 * (`extensionToolRegistrationFor`). `execute` when there is no such
 * registration (the class every extension tool had before its markings were read).
 */
export function effectiveExtensionToolAccessClass(
  name: string,
  packageName: string,
  target?: ExtensionToolTarget | null,
): ExtensionToolAccessClass {
  const registration = extensionToolRegistrationFor(name, packageName, target);
  return registration ? deriveExtensionToolAccessClass(registration) : "execute";
}

/**
 * The chat class of one extension tool registration (cinatra#5365): its
 * declared class, normalized, and never looser than its markings
 * (`clampDelegatedChatClassToMarkings`: a tool not marked read-only that
 * declares `read` or `discovery` is `dispatch`). The install's admission writer
 * and the delegated-chat boundary both read it, so the admitted class and the
 * class the call is decided under are the same.
 */
export function extensionToolChatClass(registration: unknown): DelegatedChatToolClass | undefined {
  let raw: unknown;
  try {
    raw = (registration as { delegatedChat?: unknown } | null | undefined)?.delegatedChat;
  } catch {
    return "none";
  }
  return clampDelegatedChatClassToMarkings(normalizeDelegatedChatToolClass(raw), registration);
}

/**
 * The chat declarations of the tools one installed package version registered:
 * every tool of `packageName` registered at exactly `resolvedVersion`, as the
 * default version or as a side-by-side one, that declares a chat class (`read`,
 * `discovery` or `dispatch`), at the class `extensionToolChatClass` gives (never
 * looser than its markings), with whether it is marked read-only. A tool without
 * a declared chat class, one that declines chat (`none`) and an unversioned or
 * other-version registration give nothing (cinatra#5365).
 */
export function installedExtensionChatDeclarations(
  packageName: string,
  resolvedVersion: string,
): { ownerPackage: string; resolvedVersion: string; primitiveName: string; declaredClass: "read" | "discovery" | "dispatch"; readOnlyMarked: boolean }[] {
  const out: { ownerPackage: string; resolvedVersion: string; primitiveName: string; declaredClass: "read" | "discovery" | "dispatch"; readOnlyMarked: boolean }[] = [];
  for (const tool of registrationsAtVersion(packageName, resolvedVersion)) {
    const declaredClass = extensionToolChatClass(tool);
    if (declaredClass !== "read" && declaredClass !== "discovery" && declaredClass !== "dispatch") continue;
    out.push({
      ownerPackage: packageName,
      resolvedVersion,
      primitiveName: tool.name,
      declaredClass,
      readOnlyMarked: deriveExtensionToolAccessClass({ annotations: readField(tool, "annotations") }) === "read",
    });
  }
  return out;
}

/** @internal Tests only — clear both the registry and the effective set. */
export function _resetExtensionMcpForTests(): void {
  extensionMcpRegistry._clearForTests();
  _effHolder[EFFECTIVE_KEY] = new Map();
}

// ---------------------------------------------------------------------------
// THE TWO REPLAY HOPS the typed delegated-chat declaration travels through
// (cinatra#2771).
//
// WHY THEY LIVE HERE. Both were inline in `@/lib/mcp-server`
// (`registerAllCapabilities` / `buildHostSelfPrimitiveHandlers`), which imports
// the entire connector/module graph and a database — so anything inline there
// is unreachable from a unit test and could only be pinned as a SOURCE STRING,
// which proves a line exists and nothing about what it does. These two hops are
// exactly where a new field on a registration gets silently dropped, so "it
// exists" is the wrong assurance to settle for.
//
// They are here rather than in a new module for two reasons. This file is
// already the host-owned registry the replay REPLAYS, so the config it puts on
// the wire is the same concern; and it is already on the MCP registry route
// graph, so no locked route gains a module (a new file would have cost +1 on
// /api/mcp, /chat, /api/a2a and /api/llm-bridge, raising four ratchet ceilings
// to buy a test).
//
// Nothing here decides authorization. The narrow-only SEMANTICS live in
// `delegated-chat-tool-policy.ts` and are enforced at the choke point; this
// section only makes sure the value the registration wrote is still there when
// the choke point looks.
// ---------------------------------------------------------------------------

export type CapturedMcpToolHandler = (...args: unknown[]) => unknown | Promise<unknown>;

/**
 * One entry in the host's in-process primitive map: the raw MCP-SDK callback
 * PLUS the PLANNED PRIMITIVE its registration produced (cinatra#2817 slice 1).
 *
 * The map used to carry only the handler, then (cinatra#2771) the handler plus
 * the declaration. Neither was enough for version-bound admission: the
 * in-process self-invoker could name a primitive but not say WHICH package at
 * WHICH version was about to serve it, so it could not consult an admission
 * record bound to that exact tuple. Carrying the whole planned entry is what
 * lets `@/lib/extension-self-mcp` apply the SAME evaluator, against the SAME
 * primitive identity, that the live transport applies at registration.
 */
export type CapturedHostPrimitive = {
  handler: CapturedMcpToolHandler;
  /** The planned identity this capture was recorded under. */
  planned: PlannedPrimitive;
  /** The registration's input schema as it wrote it: this map checks no call against it itself (cinatra#3745). */
  inputSchema?: unknown;
  /** The registration's MCP markings as it wrote them (cinatra#6470). */
  markings?: unknown;
};

/** A registration's markings as it wrote them; undefined when it states none. */
function readMarkings(config: unknown): unknown {
  try {
    return (config as { annotations?: unknown } | null | undefined)?.annotations;
  } catch {
    return { unreadable: true }; // never read as no markings
  }
}

/** A registration's input schema as it wrote it; undefined when it states none or cannot be read. */
function readInputSchema(config: unknown): unknown {
  try {
    return (config as { inputSchema?: unknown } | null | undefined)?.inputSchema;
  } catch {
    return {}; // unreadable: refused as a schema that cannot be asked, never read as no schema
  }
}

/** The minimal shape the replay reads off a registered extension tool. */
export type ReplayedExtensionRegistration = {
  description?: string;
  inputSchema?: unknown;
  delegatedChat?: DelegatedChatToolClass;
  /** The registration's outward declaration (cinatra#3745), as the registration wrote it. */
  outward?: HostMcpToolRegistration["outward"];
  /** The registration's `passthroughStep` as it wrote it (cinatra#3745); only the plan's reader gives it a meaning. */
  passthroughStep?: unknown;
  /** The registration's five MCP tool markings (cinatra#6423), as the registration wrote them. */
  annotations?: HostMcpToolRegistration["annotations"];
  /** The loaded identity the registry keeps beside this registration's handler (cinatra#3745). */
  loadedIdentity?: LoadedExtensionIdentity | null;
  /** The registration's handler, present when `registration` is the registry or retained entry itself. */
  handler?: (input: unknown) => unknown | Promise<unknown>;
};

/**
 * Build the `registerTool` config the extension REPLAY puts on the wire.
 *
 * This config is constructed FROM SCRATCH — only title/description/schema used
 * to be rebuilt — so a field on the original registration is dropped here by
 * DEFAULT, and silently: the declaration would read as present in the registry
 * and absent in the decision. Carrying `delegatedChat` is what makes the
 * registration choke point see the SAME declaration for a `ctx.mcp.registerTool`
 * extension that it sees for a manifest-discovered connector that passes it in
 * `config` directly.
 *
 * cinatra#2817 slice 1 adds the PROVENANCE STAMP on the same terms and for the
 * same reason: the choke point must be able to state the owning package and the
 * exact resolved version of the registration it is deciding about. The stamp is
 * written by HOST code from the discovery plan's resolution — never copied from
 * anything the extension supplied — which is why a connector writing the key
 * onto its own config buys nothing: a self-asserted owner/version matches no
 * reviewed admission record and therefore denies.
 *
 * Narrow-only: what rides here can only remove this name from a delegated-chat
 * build, never add it to one.
 */
export function buildReplayedExtensionToolConfig(
  name: string,
  registration: ReplayedExtensionRegistration,
  provenance?: {
    ownerPackage: string;
    resolvedVersion: string | null;
    dispatchTarget?: PrimitiveDispatchTarget;
  },
): Record<string, unknown> {
  return {
    title: name,
    description: registration.description ?? name,
    // Standard Schema (zod) — the MCP SDK validates against `~standard`.
    inputSchema: (registration.inputSchema as z.ZodTypeAny) ?? z.object({}).passthrough(),
    delegatedChat: registration.delegatedChat,
    // The registration's outward declaration (cinatra#3745), written only when
    // the registration states one and copied as it stands: the choke point's
    // own reader decides what it means, so the replayed tool is held on an
    // agent run's frame exactly as a `(name, config, handler)` registration
    // that declares outward.
    ...(registration.outward !== undefined ? { outward: registration.outward } : {}),
    // Its `passthroughStep` on the same terms (cinatra#3745).
    ...(registration.passthroughStep !== undefined ? { passthroughStep: registration.passthroughStep } : {}),
    // Its five MCP tool markings (cinatra#6423), written only when the
    // registration declares them and copied as they stand, so `tools/list`
    // shows a `ctx.mcp.registerTool` tool's markings as it shows those of a
    // `(name, config, handler)` registration.
    ...(registration.annotations !== undefined ? { annotations: registration.annotations } : {}),
    // An UNVERSIONED registration is stamped with the sentinel below rather
    // than left unstamped. Leaving it unstamped would make it read as a
    // core/bundled host registration and inherit the HOST's identity — and with
    // it the host's migrated admission records. The sentinel is a real,
    // never-admitted version string, so the lookup misses and the primitive is
    // refused, which is the honest outcome for a version the host cannot state.
    ...(provenance
      ? primitiveProvenanceStamp({
          ownerPackage: provenance.ownerPackage,
          resolvedVersion: provenance.resolvedVersion ?? UNRESOLVED_EXTENSION_VERSION,
          // cinatra#3745: WHAT IS AUTHORIZED IS WHAT RUNS. An extension dispatch
          // target carries THIS registration object (when it is the registry or
          // retained entry itself, i.e. it has a handler) and the loaded identity
          // kept beside its handler. The declaration planned from this config,
          // the identity the outward check reads and the handler the host's
          // pinned dispatch invokes then all come from one object.
          ...(provenance.dispatchTarget
            ? { dispatchTarget: provenance.dispatchTarget.kind === "host"
                ? provenance.dispatchTarget
                : {
                    ...provenance.dispatchTarget,
                    // cinatra#6880: the image's copy of a package has no installed
                    // version; its target names the version of the identity the
                    // loader stamped, which the outward check compares. The
                    // provenance above stays unresolved, so no admission that an
                    // install of that version recorded ever covers this copy.
                    ...(provenance.resolvedVersion === null && registration.loadedIdentity
                      ? { version: registration.loadedIdentity.version }
                      : {}),
                    ...(registration.loadedIdentity ? { loadedIdentity: registration.loadedIdentity } : {}),
                    ...(typeof registration.handler === "function" ? { registration } : {}),
                  } }
            : {}),
        })
      : {}),
  };
}

/**
 * The version stamped on a registration whose record version the host cannot
 * state. Deliberately not a valid semver: no admission record can be written
 * against it, so it denies wherever version-bound admission applies.
 */
export const UNRESOLVED_EXTENSION_VERSION = "0.0.0-unresolved";

/**
 * The pure RECORDING server the self-primitive capture pass runs against: it
 * touches no live transport and only writes into `handlers`.
 *
 * cinatra#2817 slice 1: the capture runs through a `CapabilityPlanRecorder`, so
 * each captured entry carries the SAME planned identity shape the live server's
 * choke point produces, read off the SAME `config` with the SAME total readers.
 * The recorder is returned alongside so the caller can read the finished plan.
 *
 * The non-`registerTool` surface is stubbed as no-ops — module registrations
 * only call `registerTool`, but the stubs keep an errant call from throwing.
 */
export function createSelfPrimitiveRecordingServer(
  handlers: Map<string, CapturedHostPrimitive>,
  options?: {
    host?: HostPrimitiveIdentity;
    resolveCapabilityKey?: (name: string) => string | null | undefined;
  },
): McpRuntimeToolServer & { capabilityPlan: () => CapabilityPlan } {
  const recorder = new CapabilityPlanRecorder({
    host: options?.host ?? HOST_SELF_PRIMITIVE_IDENTITY,
    resolveCapabilityKey: options?.resolveCapabilityKey,
  });
  const server = {
    registerTool: (name: string, config: unknown, handler: CapturedMcpToolHandler) => {
      // Mirror the live server: the MCP SDK rejects a duplicate tool name, so a
      // silent overwrite here would let the self-call surface diverge from the
      // live transport. Fail loudly instead.
      if (handlers.has(name)) {
        throw new Error(
          `[mcp] duplicate tool registration "${name}" during self-primitive capture (the live server would reject it)`,
        );
      }
      // Plan the registration off the SAME `config` the live server's choke
      // point plans from, with the same total readers, so the recording pass
      // and the live pass cannot disagree about what a module declared or about
      // which package at which version owns it.
      const planned = recorder.record(name, config);
      recorder.markRegistered(planned);
      handlers.set(name, { handler, planned, inputSchema: readInputSchema(config), markings: readMarkings(config) });
      return undefined as never;
    },
    registerResource: () => undefined as never,
    registerPrompt: () => undefined as never,
    registerScreen: () => undefined,
    capabilityPlan: () => recorder.plan(),
  };
  return server as unknown as McpRuntimeToolServer & { capabilityPlan: () => CapabilityPlan };
}

/** The host identity the self-primitive capture plans core/bundled entries under. */
export const HOST_SELF_PRIMITIVE_IDENTITY: HostPrimitiveIdentity = {
  packageName: HOST_PRIMITIVE_OWNER_PACKAGE,
  version: HOST_PRIMITIVE_RELEASE_VERSION,
};

// ---------------------------------------------------------------------------
// WHAT STOPPED A CALL BEFORE ITS HANDLER (cinatra#7272). One admitted outward call is watched from here: a refusal
// raised before the tool's handler was entered is recorded, so the item of that call may go out after a retry.
// ---------------------------------------------------------------------------
export type OutcomeWriter = () => Promise<void>;
export type ObserveCall = <T>(invoke: () => T | Promise<T>) => Promise<T>;

// Boot and route bundles must see the same registration check.
type Check = { refused: boolean; entered: boolean };
const key = Symbol.for("@cinatra-ai/host:outward-registration-als/v1");
const shared = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<Check | undefined> };
const registration = shared[key] ??= new AsyncLocalStorage<Check | undefined>();

export function refuseRegistration(error: Error): never {
  const check = registration.getStore();
  if (check && !check.entered) check.refused = true;
  throw error;
}

/** Runs the tool's handler outside the check, and ends the check of its call: what the handler calls and throws, and
 *  what happens while its answer is written down, never counts as a refusal before it ran. */
export function runRegisteredHandler<T>(invoke: () => T | Promise<T>): Promise<T> {
  const check = registration.getStore();
  if (check) check.entered = true;
  return registration.run(undefined, async () => invoke());
}

export async function recordPreDispatchRefusal(write: OutcomeWriter | undefined) {
  try {
    await write?.();
  } catch {
    console.warn("[publish-decision] Could not record the pre-dispatch refusal.");
  }
}

/** Runs one admitted call. Only a refusal raised before the tool's handler was entered is recorded; whatever happens
 *  from the handler on, also inside a call the handler makes, leaves the use counted. */
export function observeOutwardCall(write: OutcomeWriter): ObserveCall {
  return async (invoke) => {
    const check: Check = { refused: false, entered: false };
    try {
      return await registration.run(check, invoke);
    } catch (error) {
      if (check.refused) await recordPreDispatchRefusal(write);
      throw error;
    }
  };
}
