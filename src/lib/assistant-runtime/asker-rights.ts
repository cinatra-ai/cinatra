import "server-only";
/**
 * The rights of the person who wrote a message that waits, at the moment when it is sent
 * (cinatra#7965). That can be long after the person wrote it, and no page has to be open.
 * So nothing here asks a session, and nothing is taken from the message but the names.
 *
 * NO RIGHT AND NOT KNOWN ARE TWO THINGS. "No right" is a clear answer of the database: the
 * message is refused. A read that fails throws: nobody knows, and the server looks again.
 */
import { authorizeThreadForTurn } from "@/lib/assistant-runtime/ag-ui-stream-route";
import type { ChatTurnInput } from "@/lib/assistant-runtime/chat-turn";
import { resolveOrgRoleForUser, resolveUserContextForUserId } from "@/lib/auth-session";

/**
 * The person as a turn needs them, with the role of today. Null: not a member of the
 * organization any more, or may not write in this conversation any more. A message without
 * an organization is refused too: nothing says what the person may use.
 */
export async function rightsOfAsker(input: {
  userId: string;
  orgId: string | null;
  threadId: string;
}): Promise<ChatTurnInput["person"] | null> {
  const { userId, orgId, threadId } = input;
  if (!orgId || !(await resolveOrgRoleForUser(orgId, userId))) return null;
  const person = await resolveUserContextForUserId(userId, { activeOrganizationId: orgId });
  const isAdmin = person.platformRole === "platform_admin";
  const allowed = authorizeThreadForTurn({ threadId, callerId: userId, isAdmin, sessionOrgId: orgId });
  return allowed.ok ? { ...person, userId } : null;
}
