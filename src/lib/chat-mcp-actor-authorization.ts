import "server-only";

import { type ChatMcpActor, verifyChatMcpActorToken } from "@/lib/chat-mcp-actor-token";
import { answerRuns } from "@/lib/assistant-answer-store";

/**
 * The actor that the MCP transport gets from the token of the signed-in chat
 * (cinatra#7964).
 *
 * The provider calls most tools of a chat answer by itself, with this token. It
 * goes on for a moment after the answer was stopped or closed, and nobody waits for
 * those calls. So the token names the run of its answer, and it is refused as soon
 * as that answer has ended or was asked to stop, and also when no server renews it any
 * more, because the end of an answer can fail to be stored (`answerRuns`). The token of
 * the public window has the same rule (`widget-mcp-actor-authorization.ts`).
 *
 * An answer whose page went away has not ended. Its token works until its end.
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
