/**
 * cinatra#6965: a person opens a run to a team or a project on its Permissions screen. The members
 * then open every page of that run, and the page's own reads (the run, its live events, its result
 * and the title of the tab) answer them too, while everybody else still gets nothing.
 *
 * Real: the screen's save action, the agent store, the access decision, the four pages, the two
 * routes, the title and the resolution of the reader's role, teams and projects. Doubles: the
 * database handle under the agent store, the rows of the memberships, the canonical policy table,
 * the signed-in person, and the reads behind the access check. All people and agents are made up.
 *
 * Limit: the run is launched from an organization, and the setup, permissions and schedule pages
 * are asked at the bare address. After its access check such a page sends the reader to the run's
 * home, so that answer shows that the check let the reader through; the pages are not drawn here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "aaaaaaaa-0000-4000-8000-0000000000a1";
const OTHER_ORG = "bbbbbbbb-0000-4000-8000-0000000000b1";
const TEAM = "cccccccc-0000-4000-8000-0000000000c1";
const PROJECT = "dddddddd-0000-4000-8000-0000000000d1";

type Person = { org: string; role: "admin" | "member"; teams: string[]; projects: string[] };
const PEOPLE: Record<string, Person> = {
  owner: { org: ORG, role: "member", teams: [], projects: [] },
  teammate: { org: ORG, role: "member", teams: [TEAM], projects: [] },
  "project member": { org: ORG, role: "member", teams: [], projects: [PROJECT] },
  "organization admin": { org: ORG, role: "admin", teams: [], projects: [] },
  "organization member": { org: ORG, role: "member", teams: [], projects: [] },
  outsider: { org: OTHER_ORG, role: "member", teams: [], projects: [] },
};

type Row = Record<string, unknown>;
const { tables, signedIn } = vi.hoisted(() => ({
  tables: { agent_runs: [], agent_templates: [] } as Record<string, Record<string, unknown>[]>,
  signedIn: { id: "" },
}));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  notFound: () => { throw new Error("not found"); },
  redirect: (to: string) => { throw new Error(`redirect:${to}`); },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/postgres-sync", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runPostgresQueriesSync: (input: { queries: unknown[] }) => input.queries.map(() => ({ rows: [], rowCount: 0 })),
}));
vi.mock("@/lib/better-auth-db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  betterAuthDb: {
    execute: async () => ({ rows: [{ organizationId: ORG }] }),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ role: PEOPLE[signedIn.id]!.role }] }) }) }),
  },
  readTeamsForUser: async (id: string) => PEOPLE[id]!.teams.map((t) => ({ id: t })),
  readProjectGrantsForUser: async (id: string) => PEOPLE[id]!.projects.map((p) => ({ projectId: p, effectiveRole: "read", accessSource: "user" })),
}));
vi.mock("@/lib/auth-session", async (importOriginal) => {
  const session = async () => ({ user: { id: signedIn.id, role: "user" }, session: { activeOrganizationId: PEOPLE[signedIn.id]!.org } });
  return {
    ...(await importOriginal<object>()),
    getAuthSession: session,
    requireAuthSession: session,
    getActorContext: async () => ({ principalType: "HumanUser", principalId: signedIn.id, platformRole: "member", organizationId: PEOPLE[signedIn.id]!.org }),
    isPlatformAdmin: () => false,
  };
});
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  logAuditEvent: vi.fn(async () => undefined),
}));
vi.mock("@cinatra-ai/agents/run-crumb-identity", () => ({ readRunCrumbIdentity: async () => ({ runName: "a run", fallbackName: "a run" }) }));
vi.mock("@/lib/agent-run-skills-used", () => ({ listSkillsUsedForRun: () => [] }));
vi.mock("@/lib/run-selected-skill-revisions", () => ({ readRunSelectedSkillRevisions: () => [] }));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  subscribeToRunStreamWithId: async function* () {},
}));
vi.mock("../../../packages/agents/src/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const matching = (table: unknown, where: unknown) => {
    const { params } = new PgDialect().sqlToQuery(where as never);
    return (tables[getTableName(table as never)] ?? []).filter((r) => params.every((p) => Object.values(r).includes(p)));
  };
  const answer = (read: () => Row[]) => {
    const step: Record<string, unknown> = { then: (ok: (v: Row[]) => unknown, no: (e: unknown) => unknown) => Promise.resolve().then(read).then(ok, no) };
    for (const more of ["limit", "offset", "orderBy", "returning"]) step[more] = () => step;
    return step;
  };
  return {
    db: {
      select: () => ({ from: (t: unknown) => ({ where: (w: unknown) => answer(() => matching(t, w).map((r) => ({ ...r }))) }) }),
      update: (t: unknown) => ({ set: (patch: Row) => ({ where: (w: unknown) => answer(() => matching(t, w).map((r) => Object.assign(r, patch))) }) }),
    },
  };
});

import { saveExtensionAccessPolicy } from "../../../packages/extensions/src/permissions-actions";
import { PermissionsScreen, SetupScreen, TriggerScreen } from "../../../packages/agents/src/instance-screens";
import { readRunOutputEvidence } from "../../../packages/agents/src/run-actions";
import SkillsPage from "@/app/agents/[vendor]/[packageName]/[instanceId]/skills/page";
import { GET as readRun } from "@/app/api/agents/runs/[runId]/route";
import { GET as streamRun } from "@/app/api/agents/runs/[runId]/stream/route";
import { resolveAgentInstanceMetadata } from "@/lib/agent-instance-tab-title";

/** What the screen sends: one selection for finding, reading and running, sharing as it was. */
const policy = (selection: string[]) => ({
  runListVisibility: selection, runDataVisibility: selection, runExecuteVisibility: selection, allowRunSharing: false,
});

const RUN = "run-1";
const HOME = `/organizations/${ORG}/agents/example/made-up-agent/${RUN}`;
const address = { vendor: "example", packageName: "made-up-agent", instanceId: RUN };
const context = { params: Promise.resolve({ runId: RUN }) };

/** One screen at the bare address: it lets a reader through to the run's home, or finds nothing. */
async function screen(Screen: typeof SetupScreen, home: string): Promise<boolean> {
  const answer = await Screen({ agentId: "example/made-up-agent", instanceId: RUN }).then(() => "drawn", (err: Error) => err.message);
  expect([`redirect:${home}`, "not found"]).toContain(answer);
  return answer !== "not found";
}
/** One route: the run, or a refusal. */
async function route(get: typeof readRun | typeof streamRun): Promise<boolean> {
  const answer = await get(new Request(`http://localhost/api/agents/runs/${RUN}`), context);
  await answer.body?.cancel();
  expect([200, 403, 404]).toContain(answer.status);
  return answer.status === 200;
}
const ROADS: Record<string, () => Promise<boolean>> = {
  "setup page": () => screen(SetupScreen, HOME),
  "permissions page": () => screen(PermissionsScreen, `${HOME}/permissions`),
  "schedule page": () => screen(TriggerScreen, `${HOME}/trigger`),
  "skills page": async () => {
    const answer = await SkillsPage({ params: Promise.resolve(address) }).then(() => "drawn", (err: Error) => err.message);
    expect(["drawn", "not found"]).toContain(answer);
    return answer === "drawn";
  },
  "the run": () => route(readRun),
  "its live events": () => route(streamRun),
  "its result": async () => (await readRunOutputEvidence({ runId: RUN })).ok,
  "title of the tab": async () => JSON.stringify(await resolveAgentInstanceMetadata(address)).includes("Quarterly figures"),
};

/** Who gets through on each road, asked as each person in turn. */
async function whoOpens(): Promise<Record<string, string[]>> {
  const answer: Record<string, string[]> = {};
  for (const [road, opens] of Object.entries(ROADS)) {
    answer[road] = [];
    for (const person of Object.keys(PEOPLE)) {
      signedIn.id = person;
      if (await opens()) answer[road].push(person);
    }
  }
  return answer;
}
const everyRoad = (people: string[]) => Object.fromEntries(Object.keys(ROADS).map((road) => [road, people]));

async function save(selection: string[]): Promise<void> {
  signedIn.id = "owner";
  expect(await saveExtensionAccessPolicy("agent_run", RUN, policy(selection) as never)).toEqual({ ok: true });
}

beforeEach(() => {
  tables.agent_templates = [{
    id: "tpl-1", packageName: "@example/made-up-agent", orgId: ORG, name: "agent", status: "published", type: "leaf", compiledPlan: "[]",
    inputSchema: "{}", approvalPolicy: '{"steps":[]}', agentAuthPolicy: JSON.stringify(policy(["workspace"])), createdAt: new Date(0), updatedAt: new Date(0),
  }];
  tables.agent_runs = [{
    id: RUN, templateId: "tpl-1", orgId: ORG, runBy: "owner", status: "completed", inputParams: "{}", title: "Quarterly figures",
    sourceType: "agent_builder", createdAt: new Date(0), authPolicy: null, launchScopeAnchor: { v: 1, kind: "organization", id: ORG },
  }];
});

describe("the people a run was opened to open its pages (cinatra#6965)", () => {
  it("a run opened to a team is open to the team's members on every page and read", async () => {
    await save([`team:${TEAM}`]);
    expect(await whoOpens()).toEqual(everyRoad(["owner", "teammate"]));
  });

  it("a run opened to a project is open to the project's members on every page and read", async () => {
    await save([`project:${PROJECT}`]);
    expect(await whoOpens()).toEqual(everyRoad(["owner", "project member"]));
  });

  // red-first-pin: a run set to its owner or to the admins is open to the same people as before
  it("a run set to its owner or to the admins is open to the same people as before", async () => {
    await save(["owner"]);
    expect(await whoOpens()).toEqual(everyRoad(["owner"]));
    await save(["admin"]);
    expect(await whoOpens()).toEqual(everyRoad(["owner", "organization admin"]));
  });
});
