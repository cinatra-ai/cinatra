import "server-only";

// The scope ceiling an agent_run launch composes onto when another run starts
// it (cinatra#6285). Extracted verbatim from handlers.ts (no behavior change)
// so the agent_run handler stays under the file-size ratchet ceiling.

import { parseOboCeilingChain, type OboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";
import { readAgentRunRowForOrgWriteAuthority } from "../org-write-run-row";

/** Stable code carried by OboCeilingCompositionError: branch on the CODE, not
 *  `instanceof`, as project dispatch and the A2A executor do. */
const OBO_CEILING_DISJOINT_CODE = "AGENT_OBO_CEILING_DISJOINT";

/**
 * The answer for a start that failed because the starter's chain is provably
 * disjoint from the child's ceiling, else null (the caller then uses its own
 * failure mapping).
 */
export function oboCeilingStartFailure(err: unknown): { error: string; code: string } | null {
  return (err as { code?: string } | null)?.code === OBO_CEILING_DISJOINT_CODE
    ? { error: "The starting run's scope does not cover this agent. Nothing was started.", code: OBO_CEILING_DISJOINT_CODE }
    : null;
}

/**
 * The scope ceiling a child run composes onto when another run starts it.
 *
 * A run started by another run is never wider than that run. The verified
 * starter (the signed agent-run delegation or the verified run seam) is read
 * SERVER-SIDE and its PERSISTED chain is the compose operand, exactly as
 * project dispatch reads its parent run; createAgentRun derives the child's
 * own anchor and folds this chain in, and a provably-disjoint chain fails
 * closed before any insert.
 *
 * The stored column is read RAW, because the record reader turns a malformed
 * chain into null and so cannot tell it from no chain at all:
 *   - no starter row in this organization: refused, nothing is started;
 *   - no ceiling recorded (SQL NULL): the meaning project dispatch gave a null
 *     parent ceiling, nothing to compose; the child keeps its own agent's
 *     ceiling, narrowed by the frame's own ceiling when the frame has one;
 *   - a stored value that is not a valid chain (unparseable, empty, wrong
 *     shape): refused, nothing is started.
 * Without a starter only the frame's own ceiling is passed (set for agent-run
 * OBO frames only), so a call outside a run frame carries none and is
 * unchanged.
 */
export async function starterRunCeiling(
  starterRunId: string | null,
  organizationId: string,
  frameCeiling: OboCeilingChain | null | undefined,
): Promise<OboCeilingChain | null> {
  if (!starterRunId) return frameCeiling ?? null;
  const starter = await readAgentRunRowForOrgWriteAuthority(starterRunId);
  if (!starter || starter.orgId !== organizationId) {
    throw new Error("The verified starter run could not be read in this organization; no child was started.");
  }
  const raw = starter.oboCeiling;
  if (raw === null || raw === undefined) return frameCeiling ?? null;
  const chain = typeof raw === "string" ? parseOboCeilingChain(raw) : null;
  if (!chain) {
    throw new Error("The verified starter run's stored scope ceiling is not a valid chain; no child was started.");
  }
  return chain;
}
