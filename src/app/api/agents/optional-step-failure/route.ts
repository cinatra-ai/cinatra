import "server-only";
import { NextResponse } from "next/server";
import { readAgentRunByContextId } from "@cinatra-ai/agents";
import {
  OptionalStepFailureRefusal, recordOptionalStepFailure,
  OPTIONAL_STEP_FAILURE_CODE_MAX, OPTIONAL_STEP_FAILURE_SENTENCE_MAX,
} from "@cinatra-ai/agents/optional-step-failure-store";
import {
  verifySourceBoundRunStep,
  RUN_RAW_SOURCE_HEADER, RUN_EXECUTED_SOURCE_HEADER, RUN_DECLARATION_SOURCE_HEADER, RUN_EXECUTION_ATTEMPT_HEADER,
  RUN_STEP_NODE_HEADER, RUN_STEP_ATTESTATION_HEADER,
} from "@/lib/agent-run-token";
import { isAuthorizedBridgeRequest } from "@/lib/wayflow-bridge-auth";

// cinatra#6415: the flow runtime records here the tolerated failure of a step its agent declared optional
// (`metadata.cinatra.optional`), before the run goes on with the step's next step (docker/wayflow/agent_loader.py is the
// one caller). POST { kind, code, sentence }:
//   204  recorded;
//   401  no bridge token;
//   403  the failing call's signed identity (`s2`) does not verify, the run no longer runs under that attempt and
//        source (a person stopped it), or the call is inside no step declared optional for this kind of failure;
//   400  a body of another shape;
//   500  the record could not be written.
// Every answer but 204 stops the run: the runtime raises an error no catch node names. No recorded value is logged or
// put in an error.

const KINDS = new Set(["could_not_run", "reported_failure"]);
const refuse = (status: number, error: string) => NextResponse.json({ error }, { status });

/** A text of 1 to `max` characters after trimming, or null. */
function boundedText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 && text.length <= max ? text : null;
}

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
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return refuse(400, "body_invalid");
      body = parsed as Record<string, unknown>;
    } catch {
      return refuse(400, "body_invalid");
    }
    const kind = body.kind;
    const code = boundedText(body.code, OPTIONAL_STEP_FAILURE_CODE_MAX);
    const sentence = boundedText(body.sentence, OPTIONAL_STEP_FAILURE_SENTENCE_MAX);
    if (typeof kind !== "string" || !KINDS.has(kind) || code === null || sentence === null ||
        Object.keys(body).some((k) => k !== "kind" && k !== "code" && k !== "sentence")) {
      return refuse(400, "body_invalid");
    }
    const run = await readAgentRunByContextId(proof.contextId);
    if (!run?.orgId) return refuse(403, "run_not_running");
    await recordOptionalStepFailure({
      runId: run.id, orgId: run.orgId, proof,
      kind: kind as "could_not_run" | "reported_failure", code, sentence,
    });
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    if (err instanceof OptionalStepFailureRefusal) return refuse(403, err.code);
    // A failure says its kind only: a database error's message carries the statement's values.
    console.error(`[optional-step-failure] record failed: ${err instanceof Error ? err.name : "unknown"}`);
    return refuse(500, "unavailable");
  }
}
