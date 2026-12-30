// cinatra#1381 — the shared MCP tool SCOPE resolver, extracted from
// src/lib/artifacts/mcp.ts so the artifact primitives and
// `memory_promote_request` cannot disagree about whose organization a call runs
// in. Its behaviour is unchanged by the extraction; these are the fail-closed
// properties that must survive it.
import { describe, it, expect, vi, beforeEach } from "vitest";

const getStore = vi.fn();

vi.mock("@cinatra-ai/mcp-server", () => ({
  mcpRequestContextStorage: { getStore: () => getStore() },
}));
vi.mock("@/lib/authz/build-actor-context", () => ({
  buildActorContextFromPrimitive: (primitive: unknown, orgId: string, extra: unknown) => ({
    primitive,
    orgId,
    extra,
  }),
}));

const readGrants = vi.fn();
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: (...args: unknown[]) => readGrants(...args),
}));
// The reader that names only the projects of the organization of the call.
const readProjectGrantsForUserInOrg = vi.hoisted(() => vi.fn());
vi.mock("@/lib/better-auth-db", () => ({ readProjectGrantsForUserInOrg }));

import { resolveScope } from "../mcp-tool-scope";

beforeEach(() => {
  getStore.mockReset();
  readGrants.mockReset();
  readGrants.mockResolvedValue({ teamIds: ["team-1", "team-2"], projectGrants: [{ projectId: "p-1" }, { projectId: "p-2" }] });
});

describe("fail-closed scoping", () => {
  it("THROWS when there is no active organization — never reads unscoped", async () => {
    getStore.mockReturnValue({ userId: "u-1" });
    await expect(resolveScope()).rejects.toThrow(/no active organization/);
    getStore.mockReturnValue(undefined);
    await expect(resolveScope()).rejects.toThrow(/no active organization/);
  });

  it("THROWS rather than lending the transport's org to an A2A identity", async () => {
    getStore.mockReturnValue({
      userId: "u-transport",
      orgId: "org-transport",
      a2aActorContext: { userId: "u-a2a" },
    });
    await expect(resolveScope()).rejects.toThrow(/A2A context carries no orgId/);
  });
});

describe("A2A precedence", () => {
  it("an A2A identity and ITS organization win over the transport's", async () => {
    getStore.mockReturnValue({
      userId: "u-transport",
      orgId: "org-transport",
      orgRole: "org_admin",
      a2aActorContext: { userId: "u-a2a", orgId: "org-a2a", teamIds: ["team-a2a"] },
    });
    const scope = await resolveScope();
    expect(scope.orgId).toBe("org-a2a");
    expect(scope.userId).toBe("u-a2a");
  });

  it("does NOT carry the transport-resolved org role onto an A2A call", async () => {
    getStore.mockReturnValue({
      userId: "u-transport",
      orgId: "org-transport",
      orgRole: "org_admin",
      a2aActorContext: { userId: "u-a2a", orgId: "org-a2a" },
    });
    const actor = (await resolveScope()).actor as unknown as { extra: { orgRole?: string } };
    expect(actor.extra.orgRole).toBeUndefined();
  });

  it("a non-A2A call DOES carry the transport-resolved org role", async () => {
    getStore.mockReturnValue({ userId: "u-1", orgId: "org-1", orgRole: "org_admin" });
    const actor = (await resolveScope()).actor as unknown as { extra: { orgRole?: string } };
    expect(actor.extra.orgRole).toBe("org_admin");
  });
});

describe("the place of a run", () => {
  const PLACE = [{ tier: "team", id: "team-1" }, { tier: "organization", id: "org-1" }];

  it("hands the place of an agent run on to the actor", async () => {
    getStore.mockReturnValue({ userId: "u-1", orgId: "org-1", runId: "run-1", oboCeiling: PLACE });
    expect((await resolveScope()).actor.oboCeiling).toEqual(PLACE);
  });

  it("gives a call outside a run no such limit, and reads no teams or projects for it", async () => {
    getStore.mockReturnValue({ userId: "u-1", orgId: "org-1" });
    const { actor } = await resolveScope();
    expect(actor).not.toHaveProperty("oboCeiling");
    expect(actor).toMatchObject({ extra: { teamIds: undefined, projectGrants: undefined } });
    expect(readGrants).not.toHaveBeenCalled();
  });

  it.each([
    ["team", ["team-1"], []],
    ["project", [], [{ projectId: "p-1" }]],
  ])("hands on only the %s of the place of a run", async (tier, teamIds, projectGrants) => {
    const place = [{ tier, id: tier === "team" ? "team-1" : "p-1" }, { tier: "organization", id: "org-1" }];
    getStore.mockReturnValue({ userId: "u-1", orgId: "org-1", runId: "run-1", oboCeiling: place });
    expect((await resolveScope()).actor).toMatchObject({ oboCeiling: place, extra: { teamIds, projectGrants } });
    expect(readGrants).toHaveBeenCalledWith("u-1", "org-1", undefined, readProjectGrantsForUserInOrg);
  });

  it("reads no teams or projects for a run of the organization", async () => {
    getStore.mockReturnValue({ userId: "u-1", orgId: "org-1", runId: "run-1", oboCeiling: PLACE.slice(1) });
    expect((await resolveScope()).actor).toMatchObject({ extra: { teamIds: undefined, projectGrants: undefined } });
    expect(readGrants).not.toHaveBeenCalled();
  });

  it("keeps the place of a run when the teams and projects cannot be read", async () => {
    readGrants.mockRejectedValue(new Error("no database"));
    getStore.mockReturnValue({ userId: "u-1", orgId: "org-1", runId: "run-1", oboCeiling: PLACE });
    expect((await resolveScope()).actor).toMatchObject({ oboCeiling: PLACE, extra: { teamIds: undefined } });
  });
});

describe("no relaxation exists", () => {
  it("the resolver reads NO environment variable — there is no dev bypass here", async () => {
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(join(here, "..", "mcp-tool-scope.ts"), "utf8");
    expect(source).not.toMatch(/process\.env/);
    expect(source).not.toMatch(/A2A_DEV_BYPASS|DEV_BYPASS|isLocalhost/);
  });
});
