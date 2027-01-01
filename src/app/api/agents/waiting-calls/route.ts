import "server-only";
import { NextResponse } from "next/server";
import { stepLeftWaitingCalls } from "@cinatra-ai/agents/waiting-calls-of-step";
import {
  verifySourceBoundRunStep,
  RUN_RAW_SOURCE_HEADER, RUN_EXECUTED_SOURCE_HEADER, RUN_DECLARATION_SOURCE_HEADER, RUN_EXECUTION_ATTEMPT_HEADER,
  RUN_STEP_NODE_HEADER, RUN_STEP_ATTESTATION_HEADER,
} from "@/lib/agent-run-token";
import { isAuthorizedBridgeRequest } from "@/lib/wayflow-bridge-auth";

// cinatra#6469: the flow runtime asks here, after an AI step, whether that step left calls that wait for a person.
// The question is the signed identity (`s2`) of the step's own call and has no body. POST:
//   200  { waiting: true | false };
//   401  no bridge token;
//   403  the identity is missing or does not verify, or the conversation has no run, or its run waits or has ended;
//   500  the answer could not be read. This is an error of the server and says nothing about the step.
// Only 200 with `waiting: false` lets the flow go on. It changes nothing and names no call.

const refuse = (status: number, error: string) => NextResponse.json({ error }, { status });

export async function POST(req: Request): Promise<NextResponse> {
  try {
    if (!isAuthorizedBridgeRequest(req)) return refuse(401, "unauthorized");
    const key = process.env.CINATRA_CONTEXT_ATTEST_KEY;
    const step = verifySourceBoundRunStep({
      key: key && key.trim() !== "" ? key : null,
      contextId: req.headers.get("x-cinatra-a2a-context-id"),
      node: req.headers.get(RUN_STEP_NODE_HEADER),
      executionAttemptId: req.headers.get(RUN_EXECUTION_ATTEMPT_HEADER),
      attestation: req.headers.get(RUN_STEP_ATTESTATION_HEADER),
      sourceSha256: req.headers.get(RUN_RAW_SOURCE_HEADER),
      executedSourceSha256: req.headers.get(RUN_EXECUTED_SOURCE_HEADER),
      declarationSourceSha256: req.headers.get(RUN_DECLARATION_SOURCE_HEADER),
    });
    if (!step) return refuse(403, "step_unverified");
    const waiting = await stepLeftWaitingCalls(step);
    if (waiting === null) return refuse(403, "run_not_running");
    return NextResponse.json({ waiting }, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    // A failure says its kind only: a database error's message carries the statement's values.
    console.error(`[waiting-calls] read failed: ${err instanceof Error ? err.name : "unknown"}`);
    return refuse(500, "unavailable");
  }
}
