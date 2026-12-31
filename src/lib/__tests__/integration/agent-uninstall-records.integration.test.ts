/**
 * What an uninstall by a platform administrator deletes with an agent that never
 * ran, what it keeps of one that has run, and which run ids a force delete hands
 * over, on a real Postgres: the dispatcher, the agent handler and the stores are
 * the real ones, only the flow runtime's reload call is a stand-in.
 *
 * Runs in the install-semantics tier (pnpm test:install-semantics) with a real
 * SUPABASE_DB_URL; skips itself otherwise.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@cinatra-ai/extension-types";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("../../../../packages/agents/src/wayflow-reload-client", async (original) => ({
  ...(await original<object>()),
  triggerWayflowReload: async () => ({ ok: true, report: { failed: [], mounted: [] } }),
}));

const dbUrl = process.env.SUPABASE_DB_URL ?? "";
const enabled = dbUrl !== "" && !isPlaceholderDbUrl(dbUrl);
const SCHEMA = `cinatra_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const ORG = "org-records";
const admin: Actor = {
  actorType: "human", source: "ui", userId: "admin", orgId: ORG, orgRole: "org_admin", platformRole: "platform_admin",
};

type Agent = { token: string; packageName: string };
/** The records that these cases give an agent; every row names the agent's token. */
type RecordOf = "saved version" | "shared registry entry" | "fork" | "attached context" | "run";

describe.skipIf(!enabled)("the records of an uninstalled agent, on Postgres", () => {
  let db: pg.Client;
  let dataRoot: string;
  let counter = 0;
  const insert = (table: string, row: Record<string, unknown>) =>
    db.query(
      `INSERT INTO "${SCHEMA}"."${table}" (${Object.keys(row).map((c) => `"${c}"`).join(", ")})
       VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(", ")})`,
      Object.values(row),
    );

  beforeAll(async () => {
    dataRoot = mkdtempSync(path.join(tmpdir(), "agent-records-"));
    db = new pg.Client({ connectionString: dbUrl });
    await db.connect();
    vi.stubEnv("SUPABASE_SCHEMA", SCHEMA);
    vi.stubEnv("BETTER_AUTH_SECRET", "x".repeat(32));
    vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", dataRoot);
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    // The foreign keys on an agent are created in such blocks; the replay leaves them out by default.
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA), { additionalHeads: ["DO $$\n"] });
    const { rowCount: keys } = await db.query(
      `SELECT 1 FROM pg_constraint WHERE contype = 'f' AND confdeltype = 'r' AND confrelid = $1::regclass`, [`"${SCHEMA}".agent_templates`],
    );
    if (keys !== 5) throw new Error(`the test schema has ${keys} of the 5 foreign keys on an agent`);
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
    await insert("resource", { id: "some-artifact", org_id: ORG, kind: "blob", substance_key: "x", mime: "text/plain" });
    const { writeSkillsStorageConfig } = await import("@cinatra-ai/skills");
    writeSkillsStorageConfig({ dataPath: path.join(dataRoot, "skills"), storePath: path.join(dataRoot, "skill-store") });
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    const { createAgentExtensionHandler } = await import("@cinatra-ai/agents/extension-handler");
    extensionRegistry.register(createAgentExtensionHandler());
  }, 180_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    // Only this file's schema has foreign keys on the shared tables, so its DROP locks them too, after
    // its own tables. The sign-in file's DELETE on public."user" locks them the other way round, and
    // Postgres would end one of the two (cinatra#9038): here too, the shared tables come first.
    await db.query("BEGIN");
    await db.query(`LOCK TABLE public."user", public."organization", public."team" IN ACCESS EXCLUSIVE MODE`);
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.query("COMMIT");
    delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
    await db.end();
    rmSync(dataRoot, { recursive: true, force: true });
  });

  // As in a server: without a hook an uninstall that deletes fails.
  beforeEach(async () => {
    const { setExtensionDataTeardownHook } = await import("@cinatra-ai/extensions");
    setExtensionDataTeardownHook(() => {});
  });

  /** `asStored`: with a template, as an upload leaves it. Without: an agent that a provider declares. */
  async function agentWith(records: RecordOf[], asStored = true): Promise<Agent> {
    counter += 1;
    const token = `r${counter}x${SCHEMA.slice(-6)}`;
    const packageName = `@acme/${token}-agent`;
    const template_id = `tpl-${token}`;
    if (asStored) {
      await insert("agent_templates", {
        id: template_id, name: template_id, source_nl: "x", compiled_plan: "[]", input_schema: "{}", approval_policy: "{}",
        status: "published", package_name: packageName, package_version: "1.0.0",
      });
      await insert("agent_versions", { id: `ver-${token}`, template_id, version_number: 1, content_hash: "h", snapshot: "{}" });
    }
    if (records.includes("saved version")) {
      await insert("agent_template_versions", {
        id: `saved-${token}`, template_id, version_number: 1, semver: "1.0.0", bump_type: "major", content_hash: "h", snapshot: "{}",
      });
    }
    if (records.includes("shared registry entry")) {
      await insert("agent_registry_entries", {
        id: `entry-${token}`, template_id, version_id: `ver-${token}`, org_id: ORG, published_by: "admin", semver: "1.0.0",
        title: "x", tool_access: "none", risk_level: "low",
      });
      await insert("agent_share_bindings", {
        id: `share-${token}`, registry_entry_id: `entry-${token}`, subject_type: "user", subject_id: "u", granted_by: "admin",
      });
    }
    if (records.includes("fork")) {
      await insert("agent_forks", { id: `fork-${token}`, registry_entry_id: "other", forked_template_id: template_id, forked_by: "admin" });
    }
    if (records.includes("attached context")) {
      await insert("agent_assigned_context", {
        agent_package_name: packageName, slot_id: "slot", artifact_id: "some-artifact", scope_kind: "organization", scope_id: ORG,
        position: 0, created_by: "admin",
      });
    }
    if (records.includes("run")) {
      await insert("agent_runs", { id: `run-${token}`, template_id, status: "completed", input_params: "{}", org_id: ORG, run_by: "admin" });
    }
    const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    await installExtensionManifest(
      {
        id: `iext-${token}`, packageName, kind: "agent", ownerLevel: "organization", ownerId: ORG, organizationId: ORG,
        requiredInProd: false, manifestHash: null, dependencies: [],
        source: {
          type: "verdaccio", registryUrl: "https://registry.example", packageName, version: "1.0.0",
          integrity: `sha512-${"a".repeat(20)}`, resolvedAt: new Date().toISOString(),
        },
      } as Parameters<typeof installExtensionManifest>[0],
      { actor: { source: "worker" }, reason: "integration fixture" },
    );
    return { token, packageName };
  }

  /** Per table, how many rows still name the agent. */
  async function rowsOf({ token }: Agent): Promise<Record<string, number>> {
    const found: Record<string, number> = {};
    for (const table of [
      "agent_templates", "agent_versions", "agent_template_versions", "agent_registry_entries", "agent_share_bindings",
      "agent_forks", "agent_assigned_context", "agent_runs", "installed_extension",
    ]) {
      const { rowCount } = await db.query(`SELECT 1 FROM "${SCHEMA}"."${table}" x WHERE strpos(x::text, $1) > 0`, [token]);
      if (rowCount) found[table] = rowCount;
    }
    return found;
  }

  /** `work` while the database refuses every DELETE on `table`, also one that finds no row. */
  async function whileRefused<T>(table: string, work: () => Promise<T>): Promise<T> {
    await db.query(`CREATE FUNCTION "${SCHEMA}".refuse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'refused by the test'; END $$`);
    await db.query(`CREATE TRIGGER refuse BEFORE DELETE ON "${SCHEMA}"."${table}" FOR EACH STATEMENT EXECUTE FUNCTION "${SCHEMA}".refuse()`);
    try {
      return await work();
    } finally {
      await db.query(`DROP FUNCTION "${SCHEMA}".refuse() CASCADE`);
    }
  }

  async function uninstall({ packageName }: Agent): Promise<string> {
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    return extensionRegistry
      .uninstall("agent", { registryUrl: "", packageName, version: "1.0.0" }, admin)
      .then(() => "uninstalled", (error: Error) => String(error.cause ?? error));
  }

  it.each(["saved version", "shared registry entry", "fork", "attached context"] as const)(
    "an uninstall deletes the agent with its %s",
    async (record) => {
      const agent = await agentWith([record]);
      expect(await uninstall(agent)).toBe("uninstalled");
      expect(await rowsOf(agent)).toEqual({});
    },
  );

  it("context attached to an agent without a template is deleted too", async () => {
    const agent = await agentWith(["attached context"], false);
    expect(await uninstall(agent)).toBe("uninstalled");
    expect(await rowsOf(agent)).toEqual({});
  });

  it("the saved version, registry entry, sharing, fork and attached context of another agent stay", async () => {
    const all: RecordOf[] = ["saved version", "shared registry entry", "fork", "attached context"];
    const other = await agentWith(all);
    const before = await rowsOf(other);
    const agent = await agentWith(all);
    expect(await uninstall(agent)).toBe("uninstalled");
    expect(await rowsOf(other)).toEqual(before);
  });

  // red-first-pin: when the database refuses to delete the agent
  it("when the database refuses to delete the agent, its versions, registry entry, sharing, fork and attached context stay", async () => {
    const agent = await agentWith(["saved version", "shared registry entry", "fork", "attached context"]);
    const before = await rowsOf(agent);
    await db.query(`CREATE FUNCTION "${SCHEMA}".refuse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'refused by the test'; END $$`);
    await db.query(`CREATE TRIGGER refuse BEFORE DELETE ON "${SCHEMA}".agent_templates FOR EACH ROW EXECUTE FUNCTION "${SCHEMA}".refuse()`);
    const outcome = await uninstall(agent);
    await db.query(`DROP FUNCTION "${SCHEMA}".refuse() CASCADE`);
    expect(outcome).toContain("refused by the test");
    expect(await rowsOf(agent)).toEqual(before);
  });

  it("when the attached context cannot be deleted, the agent and its folder are gone, and a second uninstall deletes the context and a folder that is there again", async () => {
    const agent = await agentWith(["attached context"]);
    const folder = path.join(dataRoot, ".agent-mount", agent.packageName.slice(1));
    mkdirSync(folder, { recursive: true });
    const outcome = await whileRefused("agent_assigned_context", () => uninstall(agent));
    expect(outcome).toContain("refused by the test");
    expect(await rowsOf(agent)).toEqual({ agent_assigned_context: 1, installed_extension: 1 });
    expect(existsSync(folder)).toBe(false);
    // A server start can do so while the install record is active.
    mkdirSync(folder, { recursive: true });
    expect(await uninstall(agent)).toBe("uninstalled");
    expect(existsSync(folder)).toBe(false);
    expect(await rowsOf(agent)).toEqual({});
  });

  // red-first-pin: an agent that has run is archived
  it("an agent that has run is archived and keeps its saved version, shared registry entry, attached context and run", async () => {
    const agent = await agentWith(["saved version", "shared registry entry", "attached context", "run"]);
    const before = await rowsOf(agent);
    expect(await uninstall(agent)).toBe("uninstalled");
    expect(await rowsOf(agent)).toEqual(before);
    const { rows } = await db.query(`SELECT status FROM "${SCHEMA}".installed_extension WHERE package_name = $1`, [agent.packageName]);
    expect(rows).toEqual([{ status: "archived" }]);
  });

  // red-first-pin: refuses to delete from agent_assigned_context
  // red-first-pin: refuses to delete from agent_share_bindings
  it.each(["agent_assigned_context", "agent_share_bindings"])(
    "a force delete hands over the ids of the deleted runs, also when the database refuses to delete from %s",
    async (table) => {
      const agent = await agentWith(["saved version", "shared registry entry", "fork", "attached context", "run"]);
      const { extensionRegistry, setExtensionDataTeardownHook } = await import("@cinatra-ai/extensions");
      const handedOver: unknown[] = [];
      setExtensionDataTeardownHook((_name, context) => void handedOver.push(context?.runIds));
      try {
        await whileRefused(table, () =>
          extensionRegistry.forceDelete("agent", { registryUrl: "", packageName: agent.packageName, version: "1.0.0" }, admin),
        );
      } finally {
        setExtensionDataTeardownHook(null);
      }
      expect(handedOver).toEqual([[`run-${agent.token}`]]);
      expect(await rowsOf(agent)).toEqual({ agent_assigned_context: 1, agent_share_bindings: 1 });
    },
  );
});
