import "server-only";

import { type ChatMcpActor, verifyChatMcpActorToken } from "@/lib/chat-mcp-actor-token";
import { checkAnswer } from "@/lib/assistant-answer-store";

/**
 * The actor that the MCP transport gets from the token of the signed-in chat
 * (cinatra#7964).
 *
 * The provider calls most tools of a chat answer by itself, with this token. It
 * goes on for a moment after the answer was stopped or closed, and nobody waits for
 * those calls. So the token names the run of its answer, and it is refused as soon
 * as that answer has ended or was asked to stop. It asks the question that the run
 * itself asks before a tool. The token of the public window has the same rule
 * (`widget-mcp-actor-authorization.ts`).
 *
 * An answer whose page went away has not ended. Its token works until its end.
 *
 * - A call that was let in before is carried out to its end.
 * - An agent that the answer started has a token of its own and goes on.
 * - A token without a run stays valid until it expires. Two roads make one: a server
 *   from before this rule, and the box under a run, whose answers have no row.
 *
 * It returns null like for a wrong signature, and then the transport answers 401: a
 * token of this kind is no access token of an OAuth client. It does the same when the
 * database does not reply, and the process does not stand still while it waits.
 */
export async function resolveChatDelegatedActorForTransport(
  input: Parameters<typeof verifyChatMcpActorToken>[0],
): Promise<(ChatMcpActor & { answerRunId?: string }) | null> {
  const verified = verifyChatMcpActorToken(input);
  if (!verified) return null;
  const { turnRunId, ...actor } = verified;
  if (turnRunId === undefined) return actor;
  const order = await checkAnswer(turnRunId, { renew: false }).catch((err) => {
    console.error(`[chat-mcp] the answer of run ${turnRunId} could not be checked:`, err instanceof Error ? err.message : err);
    return "ended" as const;
  });
  return order === "go-on" ? { ...actor, answerRunId: turnRunId } : null;
}
