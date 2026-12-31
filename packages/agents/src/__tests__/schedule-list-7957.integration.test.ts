/**
 * The schedules on a real database (cinatra#7957), as a list and one by one: one schedule in each
 * scope, read by people inside and outside of it, beside runs that hold no schedule. Real: the tools, the run list's
 * access decision, the memberships and grants in the database, and the pages. Stand-in: the browser
 * session, because each call names its person. All people and agents are made up.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: vi.fn(async () => null),
}));

import { agentBuilderPool } from "../db";
import { createAgentBuilderPrimitiveHandlers } from "../mcp/handlers";
import { createAgentRun, createAgentTemplate } from "../store";
import { createOrUpdateRunTrigger, stopRunTriggerInDb } from "../trigger-store";

const SCHEMA = process.env.SUPABASE_SCHEMA ?? "cinatra";
const dbUrl = process.env.SUPABASE_DB_URL ?? "";
const hasDb = dbUrl !== "" && !isPlaceholderDbUrl(dbUrl);

const SUITE = randomUUID().slice(0, 8);
const id = (name: string) => `${name}-7957-${SUITE}`;
const ORG = id("org");
const OTHER_ORG = id("other-org");
const TEAM = id("team");
const PROJECT = id("project");
const PEOPLE = { owner: ORG, teammate: ORG, "project-member": ORG, member: ORG, outsider: OTHER_ORG } as const;
type Person = keyof typeof PEOPLE;

/** The scope of a schedule: who may read its run, and who of the people above that is. */
const SCOPES: Record<string, { access: string; readers: Person[] }> = {
  personal: { access: "owner", readers: ["owner"] },
  team: { access: `team:${TEAM}`, readers: ["owner", "teammate"] },
  project: { access: `project:${PROJECT}`, readers: ["owner", "project-member"] },
  organization: { access: `org:${ORG}`, readers: ["owner", "teammate", "project-member", "member"] },
  workspace: { access: "workspace", readers: ["owner", "teammate", "project-member", "member"] },
};
const runs = new Map<string, string>();
const sql = (text: string, values: unknown[] = []) => agentBuilderPool.query(text, values);

type Entry = { runId: string; state: string; projectId: string | null; agent: { name: string } };
type Page = { items: Entry[]; total: number; nextCursor?: string };
async function call<T>(name: string, person: Person, input: object): Promise<T> {
  const tool = (createAgentBuilderPrimitiveHandlers() as unknown as Record<string, (request: unknown) => Promise<T>>)[name];
  expect(tool, `the tool ${name}`).toBeTypeOf("function");
  const actor = { actorType: "model", source: "agent", userId: id(person), orgId: PEOPLE[person] };
  return tool!({ primitiveName: name, mode: "agentic", input, actor });
}
const list = (person: Person, input: object = {}) => call<Page>("agent_run_trigger_list", person, input);
const get = (person: Person, runId: string) => call<object | null>("agent_run_trigger_get", person, { runId });

async function run(name: string, access: string): Promise<string> {
  const runId = id(`run-${name}`);
  await createAgentRun({ id: runId, templateId: id("template"), orgId: ORG, runBy: id("owner"), inputParams: {}, status: "armed", projectId: name === "project" ? PROJECT : null } as never, { orgId: ORG, can: () => true } as never);
  const policy = { runListVisibility: [access], runDataVisibility: [access], runExecuteVisibility: ["owner"], allowRunSharing: false };
  await sql(`UPDATE "${SCHEMA}"."agent_runs" SET auth_policy = $2 WHERE id = $1`, [runId, JSON.stringify(policy)]);
  return runId;
}

describe.skipIf(!hasDb)("the list of schedules on a real database", () => {
  beforeAll(async () => {
    for (const org of [ORG, OTHER_ORG]) await sql(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [org]);
    for (const [person, org] of Object.entries(PEOPLE)) {
      await sql(`INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, 'Example Person', $2, true, now(), now())`, [id(person), `${id(person)}@example.com`]);
      await sql(`INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, 'member', now())`, [id(`m-${person}`), org, id(person)]);
    }
    await sql(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, 'Example team', $1, $2, now())`, [TEAM, ORG]);
    await sql(`INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt") VALUES ($1, $2, $3, now())`, [id("tm"), TEAM, id("teammate")]);
    await sql(`INSERT INTO "${SCHEMA}"."projects" (id, name, slug, owner_level, owner_id, organization_id) VALUES ($1, 'Example project', $1, 'user', $2, $3)`, [PROJECT, id("owner"), ORG]);
    await sql(`INSERT INTO "${SCHEMA}"."project_access" (project_id, principal_level, principal_id, role, granted_by) VALUES ($1, 'user', $2, 'read', $3)`, [PROJECT, id("project-member"), id("owner")]);
    await createAgentTemplate({ id: id("template"), name: "Made-up agent", packageName: `@example-org/${id("agent")}`, sourceNl: "test", compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] }, orgId: ORG } as never);
    for (const [scope, { access }] of Object.entries(SCOPES)) {
      runs.set(scope, await run(scope, access));
      await createOrUpdateRunTrigger({ runId: runs.get(scope)!, triggerType: "recurring", cronExpression: "0 9 * * 1", timezone: "Europe/Berlin" });
    }
    // Open to everyone in the organization, but no schedule: none chosen, and an immediate start.
    await run("no-schedule", "workspace");
    await createOrUpdateRunTrigger({ runId: await run("immediate", "workspace"), triggerType: "immediate" });
  }, 30_000);

  afterAll(async () => {
    await sql(`DELETE FROM "${SCHEMA}"."agent_runs" WHERE org_id = $1`, [ORG]);
    await sql(`DELETE FROM "${SCHEMA}"."agent_templates" WHERE org_id = $1`, [ORG]);
    await sql(`DELETE FROM "${SCHEMA}"."project_access" WHERE project_id = $1`, [PROJECT]);
    await sql(`DELETE FROM "${SCHEMA}"."projects" WHERE id = $1`, [PROJECT]);
    await sql(`DELETE FROM public."organization" WHERE id = ANY($1)`, [[ORG, OTHER_ORG]]);
    await sql(`DELETE FROM public."user" WHERE id = ANY($1)`, [Object.keys(PEOPLE).map(id)]);
  });

  it.each(Object.keys(SCOPES))("%s: the people of the scope see the schedule, nobody else does", async (scope) => {
    for (const person of Object.keys(PEOPLE) as Person[]) {
      const entry = (await list(person)).items.find((item) => item.runId === runs.get(scope));
      expect({ person, sees: entry !== undefined }).toEqual({ person, sees: SCOPES[scope]!.readers.includes(person) });
      if (entry) expect(entry).toMatchObject({ state: "active", agent: { name: "Made-up agent" }, projectId: scope === "project" ? PROJECT : null });
    }
  });

  it.each(Object.keys(SCOPES))("%s: one schedule is read by the same people who see it in the list", async (scope) => {
    const runId = runs.get(scope)!;
    for (const person of Object.keys(PEOPLE) as Person[]) {
      const answer = await get(person, runId);
      if (SCOPES[scope]!.readers.includes(person)) expect({ person, answer }).toMatchObject({ person, answer: { runId, cronExpression: "0 9 * * 1" } });
      else expect({ person, answer }).toEqual({ person, answer: { error: "forbidden" } });
    }
  });

  it("the pages, newest run first, and the total hold only schedules the person may see", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page: Page = await list("member", { limit: 1, ...(cursor ? { cursor } : {}) });
      expect(page).toMatchObject({ items: [expect.anything()], total: 2 });
      seen.push(...page.items.map((item) => item.runId));
      cursor = page.nextCursor;
    } while (cursor && seen.length < 10);
    // The newest run first: the scopes are made in this order.
    expect(seen).toEqual([runs.get("workspace"), runs.get("organization")]);
  });

  it("a cancelled schedule stays in the list as ended, a removed one leaves it", async () => {
    const runId = runs.get("personal")!;
    const mine = async () => (await list("owner")).items.find((item) => item.runId === runId);
    await stopRunTriggerInDb(runId);
    expect(await mine()).toMatchObject({ state: "ended", nextRunAt: null });
    await sql(`DELETE FROM "${SCHEMA}"."agent_run_triggers" WHERE run_id = $1`, [runId]);
    expect(await mine()).toBeUndefined();
    // Asked one by one: removed, not for this person, and a run that is gone.
    expect(await get("owner", runId)).toBeNull();
    expect(await get("member", runId)).toEqual({ error: "forbidden" });
    await sql(`DELETE FROM "${SCHEMA}"."agent_runs" WHERE id = $1`, [runId]);
    expect(await get("owner", runId)).toEqual({ error: "run not found" });
  });
});
