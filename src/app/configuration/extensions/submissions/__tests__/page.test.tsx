// @vitest-environment jsdom
/**
 * The page Submissions (cinatra#8895): every open submission of every kind that
 * can be built in the chat, with a filter by kind that stands in the address.
 * The stores and the session are doubles; the page, its reader, its filter and
 * the names it shows are the real ones.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import SubmissionsPage from "../page";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  usePathname: () => "/configuration/extensions/submissions",
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string } & React.AnchorHTMLAttributes<HTMLAnchorElement>) =>
    React.createElement("a", { href, ...rest }, children),
}));

const requireAdminSession = vi.fn();
vi.mock("@/lib/auth-session", () => ({ requireAdminSession: () => requireAdminSession() }));

const listAgentCreationRequests = vi.fn();
vi.mock("@/lib/agent-creation-requests-store", () => ({
  listAgentCreationRequests: (input: unknown) => listAgentCreationRequests(input),
}));
const listExtensionCreationRequests = vi.fn();
vi.mock("@/lib/extension-creation-request-store", async (original) => ({
  ...(await original<typeof import("@/lib/extension-creation-request-store")>()),
  listExtensionCreationRequests: (input: unknown) => listExtensionCreationRequests(input),
}));
vi.mock("@/lib/owner-display-names", () => ({
  ownerNameKey: (level: string, id: string) => `${level}:${id}`,
  readOwnerDisplayNames: async () =>
    new Map([
      ["user:u-maya", "Maya Lindt"],
      ["user:u-jonas", "Jonas Weber"],
      ["user:u-priya", "Priya Nair"],
    ]),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agentRow = {
  id: "req-agent",
  authorId: "u-maya",
  packageSlug: "quote-checker-agent",
  packageName: "@example/quote-checker-agent",
  status: "proposed",
  proposalSnapshot: { oas: { name: "Quote Checker" }, packageJson: {} },
  createdAt: "2026-12-28T10:00:00.000Z",
};
const fileRow = (kind: string, id: string, authorId: string, name: string, day: string, manifest: object) => ({
  id,
  kind,
  authorId,
  packageName: name,
  status: "proposed",
  files: [{ path: "package.json", content: JSON.stringify({ name, ...manifest }) }],
  createdAt: `2026-12-${day}T10:00:00.000Z`,
});
const skillRow = fileRow("skill", "req-skill", "u-jonas", "@example/meeting-notes-skill", "29", {
  cinatra: { displayName: "Meeting Notes" },
});
const artifactRow = fileRow("artifact", "req-artifact", "u-priya", "@example/price-list-artifact", "30", {
  displayName: "Price List",
});

let host: HTMLDivElement;
let root: Root;

async function open(query: Record<string, string | string[]> = {}, Page = SubmissionsPage) {
  const tree = await Page({ searchParams: Promise.resolve(query) });
  await act(async () => root.render(tree));
}
const cells = () =>
  [...host.querySelectorAll("tbody tr")].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));
const filterItems = () => [...host.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];
const chosen = () => filterItems().filter((i) => i.getAttribute("aria-checked") === "true").map((i) => i.textContent);

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  requireAdminSession.mockResolvedValue({ user: { id: "admin" }, session: { activeOrganizationId: "org-1" } });
  listAgentCreationRequests.mockReturnValue([agentRow]);
  listExtensionCreationRequests.mockImplementation(async ({ kind }: { kind: string }) => {
    const rows = kind === "skill" ? [skillRow] : kind === "artifact" ? [artifactRow] : [];
    return { rows, total: rows.length };
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.doUnmock("@/lib/submission-kinds");
  vi.resetModules();
});

describe("the page Submissions", () => {
  it("lists the open submissions of every kind, newest first, with name, kind, person and date", async () => {
    await open();
    expect(host.querySelector("h1")?.textContent).toBe("Submissions");
    expect(host.querySelector("header")?.textContent).toContain("Extensions");
    // The spec of this page: the line below the title is never cut.
    expect(host.querySelector("header")?.innerHTML).not.toContain("line-clamp");
    expect([...host.querySelectorAll("th")].map((h) => h.textContent)).toEqual(["Name", "Kind", "Person", "Date"]);
    expect(cells()).toEqual([
      ["Price List", "Artifact", "Priya Nair", "Dec 30, 2026"],
      ["Meeting Notes", "Skill", "Jonas Weber", "Dec 29, 2026"],
      ["Quote Checker", "Agent", "Maya Lindt", "Dec 28, 2026"],
    ]);
    expect(chosen()).toEqual(["All"]);
    expect(listAgentCreationRequests).toHaveBeenCalledWith({
      orgId: "org-1",
      status: "proposed",
      // Without a limit the store leaves out every row after the first 200.
      limit: Number.MAX_SAFE_INTEGER,
    });
    for (const kind of ["skill", "artifact"]) {
      expect(listExtensionCreationRequests).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: "org-1", kind, status: "proposed" }),
      );
    }
  });

  it("links a name only where a screen for that submission exists", async () => {
    await open();
    expect([...host.querySelectorAll("tbody a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Quote Checker", "/configuration/agents/approvals/req-agent"],
    ]);
  });

  it("links the names of a kind from the day the list gives the kind a screen", async () => {
    vi.resetModules();
    vi.doMock("@/lib/submission-kinds", async (original) => {
      const real = await original<typeof import("@/lib/submission-kinds")>();
      return {
        ...real,
        SUBMISSION_KINDS: real.SUBMISSION_KINDS.map((k) => (k.kind === "skill" ? { ...k, screenPath: "/some/screen" } : k)),
      };
    });
    await open({}, (await import("../page")).default);
    expect([...host.querySelectorAll("tbody a")].map((a) => a.getAttribute("href"))).toEqual([
      "/some/screen/req-skill",
      "/configuration/agents/approvals/req-agent",
    ]);
  });

  it("reads the filter from the address", async () => {
    await open({ kind: "skill" });
    expect(chosen()).toEqual(["Skills"]);
    expect(cells().map((c) => c[0])).toEqual(["Meeting Notes"]);
    expect(listAgentCreationRequests).not.toHaveBeenCalled();
  });

  it("shows all submissions for a kind that is not in the list", async () => {
    await open({ kind: "connector" });
    expect(chosen()).toEqual(["All"]);
    expect(cells()).toHaveLength(3);
  });

  it("writes the filter into the address, and All takes it off", async () => {
    await open({ kind: "agent" });
    const click = (label: string) =>
      act(async () => filterItems().find((i) => i.textContent === label)!.click());
    await click("Artifacts");
    expect(push).toHaveBeenLastCalledWith("/configuration/extensions/submissions?kind=artifact");
    await click("All");
    expect(push).toHaveBeenLastCalledWith("/configuration/extensions/submissions");
  });

  it("says so when nothing waits, with the filter still there", async () => {
    listAgentCreationRequests.mockReturnValue([]);
    await open({ kind: "agent" });
    expect(host.querySelector('[data-slot="empty"]')?.textContent).toBe("No submissions waiting.");
    expect(host.querySelector("table")).toBeNull();
    expect(chosen()).toEqual(["Agents"]);
  });

  it("names a submission without a display name by its package slug, and a person who is gone by a dash", async () => {
    const bare = fileRow("skill", "req-bare", "u-gone", "@example/trip-planner", "26", {});
    listExtensionCreationRequests.mockResolvedValue({ rows: [bare], total: 1 });
    await open({ kind: "skill" });
    expect(cells()).toEqual([["Trip Planner", "Skill", "—", "Dec 26, 2026"]]);
  });

  it("reads every page of a kind with more open submissions than one read returns", async () => {
    const many = Array.from({ length: 130 }, (_, i) => ({ ...skillRow, id: `s-${i}` }));
    listExtensionCreationRequests.mockImplementation(
      async ({ kind, limit, offset }: { kind: string; limit: number; offset: number }) =>
        kind === "skill"
          ? { rows: many.slice(offset, offset + Math.min(limit, 100)), total: many.length }
          : { rows: [], total: 0 },
    );
    await open({ kind: "skill" });
    expect(cells()).toHaveLength(130);
  });

  it("a kind that is added to the list has its filter, its rows and its name in the column Kind", async () => {
    vi.resetModules();
    vi.doMock("@/lib/submission-kinds", async (original) => {
      const real = await original<typeof import("@/lib/submission-kinds")>();
      return { ...real, SUBMISSION_KINDS: [...real.SUBMISSION_KINDS, { kind: "gadget", label: "Gadget", plural: "Gadgets", screenPath: null }] };
    });
    const gadget = fileRow("gadget", "req-gadget", "u-maya", "@example/lamp-gadget", "27", {
      cinatra: { displayName: "Lamp" },
    });
    listExtensionCreationRequests.mockImplementation(async ({ kind }: { kind: string }) =>
      kind === "gadget" ? { rows: [gadget], total: 1 } : { rows: [], total: 0 },
    );
    await open({ kind: "gadget" }, (await import("../page")).default);
    expect(filterItems().map((i) => i.textContent)).toEqual(["All", "Agents", "Skills", "Artifacts", "Gadgets"]);
    expect(chosen()).toEqual(["Gadgets"]);
    expect(cells()).toEqual([["Lamp", "Gadget", "Maya Lindt", "Dec 27, 2026"]]);
  });

  it("reads nothing before the admin gate has passed", async () => {
    requireAdminSession.mockRejectedValue(new Error("not an admin"));
    await expect(open()).rejects.toThrow("not an admin");
    expect(listAgentCreationRequests).not.toHaveBeenCalled();
    expect(listExtensionCreationRequests).not.toHaveBeenCalled();
  });
});
