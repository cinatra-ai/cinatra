/**
 * cinatra#6310: a test run calls no other agent through the A2A proxy. The calling run is the one its context id names;
 * a call that names none is refused as well. The real route; the upstream and the two looks at the run stand in.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ forward: vi.fn(), runOf: vi.fn(), isTestRun: vi.fn() }));
vi.mock("@/lib/authz/test-agent-run", () => ({
  TEST_RUN_REFUSED: "test_run_only_reads", TEST_RUN_REFUSED_SENTENCE: "This call was not made.", isTestAgentRun: h.isTestRun,
}));
vi.mock("undici", () => ({ Agent: class {}, fetch: h.forward }));
vi.mock("@cinatra-ai/agents", () => ({ readAgentRunByContextId: h.runOf }));

import { POST } from "../route";

const TOKEN = "fixture-bridge-value-of-32-chars";
const post = (contextId?: string) => POST(
  new Request("http://localhost/api/a2a/agents/fixture-vendor/child-agent", {
    method: "POST",
    headers: { "x-cinatra-bridge-token": TOKEN, ...(contextId ? { "x-cinatra-a2a-context-id": contextId } : {}) },
    body: "{}",
  }),
  { params: Promise.resolve({ slug: ["fixture-vendor", "child-agent"] }) },
);

beforeEach(() => {
  process.env.WAYFLOW_BASE_URL = "http://localhost:3010";
  process.env.CINATRA_BRIDGE_TOKEN = TOKEN;
  h.forward.mockReset().mockImplementation(async () => new Response("{}"));
  h.runOf.mockReset().mockImplementation(async (contextId: string) => {
    if (contextId === "ctx-unreadable") throw new Error("the store does not answer");
    return contextId === "ctx-none" ? null : { id: `run-of-${contextId}` };
  });
  h.isTestRun.mockReset().mockImplementation(async (runId: string) => runId === "run-of-ctx-test");
});

describe("the A2A proxy and a test run (cinatra#6310)", () => {
  it.each([
    ["a test run", "ctx-test", "test_run_only_reads"],
    ["no context id", undefined, "calling_run_unknown"],
    ["a context id of no run", "ctx-none", "calling_run_unknown"],
    ["a context id that cannot be looked up", "ctx-unreadable", "calling_run_unknown"],
  ])("refuses, forwarding nothing: %s", async (_name, contextId, code) => {
    const res = await post(contextId);
    expect([res.status, await res.json()]).toEqual([403, { code, error: expect.stringMatching(/\.$/) }]);
    expect(h.forward).not.toHaveBeenCalled();
  });

  it("forwards a call of an ordinary run", async () => {
    expect((await post("ctx-1")).status).toBe(200);
    expect(h.forward).toHaveBeenCalledTimes(1);
  });
});
