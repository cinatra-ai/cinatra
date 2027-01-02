import type { SecurityContext } from "@cinatra-ai/sdk-dashboard";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { readUserIsPlatformAdmin, readUserIsPlatformAdminStrict, readRunIdsForDashboard } = vi.hoisted(() => ({
  // The reader that answers a failed read as "no administrator".
  readUserIsPlatformAdmin: vi.fn(),
  readUserIsPlatformAdminStrict: vi.fn(),
  readRunIdsForDashboard: vi.fn(),
}));
vi.mock("@/lib/better-auth-db", () => ({ readUserIsPlatformAdmin, readUserIsPlatformAdminStrict }));
vi.mock("@/lib/dashboards/readable-run-ids", () => ({ readRunIdsForDashboard }));
vi.mock("../../cubes/runtime-cube-registry", () => ({
  getRuntimeCubeRegistration(cubeId: string) {
    if (cubeId === "run_alias") return { descriptor: { fromTable: "agent_runs" } };
    if (cubeId === "team_alias") return { descriptor: { fromTable: "teams" } };
    return null;
  },
}));

function context(): SecurityContext {
  return {
    userId: "alice",
    organizationId: "a",
    accessibleOrgIds: ["a", "b"],
    workspaceId: "a",
    ownerLevel: "organization",
    teamIds: [],
  };
}

let withReadableRunsForCube: (ctx: SecurityContext, cubeId: string) => Promise<SecurityContext>;

describe("withReadableRunsForCube", () => {
  beforeEach(async () => {
    const loaded = await import("../readable-runs-context").catch(() => null);
    expect(loaded).not.toBeNull();
    ({ withReadableRunsForCube } = loaded!);
    vi.clearAllMocks();
    readUserIsPlatformAdmin.mockResolvedValue(false);
    readUserIsPlatformAdminStrict.mockResolvedValue(false);
    readRunIdsForDashboard.mockResolvedValue(["r1"]);
  });

  it.each(["projects", "team_alias"])("skips run access for %s", async cubeId => {
    const ctx = context();
    expect(await withReadableRunsForCube(ctx, cubeId)).toBe(ctx);
    expect(readUserIsPlatformAdminStrict).not.toHaveBeenCalled();
    expect(readRunIdsForDashboard).not.toHaveBeenCalled();
  });

  it.each(["agent_runs", "run_alias"])("resolves the UI actor's runs for %s", async cubeId => {
    const ctx = context();
    expect(await withReadableRunsForCube(ctx, cubeId)).toEqual({ ...ctx, readableRunIds: ["r1"] });
    expect(ctx.readableRunIds).toBeUndefined();
    expect(readUserIsPlatformAdminStrict).toHaveBeenCalledWith("alice");
    expect(readRunIdsForDashboard).toHaveBeenCalledWith({
      actor: {
        actorType: "human", source: "ui", userId: "alice", orgId: "a", platformRole: "member",
      },
      organizationIds: ["a", "b"],
    });
  });

  it("shares the in-flight lookup only within one request context", async () => {
    const ctx = context();
    const [base, alias] = await Promise.all([
      withReadableRunsForCube(ctx, "agent_runs"),
      withReadableRunsForCube(ctx, "run_alias"),
    ]);
    expect(base.readableRunIds).toEqual(["r1"]);
    expect(alias.readableRunIds).toBe(base.readableRunIds);
    expect(readUserIsPlatformAdminStrict).toHaveBeenCalledOnce();
    expect(readRunIdsForDashboard).toHaveBeenCalledOnce();

    await withReadableRunsForCube(context(), "agent_runs");
    expect(readRunIdsForDashboard).toHaveBeenCalledTimes(2);
  });

  it("marks the runs as unreadable when the platform role cannot be read", async () => {
    readUserIsPlatformAdminStrict.mockRejectedValue(new Error("unavailable"));
    expect((await withReadableRunsForCube(context(), "agent_runs")).readableRunIds).toBeNull();
    expect(readRunIdsForDashboard).not.toHaveBeenCalled();
  });

  it("marks the runs as unreadable for the whole batch when the lookup fails", async () => {
    readRunIdsForDashboard.mockRejectedValueOnce(new Error("unavailable"));
    const ctx = context();
    expect((await withReadableRunsForCube(ctx, "agent_runs")).readableRunIds).toBeNull();
    expect((await withReadableRunsForCube(ctx, "run_alias")).readableRunIds).toBeNull();
    expect(readRunIdsForDashboard).toHaveBeenCalledOnce();
  });
});
