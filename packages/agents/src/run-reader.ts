import "server-only";

import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { isPlatformAdmin, resolveActorGrantsForUserInOrg, type getAuthSession } from "@/lib/auth-session";
import type { ActorRoleHints } from "./auth-policy";

/**
 * The signed-in person as the reader of a run (cinatra#6965): who they are, and their role, teams
 * and projects in their active organization.
 *
 * A run can be opened to a team or to a project. `readAgentRunById` can only see that its reader
 * belongs to one when the reader's memberships are handed to it; a page that leaves them out
 * refuses exactly the people the run was opened to. Every page and route that reads a run for the
 * signed-in person builds the reader here.
 */
export async function runReaderFromSession(
  session: Awaited<ReturnType<typeof getAuthSession>>,
  source: "ui" | "route" = "ui",
): Promise<{ actor: PrimitiveActorContext; roles: ActorRoleHints }> {
  const userId = session?.user?.id ?? undefined;
  const organizationId = session?.session?.activeOrganizationId ?? undefined;
  return {
    actor: { actorType: "human", source, userId },
    roles: {
      platformRole: isPlatformAdmin(session) ? "platform_admin" : "member",
      actorOrganizationId: organizationId,
      ...(userId && organizationId ? await resolveActorGrantsForUserInOrg(userId, organizationId) : {}),
    },
  };
}
