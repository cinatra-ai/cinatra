/**
 * cinatra#6310 — the A2A proxy and a run of a private test install (maintainer
 * decision of 2026-12-18). The proxy hands a call to another agent in the flow
 * runtime and runs no tool boundary of its own, so the other agent's calls are
 * not proven to come back on the calling run's frame: a run of the test install
 * may not call another agent through it. The calling run is the one its context
 * id resolves to; such a call is refused with a plain sentence before anything
 * is forwarded. The flow runtime sends the calling task's context id on every
 * call it makes here, so a call with the bridge token but without a readable
 * context id (none, one naming no run, one that cannot be read) is refused too;
 * a call of any other run is forwarded as before.
 *
 * The real route; the upstream fetch, the run lookup by context id and the run
 * reading of the test install are test doubles.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  undiciFetch: vi.fn(),
  readAgentRunByContextId: vi.fn(async (_ctx: string): Promise<{ id: string } | null> => ({ id: "run-test" })),
  runIsProposalTestInstall: vi.fn(async (_runId: string) => true),
}));

vi.mock("undici", () => ({
  Agent: class MockUndiciAgent {
    constructor(_opts?: unknown) {}
  },
  fetch: h.undiciFetch,
}));
vi.mock("@cinatra-ai/agents", () => ({ readAgentRunByContextId: h.readAgentRunByContextId }));
vi.mock("@/lib/extension-trust-config", () => ({ runIsProposalTestInstall: h.runIsProposalTestInstall }));

const TOKEN = "test-token-32chars-XYZXYZXYZXYZ";

function post(headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/a2a/agents/fixture-vendor/child-agent", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-bridge-token": TOKEN, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "message/send", params: {} }),
  });
}
const ctx = { params: Promise.resolve({ slug: ["fixture-vendor", "child-agent"] }) };

let POST: (req: Request, c: typeof ctx) => Promise<Response>;

beforeEach(async () => {
  vi.clearAllMocks();
  process.env.WAYFLOW_BASE_URL = "http://localhost:3010";
  process.env.CINATRA_BRIDGE_TOKEN = TOKEN;
  h.undiciFetch.mockResolvedValue({
    status: 200,
    text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
    headers: { get: () => "application/json" },
  });
  h.readAgentRunByContextId.mockResolvedValue({ id: "run-test" });
  h.runIsProposalTestInstall.mockResolvedValue(true);
  ({ POST } = await import("../route"));
});

describe("the A2A proxy in a run of a private test install (cinatra#6310)", () => {
  it("refuses a call of a test-install run with a plain sentence, forwarding nothing", async () => {
    const res = await POST(post({ "x-cinatra-a2a-context-id": "ctx-test" }), ctx);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "proposal_test_install_refused", error: expect.stringMatching(/installed only for a test/) });
    expect(h.readAgentRunByContextId).toHaveBeenCalledWith("ctx-test");
    expect(h.runIsProposalTestInstall).toHaveBeenCalledWith("run-test");
    expect(h.undiciFetch).not.toHaveBeenCalled();
  });

  it("refuses when the context id cannot be read", async () => {
    h.readAgentRunByContextId.mockRejectedValue(new Error("database unavailable"));
    const res = await POST(post({ "x-cinatra-a2a-context-id": "ctx-test" }), ctx);
    expect(res.status).toBe(403);
    expect(h.undiciFetch).not.toHaveBeenCalled();
  });

  it("forwards a call of any other run", async () => {
    h.runIsProposalTestInstall.mockResolvedValue(false);
    const res = await POST(post({ "x-cinatra-a2a-context-id": "ctx-other" }), ctx);
    expect(res.status).toBe(200);
    expect(h.undiciFetch).toHaveBeenCalledTimes(1);
  });

  it("refuses a bridge-token call without a context id, or whose context id names no run", async () => {
    const without = await POST(post(), ctx);
    expect(without.status).toBe(403);
    expect(await without.json()).toMatchObject({ code: "proposal_test_install_refused", error: expect.stringMatching(/no context id/) });
    h.readAgentRunByContextId.mockResolvedValue(null);
    expect((await POST(post({ "x-cinatra-a2a-context-id": "ctx-none" }), ctx)).status).toBe(403);
    expect(h.undiciFetch).not.toHaveBeenCalled();
    expect(h.runIsProposalTestInstall).not.toHaveBeenCalled();
  });
});
