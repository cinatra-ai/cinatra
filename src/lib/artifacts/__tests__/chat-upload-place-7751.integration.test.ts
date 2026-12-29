// cinatra#7751: a file added in a stored chat of a team or a project belongs to
// that team or project; a file of every other chat is private to the person. The
// upload, the rights, the store and the route that opens the file are real; only
// the sign-in is stated.
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const signedIn = vi.hoisted(() => ({ userId: "", orgId: "" }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null } },
  ensureAssistantBootstrap: async () => undefined,
  ensureGoogleAvatarSync: async () => undefined,
  ensureInitialAdminBootstrap: async () => undefined,
  ensureDefaultOrganizationMembership: async () => false,
}));
vi.mock("@/lib/auth-session", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth-session")>();
  const session = () => ({ user: { id: signedIn.userId }, session: { activeOrganizationId: signedIn.orgId } });
  return {
    ...real,
    getAuthSession: async () => session(),
    requireActorContext: async () => {
      const { buildActorContext } = await import("@/lib/authz/enforce");
      return buildActorContext(session() as never, await real.resolveActorGrantsForUserInOrg(signedIn.userId, signedIn.orgId));
    },
  };
});

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const lane = `verify_7751_${randomUUID().replaceAll("-", "")}`;
const SCHEMA = process.env.SUPABASE_SCHEMA ?? "";

// ann, tom: the team; pia, rob: the project (rob may only read); zoe: neither.
// olga is in another organization with a team; ann is in it too and owns a project there.
const people = `
  CREATE TABLE public."user" (id text, role text);
  CREATE TABLE public.organization (id text, name text, slug text);
  CREATE TABLE public.member (id text, "userId" text, "organizationId" text, role text);
  CREATE TABLE public.team (id text, name text, "organizationId" text);
  CREATE TABLE public."teamMember" ("teamId" text, "userId" text, role text);
  INSERT INTO public.organization VALUES ('studio', 'Studio', 'studio'), ('office', 'Office', 'office');
  INSERT INTO public."user" SELECT unnest(ARRAY['ann','tom','pia','rob','zoe','olga']), 'user';
  INSERT INTO public.member SELECT 'm-' || u, u, 'studio', 'member' FROM unnest(ARRAY['ann','tom','pia','rob','zoe']) u;
  INSERT INTO public.member VALUES ('m-olga', 'olga', 'office', 'member'), ('m-ann-2', 'ann', 'office', 'member');
  INSERT INTO public.team VALUES ('crew', 'Crew', 'studio'), ('desk', 'Desk', 'office');
  INSERT INTO public."teamMember" VALUES ('crew', 'ann', 'member'), ('crew', 'tom', 'member'), ('desk', 'olga', 'member');
`;

let db: Client;
let root: string;

describe.skipIf(!enabled)("whom a file added in a chat belongs to", () => {
  let created = false;
  beforeAll(async () => {
    const admin = new Client({ connectionString: base });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${lane}"`);
    created = true;
    await admin.end();
    const url = new URL(base);
    url.pathname = "/" + lane;
    vi.stubEnv("SUPABASE_DB_URL", url.href);
    root = mkdtempSync(path.join(tmpdir(), "cin-7751-"));
    vi.stubEnv("CINATRA_ARTIFACT_DATA_ROOT", root);
    for (const key of ["__cinatraBetterAuthPool", "__cinatraPooledDb"]) vi.stubGlobal(key, undefined);
    db = new Client({ connectionString: url.href });
    await db.connect();
    await db.query(people);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));
    vi.stubGlobal("__cinatraPostgresSchemaInitialized", true);
    await db.query(`SET search_path TO "${SCHEMA}", public`);
    await db.query(`
      INSERT INTO projects (id, name, slug, owner_level, owner_id, organization_id) VALUES
        ('film', 'Film', 'film', 'user', 'pia', 'studio'), ('files', 'Files', 'files', 'user', 'ann', 'office'),
        ('short', 'Short', 'short', 'user', 'pia', 'studio');
      INSERT INTO project_access (project_id, role, principal_level, principal_id, granted_by)
        VALUES ('film', 'read', 'user', 'rob', 'pia');
      INSERT INTO assistant_threads (id, owner_user_id, org_id, project_id, team_id) VALUES
        ('of-crew', NULL, NULL, NULL, 'crew'), ('of-film', 'pia', 'studio', 'film', NULL),
        ('of-film-rob', 'rob', 'studio', 'film', NULL), ('plain', 'ann', 'studio', NULL, NULL),
        ('of-desk', NULL, NULL, NULL, 'desk'), ('crew-in-film', NULL, NULL, 'film', 'crew'),
        ('of-files', 'ann', 'office', 'files', NULL), ('of-short', 'pia', 'studio', 'short', NULL);
    `);
  }, 240_000);

  afterAll(async () => {
    if (!created) return;
    await db?.end();
    const { betterAuthPool } = await import("@/lib/better-auth-db");
    const { __resetPooledDbForTests } = await import("@/lib/db/pooled");
    await betterAuthPool.end();
    await __resetPooledDbForTests();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
    const admin = new Client({ connectionString: base });
    await admin.connect();
    await admin.query(`DROP DATABASE "${lane}" WITH (FORCE)`);
    await admin.end();
  });

  const as = (userId: string) => Object.assign(signedIn, { userId, orgId: userId === "olga" ? "office" : "studio" });

  /** `whileSending` runs when the first half of the file has been sent. */
  async function upload(userId: string, threadId?: string, whileSending?: () => Promise<unknown>) {
    as(userId);
    const { POST } = await import("@/app/api/artifacts/upload/route");
    const res = await POST(new Request("http://localhost:3000/api/artifacts/upload", {
      method: "POST",
      headers: {
        "content-type": "application/pdf",
        "x-artifact-filename": "note.pdf",
        ...(threadId ? { "x-artifact-chat-thread-id": threadId } : {}),
      },
      body: (async function* () {
        yield new TextEncoder().encode(`%PDF-1.4\n% ${randomUUID()}\n`);
        await whileSending?.();
        yield new TextEncoder().encode("%%EOF\n");
      })() as unknown as BodyInit,
      duplex: "half",
    } as RequestInit));
    return { status: res.status, ref: (await res.json()).ref as { artifactId: string; representationRevisionId: string } };
  }

  async function opens(userId: string, ref: Awaited<ReturnType<typeof upload>>["ref"]) {
    as(userId);
    const { GET } = await import("@/app/api/artifacts/[artifactId]/versions/[versionId]/content/route");
    const res = await GET(new Request("http://localhost:3000/"), {
      params: Promise.resolve({ artifactId: ref.artifactId, versionId: ref.representationRevisionId }),
    });
    await res.arrayBuffer();
    return res.status;
  }

  const row = async (id: string) =>
    (await db.query("SELECT owner_level, owner_id, visibility, project_id, created_by FROM objects WHERE id = $1", [id])).rows[0];
  /** All that an upload can leave behind: the files on the disk and the rows. */
  const stored = async () => ({
    files: readdirSync(root, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name).sort(),
    ...(await db.query(`SELECT (SELECT count(*)::int FROM objects) AS objects,
      (SELECT count(*)::int FROM resource) AS resources, (SELECT count(*)::int FROM artifact_blobs) AS blobs`)).rows[0],
  });

  it("gives a file of a team's chat to the team", async () => {
    const before = await stored();
    const { status, ref } = await upload("ann", "of-crew");
    expect(status).toBe(201);
    // What the refusals below are measured with sees a stored file.
    const after = await stored();
    expect(after).toMatchObject({
      objects: before.objects + 1, resources: before.resources + 1, blobs: before.blobs + 1,
    });
    expect(after.files).toHaveLength(before.files.length + 1);
    expect(await row(ref.artifactId)).toEqual({
      owner_level: "team", owner_id: "crew", visibility: "team", project_id: null, created_by: "ann",
    });
    expect([await opens("ann", ref), await opens("tom", ref), await opens("zoe", ref)]).toEqual([200, 200, 404]);
  });

  it("gives a file of a project's chat to the project", async () => {
    const { status, ref } = await upload("pia", "of-film");
    expect(status).toBe(201);
    expect(await row(ref.artifactId)).toMatchObject({ visibility: "private", project_id: "film", created_by: "pia" });
    expect([await opens("pia", ref), await opens("rob", ref), await opens("zoe", ref)]).toEqual([200, 200, 404]);
  });

  it("gives a file of a team's chat that was moved into a project to the project alone", async () => {
    const { status, ref } = await upload("pia", "crew-in-film");
    expect(status).toBe(201);
    expect(await row(ref.artifactId)).toMatchObject({ visibility: "private", project_id: "film", created_by: "pia" });
    expect([await opens("pia", ref), await opens("tom", ref)]).toEqual([200, 404]);
  });

  it.each([
    ["a chat without a stored place", "plain"],
    ["a chat that is not stored yet", "not-stored"],
    ["a chat of somebody else", "of-film"],
    ["no chat", undefined],
  ])("keeps a file of %s private to the person", async (_case, threadId) => {
    const { status, ref } = await upload("ann", threadId);
    expect(status).toBe(201);
    expect(await row(ref.artifactId)).toEqual({
      owner_level: "user", owner_id: "ann", visibility: "private", project_id: null, created_by: "ann",
    });
    expect([await opens("ann", ref), await opens("tom", ref), await opens("pia", ref)]).toEqual([200, 404, 404]);
  });

  it.each([
    ["a person of the organization who is not in the team", "zoe", "of-crew"],
    ["a person who may only read the project", "rob", "of-film-rob"],
    ["a person of the team in a chat that was moved into a project", "ann", "crew-in-film"],
    ["a person of another organization", "olga", "of-crew"],
    ["a person who is signed in to an organization the team is not in", "ann", "of-desk"],
    ["a person who is signed in to another organization than that of the own project", "ann", "of-files"],
  ])("refuses the file of %s and stores nothing", async (_case, userId, threadId) => {
    const before = await stored();
    expect((await upload(userId, threadId)).status).toBe(403);
    expect(await stored()).toEqual(before);
  });

  it("refuses a file for an archived project", async () => {
    await db.query("UPDATE projects SET archived_at = now() WHERE id = 'film'");
    const before = await stored();
    expect((await upload("pia", "of-film")).status).toBe(403);
    expect(await stored()).toEqual(before);
    await db.query("UPDATE projects SET archived_at = NULL WHERE id = 'film'");
  });

  it.each([
    ["archived", "UPDATE projects SET archived_at = now() WHERE id = 'short'"],
    ["deleted", "DELETE FROM projects WHERE id = 'short'"],
  ])("refuses a file whose project is %s while the file is sent, and stores nothing", async (_case, change) => {
    await db.query("UPDATE projects SET archived_at = NULL WHERE id = 'short'");
    const before = await stored();
    expect((await upload("pia", "of-short", () => db.query(change))).status).toBe(403);
    expect(await stored()).toEqual(before);
  });
});
