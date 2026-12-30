// What a context slot offers (cinatra#7743), on a real Postgres with the real
// writer: a slot asks for a meaning, for a file form, for both in one entry, or
// for one of several. An entry with a file form takes a sensitive item only when it
// names the package that marks it. The last test sends a choice through the real finalize route.
//
// Skipped without SUPABASE_DB_URL; the config of the extension tables tier sets a
// flag that turns a missing database into a failure.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import { z } from "zod";
import { artifactPackSurfaceRegistry, objectTypeRegistry } from "@cinatra-ai/objects/registry";
import { registerParsedArtifactManifest } from "@cinatra-ai/objects/register-artifact-extensions";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { readAgentContextSlotsFromOas } from "@cinatra-ai/extensions/agent-context-slots-reader";

vi.mock("@/lib/database", async () => {
  const cfg = await import("@/lib/postgres-config");
  return {
    readChatThreadForClassifier: () => null,
    readMetadataValueFromDatabase: (_key: string, fallback: unknown) => fallback,
    writeMetadataValueToDatabase: () => {},
    getPostgresConnectionString: cfg.getPostgresConnectionString,
    postgresSchema: cfg.postgresSchema,
    ensurePostgresSchema: () => {},
  };
});
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: () => {} }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/agent-assigned-context-store", () => ({ readAssignedContextForAgentScope: async () => [] }));
// Who calls and which flow is installed are given; the search is the real one.
vi.mock("@/lib/artifacts/context-route-io", () => ({
  deriveContextRouteContext: async () => ({
    actor, run: { id: "run-7743", orgId: ORG, runBy: "user-7743" }, servedBy: "run_token", projectId: undefined,
    trustedPackageName: AGENT, trustedSlotPackageName: AGENT,
  }),
  readInstalledOasForPackage: async () => installedFlow,
  loadTrustedSlot: async () => readAgentContextSlotsFromOas(installedFlow)[0],
  resolveCandidates: async ({ slot, applyMaxItems }: { slot: Slot; applyMaxItems?: boolean }) => search(slot, applyMaxItems),
}));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_REAL_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (!HAS_REAL_DB && process.env.CINATRA_EXTENSION_TABLES_REALDB) throw new Error("SUPABASE_DB_URL is missing");

const SCHEMA = "cinatra_test_slot_file_form_7743";
const ORG = "org-7743";
const AGENT = "@example/writer-agent";
const VOICE = "@example/voice-artifact";
const PDF = "@example/pdf-artifact";
const IDEA = "@example/idea-artifact";
const SECRET = "@example/secret-artifact";
const PRIVATE = "@example/private-artifact";
const anyPdf = { mimeTypes: ["application/pdf"] };

type Slot = ReturnType<typeof readAgentContextSlotsFromOas>[number];
const actor = {
  principalType: "HumanUser", principalId: "user-7743", organizationId: ORG, authSource: "agent", projectIds: [],
} as never;
let installedFlow: Record<string, unknown> = {};
let sql: (text: string, values?: unknown[]) => { rows: Array<Record<string, unknown>> };
let assertSemanticType: typeof import("@/lib/artifacts/semantic-assertion-store").assertSemanticType;
let snapshotMod: typeof import("@/lib/artifacts/object-content-snapshot");
let resolverMod: typeof import("@/lib/artifacts/context-resolver");
let add: (name: string, type: string, declaredMime: string, bytes: string, ...meanings: string[]) => Promise<void>;
/** Registers a type of a package; `says` is what the registration itself says about it. */
let own: (extension: string, name: string, claim: Record<string, unknown> | null, file?: boolean, says?: Record<string, unknown>) => void;
/** Name of the item to its id. */
const items: Record<string, string> = {};

const flowWith = (entries: unknown[]) => ({
  metadata: { cinatra: { contextSlots: [
    { slotId: "voice", acceptedArtifactExtensions: entries, selectionMode: "interactive", resolutionMode: "accumulate" },
  ] } },
});

async function search(slot: Slot, applyMaxItems?: boolean, as = actor) {
  const installedExtensions = [{ extension: SECRET, satisfies: ["@example/family-artifact"] }];
  const { pins } = await snapshotMod.captureSnapshotsForContextSlot({ actor: as, slot, installedExtensions });
  return resolverMod.resolveContextSlot({ actor: as, slot, installedExtensions, snapshotPins: pins, applyMaxItems });
}

/** The names of the items a slot with these entries offers, each as often as it is offered. */
async function offers(...entries: unknown[]) {
  const [slot] = readAgentContextSlotsFromOas(flowWith(entries));
  const names = new Map(Object.entries(items).map(([name, id]) => [id, name]));
  return (await search(slot!)).map((ref) => names.get(ref.artifactId)).sort();
}

beforeAll(async () => {
  if (!HAS_REAL_DB) return;
  process.env.SUPABASE_SCHEMA = SCHEMA;
  process.env.CINATRA_ARTIFACT_DATA_ROOT = mkdtempSync(path.join(tmpdir(), "cin-7743-"));
  const client = new Client({ connectionString: DB_URL });
  await client.connect();
  await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  await client.query(`CREATE SCHEMA "${SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(client, buildCreateStoreSchemaQueries(SCHEMA));
  await client.end();
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;

  const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
  const { getPostgresConnectionString } = await import("@/lib/postgres-config");
  sql = (text, values = []) =>
    runPostgresQueriesSync({ connectionString: getPostgresConnectionString(), queries: [{ text, values }] })[0] as never;
  const { createSemanticArtifact } = await import("@/lib/artifacts/artifact-creation");
  ({ assertSemanticType } = await import("@/lib/artifacts/semantic-assertion-store"));
  const { reconcileArtifactBinding } = await import("@/lib/objects/binding-write-path");
  snapshotMod = await import("@/lib/artifacts/object-content-snapshot");
  resolverMod = await import("@/lib/artifacts/context-resolver");

  // Each package owns one type. The claim is what an installed package leaves.
  const mimeTypes = ["application/pdf", "text/markdown", "text/plain", "text/csv", "image/png"];
  objectTypeRegistry._clearForTests();
  own = (extension, name, claim, file = true, says = {}) => {
    objectTypeRegistry.register({
      type: `${extension}:${name}`,
      category: "report",
      schema: z.record(z.string(), z.unknown()),
      lifecycle: { sources: ["agent", "user", "import"], mutableBy: ["agent", "user"] },
      renderers: { listRow: null, card: null, detail: null },
      ...(file ? { isArtifact: { accepts: { file: { mimeTypes } } } } : {}),
      dispositions: { projection: "artifact-safe", ...says },
    } as never, extension);
    if (!claim) return;
    addClaim(extension, name, claim);
  };
  const addClaim = (
    extension: string, name: string, claim: Record<string, unknown>, scope = `org:${ORG}`, status = "active",
  ) => {
    sql(
      `INSERT INTO "${SCHEMA}"."artifact_type_claims"
         (id, scope, object_type_id, claim_kind, extension_package, extension_version, status, generation, dispositions)
       VALUES ($1, $2, $3, 'dedicated', $4, '1.0.0', $5, 1, $6::jsonb)`,
      [`claim-${name}-${scope}-${status}`, scope, `${extension}:${name}`, extension, status,
        JSON.stringify({ projection: "artifact-safe", pinnable: true, snapshotPolicy: "none", ...claim })],
    );
  };
  own(VOICE, "voice", {});
  own(PDF, "document", {});
  own(IDEA, "idea", {});
  own(SECRET, "secret", { sensitivity: "sensitive" });
  own(SECRET, "note", {});
  // The mark of this package is one of the whole platform, and its package is on the way out: it still counts.
  own(PRIVATE, "private", null);
  addClaim(PRIVATE, "private", { sensitivity: "sensitive" }, "platform", "retiring");
  // A mark of another organization does not count.
  addClaim(VOICE, "voice", { sensitivity: "sensitive" }, "org:org-other");
  own("@example/loose-artifact", "loose", null);
  own("@example/row-artifact", "row", { snapshotPolicy: "content" }, false);

  add = async (name, type, declaredMime, bytes, ...meanings) => {
    const { artifactId } = await createSemanticArtifact({
      orgId: ORG, objectType: type, expectedAcceptMimes: [declaredMime], createdBy: null,
      ownerLevel: "organization", ownerId: ORG, title: name, declaredMime, originKind: "agent_generated",
      stream: (async function* () { yield new TextEncoder().encode(bytes); })(),
      createdByRunId: null, skipFallbackClassification: true,
    });
    for (const extension of meanings) {
      assertSemanticType({ orgId: ORG, artifactId, extension, assertedBy: "agent", principal: null });
    }
    items[name] = artifactId;
  };
  const pdf = (n: number) => `%PDF-1.4\n% ${n}\n%%EOF\n`;
  await add("voice as text", `${VOICE}:voice`, "text/markdown", "# Voice\n");
  await add("voice as pdf", `${VOICE}:voice`, "application/pdf", pdf(1));
  await add("voice as pdf that is a secret", `${VOICE}:voice`, "application/pdf", pdf(7), SECRET);
  await add("pdf of the PDF package", `${PDF}:document`, "application/pdf", pdf(2));
  await add("idea as text", `${IDEA}:idea`, "text/markdown", "# Idea\n");
  await add("secret as pdf", `${SECRET}:secret`, "application/pdf", pdf(3));
  await add("open note as text", `${SECRET}:note`, "text/markdown", "# Note\n");
  // Of a type no package claims, with meanings a person or an agent gave.
  await add("loose pdf with two meanings", "@example/loose-artifact:loose", "application/pdf", pdf(4), VOICE, IDEA);
  await add("loose pdf that is a secret", "@example/loose-artifact:loose", "application/pdf", pdf(5), VOICE, SECRET);
  await add("loose pdf that is a secret and private", "@example/loose-artifact:loose", "application/pdf", pdf(6), SECRET, PRIVATE);
  await add("loose pdf without a meaning", "@example/loose-artifact:loose", "application/pdf", pdf(8));
  // Data without a file: the search takes a snapshot of it, which is stored as JSON.
  items["row of data"] = "row-7743";
  sql(
    `INSERT INTO "${SCHEMA}"."objects"
       (id, type, org_id, data, version, graphiti_sync_status, owner_level, owner_id, visibility, deleted_at)
     VALUES ('row-7743', '@example/row-artifact:row', $1, '{"a":1}'::jsonb, 1, 'pending', 'organization', $1, 'organization', NULL)`,
    [ORG],
  );
  reconcileArtifactBinding({ orgId: ORG, artifactId: "row-7743" } as never);
}, 120_000);

afterAll(async () => {
  if (!HAS_REAL_DB) return;
  objectTypeRegistry._clearForTests();
  artifactPackSurfaceRegistry._clearForTests();
  const client = new Client({ connectionString: DB_URL });
  await client.connect();
  await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  await client.end();
  rmSync(process.env.CINATRA_ARTIFACT_DATA_ROOT!, { recursive: true, force: true });
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

describe.skipIf(!HAS_REAL_DB)("what a context slot offers -7743", () => {
  it("a slot for a meaning offers every item with it, whatever its file form -7743", async () => {
    const voices = ["loose pdf that is a secret", "loose pdf with two meanings", "voice as pdf", "voice as pdf that is a secret", "voice as text"];
    expect(await offers(VOICE)).toEqual(voices);
    expect(await offers({ artifact: VOICE })).toEqual(voices);
  });

  it("a run is offered what its place may read (cinatra#7659)", async () => {
    const [slot] = readAgentContextSlotsFromOas(flowWith([IDEA]));
    const names = new Map(Object.entries(items).map(([name, id]) => [id, name]));
    const offeredTo = async (tier: string, id: string) => {
      const as = { ...(actor as object), teamIds: ["team-a", "team-b"], oboCeiling: [{ tier, id }, { tier: "organization", id: ORG }] };
      return (await search(slot!, undefined, as as never)).map((ref) => names.get(ref.artifactId)).sort();
    };
    const own = (level: string, owner: string, visibility: string) =>
      sql(`UPDATE "${SCHEMA}"."objects" SET owner_level = $2, owner_id = $3, visibility = $4 WHERE id = $1`, [
        items["idea as text"], level, owner, visibility,
      ]);
    // One item is open to the organization, the other belongs to a team.
    own("team", "team-b", "team");
    try {
      const [open, both] = [["loose pdf with two meanings"], ["idea as text", "loose pdf with two meanings"]];
      expect(await offeredTo("team", "team-a")).toEqual(open);
      expect(await offeredTo("team", "team-b")).toEqual(both);
      expect(await offeredTo("user", "user-7743")).toEqual(both);
      expect(await offeredTo("project", "project-a")).toEqual([]);
      expect(await offeredTo("workspace", "workspace-a")).toEqual([]);
    } finally {
      own("organization", ORG, "organization");
    }
  });

  it("a slot for PDF offers the PDFs of every package, each once, and no secret -7743", async () => {
    expect(await offers(anyPdf)).toEqual(["loose pdf with two meanings", "pdf of the PDF package", "voice as pdf"]);
  });

  it("a slot for at most two items of any package offers two, though one of them has two meanings -7743", async () => {
    const [slot] = readAgentContextSlotsFromOas(flowWith([anyPdf]));
    const all = await search(slot!);
    const twice = items["loose pdf with two meanings"];
    // The item with two meanings stands first in the order, so a cut before the double is taken out would leave one item.
    sql(`UPDATE "${SCHEMA}"."objects" SET owner_level = 'user', owner_id = 'user-7743' WHERE id = $1`, [twice]);
    const two = await search({ ...slot!, maxItems: 2 }, true);
    sql(`UPDATE "${SCHEMA}"."objects" SET owner_level = 'organization', owner_id = $2 WHERE id = $1`, [twice, ORG]);
    expect(all).toHaveLength(3);
    expect(two.map((ref) => ref.artifactId)).toEqual([twice, expect.any(String)]);
    expect(two[1]!.artifactId).not.toBe(twice);
  });

  it("a slot for a meaning as text leaves out the PDF -7743", async () => {
    expect(await offers({ artifact: VOICE, mimeTypes: ["text/plain", "text/markdown"] })).toEqual(["voice as text"]);
    expect(await offers({ artifact: VOICE, mimeTypes: ["text/*"] })).toEqual(["voice as text"]);
    expect(await offers({ artifact: VOICE, mimeTypes: ["image/*"] })).toEqual([]);
  });

  it("a slot with both kinds of entries offers both -7743", async () => {
    expect(await offers(IDEA, anyPdf)).toEqual([
      "idea as text", "loose pdf with two meanings", "pdf of the PDF package", "voice as pdf",
    ]);
  });

  it("an entry with a form takes an item of a package's open type, though the package marks another type -7743", async () => {
    expect(await offers({ mimeTypes: ["text/markdown"] })).toEqual(["idea as text", "open note as text", "voice as text"]);
    expect(await offers({ artifact: SECRET, mimeTypes: ["text/*"] })).toEqual(["open note as text"]);
  });

  it("a slot for two packages offers an item with both meanings once for each -7743", async () => {
    expect((await offers(VOICE, IDEA)).filter((name) => name === "loose pdf with two meanings")).toHaveLength(2);
  });

  it("an entry with a form takes a sensitive item only when it names the one package that marks it -7743", async () => {
    expect(await offers({ artifact: SECRET, ...anyPdf })).toEqual(["loose pdf that is a secret", "secret as pdf"]);
    expect(await offers({ artifact: VOICE, ...anyPdf })).toEqual(["loose pdf with two meanings", "voice as pdf"]);
    // Another entry of the slot does not help, and neither does a package that SECRET says it satisfies.
    expect(await offers({ artifact: VOICE, ...anyPdf }, { artifact: SECRET, mimeTypes: ["text/*"] }, anyPdf)).not.toContain("loose pdf that is a secret");
    expect(await offers({ artifact: "@example/family-artifact", ...anyPdf })).toEqual([]);
    // That package counts for the name all the same: its open item is offered.
    expect(await offers({ artifact: "@example/family-artifact", mimeTypes: ["text/markdown"] })).toEqual(["open note as text"]);
    // Two packages mark this item.
    expect(await offers({ artifact: PRIVATE, ...anyPdf })).toEqual([]);
  });

  it("a sensitive meaning that was taken back does not keep an item from a slot for its form -7743", async () => {
    const plain = { mimeTypes: ["text/plain"] };
    await add("loose text that was a secret", "@example/loose-artifact:loose", "text/plain", "Text", PDF, SECRET);
    expect(await offers(plain)).toEqual([]);
    sql(
      `UPDATE "${SCHEMA}"."semantic_assertion" SET eligibility = 'archived' WHERE artifact_id = $1 AND extension = $2`,
      [items["loose text that was a secret"], SECRET],
    );
    expect(await offers(plain)).toEqual(["loose text that was a secret"]);
  });

  it("a package name takes the sensitive items too, also through a package that satisfies it -7743", async () => {
    const all = ["loose pdf that is a secret", "loose pdf that is a secret and private", "open note as text", "secret as pdf"];
    expect(await offers(SECRET)).toEqual(all);
    expect(await offers("@example/family-artifact")).toEqual(all);
    expect(await offers(PRIVATE)).toEqual(["loose pdf that is a secret and private"]);
  });

  it("an item without a file fits its package, never a file form -7743", async () => {
    const taken = () => sql(`SELECT 1 FROM "${SCHEMA}"."object_content_snapshots"`).rows.length;
    const asJson = { mimeTypes: ["application/json", "application/*"] };
    expect(await offers(asJson)).not.toContain("row of data");
    expect(await offers({ artifact: "@example/row-artifact", ...asJson })).toEqual([]);
    // No snapshot is taken for a slot that does not accept the item.
    expect(taken()).toBe(0);
    expect(await offers("@example/row-artifact")).toEqual(["row of data"]);
    expect(taken()).toBe(1);
    // The type is claimed no longer. The snapshot stays, and it is still no file.
    sql(`UPDATE "${SCHEMA}"."semantic_assertion" SET eligibility = 'archived' WHERE artifact_id = 'row-7743'`);
    assertSemanticType({ orgId: ORG, artifactId: "row-7743", extension: IDEA, assertedBy: "agent", principal: null });
    expect(await offers(IDEA)).toContain("row of data");
    expect(await offers({ artifact: IDEA, ...asJson })).not.toContain("row of data");
  });

  it("an item without a meaning is offered to no slot, whatever its form -7743", async () => {
    const [stored] = sql(`SELECT res.mime FROM "${SCHEMA}"."representation" rep JOIN "${SCHEMA}"."resource" res ON res.id = rep.resource_id
                          WHERE rep.artifact_id = $1`, [items["loose pdf without a meaning"]]).rows;
    expect(stored).toEqual({ mime: "application/pdf" });
    expect(await offers(anyPdf, { mimeTypes: ["application/*"] }, "@example/loose-artifact")).not.toContain("loose pdf without a meaning");
  });

  const asCsv = { mimeTypes: ["text/csv"] };
  const claimsOn = (type: string) => sql(
    `SELECT extension_package AS by, status FROM "${SCHEMA}"."artifact_type_claims" WHERE object_type_id = $1 ORDER BY claim_kind`, [type],
  ).rows;
  /** The real road of a claim: reserved, then activated. */
  const claim = async (by: string, type: string, claimKind: "dedicated" | "default", sensitivity: "normal" | "sensitive") => {
    const { reserveArtifactTypeClaim, activateArtifactTypeClaim } = await import("@/lib/objects/artifact-claim-store");
    const claimId = reserveArtifactTypeClaim({
      scope: `org:${ORG}`, objectTypeId: type, claimKind, extensionPackage: by, extensionVersion: "1.0.0", actor: "system",
      dispositions: { projection: "artifact-safe", pinnable: true, snapshotPolicy: "none", sensitivity },
    });
    activateArtifactTypeClaim({ claimId, actor: "system" });
  };

  it.each(([["the owner first", true], ["the other first", false]] as const).flatMap(([order, ownerFirst]) =>
    (["sensitive", "normal"] as const).map((says) => [order, says, ownerFirst] as const)))(
    "two packages claim a type, %s, and the owner's dormant claim says %s -7743", async (_order, says, ownerFirst) => {
      const owner = `@example/${says}-${ownerFirst ? "first" : "second"}-artifact`;
      const type = `${owner}:table`;
      // The registration says nothing, so only the claim can.
      own(owner, "table", null);
      const claims = [() => claim(owner, type, "default", says), () => claim(VOICE, type, "dedicated", "normal")];
      for (const make of ownerFirst ? claims : claims.reverse()) await make();
      expect(claimsOn(type)).toEqual([{ by: VOICE, status: "active" }, { by: owner, status: "dormant" }]);
      const name = `table of ${owner}`;
      await add(name, type, "text/csv", "a,b\n1,2\n");
      const offered = says === "sensitive" ? expect.not.arrayContaining([name]) : expect.arrayContaining([name]);
      expect(await offers(VOICE)).toContain(name);
      expect(await offers(asCsv)).toEqual(offered);
      expect(await offers({ artifact: VOICE, ...asCsv })).toEqual(offered);
    });

  it.each(["reserved", "active", "retiring", "retired"])("a mark in a claim that is %s counts -7743", async (status) => {
    const owner = `@example/${status}-artifact`;
    own(owner, "table", null);
    await add(status, `${owner}:table`, "text/csv", "a,b\n3,4\n", IDEA);
    expect(await offers(asCsv)).toContain(status);
    sql(
      `INSERT INTO "${SCHEMA}"."artifact_type_claims"
         (id, scope, object_type_id, claim_kind, extension_package, extension_version, status, generation, dispositions)
       VALUES ($1, 'platform', $2, 'dedicated', $3, '1.0.0', $4, 1, '{"projection":"artifact-safe","sensitivity":"sensitive"}'::jsonb)`,
      [`claim-in-state-${status}`, `${owner}:table`, owner, status],
    );
    expect(await offers(asCsv)).not.toContain(status);
  });

  it("a mark that stands only in the registration counts, for the type and for a meaning of its package -7743", async () => {
    const said = "@example/said-artifact";
    own(said, "table", null, true, { sensitivity: "sensitive" });
    await add("said by the registration", `${said}:table`, "text/csv", "a,b\n5,6\n", IDEA);
    await add("with a meaning of that package", "@example/loose-artifact:loose", "text/csv", "a,b\n7,8\n", IDEA, said);
    const both = ["said by the registration", "with a meaning of that package"];
    expect(await offers(IDEA)).toEqual(expect.arrayContaining(both));
    for (const name of both) expect(await offers(asCsv, { artifact: IDEA, ...asCsv })).not.toContain(name);
    // The entry that names the package takes what carries its meaning.
    expect(await offers({ artifact: said, ...asCsv })).toEqual(["with a meaning of that package"]);
  });

  it("a mark of a package whose claim is refused, because another package holds the type, counts for a meaning of it -7743", async () => {
    const [holder, late] = ["@example/holder-artifact", "@example/late-artifact"];
    own(holder, "table", null);
    await claim(holder, `${holder}:table`, "dedicated", "normal");
    await add("with a meaning of the late package", "@example/loose-artifact:loose", "text/csv", "a,b\n1,1\n", IDEA, late);
    await add("of the type both name", `${holder}:table`, "text/csv", "a,b\n1,2\n");
    const both = ["of the type both name", "with a meaning of the late package"];
    expect(await offers(asCsv)).toEqual(expect.arrayContaining(both));
    registerParsedArtifactManifest(
      { accepts: { file: { mimeTypes: ["text/csv"] } }, objectTypes: [{ type: `${holder}:table`, claim: "dedicated", dispositions: { projection: "artifact-safe", sensitivity: "sensitive" } }] } as never,
      late, { version: "1.0.0", record: null },
    );
    await expect(claim(late, `${holder}:table`, "dedicated", "sensitive")).rejects.toThrow(/claim conflict/);
    expect(claimsOn(`${holder}:table`)).toEqual([{ by: holder, status: "active" }]);
    for (const name of both) expect(await offers(asCsv, { artifact: IDEA, ...asCsv })).not.toContain(name);
    expect(await offers({ artifact: late, ...asCsv })).toEqual(["with a meaning of the late package"]);

    // Who has the late package installed. The packages this process has registered are those of every organization.
    const { installExtensionManifest: installRow, transitionExtensionLifecycle } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    const installed: string[] = [];
    const install = async (organization: string | null, name = late) => {
      const row = await installRow({
        id: `${name}-${organization}`, packageName: name, kind: "artifact", dependencies: [], requiredInProd: false, manifestHash: null,
        // null: installed for the whole workspace.
        ownerLevel: organization === null ? "workspace" : "organization", ownerId: organization, organizationId: organization,
        source: { type: "local", path: "/made-up", resolvedCommitOrTreeHash: "0".repeat(40) },
      }, { actor: { source: "test" }, reason: "test" });
      installed.push(row.id);
    };
    const remove = async (id: string) => expect(await transitionExtensionLifecycle(id, "force_delete", { actor: { source: "test" }, reason: "test" })).toBeNull();
    await install("org-other");
    await install(ORG, holder);
    expect(await offers(asCsv)).toContain("of the type both name");
    expect(await offers(asCsv)).not.toContain("with a meaning of the late package");
    for (const organization of [ORG, null]) {
      await install(organization);
      expect(await offers(asCsv)).not.toContain("of the type both name");
      await remove(installed.pop()!);
      expect(await offers(asCsv)).toContain("of the type both name");
    }
    for (const id of installed) await remove(id);
  });

  it("an item of a type this process has not registered fits no file form, and the log says so once -7743", async () => {
    const gone = "@example/gone-artifact";
    own(gone, "table", null);
    await claim(gone, `${gone}:table`, "dedicated", "normal");
    await add("of a type that is gone", `${gone}:table`, "text/csv", "a,b\n9,0\n");
    expect(await offers(asCsv)).toContain("of a type that is gone");
    objectTypeRegistry.removeByPackage(gone);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await offers(asCsv, { artifact: gone, ...asCsv })).not.toContain("of a type that is gone");
    expect(await offers(asCsv)).not.toContain("of a type that is gone");
    const about = warned.mock.calls.map(([text]) => String(text)).filter((text) => text.includes(`${gone}:table`));
    warned.mockRestore();
    expect(about).toEqual([expect.stringContaining("is not registered in this process")]);
    // The answer itself, for the search and for the snapshots: nobody can be named, and the generic type is always known.
    const params: unknown[] = [];
    const marks = (type: string) => {
      params.length = 0;
      const text = resolverMod.sensitivePackagesSql(SCHEMA, (value) => `$${params.push(value)}`, { orgId: `'${ORG}'`, id: "'none'", type: `'${type}'` });
      return sql(`SELECT ${text} AS by`, params).rows[0]!.by;
    };
    expect(marks(`${gone}:table`)).toEqual([""]);
    expect(marks("@cinatra-ai/artifact:object")).toEqual([]);
    own(gone, "table", null);
    expect(marks(`${gone}:table`)).toEqual([]);
    expect(await offers(asCsv)).toContain("of a type that is gone");
  });

  const white = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code)).filter((sign) => sign.trim() === "").join("");
  // The stored form, whether a slot for text/markdown takes it, and whether one for text/* does.
  it.each<[string, stored: string, exact: boolean, family: boolean]>([
    ["letter case and parameters", "Text/Markdown; charset=utf-8", true, true],
    ["a tab before the parameters", "text/markdown\t; charset=utf-8", true, true],
    ["every white space", `${white}text/markdown${white};${white}charset=utf-8`, true, true],
    ["a slash and an asterisk in the parameters", "text/markdown; a=text/*; b=image/png", true, true],
    ["a sign that is an ASCII letter only in lower case", "text/mar\u212adown", true, true],
    ["a letter outside ASCII", "text/marked\u0131", false, true],
    ["another form of the family", "text/plain", false, true],
    ["two slashes", "text/markdown/more", false, true],
    ["nothing behind the slash", "text/", false, true],
    ["no slash", "text", false, false],
    ["no slash, with parameters", "text; a=/markdown", false, false],
    ["another family that begins the same", "textual/markdown", false, false],
    ["only parameters", "; text/markdown", false, false],
    ["nothing", "", false, false],
    ["only white space", white, false, false],
  ])("the search takes a stored form as the writer does: %s -7743", async (_name, stored, exact, family) => {
    const { mimeAcceptedByAccepts } = await import("@/lib/artifacts/upload-artifact-type-map");
    sql(`UPDATE "${SCHEMA}"."resource" SET mime = $2
         WHERE id IN (SELECT resource_id FROM "${SCHEMA}"."representation" WHERE artifact_id = $1)`, [items["idea as text"], stored]);
    for (const [mimeTypes, takes] of [[["text/markdown"], exact], [["text/*"], family]] as const) {
      expect(mimeAcceptedByAccepts(mimeTypes, stored)).toBe(takes);
      expect(await offers({ artifact: IDEA, mimeTypes: [...mimeTypes] })).toEqual(takes ? ["idea as text"] : []);
    }
  });

  it("refuses a choice that does not fit the slot when its id is sent, and takes one that fits -7743", async () => {
    installedFlow = flowWith([anyPdf]);
    const { POST } = await import("@/app/api/context-finalize/route");
    const { planAllocationForGate } = await import("@/lib/artifacts/context-allocation-gate");
    const { token } = await planAllocationForGate(
      { actor, runId: "run-7743", trustedSlotPackageName: AGENT, projectId: undefined,
        assignmentScope: { snapshot: null, durableOrgId: ORG } as never },
      { fresh: true },
    );
    const refOf = async (name: string, entry: unknown) =>
      (await search(readAgentContextSlotsFromOas(flowWith([entry]))[0]!)).find((ref) => ref.artifactId === items[name])!;
    const send = async (ref: Awaited<ReturnType<typeof refOf>>) => {
      const answer = await POST(new Request("http://localhost/api/context-finalize", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          parentRunId: "run-7743", parentPackageName: AGENT, slotId: "voice", selectionMode: "interactive", allocationToken: token,
          userResponse: JSON.stringify({ slotId: "voice", resolutionMode: "accumulate", selectedRefs: [{
            artifactId: ref.artifactId, representationRevisionId: ref.representationRevisionId,
            semanticAssertionId: ref.semanticAssertionId,
          }] }),
        }),
      }));
      return { status: answer.status, body: await answer.json() };
    };
    const written = () => sql(`SELECT artifact_id FROM "${SCHEMA}"."run_context_selections"`).rows.map((row) => row.artifact_id);

    for (const [name, entry] of [["voice as text", VOICE], ["secret as pdf", SECRET]] as const) {
      expect(await send(await refOf(name, entry))).toMatchObject({ status: 422 });
    }
    expect(written()).toEqual([]);
    expect(await send(await refOf("voice as pdf", VOICE))).toMatchObject({ status: 200 });
    expect(written()).toEqual([items["voice as pdf"]]);
  });
});
