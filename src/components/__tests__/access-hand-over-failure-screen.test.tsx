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
  run: { canBeWritten: true, failRead: false, writeAttempted: false, readAfterWrite: false, hasFriend: true, refresh: vi.fn() },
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
        run.readAfterWrite ||= run.writeAttempted;
        if (run.failRead && run.writeAttempted) throw new Error("internal detail");
        const found = text.includes("NOT EXISTS") ? !run.hasFriend : run.hasFriend;
        return { rows: found ? [{ user_id: FRIEND }] : [] };
      }
      run.writeAttempted = true;
      if (!run.canBeWritten) throw Object.assign(new Error("internal detail"), { nothingStored: true });
      run.hasFriend = !text.startsWith("DELETE");
      return { rows: [] };
    });
  },
}));

vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentRunById: async () => ({ id: "run-1", runBy: OWNER, templateId: null }),
  readAgentTemplateById: async () => null,
  updateAgentRunAuthPolicy: vi.fn(),
}));

import { ExtensionPermissionsClient } from "@/components/extension-permissions-client";
import { PermissionsForm } from "@/components/permissions-form";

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

/** Adds a person on the card; the action answers with the given error. */
async function addGrace(error: string) {
  const grace = { id: "user-grace", name: "Grace", email: "grace@example.com", image: null };
  render(
    <PermissionsForm
      resourceKind="agent_run"
      canEdit
      initialPolicy={{
        runListVisibility: ["owner"],
        runDataVisibility: ["owner"],
        runExecuteVisibility: ["owner"],
        allowRunSharing: true,
      }}
      owner={{ userId: OWNER, name: "Olive", email: "olive@example.com", image: null }}
      coOwners={[]}
      availableScopes={{ orgs: [], projects: [], canGrantWorkspace: false }}
      currentUserId={OWNER}
      allowSharing
      actions={{
        savePolicy: async () => ({ ok: true }),
        searchCandidates: async () => ({ ok: true, results: [grace], hasMore: false }),
        addCoOwner: async () => ({ ok: false, error }),
        removeCoOwner: async () => ({ ok: true }),
      }}
    />,
  );
  fireEvent.click(screen.getByPlaceholderText("Search by name or email…"));
  fireEvent.click(await screen.findByText("Grace"));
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
  run.writeAttempted = run.readAfterWrite = false;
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
    await waitFor(() => expect(messages(toast.error)).toEqual(["Could not remove owner. Try again."]));
    expect(run.refresh).toHaveBeenCalled();
    expect(run.writeAttempted).toBe(true);
    expect(run.readAfterWrite).toBe(true);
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
    expect(run.writeAttempted).toBe(true);
    expect(run.readAfterWrite).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("reads the page again when the outcome of an addition is unknown", async () => {
    await addGrace("access_outcome_unknown");
    await waitFor(() => expect(messages(toast.error)).toEqual(["Could not add owner. Try again."]));
    expect(run.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Grace")).toBeNull();
  });

  it.each([
    ["is unknown", "access_outcome_unknown", 1],
    ["is that nothing was saved", "access_not_saved", 0],
  ])("keeps the starter on the card when the outcome of their removal %s", async (_what, error, readings) => {
    render(
      <PermissionsForm
        resourceKind="agent_run"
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
        currentUserId={FRIEND}
        allowSharing
        actions={{
          savePolicy: async () => ({ ok: true }),
          searchCandidates: async () => ({ ok: true, results: [], hasMore: false }),
          addCoOwner: async () => ({ ok: true }),
          removeCoOwner: async () => ({ ok: true }),
          removeOwner: async () => ({ ok: false, error }),
        }}
      />,
    );
    await press("Remove Olive");
    await waitFor(() => expect(messages(toast.error)).toEqual(["Could not remove owner. Try again."]));
    expect(run.refresh).toHaveBeenCalledTimes(readings);
    expect(screen.getByText("Olive")).toBeTruthy();
  });

  // red-first-pin: keeps the starter on the card when the outcome of their removal is that nothing was saved
  // red-first-pin: shows an addition that is not saved without reading the page again
  it("shows an addition that is not saved without reading the page again", async () => {
    await addGrace("access_not_saved");
    await waitFor(() => expect(messages(toast.error)).toEqual(["Could not add owner. Try again."]));
    expect(run.refresh).not.toHaveBeenCalled();
    expect(screen.queryByText("Grace")).toBeNull();
  });
});
