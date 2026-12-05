import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthzError } from "@/lib/authz";

// ---------------------------------------------------------------------------
// cinatra#5650 — the run's A2UI frames reach the browser through the run
// stream, as the NAMED SSE event `a2ui` on the same `id:` cursor, behind the
// same per-run access check as the AG-UI events. The AG-UI frames keep their
// exact bytes. These tests read the SSE bytes the route writes.
// ---------------------------------------------------------------------------

const requireAuthSession = vi.fn();
const isPlatformAdmin = vi.fn();
const readAgentRunById = vi.fn();
const subscribeToAgUiEventsWithId = vi.fn();

vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: () => requireAuthSession(),
  isPlatformAdmin: (s: unknown) => isPlatformAdmin(s),
}));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: (...a: unknown[]) => readAgentRunById(...a),
  deriveRecommendationHoldSnapshot: async () => ({ status: "unknown" }),
  readRecommendationHoldFromEvent: () => null,
  declaresLifecycleInteraction: () => false,
  buildRecommendationHoldRetirement: () => null,
  recommendationHoldThreadId: (run: { id: string }) => run.id,
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({
  subscribeToAgUiEventsWithId: (...a: unknown[]) => subscribeToAgUiEventsWithId(...a),
}));

import { GET } from "../route";

const RUN = "run-example-org-1";
const surface = `${RUN}:hitl:task-1`;
const createFrame = {
  version: "v0.9",
  createSurface: { surfaceId: surface, catalogId: "cinatra-default" },
};
const dataFrame = {
  version: "v0.9",
  updateDataModel: { surfaceId: surface, path: "/", value: { title: "Example" } },
};

function ctx(runId: string) {
  return { params: Promise.resolve({ runId }) };
}
function streamReq(headers?: Record<string, string>): Request {
  return new Request(`https://app.test/api/agents/runs/${RUN}/stream`, { headers });
}
async function readAll(res: Response): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    raw += decoder.decode(value, { stream: true });
  }
  return raw;
}

describe("GET /api/agents/runs/[runId]/stream — A2UI frames (cinatra#5650)", () => {
  beforeEach(() => {
    isPlatformAdmin.mockReturnValue(false);
    requireAuthSession.mockResolvedValue({
      user: { id: "user-self" },
      session: { activeOrganizationId: "org-1" },
    });
    readAgentRunById.mockResolvedValue({ id: RUN, status: "running" });
    subscribeToAgUiEventsWithId.mockImplementation(async function* () {
      yield { id: "1-0", event: { type: "RUN_STARTED", threadId: "t", runId: RUN } };
      yield { id: "2-0", a2ui: createFrame };
      yield { id: "3-0", event: { type: "INTERRUPT", reviewTaskId: "task-1" } };
      yield { id: "4-0", a2ui: dataFrame };
    });
  });
  afterEach(() => vi.clearAllMocks());

  it("writes A2UI frames as named `a2ui` events with their ids, AG-UI frames unchanged, in order", async () => {
    const raw = await readAll(await GET(streamReq(), ctx(RUN)));
    expect(raw).toBe(
      `id: 1-0\ndata: ${JSON.stringify({ type: "RUN_STARTED", threadId: "t", runId: RUN })}\n\n` +
        `id: 2-0\nevent: a2ui\ndata: ${JSON.stringify(createFrame)}\n\n` +
        `id: 3-0\ndata: ${JSON.stringify({ type: "INTERRUPT", reviewTaskId: "task-1" })}\n\n` +
        `id: 4-0\nevent: a2ui\ndata: ${JSON.stringify(dataFrame)}\n\n`,
    );
    expect(subscribeToAgUiEventsWithId).toHaveBeenCalledWith(
      RUN,
      expect.objectContaining({ includeA2Ui: true }),
    );
  });

  it("asks the log for the frames after Last-Event-ID, A2UI included", async () => {
    await readAll(await GET(streamReq({ "last-event-id": "2-0" }), ctx(RUN)));
    expect(subscribeToAgUiEventsWithId).toHaveBeenCalledWith(
      RUN,
      expect.objectContaining({ fromId: "2-0", includeA2Ui: true }),
    );
  });

  it.each([
    [403, "forbidden"],
    [404, "hidden"],
  ] as const)("a caller without access (%i) gets no frame at all", async (statusCode, reason) => {
    readAgentRunById.mockRejectedValue(
      new AuthzError({ statusCode, reason, message: "Run access denied." }),
    );
    const res = await GET(streamReq(), ctx(RUN));
    expect(res.status).toBe(statusCode);
    expect(await res.text()).not.toContain("a2ui");
    expect(subscribeToAgUiEventsWithId).not.toHaveBeenCalled();
  });

  it("reads only the authorized run's log", async () => {
    await readAll(await GET(streamReq(), ctx(RUN)));
    expect(readAgentRunById.mock.calls[0][0]).toBe(RUN);
    expect(subscribeToAgUiEventsWithId.mock.calls.map((call) => call[0])).toEqual([RUN]);
  });
});
