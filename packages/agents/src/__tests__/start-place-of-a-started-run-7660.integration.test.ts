/**
 * The start place of a run, on a real database (cinatra#7660).
 *
 * A run started from the page of a place keeps that place. A run started by another run takes the
 * place of the starting run, read by the launch function from that run's own row.
 *
 * Stand-ins: the session of the browser and the job queue. All names are made up.
 * DB-gated: skips when SUPABASE_DB_URL is unset.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { canonicalRunPath, launchScopeAnchorForScope, parseLaunchScopeAnchor } from "@/lib/launch-scope-anchor";
import { resolveScopedAgentRoute } from "@/lib/scoped-launch-route";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const ORG = "org-start-place-7660";
const OTHER_ORG = "other-org-start-place-7660";
const PERSON = "person-start-place-7660";
const PACKAGE = "@test-7660/agent";

vi.mock("next/headers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/headers")>()),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: async () => ({
        user: { id: "person-start-place-7660", role: "user" },
        session: { activeOrganizationId: "org-start-place-7660" },
      }),
    },
  },
  ensureGoogleAvatarSync: async () => {},
  ensureInitialAdminBootstrap: async () => {},
  ensureDefaultOrganizationMembership: async () => {},
  ensureAssistantBootstrap: async () => {},
}));
vi.mock("@/lib/agent-run-enqueue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-run-enqueue")>()),
  enqueueAgentRun: vi.fn(async ({ runId }: { runId: string }) => ({ runId, jobId: runId, status: "queued" })),
}));

import { launchAgentRun } from "../lifecycle-coordinator";
import { createAndTriggerRunWithContext } from "../run-actions";
import { createAgentTemplate, readAgentTemplateById } from "../store";

const SCHEMA = (process.env.SUPABASE_SCHEMA ?? "cinatra").replaceAll('"', '""');
const dbUrl = process.env.SUPABASE_DB_URL;
const hasDb = typeof dbUrl === "string" && dbUrl.length > 0 && !isPlaceholderDbUrl(dbUrl);
const authority = { orgId: ORG, can: () => true };

/** Every kind of place a page belongs to, what the run stores, and where the run is found. */
const PLACES = [
  { scope: { kind: "workspace" }, stored: { v: 1, kind: "workspace" }, base: "/workspace" },
  { scope: { kind: "organization", id: ORG }, stored: { v: 1, kind: "organization", id: ORG }, base: `/organizations/${ORG}` },
  { scope: { kind: "team", id: "team-7660" }, stored: { v: 1, kind: "team", id: "team-7660" }, base: "/teams/team-7660" },
  { scope: { kind: "project", id: "project-7660" }, stored: { v: 1, kind: "project", id: "project-7660" }, base: "/projects/project-7660" },
  { scope: { kind: "personal" }, stored: { v: 1, kind: "user", id: PERSON }, base: "" },
] as const;
const TEAM_PLACE = PLACES[2].stored;

let db: Client;
let templateId: string;

const readLaunch = async (id: string) => {
  const { rows } = await db.query(`SELECT launch_producer, launch_scope_anchor FROM "${SCHEMA}"."agent_runs" WHERE id = $1`, [id]);
  expect(rows).toHaveLength(1);
  return rows[0] as { launch_producer: string; launch_scope_anchor: unknown };
};

const placeOf = async (id: string) => (await readLaunch(id)).launch_scope_anchor;

/** A run that is already there, of this organization and with this start place. */
async function startingRun(place: unknown, orgId = ORG): Promise<string> {
  const id = `r_${randomUUID()}`;
  await db.query(
    `INSERT INTO "${SCHEMA}"."agent_runs" (id, template_id, org_id, run_by, input_params, status, launch_scope_anchor)
     VALUES ($1, $2, $3, $4, '{}', 'running', $5)`,
    [id, templateId, orgId, PERSON, place === null ? null : JSON.stringify(place)],
  );
  return id;
}

/** One start by a run; `by` names it the way the road of the producer does. */
async function startBy(producer: string, by: object, rest: object = {}): Promise<string> {
  const id = `r_${randomUUID()}`;
  await launchAgentRun({
    producer,
    frame: null,
    authority,
    dispatch: { kind: "caller_dispatches", why: "the test looks at the creation" },
    create: { kind: "full", input: { id, templateId, orgId: ORG, inputParams: {}, runBy: PERSON, ...by } },
    ...rest,
  } as never);
  return id;
}

/** The two roads on which a run starts a run, and the field each one names it in. */
const BY_A_RUN = [
  ["chat_or_widget_dispatch", "startedByRunId"],
  ["lifecycle_repair", "parentRunId"],
] as const;

async function removeSeed(): Promise<void> {
  await db.query(`DELETE FROM "${SCHEMA}"."agent_runs" WHERE org_id = ANY($1)`, [[ORG, OTHER_ORG]]);
  await db.query(`DELETE FROM "${SCHEMA}"."agent_templates" WHERE org_id = $1`, [ORG]);
  await db.query(`DELETE FROM public."member" WHERE "organizationId" = $1`, [ORG]);
  await db.query(`DELETE FROM public."organization" WHERE id = ANY($1)`, [[ORG, OTHER_ORG]]);
  await db.query(`DELETE FROM public."user" WHERE id = $1`, [PERSON]);
}

describe.skipIf(!hasDb)("the start place of a run, on a real database (cinatra#7660)", () => {
  beforeAll(async () => {
    db = new Client({ connectionString: dbUrl });
    await db.connect();
    await removeSeed();
    for (const id of [ORG, OTHER_ORG]) {
      await db.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [id]);
    }
    await db.query(
      `INSERT INTO public."user" (id, name, email, "emailVerified", role) VALUES ($1, $1, $1 || '@example.test', false, 'user')`,
      [PERSON],
    );
    await db.query(
      `INSERT INTO public."member" (id, "organizationId", "userId", "createdAt", role) VALUES ($1, $2, $1, now(), 'member')`,
      [PERSON, ORG],
    );
    templateId = `t_${randomUUID()}`;
    await createAgentTemplate({
      id: templateId,
      name: "start place",
      packageName: PACKAGE,
      status: "published",
      sourceNl: "test",
      compiledPlan: [],
      inputSchema: {},
      approvalPolicy: { steps: [] },
      orgId: ORG,
      creatorId: PERSON,
      ownerLevel: "organization",
      ownerId: ORG,
    });
  }, 60_000);

  afterAll(async () => {
    await removeSeed();
    await db.end();
  });

  describe.each(PLACES)("$scope.kind", ({ scope, stored, base }) => {
    it("run_page_create_and_trigger: a run started from its page stores it", async () => {
      const template = await readAgentTemplateById(templateId);
      const answer = await createAndTriggerRunWithContext(PERSON, ORG, template!, launchScopeAnchorForScope(scope, PERSON));
      if (!answer.ok) throw new Error(answer.error);
      expect(await readLaunch(answer.runId)).toEqual({
        launch_producer: "run_page_create_and_trigger",
        launch_scope_anchor: stored,
      });
    });

    it.each(BY_A_RUN)("%s: a run started by a run stores it too, and is found at its address", async (producer, field) => {
      const id = await startBy(producer, { [field]: await startingRun(stored) });
      const place = await placeOf(id);
      expect(place).toEqual(stored);
      const path = canonicalRunPath({ agentPackageName: PACKAGE, instanceId: id, anchor: parseLaunchScopeAnchor(place) });
      expect(path).toBe(`${base}/agents/test-7660/agent/${id}`);
      // A personal run has a page of its own; the page behind the other addresses reads this run from them.
      if (scope.kind === "personal") return;
      const segments = path.slice(`${base}/agents/`.length).split("/");
      expect(resolveScopedAgentRoute(segments)).toMatchObject({ kind: "instance", instanceId: id });
    });
  });

  describe.each(BY_A_RUN)("%s", (producer, field) => {
    it("keeps the place through a chain of three runs", async () => {
      const second = await startBy(producer, { [field]: await startingRun(TEAM_PLACE) });
      const third = await startBy(producer, { [field]: second });
      expect(await placeOf(third)).toEqual(TEAM_PLACE);
    });

    it("stores none when the starting run has none", async () => {
      expect(await placeOf(await startBy(producer, { [field]: await startingRun(null) }))).toBeNull();
    });

    it("takes the place of the starting run, not one that the caller hands over", async () => {
      const handedOver = { launchScopeAnchor: { v: 1, kind: "workspace" } };
      expect(await placeOf(await startBy(producer, { [field]: await startingRun(TEAM_PLACE) }, handedOver))).toEqual(TEAM_PLACE);
      expect(await placeOf(await startBy(producer, { [field]: await startingRun(null) }, handedOver))).toBeNull();
    });
  });

  it("takes none from a starting run of another organization, nor from one that is not there", async () => {
    const handedOver = { launchScopeAnchor: { v: 1, kind: "workspace" } };
    const foreign = await startingRun(TEAM_PLACE, OTHER_ORG);
    expect(await placeOf(await startBy("lifecycle_repair", { parentRunId: foreign }, handedOver))).toBeNull();
    expect(await placeOf(await startBy("lifecycle_repair", { parentRunId: `r_${randomUUID()}` }, handedOver))).toBeNull();
    // The other road refuses such a starting run before it creates anything.
    await expect(startBy("chat_or_widget_dispatch", { startedByRunId: foreign })).rejects.toThrow("absent from this organization");
  });

  it("stores none for a start without a starting run and without a place", async () => {
    expect(await placeOf(await startBy("chat_or_widget_dispatch", {}))).toBeNull();
  });
});
