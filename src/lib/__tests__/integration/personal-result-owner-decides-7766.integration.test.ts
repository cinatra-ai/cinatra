/**
 * cinatra#7766: a result that belongs to a person and is not opened to others is
 * changed and deleted only by that person, on every way of changing and deleting.
 *
 * A real database and the real tools, page actions and artifact services. Only
 * the session, the authoring of a new file and the settings that need a running
 * installation are stood in for.
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

/** What the page actions read as the signed-in person. */
const signedIn = vi.hoisted(() => ({ userId: "", orgId: "", orgRole: "member", platformRole: "user" }));

vi.mock("@/lib/database", () => ({
  readChatThreadForClassifier: () => null,
  readMetadataValueFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeMetadataValueToDatabase: () => {},
  readConnectorConfigFromDatabase: () => null,
  writeConnectorConfigToDatabase: () => {},
  ensurePostgresSchema: () => {},
  getPostgresConnectionString: () => process.env.SUPABASE_DB_URL ?? "",
  get postgresSchema() {
    return process.env.SUPABASE_SCHEMA;
  },
}));
vi.mock("@/lib/register-host-connector-services", () => ({ registerHostConnectorServices: () => {} }));
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: () => {} }));
vi.mock("@/lib/auth-session", () => {
  const session = async () => ({
    user: { id: signedIn.userId, role: signedIn.platformRole },
    session: { activeOrganizationId: signedIn.orgId },
  });
  return {
    requireAuthSession: session,
    requireAdminSession: session,
    resolveOrgRoleForSession: async () => signedIn.orgRole,
    isPlatformAdmin: () => signedIn.platformRole === "admin",
    getActorContext: async () => {
      const { kernelActorForRead } = await import("@/lib/authz/enforce-resource-access");
      const { userId, orgId, orgRole } = signedIn;
      return kernelActorForRead(
        { actorType: "human", source: "ui", userId, orgId, orgRole } as PrimitiveActorContext,
        orgId,
      );
    },
  };
});
vi.mock("@/lib/org-write/authority", () => ({
  verifySessionAuthority: async (_userId: string, orgId: string) => ({ orgId, can: () => true }),
}));
vi.mock("@/lib/artifacts/artifact-authoring", () => ({
  authorArtifact: async () => ({ ok: true, artifactId: "art-new", representationRevisionId: "rev-new" }),
}));
// The text tile reads the file it replaces; the gates under test stay real.
vi.mock("@/lib/artifacts/artifact-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/artifacts/artifact-service")>()),
  getArtifact: () => ({
    mime: "text/markdown",
    primaryExtension: "@cinatra-ai/fixture-artifact",
    eligibleExtensions: [],
  }),
}));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_REAL_DB = !!DB_URL && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_LIFECYCLE_C_W4_REALDB === "1" && !HAS_REAL_DB) {
  throw new Error("This tier needs SUPABASE_DB_URL to name a scratch database (#7766).");
}
const suffix = randomUUID().replaceAll("-", "");
const schema = `cinatra_test_7766_${suffix}`;
const orgId = `org-7766-${suffix}`;
const type = "@cinatra-ai/artifact:object";
const projectId = `project-7766-${suffix}`;
const authority = { orgId, can: () => true };

const people = {
  owner: { userId: "personal-owner", orgRole: "member" },
  member: { userId: "other-member", orgRole: "member" },
  administrator: { userId: "organization-admin", orgRole: "org_admin" },
} as const;
type Person = keyof typeof people;

const ways = [
  "objects_update",
  "objects_delete",
  "objects_save",
  "the text tile",
  "approving a proposed change",
  "rejecting a proposed change",
  "restoring an earlier version",
  "the check before an undo",
  "artifact delete",
  "the artifact write gate",
] as const;
type Way = (typeof ways)[number];

/** These two read the row with the person's own view; a project needs a grant for that. */
const READS_WITH_OWN_VIEW: Way[] = ["artifact delete", "the artifact write gate"];
/** This tool has a rule of its own: a person's record is saved by that person's call only. */
const SAVES_OWN_RECORDS_ONLY: Way[] = ["objects_save"];
/** Pages of the platform administrator: every person below has that role there. */
const ADMINISTRATOR_PAGES: Way[] = [
  "approving a proposed change",
  "rejecting a proposed change",
  "restoring an earlier version",
];

type Kind = "private" | "opened" | "project";
type Case = { way: Way; person: Person; kind: Kind; through: "the session" | "a run"; allowed: boolean };
const inSession: Omit<Case, "through">[] = [
  ...ways.flatMap((way) =>
    (Object.keys(people) as Person[]).map((person) => ({
      way,
      person,
      kind: "private" as const,
      allowed: person === "owner",
    })),
  ),
  // A result its owner opened, and a project's result stored as private, keep their rule.
  ...ways
    .filter((way) => !SAVES_OWN_RECORDS_ONLY.includes(way))
    .map((way) => ({ way, person: "administrator" as const, kind: "opened" as const, allowed: true })),
  ...ways
    .filter((way) => ![...READS_WITH_OWN_VIEW, ...SAVES_OWN_RECORDS_ONLY].includes(way))
    .map((way) => ({ way, person: "administrator" as const, kind: "project" as const, allowed: true })),
];
const cases: Case[] = [
  ...inSession.map((entry) => ({ ...entry, through: "the session" as const })),
  // A run that acts for a person changes what that person may change.
  { way: "objects_update", person: "owner", kind: "private", through: "a run", allowed: true },
  { way: "objects_update", person: "administrator", kind: "private", through: "a run", allowed: false },
];

describe.skipIf(!HAS_REAL_DB)("who changes and deletes a personal result (cinatra#7766)", () => {
  let client: Client;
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
      `INSERT INTO "${schema}".projects (id, slug, name, owner_level, owner_id, organization_id)
       VALUES ($1, $1, $1, 'organization', $2, $2)`,
      [projectId, orgId],
    );
    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    objectTypeRegistry.register({
      type,
      category: "report",
      schema: z.record(z.string(), z.unknown()),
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

  async function stored(objectId: string) {
    const { rows } = await client.query(
      `SELECT data, version::int, deleted_at::text FROM "${schema}".objects WHERE id = $1 AND org_id = $2`,
      [objectId, orgId],
    );
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  /** A result of the owner, recorded twice: "original" and then "changed". */
  async function seed(kind: Kind) {
    const { upsertObjectAndEnqueue } = await import("@/lib/objects-store");
    const { objectIdForIdentity } = await import("@cinatra-ai/objects/mcp-handlers");
    const data = {
      externalId: randomUUID(),
      artifactType: "file",
      title: "original",
      mime: "text/plain",
      size: 1,
      originKind: "upload",
      bodyArtifactId: "art-current",
    };
    const objectId = objectIdForIdentity(type, data, orgId)!;
    const write = (title: string) =>
      upsertObjectAndEnqueue({
        operation: "upsert",
        ...(kind === "project" ? { explicitProjectBinding: projectId } : {}),
        upsertInput: {
          id: objectId,
          type,
          orgId,
          data: { ...data, title },
          ownerLevel: "user",
          ownerId: people.owner.userId,
          visibility: kind === "opened" ? "organization" : "private",
          createdBy: people.owner.userId,
        },
      });
    write("original");
    const { changeSetId } = write("changed");
    return { objectId, data, changeSetId };
  }

  it.each(cases)("$way: $person through $through, $kind result", async ({ way, person, kind, through, allowed }) => {
    const { objectId, data, changeSetId } = await seed(kind);
    const { userId, orgRole } = people[person];
    const platformRole = ADMINISTRATOR_PAGES.includes(way) ? "admin" : "user";
    Object.assign(signedIn, { userId, orgId, orgRole, platformRole });
    const run = through === "a run";
    const actor = {
      actorType: run ? "model" : "human",
      source: run ? "a2a" : "ui",
      orgId,
      userId,
      orgRole,
      orgWriteAuthority: authority,
      ...(run ? { oboCeiling: [{ tier: "organization" as const, id: orgId }] } : {}),
    } satisfies PrimitiveActorContext & Record<string, unknown>;

    const { handlers } = await import("@cinatra-ai/objects/mcp-handlers");
    const tool = (primitiveName: string, input: unknown) => ({
      primitiveName,
      actor,
      mode: "deterministic" as const,
      input,
    });
    const artifactActor = async () => {
      const { kernelActorForRead } = await import("@/lib/authz/enforce-resource-access");
      return { artifactId: objectId, orgId, actor: kernelActorForRead(actor, orgId) };
    };
    const propose = async () => {
      const { submitMergeProposal } = await import("@/lib/object-history");
      const { version } = await stored(objectId);
      return submitMergeProposal({
        objectId,
        objectType: type,
        baseVersion: version,
        proposingActor: { actorId: "assistant", actorKind: "agent", orgId },
        sourceKind: "test",
        proposedFields: { title: { value: "new", provenance: { source: "test" } } },
      }).id;
    };
    const proposalStatus = async () =>
      (await client.query(`SELECT status FROM "${schema}".merge_proposal WHERE object_id = $1`, [objectId]))
        .rows[0].status;

    const before = await stored(objectId);
    const unchanged = async () => expect(await stored(objectId)).toEqual(before);
    const hidden = { statusCode: 404, reason: "hidden", message: "Not found." };

    if (way === "objects_update" || way === "objects_delete" || way === "objects_save") {
      const attempt =
        way === "objects_update"
          ? handlers.objects_update(tool(way, { objectId, data: { title: "new" } }))
          : way === "objects_delete"
            ? handlers.objects_delete(tool(way, { objectId }))
            : handlers.objects_save(tool(way, { typeHint: type, rawData: { ...data, title: "new" } }));
      if (!allowed) {
        await expect(attempt).rejects.toMatchObject(hidden);
        return unchanged();
      }
      await attempt;
      const after = await stored(objectId);
      if (way === "objects_delete") expect(after.deleted_at).not.toBeNull();
      else expect(after.data.title).toBe("new");
    } else if (way === "the text tile") {
      const { editArtifactTextAction } = await import("@/lib/dashboards/portlet-actions");
      const answer = await editArtifactTextAction({
        parentObjectId: objectId,
        parentObjectField: "bodyArtifactId",
        refSwapPrimitive: "objects_update",
        title: "text",
        content: "text",
      });
      if (!allowed) {
        expect(answer).toEqual({ ok: false, code: "not_found", message: "Parent object not found." });
        return unchanged();
      }
      expect(answer).toEqual({ ok: true, artifactId: "art-new" });
      expect((await stored(objectId)).data.bodyArtifactId).toBe("art-new");
    } else if (way === "approving a proposed change" || way === "rejecting a proposed change") {
      const proposalId = await propose();
      const actions = await import("@/app/artifacts/merge-proposals/[proposalId]/actions");
      const approving = way === "approving a proposed change";
      const answer = approving
        ? await actions.approveMergeProposalAction({ proposalId })
        : await actions.rejectMergeProposalAction({ proposalId });
      if (!allowed) {
        expect(answer).toEqual({ ok: false, reason: "authz denied: Not found." });
        expect(await proposalStatus()).toBe("pending");
        return unchanged();
      }
      expect(answer).toMatchObject({ ok: true });
      expect(await proposalStatus()).toBe(approving ? "applied" : "rejected");
      expect((await stored(objectId)).data.title).toBe(approving ? "new" : "changed");
    } else if (way === "restoring an earlier version") {
      const { restoreObjectToVersionAction } = await import(
        "@/components/data-safety/restore-object-version-action"
      );
      const answer = await restoreObjectToVersionAction({ objectId, targetVersion: 1 });
      if (!allowed) {
        expect(answer).toEqual({ ok: false, error: "authz denied: Not found." });
        return unchanged();
      }
      expect(answer).toMatchObject({ ok: true });
      expect((await stored(objectId)).data.title).toBe("original");
    } else if (way === "the check before an undo") {
      const { loadChangeSet } = await import("@/lib/object-history");
      const { assertChangeSetRestoreAccess } = await import("@/lib/object-history/server-views");
      const { events } = loadChangeSet(changeSetId, { orgId })!;
      expect(events).toHaveLength(1);
      const attempt = assertChangeSetRestoreAccess(events, actor);
      if (!allowed) await expect(attempt).rejects.toMatchObject(hidden);
      else await expect(attempt).resolves.toBeUndefined();
    } else {
      const service = await import("@/lib/artifacts/artifact-service");
      const input = await artifactActor();
      if (way === "artifact delete") {
        const attempt = async () => service.tombstoneArtifact({ ...input, auditActor: userId });
        if (!allowed) {
          await expect(attempt()).rejects.toThrow(`artifact ${objectId} not found or not permitted`);
          return unchanged();
        }
        await attempt();
        expect((await stored(objectId)).deleted_at).not.toBeNull();
      } else {
        expect(service.readArtifactForMeaningWrite(input).kind).toBe(allowed ? "ok" : "not-found");
      }
    }
  }, 120_000);
});
