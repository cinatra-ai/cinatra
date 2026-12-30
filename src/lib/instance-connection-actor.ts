import "server-only";

// ---------------------------------------------------------------------------
// Instance-flow owner-aware gating (cinatra#967 — W2/W3 residue).
//
// The wordpress/drupal/linkedin(-mcp) instance-connector flows bypass
// `/api/nango/connections/save` (they persist their own connector_config
// instance rows and import straight into Nango), so — before this file —
// their connections never got an identity row and were never routed through
// the W2 owner-aware resolver (`enforceConnectionUse`). #952/#953 pinned them
// as `w3-residue` in the raw-reader caller-inventory ratchet specifically
// because re-routing needs (i) identity-row seeding at the instance-import
// seams and (ii) actor threading through the read call sites — this module
// is that seam + threading, shared by the four pinned files.
//
// SEED BEFORE GATE (owner ruling, cinatra#967): an instance connection
// created before the W1 backfill snapshot (or one whose owner cannot be
// resolved) may still have no identity row. Gating a connection with no
// identity row would fail closed and break a site that has worked all along
// — the exact hazard the W3 residue tracker documented. So
// `resolveOrSeedInstanceIdentity` self-heals (idempotent) at every use: read
// the identity row, and if absent, seed it now (using the instance's own
// {orgId, runBy} binding when known, else the single-tenant default
// owner/org) before gating. When NO owner can be resolved at all, the
// identity stays unseeded and the caller falls back to the pre-existing
// ungated read — never a new regression on top of the pre-#967 behavior.
//
// LAZY IMPORTS (same rationale as `github-api.ts`/`external-mcp-registry.ts`):
// this module is imported at the TOP of every wordpress/drupal/linkedin
// vendor file, which in turn are imported by many callers that never touch a
// live connection (settings pages, dev-auto-setup, unit tests). Dynamically
// importing the identity-store/use-gate/content-editor-run-identity graph
// keeps that boot cost — and the DB/auth module graph — out of callers that
// never resolve/gate a connection.
// ---------------------------------------------------------------------------

import type { ActorContext } from "@/lib/authz";
import type { ConnectionCall } from "@/lib/connection-use-gate";
import type { DelegatedMcpActor, McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import { POLICY_VERSION } from "@/lib/authz/actor-context";
import type { NangoConnectionIdentity } from "@cinatra-ai/extensions/connection-identity-store";

/** The per-instance {orgId, runBy} multi-tenant binding (cinatra#274),
 * persisted on the wordpress/drupal instance row at save time. LinkedIn
 * carries no such binding yet — callers simply omit it and the single-tenant
 * default resolves ownership instead. */
export type InstanceOwnerBinding = { orgId?: string; runBy?: string };

function completeBinding(
  binding: InstanceOwnerBinding | undefined,
): { orgId: string; runBy: string } | undefined {
  const orgId = binding?.orgId?.trim();
  const runBy = binding?.runBy?.trim();
  return orgId && runBy ? { orgId, runBy } : undefined;
}

/**
 * Idempotently resolve the identity row for an instance-flow connection,
 * seeding it (self-heal) when absent and an owner can be resolved. Returns
 * `null` only when no identity row exists AND none could be seeded — the
 * caller then skips gating entirely (pre-#967 ungated behavior, unchanged).
 *
 * Seeds with the `"workspace"` grant (org-shared BY CONSTRUCTION), mirroring
 * the external-MCP
 * instance-global seed: these wordpress/drupal/(org-)linkedin connections are
 * INSTALL-level, single-tenant-org credentials — not personal per-user
 * connections — so the connecting admin's org can genuinely use them, not
 * just the resolved owner. This is load-bearing for `buildInstanceActor`
 * below: an InternalWorker with no live actor is authorized by the REAL
 * workspace-visibility grant, never by a fabricated ownership claim (codex
 * round-0 finding).
 *
 * A foreign-row conflict (or an unresolvable connector→package mapping)
 * FAILS CLOSED (propagates) — it is a genuine anomaly, not "not yet seeded";
 * silently falling back to the ungated legacy path here would let a
 * cross-tenant identity conflict slip through unaudited (codex round-0
 * finding).
 */
export async function resolveOrSeedInstanceIdentity(input: {
  connectorKey: string;
  connectionId: string;
  binding?: InstanceOwnerBinding;
}): Promise<NangoConnectionIdentity | null> {
  const { connectorKey, connectionId, binding } = input;
  const { readNangoConnectionByNaturalKey } = await import(
    "@cinatra-ai/extensions/connection-identity-store"
  );
  const existing = await readNangoConnectionByNaturalKey(connectorKey, connectionId);
  if (existing) return existing;

  const { resolveSingleTenantContentEditorIdentity } = await import(
    "@/lib/content-editor-run-identity"
  );
  const owner = completeBinding(binding) ?? (await resolveSingleTenantContentEditorIdentity());
  if (!owner) return null;

  const { registerSavedConnectionIdentity } = await import("@/lib/connection-identity-seam");
  return registerSavedConnectionIdentity({
    connectorKey,
    connectionId,
    ownerUserId: owner.runBy,
    organizationId: owner.orgId,
    seed: "workspace",
  });
}

/**
 * Build the ActorContext for an instance-flow credential use:
 *   • the configuring admin (HumanUser) when the resolved binding's `runBy`
 *     IS the identity's recorded owner — an honest first-party actor, never
 *     fabricated for someone else's row;
 *   • otherwise an InternalWorker bound to the identity's ORG only (mirrors
 *     the youtube-api scraper-mint pattern EXACTLY — no `runAsUserId`). A
 *     worker with `runAsUserId: identity.ownerUserId` would trip the gate's
 *     OWN short-circuit and self-authorize against ANY existing identity
 *     row regardless of whether a trusted binding/session actually named
 *     that owner — a tautology, not authorization (codex round-0 finding).
 *     The org-bound worker is instead authorized by the REAL workspace grant
 *     `resolveOrSeedInstanceIdentity` seeds (or a grant
 *     the row already has).
 */
export function buildInstanceActor(input: {
  identity: NangoConnectionIdentity;
  binding?: InstanceOwnerBinding;
  source: string;
}): ActorContext {
  const { identity, binding, source } = input;
  const owner = completeBinding(binding);
  if (owner && owner.runBy === identity.ownerUserId) {
    return {
      principalType: "HumanUser",
      principalId: owner.runBy,
      organizationId: identity.organizationId ?? owner.orgId,
      authSource: "worker",
      policyVersion: POLICY_VERSION,
    };
  }
  return {
    principalType: "InternalWorker",
    principalId: `worker:${source}`,
    organizationId: identity.organizationId ?? undefined,
    authSource: "worker",
    policyVersion: POLICY_VERSION,
  };
}

/**
 * Resolve-or-seed the identity, then gate + audit the use through the W2
 * `enforceConnectionUse` seam (allow AND deny are both audited; deny is
 * awaited before any throw — same invariant as every other gated caller).
 * Returns `null` when no identity could be resolved/seeded — the caller
 * falls back to the pre-#967 ungated read (never a regression).
 */
export async function enforceInstanceConnectionUse(input: {
  connectorKey: string;
  connectionId: string;
  binding?: InstanceOwnerBinding;
  source: string;
  runId?: string;
}): Promise<NangoConnectionIdentity | null> {
  const identity = await resolveOrSeedInstanceIdentity(input);
  if (!identity) return null;
  const actor = buildInstanceActor({ identity, binding: input.binding, source: input.source });
  const { enforceConnectionUse, connectionSubjectUserId } = await import(
    "@/lib/connection-use-gate"
  );
  await enforceConnectionUse({
    identity,
    actor,
    subjectUserId: connectionSubjectUserId(actor),
    runId: input.runId,
    source: input.source,
  });
  return identity;
}

// ---------------------------------------------------------------------------
// Per-USER (org-less) instance connections — e.g. LinkedIn's `scope:"user"`
// personal profile connections, addressed by an actual live `userId` rather
// than a resolved tenant {orgId, runBy} binding. Strictly per-actor: seeded
// with a NULL organization (mirrors the `only:"user"` class documented on
// `packages/google-oauth-connection/src/index.ts`'s own w3-residue pin), and
// the acting HumanUser IS the identity owner by construction (freshly seeded
// with that exact ownerUserId, or previously seeded the same way).
// ---------------------------------------------------------------------------

export async function resolveOrSeedPerUserInstanceIdentity(input: {
  connectorKey: string;
  connectionId: string;
  userId: string;
}): Promise<NangoConnectionIdentity | null> {
  const { connectorKey, connectionId, userId } = input;
  const { readNangoConnectionByNaturalKey } = await import(
    "@cinatra-ai/extensions/connection-identity-store"
  );
  const existing = await readNangoConnectionByNaturalKey(connectorKey, connectionId);
  if (existing) return existing;

  // A foreign-row conflict FAILS CLOSED (propagates) — see the parallel note
  // on `resolveOrSeedInstanceIdentity` above (codex round-0 finding).
  const { registerSavedConnectionIdentity } = await import("@/lib/connection-identity-seam");
  return registerSavedConnectionIdentity({
    connectorKey,
    connectionId,
    ownerUserId: userId,
    organizationId: null,
  });
}

export async function enforcePerUserInstanceConnectionUse(input: {
  connectorKey: string;
  connectionId: string;
  userId: string;
  source: string;
  runId?: string;
}): Promise<NangoConnectionIdentity | null> {
  const identity = await resolveOrSeedPerUserInstanceIdentity(input);
  if (!identity) return null;
  const actor: ActorContext = {
    principalType: "HumanUser",
    principalId: input.userId,
    organizationId: identity.organizationId ?? undefined,
    authSource: "worker",
    policyVersion: POLICY_VERSION,
  };
  const { enforceConnectionUse, connectionSubjectUserId } = await import(
    "@/lib/connection-use-gate"
  );
  await enforceConnectionUse({
    identity,
    actor,
    subjectUserId: connectionSubjectUserId(actor),
    runId: input.runId,
    source: input.source,
  });
  return identity;
}

/**
 * Cross-boundary deny classifier (#975 Wave 3 / epic #978): `true` iff `err`
 * is the host use-gate's `ConnectionUseDeniedError`. STRUCTURAL (checks the
 * class's `connectionUseDenied` marker field) rather than `instanceof`, so
 * this stays SYNCHRONOUS with no static import of the use-gate module — this
 * seam deliberately keeps the DB/auth module graph out of its load path (see
 * the LAZY IMPORTS note above), and the classifier is published to extensions
 * as the `@cinatra-ai/host:instance-connection-gate` service's
 * `isConnectionUseDenied` member (extensions cannot import the error class).
 * Keep in sync with the marker on `ConnectionUseDeniedError`
 * (`@/lib/connection-use-gate`).
 */
export function isConnectionUseDeniedError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err as { connectionUseDenied?: unknown }).connectionUseDenied === true
  );
}

/**
 * The actor-less in-process WORKER gate (#975 Wave 3 / epic #978): the
 * youtube-api scraper-mint pattern generalized for any relocated vendor
 * client whose consumer is an in-process host service with no live actor.
 *
 * NO seeding (unlike `enforceInstanceConnectionUse`): a connection with no
 * identity row FAILS CLOSED to `false` — the actor-less global reader must
 * never self-heal an ownership claim it cannot ground. A use-gate DENY also
 * folds to `false` (the deny audit row is durably written by the gate before
 * it throws); any OTHER error propagates fail-loud. Returns a BARE boolean —
 * a result record would be truthy even when unauthorized, so `if (await …)`
 * would misread a deny (codex round-0 finding). The `InternalWorker` actor
 * is bound to the identity row's ORGANIZATION only (never a fabricated human
 * / `runAsUserId` — see the `buildInstanceActor` note), so the cross-org
 * guard and workspace grants evaluate correctly.
 */
export async function authorizeWorkerConnectionUse(input: {
  connectorKey: string;
  connectionId: string;
  source: string;
  runId?: string;
}): Promise<boolean> {
  const { readNangoConnectionByNaturalKey } = await import(
    "@cinatra-ai/extensions/connection-identity-store"
  );
  const identity = await readNangoConnectionByNaturalKey(input.connectorKey, input.connectionId);
  if (!identity) return false;
  const actor: ActorContext = {
    principalType: "InternalWorker",
    principalId: `worker:${input.source}`,
    organizationId: identity.organizationId ?? undefined,
    authSource: "worker",
    policyVersion: POLICY_VERSION,
  };
  const { enforceConnectionUse } = await import("@/lib/connection-use-gate");
  try {
    await enforceConnectionUse({
      identity,
      actor,
      subjectUserId: undefined,
      runId: input.runId,
      source: input.source,
    });
  } catch (err) {
    if (isConnectionUseDeniedError(err)) return false;
    throw err;
  }
  return true;
}

/** The one refusal a connector gets: it says nothing about the person, the owner, the sharing or the reason. */
const CONNECTION_NOT_OPEN =
  "This connection is not open to this call. Its owner or an administrator of the organization can give access.";

/** Control characters and lone surrogates: the database refuses a record that holds some of them. */
const UNRECORDABLE = /[\p{Cc}\p{Cs}]/u;
const isRecordable = (text: unknown): boolean => typeof text === "string" && text.length <= 256 && !UNRECORDABLE.test(text);
/** A record holds the text of the one who asks, or of an invalid one only its length. */
const recorded = (text: unknown): string =>
  isRecordable(text) ? (text as string) : `invalid (length ${typeof text === "string" ? text.length : 0})`;

/**
 * May the CURRENT CALL use the saved connection with this id (cinatra#7169)?
 * For a connector that is given an account by its id. It returns when the call
 * may use it, and throws in every other case. A refusal is recorded with its
 * reason (the same one once a minute); the connector gets one
 * and the same refusal for all of them, which `isConnectionUseDeniedError` names.
 *
 * WHO GETS AN ANSWER: a call of the MCP transport by the person it names
 * (`callerOfCurrentCall`), which is how the chat and an outside client with that
 * person's own sign-in call a tool, and a call of an agent run that this person
 * started (`callerOfRun`). Every other kind is refused.
 * The person and the organization are never taken from the connector or handed to
 * it. The membership is read now, and the sharing setting decides as in
 * `enforceConnectionUseForCall`. The identity of the connection is read again as
 * the last thing before the answer: a change of owner keeps the address and ends
 * the identity that was judged.
 * NO seeding: a connection without a recorded owner is used by nobody here.
 *
 * A question that cannot be answered is a refusal too, with a record of its own.
 * Connectors reach this through `withConnectionForCurrentCall` only.
 * @internal
 */
export async function enforceConnectionUseForCurrentCall(input: {
  connectorKey: string;
  connectionId: string;
  source: string;
}): Promise<void> {
  // Nothing about the connection comes back to the one who asks.
  await answerForCurrentCall(input);
}

/** The decision with its records; the connection it was about stays in the host. */
async function answerForCurrentCall(
  input: { connectorKey: string; connectionId: string; source: string },
  ask?: AskOfAConnector,
): Promise<AnsweredConnection> {
  const call: ConnectionCall = { userId: null, organizationId: null };
  // Set by the decision itself once its refusal has its record. An error is never
  // asked: whoever throws it could mark it as recorded.
  const record = { written: false, message: CONNECTION_NOT_OPEN };
  const asked = { connectorKey: recorded(undefined), connectionId: recorded(undefined), source: recorded(undefined) };
  try {
    const { connectorKey, connectionId, source } = input;
    Object.assign(asked, {
      connectorKey: recorded(connectorKey), connectionId: recorded(connectionId), source: recorded(source),
    });
    const valid = [connectorKey, connectionId, source].every(isRecordable);
    return await decideForCurrentCall(asked, valid, call, record, ask);
  } catch {
    // A refusal of the decision has its record. Anything else is recorded here, and
    // the error itself stays inside the host.
    if (!record.written) await recordUnansweredQuestion(asked, call).catch(() => {});
    const gate = await import("@/lib/connection-use-gate").catch(() => null);
    // Without the module there is still the one refusal, and nothing of the reason.
    if (!gate) throw Object.assign(new Error(record.message), { connectionUseDenied: true });
    throw new gate.ConnectionUseDeniedError({ statusCode: 403, reason: "forbidden", message: record.message });
  }
}

/**
 * The connector's use of a saved connection for the current call. The host decides
 * (`enforceConnectionUseForCurrentCall`), lets the connector read what it needs of
 * the connection, then decides once more, and only then hands out what was read.
 * So a connection that changed hands, or a person who lost access, during the read
 * gets nothing of it. The host names the asking connector itself, and the key must
 * be declared by that connector alone. An error of the read passes through.
 */
export async function withConnectionForCurrentCall<T>(
  input: { connectorKey: string; connectionId: string; source: string },
  read: () => Promise<T>,
  askingPackage: string | undefined,
): Promise<T> {
  // Taken once: both decisions judge the same connection.
  const asked = { connectorKey: input?.connectorKey, connectionId: input?.connectionId, source: input?.source };
  const answered = await answerForCurrentCall(asked, { askingPackage });
  const value = await read();
  await answerForCurrentCall(asked, { askingPackage, expected: answered });
  return value;
}

/** The record of a question that failed on its way. The reason is the host's own. */
async function recordUnansweredQuestion(
  input: { connectorKey: string; connectionId: string; source: string },
  call: ConnectionCall,
): Promise<never> {
  const { refuseConnectionForCall } = await import("@/lib/connection-use-gate");
  const { connectorKey, connectionId, source } = input;
  return refuseConnectionForCall({
    connectorKey, registrationId: null, connectionId, reason: "decision_failed", call, source, message: CONNECTION_NOT_OPEN,
  });
}

type CurrentCaller = {
  userId: string | null;
  organizationId: string | null;
  /** Why this kind of call gets no connection. Nobody is read from a refused kind. */
  refusal: "not_a_person" | "call_not_answered" | "person_is_not_the_caller" | "run_not_started_by_person" | "run_on_a_schedule" | null;
  /** The call is one of an agent run. */
  ofRun?: boolean;
  /** The run of the call, where its token names one: every record of the decision names it. */
  runId?: string;
};

/** Says only something about the run, nothing about a connection. */
const RUN_NOT_STARTED_BY_PERSON =
  "This run uses no person's connection. A run uses a person's connection when that person started it in the app or in a chat, and a run on a schedule uses none.";

const refusedCaller = (refusal: CurrentCaller["refusal"]): CurrentCaller =>
  ({ userId: null, organizationId: null, refusal });

/**
 * The caller of a call that carries the token of an agent run: the person the run
 * runs for, when the run's record says that this person started it. The record is
 * read now, and the token must be the one of the running attempt.
 */
async function callerOfRun(
  transport: McpRequestContext,
  actor: Extract<DelegatedMcpActor, { delegation: "agent_run" }>,
): Promise<CurrentCaller> {
  const { readAgentRunById } = await import("@cinatra-ai/agents");
  const refused = (refusal: CurrentCaller["refusal"]) => ({ ...refusedCaller(refusal), runId: actor.runId });
  const run = await readAgentRunById(actor.runId);
  if (
    !run || run.status !== "running" || run.executionAttemptId !== actor.executionAttemptId || !actor.executionAttemptId ||
    transport.runId !== actor.runId || run.orgId !== actor.orgId || transport.orgId !== actor.orgId ||
    run.runBy !== actor.userId || transport.userId !== actor.userId
  ) {
    return refused("call_not_answered");
  }
  // Written once, from the frame that created the run, and only when the person
  // of that frame is the one the run belongs to.
  if (run.humanPresent !== true) return refused("run_not_started_by_person");
  // A schedule lets the run go later, when nobody starts it.
  const { readRunTriggerByRunId } = await import("@cinatra-ai/agents/trigger-store");
  const trigger = await readRunTriggerByRunId(run.id);
  // An immediate row with a time on it was not started by its person.
  if (trigger && (trigger.triggerType !== "immediate" || trigger.scheduledAt)) return refused("run_on_a_schedule");
  if (transport.userIsCaller !== true) return refused("person_is_not_the_caller");
  return { userId: actor.userId, organizationId: actor.orgId, refusal: null, ofRun: true, runId: actor.runId };
}

/**
 * The caller of the current call. One source names it, the frame of the MCP
 * transport, and only for a call of the person:
 *  - a call whose transport carries a call between agents is refused;
 *  - a confirmed held call, under the release that runs it, is refused;
 *  - a call inside an actor frame (of a run, a job, the agent-to-agent route or a
 *    model call of the host) is refused;
 *  - a call with the token of an agent run is the person's only as `callerOfRun`
 *    says; any other mark of a run, and the public website widget, is refused;
 *  - a call that the transport does not say this person makes is refused.
 * A call in no frame at all names nobody. A frame that cannot be read throws.
 */
async function callerOfCurrentCall(): Promise<CurrentCaller> {
  const [{ mcpRequestContextStorage }, { getActorContext }, { isInOutwardHoldRelease }] = await Promise.all([
    import("@cinatra-ai/mcp-server/request-context"),
    import("@cinatra-ai/llm"),
    import("@/lib/connector-instance-pending-call-store"),
  ]);
  const refused = refusedCaller;
  const transport = mcpRequestContextStorage.getStore();
  if (transport?.a2aActorContext) return refused("not_a_person");
  // A call that waited for a confirmation gets no connection yet. The scope of its release says so,
  // whatever its frame holds: the frame of a released call reads like the one of the call that waited.
  if (isInOutwardHoldRelease()) return refused("call_not_answered");
  if (getActorContext()) return refused("call_not_answered");
  if (!transport) return refused(null);
  if (transport.delegatedActor?.delegation === "agent_run") return callerOfRun(transport, transport.delegatedActor);
  const delegation = transport.delegatedActor?.delegation;
  if ((delegation && delegation !== "chat") || transport.runId || transport.runAttempt || transport.verifiedRunScopeId) {
    return refused("call_not_answered");
  }
  if (transport.userIsCaller !== true) return refused("person_is_not_the_caller");
  return { userId: transport.userId ?? null, organizationId: transport.orgId ?? null, refusal: null };
}

/** The saved connection that an answer is about. */
type AnsweredConnection = { id: string; ownerUserId: string | null };

/** What the published ask adds to a decision. */
type AskOfAConnector = { askingPackage: string | undefined; expected?: AnsweredConnection };

/** `call` is filled as soon as the caller is known, so that every record names it. */
async function decideForCurrentCall(
  input: { connectorKey: string; connectionId: string; source: string },
  valid: boolean,
  call: ConnectionCall,
  record: { written: boolean; message: string },
  ask: AskOfAConnector | undefined,
): Promise<AnsweredConnection> {
  const { connectorKey, connectionId, source } = input;
  const gate = await import("@/lib/connection-use-gate");
  /** A refusal that the gate throws has its record: the gate writes it first. */
  const recording = <T>(attempt: Promise<T>) =>
    attempt.catch((error: unknown) => {
      if (error instanceof gate.ConnectionUseDeniedError) record.written = true;
      throw error;
    });
  const refuse = (reason: string) =>
    recording(gate.refuseConnectionForCall({
      connectorKey, registrationId: null, connectionId, reason, call, source, message: record.message,
    }));
  // The run the frame names, by its token or by a mark of its own, is taken before any
  // lookup and any refusal, so that every record of a call of a run names it.
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  const frame = mcpRequestContextStorage.getStore();
  const named = (frame?.delegatedActor?.delegation === "agent_run" ? frame.delegatedActor.runId : undefined) ??
    frame?.runId ?? frame?.runAttempt?.runId ?? frame?.verifiedRunScopeId;
  if (named) Object.assign(call, { runId: named, authSource: "mcp" });
  const { refusal, userId, organizationId, runId } = await callerOfCurrentCall();
  Object.assign(call, { userId, organizationId, runId: runId ?? call.runId, authSource: "mcp" });
  if (refusal === "run_not_started_by_person" || refusal === "run_on_a_schedule") record.message = RUN_NOT_STARTED_BY_PERSON;

  if (refusal) return refuse(refusal);
  if (!valid) return refuse("invalid_input");
  if (ask) {
    // A connector asks only about a key that it alone declares.
    const { readConnectionKeyDeclarers } = await import("@/lib/extension-capabilities-registry");
    const [owner, ...others] = await readConnectionKeyDeclarers(connectorKey);
    if (!owner || owner !== ask.askingPackage || others.length > 0) return refuse("connector_does_not_own_key");
  }
  if (!userId || !organizationId) return refuse("no_person_or_organization");

  const { resolveActorGrantsForUserInOrg } = await import("@/lib/auth-session");
  const { betterAuthDb } = await import("@/lib/better-auth-db");
  // Read on the database itself, so that nothing comes from the cache of the request.
  const { orgRole } = await resolveActorGrantsForUserInOrg(userId, organizationId, betterAuthDb);
  const refuseNotMember = () => refuse("not_a_member");
  if (!orgRole) return refuseNotMember();

  const { readNangoConnectionByNaturalKey } = await import("@cinatra-ai/extensions/connection-identity-store");
  const identity = await readNangoConnectionByNaturalKey(connectorKey, connectionId);
  if (!identity) return refuse("no_recorded_owner");
  // The key does not say whose the saved connection is. A connector is answered only for one
  // saved for its own package, so never for one of the application, which the gate below does
  // not tie to a connector.
  if (ask && identity.connectorPackageId !== ask.askingPackage) return refuse("connection_of_another_package");
  await recording(gate.enforceConnectionUseForCall({ identity, call, refuseNotMember, source }));
  // Read again, last: the connection may have changed hands while the person was checked.
  const standing = await readNangoConnectionByNaturalKey(connectorKey, connectionId);
  const expected = ask?.expected ?? identity;
  if (
    standing?.id !== identity.id || standing.ownerUserId !== identity.ownerUserId ||
    identity.id !== expected.id || identity.ownerUserId !== expected.ownerUserId
  ) {
    return refuse("connection_changed");
  }
  return { id: identity.id, ownerUserId: identity.ownerUserId };
}

/**
 * The TRUSTED save-time `{orgId, runBy}` binding source (#975 Wave 3 / epic
 * #978, codex round-0 finding): resolves the CURRENT request's validated
 * admin session to the install→org binding persisted on instance rows
 * (cinatra#274). This mirrors drupal-api's private
 * `resolveActorBindingFromSession` EXACTLY — the host session is the only
 * sanctioned origin for a FRESH binding (the identity seam's "validated
 * session, never request input" rule), so the relocated vendor clients
 * resolve it here instead of importing `@/lib/auth-session`.
 *
 * - Returns `null` unless BOTH the active organization id and the user id
 *   resolve — never half a binding.
 * - NEVER throws or redirects: a session-less call path (local-dev /
 *   dev-auto-setup, or a request with no cookies) simply yields `null`, so
 *   the row keeps whatever binding it already had and the resolver falls
 *   back to single-tenant identity. Read-only — it gates nothing (the
 *   caller's `requireExtensionAction("manage")` already did).
 * - Lazy-imports `@/lib/auth-session` (see the LAZY IMPORTS note above).
 */
export async function resolveTrustedSessionBinding(): Promise<
  { orgId: string; runBy: string } | null
> {
  try {
    const { getAuthSession } = await import("@/lib/auth-session");
    const session = await getAuthSession();
    const orgId = session?.session?.activeOrganizationId?.trim() || "";
    const runBy = session?.user?.id?.trim() || "";
    if (!orgId || !runBy) return null;
    return { orgId, runBy };
  } catch {
    // No request context / headers unavailable / no session — the caller
    // keeps the existing binding and single-tenant fallback semantics.
    return null;
  }
}
