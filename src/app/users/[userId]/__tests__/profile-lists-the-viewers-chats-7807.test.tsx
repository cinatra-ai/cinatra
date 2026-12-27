// The profile page lists the chats its viewer may use (cinatra#7807).
//
// The page asks the chat's own check, so only the row the check reads is a
// stand-in here; the check itself is the real one.
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const OWNER = "person-1";
const mocks = vi.hoisted(() => ({ viewer: "", admin: false }));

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
  isPlatformAdmin: () => mocks.admin,
}));
vi.mock("@/lib/better-auth-db", () => {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => [{ id: "person-1", name: "Ada", email: "ada@example.com" }],
  };
  return { betterAuthDb: { select: () => chain }, betterAuthUsers: { id: "id" } };
});
vi.mock("@/lib/assistant-thread-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant-thread-store")>()),
  listAssistantThreadSummariesForOwnerInOrg: (_org: string, ownerUserId: string) =>
    ["First chat", "Second chat"].map((title) => ({
      id: title,
      title,
      ownerUserId,
      teamId: null,
      updatedAt: "2026-12-27",
    })),
}));
vi.mock("@/lib/chat-thread-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-thread-store")>()),
  loadChatThreadForActorAccess: () => ({
    ownerUserId: "person-1",
    teamId: null,
    isActorTeamMember: false,
  }),
}));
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
  mocks.admin = false;
});

describe("the conversations on a profile page", () => {
  it("are listed on the person's own profile", async () => {
    mocks.viewer = OWNER;
    expect(await shown()).toEqual(["Recent Conversations", "First chat", "Second chat"]);
  });

  it.each([
    ["a member", false],
    ["a platform admin", true],
  ])("leave out the personal chats of another person for %s, and the box with them", async (_who, admin) => {
    mocks.viewer = "person-2";
    mocks.admin = admin;
    expect(await shown()).toEqual([]);
  });
});
