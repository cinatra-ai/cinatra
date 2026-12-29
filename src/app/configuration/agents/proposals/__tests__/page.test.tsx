// cinatra#6427 — the administrator's page for the limits on agent proposals.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const read = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(async () => ({ user: { id: "user-admin" }, session: { activeOrganizationId: "org-quarry" } })),
}));
vi.mock("@/context/notification-context", () => ({ useNotify: () => ({ addNotification: vi.fn() }) }));
vi.mock("@/components/page-header", () => ({ PageHeader: ({ title }: { title: string }) => <h1>{title}</h1> }));

const values = (n: number) => ({
  maxOpenProposalsPerAuthor: n,
  maxOpenProposalsPerOrganization: n + 1,
  maxReviewsPerAuthorPerWindow: n + 2,
  reviewWindowMinutes: n + 3,
});

// Set and loaded for each test: before the change there is no such page, and no such entry of the package.
// red-first-expect: "./agent-creation-limits" is not exported
const html = async () => {
  vi.doMock("@cinatra-ai/agents/agent-creation-limits", () => ({
    AGENT_CREATION_LIMIT_KEYS: [
      "maxOpenProposalsPerAuthor",
      "maxOpenProposalsPerOrganization",
      "maxReviewsPerAuthorPerWindow",
      "reviewWindowMinutes",
    ],
    AGENT_CREATION_LIMIT_LABELS: {
      maxOpenProposalsPerAuthor: "Label one",
      maxOpenProposalsPerOrganization: "Label two",
      maxReviewsPerAuthorPerWindow: "Label three",
      reviewWindowMinutes: "Label four",
    },
    readAgentCreationLimitsOverview: read,
    writeAgentCreationLimits: vi.fn(),
  }));
  return renderToStaticMarkup(await (await import("../page")).default());
};

describe("the page of the proposal limits", () => {
  beforeEach(() => read.mockReset());

  it("shows the stored limits in the form, and the open proposals of the organization", async () => {
    read.mockReturnValue({ limits: values(61), defaults: values(5), ceilings: values(9000), use: { openInOrganization: 17, mostOpenByOneAuthor: 13 } });
    const out = await html();
    expect(read).toHaveBeenCalledWith("org-quarry");
    for (const value of [61, 62, 63, 64]) expect(out).toContain(`value="${value}"`);
    for (const label of ["one", "two", "three", "four"]) expect(out).toContain(`Label ${label}</label>`);
    expect(out).toContain("In use now: 13 by the person with the most.");
    expect(out).toContain("In use now: 17.");
    expect(out).toContain("Save limits");
  });

  it("limits that cannot be read: it says so, shows no value and offers no save", async () => {
    read.mockReturnValue(null);
    const out = await html();
    expect(out).toContain("The stored limits could not be read.");
    expect(out).not.toMatch(/<form|<input|<button|Save limits/);
  });
});
