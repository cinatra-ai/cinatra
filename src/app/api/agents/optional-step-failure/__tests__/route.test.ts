// cinatra#6415: who may record the tolerated failure of a step its agent declared optional, and that a refusal stops
// the run's call (every answer but 204 stops it: docker/wayflow/tests/test_optional_step_runtime.py). The store's
// reading of the run's declaration source is in packages/agents/src/__tests__/optional-step-stage2-6415.test.ts.
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({
  record: vi.fn(),
  Refusal: class OptionalStepFailureRefusal extends Error {
    constructor(readonly code: "run_not_running" | "step_not_optional") { super(code); }
  },
}));
const RUNS = [{ id: "run-1", orgId: "org-1", a2aContextId: "ctx-1" }];
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunByContextId: async (contextId: string) => RUNS.find((run) => run.a2aContextId === contextId) ?? null,
}));
import type { NextRequest } from "next/server";
import { guardAppRoute } from "@/lib/auth-route-guard";
import type * as Route from "../route";

let POST: typeof Route.POST;

const KEY = "attest-key-6415";
const SHA = { raw: "a".repeat(64), executed: "b".repeat(64), declaration: "c".repeat(64) };
const SECRET = "a private sentence of the run";

/** The runtime's `s2` pair for a step (docker/wayflow/agent_loader.py `_step_proof`). */
function proofHeaders(over: { node?: string; contextId?: string; key?: string; expiry?: number } = {}): Record<string, string> {
  const node = over.node ?? "read_site";
  const ctx = over.contextId ?? "ctx-1";
  const expiry = over.expiry ?? Math.floor(Date.now() / 1000) + 300;
  const sig = createHmac("sha256", over.key ?? KEY)
    .update(`s2\n${ctx}\n${node}\nattempt-1\n${SHA.raw}\n${SHA.executed}\n${SHA.declaration}\n${expiry}`)
    .digest("hex");
  return {
    "x-cinatra-bridge-token": "bridge",
    "x-cinatra-a2a-context-id": ctx,
    "x-cinatra-execution-attempt": "attempt-1",
    "x-cinatra-raw-source": SHA.raw,
    "x-cinatra-executed-source": SHA.executed,
    "x-cinatra-declaration-source": SHA.declaration,
    "x-cinatra-step-node": node,
    "x-cinatra-step-attestation": `s2:${expiry}:${sig}`,
  };
}

const BODY = { kind: "could_not_run", code: "http_503", sentence: "The step could not run: the service answered with an error." };
function request(headers: Record<string, string | null> = {}, body: unknown = BODY): Request {
  const all = new Headers({ "content-type": "application/json" });
  for (const [name, value] of Object.entries({ ...proofHeaders(), ...headers })) {
    if (value !== null) all.set(name, value);
  }
  return new Request("http://localhost/api/agents/optional-step-failure", {
    method: "POST", headers: all, body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("the optional step failure route", () => {
  let logged: ReturnType<typeof vi.spyOn> | undefined;
  beforeEach(async () => {
    expect(existsSync(path.resolve(__dirname, "../route.ts"))).toBe(true);
    vi.doMock("@cinatra-ai/agents/optional-step-failure-store", () => ({
      recordOptionalStepFailure: h.record,
      OptionalStepFailureRefusal: h.Refusal,
      OPTIONAL_STEP_FAILURE_CODE_MAX: 200,
      OPTIONAL_STEP_FAILURE_SENTENCE_MAX: 1000,
    }));
    ({ POST } = await import("../route"));
    vi.stubEnv("CINATRA_BRIDGE_TOKEN", "bridge");
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
    h.record.mockReset().mockResolvedValue({ step: "read_site" });
    logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    logged?.mockRestore();
  });

  it("records the failure for the run of the call's signed identity", async () => {
    expect((await POST(request())).status).toBe(204);
    expect(h.record).toHaveBeenCalledTimes(1);
    const [input] = h.record.mock.calls[0]!;
    expect(input).toMatchObject({ runId: "run-1", orgId: "org-1", ...BODY });
    expect(input.proof).toMatchObject({ stepId: "read_site", contextId: "ctx-1", executionAttemptId: "attempt-1", declarationSourceSha256: SHA.declaration });
  });

  it.each([
    ["no bridge token", { "x-cinatra-bridge-token": null }, 401, "unauthorized"],
    ["no step identity", { "x-cinatra-step-attestation": null }, 403, "step_unverified"],
    ["an identity signed with another key", proofHeaders({ key: "other" }), 403, "step_unverified"],
    ["an identity for another step", { "x-cinatra-step-node": "other_step" }, 403, "step_unverified"],
    ["an expired identity", proofHeaders({ expiry: 1 }), 403, "step_unverified"],
    ["a run that no conversation names", proofHeaders({ contextId: "ctx-9" }), 403, "run_not_running"],
  ] as const)("refuses %s and records nothing", async (_name, headers, status, error) => {
    const response = await POST(request(headers));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
    expect(h.record).not.toHaveBeenCalled();
  });

  it.each([
    ["no JSON", "not json"],
    ["a list", [BODY]],
    ["an unknown kind", { ...BODY, kind: "timeout" }],
    ["an empty code", { ...BODY, code: " " }],
    ["a code over the limit", { ...BODY, code: "x".repeat(201) }],
    ["a sentence over the limit", { ...BODY, sentence: "x".repeat(1001) }],
    ["another key", { ...BODY, step: "read_site" }],
  ] as const)("refuses a body with %s", async (_name, body) => {
    const response = await POST(request({}, body));
    expect(response.status).toBe(400);
    expect(h.record).not.toHaveBeenCalled();
  });

  it.each(["run_not_running", "step_not_optional"] as const)("answers the store's refusal %s with 403", async (code) => {
    h.record.mockRejectedValue(new h.Refusal(code));
    const response = await POST(request());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: code });
  });

  it("a failure names its kind only", async () => {
    h.record.mockRejectedValue(new Error(`Failed query, params: ${SECRET}`));
    const response = await POST(request({}, { ...BODY, sentence: SECRET }));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "unavailable" });
    expect(JSON.stringify(logged!.mock.calls)).not.toContain(SECRET);
  });

  it("the runtime calls this path", () => {
    const loader = readFileSync("docker/wayflow/agent_loader.py", "utf8");
    expect(loader).toContain('OPTIONAL_STEP_FAILURE_PATH = "/api/agents/optional-step-failure"');
  });

  it("the sign-in guard lets the runtime, which has no session, reach this path and nothing below it", async () => {
    const ask = async (pathname: string) =>
      (await guardAppRoute({ nextUrl: { pathname }, url: `http://localhost${pathname}`, cookies: { get: () => undefined }, headers: new Headers() } as unknown as NextRequest)).status;
    expect(await ask("/api/agents/optional-step-failure")).toBe(200);
    expect(await ask("/api/agents/optional-step-failure/delete")).toBe(307);
  });
});
