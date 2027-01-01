// A profile page asks for the chats of its viewer only (cinatra#7807).
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const OWNER = "person-1";
const mocks = vi.hoisted(() => ({ viewer: "", list: vi.fn() }));

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("next/link", () => ({
  default: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => ({
    user: { id: mocks.viewer },
    session: { activeOrganizationId: "org-1" },
  }),
}));
vi.mock("@/lib/better-auth-db", () => {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => [{ id: "person-1", name: "Ada", email: "ada@example.com" }],
  };
  return { betterAuthDb: { select: () => chain }, betterAuthUsers: { id: "id" } };
});
// The synchronous store lists nothing: the list is an awaited read (cinatra#9008).
vi.mock("@/lib/assistant-thread-store", () => ({ listAssistantThreadSummariesForOwnerInOrg: () => [] }));
vi.mock("@/lib/assistant-thread-snapshot", () => ({ listAssistantThreadSummariesForOwnerInOrg: mocks.list }));
vi.mock("@/components/layout/main", () => ({
  Main: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/components/page-content", () => ({
  PageContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/components/page-header", () => ({ PageHeader: () => null }));

import UserProfilePage from "../page";

async function shown() {
  const html = renderToStaticMarkup(
    await UserProfilePage({ params: Promise.resolve({ userId: OWNER }) }),
  );
  return ["Recent Conversations", "First chat", "Second chat"].filter((t) => html.includes(t));
}

beforeEach(() => {
  mocks.list.mockReset().mockResolvedValue(
    ["First chat", "Second chat"].map((title) => ({ id: title, title, updatedAt: "2026-12-27" })),
  );
});

describe("the conversations on a profile page", () => {
  it("are listed on the person's own profile", async () => {
    mocks.viewer = OWNER;
    expect(await shown()).toEqual(["Recent Conversations", "First chat", "Second chat"]);
    expect(mocks.list).toHaveBeenCalledExactlyOnceWith("org-1", OWNER, 5);
  });

  it("are not asked for on the profile of another person, and the box is not drawn", async () => {
    mocks.viewer = "person-2";
    expect(await shown()).toEqual([]);
    expect(mocks.list).not.toHaveBeenCalled();
  });
});
