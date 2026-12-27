import "server-only";

import { type ChatMcpActor, verifyChatMcpActorToken } from "@/lib/chat-mcp-actor-token";
import { readAssistantTurnActivityByRunId } from "@/lib/assistant-thread-store";

/**
 * The actor that the MCP transport gets from the token of the signed-in chat
 * (cinatra#7964).
 *
 * The provider calls most tools of a chat answer by itself, with this token. It
 * goes on for a moment after the answer was stopped or closed, and nobody waits for
 * those calls. So the token names the run of its answer, and it is refused as soon
 * as that answer has ended or was asked to stop. The token of the public window has
 * the same rule and asks the same function (`widget-mcp-actor-authorization.ts`).
 *
 * - A call that was let in before is carried out to its end.
 * - An agent that the answer started has a token of its own and goes on.
 * - A token without a run stays valid until it expires. Two roads make one: a server
 *   from before this rule, and the box under a run, whose answers have no row.
 *
 * It returns null like for a wrong signature, and then the transport answers 401: a
 * token of this kind is no access token of an OAuth client.
 */
export function resolveChatDelegatedActorForTransport(
  input: Parameters<typeof verifyChatMcpActorToken>[0],
): ChatMcpActor | null {
  const verified = verifyChatMcpActorToken(input);
  if (!verified) return null;
  const { turnRunId, ...actor } = verified;
  if (turnRunId !== undefined && readAssistantTurnActivityByRunId(turnRunId) !== "active") return null;
  return actor;
}
