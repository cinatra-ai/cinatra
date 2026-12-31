import "server-only";

import { type ChatMcpActor, verifyChatMcpActorToken } from "@/lib/chat-mcp-actor-token";
import { answerRuns } from "@/lib/assistant-answer-store";

/**
 * The actor that the MCP transport gets from the token of the signed-in chat
 * (cinatra#7964).
 *
 * The provider calls most tools of a chat answer by itself, with this token. It names
 * the run of its answer, and it works only while this answer runs (`answerRuns`): until
 * its end, a request to stop it, or 20 seconds after its server renewed it for the last
 * time. The token of the public window names its run too, and has a check of its own
 * (`widget-mcp-actor-authorization.ts`).
 *
 * An answer that goes on without its page has not ended. Its token works until its end.
 *
 * - A call that was let in before is carried out to its end.
 * - An agent that the answer started has a token of its own and goes on.
 * - A token without a run stays valid until it expires. The box under a run makes one,
 *   because its answers have no row.
 *
 * It returns null like for a wrong signature, and then the transport answers 401: a
 * token of this kind is no access token of an OAuth client. It does the same when the
 * database does not reply, and the process does not stand still while it waits.
 */
export async function resolveChatDelegatedActorForTransport(
  input: Parameters<typeof verifyChatMcpActorToken>[0],
): Promise<ChatMcpActor | null> {
  const verified = verifyChatMcpActorToken(input);
  if (!verified) return null;
  const { turnRunId, ...actor } = verified;
  if (turnRunId === undefined) return actor;
  const runs = await answerRuns(turnRunId).catch((err) => {
    console.error(`[chat-mcp] the answer of run ${turnRunId} could not be checked:`, err instanceof Error ? err.message : err);
    return false;
  });
  return runs ? actor : null;
}
