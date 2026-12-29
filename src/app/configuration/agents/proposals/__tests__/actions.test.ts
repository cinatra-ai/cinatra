// cinatra#6427 — what the save of the proposal limits answers, and when it refreshes the page.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ write: vi.fn(), refresh: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: h.refresh }));
const PAGE = "/configuration/agents/proposals";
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
    h.refresh.mockReset();
  });

  it("hands over the typed values, for the administrator who saves", async () => {
    h.write.mockResolvedValue({ ok: true, limits: {} });
    await save();
    expect(h.write).toHaveBeenCalledWith({ orgId: "org-quarry", actorUserId: "user-admin", values: { maxOpenProposalsPerAuthor: "7" } });
  });

  // Not refreshed, the browser's Back shows the old limits, and the next save writes them back.
  it.each([
    ["is kept", { ok: true, limits: {} }, { ok: true }, [[PAGE]]],
    ["has no known end", { ok: false, unknown: true }, { ok: false, unknown: true }, [[PAGE]]],
    ["is refused", { ok: false, error: "Nothing was saved: a reason." }, { ok: false, error: "Nothing was saved: a reason." }, []],
  ])("a save that %s answers so and refreshes this page only when the limits can be new", async (_what, written, answer, refreshed) => {
    h.write.mockResolvedValue(written);
    expect(await save()).toEqual(answer);
    expect(h.refresh.mock.calls).toEqual(refreshed);
  });
});
