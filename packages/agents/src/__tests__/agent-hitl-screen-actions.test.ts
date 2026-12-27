import { expect, it, vi } from "vitest";
import { AuthzError } from "@/lib/authz/errors";
import { getAgentHitlScreenStateAction } from "../agent-hitl-screen-actions";

const { session, actor } = vi.hoisted(() => ({ session: vi.fn(), actor: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: session,
  requireAuthSession: session,
  requireActorContext: actor,
}));
vi.mock("../store", () => ({ readAgentRunById: vi.fn() }));
vi.mock("../hitl-context", () => ({ deriveRunHitlContext: vi.fn() }));

const read = () => getAgentHitlScreenStateAction({ runId: "run" });

// Before the fix the failed read is answered as no screen.
// red-first-expect: promise resolved
it("distinguishes a missing session from a failed session read", async () => {
  actor.mockClear();
  const error = new Error("session unavailable");
  session.mockResolvedValueOnce(null).mockRejectedValueOnce(error);
  await expect(read()).resolves.toEqual({ state: "none" });
  await expect(read()).rejects.toBe(error);
  expect(actor).not.toHaveBeenCalled();
});

it("hides an actor refusal and propagates an actor read failure", async () => {
  session.mockResolvedValue({ user: { id: "reader" } });
  const error = new Error("actor unavailable");
  actor.mockRejectedValueOnce(new AuthzError({ statusCode: 403, reason: "forbidden" }))
    .mockRejectedValueOnce(error);
  await expect(read()).resolves.toEqual({ state: "none" });
  await expect(read()).rejects.toBe(error);
});
