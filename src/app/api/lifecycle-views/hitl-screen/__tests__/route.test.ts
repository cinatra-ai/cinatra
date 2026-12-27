import { beforeEach, expect, it, vi } from "vitest";
import { AuthzError } from "@/lib/authz/errors";
import { POST } from "../route";

let userId: string;
const readScope = vi.fn();
const readRun = vi.fn();
const readScreen = vi.fn();
vi.mock("@cinatra-ai/agents/store", () => ({
  readRunScopeRef: (id: string) => readScope(id),
  readAgentRunById: (...args: unknown[]) => readRun(...args),
}));
vi.mock("@cinatra-ai/agents/hitl-context", () => ({
  deriveRunHitlContext: () => readScreen(),
}));
vi.mock("@/lib/lifecycle/widget-lifecycle-actor", () => ({
  WIDGET_HITL_SCREEN_READ_GRANT: {},
}));
vi.mock("@/lib/lifecycle/recommendation-hold-widget-branch", () => ({
  resolveWidgetRecommendationCaller: async () => ({
    actorCtx: { actor: { userId }, roleHints: {} },
    claims: { userId, orgId: "org" },
  }),
  widgetSessionOwnsRun: (row: typeof run, claims: { userId: string; orgId: string }) =>
    row.runBy === claims.userId && row.orgId === claims.orgId,
}));

const run = { id: "private-run", templateId: "template", runBy: "starter", orgId: "org" };
beforeEach(() => {
  userId = "starter";
  readScope.mockReset().mockResolvedValue(run);
  readRun.mockReset().mockResolvedValue(run);
  readScreen.mockReset().mockResolvedValue(null);
});

function read() {
  return POST(new Request("https://app.example/api/lifecycle-views/hitl-screen", {
    method: "POST",
    body: JSON.stringify({ runId: "private-run" }),
  }));
}

async function response() {
  const result = await read();
  return {
    status: result.status,
    headers: [...result.headers.entries()],
    body: new Uint8Array(await result.arrayBuffer()),
  };
}

async function missingResponse() {
  readScope.mockResolvedValueOnce(null);
  const missing = await response();
  expect(missing.status).toBe(200);
  expect(missing.headers).toContainEqual(["cache-control", "no-store"]);
  expect(missing.body).toEqual(new TextEncoder().encode('{"state":"none"}'));
  return missing;
}

it("skips malformed inputParams for a foreign reader and reports the error to the starter", async () => {
  userId = "other";
  const missing = await missingResponse();
  const row = { ...run, inputParams: "not JSON" };
  readRun.mockImplementation(async () => ({ ...row, inputParams: JSON.parse(row.inputParams) }));
  expect(await response()).toStrictEqual(missing);
  expect(readScope.mock.calls).toEqual([[run.id], [run.id]]);
  expect(readRun).not.toHaveBeenCalled();

  userId = "starter";
  const failure = await read();
  expect(readRun.mock.calls).toEqual([[run.id, { userId }, {}]]);
  expect(failure.status).toBe(500);
  expect(failure.headers.get("Cache-Control")).toBe("no-store");
  expect(await failure.json()).toEqual({ error: "Internal server error" });
});

it.each(["starter", "other"])("hides failed ownership reads from %s", async (reader) => {
  userId = reader;
  const missing = await missingResponse();
  readScope.mockRejectedValueOnce(new Error("scope unavailable"));
  expect(await response()).toStrictEqual(missing);
  expect(readScope.mock.calls).toEqual([[run.id], [run.id]]);
  expect(readRun).not.toHaveBeenCalled();
});

it("checks widget ownership again on the full row", async () => {
  const missing = await missingResponse();
  readRun.mockResolvedValueOnce({ ...run, orgId: "other" });
  expect(await response()).toStrictEqual(missing);
  expect(readRun).toHaveBeenCalledOnce();
  expect(readScreen).not.toHaveBeenCalled();
});

it.each(["run", "screen"])("returns a neutral 500 for a failed %s read and hides refusals", async (step) => {
  const failing = step === "run" ? readRun : readScreen;
  failing.mockRejectedValueOnce(new Error("private-run unavailable"));
  const failure = await read();
  if (step === "run") {
    expect(readRun.mock.calls).toEqual([[run.id, { userId: "starter" }, {}]]);
  }
  expect(failure.status).toBe(500);
  expect(failure.headers.get("Cache-Control")).toBe("no-store");
  expect(await failure.json()).toEqual({ error: "Internal server error" });

  failing.mockRejectedValueOnce(new AuthzError({ statusCode: 403, reason: "forbidden" }));
  const refusal = await read();
  expect(refusal.status).toBe(200);
  expect(await refusal.json()).toEqual({ state: "none" });
});
