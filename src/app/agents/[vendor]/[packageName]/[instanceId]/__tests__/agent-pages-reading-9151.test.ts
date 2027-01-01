// @vitest-environment jsdom
//
// The pages of an agent read it as the start actions do (cinatra#9151): with
// the reader's administrator standing. Each case goes through the real route:
// the route's page, the screen dispatch of the plugins registry, the screen,
// and the store's own reading of an unpublished agent and its visibility rule.
// What stands in is the session, the database row of the agent, the run and the
// rest of the run page's data, and the start of a run.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

const ORG = "org-9151";
const VENDOR = "fixture-vendor";
const PACKAGE = "draft-writer";
const AGENT_PATH = `/agents/${VENDOR}/${PACKAGE}`;
const RUN_ID = "run-9151";

const mocks = vi.hoisted(() => ({
  session: null as null | {
    user: { id: string; role?: string | null };
    session: { activeOrganizationId: string };
  },
  orgRole: "member" as "member" | "org_admin",
  createAndTriggerRunWithContext: vi.fn(),
  readAgentRunById: vi.fn(),
}));

// The agent: a draft of the organization above, made by somebody else.
const ROW = vi.hoisted(() => ({
  id: "tmpl-9151",
  orgId: "org-9151",
  creatorId: "user-creator",
  name: "Draft Writer",
  description: "",
  sourceNl: "",
  compiledPlan: "[]",
  inputSchema: "{}",
  outputSchema: null,
  approvalPolicy: "{}",
  status: "draft",
  type: "leaf",
  packageName: "@fixture-vendor/draft-writer",
}));

const STORE = vi.hoisted(() => "../../../../../../../packages/agents/src/store");

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (to: string) => {
    throw new Error(`REDIRECT:${to}`);
  },
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/agents",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => mocks.session),
  isPlatformAdmin: (session: { user?: { role?: string | null } } | null) =>
    String(session?.user?.role ?? "").split(",").includes("admin"),
  resolveOrgRoleForUser: vi.fn(async () => mocks.orgRole),
  resolveOrgRoleForSession: vi.fn(async () => mocks.orgRole),
  requireActorContext: vi.fn(),
  getActorContext: vi.fn(async () => null),
  resolveActorGrantsForUserInOrg: vi.fn(async () => ({ projectGrants: [], teamIds: [], orgRole: "member" })),
  signInRedirectTarget: vi.fn(async () => "/sign-in"),
}));

// The database: one row, found by its package name and by nothing else.
vi.mock("../../../../../../../packages/agents/src/db", () => ({
  agentBuilderPool: {},
  db: {
    select: () => ({
      from: () => ({
        where: (condition: never) => {
          const query = new PgDialect().sqlToQuery(condition);
          const found =
            query.sql.includes('"package_name" =') && query.params.includes(ROW.packageName) ? [ROW] : [];
          return Object.assign(Promise.resolve(found), { limit: async () => found });
        },
      }),
    }),
  },
}));

// The store's own readings of an agent; the run and what hangs on it stand in.
vi.mock(STORE, async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readAgentRunById: mocks.readAgentRunById,
  readAgentRunMessages: vi.fn(async () => []),
  readAgentTemplates: vi.fn(async () => ({ items: [] })),
  ensureRunTitle: vi.fn(async () => "A run"),
  readRunCoOwners: vi.fn(async () => []),
}));

// The registry imports the package by its name: its two store readings alone.
vi.mock("@cinatra-ai/agents", async () => {
  const store = await import("../../../../../../../packages/agents/src/store");
  return {
    readAgentTemplateBySlug: store.readAgentTemplateBySlug,
    readAgentTemplateByConnectorAndRemoteId: store.readAgentTemplateByConnectorAndRemoteId,
  };
});

vi.mock("../../../../../../../packages/agents/src/run-actions", () => ({
  createAndTriggerRunWithContext: mocks.createAndTriggerRunWithContext,
  buildSubmissionMapByStepIndex: vi.fn(async () => []),
  readAnsweredContextHistory: vi.fn(async () => []),
  createAndTriggerRun: vi.fn(),
  resetAgentRun: vi.fn(),
  readRunOutputEvidence: vi.fn(),
}));

vi.mock("@/lib/better-auth-db", () => ({
  betterAuthDb: { select: () => ({ from: () => ({ where: async () => [] }) }) },
  betterAuthUsers: {},
  readOrgsWithTeamsForUserActiveOnly: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
  readProjectOrganizationFacts: vi.fn(async () => []),
  readProjectAgentTemplateBindings: vi.fn(async () => []),
}));
vi.mock("../../../../../../../packages/agents/src/artifact-review-gate-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listReviewGatesForRun: vi.fn(async () => []),
  readReviewGate: vi.fn(async () => null),
  readRunReviewSlot: vi.fn(async () => ({ reviewTaskId: null, awaiting: false })),
  readVerificationRecordsForGates: vi.fn(async () => []),
}));
vi.mock("../../../../../../../packages/agents/src/lifecycle-policy-store", () => ({
  readLifecycleDecisionsForRun: vi.fn(async () => []),
}));
vi.mock("../../../../../../../packages/agents/src/recommendation-hold", () => ({
  readRecommendationParkForRun: vi.fn(async () => null),
}));
vi.mock("../../../../../../../packages/agents/src/hitl-context", () => ({
  deriveRunHitlContext: vi.fn(async () => null),
}));
vi.mock("../../../../../../../packages/agents/src/trigger-store", () => ({
  readRunTriggerByRunId: vi.fn(async () => null),
}));
vi.mock("../../../../../../../packages/agents/src/trigger-schedule-proposal-store", () => ({
  readProposalConsumeByRunId: vi.fn(async () => null),
}));
vi.mock("../../../../../../../packages/agents/src/input-schema-resolver", () => ({
  resolveTemplateInputSchema: vi.fn(async () => ({ type: "object", properties: {}, required: [] })),
}));
vi.mock("../../../../../../../packages/agents/src/started-run-store", () => ({
  readStartedRunsFor: vi.fn(async () => []),
}));
vi.mock("@/lib/artifacts/run-made-artifacts", () => ({
  listRunMadeArtifacts: vi.fn(async () => []),
}));
vi.mock("../../../../../../../packages/agents/src/trigger-duration-estimate", () => ({
  estimateRunDuration: vi.fn(async () => ({ seconds: 60 })),
}));
vi.mock("@/lib/lifecycle/run-window-turn", () => ({
  canRespondInRunWindow: vi.fn(async () => true),
}));
vi.mock("../../../../../../../packages/agents/src/run-recommendation-core", () => ({
  recommendationDecidedForRun: vi.fn(() => false),
  resolveRecommendationHoldStateForActor: vi.fn(async () => null),
}));

import RunPage, { generateMetadata } from "../page";
import TriggerPage from "../trigger/page";
import { PAGE_NOT_FOUND_CRUMB_LABEL } from "@/lib/breadcrumb-trail";

const RUN = {
  id: RUN_ID,
  templateId: ROW.id,
  status: "completed",
  title: "",
  orgId: ORG,
  runBy: "user-creator",
  inputParams: {},
  createdAt: new Date("2027-01-01T00:00:00Z"),
  updatedAt: new Date("2027-01-01T00:00:00Z"),
  startedAt: new Date("2027-01-01T00:00:00Z"),
  completedAt: new Date("2027-01-01T00:01:00Z"),
  launchScopeAnchor: null,
};

const params = (instanceId: string) => Promise.resolve({ vendor: VENDOR, packageName: PACKAGE, instanceId });

/** Who reads, and whether the agent's pages are theirs to open. */
const READERS = [
  { reader: "a platform administrator", userId: "user-reader", role: "admin", org: ORG, orgRole: "member", opens: true },
  { reader: "an administrator of the agent's organization", userId: "user-reader", role: null, org: ORG, orgRole: "org_admin", opens: true },
  { reader: "the creator of the agent", userId: "user-creator", role: null, org: ORG, orgRole: "member", opens: true },
  { reader: "a plain member of the organization", userId: "user-reader", role: null, org: ORG, orgRole: "member", opens: false },
  { reader: "an administrator of another organization", userId: "user-reader", role: null, org: "org-other", orgRole: "org_admin", opens: false },
  { reader: "a signed-out reader", userId: null, role: null, org: ORG, orgRole: "member", opens: false },
] as const;

function signIn({ userId, role, org, orgRole }: (typeof READERS)[number]) {
  mocks.session = userId ? { user: { id: userId, role }, session: { activeOrganizationId: org } } : null;
  mocks.orgRole = orgRole;
}

beforeEach(() => {
  mocks.createAndTriggerRunWithContext.mockReset().mockResolvedValue({ ok: true, runId: "run-new" });
  mocks.readAgentRunById.mockReset().mockResolvedValue(RUN);
});

describe.each(READERS)("another person's unpublished agent, read by $reader (cinatra#9151)", (who) => {
  beforeEach(() => signIn(who));

  it(who.opens ? "the new-run page starts a run" : "the new-run page answers not found and starts no run", async () => {
    await expect(RunPage({ params: params("new") })).rejects.toThrow(
      who.opens ? `REDIRECT:${AGENT_PATH}/run-new` : "NEXT_NOT_FOUND",
    );
    expect(mocks.createAndTriggerRunWithContext).toHaveBeenCalledTimes(who.opens ? 1 : 0);
  });

  for (const [page, Page] of [
    ["run page", RunPage],
    ["trigger page", TriggerPage],
  ] as const) {
    it(who.opens ? `the ${page} draws` : `the ${page} answers not found and reads no run`, async () => {
      if (who.opens) {
        await expect(Page({ params: params(RUN_ID) })).resolves.toBeTruthy();
        expect(mocks.readAgentRunById).toHaveBeenCalledWith(RUN_ID, expect.anything(), expect.anything());
      } else {
        await expect(Page({ params: params(RUN_ID) })).rejects.toThrow("NEXT_NOT_FOUND");
        expect(mocks.readAgentRunById).not.toHaveBeenCalled();
      }
    });
  }

  it(who.opens ? "the run page's tab names the agent" : "the run page's tab reads as not found", async () => {
    const { title } = await generateMetadata({ params: params(RUN_ID) });
    if (who.opens) expect(String(title)).toContain(ROW.name);
    else expect(title).toBe(PAGE_NOT_FOUND_CRUMB_LABEL);
  });
});
