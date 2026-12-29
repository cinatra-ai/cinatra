/**
 * cinatra#3745 — the run's on-behalf-of token carries the verified step of the
 * calling model step as its optional `stp` claim. The issuer writes it when the
 * actor carries `verifiedStepId`; the verifier reads it tolerantly (a
 * non-string or empty value reads as absent and the token stays valid).
 * These cases drive the real issuer and verifier.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createHmac } from "node:crypto";

const PUBLIC_BASE_URL = "https://example.test";
const PUBLIC_MCP_URL = `${PUBLIC_BASE_URL}/api/mcp`;
const PUBLIC_AUTH_URL = `${PUBLIC_BASE_URL}/api/auth`;

vi.mock("@cinatra-ai/mcp-server/credentials", () => ({
  getLocalMcpServerUrl: (path: string) => `http://localhost:3000${path}`,
  getPublicMcpServerUrl: () => PUBLIC_MCP_URL,
}));

import {
  issueAgentRunMcpActorToken,
  verifyAgentRunMcpActorToken,
  type AgentRunMcpActor,
} from "../agent-run-mcp-actor-token";

const SECRET = "test-secret-for-step-claim-unit";
const BEFORE_AUTH_SECRET = process.env.BETTER_AUTH_SECRET;

beforeAll(() => {
  process.env.BETTER_AUTH_SECRET = SECRET;
});

afterAll(() => {
  if (BEFORE_AUTH_SECRET === undefined) {
    delete process.env.BETTER_AUTH_SECRET;
  } else {
    process.env.BETTER_AUTH_SECRET = BEFORE_AUTH_SECRET;
  }
});

const ACTOR: AgentRunMcpActor = {
  delegation: "agent_run",
  userId: "u-test",
  orgId: "org-test",
  runId: "run-test",
  platformRole: "member",
  oboCeiling: [
    { tier: "user", id: "u-test" },
    { tier: "organization", id: "org-test" },
  ],
};

function verify(token: string) {
  return verifyAgentRunMcpActorToken({
    authHeader: `Bearer ${token}`,
    request: new Request(PUBLIC_MCP_URL),
    expectedAudience: PUBLIC_MCP_URL,
    expectedIssuer: PUBLIC_AUTH_URL,
  });
}

function decodePayload(token: string): Record<string, unknown> {
  const [, payload] = token.split(".");
  return JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"));
}

function signPayload(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `${header}.${body}`;
  const signature = createHmac("sha256", SECRET).update(signingInput).digest("base64url");
  return `${signingInput}.${signature}`;
}

describe("the on-behalf-of token's step claim", () => {
  // (k1)
  it("an actor with a verified step verifies back with that step", () => {
    const token = issueAgentRunMcpActorToken({
      ...ACTOR,
      verifiedStepId: "step-node-1",
    } as AgentRunMcpActor);
    expect(decodePayload(token).stp).toBe("step-node-1");
    const verified = verify(token) as (AgentRunMcpActor & { verifiedStepId?: string }) | null;
    expect(verified).not.toBeNull();
    expect(verified?.verifiedStepId).toBe("step-node-1");
    expect(verified?.runId).toBe(ACTOR.runId);
  });

  // (k2)
  it("an actor without a step verifies with no step and every other field as issued", () => {
    const token = issueAgentRunMcpActorToken(ACTOR);
    expect(decodePayload(token).stp).toBeUndefined();
    const verified = verify(token);
    expect(verified).toEqual(ACTOR);
    expect(verified && "verifiedStepId" in verified).toBe(false);
  });

  // (k3)
  it("a correctly signed token whose step claim is a number or empty verifies with no step", () => {
    const base = decodePayload(issueAgentRunMcpActorToken(ACTOR));
    for (const stp of [7, "", null, { node: "x" }]) {
      const verified = verify(signPayload({ ...base, stp }));
      expect(verified).not.toBeNull();
      expect(verified?.runId).toBe(ACTOR.runId);
      expect(
        verified && "verifiedStepId" in verified
          ? (verified as { verifiedStepId?: unknown }).verifiedStepId
          : undefined,
      ).toBeUndefined();
    }
  });
});

// Leave the module registry as this file found it.
afterAll(() => {
  vi.doUnmock("@cinatra-ai/mcp-server/credentials");
  vi.resetModules();
});


describe("source-bound actor token",()=>{
 const proof={contextId:"ctx",stepId:"step",executionAttemptId:"attempt",sourceSha256:"a".repeat(64),executedSourceSha256:"b".repeat(64),declarationSourceSha256:"c".repeat(64)};
 const actor=()=>({...ACTOR,verifiedStepId:"step",executionAttemptId:"attempt",verifiedExecutedSource:proof});
 it("roundtrips the verified source and execution attempt",()=>{
  const token=issueAgentRunMcpActorToken(actor());expect(decodePayload(token).src).toEqual(proof);
  expect(verify(token)?.verifiedExecutedSource).toEqual(proof);
 });
 it("rejects malformed or step/attempt-inconsistent signed src claims",()=>{
  const base=decodePayload(issueAgentRunMcpActorToken(actor()));
  for(const src of [null,{}, {...proof,extra:"untrusted"},{...proof,stepId:"other"},{...proof,executionAttemptId:"other"},{...proof,sourceSha256:"invalid"}])expect(verify(signPayload({...base,src}))).toBeNull();
 });
 it("retains legacy ordinary tokens without treating them as source proof",()=>{
  expect(verify(issueAgentRunMcpActorToken(ACTOR))?.verifiedExecutedSource).toBeUndefined();
 });
});

describe("the token's publish decision claim (cinatra#3745)", () => {
  const proof = { contextId: "ctx", stepId: "step", executionAttemptId: "attempt", sourceSha256: "a".repeat(64),
    executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64) };
  const actor = (over: Record<string, unknown> = {}) => ({ ...ACTOR, verifiedStepId: "step", executionAttemptId: "attempt",
    verifiedExecutedSource: proof, ...over }) as AgentRunMcpActor;

  it("a source-bound actor with a publish decision verifies back with that decision as the pdc claim", () => {
    const token = issueAgentRunMcpActorToken(actor({ verifiedPublishDecisionId: "decision-2" }));
    expect(decodePayload(token).pdc).toBe("decision-2");
    expect((verify(token) as { verifiedPublishDecisionId?: unknown } | null)?.verifiedPublishDecisionId).toBe("decision-2");
  });

  it("an actor without a decision mints no claim and verifies with none", () => {
    const token = issueAgentRunMcpActorToken(actor());
    expect(decodePayload(token).pdc).toBeUndefined();
    const verified = verify(token);
    expect(verified?.verifiedExecutedSource).toEqual(proof);
    expect(verified && "verifiedPublishDecisionId" in verified).toBe(false);
  });

  it("the issuer refuses a decision without a source proof, or a malformed one", () => {
    expect(() => issueAgentRunMcpActorToken({ ...ACTOR, verifiedPublishDecisionId: "decision-2" } as AgentRunMcpActor))
      .toThrow("agent_run_decision_claim_mismatch");
    for (const bad of ["", "d\nx", "d".repeat(513)]) {
      expect(() => issueAgentRunMcpActorToken(actor({ verifiedPublishDecisionId: bad }))).toThrow("agent_run_decision_claim_mismatch");
    }
  });

  it("a signed pdc claim that is malformed, or present without a source proof, refuses the whole token", () => {
    const base = decodePayload(issueAgentRunMcpActorToken(actor()));
    for (const pdc of [7, "", null, "d\nx", "d".repeat(513), { id: "x" }]) expect(verify(signPayload({ ...base, pdc }))).toBeNull();
    const plain = decodePayload(issueAgentRunMcpActorToken(ACTOR));
    expect(verify(signPayload({ ...plain, pdc: "decision-2" }))).toBeNull();
  });
});

describe("the token's step call claim (cinatra#6469)", () => {
  const proof = { contextId: "ctx", stepId: "step", executionAttemptId: "attempt", sourceSha256: "a".repeat(64),
    executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64) };
  const actor = (over: Record<string, unknown> = {}) => ({ ...ACTOR, verifiedStepId: "step", executionAttemptId: "attempt",
    verifiedExecutedSource: proof, ...over }) as AgentRunMcpActor;

  it("a source-bound actor with a step call id verifies back with that id as the sci claim", () => {
    const token = issueAgentRunMcpActorToken(actor({ verifiedStepCallId: "call-1" }));
    expect(decodePayload(token).sci).toBe("call-1");
    expect((verify(token) as { verifiedStepCallId?: unknown } | null)?.verifiedStepCallId).toBe("call-1");
  });

  it("an actor without a step call id mints no claim and verifies with none", () => {
    const token = issueAgentRunMcpActorToken(actor());
    expect("sci" in decodePayload(token)).toBe(false);
    const verified = verify(token);
    expect(verified?.verifiedExecutedSource).toEqual(proof);
    expect(verified && "verifiedStepCallId" in verified).toBe(false);
  });

  it("the issuer refuses a step call id without a source proof, or a malformed one", () => {
    expect(() => issueAgentRunMcpActorToken({ ...ACTOR, verifiedStepCallId: "call-1" } as AgentRunMcpActor))
      .toThrow("agent_run_step_call_claim_mismatch");
    for (const bad of ["", "c\nx", "c".repeat(513)]) {
      expect(() => issueAgentRunMcpActorToken(actor({ verifiedStepCallId: bad }))).toThrow("agent_run_step_call_claim_mismatch");
    }
  });

  it("a signed sci claim that is malformed, or present without a source proof, refuses the whole token", () => {
    const base = decodePayload(issueAgentRunMcpActorToken(actor()));
    for (const sci of [7, "", null, "c\nx", "c".repeat(513), { id: "x" }]) expect(verify(signPayload({ ...base, sci }))).toBeNull();
    const plain = decodePayload(issueAgentRunMcpActorToken(ACTOR));
    expect(verify(signPayload({ ...plain, sci: "call-1" }))).toBeNull();
  });
});
