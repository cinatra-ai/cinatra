/**
 * cinatra#7661: an install keeps the place it is made for, together with its
 * access. Real rows and the real writers; no registry and no runtime files.
 *
 * DB-gated like the other suites of this tier: pnpm test:install-semantics
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const SCHEMA = "cinatra_test_install_place_7661";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const ORG = "org-7661";
const TEAM = { level: "team", id: "team-7661" } as const;
const PROJECT = { level: "project", id: "project-7661" } as const;
/** The database refuses this co-owner, after the policy and the template are written. */
const REFUSED = "refused-7661";
/** The database refuses this place, after the policy is written. */
const REFUSED_PLACE = { level: "team", id: "refused-place-7661" } as const;

let client: Client;
let access: typeof import("@cinatra-ai/extensions/install-access-contract");
let policies: typeof import("@cinatra-ai/extensions/permissions-store");
let store: typeof import("@cinatra-ai/agents/store");
let approval: typeof import("@cinatra-ai/agents/agent-approval-access");

async function newAgent(over: Record<string, unknown> = {}) {
  const id = randomUUID();
  await store.createAgentTemplate({
    id, name: id, sourceNl: "", compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] },
    packageName: `@example/agent-${id}`, orgId: ORG, ...over,
  } as never);
  return id;
}

const setting = (who: string) => ({
  runListVisibility: [who], runDataVisibility: [who], runExecuteVisibility: [who], allowRunSharing: false,
}) as never;

/** What a run would read: the place, and who may start the agent. */
async function stored(id: string) {
  const { rows } = await client.query(
    `SELECT t.installed_for AS place, t.agent_auth_policy::jsonb->'runExecuteVisibility' AS template,
            p.policy->'runExecuteVisibility' AS policy
       FROM "${SCHEMA}".agent_templates t
       LEFT JOIN "${SCHEMA}".extension_access_policy p ON p.resource_kind = 'agent_template' AND p.resource_id = t.id
      WHERE t.id = $1`,
    [id],
  );
  return rows[0];
}

describe.skipIf(!HAS_DB)("an agent keeps the place it is installed for (cinatra#7661)", () => {
  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = SCHEMA;
    // Read when the auth module loads; nothing here signs or checks anything.
    process.env.BETTER_AUTH_SECRET ??= "install-place-placeholder";
    client = new Client({ connectionString: DB_URL });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.query(`CREATE SCHEMA "${SCHEMA}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(client, buildCreateStoreSchemaQueries(SCHEMA));
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
    await client.query(
      `ALTER TABLE "${SCHEMA}".extension_co_owners ADD CONSTRAINT refused_7661 CHECK (user_id <> '${REFUSED}')`,
    );
    await client.query(
      `ALTER TABLE "${SCHEMA}".agent_templates ADD CONSTRAINT refused_place_7661 CHECK (installed_for->>'id' IS DISTINCT FROM '${REFUSED_PLACE.id}')`,
    );
    access = await import("@cinatra-ai/extensions/install-access-contract");
    policies = await import("@cinatra-ai/extensions/permissions-store");
    store = await import("@cinatra-ai/agents/store");
    approval = await import("@cinatra-ai/agents/agent-approval-access");
  });

  afterAll(async () => {
    await client?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client?.end();
  });

  it.each([
    { level: "organization", id: ORG }, TEAM, PROJECT, { level: "workspace", id: null }, { level: "admin", id: null },
  ] as const)("writes the place with the access, over an earlier one: $level", async (place) => {
    const id = await newAgent({ installedFor: { level: "team", id: "earlier" } });
    await access.setExtensionInstallAccess({
      kind: "agent_template", resourceId: id, policy: setting("workspace"), installedFor: place, installedByUserId: "installer",
    });
    expect(await stored(id)).toEqual({ place, template: ["workspace"], policy: ["workspace"] });
    expect((await store.readAgentTemplateById(id))?.installedFor).toEqual(place);
  });

  it("writes the place an approval chose", async () => {
    const id = await newAgent();
    expect(await approval.applyAgentApprovalAccess({ agentTemplateId: id, target: TEAM, userId: "approver" })).toBeNull();
    expect((await stored(id)).place).toEqual(TEAM);
  });

  it.each([["no place before", undefined], ["another place before", PROJECT]] as const)(
    "a failed write changes neither the place nor the access: %s", async (_name, before) => {
      const id = await newAgent();
      await access.setExtensionInstallAccess({
        kind: "agent_template", resourceId: id, policy: setting("owner"), installedFor: before, installedByUserId: "installer",
      });
      const unchanged = await stored(id);
      expect(unchanged).toEqual({ place: before ?? null, template: ["owner"], policy: ["owner"] });
      await expect(access.setExtensionInstallAccess({
        kind: "agent_template", resourceId: id, policy: setting("workspace"), installedFor: TEAM,
        coOwnerUserIds: [REFUSED], installedByUserId: "installer",
      })).rejects.toMatchObject({ cause: { constraint: "refused_7661" } });
      expect(await stored(id)).toEqual(unchanged);
      // The place itself is refused: the access goes back with it.
      await expect(access.setExtensionInstallAccess({
        kind: "agent_template", resourceId: id, policy: setting("workspace"), installedFor: REFUSED_PLACE, installedByUserId: "installer",
      })).rejects.toMatchObject({ cause: { constraint: "refused_place_7661" } });
      expect(await stored(id)).toEqual(unchanged);
    });

  it("a later change of the access leaves the place", async () => {
    const id = await newAgent({ installedFor: TEAM });
    await policies.writeExtensionAccessPolicy("agent_template", id, setting("workspace"));
    expect(await stored(id)).toEqual({ place: TEAM, template: ["workspace"], policy: ["workspace"] });
  });

  it("an update of the agent changes the place only when it names one", async () => {
    const id = await newAgent({ installedFor: TEAM });
    // A reinstall without a choice hands over the field, as undefined.
    for (const patch of [{ description: "first" }, { description: "second", installedFor: undefined }]) {
      await store.updateAgentTemplate(id, patch);
      expect(await store.readAgentTemplateById(id)).toMatchObject({ description: patch.description, installedFor: TEAM });
      expect((await stored(id)).place).toEqual(TEAM);
    }
    await store.updateAgentTemplate(id, { installedFor: PROJECT });
    expect((await stored(id)).place).toEqual(PROJECT);
    await store.updateAgentTemplate(id, { installedFor: null }); // a failed update puts back "no place"
    expect((await stored(id)).place).toBeNull();
  });

  // The last write of a first install (A), and a reinstall (B) of another
  // process that ends before it, after it, or before it without a place.
  it.each([
    ["B, then A", ["B", "A"], PROJECT],
    ["A, then B", ["A", "B"], PROJECT],
    ["B without a place, then A", ["none", "A"], TEAM],
  ] as const)("the place chosen last stays: %s", async (_name, order, place) => {
    const id = await newAgent();
    const claim = { kind: "organization", orgId: ORG } as const;
    const writes = {
      A: { installedFor: TEAM, keepInstalledFor: true },
      B: { description: "reinstalled", installedFor: PROJECT },
      none: { description: "reinstalled", installedFor: undefined },
    };
    for (const step of order) expect(await store.updateAgentTemplate(id, writes[step], claim)).not.toBeNull();
    expect((await stored(id)).place).toEqual(place);
    expect((await store.readAgentTemplateById(id))?.installedFor).toEqual(place);
  });

  it("the last write of a first install waits for a reinstall under way, and keeps its place", async () => {
    const id = await newAgent();
    const reinstall = new Client({ connectionString: DB_URL });
    await reinstall.connect();
    try {
      await reinstall.query("BEGIN");
      await reinstall.query(`UPDATE "${SCHEMA}".agent_templates SET installed_for = $2 WHERE id = $1`, [id, PROJECT]);
      const written = store.updateAgentTemplate(id, { installedFor: TEAM, keepInstalledFor: true }, { kind: "organization", orgId: ORG });
      // Commit only when the write waits for the row.
      await vi.waitFor(async () => {
        const { rows } = await client.query("SELECT 1 FROM pg_locks WHERE NOT granted AND pg_blocking_pids(pid) @> ARRAY[$1::int]", [
          (reinstall as unknown as { processID: number }).processID,
        ]);
        expect(rows.length).toBeGreaterThan(0);
      }, { timeout: 5_000 });
      await reinstall.query("COMMIT");
      expect((await written)?.installedFor).toEqual(PROJECT);
      expect((await stored(id)).place).toEqual(PROJECT);
    } finally {
      await reinstall.end();
    }
  });
});
