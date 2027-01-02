import "server-only";

import { readFile } from "node:fs/promises";
import { probeInstalledOasPathForRead } from "@cinatra-ai/agents/installed-oas-path";
import {
  readAgentRunById,
  readAgentRunByContextId,
  readAgentRunByTokenHash,
  readAgentTemplateById,
  type AgentRunRecord,
} from "@cinatra-ai/agents";
import { verifyRunToken, RUN_TOKEN_HEADER } from "@/lib/agent-run-token";
import {
  readAgentContextSlotsFromOas,
  type AgentContextSlot,
} from "@cinatra-ai/extensions/agent-context-slots-reader";
import { isAuthorizedBridgeRequest } from "@/lib/wayflow-bridge-auth";
import { verifyLangGraphBridgeToken } from "@/lib/a2a-auth";
import { resolveAgentRunMcpActor } from "@/lib/agent-run-actor-resolve";
import { buildActorContextFromPrimitive } from "@/lib/authz/build-actor-context";
import { resolveAssignmentScopeChain } from "@cinatra-ai/agents/effective-assigned-skills";
import type { ActorContext } from "@/lib/authz/actor-context";
import { readTeamsForUser, readProjectGrantsForUser } from "@/lib/better-auth-db";
import { resolveContextSlot } from "./context-resolver";
import { captureSnapshotsForContextSlot } from "./object-content-snapshot";
import { getInstalledExtensionDescriptors } from "./context-mcp";
import {
  ContextRouteError,
  findBoundChildPackageForSlot,
  verifyContextRecord,
  normalizeProjectId,
  type ContextCandidate,
} from "./context-route-support";
import {
  CONTEXT_NODE_HEADER,
  CONTEXT_ATTESTATION_HEADER,
  evaluateContextAttestation,
  type ContextNodeKind,
} from "./context-attestation";
import {
  recordContextRouteResolutionPath,
  recordContextTrustRootOasMiss,
  type ContextRouteServedBy,
} from "./context-route-observability";
import { resolveExtensionDataRoot } from "@/lib/extension-data-root";

// ---------------------------------------------------------------------------
// Heavy IO for the context routes: auth + run + actor derivation (reuses the
// /api/llm-bridge pattern), trusted slot loading, and candidate
// resolution. Kept separate from context-route-support.ts so the pure logic
// stays unit-testable without the agents / MCP import chain.
// ---------------------------------------------------------------------------

async function readInstalledOas(
  packageName: string,
): Promise<Record<string, unknown> | null> {
  // cinatra#1196 — multi-vendor trust root: resolve the installed OAS via the
  // SHARED resolver (scope-derived `<root>/<vendor>/<slug>/cinatra/oas.json`),
  // not the historical first-party-only regex + literal "cinatra-ai" path
  // segment. An operator/third-party-vendor agent resolves identically to a
  // first-party one; an unscoped/malformed name or an uninstalled package
  // still yields null (→ oas_missing at the front door, unchanged #1197
  // rejection surface).
  //
  // cinatra#2297 — the PROBE form of that resolver. In production it is the
  // same single deploy-owned runtime mount, resolved by the same guard and the
  // same naming rule; in DEV ONLY it also probes the git-native dev source
  // tree, the tree a stock `setup:dev` actually ingests and the dev wayflow
  // container bind-mounts. Every miss now says WHICH roots were probed.
  //
  // `resolveExtensionDataRoot()` is called ONLY on the two miss branches, never
  // on the hit path: with no `CINATRA_EXTENSION_DATA_ROOT` set it falls through
  // to a SYNCHRONOUS Postgres metadata read, so it is paid on the rejection
  // path (already the slow, logged path) and nowhere else.
  const probe = probeInstalledOasPathForRead(packageName);
  if (!probe.path) {
    recordContextTrustRootOasMiss({
      packageName,
      reason: "not_found",
      extensionDataRoot: resolveExtensionDataRoot(),
      roots: probe.roots,
    });
    return null;
  }
  try {
    return JSON.parse(await readFile(probe.path, "utf8")) as Record<string, unknown>;
  } catch {
    // Resolved but unreadable/unparseable — a distinct, equally opaque failure
    // (the front door still answers oas_missing). Name the file.
    recordContextTrustRootOasMiss({
      packageName,
      reason: "unreadable",
      extensionDataRoot: resolveExtensionDataRoot(),
      roots: probe.roots,
      resolvedPath: probe.path,
    });
    return null;
  }
}

/** The trusted installed OAS for a package, or null when it is missing or
 *  unreadable (both already logged by the miss recorder above). Exported for
 *  the manifest-wide allocation gate (cinatra#2815 S3 part 3), which must read
 *  EVERY declared slot rather than the one a callback names — it reads through
 *  this so there is still exactly ONE trust root for an installed OAS. */
export async function readInstalledOasForPackage(
  packageName: string,
): Promise<Record<string, unknown> | null> {
  return readInstalledOas(packageName);
}

/** Load the slot from a verified record or the installed owner OAS.
 *  Throws ContextRouteError(404) when missing, (422) when the installed
 *  package's slot list is wrong, a double id included. NEVER trusts a
 *  caller-supplied OAS body. */
export async function loadTrustedSlot(
  parentPackageName: string,
  slotId: string,
  verifiedSlots: AgentContextSlot[] | null = null,
): Promise<AgentContextSlot> {
  let slots = verifiedSlots;
  if (slots === null) {
    const oas = await readInstalledOas(parentPackageName);
    if (!oas) {
      throw new ContextRouteError(
        404,
        "oas_missing",
        `no installed OAS for parent package '${parentPackageName}'`,
      );
    }
    try {
      slots = readAgentContextSlotsFromOas(oas);
    } catch (err) {
      throw new ContextRouteError(
        422,
        "slots_invalid",
        `parent package '${parentPackageName}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const slot = slots.find((s) => s.slotId === slotId);
  if (!slot) {
    throw new ContextRouteError(
      404,
      "slot_missing",
      `no contextSlot '${slotId}' on parent package '${parentPackageName}'`,
    );
  }
  return slot;
}

export type DerivedContext = {
  actor: ActorContext;
  run: AgentRunRecord;
  projectId: string | undefined;
  /** Which binding resolved the run (#1193 W2 token-first vs legacy split) —
   *  carried so the route-level success trace (#1197) can name the path. */
  servedBy: ContextRouteServedBy;
  /** The run's TEMPLATE package (server-derived, NOT the body). The trust root
   *  for actor + audit-store scoping. */
  trustedPackageName: string;
  /** Run package, signed embedded owner, or owner of an installed marker. */
  trustedSlotPackageName: string;
  verifiedSlots: AgentContextSlot[] | null;
};

async function readRunFlow(runId: string, orgId: string): Promise<Record<string, unknown>> {
  const { readRunStepToolPolicy, RunStepToolPolicyRefusal } = await import("@cinatra-ai/agents/store");
  const missing = new ContextRouteError(403, "run_flow_missing", "No valid flow bound to this run");
  let source: string;
  try {
    source = (await readRunStepToolPolicy(runId, orgId)).source;
  } catch (error) {
    if (error instanceof RunStepToolPolicyRefusal) throw missing;
    throw error;
  }
  let flow: unknown;
  try {
    flow = JSON.parse(source);
  } catch {
    throw missing;
  }
  if (!flow || typeof flow !== "object" || Array.isArray(flow)) throw missing;
  return flow as Record<string, unknown>;
}

/** #907: checks that the calling step is a context step of the requested slot. */
function enforceContextAttestation(input: {
  req: Request;
  attestationHeader: string | null;
  a2aContextId: string | null;
  runOas: Record<string, unknown>;
  slotId: string;
  expectedKind: ContextNodeKind;
}): void {
  const { req, a2aContextId, runOas, slotId, expectedKind } = input;
  // The full fail-closed decision (context-id binding required, dedicated key
  // required, signature verify, OAS provenance re-anchor, slot + endpoint-kind
  // match) is a PURE function so it is exhaustively unit-testable. Here we only
  // supply the trusted context-id, the dedicated key, and the raw headers.
  const result = evaluateContextAttestation({
    key: process.env.CINATRA_CONTEXT_ATTEST_KEY,
    contextId: a2aContextId,
    nodeIdHeader: req.headers.get(CONTEXT_NODE_HEADER),
    attestationHeader: input.attestationHeader,
    runOas,
    slotId,
    expectedKind,
    // #1192: v2 attestations carry a signed expiry (replay window closed). A
    // legacy v1 (no-expiry) attestation is accepted transitionally so a freshly
    // deployed verifier still authenticates an as-yet-unrolled wayflow minter.
    // Set CINATRA_CONTEXT_ATTEST_ACCEPT_V1=0 to enforce v2-only once the wayflow
    // image has rolled.
    acceptLegacyV1: process.env.CINATRA_CONTEXT_ATTEST_ACCEPT_V1 !== "0",
  });
  if (!result.ok) {
    throw new ContextRouteError(403, result.code, result.message);
  }
  if (result.legacyV1) {
    // Transitional visibility: a legacy v1 (no-expiry) attestation was accepted.
    // Post-rollout this should stop appearing; then enforce v2-only via
    // CINATRA_CONTEXT_ATTEST_ACCEPT_V1=0.
    console.warn(
      "[context-attestation] accepted a legacy v1 (no-expiry) attestation — " +
        "transitional; the intra-run replay window is closed for v2 and v3. Once " +
        "the wayflow minter image has rolled, set CINATRA_CONTEXT_ATTEST_ACCEPT_V1=0.",
    );
  }
}

/**
 * The person for whom a run chooses and reads context, with their LIVE
 * standing. Null when that person has none.
 *
 * The ONE derivation for both: the context routes offer what this person may
 * see, and the reader of a picked item (`./context-item-read`, cinatra#7745)
 * asks it again at every reading. It carries no scope ceiling of the run; each
 * caller sets the one it works under.
 */
export async function deriveContextPersonForRun(
  run: Pick<AgentRunRecord, "id" | "orgId" | "runBy" | "sourceType" | "assignmentScopeSnapshot">,
): Promise<ActorContext | null> {
  if (!run.orgId || !run.runBy) return null;
  // The run-user actor with team + project visibility (canonical agent-run
  // actor pattern; mirrors packages/agents mcp/handlers.ts).
  // resolveAgentRunMcpActor returns null for a non-member/demoted run user —
  // fail CLOSED (never default to org-scoped "member").
  const mcpActor = await resolveAgentRunMcpActor({
    runId: run.id,
    runBy: run.runBy,
    orgId: run.orgId,
    sourceType: run.sourceType,
  });
  if (!mcpActor) return null;
  const teamIds = (await readTeamsForUser(run.runBy, run.orgId)).map((t) => t.id);
  const projectGrants = await readProjectGrantsForUser(run.runBy, run.orgId, {
    teamIds,
  });
  const actor = buildActorContextFromPrimitive(
    {
      actorType: "human",
      source: "agent",
      userId: run.runBy,
    } as Parameters<typeof buildActorContextFromPrimitive>[0],
    run.orgId,
    {
      platformRole: mcpActor.platformRole,
      actorOrganizationId: run.orgId,
      teamIds,
      projectGrants,
    },
  ) as unknown as ActorContext;

  // THE PERSONAL LAYER BELONGS TO A PERSON (cinatra#2815 S3, epic #2812).
  //
  // The actor above is built from `run.runBy`, which is durable OWNERSHIP and
  // not evidence that a person started THIS run: a schedule, a trigger or an
  // orchestrator child all keep a human owner. So a headless run was handed its
  // owner's own user axis, and the ownership filter then admitted that person's
  // PRIVATE artifacts into a run nobody was watching.
  //
  // The run's frozen snapshot is the authority on whether a person started it,
  // exactly as it is for assigned skills. When it names no originating human,
  // or names a different one, the user axis is REMOVED. Only that axis moves:
  // the team, project, organization and platform-role axes are what the run
  // legitimately carries, and the OBO ceiling still narrows all of them.
  //
  // The filter binds `principalId ?? null`, and `owner_id = NULL` matches no
  // row, so an absent axis contributes nothing rather than matching something
  // else. This actor resolves the candidates and reads the picked items; the
  // audit rows take their creator from the run, not from here.
  const originatingHumanUserId = resolveAssignmentScopeChain({
    snapshot: run.assignmentScopeSnapshot,
    durableOrgId: run.orgId,
  }).snapshot.originatingHumanUserId;

  return originatingHumanUserId && originatingHumanUserId === run.runBy
    ? actor
    : ({ ...actor, principalId: undefined } as unknown as ActorContext);
}

/** The project whose context a run reads, from the scopes saved with it. The run's
 *  own column answers only for a run without readable scopes. */
export function contextProjectOfRun(
  run: Pick<AgentRunRecord, "orgId" | "projectId" | "assignmentScopeSnapshot">,
): string | undefined {
  const { usedFallback, snapshot } = resolveAssignmentScopeChain({
    snapshot: run.assignmentScopeSnapshot,
    durableOrgId: run.orgId,
  });
  return normalizeProjectId(usedFallback ? run.projectId : (snapshot.projectId ?? null));
}

/** Resolve the run by token, build the run-user actor and verify slot ownership.
 *  A context step of an embedded agent that declares its slots carries a signed
 *  record. Throws ContextRouteError on failure.
 *
 *  `expectedKind` is the endpoint this call serves ("resolve" for
 *  /api/context-resolve, "finalize" for /api/context-finalize) — bound into the
 *  #907 attestation so a resolve attestation cannot be replayed on finalize. */
export async function deriveContextRouteContext(
  req: Request,
  body: {
    parentRunId: string;
    contextRecord?: string;
    parentPackageName: string;
    slotId: string;
    projectId?: unknown;
  },
  expectedKind: ContextNodeKind,
): Promise<DerivedContext> {
  // A v3 proof requires a signed record. The run id may be empty because the token names the run.
  // Whatever begins as v3 is one, so a cut-off proof is refused and never read as an older one.
  const attestationHeader = req.headers.get(CONTEXT_ATTESTATION_HEADER);
  const embedded = attestationHeader?.startsWith("v3");
  if (!embedded && !body.parentRunId) {
    throw new ContextRouteError(400, "invalid_body", "parentRunId is required");
  }
  // 1. Dual auth: bridge token (WayFlow TS) OR Bearer JWT (Python containers).
  if (!isAuthorizedBridgeRequest(req)) {
    const jwt = await verifyLangGraphBridgeToken(req);
    if (!jwt.ok) {
      throw new ContextRouteError(403, "forbidden", "bridge auth failed");
    }
  }
  // 2. Resolve the parent run. The dispatch-minted per-run token in the
  //    x-cinatra-run-token header is the ONLY accepted run identity (#1193
  //    legacy retirement): a single unique-index probe (verifyRunToken), no
  //    newest-wins tie-break, no fallback. A body id can never SELECT the run —
  //    only be cross-checked.
  //
  //    RETIRED HERE: the legacy `context_id` serving channel (the auth-injected
  //    x-cinatra-a2a-context-id header) and the legacy dev-loopback `body`
  //    channel. Both could promote a run from a signal weaker than the one
  //    credential, so both are gone; an absent or unresolvable token now fails
  //    CLOSED with a distinct stable code.
  //
  //    The context-id HEADER is still read and still required — it is the
  //    attestation context for the #907 per-node composed-child binding in step
  //    3, and a token-selected run cross-checks it. Retiring the channel means it
  //    no longer SELECTS a run, not that it left the wire.
  //
  //    Every first-party task carries a token: the worker dispatch mints one into the
  //    initial message, and each RESUMED leg mints its own into the A2A message metadata (see
  //    packages/agents/src/wayflow-run-token-carrier.ts). The resumed leg is the
  //    one that matters most here — the compiled context subflow interrupts at
  //    the HITL gate, so /api/context-finalize ALWAYS runs in a resumed task.
  const a2aContextId = req.headers.get("x-cinatra-a2a-context-id");
  const runTokenHeader = req.headers.get(RUN_TOKEN_HEADER);
  let run: AgentRunRecord | null = null;
  const servedBy: ContextRouteServedBy = "run_token";
  {
    // The token is the trust root. verifyRunToken hashes it and resolves the run
    // by the unique index. ABSENT and UNRESOLVABLE both fail CLOSED, with
    // DISTINCT codes so an operator can tell "the loader never attached a
    // credential" (a wiring/rollout fault) from "a credential was presented and
    // did not resolve" (tampering, or a run whose credentials were pruned).
    const verified = await verifyRunToken(runTokenHeader, readAgentRunByTokenHash);
    if (!verified.ok) {
      throw new ContextRouteError(
        403,
        verified.reason === "absent"
          ? "run_token_absent"
          : "run_token_unresolvable",
        verified.reason === "absent"
          ? "x-cinatra-run-token is required — run identity rides the run token only"
          : "x-cinatra-run-token did not resolve to a run",
      );
    }
    // Re-read the FULL record by the SERVER-derived id (never a body id) for the
    // downstream template/OBO/project fields. Defense-in-depth: the re-read must
    // not diverge from the verified {orgId, runBy} projection (a torn/rewritten
    // row) — deny on divergence.
    run = await readAgentRunById(verified.run.id);
    if (
      !run ||
      run.orgId !== verified.run.orgId ||
      run.runBy !== verified.run.runBy
    ) {
      throw new ContextRouteError(
        403,
        "run_token_divergent",
        "run-token row diverged from the verified projection",
      );
    }
    // If a context-id header is ALSO present it must name the SAME run — the two
    // dispatch-owned bindings cannot disagree. (A composed-child call still
    // REQUIRES the context-id for the #907 attestation in step 3; the run token
    // never substitutes for the attestation context.)
    if (a2aContextId) {
      const byCtx = await readAgentRunByContextId(a2aContextId);
      if (!byCtx || byCtx.id !== run.id) {
        throw new ContextRouteError(
          403,
          "run_mismatch",
          "x-cinatra-a2a-context-id does not match the run-token run",
        );
      }
    }
    // A supplied body parentRunId is cross-checked, never used to select.
    if (body.parentRunId && body.parentRunId !== run.id) {
      throw new ContextRouteError(
        403,
        "run_mismatch",
        `body parentRunId '${body.parentRunId}' does not match the run-token run`,
      );
    }
  }
  if (!embedded && body.contextRecord !== undefined) {
    throw new ContextRouteError(403, "attestation_missing", "contextRecord requires a v3 proof");
  }
  // #1193 run-token spine (W2): which-path-served metric for the W3 legacy-
  // removal gate — per-(kind, via) counter + info line (#1197). Ids only — the
  // raw token and its hash are NEVER logged.
  recordContextRouteResolutionPath({
    kind: expectedKind,
    via: servedBy,
    runId: run.id,
    contextId: a2aContextId,
  });
  if (!run.orgId || !run.runBy) {
    throw new ContextRouteError(
      403,
      "run_unscoped",
      "parent run has no org/runBy — refusing unscoped context resolution",
    );
  }
  if (!run.oboCeiling) {
    throw new ContextRouteError(
      403,
      "run_scope_missing",
      "parent run has no saved scope ceiling — refusing context resolution",
    );
  }
  // 3. Forged-body defense. The RUN's TEMPLATE package is the trust root
  //    (server-derived; an AgentRunRecord carries no packageName). A missing
  //    run package fails closed.
  const template = await readAgentTemplateById(run.templateId);
  const runPackageName = template?.packageName ?? null;
  if (!runPackageName) {
    throw new ContextRouteError(
      403,
      "package_unresolved",
      `run template '${run.templateId}' has no package name — cannot trust a slot source`,
    );
  }
  let trustedSlotPackageName = runPackageName;
  let verifiedSlots: AgentContextSlot[] | null = null;
  if (embedded) {
    const result = verifyContextRecord({
      key: process.env.CINATRA_CONTEXT_ATTEST_KEY,
      contextId: a2aContextId,
      nodeIdHeader: req.headers.get(CONTEXT_NODE_HEADER),
      attestationHeader,
      record: body.contextRecord ?? null,
      packageName: body.parentPackageName,
      slotId: body.slotId,
      expectedKind,
    });
    if (!result.ok) throw new ContextRouteError(403, result.code, result.message);
    trustedSlotPackageName = body.parentPackageName; // matched the signed owner
    verifiedSlots = result.slots;
  } else if (body.parentPackageName !== runPackageName) {
    // A placed step in an embedded copy that declares no slots uses v2. The run's stored
    // flow must bind this slot to exactly the named package, and the signed step must be
    // that slot's marked step.
    const runOas = await readRunFlow(run.id, run.orgId);
    enforceContextAttestation({
      req,
      attestationHeader,
      a2aContextId,
      runOas,
      slotId: body.slotId,
      expectedKind,
    });
    // #822: a child's slot is accepted only for the one package that the run's
    // own flow binds to it.
    const boundChildPackage = findBoundChildPackageForSlot(runOas, body.slotId);
    if (!boundChildPackage || boundChildPackage !== body.parentPackageName) {
      throw new ContextRouteError(
        403,
        "package_mismatch",
        `parentPackageName '${body.parentPackageName}' is not the package bound to slot '${body.slotId}' by the flow of run package '${runPackageName}'`,
      );
    }
    trustedSlotPackageName = boundChildPackage;
  }
  // Actor + audit-store scoping stays on the RUN package; slot loading uses the
  // verified owner (trustedSlotPackageName), never the raw body.
  const trustedPackageName = runPackageName;
  // 4. The run-user actor, or a refusal when that person has no standing.
  const contextActor = await deriveContextPersonForRun(run);
  if (!contextActor) {
    throw new ContextRouteError(
      403,
      "actor_unresolved",
      "run user is not a current member of the run org — refusing context resolution",
    );
  }

  // The scopes saved with the run at its start, for a child run also when they
  // were composed with those of its parent. None is derived here.
  contextActor.oboCeiling = run.oboCeiling;

  // THE RUN'S FROZEN SCOPES DECIDE THE PROJECT (cinatra#2815 S3, epic #2812).
  //
  // The body value used to FILL IN for a run that names no project, so a caller
  // chose which project's context an agent run read: a run with none, whose
  // owner can reach project P, was narrowed to P on the strength of a request
  // field. The run's own scope is the authority, and a body project it does not
  // name is REFUSED rather than quietly honoured or quietly dropped, because a
  // caller that asked for a different project must learn that it did not get
  // one. Both routes derive their context here, so resolve and finalize answer
  // the same way by construction.
  //
  // The frozen snapshot is preferred, and the mutable column is the fallback
  // for a run whose payload predates it: that is the same order every other
  // scope decision on this road takes.
  const projectId = contextProjectOfRun(run);
  const requestedProjectId = normalizeProjectId(body.projectId);
  if (requestedProjectId !== undefined && requestedProjectId !== projectId) {
    throw new ContextRouteError(
      422,
      "project_outside_run_scope",
      `project '${requestedProjectId}' is not the project this run was created in`,
    );
  }

  return {
    actor: contextActor,
    run,
    projectId,
    servedBy,
    trustedPackageName,
    trustedSlotPackageName,
    verifiedSlots,
  };
}

/** Resolve candidates for a slot via the existing resolver + server-side
 *  installed-extension discovery.
 *
 *  cinatra#1430 "capture at RESOLUTION time": BEFORE resolving, capture (or
 *  keyed-reuse) content snapshots for the actor-visible CLAIMED typed rows
 *  matching the slot — a typed row only becomes a candidate WITH a concrete
 *  representation revision id, which its snapshot provides. Capture is
 *  fail-soft per row (a redaction-blocked/oversized row is skipped, never
 *  fails the resolution) and idempotent (unchanged rows reuse). */
export async function resolveCandidates(input: {
  actor: ActorContext;
  slot: AgentContextSlot;
  projectId: string | undefined;
  /** Forwarded to the resolver. The manifest-wide planner asks for `false`,
   *  because it applies `maxItems` itself after its cross-slot dedupe. */
  applyMaxItems?: boolean;
}): Promise<ContextCandidate[]> {
  const installedExtensions = getInstalledExtensionDescriptors();
  const capture = await captureSnapshotsForContextSlot({
    actor: input.actor,
    slot: input.slot,
    projectId: input.projectId,
    installedExtensions,
  });
  const refs = resolveContextSlot({
    actor: input.actor,
    slot: input.slot,
    projectId: input.projectId,
    installedExtensions,
    // Claimed rows resolve ONLY through the snapshots pinned at THIS
    // resolution (never "latest revision") — see ResolveContextSlotInput.
    snapshotPins: capture.pins,
    ...(input.applyMaxItems !== undefined ? { applyMaxItems: input.applyMaxItems } : {}),
  });
  return refs as ContextCandidate[];
}
