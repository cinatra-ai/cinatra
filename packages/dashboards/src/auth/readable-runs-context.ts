import "server-only";
import type { SecurityContext } from "@cinatra-ai/sdk-dashboard";

import { readUserIsPlatformAdmin } from "@/lib/better-auth-db";
import { readRunIdsForDashboard } from "@/lib/dashboards/readable-run-ids";
import { getRuntimeCubeRegistration } from "../cubes/runtime-cube-registry";

// The route shares one context across a batch. Cache the pending lookup too.
const runsByContext = new WeakMap<SecurityContext, Promise<readonly string[] | undefined>>();

async function resolveReadableRunIds(ctx: SecurityContext) {
  return readRunIdsForDashboard({
    actor: {
      actorType: "human",
      source: "ui",
      userId: ctx.userId,
      orgId: ctx.organizationId,
      platformRole: await readUserIsPlatformAdmin(ctx.userId) ? "platform_admin" : "member",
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
    // The cube denies all rows when the list is unavailable.
    pending = resolveReadableRunIds(ctx).catch(() => undefined);
    runsByContext.set(ctx, pending);
  }
  return { ...ctx, readableRunIds: await pending };
}
