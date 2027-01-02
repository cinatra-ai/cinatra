/**
 * DEPENDENCY-SCOPED ARTIFACT READS, AND THE LISTING'S CURSOR, ON A REAL
 * POSTGRES (cinatra#3031, epic #3023 W7).
 *
 * Acceptance item 3, in the issue's own words: "a flow lists and reads
 * artifacts of a declared dependency and is refused for an undeclared kind".
 * Acceptance item 4: "the listing pages with a cursor".
 *
 * The plan sentence they serve — enabler 0.26: "the passthrough admits the
 * list, the get and a new content read — the text of a representation up to a
 * cap — only for types the calling extension declares as artifact dependencies
 * — an admission bound to the declaration and the version, the shape the
 * delegated chat's perimeter already has — bound to the organisation of the
 * run, size-capped and audited; the listing gains a filter by type and a cursor
 * in place of its flat cap."
 *
 * WHY A REAL STORE. The cursor is the half that cannot be proved anywhere else:
 * a keyset page boundary is a claim about an ORDER BY and a tuple comparison
 * that Postgres performs, and about rows a Postgres index returns. A double
 * would page a JavaScript array and agree with itself. So the rows here are
 * real `objects` rows in a real schema built from the product's own bootstrap
 * DDL, read through the shipped `listObjectsByFilter` → `listArtifacts` →
 * `listArtifactsPage` chain, and the content read resolves through the same
 * `resolveArtifactVersionForServe` + blob-store range read the serve route uses.
 */
import type { OboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// Of the stored-file read (cinatra#4893) only two things are not the product's own: the manifest of the run's package,
// which an installation reads from its registry, and what happens while the file is read. Every row is a real one.
const h = vi.hoisted(() => ({ manifest: {} as Record<string, unknown>, whileReading: async (): Promise<void> => {} }));
vi.mock("@cinatra-ai/registries", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAgentPackage: async () => ({ manifest: h.manifest }),
}));
vi.mock("@/lib/verdaccio-config", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadVerdaccioConfigForReads: async () => ({}),
}));
vi.mock("@/lib/artifacts/local-disk-blob-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/artifacts/local-disk-blob-store")>();
  return {
    ...real,
    createLocalDiskBlobStore: (...args: Parameters<typeof real.createLocalDiskBlobStore>) => {
      const store = real.createLocalDiskBlobStore(...args);
      const open = store.openRangeByStorageKey.bind(store);
      return Object.assign(store, {
        openRangeByStorageKey: async (input: Parameters<typeof open>[0]) => {
          const handle = await open(input);
          await h.whileReading();
          return handle;
        },
      });
    },
  };
});

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const IN_DEDICATED_LANE = process.env.CINATRA_EXTENSION_TABLES_REALDB === "1";

if (IN_DEDICATED_LANE && !HAS_DB) {
  throw new Error(
    "the #3031 artifact-reads lane needs a live Postgres: set SUPABASE_DB_URL to a real " +
      "connection string. Refusing to skip — a skipped proof that a cursor pages without " +
      "dropping a row proves nothing.",
  );
}
const describeDb = HAS_DB ? describe : describe.skip;

const SCHEMA = process.env.SUPABASE_SCHEMA ?? "cinatra_x3031";
const q = (s: string) => s.replaceAll('"', '""');

const CALLER = "@cinatra-ai/w7-reader-agent";
const IDEA_PKG = "@cinatra-ai/w7-idea-artifact";
const IDEA_TYPE = `${IDEA_PKG}:idea`;
const POST_PKG = "@cinatra-ai/w7-post-artifact";
const POST_TYPE = `${POST_PKG}:post`;
const SUFFIX = randomUUID();
const ORG = `org-w7-reads-${SUFFIX}`;
const OTHER_ORG = `org-w7-reads-other-${SUFFIX}`;
const PERSON = `usr-w7-reads-${SUFFIX}`;
const USERNAME = `w7reads${SUFFIX.replaceAll("-", "").slice(0, 24)}`;
const RUN_ID = "run-w7-reads";

const PUBLIC_FLOOR: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS public."user" (id text PRIMARY KEY, username text, name text NOT NULL, email text NOT NULL, "emailVerified" boolean NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS public."organization" (id text PRIMARY KEY, slug text NOT NULL, name text NOT NULL, "createdAt" timestamptz NOT NULL, "archivedAt" timestamptz, "archiveEpoch" int)`,
  `CREATE TABLE IF NOT EXISTS public."team" (id text PRIMARY KEY, "organizationId" text, name text)`,
  `CREATE TABLE IF NOT EXISTS public."teamMember" (id text PRIMARY KEY, "teamId" text, "userId" text)`,
  `CREATE TABLE IF NOT EXISTS public."member" (id text PRIMARY KEY, "organizationId" text, "userId" text, "createdAt" timestamptz, role text)`,
  `CREATE TABLE IF NOT EXISTS public."oauthClient" (id text PRIMARY KEY, "clientId" text)`,
];

let admin: Client;
let dataRoot: string;
const auditEvents: Record<string, unknown>[] = [];

async function insertPublic(table: string, row: Record<string, unknown>) {
  const { rows } = await admin.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );
  const columns = rows.map((r) => r.column_name).filter((key) => Object.hasOwn(row, key));
  const names = columns.map((key) => `"${q(key)}"`).join(", ");
  const params = columns.map((_, i) => `$${i + 1}`).join(", ");
  await admin.query(`INSERT INTO public."${q(table)}" (${names}) VALUES (${params})`, columns.map((key) => row[key]));
}

/** The admission the reads run under: ONE declared artifact dependency. */
async function admissionFor(deps: unknown[]) {
  const { resolveArtifactDependencyAdmission } = await import(
    "@/lib/artifacts/extension-artifact-admission"
  );
  return resolveArtifactDependencyAdmission({
    packageName: CALLER,
    packageVersion: "1.0.0",
    orgId: ORG,
    cinatra: { dependencies: deps },
  });
}

async function readCtx(deps?: unknown[]) {
  return {
    admission: await admissionFor(
      deps ?? [
        {
          packageName: IDEA_PKG,
          kind: "artifact",
          edgeType: "runtime",
          versionConstraint: { kind: "semver-range", range: "^1.0.0" },
          requirement: "required",
        },
      ],
    ),
    orgId: ORG,
    runId: RUN_ID,
    audit: async (e: Record<string, unknown>) => {
      auditEvents.push(e);
    },
  };
}

/** One revision of an item: its bytes on the disk, their blob, resource and representation rows. */
async function seedRevision(input: {
  artifactId: string;
  orgId: string;
  revisionId: string;
  revision: number;
  bytes: Buffer;
  mime: string;
}) {
  const s = q(SCHEMA);
  const { artifactId, orgId, revisionId, bytes, mime } = input;
  const blobId = `blob-${revisionId}`;
  const resourceId = `res-${revisionId}`;
  const sha = createHash("sha256").update(bytes).digest("hex");
  const storageKey = `orgs/${orgId}/artifacts/${artifactId}/versions/${revisionId}/${blobId}.bin`;
  const abs = join(dataRoot, storageKey);
  await mkdir(join(abs, ".."), { recursive: true });
  await writeFile(abs, bytes);
  await admin.query(
    `INSERT INTO "${s}"."artifact_blobs" (id, org_id, storage_backend, storage_key, sha256, size_bytes, mime_detected, created_by)
     VALUES ($1,$2,'local-disk',$3,$4,$5,$6,$7)`,
    [blobId, orgId, storageKey, sha, bytes.length, mime, PERSON],
  );
  await admin.query(
    `INSERT INTO "${s}"."resource" (id, org_id, kind, substance_key, mime, size_bytes, metadata, created_by)
     VALUES ($1,$2,'blob',$3,$4,$5,$6::jsonb,$7)`,
    [resourceId, orgId, sha, mime, bytes.length, JSON.stringify({ blobId, storageKey }), PERSON],
  );
  await admin.query(
    `INSERT INTO "${s}"."representation" (id, org_id, artifact_id, resource_id, revision, form, created_by)
     VALUES ($1,$2,$3,$4,$5,'file',$6)`,
    [revisionId, orgId, artifactId, resourceId, input.revision, PERSON],
  );
  return abs;
}

/** One artifact row, with the substance a content read resolves through. */
async function seedArtifact(input: {
  id: string;
  type: string;
  orgId: string;
  createdAt: string;
  text?: string;
  /** A binary file instead of a text. */
  file?: { bytes: Buffer; mime: string };
  /** Further keys of the row's data, as a run's objects_update merges them. */
  data?: Record<string, unknown>;
}) {
  const s = q(SCHEMA);
  let latestRevision: string | null = null;
  const mime = input.file?.mime ?? "text/markdown";
  if (input.text !== undefined || input.file) {
    const revisionId = `rev-${input.id}`;
    await seedRevision({
      artifactId: input.id,
      orgId: input.orgId,
      revisionId,
      revision: 1,
      bytes: input.file?.bytes ?? Buffer.from(input.text ?? "", "utf8"),
      mime,
    });
    latestRevision = revisionId;
  }
  await admin.query(
    `INSERT INTO "${s}"."objects" (id, type, data, org_id, created_by, created_at, updated_at, owner_level, visibility, source)
     VALUES ($1,$2,$3::jsonb,$4,$5,$6::timestamptz,$6::timestamptz,'organization','organization','test')`,
    [
      input.id,
      input.type,
      JSON.stringify({
        title: input.id,
        mime,
        size: input.text?.length ?? 0,
        artifactType: "file",
        originKind: "agent_generated",
        ...(latestRevision ? { latestRepresentationRevisionId: latestRevision } : {}),
        ...input.data,
      }),
      input.orgId,
      PERSON,
      input.createdAt,
    ],
  );
}

describeDb("dependency-scoped artifact reads (cinatra#3031 acceptance 3 and 4)", () => {
  beforeAll(async () => {
    dataRoot = await mkdtemp(join(tmpdir(), "w7-artifacts-"));
    process.env.CINATRA_ARTIFACT_DATA_ROOT = dataRoot;
    process.env.SUPABASE_SCHEMA = SCHEMA;

    admin = new Client({ connectionString: DB_URL });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS "${q(SCHEMA)}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${q(SCHEMA)}"`);
    for (const stmt of PUBLIC_FLOOR) await admin.query(stmt);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    for (const stmt of buildCreateStoreSchemaQueries(SCHEMA)) await admin.query(stmt.text);
    await insertPublic("user", { id: PERSON, username: USERNAME, name: "w7reads", email: `${USERNAME}@example.test`, emailVerified: false });
    for (const org of [ORG, OTHER_ORG]) {
      await insertPublic("organization", { id: org, slug: org, name: org, createdAt: new Date() });
    }

    // Two artifact TYPES, each owned by its own package — which is what makes
    // "the types the calling extension declares as artifact dependencies" a
    // real distinction rather than a naming convention.
    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    const def = (type: string, extra: Record<string, unknown> = {}) =>
      ({
        type,
        category: "content",
        schema: z.record(z.string(), z.unknown()),
        lifecycle: { states: ["active"], initial: "active", transitions: {} },
        renderers: {},
        isArtifact: true,
        ...extra,
      }) as never;
    // The idea type declares the published fields a publish run writes back
    // (cinatra#6401); the read returns them.
    objectTypeRegistry.register(
      def(IDEA_TYPE, {
        publishedFields: [
          { field: "ideaPostedUrl", kind: "address" },
          { field: "ideaPostedId", kind: "text" },
          { field: "ideaPostedRevisionId", kind: "text" },
        ],
      }),
      IDEA_PKG,
    );
    objectTypeRegistry.register(def(POST_TYPE), POST_PKG);

    // The REGISTRATIONS the admission reads an owner from (cinatra#3597): each
    // pack's claim on its own type, reserved and activated through the claim
    // store's own road, exactly as an installation registers them.
    const { reserveArtifactTypeClaim, activateArtifactTypeClaim } = await import(
      "@/lib/objects/artifact-claim-store"
    );
    for (const [objectTypeId, extensionPackage] of [
      [IDEA_TYPE, IDEA_PKG],
      [POST_TYPE, POST_PKG],
    ] as const) {
      const claimId = reserveArtifactTypeClaim({
        scope: `org:${ORG}`,
        objectTypeId,
        claimKind: "dedicated",
        extensionPackage,
        extensionVersion: "1.0.0",
        actor: "system",
      });
      activateArtifactTypeClaim({ claimId, actor: "system" });
    }

    // Five ideas, one post, and one idea in ANOTHER organisation.
    for (let i = 1; i <= 5; i += 1) {
      await seedArtifact({
        id: `idea-${i}`,
        type: IDEA_TYPE,
        orgId: ORG,
        createdAt: `2026-08-2${i}T10:00:00Z`,
        text: `# idea ${i}\n\nthe body of idea ${i}\n`,
      });
    }
    await seedArtifact({
      id: "post-1",
      type: POST_TYPE,
      orgId: ORG,
      createdAt: "2026-08-26T10:00:00Z",
      text: "# a post\n",
    });
    await seedArtifact({
      id: "idea-other-org",
      type: IDEA_TYPE,
      orgId: OTHER_ORG,
      createdAt: "2026-08-27T10:00:00Z",
      text: "# not yours\n",
    });
  }, 180_000);

  afterAll(async () => {
    delete process.env.CINATRA_ARTIFACT_DATA_ROOT;
    if (!admin) return;
    try {
      await admin.query(`DROP SCHEMA IF EXISTS "${q(SCHEMA)}" CASCADE`).catch(() => {});
      await admin.query(`DELETE FROM public."organization" WHERE id IN ($1, $2)`, [ORG, OTHER_ORG]);
      await admin.query(`DELETE FROM public."user" WHERE id = $1`, [PERSON]);
    } finally {
      await admin.end().catch(() => {});
    }
  });

  it("lists the artifacts of its DECLARED dependency, and nothing else", async () => {
    const { extensionArtifactsList } = await import("@/lib/artifacts/extension-artifact-reads");
    const page = await extensionArtifactsList(await readCtx(), { limit: 50 });
    expect(page.artifacts.map((a) => a.artifactId).sort()).toEqual([
      "idea-1",
      "idea-2",
      "idea-3",
      "idea-4",
      "idea-5",
    ]);
    // The post exists and is an artifact; it is simply not declared.
    expect(page.artifacts.some((a) => a.objectType === POST_TYPE)).toBe(false);
  });

  it("is bound to the organisation of the run", async () => {
    const { extensionArtifactsList } = await import("@/lib/artifacts/extension-artifact-reads");
    const page = await extensionArtifactsList(await readCtx(), { limit: 50 });
    expect(page.artifacts.some((a) => a.artifactId === "idea-other-org")).toBe(false);
    expect(page.artifacts.every((a) => a.organizationId === ORG)).toBe(true);
  });

  it("reads one artifact of the declared dependency, and its text up to the cap", async () => {
    const { extensionArtifactGet, extensionArtifactContentRead } = await import(
      "@/lib/artifacts/extension-artifact-reads"
    );
    const ctx = await readCtx();
    const got = await extensionArtifactGet(ctx, { artifactId: "idea-3" });
    expect(got.objectType).toBe(IDEA_TYPE);

    const content = await extensionArtifactContentRead(ctx, { artifactId: "idea-3" });
    expect(content.text).toBe("# idea 3\n\nthe body of idea 3\n");
    expect(content.truncated).toBe(false);
    expect(content.mime).toBe("text/markdown");

    const capped = await extensionArtifactContentRead(ctx, { artifactId: "idea-3", maxBytes: 8 });
    expect(capped.text).toBe("# idea 3");
    expect(capped.truncated).toBe(true);
    expect(capped.totalBytes).toBeGreaterThan(capped.bytesRead);
  });

  it("the get answers the published fields the type declares, which a publish run wrote onto the artifact (cinatra#4313, cinatra#6401)", async () => {
    const { extensionArtifactGet } = await import("@/lib/artifacts/extension-artifact-reads");
    await seedArtifact({
      id: "idea-published",
      type: IDEA_TYPE,
      orgId: ORG,
      createdAt: "2026-08-20T09:00:00Z",
      data: {
        ideaPostedUrl: "https://blog.example.com/2026/09/the-lighthouse/",
        ideaPostedId: "4711",
        ideaPostedRevisionId: "rev-wp-2",
      },
    });
    try {
      const got = (await extensionArtifactGet(await readCtx(), {
        artifactId: "idea-published",
      })) as unknown as Record<string, unknown>;
      expect(got.ideaPostedUrl).toBe("https://blog.example.com/2026/09/the-lighthouse/");
      expect(got.ideaPostedId).toBe("4711");
      expect(got.ideaPostedRevisionId).toBe("rev-wp-2");
      // A row the run never published answers none of the keys.
      const plain = await extensionArtifactGet(await readCtx(), { artifactId: "idea-3" });
      expect(plain).not.toHaveProperty("ideaPostedUrl");
    } finally {
      await admin.query(`DELETE FROM "${q(SCHEMA)}"."objects" WHERE id = 'idea-published'`);
    }
  });

  it("IS REFUSED FOR AN UNDECLARED KIND — on the list, the get and the content read", async () => {
    const { extensionArtifactsList, extensionArtifactGet, extensionArtifactContentRead } =
      await import("@/lib/artifacts/extension-artifact-reads");
    const ctx = await readCtx();
    await expect(extensionArtifactsList(ctx, { types: [POST_TYPE] })).rejects.toThrow(
      /does not declare .* as an artifact dependency/,
    );
    await expect(extensionArtifactGet(ctx, { artifactId: "post-1" })).rejects.toThrow(
      /does not declare/,
    );
    await expect(
      extensionArtifactContentRead(ctx, { artifactId: "post-1" }),
    ).rejects.toThrow(/does not declare/);
  });

  it("admits nothing at all to a caller that declares no artifact dependency", async () => {
    const { extensionArtifactsList } = await import("@/lib/artifacts/extension-artifact-reads");
    const page = await extensionArtifactsList(await readCtx([]), { limit: 50 });
    expect(page.artifacts).toEqual([]);
  });

  it("audits every read with the calling extension and the declaration it was admitted by", async () => {
    auditEvents.length = 0;
    const { extensionArtifactGet } = await import("@/lib/artifacts/extension-artifact-reads");
    const ctx = await readCtx();
    await extensionArtifactGet(ctx, { artifactId: "idea-1" });
    await extensionArtifactGet(ctx, { artifactId: "post-1" }).catch(() => {});
    expect(auditEvents).toHaveLength(2);
    expect(auditEvents[0]).toMatchObject({
      decision: "allowed",
      organizationId: ORG,
      runId: RUN_ID,
      resourceType: "artifact",
      operation: "artifacts_get",
    });
    expect((auditEvents[0]?.metadata as Record<string, unknown>).extension).toBe(CALLER);
    expect((auditEvents[0]?.metadata as Record<string, unknown>).declarationDigest).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(auditEvents[1]).toMatchObject({ decision: "denied" });
  });

  // THE STORED FILE A RUN'S TOOL IS GIVEN BY REFERENCE (cinatra#4893).
  describe("the stored-file read", () => {
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const READER = "@fixture-org/site-connector";
    const TEAM = `team-w7-reads-${SUFFIX}`;
    const MEMBER = `mem-w7-${SUFFIX}`;
    const TEAM_MEMBER = `tm-w7-${SUFFIX}`;
    const TEMPLATE = "tpl-w7-files";
    const PROJECT = "prj-w7-files";
    const FILES = [
      { id: "file-ok", type: IDEA_TYPE, orgId: ORG },
      { id: "file-other-org", type: IDEA_TYPE, orgId: OTHER_ORG },
      { id: "file-undeclared", type: POST_TYPE, orgId: ORG },
      { id: "file-gone", type: IDEA_TYPE, orgId: ORG },
      { id: "file-team", type: IDEA_TYPE, orgId: ORG },
      { id: "file-private", type: IDEA_TYPE, orgId: ORG },
      { id: "file-project", type: IDEA_TYPE, orgId: ORG },
    ];
    const s = q(SCHEMA);
    let runId = "";

    const joinAll = async () => {
      await insertPublic("member", { id: MEMBER, organizationId: ORG, userId: PERSON, createdAt: new Date(), role: "member" });
      await insertPublic("teamMember", { id: TEAM_MEMBER, teamId: TEAM, userId: PERSON });
      await admin.query(
        `INSERT INTO "${s}"."project_co_owners" (project_id, user_id, granted_by) VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
        [PROJECT, PERSON],
      );
    };
    const leaveProject = () => admin.query(`DELETE FROM "${s}"."project_co_owners" WHERE project_id = $1`, [PROJECT]);
    const leaveOrg = () => admin.query(`DELETE FROM public."member" WHERE id = $1`, [MEMBER]);
    const leaveTeam = () => admin.query(`DELETE FROM public."teamMember" WHERE id = $1`, [TEAM_MEMBER]);
    const setRun = (column: string, value: string | null) =>
      admin.query(`UPDATE "${s}"."agent_runs" SET ${column} = $2 WHERE id = $1`, [runId, value]);

    beforeAll(async () => {
      const createdAt = "2026-08-01T10:00:00Z";
      for (const [i, f] of FILES.entries()) {
        // One stored substance per organisation, so each file has bytes of its own.
        const bytes = i === 0 ? PNG : Buffer.from([...PNG.subarray(0, 9), i]);
        await seedArtifact({ ...f, createdAt, file: { bytes, mime: "image/png" } });
      }
      await rm(join(dataRoot, `orgs/${ORG}/artifacts/file-gone`), { recursive: true });
      await seedArtifact({ id: "file-none", type: IDEA_TYPE, orgId: ORG, createdAt });
      await insertPublic("team", { id: TEAM, organizationId: ORG, name: TEAM, slug: TEAM, createdAt: new Date() });
      await admin.query(
        `UPDATE "${s}"."objects" SET owner_level = 'team', owner_id = $1, visibility = 'team' WHERE id = 'file-team'`,
        [TEAM],
      );
      await admin.query(
        `UPDATE "${s}"."objects" SET owner_level = 'user', owner_id = 'usr-w7-someone-else', visibility = 'private'
          WHERE id IN ('file-private', 'file-project')`,
      );
      // The same private file, but shared with the members of a project of another person.
      await admin.query(
        `INSERT INTO "${s}"."projects" (id, name, slug, owner_level, owner_id, organization_id) VALUES ($1, $1, $1, 'user', 'usr-w7-someone-else', $2)`,
        [PROJECT, ORG],
      );
      await admin.query(`UPDATE "${s}"."objects" SET project_id = $1 WHERE id = 'file-project'`, [PROJECT]);
      await admin.query(
        `INSERT INTO "${s}"."agent_templates" (id, org_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, package_version)
         VALUES ($1, $2, $1, '', '[]', '{}', '{}', $3, '1.0.0')`,
        [TEMPLATE, ORG, CALLER],
      );
    });
    beforeEach(async () => {
      runId = `run-${randomUUID()}`;
      h.whileReading = async () => {};
      h.manifest = {
        name: CALLER,
        version: "1.0.0",
        cinatra: {
          dependencies: [{ packageName: IDEA_PKG, kind: "artifact", edgeType: "runtime", versionConstraint: { kind: "semver-range", range: "^1.0.0" }, requirement: "required" }],
        },
      };
      await joinAll();
      await admin.query(
        `INSERT INTO "${s}"."agent_runs" (id, template_id, org_id, run_by, status, input_params, obo_ceiling) VALUES ($1, $2, $3, $4, 'running', '{}', $5)`,
        [runId, TEMPLATE, ORG, PERSON, JSON.stringify([{ tier: "organization", id: ORG }])],
      );
    });
    afterEach(async () => {
      await leaveTeam();
      await leaveOrg();
    });
    afterAll(async () => {
      await admin.query(`DELETE FROM public."team" WHERE id = $1`, [TEAM]);
      const ids = [...FILES.map(({ id }) => id), "file-none"];
      await admin.query(`DELETE FROM "${s}"."objects" WHERE id = ANY($1::text[])`, [ids]);
      await admin.query(`DELETE FROM "${s}"."agent_runs" WHERE template_id = $1`, [TEMPLATE]);
      await admin.query(`DELETE FROM "${s}"."agent_templates" WHERE id = $1`, [TEMPLATE]);
    });

    async function readFile(artifactId: string, over: Record<string, unknown> = {}) {
      const { readStoredFileForRun } = await import("@/lib/artifacts/extension-artifact-reads");
      return readStoredFileForRun({
        runId,
        reader: { packageName: READER, version: null },
        request: { artifactId, mimeTypes: ["image/png", "image/jpeg"], maxBytes: 1024, ...over },
      });
    }
    /** What the audit log itself holds of this run's stored-file reads. */
    const recorded = async () =>
      (
        await admin.query(
          `SELECT organization_id AS org, actor_principal_id AS actor, resource_id AS item, decision, metadata FROM "${s}"."audit_events"
            WHERE run_id = $1 AND operation = 'stored_file_read' ORDER BY created_at`,
          [runId],
        )
      ).rows as { org: string | null; actor: string | null; item: string | null; decision: string; metadata: Record<string, unknown> }[];

    it("hands over the stored bytes, unchanged, of the latest and of an older version", async () => {
      const older = Buffer.from([...PNG.subarray(0, 8), 7, 7]);
      await seedRevision({ artifactId: "file-ok", orgId: ORG, revisionId: "rev-file-ok-older", revision: 0, bytes: older, mime: "image/png" });
      const old = await readFile("file-ok", { representationRevisionId: "rev-file-ok-older" });
      expect(Buffer.from(old.bytes).equals(older)).toBe(true);
      expect(old.representationRevisionId).toBe("rev-file-ok-older");
      const file = await readFile("file-ok");
      expect(Buffer.from(file.bytes).equals(PNG)).toBe(true);
      expect(file).toMatchObject({ mimeType: "image/png", sizeBytes: PNG.length, representationRevisionId: "rev-file-ok" });
      // A file of exactly the limit is still handed over whole.
      const named = await readFile("file-ok", { representationRevisionId: "rev-file-ok", maxBytes: PNG.length });
      expect(Buffer.from(named.bytes).equals(PNG)).toBe(true);
      expect(await recorded()).toEqual(
        ["rev-file-ok-older", "rev-file-ok", "rev-file-ok"].map((representationRevisionId) => ({
          org: ORG,
          actor: PERSON,
          item: "file-ok",
          decision: "allowed",
          metadata: {
            reader: READER,
            readerVersion: null,
            objectType: IDEA_TYPE,
            representationRevisionId,
            mimeType: "image/png",
            bytesRead: PNG.length,
          },
        })),
      );
    });

    it.each([
      ["an unknown item", "file-never-was", {}, "not-found", "there is no such item that this run may read."],
      ["another organisation's file", "file-other-org", {}, "not-found", "there is no such item that this run may read."],
      ["another person's private file", "file-private", {}, "not-found", "there is no such item that this run may read."],
      ["a type the agent does not declare", "file-undeclared", {}, "type-not-declared", `the agent of this run does not declare items of the type ${POST_TYPE}.`],
      ["a type the tool does not take", "file-ok", { mimeTypes: ["image/webp"] }, "type-not-accepted", "its type is image/png, and the tool takes image/webp."],
      ["a file one byte over the limit", "file-ok", { maxBytes: 9 }, "too-large", "it is 10 bytes large, and the limit is 9 bytes."],
      ["a text, even when the tool asks for it", "idea-1", { mimeTypes: ["text/markdown"] }, "not-binary", "its type is text/markdown, which is text and not a binary file."],
      ["an item that holds no file", "file-none", {}, "no-file", "the item holds no file."],
      ["another item's version", "file-ok", { representationRevisionId: "rev-idea-1" }, "no-file", "the named version of the item holds no file."],
      ["a file that is gone from the disk", "file-gone", {}, "read-failed", "the read failed."],
      ["a reference that names nothing", " ", {}, "invalid-request", "the reference names no item."],
      ["a wildcard type", "file-ok", { mimeTypes: ["image/*"] }, "invalid-request", "the tool must name the exact file types it takes."],
      ["no size limit", "file-ok", { maxBytes: undefined }, "invalid-request", "the tool must name its size limit in bytes."],
    ])("refuses %s with one sentence and a stable code, and records it", async (_name, id, over, code, why) => {
      const refusal = { code, message: `The stored file cannot be read: ${why}` };
      await expect(readFile(id, over)).rejects.toMatchObject(refusal);
      // A repeated refusal is recorded again.
      await expect(readFile(id, over)).rejects.toMatchObject(refusal);
      const row = { org: ORG, decision: "denied", metadata: expect.objectContaining({ reader: READER, reason: code }) };
      expect(await recorded()).toEqual([expect.objectContaining(row), expect.objectContaining(row)]);
    });

    const ENDINGS: [string, string, () => Promise<unknown>, string][] = [
      ["the run was completed", "file-ok", () => setRun("status", "completed"), "run-ended"],
      ["the run was stopped", "file-ok", () => setRun("status", "stopped"), "run-ended"],
      ["the run failed", "file-ok", () => setRun("status", "failed"), "run-ended"],
      ["the run is gone", "file-ok", () => admin.query(`DELETE FROM "${s}"."agent_runs" WHERE id = $1`, [runId]), "no-run"],
      ["the run has no person", "file-ok", () => setRun("run_by", null), "no-run"],
      ["the run has no stored scope", "file-ok", () => setRun("obo_ceiling", null), "no-scope"],
      ["the person left the organisation", "file-ok", leaveOrg, "not-member"],
      ["the person left the team that owns the item", "file-team", leaveTeam, "not-found"],
      ["the person left the project that holds the item", "file-project", leaveProject, "not-found"],
      ["the run's scope was narrowed", "file-ok", () => setRun("obo_ceiling", JSON.stringify([{ tier: "project", id: "another-project" }, { tier: "organization", id: ORG }])), "not-found"],
      ["the agent no longer declares the type", "file-ok", async () => { h.manifest = { ...h.manifest, cinatra: { dependencies: [] } }; }, "type-not-declared"],
    ];
    it.each(ENDINGS)("gives nothing when %s before the read", async (_name, id, change, code) => {
      let opened = false;
      h.whileReading = async () => { opened = true; };
      await expect(readFile(id)).resolves.toMatchObject({ artifactId: id });
      opened = false;
      await change();
      await expect(readFile(id)).rejects.toMatchObject({ code });
      expect(opened).toBe(false);
    });
    it.each(ENDINGS)("gives nothing when %s while the file is read", async (name, id, change, code) => {
      let opened = false;
      h.whileReading = async () => {
        opened = true;
        await change();
      };
      await expect(readFile(id)).rejects.toMatchObject({ code });
      expect(opened).toBe(true);
      const gone = name === "the run is gone";
      expect(await recorded()).toMatchObject([{
        org: gone ? null : ORG,
        actor: gone || name === "the run has no person" ? null : PERSON,
        decision: "denied",
        metadata: { reason: code },
      }]);
    });

    it("records only the run id when the run disappears while a damaged file is read", async () => {
      const revisionId = "rev-damaged-deleted-run";
      const bytes = Buffer.from([...PNG, 42]);
      const path = await seedRevision({ artifactId: "file-ok", orgId: ORG, revisionId, revision: 100, bytes, mime: "image/png" });
      h.whileReading = async () => {
        await admin.query(`DELETE FROM "${s}"."agent_runs" WHERE id = $1`, [runId]);
      };
      try {
        await writeFile(path, Buffer.alloc(bytes.length));
        await expect(readFile("file-ok", { representationRevisionId: revisionId })).rejects.toMatchObject({ code: "damaged" });
        expect(await recorded()).toMatchObject([{
          org: null, actor: null, decision: "denied", metadata: { reason: "damaged" },
        }]);
      } finally {
        await writeFile(path, bytes);
      }
    });

    it("gives nothing when the item was removed while its file is read", async () => {
      h.whileReading = async () => { await admin.query(`UPDATE "${s}"."objects" SET deleted_at = now() WHERE id = 'file-team'`); };
      try {
        await expect(readFile("file-team")).rejects.toMatchObject({ code: "not-found" });
      } finally {
        await admin.query(`UPDATE "${s}"."objects" SET deleted_at = NULL WHERE id = 'file-team'`);
      }
    });

    it.each([
      ["a file shorter than its record", PNG.subarray(0, 6), null],
      ["other bytes of the recorded size", Buffer.alloc(10, 1), null],
      ["a file whose record has an empty digest", null, ""],
      ["other bytes of the recorded size under an empty digest", Buffer.alloc(10, 1), ""],
      ["a file whose record has a digest of another form", null, "sha256:unknown"],
    ])("refuses %s as damaged", async (name, onDisk, digest) => {
      const revisionId = `rev-damaged-${name.length}`;
      const bytes = Buffer.from([...PNG.subarray(0, 8), 9, name.length]);
      const path = await seedRevision({ artifactId: "file-ok", orgId: ORG, revisionId, revision: name.length, bytes, mime: "image/png" });
      const readIt = () => readFile("file-ok", { representationRevisionId: revisionId });
      await expect(readIt()).resolves.toMatchObject({ sizeBytes: 10 });
      if (onDisk) await writeFile(path, onDisk);
      if (digest !== null) await admin.query(`UPDATE "${s}"."artifact_blobs" SET sha256 = $2 WHERE id = $1`, [`blob-${revisionId}`, digest]);
      await expect(readIt()).rejects.toMatchObject({
        code: "damaged",
        message: "The stored file cannot be read: its stored bytes are not the recorded file.",
      });
    });

    it("hands nothing over when the audit log cannot take the record, and does when it can", async () => {
      const table = `"${s}"."audit_events"`;
      await admin.query(`ALTER TABLE ${table} ADD CONSTRAINT refuse_4893 CHECK (run_id IS DISTINCT FROM '${runId}') NOT VALID`);
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await expect(readFile("file-ok")).rejects.toMatchObject({ code: "not-recorded" });
        // A refusal that cannot be recorded stays the refusal, and it is not silent.
        await expect(readFile("file-other-org")).rejects.toMatchObject({ code: "not-found" });
        expect(warned.mock.lastCall?.[0]).toContain("not-found");
      } finally {
        warned.mockRestore();
        await admin.query(`ALTER TABLE ${table} DROP CONSTRAINT refuse_4893`);
      }
      await expect(readFile("file-ok")).resolves.toMatchObject({ sizeBytes: PNG.length });
      expect((await recorded()).map((r) => `${r.decision} ${r.item}`)).toEqual(["allowed file-ok"]);
    });
  });

  it("THE LISTING PAGES WITH A CURSOR — every row once, in order, no gap", async () => {
    const { extensionArtifactsList } = await import("@/lib/artifacts/extension-artifact-reads");
    const ctx = await readCtx();
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const page: Awaited<ReturnType<typeof extensionArtifactsList>> =
        await extensionArtifactsList(ctx, { limit: 2, ...(cursor ? { cursor } : {}) });
      expect(page.artifacts.length).toBeLessThanOrEqual(2);
      seen.push(...page.artifacts.map((a) => a.artifactId));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    // Newest first, every row exactly once, nothing repeated and nothing lost.
    expect(seen).toEqual(["idea-5", "idea-4", "idea-3", "idea-2", "idea-1"]);
    expect(new Set(seen).size).toBe(seen.length);
    expect(cursor).toBeNull();
  });

  it("a cursor from a page BEFORE a newer row still walks the rest without repeating one", async () => {
    const { extensionArtifactsList } = await import("@/lib/artifacts/extension-artifact-reads");
    const ctx = await readCtx();
    const first = await extensionArtifactsList(ctx, { limit: 2 });
    expect(first.artifacts.map((a) => a.artifactId)).toEqual(["idea-5", "idea-4"]);
    // A row lands between the two reads — the keyset means it changes no boundary.
    await seedArtifact({
      id: "idea-6",
      type: IDEA_TYPE,
      orgId: ORG,
      createdAt: "2026-08-28T10:00:00Z",
      text: "# idea 6\n",
    });
    const second = await extensionArtifactsList(ctx, {
      limit: 2,
      cursor: first.nextCursor as string,
    });
    expect(second.artifacts.map((a) => a.artifactId)).toEqual(["idea-3", "idea-2"]);
    await admin.query(`DELETE FROM "${q(SCHEMA)}"."objects" WHERE id = 'idea-6'`);
  });

  it("refuses a cursor it did not write, rather than silently restarting", async () => {
    const { extensionArtifactsList } = await import("@/lib/artifacts/extension-artifact-reads");
    await expect(
      extensionArtifactsList(await readCtx(), { limit: 2, cursor: "not-a-cursor" }),
    ).rejects.toThrow(/is not a cursor this listing wrote/);
  });

  // THE TYPE A CALLER NAMES ON A READ. A caller that declares two artifact
  // dependencies may list one type and then read one artifact of it. The two
  // calls are two row reads, and a typed promotion may retype the artifact
  // between them to the caller's OTHER declared type. The read is then still
  // admitted, so it would return the other type's text. A caller that names
  // the type it expects gets that type or a refusal, decided on the same row
  // read that picks the revision it reads.
  const BOTH_DEPENDENCIES = [IDEA_PKG, POST_PKG].map((packageName) => ({
    packageName,
    kind: "artifact",
    edgeType: "runtime",
    versionConstraint: { kind: "semver-range", range: "^1.0.0" },
    requirement: "required",
  }));

  it("A READ THAT NAMES THE TYPE IT LISTED refuses a row retyped since the listing, and reads nothing", async () => {
    const { extensionArtifactsList, extensionArtifactContentRead } = await import(
      "@/lib/artifacts/extension-artifact-reads"
    );
    const ctx = await readCtx(BOTH_DEPENDENCIES);
    const page = await extensionArtifactsList(ctx, { types: [IDEA_TYPE], limit: 50 });
    expect(page.artifacts.find((a) => a.artifactId === "idea-2")?.objectType).toBe(IDEA_TYPE);
    // The retype, between the listing and the read: the row's type is what a
    // typed promotion changes, and the read admits the new type too.
    await admin.query(`UPDATE "${q(SCHEMA)}"."objects" SET type = $1 WHERE id = 'idea-2'`, [POST_TYPE]);
    try {
      auditEvents.length = 0;
      const refused = await extensionArtifactContentRead(ctx, {
        artifactId: "idea-2",
        objectType: IDEA_TYPE,
      }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(refused).toMatchObject({ name: "ArtifactContentRefusal", reason: "type-mismatch" });
      expect(auditEvents).toHaveLength(1);
      expect(auditEvents[0]).toMatchObject({
        decision: "denied",
        operation: "artifact_content_read",
        resourceId: "idea-2",
      });
      expect((auditEvents[0]?.metadata as Record<string, unknown>).reason).toBe("type-mismatch");
      // Without the type name the same read is admitted and answers the type it
      // read: the caller can see what it got, and the type name refuses it.
      const unnamed = await extensionArtifactContentRead(ctx, { artifactId: "idea-2" });
      expect(unnamed.text).toBe("# idea 2\n\nthe body of idea 2\n");
      expect(unnamed.objectType).toBe(POST_TYPE);
    } finally {
      await admin.query(`UPDATE "${q(SCHEMA)}"."objects" SET type = $1 WHERE id = 'idea-2'`, [IDEA_TYPE]);
    }
  });

  it("a read that names the row's own type reads it, and every content read answers the type it read", async () => {
    const { extensionArtifactContentRead } = await import("@/lib/artifacts/extension-artifact-reads");
    const ctx = await readCtx(BOTH_DEPENDENCIES);
    const named = await extensionArtifactContentRead(ctx, { artifactId: "idea-3", objectType: IDEA_TYPE });
    expect(named.text).toBe("# idea 3\n\nthe body of idea 3\n");
    expect(named.objectType).toBe(IDEA_TYPE);
    const post = await extensionArtifactContentRead(ctx, { artifactId: "post-1" });
    expect(post.objectType).toBe(POST_TYPE);
  });

  it("the get that names a type refuses an artifact of another admitted type", async () => {
    const { extensionArtifactGet } = await import("@/lib/artifacts/extension-artifact-reads");
    const ctx = await readCtx(BOTH_DEPENDENCIES);
    await expect(
      extensionArtifactGet(ctx, { artifactId: "post-1", objectType: IDEA_TYPE }),
    ).rejects.toMatchObject({ name: "ArtifactContentRefusal", reason: "type-mismatch" });
    const got = await extensionArtifactGet(ctx, { artifactId: "post-1", objectType: POST_TYPE });
    expect(got.objectType).toBe(POST_TYPE);
  });

  it("a run lists and reads what the plan gives its place, one row per place (cinatra#7659)", async () => {
    const reads = await import("@/lib/artifacts/extension-artifact-reads");
    // id: owner level, owner, share, project
    const items: Record<string, [string, string, string, string | null]> = {
      "place-org": ["organization", ORG, "organization", null],
      "place-other-person": ["user", "usr-place-other", "private", null],
      "place-own": ["user", PERSON, "private", null],
      "place-project-a": ["organization", ORG, "private", "project-place-a"],
      "place-project-b": ["organization", ORG, "private", "project-place-b"],
      "place-team-a": ["team", "team-a", "team", null],
      "place-team-b": ["team", "team-b", "team", null],
      "place-team-c": ["team", "team-c", "team", null],
      "place-workspace": ["workspace", "workspace-place", "public", null],
    };
    for (const project of ["project-place-a", "project-place-b"]) {
      await admin.query(
        `INSERT INTO "${q(SCHEMA)}"."projects" (id, name, slug, owner_level, owner_id, organization_id) VALUES ($1, $1, $1, 'user', $2, $3)`,
        [project, PERSON, ORG],
      );
    }
    for (const [id, [level, owner, share, project]] of Object.entries(items)) {
      await seedArtifact({ id, type: POST_TYPE, orgId: ORG, createdAt: "2026-08-28T10:00:00Z", text: id });
      await admin.query(
        `UPDATE "${q(SCHEMA)}"."objects" SET owner_level = $2, owner_id = $3, visibility = $4, project_id = $5 WHERE id = $1`,
        [id, level, owner, share, project],
      );
    }
    // The person is in the teams A and B and in both projects. The limit is the one the route hands on.
    const person = {
      principalType: "HumanUser", principalId: PERSON, organizationId: ORG, authSource: "a2a", policyVersion: "v2",
      platformRole: "member", orgRole: "member", teamIds: ["team-a", "team-b"],
      projectIds: ["project-place-a", "project-place-b"],
      projectGrants: ["project-place-a", "project-place-b"].map((projectId) => ({ projectId, role: "read" })),
    };
    const ctx = await readCtx([{
      packageName: POST_PKG, kind: "artifact", edgeType: "runtime",
      versionConstraint: { kind: "semver-range", range: "^1.0.0" }, requirement: "required",
    }]);
    const answered = async (actor: object) => {
      const as = { ...ctx, actor: actor as never };
      const listed = (await reads.extensionArtifactsList(as, { limit: 50 })).artifacts.map((item) => item.artifactId);
      const read: string[] = [];
      for (const artifactId of Object.keys(items)) {
        const got = await reads.extensionArtifactGet(as, { artifactId }).catch(() => null);
        const text = await reads.extensionArtifactContentRead(as, { artifactId }).catch(() => null);
        expect(text === null).toBe(got === null);
        if (got) read.push(artifactId);
      }
      // What a run finds in the list is what it can read.
      expect(listed.filter((id) => id.startsWith("place-")).sort()).toEqual(read);
      return read.map((id) => id.slice("place-".length));
    };
    const place = (tier: "user" | "team" | "workspace" | "project" | "organization", id: string): OboCeilingChain =>
      tier === "organization" ? [{ tier, id }] : [{ tier, id }, { tier: "organization", id: ORG }];
    const run = (...at: Parameters<typeof place>) => answered({ ...person, oboCeiling: place(...at) });
    // Each run is started by the one before it: its limit is written as a start writes it and read back from the row.
    const { deriveRunOboCeilingJson } = await import("../../../../packages/agents/src/agent-run-serde");
    const { readAgentRunById } = await import("../../../../packages/agents/src/store");
    const storedPlace = async ({ tier, id }: OboCeilingChain[number], above: { run: string; place: OboCeilingChain } | null) => {
      const run = randomUUID();
      const templateId = `place-${run}`;
      await admin.query(
        `INSERT INTO "${q(SCHEMA)}"."agent_templates" (id, org_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, package_version, owner_level, owner_id)
         VALUES ($1, $2, $1, 'test', '[]', '{}', '{}', $3, '1.0.0', $4, $5)`,
        [templateId, ORG, `@example/${templateId}`, tier, id],
      );
      const [person1, team, workspace] = [place("user", PERSON)[0]!, place("team", "team-a")[0]!, place("workspace", "workspace-place")[0]!];
      const oboCeiling = await deriveRunOboCeilingJson({
        templateId, orgId: ORG, projectId: null, parentOboCeiling: above?.place ?? null,
        ownerContainments: [{ narrower: person1, wider: team }, { narrower: person1, wider: workspace }, { narrower: team, wider: workspace }],
      });
      await admin.query(
        `INSERT INTO "${q(SCHEMA)}"."agent_runs" (id, template_id, org_id, run_by, status, input_params, obo_ceiling, started_by_run_id) VALUES ($1, $2, $3, $4, 'running', '{}', $5, $6)`,
        [run, templateId, ORG, PERSON, oboCeiling, above?.run ?? null],
      );
      const stored = await readAgentRunById(run);
      return { run, place: stored!.oboCeiling! };
    };
    const started = async (...places: OboCeilingChain[]) => {
      let last: { run: string; place: OboCeilingChain } | null = null;
      for (const [own] of places) last = await storedPlace(own!, last);
      return answered({ ...person, oboCeiling: last!.place });
    };
    const mayOpen = ["org", "own", "project-a", "project-b", "team-a", "team-b", "workspace"];
    expect({
      workspace: await run("workspace", "workspace-place"),
      organization: await run("organization", ORG),
      team: await run("team", "team-a"),
      project: await run("project", "project-place-a"),
      personal: await run("user", PERSON),
      "personal, of somebody else": await run("user", "usr-place-other"),
      "personal, started by the team": await started(place("team", "team-a"), place("user", PERSON)),
      "personal, started by the workspace": await started(place("workspace", "workspace-place"), place("user", PERSON)),
      "personal, started by a personal run of the team":
        await started(place("team", "team-a"), place("user", PERSON), place("user", PERSON)),
      "personal, started by the team that the workspace started":
        await started(place("workspace", "workspace-place"), place("team", "team-a"), place("user", PERSON)),
      "team, started by the personal run": await started(place("user", PERSON), place("team", "team-a")),
      "organization, started by a personal run of the team":
        await started(place("team", "team-a"), place("user", PERSON), place("organization", ORG)),
      "no run": await answered(person),
    }).toEqual({
      workspace: ["workspace"],
      organization: mayOpen,
      team: ["org", "team-a", "workspace"],
      project: ["project-a"],
      personal: ["org", "own", "team-a", "team-b", "workspace"],
      "personal, of somebody else": ["org", "workspace"],
      // A started run reads its own place, and beyond it only what the runs above it read.
      "personal, started by the team": ["org", "own", "team-a", "workspace"],
      "personal, started by the workspace": ["own", "workspace"],
      "personal, started by a personal run of the team": ["org", "own", "team-a", "workspace"],
      "personal, started by the team that the workspace started": ["own", "workspace"],
      "team, started by the personal run": ["org", "own", "team-a", "workspace"],
      "organization, started by a personal run of the team": ["org", "own", "team-a", "workspace"],
      "no run": mayOpen,
    });
  });
});
