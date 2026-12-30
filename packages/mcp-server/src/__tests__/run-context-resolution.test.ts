/**
 * Run-context precedence for one MCP request (#1195) —
 * resolveRequestRunContext in request-context.ts.
 *
 * POST-RETIREMENT CONTRACT. The in-process registry channel is DELETED (module,
 * shared-clientId fallback key, and the `getRunContext` transport wiring), so
 * the precedence is now:
 *
 *   obo > durable-resolved > header
 *
 * with a durable "invalid" outcome suppressing the header channel entirely (run
 * id AND provenance) while the signed OBO channel survives it.
 *
 * Plus the fail-closed cutover posture (`failClosed`), which production wiring
 * now passes as TRUE: a run id that ONLY the legacy/forgeable header channel
 * could supply is REFUSED (`denied` + `deniedChannel`) rather than tagged, while
 * verified channels (obo/durable) are never denied. Suppression and denial
 * COMPOSE — a header claim that durable-"invalid" already dropped is still a
 * claim and is still refused, because serving it with the id merely dropped
 * would persist an unattributed run-scoped write. The transport's paired
 * ENFORCEMENT of `denied` (refusing the request outright) is covered in
 * run-context-denied-response.test.ts — this suite pins the pure decision.
 */
import { describe, it, expect, vi } from "vitest";

import { resolveRequestRunContext, verifyDelegatedExecutedSource, type DelegatedMcpActor } from "../request-context";

const DURABLE_RESOLVED = {
  outcome: "resolved" as const,
  ctx: {
    runId: "run-durable",
    agentId: "agent-durable",
    packageVersion: "2.0.0",
    agentSpecVersion: "9",
  },
};
const HEADERS = {
  headerRunId: "run-header",
  headerAgentId: "agent-header",
  headerPackageVersion: "0.9.0",
  headerAgentSpecVersion: "1",
};

describe("resolveRequestRunContext precedence", () => {
  it("delegated agent-run OBO wins over every other channel", () => {
    const r = resolveRequestRunContext({
      delegatedRunId: "run-obo",
      durable: DURABLE_RESOLVED,
      ...HEADERS,
    });
    expect(r.runId).toBe("run-obo");
    expect(r.servedBy).toBe("obo");
    expect(r.suppressed).toBe(false);
  });

  it("durable resolved beats the header channel", () => {
    const r = resolveRequestRunContext({
      durable: DURABLE_RESOLVED,
      ...HEADERS,
    });
    expect(r.runId).toBe("run-durable");
    expect(r.agentId).toBe("agent-durable");
    expect(r.packageVersion).toBe("2.0.0");
    expect(r.agentSpecVersion).toBe("9");
    expect(r.servedBy).toBe("durable");
  });

  it("durable resolved with missing provenance falls through per-field to the headers", () => {
    const r = resolveRequestRunContext({
      durable: { outcome: "resolved", ctx: { runId: "run-durable" } },
      ...HEADERS,
    });
    expect(r.runId).toBe("run-durable");
    expect(r.servedBy).toBe("durable");
    // Provenance is untrusted tagging metadata on every channel.
    expect(r.agentId).toBe("agent-header");
    expect(r.packageVersion).toBe("0.9.0");
  });

  it("durable absent falls back to the x-cinatra-* headers (when not failClosed)", () => {
    const r = resolveRequestRunContext({
      durable: { outcome: "absent" },
      ...HEADERS,
    });
    expect(r.runId).toBe("run-header");
    expect(r.agentId).toBe("agent-header");
    expect(r.servedBy).toBe("header");
    expect(r.suppressed).toBe(false);
  });

  it("no durable consult at all (delegated request / no bearer) behaves like absent", () => {
    const r = resolveRequestRunContext({ ...HEADERS });
    expect(r.runId).toBe("run-header");
    expect(r.servedBy).toBe("header");
  });

  it("FAIL CLOSED: durable INVALID suppresses the header channel — run id and ALL provenance", () => {
    const r = resolveRequestRunContext({
      durable: { outcome: "invalid" },
      ...HEADERS,
    });
    expect(r.runId).toBeUndefined();
    expect(r.agentId).toBeUndefined();
    expect(r.packageVersion).toBeUndefined();
    expect(r.agentSpecVersion).toBeUndefined();
    expect(r.servedBy).toBe("none");
    expect(r.suppressed).toBe(true);
  });

  it("durable INVALID does not dethrone the signed OBO channel (but still suppresses legacy provenance)", () => {
    const r = resolveRequestRunContext({
      delegatedRunId: "run-obo",
      durable: { outcome: "invalid" },
      headerAgentId: "agent-header",
    });
    expect(r.runId).toBe("run-obo");
    expect(r.servedBy).toBe("obo");
    expect(r.suppressed).toBe(true);
    expect(r.agentId).toBeUndefined();
  });

  it("nothing anywhere ⇒ none", () => {
    const r = resolveRequestRunContext({});
    expect(r.runId).toBeUndefined();
    expect(r.servedBy).toBe("none");
    expect(r.suppressed).toBe(false);
  });

  it("ordinary and verified paths remain not denied without the header cutover", () => {
    for (const r of [
      resolveRequestRunContext({ delegatedRunId: "run-obo" }),
      resolveRequestRunContext({ durable: DURABLE_RESOLVED }),
      resolveRequestRunContext({ durable: { outcome: "absent" }, ...HEADERS }),
      resolveRequestRunContext({}),
    ]) {
      expect(r.denied).toBe(false);
      expect(r.deniedChannel).toBeUndefined();
    }
  });

  it("RETIRED CHANNEL: `registry` is not a servedBy value on any input shape", () => {
    // The in-process registry is deleted; nothing can produce it any more.
    for (const r of [
      resolveRequestRunContext({ delegatedRunId: "run-obo" }),
      resolveRequestRunContext({ durable: DURABLE_RESOLVED }),
      resolveRequestRunContext({ durable: { outcome: "absent" }, ...HEADERS }),
      resolveRequestRunContext({ durable: { outcome: "invalid" }, ...HEADERS }),
      resolveRequestRunContext({ failClosed: true, ...HEADERS }),
      resolveRequestRunContext({}),
    ]) {
      // Cast through string: "registry" is no longer in either union, so a
      // direct comparison would not even typecheck — which is itself the point.
      expect(r.servedBy as string).not.toBe("registry");
      expect(r.deniedChannel as string | undefined).not.toBe("registry");
    }
  });
});

describe("resolveRequestRunContext fail-closed cutover denial", () => {
  it("failClosed=false keeps the transitional behavior (the header channel serves)", () => {
    const r = resolveRequestRunContext({
      failClosed: false,
      durable: { outcome: "absent" },
      ...HEADERS,
    });
    expect(r.runId).toBe("run-header");
    expect(r.servedBy).toBe("header");
    expect(r.denied).toBe(false);
    expect(r.deniedChannel).toBeUndefined();
  });

  it("REFUSES a header-only run id — run id AND provenance dropped as a unit", () => {
    const r = resolveRequestRunContext({
      failClosed: true,
      durable: { outcome: "absent" },
      ...HEADERS,
    });
    expect(r.runId).toBeUndefined();
    expect(r.agentId).toBeUndefined();
    expect(r.packageVersion).toBeUndefined();
    expect(r.agentSpecVersion).toBeUndefined();
    expect(r.servedBy).toBe("none");
    expect(r.denied).toBe(true);
    expect(r.deniedChannel).toBe("header");
  });

  it("REFUSES a header-only run id even with no durable consult at all", () => {
    const r = resolveRequestRunContext({ failClosed: true, ...HEADERS });
    expect(r.runId).toBeUndefined();
    expect(r.servedBy).toBe("none");
    expect(r.denied).toBe(true);
    expect(r.deniedChannel).toBe("header");
  });

  it("NEVER denies the verified OBO channel (survives failClosed, legacy header present)", () => {
    const r = resolveRequestRunContext({
      failClosed: true,
      delegatedRunId: "run-obo",
      durable: { outcome: "absent" },
      ...HEADERS,
    });
    expect(r.runId).toBe("run-obo");
    expect(r.servedBy).toBe("obo");
    expect(r.denied).toBe(false);
    expect(r.deniedChannel).toBeUndefined();
  });

  it("NEVER denies the verified durable channel (legacy provenance still falls through since not denied)", () => {
    const r = resolveRequestRunContext({
      failClosed: true,
      durable: { outcome: "resolved", ctx: { runId: "run-durable" } },
      ...HEADERS,
    });
    expect(r.runId).toBe("run-durable");
    expect(r.servedBy).toBe("durable");
    expect(r.denied).toBe(false);
    // Not denied ⇒ untrusted provenance still fills per-field from the headers.
    expect(r.agentId).toBe("agent-header");
    expect(r.packageVersion).toBe("0.9.0");
  });

  it("SUPPRESSION AND DENIAL COMPOSE: a durable-INVALID request that ALSO claimed a header run id is BOTH suppressed and denied", () => {
    // Regression lock for the codex round-1 fail-OPEN finding. Computing the
    // legacy claim from the POST-suppression value made this case
    // suppressed-but-not-denied, so the transport served it with the run id
    // merely dropped — an UNATTRIBUTED run-scoped write off a request that did
    // claim run identity through the retired channel. A suppressed claim is
    // still a claim and must be REFUSED.
    const r = resolveRequestRunContext({
      failClosed: true,
      durable: { outcome: "invalid" },
      ...HEADERS,
    });
    expect(r.runId).toBeUndefined();
    expect(r.servedBy).toBe("none");
    expect(r.suppressed).toBe(true);
    expect(r.denied).toBe(true);
    expect(r.deniedChannel).toBe("header");
  });

  it("durable INVALID with NO legacy claim is suppressed AND denied rather than served runless", () => {
    // A present run binding is authoritative even when the caller sends no
    // run header. Failed verification must not erase its policy protection.
    const r = resolveRequestRunContext({
      failClosed: true,
      durable: { outcome: "invalid" },
    });
    expect(r.runId).toBeUndefined();
    expect(r.suppressed).toBe(true);
    expect(r.denied).toBe(true);
    expect(r.deniedChannel).toBeUndefined();
  });

  it("durable INVALID + a header claim does NOT deny a verified OBO caller", () => {
    const r = resolveRequestRunContext({
      failClosed: true,
      delegatedRunId: "run-obo",
      durable: { outcome: "invalid" },
      ...HEADERS,
    });
    expect(r.runId).toBe("run-obo");
    expect(r.servedBy).toBe("obo");
    expect(r.suppressed).toBe(true);
    expect(r.denied).toBe(false);
  });

  it("failClosed with no run id anywhere ⇒ none, not denied (nothing to refuse)", () => {
    const r = resolveRequestRunContext({ failClosed: true });
    expect(r.runId).toBeUndefined();
    expect(r.servedBy).toBe("none");
    expect(r.denied).toBe(false);
  });

  it("an EMPTY-string verified id is not a verified identity — it cannot shield the legacy channel from denial", () => {
    // A degenerate delegatedRunId "" must NOT read as a present OBO id and let
    // the header run id ride through under failClosed.
    const r = resolveRequestRunContext({
      failClosed: true,
      delegatedRunId: "",
      ...HEADERS,
    });
    expect(r.runId).toBeUndefined();
    expect(r.servedBy).toBe("none");
    expect(r.denied).toBe(true);
    expect(r.deniedChannel).toBe("header");
  });

  it("an EMPTY durable resolved run id is treated as absent (denies the legacy channel under failClosed)", () => {
    const r = resolveRequestRunContext({
      failClosed: true,
      durable: { outcome: "resolved", ctx: { runId: "" } },
      headerRunId: "run-header",
    });
    expect(r.runId).toBeUndefined();
    expect(r.denied).toBe(true);
    expect(r.deniedChannel).toBe("header");
  });

  it("a request carrying only legacy PROVENANCE headers (no run id) is not denied — there is no run id to refuse", () => {
    const r = resolveRequestRunContext({
      failClosed: true,
      headerAgentId: "agent-header",
      headerPackageVersion: "0.9.0",
    });
    expect(r.runId).toBeUndefined();
    expect(r.denied).toBe(false);
    expect(r.servedBy).toBe("none");
    // Provenance without a run id is inert tagging metadata, never authz input.
    expect(r.agentId).toBe("agent-header");
  });
});

describe("resolveRequestRunContext empty-verified-id normalization (default path)", () => {
  it("empty delegated id does not become the run id; the header still serves when not failClosed", () => {
    const r = resolveRequestRunContext({
      delegatedRunId: "",
      durable: { outcome: "absent" },
      ...HEADERS,
    });
    expect(r.runId).toBe("run-header");
    expect(r.servedBy).toBe("header");
    expect(r.denied).toBe(false);
  });
});


describe("durable refusal is not a legacy-header opt-out", () => {
  it.each([false, undefined])("invalid durable binding denies with failClosed=%s", (failClosed) => {
    const r = resolveRequestRunContext({ durable: { outcome: "invalid" }, failClosed });
    expect(r).toMatchObject({ servedBy: "none", suppressed: true, denied: true });
    expect(r.runId).toBeUndefined();
    expect(r.deniedChannel).toBeUndefined();
  });
  it("an empty OBO id cannot shield an invalid durable binding", () => {
    const r = resolveRequestRunContext({ delegatedRunId: "", durable: { outcome: "invalid" }, failClosed: true });
    expect(r.denied).toBe(true);
    expect(r.runId).toBeUndefined();
  });
});

describe("the verified executing source rides only with its own channel's run and step (cinatra#3745)", () => {
  const PROOF = Object.freeze({
    contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
    sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
  });
  const durableWith = (verifiedExecutedSource: unknown, stepId = "step-1") => ({
    outcome: "resolved" as const,
    ctx: { runId: "run-durable", stepId, verifiedExecutedSource },
  }) as unknown as Parameters<typeof resolveRequestRunContext>[0]["durable"];

  // (r1)
  it("an on-behalf-of run carries its own proof with its step", () => {
    const r = resolveRequestRunContext({ delegatedRunId: "run-obo", delegatedStepId: "step-1",
      delegatedExecutedSource: PROOF, delegatedSourceCurrent: true, failClosed: true });
    expect(r).toMatchObject({ runId: "run-obo", stepId: "step-1", verifiedExecutedSource: PROOF,
      servedBy: "obo", denied: false });
  });

  // (r2)
  it("a durable run carries its binding's proof with its step", () => {
    const r = resolveRequestRunContext({ durable: durableWith(PROOF), failClosed: true });
    expect(r).toMatchObject({ runId: "run-durable", stepId: "step-1", verifiedExecutedSource: PROOF,
      servedBy: "durable", denied: false });
  });

  // (r3)
  it("a proof whose step is not the channel's step, or a corrupt proof, refuses the request", () => {
    const cases = [
      { delegatedRunId: "run-obo", delegatedStepId: "step-2", delegatedExecutedSource: PROOF },
      { delegatedRunId: "run-obo", delegatedExecutedSource: PROOF },
      { delegatedRunId: "run-obo", delegatedStepId: "step-1", delegatedExecutedSource: { ...PROOF, sourceSha256: "not-hex" } },
      { delegatedRunId: "run-obo", delegatedStepId: "step-1", delegatedExecutedSource: { ...PROOF, extra: "x" } },
      { durable: durableWith(PROOF, "step-2") },
      { durable: durableWith({ ...PROOF, executionAttemptId: "" }) },
    ] as Array<Parameters<typeof resolveRequestRunContext>[0]>;
    for (const input of cases) {
      const r = resolveRequestRunContext({ ...input, failClosed: true });
      expect(r, JSON.stringify(input)).toEqual({ servedBy: "none", suppressed: true, denied: true });
    }
  });

  // (r4)
  it("an on-behalf-of run never borrows a durable binding's proof", () => {
    const r = resolveRequestRunContext({ delegatedRunId: "run-obo", delegatedStepId: "step-1",
      durable: durableWith(PROOF), failClosed: true });
    expect(r.runId).toBe("run-obo");
    expect(r.verifiedExecutedSource).toBeUndefined();
    expect(r.denied).toBe(false);
  });

  // (r5)
  it("an on-behalf-of proof that the tool server did not find current refuses the request", () => {
    for (const delegatedSourceCurrent of [undefined, false]) {
      const r = resolveRequestRunContext({ delegatedRunId: "run-obo", delegatedStepId: "step-1",
        delegatedExecutedSource: PROOF, delegatedSourceCurrent, failClosed: true });
      expect(r, String(delegatedSourceCurrent)).toEqual({ servedBy: "none", suppressed: true, denied: true });
    }
  });
});

describe("the publish decision of a call rides only with the on-behalf-of proof (cinatra#3745)", () => {
  const PROOF = Object.freeze({
    contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
    sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
  });
  const obo = (extra: Record<string, unknown> = {}) => ({ delegatedRunId: "run-obo", delegatedStepId: "step-1",
    delegatedExecutedSource: PROOF, delegatedSourceCurrent: true, failClosed: true, ...extra }) as
    Parameters<typeof resolveRequestRunContext>[0];

  it("an on-behalf-of run with a current proof carries the token's publish decision", () => {
    const r = resolveRequestRunContext(obo({ delegatedPublishDecisionId: "decision-2" }));
    expect(r).toMatchObject({ runId: "run-obo", verifiedExecutedSource: PROOF, publishDecisionId: "decision-2", denied: false });
  });

  it("no decision without a proof, and none from a durable binding", () => {
    expect(resolveRequestRunContext(obo()).publishDecisionId).toBeUndefined();
    const noProof = resolveRequestRunContext({ delegatedRunId: "run-obo", delegatedStepId: "step-1",
      delegatedPublishDecisionId: "decision-2", failClosed: true } as Parameters<typeof resolveRequestRunContext>[0]);
    expect(noProof.runId).toBe("run-obo");
    expect(noProof.publishDecisionId).toBeUndefined();
    const durable = resolveRequestRunContext({ durable: { outcome: "resolved",
      ctx: { runId: "run-durable", stepId: "step-1", verifiedExecutedSource: PROOF } },
      delegatedPublishDecisionId: "decision-2", failClosed: true } as Parameters<typeof resolveRequestRunContext>[0]);
    expect(durable.runId).toBe("run-durable");
    expect(durable.publishDecisionId).toBeUndefined();
  });
});

describe("the id of one visit of a model step rides only with the on-behalf-of proof (cinatra#6469)", () => {
  const PROOF = Object.freeze({
    contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
    sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
  });
  const base = { delegatedRunId: "run-obo", delegatedStepId: "step-1", delegatedStepCallId: "call-1", failClosed: true };

  it("an on-behalf-of run with a current proof carries the token's step call id", () => {
    const r = resolveRequestRunContext({ ...base, delegatedExecutedSource: PROOF, delegatedSourceCurrent: true });
    expect(r).toMatchObject({ runId: "run-obo", stepId: "step-1", stepCallId: "call-1", denied: false });
    expect(resolveRequestRunContext({ ...base, delegatedStepCallId: undefined, delegatedExecutedSource: PROOF,
      delegatedSourceCurrent: true })).not.toHaveProperty("stepCallId");
  });

  it("no step call id without a proof, and none from a durable binding", () => {
    expect(resolveRequestRunContext(base)).not.toHaveProperty("stepCallId");
    const durable = resolveRequestRunContext({ ...base, delegatedRunId: undefined, durable: { outcome: "resolved",
      ctx: { runId: "run-durable", stepId: "step-1", verifiedExecutedSource: PROOF } } });
    expect(durable.runId).toBe("run-durable");
    expect(durable).not.toHaveProperty("stepCallId");
  });
});

describe("the tool server re-checks an on-behalf-of proof against the run store (cinatra#3745)", () => {
  const PROOF = Object.freeze({
    contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
    sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
  });
  const actor = (extra: Record<string, unknown> = {}) => ({
    delegation: "agent_run", userId: "user-1", orgId: "org-1", runId: "run-obo",
    platformRole: "member", oboCeiling: [], verifiedStepId: "step-1",
    verifiedExecutedSource: PROOF, ...extra,
  }) as unknown as DelegatedMcpActor;

  // (r6)
  it("a token without a proof needs no check", async () => {
    const verify = vi.fn(async () => true);
    expect(await verifyDelegatedExecutedSource(actor({ verifiedExecutedSource: undefined }), verify)).toBeUndefined();
    expect(await verifyDelegatedExecutedSource(undefined, verify)).toBeUndefined();
    expect(await verifyDelegatedExecutedSource({ delegation: "chat", userId: "user-1", orgId: "org-1",
      platformRole: "member" }, verify)).toBeUndefined();
    expect(verify).not.toHaveBeenCalled();
  });

  // (r7)
  it("a proof is current only when the run store finds it current for the token's run and org", async () => {
    const verify = vi.fn(async () => true);
    expect(await verifyDelegatedExecutedSource(actor(), verify)).toBe(true);
    expect(verify).toHaveBeenCalledWith("run-obo", "org-1", PROOF);
  });

  // (r8) A token minted under attempt A and replayed after a re-dispatch to
  // attempt B: the run store's check answers false.
  it.each(["false", "throw", "reject", "missing"])("a proof whose check is %s is not current", async (kind) => {
    const verify = kind === "missing" ? undefined
      : kind === "throw" ? vi.fn((): Promise<boolean> => { throw new Error("run store unavailable"); })
        : kind === "reject" ? vi.fn(async (): Promise<boolean> => { throw new Error("run store unavailable"); })
          : vi.fn(async () => false);
    expect(await verifyDelegatedExecutedSource(actor(), verify)).toBe(false);
  });
});
