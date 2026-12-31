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
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
    ["names its owner as scope and grant", { scope: "u1", accessPolicy: policy("owner") }, {}, undefined],
    ["has its own owner-only policy over a shared package", { accessPolicy: policy("owner") }, { accessPolicy: policy("workspace") }, undefined],
    ["lists only its owner as co-owner", {}, {}, "u1"],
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
    ["is at team level", { level: "team" }, {}, undefined],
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
let afterNextReplace: (() => void) | undefined;
let afterNextRead: (() => void) | undefined;

vi.mock("@/lib/database", async () => {
  const db = await vi.importActual<Database>("../../database");
  return {
    ...db,
    readSkillCatalogFromDatabase() {
      const catalog = db.readSkillCatalogFromDatabase();
      const hook = afterNextRead;
      afterNextRead = undefined;
      hook?.();
      return catalog;
    },
    replaceSkillCatalogInDatabase(input: Parameters<Database["replaceSkillCatalogInDatabase"]>[0]) {
      // Only a guarded write takes the hook: a rebuild of the catalog can come first.
      const hook = input.rowGuard && beforeNextReplace;
      if (hook) beforeNextReplace = undefined;
      hook?.();
      db.replaceSkillCatalogInDatabase(input);
      const after = input.rowGuard && afterNextReplace;
      if (after) afterNextReplace = undefined;
      after?.();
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

vi.mock("@/lib/agents-store", () => ({ readAgentsForSkillMatching: async () => [], readAgentSkillMatches: async () => ({ matches: [], matchedAt: "" }) }));
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: async () => undefined, BACKGROUND_JOB_NAMES: {} }));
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

  // cinatra#8059, cinatra#7887: the tool that changes the text of a stored skill,
  // called by an administrator in the instance of the vendor "acme".
  describe("an edit with skills_installed_upsert", () => {
    const text = "---\nname: outline\ndescription: Write outlines\n---\nUse numbered headings.\n";
    const delivered = "---\nname: outline\ndescription: Write outlines\n---\nSee [the guide](references/guide.md).\n";
    const files = { "SKILL.md": delivered, "references/guide.md": "# Guide\n", "references/more/list.md": "- one\n" };
    const otherVendor = {
      error: "This extension comes from another vendor, so it was not changed. To change it, create your own extension from it.",
    };
    const notHere = {
      error: "The files of this skill can't be changed in this installation, so it was not changed. Change it in its package and install the new version.",
    };
    const teamOnly = {
      runListVisibility: ["team:group"], runDataVisibility: ["team:group"], runExecuteVisibility: ["team:group"], allowRunSharing: false,
    } as const;
    const store = () => import("../../../../packages/skills/src/skills-store");
    /** Builds the catalog again from the folders, as every save does first. */
    const sync = async () => (await store()).syncInstalledSkillsToDatabase();
    const bundle = async (id: string) =>
      (await import("@/lib/skill-bundle-store")).readCurrentSkillBundleFromDatabase(id);

    async function setNamespace(instanceNamespace: string | null) {
      await cleanup.query(`DELETE FROM "${chatSchema}"."metadata" WHERE key = 'instance_identity'`);
      if (instanceNamespace) {
        await cleanup.query(`INSERT INTO "${chatSchema}"."metadata" (key, value) VALUES ('instance_identity', $1)`, [
          JSON.stringify({ instanceNamespace, instanceDisplayName: "Example" }),
        ]);
      }
    }
    beforeEach(() => {
      beforeNextReplace = undefined;
      afterNextReplace = undefined;
      afterNextRead = undefined;
      vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", join(storePath, "delivered"));
      return setNamespace("acme");
    });

    function stored(id: string) {
      const row = db.readSkillCatalogFromDatabase().skills.find((skill) => skill.id === id);
      if (!row) throw new Error("Missing skill " + id);
      return row;
    }
    /** Another writer's change of one stored skill. */
    function patchSkill(id: string, patch: Record<string, unknown>) {
      const { skills, skillPackages: packages } = db.readSkillCatalogFromDatabase();
      db.replaceSkillCatalogInDatabase({
        skillPackages: packages as Array<{ id: string }>,
        skills: (skills as Array<{ id: string }>).map((row) => (row.id === id ? { ...row, ...patch, id } : row)),
      });
    }
    /** All of the stored row but the three values that an edit of the text sets. */
    function apartFromText(id: string) {
      const { content: _content, updatedAt: _updatedAt, source, ...rest } = stored(id) as Record<string, unknown> & {
        source?: { revision: { kind: string } };
      };
      // A row that was never edited may lack the flag, which means the same as false.
      return { ...rest, isCustomSkill: rest.isCustomSkill ?? false, source: source ? { ...source, revision: source.revision.kind } : null };
    }

    async function writeFiles(dir: string, set: Record<string, string>) {
      for (const [name, body] of Object.entries(set)) {
        await mkdir(dirname(join(dir, name)), { recursive: true });
        await writeFile(join(dir, name), body);
      }
    }
    async function filesOf(id: string) {
      const dir = dirname(String(stored(id).sourcePath));
      const entries = await Promise.all(Object.keys(files).map(async (name) => [name, await readFile(join(dir, name), "utf8")]));
      return Object.fromEntries(entries) as Record<string, string>;
    }

    async function edit(skillId: string, platformRole = "platform_admin", description?: string) {
      const { createSkillsPrimitiveHandlers } = await import("../../../../packages/skills/src/mcp/handlers");
      const actor = { actorType: "human", source: "ui", userId: "editor", principalId: "editor", orgId: "org", platformRole } as const;
      return createSkillsPrimitiveHandlers().skills_installed_upsert({
        primitiveName: "skills_installed_upsert", actor: actor as never, mode: "deterministic", input: { skillId, content: text, description },
      });
    }

    /** A skill of a package from GitHub, whose package alone has an access rule. */
    async function fromGitHub(repository: string) {
      const packageId = `github:${repository}`;
      const repositoryPath = join(storePath, "legacy", repository.replace("/", "-").toLowerCase());
      await writeFiles(join(repositoryPath, "skills", "outline"), files);
      const { upsertRepositoryBackedSkillPackage, writeSkillPackageAccessPolicy } = await store();
      const { skills } = await upsertRepositoryBackedSkillPackage({
        packageId, name: repository, slug: repository.replace("/", "-").toLowerCase(), description: "Notes.",
        repositoryUrl: `https://github.com/${repository}`, repositoryPath,
      });
      const id = skills[0]!.id;
      await writeFile(join(repositoryPath, ".cinatra-skill-source.json"), JSON.stringify({ packageId }));
      expect(await writeSkillPackageAccessPolicy(packageId, teamOnly as never)).toEqual({ ok: true });
      db.updateSkillPrefillTextInDatabase(id, "Write an outline");
      await sync();
      return { id, packageId };
    }

    /** A skill that an extension brings, registered as at a start. */
    async function fromExtension(vendor: string, slug: string) {
      const dir = join(storePath, "source", "extensions", vendor, slug, "skills", "outline");
      await writeFiles(dir, files);
      const { registerExtensionSkill } = await import("../../../../packages/skills/src/register-extension-skill");
      const start = () => registerExtensionSkill({
        skillId: `@${vendor}/${slug}:outline`, packageName: `@${vendor}/${slug}`, skillMdPath: join(dir, "SKILL.md"),
      });
      const { id } = await start();
      await sync();
      return { id, dir, start };
    }

    async function access(id: string) {
      const catalog = await skillPackages.readSkillsCatalogSnapshot();
      return skillPackages.resolveEffectiveSkillAccessPolicy(catalog.skills.find((skill) => skill.id === id)!, catalog.skillPackages);
    }

    it("of an own package from GitHub is refused, and package, access rule, text, prompt text and files stay", async () => {
      const { id, packageId } = await fromGitHub("Acme/notes");
      const row = stored(id);
      const revision = await bundle(id);
      expect(row).toMatchObject({ packageId, prefillText: "Write an outline", content: delivered });

      expect(await edit(id)).toEqual(notHere);
      await sync();
      expect(stored(id)).toEqual(row);
      expect(await access(id)).toMatchObject({ runListVisibility: ["team:group"] });
      expect(await filesOf(id)).toEqual(files);
      expect(await bundle(id)).toEqual(revision);
    }, 120_000);

    it("that is refused leaves a skill with an access rule of its own as it was", async () => {
      const ownRule = { ...teamOnly, runListVisibility: ["team:other-group"] };
      for (const [repository, role, answer] of [
        ["acme/own-rule", "platform_admin", notHere],
        ["other/own-rule", "platform_admin", otherVendor],
        ["acme/own-rule-member", "member", { error: "Access denied. You do not have permission to update this skill." }],
        ["other/own-rule-member", "member", { error: "Access denied. You do not have permission to update this skill." }],
      ] as const) {
        const { id } = await fromGitHub(repository);
        expect(await (await store()).writeSkillAccessPolicy(id, ownRule as never)).toEqual({ ok: true });
        const row = stored(id);
        expect(row).toMatchObject({ accessPolicy: { runListVisibility: ["team:other-group"] } });
        expect(await edit(id, role)).toEqual(answer);
        expect(stored(id)).toEqual(row);
        expect(await access(id)).toMatchObject({ runListVisibility: ["team:other-group"] });
      }
    }, 120_000);

    it("of an own extension's skill keeps the folder, the origin, the prompt text and the other files, until the next start or version", async () => {
      const { id, dir, start } = await fromExtension("acme", "outlines");
      db.updateSkillPrefillTextInDatabase(id, "Write an outline");
      const before = apartFromText(id);
      const updatedAt = String(stored(id).updatedAt);
      expect(before).toMatchObject({ source: { origin: "extension" }, isCustom: false, prefillText: "Write an outline" });

      expect(await edit(id)).toMatchObject({ content: text, message: "The next start replaces this change." });
      expect(stored(id).content).toBe(text);
      expect(apartFromText(id)).toEqual(before);
      expect(await filesOf(id)).toEqual({ ...files, "SKILL.md": text });
      expect(stored(id)).toMatchObject({ source: { revision: { value: createHash("sha256").update(text).digest("hex") } } });
      expect(String(stored(id).updatedAt) > updatedAt).toBe(true);
      // The new revision lists all files, those in references as they were.
      const revision = await bundle(id);
      expect(Object.fromEntries((revision?.files ?? []).map((file) => [file.path, file.bytes.toString("utf8")])))
        .toEqual({ ...files, "SKILL.md": text });
      expect(db.readSkillActiveRevisionFromDatabase(id)).toMatchObject({ activeRevisionId: revision?.revisionId, content: text });

      await start();
      expect(stored(id).content).toBe(delivered);
      expect(await filesOf(id)).toEqual(files);

      expect(await edit(id)).toMatchObject({ content: text, message: "The next start replaces this change." });
      expect(stored(id).content).toBe(text);
      expect(await filesOf(id)).toEqual({ ...files, "SKILL.md": text });
      await writeFile(join(dir, "SKILL.md"), delivered + "Second version.\n");
      await start();
      expect(stored(id).content).toBe(delivered + "Second version.\n");
      expect(await filesOf(id)).toEqual({ ...files, "SKILL.md": delivered + "Second version.\n" });
      expect(apartFromText(id)).toEqual({ ...before, prefillText: stored(id).prefillText });
    }, 120_000);

    it("of an own installed agent's skill stays until the next version of the agent", async () => {
      // As an installation of an agent registers its skills; no start does it again.
      const install = async (content: string) => (await store()).upsertSkill({
        type: "agent", packageName: "@acme/notes-agent", agentId: "@acme/notes-agent", name: "outline", description: "Write outlines",
        content, skillId: "custom:acme-notes-agent:outline", prefillText: "-",
      });
      const { id } = await install(delivered);
      await sync();
      const before = apartFromText(id);
      expect(await edit(id)).toMatchObject({ content: text, message: "The next version of the extension replaces this change." });
      expect(stored(id).content).toBe(text);
      expect(apartFromText(id)).toEqual(before);
      await install(delivered + "Second version.\n");
      expect(stored(id).content).toBe(delivered + "Second version.\n");
    }, 120_000);

    it("stores a new description when one is given", async () => {
      const { id } = await fromExtension("acme", "described");
      expect(await edit(id, "platform_admin", "Write short outlines")).toMatchObject({ description: "Write short outlines" });
      expect(stored(id)).toMatchObject({ content: text, description: "Write short outlines" });
    }, 120_000);

    it("does not change a skill of another vendor, from GitHub, of an extension or of an agent", async () => {
      const { registerPackageAgentSkill } = await import("../../../../packages/skills/src/register-extension-skill");
      const { dir } = await fromExtension("other", "outline-agent");
      const agentSkill = await registerPackageAgentSkill({
        skillId: "@other/outline-agent:agent-outline", packageName: "@other/outline-agent", agentId: "@other/outline-agent",
        skillMdPath: join(dir, "SKILL.md"),
      });
      for (const { id } of [await fromGitHub("other/notes"), await fromExtension("other", "outlines"), agentSkill]) {
        const row = stored(id);
        const before = await filesOf(id);
        const revision = db.readSkillActiveRevisionFromDatabase(id);
        expect(await edit(id)).toEqual(otherVendor);
        expect(stored(id)).toEqual(row);
        expect(await filesOf(id)).toEqual(before);
        expect(db.readSkillActiveRevisionFromDatabase(id)).toEqual(revision);
      }
    }, 120_000);

    it("does not change another vendor's skill that an earlier save filed under a custom package", async () => {
      const { id } = await fromExtension("other", "filed");
      await (await store()).upsertSkill({ skillId: id, type: "organization", packageName: "Filed", name: "Outline", content: "Earlier edit." });
      await sync();
      const row = stored(id);
      expect(row).toMatchObject({ packageId: "custom:filed", source: { origin: "custom" } });
      expect(await edit(id)).toEqual(otherVendor);
      expect(stored(id)).toEqual(row);
      expect(await readFile(String(row.sourcePath), "utf8")).toBe("Earlier edit.");
    }, 120_000);

    // The superuser may write every file, so there the case does not exist.
    it.skipIf(process.getuid?.() === 0)("writes nothing when the file of the skill is read-only", async () => {
      const { id } = await fromExtension("acme", "read-only");
      const row = stored(id);
      await chmod(String(row.sourcePath), 0o444);
      expect(await edit(id)).toEqual(notHere);
      expect(stored(id)).toEqual(row);
      expect(await filesOf(id)).toEqual(files);
    }, 120_000);

    it.skipIf(process.getuid?.() === 0)("writes nothing when the file is missing in a read-only folder", async () => {
      const { id } = await fromExtension("acme", "read-only-folder");
      const row = stored(id);
      const revision = db.readSkillActiveRevisionFromDatabase(id);
      const folder = dirname(String(row.sourcePath));
      rmSync(String(row.sourcePath));
      await chmod(folder, 0o555);
      try {
        expect(await edit(id)).toEqual(notHere);
      } finally {
        await chmod(folder, 0o755);
      }
      expect(stored(id)).toEqual(row);
      expect(db.readSkillActiveRevisionFromDatabase(id)).toEqual(revision);
    }, 120_000);

    it("writes nothing when a file stands where the folder of the skill should be", async () => {
      const { id } = await fromExtension("acme", "no-folder");
      const revision = db.readSkillActiveRevisionFromDatabase(id);
      patchSkill(id, { sourcePath: join(String(stored(id).sourcePath), "SKILL.md") });
      const row = stored(id);
      expect(await edit(id)).toEqual(notHere);
      expect(stored(id)).toEqual(row);
      expect(db.readSkillActiveRevisionFromDatabase(id)).toEqual(revision);
    }, 120_000);

    it("creates a missing folder and file again", async () => {
      const { id } = await fromExtension("acme", "missing-folder");
      const file = String(stored(id).sourcePath);
      rmSync(dirname(dirname(file)), { recursive: true });
      expect(await edit(id)).toMatchObject({ content: text });
      expect(stored(id).content).toBe(text);
      expect(await readFile(file, "utf8")).toBe(text);
    }, 120_000);

    it("says that the text is saved when its file can't be written afterwards", async () => {
      const { id } = await fromExtension("acme", "file-failed");
      const file = String(stored(id).sourcePath);
      afterNextReplace = () => {
        rmSync(file);
        mkdirSync(file);
      };
      await expect(edit(id)).rejects.toThrow("The new text is saved, but the file of the skill could not be written.");
      expect(stored(id).content).toBe(text);
    }, 120_000);

    it("does not bring back the file of a skill that was deleted in the meantime", async () => {
      const { id, start } = await fromExtension("acme", "deleted");
      const file = String(stored(id).sourcePath);
      const deleteSkill = () => {
        const { skills, skillPackages: packages } = db.readSkillCatalogFromDatabase();
        db.replaceSkillCatalogInDatabase({
          skillPackages: packages as Array<{ id: string }>,
          skills: (skills as Array<{ id: string }>).filter((row) => row.id !== id),
        });
        rmSync(dirname(file), { recursive: true });
      };
      // Before the stored row is read for the file, and between that reading and the write.
      for (const between of [deleteSkill, () => { afterNextRead = deleteSkill; }]) {
        await start();
        afterNextReplace = between;
        expect(await edit(id)).toMatchObject({ content: text });
        expect([afterNextReplace, afterNextRead]).toEqual([undefined, undefined]);
        expect(db.readSkillCatalogFromDatabase().skills.some((skill) => skill.id === id)).toBe(false);
        await expect(readFile(file, "utf8")).rejects.toThrow("ENOENT");
      }
    }, 120_000);

    it("leaves the text of the last save in the file when another save comes between", async () => {
      const { id } = await fromExtension("acme", "two-saves");
      const other = "Another writer's text";
      const otherSave = () => {
        patchSkill(id, { content: other });
        writeFileSync(String(stored(id).sourcePath), other);
      };
      for (const between of [otherSave, () => { afterNextRead = otherSave; }]) {
        afterNextReplace = between;
        expect(await edit(id)).toMatchObject({ content: text });
        expect([afterNextReplace, afterNextRead]).toEqual([undefined, undefined]);
        expect(stored(id).content).toBe(other);
        expect(await readFile(String(stored(id).sourcePath), "utf8")).toBe(other);
      }
    }, 120_000);

    it("changes no skill of an extension in an instance without a namespace", async () => {
      const { id } = await fromExtension("cinatra-ai", "outlines");
      await setNamespace(null);
      const row = stored(id);
      expect(await edit(id)).toEqual(otherVendor);
      expect(stored(id)).toEqual(row);
    }, 120_000);

    it("of a person's own shared skill keeps it in the personal package, with its owner, access and prompt text", async () => {
      const { upsertCustomSkill, writeSkillAccessPolicy, listCustomSkills } = await store();
      const { id } = await upsertCustomSkill({ ownerUserId: "writer", agentId: "@other/outline-agent", name: "Shared draft", content: "Use short headings." });
      expect(await writeSkillAccessPolicy(id, teamOnly as never)).toEqual({ ok: true });
      db.updateSkillPrefillTextInDatabase(id, "Write a draft");
      await sync();
      const before = apartFromText(id);
      expect(before).toMatchObject({ packageId: "custom:personal-skills", level: "team", prefillText: "Write a draft" });

      const answer = await edit(id);
      expect(answer).toMatchObject({ content: text });
      expect(answer).not.toHaveProperty("message");
      expect(apartFromText(id)).toEqual(before);
      expect(await readFile(String(stored(id).sourcePath), "utf8")).toBe(text);
      expect((await listCustomSkills("writer")).map((skill) => skill.id)).toContain(id);
    }, 120_000);

    it("changes a team's own skill that carries another vendor's package name", async () => {
      const { id } = await (await store()).createSkillFromTemplate({ name: "Team outline", packageName: "@other/notes", content: "Use short headings." });
      await sync();
      const before = apartFromText(id);
      expect(await edit(id)).toMatchObject({ content: text });
      expect(stored(id).content).toBe(text);
      expect(apartFromText(id)).toEqual(before);
    }, 120_000);

    it("writes nothing when the skill lies in the store of delivered packages", async () => {
      const { getExtensionStoreSkillRootPath } = await import("../../../../packages/skills/src/extension-store-root");
      const repositoryPath = join(getExtensionStoreSkillRootPath(), "acme-delivered", "digest");
      expect(repositoryPath.startsWith(storePath)).toBe(true);
      await writeFiles(join(repositoryPath, "skills", "outline"), files);
      const { skills: [{ id }] } = await (await store()).upsertRepositoryBackedSkillPackage({
        packageId: "verdaccio:@acme/delivered", catalogSkillIdPrefix: "@acme/delivered", name: "@acme/delivered", slug: "acme-delivered",
        description: "Notes.", repositoryUrl: "https://registry.example.com", repositoryPath, extensionRegistered: true,
      });
      await sync();
      const row = stored(id);
      expect(await edit(id)).toEqual(notHere);
      expect(stored(id)).toEqual(row);
      expect(await filesOf(id)).toEqual(files);
    }, 120_000);

    it("decides again when the namespace changes before the write", async () => {
      const { id } = await fromExtension("acme", "renamed");
      const row = stored(id);
      beforeNextReplace = () => db.writeMetadataValueToDatabase("instance_identity", { instanceNamespace: "other", instanceDisplayName: "Example" });
      expect(await edit(id)).toEqual(otherVendor);
      expect(beforeNextReplace).toBeUndefined();
      expect(stored(id)).toEqual(row);
      expect(await filesOf(id)).toEqual(files);
    }, 120_000);

    it("decides again when the skill or the access to it changes before the write", async () => {
      const { id } = await fromExtension("acme", "moved");
      beforeNextReplace = () => patchSkill(id, { accessPolicy: teamOnly });
      expect(await edit(id)).toMatchObject({ content: text });
      expect(stored(id)).toMatchObject({ content: text, accessPolicy: { runListVisibility: ["team:group"] } });

      const { id: personal } = await (await store()).upsertCustomSkill({ ownerUserId: "editor", agentId: "a", name: "Given away", content: "Mine." });
      await sync();
      beforeNextReplace = () => patchSkill(personal, { ownerUserId: "someone-else", scope: "someone-else" });
      expect(await edit(personal, "member")).toEqual({ error: expect.stringContaining("Access denied") });
      expect(stored(personal)).toMatchObject({ content: "Mine.", ownerUserId: "someone-else" });
    }, 120_000);
  });

  afterAll(async () => {
    beforeNextReplace = undefined;
    try {
      await cleanup.query(`DROP SCHEMA IF EXISTS "${chatSchema}" CASCADE`);
    } finally {
      await Promise.all([cleanup.end(), rm(storePath, { recursive: true, force: true })]);
    }
  }, 120_000);
});
