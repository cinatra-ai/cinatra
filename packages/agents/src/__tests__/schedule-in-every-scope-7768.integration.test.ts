/**
 * A repeated schedule in all five scopes, with and without its person (#7768).
 *
 * Each case saves an hourly schedule, lets it start runs on a real database, and
 * compares the started run with the run that the schedule was set up on. Then the
 * person leaves the scope, leaves the organization or is deleted: the next run of a
 * shared schedule starts and uses a tool, and a personal schedule ends. The rule is
 * in the section "Schedules" of #7659.
 *
 * `waitsFor` lists every cell that main does not deliver yet, with the issues that
 * deliver it. A listed cell is checked too: its test fails as soon as the cell
 * holds, and the change that delivers it takes it off the list.
 *
 * A run gets a second limit only when a team's agent runs in a project, or when the
 * agent is for the admins of the workspace (#7661). The agent of each of the five
 * cases is installed for the scope itself, so no run there may have one. The second
 * limit is compared in a sixth case: a team's agent in a project.
 *
 * The person is in a team in every case, and the agent has an access setting that
 * lets a run be shared, so that a started run can lose neither unnoticed.
 *
 * Replaced are the queue, the check of the agent runtime, the sign-in of a browser
 * and the audit of the test's tool. The tool belongs to this test and calls no
 * outside system.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Client } from "pg";
import type { DeclaredTable } from "@cinatra-ai/sdk-extensions/manifest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WORKSPACE_SCOPE_SENTINEL } from "@/lib/assignment-scope";
import { buildLaunchScopeAnchor, canonicalRunPath, parseLaunchScopeAnchor } from "@/lib/launch-scope-anchor";

const SCOPES = ["workspace", "organization", "team", "project", "personal"] as const;
type Scope = (typeof SCOPES)[number];
const TEAM_AGENT = "project, with the agent of a team";

/** What a started run has in common with the run that its schedule was set up on. */
const POINTS = [
  "start place", "owner", "second limit", "project", "address", "waived reviews",
  "skills", "context", "co-owners", "data stored for the scope",
] as const;
/** What happens to the person before the next run. The personal schedule ends, every other one goes on. */
const PERSON = ["is present", "leaves the scope", "leaves the organization", "is deleted"] as const;
type Change = (typeof PERSON)[number];
type Cell = (typeof POINTS)[number] | Change;

const everywhere: Partial<Record<Cell, number[]>> = {
  owner: [7661, 7138],
  skills: [7811],
};
const shared: Partial<Record<Cell, number[]>> = {
  ...everywhere,
  context: [7774],
  "leaves the scope": [7774],
  "leaves the organization": [7774],
  "is deleted": [7774],
};
const waitsFor: Record<Scope | typeof TEAM_AGENT, Partial<Record<Cell, number[]>>> = {
  // The switch to a run without an organization is #7667. It keeps the cells that hold here.
  workspace: {
    ...everywhere,
    owner: [7667, 7138],
    context: [7923],
    "leaves the organization": [7923],
    "is deleted": [7923],
  },
  organization: shared,
  team: shared,
  project: shared,
  personal: { ...everywhere, context: [7811], "leaves the organization": [7775], "is deleted": [7775] },
  [TEAM_AGENT]: { "second limit": [7661, 7138] },
};

const clock = vi.hoisted(() => ({
  schedules: new Map<string, { runId: string }>(),
  queued: [] as string[],
}));
vi.mock("@/lib/auth-session", async (original) => ({
  ...(await original<typeof import("@/lib/auth-session")>()),
  getAuthSession: async () => null,
}));
vi.mock("../wayflow-preflight", async (original) => ({
  ...(await original<typeof import("../wayflow-preflight")>()),
  preflightWayflowAgent: async () => ({ code: "OK" }),
}));
vi.mock("@/lib/agent-run-enqueue", async (original) => ({
  ...(await original<typeof import("@/lib/agent-run-enqueue")>()),
  enqueueAgentRun: async ({ runId }: { runId: string }) => {
    clock.queued.push(runId);
    return { runId, jobId: runId, status: "queued" };
  },
}));
vi.mock("@/lib/background-jobs", async (original) => ({
  ...(await original<typeof import("@/lib/background-jobs")>()),
  getRedisConnection: async () => ({ set: async () => "OK", exists: async () => 0, del: async () => 1 }),
  ensureBackgroundJobRuntime: async () => ({
    queue: {
      upsertJobScheduler: async (id: string, _: unknown, job: { data: { runId: string } }) =>
        clock.schedules.set(id, job.data),
      removeJobScheduler: async (id: string) => clock.schedules.delete(id),
    },
  }),
}));

const schemaName = process.env.SUPABASE_SCHEMA ?? "cinatra";
const schema = `"${schemaName.replaceAll('"', '""')}"`;
const db = new Client({ connectionString: process.env.SUPABASE_DB_URL });

// The made-up extension whose tool the runs use. Its table keeps its rows by the scope of the run.
// Its name is new in every run of this file, so its table and its role are this file's own.
const NOTES_PACKAGE = `@example-org/schedule-notes-${randomBytes(4).toString("hex")}`;
let notes: { tables: DeclaredTable[]; physicalTableNames: string[]; roleName: string };

async function dropNotes() {
  for (const table of notes.physicalTableNames) await db.query(`DROP TABLE IF EXISTS ${schema}."${table}"`);
  if (!(await db.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [notes.roleName])).rowCount) return;
  await db.query(`DROP OWNED BY "${notes.roleName}"`);
  await db.query(`DROP ROLE "${notes.roleName}"`);
}

beforeAll(async () => {
  vi.stubEnv("BETTER_AUTH_SECRET", randomUUID());
  await db.connect();
  const { ensureExtensionDatabaseObjects, planExtensionDeclaredTables } = await import("@/lib/extension-migration-host");
  const plan = planExtensionDeclaredTables({
    packageName: NOTES_PACKAGE,
    declaredTables: [{
      name: "notes",
      organizationColumn: "org_id",
      scopeKindColumn: "scope_kind",
      scopeIdColumn: "scope_id",
      columns: [
        { name: "id", type: "text", notNull: true, primaryKey: true },
        ...["org_id", "scope_kind", "scope_id"].map((name) => ({ name, type: "text", notNull: true })),
      ],
    }],
  });
  if (!plan) throw new Error("The table of the test tool has no plan");
  notes = plan;
  await ensureExtensionDatabaseObjects({ client: db, schemaName, plan });
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  if (notes) await dropNotes();
  await db.end();
});

/**
 * The run uses the tool of this test, as an agent does: the run's token gives the run,
 * the run gives the actor, and the signed actor reaches the tool. The tool writes a note
 * for the scope of the run, or reads the notes of this scope.
 * Null when the run has no actor. `notes` is null when the run has no stored scope.
 */
async function callTool(runId: string, write?: string): Promise<{ notes: string[] | null } | null> {
  const store = await import("../store");
  const { mintRunToken, verifyRunToken } = await import("@/lib/agent-run-token");
  const { resolveAgentRunMcpActor } = await import("@/lib/agent-run-actor-resolve");
  const { issueAgentRunMcpActorToken, verifyAgentRunMcpActorToken } = await import("@/lib/agent-run-mcp-actor-token");
  const { getLocalMcpServerUrl, getPublicMcpServerUrl } = await import("@cinatra-ai/mcp-server/credentials");
  const { createInProcessPrimitiveTransport, invokePrimitive } = await import("@cinatra-ai/mcp-client");
  const { deriveOboCeilingChain, oboCeilingContains } = await import("@cinatra-ai/mcp-server/obo-ceiling");
  const { ExtensionDataRefusal, runExtensionDataOperation } = await import("@/lib/extension-data-tool");
  // The package config replaces the MCP barrel with a stub.
  const { mcpRequestContextStorage, resolveRequestRunContext } = await import("../../../mcp-server/src/request-context");

  const credential = mintRunToken();
  await store.setAgentRunTokenHash(runId, credential.tokenHash);
  const verified = await verifyRunToken(credential.token, store.readAgentRunByTokenHash);
  if (!verified.ok) throw new Error("The token of the run is refused");
  const run = await store.readAgentRunById(verified.run.id);
  if (run?.id !== runId || !run.oboCeiling) throw new Error("The run or its limit is missing");
  const actor = await resolveAgentRunMcpActor({
    runId, runBy: run.runBy!, orgId: run.orgId, sourceType: run.sourceType,
  });
  if (!actor) return null;
  const template = await store.readAgentTemplateById(run.templateId);
  const ceiling = deriveOboCeilingChain({
    ownerLevel: template?.ownerLevel, ownerId: template?.ownerId, orgId: run.orgId, projectId: run.projectId,
  });
  if (!ceiling || !oboCeilingContains(run.oboCeiling, ceiling)) throw new Error("The limit of the run is refused");
  const url = getPublicMcpServerUrl() ?? getLocalMcpServerUrl("/api/mcp");
  const signed = verifyAgentRunMcpActorToken({
    request: new Request(url),
    authHeader: `Bearer ${issueAgentRunMcpActorToken({ ...actor, oboCeiling: run.oboCeiling })}`,
    expectedAudience: url,
    expectedIssuer: new URL("/api/auth", url).href,
  });
  if (!signed) throw new Error("The actor of the run is refused");

  const transport = createInProcessPrimitiveTransport({
    schedule_notes: async ({ actor: caller, input }) => {
      const caught = mcpRequestContextStorage.getStore()?.runId;
      if (!caught || !caller.orgId) throw new Error("The tool has no run");
      const data = (request: Parameters<typeof runExtensionDataOperation>[0]["request"]) =>
        runExtensionDataOperation({
          client: db, schemaName, packageName: NOTES_PACKAGE, tables: notes.tables,
          orgId: caller.orgId!, runId: caught, request, audit: async () => {},
        });
      const { note } = input as { note?: string };
      const reply = { runId: caught, orgId: caller.orgId, oboCeiling: caller.oboCeiling };
      try {
        if (note) await data({ operation: "insert", table: "notes", values: { id: note } });
        const found = await data({
          operation: "select", table: "notes",
          where: { scope_kind: { boundScope: true }, scope_id: { boundScope: true } },
        });
        return { ...reply, notes: "rows" in found ? found.rows.map((row) => row.id) : [] };
      } catch (error) {
        if (error instanceof ExtensionDataRefusal && error.reason === "no-scope") return { ...reply, notes: null };
        throw error;
      }
    },
  });
  const context = resolveRequestRunContext({ delegatedRunId: signed.runId, failClosed: true });
  const reply = await mcpRequestContextStorage.run(
    { ...signed, runId: context.runId, delegatedActor: signed },
    () => invokePrimitive(transport, {
      primitiveName: "schedule_notes", mode: "agentic", input: write ? { note: write } : {},
      actor: { ...signed, actorType: "model", source: "agent" },
    }),
  ) as { notes: string[] | null };
  expect(reply).toMatchObject({ runId, orgId: run.orgId, oboCeiling: run.oboCeiling });
  return reply;
}

/**
 * Sets a schedule up in the scope, lets it start its runs, and returns the cells that hold.
 * The agent is installed for the scope itself, or with `ofTeam` for a team of the person.
 */
async function runSchedule(scope: Scope, change: Change, ofTeam = false): Promise<Set<Cell>> {
  const store = await import("../store");
  const { launchAgentRun } = await import("../lifecycle-coordinator");
  const { setRunTriggerForActor } = await import("../trigger-service");
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  const { AgentTemplateScopeError } = await import("../auth-policy");
  const { buildActorContextFromRun } = await import("@/lib/authz/build-actor-context-from-run");
  const { verifySessionAuthority } = await import("@/lib/org-write/authority");
  const { addRunCoOwner, resolveRunCoOwnerUserIds } = await import("../run-co-owners-store");
  const { readReviewWaiverDecision } = await import("../review-waiver-store");
  const { resolveAssignmentScopeChain } = await import("../effective-assigned-skills");

  const held = new Set<Cell>();
  const orgId = randomUUID(), person = randomUUID(), peer = randomUUID(), templateId = randomUUID();
  const teamId = randomUUID();
  const kind = scope === "personal" ? "user" : scope;
  const scopeId = {
    workspace: WORKSPACE_SCOPE_SENTINEL, organization: orgId, team: teamId, project: randomUUID(), personal: person,
  }[scope];
  const projectId = scope === "project" ? scopeId : null;
  const anchor = buildLaunchScopeAnchor({ kind, id: kind === "workspace" ? undefined : scopeId });
  const packageName = `@example-org/schedule-${templateId}`;
  const runIds = async () => (await db.query<{ id: string }>(
    `SELECT id FROM ${schema}.agent_runs WHERE template_id = $1 ORDER BY id`, [templateId])).rows.map((row) => row.id);
  clock.schedules.clear();
  clock.queued.length = 0;

  const removePerson = async () => {
    // Leaving the scope is leaving the team or the project of the schedule, and for an
    // organization's schedule the organization itself. Who leaves the organization or
    // is deleted leaves every team and project too.
    const leavesOrganization = change !== "leaves the scope" || scope === "organization";
    if (leavesOrganization || scope === "team")
      await db.query('DELETE FROM public."teamMember" WHERE "userId" = $1', [person]);
    await db.query(`DELETE FROM ${schema}.project_access WHERE principal_id = $1`, [person]);
    if (leavesOrganization) await db.query('DELETE FROM public.member WHERE "userId" = $1', [person]);
    if (change === "is deleted") await db.query('DELETE FROM public."user" WHERE id = $1', [person]);
  };

  const readPoints = async (runId: string) => {
    const { rows: [row] } = await db.query(`SELECT * FROM ${schema}.agent_runs WHERE id = $1`, [runId]);
    const place = parseLaunchScopeAnchor(row.launch_scope_anchor);
    const decision = await readReviewWaiverDecision({
      runId, orgId, artifactType: "schedule_probe", artifactId: randomUUID(), representationRevisionId: randomUUID(),
    });
    const context = resolveAssignmentScopeChain({ snapshot: row.assignment_scope_snapshot, durableOrgId: row.org_id }).snapshot;
    return {
      "start place": place,
      // The columns of #7661. A value is there only when the run stores one.
      owner: row.owner_level ? [row.owner_level, row.owner_id] : undefined,
      "second limit": row.limit_level ? [row.limit_level, row.limit_id] : undefined,
      project: row.project_id,
      address: canonicalRunPath({ agentPackageName: packageName, instanceId: runId, anchor: place }).replace(runId, "{run}"),
      "waived reviews": decision?.waiver?.waiverId,
      skills: (await db.query(
        `SELECT skill_id, skill_revision_id FROM ${schema}.run_selected_skill_revisions WHERE run_id = $1`, [runId])).rows,
      // Only the personal area compares the person here. For a shared scope the person is checked apart, below.
      context: scope === "personal" ? context : { ...context, originatingHumanUserId: undefined },
      person: context.originatingHumanUserId,
      "co-owners": await resolveRunCoOwnerUserIds(runId),
    };
  };

  try {
    await db.query('INSERT INTO public.organization (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())', [orgId]);
    for (const id of [person, peer]) {
      await db.query(`INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
        VALUES ($1, $1, $2, true, now(), now())`, [id, `${id}@example.com`]);
      await db.query(`INSERT INTO public.member (id, "organizationId", "userId", role, "createdAt")
        VALUES ($1, $2, $3, 'member', now())`, [randomUUID(), orgId, id]);
    }
    // The team of the schedule or of the agent, and in every other case a team the person is in.
    await db.query(`INSERT INTO public.team (id, name, slug, "organizationId", "createdAt")
      VALUES ($1, $1, $1, $2, now())`, [teamId, orgId]);
    await db.query('INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt") VALUES ($1, $2, $3, now())',
      [randomUUID(), teamId, person]);
    if (scope === "project") {
      await db.query(`INSERT INTO ${schema}.projects (id, name, slug, owner_level, owner_id, organization_id)
        VALUES ($1, $1, $1, 'user', $2, $3)`, [scopeId, peer, orgId]);
      await db.query(`INSERT INTO ${schema}.project_access (project_id, principal_level, principal_id, role, granted_by)
        VALUES ($1, 'user', $2, 'write', $3)`, [scopeId, person, peer]);
    }
    // An agent installed for the workspace is stored for the organization of its installer until #7667.
    await store.createAgentTemplate({
      id: templateId, packageName, name: packageName, orgId,
      ownerLevel: ofTeam ? "team" : scope === "workspace" ? "organization" : kind,
      ownerId: ofTeam ? teamId : scope === "workspace" ? orgId : scopeId,
      sourceNl: "test", compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] },
    });
    // With no stored setting only the owner is admitted, and then no co-owner is carried to a started run.
    await db.query(`INSERT INTO ${schema}.extension_access_policy (resource_kind, resource_id, policy)
      VALUES ('agent_template', $1, $2::jsonb)`, [templateId, JSON.stringify({
      runListVisibility: ["workspace"], runDataVisibility: ["workspace"], runExecuteVisibility: ["workspace"],
      allowRunSharing: true,
    })]);

    const launch = await launchAgentRun({
      producer: "run_page_pending", frame: { userId: person }, interactive: true,
      authority: await verifySessionAuthority(person, orgId), launchScopeAnchor: anchor,
      create: {
        kind: "pre_dispatch",
        input: {
          templateId, orgId, runBy: person, projectId,
          scopeActor: await buildActorContextFromRun({ id: templateId, runBy: person, orgId }),
        },
      },
      dispatch: { kind: "await_trigger", why: "The person sets a repeated schedule" },
    });
    if (launch.carrier.kind !== "run") throw new Error("The start made no run");
    const first = launch.carrier.run.id;
    // Sharing a run writes the co-owner to both lists.
    await addRunCoOwner(first, peer, peer);
    await db.query(`INSERT INTO ${schema}.extension_co_owners (resource_kind, resource_id, user_id, granted_by)
      VALUES ('agent_run', $1, $2, $2)`, [first, peer]);
    await db.query(`INSERT INTO ${schema}.run_selected_skill_revisions
      (id, run_id, skill_id, skill_revision_id, selection_source) VALUES ($1, $2, $3, $4, 'user_forced')`,
      [randomUUID(), first, randomUUID(), randomUUID()]);
    await db.query(`INSERT INTO ${schema}.artifact_review_waivers
      (id, org_id, scope_kind, scope_id, artifact_type, given_by, given_run_id)
      VALUES ($1, $2, $3, $4, 'schedule_probe', $5, $6)`, [randomUUID(), orgId, kind, scopeId, person, first]);
    const note = randomUUID();
    expect(await callTool(first, note)).toMatchObject({ notes: expect.arrayContaining([note]) });
    const saved = await setRunTriggerForActor({ userId: person, source: "ui" },
      { runId: first, triggerType: "recurring", cronExpression: "0 * * * *", timezone: "UTC" });
    if (!saved.ok) throw new Error(saved.error);
    const scheduleId = saved.jobSchedulerId!;
    expect(clock.schedules.get(scheduleId)).toEqual({ runId: first });

    /** One time of the schedule, while the queue still holds it. Returns the run it started. */
    const nextTime = async (hour: number) => {
      const job = clock.schedules.get(scheduleId);
      if (!job) return undefined;
      const before = await runIds();
      await runAgentRunTriggerReleaseJob(job, `repeat:${scheduleId}:${Date.now() + hour * 3_600_000}`);
      const started = (await runIds()).filter((id) => !before.includes(id));
      expect(clock.queued.splice(0)).toEqual(started);
      expect(started.length).toBeLessThanOrEqual(1);
      return started[0];
    };

    const second = await nextTime(1);
    if (!second) throw new Error("The schedule started no run while the person is present");
    // The first firing leaves the schedule in the queue for the next time.
    expect(clock.schedules.get(scheduleId)).toEqual({ runId: first });
    const used = await callTool(second);
    if (!used) throw new Error("The started run has no actor while the person is present");

    if (change === "is present") {
      held.add("is present");
      const [source, started] = [await readPoints(first), await readPoints(second)];
      // The first run has a value for every point that main can store, the person's team in its
      // context among them. Only the project of a run outside a project is empty on both.
      expect(source).toMatchObject({
        "start place": anchor, project: projectId, "waived reviews": expect.any(String), "co-owners": [peer],
        context: { teamIds: [teamId] },
      });
      expect(source.skills).toHaveLength(1);
      expect(source.person).toBe(person);
      // The skill assignment of a shared schedule's run names no person, so no skill is
      // assigned to it for a person. The run itself still names who set the schedule up.
      if (scope !== "personal") expect(started.person).toBeUndefined();
      if (!ofTeam) expect([source["second limit"], started["second limit"]]).toEqual([undefined, undefined]);
      for (const point of POINTS) {
        const holds = point === "data stored for the scope"
          ? used.notes?.includes(note)
          : source[point] !== undefined && isDeepStrictEqual(source[point], started[point]);
        if (holds) held.add(point);
      }
      return held;
    }

    await removePerson();
    const before = await runIds();
    let third: string | undefined;
    let refused = false;
    try {
      third = await nextTime(2);
    } catch (error) {
      // Main refuses the start for the person. Every other error fails the test.
      if (!(error instanceof AgentTemplateScopeError)) throw error;
      expect(["cross_org", "not_team_member", "not_project_member"]).toContain(error.reason);
      refused = true;
    }
    // The personal area is the person's own: once the person is gone, no run starts there.
    // A shared schedule stays in the queue.
    if (scope === "personal") expect(await runIds()).toEqual(before);
    else expect(clock.schedules.get(scheduleId)).toEqual({ runId: first });
    if (refused) return held;
    // A shared schedule's next run has to reach the data of its scope, as the first one did.
    const reached = third ? await callTool(third) : undefined;
    if (scope === "personal" ? !third && !clock.schedules.has(scheduleId) : reached?.notes?.includes(note)) held.add(change);
    return held;
  } finally {
    for (const table of ["agent_run_tokens", "run_selected_skill_revisions", "run_co_owners", "agent_run_triggers"])
      await db.query(`DELETE FROM ${schema}.${table} WHERE run_id = ANY($1)`, [await runIds()]);
    await db.query(`DELETE FROM ${schema}.extension_co_owners WHERE resource_kind = 'agent_run' AND resource_id = ANY($1)`, [await runIds()]);
    await db.query(`DELETE FROM ${schema}.artifact_review_waivers WHERE org_id = $1`, [orgId]);
    await db.query(`DELETE FROM ${schema}.agent_runs WHERE template_id = $1`, [templateId]);
    await db.query(`DELETE FROM ${schema}.extension_access_policy WHERE resource_kind = 'agent_template' AND resource_id = $1`, [templateId]);
    await store.deleteAgentTemplate(templateId);
    await db.query(`DELETE FROM ${schema}.project_access WHERE project_id = $1`, [projectId]);
    await db.query(`DELETE FROM ${schema}.projects WHERE organization_id = $1`, [orgId]);
    await db.query("DELETE FROM public.organization WHERE id = $1", [orgId]);
    await db.query('DELETE FROM public."user" WHERE id = ANY($1)', [[person, peer]]);
  }
}

const check = (of: keyof typeof waitsFor, cell: Cell, holds: boolean) => {
  const issues = waitsFor[of][cell];
  expect(holds, issues
    ? `"${cell}" holds now for the scope ${of}: take it off the list waitsFor in this file`
    : `"${cell}" no longer holds for the scope ${of}`).toBe(!issues);
};
const title = (of: keyof typeof waitsFor, text: string, cell: Cell) => {
  const issues = waitsFor[of][cell];
  return issues ? `${text}: NOT YET, waits for ${issues.map((issue) => `#${issue}`).join(" and ")}` : text;
};

describe.each(SCOPES)("a repeated schedule of the scope: %s (#7768)", (scope) => {
  let present: Set<Cell>;
  beforeAll(async () => { present = await runSchedule(scope, "is present"); }, 60_000);

  // A second limit is not due in these five cases; the present case checks that no run has one.
  for (const point of POINTS.filter((one) => one !== "second limit"))
    it(title(scope, `the started run has the same ${point}`, point), () => check(scope, point, present.has(point)));

  for (const change of PERSON) {
    // The workspace and the personal area have no membership of their own that a person could leave.
    if (change === "leaves the scope" && (scope === "workspace" || scope === "personal")) continue;
    const outcome = scope === "personal" && change !== "is present" ? "the schedule ends" : "the next run starts and uses a tool";
    it(title(scope, `the person ${change}: ${outcome}`, change), async () => {
      const held = change === "is present" ? present : await runSchedule(scope, change);
      check(scope, change, held.has(change));
    }, 60_000);
  }
});

describe(`a repeated schedule of the scope: ${TEAM_AGENT} (#7768)`, () => {
  it(title(TEAM_AGENT, "the started run has the same second limit", "second limit"), async () => {
    const held = await runSchedule("project", "is present", true);
    check(TEAM_AGENT, "second limit", held.has("second limit"));
  }, 60_000);
});
