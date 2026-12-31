/**
 * cinatra#6310 — who may run the private test install of an agent proposal
 * (maintainer decision of 2026-12-18): it is installed for its creator and the
 * administrators only. The template is personal to the creator; the shared
 * run-scope guard admits a platform administrator to a run of that template
 * because the record of the test install names it, at every layer (create,
 * dispatch, execute). Another member is refused, and so is an administrator on
 * any other personal agent.
 *
 * Harness as in agent-run-scope-guard.test.ts: `../db` is faked
 * (select-by-table) and the live-actor resolver reads a membership table; the
 * record of the test install is read from a faked metadata table through the
 * real `@/lib/proposal-test-install-admission`.
 */
// red-first-expect: writeProposalTestInstall is not a function
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ActorContext } from "@/lib/authz/actor-context";

const ORG = "org-lantern";
const PKG = "@fixture-ns/lantern-notes-agent";

const shared = vi.hoisted(() => ({
  templateRows: [] as Array<Record<string, unknown>>,
  memberships: {} as Record<string, { orgId: string; orgRole: string; platformRole: "platform_admin" | "member" }>,
  metadata: new Map<string, unknown>(),
}));

vi.mock("../db", async () => {
  const { agentTemplates } = await import("../schema");
  function select(projection?: Record<string, unknown>) {
    return {
      from(table: unknown) {
        const rows = table === agentTemplates ? shared.templateRows : [];
        const resolved = rows.map((r) => {
          if (!projection) return r;
          const out: Record<string, unknown> = {};
          for (const key of Object.keys(projection)) out[key] = r[key];
          return out;
        });
        return { where: () => ({ limit: async () => resolved }) };
      },
    };
  }
  return { db: { select }, agentBuilderPool: {} };
});

vi.mock("@/lib/database", () => ({
  readMetadataValueFromDatabase: (k: string, d: unknown) => (shared.metadata.has(k) ? shared.metadata.get(k) : d),
  writeMetadataValueToDatabase: (k: string, v: unknown) => {
    shared.metadata.set(k, v);
  },
}));

vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: async (orgId: string, userId: string) => {
    const m = shared.memberships[userId];
    return m && m.orgId === orgId ? m.orgRole : undefined;
  },
}));

vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async (run: { id: string; runBy: string; orgId: string }) => {
    const m = shared.memberships[run.runBy];
    return {
      principalType: "HumanUser",
      principalId: run.runBy,
      organizationId: m?.orgId,
      teamIds: [],
      projectIds: [],
      projectGrants: [],
      orgRole: m?.orgRole ?? "member",
      platformRole: m?.platformRole ?? "member",
      authSource: "worker",
      policyVersion: "v2",
    } as unknown as ActorContext;
  },
}));

const { assertAgentRunScopeAuthorized } = await import("../agent-run-serde");
const { AgentTemplateScopeError } = await import("../auth-policy");
const { writeProposalTestInstall } = await import("@/lib/extension-trust-config");

const TEST_TEMPLATE = {
  id: "tmpl-test",
  orgId: ORG,
  ownerLevel: "user",
  ownerId: "user-quill",
  creatorId: "user-quill",
  packageName: PKG,
};

async function recordTestInstall(overrides: Record<string, string> = {}) {
  await writeProposalTestInstall({
    requestId: "req-1",
    orgId: ORG,
    creatorId: "user-quill",
    packageName: PKG,
    packageVersion: "0.1.0",
    integrity: "sha512-bGFudGVybi1ub3Rlcy0wLjEuMA==",
    templateId: "tmpl-test",
    installedAt: "2026-12-22T00:00:00.000Z",
    ...overrides,
  });
}

const run = (stage: "create" | "dispatch" | "execute", runBy: string) =>
  assertAgentRunScopeAuthorized({ stage, templateId: "tmpl-test", orgId: ORG, runId: "run-1", runBy });

beforeEach(() => {
  shared.metadata.clear();
  shared.templateRows = [{ ...TEST_TEMPLATE }];
  shared.memberships = {
    "user-quill": { orgId: ORG, orgRole: "member", platformRole: "member" },
    "user-admin": { orgId: ORG, orgRole: "member", platformRole: "platform_admin" },
    "user-other": { orgId: ORG, orgRole: "org_admin", platformRole: "member" },
  };
});

describe("the run scope of a private test install (cinatra#6310)", () => {
  it("admits its creator and a platform administrator at every layer", async () => {
    await recordTestInstall();
    for (const stage of ["create", "dispatch", "execute"] as const) {
      await expect(run(stage, "user-quill")).resolves.toBeUndefined();
      await expect(run(stage, "user-admin")).resolves.toBeUndefined();
    }
  });

  it("refuses another member of the organization, an organization admin included", async () => {
    await recordTestInstall();
    await expect(run("create", "user-other")).rejects.toBeInstanceOf(AgentTemplateScopeError);
    await expect(run("execute", "user-other")).rejects.toBeInstanceOf(AgentTemplateScopeError);
  });

  it("admits no administrator to a personal agent that is not a test install", async () => {
    await expect(run("create", "user-admin")).rejects.toBeInstanceOf(AgentTemplateScopeError);
  });

  it("admits no administrator when the record names another template, organization or creator", async () => {
    const variants: Array<Record<string, string>> = [{ templateId: "tmpl-other" }, { orgId: "org-other" }, { creatorId: "user-other" }];
    for (const overrides of variants) {
      shared.metadata.clear();
      await recordTestInstall(overrides);
      await expect(run("create", "user-admin")).rejects.toBeInstanceOf(AgentTemplateScopeError);
    }
  });

  it("admits no administrator from another organization", async () => {
    await recordTestInstall();
    shared.memberships["user-admin"] = { orgId: "org-other", orgRole: "member", platformRole: "platform_admin" };
    await expect(run("create", "user-admin")).rejects.toBeInstanceOf(AgentTemplateScopeError);
  });
});
