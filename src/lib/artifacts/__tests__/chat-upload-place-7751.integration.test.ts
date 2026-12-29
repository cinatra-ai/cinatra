// cinatra#7751: a file added in a stored chat of a team or a project belongs to
// that team or project; a file of every other chat is private to the person. The
// upload, the rights, the store and the route that opens the file are real; only
// the sign-in is stated.
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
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

// ann, tom: the team; pia, rob, wim: the project (rob may only read, wim may write); zoe: neither.
// olga is in another organization with a team; ann is in both too and owns a project there.
const people = `
  CREATE TABLE public."user" (id text, role text);
  CREATE TABLE public.organization (id text, name text, slug text);
  CREATE TABLE public.member (id text, "userId" text, "organizationId" text, role text);
  CREATE TABLE public.team (id text, name text, "organizationId" text);
  CREATE TABLE public."teamMember" ("teamId" text, "userId" text, role text);
  INSERT INTO public.organization VALUES ('studio', 'Studio', 'studio'), ('office', 'Office', 'office');
  INSERT INTO public."user" SELECT unnest(ARRAY['ann','tom','pia','rob','wim','zoe','olga']), 'user';
  INSERT INTO public.member SELECT 'm-' || u, u, 'studio', 'member' FROM unnest(ARRAY['ann','tom','pia','rob','wim','zoe']) u;
  INSERT INTO public.member VALUES ('m-olga', 'olga', 'office', 'member'), ('m-ann-2', 'ann', 'office', 'member');
  INSERT INTO public.team VALUES ('crew', 'Crew', 'studio'), ('desk', 'Desk', 'office');
  INSERT INTO public."teamMember" VALUES ('crew', 'ann', 'member'), ('crew', 'tom', 'member'), ('desk', 'olga', 'member'), ('desk', 'ann', 'member');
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
        VALUES ('film', 'read', 'user', 'rob', 'pia'), ('film', 'write', 'user', 'wim', 'pia');
      INSERT INTO assistant_threads (id, owner_user_id, org_id, project_id, team_id) VALUES
        ('of-crew', NULL, NULL, NULL, 'crew'), ('of-film', 'pia', 'studio', 'film', NULL),
        ('of-film-rob', 'rob', 'studio', 'film', NULL), ('of-film-wim', 'wim', 'studio', 'film', NULL), ('plain', 'ann', 'studio', NULL, NULL),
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
    const encode = (text: string) => new TextEncoder().encode(text);
    const parts = [async () => encode(`%PDF-1.4\n% ${randomUUID()}\n`), async () => (await whileSending?.(), encode("%%EOF\n"))];
    let reads = 0;
    const res = await POST(new Request("http://localhost:3000/api/artifacts/upload", {
      method: "POST",
      headers: {
        "content-type": "application/pdf",
        "x-artifact-filename": "note.pdf",
        ...(threadId ? { "x-artifact-chat-thread-id": threadId } : {}),
      },
      // Nothing is asked of the body before somebody reads it.
      body: new ReadableStream<Uint8Array>({
        async pull(controller) {
          const part = parts[reads++];
          if (part) controller.enqueue(await part());
          else controller.close();
        },
      }, { highWaterMark: 0 }),
      duplex: "half",
    } as RequestInit));
    return { status: res.status, reads, ref: (await res.json()).ref as { artifactId: string; representationRevisionId: string } };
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
    const { status, reads, ref } = await upload("ann", "of-crew");
    expect([status, reads]).toEqual([201, 3]);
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
  ])("refuses the file of %s before it reads the file", async (_case, userId, threadId) => {
    const before = await stored();
    expect(await upload(userId, threadId)).toMatchObject({ status: 403, reads: 0 });
    expect(await stored()).toEqual(before);
  });

  it("refuses a file for an archived project", async () => {
    await db.query("UPDATE projects SET archived_at = now() WHERE id = 'film'");
    const before = await stored();
    expect(await upload("pia", "of-film")).toMatchObject({ status: 403, reads: 0 });
    expect(await stored()).toEqual(before);
    await db.query("UPDATE projects SET archived_at = NULL WHERE id = 'film'");
  });

  const changes: Array<[string, string, string, string]> = [
    ["the person leaves the team", "ann", "of-crew", `DELETE FROM public."teamMember" WHERE "teamId" = 'crew' AND "userId" = 'ann'`],
    ["the person may only read the project any more", "wim", "of-film-wim", "UPDATE project_access SET role = 'read' WHERE principal_id = 'wim'"],
    ["the chat leaves the project", "wim", "of-film-wim", "UPDATE assistant_threads SET project_id = NULL WHERE id = 'of-film-wim'"],
    ["the project is archived", "pia", "of-short", "UPDATE projects SET archived_at = now() WHERE id = 'short'"],
    ["the project is deleted", "pia", "of-short", "DELETE FROM projects WHERE id = 'short'"],
  ];
  /** Puts back what a change above has changed. */
  const restore = () => db.query(`
    DELETE FROM public."teamMember" WHERE "teamId" = 'crew' AND "userId" = 'ann';
    INSERT INTO public."teamMember" VALUES ('crew', 'ann', 'member');
    UPDATE project_access SET role = 'write' WHERE principal_id = 'wim';
    UPDATE assistant_threads SET project_id = 'film' WHERE id = 'of-film-wim';
    INSERT INTO projects (id, name, slug, owner_level, owner_id, organization_id)
      VALUES ('short', 'Short', 'short', 'user', 'pia', 'studio') ON CONFLICT DO NOTHING;
    UPDATE projects SET archived_at = NULL WHERE id = 'short';
  `);
  /** Runs `change` when the bytes are stored and the rows of the artifact are not written yet. */
  async function betweenBytesAndRows<T>(change: string, run: () => Promise<T>): Promise<T> {
    await db.query(`CREATE FUNCTION change_7751() RETURNS trigger LANGUAGE plpgsql SET search_path = "${SCHEMA}", public AS $f$
      BEGIN ${change}; RETURN NULL; END $f$;
      CREATE TRIGGER change_7751 AFTER INSERT ON resource EXECUTE FUNCTION change_7751()`);
    try {
      return await run();
    } finally {
      await db.query("DROP TRIGGER change_7751 ON resource; DROP FUNCTION change_7751()");
    }
  }
  const artifacts = async () => (await db.query(`SELECT (SELECT count(*)::int FROM objects) AS objects,
    (SELECT count(*)::int FROM representation) AS representations, (SELECT count(*)::int FROM artifact_audit) AS audit`)).rows[0];

  it.each(changes)("refuses the file when %s while it is sent, and stores nothing", async (_case, userId, threadId, change) => {
    await restore();
    const before = await stored();
    expect((await upload(userId, threadId, () => db.query(change))).status).toBe(403);
    expect(await stored()).toEqual(before);
    await restore();
    expect((await upload(userId, threadId)).status).toBe(201);
  });

  it.each(changes)("refuses the file when %s after its last byte, and makes no artifact", async (_case, userId, threadId, change) => {
    await restore();
    const before = await artifacts();
    expect((await betweenBytesAndRows(change, () => upload(userId, threadId))).status).toBe(403);
    expect(await artifacts()).toEqual(before);
    await restore();
  });

  /** A writer in the project `short` that is not the upload and states no place of its own. */
  async function writeInProject(over: {
    whileSending?: () => Promise<unknown>;
    additionalTx2Queries?: () => Array<{ text: string; values: unknown[] }>;
  } = {}) {
    const { createUploadedArtifact } = await import("@/lib/artifacts/artifact-service");
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    const { whileSending, ...rest } = over;
    return mcpRequestContextStorage.run({ projectContext: { projectId: "short" } }, () => createUploadedArtifact({
      orgId: "studio", createdBy: "pia", ownerLevel: "user", ownerId: "pia", title: "note.pdf", declaredMime: "application/pdf",
      stream: (async function* () {
        yield new TextEncoder().encode(`%PDF-1.4\n% ${randomUUID()}\n%%EOF\n`);
        await whileSending?.();
      })(),
      ...rest,
    }));
  }

  it.each([
    ["archived", "UPDATE projects SET archived_at = now() WHERE id = 'short'"],
    ["deleted", "DELETE FROM projects WHERE id = 'short'"],
  ])("makes no artifact in a project that is %s, whoever writes it", async (_case, change) => {
    await restore();
    const nothing = await stored();
    await expect(writeInProject({ whileSending: () => db.query(change) })).rejects.toMatchObject({ name: "AuthzError" });
    expect(await stored()).toEqual(nothing);
    await restore();
    const before = await artifacts();
    await expect(betweenBytesAndRows(change, () => writeInProject())).rejects.toMatchObject({ name: "AuthzError" });
    expect(await artifacts()).toEqual(before);
    await restore();
    expect(await row((await writeInProject()).artifactId)).toMatchObject({ project_id: "short" });
  });

  it("lets an archive of the project wait for the commit of an artifact", async () => {
    await restore();
    // The writer blocks this thread, so the archive comes from another one: it
    // begins when the transaction holds the lock 7751, after the project check.
    const archive = new Worker(`
      const { Client } = require("pg");
      const { url, schema } = require("node:worker_threads").workerData;
      (async () => {
        const db = new Client({ connectionString: url, application_name: "archive_7751" });
        await db.connect();
        while ((await db.query("SELECT pg_try_advisory_lock(7751) AS got")).rows[0].got) {
          await db.query("SELECT pg_advisory_unlock(7751), pg_sleep(0.02)");
        }
        await db.query('UPDATE "' + schema + '".projects SET archived_at = clock_timestamp() WHERE id = $1', ["short"]);
        await db.end();
      })();
    `, { eval: true, workerData: { url: process.env.SUPABASE_DB_URL, schema: SCHEMA } });
    const ended = new Promise((resolve, reject) => archive.once("exit", resolve).once("error", reject));
    ended.catch(() => undefined);
    // Fails, and with it the write, unless the archive is seen to wait.
    const seesItWait = `DO $f$ BEGIN
      FOR i IN 1..1000 LOOP
        PERFORM pg_stat_clear_snapshot();
        IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = 'archive_7751' AND wait_event_type = 'Lock') THEN RETURN; END IF;
        PERFORM pg_sleep(0.02);
      END LOOP;
      RAISE EXCEPTION 'the archive did not wait';
    END $f$`;
    try {
      const { artifactId } = await writeInProject({
        additionalTx2Queries: () => [{ text: "SELECT pg_advisory_xact_lock(7751)", values: [] }, { text: seesItWait, values: [] }],
      });
      expect(await row(artifactId)).toMatchObject({ project_id: "short" });
      expect(await ended).toBe(0);
      expect((await db.query("SELECT archived_at FROM projects WHERE id = 'short'")).rows[0].archived_at).not.toBeNull();
    } finally {
      await archive.terminate();
      await restore();
    }
  });
});
