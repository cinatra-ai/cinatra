import { createHmac, timingSafeEqual } from "node:crypto";
import { readContextMarker, readContextMarkers } from "@cinatra-ai/agents/artifact-binding";

// ---------------------------------------------------------------------------
// #907 — per-node context-callback attestation (pure logic).
//
// `/api/context-resolve` + `/api/context-finalize` authorize a composed child
// agent's context-slot resolution during an orchestrator run. #822/#825 proved
// (package, slot) STRUCTURAL consistency against the run package's own compiled
// OAS, but had no signal for WHICH child is calling — children share the run's
// bridge auth, so a composed child could resolve a SIBLING's own-bound
// (package, slot) within the run (#907 residual).
//
// The fix: the WayFlow runtime (docker/wayflow/agent_loader.py) mints a signed
// attestation over `(contextId, nodeId)` where `nodeId` is the compiled context-
// resolution ApiCallStep's OWN id (`ctx-<slotId>-{resolve_context,finalize_*}`),
// read from `self.id` at `_execute_request` — NOT from the request body (the
// body's slotId/parentPackageName are runtime-wired inputs the caller controls).
// The signing key is DEDICATED (distinct from the bridge token) so a caller
// holding only the run's bridge auth cannot forge it.
//
// This module is intentionally dependency-light (node:crypto and the flow
// grammar of @cinatra-ai/agents/artifact-binding) so it is unit-testable in
// isolation. The IO caller (context-route-io.ts) supplies the
// key, the trusted contextId, the request headers, and the flow stored with the run.
//
// v1/v2 bind the executing node to an author-placed marker in the flow stored
// for the run. v3 binds it to the embedded slot record verified in
// context-route-support.
// ---------------------------------------------------------------------------

export const CONTEXT_ATTESTATION_VERSION = "v1";
export const CONTEXT_ATTESTATION_VERSION_V2 = "v2";
export const CONTEXT_NODE_HEADER = "x-cinatra-context-node";
export const CONTEXT_ATTESTATION_HEADER = "x-cinatra-context-attestation";

// #1192 (replay-window hardening) — v2 binds a signed EXPIRY into the material so
// a captured (node, attestation) pair is no longer replayable for the whole run.
// v1 signed only `v1\n<contextId>\n<nodeId>` (no expiry) → a captured pair replayed
// for the run lifetime (up to 24h). The runtime minter (docker/wayflow/
// agent_loader.py) now sets `expiry = now + a short TTL` and emits
// `v2:<expiryEpochSeconds>:<hex>` over `v2\n<contextId>\n<nodeId>\n<expiryEpochSeconds>`.
// A tampered expiry changes the material → the signature fails; a stale expiry is
// caught by the fail-closed window check below.
//
// MERGE-SAFE rollout: the verifier accepts BOTH v1 (legacy, sig-only) and v2, so a
// freshly-deployed verifier still authenticates an as-yet-unrolled minter across
// the non-atomic two-image (Next app vs wayflow container) deploy. v1 acceptance
// is TRANSITIONAL — set CINATRA_CONTEXT_ATTEST_ACCEPT_V1=0 to enforce v2-only once
// the wayflow image has rolled (see evaluateContextAttestation `acceptLegacyV1`).
// A context step of an embedded agent that declares its slots uses v3 with the
// same expiry window. The signed material ends with a newline and the encoded record.

/** Grace applied to a v2/v3 expiry for verifier/minter clock skew — a token that
 *  expired within this window is still accepted. */
export const CONTEXT_ATTESTATION_SKEW_MS = 60_000;
/** Reject a v2/v3 expiry further in the future than this (defense-in-depth: even a
 *  key-holding minter cannot mint a long-lived token). Comfortably exceeds the
 *  minter TTL (_CONTEXT_ATTESTATION_TTL_SECONDS in agent_loader.py) + skew. */
export const CONTEXT_ATTESTATION_MAX_FUTURE_MS = 600_000;

/** The two endpoint "kinds" a context-resolution ApiNode targets. `resolve` →
 *  /api/context-resolve; `finalize` → /api/context-finalize (interactive or
 *  autonomous). The route passes the kind it serves so a resolve attestation
 *  cannot be replayed on finalize (and vice-versa). */
export type ContextNodeKind = "resolve" | "finalize";

/** Canonical v1 signing material (legacy — no expiry). Newline-delimited so no
 *  field can bleed into another (contextId/nodeId are opaque ids without
 *  newlines). The version prefix prevents silent cross-version replay. */
export function contextAttestationMaterial(
  contextId: string,
  nodeId: string,
): string {
  return `${CONTEXT_ATTESTATION_VERSION}\n${contextId}\n${nodeId}`;
}

/** Canonical v2 signing material — appends the expiry so it is authenticated (a
 *  tampered expiry changes the material and fails the signature). */
export function contextAttestationMaterialV2(
  contextId: string,
  nodeId: string,
  expiryEpochSeconds: number,
): string {
  return `${CONTEXT_ATTESTATION_VERSION_V2}\n${contextId}\n${nodeId}\n${expiryEpochSeconds}`;
}

/** HMAC-SHA256(key, v1 material) hex. */
export function computeContextAttestation(
  key: string,
  contextId: string,
  nodeId: string,
): string {
  return createHmac("sha256", key)
    .update(contextAttestationMaterial(contextId, nodeId))
    .digest("hex");
}

/** HMAC-SHA256(key, v2 material) hex. Mirrors the runtime minter in
 *  agent_loader.py (same key, same material). */
export function computeContextAttestationV2(
  key: string,
  contextId: string,
  nodeId: string,
  expiryEpochSeconds: number,
): string {
  return createHmac("sha256", key)
    .update(contextAttestationMaterialV2(contextId, nodeId, expiryEpochSeconds))
    .digest("hex");
}

/** Parsed `X-Cinatra-Context-Attestation` header — a discriminated union over
 *  the protocol version. v1: `v1:<hex>`; v2/v3: `version:<expiryEpochSeconds>:<hex>`. */
export type ParsedContextAttestation =
  | { version: "v1"; sigHex: string }
  | { version: "v2" | "v3"; sigHex: string; expiryEpochSeconds: number };

function isHexSignature(s: string): boolean {
  return s.length > 0 && /^[0-9a-f]+$/i.test(s);
}

/** Parse the `X-Cinatra-Context-Attestation` header value. Returns the parsed
 *  shape for a supported version, or null on any malformed / unknown-version
 *  input (caller fails closed). A v2/v3 expiry must be a non-negative safe integer
 *  (digits only — no sign, dot, NaN, or overflow). */
export function parseContextAttestationHeader(
  raw: string | null,
): ParsedContextAttestation | null {
  if (typeof raw !== "string") return null;
  const firstColon = raw.indexOf(":");
  if (firstColon <= 0) return null;
  const version = raw.slice(0, firstColon);
  const rest = raw.slice(firstColon + 1);
  if (version === CONTEXT_ATTESTATION_VERSION) {
    if (!isHexSignature(rest)) return null;
    return { version: "v1", sigHex: rest.toLowerCase() };
  }
  if (version === CONTEXT_ATTESTATION_VERSION_V2 || version === "v3") {
    const secondColon = rest.indexOf(":");
    if (secondColon <= 0) return null;
    const expStr = rest.slice(0, secondColon);
    const sig = rest.slice(secondColon + 1);
    if (!/^[0-9]+$/.test(expStr)) return null;
    const expiryEpochSeconds = Number(expStr);
    if (!Number.isSafeInteger(expiryEpochSeconds)) return null;
    if (!isHexSignature(sig)) return null;
    return { version, sigHex: sig.toLowerCase(), expiryEpochSeconds };
  }
  return null;
}

/** Constant-time compare of two hex signatures. Length-mismatch short-circuits
 *  false (timingSafeEqual requires equal-length buffers). */
export function constantTimeHexEqual(providedHex: string, expectedHex: string): boolean {
  const providedBuf = Buffer.from(providedHex, "utf8");
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

/** Constant-time verify of a v1 signature. */
export function verifyContextAttestationSignature(input: {
  key: string;
  contextId: string;
  nodeId: string;
  providedSignatureHex: string;
}): boolean {
  return constantTimeHexEqual(
    input.providedSignatureHex,
    computeContextAttestation(input.key, input.contextId, input.nodeId),
  );
}

/** Constant-time verify of a v2 signature (expiry is part of the material). */
export function verifyContextAttestationSignatureV2(input: {
  key: string;
  contextId: string;
  nodeId: string;
  expiryEpochSeconds: number;
  providedSignatureHex: string;
}): boolean {
  return constantTimeHexEqual(
    input.providedSignatureHex,
    computeContextAttestationV2(
      input.key,
      input.contextId,
      input.nodeId,
      input.expiryEpochSeconds,
    ),
  );
}

// ---------------------------------------------------------------------------
// OAS-structure provenance re-anchor.
//
// Ground truth (verified against blog-pipeline-agent's compiled cinatra/oas.json):
//   - each composed child slot inlines a context-resolution SUBFLOW definition
//     (id e.g. `<child>__context-<slotId>-subflow`) whose `$referenced_components`
//     DIRECTLY hold the ApiNodes `ctx-<slotId>-resolve_context` (→ context-resolve)
//     and `ctx-<slotId>-finalize_interactive|autonomous` (→ context-finalize);
//   - the OWNER marker is a FlowNode carrying
//     `metadata.cinatra.purpose === "author-placed-context-resolution-for-<slotId>"`
//     (or "loader-injected-", the step the loader adds at mount)
//     whose `subflow.$component_ref` points at that context-resolution subflow def.
//
// So: enclosing-def(nodeId) === marker.subflow.$component_ref binds a context
// ApiNode to its slot. Duplicate node ids (collision), unowned nodes, and
// ambiguous slots all fail closed.
// ---------------------------------------------------------------------------

// Re-exported for scripts/audit/copied-context-step-gate.mjs (cinatra#5941).
export { readContextMarkers };

/** ApiNode suffixes in the loader's context template. */
const INJECTED_NODE_SUFFIXES: ReadonlyArray<readonly [string, ContextNodeKind]> = [
  ["-resolve_context", "resolve"],
  ["-finalize_interactive", "finalize"],
  ["-finalize_autonomous", "finalize"],
];

/** Parse a nodeId under the deterministic injection grammar
 *  `ctx-<slotId>-<kind>`. Returns null for anything else. */
export function parseInjectedContextNodeId(
  nodeId: string,
): { slotId: string; kind: ContextNodeKind } | null {
  if (!nodeId.startsWith("ctx-")) return null;
  const rest = nodeId.slice(4);
  for (const [suffix, kind] of INJECTED_NODE_SUFFIXES) {
    if (rest.endsWith(suffix)) {
      const slotId = rest.slice(0, -suffix.length);
      if (slotId) return { slotId, kind };
    }
  }
  return null;
}

/** A Flow definition owns child components — it carries an `id` plus flow
 *  structure. Mirrors context-route-support.isFlowDefinition so the enclosing-
 *  definition attribution matches the #825 walk. */
function isFlowDefinition(node: Record<string, unknown>): boolean {
  return (
    typeof node["id"] === "string" &&
    (typeof node["$referenced_components"] === "object" ||
      typeof node["start_node"] === "string" ||
      Array.isArray(node["nodes"]))
  );
}

function contextKindForUrl(url: unknown): ContextNodeKind | null {
  if (typeof url !== "string") return null;
  if (url.includes("/api/context-resolve")) return "resolve";
  if (url.includes("/api/context-finalize")) return "finalize";
  return null;
}

export type ContextNodeProvenance = {
  slotId: string;
  kind: ContextNodeKind;
};

/** Finds the slot and kind of an attested context step in the run's flow, from
 *  the FlowNode that carries the context marker of either family. Null when the
 *  node id is held twice, or not by a flow that the markers of exactly one slot
 *  reference. The owner PACKAGE stays with findBoundChildPackageForSlot. */
export function resolveContextNodeProvenance(
  oas: Record<string, unknown>,
  nodeId: string,
): ContextNodeProvenance | null {
  if (!nodeId) return null;

  // enclosing-def id → slotId, from the owner markers.
  const slotByContextDef = new Map<string, Set<string>>();
  // nodeId → set of { defId, kind } occurrences (as a context ApiNode).
  const occurrencesByNodeId = new Map<
    string,
    Array<{ defId: string | null; kind: ContextNodeKind }>
  >();

  const walk = (node: unknown, enclosingDefinitionId: string | null): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, enclosingDefinitionId);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const rec = node as Record<string, unknown>;

    // Owner marker → the context-resolution subflow def it references.
    const marker = readContextMarker(rec);
    if (marker && marker.flowId !== null) {
      const set = slotByContextDef.get(marker.flowId) ?? new Set<string>();
      set.add(marker.slotId);
      slotByContextDef.set(marker.flowId, set);
    }

    // Context-resolution ApiNode → record its id + enclosing def + kind.
    const id = rec["id"];
    const kind = contextKindForUrl(rec["url"]);
    if (typeof id === "string" && kind) {
      const arr = occurrencesByNodeId.get(id) ?? [];
      arr.push({ defId: enclosingDefinitionId, kind });
      occurrencesByNodeId.set(id, arr);
    }

    const nextDefinitionId = isFlowDefinition(rec)
      ? (rec["id"] as string)
      : enclosingDefinitionId;
    for (const value of Object.values(rec)) walk(value, nextDefinitionId);
  };

  walk(oas, null);

  const occ = occurrencesByNodeId.get(nodeId);
  if (occ?.length !== 1) return null; // missing or duplicated: fail closed
  const { defId, kind } = occ[0];
  if (!defId) return null;
  const slots = slotByContextDef.get(defId);
  // The enclosing def is not a single-slot marked context owner: fail closed.
  if (!slots || slots.size !== 1) return null;
  return { slotId: [...slots][0], kind };
}

// ---------------------------------------------------------------------------
// Pure decision — combines signature verification with the OAS provenance
// re-anchor. Kept dependency-light so the FULL fail-closed decision matrix is
// unit-testable without the auth/run/actor IO chain. context-route-io.ts reads
// the request headers + env and maps a failure to ContextRouteError(403).
// ---------------------------------------------------------------------------

export function contextExpiryFailure(expirySeconds: number, nowMs: number) {
  const expiryMs = expirySeconds * 1000;
  if (nowMs > expiryMs + CONTEXT_ATTESTATION_SKEW_MS) {
    return { ok: false, code: "attestation_expired", message: "context attestation has expired" } as const;
  }
  if (expiryMs > nowMs + CONTEXT_ATTESTATION_MAX_FUTURE_MS) {
    return {
      ok: false,
      code: "attestation_expired",
      message: "context attestation expiry is implausibly far in the future",
    } as const;
  }
  return null;
}

export type ContextAttestationResult =
  | {
      ok: true;
      slotId: string;
      kind: ContextNodeKind;
      legacyV1?: boolean;
    }
  | { ok: false; code: string; message: string };

/** Evaluate the #907/#1192 attestation for a composed-child context call. Every
 *  failure is a 403-worthy fail-closed reason (the caller maps `code`/`message`
 *  to ContextRouteError). `contextId` MUST be the trusted x-cinatra-a2a-context-id
 *  binding (never a body value); `nodeIdHeader`/`attestationHeader` are the raw
 *  request header values; `runOas` is the flow stored with the run.
 *
 *  A v2 attestation additionally carries a signed expiry: it is rejected once
 *  expired (past `expiry + skew`) or if its expiry is implausibly far in the
 *  future — closing the intra-run replay window. A v1 attestation has no expiry
 *  and is accepted only transitionally (`acceptLegacyV1`, default true) for the
 *  non-atomic two-image rollout. */
export function evaluateContextAttestation(input: {
  key: string | undefined | null;
  contextId: string | null;
  nodeIdHeader: string | null;
  attestationHeader: string | null;
  runOas: Record<string, unknown> | null;
  slotId: string;
  expectedKind: ContextNodeKind;
  /** Accept a legacy v1 (no-expiry) attestation. Default true (MERGE-SAFE
   *  transitional). Set false (CINATRA_CONTEXT_ATTEST_ACCEPT_V1=0) to enforce
   *  v2-only after the wayflow minter image has rolled. */
  acceptLegacyV1?: boolean;
  /** Injectable clock (ms) for the v2 expiry check. Default Date.now(). */
  nowMs?: number;
}): ContextAttestationResult {
  const { key, contextId, nodeIdHeader, attestationHeader, runOas } = input;

  if (!contextId) {
    return {
      ok: false,
      code: "attestation_context_required",
      message:
        "composed-child context resolution requires the trusted x-cinatra-a2a-context-id binding",
    };
  }
  if (!key) {
    return {
      ok: false,
      code: "attestation_unconfigured",
      message:
        "CINATRA_CONTEXT_ATTEST_KEY is not set — refusing composed-child context resolution",
    };
  }
  const nodeId = nodeIdHeader;
  const parsed = parseContextAttestationHeader(attestationHeader);
  if (!nodeId || !parsed || parsed.version === "v3") {
    return {
      ok: false,
      code: "attestation_missing",
      message:
        "composed-child context resolution requires a valid per-node attestation",
    };
  }

  const acceptLegacyV1 = input.acceptLegacyV1 ?? true;
  const nowMs = input.nowMs ?? Date.now();
  let legacyV1 = false;

  if (parsed.version === "v1") {
    if (!acceptLegacyV1) {
      return {
        ok: false,
        code: "attestation_legacy_rejected",
        message:
          "legacy v1 context attestation rejected — v2 (expiring) attestation required",
      };
    }
    if (
      !verifyContextAttestationSignature({
        key,
        contextId,
        nodeId,
        providedSignatureHex: parsed.sigHex,
      })
    ) {
      return {
        ok: false,
        code: "attestation_invalid",
        message: "context attestation signature did not verify",
      };
    }
    legacyV1 = true;
  } else {
    // v2 — verify the signature (which binds the expiry) BEFORE trusting the
    // expiry value, then enforce the fail-closed validity window.
    if (
      !verifyContextAttestationSignatureV2({
        key,
        contextId,
        nodeId,
        expiryEpochSeconds: parsed.expiryEpochSeconds,
        providedSignatureHex: parsed.sigHex,
      })
    ) {
      return {
        ok: false,
        code: "attestation_invalid",
        message: "context attestation signature did not verify",
      };
    }
    const failure = contextExpiryFailure(parsed.expiryEpochSeconds, nowMs);
    if (failure) return failure;
  }

  const prov = runOas ? resolveContextNodeProvenance(runOas, nodeId) : null;
  if (!prov) {
    return {
      ok: false,
      code: "attestation_node_unrecognized",
      message: `attested node '${nodeId}' is not a unique, marked context-resolution node in the run OAS`,
    };
  }
  if (prov.slotId !== input.slotId) {
    return {
      ok: false,
      code: "attestation_slot_mismatch",
      message: `attested node owns slot '${prov.slotId}', not requested '${input.slotId}'`,
    };
  }
  if (prov.kind !== input.expectedKind) {
    return {
      ok: false,
      code: "attestation_kind_mismatch",
      message: `attested node is a '${prov.kind}' node, not '${input.expectedKind}'`,
    };
  }
  return legacyV1
    ? { ok: true, slotId: prov.slotId, kind: prov.kind, legacyV1: true }
    : { ok: true, slotId: prov.slotId, kind: prov.kind };
}
