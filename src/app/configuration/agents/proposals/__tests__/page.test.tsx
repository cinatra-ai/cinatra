// @vitest-environment jsdom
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

  it("shows the stored limits in the form, each with its meaning, default and highest value", async () => {
    read.mockReturnValue({ limits: values(61), defaults: values(5), ceilings: values(9000) });
    const out = await html();
    const page = new DOMParser().parseFromString(out, "text/html");
    const fields = [...page.querySelectorAll<HTMLLabelElement>("form label")].map((label) => {
      const field = page.getElementById(label.htmlFor) as HTMLInputElement;
      return [label.textContent, field.name, field.value, field.max];
    });
    expect(fields).toEqual([
      ["Label one", "maxOpenProposalsPerAuthor", "61", "9000"],
      ["Label two", "maxOpenProposalsPerOrganization", "62", "9001"],
      ["Label three", "maxReviewsPerAuthorPerWindow", "63", "9002"],
      ["Label four", "reviewWindowMinutes", "64", "9003"],
    ]);
    for (const sentence of [
      "The most one person may have waiting for a decision. Default 5, at most 9000.",
      "The most the organization may have waiting for a decision. Default 6, at most 9001.",
      "The most creation reviews one person may run in the review window; each proposal and each edit runs one. Default 7, at most 9002.",
      "The time over which creation reviews are counted. 1440 minutes is one day. Default 8, at most 9003.",
    ]) expect(out).toContain(`>${sentence}<`);
    expect(out).toContain("Save limits");
  });

  it("limits that cannot be read: it says so, shows no value and offers no save", async () => {
    read.mockReturnValue(null);
    const out = await html();
    expect(out).toContain("The stored limits could not be read.");
    expect(out).not.toMatch(/<form|<input|<button|Save limits/);
  });
});
