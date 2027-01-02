/**
 * cinatra#6310: the mark of an agent that is tried out, and what is read from it, on a real Postgres with the real
 * stores. Runs in the install-semantics tier (pnpm test:install-semantics); skips itself without a database.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const SCHEMA = `cinatra_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const ORG = "org-6310";

let db: Client;
let store: typeof import("@cinatra-ai/agents/store");
let limits: typeof import("@/lib/authz/test-agent-run");

async function agent(over: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID();
  await store.createAgentTemplate({
    id, name: id, sourceNl: "", compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] },
    packageName: `@example/agent-${id}`, orgId: ORG, ...over,
  } as never);
  return id;
}
async function runOf(templateId: string, over: Record<string, unknown> = {}): Promise<string> {
  const row = { id: randomUUID(), template_id: templateId, status: "running", input_params: "{}", org_id: ORG, run_by: "person", ...over };
  await db.query(
    `INSERT INTO "${SCHEMA}".agent_runs (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(", ")})`,
    Object.values(row),
  );
  return row.id;
}
const mark = async (id: string) =>
  (await db.query(`SELECT test_of_request AS mark FROM "${SCHEMA}".agent_templates WHERE id = $1`, [id])).rows[0]?.mark;

describe.skipIf(!HAS_DB)("the mark of an agent that is tried out (cinatra#6310)", () => {
  beforeAll(async () => {
    vi.stubEnv("SUPABASE_SCHEMA", SCHEMA);
    vi.stubEnv("BETTER_AUTH_SECRET", "x".repeat(32));
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    // The foreign key of a run on its agent is created in such a block; the replay leaves them out by default.
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA), { additionalHeads: ["DO $$\n"] });
    // A restore and a merge ask whether the organization may be written to.
    await db.query(
      `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
    store = await import("@cinatra-ai/agents/store");
    limits = await import("@/lib/authz/test-agent-run");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    // The shared tables first, as in agent-uninstall-records (cinatra#9038).
    await db?.query("BEGIN");
    await db?.query(`LOCK TABLE public."user", public."organization", public."team" IN ACCESS EXCLUSIVE MODE`);
    await db?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db?.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]);
    await db?.query("COMMIT");
    await db?.end();
  });

  // The five places an agent is installed for, and the owner its runs get there.
  it.each([
    ["workspace", { level: "workspace", id: null }, ["workspace", null]],
    ["organization", { level: "organization", id: ORG }, ["organization", ORG]],
    ["team", { level: "team", id: "team-1" }, ["team", "team-1"]],
    ["project", { level: "project", id: "project-1" }, ["project", "project-1"]],
    ["personal area", { level: "user", id: "person" }, ["user", "person"]],
  ] as const)("decides alone whether a run is limited, in every scope: %s", async (_scope, installedFor, [owner_level, owner_id]) => {
    const owner = { owner_level, owner_id };
    expect(await limits.isTestAgentRun(await runOf(await agent({ installedFor }), owner))).toBe(false);
    expect(await limits.isTestAgentRun(await runOf(await agent({ installedFor, testOfRequest: "request-1" }), owner))).toBe(true);
  });

  it("limits a run that is not known", async () => {
    expect(await limits.isTestAgentRun("run-unknown")).toBe(true);
  });

  it("is neither set nor cleared by an update, whatever the update names", async () => {
    for (const before of ["request-1", null]) {
      const id = await agent({ testOfRequest: before });
      await store.updateAgentTemplate(id, { description: "second install", installedFor: { level: "organization", id: ORG } });
      await store.updateAgentTemplate(id, { description: "third", testOfRequest: before ? null : "request-2" } as never);
      expect([(await store.readAgentTemplateById(id))?.description, await mark(id)]).toEqual(["third", before]);
    }
  });

  it("is neither set nor cleared by the two roads that create a row or update the one they find", async () => {
    const external = { connectorSlug: "example", remoteAgentId: "remote", name: "Remote", agentUrl: "https://agent.example.com" };
    const assistant = {
      assistantUserId: "assistant-user", assistantConfigJson: "{}", name: "Assistant",
      templateId: "assistant-6310", packageName: "@example/assistant-6310",
    };
    const { upsertBuiltInAssistantAgentTemplate } = await import("@cinatra-ai/agents/store");
    for (const road of [
      async () => (await store.upsertExternalAgentTemplate(external)).id,
      async () => upsertBuiltInAssistantAgentTemplate(assistant as never),
    ]) {
      const id = await road();
      expect(await mark(id)).toBeNull();
      await db.query(`UPDATE "${SCHEMA}".agent_templates SET test_of_request = 'request-1' WHERE id = $1`, [id]);
      expect([await road(), await mark(id)]).toEqual([id, "request-1"]);
    }
  });

  it("an agent stays while a run of it stands, and a forced removal takes the run with it", async () => {
    const id = await agent();
    const run = await runOf(id);
    await expect(db.query(`DELETE FROM "${SCHEMA}".agent_templates WHERE id = $1`, [id]))
      .rejects.toMatchObject({ constraint: "agent_runs_template_id_fkey" });
    expect(await limits.isTestAgentRun(run)).toBe(false);
    const { package_name } = (await db.query(`SELECT package_name FROM "${SCHEMA}".agent_templates WHERE id = $1`, [id])).rows[0];
    expect(await store.purgeAgentTemplateAtomic(package_name)).toMatchObject({ deleted: true, removed: { agent_runs: 1 } });
    expect((await db.query(`SELECT 1 FROM "${SCHEMA}".agent_runs WHERE id = $1`, [run])).rowCount).toBe(0);
  });

  // The save an extension makes for itself, in the worker of a package job: it does not pass the MCP boundary.
  it.each([
    ["saveObject", async (input: object, actor: object) => {
      await import("@/lib/register-objects-provider");
      const { requireObjectsProvider } = await import("@cinatra-ai/sdk-extensions");
      return requireObjectsProvider().saveObject({ ...input, actor, mode: "deterministic" } as never);
    }],
    ["objects_save", async (input: object, actor: object) => {
      const { createObjectsPrimitiveHandlers } = await import("@cinatra-ai/objects/mcp-handlers");
      return createObjectsPrimitiveHandlers().objects_save({
        primitiveName: "objects_save", input, actor, mode: "deterministic",
      } as never) as Promise<{ objectId: string }>;
    }],
  ] as const)("a package job of a test run writes only onto its own objects: %s", async (road, save) => {
    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    const typeHint = "@example/note-artifact:note";
    if (!objectTypeRegistry.resolve(typeHint)) {
      objectTypeRegistry.register({
        type: typeHint, category: "record", description: "A note",
        identityKey: (data: { key: string }) => data.key,
      } as never, "@example/note-artifact");
    }
    const key = Symbol.for("@cinatra-ai/host:package-job-worker-frame");
    const frames = ((globalThis as Record<symbol, unknown>)[key] ??= new AsyncLocalStorage()) as AsyncLocalStorage<unknown>;
    const actor = { actorType: "user", source: "worker", orgId: ORG, userId: "person" };
    const note = (name: string, text: string) => save({ typeHint, rawData: { key: `${road}-${name}`, text } }, actor);
    const inJobOf = (runId: string, name: string, text: string) =>
      frames.run({ jobName: "job", agentRun: { runId, orgId: ORG, publishDecisionId: null } }, () => note(name, text));
    const row = async (id: string) =>
      (await db.query(`SELECT data->>'text' AS text, run_id AS run FROM "${SCHEMA}".objects WHERE id = $1`, [id])).rows[0];
    const testRun = await runOf(await agent({ testOfRequest: "request-1" }));
    const ordinaryRun = await runOf(await agent());

    const foreign = (await note("foreign", "first")).objectId;
    await expect(inJobOf(testRun, "foreign", "changed")).rejects.toMatchObject({ code: limits.TEST_RUN_REFUSED });
    expect(await row(foreign)).toEqual({ text: "first", run: null });

    const own = (await inJobOf(testRun, "own", "first")).objectId;
    expect((await inJobOf(testRun, "own", "second")).objectId).toBe(own);
    expect(await row(own)).toEqual({ text: "second", run: testRun });

    // The run its row names does not make the object the run's own.
    await db.query(`UPDATE "${SCHEMA}".objects SET run_id = $2 WHERE id = $1`, [foreign, testRun]);
    await expect(inJobOf(testRun, "foreign", "changed")).rejects.toMatchObject({ code: limits.TEST_RUN_REFUSED });
    expect(await row(foreign)).toEqual({ text: "first", run: testRun });

    await inJobOf(ordinaryRun, "foreign", "changed");
    expect(await row(foreign)).toEqual({ text: "changed", run: null });

    // Whoever changes an object of the run, on whichever road, it is no longer the run's own.
    const person = { actorId: "person", actorKind: "user" as const, orgId: ORG };
    const authority = { orgId: ORG, can: () => true };
    const { createObjectsPrimitiveHandlers } = await import("@cinatra-ai/objects/mcp-handlers");
    const update = (objectId: string, runId?: string) => createObjectsPrimitiveHandlers().objects_update({
      primitiveName: "objects_update", input: { objectId, data: { text: "edited" } }, actor: { ...actor, runId }, mode: "deterministic",
    } as never);
    const roads: Record<string, (id: string) => Promise<unknown>> = {
      "a person's objects_update": (id) => update(id),
      "another run's objects_update": (id) => update(id, ordinaryRun),
      "a restore": async (id) => {
        const { restoreChangeSet } = await import("@/lib/object-history/restore-engine");
        const last = await db.query(
          `SELECT change_set_id AS id FROM "${SCHEMA}".object_change_event WHERE object_id = $1 ORDER BY result_version DESC LIMIT 1`, [id]);
        restoreChangeSet({ changeSetId: last.rows[0].id, actor: person, authority } as never);
      },
      "a merge": async (id) => {
        const { approveMergeProposal, submitMergeProposal } = await import("@/lib/object-history/merge-proposals");
        const { data, type, version } = (await db.query(`SELECT data, type, version FROM "${SCHEMA}".objects WHERE id = $1`, [id])).rows[0];
        const proposal = submitMergeProposal({
          objectId: id, objectType: type, baseVersion: version, proposingActor: person, sourceKind: "test",
          proposedFields: { text: { value: "merged" } },
        } as never);
        approveMergeProposal({ proposalId: proposal.id, actor: person, currentData: data, authority } as never);
      },
      "a change that no history records": async (id) =>
        db.query(`UPDATE "${SCHEMA}".objects SET data = data || '{"text":"edited"}', version = version + 1 WHERE id = $1`, [id]),
    };
    for (const [name, change] of Object.entries(roads)) {
      const id = (await inJobOf(testRun, name, "first")).objectId;
      await inJobOf(testRun, name, "second");
      await change(id);
      const changed = await row(id);
      expect([name, changed.text === "second", changed.run]).toEqual([name, false, name.startsWith("another") ? ordinaryRun : testRun]);
      const again = await inJobOf(testRun, name, "third").catch((refusal: unknown) => refusal);
      expect([name, again]).toEqual([name, expect.objectContaining({ code: limits.TEST_RUN_REFUSED })]);
      expect(await row(id)).toEqual(changed);
    }

    // A change that touches no content, as the host's own bookkeeping makes it, leaves the object the run's own.
    await db.query(`UPDATE "${SCHEMA}".objects SET version = version + 1 WHERE id = $1`, [own]);
    await inJobOf(testRun, "own", "third");
    expect(await row(own)).toEqual({ text: "third", run: testRun });
  });

  it("an artifact is a run's own only when that run wrote every revision of it", async () => {
    const { artifactWrittenOnlyByRun } = await import("@/lib/artifacts/artifact-revision-append");
    await db.query(`INSERT INTO "${SCHEMA}".resource (id, org_id, kind, substance_key, mime) VALUES ('res-1', $1, 'blob', 'x', 'text/plain')`, [ORG]);
    const revision = (artifact: string, n: number, run: string | null) => db.query(
      `INSERT INTO "${SCHEMA}".representation (id, org_id, artifact_id, resource_id, revision, form, created_by_run_id) VALUES ($1, $2, $3, 'res-1', $4, 'file', $5)`,
      [randomUUID(), ORG, artifact, n, run]);
    await revision("own", 1, "run-a");
    await revision("own", 2, "run-a");
    await revision("mixed", 1, null);
    await revision("mixed", 2, "run-a");
    await revision("other", 1, "run-b");
    const own = (artifactId: string, orgId = ORG) => artifactWrittenOnlyByRun({ orgId, artifactId, runId: "run-a" });
    expect([await own("own"), await own("mixed"), await own("other"), await own("none"), await own("own", "org-other")])
      .toEqual([true, false, false, false, false]);
  });
});
