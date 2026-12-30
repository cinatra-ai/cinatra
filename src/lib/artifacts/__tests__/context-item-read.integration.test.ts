/**
 * THE READER OF A PICKED CONTEXT ITEM, ON A REAL POSTGRES (cinatra#7745).
 *
 * The picks are recorded by the product's own finalize, the versions resolve
 * from real rows, the files are read from the real store, the ownership filter
 * decides in SQL who may still see an item, and the record of a reading is a
 * row of `audit_events`. Only the user directory is substituted: whether the
 * run's person has standing, and which teams that person is in.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";

/** This file makes and drops a schema, so it works in one of its own and never
 *  in the one the environment names. Set before the product code reads it. */
const SCHEMA = vi.hoisted(() => {
  const own = `cinatra_context_item_read_${process.pid}_${Date.now()}`;
  process.env.SUPABASE_SCHEMA = own;
  return own;
});

/** The members of the organization, each with the teams of that person. Who is not in it is no member. */
const directory = vi.hoisted(() => ({ org: "", teamsOf: {} as Record<string, string[]> }));
vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveAgentRunMcpActor: async ({ runBy, orgId }: { runBy: string; orgId: string }) =>
    orgId === directory.org && directory.teamsOf[runBy] ? { platformRole: "member" } : null,
}));
vi.mock("@/lib/better-auth-db", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readTeamsForUser: async (userId: string, orgId: string) =>
    (orgId === directory.org ? (directory.teamsOf[userId] ?? []) : []).map((id) => ({ id })),
  readProjectGrantsForUser: async () => [],
}));

/** When set, a finalize is not run: its statements are kept here, so that a
 *  test can run them in a transaction of its own. */
const held = vi.hoisted(() => ({ statements: null as { text: string; values?: unknown[] }[] | null }));
vi.mock("@/lib/postgres-sync", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/postgres-sync")>();
  return {
    ...real,
    runPostgresQueriesSync: (input: Parameters<typeof real.runPostgresQueriesSync>[0]) => {
      if (held.statements && input.transaction) {
        held.statements.push(...input.queries);
        throw new Error("held");
      }
      return real.runPostgresQueriesSync(input);
    },
  };
});

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_EXTENSION_TABLES_REALDB === "1" && !HAS_DB) {
  throw new Error("the context item reader is proven on a live Postgres: set SUPABASE_DB_URL");
}
const describeDb = HAS_DB ? describe : describe.skip;

const S = `"${SCHEMA}"`;
const PACK = "@example/reader-note-artifact";
const OTHER_PACK = "@example/reader-voice-artifact";
const TYPE = `${PACK}:note`;
const OUTER_AGENT = "@example/outer-agent";
const ORG = `org-${randomUUID()}`;
const PERSON = `usr-${randomUUID()}`;
const COLLEAGUE = `usr-${randomUUID()}`;
const TEAM_CEILING = [{ tier: "team", id: "team-1" }, { tier: "organization", id: ORG }];

let admin: Client;
let dataRoot: string;
let counter = 0;
let schemaMade = false;
/** The tables of the user directory that this file made. The product names them in `public`. */
const madePublic: string[] = [];

type Pick = { artifactId: string; revisionId: string; assertionId: string; file: string; extension?: string };

async function seedVersion(artifactId: string, revision: number, content: string | Buffer, mime: string) {
  const revisionId = `${artifactId}-rev-${revision}`;
  const bytes = Buffer.from(content as string);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const blobId = `blob-${revisionId}`;
  const storageKey = `orgs/${ORG}/artifacts/${artifactId}/versions/${revisionId}/${blobId}.bin`;
  const file = join(dataRoot, storageKey);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
  await admin.query(
    `INSERT INTO ${S}."artifact_blobs" (id, org_id, storage_backend, storage_key, sha256, size_bytes, mime_detected, created_by)
     VALUES ($1,$2,'local-disk',$3,$4,$5,$6,$7)`,
    [blobId, ORG, storageKey, sha, bytes.length, mime, PERSON],
  );
  await admin.query(
    `INSERT INTO ${S}."resource" (id, org_id, kind, substance_key, mime, size_bytes, metadata, created_by)
     VALUES ($1,$2,'blob',$3,$4,$5,$6::jsonb,$7)`,
    [`res-${revisionId}`, ORG, `${sha}:${revisionId}`, mime, bytes.length, JSON.stringify({ blobId, storageKey }), PERSON],
  );
  await admin.query(
    `INSERT INTO ${S}."representation" (id, org_id, artifact_id, resource_id, revision, form, created_by)
     VALUES ($1,$2,$3,$4,$5,'file',$6)`,
    [revisionId, ORG, artifactId, `res-${revisionId}`, revision, PERSON],
  );
  return { revisionId, file };
}

/** An item that belongs to a team. */
async function seedItem(title: string, content: string | Buffer, mime = "text/markdown", team = "team-1"): Promise<Pick> {
  const artifactId = `item-${++counter}-${randomUUID()}`;
  const { revisionId, file } = await seedVersion(artifactId, 1, content, mime);
  await admin.query(
    `INSERT INTO ${S}."objects" (id, type, data, org_id, created_by, owner_level, owner_id, visibility, source)
     VALUES ($1,$2,$3::jsonb,$4,$5,'team',$6,'team','test')`,
    [artifactId, TYPE, JSON.stringify({ title, mime, latestRepresentationRevisionId: revisionId }), ORG, PERSON, team],
  );
  const assertionId = `sa-${artifactId}`;
  await admin.query(
    `INSERT INTO ${S}."semantic_assertion" (id, org_id, artifact_id, extension, asserted_by, eligibility, assertion_basis)
     VALUES ($1,$2,$3,$4,'agent','eligible','classic')`,
    [assertionId, ORG, artifactId, PACK],
  );
  return { artifactId, revisionId, assertionId, file };
}

/** The same version of an item, as an item of a second type. */
async function voiceOf(item: Pick): Promise<Pick> {
  const assertionId = `${item.assertionId}-voice`;
  await admin.query(
    `INSERT INTO ${S}."semantic_assertion" (id, org_id, artifact_id, extension, asserted_by, eligibility, assertion_basis)
     VALUES ($1,$2,$3,$4,'agent','eligible','classic')`,
    [assertionId, ORG, item.artifactId, OTHER_PACK],
  );
  return { ...item, assertionId, extension: OTHER_PACK };
}

/** The slots a run answered and the numbers of the answers, in that order. */
async function numbersOf(runId: string) {
  const { rows } = await admin.query(
    `SELECT slot_id, answer_seq FROM ${S}."run_context_answers" WHERE parent_run_id = $1 ORDER BY answered_at`,
    [runId],
  );
  return rows.map((row) => [row.slot_id, Number(row.answer_seq)]);
}

async function seedRun(ceiling: unknown[] | null = TEAM_CEILING, runBy = PERSON): Promise<string> {
  const runId = `run-${randomUUID()}`;
  await admin.query(
    `INSERT INTO ${S}."agent_runs" (id, template_id, input_params, status, org_id, run_by, obo_ceiling)
     VALUES ($1,'reader-template','{}','running',$2,$3,$4)`,
    [runId, ORG, runBy, ceiling && JSON.stringify(ceiling)],
  );
  return runId;
}

/** Record what a slot was answered with, through the product's own finalize. */
async function choose(runId: string, picks: Pick[], slotId = "sources") {
  const { finalizeContextSelectionPinsAtomic } = await import("../context-selection-finalize");
  const answer = {
    orgId: ORG,
    parentRunId: runId,
    parentPackageName: OUTER_AGENT,
    slotId,
    selectedBy: "user" as const,
    selectionMode: "interactive" as const,
  };
  finalizeContextSelectionPinsAtomic(
    picks.map((pick) => ({
      selection: {
        ...answer,
        artifactId: pick.artifactId,
        representationRevisionId: pick.revisionId,
        semanticAssertionId: pick.assertionId,
        extension: pick.extension ?? PACK,
        sourceScope: "team" as const,
      },
      referrerKind: "agent_run" as const,
      referrerId: runId,
    })),
    answer,
  );
}

/** The statements of the finalize that `choose` would run. */
async function statementsOf(runId: string, picks: Pick[], slotId: string) {
  const statements: { text: string; values?: unknown[] }[] = [];
  held.statements = statements;
  try {
    await expect(choose(runId, picks, slotId)).rejects.toThrow("held");
  } finally {
    held.statements = null;
  }
  return statements;
}

async function connect() {
  const client = new Client({ connectionString: DB_URL });
  await client.connect();
  return client;
}

async function namesOf(runId: string) {
  const { listPickedContextItems } = await import("../context-item-read");
  return listPickedContextItems({ orgId: ORG, runId }).map((i) => [i.item, i.artifactId]);
}

async function recordsOf(runId: string) {
  const { rows } = await admin.query(
    `SELECT organization_id, actor_principal_id, resource_type, resource_id, operation, decision, metadata, created_at
     FROM ${S}."audit_events" WHERE run_id = $1 ORDER BY created_at`,
    [runId],
  );
  return rows;
}

const read = async (runId: string, item: string, start?: number) =>
  (await import("../context-item-read")).readPickedContextItem({ runId, item, start });

describeDb("reading a picked context item on a real Postgres (cinatra#7745)", () => {
  beforeAll(async () => {
    dataRoot = await mkdtemp(join(tmpdir(), "context-item-read-"));
    process.env.CINATRA_ARTIFACT_DATA_ROOT = dataRoot;
    admin = new Client({ connectionString: DB_URL });
    await admin.connect();
    const { postgresSchema } = await import("@/lib/postgres-config");
    if (postgresSchema !== SCHEMA) throw new Error(`the product code uses the schema ${postgresSchema}, not this file's own`);
    await admin.query(`CREATE SCHEMA ${S}`);
    schemaMade = true;
    for (const [name, columns] of [
      ["user", `id text PRIMARY KEY, username text, name text NOT NULL, email text NOT NULL, "emailVerified" boolean NOT NULL`],
      ["organization", `id text PRIMARY KEY, slug text NOT NULL, name text NOT NULL, "createdAt" timestamptz NOT NULL, "archivedAt" timestamptz, "archiveEpoch" int`],
      ["team", `id text PRIMARY KEY, "organizationId" text, name text`],
      ["teamMember", `id text PRIMARY KEY, "teamId" text, "userId" text`],
      ["member", `id text PRIMARY KEY, "organizationId" text, "userId" text, "createdAt" timestamptz, role text`],
      ["oauthClient", `id text PRIMARY KEY, "clientId" text`],
    ]) {
      const { rows } = await admin.query("SELECT to_regclass($1) AS known", [`public."${name}"`]);
      if (rows[0].known) continue;
      await admin.query(`CREATE TABLE public."${name}" (${columns})`);
      madePublic.push(name);
    }
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    await replayStoreSchema(admin, buildCreateStoreSchemaQueries(SCHEMA));
    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    objectTypeRegistry.register(
      {
        type: TYPE,
        category: "content",
        schema: z.record(z.string(), z.unknown()),
        lifecycle: { states: ["active"], initial: "active", transitions: {} },
        renderers: {},
        isArtifact: true,
      } as never,
      PACK,
    );
    await admin.query(
      `INSERT INTO ${S}."agent_templates"
         (id, name, description, source_nl, compiled_plan, input_schema, approval_policy, status, package_name, org_id)
       VALUES ('reader-template','reader','','','[]','{}','{"steps":[]}','published',$1,$2)`,
      [OUTER_AGENT, ORG],
    );
  }, 180_000);

  afterAll(async () => {
    delete process.env.CINATRA_ARTIFACT_DATA_ROOT;
    if (dataRoot) await rm(dataRoot, { recursive: true, force: true });
    if (!admin) return;
    if (schemaMade) await admin.query(`DROP SCHEMA ${S} CASCADE`);
    for (const name of madePublic) await admin.query(`DROP TABLE public."${name}"`);
    await admin.end();
  });

  beforeEach(() => {
    directory.org = ORG;
    directory.teamsOf = { [PERSON]: ["team-1"], [COLLEAGUE]: ["team-2"] };
  });

  it("reads a long text in parts, and records each reading", async () => {
    const text = "a".repeat(45_000) + " the lighthouse " + "b".repeat(1_000);
    const note = await seedItem("Notes", text);
    const runId = await seedRun();
    await choose(runId, [note]);

    const first = await read(runId, "c1");
    expect(first).toMatchObject({ status: "text", title: "Notes", start: 0, end: 40_000, total: 46_016, next: 40_000 });
    const second = await read(runId, "c1", 40_000);
    expect(second).toMatchObject({ start: 40_000, end: 46_016, next: null });
    expect((first as { text: string }).text + (second as { text: string }).text).toBe(text);

    const records = await recordsOf(runId);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      organization_id: ORG,
      actor_principal_id: PERSON,
      resource_type: "artifact",
      resource_id: note.artifactId,
      operation: "context_item_read",
      decision: "allowed",
      metadata: {
        item: "c1",
        representationRevisionId: note.revisionId,
        start: 40_000,
        end: 46_016,
        total: 46_016,
      },
      created_at: expect.any(Date),
    });
  });

  it("names a picked PDF by its form and gives nothing of it", async () => {
    const file = await seedItem("A PDF", Buffer.from([0x25, 0x50, 0x00, 0xff]), "application/pdf");
    const runId = await seedRun();
    await choose(runId, [file]);
    expect(await read(runId, "c1")).toMatchObject({
      status: "unavailable",
      reason: "not-text",
      message: "This item is a file of the form application/pdf. Only a text can be read.",
    });
    expect(await recordsOf(runId)).toHaveLength(0);
  });

  it("reads inside the ceiling saved with the run, and nothing without one", async () => {
    const note = await seedItem("Team note", "for the team");
    const organization = { tier: "organization", id: ORG };
    for (const [ceiling, wanted] of [
      [TEAM_CEILING, { status: "text", text: "for the team" }],
      [[{ tier: "team", id: "team-2" }, organization], { reason: "not-allowed" }],
      [null, { reason: "no-scope" }],
    ] as const) {
      const runId = await seedRun(ceiling && [...ceiling]);
      await choose(runId, [note]);
      expect(await read(runId, "c1"), JSON.stringify(ceiling)).toMatchObject(wanted);
    }
  });

  it("names the type of the new answer when the same version is chosen again as another type", async () => {
    const note = await seedItem("Note", "one text, two types");
    const runId = await seedRun();
    await choose(runId, [note]);
    expect(await read(runId, "c1")).toMatchObject({ type: "Reader Note Artifact" });
    await choose(runId, [await voiceOf(note)]);
    expect(await read(runId, "c1")).toMatchObject({ type: "Reader Voice Artifact", text: "one text, two types" });
  });

  it("refuses an item that was not picked in this run", async () => {
    const mine = await seedItem("Mine", "mine");
    const other = await seedItem("Other", "other");
    const runId = await seedRun();
    const otherRun = await seedRun();
    await choose(runId, [mine]);
    await choose(otherRun, [mine, other]);
    for (const item of ["c2", other.artifactId, mine.artifactId]) {
      expect(await read(runId, item)).toMatchObject({ status: "unavailable", reason: "not-picked" });
    }
    expect(await recordsOf(runId)).toHaveLength(0);
  });

  it("gives nothing to a person who lost the right to the item, or to the organization", async () => {
    const note = await seedItem("Team note", "for the team");
    const runId = await seedRun();
    await choose(runId, [note]);
    expect(await read(runId, "c1")).toMatchObject({ status: "text" });

    directory.teamsOf[PERSON] = [];
    expect(await read(runId, "c1")).toMatchObject({ reason: "not-allowed" });
    directory.teamsOf[PERSON] = ["team-1"];
    expect(await read(runId, "c1")).toMatchObject({ status: "text" });
    delete directory.teamsOf[PERSON];
    expect(await read(runId, "c1")).toMatchObject({ reason: "not-allowed" });
    expect(await recordsOf(runId)).toHaveLength(2);
  });

  it("reads the picked version, also when there is a newer one", async () => {
    const note = await seedItem("Note", "the first version");
    const runId = await seedRun();
    await choose(runId, [note]);
    const newer = await seedVersion(note.artifactId, 2, "the second version", "text/markdown");
    await admin.query(
      `UPDATE ${S}."objects" SET data = data || jsonb_build_object('latestRepresentationRevisionId', $2::text) WHERE id = $1`,
      [note.artifactId, newer.revisionId],
    );
    expect(await read(runId, "c1")).toMatchObject({ text: "the first version" });
  });

  // red-first-expect: the title that was captured
  it("gives the title that was captured with a record, not one the row got later", async () => {
    const retitle = (item: Pick, title: string) =>
      admin.query(`UPDATE ${S}."objects" SET data = data || jsonb_build_object('title', $2::text) WHERE id = $1`, [item.artifactId, title]);
    const captured = async (record: Record<string, unknown>) => {
      const item = await seedItem("Captured title", JSON.stringify(record), "application/json");
      await admin.query(
        `INSERT INTO ${S}."object_content_snapshots" (id, org_id, object_id, content_digest, effective_base_type,
           snapshot_schema_version, claim_disposition_fingerprint, representation_revision_id, resource_id, size_bytes)
         VALUES ($1,$2,$3,'digest',$4,1,'fingerprint',$5,$6,1)`,
        [`snap-${item.artifactId}`, ORG, item.artifactId, TYPE, item.revisionId, `res-${item.revisionId}`],
      );
      return item;
    };
    const titled = await captured({ title: "Captured title", body: "one" });
    const untitled = await captured({ body: "two" });
    const file = await seedItem("File title", '{"title":"inside the file"}', "application/json");
    const runId = await seedRun();
    await choose(runId, [titled, untitled, file]);
    for (const item of [titled, untitled, file]) await retitle(item, "Later title");

    const first = await read(runId, "c1");
    expect(first, "the title that was captured").toMatchObject({ status: "text", title: "Captured title" });
    // A record without a title is named by its type, never by the later title.
    const second = await read(runId, "c2");
    expect(second).toMatchObject({ status: "text", title: (second as { type: string }).type });
    expect(JSON.stringify([first, second])).not.toContain("Later title");
    // A file has no title of its own, so it goes by the name the item has now.
    expect(await read(runId, "c3")).toMatchObject({ status: "text", title: "Later title" });

    await writeFile(titled.file, JSON.stringify({ title: "Replaced title", body: "one" }));
    const { describePickedContextItems } = await import("../context-item-read");
    const [told] = await describePickedContextItems(runId);
    expect(told).toMatchObject({ item: "c1", status: "unavailable", reason: "damaged" });
    expect(JSON.stringify(told)).not.toContain("Replaced title");
  });

  it("gives nothing when the record cannot be written", async () => {
    const note = await seedItem("Note", "words");
    const runId = await seedRun();
    await choose(runId, [note]);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await admin.query(`ALTER TABLE ${S}."audit_events" RENAME TO "audit_events_away"`);
    try {
      const reading = await read(runId, "c1");
      expect(reading).toMatchObject({ status: "unavailable", reason: "not-recorded" });
      expect(reading).not.toHaveProperty("text");
    } finally {
      await admin.query(`ALTER TABLE ${S}."audit_events_away" RENAME TO "audit_events"`);
      log.mockRestore();
    }
  });

  it("says why an empty, damaged, missing or deleted item cannot be read", async () => {
    const empty = await seedItem("Empty", "");
    const damaged = await seedItem("Damaged", "as it was");
    const missing = await seedItem("Missing", "gone soon");
    const deleted = await seedItem("Deleted", "deleted soon");
    // Text at its beginning, and its recorded hash is the hash of these bytes.
    const notUtf8 = await seedItem("Not UTF-8", Buffer.concat([Buffer.from("a".repeat(512)), Buffer.from([0xff])]), "text/plain");
    const runId = await seedRun();
    await choose(runId, [empty, damaged, missing, deleted, notUtf8]);
    await writeFile(damaged.file, "as it waz"); // of the recorded length, so only the hash tells
    await rm(missing.file);
    await admin.query(`UPDATE ${S}."objects" SET deleted_at = now() WHERE id = $1`, [deleted.artifactId]);
    const answers = await Promise.all(["c1", "c2", "c3", "c4", "c5"].map((item) => read(runId, item)));
    expect(answers.map((a) => a.status === "unavailable" && [a.reason, a.message])).toEqual([
      ["empty", "This item is empty."],
      ["damaged", "The stored file of this item is damaged and cannot be read."],
      ["version-gone", "The version of this item that was picked is no longer stored."],
      ["deleted", "This item was deleted."],
      ["damaged", "The stored file of this item is damaged and cannot be read."],
    ]);
    // The list names each with the same reason, and gives no title.
    const { describePickedContextItems } = await import("../context-item-read");
    expect(await describePickedContextItems(runId)).toEqual(answers);
  });

  // red-first-expect: a text shorter or longer than recorded
  it("gives nothing of a text whose length is not the recorded one, also without a recorded hash", async () => {
    const recorded = "a".repeat(100);
    const whole = await seedItem("Whole", recorded);
    const cut = await seedItem("Cut", recorded);
    const longer = await seedItem("Longer", recorded);
    for (const { artifactId } of [whole, cut, longer]) {
      await admin.query(`UPDATE ${S}."artifact_blobs" SET sha256 = '' WHERE id = $1`, [`blob-${artifactId}-rev-1`]);
    }
    const runId = await seedRun();
    await choose(runId, [whole, cut, longer]);
    await writeFile(cut.file, "a".repeat(50));
    await writeFile(longer.file, "a".repeat(150));
    expect(await read(runId, "c1")).toMatchObject({ status: "text", text: recorded });
    for (const item of ["c2", "c3"]) {
      const reading = await read(runId, item);
      expect(reading, "a text shorter or longer than recorded").toMatchObject({ status: "unavailable", reason: "damaged" });
      expect(reading).not.toHaveProperty("text");
    }
    expect(await recordsOf(runId)).toHaveLength(1);
  });

  it("keeps a given name when a slot that was started earlier is committed later", async () => {
    const early = await seedItem("Early", "started first");
    const late = await seedItem("Late", "committed first");
    const runId = await seedRun();
    const client = await connect();
    try {
      const statements = await statementsOf(runId, [early], "earlySlot");
      await client.query("BEGIN");
      await choose(runId, [late], "lateSlot");
      expect(await namesOf(runId)).toEqual([["c1", late.artifactId]]);
      for (const statement of statements) await client.query(statement.text, statement.values);
      await client.query("COMMIT");
      expect(await namesOf(runId)).toEqual([
        ["c1", late.artifactId],
        ["c2", early.artifactId],
      ]);
    } finally {
      await client.end();
    }
  });

  it("counts the answers of all slots through the run, so the newest answer names the type", async () => {
    const note = await seedItem("Note", "one text, two types");
    const asVoice = await voiceOf(note);
    const runId = await seedRun();
    // The slot that is answered last comes first in the alphabet.
    await choose(runId, [note], "zSlot");
    await choose(runId, [asVoice], "aSlot");
    expect(await numbersOf(runId)).toEqual([["zSlot", 1], ["aSlot", 2]]);
    expect(await read(runId, "c1")).toMatchObject({ type: "Reader Voice Artifact" });
    await choose(runId, [note], "zSlot");
    expect(await numbersOf(runId)).toEqual([["zSlot", 1], ["aSlot", 2], ["zSlot", 3]]);
    expect(await read(runId, "c1")).toMatchObject({ type: "Reader Note Artifact" });
  });

  it("lets the answers of two slots of a run commit only one after the other", async () => {
    const first = await seedItem("First", "first");
    const second = await seedItem("Second", "second");
    const runId = await seedRun();
    const firstStatements = await statementsOf(runId, [first], "zSlot");
    const secondStatements = await statementsOf(runId, [second], "aSlot");
    const [one, two] = [await connect(), await connect()];
    try {
      await one.query("BEGIN");
      for (const statement of firstStatements) await one.query(statement.text, statement.values);
      const pidOf = async (client: Client) => (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      const [firstPid, secondPid] = [await pidOf(one), await pidOf(two)];
      const following = (async () => {
        await two.query("BEGIN");
        for (const statement of secondStatements) await two.query(statement.text, statement.values);
        await two.query("COMMIT");
      })();
      // PostgreSQL itself says that the second transaction waits for the first.
      await expect
        .poll(async () => (await admin.query("SELECT pg_blocking_pids($1) AS pids", [secondPid])).rows[0].pids, { timeout: 20_000 })
        .toEqual([firstPid]);
      await one.query("COMMIT");
      await following;
      expect((await numbersOf(runId)).map(([, number]) => number).sort()).toEqual([1, 2]);
      expect(await namesOf(runId)).toEqual([
        ["c1", first.artifactId],
        ["c2", second.artifactId],
      ]);
    } finally {
      await one.end();
      await two.end();
    }
  });

  it("reads the items of two slots of one run by one list of names", async () => {
    const outer = await seedItem("Outer", "chosen for the outer agent");
    const inner = await seedItem("Inner", "chosen for the inner agent");
    const runId = await seedRun();
    await choose(runId, [outer], "outerSources");
    await choose(runId, [inner, outer], "innerSources");
    expect(await read(runId, "c1")).toMatchObject({ title: "Outer", text: "chosen for the outer agent" });
    expect(await read(runId, "c2")).toMatchObject({ title: "Inner", text: "chosen for the inner agent" });
    expect(await read(runId, "c3")).toMatchObject({ reason: "not-picked" });

    await choose(runId, [outer], "innerSources");
    expect(await read(runId, "c2")).toMatchObject({ reason: "not-picked" });
    expect(await read(runId, "c1")).toMatchObject({ status: "text" });
  });

  it("gives a model step the list of its run and the tool that reads it, for that run only", async () => {
    const { contextItemsForModelStep } = await import("../context-item-tool");
    const [mine, other] = [await seedItem("Acme voice", "Warm and short."), await seedItem("Other notes", "For another run.")];
    const [runId, otherRun] = [await seedRun(), await seedRun()];
    await choose(runId, [mine]);
    await choose(otherRun, [other, mine]);

    const step = await contextItemsForModelStep(runId);
    expect(step?.system).toContain('"title":"Acme voice"');
    expect(step?.system).not.toContain("Other notes");
    expect(step?.system).not.toContain("Warm and short.");
    const [tool] = step!.tools;
    expect(await tool!.execute({ item: "c1" })).toMatchObject({ status: "text", text: "Warm and short." });
    expect(await tool!.execute({ item: "c2" })).toMatchObject({ reason: "not-picked" });

    directory.teamsOf[PERSON] = [];
    expect(await tool!.execute({ item: "c1" })).toMatchObject({ reason: "not-allowed" });
    expect((await contextItemsForModelStep(runId))?.system).not.toContain("Acme voice");
  });

  it("asks for the person of each run: two people with the same picks read what their own team may see", async () => {
    const { contextItemsForModelStep } = await import("../context-item-tool");
    const first = await seedItem("Notes of team one", "words of team one");
    const second = await seedItem("Notes of team two", "words of team two", "text/markdown", "team-2");
    // Both runs may go anywhere in the organization, so only the person makes the difference.
    const everywhere = [{ tier: "organization", id: ORG }];
    for (const [runBy, seen, unseen, own, foreign] of [
      [PERSON, "c1", "c2", "one", "two"],
      [COLLEAGUE, "c2", "c1", "two", "one"],
    ] as const) {
      const runId = await seedRun(everywhere, runBy);
      await choose(runId, [first, second]);
      const step = await contextItemsForModelStep(runId);
      expect(step?.system).toContain(`Notes of team ${own}`);
      expect(step?.system).not.toContain(`Notes of team ${foreign}`);
      const [tool] = step!.tools;
      expect(await tool!.execute({ item: seen })).toMatchObject({ status: "text", text: `words of team ${own}` });
      expect(await tool!.execute({ item: unseen })).toMatchObject({ reason: "not-allowed" });
      expect(await recordsOf(runId)).toMatchObject([{ actor_principal_id: runBy }]);
    }
  });
});
