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
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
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
  const read = { id: "s1", ownerUserId: "u1", agentId: "note-agent", name: "Mine", description: "Original.", content: "Text.", packageId: "p1" };
  const policy = (...tokens: string[]) => ({
    runListVisibility: tokens, runDataVisibility: tokens, runExecuteVisibility: tokens, allowRunSharing: false,
  });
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

  /** The guard as the save builds it: from the catalog as the application reads it. */
  async function guardFor(of: typeof read = read) {
    const { normalizeStoredSkill, normalizeStoredSkillPackage } = await import("../../../../packages/skills/src/skills-store");
    const rows = async (table: string) =>
      (await one.query(`SELECT payload FROM "${S}"."${table}"`)).rows.map((row) => JSON.parse(row.payload));
    return buildPrivateSkillUnchangedGuard(S, of, {
      skills: (await rows("skills")).flatMap((row) => normalizeStoredSkill(row) ?? []),
      skillPackages: (await rows("skill_packages")).flatMap((row) => normalizeStoredSkillPackage(row) ?? []),
    });
  }

  async function seed(skill: Record<string, unknown> = {}, pkg: Record<string, unknown> = {}, coOwner?: string) {
    for (const table of ["skill_co_owners", "skills", "skill_packages", "metadata"]) {
      await one.query(`DELETE FROM "${S}"."${table}"`);
    }
    await one.query(`INSERT INTO "${S}"."skill_packages" VALUES ('p1', $1)`, [
      JSON.stringify({ id: "p1", packageId: "p1", slug: "p1", name: "Drafts", description: "", ...pkg }),
    ]);
    await one.query(`INSERT INTO "${S}"."skills" VALUES ('s1', $1)`, [
      JSON.stringify({ ...read, slug: "mine", packageName: "Drafts", packageSlug: "p1", level: "personal", ...skill }),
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
    ["names its owner as scope and grant", { scope: "u1", accessPolicy: policy("owner") }, {}, undefined],
    ["has its own owner-only policy over a shared package", { accessPolicy: policy("owner") }, { accessPolicy: policy("workspace") }, undefined],
    ["lists only its owner as co-owner", {}, {}, "u1"],
  ])("lets the write through when the skill %s", async (_case, skill, pkg, coOwner) => {
    await seed(skill, pkg, coOwner);
    expect(await write(one, await guardFor())).toBe("written");
  });

  it.each([
    ["has another description", { description: "Edited." }, {}, undefined],
    ["has another text", { content: "Edited." }, {}, undefined],
    ["has another name", { name: "Other" }, {}, undefined],
    ["has another agent", { agentId: "other-agent" }, {}, undefined],
    ["has another owner", { ownerUserId: "u2" }, {}, undefined],
    ["is in another package", { packageId: "p2" }, {}, undefined],
    ["is at team level", { level: "team" }, {}, undefined],
    ["is scoped elsewhere", { scope: "t1" }, {}, undefined],
    ["grants a team", { accessPolicy: policy("owner", "team:t1") }, {}, undefined],
    ["grants the workspace as a bare value", { accessPolicy: { ...policy(), runListVisibility: "workspace", runDataVisibility: "workspace", runExecuteVisibility: "workspace" } }, {}, undefined],
    ["has an empty policy over a shared package", { accessPolicy: {} }, { accessPolicy: policy("workspace") }, undefined],
    ["has an incomplete owner-only policy over a shared package", { accessPolicy: { runListVisibility: ["owner"] } }, { accessPolicy: policy("workspace") }, undefined],
    ["inherits a grant from its package", { accessPolicy: null }, { accessPolicy: policy("org:o1") }, undefined],
    ["has another co-owner", {}, {}, "u2"],
  ])("aborts the write when the skill %s", async (_case, skill, pkg, coOwner) => {
    await seed(skill, pkg, coOwner);
    expect(await write(one, await guardFor())).toBe("aborted");
  });

  it.each([
    ["shared", { accessPolicy: policy("workspace") }, skillPackages.PRIVATE_SKILL_SHARED],
    ["edited", { content: "Edited." }, `"${skillPackages.PRIVATE_SKILL_CHANGED}"`],
    ["edited and shared", { content: "Edited.", accessPolicy: policy("workspace") }, `"${skillPackages.PRIVATE_SKILL_CHANGED}"`],
  ])("names the condition that failed for a skill that was %s", async (_case, skill, marker) => {
    await seed(skill);
    await one.query("BEGIN");
    try {
      const [lock, guard] = await guardFor();
      await run(one, lock!);
      await expect(run(one, guard!)).rejects.toThrow(marker);
    } finally {
      await one.query("ROLLBACK");
    }
  });

  it("checks a standalone skill without an agentId", async () => {
    const standalone = { ...read, agentId: "" };
    await seed({ agentId: undefined });
    expect(await write(one, await guardFor(standalone))).toBe("written");
    await seed({ agentId: undefined, accessPolicy: policy("workspace") });
    expect(await write(one, await guardFor(standalone))).toBe("aborted");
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
    for (const q of await guardFor()) await run(one, q);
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

vi.mock("@/lib/database", async () => {
  const db = await vi.importActual<Database>("../../database");
  return {
    ...db,
    replaceSkillCatalogInDatabase(input: Parameters<Database["replaceSkillCatalogInDatabase"]>[0]) {
      const hook = beforeNextReplace;
      beforeNextReplace = undefined;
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

  it("skips distillation until the stored personal level is restored", async () => {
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
    setLevel();
    const before = stored();
    expect(before).not.toHaveProperty("level");
    expect(await save("Use metric units.", "two")).toBeNull();
    expect(distill).toHaveBeenCalledTimes(1);
    expect(stored()).toEqual(before);

    setLevel("personal");
    expect((await save("Use metric units.", "three"))?.id).toBe(first.id);
    expect(distill).toHaveBeenCalledTimes(2);
  }, 120_000);

  it.each([
    ["is shared: the model never sees it", true],
    ["stays private and another skill changes: it is saved", false],
  ])("the package of a chat skill is read again when, after the first read, it %s", async (_, share) => {
    const { first, save, readCatalog } = await createChatSkill(`chat-package-owner-${share}`);
    const packageId = String((await clearOverride(first.id)).packageId);
    const { writeSkillPackageAccessPolicy } = await import("../../../../packages/skills/src/skills-store");
    const grant = (visibility: "workspace" | "owner") => writeSkillPackageAccessPolicy(packageId, {
      runListVisibility: [visibility], runDataVisibility: [visibility], runExecuteVisibility: [visibility], allowRunSharing: false,
    });
    expect(await grant("owner")).toEqual({ ok: true });
    const before = stored(first.id);
    const readSnapshot = skillPackages.readSkillsCatalogSnapshot;
    const snapshot = vi.spyOn(skillPackages, "readSkillsCatalogSnapshot").mockImplementationOnce(async () => {
      const read = await readSnapshot();
      if (share) expect(await grant("workspace")).toEqual({ ok: true });
      else {
        const catalog = readCatalog();
        const other = { ...before, id: "custom:personal-skills:other", slug: "other", name: "Other" };
        db.replaceSkillCatalogInDatabase({ ...catalog, skills: [...catalog.skills, other] });
      }
      return read;
    });
    distill.mockClear();
    try {
      const result = await save("Use metric units.", "two");
      expect(distill).toHaveBeenCalledTimes(share ? 0 : 1);
      expect(result?.id).toBe(share ? undefined : first.id);
      if (share) expect(stored(first.id)).toEqual(before);
    } finally {
      snapshot.mockRestore();
      expect(await grant("owner")).toEqual({ ok: true });
    }
  }, 120_000);

  const agentId = "draft-agent";
  const content = "Use numbered headings.";
  const refused = { error: "This skill can be read by other people, so it was not changed." };
  const fromPackage = { error: "This skill comes from a package, so it was not changed." };
  const changed = { error: "The skill changed while it was being written, so it was not changed." };
  const grants = ["team:group", "project:notes", "org:group", "workspace"] as const;
  type Grant = typeof grants[number] | "owner";

  function stored(id: string) {
    const row = db.readSkillCatalogFromDatabase().skills.find((skill) => skill.id === id);
    if (!row) throw new Error("Missing skill");
    return row;
  }

  async function draft(name: string, grant?: Grant, prefillText?: string) {
    const { upsertSkill, writeSkillAccessPolicy } = await import("../../../../packages/skills/src/skills-store");
    const skill = await upsertSkill({
      type: "personal", ownerUserId: skillOwner, agentId, name, packageName: "Drafts",
      content: "Use short headings.", ownerOnly: true, prefillText,
    });
    if (grant) {
      expect(await writeSkillAccessPolicy(skill.id, {
        runListVisibility: [grant], runDataVisibility: [grant], runExecuteVisibility: [grant], allowRunSharing: false,
      })).toEqual({ ok: true });
      expect(stored(skill.id).accessPolicy).toMatchObject({ runListVisibility: [grant] });
    }
    return skill;
  }

  async function clearOverride(id: string) {
    const { writeSkillAccessPolicy } = await import("../../../../packages/skills/src/skills-store");
    expect(await writeSkillAccessPolicy(id, null)).toEqual({ ok: true });
    const before = stored(id);
    expect(before.accessPolicy ?? null).toBeNull();
    return before;
  }

  function expectTextEdit(before: ReturnType<typeof stored>, after: ReturnType<typeof stored>) {
    expect(before.content).not.toBe(content);
    expect(after.accessPolicy ?? null).toEqual(before.accessPolicy ?? null);
    expect(after).toEqual({
      ...before,
      content,
      accessPolicy: after.accessPolicy,
      updatedAt: expect.any(String),
      source: { ...(before.source as Record<string, unknown>), revision: expect.any(Object) },
    });
  }

  async function callSkillTool(
    primitiveName: "skills_installed_upsert" | "skills_personal_upsert",
    input: { skillId: string; name?: string; agentId?: string },
    { run = true, admin = false } = {},
  ) {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    const { createSkillsPrimitiveHandlers } = await import("../../../../packages/skills/src/mcp/handlers");
    const userId = admin ? "draft-admin" : skillOwner;
    const actor = {
      actorType: "model", source: "agent", userId, principalId: userId,
      platformRole: admin ? "platform_admin" : "member",
    } as const;
    return mcpRequestContextStorage.run(run ? { runId: "draft-run" } : {}, () =>
      createSkillsPrimitiveHandlers()[primitiveName]({ primitiveName, actor, mode: "deterministic", input: { ...input, content } }),
    );
  }

  it("a run edits an owner-only skill in its personal package", async () => {
    const skill = await draft("Private draft");
    expect(await callSkillTool("skills_installed_upsert", { skillId: skill.id })).toMatchObject({ content });
    expect(stored(skill.id)).toMatchObject({
      content, ownerUserId: skillOwner, agentId, isCustomSkill: true, packageId: skill.packageId,
      sourcePath: skill.sourcePath, level: "personal",
    });
  }, 120_000);

  it.each([false, true])("a run refuses a deletion before the guarded read (retry=%s)", async (retry) => {
    const { id } = await draft("Deleted draft " + retry);
    const catalog = await skillPackages.readSkillsCatalogSnapshot();
    const removeDraft = () => db.replaceSkillCatalogInDatabase({
      skillPackages: catalog.skillPackages,
      skills: catalog.skills.filter((row) => row.id !== id),
    });
    const readGuard = skillPackages.readSkillCatalogUnmovedGuard;
    const guard = vi.spyOn(skillPackages, "readSkillCatalogUnmovedGuard");
    if (retry) {
      // Move the catalog after the first snapshot so the writer has to read again.
      beforeNextReplace = removeDraft;
    } else {
      guard.mockImplementationOnce(async () => {
        removeDraft();
        return readGuard();
      });
    }
    try {
      expect(await callSkillTool("skills_installed_upsert", { skillId: id })).toEqual(changed);
      expect(guard).toHaveBeenCalledTimes(retry ? 2 : 1);
      expect(db.readSkillCatalogFromDatabase().skills.some((row) => row.id === id)).toBe(false);
    } finally {
      guard.mockRestore();
      beforeNextReplace = undefined;
    }
  }, 120_000);

  it("a run refuses a skill that is shared just before its write reads the catalog", async () => {
    const { id } = await draft("Draft shared before the read");
    const catalog = await skillPackages.readSkillsCatalogSnapshot();
    const accessPolicy = {
      runListVisibility: ["workspace"], runDataVisibility: ["workspace"], runExecuteVisibility: ["workspace"], allowRunSharing: false,
    };
    const next = { ...stored(id), accessPolicy };
    const readGuard = skillPackages.readSkillCatalogUnmovedGuard;
    const guard = vi.spyOn(skillPackages, "readSkillCatalogUnmovedGuard").mockImplementationOnce(async () => {
      db.replaceSkillCatalogInDatabase({
        skillPackages: catalog.skillPackages,
        skills: catalog.skills.map((row) => row.id === id ? { ...next, id } : row),
      });
      return readGuard();
    });
    try {
      expect(await callSkillTool("skills_installed_upsert", { skillId: id })).toEqual(refused);
      expect(stored(id)).toEqual(next);
    } finally {
      guard.mockRestore();
    }
  }, 120_000);

  it("a run keeps the saved prefill text", async () => {
    const { id } = await draft("Saved prefill", undefined, "Draft an outline");
    const before = stored(id);
    expect(before.prefillText).toBe("Draft an outline");
    expect(await callSkillTool("skills_installed_upsert", { skillId: id })).toMatchObject({ content });
    expectTextEdit(before, stored(id));
  }, 120_000);

  async function extensionSource(slug: string) {
    const root = await mkdtemp(join(storePath, "source-"));
    const dir = join(root, "extensions", "vendor", slug, "skills", "outline");
    await mkdir(dir, { recursive: true });
    const skillMdPath = join(dir, "SKILL.md");
    await writeFile(skillMdPath, "---\nname: outline\ndescription: Write outlines\n---\nUse short headings.\n");
    const packageName = "@vendor/" + slug;
    return { skillId: packageName + ":outline", packageName, skillMdPath };
  }

  it("a run does not edit a skill that comes from a package", async () => {
    const { registerExtensionSkill, registerPackageAgentSkill } = await import("../../../../packages/skills/src/register-extension-skill");
    const agentSource = await extensionSource("outline-agent");
    const agentSkill = await registerPackageAgentSkill({ ...agentSource, agentId: agentSource.packageName });
    const extensionSkill = await registerExtensionSkill(await extensionSource("outlines"));
    for (const { id, sourcePath } of [agentSkill, extensionSkill]) {
      const before = stored(id);
      const file = await readFile(sourcePath);
      const revision = db.readSkillActiveRevisionFromDatabase(id);
      expect(revision?.activeRevisionId).toBeTruthy();
      expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { admin: true })).toEqual(fromPackage);
      expect(stored(id)).toEqual(before);
      expect(await readFile(sourcePath)).toEqual(file);
      expect(db.readSkillActiveRevisionFromDatabase(id)).toEqual(revision);
    }
  }, 120_000);

  it.each(grants)("a run cannot edit a skill shared with %s", async (grant) => {
    const { id } = await draft("Shared draft " + grant, grant);
    const before = stored(id);
    expect(await callSkillTool("skills_installed_upsert", { skillId: id })).toEqual(refused);
    expect(stored(id)).toEqual(before);
  }, 120_000);

  it("an administrator's run cannot edit a shared skill", async () => {
    const { id } = await draft("Shared outline", "workspace");
    const before = stored(id);
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { admin: true })).toEqual(refused);
    expect(stored(id)).toEqual(before);
  }, 120_000);

  it("a run does not edit a team skill without an owner", async () => {
    const { upsertSkill } = await import("../../../../packages/skills/src/skills-store");
    const { id } = await upsertSkill({ type: "team", packageName: "Notes", name: "Outline", content: "Use lists." });
    const before = stored(id);
    expect(before.ownerUserId).toBeUndefined();
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { admin: true })).toEqual(fromPackage);
    expect(stored(id)).toEqual(before);
  }, 120_000);

  it.each([
    ["shared", { accessPolicy: {
      runListVisibility: ["workspace"], runDataVisibility: ["workspace"], runExecuteVisibility: ["workspace"], allowRunSharing: false,
    } }, refused],
    ["edited", { content: "Use lists." }, changed],
    ["moved to a package", { packageId: "custom:notes", packageName: "Notes", packageSlug: "notes" }, changed],
  ])("a run leaves a skill that was %s between the check and the write", async (word, patch, answer) => {
    const { id } = await draft("Concurrent draft " + word);
    const catalog = await skillPackages.readSkillsCatalogSnapshot();
    const before = stored(id);
    const next = { ...before, ...patch };
    const file = await readFile(String(before.sourcePath));
    beforeNextReplace = () => {
      db.replaceSkillCatalogInDatabase({
        skillPackages: catalog.skillPackages,
        skills: catalog.skills.map((row) => row.id === id ? { ...next, id } : row),
      });
    };
    expect(await callSkillTool("skills_installed_upsert", { skillId: id })).toEqual(answer);
    expect(stored(id)).toEqual(next);
    expect(await readFile(String(before.sourcePath))).toEqual(file);
  }, 120_000);

  it("a run leaves a skill whose own policy the application does not accept to its package's policy", async () => {
    const { id } = await draft("Malformed draft");
    const catalog = await skillPackages.readSkillsCatalogSnapshot();
    const wide = { runListVisibility: ["workspace"], runDataVisibility: ["workspace"], runExecuteVisibility: ["workspace"], allowRunSharing: false };
    const save = (accessPolicy: unknown, own: unknown) => db.replaceSkillCatalogInDatabase({
      skillPackages: catalog.skillPackages.map((row) => row.id === "custom:personal-skills" ? { ...row, accessPolicy } : row),
      skills: catalog.skills.map((row) => row.id === id ? { ...row, accessPolicy: own } : row),
    });
    save(wide, {});
    const before = stored(id);
    try {
      expect(await callSkillTool("skills_installed_upsert", { skillId: id })).toEqual(refused);
      expect(stored(id)).toEqual(before);
    } finally {
      save(undefined, catalog.skills.find((row) => row.id === id)?.accessPolicy);
    }
  }, 120_000);

  it.each([
    ["another person's", { ownerUserId: "other-owner", scope: "other-owner" }],
    ["another agent's", { agentId: "other-agent" }],
    ["gone", null],
  ])("outside a run a save leaves a skill that is %s by the time of the write", async (word, patch) => {
    const { id } = await draft("Replaced draft " + word);
    const catalog = await skillPackages.readSkillsCatalogSnapshot();
    const before = stored(id);
    const file = await readFile(String(before.sourcePath));
    const next = patch && { ...before, ...patch, id };
    beforeNextReplace = () => {
      db.replaceSkillCatalogInDatabase({
        skillPackages: catalog.skillPackages,
        skills: catalog.skills.flatMap((row) => row.id !== id ? [row] : next ? [next as typeof row] : []),
      });
    };
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { run: false })).toEqual(changed);
    expect(db.readSkillCatalogFromDatabase().skills.find((row) => row.id === id) ?? null).toEqual(next);
    expect(await readFile(String(before.sourcePath))).toEqual(file);
  }, 120_000);

  it("outside a run a save goes through when another skill was saved at the same time", async () => {
    const { id } = await draft("Parallel draft");
    const other = await draft("Other draft");
    beforeNextReplace = () => {
      const { skillPackages: packages, skills } = db.readSkillCatalogFromDatabase();
      db.replaceSkillCatalogInDatabase({
        skillPackages: packages as Array<{ id: string }>,
        skills: (skills as Array<{ id: string }>).map((row) => row.id === other.id ? { ...row, content: "Edited." } : row),
      });
    };
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { run: false })).toMatchObject({ content });
    expect(stored(id)).toMatchObject({ content, ownerUserId: skillOwner, agentId });
    expect(stored(other.id).content).toBe("Edited.");
  }, 120_000);

  it("outside a run the owner edits a shared skill, which keeps its owner and its agent", async () => {
    const { id } = await draft("Owner draft", "team:group");
    const before = stored(id);
    expect(await callSkillTool("skills_installed_upsert", { skillId: id }, { run: false })).toMatchObject({ content });
    expect(stored(id)).toMatchObject({
      content, ownerUserId: skillOwner, agentId, accessPolicy: before.accessPolicy, level: before.level,
    });
  }, 120_000);

  it("a run cannot edit a workspace draft after the owner clears the override", async () => {
    const { id } = await draft("Workspace draft", "workspace");
    const before = await clearOverride(id);
    expect(before.level).toBe("workspace");
    expect(await callSkillTool("skills_installed_upsert", { skillId: id })).toEqual(refused);
    expect(stored(id)).toEqual(before);
  }, 120_000);

  it("personal upsert creates a new skill even when a run supplies the shared skill id and name", async () => {
    const { id, name } = await draft("Matching draft", "workspace");
    const before = stored(id);
    const created = await callSkillTool("skills_personal_upsert", { skillId: id, name, agentId });
    if (!("id" in created)) throw new Error(created.error);
    expect(created.id).not.toBe(id);
    expect(stored(created.id)).toMatchObject({ name, agentId, content, ownerUserId: skillOwner, level: "personal" });
    expect(stored(id)).toEqual(before);
  }, 120_000);

  it("the signed-in owner edits a shared skill in the app without changing access", async () => {
    const { personalSkillSaveAction } = await import("../../../../packages/skills/src/actions");
    const { id, name } = await draft("App draft", "project:notes");
    const before = stored(id);
    await personalSkillSaveAction({ skillId: id, agentId, name, content });
    expect(stored(id)).toMatchObject({ content, accessPolicy: before.accessPolicy });
  }, 120_000);

  afterAll(async () => {
    beforeNextReplace = undefined;
    try {
      await cleanup.query(`DROP SCHEMA IF EXISTS "${chatSchema}" CASCADE`);
    } finally {
      await Promise.all([cleanup.end(), rm(storePath, { recursive: true, force: true })]);
    }
  }, 120_000);
});
