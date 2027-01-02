import "server-only";
import type { SecurityContext } from "@cinatra-ai/sdk-dashboard";

import { readUserIsPlatformAdminStrict } from "@/lib/better-auth-db";
import { readRunIdsForDashboard } from "@/lib/dashboards/readable-run-ids";
import { getRuntimeCubeRegistration } from "../cubes/runtime-cube-registry";

// Access is decided at the start of each request; a change made while a request
// runs is seen by the next one. The route shares one context across a batch.
// Cache the pending lookup too.
const runsByContext = new WeakMap<SecurityContext, Promise<readonly string[] | null>>();

async function resolveReadableRunIds(ctx: SecurityContext) {
  return readRunIdsForDashboard({
    actor: {
      actorType: "human",
      source: "ui",
      userId: ctx.userId,
      orgId: ctx.organizationId,
      // A failed read of the role is an error, not "no administrator".
      platformRole: await readUserIsPlatformAdminStrict(ctx.userId) ? "platform_admin" : "member",
    },
    organizationIds: ctx.accessibleOrgIds,
  });
}

export async function withReadableRunsForCube(
  ctx: SecurityContext,
  cubeId: string,
): Promise<SecurityContext> {
  if (
    cubeId !== "agent_runs" &&
    getRuntimeCubeRegistration(cubeId)?.descriptor.fromTable !== "agent_runs"
  ) {
    return ctx;
  }

  let pending = runsByContext.get(ctx);
  if (!pending) {
    // Null says the list could not be read: the query answers with an error, not with no runs.
    pending = resolveReadableRunIds(ctx).catch(() => null);
    runsByContext.set(ctx, pending);
  }
  return { ...ctx, readableRunIds: await pending };
}
