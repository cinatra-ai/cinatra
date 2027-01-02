//
// Real Postgres, recommendation hold and skip, recurring release and model step resolver.
// Only dispatch, the queue and its Redis flag are doubled in the delivery path.
// The worker job is the real one.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import {
  injectedCatalogSkillIds,
  injectedSkillMembers,
  resolveInjectedSkillSet,
} from "@cinatra-ai/skills/injection";

const enqueue = vi.hoisted(() => vi.fn());
vi.mock("@/lib/background-jobs", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/background-jobs")>(),
  enqueueBackgroundJob: enqueue,
  getRedisConnection: async () => ({ set: async () => "OK" }),
}));

// The bridge imports registries that list optional extensions absent in this tier.
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_MANIFEST: {},
  STATIC_EXTENSION_RECORDS: [],
  GENERATED_EXTENSION_SERVER_ENTRIES: {},
  GENERATED_CONNECTOR_ENTRY_MODULES: {},
  GENERATED_CONNECTOR_MCP_MODULES: {},
  GENERATED_CONNECTOR_PRIMITIVE_HANDLERS: {},
  GENERATED_EXTERNAL_MCP_TOOLBOXES: {},
  GENERATED_WIDGET_STREAM_AGENTS: {},
  GENERATED_CHAT_WIDGET_MODULES: {},
  GENERATED_CHAT_WIDGET_MANIFEST_MODULES: {},
  GENERATED_DEV_SETUP_MODULES: {},
}));
vi.mock("@/lib/generated/field-renderer-components", () => ({
  GENERATED_FIELD_RENDERER_COMPONENTS: {},
}));

const schema = "cinatra_test_skill_choice_7455";
const url = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = url !== "" && !isPlaceholderDbUrl(url);
const suffix = randomUUID();
const orgId = `org-${suffix}`;
const userId = `user-${suffix}`;
const coOwnerId = `co-owner-${suffix}`;
const templateId = `template-${suffix}`;
const shortId = "made-up-agent-7455";
const agentId = `@test/${shortId}`;
const alpha = "@test/notes-skill:alpha";
const beta = "@test/notes-skill:beta";
const gamma = "@test/notes-skill:gamma";
const assigned = [alpha, beta, gamma];
const projectSkills = [...assigned, "@test/notes-skill:delta", "@test/notes-skill:epsilon"].sort();
const workspaceSkill = "@test/notes-skill:workspace";
// An agent with a skill of its own, which a read without a person finds.
const requiredAgent = "@test/required-agent-7455";
const ownSkill = "@test/notes-skill:own";
const requiredTemplateId = `required-template-${suffix}`;
const revision = (skillId: string) => `${skillId}@7`;
// A skill of a package in the installed store, which a direct assignment can name.
const storedPackage = "@test/stored-skill-7455";
const storedSkill = `${storedPackage}:pinned`;
const storedDigest = "a5".repeat(32);
const storedManifest = JSON.stringify({ name: storedPackage, cinatra: { kind: "skill" } });
const recommendationRule = {
  orgId, checkpoint: "recommendation", artifactType: "*",
  destinationClass: "none", originKind: "agent_produced",
} as const;

// The scorer as it answers an input that fits the skills `fits` names: it keeps
// the restriction it is given, as the real one does.
function scoreWithin(fits: (skillId: string) => boolean = () => true) {
  return async ({ restrictToSkillIds }: { restrictToSkillIds?: readonly string[] }) =>
    (restrictToSkillIds ?? []).filter(fits).map((skillId, index) => ({
      skillId, skillRevisionId: revision(skillId), name: skillId, displayName: skillId,
      vendorName: null, score: 1, rank: index + 1, recommended: true, scoredFeatures: [],
    }));
}

let admin: Client;
let db: typeof import("../../../packages/agents/src/db");
let store: typeof import("../../../packages/agents/src/store");
let choices: typeof import("@/lib/run-selected-skill-revisions");
let bridge: typeof import("@/app/api/llm-bridge/route");

async function assign(agent: string, ids: string[], kind: string, owner: string) {
  await admin.query(`INSERT INTO "${schema}".custom_skill_assignments
    (skill_id, agent_id, owner_type, owner_id, created_by)
    SELECT id, $2, $3, $4, $5 FROM unnest($1::text[]) AS id`, [ids, agent, kind, owner, userId]);
}

async function newRun(template = templateId, projectId?: string) {
  const run = await store.createAgentRunPendingInput(
    { templateId: template, projectId, orgId, runBy: userId, inputParams: {} },
    { orgId, can: () => true },
  );
  expect(run.status).toBe("pending_input");
  return run.id;
}

function keep(runId: string, ids: string[]) {
  const applied = choices.replaceRunSelectedSkillRevisionsBeforeStart({
    runId,
    scopeSkillIds: assigned,
    selections: ids.map((skillId) => ({
      skillId, skillRevisionId: revision(skillId), selectionSource: "recommended_confirmed",
    })),
  });
  expect(applied).toBe(true);
}

async function parkSkills(runId: string) {
  const { evaluatePolicy } = await import("@/lib/lifecycle/lifecycle-policy");
  const { evaluateThenPark } = await import("@/lib/lifecycle/lifecycle-continuation");
  const { maybeParkCheckpoint } = await import("../../../packages/agents/src/lifecycle-continuation-park-store");
  const { recommendationHoldEventId } = await import("../../../packages/agents/src/recommendation-hold");
  const decision = evaluatePolicy({
    checkpoint: "recommendation", artifactType: "*", destinationClass: "none",
    originKind: "agent_produced", humanPresent: true, orgRule: { bound: "silent" },
  });
  const outcome = evaluateThenPark(decision, {
    checkpoint: "recommendation", destinationClass: "none",
  });
  const park = await maybeParkCheckpoint(outcome, {
    runId, eventId: recommendationHoldEventId(runId),
  });
  if (!park.parked) throw new Error(park.reason);
  await choices.writeRunRecommendationOfferedSet({
    runId, holdId: park.parkId,
    offered: assigned.map((skillId, index) => ({
      skillId, skillRevisionId: revision(skillId), recommended: true, rank: index + 1,
    })),
  });
  return park.parkId;
}

const who = {
  actor: { actorType: "human", source: "ui", userId },
  roleHints: { actorOrganizationId: orgId },
} as const;
const dispatch = async () => ({ ok: true as const });

async function clearEveryBox(runId: string) {
  const { skipRecommendationForActor } = await import("../../../packages/agents/src/run-recommendation-core");
  await parkSkills(runId);
  keep(runId, [alpha]);
  expect(choices.readRunSelectedSkillRevisions(runId).map((row) => row.skillId)).toEqual([alpha]);
  const result = await skipRecommendationForActor({ runId, who, dispatch });
  expect(result).toMatchObject({ ok: true, dispatched: true });
  expect(choices.hasRunRecommendationSkip(runId)).toBe(true);
  expect(choices.readRunSelectedSkillRevisions(runId)).toEqual([]);
}

function pins(runId: string) {
  return choices.readRunSelectedSkillRevisions(runId).map(({ skillId, skillRevisionId }) => ({
    skillId, skillRevisionId,
  }));
}

async function runAgent(runId: string) {
  const run = await store.readAgentRunById(runId);
  if (!run) throw new Error(`Missing run ${runId}`);
  const packageName = (await store.readAgentTemplateById(run.templateId))?.packageName;
  if (!packageName) throw new Error("Missing agent package");
  return { run, packageName };
}

async function workerAssignments(runId: string) {
  const { resolveAssignedSkillIdsForRun } = await import("@/lib/agent-run-actor-resolve");
  const { run, packageName } = await runAgent(runId);
  return resolveAssignedSkillIdsForRun(run, packageName);
}

async function step(runId: string) {
  const { run, packageName } = await runAgent(runId);
  const agentId = packageName.split("/")[1];
  const ports = bridge.buildAgentRunInjectionPorts({
    run, agentId, declaredDependencySkillIds: [],
    resolveAssignedSkillIds: bridge.bridgeAssignments(run, agentId),
  });
  return resolveInjectedSkillSet({ kind: "agent-run", agentId, runId, userId }, ports);
}

// Runs the real worker job. It records the run's skills and then fails the run on
// an input of the wrong type, so no agent is called.
async function recordedByTheWorker(runId: string) {
  const { runAgentBuilderExecutionJob } = await import("../../../packages/agents/src/execution");
  const { listSkillsUsedForRun } = await import("@/lib/agent-run-skills-used");
  const { run } = await runAgent(runId);
  const setInputs = (schemaText: string) => admin.query(
    `UPDATE "${schema}".agent_templates SET input_schema = $1 WHERE id = $2`, [schemaText, run.templateId]);
  await admin.query(`UPDATE "${schema}".agent_runs SET status = 'queued', input_params = $1 WHERE id = $2`,
    [JSON.stringify({ topic: "plain text" }), runId]);
  await setInputs(JSON.stringify({ type: "object", properties: { topic: { type: "object" } } }));
  try {
    await runAgentBuilderExecutionJob({ runId }, `test-${runId}`);
  } finally {
    await setInputs("{}");
  }
  const after = await store.readAgentRunById(runId);
  expect(after).toMatchObject({ status: "failed", error: expect.stringContaining("Run cannot start") });
  return listSkillsUsedForRun({ runId }).map((row) => row.skillId).sort();
}

// The start of a run nobody answered reads without a person. The assignments of
// this file belong to an organization, so such a start records none of them.
async function expectDelivery(runId: string, expected: readonly string[], recorded = expected) {
  const delivered = await step(runId);
  expect(injectedCatalogSkillIds(delivered)).toEqual(expected);
  expect(await recordedByTheWorker(runId)).toEqual([...recorded].sort());
  return delivered;
}

async function stepWithoutAlpha(runId: string) {
  await admin.query(`DELETE FROM "${schema}".custom_skill_assignments
    WHERE skill_id = $1 AND agent_id = $2`, [alpha, agentId]);
  try {
    return await step(runId);
  } finally {
    await assign(agentId, [alpha], "organization", orgId);
  }
}

async function scheduledCopies(runId: string) {
  const { createOrUpdateRunTrigger } = await import("../../../packages/agents/src/trigger-store");
  const { runAgentRunTriggerReleaseJob } = await import("../../../packages/agents/src/trigger-release-job");
  const jobSchedulerId = `trigger-release-${runId}`;
  await createOrUpdateRunTrigger({
    runId, triggerType: "recurring", cronExpression: "0 9 * * MON",
    timezone: "UTC", enabled: true, jobSchedulerId,
  });
  async function tick(time: number) {
    enqueue.mockClear();
    await runAgentRunTriggerReleaseJob({ runId }, `repeat:${jobSchedulerId}:${time}`);
    const jobs = enqueue.mock.calls.filter(([name]) => name === "agent-builder-execution");
    expect(jobs).toHaveLength(1);
    const copyId: string = jobs[0][1].runId;
    expect(copyId).not.toBe(runId);
    expect(await store.readAgentRunById(copyId)).toMatchObject(
      { templateId: (await store.readAgentRunById(runId))?.templateId, runBy: userId, orgId });
    return copyId;
  }
  const first = await tick(1000);
  const second = await tick(2000);
  expect(second).not.toBe(first);
  return [first, second];
}

async function secondCopyId(runId: string) {
  return (await scheduledCopies(runId))[1];
}

async function expectFailedRead(table: "run_selected_skill_revisions" | "run_recommendation_skips") {
  const runId = await newRun();
  await admin.query(`ALTER TABLE "${schema}"."${table}" RENAME TO unavailable`);
  try {
    await expect(step(runId)).rejects.toThrow();
  } finally {
    await admin.query(`ALTER TABLE "${schema}".unavailable RENAME TO "${table}"`);
  }
}

describe.skipIf(!HAS_DB)("Which skills reach the model step", () => {
  beforeAll(async () => {
    vi.stubEnv("SUPABASE_SCHEMA", schema);
    admin = new Client({ connectionString: url });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(admin, buildCreateStoreSchemaQueries(schema), { additionalHeads: ["DO $$ "] });
    vi.stubGlobal("__cinatraPostgresSchemaInitialized", true);
    db = await import("../../../packages/agents/src/db");
    store = await import("../../../packages/agents/src/store");
    choices = await import("@/lib/run-selected-skill-revisions");
    bridge = await import("@/app/api/llm-bridge/route");

    await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt")
      VALUES ($1, $1, $1, now())`, [orgId]);
    await admin.query(`INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
      VALUES ($1, $1, $2, false, now(), now()), ($3, $3, $4, false, now(), now())`,
      [userId, `${userId}@example.test`, coOwnerId, `${coOwnerId}@example.test`]);
    await admin.query(`INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
      VALUES ($1, $2, $3, 'member', now())`, [`member-${suffix}`, orgId, userId]);
    await store.createAgentTemplate({
      id: templateId, orgId, name: "Notes", sourceNl: "Write notes", packageName: agentId,
      status: "active", compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] },
    });
    await store.createAgentTemplate({
      id: requiredTemplateId, orgId, name: "Required notes", sourceNl: "Write notes", packageName: requiredAgent,
      status: "active", compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] },
    });
    for (const id of [...projectSkills, workspaceSkill]) {
      const slug = id.split(":")[1];
      const skill = {
        id, slug, name: slug, description: slug, content: slug, prefillText: slug, isCustom: true,
        level: "organization", packageId: "@test/notes-skill", packageName: "Notes", packageSlug: "notes",
      };
      await admin.query(`INSERT INTO "${schema}".skills (id, payload, lifecycle_state)
        VALUES ($1, $2, 'active')`, [id, skill]);
    }
    await admin.query(`INSERT INTO "${schema}".skills (id, payload, lifecycle_state)
      VALUES ($1, $2, 'active')`, [ownSkill, {
      id: ownSkill, slug: "own", name: "own", description: "own", content: "own", prefillText: "own",
      level: "agent", agentId: requiredAgent, isCustom: true, packageId: "@test/notes-skill",
      packageName: "Notes", packageSlug: "notes",
    }]);
    await admin.query(`INSERT INTO "${schema}".skills (id, payload, lifecycle_state)
      VALUES ($1, $2, 'active')`, [storedSkill, {
      id: storedSkill, slug: "pinned", name: "pinned", description: "pinned", content: "pinned",
      prefillText: "pinned", level: "workspace", packageId: storedPackage, packageName: storedPackage,
      packageSlug: "stored-skill-7455",
      source: { origin: "extension", scope: null, packageRef: storedPackage,
        revision: { kind: "digest", value: storedDigest }, relativePath: "skills/pinned/SKILL.md" },
    }]);
    await admin.query(`INSERT INTO "${schema}".installed_extension
      (id, package_name, owner_level, owner_id, organization_id, kind, status, source, version)
      VALUES ($1, $2, 'organization', $3, $3, 'skill', 'active', '{}', '1.0.0')`,
      [`install-${suffix}`, storedPackage, orgId]);
    await assign(agentId, [alpha, gamma], "organization", orgId);
    await assign(shortId, [beta], "organization", orgId);
  }, 90_000);

  afterAll(async () => {
    try {
      await db?.agentBuilderPool.end();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DELETE FROM public."member" WHERE "userId" = $1`, [userId]);
      await admin.query(`DELETE FROM public."user" WHERE id IN ($1, $2)`, [userId, coOwnerId]);
      await admin.query(`DELETE FROM public."organization" WHERE id = $1`, [orgId]);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await admin.end();
    }
  });

  describe("Skill choice at run start and at the model step", () => {
    const chosen = [alpha, beta];
    async function choose(id: string) {
      await parkSkills(id);
      keep(id, chosen);
    }

    it.each([
      { name: "offered and chosen", prepare: choose, expected: chosen },
      { name: "offered and skipped", prepare: clearEveryBox, expected: [] },
      { name: "not offered", prepare: undefined, expected: assigned, recorded: [] },
      { name: "offered and not answered", prepare: parkSkills, expected: assigned, recorded: [] },
      { name: "copied by a schedule", prepare: undefined, expected: undefined },
    ])("$name", async ({ prepare, expected, recorded }) => {
      if (expected) {
        const id = await newRun();
        await prepare?.(id);
        await expectDelivery(id, expected, recorded);
        return;
      }

      for (const [answer, skills] of [[choose, chosen], [clearEveryBox, []], [parkSkills, assigned]] as const) {
        const source = await newRun();
        await answer(source);
        for (const copy of await scheduledCopies(source)) {
          const delivered = await expectDelivery(copy, skills, answer === parkSkills ? [] : skills);
          expect(pins(copy)).toEqual(pins(source));
          if (answer === choose) {
            expect(injectedSkillMembers(delivered)).toMatchObject(
              chosen.map((skillId) => ({ skillId, revisionId: revision(skillId) })),
            );
          }
        }
      }
    }, 120_000);
  });

  it("A confirm with no skill leaves the step with no skills -7455", async () => {
    const core = await import("../../../packages/agents/src/run-recommendation-core");
    const { encodeRecommendationHoldRef } = await import("../../../packages/agents/src/recommendation-hold");
    const runId = await newRun();
    const holdId = await parkSkills(runId);
    const result = await core.confirmRecommendationForActor({
      runId, who, dispatch, confirmedSkillIds: [],
      holdRef: encodeRecommendationHoldRef({ runId, holdId }) ?? undefined,
      keepRecommended: { scope: { scopeKind: "organization", scopeId: orgId } },
      writeSelection: (write) => core.writeRunSkillSelectionForActor({ ...write, who }),
    });
    expect(result).toMatchObject({ ok: true, dispatched: true });
    expect(injectedCatalogSkillIds(await step(runId))).toEqual([]);
    expect(result).not.toHaveProperty("kept");
    expect(choices.hasRunRecommendationSkip(runId)).toBe(true);
  });

  it.each([false, true])("an empty write skips all skills (recorded offer %s)", async (offered) => {
    const { writeRunSkillSelectionForActor } = await import("../../../packages/agents/src/run-recommendation-core");
    const runId = await newRun();
    const holdId = offered ? await parkSkills(runId) : undefined;
    keep(runId, [alpha]);
    const result = await writeRunSkillSelectionForActor({
      runId, holdId, who, confirmedSkillIds: [],
      keepRecommended: { scope: { scopeKind: "organization", scopeId: orgId } },
    });
    const rejected = choices.readRunRejectedRecommendations(runId).map((row) => row.skillId);
    expect(result).toMatchObject({ ok: true, written: 0, efficacy: { accepted: [] } });
    expect(result.efficacy.rejected.sort()).toEqual(rejected.sort());
    expect(result).not.toHaveProperty("kept");
    expect(pins(runId)).toEqual([]);
    expect(choices.readRunSkillChoice(runId)).toEqual({ kind: "none" });
    expect(injectedCatalogSkillIds(await step(runId))).toEqual([]);
  });

  it("a co-owner can execute but cannot skip the owner's skills", async () => {
    const { writeRunSkillSelectionForActor } = await import("../../../packages/agents/src/run-recommendation-core");
    const { RECOMMENDATION_DECISION_REFUSAL } = await import("../../../packages/agents/src/recommendation-hold");
    const runId = await newRun();
    await store.addRunCoOwner(runId, coOwnerId, userId);
    keep(runId, [alpha]);
    const before = pins(runId);
    const result = await writeRunSkillSelectionForActor({
      runId, confirmedSkillIds: [], who: { ...who, actor: { ...who.actor, userId: coOwnerId } },
    });
    expect(result).toMatchObject({ ok: false, written: 0, refusal: RECOMMENDATION_DECISION_REFUSAL });
    expect(pins(runId)).toEqual(before);
    expect(choices.hasRunRecommendationSkip(runId)).toBe(false);
    expect(choices.readRunRejectedRecommendations(runId)).toEqual([]);
  });

  it("an empty write after start leaves the choice alone", async () => {
    const { writeRunSkillSelectionForActor } = await import("../../../packages/agents/src/run-recommendation-core");
    const { RECOMMENDATION_RUN_STARTED_CODE } = await import("../../../packages/agents/src/recommendation-hold");
    const runId = await newRun();
    keep(runId, [alpha]);
    const before = pins(runId);
    await admin.query(`UPDATE "${schema}".agent_runs SET started_at = now() WHERE id = $1`, [runId]);
    const result = await writeRunSkillSelectionForActor({ runId, who, confirmedSkillIds: [] });
    expect(result).toMatchObject({ ok: false, written: 0, refusalCode: RECOMMENDATION_RUN_STARTED_CODE });
    expect(pins(runId)).toEqual(before);
    expect(choices.hasRunRecommendationSkip(runId)).toBe(false);
    expect(choices.readRunRejectedRecommendations(runId)).toEqual([]);
  });

  it("an unanswered run fills all five slots from its project before workspace", async () => {
    const projectId = randomUUID();
    const agent = "@test/project-agent-7455";
    const projectTemplate = randomUUID();
    await store.createAgentTemplate({
      id: projectTemplate, orgId, name: "Project notes", sourceNl: "Write notes", packageName: agent,
      status: "active", compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] },
    });
    await assign(agent, projectSkills, "project", projectId);
    await assign(agent, [workspaceSkill], "workspace", "");
    const id = await newRun(projectTemplate, projectId);
    expect(await workerAssignments(id)).toEqual(projectSkills);
    expect(injectedCatalogSkillIds(await step(id))).toEqual(projectSkills);
  });

  it("without an offer a second confirm replaces the choice only before start", async () => {
    const { confirmRunSkillSelection, RUN_ALREADY_STARTED_REASON } =
      await import("../../../packages/agents/src/recommendation-interception");
    const runId = await newRun();
    const holdId = randomUUID();
    expect(await choices.readRunRecommendationOfferedSet(holdId)).toEqual([]);
    const confirm = async (confirmedSkillIds: string[]) => confirmRunSkillSelection({
      runId, holdId, agentId, confirmedSkillIds, intent: { promptText: "notes" },
      restrictToSkillIds: await workerAssignments(runId),
    });
    expect(await confirm([alpha, beta])).toMatchObject({ ok: true, written: 2 });
    expect(pins(runId).map((p) => p.skillId)).toEqual([alpha, beta]);
    const nextPin = `${beta}@8`;
    await admin.query(`INSERT INTO "${schema}".skill_revisions (id, skill_id, source)
      VALUES ($1, $2, 'manual')`, [nextPin, beta]);
    await admin.query(`UPDATE "${schema}".skills SET active_revision_id = $1 WHERE id = $2`, [nextPin, beta]);
    expect(await confirm([beta])).toMatchObject({ ok: true, written: 1 });
    const kept = pins(runId);
    expect(kept).toEqual([{ skillId: beta, skillRevisionId: nextPin }]);
    expect(injectedCatalogSkillIds(await step(runId))).toEqual([beta]);
    const copy = await secondCopyId(runId);
    expect(pins(copy)).toEqual(kept);
    expect(injectedCatalogSkillIds(await step(copy))).toEqual([beta]);
    await admin.query(`UPDATE "${schema}".agent_runs SET started_at = now() WHERE id = $1`, [runId]);
    expect(await confirm([alpha, beta])).toMatchObject({
      ok: false, refusal: { reason: RUN_ALREADY_STARTED_REASON },
    });
    expect(pins(runId)).toEqual(kept);
  });

  it("A repeated run receives only the skills it is permitted -7455", async () => {
    const id = await newRun();
    keep(id, [alpha, beta]);
    const copy = await secondCopyId(id);
    const set = await stepWithoutAlpha(copy);
    expect(injectedCatalogSkillIds(set)).toEqual([beta]);
    expect(injectedSkillMembers(set)).toMatchObject([{ skillId: beta, revisionId: revision(beta) }]);
    expect(pins(copy)).toEqual([alpha, beta].map((skillId) => ({ skillId, skillRevisionId: revision(skillId) })));
  });

  it("A choice that names no permitted skill gives no skill -7455", async () => {
    const id = await newRun();
    keep(id, [alpha]);
    const copy = await secondCopyId(id);
    expect(injectedSkillMembers(await stepWithoutAlpha(copy))).toEqual([]);
    expect(choices.hasRunRecommendationSkip(copy)).toBe(false);
  });

  it("With recommendations required, a repeated schedule's run keeps the person's answer -7455", async () => {
    const policy = await import("../../../packages/agents/src/lifecycle-policy-store");
    const scorer = await import("@cinatra-ai/skills/recommendation-server");

    // The real start of a copy, then its model step.
    async function startCopy(id: string) {
      const runId = await secondCopyId(id);
      const recorded = await recordedByTheWorker(runId);
      return { runId, recorded, skills: injectedCatalogSkillIds(await step(runId)) };
    }

    const some = await newRun();
    keep(some, [beta]);
    const none = await newRun();
    await clearEveryBox(none);
    const score = vi.spyOn(scorer, "recommendSkillsForAgentTask");
    try {
      await policy.upsertLifecyclePolicyRule({ ...recommendationRule, bound: "required" });
      score.mockImplementation(scoreWithin());
      expect(await startCopy(some)).toMatchObject({ recorded: [beta], skills: [beta] });
      expect(await startCopy(none)).toMatchObject({ recorded: [], skills: [] });
      // The start of a run nobody answered reads without a person, so it finds
      // none of the organization's assignments to apply.
      const unanswered = await startCopy(await newRun());
      expect(unanswered).toMatchObject({ recorded: [], skills: assigned });
      expect(choices.readRunSelectedSkillRevisions(unanswered.runId)).toEqual([]);
    } finally {
      score.mockRestore();
      await policy.deleteLifecyclePolicyRule(recommendationRule);
    }
  });

  it("A repeated schedule's run does not take over what the worker applied by itself -7455", async () => {
    const policy = await import("../../../packages/agents/src/lifecycle-policy-store");
    const scorer = await import("@cinatra-ai/skills/recommendation-server");
    const score = vi.spyOn(scorer, "recommendSkillsForAgentTask");
    try {
      score.mockImplementation(scoreWithin());
      await policy.upsertLifecyclePolicyRule({ ...recommendationRule, bound: "required" });
      // Nobody is asked: the worker applies the required recommendation.
      const source = await newRun(requiredTemplateId);
      expect(await recordedByTheWorker(source)).toEqual([ownSkill]);
      const applied = [{ skillId: ownSkill, selectionSource: "recommended_auto_applied" }];
      expect(choices.readRunSelectedSkillRevisions(source)).toMatchObject(applied);
      // The run waits again, and then gets its repeated schedule.
      await admin.query(
        `UPDATE "${schema}".agent_runs SET status = 'pending_input', error = NULL WHERE id = $1`, [source]);
      for (const copy of await scheduledCopies(source)) {
        expect(choices.readRunSkillChoice(copy)).toEqual({ kind: "unanswered" });
        score.mockClear();
        expect(await recordedByTheWorker(copy)).toEqual([ownSkill]);
        expect(score).toHaveBeenCalled();
        expect(choices.readRunSelectedSkillRevisions(copy)).toMatchObject(applied);
      }
    } finally {
      score.mockRestore();
      await policy.deleteLifecyclePolicyRule(recommendationRule);
    }
  });

  it("A required recommendation of a workspace skill reaches the step beside five project skills -7455", async () => {
    const policy = await import("../../../packages/agents/src/lifecycle-policy-store");
    const scorer = await import("@cinatra-ai/skills/recommendation-server");
    const assignability = await import("@cinatra-ai/skills/agent-skill-assignability");
    const { WORKSPACE_ASSIGNMENT_SCOPE } = await import("@/lib/agent-assigned-skills-store");
    const projectId = randomUUID();
    const agent = "@test/wide-agent-7455";
    const template = randomUUID();
    await store.createAgentTemplate({
      id: template, orgId, name: "Wide notes", sourceNl: "Write notes", packageName: agent,
      status: "active", compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] },
    });
    await assign(agent, projectSkills, "project", projectId);
    await admin.query(`INSERT INTO "${schema}".agent_assigned_skills
      (agent_package_name, skill_id, scope_kind, scope_id, "position", created_by)
      VALUES ($1, $2, 'workspace', $3, 0, $4)`,
      [agent, workspaceSkill, WORKSPACE_ASSIGNMENT_SCOPE.scopeId, userId]);
    // A direct assignment must name a skill of an installed extension. The
    // workspace skill stands for such a skill.
    const judge = assignability.resolveSkillAssignability;
    const installed = vi.spyOn(assignability, "resolveSkillAssignability").mockImplementation(async (ids, deps) => {
      const verdicts = await judge(ids, deps);
      const verdict = verdicts.get(workspaceSkill);
      if (verdict) verdicts.set(workspaceSkill, { ...verdict, assignable: true, reason: null });
      return verdicts;
    });
    const score = vi.spyOn(scorer, "recommendSkillsForAgentTask");
    try {
      // Only the workspace skill fits the input.
      score.mockImplementation(scoreWithin((skillId) => skillId === workspaceSkill));
      await policy.upsertLifecyclePolicyRule({ ...recommendationRule, bound: "required" });
      const runId = await newRun(template, projectId);
      expect(await recordedByTheWorker(runId)).toEqual([workspaceSkill]);
      expect(injectedCatalogSkillIds(await step(runId))).toEqual([workspaceSkill]);
      // A later start finds the recorded choice and keeps the record.
      expect(await recordedByTheWorker(runId)).toEqual([workspaceSkill]);
      // Without a choice the limit still shapes the list.
      expect(injectedCatalogSkillIds(await step(await newRun(template, projectId)))).toEqual(projectSkills);
    } finally {
      score.mockRestore();
      installed.mockRestore();
      await policy.deleteLifecyclePolicyRule(recommendationRule);
    }
  });

  it("Five skills assigned to the project later do not drop a chosen skill from a repeated run -7455", async () => {
    const projectId = randomUUID();
    const agent = "@test/later-agent-7455";
    const template = randomUUID();
    await store.createAgentTemplate({
      id: template, orgId, name: "Later notes", sourceNl: "Write notes", packageName: agent,
      status: "active", compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] },
    });
    await assign(agent, [alpha], "organization", orgId);
    const source = await newRun(template, projectId);
    keep(source, [alpha]);
    const copy = await secondCopyId(source);
    expect((await store.readAgentRunById(copy))?.projectId).toBe(projectId);
    // Alpha stays assigned to the organization and now ranks behind these five.
    await assign(agent, [...projectSkills.filter((id) => id !== alpha), workspaceSkill], "project", projectId);
    expect(injectedCatalogSkillIds(await step(copy))).toEqual([alpha]);
    expect(await recordedByTheWorker(copy)).toEqual([alpha]);
  });

  it("An unreadable installed agent does not drop a required recommendation of an unanswered run -7455", async () => {
    const policy = await import("../../../packages/agents/src/lifecycle-policy-store");
    const scorer = await import("@cinatra-ai/skills/recommendation-server");
    const { resolveSkillIdsForRecordedChoice } = await import("@/lib/agent-run-actor-resolve");
    const root = await mkdtemp(join(tmpdir(), "agents-7455-"));
    const definition = join(root, ".agent-mount", "cinatra-ai", "broken-agent", "cinatra");
    await mkdir(definition, { recursive: true });
    await writeFile(join(definition, "oas.json"), "{");
    const dataRoot = process.env.CINATRA_EXTENSION_DATA_ROOT;
    vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", root);
    const score = vi.spyOn(scorer, "recommendSkillsForAgentTask");
    try {
      score.mockImplementation(scoreWithin());
      await policy.upsertLifecyclePolicyRule({ ...recommendationRule, bound: "required" });
      const runId = await newRun(requiredTemplateId);
      const { run } = await runAgent(runId);
      await expect(resolveSkillIdsForRecordedChoice(run, requiredAgent)).rejects.toThrow("could not be read");

      expect(await recordedByTheWorker(runId)).toEqual([ownSkill]);
      expect(choices.readRunSelectedSkillRevisions(runId)).toMatchObject(
        [{ skillId: ownSkill, selectionSource: "recommended_auto_applied" }],
      );
    } finally {
      score.mockRestore();
      await policy.deleteLifecyclePolicyRule(recommendationRule);
      vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", dataRoot);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("A choice changed while the run waits replaces the stored record -7455", async () => {
    const { recordSkillExposure } = await import("@/lib/agent-run-skills-used");
    // Back to the wait for input, as after a pause during setup.
    const wait = (id: string) => admin.query(
      `UPDATE "${schema}".agent_runs SET status = 'pending_input', error = NULL WHERE id = $1`, [id]);
    const runId = await newRun();
    keep(runId, [alpha, beta]);
    expect(await recordedByTheWorker(runId)).toEqual([alpha, beta]);

    await wait(runId);
    keep(runId, [beta]);
    expect(await recordedByTheWorker(runId)).toEqual([beta]);

    await wait(runId);
    await clearEveryBox(runId);
    expect(await recordedByTheWorker(runId)).toEqual([]);

    // A skill the model already received stays in the record.
    const stepped = await newRun();
    keep(stepped, [alpha, beta]);
    expect(await recordedByTheWorker(stepped)).toEqual([alpha, beta]);
    recordSkillExposure({ runId: stepped, exposures: [{
      skillId: alpha, skillKind: "installed", deliveryMode: "system_prompt_inline", invocationAttributable: false,
    }] });
    await wait(stepped);
    await clearEveryBox(stepped);
    expect(await recordedByTheWorker(stepped)).toEqual([alpha]);
  });

  it("A failed assignment read leaves the stored record alone -7455", async () => {
    const runId = await newRun();
    keep(runId, [alpha]);
    expect(await recordedByTheWorker(runId)).toEqual([alpha]);
    await admin.query(`UPDATE "${schema}".agent_runs SET status = 'pending_input' WHERE id = $1`, [runId]);
    await admin.query(`ALTER TABLE "${schema}".custom_skill_assignments RENAME TO unavailable`);
    try {
      expect(await recordedByTheWorker(runId)).toEqual([alpha]);
    } finally {
      await admin.query(`ALTER TABLE "${schema}".unavailable RENAME TO custom_skill_assignments`);
    }
  });

  it("The step rejects a failed selection read -7455", async () => {
    await expectFailedRead("run_selected_skill_revisions");
  });

  it("The step of a run with a choice rejects a failed assignment read -7455", async () => {
    const chosen = await newRun();
    keep(chosen, [alpha]);
    const unanswered = await newRun();
    await admin.query(`ALTER TABLE "${schema}".custom_skill_assignments RENAME TO unavailable`);
    try {
      await expect(step(chosen)).rejects.toThrow("could not be read");
      expect(injectedCatalogSkillIds(await step(unanswered))).toEqual([]);
    } finally {
      await admin.query(`ALTER TABLE "${schema}".unavailable RENAME TO custom_skill_assignments`);
    }
    expect(injectedCatalogSkillIds(await step(chosen))).toEqual([alpha]);
  });

  it("The step of a run with a choice rejects a missing agent -7455", async () => {
    const id = await newRun();
    keep(id, [alpha]);
    const { run } = await runAgent(id);
    await expect(bridge.bridgeAssignments({ ...run, templateId: randomUUID() }, agentId)(userId, "run"))
      .rejects.toThrow("could not be read");
  });

  it("The step rejects a failed skip read -7455", async () => {
    await expectFailedRead("run_recommendation_skips");
  });

  // Each source of the check on a chosen skill, made unreadable in turn. The
  // skill is assigned to the workspace and installed in the extension store.
  describe("a chosen skill of the installed store", () => {
    const storedTemplate = randomUUID();
    let root = "";
    let priorRoot: string | undefined;
    const manifestPath = () => join(root, "skill", storedPackage, storedDigest, "package.json");

    beforeAll(async () => {
      const { WORKSPACE_ASSIGNMENT_SCOPE } = await import("@/lib/agent-assigned-skills-store");
      root = await mkdtemp(join(tmpdir(), "store-7455-"));
      const slugDir = join(root, "skill", storedPackage);
      await mkdir(join(slugDir, storedDigest, "skills", "pinned"), { recursive: true });
      await writeFile(manifestPath(), storedManifest);
      await writeFile(join(slugDir, storedDigest, "skills", "pinned", "SKILL.md"), "pinned");
      await writeFile(join(slugDir, "current"), storedDigest);
      priorRoot = process.env.CINATRA_EXTENSION_DATA_ROOT;
      process.env.CINATRA_EXTENSION_DATA_ROOT = root;
      const agent = "@test/stored-agent-7455";
      await store.createAgentTemplate({
        id: storedTemplate, orgId, name: "Stored notes", sourceNl: "Write notes", packageName: agent,
        status: "active", compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] },
      });
      await admin.query(`INSERT INTO "${schema}".agent_assigned_skills
        (agent_package_name, skill_id, scope_kind, scope_id, "position", created_by)
        VALUES ($1, $2, 'workspace', $3, 0, $4)`,
        [agent, storedSkill, WORKSPACE_ASSIGNMENT_SCOPE.scopeId, userId]);
    });

    afterAll(async () => {
      if (priorRoot === undefined) delete process.env.CINATRA_EXTENSION_DATA_ROOT;
      else process.env.CINATRA_EXTENSION_DATA_ROOT = priorRoot;
      await rm(root, { recursive: true, force: true });
    });

    const sources: Array<[string, () => Promise<() => Promise<unknown>>]> = [
      ["assignment table", async () => {
        await admin.query(`ALTER TABLE "${schema}".agent_assigned_skills RENAME TO unavailable`);
        return () => admin.query(`ALTER TABLE "${schema}".unavailable RENAME TO agent_assigned_skills`);
      }],
      ["package manifest in the extension scan", async () => {
        await writeFile(manifestPath(), storedManifest.slice(0, 12));
        return () => writeFile(manifestPath(), storedManifest);
      }],
      ["folder of the installed store", async () => {
        // A link to itself: the folder cannot be read, and it is not missing.
        const folder = join(root, "skill");
        await rename(folder, `${folder}.kept`);
        await symlink("skill", folder);
        return async () => {
          await rm(folder);
          await rename(`${folder}.kept`, folder);
        };
      }],
    ];

    // Root lists a folder whatever its mode says.
    it.skipIf(process.getuid?.() === 0)("A folder of the agent mount that no vendor can have stops no step -7455", async () => {
      const folder = join(root, ".agent-mount", "lost+found");
      await mkdir(folder, { recursive: true });
      await chmod(folder, 0o000);
      try {
        const runId = await newRun(storedTemplate);
        expect(choices.replaceRunSelectedSkillRevisionsBeforeStart({
          runId, scopeSkillIds: [storedSkill],
          selections: [{
            skillId: storedSkill, skillRevisionId: revision(storedSkill), selectionSource: "recommended_confirmed",
          }],
        })).toBe(true);
        expect(injectedCatalogSkillIds(await step(runId))).toEqual([storedSkill]);
      } finally {
        await chmod(folder, 0o700);
        await rm(join(root, ".agent-mount"), { recursive: true, force: true });
      }
    });

    // Each leaves the skill assigned in the run's scope and unable to be delivered.
    const undeliverable: Array<[string, () => Promise<() => Promise<unknown>>]> = [
      ["an archived installation", async () => {
        const set = (status: string) => admin.query(
          `UPDATE "${schema}".installed_extension SET status = $2 WHERE package_name = $1`, [storedPackage, status]);
        await set("archived");
        return () => set("active");
      }],
      ["no installation record", async () => {
        const rename = (from: string, to: string) => admin.query(
          `UPDATE "${schema}".installed_extension SET package_name = $2 WHERE package_name = $1`, [from, to]);
        await rename(storedPackage, `${storedPackage}-moved`);
        return () => rename(`${storedPackage}-moved`, storedPackage);
      }],
      ["an agent that is no longer installed", async () => {
        const set = (status: string) => admin.query(
          `UPDATE "${schema}".agent_templates SET status = $2 WHERE id = $1`, [storedTemplate, status]);
        await set("archived");
        return () => set("active");
      }],
    ];

    it.each(undeliverable)("A chosen skill stops the step by name and stays recorded with %s -7455", async (_case, breakIt) => {
      const runId = await newRun(storedTemplate);
      expect(choices.replaceRunSelectedSkillRevisionsBeforeStart({
        runId, scopeSkillIds: [storedSkill],
        selections: [{
          skillId: storedSkill, skillRevisionId: revision(storedSkill), selectionSource: "recommended_confirmed",
        }],
      })).toBe(true);
      expect(injectedCatalogSkillIds(await step(runId))).toEqual([storedSkill]);
      const restore = await breakIt();
      try {
        await expect(step(runId)).rejects.toThrow(storedSkill);
        expect(await recordedByTheWorker(runId)).toEqual([storedSkill]);
      } finally {
        await restore();
      }
    });

    it("A later start that reads less keeps what a run nobody answered recorded -7455", async () => {
      const runId = await newRun(storedTemplate);
      expect(await recordedByTheWorker(runId)).toEqual([storedSkill]);
      // The read of a run nobody answered goes on without an unreadable source.
      await admin.query(`ALTER TABLE "${schema}".agent_assigned_skills RENAME TO unavailable`);
      try {
        expect(await recordedByTheWorker(runId)).toEqual([storedSkill]);
      } finally {
        await admin.query(`ALTER TABLE "${schema}".unavailable RENAME TO agent_assigned_skills`);
      }
    });

    it.each(sources)("An unreadable %s stops the step and keeps the choice -7455", async (_source, breakIt) => {
      const runId = await newRun(storedTemplate);
      expect(choices.replaceRunSelectedSkillRevisionsBeforeStart({
        runId, scopeSkillIds: [storedSkill],
        selections: [{
          skillId: storedSkill, skillRevisionId: revision(storedSkill), selectionSource: "recommended_confirmed",
        }],
      })).toBe(true);
      expect(injectedCatalogSkillIds(await step(runId))).toEqual([storedSkill]);
      expect(await recordedByTheWorker(runId)).toEqual([storedSkill]);
      const restore = await breakIt();
      try {
        await expect(step(runId)).rejects.toThrow("could not be read");
        expect(await recordedByTheWorker(runId)).toEqual([storedSkill]);
        expect(pins(runId)).toEqual([{ skillId: storedSkill, skillRevisionId: revision(storedSkill) }]);
      } finally {
        await restore();
      }
      expect(injectedCatalogSkillIds(await step(runId))).toEqual([storedSkill]);
    });
  });
});
