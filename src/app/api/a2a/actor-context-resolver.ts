import "server-only";

import type { ActorContext } from "@/lib/authz/actor-context";
import { POLICY_VERSION } from "@/lib/authz/actor-context";

// Boot-time guard: crash the process if A2A_DEV_BYPASS is set in
// production. This complements the per-request check below (defense in
// depth) and surfaces misconfiguration immediately at startup.
//
// Exempt `next build` page-data collection from the boot guard: during local
// `pnpm build` against a dev `.env.local`, NODE_ENV is automatically
// "production" and A2A_DEV_BYPASS=true, but the build is just collecting
// metadata, not serving requests. The per-request guard below still fires at
// runtime; this only relaxes the module-load guard during the build phase so
// the build can complete.
if (
  process.env.A2A_DEV_BYPASS === "true" &&
  process.env.NODE_ENV === "production" &&
  process.env.NEXT_PHASE !== "phase-production-build"
) {
  throw new Error(
    "A2A_DEV_BYPASS must not be set in production (server-only module load aborted)",
  );
}

/**
 * Pure resolver for the originating ActorContext of an inbound /api/a2a
 * request. Two branches:
 *
 *   1. Service account — verifyA2AAccessToken answers every accepted token
 *      with the account's ctx. Pass-through.
 *   2. Dev bypass — a local caller without a token, on a development instance
 *      with A2A_DEV_BYPASS=true: the only caller that is accepted without a
 *      ctx. It is a loopback worker that owns no run and stands for no person.
 *
 * Anything else returns { kind: "error", code: "ACTOR_CONTEXT_UNRESOLVABLE" }
 * — fail-closed at the auth boundary.
 *
 * The resolver itself is pure; all I/O (the default org) is
 * supplied via the `deps` slot so unit tests can run without DB access.
 */

export type A2AAuthResultLike =
  | { ok: true; subject: string; actorContext?: ActorContext }
  | { ok: false; response: Response };

export type ResolveA2AActorContextDeps = {
  // A2A_DEV_BYPASS resolves a real default org via this helper so the
  // dev-bypass loopback ctx has a concrete organizationId. Returns null when
  // no default org is found (CI without seeded auth), in which case the
  // resolver returns ACTOR_CONTEXT_UNRESOLVABLE rather than fabricating an
  // undefined organization.
  resolveDefaultOrgId: () => Promise<string | null>;
};

export type ResolveA2AActorContextOutcome =
  | { kind: "ok"; actorContext: ActorContext }
  | { kind: "error"; code: "ACTOR_CONTEXT_UNRESOLVABLE"; message: string };

export async function resolveA2AActorContext(args: {
  authResult: A2AAuthResultLike;
  env: { A2A_DEV_BYPASS?: string };
  deps: ResolveA2AActorContextDeps;
}): Promise<ResolveA2AActorContextOutcome> {
  const { authResult, env, deps } = args;
  if (!authResult.ok) {
    // Caller is responsible for handling auth failures BEFORE invoking the
    // resolver — defensive guard.
    return {
      kind: "error",
      code: "ACTOR_CONTEXT_UNRESOLVABLE",
      message: "auth failed before ActorContext resolution",
    };
  }

  // Branch 1 — service-account JWT.
  if (authResult.actorContext) {
    return { kind: "ok", actorContext: authResult.actorContext };
  }

  // The caller names a run by its task id, and that says nothing about who the caller is: the run's
  // owner is never taken for the caller (cinatra#6964).

  // Branch 2 — dev bypass.
  // Hard-fail in production. A2A_DEV_BYPASS synthesizes an unscoped loopback
  // ActorContext that combined with workspace-visibility rows (no actor
  // predicate in the workspace clause) leaks every workspace-visibility row
  // across orgs. Crash the request before the bypass branch fires if
  // NODE_ENV=production.
  if (env.A2A_DEV_BYPASS === "true") {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "A2A_DEV_BYPASS must not be set in production (refusing to synthesize loopback ActorContext)",
      );
    }
    // Synthesize a real orgId via resolveDefaultOrgId(). Dev-bypass contexts
    // must carry a concrete organizationId so the OrgIdRequiredError gate does
    // not reject every dev-bypass request.
    const devOrgId = await deps.resolveDefaultOrgId();
    if (!devOrgId) {
      return {
        kind: "error",
        code: "ACTOR_CONTEXT_UNRESOLVABLE",
        message: "A2A_DEV_BYPASS=true but no default org found",
      };
    }
    return {
      kind: "ok",
      actorContext: {
        principalType: "InternalWorker",
        principalId: "dev-bypass-loopback",
        organizationId: devOrgId,
        teamIds: [],
        projectIds: [],
        authSource: "a2a",
        policyVersion: POLICY_VERSION,
      },
    };
  }

  return {
    kind: "error",
    code: "ACTOR_CONTEXT_UNRESOLVABLE",
    message: "Cannot resolve ActorContext for this A2A call",
  };
}
