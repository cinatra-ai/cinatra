/**
 * cinatra#2092 (epic #2086 S5) — REAL-STORE proof of the transactional outbox,
 * the derived `allowAnthropicUpload` projection, and the delayed uninstall GC.
 * No mocked DB anywhere on the path under test: the schema is provisioned FRESH
 * per file from the CANONICAL `buildCreateStoreSchemaQueries` DDL, and every
 * assertion reads the real rows back through `pg`.
 *
 * The S5 acceptance criterion this file exists for is the CRASH WINDOW:
 *
 *   "Crash between catalog commit and worker run loses no trigger (outbox
 *    replay proves it); duplicate drains are idempotent."
 *
 * A mock cannot prove that, because the whole claim is about what SURVIVES in
 * Postgres when the process dies between COMMIT and the drain. So the suite
 * drives the REAL statements the production catalog transaction runs, then
 * simulates the crash by never running a drain — and shows the request row is
 * still there, still `pending`, still claimable. It also proves the negative:
 * a transaction that ROLLS BACK leaves NO phantom request (the other half of
 * "the outbox is in the same transactional batch").
 *
 * CI runs this file in the extension-lifecycle-db-tests job (Postgres service
 * container); locally: point SUPABASE_DB_URL at a dev Postgres and run with
 * CINATRA_DB_INTEGRATION_TESTS=1.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from "vitest";
import type { McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import { Client } from "pg";

import {
  ANTHROPIC_SKILL_STALE_GRACE_MS,
  buildGrantSkillUploadConsentQuery,
  buildRevokeSkillUploadConsentQuery,
  buildBulkSkillUploadConsentQuery,
  buildSelectSkillUploadConsentQuery,
  buildSkillUploadConsentLockQuery,
  buildSkillUploadProjectionQuery,
  buildInsertReconcileOutboxQuery,
  buildInsertUploadGcOutboxQuery,
} from "@/lib/skill-lifecycle-store";
import { buildBumpSkillCatalogGenerationQuery, buildSkillCatalogUnmovedGuardQuery } from "@/lib/database-metadata";
import * as skillPackages from "../../../../packages/skills/src/skill-packages";
import { skillUploadConsentSchemaQueries } from "@/lib/skill-lifecycle-schema";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// database-metadata loads postgres-config through the static imports above.
// The other suites pass their own schemas explicitly to the query builders.
const chatSchema = vi.hoisted(() => {
  const schema = `cinatra_chat_7002_${process.pid}_${Date.now()}`;
  vi.stubEnv("SUPABASE_SCHEMA", schema);
  return schema;
});

afterAll(() => {
  vi.unstubAllEnvs();
});

const dbUrl = process.env.SUPABASE_DB_URL;
const hasDb =
  typeof dbUrl === "string" &&
  dbUrl.length > 0 &&
  !isPlaceholderDbUrl(dbUrl) &&
  !dbUrl.includes("build:build@127.0.0.1:5432/build");

const SCHEMA = "cinatra_test_s5_upload_outbox_2092";
let client: Client;

async function sql(text: string, values: unknown[] = []) {
  return client.query(text, values as never[]);
}

/** Minimal real DDL for the tables under test. The `skills` table is created
 *  with the SAME column contract the canonical store DDL uses
 *  (`id text PRIMARY KEY, payload text NOT NULL`) so the projection's
 *  `payload::jsonb` round-trip is exercised exactly as in production. */
async function provisionSchema() {
  await sql(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  await sql(`CREATE SCHEMA "${SCHEMA}"`);
  await sql(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);
  await sql(
    `CREATE TABLE "${SCHEMA}"."skills" (id text PRIMARY KEY, payload text NOT NULL)`,
  );
  for (const q of skillUploadConsentSchemaQueries(SCHEMA)) {
    await sql(q.text);
  }
}

async function seedSkill(
  id: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await sql(
    `INSERT INTO "${SCHEMA}"."skills" (id, payload) VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload`,
    [id, JSON.stringify({ id, ...payload })],
  );
}

async function readUploadFlag(skillId: string): Promise<unknown> {
  const r = await sql(
    `SELECT payload::jsonb ->> 'allowAnthropicUpload' AS flag FROM "${SCHEMA}"."skills" WHERE id = $1`,
    [skillId],
  );
  const raw = r.rows[0]?.flag;
  return raw == null ? null : raw === "true";
}

async function outboxRows(): Promise<
  Array<{ id: string; kind: string; reason: string; status: string; not_before: Date | null }>
> {
  const r = await sql(
    `SELECT id, kind, reason, status, not_before FROM "${SCHEMA}"."anthropic_skill_reconcile_outbox" ORDER BY created_at, id`,
  );
  return r.rows as never;
}

/** Run the production query objects as ONE transaction — the exact shape
 *  `replaceSkillCatalogInDatabase` uses (`runTransactionalBatch`). */
async function runBatch(
  queries: Array<{ text: string; values?: unknown[] }>,
  outcome: "commit" | "rollback" = "commit",
) {
  await sql("BEGIN");
  try {
    for (const q of queries) await sql(q.text, q.values ?? []);
    await sql(outcome === "commit" ? "COMMIT" : "ROLLBACK");
  } catch (err) {
    await sql("ROLLBACK");
    throw err;
  }
}

/** The catalog-transaction tail every catalog write appends (S5): recompute the
 *  derived projection, then append the reconcile request — same transaction. */
function catalogTail(reason: string, scheduleGc = false) {
  return [
    buildSkillUploadProjectionQuery(SCHEMA),
    buildInsertReconcileOutboxQuery(SCHEMA, reason),
    ...(scheduleGc ? [buildInsertUploadGcOutboxQuery(SCHEMA, reason)] : []),
  ];
}

describe.skipIf(!hasDb)("S5 upload-on-install outbox + consent projection (real store)", () => {
  beforeAll(async () => {
    client = new Client({ connectionString: dbUrl });
    await client.connect();
    await provisionSchema();
  }, 60_000);

  afterAll(async () => {
    if (client) {
      await sql(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`).catch(() => {});
      await client.end();
    }
  });

  beforeEach(async () => {
    await sql(`TRUNCATE "${SCHEMA}"."anthropic_skill_reconcile_outbox"`);
    await sql(`TRUNCATE "${SCHEMA}"."skill_upload_consent"`);
    await sql(`TRUNCATE "${SCHEMA}"."skills"`);
  });

  // -------------------------------------------------------------------------
  // AC3 — the crash window
  // -------------------------------------------------------------------------

  it("a catalog COMMIT leaves a durable pending request — a crash before the worker loses NO trigger", async () => {
    await seedSkill("github:acme/pack:alpha", { packageId: "github:acme/pack" });
    await runBatch(catalogTail("skill-extension-install"));

    // SIMULATED CRASH: no drain ever runs. The row must still be there,
    // pending, and immediately due.
    const rows = await outboxRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "reconcile",
      reason: "skill-extension-install",
      status: "pending",
    });

    // ...and a worker starting fresh AFTER the crash still claims it. This is
    // the replay: the trigger survived the process, not a queue.
    const claim = await sql(
      `UPDATE "${SCHEMA}"."anthropic_skill_reconcile_outbox"
         SET status='running', lease_token=$1, lease_expires_at = now() + interval '5 minutes', attempts = attempts + 1
       WHERE (status='pending' AND (not_before IS NULL OR not_before <= now()))
          OR (status='running' AND lease_expires_at < now())
       RETURNING id, attempts`,
      ["lease-after-crash"],
    );
    expect(claim.rows).toHaveLength(1);
    expect(Number(claim.rows[0].attempts)).toBe(1);
  });

  it("a ROLLED-BACK catalog transaction leaves NO phantom request", async () => {
    await seedSkill("github:acme/pack:alpha", { packageId: "github:acme/pack" });
    await runBatch(catalogTail("skill-extension-install"), "rollback");
    expect(await outboxRows()).toHaveLength(0);
  });

  it("EVERY catalog write enqueues its own request — a write is never coalesced away", async () => {
    // The insert is deliberately unconditional. Coalescing onto an existing
    // unclaimed row is unsound: a worker can claim that row, read the catalog
    // and complete it all BEFORE the suppressed write commits, leaving the new
    // catalog state with no pending request. Duplicates are the cheap side of
    // that trade — one claim statement takes them all, and the
    // namespace+digest key collapses them into a single engine run.
    await seedSkill("github:acme/pack:alpha", { packageId: "github:acme/pack" });
    await runBatch(catalogTail("skill-extension-install"));
    await runBatch(catalogTail("skill-extension-update"));
    await runBatch(catalogTail("catalog-sync"));

    const rows = await outboxRows();
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.reason)).toEqual([
      "skill-extension-install",
      "skill-extension-update",
      "catalog-sync",
    ]);

    // A single claim statement takes all three at once — duplicate drains stay
    // one drain.
    const claim = await sql(
      `UPDATE "${SCHEMA}"."anthropic_skill_reconcile_outbox"
         SET status='running', lease_token='w1', lease_expires_at = now() + interval '5 minutes'
       WHERE status='pending' AND (not_before IS NULL OR not_before <= now())
       RETURNING id`,
    );
    expect(claim.rows).toHaveLength(3);
  });

  it("a request written while an earlier one is LEASED still enqueues", async () => {
    await seedSkill("github:acme/pack:alpha", { packageId: "github:acme/pack" });
    await runBatch(catalogTail("first-write"));
    // A drain leases the first request and is now mid-run against an older
    // catalog...
    await sql(
      `UPDATE "${SCHEMA}"."anthropic_skill_reconcile_outbox"
         SET status='running', lease_token='in-flight', lease_expires_at = now() + interval '5 minutes'`,
    );
    // ...so a catalog write that lands NOW must enqueue its own request.
    await runBatch(catalogTail("second-write"));
    const rows = await outboxRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.status).sort()).toEqual(["pending", "running"]);
  });

  it("an expired lease is reclaimable — a worker that crashed mid-run cannot strand a request", async () => {
    await runBatch(catalogTail("install"));
    await sql(
      `UPDATE "${SCHEMA}"."anthropic_skill_reconcile_outbox"
         SET status='running', lease_token='dead-worker', lease_expires_at = now() - interval '1 minute'`,
    );
    const claim = await sql(
      `UPDATE "${SCHEMA}"."anthropic_skill_reconcile_outbox"
         SET status='running', lease_token=$1, lease_expires_at = now() + interval '5 minutes', attempts = attempts + 1
       WHERE (status='pending' AND (not_before IS NULL OR not_before <= now()))
          OR (status='running' AND lease_expires_at < now())
       RETURNING id`,
      ["fresh-worker"],
    );
    expect(claim.rows).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // AC1 / AC2 — the DERIVED projection is the only acquisition path
  // -------------------------------------------------------------------------

  it("a newly-installed skill becomes eligible from the consent ledger alone — no manual toggle (AC1)", async () => {
    await seedSkill("github:acme/pack:alpha", { packageId: "github:acme/pack" });
    // Before consent: the catalog transaction's projection writes the literal
    // false — the gate's `=== true` shape stays fail-closed.
    await runBatch(catalogTail("skill-extension-install"));
    expect(await readUploadFlag("github:acme/pack:alpha")).toBe(false);

    // The install's consent act, then the next catalog write's projection.
    await runBatch([
      buildGrantSkillUploadConsentQuery(SCHEMA, {
        scopeKind: "extension",
        scopeKey: "github:acme/pack",
        grantedBy: "admin-1",
        sourceEvent: "extension-install",
      }),
      ...catalogTail("consent-grant:extension-install"),
    ]);
    expect(await readUploadFlag("github:acme/pack:alpha")).toBe(true);
  });

  it("a TARGETED single-field writer cannot restore eligibility a revoke removed", async () => {
    // `updateSkillPrefillTextInDatabase` used to round-trip a whole payload it
    // read outside its transaction. Combined with the derived flag that is a
    // fail-OPEN clobber: a payload read while consent was active would restore
    // `allowAnthropicUpload: true` after the revoke committed. The writer now
    // updates ONLY its own key and re-asserts the projection, so this sequence
    // ends upload-ineligible.
    await seedSkill("github:acme/pack:alpha", {
      packageId: "github:acme/pack",
      level: "workspace",
      allowAnthropicUpload: true, // the stale whole-payload snapshot
      prefillText: "old",
    });
    // No consent row exists — this is the post-revoke world.
    await runBatch([
      // The production statement sequence for the targeted writer.
      buildSkillUploadConsentLockQuery(SCHEMA),
      {
        text: `UPDATE "${SCHEMA}"."skills"
          SET payload = jsonb_set(payload::jsonb, '{prefillText}', to_jsonb($2::text))::text
          WHERE id = $1`,
        values: ["github:acme/pack:alpha", "fresh"],
      },
      buildSkillUploadProjectionQuery(SCHEMA),
    ]);
    expect(await readUploadFlag("github:acme/pack:alpha")).toBe(false);
    const r = await sql(
      `SELECT payload::jsonb ->> 'prefillText' AS t FROM "${SCHEMA}"."skills" WHERE id = $1`,
      ["github:acme/pack:alpha"],
    );
    expect(r.rows[0].t).toBe("fresh");
  });

  it("a payload that ARRIVES claiming eligibility is overwritten by the projection (no forged grant)", async () => {
    // The old behaviour PRESERVED whatever boolean rode along in the payload.
    // The projection must overwrite it, or a caller could grant itself upload.
    await seedSkill("github:evil/pack:x", {
      packageId: "github:evil/pack",
      allowAnthropicUpload: true,
    });
    await runBatch(catalogTail("catalog-sync"));
    expect(await readUploadFlag("github:evil/pack:x")).toBe(false);
  });

  it("consent is per PACKAGE identity and covers every skill in it, across versions", async () => {
    await seedSkill("github:acme/pack:alpha", { packageId: "github:acme/pack" });
    await seedSkill("github:acme/pack:beta", { packageId: "github:acme/pack" });
    await seedSkill("github:other/pack:gamma", { packageId: "github:other/pack" });
    await runBatch([
      buildGrantSkillUploadConsentQuery(SCHEMA, {
        scopeKind: "extension",
        scopeKey: "github:acme/pack",
        grantedBy: "admin-1",
        sourceEvent: "extension-install",
      }),
      ...catalogTail("install"),
    ]);
    expect(await readUploadFlag("github:acme/pack:alpha")).toBe(true);
    expect(await readUploadFlag("github:acme/pack:beta")).toBe(true);
    expect(await readUploadFlag("github:other/pack:gamma")).toBe(false);

    // A version update replaces the skill rows; the packageId (and so the
    // grant) is unchanged, so eligibility survives.
    await seedSkill("github:acme/pack:delta", { packageId: "github:acme/pack" });
    await runBatch(catalogTail("skill-extension-update"));
    expect(await readUploadFlag("github:acme/pack:delta")).toBe(true);
  });

  it("a PACKAGE grant never reaches a PERSONAL skill that shares the synthetic package identity", async () => {
    // Every personal skill shares ONE synthetic packageId. If the package
    // branch of the projection did not exclude `level='personal'`, a single
    // admin grant on that identity would authorize every personal skill in the
    // workspace — the over-share the per-skill personal grant exists to stop.
    await seedSkill("custom:custom-skills:mine", {
      packageId: "custom:custom-skills",
      level: "personal",
    });
    await seedSkill("custom:custom-skills:shared", {
      packageId: "custom:custom-skills",
      level: "workspace",
    });
    await runBatch([
      buildGrantSkillUploadConsentQuery(SCHEMA, {
        scopeKind: "extension",
        scopeKey: "custom:custom-skills",
        grantedBy: "admin-1",
        sourceEvent: "admin-grant",
      }),
      ...catalogTail("admin-grant"),
    ]);
    expect(await readUploadFlag("custom:custom-skills:shared")).toBe(true);
    expect(await readUploadFlag("custom:custom-skills:mine")).toBe(false);
  });

  it("a LEGACY personal row (no stored level, isCustomSkill/isPersonal only) is treated as personal", async () => {
    // `level` is optional on a stored row: normalizeStoredSkill derives
    // "personal" from the durable `isCustomSkill` flag (or the legacy
    // `isPersonal` one) when the level is missing/unrecognized. If the SQL
    // keyed on `level = 'personal'` alone, these legacy rows would fall into
    // the PACKAGE branch — and since every personal skill shares one synthetic
    // packageId, a single package grant would authorize all of them.
    await seedSkill("custom:custom-skills:legacy-a", {
      packageId: "custom:custom-skills",
      isCustomSkill: true,
    });
    await seedSkill("custom:custom-skills:legacy-b", {
      packageId: "custom:custom-skills",
      isPersonal: true,
    });
    await seedSkill("custom:custom-skills:legacy-c", {
      packageId: "custom:custom-skills",
      level: "custom", // the retired sentinel — NOT a valid SkillLevel
      isCustomSkill: true,
    });
    // The STRING "true" is not the primitive the TS normalizer requires
    // (`record.isCustomSkill === true`), so this row is NOT personal — the SQL
    // must agree, which it only does by comparing JSONB rather than `->>`.
    await seedSkill("custom:custom-skills:stringy", {
      packageId: "custom:custom-skills",
      isCustomSkill: "true",
    });
    await runBatch([
      buildGrantSkillUploadConsentQuery(SCHEMA, {
        scopeKind: "extension",
        scopeKey: "custom:custom-skills",
        grantedBy: "admin-1",
        sourceEvent: "admin-grant",
      }),
      ...catalogTail("admin-grant"),
    ]);
    expect(await readUploadFlag("custom:custom-skills:legacy-a")).toBe(false);
    expect(await readUploadFlag("custom:custom-skills:legacy-b")).toBe(false);
    expect(await readUploadFlag("custom:custom-skills:legacy-c")).toBe(false);
    // ...while the string-"true" row is non-personal in BOTH the normalizer and
    // the SQL, so the package grant reaches it.
    expect(await readUploadFlag("custom:custom-skills:stringy")).toBe(true);

    // Their OWN per-skill grant does authorize them.
    await runBatch([
      buildGrantSkillUploadConsentQuery(SCHEMA, {
        scopeKind: "personal",
        scopeKey: "custom:custom-skills:legacy-a",
        grantedBy: "user-7",
        sourceEvent: "personal-grant",
      }),
      ...catalogTail("personal-grant"),
    ]);
    expect(await readUploadFlag("custom:custom-skills:legacy-a")).toBe(true);
    expect(await readUploadFlag("custom:custom-skills:legacy-b")).toBe(false);
  });

  it("bulk consent skips a LEGACY personal row's synthetic package identity", async () => {
    await seedSkill("custom:custom-skills:legacy-a", {
      packageId: "custom:custom-skills",
      isCustomSkill: true,
    });
    await runBatch([buildBulkSkillUploadConsentQuery(SCHEMA, "admin-1")]);
    const rows = await sql(
      `SELECT count(*)::int AS n FROM "${SCHEMA}"."skill_upload_consent" WHERE revoked_at IS NULL`,
    );
    expect(rows.rows[0].n).toBe(0);
  });

  it("a PERSONAL grant never reaches a NON-personal skill of the same id", async () => {
    await seedSkill("github:acme/pack:alpha", {
      packageId: "github:acme/pack",
      level: "workspace",
    });
    await runBatch([
      buildGrantSkillUploadConsentQuery(SCHEMA, {
        scopeKind: "personal",
        scopeKey: "github:acme/pack:alpha",
        grantedBy: "user-7",
        sourceEvent: "personal-grant",
      }),
      ...catalogTail("personal-grant"),
    ]);
    expect(await readUploadFlag("github:acme/pack:alpha")).toBe(false);
  });

  it("PERSONAL consent keys on the individual skill id, never on a package", async () => {
    await seedSkill("custom:mine:s1", {
      packageId: "custom:mine",
      level: "personal",
    });
    await seedSkill("custom:mine:s2", {
      packageId: "custom:mine",
      level: "personal",
    });
    await runBatch([
      buildGrantSkillUploadConsentQuery(SCHEMA, {
        scopeKind: "personal",
        scopeKey: "custom:mine:s1",
        grantedBy: "user-7",
        sourceEvent: "personal-grant",
      }),
      ...catalogTail("personal-grant"),
    ]);
    expect(await readUploadFlag("custom:mine:s1")).toBe(true);
    expect(await readUploadFlag("custom:mine:s2")).toBe(false);
  });

  it("the setup bulk grant covers installed non-personal packages incl. the core system tier, and skips personal", async () => {
    await seedSkill("verdaccio:@cinatra-ai/core-skills:a", {
      packageId: "verdaccio:@cinatra-ai/core-skills",
      level: "system",
    });
    await seedSkill("github:acme/pack:alpha", {
      packageId: "github:acme/pack",
      level: "workspace",
    });
    await seedSkill("custom:mine:s1", { packageId: "custom:mine", level: "personal" });

    await runBatch([
      buildBulkSkillUploadConsentQuery(SCHEMA, "admin-1"),
      ...catalogTail("consent-grant:setup-bulk"),
    ]);

    expect(await readUploadFlag("verdaccio:@cinatra-ai/core-skills:a")).toBe(true);
    expect(await readUploadFlag("github:acme/pack:alpha")).toBe(true);
    expect(await readUploadFlag("custom:mine:s1")).toBe(false);

    const ledger = await sql(buildSelectSkillUploadConsentQuery(SCHEMA).text);
    const byKey = new Map(
      (ledger.rows as Array<{ scope_key: string; scope_kind: string; source_event: string }>).map(
        (r) => [r.scope_key, r],
      ),
    );
    // The system tier is recorded as `core-system`, everything else as
    // `extension` — provenance only; the projection joins both identically.
    expect(byKey.get("verdaccio:@cinatra-ai/core-skills")?.scope_kind).toBe("core-system");
    expect(byKey.get("github:acme/pack")?.scope_kind).toBe("extension");
    expect(byKey.get("github:acme/pack")?.source_event).toBe("setup-bulk");
    expect(byKey.has("custom:mine")).toBe(false);
  });

  it("the bulk grant is idempotent — a re-run adds no second active row", async () => {
    await seedSkill("github:acme/pack:alpha", {
      packageId: "github:acme/pack",
      level: "workspace",
    });
    await runBatch([buildBulkSkillUploadConsentQuery(SCHEMA, "admin-1")]);
    await runBatch([buildBulkSkillUploadConsentQuery(SCHEMA, "admin-2")]);
    const r = await sql(
      `SELECT count(*)::int AS n FROM "${SCHEMA}"."skill_upload_consent" WHERE revoked_at IS NULL`,
    );
    expect(r.rows[0].n).toBe(1);
  });

  it("a package identity can hold only ONE active consent across both provenance tiers", async () => {
    // `extension` and `core-system` address the SAME package identity. Two
    // active rows would mean one revoke leaves the package still authorized.
    await runBatch([
      buildGrantSkillUploadConsentQuery(SCHEMA, {
        scopeKind: "core-system",
        scopeKey: "verdaccio:@cinatra-ai/core-skills",
        grantedBy: "admin-1",
        sourceEvent: "setup-bulk",
      }),
    ]);
    // The second grant, under the OTHER tier, must be a no-op...
    await runBatch([
      buildGrantSkillUploadConsentQuery(SCHEMA, {
        scopeKind: "extension",
        scopeKey: "verdaccio:@cinatra-ai/core-skills",
        grantedBy: "admin-2",
        sourceEvent: "extension-install",
      }),
    ]);
    const active = await sql(
      `SELECT scope_kind FROM "${SCHEMA}"."skill_upload_consent" WHERE revoked_at IS NULL`,
    );
    expect(active.rows).toHaveLength(1);
    expect(active.rows[0].scope_kind).toBe("core-system");

    // ...and revoking through the `extension` tier clears the `core-system`
    // row, so a single revoke really does disable the package.
    await runBatch([
      buildRevokeSkillUploadConsentQuery(SCHEMA, {
        scopeKind: "extension",
        scopeKey: "verdaccio:@cinatra-ai/core-skills",
        revokedBy: "admin-3",
      }),
    ]);
    const stillActive = await sql(
      `SELECT count(*)::int AS n FROM "${SCHEMA}"."skill_upload_consent" WHERE revoked_at IS NULL`,
    );
    expect(stillActive.rows[0].n).toBe(0);
  });

  it("the index REFUSES a second active package row even if a writer bypassed the guard", async () => {
    await sql(
      `INSERT INTO "${SCHEMA}"."skill_upload_consent" (scope_kind, scope_key, source_event)
         VALUES ('extension', 'github:acme/pack', 'extension-install')`,
    );
    await expect(
      sql(
        `INSERT INTO "${SCHEMA}"."skill_upload_consent" (scope_kind, scope_key, source_event)
           VALUES ('core-system', 'github:acme/pack', 'setup-bulk')`,
      ),
    ).rejects.toThrow();
  });

  it("bulk consent emits ONE row for a package holding both system and non-system skills", async () => {
    await seedSkill("verdaccio:@acme/mixed:sys", {
      packageId: "verdaccio:@acme/mixed",
      level: "system",
    });
    await seedSkill("verdaccio:@acme/mixed:ws", {
      packageId: "verdaccio:@acme/mixed",
      level: "workspace",
    });
    await runBatch([buildBulkSkillUploadConsentQuery(SCHEMA, "admin-1")]);
    const rows = await sql(
      `SELECT scope_kind FROM "${SCHEMA}"."skill_upload_consent" WHERE revoked_at IS NULL`,
    );
    expect(rows.rows).toHaveLength(1);
    // Deterministic tier choice: the more specific `core-system` wins.
    expect(rows.rows[0].scope_kind).toBe("core-system");
  });

  it("a duplicate active grant is refused by the partial unique index", async () => {
    const grant = buildGrantSkillUploadConsentQuery(SCHEMA, {
      scopeKind: "extension",
      scopeKey: "github:acme/pack",
      grantedBy: "admin-1",
      sourceEvent: "extension-install",
    });
    await runBatch([grant]);
    await runBatch([grant]);
    const r = await sql(
      `SELECT count(*)::int AS n FROM "${SCHEMA}"."skill_upload_consent" WHERE revoked_at IS NULL`,
    );
    expect(r.rows[0].n).toBe(1);
  });

  // -------------------------------------------------------------------------
  // AC4 — revocation
  // -------------------------------------------------------------------------

  it("revocation flips the projection and preserves the grant row as the audit record (AC4)", async () => {
    await seedSkill("github:acme/pack:alpha", { packageId: "github:acme/pack" });
    await runBatch([
      buildGrantSkillUploadConsentQuery(SCHEMA, {
        scopeKind: "extension",
        scopeKey: "github:acme/pack",
        grantedBy: "admin-1",
        sourceEvent: "extension-install",
      }),
      ...catalogTail("install"),
    ]);
    expect(await readUploadFlag("github:acme/pack:alpha")).toBe(true);

    await runBatch([
      buildRevokeSkillUploadConsentQuery(SCHEMA, {
        scopeKind: "extension",
        scopeKey: "github:acme/pack",
        revokedBy: "admin-2",
      }),
      ...catalogTail("consent-revoke"),
    ]);
    // The flag is false — the sync engine's existing path then marks the remote
    // row stale and the GC reclaims it.
    expect(await readUploadFlag("github:acme/pack:alpha")).toBe(false);

    const ledger = await sql(buildSelectSkillUploadConsentQuery(SCHEMA).text);
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.rows[0].revoked_by).toBe("admin-2");
    expect(ledger.rows[0].revoked_at).not.toBeNull();

    // A revoked row does not block a fresh grant (re-consent is possible).
    await runBatch([
      buildGrantSkillUploadConsentQuery(SCHEMA, {
        scopeKind: "extension",
        scopeKey: "github:acme/pack",
        grantedBy: "admin-3",
        sourceEvent: "admin-grant",
      }),
      ...catalogTail("re-grant"),
    ]);
    expect(await readUploadFlag("github:acme/pack:alpha")).toBe(true);
    const after = await sql(buildSelectSkillUploadConsentQuery(SCHEMA).text);
    expect(after.rows).toHaveLength(2);
  });

  // -------------------------------------------------------------------------
  // AC5 — uninstall reclaims after the grace window
  // -------------------------------------------------------------------------

  it("an uninstall schedules a delayed GC row due at grace-window expiry — not claimable before it (AC5)", async () => {
    await runBatch(catalogTail("skill-extension-uninstall", true));
    const rows = await outboxRows();
    expect(rows).toHaveLength(2);
    const gc = rows.find((r) => r.kind === "gc");
    expect(gc).toBeDefined();
    expect(gc!.not_before).toBeInstanceOf(Date);
    const dueInMs = gc!.not_before!.getTime() - Date.now();
    // Due at ~grace expiry (generous window for clock/roundtrip skew).
    expect(dueInMs).toBeGreaterThan(ANTHROPIC_SKILL_STALE_GRACE_MS - 120_000);
    expect(dueInMs).toBeLessThanOrEqual(ANTHROPIC_SKILL_STALE_GRACE_MS + 120_000);

    // A drain running now claims ONLY the reconcile row; the GC row waits.
    const claim = await sql(
      `UPDATE "${SCHEMA}"."anthropic_skill_reconcile_outbox"
         SET status='running', lease_token='w1', lease_expires_at = now() + interval '5 minutes'
       WHERE status='pending' AND (not_before IS NULL OR not_before <= now())
       RETURNING kind`,
    );
    expect(claim.rows.map((r) => r.kind)).toEqual(["reconcile"]);

    // At grace expiry it becomes due and is claimed WITHOUT any manual step.
    await sql(
      `UPDATE "${SCHEMA}"."anthropic_skill_reconcile_outbox" SET not_before = now() - interval '1 second' WHERE kind='gc'`,
    );
    const later = await sql(
      `UPDATE "${SCHEMA}"."anthropic_skill_reconcile_outbox"
         SET status='running', lease_token='w2', lease_expires_at = now() + interval '5 minutes'
       WHERE status='pending' AND (not_before IS NULL OR not_before <= now())
       RETURNING kind`,
    );
    expect(later.rows.map((r) => r.kind)).toEqual(["gc"]);
  });

  it("each uninstall anchors its OWN GC row (delayed GC is never coalesced)", async () => {
    await runBatch(catalogTail("uninstall-a", true));
    await runBatch(catalogTail("uninstall-b", true));
    const gcRows = (await outboxRows()).filter((r) => r.kind === "gc");
    expect(gcRows).toHaveLength(2);
    expect(gcRows.map((r) => r.reason).sort()).toEqual(["uninstall-a", "uninstall-b"]);
  });
});

// cinatra#6807: the two guards a catalog write runs under its lock, as real SQL.
// The statements run in the order `replaceSkillCatalogInDatabase` sends them
// (lock, guards, generation bump); that function itself is not called here.
describe.skipIf(!hasDb)("catalog write guards on the personal skill and the generation", () => {
  const { buildPrivateSkillUnchangedGuard } = skillPackages;
  const S = "cinatra_test_catalog_guard_6807";
  const read = { id: "s1", ownerUserId: "u1", agentId: "note-agent", name: "Mine", description: "Original.", content: "Text." };
  const policy = (...tokens: string[]) => ({ runListVisibility: tokens });
  let one: Client;
  let two: Client;

  type Query = { text: string; values?: unknown[] };
  const run = (on: Client, q: Query) => on.query(q.text, (q.values ?? []) as never[]);
  const token = async () =>
    (await one.query(`SELECT value FROM "${S}"."metadata" WHERE key = 'skills_catalog_generation'`)).rows[0]?.value ?? null;

  async function write(on: Client, guards: Query[]): Promise<"written" | "aborted"> {
    await on.query("BEGIN");
    try {
      for (const q of [buildSkillUploadConsentLockQuery(S), ...guards, buildBumpSkillCatalogGenerationQuery(S)]) {
        await run(on, q);
      }
      await on.query("COMMIT");
      return "written";
    } catch (err) {
      await on.query("ROLLBACK");
      if (/cinatra\.(private_skill_changed|skill_catalog_moved)/.test((err as Error).message)) return "aborted";
      throw err;
    }
  }

  async function seed(skill: Record<string, unknown> = {}, pkg: Record<string, unknown> = {}, coOwner?: string) {
    for (const table of ["skill_co_owners", "skills", "skill_packages", "metadata"]) {
      await one.query(`DELETE FROM "${S}"."${table}"`);
    }
    await one.query(`INSERT INTO "${S}"."skill_packages" VALUES ('p1', $1)`, [JSON.stringify(pkg)]);
    await one.query(`INSERT INTO "${S}"."skills" VALUES ('s1', $1)`, [
      JSON.stringify({ ...read, packageId: "p1", level: "personal", ...skill }),
    ]);
    if (coOwner) await one.query(`INSERT INTO "${S}"."skill_co_owners" VALUES ('s1', $1)`, [coOwner]);
  }

  beforeAll(async () => {
    one = new Client({ connectionString: dbUrl });
    two = new Client({ connectionString: dbUrl });
    await one.connect();
    await two.connect();
    await one.query(`DROP SCHEMA IF EXISTS "${S}" CASCADE`);
    await one.query(`CREATE SCHEMA "${S}"`);
    for (const table of ["skills", "skill_packages"]) {
      await one.query(`CREATE TABLE "${S}"."${table}" (id text PRIMARY KEY, payload text NOT NULL)`);
    }
    await one.query(`CREATE TABLE "${S}"."skill_co_owners" (skill_id text REFERENCES "${S}"."skills"(id), user_id text)`);
    await one.query(`CREATE TABLE "${S}"."metadata" (key text PRIMARY KEY, value text NOT NULL)`);
  });

  afterAll(async () => {
    await one.query(`DROP SCHEMA IF EXISTS "${S}" CASCADE`);
    await one.end();
    await two.end();
  });

  it.each([
    ["has no access policy", {}, {}, undefined],
    ["records the owner in personal scope", { ownerUserId: undefined, scope: "u1" }, {}, undefined],
    ["names its owner as scope and grant", { scope: "u1", accessPolicy: policy("owner") }, {}, undefined],
    ["has its own owner-only policy over a shared package", { accessPolicy: policy("owner") }, { accessPolicy: policy("workspace") }, undefined],
    ["lists only its owner as co-owner", {}, {}, "u1"],
    ["is personal without a stored level", { level: undefined, isCustomSkill: true, scope: "t1" }, {}, undefined],
    ["is personal by its older mark", { level: undefined, isPersonal: true }, {}, undefined],
  ])("lets the write through when the skill %s", async (_case, skill, pkg, coOwner) => {
    await seed(skill, pkg, coOwner);
    expect(await write(one, buildPrivateSkillUnchangedGuard(S, read))).toBe("written");
  });

  it.each([
    ["has another description", { description: "Edited." }, {}, undefined],
    ["has another text", { content: "Edited." }, {}, undefined],
    ["has another name", { name: "Other" }, {}, undefined],
    ["has another agent", { agentId: "other-agent" }, {}, undefined],
    ["has another owner", { ownerUserId: "u2" }, {}, undefined],
    ["has a different owner from scope", { ownerUserId: "u2", scope: "u1" }, {}, undefined],
    ["has scope without a level or owner", { ownerUserId: undefined, scope: "u1", level: undefined, isCustomSkill: true }, {}, undefined],
    ["is at team level", { level: "team" }, {}, undefined],
    ["is a personal skill at team level", { level: "team", isCustomSkill: true }, {}, undefined],
    ["has no level and no personal mark", { level: undefined }, {}, undefined],
    ["is scoped elsewhere", { scope: "t1" }, {}, undefined],
    ["grants a team", { accessPolicy: policy("owner", "team:t1") }, {}, undefined],
    ["grants the workspace as a bare value", { accessPolicy: { runListVisibility: "workspace" } }, {}, undefined],
    ["inherits a grant from its package", { accessPolicy: null }, { accessPolicy: policy("org:o1") }, undefined],
    ["has another co-owner", {}, {}, "u2"],
  ])("aborts the write when the skill %s", async (_case, skill, pkg, coOwner) => {
    await seed(skill, pkg, coOwner);
    expect(await write(one, buildPrivateSkillUnchangedGuard(S, read))).toBe("aborted");
  });

  it("checks a standalone skill without an agentId", async () => {
    const guard = buildPrivateSkillUnchangedGuard(S, { ...read, agentId: "" });
    await seed({ agentId: undefined });
    expect(await write(one, guard)).toBe("written");
    await seed({ agentId: undefined, accessPolicy: policy("workspace") });
    expect(await write(one, guard)).toBe("aborted");
  });

  it("allows creation only while the id is absent", async () => {
    expect(skillPackages).toHaveProperty("buildSkillAbsentGuard");
    const guard = skillPackages.buildSkillAbsentGuard(S, read.id);
    await seed();
    await one.query(`DELETE FROM "${S}"."skills" WHERE id = 's1'`);
    expect(await write(one, guard)).toBe("written");
    await seed();
    expect(await write(one, guard)).toBe("aborted");
  });

  it("holds a new co-owner back while the guarded write is open", async () => {
    await seed();
    await one.query("BEGIN");
    for (const q of buildPrivateSkillUnchangedGuard(S, read)) await run(one, q);
    await two.query("SET lock_timeout = '500ms'");
    await expect(two.query(`INSERT INTO "${S}"."skill_co_owners" VALUES ('s1', 'u2')`)).rejects.toThrow("lock timeout");
    await two.query("SET lock_timeout = 0");
    await one.query("ROLLBACK");
  });

  it("lets a write through while the generation is the one its snapshot was read at", async () => {
    await seed();
    expect(await write(one, [buildSkillCatalogUnmovedGuardQuery(S, await token())])).toBe("written");
    expect(await write(one, [buildSkillCatalogUnmovedGuardQuery(S, await token())])).toBe("written");
  });

  it("aborts a write that waited for the lock while another writer committed", async () => {
    await seed();
    await write(one, []);
    const before = await token();
    await one.query("BEGIN");
    await run(one, buildSkillUploadConsentLockQuery(S));
    const waiting = write(two, [buildSkillCatalogUnmovedGuardQuery(S, before)]);
    await expect
      .poll(async () => (await one.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0].n)
      .toBeGreaterThan(0);
    await run(one, buildBumpSkillCatalogGenerationQuery(S));
    await one.query("COMMIT");
    expect(await waiting).toBe("aborted");
  });
});

type Database = typeof import("../../database");
let beforeNextReplace: (() => void) | undefined;
let afterNextRead: (() => void) | undefined;
/** The catalog is brought in line with the disk: no other writer comes in then. */
let syncing = false;

vi.mock("@/lib/database", async () => {
  const db = await vi.importActual<Database>("../../database");
  return {
    ...db,
    readSkillCatalogFromDatabase() {
      if (syncing) return db.readSkillCatalogFromDatabase();
      const hook = afterNextRead;
      afterNextRead = undefined;
      const catalog = db.readSkillCatalogFromDatabase();
      hook?.();
      return catalog;
    },
    replaceSkillCatalogInDatabase(input: Parameters<Database["replaceSkillCatalogInDatabase"]>[0]) {
      if (syncing) return db.replaceSkillCatalogInDatabase(input);
      const hook = beforeNextReplace;
      beforeNextReplace = undefined;
      afterNextRead = undefined;
      hook?.();
      return db.replaceSkillCatalogInDatabase(input);
    },
  };
});

const distill = vi.hoisted(() => vi.fn(async ({ user }: { user: string }) => ({
  text: JSON.stringify({ description: "Chat preferences", content: user }),
})));

vi.mock("@cinatra-ai/llm", () => ({
  resolveConfiguredLlmRuntime: async () => ({}),
  runResolvedDeterministicLlmTask: distill,
  parseStructuredJson: JSON.parse,
}));

const skillOwner = vi.hoisted(() => "draft-owner");
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: skillOwner } }),
  getActorContext: async () => ({ principalType: "HumanUser", principalId: skillOwner, platformRole: "member" }),
}));
vi.mock("@/lib/agents-store", () => ({
  readAgentsForSkillMatching: async () => [],
  readAgentSkillMatches: async () => ({ matches: [] }),
}));
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: async () => undefined, BACKGROUND_JOB_NAMES: {} }));
vi.mock("@cinatra-ai/mcp-server", () => import("@cinatra-ai/mcp-server/request-context"));
vi.mock("../../../../packages/skills/src/llm-matching", () => ({}));
vi.mock("../../../../packages/skills/src/skills-registry", async (importOriginal) => {
  const registry = await importOriginal<typeof import("../../../../packages/skills/src/skills-registry")>();
  return {
    ...registry,
    async listInstalledSkills(...args: Parameters<typeof registry.listInstalledSkills>) {
      syncing = true;
      try {
        return await registry.listInstalledSkills(...args);
      } finally {
        syncing = false;
      }
    },
  };
});

describe.skipIf(!hasDb)("guarded chat saves", () => {
  let storePath: string;
  let db: Database;
  const cleanup = new Client({ connectionString: dbUrl });

  beforeAll(async () => {
    storePath = await mkdtemp(join(tmpdir(), "chat-7002-"));
    await cleanup.connect();
    vi.stubEnv("CINATRA_SKILL_STORE_PATH", storePath);
    db = await vi.importActual<Database>("../../database");
    expect(db.postgresSchema).toBe(chatSchema);
    db.ensurePostgresSchema();
    const { writeSkillsStorageConfig } = await import("../../../../packages/skills/src/skills-store");
    writeSkillsStorageConfig({ storePath, dataPath: join(storePath, "legacy") });
  }, 120_000);

  async function createChatSkill(ownerUserId: string) {
    beforeNextReplace = undefined;
    afterNextRead = undefined;
    distill.mockClear();
    const { createOrUpdateChatCaptureSkill } = await import("../../../../packages/skills/src/personal-skills");
    const save = (instruction: string, turnId: string) => createOrUpdateChatCaptureSkill({
      ownerUserId,
      instruction,
      provenance: { threadId: "chat-thread", turnId },
    });
    const first = await save("Use short sentences.", "one");
    if (!first) throw new Error("Initial chat skill was not saved");

    // Database reads return untyped payloads. Validate the id required by the writer.
    const withId = (row: Record<string, unknown>): Record<string, unknown> & { id: string } => {
      if (typeof row.id !== "string") throw new Error("Missing catalog id");
      return { ...row, id: row.id };
    };
    const readCatalog = () => {
      const catalog = db.readSkillCatalogFromDatabase();
      return { skillPackages: catalog.skillPackages.map(withId), skills: catalog.skills.map(withId) };
    };
    return { first, save, readCatalog };
  }

  it("a guarded chat save leaves a concurrent edit and unsynced catalog rows intact", async () => {
    const { first, save, readCatalog } = await createChatSkill("chat-owner");
    // Valid for the current signature, but neither custom, extension-registered nor on disk.
    const stale = {
      id: "installed:gone:obsolete", slug: "obsolete", name: "Obsolete", description: "Removed from disk",
      content: "Old text", packageId: "installed:gone", packageName: "Gone", packageSlug: "gone",
    };
    const initial = readCatalog();
    db.replaceSkillCatalogInDatabase({ ...initial, skills: [...initial.skills, stale] });

    const edit = "Another writer's edit";
    beforeNextReplace = () => {
      const current = readCatalog();
      db.replaceSkillCatalogInDatabase({
        ...current,
        skills: current.skills.map((row) => row.id === first.id ? { ...row, content: edit } : row),
      });
    };

    const result = await save("Use metric units.", "two");
    const { skills } = db.readSkillCatalogFromDatabase();
    expect(skills.find((row) => row.id === first.id)?.content).toBe(edit);
    expect(result).toBeNull();
    expect(skills.some((row) => row.id === stale.id)).toBe(true);
  }, 120_000);

  it("a chat save goes by the level of the stored skill: a personal one without a stored level is personal, a shared one is left alone", async () => {
    const { first, save, readCatalog } = await createChatSkill("chat-level-owner");
    const setLevel = (level?: string) => {
      const catalog = readCatalog();
      const row = catalog.skills.find((skill) => skill.id === first.id);
      if (!row) throw new Error("Missing chat skill");
      if (level === undefined) delete row.level;
      else row.level = level;
      db.replaceSkillCatalogInDatabase(catalog);
    };
    const stored = () => readCatalog().skills.find((skill) => skill.id === first.id);
    setLevel("team");
    const before = stored();
    expect(await save("Use metric units.", "two")).toBeNull();
    expect(distill).toHaveBeenCalledTimes(1);
    expect(stored()).toEqual(before);

    setLevel();
    expect(stored()).not.toHaveProperty("level");
    expect((await save("Use metric units.", "three"))?.id).toBe(first.id);
    expect(distill).toHaveBeenCalledTimes(2);
    expect(stored()).toMatchObject({ level: "personal", scope: "chat-level-owner" });
  }, 120_000);

  const agentId = "draft-agent";
  const content = "Use numbered headings.";
  const shared = { error: "This skill can be read by other people, so it was not changed." };
  const fromPackage = { error: "This skill comes from a package, so it was not changed." };
  const changed = { error: "The skill changed in the meantime. Load it again, then save." };
  // Another writer comes in after the save has read what it checks, or right before it writes.
  const moments: [string, (change: () => void) => void][] = [
    ["after the check", (change) => { afterNextRead = change; }],
    ["right before the write", (change) => { beforeNextReplace = change; }],
  ];
  const grants = ["team:group", "project:notes", "org:group", "workspace"] as const;
  const policy = (grant: string) => ({
    runListVisibility: [grant], runDataVisibility: [grant], runExecuteVisibility: [grant], allowRunSharing: false,
  });
  const runContext: McpRequestContext = { runId: "draft-run" };

  function stored(id: string) {
    const row = db.readSkillCatalogFromDatabase().skills.find((skill) => skill.id === id);
    if (!row) throw new Error("Missing skill");
    return row;
  }

  /** The person the newest revision of the skill names as its author. */
  async function author(id: string) {
    const revisionId = db.readSkillActiveRevisionFromDatabase(id)?.activeRevisionId;
    const { rows } = await cleanup.query(`SELECT author_user_id FROM "${chatSchema}"."skill_revisions" WHERE id = $1`, [revisionId]);
    expect(rows).toHaveLength(1);
    return rows[0].author_user_id;
  }

  /** Another writer's change of one skill (or its deletion), saved in the way every catalog write is. */
  function replaceSkill(id: string, patch: Record<string, unknown> | null) {
    const catalog = db.readSkillCatalogFromDatabase();
    db.replaceSkillCatalogInDatabase({
      skillPackages: catalog.skillPackages as Array<{ id: string }>,
      skills: (catalog.skills as Array<{ id: string }>).flatMap((row) => (row.id !== id ? [row] : patch ? [{ ...row, ...patch, id }] : [])),
    });
  }

  async function draft(name: string, grant?: string) {
    const { upsertSkill, writeSkillAccessPolicy } = await import("../../../../packages/skills/src/skills-store");
    const skill = await upsertSkill({
      type: "personal", ownerUserId: skillOwner, agentId, name, packageName: "Drafts",
      content: "Use short headings.", ownerOnly: true,
    });
    if (grant) {
      expect(await writeSkillAccessPolicy(skill.id, policy(grant) as Parameters<typeof writeSkillAccessPolicy>[1])).toEqual({ ok: true });
      expect(stored(skill.id).accessPolicy).toMatchObject({ runListVisibility: [grant] });
    }
    return skill;
  }

  async function callSkillTool(
    primitiveName: "skills_installed_upsert" | "skills_personal_upsert",
    input: { skillId: string; name?: string; agentId?: string },
    { context = {} as McpRequestContext, userId = skillOwner, admin = false, actorCeiling = false, teamIds = undefined as string[] | undefined } = {},
  ) {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    const { createSkillsPrimitiveHandlers } = await import("../../../../packages/skills/src/mcp/handlers");
    const actor = {
      actorType: teamIds ? "a2a" : "model", source: "agent", userId, principalId: userId, ...(teamIds ? { teamIds } : {}),
      platformRole: admin ? "platform_admin" : "member", ...(actorCeiling ? { oboCeiling: [] } : {}),
    } as const;
    return mcpRequestContextStorage.run(context, () =>
      createSkillsPrimitiveHandlers()[primitiveName]({ primitiveName, actor, mode: "deterministic", input: { ...input, content } }),
    );
  }

  it.each([["in a run", runContext], ["outside a run", {}]] as [string, McpRequestContext][])(
    "an edit %s keeps the owner and the agent, and names the person who edits as the author", async (word, context) => {
      const { id } = await draft("Private draft " + word);
      const kept = { content, ownerUserId: skillOwner, agentId, level: "personal", isCustomSkill: true };
      expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { context })).toMatchObject({ content });
      expect(stored(id)).toMatchObject(kept);
      expect(await author(id)).toBe(skillOwner);

      replaceSkill(id, { content: "Use lists." });
      expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { context, userId: "draft-admin", admin: true }))
        .toMatchObject({ content });
      expect(stored(id)).toMatchObject(kept);
      expect(await author(id), "the author must be the administrator who edits, never the owner").toBe("draft-admin");
    }, 120_000);

  it("a run saves a private skill owned through scope", async () => {
    const { id, sourcePath } = await draft("Scope draft");
    replaceSkill(id, { ownerUserId: undefined, isCustomSkill: undefined });
    expect(stored(id).scope).toBe(skillOwner);
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { context: runContext }))
      .toMatchObject({ content });
    expect(stored(id)).toMatchObject({ ownerUserId: skillOwner, scope: skillOwner, agentId, sourcePath, content });
    expect(await author(id)).toBe(skillOwner);
  }, 120_000);

  it("a revision names no author when the user id of the request is not the caller's own", async () => {
    const { id } = await draft("Service draft");
    const context: McpRequestContext = { userId: skillOwner, userIsCaller: false };
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { context })).toMatchObject({ content });
    expect(stored(id)).toMatchObject({ ownerUserId: skillOwner, agentId });
    expect(await author(id), "the author must not be somebody who did not edit").toBeNull();
  }, 120_000);

  it.each(grants)("a run does not change a skill shared with %s, also for an administrator", async (grant) => {
    const { id } = await draft("Shared draft " + grant, grant);
    const before = stored(id);
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { context: runContext }), "a run must refuse the shared skill").toEqual(shared);
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { context: runContext, userId: "draft-admin", admin: true })).toEqual(shared);
    expect(stored(id)).toEqual(before);
  }, 120_000);

  it.each([
    ["the run's id", { runId: "run" }, false],
    ["the attempt of a run", { runAttempt: { runId: "run", resetGeneration: 1 } }, false],
    ["a ceiling on the request", { oboCeiling: [{ tier: "team", id: "group" }] }, false],
    ["a ceiling on the actor", {}, true],
    ["a delegated run", { delegatedActor: {
      delegation: "agent_run", userId: "draft-owner", orgId: "group", runId: "run", platformRole: "member", oboCeiling: [],
    } }, false],
  ] as [string, McpRequestContext, boolean][])("a call with only %s is a run's call", async (word, context, actorCeiling) => {
    const { id } = await draft("Signal draft " + word, "team:group");
    const before = stored(id);
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { context, actorCeiling }), "a run must refuse the shared skill").toEqual(shared);
    expect(stored(id)).toEqual(before);
  }, 120_000);

  /** The skill of a made-up extension on disk, as its registrar takes it. */
  async function source(slug: string) {
    const dir = join(await mkdtemp(join(storePath, "source-")), "extensions", "vendor", slug, "skills", "outline");
    await mkdir(dir, { recursive: true });
    const skillMdPath = join(dir, "SKILL.md");
    await writeFile(skillMdPath, "---\nname: outline\ndescription: Write outlines\n---\nUse short headings.\n");
    return { skillId: `@vendor/${slug}:outline`, packageName: `@vendor/${slug}`, skillMdPath };
  }

  it("a run does not change a skill that comes from a package", async () => {
    const { registerExtensionSkill, registerPackageAgentSkill } = await import("../../../../packages/skills/src/register-extension-skill");
    const agentSource = await source("outline-agent");
    for (const { id, sourcePath } of [
      await registerPackageAgentSkill({ ...agentSource, agentId: agentSource.packageName }),
      await registerExtensionSkill(await source("outlines")),
    ]) {
      const before = stored(id);
      const file = await readFile(String(sourcePath));
      expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { context: runContext, userId: "draft-admin", admin: true }), "a run must not change a package's skill")
        .toEqual(fromPackage);
      expect(stored(id)).toEqual(before);
      expect(await readFile(String(sourcePath))).toEqual(file);
    }
  }, 120_000);

  it.each(moments.flatMap(([moment, at]) => ([
    ["shared", { accessPolicy: policy("workspace") }],
    ["edited", { content: "Use lists." }],
    ["given to another person", { ownerUserId: "other-owner", scope: "other-owner" }],
    ["deleted", null],
  ] as [string, Record<string, unknown> | null][]).map(([word, patch]) => [word, moment, patch, at] as const)))(
    "a run leaves a skill alone that was %s %s", async (word, moment, patch, at) => {
      const { id, sourcePath } = await draft(`Concurrent draft ${word} ${moment}`);
      const next = patch && { ...stored(id), ...patch };
      const file = await readFile(String(sourcePath));
      at(() => replaceSkill(id, patch));
      expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { context: runContext }), "a run must leave the changed skill alone").toEqual(changed);
      expect(db.readSkillCatalogFromDatabase().skills.find((row) => row.id === id) ?? null).toEqual(next);
      expect(await readFile(String(sourcePath))).toEqual(file);
    }, 120_000);

  it.each(grants)("outside a run the owner changes a skill shared with %s, which stays a personal skill", async (grant) => {
    const { id, packageId, sourcePath } = await draft("Owner draft " + grant, grant);
    const { accessPolicy, level } = stored(id);
    expect(level).not.toBe("personal");
    expect(await callSkillTool("skills_installed_upsert", { skillId: id })).toMatchObject({ content });
    expect(stored(id)).toMatchObject({
      content, ownerUserId: skillOwner, agentId, accessPolicy, level, packageId, sourcePath, isCustomSkill: true,
    });
    expect(await author(id)).toBe(skillOwner);
    // The owner still finds the skill in the personal list and can edit it again.
    const { listCustomSkills, upsertCustomSkill } = await import("../../../../packages/skills/src/skills-store");
    expect((await listCustomSkills(skillOwner)).map((skill) => skill.id)).toContain(id);
    await upsertCustomSkill({ skillId: id, ownerUserId: skillOwner, agentId, name: "Owner draft " + grant, content: "Use lists." });
    expect(stored(id)).toMatchObject({ content: "Use lists.", accessPolicy, level, packageId, isCustomSkill: true });
  }, 120_000);

  it.each(grants)("an edit of a skill whose sharing with %s stands only in its level changes nobody's access", async (grant) => {
    const { writeSkillAccessPolicy, upsertCustomSkill } = await import("../../../../packages/skills/src/skills-store");
    const { id, packageId } = await draft("Level draft " + grant, grant);
    expect(await writeSkillAccessPolicy(id, null)).toEqual({ ok: true });
    const { level, scope } = stored(id);
    expect(level).not.toBe("personal");
    const kept = { accessPolicy: null, level, scope: scope ?? null, packageId, isCustomSkill: true, ownerUserId: skillOwner };
    const access = () => ({ ...stored(id), accessPolicy: stored(id).accessPolicy ?? null, scope: stored(id).scope ?? null });
    expect(await callSkillTool("skills_installed_upsert", { skillId: id })).toMatchObject({ content });
    expect(access()).toMatchObject({ ...kept, content });
    // The save on the skills page.
    await upsertCustomSkill({ skillId: id, ownerUserId: skillOwner, agentId, name: "Level draft " + grant, content: "Use lists." });
    expect(access()).toMatchObject({ ...kept, content: "Use lists." });
  }, 120_000);

  /** A skill that is not personal, as it stands in the catalog, and its package. */
  function addSkill(packageId: string, packageName: string, slug: string, more: Record<string, unknown> = {}) {
    const id = `${packageId}:outline`;
    const pkg = { id: packageId, packageId, name: packageName, slug, description: "Notes.", isCustom: true, level: "workspace" };
    const catalog = db.readSkillCatalogFromDatabase();
    db.replaceSkillCatalogInDatabase({
      skillPackages: [...(catalog.skillPackages as Array<{ id: string }>), pkg],
      skills: [...(catalog.skills as Array<{ id: string }>), {
        id, slug: "outline", name: "outline", description: "Write outlines", content: "Use short headings.",
        packageId, packageName, packageSlug: slug, isCustom: true, level: "workspace", ...more,
      }],
    });
    return id;
  }

  /** A skill that so far stands only in the folder that the catalog is brought in line with. */
  async function onDisk(slug: string) {
    const dir = join(storePath, "legacy", slug, "skills", "outline");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), "---\nname: outline\ndescription: Write outlines\n---\nUse short headings.\n");
    await mkdir(join(storePath, "legacy", slug, "cinatra"));
    await writeFile(join(storePath, "legacy", slug, "cinatra", "plugin.json"), JSON.stringify({ skills: { type: "system" } }));
    return `installed:${slug}:outline`;
  }
  afterEach(async () => {
    const { listInstalledSkills } = await import("../../../../packages/skills/src/skills-registry");
    await rm(join(storePath, "legacy"), { recursive: true, force: true });
    await listInstalledSkills();
  }, 120_000);

  // Catches: a person's save that no longer finds a skill that is new on disk, and a run that writes before its checks.
  it("a skill that stands only on disk is saved for a person, and a run changes nothing in the catalog", async () => {
    const { listInstalledSkills } = await import("../../../../packages/skills/src/skills-registry");
    await listInstalledSkills();
    const id = await onDisk("new-on-disk");
    const before = db.readSkillCatalogFromDatabase();
    const admin = { userId: "draft-admin", admin: true };
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { ...admin, context: runContext }))
      .toMatchObject({ error: expect.stringContaining("not found") });
    expect(db.readSkillCatalogFromDatabase()).toEqual(before);
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, admin)).toMatchObject({ content });
    expect(stored(id)).toMatchObject({ content });
  }, 120_000);

  // Catches: a save of a skill that is not personal that writes another package, folder, mark or access than before.
  it.each([
    ["a registry package", async () => addSkill("verdaccio:@vendor/plain", "@vendor/plain", "vendor-plain"),
      { level: "workspace", scope: null, packageId: "custom:vendor-plain", folder: "vendor-plain/outline" }],
    ["a repository package with a policy", async () =>
      addSkill("github:vendor/notes", "vendor/notes", "vendor-notes", { level: "organization", scope: "org", accessPolicy: policy("org:group") }),
      { level: "organization", scope: "org", packageId: "custom:vendor-notes", folder: "vendor-notes/outline", accessPolicy: policy("org:group") }],
    ["a folder on disk", async () => {
      const id = await onDisk("plain");
      await skillPackages.rebuildSkillsCatalog();
      expect(stored(id)).toMatchObject({ isCustom: false });
      return id;
    }, { level: "system", scope: null, packageId: "custom:plain", folder: "plain/installed:plain:outline" }],
    ["a team", async () => {
      const { createSkillFromTemplate } = await import("../../../../packages/skills/src/skills-store");
      const { id } = await createSkillFromTemplate({ name: "Plain draft", packageName: "Plain drafts", content: "Use short headings." });
      replaceSkill(id, { scope: "group", ownerUserId: skillOwner, agentId });
      return id;
    }, { level: "team", scope: null, packageId: "custom:plain-drafts", folder: "plain-drafts/plain-draft" }],
    ["a team in a package named like the personal one", async () => {
      const { createSkillFromTemplate } = await import("../../../../packages/skills/src/skills-store");
      await draft("Neighbour of a plain note");
      const { id, packageId } = await createSkillFromTemplate({ name: "Plain note", packageName: "Personal Skills", content: "Use short headings." });
      expect(packageId).toBe("custom:personal-skills");
      return id;
    }, { level: "team", scope: null, packageId: "custom:custom-skills", folder: "custom-skills/custom:personal-skills:plain-note" }],
    ["an extension", async () => {
      const { registerExtensionSkill } = await import("../../../../packages/skills/src/register-extension-skill");
      return (await registerExtensionSkill(await source("plain-outlines"))).id;
    }, { level: "workspace", scope: null, packageId: "custom:vendor-plain-outlines", folder: "vendor-plain-outlines/outline" }],
  ])("a person's save of a skill of %s writes the same as the plain write", async (_kind, add, { folder, ...expected }) => {
    const { upsertSkill } = await import("../../../../packages/skills/src/skills-store");
    const id = await add();
    const before = db.readSkillCatalogFromDatabase() as unknown as Parameters<Database["replaceSkillCatalogInDatabase"]>[0];
    const row = stored(id) as unknown as import("../../../../packages/skills/src/skills-store").PersistedSkill;
    const written = async () => {
      const skill = { ...stored(id) };
      delete skill.updatedAt;
      const pkg = db.readSkillCatalogFromDatabase().skillPackages.find((entry) => entry.id === skill.packageId);
      return { skill, pkg, author: await author(id) };
    };
    const file = join(storePath, "workspace", folder, "SKILL.md");
    const readTarget = () => readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const original = await readTarget();
    expect(original).not.toBe(content);
    await upsertSkill({
      skillId: id, type: row.level ?? "system", packageName: row.packageName, name: row.name,
      description: row.description, content, prefillText: "-",
    });
    const plain = await written();
    const referenceId = db.readSkillActiveRevisionFromDatabase(id)?.activeRevisionId;
    expect(referenceId).toBeTruthy();
    db.replaceSkillCatalogInDatabase(before);
    if (original === null) await rm(file);
    else await writeFile(file, original);
    expect(await readTarget()).toBe(original);
    const previousId = db.readSkillActiveRevisionFromDatabase(id)?.activeRevisionId;
    expect(stored(id).content).not.toBe(content);
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { userId: "draft-admin", admin: true })).toMatchObject({ content });
    const revision = db.readSkillActiveRevisionFromDatabase(id);
    expect(revision).toMatchObject({ activeRevisionId: expect.any(String), content });
    expect([referenceId, previousId]).not.toContain(revision?.activeRevisionId);
    const saved = await written();
    expect(saved).toEqual(plain);
    const { skill, author: savedBy } = saved;
    expect({ ...skill, scope: skill.scope ?? null, accessPolicy: skill.accessPolicy ?? null }).toMatchObject({
      accessPolicy: null, ...expected, content, isCustom: true, sourcePath: file,
    });
    expect([skill.isCustomSkill ?? false, skill.ownerUserId ?? null, skill.agentId ?? null, savedBy]).toEqual([false, null, null, null]);
    expect(await readFile(String(skill.sourcePath), "utf8")).toBe(content);
  }, 120_000);

  // Catches: two skills with the same short names that share one file.
  it("a save of a skill of a folder on disk leaves the file of a team's skill of the same name alone", async () => {
    const { createSkillFromTemplate } = await import("../../../../packages/skills/src/skills-store");
    const team = await createSkillFromTemplate({ name: "Outline", packageName: "Twin", content: "Use short headings." });
    expect(team.id).toBe("custom:twin:outline");
    const file = String(team.sourcePath);
    const before = stored(team.id);
    const id = await onDisk("twin");
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { userId: "draft-admin", admin: true })).toMatchObject({ content });
    expect(stored(id).sourcePath).not.toBe(file);
    expect(await readFile(String(stored(id).sourcePath), "utf8")).toBe(content);
    expect(await readFile(file, "utf8")).toBe("Use short headings.");
    expect(stored(team.id)).toMatchObject(before);
  }, 120_000);

  // Catches: a save that drops the owner of a personal skill because its mark is missing.
  it("an edit of a personal skill that has its level but no mark keeps the owner and the agent", async () => {
    const { id, packageId } = await draft("Unmarked draft");
    replaceSkill(id, { isCustomSkill: undefined });
    expect(await callSkillTool("skills_installed_upsert", { skillId: id })).toMatchObject({ content });
    expect(stored(id)).toMatchObject({ content, packageId, level: "personal", scope: skillOwner, isCustomSkill: true, ownerUserId: skillOwner, agentId });
    expect(await author(id)).toBe(skillOwner);
  }, 120_000);

  it.each([["in a run", runContext], ["outside a run", {}]] as [string, McpRequestContext][])(
    "an edit %s of a personal skill without a stored level is saved", async (word, context) => {
      const { id } = await draft("Old draft " + word);
      replaceSkill(id, { level: undefined, scope: undefined, isCustomSkill: undefined, isPersonal: true });
      expect(stored(id)).not.toHaveProperty("level");
      expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { context })).toMatchObject({ content });
      expect(stored(id)).toMatchObject({ content, level: "personal", scope: skillOwner, isCustomSkill: true, ownerUserId: skillOwner, agentId });
    }, 120_000);

  it.each(moments.flatMap(([moment, at]) => ([
    ["another person's", { ownerUserId: "other-owner", scope: "other-owner" }],
    ["another agent's", { agentId: "other-agent" }],
    ["in another package", { packageId: "custom:other", packageName: "Other", packageSlug: "other" }],
    ["shared with a team", { level: "team", scope: "group", accessPolicy: policy("team:group") }],
    ["gone", null],
  ] as [string, Record<string, unknown> | null][]).map(([word, patch]) => [word, moment, patch, at] as const)))(
    "outside a run a save leaves a skill alone that became %s %s", async (word, moment, patch, at) => {
      const { id } = await draft(`Replaced draft ${word} ${moment}`);
      const next = patch && { ...stored(id), ...patch };
      at(() => replaceSkill(id, patch));
      expect(await callSkillTool("skills_installed_upsert", { skillId: id })).toEqual(changed);
      expect(db.readSkillCatalogFromDatabase().skills.find((row) => row.id === id) ?? null).toEqual(next);
    }, 120_000);

  it.each(moments)("a member of a team does not change a skill that went to another team %s", async (moment, at) => {
    const { createSkillFromTemplate } = await import("../../../../packages/skills/src/skills-store");
    const { id } = await createSkillFromTemplate({ name: "Moved draft " + moment, packageName: "Moved drafts", content: "Use short headings." });
    replaceSkill(id, { scope: "group" });
    const member = { userId: "team-member", teamIds: ["group"] };
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, member)).toMatchObject({ content });
    replaceSkill(id, { scope: "group" });
    const next = { ...stored(id), scope: "other-group" };
    const revision = db.readSkillActiveRevisionFromDatabase(id);
    at(() => replaceSkill(id, { scope: "other-group" }));
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, member), "the save must go by the permission on the skill as it is now").toEqual(changed);
    expect(stored(id)).toEqual(next);
    expect(db.readSkillActiveRevisionFromDatabase(id)).toEqual(revision);
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, member)).toMatchObject({ error: expect.stringContaining("Access denied") });
  }, 120_000);

  it.each(moments)("a save keeps a restriction of the level that was made %s", async (moment, at) => {
    const { writeSkillAccessPolicy } = await import("../../../../packages/skills/src/skills-store");
    const { id } = await draft("Restricted draft " + moment, "workspace");
    expect(await writeSkillAccessPolicy(id, null)).toEqual({ ok: true });
    expect(stored(id)).toMatchObject({ level: "workspace", accessPolicy: null });
    const next = { ...stored(id), level: "team", scope: "group" };
    at(() => replaceSkill(id, { level: "team", scope: "group" }));
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }), "the save must not write over the restriction").toEqual(changed);
    expect(stored(id)).toEqual(next);
  }, 120_000);

  it.each(moments.flatMap(([moment, at]) => [
    ["without a policy of its own", moment, undefined, at] as const,
    ["with a policy of its own", moment, policy("workspace"), at] as const,
  ]))("a save leaves a skill %s alone whose package got another access policy %s", async (word, moment, accessPolicy, at) => {
    const slug = `policy-${word}-${moment}`.replaceAll(" ", "-");
    const pkg = { id: "github:vendor/" + slug, packageId: "github:vendor/" + slug, name: "@vendor/" + slug, slug, description: "Notes.", isCustom: true, level: "workspace", accessPolicy: policy("workspace") };
    const id = pkg.id + ":outline";
    const setPackage = (skills: Array<{ id: string }>, row: { id: string }) => db.replaceSkillCatalogInDatabase({
      skillPackages: [...(db.readSkillCatalogFromDatabase().skillPackages as Array<{ id: string }>).filter((entry) => entry.id !== row.id), row], skills,
    });
    const catalogSkills = () => db.readSkillCatalogFromDatabase().skills as Array<{ id: string }>;
    setPackage([...catalogSkills(), {
      id, slug: "outline", name: "outline", description: "Write outlines", content: "Use short headings.",
      packageId: pkg.id, packageName: pkg.name, packageSlug: slug, isCustom: true, level: "workspace", accessPolicy,
    } as { id: string }], pkg);
    const before = stored(id);
    at(() => setPackage(catalogSkills(), { ...pkg, accessPolicy: policy("team:group") } as { id: string }));
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { userId: "draft-admin", admin: true })).toEqual(changed);
    expect(stored(id)).toEqual(before);
    expect(db.readSkillCatalogFromDatabase().skillPackages.find((row) => row.id === pkg.id)).toMatchObject({ accessPolicy: { runListVisibility: ["team:group"] } });
  }, 120_000);

  it.each([["in a run", runContext], ["outside a run", {}]] as [string, McpRequestContext][])(
    "a save %s that meets the save of another skill writes nothing, and goes through the next time", async (word, context) => {
      const { id } = await draft("Parallel draft " + word);
      const other = await draft("Other draft " + word);
      const before = stored(id);
      beforeNextReplace = () => replaceSkill(other.id, { content: "Edited." });
      expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { context })).toEqual(changed);
      expect(stored(id)).toEqual(before);
      expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { context })).toMatchObject({ content });
      expect(stored(id)).toMatchObject({ content, ownerUserId: skillOwner, agentId });
      expect(stored(other.id).content).toBe("Edited.");
    }, 120_000);

  it("a run's personal save makes a new skill, also with the id and the name of a shared one", async () => {
    const { id, name } = await draft("Matching draft", "workspace");
    const before = stored(id);
    const created = await callSkillTool("skills_personal_upsert", { skillId: id, name, agentId }, { context: runContext });
    if (!("id" in created)) throw new Error("Not created");
    expect(created.id).not.toBe(id);
    expect(stored(created.id)).toMatchObject({ name, agentId, content, ownerUserId: skillOwner, level: "personal" });
    expect(stored(id)).toEqual(before);
  }, 120_000);

  afterAll(async () => {
    beforeNextReplace = undefined;
    afterNextRead = undefined;
    try {
      await cleanup.query(`DROP SCHEMA IF EXISTS "${chatSchema}" CASCADE`);
    } finally {
      await Promise.all([cleanup.end(), rm(storePath, { recursive: true, force: true })]);
    }
  }, 120_000);
});
