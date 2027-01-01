// The expiry of a run's event log follows the run's status (cinatra#7854): the log
// of an ended run expires, the log of a run that goes on does not. A run stopped at a
// question it can wait at again keeps its log as long as the conversation of that
// question (cinatra#7462).
import { expireRunStream, keepRunStream } from "@cinatra-ai/a2a";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { TERMINAL_RUN_STATUSES, WAITING_CONVERSATION_MAX_AGE_DAYS, type AgentRunStatus } from "./run-status";
import { agentRuns, agentRunWaitingConversations } from "./schema";

/**
 * Sets the expiry after a committed status change, `ended` for one that ended the
 * run. The change of another process can reach the event log in another order than
 * the statuses were committed. So the status is read again after each change, and
 * the expiry is set anew when it says something else by then. Whichever change
 * comes last, a look at the committed status follows it.
 *
 * It never fails the status change. A failure is told: it can cost the log of a
 * run that goes on.
 */
export function settleRunLogExpiry(runId: string, ended: boolean): void {
  void follow(runId, ended).catch((err) => console.error("[run-log-expiry] the expiry of the log of run %s may be wrong: %o", runId, err));
}

async function follow(runId: string, ended: boolean, canWaitAgain = false): Promise<void> {
  if (!ended) await keepRunStream(runId);
  else if (canWaitAgain) await expireRunStream(runId, WAITING_CONVERSATION_MAX_AGE_DAYS * 24 * 3600);
  else await expireRunStream(runId);
  const [run] = await db.select({ status: agentRuns.status }).from(agentRuns).where(eq(agentRuns.id, runId));
  // No row: the run was deleted, and a log without an expiry would stay for ever.
  if (!run) return ended && !canWaitAgain ? undefined : expireRunStream(runId);
  const endedNow = TERMINAL_RUN_STATUSES.has(run.status as AgentRunStatus);
  const canWaitAgainNow = run.status === "stopped" && (await keepsConversation(runId));
  if (endedNow !== ended || canWaitAgainNow !== canWaitAgain) await follow(runId, endedNow, canWaitAgainNow);
}

async function keepsConversation(runId: string): Promise<boolean> {
  const w = agentRunWaitingConversations;
  return (await db.select({ runId: w.runId }).from(w).where(eq(w.runId, runId))).length > 0;
}
