import "server-only";
// cinatra#5989: the paused conversation of a run that waits at a question. The flow runtime keeps its conversations in
// memory only; it hands the one of a waiting run to the host (src/app/api/agents/waiting-conversation) and takes it back
// when the answer comes, so a restarted runtime goes on from the step that asked. One row per run, encrypted. A run
// stopped at an unanswered question keeps it, until the longest age. Nothing here logs or throws any part of the content.
import { and, eq, notInArray, sql } from "drizzle-orm";
import { decryptSecret, encryptSecret } from "@/lib/instance-secrets";
import { db } from "./db";
import { TERMINAL_RUN_STATUSES, WAITING_CONVERSATION_MAX_AGE_DAYS, type AgentRunStatus } from "./run-status";
import { agentRuns, agentRunWaitingConversations } from "./schema";

/** Binds the encrypted text to its run: a row copied to another run does not decrypt. */
const boundTo = (runId: string) => `agent-run-waiting-conversation:${runId}`;

export type WaitingConversationKey = { runId: string; contextId: string; flowSha256: string };

/** Keep the conversation of a waiting run, in place of an earlier one. False, and nothing is written, when the run has
 *  ended or is stopped, or runs in another conversation. The run row stays locked until the row is written, so a run
 *  that ends at the same time deletes it. */
export async function keepWaitingConversation(
  input: WaitingConversationKey & { taskId: string; conversation: string },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ orgId: agentRuns.orgId })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.id, input.runId),
          eq(agentRuns.a2aContextId, input.contextId),
          notInArray(agentRuns.status, [...TERMINAL_RUN_STATUSES]),
        ),
      )
      .for("share");
    if (!run) return false;
    const row = {
      orgId: run.orgId,
      contextId: input.contextId,
      taskId: input.taskId,
      flowSha256: input.flowSha256,
      ...encryptSecret(input.conversation, boundTo(input.runId)),
      createdAt: sql`now()`,
    };
    await tx
      .insert(agentRunWaitingConversations)
      .values({ runId: input.runId, ...row })
      .onConflictDoUpdate({ target: agentRunWaitingConversations.runId, set: row });
    return true;
  });
}

const fresh = sql<boolean>`${agentRunWaitingConversations.createdAt} > now() - make_interval(days => ${WAITING_CONVERSATION_MAX_AGE_DAYS})`;

export async function hasWaitingConversation(
  run: { id: string; orgId: string; a2aTaskId: string | null; a2aContextId: string | null },
  tx?: typeof db,
): Promise<boolean> {
  if (!run.a2aTaskId || !run.a2aContextId) return false;
  const w = agentRunWaitingConversations;
  const query = (tx ?? db).select({ id: w.runId }).from(w).where(and(
    eq(w.runId, run.id), eq(w.orgId, run.orgId), eq(w.taskId, run.a2aTaskId), eq(w.contextId, run.a2aContextId), fresh,
  ));
  return (await (tx ? query.for("share") : query)).length > 0;
}

export type TakenConversation =
  | { outcome: "none" }
  | { outcome: "changed" }
  | { outcome: "found"; conversation: string };

/** Take the conversation of a run whose answer arrived. The row is deleted whatever the outcome, so it is used once.
 *  `changed`: the runtime now executes another flow than the one that asked. `none`: no row, or one that must not be
 *  used (another conversation, an earlier question than the one the run waits at, too old, or the run has ended). */
export async function takeWaitingConversation(key: WaitingConversationKey): Promise<TakenConversation> {
  const [row] = await db
    .delete(agentRunWaitingConversations)
    .where(eq(agentRunWaitingConversations.runId, key.runId))
    .returning({
      contextId: agentRunWaitingConversations.contextId,
      taskId: agentRunWaitingConversations.taskId,
      flowSha256: agentRunWaitingConversations.flowSha256,
      ciphertext: agentRunWaitingConversations.ciphertext,
      iv: agentRunWaitingConversations.iv,
      fresh,
    });
  if (!row || !row.fresh || row.contextId !== key.contextId) return { outcome: "none" };
  const [run] = await db
    .select({ status: agentRuns.status, a2aTaskId: agentRuns.a2aTaskId })
    .from(agentRuns)
    .where(eq(agentRuns.id, key.runId));
  if (!run || TERMINAL_RUN_STATUSES.has(run.status as AgentRunStatus)) return { outcome: "none" };
  if (run.a2aTaskId && run.a2aTaskId !== row.taskId) return { outcome: "none" };
  if (row.flowSha256 !== key.flowSha256) return { outcome: "changed" };
  return { outcome: "found", conversation: decryptSecret(row, boundTo(key.runId)) };
}
