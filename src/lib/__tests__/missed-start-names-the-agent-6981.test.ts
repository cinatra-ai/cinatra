import { beforeEach, expect, it, vi } from "vitest";

const readAgentRunById = vi.fn();
const readAgentTemplateById = vi.fn();
const createNotificationForUserAsync = vi.fn(async () => ({ id: "notice-1" }));

vi.mock("@/lib/notifications-host", () => ({}));
vi.mock("@/lib/assistant-thread-store", () => ({ findChatConversationPathForAgentRun: vi.fn() }));
vi.mock("@cinatra-ai/agents", () => ({ readAgentRunById, readAgentTemplateById }));
vi.mock("@cinatra-ai/notifications/server", () => ({
  createNotificationForUserAsync,
  resolveAgentRunHref: async () => "/agents/acme/sales/run-1/trigger",
}));

import { runWaitNotifier } from "@/lib/agent-run-wait-notifications";

const RUN = { id: "run-1", runBy: "user-1", templateId: "template-1" };
const missed = async () => {
  await runWaitNotifier.onStartMissed!({
    runId: "run-1", at: "2026-12-27T14:06:00.000Z", reason: "connection", connections: ["LinkedIn"],
  });
  return createNotificationForUserAsync.mock.calls.at(-1) as unknown as [string, { title: string; body: string }];
};

beforeEach(() => {
  vi.clearAllMocks();
  readAgentTemplateById.mockResolvedValue({ name: "Blog LinkedIn Publish Agent" });
});

it("names the agent when the run that did not start has no name of its own (#6981)", async () => {
  readAgentRunById.mockResolvedValue({ ...RUN, title: null });
  const [userId, notice] = await missed();
  expect(userId).toBe("user-1");
  expect(notice.title).toBe('"Blog LinkedIn Publish Agent" did not start');
  expect(notice.body).toBe("Missing connection: LinkedIn.");
  expect(readAgentTemplateById).toHaveBeenCalledWith("template-1");
});

// red-first-pin: names the run by its own name first (#6981)
it("names the run by its own name first (#6981)", async () => {
  readAgentRunById.mockResolvedValue({ ...RUN, title: "Weekly blog post" });
  expect((await missed())[1].title).toBe('"Weekly blog post" did not start');
});

// red-first-pin: still tells the person when the agent can't be read (#6981)
it("still tells the person when the agent can't be read (#6981)", async () => {
  readAgentRunById.mockResolvedValue({ ...RUN, title: null });
  readAgentTemplateById.mockRejectedValue(new Error("no database"));
  expect((await missed())[1].title).toBe("A run did not start");
});
