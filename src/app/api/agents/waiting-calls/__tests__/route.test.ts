// cinatra#6469: who may ask whether an AI step left calls that wait, and what each answer is. The reading itself is
// tested on a database in packages/agents/src/__tests__/waiting-calls-of-step-6469.integration.test.ts.
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));
const h = vi.hoisted(() => ({ read: vi.fn() }));
// By its file: the route imports the same file as @cinatra-ai/agents/waiting-calls-of-step.
vi.mock("../../../../../../packages/agents/src/waiting-calls-of-step", () => ({ stepLeftWaitingCalls: h.read }));

import { guardAppRoute } from "@/lib/auth-route-guard";

const PATH = "/api/agents/waiting-calls";
const KEY = "attest-key-6469";
const SHA = { raw: "a".repeat(64), executed: "b".repeat(64), declaration: "c".repeat(64) };

/** The runtime's `s2` pair for a step (docker/wayflow/agent_loader.py `_step_proof`). */
function proofHeaders(over: { key?: string; expiry?: number } = {}): Record<string, string> {
  const expiry = over.expiry ?? Math.floor(Date.now() / 1000) + 300;
  const signature = createHmac("sha256", over.key ?? KEY)
    .update(`s2\nctx-1\nwrite_summary\nattempt-1\n${SHA.raw}\n${SHA.executed}\n${SHA.declaration}\n${expiry}`)
    .digest("hex");
  return {
    "x-cinatra-bridge-token": "bridge",
    "x-cinatra-a2a-context-id": "ctx-1",
    "x-cinatra-execution-attempt": "attempt-1",
    "x-cinatra-raw-source": SHA.raw,
    "x-cinatra-executed-source": SHA.executed,
    "x-cinatra-declaration-source": SHA.declaration,
    "x-cinatra-step-node": "write_summary",
    "x-cinatra-step-attestation": `s2:${expiry}:${signature}`,
  };
}

async function ask(over: Record<string, string | null> = {}): Promise<Response> {
  const { POST } = await import("../route");
  const headers = new Headers();
  for (const [name, value] of Object.entries({ ...proofHeaders(), ...over })) if (value !== null) headers.set(name, value);
  return POST(new Request(`http://localhost${PATH}`, { method: "POST", headers }));
}

describe("the question whether a step left calls that wait", () => {
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.stubEnv("CINATRA_BRIDGE_TOKEN", "bridge");
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
    h.read.mockReset().mockResolvedValue(false);
    logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([true, false])("answers %s as it was read, for the signed step only", async (waiting) => {
    h.read.mockResolvedValue(waiting);
    const response = await ask();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ waiting });
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.read.mock.calls[0]![0]).toMatchObject({ contextId: "ctx-1", executionAttemptId: "attempt-1", stepId: "write_summary" });
  });

  it.each([
    ["no bridge token", { "x-cinatra-bridge-token": null }, 401, "unauthorized"],
    ["another bridge token", { "x-cinatra-bridge-token": "other" }, 401, "unauthorized"],
    ["no identity", { "x-cinatra-step-attestation": null }, 403, "step_unverified"],
    ["an identity signed with another key", proofHeaders({ key: "other" }), 403, "step_unverified"],
    ["an expired identity", proofHeaders({ expiry: 1 }), 403, "step_unverified"],
    ["the identity of another step", { "x-cinatra-step-node": "other_step" }, 403, "step_unverified"],
    ["the identity of another attempt", { "x-cinatra-execution-attempt": "attempt-2" }, 403, "step_unverified"],
    ["the identity under another version of the flow", { "x-cinatra-executed-source": "d".repeat(64) }, 403, "step_unverified"],
    ["the identity of another conversation", { "x-cinatra-a2a-context-id": "ctx-2" }, 403, "step_unverified"],
  ] as const)("refuses %s and reads nothing", async (_name, headers, status, error) => {
    const response = await ask(headers);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
    expect(h.read).not.toHaveBeenCalled();
  });

  it("refuses every identity while the application has no key", async () => {
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", " ");
    const response = await ask(proofHeaders({ key: " " }));
    expect(response.status).toBe(403);
    expect(h.read).not.toHaveBeenCalled();
  });

  it("refuses a run that does not run under the attempt", async () => {
    h.read.mockResolvedValue(null);
    const response = await ask();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "run_not_running" });
  });

  it("answers a database error as an error of the server and names its kind only", async () => {
    h.read.mockRejectedValue(new Error("Failed query, params: a private value"));
    const response = await ask();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "unavailable" });
    expect(logged.mock.calls).toEqual([["[waiting-calls] read failed: Error"]]);
  });

  it("the sign-in guard lets the runtime, which has no session, reach this path and nothing below it", async () => {
    const statusOf = async (pathname: string) =>
      (await guardAppRoute({ nextUrl: { pathname }, url: `http://localhost${pathname}`, cookies: { get: () => undefined }, headers: new Headers() } as unknown as NextRequest)).status;
    expect(await statusOf(PATH)).toBe(200);
    expect(await statusOf(`${PATH}/all`)).toBe(307);
  });
});
