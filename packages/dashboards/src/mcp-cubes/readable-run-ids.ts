import "server-only";

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import type { SecurityContext } from "@cinatra-ai/sdk-dashboard";
import { readRunIdsForDashboard } from "@/lib/dashboards/readable-run-ids";

export async function getReadableRunIds(sc: SecurityContext): Promise<string[]> {
  const frame = mcpRequestContextStorage.getStore();
  if (!frame) return [];
  const a2a = frame.a2aActorContext;
  const tokenScopes = a2a ? a2a.tokenScopes : (frame as { tokenScopes?: string[] }).tokenScopes;
  const shared = {
    tokenScopes,
    oboCeiling: frame.oboCeiling,
    platformRole: a2a || frame.oboCeiling || tokenScopes
      ? frame.platformRole
      : sc.isPlatformAdmin ? "platform_admin" as const : "member" as const,
  };
  return readRunIdsForDashboard({
    actor: a2a ? {
      ...shared,
      actorType: "a2a",
      source: "a2a",
      userId: a2a.userId,
      orgId: a2a.orgId,
      teamIds: a2a.teamIds,
      projectGrants: a2a.projectGrants,
    } : {
      ...shared,
      actorType: "model",
      source: "agent",
      userId: frame.userId ?? undefined,
      orgId: frame.orgId,
      orgRole: frame.orgRole,
    },
    organizationIds: sc.accessibleOrgIds,
  });
}
