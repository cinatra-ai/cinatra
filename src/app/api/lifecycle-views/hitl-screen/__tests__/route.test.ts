import { expect, it, vi } from "vitest";
import { AuthzError } from "@/lib/authz/errors";
import { POST } from "../route";

const readRun = vi.fn();
const readScreen = vi.fn();
vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentRunById: () => readRun(),
}));
vi.mock("@cinatra-ai/agents/agent-hitl-screen-core", () => ({
  agentHitlScreenStateForRun: () => readScreen(),
}));
vi.mock("@/lib/lifecycle/widget-lifecycle-actor", () => ({
  WIDGET_HITL_SCREEN_READ_GRANT: {},
}));
vi.mock("@/lib/lifecycle/recommendation-hold-widget-branch", () => ({
  resolveWidgetRecommendationCaller: async () => ({ actorCtx: {}, claims: {} }),
  widgetSessionOwnsRun: () => true,
}));

function read() {
  return POST(new Request("https://app.example/api/lifecycle-views/hitl-screen", {
    method: "POST",
    body: JSON.stringify({ runId: "private-run" }),
  }));
}

it.each(["run", "screen"])("returns a neutral 500 for a failed %s read and hides refusals", async (step) => {
  readRun.mockResolvedValue({ id: "private-run" });
  const failing = step === "run" ? readRun : readScreen;
  failing.mockRejectedValueOnce(new Error("private-run unavailable"));
  const failure = await read();
  expect(failure.status).toBe(500);
  expect(failure.headers.get("Cache-Control")).toBe("no-store");
  expect(await failure.json()).toEqual({ error: "Internal server error" });

  failing.mockRejectedValueOnce(new AuthzError({ statusCode: 403, reason: "forbidden" }));
  const refusal = await read();
  expect(refusal.status).toBe(200);
  expect(await refusal.json()).toEqual({ state: "none" });
});
