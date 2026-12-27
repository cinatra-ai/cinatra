import "server-only";

/**
 * Gate an MCP primitive on platform_admin.
 *
 * The role is the caller's own, answered by `actorContextFromMcpRequest`: the
 * role the actor envelope states (a cookie session or the localhost dev bypass
 * of `packages/mcp-server/src/dev-admin-bypass.ts` stamps one), else the
 * caller's own session, else the stored role of the caller's own user id. A
 * caller without a user id and without a stated role is refused.
 *
 * Throws `PrimitiveInvocationError({ code: "not_admin" })` on rejection.
 * Returns `void` on success.
 */

import { PrimitiveInvocationError } from "@cinatra-ai/mcp-client";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { actorContextFromMcpRequest } from "@cinatra-ai/agents/auth-policy";

export async function requireAdminActor(
  actor: PrimitiveActorContext,
): Promise<void> {
  // A stated administrator needs no further read.
  if (actor.platformRole === "platform_admin") return;

  try {
    // The platform role has no organization, so none is passed.
    const ctx = await actorContextFromMcpRequest(actor, null);
    if (ctx.platformRole === "platform_admin") return;
  } catch {
    // A failed read makes nobody an administrator.
  }

  throw new PrimitiveInvocationError({
    code: "not_admin",
    message: "Admin role required for this operation.",
    retryable: false,
  });
}
