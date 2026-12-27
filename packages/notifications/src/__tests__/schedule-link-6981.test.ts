import { expect, it, vi } from "vitest";
import { resolveAgentRunHref } from "../agent-run-href";

vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: async () => ({ templateId: "t", launchScopeAnchor: { v: 1, kind: "project", id: "p" } }),
  readAgentTemplateById: async () => ({ packageName: "@example/brief" }),
}));

it("opens Schedule under the run's project -6981", async () => {
  expect(await resolveAgentRunHref({ runId: "r", step: "schedule" }))
    .toBe("/projects/p/agents/example/brief/r?step=schedule");
});
