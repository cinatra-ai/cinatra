/**
 * cinatra#6469: whether an answer of the runtime says that the run stands at its stop for held calls. A module of its own:
 * only the handler of every answer asks it (execution.ts), and it tells its caller what became of the stop.
 */
import { gateNodeClaimForm } from "@/lib/agent-run-token";

/** What became of an answer that reports the stop: the stop is recorded; the run ends as failed in its place; neither could be
 *  written, and a later try owes it; or the run had gone on before, and the answer changed nothing. */
export type HeldCallsStopOutcome = "recorded" | "failed" | "owed" | "late";

/** The key a pause's claim stands under in the metadata of a message. */
export const CINATRA_GATE_NODE_METADATA_KEY = "cinatra_gate_node";

/** What stands under the claim's key on a message, unread and unchecked. */
export function rawGateNodeClaim(message: unknown): unknown {
  const metadata = (message as { metadata?: unknown } | null | undefined)?.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  return (metadata as Record<string, unknown>)[CINATRA_GATE_NODE_METADATA_KEY];
}

/** The form of the claim decides alone: one message of the list or of the status that says h1 is enough, whatever the state
 *  and the other fields of the task are. */
export function namesStopForHeldCalls(task: unknown): boolean {
  const { history, status } = (task ?? {}) as { history?: unknown; status?: { message?: unknown } | null };
  return [...(Array.isArray(history) ? history : []), status?.message].some((message) => gateNodeClaimForm(rawGateNodeClaim(message)) === "h1");
}
