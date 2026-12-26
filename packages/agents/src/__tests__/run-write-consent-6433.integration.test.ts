/**
 * cinatra#6433: the record of a person's standing consent for the writes of agent runs through one connector in one
 * scope, against a real Postgres and the canonical bootstrap DDL: who may give it and where, that it is one record,
 * where it is listed, and that it is taken back only where it holds.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://user:pass@localhost:5432/db \
 *     pnpm --filter @cinatra-ai/agents test:integration run-write-consent-6433
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { WORKSPACE_SCOPE_SENTINEL } from "@/lib/assignment-scope";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_run_write_consent_6433";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const S = `"${TEST_SCHEMA}"`;
const [ORG, OTHER_ORG] = ["org-6433", "org-6433-other"];
const [PERSON, COLLEAGUE] = ["person-6433", "colleague-6433"];
const WORKSPACE = { scopeKind: "workspace", scopeId: WORKSPACE_SCOPE_SENTINEL };

type Scope = { scopeKind: string; scopeId: string };
type Run = { id: string; org: string };

let admin: Client;
let dbMod: typeof import("../db");
let store: typeof import("@/lib/agent-run-write-consent-store");
let snapshots: typeof import("../assignment-scope-snapshot");

/** A run of `person`, with the scopes it recorded when it was created. */
async function seedRun(over: { org?: string; projectId?: string; teamIds?: string[]; person?: string; snapshot?: string | null } = {}): Promise<Run> {
  const [id, org, person] = [`run-${randomUUID()}`, over.org ?? ORG, over.person ?? PERSON];
  const snapshot = over.snapshot !== undefined ? over.snapshot : snapshots.serializeAssignmentScopeSnapshot(
    snapshots.buildAssignmentScopeSnapshot({ orgId: org, projectId: over.projectId, teamIds: over.teamIds ?? [],
      originatingHumanUserId: person } as never));
  await admin.query(`INSERT INTO ${S}."agent_runs" (id, template_id, org_id, status, input_params, run_by, assignment_scope_snapshot)
    VALUES ($1, 'tpl-6433', $2, 'running', '{}', $3, $4::jsonb)`, [id, org, person, snapshot]);
  return { id, org };
}

const connector = () => `@acme/made-up-connector-${randomUUID()}`;
const project = (): Scope => ({ scopeKind: "project", scopeId: `project-${randomUUID()}` });
const ask = (run: Run, scope: Scope, person: string, connectorPackage = "@acme/made-up-connector", orgId = run.org) =>
  store.giveWriteConsent({ runId: run.id, orgId, scope, connectorPackage, person });
async function give(...args: Parameters<typeof ask>) {
  const given = await ask(...args);
  if (!given.ok) throw new Error(`not given: ${given.reason}`);
  return given.consent;
}
/** The open consents of the scope for this connector, as `orgId` sees them. */
const listed = async (orgId: string, scope: Scope, connectorPackage: string) =>
  (await store.listWriteConsents({ orgId, scope })).filter((c) => c.connectorPackage === connectorPackage);
const rowCount = async (connectorPackage: string) =>
  (await admin.query(`SELECT 1 FROM ${S}."agent_run_write_consent" WHERE connector_package = $1`, [connectorPackage])).rowCount;

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
  await admin.query(`CREATE SCHEMA ${S}`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  for (const org of [ORG, OTHER_ORG]) {
    await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [org]);
  }
  dbMod = await import("../db");
  snapshots = await import("../assignment-scope-snapshot");
  store = await import("@/lib/agent-run-write-consent-store");
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS ${S} CASCADE`, priorSchema: PRIOR_SCHEMA });
});

describe.skipIf(!HAS_DB)("a standing write consent", () => {
  it("records the scope, the connector, the person and the time", async () => {
    const [scope, name] = [project(), connector()];
    const before = Date.now();
    const consent = await give(await seedRun({ projectId: scope.scopeId }), scope, PERSON, name);
    expect(consent).toEqual({ id: expect.any(String), orgId: ORG, scope, connectorPackage: name, givenBy: PERSON, givenAt: expect.any(String) });
    expect(Math.abs(Date.parse(consent.givenAt) - before)).toBeLessThan(60_000);
    expect(await listed(ORG, scope, name)).toEqual([consent]);
  });

  it("is given only in a scope the run recorded, and in the run's own organization", async () => {
    const [scope, name] = [project(), connector()];
    const run = await seedRun({ projectId: scope.scopeId, teamIds: ["team-mine"] });
    for (const other of [project(), { scopeKind: "team", scopeId: "team-other" }, { scopeKind: "user", scopeId: COLLEAGUE },
      { scopeKind: "organization", scopeId: OTHER_ORG }]) {
      expect(await ask(run, other, COLLEAGUE, name), other.scopeKind).toEqual({ ok: false, reason: "scope_not_of_run" });
    }
    expect(await ask(run, scope, PERSON, name, OTHER_ORG)).toEqual({ ok: false, reason: "run_not_found" });
    expect(await rowCount(name)).toBe(0);
    for (const own of [scope, { scopeKind: "team", scopeId: "team-mine" }, { scopeKind: "user", scopeId: PERSON },
      { scopeKind: "organization", scopeId: ORG }, WORKSPACE]) {
      expect((await ask(run, own, PERSON, name)).ok, own.scopeKind).toBe(true);
    }
  });

  it("is given in a personal scope only by its own person", async () => {
    const name = connector();
    const run = await seedRun();
    const scope = { scopeKind: "user", scopeId: PERSON };
    expect(await ask(run, scope, COLLEAGUE, name)).toEqual({ ok: false, reason: "scope_of_another_person" });
    expect(await rowCount(name)).toBe(0);
    expect((await ask(run, scope, PERSON, name)).ok).toBe(true);
  });

  it("cannot be given through a run whose record of its scopes cannot be read or names another organization", async () => {
    const name = connector();
    const foreign = snapshots.serializeAssignmentScopeSnapshot(
      snapshots.buildAssignmentScopeSnapshot({ orgId: OTHER_ORG, teamIds: [], originatingHumanUserId: PERSON } as never));
    for (const snapshot of [null, JSON.stringify({ version: 99, orgId: ORG }), foreign]) {
      const run = await seedRun({ snapshot });
      for (const scope of [{ scopeKind: "organization", scopeId: ORG }, WORKSPACE]) {
        expect(await ask(run, scope, PERSON, name)).toEqual({ ok: false, reason: "scope_not_of_run" });
      }
    }
    expect(await rowCount(name)).toBe(0);
  });

  it("is one record when two people give it at the same time, and stays the first person's", async () => {
    const [scope, name] = [project(), connector()];
    const run = await seedRun({ projectId: scope.scopeId });
    const both = await Promise.all([give(run, scope, PERSON, name), give(run, scope, COLLEAGUE, name)]);
    expect(both[0]).toEqual(both[1]);
    expect(await give(run, scope, both[0].givenBy === PERSON ? COLLEAGUE : PERSON, name)).toEqual(both[0]);
    expect(await listed(ORG, scope, name)).toEqual([both[0]]);
    expect(await rowCount(name)).toBe(1);
  });

  it("is of one connector and one scope: another connector or scope has a record of its own", async () => {
    const [scope, other, name, otherName] = [project(), project(), connector(), connector()];
    const mine = await give(await seedRun({ projectId: scope.scopeId }), scope, PERSON, name);
    const theirs = await give(await seedRun({ projectId: other.scopeId }), other, PERSON, name);
    expect(await listed(ORG, scope, name)).toEqual([mine]);
    expect(await listed(ORG, other, name)).toEqual([theirs]);
    expect(await listed(ORG, scope, otherName)).toEqual([]);
  });

  it("is taken back once, only in its own scope, and stays as a record; a new consent is a new one", async () => {
    const [scope, name] = [project(), connector()];
    const run = await seedRun({ projectId: scope.scopeId });
    const consent = await give(run, scope, PERSON, name);
    const end = (at: Scope) => store.endWriteConsent({ id: consent.id, orgId: ORG, scope: at, person: COLLEAGUE });
    expect(await end(project())).toBe(false);
    expect(await listed(ORG, scope, name)).toEqual([consent]);
    expect(await Promise.all([end(scope), end(scope)]).then((ended) => ended.sort())).toEqual([false, true]);
    expect(await listed(ORG, scope, name)).toEqual([]);
    const again = await give(run, scope, PERSON, name);
    expect(again.id).not.toBe(consent.id);
    expect(await listed(ORG, scope, name)).toEqual([again]);
    const { rows } = await admin.query(`SELECT given_by, ended_by, ended_at FROM ${S}."agent_run_write_consent" WHERE id = $1`, [consent.id]);
    expect(rows).toEqual([{ given_by: PERSON, ended_by: COLLEAGUE, ended_at: expect.any(Date) }]);
  });

  it("is one for the whole workspace: two organizations give one record there, and either takes it back for both", async () => {
    const name = connector();
    const [here, there] = [await seedRun(), await seedRun({ org: OTHER_ORG, person: COLLEAGUE })];
    const both = await Promise.all([give(here, WORKSPACE, PERSON, name), give(there, WORKSPACE, COLLEAGUE, name)]);
    expect(both[0]).toEqual(both[1]);
    for (const orgId of [ORG, OTHER_ORG]) expect(await listed(orgId, WORKSPACE, name)).toEqual([both[0]]);
    // The organization that did not give it takes it back.
    const orgId = both[0].orgId === ORG ? OTHER_ORG : ORG;
    expect(await store.endWriteConsent({ id: both[0].id, orgId, scope: WORKSPACE, person: PERSON })).toBe(true);
    for (const org of [ORG, OTHER_ORG]) expect(await listed(org, WORKSPACE, name)).toEqual([]);
  });

  it.each(["user", "project", "team"])("is per organization in a %s scope: listed and taken back there only", async (scopeKind) => {
    const name = connector();
    const scope = { scopeKind, scopeId: scopeKind === "user" ? PERSON : `${scopeKind}-${randomUUID()}` };
    const at = scopeKind === "project" ? { projectId: scope.scopeId } : scopeKind === "team" ? { teamIds: [scope.scopeId] } : {};
    const [here, there] = [await seedRun(at), await seedRun({ ...at, org: OTHER_ORG })];
    const mine = await give(here, scope, PERSON, name);
    expect(await listed(OTHER_ORG, scope, name)).toEqual([]);
    const theirs = await give(there, scope, PERSON, name);
    expect([await listed(ORG, scope, name), await listed(OTHER_ORG, scope, name)]).toEqual([[mine], [theirs]]);
    expect(await store.endWriteConsent({ id: mine.id, orgId: OTHER_ORG, scope, person: PERSON })).toBe(false);
    expect(await store.endWriteConsent({ id: mine.id, orgId: ORG, scope, person: PERSON })).toBe(true);
    expect([await listed(ORG, scope, name), await listed(OTHER_ORG, scope, name)]).toEqual([[], [theirs]]);
  });
});
