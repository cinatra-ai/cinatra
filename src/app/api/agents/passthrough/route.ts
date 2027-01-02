import type { VerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import { DRAFT_NOT_SENT, draftSentByPerson, spendDraftSentByPerson, verifyRunExecutedSource } from "@cinatra-ai/agents/store";
import "server-only";
import { NextResponse } from "next/server";

import { publishCallAllowed, readAgentRunById } from "@cinatra-ai/agents";
import { collectAllPrimitiveHandlers } from "@/lib/primitive-handlers";
import { isAuthorizedBridgeRequest } from "@/lib/wayflow-bridge-auth";
import { bindBridgeRunId } from "@/lib/authz/bridge-run-binding";
import {
  verifyRunStepAttestation,
  verifySourceBoundRunStep, verifyRunStepPublishDecision,
  RUN_RAW_SOURCE_HEADER, RUN_EXECUTED_SOURCE_HEADER, RUN_DECLARATION_SOURCE_HEADER, RUN_EXECUTION_ATTEMPT_HEADER,
  RUN_STEP_NODE_HEADER, RUN_PUBLISH_DECISION_HEADER, RUN_PUBLISH_DECISION_ATTESTATION_HEADER,
  RUN_STEP_ATTESTATION_HEADER,
} from "@/lib/agent-run-token";
import {
  buildActorContextFromRun,
  resolveRunOwnerMembershipOrgRole,
} from "@/lib/authz/build-actor-context-from-run";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { usesPublishReleaseItself } from "@cinatra-ai/mcp-server/request-context";
import { withActorContext } from "@cinatra-ai/llm/actor-context";
import type { ActorContext } from "@/lib/authz/actor-context";
import { shapeArtifactMaterializeInput, type ShapedArtifactMaterializeInput } from "./artifact-materialize-shaper";
import {
  shapeArtifactMaterializeListInput, type ShapedArtifactMaterializeListInput,
} from "@/lib/artifacts/artifact-materialize-list-shaper";
import {
  shapeArtifactImageInput,
  type ShapedArtifactImageInput,
} from "./artifact-image-shaper";
import {
  shapeArtifactPageCaptureInput,
  type ShapedArtifactPageCaptureInput,
} from "@/lib/artifact-page-capture-shaper";
import {
  isObjectsVersionConflict,
  OBJECTS_VERSION_CONFLICT_CODE,
  OBJECTS_VERSION_CONFLICT_TEXT,
  shapeObjectsUpdateInput,
} from "./objects-update-seam";
import { LATER_START_UNCONFIRMED, laterStartsRefusal, shapeLaterRunStarts, startLaterRuns, type LaterRunStart } from "./start-later-runs";
import { PASSTHROUGH_TOOL_CLASSIFICATIONS, allowedInTestAgentRun } from "@/lib/authz/inventory-augment";
import { TEST_RUN_REFUSED, TEST_RUN_REFUSED_SENTENCE, isTestAgentRun } from "@/lib/authz/test-agent-run";
import { EXTENSION_SCOPED_TOOLS, shapeObjectsSaveManyInput } from "@/lib/extension-scoped-tools";
import { EXTENSION_TOOL_REVIEW_TARGETS_KEY } from "@/lib/extension-tool-dispatch";
import { EXTENSION_TOOL_STEP_UNPROVEN } from "@/lib/extension-scoped-tools-refusals";
import { RUN_FOLDER_TOOLS } from "@/lib/run-folder-tools";
import {
  PASSTHROUGH_ACTOR_CONTEXT_ERROR,
  passthroughFailureText,
  passthroughFixedFailureText,
} from "@/lib/passthrough-refusal";
import { passthroughStepRefusalText, RUN_ACTION_REFUSED, runActionRefusalCode } from "@/lib/run-action-refusal";

/**
 * Deterministic MCP-call passthrough for WayFlow.
 *
 * For agent flows whose ApiNode is a deterministic-dispatch tax wrapper
 * (system prompt: "parse this JSON and call this ONE MCP tool exactly
 * once"), route the call directly to the cinatra MCP primitive handler
 * IN-PROCESS, bypassing the LLM-bridge entirely.
 *
 * Eliminates the ~15k-token cost + 5-30s latency tax of dispatching
 * through `/api/llm-bridge` for tasks the LLM provides no value on.
 * Canonical example: trigger-agent's `persist` node "parses userResponse
 * JSON and calls trigger_config_set EXACTLY ONCE."
 *
 * Auth:
 *   1. `X-Cinatra-Bridge-Token` shared-secret (same as /api/llm-bridge).
 *   2. `agent_run_id` resolves to a real `agent_runs` row whose
 *      `runBy` + `orgId` build a proper HumanUser ActorContext via
 *      `buildActorContextFromRun`. This grants the primitive handler
 *      the same authority the originating run had — critical for tools
 *      like `trigger_config_set` that authorize on run ownership.
 *
 * Request shape:
 *   POST { tool: string, input: object, agent_run_id: string }
 *
 * The route serves its allowlist and declared connector steps. A declared
 * step or a later start must match the tool in the verified flow.
 */

const ALLOWED_TOOLS = new Set([
  "trigger_config_set",
  "objects_save",
  "objects_classify",
  "objects_update",
  // Deterministic mid-flow artifact materialization (cinatra#925) — NOT an
  // MCP primitive: dispatched to the run-completion materializer core
  // (`@/lib/artifacts/run-artifact-materializer#materializeToolArtifact`)
  // under the bound run's own authority, sharing the #923 idempotency
  // ledger (`path:'materialize_tool'`). HITL gating stays the existing
  // per-node OAS metadata mechanism (riskClass/sideEffects) — nothing
  // route-side.
  "artifact_materialize",
  // THE IMAGE TOOL (cinatra#3032, plan (C) item 0.28) — a prompt in, a picture
  // filed. Dispatched to `@/lib/artifact-image-tool#generateArtifactImage` under
  // the bound run's own authority, through the deployment's configured image
  // provider, sharing the #923 idempotency ledger (`path:'materialize_tool'`)
  // and, for a regeneration, the mid-run revision's one compare-and-set.
  "artifact_image_generate",
  // THE PAGE CAPTURE TOOL (cinatra#4223): a page url on one of the org's active
  // connect-registered sites in, a PNG of that page filed. Dispatched to
  // `@/lib/artifact-page-capture-tool#captureArtifactPage` under the bound run's
  // own authority, sharing the #923 idempotency ledger (`path:'materialize_tool'`).
  "artifact_page_capture",
  // Run-scoped HITL prompt primitives (#1794) — the deterministic pre-interrupt
  // seam. An extension workflow's prep ApiNode calls these to assemble / shape
  // its own HITL payload before the interrupt; the primitive derives the run +
  // declaring agent package from the run-bound frame we establish below.
  "agent_run_hitl_prompts_list",
  "agent_run_hitl_prompts_exclude",
  // W7's extension-scoped tools (cinatra#3031, epic #3023; plan (C) 0.25/0.26).
  // NOT MCP primitives: each is dispatched below under a scope DERIVED FROM THE
  // RUN — the extension-data tool to the calling extension's declared tables,
  // the three artifact reads to the types it declares as artifact dependencies.
  // Admitted by name and by scope, never by wildcard, and audited with the
  // calling extension (plan §8.7).
  ...EXTENSION_SCOPED_TOOLS,
  // THE RUN FOLDER'S HOST FILE TOOLS (cinatra#3030, epic #3023 W6; item 0.21).
  // Allowlisted BY NAME, and dispatched under the organisation and run the
  // request itself PROVED (bindBridgeRunId below) — never a run the body names,
  // and never a wildcard. The folder is host-side and is never mounted into a
  // sandbox, so these three are the only way an agent reaches it directly.
  ...RUN_FOLDER_TOOLS,
  // THE RUN'S DASHBOARD WRITE (cinatra#3092). The one dashboards tool admitted
  // here, dispatched by ./run-dashboard-create as the PROVEN run's owner, with
  // that run's id and the run org-write authority the MCP transport mints for
  // an agent-run frame. Update, publish and archive are not admitted.
  "dashboards_create",
  // THE AUTHOR AGENT'S DRAFT, FILED AS A PROPOSAL (cinatra#6322). The chat
  // does not draft a new agent: it starts the agent that holds the
  // `agent-author` role as a run, and that run's last flow step posts its
  // draft here: after a person's answer on a paused step that stored this draft (cinatra#6472), or from a
  // step that declares it publishes. The tool's registration states that it acts outward, so a
  // PUBLISHING step is served only under the person's released publish
  // decision for it (the run's publish card), with arguments the host rebuilds
  // from the card's released values (any other argument is refused), and the
  // route uses the release up before any branch runs. Dispatched below to `fileAuthorRunProposal`, never to the
  // generic handler: it files only for a run of the role's package, as the
  // PROVEN run's owner, through the strict draft gate, and never takes the
  // administrator's instant grant — the proposal waits at `proposed` and an
  // administrator decides on the approvals screen.
  "agent_creation_request_propose",
  // LATER RUNS OF OTHER AGENTS (cinatra#6834). A flow step sets up to thirty
  // starts, each with a time, inputs and a key. Dispatched below to the host's
  // own `agent_run` handler, once per start, as the PROVEN run's owner and with
  // that run as the starter. `agent_run` itself, which can start a run now and
  // without a key, is not admitted.
  "agent_runs_start_later",
]);

// Tools that must execute inside an mcpRequestContextStorage frame carrying the
// VERIFIED run id (from bindBridgeRunId), so the primitive derives its run scope
// from the invocation context — never from the request body. The generic path
// (objects_save, trigger_config_set, …) resolves identity from the actor alone;
// since cinatra#3745 it runs inside the run's frame too (run id, owner, org,
// the verified step and, for a source-bound call, the proof and the run-write
// authority), so a generic handler that reads the frame's run id sees the
// proven run. This set names the primitives that additionally get the
// run-scoped frame (verifiedRunScopeId and the submission id).
const RUN_SCOPED_CONTEXT_TOOLS = new Set<string>([
  "agent_run_hitl_prompts_list",
  "agent_run_hitl_prompts_exclude",
]);

type RequestBody = {
  tool?: unknown;
  input?: unknown;
  agent_run_id?: unknown;
  /** Optional: when the OAS declares output fields that include the input
   *  payload (e.g. a watcher orchestrator's save_watcher echoes back url/title/
   *  plus a savedWatcherRef pointing at the created object), set
   *  `result_input_passthrough: true` so the route's response is
   *  `{...input.rawData, [result_id_field]: result.id ?? result[result_id_field]}`
   *  (objects_save also falls back to `result.objectId`) — matching the
   *  shape the LLM-based persist node returned. */
  result_input_passthrough?: unknown;
  result_id_field?: unknown;
};

/**
 * Per-tool input shaping. The OAS ApiNode passes the upstream HITL fields
 * straight through (no Jinja JSON-parse trickery needed); the route reshapes
 * server-side. Each entry: a list of fields to JSON.parse and spread into
 * the top-level input, optionally with literal extras.
 *
 * `agentRunId` is the body-level `agent_run_id` (sibling of `input`),
 * threaded in so shapers can use it as a fallback identity source. The
 * trigger_config_set shaper keeps it as a defensive fallback because
 * the persist node's `input.runId` is wired from `cinatra_run_id`;
 * the orphaned `start.parentRunId` is not a valid source.
 */
type InputShaper = (
  raw: Record<string, unknown>,
  agentRunId: string,
) => Record<string, unknown>;

const TOOL_INPUT_SHAPERS: Record<string, InputShaper> = {
  // trigger-agent.persist passes `runId` + `userResponse` (JSON string).
  // Parse userResponse and merge so trigger_config_set sees its expected
  // {runId, triggerType, scheduledAt?, cronExpression?, timezone, enabled}.
  trigger_config_set(raw, agentRunId) {
    // Run ID fallback chain. The trigger-agent OAS wires the persist
    // node's `input.runId` from `cinatra_run_id`. The orphaned
    // `start.parentRunId` input + its DFE are not valid sources because
    // they break the WayFlow ApiNode mount. The dispatcher
    // (execution.ts RUN-INJECT) injects `cinatra_run_id`, so `input.runId`
    // arrives populated. The body's sibling `agent_run_id` is ALSO
    // injected (= the run's own id); keep it as a defensive fallback so a
    // future re-introduction of an un-injected source can't regress
    // trigger_config_set's Zod `runId: z.string().min(1)` to `too_small`.
    const body: { runId?: unknown } & Record<string, unknown> = raw;
    const rawRunId = typeof body.runId === "string" ? body.runId.trim() : "";
    const runId = rawRunId.length > 0 ? rawRunId : agentRunId.trim();
    const userResponse = typeof raw.userResponse === "string" ? raw.userResponse : "";
    let parsed: Record<string, unknown> = {};
    if (userResponse) {
      try {
        parsed = JSON.parse(userResponse) as Record<string, unknown>;
      } catch {
        // fall through — handler will reject with a schema error
      }
    }
    // The LLM-based persist node defaulted enabled=true; preserve that.
    return { runId, enabled: true, ...parsed };
  },
  // `_shape` is a CLOSED discriminator (cinatra#3035), and no value of it is
  // accepted: a body that carries the field is refused (the shaper-throw
  // contract answers HTTP 400), so a retired opt-in never falls through with
  // its caller-supplied `typeHint` and `rawData` into the save. A body without
  // the field passes through unchanged.
  objects_save(raw) {
    if (Object.prototype.hasOwnProperty.call(raw, "_shape")) {
      throw new Error("objects_save: `_shape` names no passthrough shaper; send the save without it.");
    }
    return raw;
  },
};

// Generic artifact_materialize seam shaper (cinatra#925) — pure module in
// ./artifact-materialize-shaper (zero-dep, unit-tested). Unlike the
// per-agent opt-ins the contract is generic: flow variables wire
// straight to {extension, content, declaredMime, title, node_id}
// (+ optional contentJsonField parse-then-project). A shaper throw
// surfaces as a 400 via the existing shaper-throw contract.
// THE LIST FORM (cinatra#5276): a list-form call is shaped into `members` by
// its own shaper; every other call takes the single-form shaper, unchanged.
TOOL_INPUT_SHAPERS.artifact_materialize = (raw) =>
  shapeArtifactMaterializeListInput(raw) ?? shapeArtifactMaterializeInput(raw);

// The image tool's seam shaper (cinatra#3032) — pure module in
// ./artifact-image-shaper, same generic posture: flow variables wire straight to
// {extension, prompt, title, node_id} plus the picture's own data (native or as
// a JSON string, which is all a wayflowcore json_body template can carry).
TOOL_INPUT_SHAPERS.artifact_image_generate = (raw) => shapeArtifactImageInput(raw);

// The page capture tool's seam shaper (cinatra#4223): pure module, flow
// variables wire straight to {extension, title, url, node_id}.
TOOL_INPUT_SHAPERS.artifact_page_capture = (raw) => shapeArtifactPageCaptureInput(raw);

// cinatra#5668: a list of records a flow sends as JSON text is parsed before the
// argument preparation below, which then holds it to that preparation's rules.
TOOL_INPUT_SHAPERS.objects_save_many = (raw) => shapeObjectsSaveManyInput(raw);

// objects_update (cinatra#3564): the publish packs' write_address leaf renders its
// address patch through tojson, so input.data arrives as JSON text that the pure
// ./objects-update-seam parses into the record the handler merges, refusing
// anything but a plain object (the shaper-throw contract answers HTTP 400).
TOOL_INPUT_SHAPERS.objects_update = (raw) => shapeObjectsUpdateInput(raw);

// Later starts (cinatra#6834): the whole list is read before the first start.
TOOL_INPUT_SHAPERS.agent_runs_start_later = (raw) => shapeLaterRunStarts(raw);

/** cinatra#4762: a publishing call holds its released decision until its answer is built, whatever it is
 *  (publishCallAllowed), so no output or review of its run is written while its effect runs. The release is awaited
 *  before the answer goes back: the run's next node cannot write while it is still pending. A release that cannot be
 *  written is logged and the answer still goes back, since the call's effect has already happened. */
export async function POST(req: Request): Promise<Response> {
  const releases: Array<() => Promise<void>> = [];
  try {
    return await handlePassthrough(req, (release) => { releases.push(release); });
  } finally {
    for (const release of releases) await release();
  }
}

/** cinatra#4860: the one answer to a publish decision that does not verify (forged, malformed, expired, signed for
 *  another run, step or attempt, sent without a source-bound pair, or not the decision the call claimed). */
function publishDecisionInvalid(): Response {
  return NextResponse.json(
    { error: "The publish decision of this call could not be verified.", code: "publish_decision_invalid" },
    { status: 403 },
  );
}

async function handlePassthrough(req: Request, holdRelease: (release: () => Promise<void>) => void): Promise<Response> {
  if (!isAuthorizedBridgeRequest(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  let body: RequestBody;
  try {
    body = (await req.json()) as RequestBody;
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  const tool = typeof body.tool === "string" ? body.tool : "";
  if (!tool) {
    return NextResponse.json({ error: "`tool` is required" }, { status: 400 });
  }
  // cinatra#3745: a tool outside the list is served only when its own registration declares that a flow step may call it
  // without a model (`passthroughStep`). One that declares nothing, or cannot be read, gets the list's answer.
  const declaredStep = ALLOWED_TOOLS.has(tool) ? null : await import("@/lib/extension-self-mcp")
    .then(({ readDeclaredStepOf }) => readDeclaredStepOf(tool)).catch(() => null);
  const stepRefused = (code: string) => NextResponse.json({ error: passthroughStepRefusalText(code), code }, { status: 403 });
  if (!ALLOWED_TOOLS.has(tool) && declaredStep === null) {
    return NextResponse.json(
      {
        error: `Tool "${tool}" is not on the deterministic-passthrough allowlist. ` +
          `Allowed: ${[...ALLOWED_TOOLS].join(", ")}.`,
      },
      { status: 403 },
    );
  }

  const rawInput =
    body.input && typeof body.input === "object" && !Array.isArray(body.input)
      ? (body.input as Record<string, unknown>)
      : {};
  // agent_run_id is resolved BEFORE shaping so shapers can use it as a
  // fallback identity source for trigger_config_set.
  const agentRunId = typeof body.agent_run_id === "string" ? body.agent_run_id : "";
  if (!agentRunId) {
    return NextResponse.json(
      { error: "`agent_run_id` is required (used to resolve the actor context)" },
      { status: 400 },
    );
  }

  // The bridge token authenticates the caller CLASS only. Bind the body-selected
  // agent_run_id to the run actually executing this callback
  // (proven by the auth-injected X-Cinatra-A2A-Context-Id header) BEFORE we
  // derive ANY actor authority from it. Fail closed on absent / unresolvable
  // header or mismatch — otherwise a bridge-token holder could select another
  // run's id and borrow its authority for the allowlisted primitive.
  const binding = await bindBridgeRunId(req, agentRunId);
  if (!binding.ok) {
    return NextResponse.json({ error: binding.error }, { status: binding.status });
  }

  // cinatra#3745 — the verified step of the calling flow step. The flow runtime
  // signs the executing step's id over the run's context id; it is verified
  // here with the context id the run binding above proved, and stamped on the
  // run-scoped frame below. Without source headers, an absent or unverified
  // `s1` pair gives no step. With any source header (the attempt header
  // included), the `s2` pair over the step, the attempt the calling task was
  // sent under and the executing source must verify AND the run must be running
  // under that attempt, the one that source is bound to; otherwise the call is refused
  // (403, a fixed sentence) before any tool runs, and the step is the proof's.
  // A blank key is no key (cinatra#4154): the runtime refuses to boot on one,
  // and a pair signed under whitespace proves nothing (for `s1` and `s2`).
  const attestKey = process.env.CINATRA_CONTEXT_ATTEST_KEY;
  let verifiedStepId =
    verifyRunStepAttestation({
      key: attestKey && attestKey.trim() !== "" ? attestKey : null,
      contextId: req.headers.get("x-cinatra-a2a-context-id"),
      node: req.headers.get(RUN_STEP_NODE_HEADER),
      attestation: req.headers.get(RUN_STEP_ATTESTATION_HEADER),
    }) ?? undefined;

  let verifiedExecutedSource: VerifiedExecutedRunSource | undefined;
  // cinatra#4860: the publish decision the call was made under (`s3`), verified exactly as the model road verifies
  // it: with the same helper, over the call's verified source-bound proof and its own `s2` value, so it is bound to
  // this run's context, this step, this attempt and this source. A call that names one (either header) must carry a
  // valid pair beside a source-bound pair; otherwise it is refused before any tool runs.
  let verifiedPublishDecisionId: string | undefined;
  const namesPublishDecision = req.headers.get(RUN_PUBLISH_DECISION_HEADER) !== null ||
    req.headers.get(RUN_PUBLISH_DECISION_ATTESTATION_HEADER) !== null;
  if (req.headers.get(RUN_RAW_SOURCE_HEADER) !== null || req.headers.get(RUN_EXECUTED_SOURCE_HEADER) !== null ||
      req.headers.get(RUN_DECLARATION_SOURCE_HEADER) !== null || req.headers.get(RUN_EXECUTION_ATTEMPT_HEADER) !== null) {
    const attestation = verifySourceBoundRunStep({ key: attestKey && attestKey.trim() !== "" ? attestKey : null,
      contextId: req.headers.get("x-cinatra-a2a-context-id"), node: req.headers.get(RUN_STEP_NODE_HEADER),
      executionAttemptId: req.headers.get(RUN_EXECUTION_ATTEMPT_HEADER),
      attestation: req.headers.get(RUN_STEP_ATTESTATION_HEADER), sourceSha256: req.headers.get(RUN_RAW_SOURCE_HEADER),
      executedSourceSha256: req.headers.get(RUN_EXECUTED_SOURCE_HEADER),
      declarationSourceSha256: req.headers.get(RUN_DECLARATION_SOURCE_HEADER) });
    try {
      const sourceRun = await readAgentRunById(agentRunId);
      if (!attestation || !sourceRun?.orgId) throw new Error("source_binding_invalid");
      verifiedExecutedSource = await verifyRunExecutedSource(agentRunId, sourceRun.orgId, attestation);
      verifiedStepId = verifiedExecutedSource.stepId;
    } catch { return NextResponse.json({ error: "Executing source could not be verified" }, { status: 403 }); }
    if (namesPublishDecision) {
      verifiedPublishDecisionId = verifyRunStepPublishDecision({
        key: attestKey && attestKey.trim() !== "" ? attestKey : null, proof: attestation,
        publishDecisionId: req.headers.get(RUN_PUBLISH_DECISION_HEADER),
        attestation: req.headers.get(RUN_PUBLISH_DECISION_ATTESTATION_HEADER),
        stepAttestation: req.headers.get(RUN_STEP_ATTESTATION_HEADER) }) ?? undefined;
      if (verifiedPublishDecisionId === undefined) return publishDecisionInvalid();
    }
  } else if (namesPublishDecision) {
    // A decision is signed only beside a source-bound pair; without one it cannot be proven.
    return publishDecisionInvalid();
  }

  // Later starts and declared connector calls need proof of the step in its bound flow.
  const boundToStep = declaredStep !== null || tool === "agent_runs_start_later";
  if (boundToStep && !verifiedExecutedSource) return stepRefused("passthrough_step_unverified");

  const shaper = declaredStep === null ? TOOL_INPUT_SHAPERS[tool] : undefined;
  let input: Record<string, unknown>;
  try {
    input = shaper ? shaper(rawInput, agentRunId) : rawInput;
  } catch (err) {
    // A shaper that fails closed (it throws on an input it cannot shape)
    // surfaces a clear 400 instead of continuing into a wrong/empty
    // downstream artifact.
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 400 });
  }

  // Resolve actor from the agent_run row — same authority the originating
  // run had. This is critical for tools that authorize on run ownership
  // (trigger_config_set checks the run's owner via setRunTriggerForActor).
  const run = await readAgentRunById(agentRunId).catch(() => null);
  if (!run) {
    return NextResponse.json(
      { error: `agent_run ${agentRunId} not found` },
      { status: 404 },
    );
  }
  // cinatra#7659: every call of a run keeps to the scope that is stored with the run.
  // A run without a valid one is refused here, before anything is claimed or done.
  const { oboCeiling } = run;
  if (!oboCeiling) {
    return NextResponse.json(
      { error: "This run has no valid stored scope, so it can call no tool.", code: "run_scope_missing" },
      { status: 403 },
    );
  }
  // cinatra#4150 — no publish without a released decision, enforced at the call,
  // before any tool runs: the run the binding proved, the verified step or none.
  // cinatra#4762: the decision the check claimed for this call, as the server took it, never from the request. The
  // call's frame carries it, so the call's own output passes the in-flight fence of that claim and no other.
  let publishCallClaim: { runId: string; decisionId: string } | undefined;
  if (!(await publishCallAllowed(run, verifiedStepId, (release, claim) => {
    holdRelease(release);
    if (claim && typeof claim.decisionId === "string" && claim.decisionId) publishCallClaim = { runId: run.id, decisionId: claim.decisionId };
  }))) {
    return NextResponse.json(
      { error: "This call waits for a publish decision.", code: "publish_not_released" },
      { status: 403 },
    );
  }
  // cinatra#4860: a call the check let through under a released decision is a publishing step's call. It must carry
  // the verified decision of exactly that decision (fail closed); the claim taken above is released by POST.
  if (publishCallClaim) {
    if (verifiedPublishDecisionId === undefined) {
      return NextResponse.json(
        { error: "This publishing call carries no verified publish decision.", code: "publish_decision_missing" },
        { status: 403 },
      );
    }
    if (verifiedPublishDecisionId !== publishCallClaim.decisionId) return publishDecisionInvalid();
  } else if (declaredStep === "publishing") {
    // cinatra#3745: the publish check holds no release for this call, so no publishing step governs it.
    return stepRefused("passthrough_step_not_publishing");
  }
  // cinatra#6310: this road has no MCP boundary for the tools of its list, so a test run's limits are asked here; a
  // call a person released passes. A connector's declared step is asked at the boundary.
  if (!publishCallClaim && declaredStep === null &&
      !allowedInTestAgentRun(PASSTHROUGH_TOOL_CLASSIFICATIONS[tool]) && (await isTestAgentRun(run.id))) {
    return NextResponse.json({ error: TEST_RUN_REFUSED_SENTENCE, code: TEST_RUN_REFUSED }, { status: 403 });
  }
  let actor: PrimitiveActorContext;
  let alsActorContext: ActorContext;
  try {
    const actorContext = await buildActorContextFromRun({
      id: run.id,
      runBy: run.runBy,
      orgId: run.orgId,
    });
    alsActorContext = actorContext;
    // cinatra#4313: the owner's role from a real membership row only; any
    // fault of that read stamps no role and never fails the call.
    let membershipOrgRole: Awaited<ReturnType<typeof resolveRunOwnerMembershipOrgRole>>;
    try {
      membershipOrgRole =
        actorContext.principalType === "HumanUser"
          ? await resolveRunOwnerMembershipOrgRole({ orgId: run.orgId, runBy: run.runBy })
          : undefined;
    } catch {
      membershipOrgRole = undefined;
    }
    // Build a proper PrimitiveActorContext for
    // the handler rather than blindly casting the ActorContext. The two
    // shapes have different field names:
    //   ActorContext.organizationId  vs  PrimitiveActorContext.orgId
    // The handler reads `actor.orgId` and falls back to null when absent,
    // which fails the upsertObjectAndEnqueue cross-tenant guard
    // (`orgId scope required for non-admin actor`).
    // A run reads the rows of the team and of the project that its place names.
    // Another team or project of the person is not on this actor.
    const inPlace = (tier: string, id: string) =>
      oboCeiling.some((part) => part.tier === tier && part.id === id);
    const projectGrants = (actorContext.projectGrants ?? []).filter((grant) => inPlace("project", grant.projectId));
    const standingInPlace = {
      teamIds: (actorContext.teamIds ?? []).filter((id) => inPlace("team", id)),
      projectGrants,
      projectIds: projectGrants.map((grant) => grant.projectId),
    };
    actor = {
      ...standingInPlace,
      actorType: actorContext.principalType === "HumanUser" ? "human" : "system",
      userId:
        actorContext.principalType === "HumanUser" ? actorContext.principalId : undefined,
      source: "a2a",
      orgId: actorContext.organizationId,
      platformRole: actorContext.platformRole,
      // cinatra#4313: the run owner's org role for the run's own org, stamped
      // only when it was read from a real membership row (a departed owner or
      // a lookup error stamps none), together with the run's OBO ceiling, as
      // the MCP transport stamps both. Without a role an org owner's run
      // carries no org role, and the kernel refuses object.update on an
      // organization-owned row (the publish write-back onto its post
      // artifact through objects_update). The ceiling confines that role to the agent's anchored scope.
      ...(membershipOrgRole ? { orgRole: membershipOrgRole } : {}),
      oboCeiling,
      // cinatra#6464: an object this call saves is the run's own agent's, so its
      // row keeps the origin a save of the run's model step over MCP keeps
      // (`agent`), and the graph projector takes it. Only a call whose
      // executing step and source verified above is one; the call's own `source`,
      // its authority and its audit rows stay as they are.
      ...(verifiedExecutedSource ? { storedSource: "agent" as const } : {}),
    };
  } catch (err) {
    // cinatra#4223: a fixed sentence for every error, never the exception's
    // own text (it can name a table or a connection): building the actor
    // context is never the caller's own refusal. The failure is logged
    // without its text.
    return NextResponse.json(
      {
        error: passthroughFixedFailureText(
          err,
          { tool, runId: agentRunId, stage: "actor context" },
          PASSTHROUGH_ACTOR_CONTEXT_ERROR,
        ),
      },
      { status: 500 },
    );
  }

  try {
    const { mintRunWriteAuthorityForMcp } = await import("@/lib/org-write/run-authority-mint");
    const { prepareDeclaredRunToolArguments } = await import("@/lib/extension-host-context");
    const orgWriteAuthority = verifiedExecutedSource
      ? await mintRunWriteAuthorityForMcp({ runId: run.id, orgId: run.orgId,
          executionAttemptId: verifiedExecutedSource.executionAttemptId }) : undefined;
    // cinatra#3745: the mint matches the proof's attempt against the run's
    // CURRENT attempt. A refused mint means the run moved on after the source
    // check above (or the authority could not be read): the proof is no longer
    // current, so the call is refused before any tool runs, never served with
    // the stale proof and no authority.
    if (verifiedExecutedSource && !orgWriteAuthority) {
      return NextResponse.json({ error: "Executing source could not be verified" }, { status: 403 });
    }
    // cinatra#5196: a sending call under the released decision the check claimed uses that decision up once, with the
    // model road's own consumption (consumePassthroughOutwardCall). A handler marked as using its release itself gets
    // it as the frame's `spendPublishRelease` and uses it right before it sends, after its own replay and checks; the
    // release of every other sending call is used up below, before any branch runs. A refusal of a handler's use is
    // answered as the route's own, whatever the handler made of it; the one exception is a use refused as already
    // made when the handler holds the record of this same submission (`answeredFromRecord`): an identical retry that
    // lost the race to its twin is answered from that record, as a retry is, and sends nothing.
    let releaseUsedByRoute = false;
    let releaseRefusal: { error: unknown } | undefined;
    let spendPublishRelease: ((options?: { answeredFromRecord?: () => Promise<boolean> }) => Promise<void>) | undefined;
    // Whether the tool sends is what its own registration states (cinatra#6473). A connector's tool that a flow step
    // calls uses its release on its own road (callDeclaredStepPrimitive below), so it is not read here.
    if (publishCallClaim && declaredStep === null) {
      const { readStatesOutward } = await import("@/lib/extension-self-mcp");
      if (await readStatesOutward(tool)) {
        if (usesPublishReleaseItself((await collectAllPrimitiveHandlers())[tool])) {
          spendPublishRelease = async (options) => {
            const { consumePassthroughOutwardCall } = await import("@/lib/extension-host-context");
            try {
              await consumePassthroughOutwardCall(tool, input);
            } catch (error) {
              const alreadyUsed = (error as { code?: unknown } | null)?.code === "action_person_decision_already_consumed";
              const answered = alreadyUsed && options?.answeredFromRecord !== undefined &&
                await options.answeredFromRecord().catch(() => false);
              if (!answered) releaseRefusal ??= { error };
              throw error;
            }
          };
        } else releaseUsedByRoute = true;
      }
    }
    // cinatra#3745: a connector's declared tool gets the person of the run and the connector instance the run is bound
    // to, as a call of the run's model does; the connector's own check of the right to that instance decides. Without
    // a bound instance, and for every other tool, the frame carries no such actor.
    const runCallActor = declaredStep !== null && verifiedExecutedSource && run.connectorInstanceBinding
      ? await (await import("@/lib/run-held-call-frame")).resolveRunCallActor(run, verifiedExecutedSource) : null;
    return await mcpRequestContextStorage.run({ runId: binding.runId,
      userId: run.runBy ?? undefined, orgId: run.orgId,
      ...(runCallActor ? { delegatedActor: runCallActor } : {}),
      oboCeiling,
      ...(verifiedStepId ? { verifiedStepId } : {}),
      ...(verifiedExecutedSource ? { verifiedExecutedSource } : {}),
      // cinatra#4860: the call's verified publish decision, only beside its proof (the model road's `pdc` claim).
      ...(verifiedExecutedSource && verifiedPublishDecisionId ? { verifiedPublishDecisionId } : {}),
      ...(orgWriteAuthority ? { orgWriteAuthority } : {}),
      ...(publishCallClaim ? { publishCallClaim } : {}),
      ...(spendPublishRelease ? { spendPublishRelease } : {}),
    }, async () => {
    // Every deterministic branch shares the verified executing-source frame;
    // no materializer, extension-data branch or primitive gets a legacy bypass.
    // Preparation checks the current source and freezes the arguments for every branch.
    // cinatra#6472: outside a publishing step, the author agent's proposal is filed after a person's answer on a paused
    // step, with the draft stored with that pause. It is asked here, and again where the proposal is saved.
    // cinatra#6322: the author agent's proposal is filed only from a publishing step under the person's released card,
    // and with exactly the text the card showed: its arguments are rebuilt from the released values and any other
    // argument is refused, the binding a connector's declared publishing step gets. The draft's own checks (the run's
    // role, the typed draft, an agent, no skill) run before the release is used, so a refused draft leaves it unused.
    const authorProposal = tool === "agent_creation_request_propose";
    const draftNotSent = () => NextResponse.json(
      { error: "A drafted agent is filed only after a person sends it on the paused step that asks about it, or releases it on the run's publish card.", code: DRAFT_NOT_SENT },
      { status: 403 },
    );
    const sentDraft = authorProposal && !publishCallClaim && verifiedExecutedSource
      ? { orgId: run.orgId, runId: run.id, proof: verifiedExecutedSource, draft: input.draft } : null;
    if (authorProposal && !publishCallClaim && !(sentDraft && (await draftSentByPerson(sentDraft)))) return draftNotSent();
    if (declaredStep === null) {
      // "read" checks that this step calls the tool. Later starts need no released decision.
      input = await prepareDeclaredRunToolArguments(tool, input,
        authorProposal && !sentDraft ? { passthroughStep: "publishing" } : boundToStep || sentDraft ? { passthroughStep: "read" } : undefined) as Record<string, unknown>;
    }
    if (authorProposal) {
      const { checkAuthorRunProposal } = await import("@cinatra-ai/agents");
      const checked = await checkAuthorRunProposal({
        run: { id: run.id, templateId: run.templateId, runBy: run.runBy },
        draft: input.draft,
      });
      if (!checked.ok) {
        return NextResponse.json({ error: checked.error, code: checked.code }, { status: checked.status });
      }
    }
    // cinatra#5196: the release of a sending call whose handler does not use it itself, used up before any branch
    // runs; a tool that fails afterwards leaves it used, as on the model road.
    if (releaseUsedByRoute) {
      const { consumePassthroughOutwardCall } = await import("@/lib/extension-host-context");
      await consumePassthroughOutwardCall(tool, input);
    }
    let result: unknown;
    if (declaredStep !== null) {
      // cinatra#3745: the connector's tool, with its own checks of the step, the release and the arguments.
      const { callDeclaredStepPrimitive } = await import("@/lib/extension-self-mcp");
      result = await withActorContext(alsActorContext, () => callDeclaredStepPrimitive(tool, input));
    } else if (tool === "artifact_materialize") {
      // Deterministic artifact materialization (cinatra#925) — NOT an MCP
      // primitive. Dispatches to the SAME materializer core + idempotency
      // ledger as the #923 run-completion path (`path:'materialize_tool'`,
      // ledger output identity = the calling node's id) under the authority
      // of the run PROVEN by bindBridgeRunId above. The core re-validates
      // extension ∈ the run package's `cinatra.produces` FAIL-CLOSED even
      // though the compiler also checks. Dynamic import keeps the host
      // artifact stack out of this route's static module graph (same
      // posture as execution.ts).
      const { materializeToolArtifact } = await import(
        "@/lib/artifacts/run-artifact-materializer"
      );
      const shaped = input as unknown as ShapedArtifactMaterializeInput &
        Partial<Pick<ShapedArtifactMaterializeListInput, "members">>;

      if (shaped.members !== undefined) {
        // THE LIST FORM (cinatra#5276): the create below once per member, in
        // order. A refused member answers with no targets, so no review opens.
        const { materializeToolArtifactList } = await import("@/lib/artifacts/materialize-tool-artifact-list");
        const listed = await materializeToolArtifactList({
          runId: run.id, orgId: run.orgId, templateId: run.templateId, packageVersion: run.packageVersion,
          createdBy: run.runBy, nodeId: shaped.nodeId, ...(verifiedStepId ? { verifiedStepId } : {}),
          extension: shaped.extension, objectTypeId: shaped.objectTypeId, mime: shaped.declaredMime,
          members: shaped.members,
        });
        if (!listed.ok) {
          return NextResponse.json(
            { error: listed.error, reason: listed.reason, ...(listed.memberIndex !== undefined ? { memberIndex: listed.memberIndex } : {}) },
            { status: listed.reason === "publish_call_in_flight" ? 409 : 400 },
          );
        }
        const targets = listed.artifacts.map(({ artifactId, representationRevisionId }) => ({ artifactId, representationRevisionId }));
        result = { artifacts: listed.artifacts, reviewTargets: JSON.stringify(targets) };
      } else if (
        // THE SAME-ARTIFACT REVISION (cinatra#3030, item 0.30). A call that names
        // an existing artifact AND the revision it read appends the next revision
        // instead of creating a second artifact. A base another write has already
        // built on is answered 409 — the caller re-reads and appends again; every
        // other refusal keeps the 400 the create path uses.
        typeof shaped.artifactId === "string" &&
        typeof shaped.baseRepresentationRevisionId === "string"
      ) {
        // cinatra#6310: a test run adds a revision only to an artifact of its own.
        if (await isTestAgentRun(run.id)) {
          const { artifactWrittenOnlyByRun } = await import("@/lib/artifacts/artifact-revision-append");
          const own = { orgId: run.orgId, artifactId: shaped.artifactId, runId: run.id };
          if (!(await artifactWrittenOnlyByRun(own).catch(() => false))) {
            return NextResponse.json({ error: TEST_RUN_REFUSED_SENTENCE, code: TEST_RUN_REFUSED }, { status: 403 });
          }
        }
        // THE SAME WRITE AUTHORIZATION THE CREATE PATH TAKES (convergence
        // round). An append reaches the store directly, so the produces check,
        // the text-authorable form, the content cap and the declared target
        // type are asked HERE — and the resolved type is handed down, so an
        // append may not revise an artifact of another type. The write
        // authorizer is imported HERE, in the append branch that is its only
        // DIRECT caller in this route — the create path takes the same
        // authorization inside materializeToolArtifact and need not reach for
        // this export at all.
        const { authorizeToolMaterializeWrite } = await import(
          "@/lib/artifacts/run-artifact-materializer"
        );
        const authorized = await authorizeToolMaterializeWrite({
          runId: run.id,
          orgId: run.orgId,
          templateId: run.templateId,
          packageVersion: run.packageVersion,
          extension: shaped.extension,
          objectTypeId: shaped.objectTypeId,
          mime: shaped.declaredMime,
          content: shaped.content,
        });
        if (!authorized.ok) {
          return NextResponse.json({ error: authorized.error }, { status: 400 });
        }
        const { appendArtifactRevision } = await import(
          "@/lib/artifacts/artifact-revision-append"
        );
        const appended = await appendArtifactRevision({
          orgId: run.orgId,
          runId: run.id,
          nodeId: shaped.nodeId,
          // cinatra#4264: the signed step, compared with the request node_id.
          ...(verifiedStepId ? { verifiedStepId } : {}),
          artifactId: shaped.artifactId,
          baseRepresentationRevisionId: shaped.baseRepresentationRevisionId,
          content: shaped.content,
          mime: shaped.declaredMime,
          createdBy: run.runBy,
          extension: shaped.extension,
          expectedObjectTypeId: authorized.target.objectTypeId,
        });
        if (!appended.ok) {
          return NextResponse.json(
            { error: appended.error, reason: appended.reason },
            // cinatra#4762: a publishing call in flight is temporary, answered as a
            // conflict the node may retry, as a stale base is.
            { status: appended.reason === "stale_base" || appended.reason === "publish_call_in_flight" ? 409 : 400 },
          );
        }
        // The SAME response shape a create answers with — the fields at the top
        // level, through the route's one response path — so a node reading
        // `.artifactId` reads it after an append too.
        result = {
          artifactId: appended.artifactId,
          representationRevisionId: appended.representationRevisionId,
          revision: appended.revision,
          deduped: appended.deduped,
        };
      } else {
        const outcome = await materializeToolArtifact({
          runId: run.id,
          orgId: run.orgId,
          templateId: run.templateId,
          packageVersion: run.packageVersion,
          createdBy: run.runBy,
          nodeId: shaped.nodeId,
          // cinatra#3035: the signed step, never a request field, decides review.
          ...(verifiedStepId ? { verifiedStepId } : {}),
          extension: shaped.extension,
          objectTypeId: shaped.objectTypeId,
          title: shaped.title,
          mime: shaped.declaredMime,
          content: shaped.content,
        });
        if (!outcome.ok) {
          // Fail the calling node visibly (validation OR infra) — the flow
          // author decides whether the node failure gates the run.
          // cinatra#4762: a publishing call in flight is a conflict the node may retry.
          return outcome.reason === "publish_call_in_flight"
            ? NextResponse.json({ error: outcome.error, reason: outcome.reason }, { status: 409 })
            : NextResponse.json({ error: outcome.error }, { status: 400 });
        }
        result = {
          artifactId: outcome.artifactId,
          representationRevisionId: outcome.representationRevisionId,
          deduped: outcome.deduped,
        };
      }
    } else if (tool === "artifact_image_generate") {
      // THE IMAGE TOOL (cinatra#3032, item 0.28). The picture is made through
      // the deployment's configured image provider and filed under the caller's
      // declared extension with its typed data, in one write with a ledger row
      // carrying the prompt, the provider and the model. A call that names an
      // existing picture AND the revision it read appends the next revision of
      // that picture instead of filing a second one; a base another write has
      // already built on is answered 409, exactly as the materialize road
      // answers it. Dynamic import keeps the provider + artifact stack out of
      // this route's static module graph (same posture as artifact_materialize).
      const { generateArtifactImage } = await import("@/lib/artifact-image-tool");
      const shaped = input as unknown as ShapedArtifactImageInput;
      const outcome = await generateArtifactImage({
        runId: run.id,
        orgId: run.orgId,
        templateId: run.templateId,
        packageVersion: run.packageVersion,
        createdBy: run.runBy,
        nodeId: shaped.nodeId,
        // cinatra#3035: the signed step, never a request field, decides review.
        ...(verifiedStepId ? { verifiedStepId } : {}),
        extension: shaped.extension,
        title: shaped.title,
        prompt: shaped.prompt,
        ...(shaped.model ? { model: shaped.model } : {}),
        ...(shaped.objectTypeId ? { objectTypeId: shaped.objectTypeId } : {}),
        ...(shaped.data ? { data: shaped.data } : {}),
        ...(shaped.artifactId ? { artifactId: shaped.artifactId } : {}),
        ...(shaped.baseRepresentationRevisionId
          ? { baseRepresentationRevisionId: shaped.baseRepresentationRevisionId }
          : {}),
      });
      if (!outcome.ok) {
        return NextResponse.json(
          { error: outcome.error, reason: outcome.reason },
          { status: outcome.reason === "stale_base" || outcome.reason === "publish_call_in_flight" ? 409 : 400 },
        );
      }
      result = {
        artifactId: outcome.artifactId,
        representationRevisionId: outcome.representationRevisionId,
        revision: outcome.revision,
        provider: outcome.provider,
        model: outcome.model,
        mime: outcome.mime,
        deduped: outcome.deduped,
      };
    } else if (tool === "artifact_page_capture") {
      // THE PAGE CAPTURE TOOL (cinatra#4223). Every identity comes from the run
      // row bound above, never from the request body. Dynamic import keeps the
      // capture + artifact stack out of this route's static module graph.
      const { captureArtifactPage } = await import("@/lib/artifact-page-capture-tool");
      const shaped = input as unknown as ShapedArtifactPageCaptureInput;
      const outcome = await captureArtifactPage({
        runId: run.id,
        orgId: run.orgId,
        templateId: run.templateId,
        packageVersion: run.packageVersion,
        createdBy: run.runBy,
        nodeId: shaped.nodeId,
        extension: shaped.extension,
        title: shaped.title,
        url: shaped.url,
      });
      if (!outcome.ok) {
        return NextResponse.json({ error: outcome.error, reason: outcome.reason },
          { status: outcome.reason === "publish_call_in_flight" ? 409 : 400 });
      }
      result = {
        artifactId: outcome.artifactId,
        representationRevisionId: outcome.representationRevisionId,
        capturedUrl: outcome.capturedUrl,
        viewport: outcome.viewport,
        capturedAt: outcome.capturedAt,
        deduped: outcome.deduped,
      };
    } else if (RUN_FOLDER_TOOLS.has(tool)) {
      // The run folder's file tools (cinatra#3030, item 0.21). The scope is the
      // run PROVEN above — a bridge-token holder can only ever reach ITS OWN
      // run's folder. Dynamic import keeps the folder stack out of this route's
      // static module graph (same posture as artifact_materialize).
      const { dispatchRunFolderTool } = await import("@/lib/run-folder-tools");
      const outcome = await dispatchRunFolderTool({
        tool,
        orgId: run.orgId,
        runId: run.id,
        raw: input as Record<string, unknown>,
      });
      if (!outcome.ok) {
        return NextResponse.json(
          { error: outcome.error, reason: outcome.reason },
          { status: 400 },
        );
      }
      result = outcome.result;
    } else if (tool === "dashboards_create") {
      // cinatra#3092: written as the run PROVEN above (binding.runId), never a
      // run the body names; refused unless the attempt the binding read is
      // still the run's live attempt.
      const { runDashboardCreate } = await import("./run-dashboard-create");
      const outcome = await withActorContext(alsActorContext, () =>
        runDashboardCreate({ binding, run, input }),
      );
      if (!outcome.ok) {
        return NextResponse.json({ error: outcome.error }, { status: outcome.status });
      }
      result = outcome.result;
    } else if (tool === "agent_runs_start_later") {
      // cinatra#6834: each start is one call of the host's `agent_run` handler, in the frame of the run PROVEN above,
      // so that run is the starter, and with its owner's teams and project grants, which the handler asks for a run
      // in a project, as the MCP transport stamps them.
      const starts = input.starts as LaterRunStart[];
      const { readAgentRunInput } = await import("@cinatra-ai/agents");
      const wrong = laterStartsRefusal(starts, (start) => {
        const read = readAgentRunInput(start, actor.userId);
        return "error" in read ? read.error : null;
      });
      if (wrong) return NextResponse.json({ error: wrong }, { status: 400 });
      const handlers = (await collectAllPrimitiveHandlers()) as Record<string, unknown>;
      const agentRun = handlers.agent_run as (request: object) => Promise<unknown>;
      const { teamIds, projectGrants, projectIds } = alsActorContext;
      const starter = { ...actor, teamIds, projectGrants, projectIds } as PrimitiveActorContext;
      const outcome = await mcpRequestContextStorage.run(
        { ...mcpRequestContextStorage.getStore(), verifiedRunScopeId: binding.runId },
        () => withActorContext(alsActorContext, () =>
          startLaterRuns(
            starts,
            (start) => agentRun({ primitiveName: "agent_run", input: start, actor: starter, mode: "agentic" }),
            (err) => passthroughFixedFailureText(err, { tool, runId: run.id, stage: "a later start" }, LATER_START_UNCONFIRMED),
          )),
      );
      if (!outcome.ok) return NextResponse.json({ error: outcome.error, runs: outcome.runs }, { status: 422 });
      result = outcome.result;
    } else if (authorProposal) {
      // cinatra#6322: the released text, rebuilt above, used up above. The role check, the draft gate and the filing
      // live with the proposal store's handler in packages/agents.
      const { fileAuthorRunProposal } = await import("@cinatra-ai/agents");
      const outcome = await withActorContext(alsActorContext, () =>
        fileAuthorRunProposal({
          run: { id: run.id, templateId: run.templateId, runBy: run.runBy },
          draft: input.draft,
          actor: actor as unknown as Record<string, unknown>,
          ...(sentDraft ? { beforeWrite: (tx) => spendDraftSentByPerson((text, values) => tx.query(text, values), sentDraft) } : {}),
        }).catch((err: unknown) => {
          if ((err as { code?: unknown } | null)?.code === DRAFT_NOT_SENT) return null;
          throw err;
        }),
      );
      if (!outcome) return draftNotSent();
      if (!outcome.ok) {
        return NextResponse.json({ error: outcome.error, code: outcome.code }, { status: outcome.status });
      }
      result = outcome.result;
    } else if (EXTENSION_SCOPED_TOOLS.has(tool)) {
      // cinatra#3031 (epic #3023 W7). The scope comes from the run PROVEN by
      // bindBridgeRunId above — its template package and the version the run is
      // pinned to — never from the request body, which is what makes the
      // admission an extension's own and not a bridge-token holder's choice.
      // Dynamic import keeps the artifact + extension-table stack out of this
      // route's static module graph (same posture as artifact_materialize).
      //
      // cinatra#4154: an `extension_tool` call reaches a package's tool from
      // the calling STEP, so it is refused before any dispatch when the
      // runtime's signed step pair did not verify above. The verified step and
      // the run's own install fields ride into the dispatch; no request field
      // does.
      if (tool === "extension_tool" && !verifiedStepId) {
        return NextResponse.json({ error: EXTENSION_TOOL_STEP_UNPROVEN }, { status: 403 });
      }
      const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
      const outcome = await dispatchExtensionScopedTool({
        tool,
        input,
        run: {
          id: run.id,
          orgId: run.orgId,
          runBy: run.runBy ?? null,
          templateId: run.templateId,
          packageVersion: run.packageVersion ?? null,
          versionId: run.versionId ?? null,
          dependentInstallId: run.dependentInstallId ?? null,
          verifiedStepId: verifiedStepId ?? null,
        },
        // cinatra#7659: these reads keep to the place of the run, as its object calls do.
        actor: { ...alsActorContext, oboCeiling },
        // cinatra#5668, cinatra#5694: objects_save_many and a tool module's
        // objects.save write under the actor objects_save gets; cinatra#6285:
        // objects_read by identity reads under it through objects_get.
        ...(tool === "objects_save_many" || tool === "extension_tool" || tool === "objects_read"
          ? { saveActor: actor }
          : {}),
      });
      if (!outcome.ok) {
        return NextResponse.json(
          { error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) },
          { status: outcome.status },
        );
      }
      result = outcome.result;
    } else {
      const handlers = await collectAllPrimitiveHandlers();
      const handler = handlers[tool];
      if (typeof handler !== "function") {
        return NextResponse.json(
          { error: `Tool "${tool}" has no registered handler.` },
          { status: 404 },
        );
      }
      // Establish the ALS actor-context frame BEFORE the
      // handler call. Some handlers (e.g. `objects_save` which classifies
      // via LLM) internally call `runDeterministicLlmTask`, which throws
      // `requires actorContext (no ALS frame established)` if the AsyncLocal-
      // Storage frame isn't set. Passing the actor as a parameter is NOT
      // enough — the ALS frame is read by `runDeterministicLlmTask` from
      // the surrounding async context.
      const invokeHandler = () =>
        withActorContext(alsActorContext, () =>
          handler({
            primitiveName: tool,
            input,
            actor,
            mode: "agentic",
          }),
        );
      // Run-scoped primitives (#1794) additionally execute inside an
      // mcpRequestContextStorage frame carrying the VERIFIED run id as
      // `verifiedRunScopeId` (binding.runId, proven by bindBridgeRunId above).
      // The primitive reads THAT — never the ambient `runId`, which the MCP
      // transport also fills from the caller-controlled `x-cinatra-run-id`
      // header. `verifiedRunScopeId` is written ONLY here (and equivalent
      // server-side seams), never from request input, so it is non-forgeable.
      // Nesting the two ALS frames is safe — they are distinct AsyncLocalStorage
      // instances. Carry the run's org + owner so the frame is a coherent
      // identity tuple with the run id.
      // #1625 (F1) — the trusted per-gate-resume submission id, resolved
      // from the AUTHORITATIVE Redis latest-task map (written UNCONDITIONALLY at
      // each interrupt in execution.ts, BEFORE the interrupt is published), NOT
      // from the racy `agent_runs.a2a_task_id` column which a lost "tuple
      // concurrently updated" race can leave pointing at a PREVIOUS visit's id.
      // Fresh-guaranteed: a plain Redis SET, never a Postgres CAS. A handler that
      // sends keys its record of one submission by it. Fails CLOSED — a
      // null/absent value OR a Redis read error OMITS verifiedSubmissionId. NEVER
      // falls back to run.a2aTaskId (a surviving stale value would reintroduce the
      // false-dedup hole that suppresses a legitimate distinct send).
      let verifiedSubmissionId: string | undefined;
      if (RUN_SCOPED_CONTEXT_TOOLS.has(tool)) {
        try {
          const { resolveLatestWayflowGateTaskId } = await import("@cinatra-ai/a2a");
          verifiedSubmissionId = (await resolveLatestWayflowGateTaskId(run.id)) ?? undefined;
        } catch {
          verifiedSubmissionId = undefined; // fail closed on a Redis read error
        }
      }
      result = RUN_SCOPED_CONTEXT_TOOLS.has(tool)
        ? await mcpRequestContextStorage.run(
            {
              ...mcpRequestContextStorage.getStore(),
              runId: binding.runId,
              verifiedRunScopeId: binding.runId,
              ...(verifiedSubmissionId ? { verifiedSubmissionId } : {}),
              ...(verifiedStepId ? { verifiedStepId } : {}),
              ...(verifiedExecutedSource ? { verifiedExecutedSource } : {}),
              userId: run.runBy ?? undefined,
              orgId: run.orgId,
              oboCeiling,
            },
            invokeHandler,
          )
        : await invokeHandler();
    }
    // cinatra#5196: a handler's use of its release that was refused is the call's answer (the handler sent nothing).
    if (releaseRefusal) throw releaseRefusal.error;

    // Optional response shaping for nodes whose OAS-declared
    // outputs include the input payload (e.g. a watcher orchestrator's
    // save_watcher echoes back the inputs + a savedWatcherRef pointing
    // at the created object). When `result_input_passthrough: true`, the
    // route merges `input.rawData` (objects_save case) or `input` (other
    // tools) with `{[result_id_field]: <saved id>}`. The OAS declares the
    // exact field name expected downstream. The id is read from `id`, then
    // from the declared field itself. objects_save returns the new id as
    // `objectId` (it has no `id`), so for objects_save alone `objectId` comes
    // last. Other tools keep the declared field: an `objectId` in their result
    // can name another object than the one their node declares.
    if (body.result_input_passthrough === true) {
      const idField =
        typeof body.result_id_field === "string" ? body.result_id_field : "id";
      const resultObj =
        result && typeof result === "object" && !Array.isArray(result)
          ? (result as Record<string, unknown>)
          : {};
      const echoFields =
        tool === "objects_save"
          ? (input.rawData && typeof input.rawData === "object"
              ? (input.rawData as Record<string, unknown>)
              : {})
          : input;
      const savedObjectId = tool === "objects_save" ? resultObj.objectId : undefined;
      const shaped: Record<string, unknown> = {
        ...echoFields,
        [idField]: resultObj.id ?? resultObj[idField] ?? savedObjectId ?? null,
      };
      // THE FILED REVIEW SET RIDES OUT ON THE ECHO, for every extension alike:
      // a declared module that filed review targets gets them back at the top
      // level under the dispatch's reserved key, as JSON TEXT, because a marked
      // review gate's input is one string.
      const filedTargets = resultObj[EXTENSION_TOOL_REVIEW_TARGETS_KEY];
      if (tool === "extension_tool" && Array.isArray(filedTargets)) {
        shaped[EXTENSION_TOOL_REVIEW_TARGETS_KEY] = JSON.stringify(filedTargets);
      }
      return NextResponse.json(shaped);
    }

    // trigger_config_set output shaping.
    // The persist ApiNode in trigger-agent (and any watcher
    // orchestrator that hosts it as a child) declares OAS outputs
    // [triggerType, scheduledAt, cronExpression, timezone, enabled].
    // WayFlow's flow executor sanitizes step outputs against declared
    // output_descriptors and throws
    //   `Field <X> of current step <Y> is required but has no default value`
    // when a declared output is missing from the step response AND has no
    // default in the OAS source. The handler currently returns
    // {ok:true, runId, jobSchedulerId} which lacks all 5 declared fields.
    //
    // Echo the (already-validated) input fields back as the response so
    // WayFlow sees every declared output. Empty strings/false defaults
    // cover the immediate/scheduled/recurring branches uniformly. Fixing
    // it here (vs. editing the source OAS to add defaults) avoids
    // editing a published source marker.
    if (
      tool === "trigger_config_set" &&
      result &&
      typeof result === "object" &&
      !Array.isArray(result) &&
      (result as { ok?: boolean }).ok === true
    ) {
      const triggerType = typeof input.triggerType === "string" ? input.triggerType : "";
      const scheduledAt = typeof input.scheduledAt === "string" ? input.scheduledAt : "";
      const cronExpression =
        typeof input.cronExpression === "string" ? input.cronExpression : "";
      const timezone = typeof input.timezone === "string" ? input.timezone : "";
      const enabled = typeof input.enabled === "boolean" ? input.enabled : true;
      return NextResponse.json({
        triggerType,
        scheduledAt,
        cronExpression,
        timezone,
        enabled,
      });
    }

    return NextResponse.json(result);
    });
  } catch (err) {
    // cinatra#3745: a refused run tool call is answered 403 with one fixed
    // sentence and the refusal's code, never with exception text.
    const refusal = await runActionRefusalCode(err).catch(() => null);
    if (refusal && boundToStep) return stepRefused(refusal);
    if (refusal) return NextResponse.json({ error: RUN_ACTION_REFUSED, code: refusal }, { status: 403 });
    // cinatra#4762: a writer refused because a publishing call of the run is in
    // flight (lifecycle-emit PublishCallInFlightError, read by its code so the
    // artifact stack stays out of this route's static graph): temporary, a
    // conflict the node may retry, never a tool failure.
    if ((err as { code?: unknown } | null)?.code === "publish_call_in_flight") {
      return NextResponse.json(
        { error: "A publishing call of this run is in flight; try again once it has ended.", code: "publish_call_in_flight" },
        { status: 409 },
      );
    }
    // cinatra#6392: objects_update refused a stale expectedVersion (the row
    // changed since the step read it, for example another run claimed it).
    // Nothing was written. A conflict, answered with a sentence the person
    // can read, never the primitive's own text.
    if (isObjectsVersionConflict(err)) {
      return NextResponse.json(
        { error: OBJECTS_VERSION_CONFLICT_TEXT, code: OBJECTS_VERSION_CONFLICT_CODE },
        { status: 409 },
      );
    }
    // cinatra#4223, cinatra#4465: an error with the zod marker answers its
    // issues, and a primitive's stated refusal without it keeps its text when
    // that text is a string. Every other throw, a marked error with no readable
    // issue list (missing, not a list, empty or unreadable), an error whose
    // traits value the native Set membership cannot read, and a refusal whose
    // message is not a string answer one fixed sentence, with the failure logged
    // without its text.
    return NextResponse.json(
      { error: passthroughFailureText(err, { tool, runId: agentRunId, stage: "tool call" }) },
      { status: 500 },
    );
  }
}
