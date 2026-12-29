// cinatra#6427 — what the save of the proposal limits answers, and when the page is refreshed.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ write: vi.fn(), revalidate: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: h.revalidate }));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(async () => ({ user: { id: "user-admin" }, session: { activeOrganizationId: "org-quarry" } })),
}));

// Set and loaded for each test: before the change there is no such action, and no such entry of the package.
// red-first-expect: "./agent-creation-limits" is not exported
const save = async () => {
  vi.doMock("@cinatra-ai/agents/agent-creation-limits", () => ({
    AGENT_CREATION_LIMIT_KEYS: ["maxOpenProposalsPerAuthor"],
    writeAgentCreationLimits: h.write,
  }));
  const form = new FormData();
  form.set("maxOpenProposalsPerAuthor", "7");
  return (await import("../actions")).saveAgentProposalLimitsAction(form);
};

describe("the save of the proposal limits", () => {
  beforeEach(() => {
    h.write.mockReset();
    h.revalidate.mockReset();
  });

  it("a kept save refreshes the page", async () => {
    h.write.mockResolvedValue({ ok: true, limits: {} });
    expect(await save()).toEqual({ ok: true });
    expect(h.write).toHaveBeenCalledWith({ orgId: "org-quarry", actorUserId: "user-admin", values: { maxOpenProposalsPerAuthor: "7" } });
    expect(h.revalidate).toHaveBeenCalledTimes(1);
  });

  // While the database stays away the refreshed page has no form, so the typed values would be gone.
  it.each([
    ["is refused", { ok: false, error: "Nothing was saved: a reason." }],
    ["has no known end", { ok: false, unknown: true }],
  ])("a save that %s answers so and leaves the page as it is", async (_what, answer) => {
    h.write.mockResolvedValue(answer);
    expect(await save()).toEqual(answer);
    expect(h.revalidate).not.toHaveBeenCalled();
  });
});
