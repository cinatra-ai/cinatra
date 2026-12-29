// Before a run starts, the one shared account it would use counts as connected. The
// Connectors page asks for no run, so there only the person's own account counts.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const own = vi.hoisted(() => vi.fn(() => ({}) as Record<string, unknown>));
const read = vi.hoisted(() => vi.fn());
vi.mock("@/lib/nango-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nango-system")>()),
  getPrimarySavedNangoConnections: own,
}));
vi.mock("@/lib/connection-use-gate", () => ({ readRequiredConnectorConnection: read }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async (run: { runBy: string; orgId: string }) => ({ principalId: run.runBy, organizationId: run.orgId }),
}));

import "@/lib/connector-readiness.server";
import { resolveConnectorBadgeState } from "@/lib/connectors-registry.server";

const RUN = { userId: "user-1", runOrganizationId: "org-1" };
const SAVED = { gmail: {}, googleCalendar: {}, linkedin: {}, youtube: {} };
const CONNECTORS = ["gmail", "google-calendar", "linkedin", "youtube"].map((name) => `@cinatra-ai/${name}-connector`);

beforeEach(() => {
  own.mockReturnValue({});
  read.mockReset().mockResolvedValue({ state: "usable", identity: null });
});

describe.each(CONNECTORS)("%s", (packageId) => {
  it("counts the shared account the run would use #7883", async () => {
    expect(await resolveConnectorBadgeState(packageId, RUN)).toEqual({ connected: true });
    expect(read).toHaveBeenCalledWith({ packageId, actor: { principalId: "user-1", organizationId: "org-1" } });
  });

  it("counts neither several shared accounts nor none, and leaves an unreadable one unknown #7883", async () => {
    // red-first-expect: to be called 2 times
    for (const state of ["ambiguous", "missing"]) {
      read.mockResolvedValue({ state });
      expect(await resolveConnectorBadgeState(packageId, RUN)).toEqual({ connected: false });
    }
    expect(read).toHaveBeenCalledTimes(2);
    read.mockRejectedValue(new Error("unreadable"));
    expect(await resolveConnectorBadgeState(packageId, RUN)).toEqual({ connected: false, unknown: true });
  });

  it("does not count the person's own saved account when the run could not use it #7883", async () => {
    own.mockReturnValue(SAVED);
    read.mockResolvedValue({ state: "missing" });
    expect(await resolveConnectorBadgeState(packageId, RUN)).toEqual({ connected: false });
  });

  it("still counts the person's own saved account while it cannot be read #7883", async () => {
    own.mockReturnValue(SAVED);
    read.mockRejectedValue(new Error("unreadable"));
    expect(await resolveConnectorBadgeState(packageId, RUN)).toEqual({ connected: true });
    expect(read).toHaveBeenCalledTimes(1);
  });

  // red-first-pin: @cinatra-ai/gmail-connector asks for no shared account on the Connectors page #7883
  // red-first-pin: @cinatra-ai/google-calendar-connector asks for no shared account on the Connectors page #7883
  // red-first-pin: @cinatra-ai/linkedin-connector asks for no shared account on the Connectors page #7883
  // red-first-pin: @cinatra-ai/youtube-connector asks for no shared account on the Connectors page #7883
  it("asks for no shared account on the Connectors page #7883", async () => {
    expect(await resolveConnectorBadgeState(packageId, { userId: "user-1" })).toEqual({ connected: false });
    own.mockReturnValue(SAVED);
    expect(await resolveConnectorBadgeState(packageId, { userId: "user-1" })).toEqual({ connected: true });
    expect(read).not.toHaveBeenCalled();
  });
});
