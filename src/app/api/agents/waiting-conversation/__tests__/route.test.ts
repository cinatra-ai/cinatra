// cinatra#5989: who may keep and take a waiting run's conversation, and that nothing of it reaches an error or the log.
// The store itself is proven on Postgres (packages/agents/src/__tests__/waiting-conversation-store.integration.test.ts).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const h = vi.hoisted(() => ({ keep: vi.fn(), take: vi.fn() }));
const RUNS = [
  { id: "run-1", orgId: "org-1", runBy: "user-1", a2aContextId: "ctx-1" },
  { id: "run-2", orgId: "org-1", runBy: "user-1", a2aContextId: "ctx-2" },
];
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunByTokenHash: async (hash: string) => RUNS.find((run) => hash === sha256(`token-${run.id}`)) ?? null,
  readAgentRunById: async (id: string) => RUNS.find((run) => run.id === id) ?? null,
}));
import type { NextRequest } from "next/server";
import { guardAppRoute } from "@/lib/auth-route-guard";
import type * as Route from "../route";

let POST: typeof Route.POST;
let PUT: typeof Route.PUT;

const FLOW = "a".repeat(64);
const SECRET = "a private sentence of the run";
const HEADERS = {
  "x-cinatra-bridge-token": "bridge",
  "x-cinatra-run-token": "token-run-1",
  "x-cinatra-a2a-context-id": "ctx-1",
  "x-cinatra-flow-sha256": FLOW,
  "x-cinatra-a2a-task-id": "task-1",
};
function request(method: "PUT" | "POST", over: Record<string, string | null> = {}, body: BodyInit | null = SECRET): Request {
  const headers = new Headers(HEADERS);
  for (const [name, value] of Object.entries(over)) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return new Request("http://localhost/api/agents/waiting-conversation", {
    method, headers, ...(method === "PUT" ? { body } : {}),
  });
}

describe("the waiting conversation route", () => {
  let logged: ReturnType<typeof vi.spyOn> | undefined;
  beforeEach(async () => {
    expect(existsSync(path.resolve(__dirname, "../route.ts"))).toBe(true);
    vi.doMock("@cinatra-ai/agents/waiting-conversation-store", () => ({
      keepWaitingConversation: h.keep,
      takeWaitingConversation: h.take,
    }));
    ({ POST, PUT } = await import("../route"));
    vi.stubEnv("CINATRA_BRIDGE_TOKEN", "bridge");
    h.keep.mockReset().mockResolvedValue(true);
    h.take.mockReset().mockResolvedValue({ outcome: "found", conversation: SECRET });
    logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    logged?.mockRestore();
  });

  it("keeps and takes for the run its token names", async () => {
    expect((await PUT(request("PUT"))).status).toBe(204);
    expect(h.keep).toHaveBeenCalledWith({ runId: "run-1", contextId: "ctx-1", flowSha256: FLOW, taskId: "task-1", conversation: SECRET });
    const taken = await POST(request("POST"));
    expect(await taken.json()).toEqual({ outcome: "found", conversation: SECRET });
    expect(taken.headers.get("cache-control")).toBe("no-store");
    expect(h.take).toHaveBeenCalledWith({ runId: "run-1", contextId: "ctx-1", flowSha256: FLOW });
  });

  it.each([
    ["no bridge token", { "x-cinatra-bridge-token": null }, 401, "unauthorized"],
    ["another bridge token", { "x-cinatra-bridge-token": "bridgf" }, 401, "unauthorized"],
    ["no run token", { "x-cinatra-run-token": null }, 403, "run_token_absent"],
    ["an unknown run token", { "x-cinatra-run-token": "token-run-9" }, 403, "run_token_unresolvable"],
    ["another run's conversation", { "x-cinatra-a2a-context-id": "ctx-2" }, 403, "run_mismatch"],
    ["no conversation id", { "x-cinatra-a2a-context-id": null }, 403, "run_mismatch"],
    ["no flow digest", { "x-cinatra-flow-sha256": null }, 400, "flow_sha256_invalid"],
  ] as const)("refuses %s, for both", async (_name, over, status, error) => {
    for (const response of [await PUT(request("PUT", over)), await POST(request("POST", over))]) {
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error });
    }
    expect(h.keep).not.toHaveBeenCalled();
    expect(h.take).not.toHaveBeenCalled();
  });

  it("refuses an empty body, one over the limit, a missing task and a run that does not wait", async () => {
    const limit = 4 * 1024 * 1024;
    expect((await PUT(request("PUT", {}, ""))).status).toBe(413);
    expect((await PUT(request("PUT", {}, "x".repeat(limit + 1)))).status).toBe(413);
    expect((await PUT(request("PUT", { "x-cinatra-a2a-task-id": null }))).status).toBe(400);
    expect(h.keep).not.toHaveBeenCalled();
    expect((await PUT(request("PUT", {}, "x".repeat(limit)))).status).toBe(204);
    h.keep.mockResolvedValue(false);
    expect((await PUT(request("PUT"))).status).toBe(409);
  });

  it("the runtime's size limit is this one", () => {
    const runtime = readFileSync("docker/wayflow/waiting_conversation.py", "utf8");
    const route = readFileSync("src/app/api/agents/waiting-conversation/route.ts", "utf8");
    expect(runtime).toContain("MAX_BYTES = 4 * 1024 * 1024\n");
    expect(route).toContain("MAX_BYTES = 4 * 1024 * 1024;\n");
  });

  it("a failure names its kind only", async () => {
    h.keep.mockRejectedValue(new Error(`Failed query, params: ${SECRET}`));
    h.take.mockRejectedValue(new Error(`Failed query, params: ${SECRET}`));
    for (const response of [await PUT(request("PUT")), await POST(request("POST"))]) {
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "unavailable" });
    }
    expect(logged).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(logged!.mock.calls)).not.toContain(SECRET);
  });

  it("the sign-in guard lets the runtime, which has no session, reach this path and nothing below it", async () => {
    const ask = async (pathname: string) =>
      (await guardAppRoute({ nextUrl: { pathname }, url: `http://localhost${pathname}`, cookies: { get: () => undefined }, headers: new Headers() } as unknown as NextRequest)).status;
    expect(await ask("/api/agents/waiting-conversation")).toBe(200);
    expect(await ask("/api/agents/waiting-conversation/delete")).toBe(307);
  });
});
