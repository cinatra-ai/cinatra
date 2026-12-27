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
const subscribeToRunStreamWithId = vi.fn();

vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: () => requireAuthSession(),
  isPlatformAdmin: (s: unknown) => isPlatformAdmin(s),
  resolveActorGrantsForUserInOrg: async () => ({ projectGrants: [], teamIds: [], orgRole: "member" as const }),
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
  subscribeToRunStreamWithId: (...a: unknown[]) => subscribeToRunStreamWithId(...a),
}));

import { GET } from "../route";

const RUN = "run-example-org-1";
const surface = `${RUN}:hitl:task-1`;
const createMessage = {
  version: "v0.9",
  createSurface: { surfaceId: surface, catalogId: "cinatra-default" },
};
const dataMessage = {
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
    subscribeToRunStreamWithId.mockImplementation(async function* () {
      yield { id: "1-0", event: { type: "RUN_STARTED", threadId: "t", runId: RUN } };
      yield { id: "2-0", a2ui: { kind: "createSurface", surfaceId: surface, message: createMessage } };
      yield { id: "3-0", event: { type: "INTERRUPT", reviewTaskId: "task-1" } };
      yield { id: "4-0", a2ui: { kind: "updateDataModel", surfaceId: surface, message: dataMessage } };
    });
  });
  afterEach(() => vi.clearAllMocks());

  it("writes each A2UI frame's message, as published, as a named `a2ui` event with its id; AG-UI frames unchanged, in order", async () => {
    const raw = await readAll(await GET(streamReq(), ctx(RUN)));
    expect(raw).toBe(
      `id: 1-0\ndata: ${JSON.stringify({ type: "RUN_STARTED", threadId: "t", runId: RUN })}\n\n` +
        `id: 2-0\nevent: a2ui\ndata: ${JSON.stringify(createMessage)}\n\n` +
        `id: 3-0\ndata: ${JSON.stringify({ type: "INTERRUPT", reviewTaskId: "task-1" })}\n\n` +
        `id: 4-0\nevent: a2ui\ndata: ${JSON.stringify(dataMessage)}\n\n`,
    );
    expect(subscribeToRunStreamWithId).toHaveBeenCalledWith(
      RUN,
      expect.anything(),
    );
  });

  it("asks the run stream (A2UI frames included) for the items after Last-Event-ID", async () => {
    await readAll(await GET(streamReq({ "last-event-id": "2-0" }), ctx(RUN)));
    expect(subscribeToRunStreamWithId).toHaveBeenCalledWith(
      RUN,
      expect.objectContaining({ fromId: "2-0" }),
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
    expect(subscribeToRunStreamWithId).not.toHaveBeenCalled();
  });

  it("reads only the authorized run's log", async () => {
    await readAll(await GET(streamReq(), ctx(RUN)));
    expect(readAgentRunById.mock.calls[0][0]).toBe(RUN);
    expect(subscribeToRunStreamWithId.mock.calls.map((call) => call[0])).toEqual([RUN]);
  });
});
