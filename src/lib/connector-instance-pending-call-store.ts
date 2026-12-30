import "server-only";

// Persisted parked-destructive-call store (cinatra#2020 S5 / design §3 / §4 /
// D2). This module owns PERSISTENCE + the pure park/consume helpers for the two
// host-owned bootstrap-DDL tables:
//   - `connector_instance_pending_call`          — one row per destructive call
//     parked pending the requester's confirmation. The state machine
//     `pending → executing → executed|failed` ∪ `denied|cancelled|expired`, the
//     DB-enforced park-dedup arbiter, the exactly-once `pending → executing` CAS
//     (the `org_write_completion_ticket` / resume-run precedent), the pessimistic
//     reader flips and the late-upgrade CAS all live here.
//   - `connector_instance_confirmation_policy`   — the per-instance org override
//     (`readConfirmationPolicy` / `setConfirmationPolicy`), co-located per the
//     design's module map (§8).
//
// SCOPE (cinatra#2020 PR-1): the CAS + store PRIMITIVES land here; their CALLERS
// land later — the destructive hook that calls `parkPendingCall` (PR-3) and the
// resume executor that calls `consumePendingCall` / `recordOutcome` (PR-4). The
// pure fingerprint/digest/redaction helpers are EXPORTED so park (here) and
// resume (PR-4) share ONE implementation (the endpoint
// fingerprint is computed by the same helper at both sites).
//
// DB access mirrors connector-instance-tool-policy-store / -server-store: an
// INJECTED query fn (unit-testable without a DB) + a lazy pooled connection + a
// schema-qualified table + an injected audit sink. `parkPendingCall` ALSO needs
// a MULTI-statement transaction (its `pg_advisory_xact_lock` is xact-scoped), so
// it runs under an injected transaction runner; the default acquires a pooled
// client and BEGIN/COMMITs, while a unit test injects a pass-through over its
// in-memory query double. Time is read via SQL `now()` / `now() +
// make_interval(...)` (the widget-token-broker precedent) so a test double can
// model expiry against a synthetic clock. The backing tables are the ADDITIVE
// bootstrap DDL in connector-instance-pending-call-schema.ts /
// connector-instance-confirmation-policy-schema.ts (no numbered migration —
// migrations/README.md).
//
// AUDIT SPLIT: the store audits ONLY the transitions it alone detects — the lazy
// expiry / executing-deadline flips (`pending_call_expired` /
// `pending_call_execution_interrupted`), the late-upgrade
// (`pending_call_outcome_late`) and the policy change
// (`confirmation_policy_changed`). The park / confirm / deny / execute audits
// carry richer caller context (surface, decidedBy, failureCode) and are written
// by the PR-3 hook and PR-4 executor/action callers per the §7.3 taxonomy.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { getPooledDb } from "@/lib/db/pooled";
import { logAuditEvent } from "@/lib/authz/audit";

const schemaName = process.env.SUPABASE_SCHEMA?.trim() || "cinatra";
const PENDING_CALL_TABLE = "connector_instance_pending_call";
const CONFIRMATION_POLICY_TABLE = "connector_instance_confirmation_policy";

/** The audit `policyVersion` for every confirmation-subsystem row (§7.3). */
export const CONFIRMATION_POLICY_VERSION = "connector-instance-confirmation";

/** The surface of a held call of an agent run (cinatra#6468). */
export const RUN_HOLD_SURFACE = "agent_run";
/** At most this many calls of one visit of an AI step wait at once: what one list on the card shows. */
export const RUN_HOLD_STEP_CAP = 50;
/** At most this many bytes of arguments wait per visit of an AI step, so the person can be shown all of them. */
export const RUN_HOLD_STEP_ARGS_MAX_BYTES = 48 * 1024;

// ---------------------------------------------------------------------------
// Constants (single source; the design's exported knobs)
// ---------------------------------------------------------------------------

/** Hard cap on the canonical-JSON byte size of parked args (256 KB). An
 * uninspectable blob must never be one-click-approved (DB CHECK mirrors this). */
export const ARGS_MAX_BYTES = 262144;
/** Cap on the redacted display copy persisted at park (8 KB, §6.2). */
export const ARGS_PREVIEW_MAX_BYTES = 8192;
/** A parked call is actionable for this long (`expires_at = created_at + this`). */
export const PENDING_CALL_EXPIRY_MS = 15 * 60 * 1000;
/** The ONE 15-min hard deadline: a reader may flip `executing →
 * failed('execution_interrupted')` only PAST `consumed_at + this` — no
 * in-process execution (2-min abort + transport timeouts) can outlive it, so the
 * flip only ever hits a CRASHED executor. */
export const EXECUTING_HARD_DEADLINE_MS = 15 * 60 * 1000;
/** ≥ this many `pending` rows for one (viewer, instance, tool) refuses further
 * parks — spam bounded at the durable layer. */
export const PENDING_CALL_CAP = 3;
/** Terminal rows are swept this long after their last update (30 days, §3). */
export const TERMINAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Bound on the on-write sweep per park (never a full-table scan-delete). */
export const SWEEP_LIMIT = 500;
/** Host-minted pending-call id prefix (`cipc_` + 32 hex). */
export const PENDING_CALL_ID_PREFIX = "cipc_";

const EXPIRY_SECONDS = PENDING_CALL_EXPIRY_MS / 1000;
const EXECUTING_DEADLINE_SECONDS = EXECUTING_HARD_DEADLINE_MS / 1000;
const TERMINAL_RETENTION_SECONDS = TERMINAL_RETENTION_MS / 1000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PendingCallStatus =
  | "pending"
  | "executing"
  | "executed"
  | "failed"
  | "denied"
  | "cancelled"
  | "expired";

/** The park-TRIGGER reason: an annotation `destructive` verdict, or a
 * floor-only (known-destructive-name) trigger on an otherwise weak annotation;
 * `outward` for a plain tool call whose registration declares an outward effect
 * (cinatra#6324). */
export type PendingCallDerivedClass = "destructive" | "floor" | "outward";

/** What the row holds (cinatra#6324): a connector-instance call, or a plain tool
 * call of the host's MCP surface. */
export type PendingCallCallKind = "connector_instance" | "tool";

/** The planned owner of a plain tool call: the dispatch target its registration
 * planned (who serves the tool, at which version). */
export type PendingToolCallOwner = {
  kind: string;
  packageName: string;
  version: string;
  name: string;
  /** The install id and digest of the verified install whose code the handler
   * is, as the host's loader reads them from the install row: the same after a
   * restart. Absent for a tool of the host and for a load with no verified
   * install. */
  installId?: string;
  digest?: string;
  /** The registry entry the handler was read from. Never stored; see
   * `registrationMarkOf`. */
  registration?: object;
};

/** The owner a held call is parked, confirmed and released with, read from the
 * planned dispatch target of its registration (cinatra#6324). The one builder:
 * a copy of single fields would lose the loaded identity. */
export function pendingToolCallOwner(
  target: {
    kind: string;
    packageName: string;
    version: string;
    name?: string;
    loadedIdentity?: unknown;
    registration?: unknown;
  },
  toolName: string,
): PendingToolCallOwner {
  const { installId, digest } = (target.loadedIdentity ?? {}) as { installId?: unknown; digest?: unknown };
  const registration = target.registration;
  return {
    kind: target.kind,
    packageName: target.packageName,
    version: target.version,
    name: target.name ?? toolName,
    ...(typeof installId === "string" && typeof digest === "string" ? { installId, digest } : {}),
    ...(typeof registration === "object" && registration !== null ? { registration } : {}),
  };
}

// A load with no verified install (a development load) has no identity that
// says the same thing after a restart. The row of its held chat call keeps the mark of the registry entry it was held
// against: drawn once per entry object, in this process only. After a restart,
// or for a replaced handler, the mark differs and the call is refused. Held on
// the global object: the park and the confirmation can run in different copies
// of this module.
const REGISTRATION_MARKS_KEY = Symbol.for("@cinatra-ai/host:tool-registration-marks/v1");
const registrationMarks: WeakMap<object, string> = ((
  globalThis as unknown as { [REGISTRATION_MARKS_KEY]?: WeakMap<object, string> }
)[REGISTRATION_MARKS_KEY] ??= new WeakMap<object, string>());

// A tool of the host has no identity that follows its code: the version it is
// planned against does not change with a release. Its held chat call keeps the
// mark of this process, so a later process refuses it. On the global object for
// the same reason as above.
const HOST_TOOL_MARK_KEY = Symbol.for("@cinatra-ai/host:core-tool-process-mark/v1");
const hostToolMark: string = ((
  globalThis as unknown as { [HOST_TOOL_MARK_KEY]?: string }
)[HOST_TOOL_MARK_KEY] ??= randomUUID());

/** The mark a plain tool call binds to: of this process for a tool of the host,
 * of the registry entry for a load with no verified install; null for a verified
 * install, whose identity is stored as it is. */
export function registrationMarkOf(owner: PendingToolCallOwner): string | null {
  if (owner.kind === "host") return hostToolMark;
  const { registration, installId } = owner;
  if (!registration || installId !== undefined) return null;
  let mark = registrationMarks.get(registration);
  if (mark === undefined) {
    mark = randomUUID();
    registrationMarks.set(registration, mark);
  }
  return mark;
}

export type ConnectorInstanceConfirmationPolicyMode = "default" | "disabled";

/** The full persisted pending-call row. `args` is NULL once terminal (the
 * status↔args DB CHECK); `argsPreview`/`argsHash`/`argsBytes` survive for the
 * card's history. */
export type ConnectorInstancePendingCallRecord = {
  id: string;
  /** Absent reads as `connector_instance`, the only kind before cinatra#6324. */
  callKind?: PendingCallCallKind;
  connectorKey: string;
  instanceId: string;
  serverId: string;
  toolName: string;
  args: Record<string, unknown> | null;
  argsHash: string;
  argsBytes: number;
  argsPreview: string;
  toolFingerprint: string;
  targetFingerprint: string;
  derivedClass: PendingCallDerivedClass;
  surface: string;
  userId: string;
  orgId: string;
  primitiveName: string | null;
  intent: string | null;
  causation: string | null;
  context: Record<string, unknown> | null;
  status: PendingCallStatus;
  failureCode: string | null;
  resultSummary: unknown;
  decidedBy: string | null;
  decidedAt: string | null;
  consumedAt: string | null;
  executingDeadline: string | null;
  executedAt: string | null;
  /** Null when the call waits without end (a call of an agent run, cinatra#6468). */
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Which run, AI step, visit of that step and attempt a held run call belongs to; absent on every other row. */
  run?: RunCallVisit;
  /** `registrationMarkOf` the owner a chat tool call was held against. */
  registrationMark?: string | null;
};

/** Where a held call of an agent run belongs (cinatra#6468): one visit of one AI
 * step. The six parts are one value: a statement compares it whole, through
 * `runCallVisitKey`, and never picks parts of it. */
export type RunCallVisit = {
  orgId: string;
  runId: string;
  /** The run's reset generation at the call: a retry raises it. */
  generation: number;
  /** The execution attempt the call was made under. */
  attemptId: string;
  /** The AI step that made the call, as the bridge verified it. */
  stepId: string;
  /** One visit of that step, as the flow runtime signed it: a step visited twice has two. */
  stepCallId: string;
};

export type ConnectorInstanceConfirmationPolicyRecord = {
  connectorKey: string;
  instanceId: string;
  /** Raw stored mode. The reader fail-SAFES an unknown value to NOT-disabled
   * (require stays on) — only the exact literal `disabled` turns confirmation
   * off, so a garbled value can never silently drop the confirmation gate. */
  mode: string;
  updatedBy: string;
  updatedAt: string;
};

export type PendingCallStoreQuery = <T = unknown>(
  text: string,
  values?: readonly unknown[],
) => Promise<T[]>;

/** Runs `fn` inside a single DB transaction (park needs the xact-scoped advisory
 * lock + multi-statement atomicity). Tests inject a pass-through over the query
 * double; the default BEGIN/COMMITs on a pooled client. */
export type PendingCallTransaction = <T>(
  fn: (txQuery: PendingCallStoreQuery) => Promise<T>,
) => Promise<T>;

export type PendingCallStoreDeps = {
  /** Injected query fn (tests pass a mock). Default = the pooled connection. */
  query?: PendingCallStoreQuery;
  /** Injected transaction runner. Default = a pooled BEGIN/COMMIT, or a
   * pass-through over an injected `query` when one is supplied (test mode). */
  transaction?: PendingCallTransaction;
  /** Injected schema (tests may override). Default = SUPABASE_SCHEMA / "cinatra". */
  schema?: string;
  /** Injected audit sink (tests may spy). Default = the host audit log. */
  audit?: (event: Parameters<typeof logAuditEvent>[0]) => Promise<void> | void;
};

// ---------------------------------------------------------------------------
// Pure helpers (no DB) — SHARED by park (here) and resume (PR-4)
// ---------------------------------------------------------------------------

/** Deterministic canonical form (recursively sorted object keys) so a hash /
 * dedup key is stable regardless of the wire ordering of the args object. The
 * copy has no prototype, so a key named `__proto__` is kept like any other. */
function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const obj = value as Record<string, unknown>;
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(obj).sort()) out[key] = canonicalize(obj[key]);
  return out;
}

/** One reading of a call's arguments: the caller's object is read once, and the
 * size, the hash, the stored text and the preview all come from that reading. A
 * park takes it before it waits for anything, so a later change of the object
 * reaches none of them. */
function snapshotArgs(args: Record<string, unknown> | null | undefined): {
  /** The arguments as JSON keeps them, in the caller's key order; the preview's input. */
  value: Record<string, unknown>;
  /** Canonical JSON text (stable-key-ordered); what is stored. */
  text: string;
  hash: string;
  bytes: number;
} {
  const value = JSON.parse(JSON.stringify(args ?? {})) as Record<string, unknown>;
  const text = JSON.stringify(canonicalize(value));
  return {
    value,
    text,
    hash: createHash("sha256").update(text, "utf8").digest("hex"),
    bytes: Buffer.byteLength(text, "utf8"),
  };
}

/** Canonical JSON string for the args object (stable-key-ordered). */
export function canonicalizeArgs(args: Record<string, unknown> | null | undefined): string {
  return snapshotArgs(args).text;
}

/** Canonical args digest: sha256 hash (dedup + integrity) + UTF-8 byte size (the
 * 256 KB cap input). */
export function computeArgsDigest(args: Record<string, unknown> | null | undefined): {
  hash: string;
  bytes: number;
} {
  const { hash, bytes } = snapshotArgs(args);
  return { hash, bytes };
}

/** Park-time TOOL fingerprint: sha256 over the canonical
 * `{name, serverId, inputSchema, rawAnnotations}`. Resume (PR-4) recomputes from
 * the CURRENT catalog and denies `tool_changed` on mismatch — annotations are
 * INSIDE the hash, so a destructive→write relabel also denies. */
export function computeToolFingerprint(input: {
  name: string;
  serverId: string;
  inputSchema?: unknown;
  rawAnnotations?: unknown;
}): string {
  const canonical = JSON.stringify(
    canonicalize({
      name: input.name,
      serverId: input.serverId,
      inputSchema: input.inputSchema ?? null,
      rawAnnotations: input.rawAnnotations ?? null,
    }),
  );
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Park-time TOOL fingerprint of a plain tool call (cinatra#6324): sha256 over
 * the canonical `{name, outward}`. The resume recomputes it from the tool's
 * CURRENT planned declaration and refuses `tool_changed` when the tool no longer
 * declares the same outward effect. */
export function computeOutwardToolFingerprint(input: { name: string; declaredOutward: unknown }): string {
  const canonical = JSON.stringify(
    canonicalize({ name: input.name, outward: input.declaredOutward ?? null }),
  );
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Park-time TARGET fingerprint of a plain tool call (cinatra#6324): sha256 over
 * the canonical planned owner `{kind, packageName, version, name}`. Another
 * owner or another version of it at resume refuses `target_changed`. */
export function computeOutwardTargetFingerprint(owner: PendingToolCallOwner): string {
  const canonical = JSON.stringify(
    canonicalize({
      kind: owner.kind,
      packageName: owner.packageName,
      version: owner.version,
      name: owner.name,
      // Another install, or other bytes under the same version, is another target.
      ...(owner.installId !== undefined ? { installId: owner.installId, digest: owner.digest } : {}),
    }),
  );
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** TOOL fingerprint of a held call of an agent run (cinatra#6468): sha256 over
 * the canonical `{name, inputSchema, markings, outward}` of the registration the
 * call was made against. A registration with another schema, other markings or
 * another outward statement is not the one the person was asked about. */
export function computeRunToolFingerprint(input: {
  name: string;
  inputSchema?: unknown;
  markings?: unknown;
  declaredOutward?: unknown;
}): string {
  const canonical = JSON.stringify(
    canonicalize({
      name: input.name,
      inputSchema: input.inputSchema ?? null,
      markings: input.markings ?? null,
      outward: input.declaredOutward ?? null,
    }),
  );
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Park-time execution-TARGET fingerprint: sha256 over the
 * resolved endpoint URL string ONLY (siteUrl + rest_route path; the auth header
 * is NEVER part of the hash input). Resume (PR-4) re-resolves via the SAME
 * `deps.resolveInstanceEndpoint` and denies `target_changed` on mismatch (an
 * instance siteUrl repoint invalidates consent). No canonicalization — a missing
 * one can only cause SAFE false-denials. */
export function computeTargetFingerprint(endpointUrl: string): string {
  return createHash("sha256").update(endpointUrl, "utf8").digest("hex");
}

const SECRET_KEY_PATTERN = /pass(word)?|secret|token|api[_-]?key|credential|authorization/i;

/** Depth-recursive redaction of secret-ish keys (§6.2). */
function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (value !== null && typeof value === "object") {
    const out = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY_PATTERN.test(k) ? "[redacted]" : redactValue(v);
    }
    return out;
  }
  return value;
}

/** The REDACTED, display-truncated args preview persisted at park (survives the
 * terminal args-nulling — card history). Secret-ish keys → `"[redacted]"`
 * (depth-recursive); pretty JSON display-truncated at `maxBytes` with an
 * explicit marker. The row keeps the FULL args the execution uses. */
export function redactArgsPreview(
  args: Record<string, unknown> | null | undefined,
  maxBytes: number = ARGS_PREVIEW_MAX_BYTES,
): string {
  const pretty = JSON.stringify(redactValue(args ?? {}), null, 2) ?? "";
  const bytes = Buffer.byteLength(pretty, "utf8");
  if (bytes <= maxBytes) return pretty;
  let truncated = Buffer.from(pretty, "utf8").subarray(0, maxBytes).toString("utf8");
  // A byte cut inside a multibyte code point yields a trailing U+FFFD (3 bytes);
  // drop it so the slice never exceeds maxBytes and no invalid glyph leaks in.
  if (truncated.endsWith("�")) truncated = truncated.slice(0, -1);
  return `${truncated}\n…truncated for display (${Math.ceil(bytes / 1024)} KB total)`;
}

// ---------------------------------------------------------------------------
// What a tool's answer says of a failure (cinatra#6324)
// ---------------------------------------------------------------------------

/** What a tool's answer says of its failure: the code it names, and its own words or none. */
export type AnswerFailure = { code: unknown; words: string | null };

const fieldsOf = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const textOf = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);

/** True when an answer's error field reports something: an empty object or list reports no error. */
export const reportsError = (value: unknown): boolean =>
  Boolean(value) && (typeof value !== "object" || value instanceof Error || Object.keys(value as object).length > 0);

/** The names a preview masks, also as a sentence writes them ("API key"), and further names of the same things. */
const SECRET_IN_WORDS = /(pass(?:word)?|pwd|secret|token|(?:api|access|private)[\s_\-\u2010-\u2015\u2212]*key|credential|authorization|bearer)[\s\S]*/iu;

/**
 * The words of a failure with the masking: from the first such name on, everything goes, quoted or not, over all
 * lines. Harmless words are lost with it; no value after such a name is shown.
 */
export function maskAnswerWords(words: string): string {
  return words.replace(SECRET_IN_WORDS, "$1 [redacted]");
}

/** The object or list that a text is written as, else null. */
function dataIn(text: string): object | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/**
 * Did a tool's answer fail, and with which words? The one reading of it, for the in-process door and for the record
 * of a confirmed call. An answer failed when it is marked `isError`, or carries an `error` that reports something, or
 * says `ok: false` or `success: false`: at its top, or in the data of a tool result inside it (`structuredContent`,
 * also wrapped a second time). The words are the failure's own: the text of `error`, its `message`, the answer's
 * `message` or `reason`, else a text of the result that is words. Data written as a text is read as data: the answer
 * as a whole is never its words.
 */
export function readAnswerFailure(answer: unknown, isError = false): AnswerFailure | null {
  const data: Record<string, unknown>[] = [];
  const written: Record<string, unknown>[] = [];
  const texts: string[] = [];
  const read = (value: unknown) => {
    const text = textOf(value);
    if (text === null) return;
    const object = dataIn(text);
    if (object === null) texts.push(text);
    const fields = fieldsOf(object);
    if (fields) written.push(fields);
  };
  read(answer);
  for (let layer = fieldsOf(answer); layer && data.length < 3; layer = fieldsOf(layer.structuredContent)) {
    data.push(layer);
    if (Array.isArray(layer.content)) for (const part of layer.content) read(fieldsOf(part)?.text);
  }
  // A text that mirrors data says nothing of its own where the data is there.
  const said = data.some((layer) => layer.structuredContent !== undefined) ? data : [...data, ...written];
  const failed = said.find((layer) => reportsError(layer.error) || layer.ok === false || layer.success === false);
  if (!failed && !isError && !data.some((layer) => layer.isError === true)) return null;
  const named = [...(failed ? [failed] : []), ...data, ...written];
  const code = named.map((layer) => layer.code ?? fieldsOf(layer.error)?.code).find((value) => value !== undefined);
  const words = named
    .map((layer) => textOf(layer.error) ?? textOf(fieldsOf(layer.error)?.message) ?? textOf(layer.message) ?? textOf(layer.reason))
    .find((value) => value !== null);
  return { code, words: words ?? textOf(texts.join(" ")) };
}

/** Mint a host-side pending-call id: `cipc_` + 32 hex (randomUUID-derived). */
export function mintPendingCallId(): string {
  return `${PENDING_CALL_ID_PREFIX}${randomUUID().replaceAll("-", "")}`;
}

// ---------------------------------------------------------------------------
// Deps + connection plumbing
// ---------------------------------------------------------------------------

async function defaultQuery<T = unknown>(
  text: string,
  values?: readonly unknown[],
): Promise<T[]> {
  const pool = await getPooledDb({ name: "connector-instance-pending-call" });
  const result = await pool.query(text, values ? [...values] : undefined);
  return result.rows as T[];
}

async function defaultTransaction<T>(
  fn: (txQuery: PendingCallStoreQuery) => Promise<T>,
): Promise<T> {
  const pool = await getPooledDb({ name: "connector-instance-pending-call" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const txQuery: PendingCallStoreQuery = async <U = unknown>(
      text: string,
      values?: readonly unknown[],
    ) => {
      const result = await client.query(text, values ? [...values] : undefined);
      return result.rows as U[];
    };
    const out = await fn(txQuery);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* the original error is the one worth surfacing */
    }
    throw err;
  } finally {
    client.release();
  }
}

function passthroughTransaction(query: PendingCallStoreQuery): PendingCallTransaction {
  return async (fn) => fn(query);
}

function resolveDeps(deps?: PendingCallStoreDeps): {
  query: PendingCallStoreQuery;
  transaction: PendingCallTransaction;
  pendingCallTable: string;
  confirmationPolicyTable: string;
  runsTable: string;
  audit: NonNullable<PendingCallStoreDeps["audit"]>;
} {
  const schema = deps?.schema ?? schemaName;
  // schemaName / SUPABASE_SCHEMA is operator config, never user input; quote
  // defensively all the same (mirrors the policy/server stores).
  const s = schema.replaceAll('"', '""');
  const injectedQuery = deps?.query;
  const query = injectedQuery ?? defaultQuery;
  const transaction =
    deps?.transaction ?? (injectedQuery ? passthroughTransaction(injectedQuery) : defaultTransaction);
  return {
    query,
    transaction,
    pendingCallTable: `"${s}"."${PENDING_CALL_TABLE}"`,
    confirmationPolicyTable: `"${s}"."${CONFIRMATION_POLICY_TABLE}"`,
    runsTable: `"${s}"."agent_runs"`,
    audit: deps?.audit ?? ((event) => logAuditEvent(event)),
  };
}

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

const PENDING_CALL_COLUMNS = `id, connector_key, instance_id, server_id, tool_name,
      args, args_hash, args_bytes, args_preview, tool_fingerprint, target_fingerprint,
      derived_class, surface, user_id, org_id, primitive_name, intent, causation,
      context, status, failure_code, result_summary, decided_by, decided_at,
      consumed_at, executing_deadline, executed_at, expires_at, created_at, updated_at,
      call_kind, run_id, run_step_id, run_step_call_id, run_attempt_id, run_generation,
      registration_mark`;

type PendingCallRow = {
  id: string;
  call_kind?: string | null;
  registration_mark?: string | null;
  connector_key: string;
  instance_id: string;
  server_id: string;
  tool_name: string;
  args: unknown;
  args_hash: string;
  args_bytes: number | string;
  args_preview: string;
  tool_fingerprint: string;
  target_fingerprint: string;
  derived_class: string;
  surface: string;
  user_id: string;
  org_id: string;
  primitive_name: string | null;
  intent: string | null;
  causation: string | null;
  context: unknown;
  status: string;
  failure_code: string | null;
  result_summary: unknown;
  decided_by: string | null;
  decided_at: string | Date | null;
  consumed_at: string | Date | null;
  executing_deadline: string | Date | null;
  executed_at: string | Date | null;
  expires_at: string | Date | number;
  created_at: string | Date;
  updated_at: string | Date;
  run_id?: string | null;
  run_step_id?: string | null;
  run_step_call_id?: string | null;
  run_attempt_id?: string | null;
  run_generation?: number | null;
};

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoOrNull(value: string | Date | null | undefined): string | null {
  return value === null || value === undefined ? null : toIso(value);
}

/** The stored `infinity` (the driver answers the number, a text cast the word) reads as no expiry. */
function expiryToIso(value: string | Date | number): string | null {
  return value === Infinity || value === "infinity" ? null : toIso(value as string | Date);
}

/** The visit, or undefined unless all of it is stored. */
function rowToRun(row: PendingCallRow): RunCallVisit | undefined {
  if (!row.run_id || !row.run_step_id || !row.run_step_call_id || !row.run_attempt_id) return undefined;
  if (row.run_generation === null || row.run_generation === undefined) return undefined;
  return {
    orgId: row.org_id,
    runId: row.run_id,
    stepId: row.run_step_id,
    stepCallId: row.run_step_call_id,
    attemptId: row.run_attempt_id,
    generation: row.run_generation,
  };
}

function rowToPendingCallRecord(row: PendingCallRow): ConnectorInstancePendingCallRecord {
  const run = rowToRun(row);
  return {
    id: row.id,
    // Only the exact `tool` reads as a tool call; anything else is the connector
    // call every row was before cinatra#6324.
    callKind: row.call_kind === "tool" ? "tool" : "connector_instance",
    registrationMark: row.registration_mark ?? null,
    connectorKey: row.connector_key,
    instanceId: row.instance_id,
    serverId: row.server_id,
    toolName: row.tool_name,
    args: (row.args ?? null) as Record<string, unknown> | null,
    argsHash: row.args_hash,
    argsBytes: Number(row.args_bytes),
    argsPreview: row.args_preview,
    toolFingerprint: row.tool_fingerprint,
    targetFingerprint: row.target_fingerprint,
    // Stored strings are cast; a garbage value never loosens a gate (the reader
    // treats an unknown status as non-actionable).
    derivedClass: row.derived_class as PendingCallDerivedClass,
    surface: row.surface,
    userId: row.user_id,
    orgId: row.org_id,
    primitiveName: row.primitive_name,
    intent: row.intent,
    causation: row.causation,
    context: (row.context ?? null) as Record<string, unknown> | null,
    status: row.status as PendingCallStatus,
    failureCode: row.failure_code,
    resultSummary: row.result_summary ?? null,
    decidedBy: row.decided_by,
    decidedAt: toIsoOrNull(row.decided_at),
    consumedAt: toIsoOrNull(row.consumed_at),
    executingDeadline: toIsoOrNull(row.executing_deadline),
    executedAt: toIsoOrNull(row.executed_at),
    expiresAt: expiryToIso(row.expires_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    ...(run ? { run } : {}),
  };
}

// ---------------------------------------------------------------------------
// Audit helpers
// ---------------------------------------------------------------------------

type FlippedRow = {
  id: string;
  connector_key: string;
  instance_id: string;
  status: string;
  failure_code: string | null;
};

async function auditSystemTransition(
  audit: NonNullable<PendingCallStoreDeps["audit"]>,
  input: {
    operation: string;
    decision: "allowed" | "denied";
    connectorKey: string;
    instanceId: string;
    pendingCallId: string;
    extra?: Record<string, unknown>;
  },
): Promise<void> {
  await audit({
    resourceType: "connector_instance",
    resourceId: input.instanceId,
    actorPrincipalType: "system",
    authSource: "worker",
    operation: input.operation,
    decision: input.decision,
    policyVersion: CONFIRMATION_POLICY_VERSION,
    metadata: {
      connectorKey: input.connectorKey,
      pendingCallId: input.pendingCallId,
      ...input.extra,
    },
  });
}

/** Audit each row a lazy flip terminalized: expired-pending → `pending_call_expired`;
 * crashed-executing → `pending_call_execution_interrupted`. */
async function auditFlips(
  audit: NonNullable<PendingCallStoreDeps["audit"]>,
  flipped: readonly FlippedRow[],
): Promise<void> {
  for (const row of flipped) {
    const interrupted = row.status === "failed" && row.failure_code === "execution_interrupted";
    await auditSystemTransition(audit, {
      operation: interrupted ? "pending_call_execution_interrupted" : "pending_call_expired",
      decision: "denied",
      connectorKey: row.connector_key,
      instanceId: row.instance_id,
      pendingCallId: row.id,
      extra: interrupted ? { failureCode: "execution_interrupted" } : {},
    });
  }
}

// The lazy-flip UPDATE shared by the viewer list + the point read. Scoped by the
// caller's WHERE tail. Terminalizes stale rows the DB clock proves are past
// their boundary (readers never flip a LIVE execution): a
// `pending` row past `expires_at` → `expired`; an `executing` row past the
// 15-min hard `executing_deadline` (only a CRASHED executor) → `failed
// ('execution_interrupted')`. Both null `args` (the status↔args CHECK).
function buildFlipStaleSql(table: string, whereTail: string): string {
  return `UPDATE ${table}
        SET status = CASE WHEN status = 'pending' THEN 'expired' ELSE 'failed' END,
            failure_code = CASE WHEN status = 'executing' THEN 'execution_interrupted' ELSE failure_code END,
            args = NULL,
            updated_at = now()
      WHERE ${whereTail}
        AND ( (status = 'pending' AND expires_at <= now())
           OR (status = 'executing' AND executing_deadline IS NOT NULL AND executing_deadline <= now()) )
      RETURNING id, connector_key, instance_id, status, failure_code`;
}

// ---------------------------------------------------------------------------
// connector_instance_pending_call — park (the one transactional writer)
// ---------------------------------------------------------------------------

export type ParkPendingCallInput = {
  connectorKey: string;
  instanceId: string;
  serverId: string;
  toolName: string;
  /** FULL execution args (persisted while actionable; nulled at terminalization). */
  args: Record<string, unknown>;
  /** Resolved endpoint URL string (siteUrl + rest_route; NO credentials). */
  endpointUrl: string;
  /** Tool-shape material for the park-time `tool_fingerprint`. */
  inputSchema?: unknown;
  rawAnnotations?: unknown;
  derivedClass: PendingCallDerivedClass;
  surface: string;
  userId: string;
  orgId: string;
  primitiveName?: string | null;
  intent?: string | null;
  causation?: string | null;
  /** {runId?, clientId?, catalogRevision?} — forensics/correlation only. */
  context?: Record<string, unknown> | null;
};

export type ParkPendingCallResult =
  /** `argsHash` and `argsBytes` are of the one reading of the arguments the row was written from. */
  | { outcome: "parked"; id: string; expiresAt: string; reused: boolean; argsHash: string; argsBytes: number }
  | { outcome: "args_too_large"; argsBytes: number }
  | { outcome: "cap_exceeded"; pendingCount: number };

/**
 * Park a destructive call pending confirmation. ONE transaction, serialized per
 * cap key: advisory-lock → flip THIS dedup key's expired pendings
 * → EXACT-DUP COLLAPSE (a duplicate retry returns the existing id, BYPASSING the
 * cap) → cap check → `INSERT … ON CONFLICT (<dedup cols>) WHERE status='pending'
 * DO NOTHING RETURNING` (a cross-lock loser selects the winner). Args over the
 * 256 KB cap refuse BEFORE the transaction. An on-write terminal-row sweep
 * piggybacks after commit (bounded). The dedup arbiter names the partial-index
 * predicate exactly.
 */
export async function parkPendingCall(
  input: ParkPendingCallInput,
  deps?: PendingCallStoreDeps,
): Promise<ParkPendingCallResult> {
  const args = snapshotArgs(input.args);
  if (args.bytes > ARGS_MAX_BYTES) {
    return { outcome: "args_too_large", argsBytes: args.bytes };
  }
  return parkPreparedRow(
    {
      callKind: "connector_instance",
      connectorKey: input.connectorKey,
      instanceId: input.instanceId,
      serverId: input.serverId,
      toolName: input.toolName,
      argsText: args.text,
      argsHash: args.hash,
      argsBytes: args.bytes,
      argsPreview: redactArgsPreview(args.value),
      toolFingerprint: computeToolFingerprint({
        name: input.toolName,
        serverId: input.serverId,
        inputSchema: input.inputSchema,
        rawAnnotations: input.rawAnnotations,
      }),
      targetFingerprint: computeTargetFingerprint(input.endpointUrl),
      derivedClass: input.derivedClass,
      surface: input.surface,
      userId: input.userId,
      orgId: input.orgId,
      primitiveName: input.primitiveName ?? null,
      intent: input.intent ?? null,
      causation: input.causation ?? null,
      contextText: input.context ? JSON.stringify(input.context) : null,
    },
    deps,
  );
}

export type ParkPendingToolCallInput = {
  toolName: string;
  /** FULL execution args (persisted while actionable; nulled at terminalization). */
  args: Record<string, unknown>;
  /** The dispatch target the tool's registration planned. */
  owner: PendingToolCallOwner;
  /** The tool's planned outward declaration (never null for a held call). */
  declaredOutward: unknown;
  surface: string;
  userId: string;
  orgId: string;
  intent?: string | null;
  causation?: string | null;
  /** Forensics/correlation only. */
  context?: Record<string, unknown> | null;
};

/**
 * Park a plain tool call pending confirmation (cinatra#6324) — the same record,
 * transaction, dedup arbiter, cap and size cap as a destructive connector call.
 * The connector-shaped key columns carry the planned owner: `connector_key` the
 * owning package, `instance_id` `tool:<version>`, `server_id` `tool:<kind>`;
 * the fingerprints bind the outward declaration and the owner (see
 * `computeOutwardToolFingerprint` / `computeOutwardTargetFingerprint`).
 */
export async function parkPendingToolCall(
  input: ParkPendingToolCallInput,
  deps?: PendingCallStoreDeps,
): Promise<ParkPendingCallResult> {
  const args = snapshotArgs(input.args);
  if (args.bytes > ARGS_MAX_BYTES) {
    return { outcome: "args_too_large", argsBytes: args.bytes };
  }
  return parkPreparedRow(
    {
      callKind: "tool",
      connectorKey: input.owner.packageName,
      instanceId: `tool:${input.owner.version}`,
      serverId: `tool:${input.owner.kind}`,
      toolName: input.toolName,
      argsText: args.text,
      argsHash: args.hash,
      argsBytes: args.bytes,
      argsPreview: redactArgsPreview(args.value),
      toolFingerprint: computeOutwardToolFingerprint({ name: input.toolName, declaredOutward: input.declaredOutward }),
      targetFingerprint: computeOutwardTargetFingerprint(input.owner),
      derivedClass: "outward",
      surface: input.surface,
      userId: input.userId,
      orgId: input.orgId,
      primitiveName: input.toolName,
      intent: input.intent ?? null,
      causation: input.causation ?? null,
      contextText: input.context ? JSON.stringify(input.context) : null,
      registrationMark: registrationMarkOf(input.owner),
    },
    deps,
  );
}

/** One row ready to park: every column the park writes, digests computed. Texts
 * only: nothing in it can change while the park waits. */
type PreparedParkRow = {
  callKind: PendingCallCallKind;
  connectorKey: string;
  instanceId: string;
  serverId: string;
  toolName: string;
  argsText: string;
  argsHash: string;
  argsBytes: number;
  argsPreview: string;
  toolFingerprint: string;
  targetFingerprint: string;
  derivedClass: PendingCallDerivedClass;
  surface: string;
  userId: string;
  orgId: string;
  primitiveName: string | null;
  intent: string | null;
  causation: string | null;
  contextText: string | null;
  registrationMark?: string | null;
};

/** The park transaction shared by both kinds of chat call (see `parkPendingCall`).
 * Every statement means chat calls (`run_id IS NULL`): a held call of an agent run
 * is never a duplicate of one, never expires here and takes no place of the cap. */
async function parkPreparedRow(
  input: PreparedParkRow,
  deps?: PendingCallStoreDeps,
): Promise<ParkPendingCallResult> {
  // The column carries no database CHECK; the value is checked here, the one writer.
  if (input.callKind !== "connector_instance" && input.callKind !== "tool") {
    throw new Error(`parkPendingCall: unknown call kind ${JSON.stringify(input.callKind)}`);
  }
  const { transaction, query, pendingCallTable, audit } = resolveDeps(deps);
  const { argsHash, argsBytes, argsPreview, toolFingerprint, targetFingerprint } = input;

  // The full dedup key (arbiter + collapse) and cap key (advisory lock + count).
  const dedupKey = [
    input.orgId,
    input.connectorKey,
    input.instanceId,
    input.serverId,
    input.userId,
    input.surface,
    input.toolName,
    argsHash,
  ] as const;

  const result = await transaction(async (tx) => {
    // cinatra#6324: a tool call's replacement below reaches the rows of every
    // owner and version of this call, which the cap key does not cover. Parks of
    // one call are serialized by what they share. Only a tool park takes this
    // lock, and always before the cap key, so no two parks wait for each other.
    if (input.callKind === "tool") {
      await tx(
        `SELECT pg_advisory_xact_lock(hashtextextended('tool-call:' || $1 || ':' || $2 || ':' || $3 || ':' || $4 || ':' || $5, 0))`,
        [input.orgId, input.userId, input.surface, input.toolName, argsHash],
      );
    }

    // (1) Serialize the whole park section per (org, user, connector, instance,
    // tool) — the cap key. hashtextextended over the concatenated key.
    await tx(
      `SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || $2 || ':' || $3 || ':' || $4 || ':' || $5, 0))`,
      [input.orgId, input.userId, input.connectorKey, input.instanceId, input.toolName],
    );

    // (2) Flip THIS dedup key's expired pendings so a stale row never blocks the
    // arbiter or masquerades as a live duplicate.
    const flipped = await tx<FlippedRow>(
      `UPDATE ${pendingCallTable}
          SET status = 'expired', args = NULL, updated_at = now()
        WHERE org_id = $1 AND connector_key = $2 AND instance_id = $3 AND server_id = $4
          AND user_id = $5 AND surface = $6 AND tool_name = $7 AND args_hash = $8
          AND run_id IS NULL AND status = 'pending' AND expires_at <= now()
        RETURNING id, connector_key, instance_id, status, failure_code`,
      dedupKey,
    );
    await auditFlips(audit, flipped);

    // cinatra#6324: a pending tool call made against another registration (a
    // restart, a reinstall, a replaced handler, another version or owner of the
    // tool) could only be refused at its confirm, so it is not a duplicate of
    // this one and gives way to it.
    if (input.callKind === "tool") {
      const replaced = await tx<FlippedRow>(
        `UPDATE ${pendingCallTable}
          SET status = 'expired', args = NULL, updated_at = now()
        WHERE org_id = $1 AND user_id = $5 AND surface = $6 AND tool_name = $7 AND args_hash = $8
          AND call_kind = 'tool' AND run_id IS NULL AND status = 'pending'
          AND (connector_key, instance_id, server_id, tool_fingerprint, target_fingerprint, registration_mark)
            IS DISTINCT FROM ($2::text, $3::text, $4::text, $9::text, $10::text, $11::text)
        RETURNING id, connector_key, instance_id, status, failure_code`,
        [...dedupKey, toolFingerprint, targetFingerprint, input.registrationMark ?? null],
      );
      await auditFlips(audit, replaced);
    }

    // (3) EXACT-DUP COLLAPSE FIRST: a live duplicate returns its
    // id and BYPASSES the cap — a retry at cap must collapse, never refuse.
    const dup = await tx<{ id: string; expires_at: string | Date }>(
      `SELECT id, expires_at FROM ${pendingCallTable}
        WHERE org_id = $1 AND connector_key = $2 AND instance_id = $3 AND server_id = $4
          AND user_id = $5 AND surface = $6 AND tool_name = $7 AND args_hash = $8
          AND run_id IS NULL AND status = 'pending'
        LIMIT 1`,
      dedupKey,
    );
    if (dup[0]) {
      return { outcome: "parked", id: dup[0].id, expiresAt: toIso(dup[0].expires_at), reused: true, argsHash, argsBytes } as const;
    }

    // (4) Cap check: ≥ PENDING_CALL_CAP LIVE pending rows for this (viewer,
    // instance, tool) refuses further parks. `expires_at > now()` excludes
    // expired-but-not-yet-flipped rows of OTHER dedup keys (step 2 only flips
    // THIS key) so a stale card can never spuriously force `cap_exceeded`.
    const capRows = await tx<{ n: number | string }>(
      `SELECT count(*)::int AS n FROM ${pendingCallTable}
        WHERE org_id = $1 AND user_id = $2 AND connector_key = $3 AND instance_id = $4
          AND tool_name = $5 AND run_id IS NULL AND status = 'pending' AND expires_at > now()`,
      [input.orgId, input.userId, input.connectorKey, input.instanceId, input.toolName],
    );
    const pendingCount = Number(capRows[0]?.n ?? 0);
    if (pendingCount >= PENDING_CALL_CAP) {
      return { outcome: "cap_exceeded", pendingCount } as const;
    }

    // (5) Insert; the partial-unique arbiter (named predicate) collapses a
    // cross-lock racer to DO NOTHING → the loser selects the winner.
    const id = mintPendingCallId();
    const inserted = await tx<{ id: string; expires_at: string | Date }>(
      `INSERT INTO ${pendingCallTable} (
         id, connector_key, instance_id, server_id, tool_name,
         args, args_hash, args_bytes, args_preview, tool_fingerprint, target_fingerprint,
         derived_class, surface, user_id, org_id, primitive_name, intent, causation,
         context, status, expires_at, created_at, updated_at, call_kind, registration_mark
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6::jsonb, $7, $8, $9, $10, $11,
         $12, $13, $14, $15, $16, $17, $18,
         $19::jsonb, 'pending', now() + make_interval(secs => $20), now(), now(), $21, $22
       )
       ON CONFLICT (org_id, connector_key, instance_id, server_id, user_id, surface, tool_name, args_hash)
         WHERE status = 'pending'
         DO NOTHING
       RETURNING id, expires_at`,
      [
        id,
        input.connectorKey,
        input.instanceId,
        input.serverId,
        input.toolName,
        input.argsText,
        argsHash,
        argsBytes,
        argsPreview,
        toolFingerprint,
        targetFingerprint,
        input.derivedClass,
        input.surface,
        input.userId,
        input.orgId,
        input.primitiveName ?? null,
        input.intent ?? null,
        input.causation ?? null,
        input.contextText,
        EXPIRY_SECONDS,
        input.callKind,
        input.registrationMark ?? null,
      ],
    );
    if (inserted[0]) {
      return { outcome: "parked", id: inserted[0].id, expiresAt: toIso(inserted[0].expires_at), reused: false, argsHash, argsBytes } as const;
    }

    // Cross-lock racer lost the arbiter: the winner's row now exists.
    const winner = await tx<{ id: string; expires_at: string | Date }>(
      `SELECT id, expires_at FROM ${pendingCallTable}
        WHERE org_id = $1 AND connector_key = $2 AND instance_id = $3 AND server_id = $4
          AND user_id = $5 AND surface = $6 AND tool_name = $7 AND args_hash = $8
          AND run_id IS NULL AND status = 'pending'
        LIMIT 1`,
      dedupKey,
    );
    if (winner[0]) {
      return { outcome: "parked", id: winner[0].id, expiresAt: toIso(winner[0].expires_at), reused: true, argsHash, argsBytes } as const;
    }
    // Should be unreachable (we hold the lock); surface loudly rather than lie.
    throw new Error("parkPendingCall: insert produced no row and no live duplicate under the advisory lock");
  });

  // On-write sweep (best-effort, bounded) — the widget-tables precedent: no cron.
  await sweepTerminalPendingCalls(query, pendingCallTable);

  return result;
}

// ---------------------------------------------------------------------------
// Held calls of an agent run (cinatra#6468)
//
// A call an agent run may make only after a person confirmed it waits in this
// record too. It differs from a chat call in four ways: it names the visit of the
// AI step it belongs to; it waits without end; the limits count per visit, not
// per tool; and only a run that is running under the attempt the call names can
// leave one.
// ---------------------------------------------------------------------------

export type ParkRunToolCallInput = {
  visit: RunCallVisit;
  toolName: string;
  args: Record<string, unknown>;
  /** The dispatch target the tool's registration planned. */
  owner: PendingToolCallOwner;
  inputSchema?: unknown;
  /** The registration's MCP markings. */
  markings?: unknown;
  declaredOutward?: unknown;
  userId: string;
  /** What the release needs to rebuild the run's frame (the step's source proof). */
  context?: Record<string, unknown> | null;
};

export type ParkRunToolCallResult =
  | { outcome: "parked"; id: string; reused: boolean }
  /** The visit's waiting arguments, this call's included, would be over the limit. */
  | { outcome: "args_too_large"; argsBytes: number }
  | { outcome: "cap_exceeded"; pendingCount: number }
  /** The run is not running in this organization, generation and attempt: nothing is written. */
  | { outcome: "run_not_running" };

function requireRunText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`held run call: ${name} is required`);
  return value;
}

/** The one text a visit is stored and compared as, in `server_id`, the column the
 * unique index reads. Written as JSON, so no part can run into the next. */
function runCallVisitKey(visit: RunCallVisit): string {
  if (!Number.isInteger(visit.generation)) throw new Error("held run call: generation is required");
  return `run:${JSON.stringify([
    requireRunText(visit.orgId, "orgId"),
    requireRunText(visit.runId, "runId"),
    visit.generation,
    requireRunText(visit.attemptId, "attemptId"),
    requireRunText(visit.stepId, "stepId"),
    requireRunText(visit.stepCallId, "stepCallId"),
  ])}`;
}

/**
 * Leave one call of an agent run waiting. One transaction: the calls of the visit
 * are serialized, the run row is locked against a stop or a retry until the row is
 * written, the same call twice in one visit is one row, and the limits are counted
 * per visit.
 */
export async function parkRunToolCall(
  input: ParkRunToolCallInput,
  deps?: PendingCallStoreDeps,
): Promise<ParkRunToolCallResult> {
  const visitKey = runCallVisitKey(input.visit);
  const { orgId, runId, generation, attemptId, stepId, stepCallId } = input.visit;
  const userId = requireRunText(input.userId, "userId");
  const toolName = requireRunText(input.toolName, "toolName");
  // Everything the row takes from the caller's objects is read here, before the first wait.
  const { value: argsValue, text: argsText, hash: argsHash, bytes: argsBytes } = snapshotArgs(input.args);
  if (argsBytes > RUN_HOLD_STEP_ARGS_MAX_BYTES) return { outcome: "args_too_large", argsBytes };
  const argsPreview = redactArgsPreview(argsValue);
  const contextText = input.context ? JSON.stringify(input.context) : null;
  const connectorKey = input.owner.packageName;
  const instanceId = `tool:${input.owner.version}`;
  const toolFingerprint = computeRunToolFingerprint({
    name: toolName,
    inputSchema: input.inputSchema,
    markings: input.markings,
    declaredOutward: input.declaredOutward,
  });
  const targetFingerprint = computeOutwardTargetFingerprint(input.owner);

  const { transaction, query, pendingCallTable, runsTable } = resolveDeps(deps);

  const result = await transaction<ParkRunToolCallResult>(async (tx) => {
    await tx(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [visitKey]);
    // The share lock holds off the run's next status change until this row is
    // committed, so the run's end always sees it.
    const [run] = await tx<{ id: string }>(
      `SELECT id FROM ${runsTable}
        WHERE id = $1 AND org_id = $2 AND status = 'running' AND execution_attempt_id = $3 AND reset_generation = $4
        FOR SHARE`,
      [runId, orgId, attemptId, generation],
    );
    if (!run) return { outcome: "run_not_running" };

    const [same] = await tx<{ id: string }>(
      `SELECT id FROM ${pendingCallTable}
        WHERE org_id = $1 AND connector_key = $2 AND instance_id = $3 AND server_id = $4
          AND user_id = $5 AND surface = $6 AND tool_name = $7 AND args_hash = $8
          AND run_id IS NOT NULL AND status = 'pending'
        LIMIT 1`,
      [orgId, connectorKey, instanceId, visitKey, userId, RUN_HOLD_SURFACE, toolName, argsHash],
    );
    if (same) return { outcome: "parked", id: same.id, reused: true };

    const [waiting] = await tx<{ n: number | string; bytes: number | string }>(
      `SELECT count(*)::int AS n, coalesce(sum(args_bytes), 0)::int AS bytes FROM ${pendingCallTable}
        WHERE server_id = $1 AND run_id IS NOT NULL AND status = 'pending'`,
      [visitKey],
    );
    const pendingCount = Number(waiting?.n ?? 0);
    if (pendingCount >= RUN_HOLD_STEP_CAP) return { outcome: "cap_exceeded", pendingCount };
    const visitBytes = Number(waiting?.bytes ?? 0) + argsBytes;
    if (visitBytes > RUN_HOLD_STEP_ARGS_MAX_BYTES) return { outcome: "args_too_large", argsBytes: visitBytes };

    const id = mintPendingCallId();
    // clock_timestamp, not now(): the order of the calls is the order they were
    // written in, also for calls whose transactions began together.
    await tx(
      `INSERT INTO ${pendingCallTable} (
         id, connector_key, instance_id, server_id, tool_name,
         args, args_hash, args_bytes, args_preview, tool_fingerprint, target_fingerprint,
         derived_class, surface, user_id, org_id, primitive_name, context,
         status, expires_at, created_at, call_kind,
         run_id, run_step_id, run_step_call_id, run_attempt_id, run_generation
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6::jsonb, $7, $8, $9, $10, $11,
         'outward', $12, $13, $14, $5, $15::jsonb,
         'pending', 'infinity', clock_timestamp(), 'tool',
         $16, $17, $18, $19, $20
       )`,
      [
        id,
        connectorKey,
        instanceId,
        visitKey,
        toolName,
        argsText,
        argsHash,
        argsBytes,
        argsPreview,
        toolFingerprint,
        targetFingerprint,
        RUN_HOLD_SURFACE,
        userId,
        orgId,
        contextText,
        runId,
        stepId,
        stepCallId,
        attemptId,
        generation,
      ],
    );
    return { outcome: "parked", id, reused: false };
  });

  await sweepTerminalPendingCalls(query, pendingCallTable);
  return result;
}

/** Delete terminal rows older than the retention window (bounded), of chat calls
 * and of an agent run's held calls alike. Best-effort;
 * a sweep failure never fails the park it piggybacks on. */
async function sweepTerminalPendingCalls(
  query: PendingCallStoreQuery,
  table: string,
): Promise<void> {
  try {
    await query(
      `DELETE FROM ${table}
        WHERE ctid IN (
          SELECT ctid FROM ${table}
           WHERE status IN ('executed','failed','denied','cancelled','expired')
             AND updated_at < now() - make_interval(secs => $1)
           LIMIT ${SWEEP_LIMIT}
        )`,
      [TERMINAL_RETENTION_SECONDS],
    );
  } catch {
    /* best-effort retention; never fails the park */
  }
}

// ---------------------------------------------------------------------------
// connector_instance_pending_call — exactly-once CAS surfaces
// ---------------------------------------------------------------------------

/**
 * THE exactly-once edge (design §4): `pending → executing` CAS. Stamps
 * `decided_by`/`decided_at`/`consumed_at` and a `consumed_at + 15 min` hard
 * `executing_deadline`. Returns the executing row, or `null` when 0 rows matched
 * (already decided / expired / unknown) — the caller then reads the row and
 * returns its terminal outcome (same-output no-op). Args are retained (execution
 * needs them). Caller-owned `pending_call_confirmed` audit (PR-4).
 *
 * The id alone names a chat call. A held call of an agent run is reached only by
 * a caller that names its run too (`runId`, cinatra#6468); the same holds for
 * `denyPendingCall` and `readPendingCall`.
 */
export async function consumePendingCall(
  id: string,
  input: { decidedBy: string; runId?: string },
  deps?: PendingCallStoreDeps,
): Promise<ConnectorInstancePendingCallRecord | null> {
  const { query, pendingCallTable } = resolveDeps(deps);
  const rows = await query<PendingCallRow>(
    `UPDATE ${pendingCallTable}
        SET status = 'executing',
            decided_by = $2,
            decided_at = now(),
            consumed_at = now(),
            executing_deadline = now() + make_interval(secs => $3),
            updated_at = now()
      WHERE id = $1 AND run_id IS NOT DISTINCT FROM $4::text AND status = 'pending' AND expires_at > now()
      RETURNING ${PENDING_CALL_COLUMNS}`,
    [id, input.decidedBy, EXECUTING_DEADLINE_SECONDS, input.runId ?? null],
  );
  const row = rows[0];
  return row ? rowToPendingCallRecord(row) : null;
}

/**
 * Terminal negative decision (`denied` | `cancelled`) — the same CAS shape, no
 * execution; nulls `args`. Returns the terminal row, or `null` when 0 rows
 * matched. Caller-owned `pending_call_denied` / `pending_call_cancelled` audit
 * (PR-4).
 */
export async function denyPendingCall(
  id: string,
  input: { decidedBy: string; as: "denied" | "cancelled"; runId?: string },
  deps?: PendingCallStoreDeps,
): Promise<ConnectorInstancePendingCallRecord | null> {
  const { query, pendingCallTable } = resolveDeps(deps);
  const rows = await query<PendingCallRow>(
    `UPDATE ${pendingCallTable}
        SET status = $3,
            decided_by = $2,
            decided_at = now(),
            args = NULL,
            updated_at = now()
      WHERE id = $1 AND run_id IS NOT DISTINCT FROM $4::text AND status = 'pending' AND expires_at > now()
      RETURNING ${PENDING_CALL_COLUMNS}`,
    [id, input.decidedBy, input.as, input.runId ?? null],
  );
  const row = rows[0];
  return row ? rowToPendingCallRecord(row) : null;
}

export type RecordOutcomeResult = {
  record: ConnectorInstancePendingCallRecord;
  /** true when the row was a reader-flipped `execution_interrupted` that this
   * call upgraded to the REAL outcome (audited `pending_call_outcome_late`). */
  lateUpgrade: boolean;
};

/**
 * Record the terminal execution outcome (`executed` | `failed`); nulls `args`.
 * Primary CAS: `WHERE status='executing'`. On 0 rows, a LATE-UPGRADE fallback
 * (`WHERE status='failed' AND failure_code='execution_interrupted'`) turns a
 * pessimistic reader flip into the real outcome — so "the wire ran exactly once"
 * survives a slow execution that outlived a reader flip, audited
 * `pending_call_outcome_late`. Returns `null` when neither matched (already
 * terminal in another state). The normal-path `pending_call_executed` /
 * `pending_call_execution_failed` audit is the executor's (PR-4). Serves both
 * kinds of row: only the caller whose `consumePendingCall` took the call has an
 * executing row to record.
 */
export async function recordOutcome(
  id: string,
  input: { status: "executed" | "failed"; failureCode?: string | null; resultSummary?: unknown },
  deps?: PendingCallStoreDeps,
): Promise<RecordOutcomeResult | null> {
  const { query, pendingCallTable, audit } = resolveDeps(deps);
  const summaryJson = input.resultSummary === undefined ? null : JSON.stringify(input.resultSummary);

  const primary = await query<PendingCallRow>(
    `UPDATE ${pendingCallTable}
        SET status = $2,
            failure_code = $3,
            result_summary = $4::jsonb,
            executed_at = CASE WHEN $2 = 'executed' THEN now() ELSE executed_at END,
            args = NULL,
            updated_at = now()
      WHERE id = $1 AND status = 'executing'
      RETURNING ${PENDING_CALL_COLUMNS}`,
    [id, input.status, input.failureCode ?? null, summaryJson],
  );
  if (primary[0]) {
    return { record: rowToPendingCallRecord(primary[0]), lateUpgrade: false };
  }

  // LATE-UPGRADE: a reader pessimistically flipped a crashed-executing row to
  // execution_interrupted, but the real outcome arrived late (args already NULL
  // from the flip). Re-null `args` for parity with the primary terminal path so
  // the status↔args CHECK holds regardless of how the row reached this state.
  const late = await query<PendingCallRow>(
    `UPDATE ${pendingCallTable}
        SET status = $2,
            failure_code = $3,
            result_summary = $4::jsonb,
            executed_at = CASE WHEN $2 = 'executed' THEN now() ELSE executed_at END,
            args = NULL,
            updated_at = now()
      WHERE id = $1 AND status = 'failed' AND failure_code = 'execution_interrupted'
      RETURNING ${PENDING_CALL_COLUMNS}`,
    [id, input.status, input.failureCode ?? null, summaryJson],
  );
  if (late[0]) {
    const record = rowToPendingCallRecord(late[0]);
    await auditSystemTransition(audit, {
      operation: "pending_call_outcome_late",
      decision: input.status === "executed" ? "allowed" : "denied",
      connectorKey: record.connectorKey,
      instanceId: record.instanceId,
      pendingCallId: record.id,
      extra: { status: input.status, ...(input.failureCode ? { failureCode: input.failureCode } : {}) },
    });
    return { record, lateUpgrade: true };
  }

  return null;
}

// ---------------------------------------------------------------------------
// connector_instance_pending_call — reads (with lazy expiry)
// ---------------------------------------------------------------------------

/**
 * The `(org, user)`-scoped card list (NOT thread-scoped — a park from any
 * require-surface is visible in the user's cinatra chat panel). Lazy-flips stale
 * rows (expired pendings / crashed executions past the hard deadline) BEFORE
 * returning, auditing each flip. A held call of an agent run is not a card of
 * the chat (cinatra#6468): it is neither listed nor flipped here.
 */
export async function listPendingCallsForViewer(
  input: { orgId: string; userId: string },
  deps?: PendingCallStoreDeps,
): Promise<ConnectorInstancePendingCallRecord[]> {
  const { query, pendingCallTable, audit } = resolveDeps(deps);
  const flipped = await query<FlippedRow>(
    buildFlipStaleSql(pendingCallTable, "org_id = $1 AND user_id = $2 AND run_id IS NULL"),
    [input.orgId, input.userId],
  );
  await auditFlips(audit, flipped);
  const rows = await query<PendingCallRow>(
    `SELECT ${PENDING_CALL_COLUMNS}
       FROM ${pendingCallTable}
      WHERE org_id = $1 AND user_id = $2 AND run_id IS NULL
      ORDER BY created_at DESC, id ASC`,
    [input.orgId, input.userId],
  );
  return rows.map(rowToPendingCallRecord);
}

/** Point read by id, lazy-flipping the row first if stale. `null` when absent, and
 * for a held call of an agent run unless the caller names that run. */
export async function readPendingCall(
  id: string,
  deps?: PendingCallStoreDeps,
  of: { runId?: string } = {},
): Promise<ConnectorInstancePendingCallRecord | null> {
  const { query, pendingCallTable, audit } = resolveDeps(deps);
  const flipped = await query<FlippedRow>(
    buildFlipStaleSql(pendingCallTable, "id = $1 AND run_id IS NOT DISTINCT FROM $2::text"),
    [id, of.runId ?? null],
  );
  await auditFlips(audit, flipped);
  const rows = await query<PendingCallRow>(
    `SELECT ${PENDING_CALL_COLUMNS} FROM ${pendingCallTable}
      WHERE run_id IS NOT DISTINCT FROM $2::text AND id = $1 LIMIT 1`,
    [id, of.runId ?? null],
  );
  const row = rows[0];
  return row ? rowToPendingCallRecord(row) : null;
}

// ---------------------------------------------------------------------------
// connector_instance_confirmation_policy — per-instance org override
// ---------------------------------------------------------------------------

type ConfirmationPolicyRow = {
  connector_key: string;
  instance_id: string;
  mode: string;
  updated_by: string;
  updated_at: string | Date;
};

function rowToPolicyRecord(row: ConfirmationPolicyRow): ConnectorInstanceConfirmationPolicyRecord {
  return {
    connectorKey: row.connector_key,
    instanceId: row.instance_id,
    mode: row.mode,
    updatedBy: row.updated_by,
    updatedAt: toIso(row.updated_at),
  };
}

/** Read the per-instance confirmation override, or `null` (defaults apply — the
 * hook keeps require ON for chat/session). Point read on the primary key. */
export async function readConfirmationPolicy(
  connectorKey: string,
  instanceId: string,
  deps?: PendingCallStoreDeps,
): Promise<ConnectorInstanceConfirmationPolicyRecord | null> {
  const { query, confirmationPolicyTable } = resolveDeps(deps);
  const rows = await query<ConfirmationPolicyRow>(
    `SELECT connector_key, instance_id, mode, updated_by, updated_at
       FROM ${confirmationPolicyTable}
      WHERE connector_key = $1 AND instance_id = $2
      LIMIT 1`,
    [connectorKey, instanceId],
  );
  const row = rows[0];
  return row ? rowToPolicyRecord(row) : null;
}

/**
 * Set the per-instance confirmation override (`default` | `disabled`). Upserts
 * the row and audits `confirmation_policy_changed` (from→to, updatedBy). The
 * org-admin gate lives at the caller (the host member — S3 manual-route pattern).
 */
export async function setConfirmationPolicy(
  input: {
    connectorKey: string;
    instanceId: string;
    mode: ConnectorInstanceConfirmationPolicyMode;
    updatedBy: string;
  },
  deps?: PendingCallStoreDeps,
): Promise<void> {
  const { query, confirmationPolicyTable, audit } = resolveDeps(deps);
  const prior = await readConfirmationPolicy(input.connectorKey, input.instanceId, deps);
  await query(
    `INSERT INTO ${confirmationPolicyTable} (connector_key, instance_id, mode, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (connector_key, instance_id) DO UPDATE SET
       mode = EXCLUDED.mode,
       updated_by = EXCLUDED.updated_by,
       updated_at = EXCLUDED.updated_at`,
    [input.connectorKey, input.instanceId, input.mode, input.updatedBy],
  );
  await audit({
    resourceType: "connector_instance",
    resourceId: input.instanceId,
    actorPrincipalType: "human",
    actorPrincipalId: input.updatedBy,
    authSource: "mcp",
    operation: "confirmation_policy_changed",
    decision: "allowed",
    policyVersion: CONFIRMATION_POLICY_VERSION,
    metadata: {
      connectorKey: input.connectorKey,
      instanceId: input.instanceId,
      from: prior?.mode ?? "default",
      to: input.mode,
      updatedBy: input.updatedBy,
    },
  });
}

// ---------------------------------------------------------------------------
// The single-use release of a held outward tool call (cinatra#6324).
//
// A chat call of a tool whose registration declares an outward effect is held
// in the pending-call record until the person confirms it. On the confirmation
// the resume executor runs the PARKED arguments itself, inside
// `runWithOutwardHoldRelease`. The boundary asks `takeOutwardHoldRelease`
// before it decides a call of the released tool.
//
// The release is BOUND TO A REGISTRATION: the owner and outward declaration the
// call was parked against (the park's fingerprints) and the registration
// generation the executor read when it checked them. The executor's identity
// check and the run are two reads of the host's primitive map, so an activation
// between them could otherwise run a replacement registration (another owner,
// another declaration, or none) under the old confirmation. The boundary passes
// the registration the call is ABOUT TO RUN (read from the same map entry as the
// handler); a mismatch refuses the call and uses the release up.
//
// Exactly the released tool with exactly the released arguments on the bound
// registration is let through, the first time only. Another tool, or the same
// tool with changed arguments, is not this release's call: it is decided (and,
// when outward in a chat request, parked) as any other call, so a change of
// arguments needs a new confirmation.
//
// The release lives in its own async scope, never on the MCP request frame, so
// no caller-built frame can carry one. Kept in this store module (already
// reached by the routes that reach the executor) so it adds no route module.
// ---------------------------------------------------------------------------

type ReleaseState = {
  readonly pendingCallId: string;
  readonly toolName: string;
  readonly argsHash: string;
  readonly toolFingerprint: string;
  readonly targetFingerprint: string;
  /** The registration generation the executor read; null when its reading named none. */
  readonly generation: number | null;
  /** The caller's release object, marked when the boundary refused its call. */
  readonly source: object;
  used: boolean;
};

const releaseStorage = new AsyncLocalStorage<ReleaseState>();
const refusedReleases = new WeakSet<object>();

/** True once the boundary refused the released call because its registration
 * changed (`registration_changed`), for the release object given to
 * `runWithOutwardHoldRelease`. */
export function wasOutwardHoldReleaseRefused(release: object): boolean {
  return refusedReleases.has(release);
}

/** Mark the release in scope as refused: its call was stopped after the release
 * was taken, before anything ran. */
export function markOutwardHoldReleaseRefused(): void {
  const state = releaseStorage.getStore();
  if (state) refusedReleases.add(state.source);
}

/** Run `fn` with the release of one confirmed pending call in scope. */
export function runWithOutwardHoldRelease<T>(
  release: {
    pendingCallId: string;
    toolName: string;
    args: Record<string, unknown>;
    /** The park's fingerprints (`computeOutwardToolFingerprint` / `computeOutwardTargetFingerprint`). */
    toolFingerprint: string;
    targetFingerprint: string;
    /** The registration generation the executor's identity check read. */
    generation?: number | null;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const state: ReleaseState = {
    pendingCallId: release.pendingCallId,
    toolName: release.toolName,
    argsHash: computeArgsDigest(release.args).hash,
    toolFingerprint: release.toolFingerprint,
    targetFingerprint: release.targetFingerprint,
    generation: typeof release.generation === "number" ? release.generation : null,
    source: release,
    used: false,
  };
  return releaseStorage.run(state, fn);
}

/** The registration a call of the released tool is about to run. */
export type OutwardHoldRegistration = {
  owner: PendingToolCallOwner | null;
  declaredOutward: unknown;
  generation?: number | null;
};

export type OutwardHoldReleaseTake =
  /** No unused release in scope for this tool, or another call on the bound registration. */
  | { kind: "none" }
  /** This is the released call on the bound registration: let it through. */
  | { kind: "released"; pendingCallId: string }
  /** The released tool is on another registration: refuse the call (the release is used up). */
  | { kind: "registration_changed"; pendingCallId: string };

/**
 * Use up the release in scope for this call. The registration is compared
 * first: `registration_changed` (and the release is used up) when the released
 * tool is on another registration, whatever the arguments are, because another
 * registration may read them differently. On the bound registration,
 * `released` when the arguments are exactly the released ones; otherwise
 * `none`.
 */
export function takeOutwardHoldRelease(
  toolName: string,
  args: unknown,
  registration: OutwardHoldRegistration,
): OutwardHoldReleaseTake {
  const state = releaseStorage.getStore();
  if (!state || state.used || state.toolName !== toolName) return { kind: "none" };
  const owner = registration.owner;
  const declared = registration.declaredOutward;
  const sameRegistration =
    owner !== null &&
    declared !== null &&
    declared !== undefined &&
    computeOutwardTargetFingerprint(owner) === state.targetFingerprint &&
    computeOutwardToolFingerprint({ name: toolName, declaredOutward: declared }) === state.toolFingerprint &&
    (state.generation === null || registration.generation === state.generation);
  if (!sameRegistration) {
    state.used = true;
    refusedReleases.add(state.source);
    return { kind: "registration_changed", pendingCallId: state.pendingCallId };
  }
  const record =
    args !== null && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : null;
  if (!record || computeArgsDigest(record).hash !== state.argsHash) return { kind: "none" };
  state.used = true;
  return { kind: "released", pendingCallId: state.pendingCallId };
}
