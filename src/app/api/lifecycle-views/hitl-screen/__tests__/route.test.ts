import { beforeEach, expect, it, vi } from "vitest";
import { AuthzError } from "@/lib/authz/errors";
import { POST } from "../route";

const readRun = vi.fn();
const readScreen = vi.fn();
vi.mock("@cinatra-ai/agents/store", () => ({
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
    actorCtx: { actor: { userId: "starter" }, roleHints: {} },
    claims: { userId: "starter", orgId: "org" },
  }),
  widgetSessionOwnsRun: (row: typeof run, claims: { userId: string; orgId: string }) =>
    row.runBy === claims.userId && row.orgId === claims.orgId,
}));

const run = { id: "private-run", runBy: "starter", orgId: "org" };
beforeEach(() => {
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
    body: await result.json(),
    cache: result.headers.get("Cache-Control"),
  };
}

it("answers like a missing run for a foreign run without checking access", async () => {
  readRun.mockResolvedValueOnce(null);
  const missing = await response();
  expect(missing).toEqual({ status: 200, body: { state: "none" }, cache: "no-store" });
  readRun.mockClear().mockImplementation(async (_, actor) => {
    if (actor) throw new Error("access unavailable");
    return { ...run, runBy: "other" };
  });
  expect(await response()).toEqual(missing);
  expect(readRun.mock.calls).toEqual([[run.id]]);
  readRun.mockResolvedValueOnce(run).mockRejectedValueOnce(
    new AuthzError({ statusCode: 403, reason: "forbidden" }),
  );
  expect(await response()).toEqual(missing);
});

it.each(["starter", "other"])("reports a failed row read before checking access for %s", async (runBy) => {
  readRun.mockImplementation(async (_, actor) => {
    if (!actor) throw new Error("row unavailable");
    return { ...run, runBy };
  });
  expect(await response()).toEqual({
    status: 500, body: { error: "Internal server error" }, cache: "no-store",
  });
  expect(readRun.mock.calls).toEqual([[run.id]]);
});

it.each(["run", "screen"])("returns a neutral 500 for a failed %s read and hides refusals", async (step) => {
  const failing = step === "run" ? readRun : readScreen;
  if (step === "run") readRun.mockResolvedValueOnce(run);
  failing.mockRejectedValueOnce(new Error("private-run unavailable"));
  const failure = await read();
  if (step === "run") {
    expect(readRun.mock.calls).toEqual([[run.id], [run.id, { userId: "starter" }, {}]]);
  }
  expect(failure.status).toBe(500);
  expect(failure.headers.get("Cache-Control")).toBe("no-store");
  expect(await failure.json()).toEqual({ error: "Internal server error" });

  if (step === "run") readRun.mockResolvedValueOnce(run);
  failing.mockRejectedValueOnce(new AuthzError({ statusCode: 403, reason: "forbidden" }));
  const refusal = await read();
  expect(refusal.status).toBe(200);
  expect(await refusal.json()).toEqual({ state: "none" });
});
