// @vitest-environment jsdom
//
// The run access card reports failed co-owner removals (cinatra#6973).

import "@/components/__tests__/access-picker-jsdom-shims";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const OWNER = "user-owner";
const FRIEND = "user-friend";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: run.refresh, push: vi.fn() }),
}));

const { toast, run } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn() },
  run: { canBeWritten: true, failRead: false, writeAttempted: false, hasFriend: true, refresh: vi.fn() },
}));
vi.mock("sonner", () => ({ toast }));

vi.mock("@/lib/auth-session", () => ({
  getActorContext: async () => ({
    principalType: "HumanUser",
    principalId: OWNER,
    platformRole: "member",
    organizationId: null,
  }),
  requireAuthSession: vi.fn(),
}));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: {}, betterAuthUsers: {} }));
vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  postgresSchema: "cinatra",
}));
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: ({ queries }: { queries: Array<{ text: string }> }) => {
    return queries.map(({ text }) => {
      if (!text.includes('"extension_co_owners"')) return { rows: [] };
      if (text.startsWith("SELECT")) {
        if (run.failRead && run.writeAttempted) throw new Error("internal detail");
        return { rows: run.hasFriend ? [{ user_id: FRIEND }] : [] };
      }
      run.writeAttempted = true;
      if (!run.canBeWritten) throw new Error("internal detail");
      run.hasFriend = !text.startsWith("DELETE");
      return { rows: run.hasFriend ? [{ id: "run-1" }] : [] };
    });
  },
}));

vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentRunById: async () => ({ id: "run-1", runBy: OWNER, templateId: null }),
  readAgentTemplateById: async () => null,
  updateAgentRunAuthPolicy: vi.fn(),
}));

import { ExtensionPermissionsClient } from "@/components/extension-permissions-client";

function drawAccessCard() {
  render(
    <ExtensionPermissionsClient
      kind="agent_run"
      resourceId="run-1"
      canEdit
      initialPolicy={{
        runListVisibility: ["owner"],
        runDataVisibility: ["owner"],
        runExecuteVisibility: ["owner"],
        allowRunSharing: true,
      }}
      owner={{ userId: OWNER, name: "Olive", email: "olive@example.com", image: null }}
      coOwners={[{ userId: FRIEND, name: "Fred", email: "fred@example.com", image: null }]}
      availableScopes={{ orgs: [], projects: [], canGrantWorkspace: false }}
      currentUserId={OWNER}
      allowSharing
    />,
  );
}

/** The message texts a toast call was given (the look of the toast is not asked about). */
const messages = (shown: { mock: { calls: unknown[][] } }) => shown.mock.calls.map((call) => call[0]);

async function press(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

beforeEach(() => {
  run.canBeWritten = true;
  run.hasFriend = true;
  run.failRead = false;
  run.writeAttempted = false;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("the access card of a run that cannot be written", () => {
  // red-first-expect: internal detail
  it("asks the person to try again when removal and read-back both fail", async () => {
    run.canBeWritten = false;
    run.failRead = true;
    drawAccessCard();
    await press("Remove Fred");
    await waitFor(() => expect(messages(toast.error)).toEqual(["Something went wrong. Please try again."]));
    expect(run.refresh).toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  // Before cinatra#6973 the error of the write itself reached the screen.
  // red-first-expect: internal detail
  it("does not say that a co-owner is removed", async () => {
    run.canBeWritten = false;
    drawAccessCard();
    await press("Remove Fred");
    await waitFor(() =>
      expect(messages(toast.error)).toEqual(["Could not remove owner. Try again."]),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });
});
