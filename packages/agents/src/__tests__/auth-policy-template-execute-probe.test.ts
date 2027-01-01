/**
 * Starting an agent applies the agent's own execute access.
 *
 * The `agent_run` start check is a template-execute probe: a synthetic run that
 * stands for a run that does not exist yet (`runBy` is the caller). For such a
 * probe `enforceRunAccess` must NOT treat the caller as the run owner; it admits
 * directly only the agent's trusted parties (`templateExecuteProbe`) and
 * evaluates the agent's `runExecuteVisibility` for everyone else. Real runs keep
 * their owner and co-owner rights, and the token and OBO ceilings still refuse
 * first. All agents, people, teams and projects below are made up.
 */
// red-first-expect: promise resolved "undefined" instead of rejecting
import { describe, it, expect, vi, beforeEach } from "vitest";

const authSessionMock = vi.hoisted(() => ({
  getAuthSession: vi.fn(async (): Promise<unknown> => null),
  isPlatformAdmin: vi.fn(() => false),
  resolveOrgRoleForUser: vi.fn(
    async (): Promise<"org_owner" | "org_admin" | "member" | undefined> => "member",
  ),
}));
vi.mock("@/lib/auth-session", () => authSessionMock);

import { enforceRunAccess } from "../auth-policy";
import type { AgentAuthPolicy, AgentAuthPolicyVisibility } from "../auth-policy";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import type { OboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";

const ORG = "org-made-up";
const TEAM = "team-made-up";
const PROJECT = "proj-made-up";
const AGENT_OWNER = "user-agent-owner";
const TEAM_MEMBER = "user-team-member";
const OUTSIDER = "user-same-org-outsider";

const executePolicy = (token: AgentAuthPolicyVisibility): AgentAuthPolicy => ({
  runListVisibility: [token],
  runDataVisibility: [token],
  runExecuteVisibility: [token],
  allowRunSharing: false,
});

/** The probe `agent_run` builds for a caller about to start an agent. */
const startProbe = (
  callerId: string,
  policy: AgentAuthPolicy | null,
  trustedUserIds: string[] = [AGENT_OWNER],
) => ({
  id: "probe",
  runBy: callerId,
  orgId: ORG,
  effectivePolicy: policy,
  coOwnerUserIds: [] as string[],
  templateExecuteProbe: { trustedUserIds },
});

const human = (userId: string, extra: Partial<PrimitiveActorContext> = {}): PrimitiveActorContext =>
  ({ actorType: "human", userId, source: "ui", ...extra }) as PrimitiveActorContext;

const roles = (extra: Record<string, unknown> = {}) =>
  ({ orgRole: "member", actorOrganizationId: ORG, ...extra }) as Parameters<typeof enforceRunAccess>[3];

describe("starting an agent applies the agent's own execute access", () => {
  beforeEach(() => vi.clearAllMocks());

  describe("agent restricted to a team", () => {
    const policy = executePolicy(`team:${TEAM}` as AgentAuthPolicyVisibility);

    it("a team member starts it", async () => {
      await expect(
        enforceRunAccess(startProbe(TEAM_MEMBER, policy), human(TEAM_MEMBER), "execute", roles({ teamIds: [TEAM] })),
      ).resolves.toBeUndefined();
    });

    it("a same-organization member outside the team is refused", async () => {
      await expect(
        enforceRunAccess(startProbe(OUTSIDER, policy), human(OUTSIDER), "execute", roles({ teamIds: [] })),
      ).rejects.toMatchObject({ statusCode: 403, reason: "forbidden" });
    });
  });

  describe("agent restricted to a project", () => {
    const policy = executePolicy(`project:${PROJECT}` as AgentAuthPolicyVisibility);

    it("a project member starts it", async () => {
      await expect(
        enforceRunAccess(startProbe(TEAM_MEMBER, policy), human(TEAM_MEMBER), "execute", roles({ projectIds: [PROJECT] })),
      ).resolves.toBeUndefined();
    });

    it("a same-organization member outside the project is refused", async () => {
      await expect(
        enforceRunAccess(startProbe(OUTSIDER, policy), human(OUTSIDER), "execute", roles({ projectIds: [] })),
      ).rejects.toMatchObject({ statusCode: 403, reason: "forbidden" });
    });
  });

  describe("owner-only agent", () => {
    const policy = executePolicy("owner");

    it("the agent's owner starts it", async () => {
      await expect(
        enforceRunAccess(startProbe(AGENT_OWNER, policy), human(AGENT_OWNER), "execute", roles()),
      ).resolves.toBeUndefined();
    });

    it("a co-owner of the agent (a trusted party) starts it", async () => {
      const probe = startProbe("user-agent-coowner", policy, [AGENT_OWNER, "user-agent-coowner"]);
      await expect(
        enforceRunAccess(probe, human("user-agent-coowner"), "execute", roles()),
      ).resolves.toBeUndefined();
    });

    it("any other same-organization member is refused", async () => {
      await expect(
        enforceRunAccess(startProbe(OUTSIDER, policy), human(OUTSIDER), "execute", roles()),
      ).rejects.toMatchObject({ statusCode: 403, reason: "forbidden" });
    });

    it("a platform admin keeps the explicit platform-admin rule", async () => {
      await expect(
        enforceRunAccess(
          startProbe("user-platform-admin", policy),
          human("user-platform-admin", { platformRole: "platform_admin" } as Partial<PrimitiveActorContext>),
          "execute",
          roles({ platformRole: "platform_admin" }),
        ),
      ).resolves.toBeUndefined();
    });
  });

  it("an agent with no stored policy stays startable by a same-organization member", async () => {
    await expect(
      enforceRunAccess(startProbe(OUTSIDER, null), human(OUTSIDER), "execute", roles()),
    ).resolves.toBeUndefined();
  });

  it("requires current membership after admitting the agent's trusted people", async () => {
    const read = vi.fn(async () => undefined);
    const policy = executePolicy("workspace");
    await enforceRunAccess(startProbe(AGENT_OWNER, policy), human(AGENT_OWNER), "execute", roles(), read);
    expect(read).not.toHaveBeenCalled();
    const outcome = await enforceRunAccess(startProbe(TEAM_MEMBER, policy), human(TEAM_MEMBER), "execute", roles(), read)
      .then(() => "admitted", (err: Error) => err.message);
    expect(outcome).toBe("Run access denied.");
    expect(read).toHaveBeenCalledOnce();
  });

  describe("real runs keep their rights", () => {
    const ownerOnly = executePolicy("owner");
    const realRun = {
      id: "run-made-up",
      runBy: TEAM_MEMBER,
      orgId: ORG,
      effectivePolicy: ownerOnly,
      coOwnerUserIds: ["user-run-coowner"],
      oboCeiling: [{ tier: "organization", id: ORG }] as OboCeilingChain,
    };

    it("the run's owner reads and resumes their own run", async () => {
      for (const op of ["read", "execute"] as const) {
        await expect(enforceRunAccess(realRun, human(TEAM_MEMBER), op, roles())).resolves.toBeUndefined();
      }
    });

    it("a co-owner of the run keeps the co-owner rights", async () => {
      for (const op of ["read", "execute", "approveHitl"] as const) {
        await expect(
          enforceRunAccess(realRun, human("user-run-coowner"), op, roles()),
        ).resolves.toBeUndefined();
      }
    });

    it("another member is still refused on the owner-only run", async () => {
      await expect(enforceRunAccess(realRun, human(OUTSIDER), "execute", roles())).rejects.toMatchObject({
        statusCode: 403,
      });
    });
  });

  describe("the ceilings still refuse first", () => {
    it("a token without the execute scope is refused even for the agent's owner", async () => {
      await expect(
        enforceRunAccess(
          startProbe(AGENT_OWNER, executePolicy("owner")),
          human(AGENT_OWNER, { tokenScopes: ["run.read"] } as Partial<PrimitiveActorContext>),
          "execute",
          roles(),
        ),
      ).rejects.toMatchObject({ statusCode: 403, reason: "forbidden" });
    });

    it("an agent's OBO ceiling refuses a real run outside it, even for the run's owner", async () => {
      const run = {
        id: "run-made-up",
        runBy: TEAM_MEMBER,
        orgId: ORG,
        oboCeiling: [{ tier: "organization", id: ORG }] as OboCeilingChain,
      };
      const oboActor = {
        actorType: "model",
        userId: TEAM_MEMBER,
        source: "agent",
        oboCeiling: [
          { tier: "team", id: TEAM },
          { tier: "organization", id: ORG },
        ] as OboCeilingChain,
      } as PrimitiveActorContext;
      await expect(enforceRunAccess(run, oboActor, "execute", roles())).rejects.toMatchObject({
        statusCode: 403,
        reason: "forbidden",
      });
    });
  });
});
