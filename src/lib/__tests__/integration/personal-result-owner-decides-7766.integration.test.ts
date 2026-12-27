import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("@/lib/database", () => ({
  readChatThreadForClassifier: () => null,
  readMetadataValueFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeMetadataValueToDatabase: () => {},
  readConnectorConfigFromDatabase: () => null,
  writeConnectorConfigToDatabase: () => {},
  ensurePostgresSchema: () => {},
  getPostgresConnectionString: () => process.env.SUPABASE_DB_URL ?? "",
  get postgresSchema() { return process.env.SUPABASE_SCHEMA; },
}));
// The connectors register against settings that this file does not need.
vi.mock("@/lib/register-host-connector-services", () => ({ registerHostConnectorServices: () => {} }));
// The page actions ask for the session of an administrator; each case sets it.
const page = vi.hoisted(() => ({
  session: null as unknown, orgRole: undefined as string | undefined, context: undefined as unknown,
}));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: async () => page.session,
  requireAuthSession: async () => page.session,
  resolveOrgRoleForSession: async () => page.orgRole,
  getActorContext: async () => page.context,
}));
// The writer asks this right directly before its transaction, after every check:
// a case can change the object at that moment.
const writer = vi.hoisted(() => ({ beforeWrite: undefined as (() => void) | undefined }));
const can = () => {
  const change = writer.beforeWrite;
  writer.beforeWrite = undefined;
  change?.();
  return true;
};
vi.mock("@/lib/org-write/authority", () => ({
  verifySessionAuthority: async (_userId: string, orgId: string) => ({ orgId, can: () => can() }),
}));
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: () => {} }));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_REAL_DB = !!DB_URL && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_LIFECYCLE_C_W4_REALDB === "1" && !HAS_REAL_DB) {
  throw new Error("This tier needs SUPABASE_DB_URL to name a scratch database (#7766).");
}
const suffix = randomUUID().replaceAll("-", "");
const schema = `cinatra_test_7766_${suffix}`;
const orgId = `org-7766-${suffix}`;
const type = "@cinatra-ai/artifact:object";
const authority = { orgId, can };
const owner = { userId: "personal-owner", orgRole: "member" } as const;
const admin = { userId: "admin", orgRole: "org_admin" } as const;
const people = [
  owner, { userId: "other-member", orgRole: "member" },
  admin, { userId: "org-owner", orgRole: "org_owner" },
] as const;
const ways = [
  "objects_update", "objects_delete", "objects_save", "artifact delete",
  "artifact type confirmation",
  "tool undo update", "tool undo creation", "tool undo deletion", "tool version restore",
  "page undo update", "page undo creation", "page undo deletion", "page version restore",
  "page restore link", "chat undo chip", "page freshness", "page portlet",
  "tool change set", "tool eligibility", "tool object history", "tool freshness", "tool remote attempts",
] as const;
/**
 * "hidden": the answer for something that does not exist. "refused": the caller can read it, but not do this.
 * "changed": the caller had the right, but the object is another one when the change is written.
 */
type Outcome = "allowed" | "hidden" | "refused" | "changed";
type Case = {
  way: typeof ways[number];
  person: { userId: string; orgRole: "member" | "org_admin" | "org_owner"; teamRoles?: Record<string, string>; teamIds?: string[] };
  /** The scope of the object while the change was recorded, and the scope of the object now. */
  recorded?: string;
  scope: string;
  outcome: Outcome;
  run?: boolean;
  limit?: "organization" | "project";
  grant?: "read" | "write";
  /** The request works in project A. */
  inProjectA?: boolean;
  /** The scope that the object gets between the check and the write. */
  scopeAtWrite?: string;
  /** The set of changes has no change in it. */
  empty?: boolean;
};
const teamAdmin = { userId: "team-admin", orgRole: "member", teamRoles: { "team-7766": "team_admin" } } as const;
const cases: Case[] = ways.flatMap((way) =>
  people.map((person): Case => ({ way, person, scope: "private", outcome: person === owner ? "allowed" : "hidden" })),
);
for (const way of ["objects_update", "tool undo update", "tool version restore", "tool object history"] as const) {
  for (const person of [owner, admin]) {
    for (const limit of [undefined, "organization"] as const) {
      cases.push({ way, person, run: true, limit, scope: "private", outcome: person === owner ? "allowed" : "hidden" });
    }
  }
}
for (const scope of ["opened", "project", "team", "organization"]) {
  cases.push({ way: "objects_update", person: admin, scope, outcome: "allowed" });
}
cases.push({ way: "objects_update", person: admin, scope: "unknown visibility", outcome: "hidden" });
for (const way of ["artifact delete", "artifact type confirmation"] as const) {
  cases.push({ way, person: admin, scope: "opened", outcome: "allowed" });
}
for (const road of ["tool", "page"] as const) {
  for (const way of [`${road} undo update`, `${road} version restore`] as const) {
    // Private when recorded: going back takes the object away from everybody but that person.
    cases.push({ way, person: admin, scope: "opened", outcome: "refused" });
    cases.push({ way, person: owner, scope: "opened", outcome: "allowed" });
    cases.push({ way, person: admin, recorded: "opened", scope: "opened", outcome: "allowed" });
    cases.push({ way, person: admin, scope: "project", outcome: "allowed" });
    cases.push({ way, person: owner, scope: "transferred", outcome: "hidden" });
    cases.push({ way, person: admin, recorded: "organization", scope: "organization", outcome: "allowed" });
  }
}
for (const way of ["tool undo update", "tool version restore"] as const) {
  cases.push({ way, person: owner, scope: "team", outcome: "hidden" });
  cases.push({ way, person: teamAdmin, scope: "team", outcome: "refused" });
  cases.push({ way, person: teamAdmin, recorded: "team", scope: "team", outcome: "allowed" });
  cases.push({ way, person: owner, recorded: "organization", scope: "organization", outcome: "refused" });
}
// Recorded in project A, moved to project B since: undoing moves the object back to A.
for (const { run, limit, grant, outcome } of [
  { grant: "write", outcome: "allowed" },
  { grant: "read", outcome: "refused" },
  { outcome: "refused" },
  { run: true, grant: "write", outcome: "allowed" },
  { run: true, limit: "project", grant: "write", outcome: "refused" },
] as const satisfies Partial<Case>[]) {
  cases.push({ way: "tool undo update", person: owner, recorded: "project A", scope: "project", run, limit, grant, outcome });
}
cases.push({ way: "page undo update", person: admin, recorded: "project A", scope: "project", outcome: "allowed" });
// The history in a dashboard: the teams and the projects of the person count.
const teamMember = { userId: "team-member", orgRole: "member" as const, teamIds: ["team-7766"] };
cases.push({ way: "page portlet", person: teamMember, scope: "team", outcome: "allowed" });
cases.push({ way: "page portlet", person: people[1], scope: "project A", grant: "read", outcome: "allowed" });
cases.push({ way: "page portlet", person: people[1], scope: "organization", outcome: "allowed" });
cases.push({ way: "page portlet", person: people[1], scope: "team", outcome: "hidden" });
// A version restore stores the project the request works in.
for (const { run, grant, outcome } of [
  { grant: "write", outcome: "allowed" },
  { grant: "read", outcome: "refused" },
  { outcome: "refused" },
  { run: true, grant: "write", outcome: "allowed" },
  { run: true, outcome: "refused" },
] as const satisfies Partial<Case>[]) {
  cases.push({ way: "tool version restore", person: owner, scope: "private", inProjectA: true, run, grant, outcome });
}
// Every member may create objects, but undoing a deletion also asks whether he knows this one.
for (const scope of ["team", "project", "organization"]) {
  cases.push({ way: "tool undo deletion", person: people[1], scope, outcome: scope === "organization" ? "allowed" : "hidden" });
  cases.push({ way: "tool undo deletion", person: admin, scope, outcome: "allowed" });
}
// The object changes between the check and the write. Its version stays the same.
for (const way of ways.filter((name) => /undo (update|creation|deletion)|version restore/.test(name))) {
  cases.push({ way, person: admin, recorded: "opened", scope: "opened", scopeAtWrite: "private", outcome: "changed" });
  cases.push({ way, person: owner, scope: "private", scopeAtWrite: "project", outcome: "changed" });
}
for (const way of [
  "tool change set", "tool eligibility", "tool freshness", "tool remote attempts", "tool undo update",
  "page undo update", "page restore link", "page freshness",
] as const) {
  cases.push({ way, person: owner, scope: "private", empty: true, outcome: "hidden" });
}
for (const way of ["tool change set", "tool object history"] as const) {
  cases.push({ way, person: people[1], scope: "organization", outcome: "allowed" });
  cases.push({ way, person: people[1], scope: "team", outcome: "hidden" });
}

describe.skipIf(!HAS_REAL_DB)("personal result writes (#7766)", () => {
  let client: Client;
  let history: typeof import("@/lib/object-history");
  const priorSchema = process.env.SUPABASE_SCHEMA;
  const priorInit = globalThis.__cinatraPostgresSchemaInitialized;

  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = schema;
    client = new Client({ connectionString: DB_URL });
    await client.connect();
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(client, buildCreateStoreSchemaQueries(schema));
    globalThis.__cinatraPostgresSchemaInitialized = true;
    history = await import("@/lib/object-history");
    // A scratch database may lack the shared organization table, or some of its columns.
    await client.query(`CREATE TABLE IF NOT EXISTS public."organization" (id text PRIMARY KEY, name text)`);
    await client.query(`ALTER TABLE public."organization" ADD COLUMN IF NOT EXISTS slug text,
      ADD COLUMN IF NOT EXISTS "createdAt" timestamptz, ADD COLUMN IF NOT EXISTS "archivedAt" timestamptz,
      ADD COLUMN IF NOT EXISTS "archiveEpoch" int`);
    await client.query(
      `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`,
      [orgId],
    );
    await client.query(
      `INSERT INTO "${schema}".projects (id, name, owner_level, owner_id, slug)
       VALUES ('project-a', 'A', 'organization', $1, 'project-a')`,
      [orgId],
    );
    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    objectTypeRegistry.register({
      type, category: "report", schema: z.record(z.string(), z.unknown()),
      lifecycle: { sources: ["agent", "user", "import"], mutableBy: ["agent", "user"] },
      renderers: { listRow: null, card: null, detail: null },
      isArtifact: { accepts: { file: { mimeTypes: ["*/*"] } } },
    });
  }, 120_000);

  afterAll(async () => {
    try {
      await client.query(`DELETE FROM public."organization" WHERE id = $1`, [orgId]);
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      globalThis.__cinatraPostgresSchemaInitialized = priorInit;
      if (priorSchema === undefined) delete process.env.SUPABASE_SCHEMA;
      else process.env.SUPABASE_SCHEMA = priorSchema;
      await client.end();
    }
  });

  async function snapshot(id: string) {
    const { rows } = await client.query(
      `SELECT data, version::int, deleted_at::text, owner_level, owner_id, visibility, project_id FROM "${schema}".objects WHERE id = $1 AND org_id = $2`,
      [id, orgId],
    );
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  /** One set with a change of each object. */
  function openSet(objects: { id: string; ownerLevel: string; ownerId: string; visibility: string }[]) {
    const actor = { actorId: owner.userId, actorKind: "user" as const, orgId };
    const changeSet = history.openChangeSet({ actor });
    for (const scope of objects) {
      history.historyAwareUpsert(
        { ...scope, type, orgId, data: { title: scope.id } },
        { actor, authority, changeSet, expectedBaseVersion: null, historyEffect: "reversible-internal" },
      );
    }
    history.closeChangeSet(changeSet, { closureReason: "test" });
    return changeSet.changeSetId;
  }

  it("a set with a readable and a private object: only the readable one is summarized", async () => {
    const [shared, personal] = [randomUUID(), randomUUID()];
    const changeSetId = openSet([
      { id: shared, ownerLevel: "organization", ownerId: orgId, visibility: "organization" },
      { id: personal, ownerLevel: "user", ownerId: owner.userId, visibility: "private" },
    ]);
    const { createObjectHistoryPrimitiveHandlers } = await import(
      "../../../../packages/objects/src/mcp/object-history-handlers"
    );
    const tools = createObjectHistoryPrimitiveHandlers();
    type Answer = {
      events: { objectId: string; afterSnapshot: unknown }[];
      eligibility: { perEvent: { objectId: string }[] };
    };
    const ask = (person: typeof people[number]) => {
      const actor = { actorType: "human", source: "ui", orgId, ...person } as unknown as PrimitiveActorContext;
      const request = (primitiveName: string, input: unknown) =>
        ({ primitiveName, actor, mode: "deterministic" as const, input });
      return Promise.all([
        tools.change_set_get(request("change_set_get", { changeSetId, includeEligibility: true })),
        tools.change_set_eligibility_get(request("change_set_eligibility_get", { changeSetId })),
      ]) as Promise<unknown> as Promise<Answer[]>;
    };
    for (const [person, readable] of [[people[1], [shared]], [owner, [shared, personal]]] as const) {
      const [set, eligibility] = await ask(person);
      expect(set.events.map((event) => [event.objectId, event.afterSnapshot !== null])).toEqual([
        [shared, true], [personal, person === owner],
      ]);
      for (const answer of [set, eligibility]) {
        expect(answer.eligibility.perEvent.map((event) => event.objectId)).toEqual(readable);
      }
    }
  });

  it.each(cases)("$way / $person.userId / $recorded > $scope / run $run, limit $limit, grant $grant, in A $inProjectA, then $scopeAtWrite, empty $empty", async (entry) => {
    const { way, person, recorded = "private", scope, outcome, run, limit, grant, inProjectA, scopeAtWrite, empty } = entry;
    const { handlers, objectIdForIdentity } = await import("@cinatra-ai/objects/mcp-handlers");
    const { upsertObjectAndEnqueue, softDeleteObject } = await import("@/lib/objects-store");
    const ceiling = limit === "project" ? { tier: limit, id: "project-7766" } : { tier: "organization" as const, id: orgId };
    const projectGrants = grant && [{ projectId: "project-a", effectiveRole: grant }];
    page.context = { teamIds: person.teamIds, projectGrants, projectIds: projectGrants?.map((g) => g.projectId) };
    const actor = {
      actorType: "human", source: run ? "a2a" : "ui", orgId, ...person,
      orgWriteAuthority: authority,
      ...(limit ? { oboCeiling: [ceiling] } : {}),
      ...(projectGrants ? { projectGrants } : {}),
    } as unknown as PrimitiveActorContext;
    // The dashboard is for everybody; the other pages are for administrators of the installation.
    const role = way === "page portlet" ? "user" : "user,admin";
    page.session = { user: { id: person.userId, role }, session: { activeOrganizationId: orgId } };
    page.orgRole = person.orgRole;
    const request = (primitiveName: string, input: unknown) =>
      ({ primitiveName, actor, mode: "deterministic" as const, input });

    const data = {
      externalId: randomUUID(), artifactType: "file", title: "original",
      mime: "text/plain", size: 1, originKind: "upload",
    };
    const objectId = objectIdForIdentity(type, data, orgId)!;
    const runId = randomUUID();
    const seed = (title: string) => upsertObjectAndEnqueue({
      operation: "upsert",
      upsertInput: { id: objectId, type, orgId, data: { ...data, title }, createdBy: owner.userId, runId },
    });
    const scopes: Record<string, (string | null)[]> = {
      private: ["user", owner.userId, "private", null],
      opened: ["user", owner.userId, "organization", null],
      project: ["user", owner.userId, "private", "project-7766"],
      "project A": ["user", owner.userId, "private", "project-a"],
      team: ["team", "team-7766", "team", null],
      organization: ["organization", orgId, "organization", null],
      transferred: ["user", "new-owner", "private", null],
      "unknown visibility": ["user", owner.userId, "legacy", null],
    };
    // Sets the scope on the row, independently of the recorded events.
    const scopeUpdate = (name: string) => ({
      text: `UPDATE "${schema}".objects SET owner_level=$2, owner_id=$3, visibility=$4, project_id=$5 WHERE id=$1`,
      values: [objectId, ...scopes[name]],
    });
    const setScope = (name: string) => client.query(scopeUpdate(name));
    const [ownerLevel, ownerId, visibility] = scopes[recorded];
    let changeSetId = upsertObjectAndEnqueue({
      operation: "upsert",
      upsertInput: {
        id: objectId, type, orgId, data, createdBy: owner.userId, runId,
        ownerLevel: ownerLevel as "user", ownerId: ownerId!, visibility: visibility as "private",
      },
    }).changeSetId;
    if (recorded === "project A") await setScope(recorded);
    if (way.endsWith("undo deletion")) {
      changeSetId = softDeleteObject(objectId, { orgId }).changeSetId!;
    } else if (/undo (update|chip)|version restore|restore link/.test(way)) {
      changeSetId = seed("changed").changeSetId;
    }
    if (scope !== recorded) await setScope(scope);
    if (empty) changeSetId = openSet([]);
    const before = await snapshot(objectId);
    expect(before.deleted_at !== null).toBe(way.endsWith("undo deletion"));

    async function call(target: { objectId: string; changeSetId: string; runId: string }) {
      const { objectId, changeSetId } = target;
      if (way === "objects_update") {
        return handlers.objects_update(request(way, { objectId, data: { title: "new" } }));
      }
      if (way === "objects_delete") return handlers.objects_delete(request(way, { objectId }));
      if (way === "objects_save") {
        return handlers.objects_save(request(way, { typeHint: type, rawData: { ...data, title: "new" } }));
      }
      if (way.startsWith("artifact")) {
        const { kernelActorForRead } = await import("@/lib/authz/enforce-resource-access");
        const { readArtifactForMeaningWrite, tombstoneArtifact } = await import("@/lib/artifacts/artifact-service");
        const input = { artifactId: objectId, orgId, actor: kernelActorForRead(actor, orgId) };
        if (way === "artifact delete") return tombstoneArtifact({ ...input, auditActor: person.userId });
        const access = readArtifactForMeaningWrite(input);
        if (access.kind !== "ok") return access;
        const { assertSemanticType } = await import("@/lib/artifacts/semantic-assertion-store");
        return assertSemanticType({
          orgId, artifactId: objectId, extension: "@cinatra-ai/fixture", assertedBy: "user", principal: person.userId,
        });
      }
      if (way === "page version restore") {
        const { restoreObjectToVersionAction } = await import("@/components/data-safety/restore-object-version-action");
        return restoreObjectToVersionAction({ objectId, targetVersion: 1 });
      }
      if (way === "page freshness") {
        const { freshnessCheckAction } = await import("@/components/data-safety/freshness-actions");
        return freshnessCheckAction({ changeSetId });
      }
      if (way === "page portlet") {
        const { loadObjectVersionHistoryPortlet } = await import("@/lib/dashboards/portlet-loaders");
        return { ok: (await loadObjectVersionHistoryPortlet({ objectId, parentObjectField: "title" })).length > 0 };
      }
      if (way === "page restore link") {
        const { loadAuthorizedTargetedRestore } = await import("@/lib/object-history/restore-eligibility");
        const resolution = await loadAuthorizedTargetedRestore(changeSetId);
        return { ok: resolution.kind === "authorized", kind: resolution.kind };
      }
      if (way === "chat undo chip") {
        const { recentUndoableChangeSetFor } = await import("@/lib/chat/undo-candidate-surface");
        const chip = await recentUndoableChangeSetFor({
          runId: target.runId, orgId, actor, roleHints: { platformRole: "platform_admin", orgRole: person.orgRole },
        });
        return { ok: chip !== null };
      }
      if (way.startsWith("page")) {
        const { restoreChangeSetAction } = await import("@/components/data-safety/restore-change-set-action");
        return restoreChangeSetAction({ changeSetId });
      }
      const { createObjectHistoryPrimitiveHandlers } = await import(
        "../../../../packages/objects/src/mcp/object-history-handlers"
      );
      const history = createObjectHistoryPrimitiveHandlers();
      const set = { changeSetId };
      if (way === "tool version restore") {
        return history.object_version_restore(request("object_version_restore", { objectId, targetVersion: 1 }));
      }
      if (way === "tool object history") return history.object_history_list(request("object_history_list", { objectId }));
      if (way === "tool change set") return history.change_set_get(request("change_set_get", set));
      if (way === "tool eligibility") return history.change_set_eligibility_get(request("change_set_eligibility_get", set));
      if (way === "tool freshness") return history.freshness_check_for_change_set(request("freshness_check_for_change_set", set));
      if (way === "tool remote attempts") {
        return history.remote_effect_attempts_list_for_change_set(request("remote_effect_attempts_list_for_change_set", set));
      }
      return history.change_set_undo(request("change_set_undo", set));
    }
    const { mcpRequestContextStorage } = await import("@/lib/mcp-request-context");
    const write = () => inProjectA
      ? mcpRequestContextStorage.run({ projectContext: { projectId: "project-a" } } as never, () => call({ objectId, changeSetId, runId }))
      : call({ objectId, changeSetId, runId });

    if (outcome === "changed") {
      const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
      writer.beforeWrite = () => {
        runPostgresQueriesSync({ connectionString: DB_URL, queries: [scopeUpdate(scopeAtWrite!)] });
      };
      const message = `object ${objectId} has changed since the request was checked; try again`;
      if (way.startsWith("page")) expect(JSON.stringify(await write())).toContain(message);
      else await expect(write()).rejects.toMatchObject({ message, latestSnapshot: null });
      const [ownerLevel, ownerId, visibility, projectId] = scopes[scopeAtWrite!];
      expect(await snapshot(objectId)).toEqual({
        ...before, owner_level: ownerLevel, owner_id: ownerId, visibility, project_id: projectId,
      });
      return;
    }

    if (outcome === "refused") {
      if (way.startsWith("page")) {
        const answer = await write();
        expect(answer).toMatchObject({ ok: false });
        expect(JSON.stringify(answer)).toContain("Access denied.");
      } else {
        await expect(write()).rejects.toMatchObject({ statusCode: 403, message: "Access denied." });
      }
      expect(await snapshot(objectId)).toEqual(before);
      return;
    }
    if (outcome === "hidden") {
      if (way === "artifact delete") {
        await expect(write()).rejects.toThrow(`artifact ${objectId} not found or not permitted`);
      } else if (way === "artifact type confirmation") {
        await expect(write()).resolves.toEqual({ kind: "not-found" });
      } else if (way.startsWith("objects_")) {
        await expect(write()).rejects.toMatchObject({ statusCode: 404, reason: "hidden", message: "Not found." });
      } else {
        // One and the same answer as for something that does not exist.
        const answer = await write();
        expect(answer).toMatchObject({ ok: false });
        expect(answer).toEqual(await call({ objectId: randomUUID(), changeSetId: randomUUID(), runId: randomUUID() }));
      }
      expect(await snapshot(objectId)).toEqual(before);
      return;
    }

    const result = await write();
    if (way === "artifact type confirmation") expect(result).toMatchObject({ inserted: true });
    if (way === "objects_save") expect(result).toMatchObject({ objectId, isNew: false });
    const after = await snapshot(objectId);
    if (/tool|page|chat/.test(way)) expect(result).toMatchObject({ ok: true });
    if (!way.startsWith("objects_") && !way.startsWith("artifact") && !/undo (update|creation|deletion)|version/.test(way)) {
      expect(after).toEqual(before);
      return;
    }
    expect(after.version).toBe(before.version + 1);
    const deleted = way === "objects_delete" || way === "artifact delete" || way.endsWith("undo creation");
    expect(after.deleted_at !== null).toBe(deleted);
    const title = way === "objects_update" || way === "objects_save" ? "new" : "original";
    expect(after.data).toEqual({ ...data, title });
    if (recorded === "project A" || inProjectA) expect(after.project_id).toBe("project-a");
  }, 120_000);
});
