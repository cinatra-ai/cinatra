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
// THE STOP FOR HELD CALLS, `h1` (cinatra#6469). The runtime tells its OWN stop after
// an AI step that left calls for a person by the same claim in the same place, with
// the id of that AI STEP as `node` and another form of signature:
//
//   { "node": "<nodeId>", "attestation": "h1:<hex>" }
//   hex = HMAC-SHA256(key, "h1\n<contextId>\n<taskId>\n<nodeId>\n<attemptId>"), 64 characters
//
// <attemptId> is the execution attempt the task's own message named
// (CINATRA_EXECUTION_ATTEMPT_MESSAGE_KEY), as in the `s2` pair. The key and the material
// are UTF-8. "h1" and the four parts are joined by one line feed (0x0A) each, no part has
// a line feed or a carriage return, and nothing follows the attempt. Only this form says
// that the runtime itself stopped the run: a pause at a step of the author is signed `g1`
// or not at all, whatever the step is called. No runtime signs `h1` today.
//
// The version prefixes (`s1`, `s2`, `g1`, `h1`) are distinct from the context-resolution
// pair's (`v1`, `v2`), so material signed for one purpose never verifies for
// another. The model never holds, sees or chooses the step: only these
// verifiers turn a signed value into a step id. The `s1` and `g1` verifiers
// answer the verified node id or null, and a null is "no step": the caller
// serves the call as it does without a step. The `h1` verifier answers the id of
// the AI step or null, and a null is no stop: nothing is recorded, and the
// job of the dispatch fails unless the report is late. The `s2` verifier answers the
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
const HELD_CALLS_STOP_PATTERN = /^h1:([0-9a-fA-F]+)$/;

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** A text that can be one part of a material whose parts are joined by line feeds. Half of a pair of surrogates has no UTF-8
 *  of its own: it is signed as U+FFFD, and another text would then have the same signature. */
function oneLine(value: unknown): value is string {
  return nonEmptyString(value) && !/[\r\n]|\p{Surrogate}/u.test(value);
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

/**
 * Verify the claim of the stop for held calls (`h1`, the format above). Answers the verified id of the AI step, or null.
 * The conversation and the attempt are the ones core sent with the dispatch this is the answer to; the task is the one
 * the answer names. A missing or blank key, a part that is no text, is empty, has a line break or half of a pair of surrogates, a claim of any other shape or
 * form, and a signature over other parts are null. A `g1` signature is never one, and `verifyGateNodeClaim` takes no `h1`.
 */
export function verifyHeldCallsStopClaim(input: {
  key: string | null | undefined;
  contextId: unknown;
  taskId: unknown;
  attemptId: unknown;
  claim: unknown;
}): string | null {
  const { key, contextId, taskId, attemptId, claim } = input;
  if (!nonEmptyString(key) || key.trim() === "" || !oneLine(contextId) || !oneLine(taskId) || !oneLine(attemptId)) return null;
  if (!claim || typeof claim !== "object" || Array.isArray(claim)) return null;
  const { node, attestation } = claim as { node?: unknown; attestation?: unknown };
  if (!oneLine(node) || !nonEmptyString(attestation)) return null;
  const match = HELD_CALLS_STOP_PATTERN.exec(attestation);
  if (!match) return null;
  return hexEquals(match[1]!, hmacHex(key, `h1\n${contextId}\n${taskId}\n${node}\n${attemptId}`)) ? node : null;
}

/**
 * The form a pause's claim says it has, `g1` or `h1`, or null when it says neither. Read from the raw claim and from its
 * attestation alone, before any other field is looked at, so a claim that says `h1` but is incomplete is still known as
 * one. It is generous (case, blanks in front, anything or nothing behind, a list by its first entry when that is a text)
 * and proves nothing: verify the claim.
 */
export function gateNodeClaimForm(claim: unknown): "g1" | "h1" | null {
  const attestation = claim && typeof claim === "object" ? (claim as { attestation?: unknown }).attestation : null;
  const first: unknown = Array.isArray(attestation) ? attestation[0] : attestation;
  const said = typeof first === "string" ? /^\s*(g1|h1)/i.exec(first) : null;
  return said ? (said[1]!.toLowerCase() as "g1" | "h1") : null;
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
/** cinatra#6469: no refused answer, but told on the same road: an AI step left calls that wait for a person, and the
 *  runtime ended the task there. MUST equal STEP_LEFT_WAITING_CALLS_REFUSAL in docker/wayflow/waiting_calls.py. */
export const STEP_LEFT_WAITING_CALLS_REFUSAL = "step_left_waiting_calls";
/** The run's failure reason for each refusal: what the run page's failed card shows. */
export const CONVERSATION_UNKNOWN_REASON = "The agent was restarted while this run was waiting. Start the run again.";
export const FLOW_CHANGED_REASON = "The agent was changed while this run was waiting. Start the run again.";
export const STEP_LEFT_WAITING_CALLS_REASON = "A step of this run left an action that waits for approval. The run ended, and the action was not carried out.";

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
      if (code === STEP_LEFT_WAITING_CALLS_REFUSAL) return STEP_LEFT_WAITING_CALLS_REASON;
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
 * The value the runtime signed beside one call's source-bound pair, under its own
 * prefix (`s3` a publish decision, `s4` a step call id), or null: no key, a proof
 * that is not the answer of verifySourceBoundRunStep for the same call, an `s2`
 * value (`stepAttestation`) that is not well formed or has another expiry, a
 * missing or malformed value (empty, a line break, longer than 512 characters),
 * an attestation that is not that prefix with a 64-character lower-case hex
 * signature, a signature that does not verify, or the same expiry window as `s2`.
 */
function verifySignedBesideStepPair(prefix: "s3" | "s4", input: {
  key?: string | null; proof?: unknown; value?: string | null; attestation?: string | null;
  stepAttestation?: string | null; nowMs?: number;
}): string | null {
  const { key, value, attestation } = input;
  const proof = readSourceProof(input.proof);
  if (typeof key !== "string" || key.trim() === "" || !proof || typeof value !== "string" ||
      !value || value.length > RUN_SOURCE_PROOF_FIELD_MAX_CHARS || /[\r\n]/.test(value)) return null;
  const m = /^(s[34]):([0-9]+):([a-f0-9]{64})$/.exec(attestation ?? "");
  if (!m || m[1] !== prefix || !Number.isSafeInteger(Number(m[2]))) return null;
  const step = /^s2:([0-9]+):([a-f0-9]{64})$/.exec(input.stepAttestation ?? "");
  if (!step || step[1] !== m[2]) return null;
  const expiry = Number(m[2]); const now = input.nowMs ?? Date.now();
  if (now > expiry * 1000 + RUN_STEP_ATTESTATION_SKEW_MS || expiry * 1000 > now + RUN_STEP_ATTESTATION_MAX_FUTURE_MS) return null;
  const material = `${prefix}\n${proof.contextId}\n${proof.stepId}\n${proof.executionAttemptId}\n${proof.sourceSha256}\n` +
    `${proof.executedSourceSha256}\n${proof.declarationSourceSha256}\n${value}\n${step[2]}\n${expiry}`;
  return hexEquals(m[3]!, hmacHex(key, material)) ? value : null;
}

/**
 * The decision id the runtime signed for one call (`s3`), over the values of the
 * call's verified source-bound proof and that call's own `s2` value, or null
 * (verifySignedBesideStepPair). It proves only what the runtime signed; whether
 * that decision may be used is the consumption's check.
 */
export function verifyRunStepPublishDecision(input: {
  key?: string | null; proof?: unknown; publishDecisionId?: string | null; attestation?: string | null;
  stepAttestation?: string | null; nowMs?: number;
}): string | null {
  return verifySignedBesideStepPair("s3", { ...input, value: input.publishDecisionId });
}

// cinatra#6469: the id of ONE visit of a model step. The runtime makes one id per
// visit; its own retries of that visit's request carry the same id, the next visit
// of the same step another one. It signs the id beside the call's s2 pair, over the
// same values plus the id and that pair's signature, with the s2 expiry:
//
//   X-Cinatra-Step-Call:             <stepCallId>
//   X-Cinatra-Step-Call-Attestation: s4:<expiryEpochSeconds>:<hex>
//   hex = HMAC-SHA256(key, "s4\n<contextId>\n<nodeId>\n<attempt>\n<raw>\n<executed>\n<declaration>\n<stepCallId>\n<s2hex>\n<expiryEpochSeconds>")
//
// The s2 pair is unchanged. A call without the two headers names no visit.
export const RUN_STEP_CALL_HEADER = "x-cinatra-step-call";
export const RUN_STEP_CALL_ATTESTATION_HEADER = "x-cinatra-step-call-attestation";

/** The step call id the runtime signed for one call (`s4`), read as verifyRunStepPublishDecision reads the decision, or
 *  null. It names the visit the call belongs to; it grants nothing. */
export function verifyRunStepCall(input: {
  key?: string | null; proof?: unknown; stepCallId?: string | null; attestation?: string | null;
  stepAttestation?: string | null; nowMs?: number;
}): string | null {
  return verifySignedBesideStepPair("s4", { ...input, value: input.stepCallId });
}
