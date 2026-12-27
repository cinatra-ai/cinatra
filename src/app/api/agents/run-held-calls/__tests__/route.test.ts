// cinatra#6469: who may ask whether an AI step left calls that wait, and that no fault reads as "go on". What the
// answer is read from: packages/agents/src/__tests__/run-waits-for-held-calls-6469.integration.test.ts.
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import { guardAppRoute } from "@/lib/auth-route-guard";

vi.mock("server-only", () => ({}));
const h = vi.hoisted(() => ({
  left: vi.fn(),
  Refusal: class HeldCallsRefusal extends Error {
    constructor(readonly code: string) { super(code); }
  },
}));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunByContextId: async (contextId: string) => (contextId === "ctx-1" ? { id: "run-1", orgId: "org-1" } : null),
}));

const KEY = "attest-key-6469";
const SHA = { raw: "a".repeat(64), executed: "b".repeat(64), declaration: "c".repeat(64) };

function headers(over: { node?: string; contextId?: string; key?: string; expiry?: number } = {}): Record<string, string | null> {
  const node = over.node ?? "cinatra_held_calls_check__write";
  const ctx = over.contextId ?? "ctx-1";
  const expiry = over.expiry ?? Math.floor(Date.now() / 1000) + 300;
  const signature = createHmac("sha256", over.key ?? KEY)
    .update(`s2\n${ctx}\n${node}\nattempt-1\n${SHA.raw}\n${SHA.executed}\n${SHA.declaration}\n${expiry}`).digest("hex");
  return {
    "x-cinatra-bridge-token": "bridge", "x-cinatra-a2a-context-id": ctx, "x-cinatra-execution-attempt": "attempt-1",
    "x-cinatra-raw-source": SHA.raw, "x-cinatra-executed-source": SHA.executed, "x-cinatra-declaration-source": SHA.declaration,
    "x-cinatra-step-node": node, "x-cinatra-step-attestation": `s2:${expiry}:${signature}`,
  };
}

async function ask(over: Record<string, string | null> = {}): Promise<{ status: number; body: unknown }> {
  const all = new Headers();
  for (const [name, value] of Object.entries({ ...headers(), ...over })) if (value !== null) all.set(name, value);
  const { POST } = await import("../route");
  const response = await POST(new Request("http://localhost/api/agents/run-held-calls", { method: "POST", headers: all, body: "{}" }));
  return { status: response.status, body: await response.json() };
}

// red-first-expect: "./run-held-calls" is not exported
describe("the question whether an AI step left calls that wait", () => {
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.doMock("@cinatra-ai/agents/run-held-calls", () => ({ stepLeftWaitingCalls: h.left, HeldCallsRefusal: h.Refusal }));
    vi.stubEnv("CINATRA_BRIDGE_TOKEN", "bridge");
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
    h.left.mockReset().mockResolvedValue(false);
    logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    logged.mockRestore();
  });

  it.each([[true, "waiting"], [false, "clear"]])("answers %s as %s, for the run and step of the signed identity", async (left, verdict) => {
    h.left.mockResolvedValue(left);
    expect(await ask()).toEqual({ status: 200, body: { verdict } });
    expect(h.left).toHaveBeenCalledWith({ runId: "run-1", orgId: "org-1",
      proof: expect.objectContaining({ stepId: "cinatra_held_calls_check__write", executionAttemptId: "attempt-1" }) });
  });

  it.each([
    ["no bridge token", { "x-cinatra-bridge-token": null }, 401, "unauthorized"],
    ["no step identity", { "x-cinatra-step-attestation": null }, 403, "step_unverified"],
    ["an identity signed with another key", headers({ key: "other" }), 403, "step_unverified"],
    ["an identity for another step", { "x-cinatra-step-node": "cinatra_held_calls_check__other" }, 403, "step_unverified"],
    ["an expired identity", headers({ expiry: 1 }), 403, "step_unverified"],
    ["a run that no conversation names", headers({ contextId: "ctx-9" }), 403, "run_not_running"],
  ] as const)("refuses %s without reading a call", async (_name, over, status, error) => {
    expect(await ask(over)).toEqual({ status, body: { error } });
    expect(h.left).not.toHaveBeenCalled();
  });

  it("answers a refusal of the reading with 403, and any other fault with 500 and its kind only", async () => {
    h.left.mockRejectedValue(new h.Refusal("run_not_running"));
    expect(await ask()).toEqual({ status: 403, body: { error: "run_not_running" } });
    h.left.mockRejectedValue(new Error("Failed query, params: a private value"));
    expect(await ask()).toEqual({ status: 500, body: { error: "unavailable" } });
    expect(JSON.stringify(logged.mock.calls)).not.toContain("a private value");
  });
});

it("the sign-in guard lets the runtime, which has no session, reach this path and nothing below it", async () => {
  const status = async (pathname: string) =>
    (await guardAppRoute({ nextUrl: { pathname }, url: `http://localhost${pathname}`, cookies: { get: () => undefined }, headers: new Headers() } as unknown as NextRequest)).status;
  expect(await status("/api/agents/run-held-calls")).toBe(200);
  expect(await status("/api/agents/run-held-calls/any")).toBe(307);
});
