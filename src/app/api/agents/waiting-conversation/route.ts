import "server-only";
import { NextResponse } from "next/server";
import { readAgentRunById, readAgentRunByTokenHash } from "@cinatra-ai/agents";
import { keepWaitingConversation, takeWaitingConversation } from "@cinatra-ai/agents/waiting-conversation-store";
import { RUN_TOKEN_HEADER, verifyRunToken } from "@/lib/agent-run-token";
import { isAuthorizedBridgeRequest } from "@/lib/wayflow-bridge-auth";

// cinatra#5989: the flow runtime keeps the paused conversation of a run that waits at a question here, and takes it back
// when the answer comes (docker/wayflow/waiting_conversation.py is the one caller).
//   PUT   the conversation as the body: keep it (204), or 409 for a run that does not wait in that conversation.
//   POST  no body: take it, { outcome: "found", conversation } | { outcome: "changed" } | { outcome: "none" }.
// The bridge token proves the runtime; the run token SELECTS the run and the conversation id must be that run's own, so
// no run reads or writes another's row. There is no read without a delete, and no listing. No part of the content is
// logged or put in an error.

/** The largest conversation kept, in bytes. MUST equal MAX_BYTES in docker/wayflow/waiting_conversation.py. */
const MAX_BYTES = 4 * 1024 * 1024;

const refuse = (status: number, error: string) => NextResponse.json({ error }, { status });

async function bind(req: Request): Promise<{ runId: string; contextId: string; flowSha256: string } | NextResponse> {
  if (!isAuthorizedBridgeRequest(req)) return refuse(401, "unauthorized");
  const verified = await verifyRunToken(req.headers.get(RUN_TOKEN_HEADER), readAgentRunByTokenHash);
  if (!verified.ok) return refuse(403, verified.reason === "absent" ? "run_token_absent" : "run_token_unresolvable");
  const contextId = req.headers.get("x-cinatra-a2a-context-id");
  const run = await readAgentRunById(verified.run.id);
  if (!run || run.orgId !== verified.run.orgId || !contextId || run.a2aContextId !== contextId) {
    return refuse(403, "run_mismatch");
  }
  const flowSha256 = req.headers.get("x-cinatra-flow-sha256") ?? "";
  if (!/^[0-9a-f]{64}$/.test(flowSha256)) return refuse(400, "flow_sha256_invalid");
  return { runId: run.id, contextId, flowSha256 };
}

/** The body as text, or null when it is empty, larger than the limit or not UTF-8. */
async function readBounded(req: Request): Promise<string | null> {
  if (!req.body || Number(req.headers.get("content-length") ?? 0) > MAX_BYTES) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    size += next.value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(next.value);
  }
  if (size === 0) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return null;
  }
}

/** A failure says its kind only: a database error's message carries the statement's values. */
function unavailable(step: string, err: unknown): NextResponse {
  console.error(`[waiting-conversation] ${step} failed: ${err instanceof Error ? err.name : "unknown"}`);
  return refuse(500, "unavailable");
}

export async function PUT(req: Request): Promise<NextResponse> {
  try {
    const bound = await bind(req);
    if (bound instanceof NextResponse) return bound;
    const taskId = req.headers.get("x-cinatra-a2a-task-id") ?? "";
    if (!/^[\w-]{1,128}$/.test(taskId)) return refuse(400, "task_id_invalid");
    const conversation = await readBounded(req);
    if (conversation === null) return refuse(413, "conversation_size_invalid");
    const kept = await keepWaitingConversation({ ...bound, taskId, conversation });
    return kept ? new NextResponse(null, { status: 204 }) : refuse(409, "run_not_waiting");
  } catch (err) {
    return unavailable("keep", err);
  }
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const bound = await bind(req);
    if (bound instanceof NextResponse) return bound;
    return NextResponse.json(await takeWaitingConversation(bound), { headers: { "cache-control": "no-store" } });
  } catch (err) {
    return unavailable("take", err);
  }
}
