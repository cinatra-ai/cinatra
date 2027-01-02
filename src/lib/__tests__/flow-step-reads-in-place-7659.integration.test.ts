/**
 * A FLOW STEP READS THE ROWS OF THE RUN'S OWN TEAM AND PROJECT BY THEIR IDENTITY, on a real database
 * (cinatra#7659): `objects_read { type, identity }`, and `objects_save { ifAbsent: true }`, which answers the
 * record that is there.
 *
 * Real: the tool route, the scoped tools and their objects port, the object handlers, the reading rule and the
 * store. Doubles: the run and its bound step, the sign-in tables behind the person, and the declaration of the
 * agent. All names are made up.
 */
import { createHmac } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const h = vi.hoisted(() => ({
  AGENT: "@example-org/example-agent",
  ARTIFACTS: "@example-org/example-artifacts",
  run: {} as Record<string, unknown>,
  source: {
    contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
    sourceSha256: "b".repeat(64), executedSourceSha256: "c".repeat(64), declarationSourceSha256: "d".repeat(64),
  },
}));
/** The scratch schema of this suite, never the one of the environment; set before the modules load. */
const SCHEMA = vi.hoisted(() => (process.env.SUPABASE_SCHEMA = "cinatra_test_flow_step_reads_7659"));
const TYPE = `${h.ARTIFACTS}:entry`;

vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: () => {} }));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: async () => {} }));
vi.mock("@/lib/authz/test-agent-run", async (importOriginal) => ({
  ...(await importOriginal<object>()), isTestAgentRun: async () => false,
}));
vi.mock("@/lib/org-write/run-authority-mint", () => ({ mintRunWriteAuthorityForMcp: async () => ({}) }));
vi.mock("@cinatra-ai/a2a", () => ({ resolveLatestWayflowGateTaskId: async () => null }));
vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: async () => true,
  readAgentRunById: async () => h.run,
  readAgentRunByContextId: async () => h.run,
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  verifyRunExecutedSource: async () => h.source,
  isRunExecutedSourceCurrent: async () => true,
  readRunStepToolPolicy: async () => ({ source: "bound" }),
  readCurrentRunStepToolPolicy: async () => ({ source: "bound" }),
  readTrustedOptionalModelStep: () => false,
  assertRunStepToolAllowed: () => ({ kind: "undeclared" }),
  RunStepToolPolicyRefusal: class extends Error {},
}));
// The person is in both teams and in both projects; the run stands in one place.
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async () => ({
    principalType: "HumanUser", principalId: "person-1", organizationId: "org-1", orgRole: "member", platformRole: "member",
    authSource: "a2a", policyVersion: "current", teamIds: ["team-a", "team-b"], projectIds: ["project-a", "project-b"],
    projectGrants: ["project-a", "project-b"].map((projectId) => ({ projectId, effectiveRole: "read", accessSource: "user_grant" })),
  }),
  resolveRunOwnerMembershipOrgRole: async () => "member",
}));
vi.mock("@/lib/extension-run-package", () => ({
  resolveRunExtensionContext: async () => ({
    packageName: h.AGENT, packageVersion: "1.0.0",
    cinatra: {
      apiVersion: "cinatra.ai/v1", kind: "agent",
      dependencies: [{ packageName: h.ARTIFACTS, kind: "artifact", edgeType: "runtime", requirement: "required",
        versionConstraint: { kind: "semver-range", range: "^1.0.0" } }],
    },
  }),
}));
vi.mock("@/lib/objects/artifact-claim-store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readArtifactTypeClaimsForOrg: () => [{ id: "claim-1", scope: "platform", objectTypeId: `${h.ARTIFACTS}:entry`,
    claimKind: "dedicated", status: "active", extensionPackage: h.ARTIFACTS, extensionVersion: "1.0.0", generation: 1 }],
}));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: async () => (await import("@cinatra-ai/objects/mcp-handlers")).createObjectsPrimitiveHandlers(),
}));

const connectionString = process.env.SUPABASE_DB_URL ?? "";
const hasDb = connectionString !== "" && !isPlaceholderDbUrl(connectionString);
if (!hasDb && process.env.CINATRA_EXTENSION_TABLES_REALDB === "1") {
  throw new Error("this tier needs a real database: set SUPABASE_DB_URL");
}

const ORG = "org-1";
/** key, owner level, owner, visibility, project */
const ROWS = [
  ["of team a", "team", "team-a", "team", null],
  ["of team b", "team", "team-b", "team", null],
  ["of project a", "organization", ORG, "private", "project-a"],
  ["of project b", "organization", ORG, "private", "project-b"],
] as const;
const PLACE = {
  "team a": [{ tier: "team", id: "team-a" }, { tier: "organization", id: ORG }],
  "project a": [{ tier: "project", id: "project-a" }, { tier: "organization", id: ORG }],
  "the organization": [{ tier: "organization", id: ORG }],
};

describe.skipIf(!hasDb)("a flow step reads by identity in the place of its run (real DB)", () => {
  const db = new Client({ connectionString });
  const ids: Record<string, string> = {};
  let POST: (request: Request) => Promise<Response>;

  /** One signed call of the step to the real route, by a run that stands at `place`. */
  async function call(place: keyof typeof PLACE, tool: string, input: unknown) {
    h.run = { id: "run-1", orgId: ORG, runBy: "person-1", templateId: "template-1", packageVersion: "1.0.0", oboCeiling: PLACE[place] };
    const { contextId, stepId, executionAttemptId, sourceSha256, executedSourceSha256, declarationSourceSha256 } = h.source;
    const expiry = Math.floor(Date.now() / 1000) + 300;
    const proof = ["s2", contextId, stepId, executionAttemptId, sourceSha256, executedSourceSha256, declarationSourceSha256, expiry].join("\n");
    const response = await POST(new Request("http://localhost:3000/api/agents/passthrough", {
      method: "POST",
      headers: {
        "content-type": "application/json", "x-cinatra-a2a-context-id": contextId, "x-cinatra-step-node": stepId,
        "x-cinatra-execution-attempt": executionAttemptId,
        "x-cinatra-step-attestation": `s2:${expiry}:${createHmac("sha256", "test-only").update(proof).digest("hex")}`,
        "x-cinatra-raw-source": sourceSha256, "x-cinatra-executed-source": executedSourceSha256,
        "x-cinatra-declaration-source": declarationSourceSha256,
      },
      body: JSON.stringify({ tool, input, agent_run_id: "run-1" }),
    }));
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }
  const read = (place: keyof typeof PLACE, key: string) => call(place, "objects_read", { type: TYPE, identity: { key } });
  const saveIfAbsent = (place: keyof typeof PLACE, key: string) =>
    call(place, "objects_save", { typeHint: TYPE, rawData: { key, text: "new" }, ifAbsent: true });

  beforeAll(async () => {
    const { postgresSchema } = await import("@/lib/postgres-config");
    if (postgresSchema !== SCHEMA) throw new Error(`this suite drops ${SCHEMA}, but the tools would use ${postgresSchema}`);
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", "test-only");
    (globalThis as Record<string, unknown>).__cinatraPostgresSchemaInitialized = true;
    await db.connect();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));
    const { z } = await import("zod");
    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    objectTypeRegistry.register({
      type: TYPE, category: "record", schema: z.object({ key: z.string(), text: z.string() }),
      identityKey: (data: Record<string, unknown>) => (typeof data.key === "string" ? data.key : null),
      lifecycle: { sources: ["agent"], mutableBy: ["agent"] },
      renderers: { listRow: () => null, card: () => null, detail: () => null },
    } as never);
    const { objectIdForIdentity } = await import("@cinatra-ai/objects/mcp-handlers");
    for (const [key, level, owner, visibility, project] of ROWS) {
      ids[key] = objectIdForIdentity(TYPE, { key }, ORG)!;
      await db.query(
        `INSERT INTO "${SCHEMA}".objects (id, type, data, org_id, owner_level, owner_id, visibility, project_id, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1)`,
        [ids[key], TYPE, JSON.stringify({ key, text: "there" }), ORG, level, owner, visibility, project],
      );
    }
    ({ POST } = (await import("@/app/api/agents/passthrough/route")) as never);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`).catch(() => {});
    await db.end().catch(() => {});
  });

  it.each([["team a", "of team a"], ["project a", "of project a"]] as const)(
    "a run of %s reads the row %s, and a save only if it is absent answers that row", async (place, key) => {
      expect(await read(place, key)).toMatchObject({ status: 200, body: { objectId: ids[key], data: { key, text: "there" } } });
      expect(await saveIfAbsent(place, key)).toMatchObject({ status: 200, body: { objectId: ids[key] } });
    },
  );

  it.each([
    ["team a", "of team b"], ["team a", "of project a"],
    ["project a", "of project b"], ["project a", "of team a"],
    ["the organization", "of team a"], ["the organization", "of project a"],
  ] as const)("a run of %s does not read the row %s, which its person may see", async (place, key) => {
    const asked = await read(place, key);
    expect(asked).toMatchObject({ status: 403, body: { error: expect.stringContaining("with this identity can be read in this organisation") } });
    const saved = await saveIfAbsent(place, key);
    expect(saved.status).toBe(500);
    for (const { body } of [asked, saved]) expect(Object.keys(body)).toEqual(["error"]);
  });

  it("none of these calls changed a stored row", async () => {
    const { rows } = await db.query(`SELECT data->>'key' AS key, data->>'text' AS text, version FROM "${SCHEMA}".objects ORDER BY 1`);
    expect(rows).toEqual(ROWS.map(([key]) => ({ key, text: "there", version: 1 })).sort((a, b) => (a.key < b.key ? -1 : 1)));
  });
});
