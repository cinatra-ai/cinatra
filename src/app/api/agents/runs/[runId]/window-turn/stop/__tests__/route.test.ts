// Who may stop an answer in the box under a run (cinatra#7836). The route, the
// access check of the box and the stop are real; the rights are stated here.
import { beforeEach, describe, expect, it, vi } from "vitest";

const enforceRunAccess = vi.fn<(run: unknown, actor: unknown, op: string) => Promise<void>>();
let session: unknown;
vi.mock("@cinatra-ai/agents/auth-policy", () => ({
  enforceRunAccess: (run: unknown, actor: unknown, op: string) => enforceRunAccess(run, actor, op),
  resolveEffectivePolicy: () => ({}),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentRunById: async (id: string) => (["run-1", "run-2"].includes(id) ? { id, templateId: "t-1", orgId: "org-1" } : null),
  readAgentTemplateById: async () => ({ id: "t-1" }),
  readRunCoOwners: async () => [],
}));
vi.mock("@cinatra-ai/agents/run-window-conversation-store", () => ({}));
vi.mock("@/lib/auth-session", () => ({ getAuthSession: async () => session }));
vi.mock("@/lib/authz/build-actor-context", () => ({ actorFromSession: () => ({ userId: "u-1" }) }));
vi.mock("@/lib/lifecycle/bound-turn-actor", () => ({ resolveBoundTurnActor: async () => ({ roleHints: {} }) }));

// Loaded here, so a missing route is a failed test and not a file that does not load.
const { POST } = (await import("../route").catch(() => ({}))) as typeof import("../route");
const { openTurnStop } = (await import("@/lib/assistant-runtime/turn-stop").catch(() => ({}))) as
  typeof import("@/lib/assistant-runtime/turn-stop");

const press = (runId: string, body: unknown): Promise<Response> => {
  expect(POST, "the route exists").toBeTypeOf("function");
  return POST(new Request("http://localhost/stop", { method: "POST", body: JSON.stringify(body) }), {
    params: Promise.resolve({ runId }),
  });
};

/** Press the stop in a box that the person may write in; says whether an answer was running. */
const stops = async (runId: string, turnKey: string) => {
  const reply = await press(runId, { turnKey });
  expect(reply.status).toBe(200);
  return ((await reply.json()) as { stopped: boolean }).stopped;
};

describe("POST /api/agents/runs/<runId>/window-turn/stop", () => {
  let answer: { signal: AbortSignal; close(): void };
  beforeEach(() => {
    session = { user: { id: "u-1" }, session: { activeOrganizationId: "org-1" } };
    enforceRunAccess.mockReset().mockImplementation(async () => {});
    answer?.close();
    answer = openTurnStop?.("run-window:run-1:message-key-1");
  });

  it("stops the answer for a person who can write in the box", async () => {
    expect(await stops("run-1", "message-key-1")).toBe(true);
    expect(enforceRunAccess.mock.calls[0]![2]).toBe("respondToHitl");
    expect(answer.signal.aborted).toBe(true);
  });

  it("a message sent twice: the end of one answer leaves the stop of the other", async () => {
    const second = openTurnStop("run-window:run-1:message-key-1");
    answer.close();
    answer.close();
    expect(await stops("run-1", "message-key-1")).toBe(true);
    expect(second.signal.aborted).toBe(true);
    // With both ended, the name is free again.
    second.close();
    answer = openTurnStop("run-window:run-1:message-key-1");
    expect(answer.signal.aborted).toBe(false);
  });

  it("does not stop it for a person who cannot write there, nor without a sign-in", async () => {
    enforceRunAccess.mockImplementation(async () => { throw new Error("denied"); });
    expect((await press("run-1", { turnKey: "message-key-1" })).status).toBe(404);
    session = null;
    expect((await press("run-1", { turnKey: "message-key-1" })).status).toBe(404);
    expect(answer.signal.aborted).toBe(false);
  });

  it("does not stop the answer of another run or another message", async () => {
    // Both runs are open to the person, and both have a message of the same name.
    const other = openTurnStop("run-window:run-2:message-key-1");
    const next = openTurnStop("run-window:run-1:message-key-2");
    expect(await stops("run-2", "message-key-1")).toBe(true);
    expect([other, next, answer].map((turn) => turn.signal.aborted)).toEqual([true, false, false]);
    expect(await stops("run-1", "message-key-2")).toBe(true);
    expect([other, next, answer].map((turn) => turn.signal.aborted)).toEqual([true, true, false]);
    other.close();
    next.close();
    expect((await press("run-3", { turnKey: "message-key-1" })).status).toBe(404);
  });

  it("says when no answer to the message is running", async () => {
    expect(await stops("run-1", "message-key-9")).toBe(false);
    answer.close();
    expect(await stops("run-1", "message-key-1")).toBe(false);
  });

  it("refuses a body without a usable name", async () => {
    for (const body of [null, {}, { turnKey: 7 }, { turnKey: "a:b/c d e f" }]) {
      expect((await press("run-1", body)).status).toBe(400);
    }
  });
});
