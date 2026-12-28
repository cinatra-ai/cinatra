// #1193 run-token spine (W2) — context-route token-first run resolution.
//
// deriveContextRouteContext resolves "which run is calling" with a fail-closed
// precedence: (a) the dispatch-minted per-run token (x-cinatra-run-token) is the
// STRONGEST binding and admits NO body/context-id fallback when present; (b) the
// legacy a2a-context-id header; (c) the legacy body id. This suite pins the
// token branch's fail-closed cases (the security-critical ones) plus the
// which-path selection. The real verifyRunToken (a pure unique-index probe) runs
// against a mocked lookup; the rest of the IO chain is mocked so only the
// run-resolution precedence is under test.
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const readRunStepToolPolicy = vi.fn();
vi.mock("@cinatra-ai/agents/store", () => ({
  readRunStepToolPolicy: (...args: unknown[]) => readRunStepToolPolicy(...args),
  RunStepToolPolicyRefusal: class extends Error {},
}));

const readAgentRunByTokenHash = vi.fn();
const readAgentRunById = vi.fn();
const readAgentRunByContextId = vi.fn();
const readAgentTemplateById = vi.fn();

vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunByTokenHash: (...a: unknown[]) => readAgentRunByTokenHash(...a),
  readAgentRunById: (...a: unknown[]) => readAgentRunById(...a),
  readAgentRunByContextId: (...a: unknown[]) => readAgentRunByContextId(...a),
  readAgentTemplateById: (...a: unknown[]) => readAgentTemplateById(...a),
}));
vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => "/tmp/does-not-exist",
  // cinatra#2297 — dev-gated second read root; inert (gate closed) here.
  resolveDevExtensionSourceRoot: () => "/tmp/does-not-exist-dev-source",
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({
  isAuthorizedBridgeRequest: () => true,
}));
vi.mock("@/lib/a2a-auth", () => ({
  verifyLangGraphBridgeToken: () => ({ ok: true }),
}));
const resolveAgentRunMcpActor = vi.fn();
vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveAgentRunMcpActor: (...a: unknown[]) => resolveAgentRunMcpActor(...a),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: async () => [],
  readProjectGrantsForUser: async () => [],
}));
vi.mock("@cinatra-ai/mcp-server/obo-ceiling", () => ({
  deriveOboCeilingChain: () => null,
  oboCeilingContains: () => false,
}));
vi.mock("@/lib/authz/build-actor-context", () => ({
  buildActorContextFromPrimitive: () => ({ sub: "user-1", organizationId: "org-1" }),
}));
vi.mock("../context-mcp", () => ({ getInstalledExtensionDescriptors: () => [] }));
vi.mock("../context-resolver", () => ({ resolveContextSlot: () => [] }));

const { deriveContextRouteContext } = await import("../context-route-io");
const { ContextRouteError } = await import("../context-route-support");

const PKG = "@cinatra-ai/blog-draft-writer-agent";

function req(headers: Record<string, string>): Request {
  return new Request("http://localhost/api/context-resolve", {
    method: "POST",
    headers,
  });
}

function fullRun(over: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    orgId: "org-1",
    runBy: "user-1",
    templateId: "tmpl-1",
    projectId: null,
    oboCeiling: null,
    ...over,
  } as unknown as Parameters<typeof readAgentRunById.mockResolvedValue>[0];
}

function leafBody(over: Record<string, unknown> = {}) {
  return {
    parentRunId: "run-1",
    parentPackageName: PKG, // == run package ⇒ no composed-child attestation
    slotId: "draftContext",
    ...over,
  };
}

async function expectStatus(p: Promise<unknown>, status: number, code?: string) {
  await p.then(
    () => {
      throw new Error("expected ContextRouteError, got success");
    },
    (e: unknown) => {
      expect(e).toBeInstanceOf(ContextRouteError);
      const err = e as InstanceType<typeof ContextRouteError>;
      expect(err.status).toBe(status);
      if (code) expect(err.code).toBe(code);
    },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  readAgentTemplateById.mockResolvedValue({
    packageName: PKG,
    ownerLevel: null,
    ownerId: null,
  });
  resolveAgentRunMcpActor.mockResolvedValue({ platformRole: "member" });
});

describe("deriveContextRouteContext — the run token is the ONLY identity (#1193)", () => {
  it("present-but-unresolvable token ⇒ 403 run_token_unresolvable, NO fallback", async () => {
    readAgentRunByTokenHash.mockResolvedValue(null);
    await expectStatus(
      deriveContextRouteContext(
        req({ "x-cinatra-run-token": "no-match", "x-cinatra-a2a-context-id": "ctx-1" }),
        leafBody(),
        "resolve",
      ),
      403,
      "run_token_unresolvable",
    );
    // Fail-closed: never consulted the context-id or the body id.
    expect(readAgentRunByContextId).not.toHaveBeenCalled();
    expect(readAgentRunById).not.toHaveBeenCalled();
  });

  it("empty token header ⇒ 403 run_token_absent, NO fallback", async () => {
    await expectStatus(
      deriveContextRouteContext(req({ "x-cinatra-run-token": "" }), leafBody(), "resolve"),
      403,
      "run_token_absent",
    );
    expect(readAgentRunByTokenHash).not.toHaveBeenCalled(); // verifier short-circuits on empty
  });

  it("token resolves but the full re-read is missing ⇒ 403 run_token_divergent", async () => {
    readAgentRunByTokenHash.mockResolvedValue({ id: "run-1", orgId: "org-1", runBy: "user-1" });
    readAgentRunById.mockResolvedValue(null);
    await expectStatus(
      deriveContextRouteContext(req({ "x-cinatra-run-token": "t" }), leafBody(), "resolve"),
      403,
      "run_token_divergent",
    );
  });

  it("token resolves but the re-read diverges on orgId ⇒ 403 run_token_divergent", async () => {
    readAgentRunByTokenHash.mockResolvedValue({ id: "run-1", orgId: "org-1", runBy: "user-1" });
    readAgentRunById.mockResolvedValue(fullRun({ orgId: "org-EVIL" }));
    await expectStatus(
      deriveContextRouteContext(req({ "x-cinatra-run-token": "t" }), leafBody(), "resolve"),
      403,
      "run_token_divergent",
    );
  });

  it("token run + a disagreeing context-id header ⇒ 403 run_mismatch", async () => {
    readAgentRunByTokenHash.mockResolvedValue({ id: "run-1", orgId: "org-1", runBy: "user-1" });
    readAgentRunById.mockResolvedValue(fullRun());
    readAgentRunByContextId.mockResolvedValue({ id: "run-OTHER" });
    await expectStatus(
      deriveContextRouteContext(
        req({ "x-cinatra-run-token": "t", "x-cinatra-a2a-context-id": "ctx-x" }),
        leafBody(),
        "resolve",
      ),
      403,
      "run_mismatch",
    );
  });

  it("token run + a disagreeing body parentRunId ⇒ 403 run_mismatch (body never selects)", async () => {
    readAgentRunByTokenHash.mockResolvedValue({ id: "run-1", orgId: "org-1", runBy: "user-1" });
    readAgentRunById.mockResolvedValue(fullRun());
    await expectStatus(
      deriveContextRouteContext(
        req({ "x-cinatra-run-token": "t" }),
        leafBody({ parentRunId: "victim-run" }),
        "resolve",
      ),
      403,
      "run_mismatch",
    );
  });

  it("leaf happy path: token resolves, re-read matches ⇒ returns the run (served via run_token)", async () => {
    readAgentRunByTokenHash.mockResolvedValue({ id: "run-1", orgId: "org-1", runBy: "user-1" });
    readAgentRunById.mockResolvedValue(fullRun());
    const res = await deriveContextRouteContext(
      req({ "x-cinatra-run-token": "t" }),
      leafBody(),
      "resolve",
    );
    expect(res.run.id).toBe("run-1");
    expect(res.trustedPackageName).toBe(PKG);
    expect(res.servedBy).toBe("run_token");
    // The run was selected from the token — the id was NEVER read from the body.
    expect(readAgentRunById).toHaveBeenCalledWith("run-1");
  });

  it("propagates a database error reading the selected run's flow", async () => {
    readAgentRunByTokenHash.mockResolvedValue(fullRun());
    readAgentRunById.mockResolvedValue(fullRun());
    const failure = new Error("database unavailable");
    readRunStepToolPolicy.mockRejectedValueOnce(failure);
    const error = await deriveContextRouteContext(
      req({ "x-cinatra-run-token": "t" }),
      leafBody({ parentPackageName: "@example/child" }),
      "resolve",
    ).catch((e: unknown) => e);
    expect(error).toBe(failure);
  });

  it("resolves the run's person by the rule of the run's own source (cinatra#7745)", async () => {
    readAgentRunByTokenHash.mockResolvedValue({ id: "run-1", orgId: "org-1", runBy: "user-1" });
    readAgentRunById.mockResolvedValue(fullRun({ sourceType: "public_site_widget" }));
    await deriveContextRouteContext(req({ "x-cinatra-run-token": "t" }), leafBody(), "resolve");
    expect(resolveAgentRunMcpActor).toHaveBeenCalledWith({
      runId: "run-1",
      runBy: "user-1",
      orgId: "org-1",
      sourceType: "public_site_widget",
    });
  });

  // --- #1193 RETIREMENT: the legacy serving channels are DELETED -------------

  it("RETIRED: no token header + a RESOLVABLE context-id ⇒ 403 run_token_absent", async () => {
    // Pre-#1193 this served via the context-id channel. It must now fail closed:
    // the a2a context-id is a weaker signal than the one minted credential, and
    // every first-party task (initial AND resumed) now carries a token.
    readAgentRunByContextId.mockResolvedValue(fullRun());
    await expectStatus(
      deriveContextRouteContext(
        req({ "x-cinatra-a2a-context-id": "ctx-1" }),
        leafBody(),
        "resolve",
      ),
      403,
      "run_token_absent",
    );
    // The retired channel is never even consulted for SELECTION.
    expect(readAgentRunByContextId).not.toHaveBeenCalled();
  });

  it("RETIRED: no headers at all ⇒ 403 run_token_absent (dev-loopback body channel gone)", async () => {
    readAgentRunById.mockResolvedValue(fullRun());
    await expectStatus(
      deriveContextRouteContext(req({}), leafBody(), "resolve"),
      403,
      "run_token_absent",
    );
    // A body parentRunId can never select a run.
    expect(readAgentRunById).not.toHaveBeenCalled();
  });

  // #1197: the which-path-served metric is now a per-(kind, via) COUNTER (the
  // W3 legacy-removal gate input), not only a log line.
  it("which-path metric: only run_token is emittable now", async () => {
    const { getContextRouteCounterSnapshot, resetContextRouteCountersForTest } =
      await import("../context-route-observability");
    resetContextRouteCountersForTest();

    readAgentRunByTokenHash.mockResolvedValue({ id: "run-1", orgId: "org-1", runBy: "user-1" });
    readAgentRunById.mockResolvedValue(fullRun());
    await deriveContextRouteContext(req({ "x-cinatra-run-token": "t" }), leafBody(), "resolve");
    await deriveContextRouteContext(req({ "x-cinatra-run-token": "t" }), leafBody(), "finalize");

    // A retired channel can no longer contribute a counter key at all.
    expect(getContextRouteCounterSnapshot().resolutionPath).toEqual({
      "resolve.run_token": 1,
      "finalize.run_token": 1,
    });
  });

  it("the resolver source contains no retired serving branch", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "..", "context-route-io.ts"), "utf8");
    // The context-id may still be READ (attestation context + cross-check) but
    // must never be ASSIGNED as the resolved run.
    expect(src).not.toMatch(/run\s*=\s*await readAgentRunByContextId/);
    // The dev-loopback body channel is gone: no body-id run read remains.
    expect(src).not.toMatch(/readAgentRunById\(body\.parentRunId\)/);
    expect(src).not.toMatch(/servedBy\s*=\s*"context_id"/);
    expect(src).not.toMatch(/servedBy\s*=\s*"body"/);
  });
});
