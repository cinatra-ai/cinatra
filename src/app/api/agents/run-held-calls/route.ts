import "server-only";
import { NextResponse } from "next/server";
import { readAgentRunByContextId } from "@cinatra-ai/agents";
import { HeldCallsRefusal, stepLeftWaitingCalls } from "@cinatra-ai/agents/run-held-calls";
import {
  verifySourceBoundRunStep,
  RUN_RAW_SOURCE_HEADER, RUN_EXECUTED_SOURCE_HEADER, RUN_DECLARATION_SOURCE_HEADER, RUN_EXECUTION_ATTEMPT_HEADER,
  RUN_STEP_NODE_HEADER, RUN_STEP_ATTESTATION_HEADER,
} from "@/lib/agent-run-token";
import { isAuthorizedBridgeRequest } from "@/lib/wayflow-bridge-auth";

// cinatra#6469: the flow runtime asks here, in a step of its own after an AI step, whether that step left calls that
// wait for a person. The body is not read: the step and the run come from the asking step's signed identity.
//   200  { verdict: "clear" } the run goes on, { verdict: "waiting" } it stops at the next step;
//   401  no bridge token;
//   403  the signed identity (`s2`) does not verify, it is no such step, or the run no longer runs under it;
//   500  the record could not be read.
// Every answer but 200 stops the run: it never goes on without an answer.

const refuse = (status: number, error: string) => NextResponse.json({ error }, { status });

export async function POST(req: Request): Promise<NextResponse> {
  try {
    if (!isAuthorizedBridgeRequest(req)) return refuse(401, "unauthorized");
    const key = process.env.CINATRA_CONTEXT_ATTEST_KEY;
    const proof = verifySourceBoundRunStep({
      key: key && key.trim() !== "" ? key : null,
      contextId: req.headers.get("x-cinatra-a2a-context-id"),
      node: req.headers.get(RUN_STEP_NODE_HEADER),
      executionAttemptId: req.headers.get(RUN_EXECUTION_ATTEMPT_HEADER),
      attestation: req.headers.get(RUN_STEP_ATTESTATION_HEADER),
      sourceSha256: req.headers.get(RUN_RAW_SOURCE_HEADER),
      executedSourceSha256: req.headers.get(RUN_EXECUTED_SOURCE_HEADER),
      declarationSourceSha256: req.headers.get(RUN_DECLARATION_SOURCE_HEADER),
    });
    if (!proof) return refuse(403, "step_unverified");
    const run = await readAgentRunByContextId(proof.contextId);
    if (!run?.orgId) return refuse(403, "run_not_running");
    const waiting = await stepLeftWaitingCalls({ runId: run.id, orgId: run.orgId, proof });
    return NextResponse.json({ verdict: waiting ? "waiting" : "clear" });
  } catch (err) {
    if (err instanceof HeldCallsRefusal) return refuse(403, err.code);
    // A failure says its kind only: a database error's message carries the statement's values.
    console.error(`[run-held-calls] read failed: ${err instanceof Error ? err.name : "unknown"}`);
    return refuse(500, "unavailable");
  }
}
