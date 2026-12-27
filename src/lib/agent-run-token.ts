import "server-only";

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// ---------------------------------------------------------------------------
// Run-token spine — the dispatch-minted per-run credential (#1193).
//
// PROBLEM. Run identity currently reaches the app through several parallel,
// re-derived channels — a `cinatra_run_id` flow input (forgeable via a
// DataFlowEdge), an A2A context-id header, a dispatcher-signed binding, and an
// in-process registry. Each surface answers "which run is calling?" its own
// way. The run-identity-spine epic (#1192) collapses them onto ONE credential.
//
// SOLUTION (this module, the identity carrier + verifier). At dispatch the
// worker mints a random 256-bit per-run token and persists ONLY its sha256
// hash in the unique-indexed `agent_runs.run_token_hash` column, BEFORE the
// blocking sendTask (the same race-free ordering the context-id pre-bind
// uses). The raw token rides the WayFlow initial message under a reserved key
// and — in a later wave — is attached to first-party callbacks host-anchored
// to the configured base URL. A single server verifier hashes a presented
// token and looks the run up by the unique index:
//   - absent token          ⇒ { ok: false, reason: "absent" }      (caller ⇒ 403)
//   - present-but-no-match   ⇒ { ok: false, reason: "unresolvable" }(caller ⇒ 403)
//   - unique-index hit       ⇒ { ok: true, run }
// There is NO body-id fallback and NO newest-wins tie-break: the lookup is a
// single unique-index probe, so it resolves at most one run or none.
//
// Only the HASH is ever stored, so a database read cannot recover a live
// token. The token is a bearer credential whose authority is the run it
// resolves to; body-supplied ids can never promote a run into OBO/actor
// minting because that path consults this verifier, not a raw body id.
// ---------------------------------------------------------------------------

/**
 * The reserved key under which the dispatcher embeds the RAW per-run token in
 * the WayFlow A2A initial message payload (spread-then-overwrite, so agent
 * inputs can never smuggle it). The double-underscore sentinel guarantees no
 * agent's Flow input schema declares it: until the loader is taught to POP it
 * before schema-filtering (a later wave), `agent_loader.py`'s
 * `_filter_inputs_to_flow_schema` already DROPS every undeclared key before
 * `start_conversation`, so the token never reaches WayFlow. Any Python
 * consumer MUST use this exact literal.
 */
export const CINATRA_RUN_TOKEN_MESSAGE_KEY = "__cinatra_run_token__";

/**
 * The HTTP header under which the WayFlow container loader attaches the RAW
 * per-run token on host-anchored first-party callbacks (#1193 W2). Lower-case
 * because `Request.headers.get` is case-insensitive and the loader emits
 * `X-Cinatra-Run-Token`; any TS consumer reads it via this constant. Kept
 * DISTINCT from the shared bridge token and the A2A context-id header so the
 * one credential carries run identity end-to-end.
 */
export const RUN_TOKEN_HEADER = "x-cinatra-run-token";

/** Random credential size — 256 bits of entropy. */
export const RUN_TOKEN_BYTES = 32;

export type MintedRunToken = {
  /** The raw bearer token. Carried to the container; NEVER persisted or logged. */
  token: string;
  /** sha256-hex of `token`. The ONLY value persisted (`agent_runs.run_token_hash`). */
  tokenHash: string;
};

/**
 * sha256-hex of a raw run token — the value stored in
 * `agent_runs.run_token_hash` and the key the verifier looks a run up by.
 */
export function hashRunToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

/**
 * Mint a fresh random per-run credential and its hash. Called by the worker at
 * dispatch time (the run-identity owner), NEVER by anything under OAS control.
 */
export function mintRunToken(): MintedRunToken {
  const token = randomBytes(RUN_TOKEN_BYTES).toString("base64url");
  return { token, tokenHash: hashRunToken(token) };
}

/** The run identity a verified token resolves to (never carries the hash). */
export type RunTokenResolution = {
  id: string;
  orgId: string;
  runBy: string | null;
};

export type VerifyRunTokenResult =
  | { ok: true; run: RunTokenResolution }
  | { ok: false; reason: "absent" | "unresolvable" };

/**
 * THE run-token verifier. Hashes a presented token and resolves the run via
 * the injected unique-index lookup (`readAgentRunByTokenHash` in production;
 * a fake in hermetic tests). Fail-closed and side-effect-free: it performs no
 * body-id fallback and does not log — the calling route logs the 403 with the
 * returned `reason` and the run/context ids (never the token or the hash).
 *
 * A constant-time compare is unnecessary: resolution is a database unique-index
 * probe on sha256(token), not a byte comparison of a secret, and forging a hit
 * requires guessing a 256-bit token.
 */
export async function verifyRunToken(
  rawToken: string | null | undefined,
  lookupByHash: (hash: string) => Promise<RunTokenResolution | null>,
): Promise<VerifyRunTokenResult> {
  if (typeof rawToken !== "string" || rawToken.length === 0) {
    return { ok: false, reason: "absent" };
  }
  const run = await lookupByHash(hashRunToken(rawToken));
  if (!run) {
    return { ok: false, reason: "unresolvable" };
  }
  return { ok: true, run };
}

// ---------------------------------------------------------------------------
// Step identity of a run's calls (cinatra#3745).
//
// The flow runtime (docker/wayflow/agent_loader.py) signs the id of the
// EXECUTING compiled step on each call a run's step makes to the model bridge
// or to the deterministic passthrough road, with its dedicated key
// (CINATRA_CONTEXT_ATTEST_KEY) over the run's context id:
//
//   X-Cinatra-Step-Node:        <nodeId>
//   X-Cinatra-Step-Attestation: s1:<expiryEpochSeconds>:<hex>
//   hex = HMAC-SHA256(key, "s1\n<contextId>\n<nodeId>\n<expiryEpochSeconds>")
//
// A runtime that executes a mounted assistant with its frozen mount binding
// signs `s2` instead, over the step AND the three source digests of the
// assistant that executes the call, sent in their own headers:
//
//   X-Cinatra-Raw-Source / -Executed-Source / -Declaration-Source: <sha256 hex>
//   X-Cinatra-Step-Attestation: s2:<expiryEpochSeconds>:<hex>
//   hex = HMAC-SHA256(key, "s2\n<contextId>\n<nodeId>\n<attempt>\n<raw>\n<executed>\n<declaration>\n<expiryEpochSeconds>"), <attempt> = X-Cinatra-Execution-Attempt
//
// When a run pauses for a review the runtime records the pausing step as a
// claim `{ node, attestation: "g1:<hex>" }` over
// "g1\n<contextId>\n<taskId>\n<nodeId>" on the pause's last message.
//
// The version prefixes (`s1`, `s2`, `g1`) are distinct from the context-resolution
// pair's (`v1`, `v2`), so material signed for one purpose never verifies for
// another. The model never holds, sees or chooses the step: only these three
// verifiers turn a signed value into a step id. The `s1` and `g1` verifiers
// answer the verified node id or null, and a null is "no step": the caller
// serves the call as it does without a step. The `s2` verifier answers the
// signed step and digests or null; each route states what a null means for a
// call that carries source headers.
// ---------------------------------------------------------------------------

/** The runtime's step-node header (lower-case; `Headers.get` is case-insensitive). */
export const RUN_STEP_NODE_HEADER = "x-cinatra-step-node";

/** The runtime's step-attestation header (`s1:<expiry>:<hex>`). */
export const RUN_STEP_ATTESTATION_HEADER = "x-cinatra-step-attestation";

/** Grace for verifier/runtime clock skew: an expiry up to this far in the
 *  past is still accepted (the context verifier's window). */
const RUN_STEP_ATTESTATION_SKEW_MS = 60_000;

/** An expiry further ahead than this is not accepted (the context verifier's
 *  window; the runtime's time to live is 300 seconds). */
const RUN_STEP_ATTESTATION_MAX_FUTURE_MS = 600_000;

const RUN_STEP_ATTESTATION_PATTERN = /^s1:([0-9]+):([0-9a-fA-F]+)$/;
const GATE_NODE_CLAIM_PATTERN = /^g1:([0-9a-fA-F]+)$/;

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function hmacHex(key: string, material: string): string {
  return createHmac("sha256", key).update(material).digest("hex");
}

/** Constant-time compare of two hex strings (length mismatch answers false). */
function hexEquals(providedHex: string, expectedHex: string): boolean {
  const provided = Buffer.from(providedHex.toLowerCase(), "utf8");
  const expected = Buffer.from(expectedHex, "utf8");
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

/**
 * Verify the runtime's step pair for one call. Answers the verified node id,
 * or null when the key, the context id, the node or the attestation is
 * missing, the attestation is not an `s1` value, the signature does not
 * verify over (contextId, node, expiry), or the expiry lies more than 60
 * seconds in the past or more than 600 seconds ahead.
 */
export function verifyRunStepAttestation(input: {
  key: string | null | undefined;
  contextId: string | null | undefined;
  node: string | null | undefined;
  attestation: string | null | undefined;
  /** Injectable clock (ms); defaults to Date.now(). */
  nowMs?: number;
}): string | null {
  const { key, contextId, node, attestation } = input;
  if (
    !nonEmptyString(key) ||
    !nonEmptyString(contextId) ||
    !nonEmptyString(node) ||
    !nonEmptyString(attestation)
  ) {
    return null;
  }
  const match = RUN_STEP_ATTESTATION_PATTERN.exec(attestation);
  if (!match) return null;
  const expiryEpochSeconds = Number(match[1]);
  if (!Number.isSafeInteger(expiryEpochSeconds)) return null;
  const expected = hmacHex(key, `s1\n${contextId}\n${node}\n${expiryEpochSeconds}`);
  if (!hexEquals(match[2]!, expected)) return null;
  const nowMs = input.nowMs ?? Date.now();
  const expiryMs = expiryEpochSeconds * 1000;
  if (nowMs > expiryMs + RUN_STEP_ATTESTATION_SKEW_MS) return null;
  if (expiryMs > nowMs + RUN_STEP_ATTESTATION_MAX_FUTURE_MS) return null;
  return node;
}

/**
 * Verify a recorded pause claim `{ node, attestation: "g1:<hex>" }` for the
 * gate task it was recorded for. Answers the verified node id, or null for a
 * missing key, context id or task id, a claim of any other shape, or a
 * signature that does not verify over (contextId, taskId, node).
 */
export function verifyGateNodeClaim(input: {
  key: string | null | undefined;
  contextId: string | null | undefined;
  taskId: string | null | undefined;
  claim: unknown;
}): string | null {
  const { key, contextId, taskId, claim } = input;
  if (!nonEmptyString(key) || !nonEmptyString(contextId) || !nonEmptyString(taskId)) {
    return null;
  }
  if (!claim || typeof claim !== "object" || Array.isArray(claim)) return null;
  const { node, attestation } = claim as { node?: unknown; attestation?: unknown };
  if (!nonEmptyString(node) || !nonEmptyString(attestation)) return null;
  const match = GATE_NODE_CLAIM_PATTERN.exec(attestation);
  if (!match) return null;
  const expected = hmacHex(key, `g1\n${contextId}\n${taskId}\n${node}`);
  return hexEquals(match[1]!, expected) ? node : null;
}

// cinatra#3745: the s2 pair binds the step to the source of the assistant that
// ACTUALLY executes it (the loader's frozen mount binding of that task), never
// to a re-read of the active mount, and to the execution attempt the task's own
// A2A message named, so a task of an earlier attempt (one still running after a
// stop, or a replay of its headers) cannot sign for the run's current attempt.
export const RUN_EXECUTED_SOURCE_HEADER = "x-cinatra-executed-source";
export const RUN_DECLARATION_SOURCE_HEADER = "x-cinatra-declaration-source";
export const RUN_RAW_SOURCE_HEADER = "x-cinatra-raw-source";
/** The execution attempt the runtime signed (`s2`), as its task's message named it. */
export const RUN_EXECUTION_ATTEMPT_HEADER = "x-cinatra-execution-attempt";
/**
 * The reserved A2A `message.metadata` key under which every dispatch and resume
 * names the execution attempt its task runs under. The loader reads it per task
 * and signs it in the `s2` pair. MUST equal CINATRA_EXECUTION_ATTEMPT_MESSAGE_KEY
 * in docker/wayflow/agent_loader.py (a cross-language ABI with no shared import).
 * Not a credential: the attempt id is only what the pair is bound to.
 */
export const CINATRA_EXECUTION_ATTEMPT_MESSAGE_KEY = "__cinatra_execution_attempt__";

/**
 * The longest context id, node or attempt a source-bound pair may carry: the
 * length every field of the run-source proof may have (the shape check of that
 * proof refuses a longer one), so a pair is never accepted here and refused there.
 * The loader in docker/wayflow/agent_loader.py signs no longer value.
 */
const RUN_SOURCE_PROOF_FIELD_MAX_CHARS = 512;

/**
 * Verify the runtime's source-bound step pair for one call. Answers the frozen
 * `{ stepId, contextId, executionAttemptId, sourceSha256, executedSourceSha256, declarationSourceSha256 }`
 * or null when the key (a blank key is no key, cinatra#4154), the context id, the
 * node or the attempt is missing, the context id, the node or the attempt holds a
 * line break, the context id, the node or the attempt is longer than 512
 * characters (the length every field of the run-source proof may have), a digest is not 64
 * lower-case hex characters, the attestation is not an `s2` value with a
 * 64-character lower-case hex signature, the signature does not verify over all
 * seven values, or the expiry lies more than 60 seconds in the past or more than
 * 600 seconds ahead. It proves what the runtime signed; whether the run is bound
 * to that source under that attempt, its running one, is the caller's check.
 */
export function verifySourceBoundRunStep(input: {
  key?: string | null; contextId?: string | null; node?: string | null;
  executionAttemptId?: string | null;
  attestation?: string | null; sourceSha256?: string | null;
  executedSourceSha256?: string | null; declarationSourceSha256?: string | null; nowMs?: number;
}): { stepId: string; contextId: string; executionAttemptId: string; sourceSha256: string; executedSourceSha256: string; declarationSourceSha256: string } | null {
  const { key, contextId, node, executionAttemptId, attestation, sourceSha256, executedSourceSha256, declarationSourceSha256 } = input;
  if (typeof key !== "string" || key.trim() === "" || !contextId || !node ||
      typeof executionAttemptId !== "string" || !executionAttemptId ||
      [contextId, node, executionAttemptId].some((v) => v.length > RUN_SOURCE_PROOF_FIELD_MAX_CHARS) ||
      /[\r\n]/.test(contextId + node + executionAttemptId) ||
      ![sourceSha256, executedSourceSha256, declarationSourceSha256].every((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v))) return null;
  const m = /^s2:([0-9]+):([a-f0-9]{64})$/.exec(attestation ?? "");
  if (!m || !Number.isSafeInteger(Number(m[1]))) return null;
  const expiry = Number(m[1]); const now = input.nowMs ?? Date.now();
  if (now > expiry * 1000 + RUN_STEP_ATTESTATION_SKEW_MS || expiry * 1000 > now + RUN_STEP_ATTESTATION_MAX_FUTURE_MS) return null;
  if (!hexEquals(m[2]!, hmacHex(key, `s2\n${contextId}\n${node}\n${executionAttemptId}\n${sourceSha256}\n${executedSourceSha256}\n${declarationSourceSha256}\n${expiry}`))) return null;
  return Object.freeze({ stepId: node, contextId, executionAttemptId, sourceSha256: sourceSha256!, executedSourceSha256: executedSourceSha256!, declarationSourceSha256: declarationSourceSha256! });
}

// cinatra#3745: the publish decision a step's call was made under. Every visit
// of a publishing step gets its own decision, but the s2 pair of a step entered
// twice in one attempt is the same, so it cannot tell the visits apart. The
// release names its decision in the resume message (message metadata key
// CINATRA_PUBLISH_DECISION_MESSAGE_KEY); the runtime keeps it for that task and
// signs it, beside the s2 pair, over the same values plus the decision id and
// the s2 signature of the same call, with the s2 expiry:
//
//   X-Cinatra-Publish-Decision:             <decisionId>
//   X-Cinatra-Publish-Decision-Attestation: s3:<expiryEpochSeconds>:<hex>
//   hex = HMAC-SHA256(key, "s3\n<contextId>\n<nodeId>\n<attempt>\n<raw>\n<executed>\n<declaration>\n<decisionId>\n<s2hex>\n<expiryEpochSeconds>")
//
// So an s3 pair is valid only with the one s2 pair it was signed with: never
// beside another s2 pair of the same step and attempt (for example a later
// visit's).
//
// The s2 pair is unchanged, so an application that does not read these two
// headers serves the call as before. A call without them names no decision.
export const RUN_PUBLISH_DECISION_HEADER = "x-cinatra-publish-decision";
export const RUN_PUBLISH_DECISION_ATTESTATION_HEADER = "x-cinatra-publish-decision-attestation";
/** The reserved A2A `message.metadata` key under which a publish release names its decision. MUST equal
 *  CINATRA_PUBLISH_DECISION_MESSAGE_KEY in docker/wayflow/agent_loader.py (a cross-language ABI with no shared import).
 *  Not a credential: the decision id is only what the call is bound to. */
export const CINATRA_PUBLISH_DECISION_MESSAGE_KEY = "__cinatra_publish_decision__";

/** cinatra#5989: the reserved A2A `message.metadata` key that marks a message as an ANSWER to a run that waits in its
 *  runtime conversation (every resume road sets it, through `mintResumeRunTokenMetadata`; a first dispatch never
 *  does). The runtime refuses such a message when it has no conversation for its context, instead of starting the flow
 *  from its beginning. MUST equal CINATRA_ANSWER_MESSAGE_KEY in docker/wayflow/agent_loader.py (a cross-language ABI with
 *  no shared import). Not a credential and not authenticated: it only asks the runtime to refuse rather than restart. */
export const CINATRA_ANSWER_MESSAGE_KEY = "__cinatra_answer__";

// cinatra#5989: an ANSWER the runtime refused because it has no conversation for the run's context (it restarted, or
// the agent was installed again, while the run waited, and the host kept no conversation it could use), or because the
// flow that asked is not the one it runs now. The runtime (docker/wayflow/agent_loader.py) stores the task
// failed with one agent message whose data part carries the refusal code under this sentinel key; the strings are
// duplicated on both sides. Held here, beside the answer mark, so every answer road reads the refusal the same way: the
// handler (execution.ts, for the three roads that hand it the answer) and the operator's resume of a stopped
// orchestrator (orchestrator-actions.ts), which does not.
export const CINATRA_TASK_REFUSAL_SENTINEL = "__cinatra_task_refusal__";
export const CONVERSATION_UNKNOWN_REFUSAL = "conversation_unknown";
export const FLOW_CHANGED_REFUSAL = "flow_changed";
/** The run's failure reason for each refusal: what the run page's failed card shows. */
export const CONVERSATION_UNKNOWN_REASON = "The agent was restarted while this run was waiting. Start the run again.";
export const FLOW_CHANGED_REASON = "The agent was changed while this run was waiting. Start the run again.";

type RefusalHistoryMessage = { role?: string; parts?: readonly unknown[] };

/** The failure reason a refused answer carries, read only from the AGENT's messages of the task (the answer the host
 *  sent is the user's message and is never read here), or null when the task carries no refusal this host knows. */
export function refusedAnswerReason(history: ReadonlyArray<RefusalHistoryMessage> | undefined): string | null {
  for (const message of history ?? []) {
    if (message?.role !== "agent" || !Array.isArray(message.parts)) continue;
    for (const part of message.parts as ReadonlyArray<{ kind?: string; data?: unknown }>) {
      if (part?.kind !== "data" || !part.data || typeof part.data !== "object") continue;
      const code = (part.data as Record<string, unknown>)[CINATRA_TASK_REFUSAL_SENTINEL];
      if (code === CONVERSATION_UNKNOWN_REFUSAL) return CONVERSATION_UNKNOWN_REASON;
      if (code === FLOW_CHANGED_REFUSAL) return FLOW_CHANGED_REASON;
    }
  }
  return null;
}

/** The refusal reason of a task an answer road got back, whatever shape the client returned, or null. */
export function refusedAnswerReasonOfTask(task: unknown): string | null {
  if (!task || typeof task !== "object") return null;
  const history = (task as { history?: unknown }).history;
  return Array.isArray(history) ? refusedAnswerReason(history as ReadonlyArray<RefusalHistoryMessage>) : null;
}

const SOURCE_PROOF_KEYS = ["contextId", "stepId", "executionAttemptId", "sourceSha256", "executedSourceSha256",
  "declarationSourceSha256"] as const;
type SourceProof = Record<(typeof SOURCE_PROOF_KEYS)[number], string>;
/** A plain copy of a source-bound proof with exactly its six fields, each a string of 1 to 512 characters without a
 *  line break, or null. */
function readSourceProof(value: unknown): SourceProof | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || Reflect.ownKeys(value).length !== SOURCE_PROOF_KEYS.length) return null;
  const out: Record<string, string> = {};
  for (const key of SOURCE_PROOF_KEYS) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !("value" in d) || typeof d.value !== "string" || !d.value ||
        d.value.length > RUN_SOURCE_PROOF_FIELD_MAX_CHARS || /[\r\n]/.test(d.value)) return null;
    out[key] = d.value;
  }
  return out as SourceProof;
}

/**
 * The decision id the runtime signed for one call (`s3`), over the values of the
 * call's verified source-bound proof (the answer of verifySourceBoundRunStep for
 * the same call) and that call's own `s2` value (`stepAttestation`), or null: no
 * key, a proof that is not that answer's shape, an `s2` value that is not well
 * formed or has another expiry, a
 * missing or malformed decision id (empty, a line break, longer than 512
 * characters), a value that is not `s3` with a 64-character lower-case hex
 * signature, a signature that does not verify, or the same expiry window as `s2`.
 * It proves only what the runtime signed; whether that decision may be used is
 * the consumption's check.
 */
export function verifyRunStepPublishDecision(input: {
  key?: string | null; proof?: unknown; publishDecisionId?: string | null; attestation?: string | null;
  stepAttestation?: string | null; nowMs?: number;
}): string | null {
  const { key, publishDecisionId, attestation } = input;
  const proof = readSourceProof(input.proof);
  if (typeof key !== "string" || key.trim() === "" || !proof || typeof publishDecisionId !== "string" ||
      !publishDecisionId || publishDecisionId.length > RUN_SOURCE_PROOF_FIELD_MAX_CHARS || /[\r\n]/.test(publishDecisionId)) return null;
  const m = /^s3:([0-9]+):([a-f0-9]{64})$/.exec(attestation ?? "");
  if (!m || !Number.isSafeInteger(Number(m[1]))) return null;
  const step = /^s2:([0-9]+):([a-f0-9]{64})$/.exec(input.stepAttestation ?? "");
  if (!step || step[1] !== m[1]) return null;
  const expiry = Number(m[1]); const now = input.nowMs ?? Date.now();
  if (now > expiry * 1000 + RUN_STEP_ATTESTATION_SKEW_MS || expiry * 1000 > now + RUN_STEP_ATTESTATION_MAX_FUTURE_MS) return null;
  const material = `s3\n${proof.contextId}\n${proof.stepId}\n${proof.executionAttemptId}\n${proof.sourceSha256}\n` +
    `${proof.executedSourceSha256}\n${proof.declarationSourceSha256}\n${publishDecisionId}\n${step[2]}\n${expiry}`;
  return hexEquals(m[2]!, hmacHex(key, material)) ? publishDecisionId : null;
}

/** The one sentence a refused run tool call is answered with. */
export const RUN_ACTION_REFUSED = "The run's tool call was refused.";

/** The sentences of a refused call that a flow step makes without a model of a tool declared `passthroughStep`
 * (cinatra#3745), by the refusal's code. Fixed texts: no tool, step or stored value is named. */
const PASSTHROUGH_STEP_REFUSALS: Readonly<Record<string, string>> = {
  passthrough_step_unverified: "The host could not verify which step of the running agent made this call.",
  passthrough_step_tool_not_listed: "This step of the agent's flow does not call this tool.",
  passthrough_step_not_publishing: "This tool writes outside, so only a top-level publishing step of the agent's flow may call it.",
  passthrough_step_declaration_refused: "The connector's declaration of this tool does not allow a flow step to call it.",
  passthrough_step_arguments_invalid: "The tool does not accept the arguments of this call.",
  passthrough_step_argument_unreadable: "The flow writes an argument of this call in a form the host cannot compare with what the person released.",
  passthrough_step_argument_not_released: "An argument of this call is not what the person released.",
  passthrough_step_argument_not_shown: "An argument of this call was not shown to the person who released it.",
  passthrough_step_not_authorized: "The person this run works for may not call this tool here.",
  action_executed_source_missing_or_stale: "The run has stopped, or it no longer runs the flow this step belongs to.",
  action_run_source_stale: "The run has stopped, or it no longer runs the flow this step belongs to.",
  action_person_decision_already_consumed: "This release was already used for one call. A person must release the step again.",
  action_release_on_earlier_reviews: "This release rests on a review of an earlier run, so a flow step cannot write with it.",
};

/** The sentence that answers a refused call of that road; the general one for a code without its own. */
export function passthroughStepRefusalText(code: string): string {
  return Object.prototype.hasOwnProperty.call(PASSTHROUGH_STEP_REFUSALS, code) ? PASSTHROUGH_STEP_REFUSALS[code]! : RUN_ACTION_REFUSED;
}

/** The address core writes into a step that calls the host itself; the runtime names it in the error of such a call. */
export const WRITTEN_PASSTHROUGH_URL = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
const refusalPrefix = `error executing POST request to ${WRITTEN_PASSTHROUGH_URL}: 403, `;

/** Read a fixed host refusal from the runtime's failed POST message. */
export function readPassthroughStepRefusal(text: string): { code: string; sentence: string } | null {
  if (typeof text !== "string" || !text.startsWith(refusalPrefix)) return null;
  const payload = text.slice(refusalPrefix.length);
  if (!/^\{.*\}$/.test(payload)) return null;
  try {
    const body: Record<string, unknown> = JSON.parse(payload);
    const { code } = body;
    if (typeof code !== "string" || !Object.hasOwn(PASSTHROUGH_STEP_REFUSALS, code)) return null;
    const sentence = PASSTHROUGH_STEP_REFUSALS[code]!;
    if (body.error !== sentence || Object.keys(body).length !== 2) return null;
    return { code, sentence };
  } catch {
    return null;
  }
}
