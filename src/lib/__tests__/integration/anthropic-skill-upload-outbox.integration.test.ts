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
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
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

vi.mock("@/lib/database", async () => {
  const db = await vi.importActual<Database>("../../database");
  return {
    ...db,
    replaceSkillCatalogInDatabase(input: Parameters<Database["replaceSkillCatalogInDatabase"]>[0]) {
      // Only a guarded write takes the hook: a rebuild of the catalog can come first.
      const hook = input.rowGuard && beforeNextReplace;
      if (hook) beforeNextReplace = undefined;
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

/** Every file and folder that the code reads, by path. */
const fileReads = vi.hoisted((): string[] => []);
const recordReads = vi.hoisted(() => (actual: Record<string, unknown>) => {
  const recorded = { ...actual };
  for (const name of ["readFile", "readFileSync", "readdir", "readdirSync", "open", "openSync", "createReadStream", "opendir", "opendirSync", "copyFile", "copyFileSync", "cp", "cpSync"]) {
    const read = actual[name] as ((...args: unknown[]) => unknown) | undefined;
    if (read) recorded[name] = (...args: unknown[]) => (fileReads.push(String(args[0])), read(...args));
  }
  return { ...recorded, default: recorded };
});
vi.mock("node:fs", async (original) => recordReads(await original()));
vi.mock("fs", async (original) => recordReads(await original()));
vi.mock("node:fs/promises", async (original) => recordReads(await original()));
vi.mock("fs/promises", async (original) => recordReads(await original()));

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
    writeSkillsStorageConfig({ storePath, dataPath: storePath + "-data" });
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

  // cinatra#8059: the tool changes the text and the description of a stored skill, and nothing else.
  describe("an edit with skills_installed_upsert", () => {
    const text = "---\nname: outline\ndescription: Write outlines\n---\nUse numbered headings.\n";
    const delivered = "---\nname: outline\ndescription: Write outlines\n---\nSee [the guide](references/guide.md).\n";
    const files = { "SKILL.md": delivered, "references/guide.md": "# Guide\n", "references/more/list.md": "- one\n" };
    const bundleOf = (set: Record<string, string>) => Object.entries(set).map(([path, body]) => ({ path, bytes: Buffer.from(body), isRouter: path === "SKILL.md" }));
    const inUse = { error: "Another skill uses the same file, so this skill was not changed." };
    const teamOnly = {
      runListVisibility: ["team:group"], runDataVisibility: ["team:group"], runExecuteVisibility: ["team:group"], allowRunSharing: false,
    } as const;
    const store = () => import("../../../../packages/skills/src/skills-store");
    const registrars = () => import("../../../../packages/skills/src/register-extension-skill");
    /** Builds the catalog again from the folders. */
    const sync = async () => (await store()).syncInstalledSkillsToDatabase();
    beforeEach(() => {
      beforeNextReplace = undefined;
    });

    const rows = () => {
      const byId = (left: Record<string, unknown>, right: Record<string, unknown>) => (String(left.id) < String(right.id) ? -1 : 1);
      const { skills, skillPackages: packages } = db.readSkillCatalogFromDatabase();
      // A rebuild writes a missing mark of a personal skill as false.
      return { skills: skills.map((row): Record<string, unknown> => ({ ...row, isCustomSkill: row.isCustomSkill === true })).sort(byId), skillPackages: [...packages].sort(byId) };
    };
    function stored(id: string) {
      const row = rows().skills.find((skill) => skill.id === id);
      if (!row) throw new Error("Missing skill " + id);
      return row as Record<string, unknown> & { sourcePath: string };
    }
    /** What an edit leaves alone: the row without its text, and the package rows. */
    function untouched(id: string) {
      const { content: _content, updatedAt: _updatedAt, source, ...row } = stored(id);
      const { revision: _revision, ...place } = (source ?? {}) as Record<string, unknown>;
      return { row, place, packages: rows().skillPackages };
    }
    function patchSkill(id: string, patch: Record<string, unknown> | null) {
      const { skills, skillPackages: packages } = rows();
      db.replaceSkillCatalogInDatabase({
        skillPackages: packages as Array<{ id: string }>,
        skills: (skills as Array<{ id: string }>).flatMap((row) => (row.id !== id ? [row] : patch ? [{ ...row, ...patch, id }] : [])),
      });
    }
    async function writeFiles(dir: string, set: Record<string, string>) {
      for (const [name, body] of Object.entries(set)) {
        await mkdir(dirname(join(dir, name)), { recursive: true });
        await writeFile(join(dir, name), body);
      }
    }
    async function filesOf(id: string) {
      const dir = dirname(stored(id).sourcePath);
      const entries = await Promise.all(Object.keys(files).map(async (name) => [name, await readFile(join(dir, name), "utf8")]));
      return Object.fromEntries(entries) as Record<string, string>;
    }
    /** The files of the current revision, as recorded in the database. */
    async function recorded(id: string) {
      const { readCurrentSkillBundleFromDatabase } = await import("../../skill-bundle-store");
      return Object.fromEntries(readCurrentSkillBundleFromDatabase(id)!.files.map((file) => [file.path, file.bytes.toString("utf8")]));
    }
    async function edit(skillId: string, input: { userId?: string; platformRole?: string; description?: string; atRightsCheck?: () => void } = {}) {
      const { createSkillsPrimitiveHandlers } = await import("../../../../packages/skills/src/mcp/handlers");
      const { userId = "admin", platformRole = "platform_admin", description } = input;
      let { atRightsCheck } = input;
      const actor = {
        actorType: "human", source: "ui", userId, principalId: userId, platformRole,
        // The rights check reads the organization after it has read the skill.
        get orgId() {
          const change = atRightsCheck;
          atRightsCheck = undefined;
          change?.();
          return "org";
        },
      };
      return createSkillsPrimitiveHandlers().skills_installed_upsert({
        primitiveName: "skills_installed_upsert", actor: actor as never, mode: "deterministic", input: { skillId, content: text, description },
      });
    }
    /** A skill that an extension brings, registered as at a start. */
    async function fromExtension(directory: string, skillId: string, root = "extensions") {
      const dir = join(storePath, "source", root, directory, "skills", skillId.split(":")[1]!);
      await writeFiles(dir, files);
      const { registerExtensionSkill } = await registrars();
      const start = () => registerExtensionSkill({ skillId, packageName: skillId.split(":")[0]!, skillMdPath: join(dir, "SKILL.md") });
      await start();
      await sync();
      return { id: skillId, dir, start };
    }

    /** Edits the skill and expects its new text at the same place, with all the rest as it was, also after a rebuild. */
    async function expectOnlyTextChanged(id: string, others: Record<string, string>) {
      await sync();
      const before = untouched(id);
      const recordedBefore = await recorded(id);
      if (Object.keys(others).length > 0) expect(recordedBefore).toEqual(others);
      expect(await edit(id)).toMatchObject({ id, content: text });
      expect(await recorded(id)).toEqual({ ...recordedBefore, "SKILL.md": text });
      for (const rebuild of [async () => undefined, sync]) {
        await rebuild();
        expect(stored(id).content).toBe(text);
        expect(stored(id).source).toMatchObject({ revision: { value: createHash("sha256").update(text).digest("hex") } });
        expect(untouched(id)).toEqual(before);
        expect(await readFile(stored(id).sourcePath, "utf8")).toBe(text);
        if (Object.keys(others).length > 0) expect(await filesOf(id)).toEqual({ ...others, "SKILL.md": text });
      }
      // The recorded revision is the folder as it is now.
      const { captureSkillBundleFromDisk } = await import("../../skill-bundle-store");
      expect(await captureSkillBundleFromDisk(id, stored(id).sourcePath)).toMatchObject({ changed: false, authorityOwnedDivergence: false });
    }

    it("leaves the skills of two chat extensions in the folders of their extensions", async () => {
      const first = await fromExtension("cinatra-ai/chat-assistant-core-skill", "@cinatra-ai/chat:first");
      const second = await fromExtension("cinatra-ai/company-research-skill", "@cinatra-ai/chat:second");
      for (const { id } of [first, second]) await expectOnlyTextChanged(id, files);
      expect(stored(first.id).sourcePath).toBe(join(storePath, "workspace/cinatra-ai/chat-assistant-core-skill/skills/first/SKILL.md"));
      expect(stored(second.id).sourcePath).toBe(join(storePath, "workspace/cinatra-ai/company-research-skill/skills/second/SKILL.md"));
    }, 120_000);

    it.each(["team:group", "owner", "nobody"])("leaves an agent's skill that is shared with %s a skill of that agent", async (token) => {
      const { upsertSkill, writeSkillAccessPolicy } = await store();
      const agentId = `@acme/${token.split(":")[0]}-agent`;
      const { id, sourcePath } = await upsertSkill({
        type: "agent", packageName: agentId, agentId, name: "outline", content: delivered, prefillText: "-", bundleFiles: bundleOf(files),
        skillId: `custom:${agentId.slice(1).replace("/", "-")}:outline`,
      });
      await writeFiles(dirname(sourcePath!), files);
      if (token !== "nobody") expect(await writeSkillAccessPolicy(id, { ...teamOnly, runListVisibility: [token] } as never)).toEqual({ ok: true });
      await expectOnlyTextChanged(id, files);
      expect(await edit(id, { description: "Outlines for the agent" })).toMatchObject({ id });
      expect(stored(id).description).toBe("Outlines for the agent");
      expect(stored(id)).toMatchObject({ agentId, sourcePath });
    }, 120_000);

    it("leaves a skill that an extension brings for its agent a skill of both", async () => {
      const agentId = "@acme/brought-agent";
      const dir = join(storePath, "source/extensions/acme/brought-agent/skills/outline");
      await writeFiles(dir, files);
      const { registerPackageAgentSkill } = await registrars();
      const { id, sourcePath } = await registerPackageAgentSkill({ skillId: `${agentId}:outline`, packageName: agentId, agentId, skillMdPath: join(dir, "SKILL.md") });
      await expectOnlyTextChanged(id, files);
      expect(await edit(id, { description: "Outlines for the agent" })).toMatchObject({ id });
      expect(stored(id)).toMatchObject({ agentId, sourcePath, source: { origin: "extension" }, description: "Outlines for the agent" });
    }, 120_000);

    it("records each save, with the files of the skill and without a skill in a folder below", async () => {
      const { readSkillBundleHeadFromDatabase } = await import("../../skill-bundle-store");
      const { id, sourcePath } = await (await store()).upsertSkill({
        type: "team", packageName: "Nested", name: "Holder", content: delivered, prefillText: "-", bundleFiles: bundleOf(files),
      });
      await writeFiles(dirname(sourcePath!), files);
      const below = await fromExtension("nested/holder", "@nested/holder:outline");
      expect(stored(below.id).sourcePath).toBe(join(dirname(sourcePath!), "skills/outline/SKILL.md"));
      const revisions = new Set([readSkillBundleHeadFromDatabase(id)!.revisionId]);
      for (const saves of [2, 3]) {
        expect(await edit(id)).toMatchObject({ id });
        expect(revisions.add(readSkillBundleHeadFromDatabase(id)!.revisionId).size).toBe(saves);
        expect(await recorded(id)).toEqual({ ...files, "SKILL.md": text });
      }
      expect(await filesOf(below.id)).toEqual(files);
    }, 120_000);

    it("records the files that a rollback restored, not those in the folder", async () => {
      const { upsertSkill } = await store();
      const { readSkillBundleHeadFromDatabase } = await import("../../skill-bundle-store");
      const save = (set: Record<string, string>, skillId?: string) => upsertSkill({
        type: "team", packageName: "Rolled", name: "Back", content: set["SKILL.md"]!, prefillText: "-", bundleFiles: bundleOf(set), skillId,
      });
      const { id, sourcePath } = await save(files);
      const { revisionId } = readSkillBundleHeadFromDatabase(id)!;
      const newer = { "SKILL.md": delivered + "Newer.\n", "references/guide.md": "# Newer guide\n", "references/added.md": "Added.\n" };
      await save(newer, id);
      await writeFiles(dirname(sourcePath!), newer);
      const { rollbackCustomSkill } = await import("../../../../packages/skills/src/rollback");
      await rollbackCustomSkill({ skillId: id, targetRevisionId: revisionId, actor: { principalId: "admin", principalType: "HumanUser", platformRole: "platform_admin", roles: [], organizationId: "org" } as never });
      expect(await recorded(id)).toEqual(files);

      await rm(sourcePath!);
      expect(await edit(id)).toMatchObject({ id, sourcePath });
      expect(await recorded(id)).toEqual({ ...files, "SKILL.md": text });
      expect(await readFile(sourcePath!, "utf8")).toBe(text);
      expect(await readFile(join(dirname(sourcePath!), "references/added.md"), "utf8")).toBe("Added.\n");
    }, 120_000);

    it("leaves a skill of an extension a skill of it when an edit is rolled back", async () => {
      const { id } = await fromExtension("acme/undone", "@acme/undone:outline");
      const { readSkillBundleHeadFromDatabase } = await import("../../skill-bundle-store");
      const before = untouched(id);
      const { revisionId } = readSkillBundleHeadFromDatabase(id)!;
      expect(await edit(id)).toMatchObject({ content: text });
      const { rollbackCustomSkill } = await import("../../../../packages/skills/src/rollback");
      await rollbackCustomSkill({ skillId: id, targetRevisionId: revisionId, actor: { principalId: "admin", principalType: "HumanUser", platformRole: "platform_admin", roles: [], organizationId: "org" } as never });
      await sync();
      expect(stored(id).content).toBe(delivered);
      expect(untouched(id)).toEqual(before);
      expect(await recorded(id)).toEqual(files);
    }, 120_000);

    /** A team skill, stored at a place of its own that its names do not lead to. */
    async function atOwnPlace(name: string) {
      const { id } = await (await store()).createSkillFromTemplate({ name, packageName: "Own place", content: delivered });
      const folder = join(storePath, "workspace/own-place-moved", name.toLowerCase());
      const file = join(folder, "SKILL.md");
      await writeFiles(folder, { "SKILL.md": delivered });
      patchSkill(id, { sourcePath: file });
      return { id, folder, file };
    }
    const elsewhere = () => join(storePath, "elsewhere");
    const outside = () => storePath + "-data/outside";
    type Place = { folder: string; file: string };
    const replace = async (path: string, by: (path: string) => Promise<unknown>) => {
      await rm(path, { recursive: true, force: true });
      await by(path);
    };

    it.each<[string, (place: Place) => Promise<unknown>]>([
      ["the file is a folder", ({ file }) => replace(file, (at) => mkdir(at))],
      ["the file is a link to a file in the store", ({ file }) => replace(file, (at) => symlink(join(elsewhere(), "SKILL.md"), at))],
      ["the file is a link to a file outside the store", ({ file }) => replace(file, (at) => symlink(join(outside(), "SKILL.md"), at))],
      ["the file is a link to nothing", ({ file }) => replace(file, (at) => symlink(join(elsewhere(), "nothing.md"), at))],
      ["the file is a link to itself", ({ file }) => replace(file, (at) => symlink(at, at))],
      ["the folder is a link to a folder in the store", ({ folder }) => replace(folder, (at) => symlink(elsewhere(), at))],
      ["the folder is a link to a folder outside the store", ({ folder }) => replace(folder, (at) => symlink(outside(), at))],
      ["the folder is a link to nothing", ({ folder }) => replace(folder, (at) => symlink(join(elsewhere(), "nothing"), at))],
      ["the folder is a file", ({ folder }) => replace(folder, (at) => writeFile(at, "A file."))],
      ["the file cannot be written", ({ file }) => chmod(file, 0o444)],
      ["the folder of a missing file cannot be written", ({ folder, file }) => rm(file).then(() => chmod(folder, 0o555))],
      ["the folder cannot be entered", ({ folder }) => chmod(folder, 0)],
    ])("changes nothing, and reads no skill file, when %s", async (state, arrange) => {
      const { readSkillBundleHeadFromDatabase } = await import("../../skill-bundle-store");
      for (const dir of [elsewhere(), outside()]) await writeFiles(dir, { "SKILL.md": delivered });
      const place = await atOwnPlace(state.replaceAll(" ", "-"));
      const { mode } = await stat(place.folder);
      await arrange(place);
      const before = { ...rows(), head: readSkillBundleHeadFromDatabase(place.id) };
      fileReads.length = 0;
      const answer = await edit(place.id).catch((err: Error) => ({ error: err.message }));
      const reads = fileReads.filter((path) => path.startsWith(storePath));
      if (state.startsWith("the folder") && state.includes("cannot")) await chmod(place.folder, mode);
      expect(answer).toEqual({ error: expect.stringMatching(/cannot be written at its place in the store|outside the canonical skill store root/) });
      expect({ ...rows(), head: readSkillBundleHeadFromDatabase(place.id) }).toEqual(before);
      expect(reads).toEqual([]);
      for (const dir of [elsewhere(), outside()]) {
        expect(await readdir(dir)).toEqual(["SKILL.md"]);
        expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe(delivered);
      }
    }, 120_000);

    it.each<[string, (place: Place) => Promise<unknown>]>([
      ["the file is missing", ({ file }) => rm(file)],
      ["the folder is missing", ({ folder }) => rm(folder, { recursive: true })],
      ["the file can be written but not read", ({ file }) => chmod(file, 0o200)],
    ])("saves at the stored place when %s", async (state, arrange) => {
      const place = await atOwnPlace(state.replaceAll(" ", "-"));
      await arrange(place);
      expect(await edit(place.id)).toMatchObject({ content: text, sourcePath: place.file });
      await chmod(place.file, 0o600);
      expect(await readFile(place.file, "utf8")).toBe(text);
    }, 120_000);

    it.each<[string, (one: Place, two: Place) => Promise<unknown>]>([
      ["a hard link", (one, two) => replace(two.file, (at) => link(one.file, at))],
      ["a link to the file", (one, two) => replace(two.file, (at) => symlink(one.file, at))],
      ["a link to the folder", (one, two) => replace(two.folder, (at) => symlink(one.folder, at))],
      ["a link to the file, which is missing", (one, two) => replace(two.file, (at) => symlink(one.file, at)).then(() => rm(one.file))],
      ["a link to a link to the file, which is missing", async (one, two) => {
        const between = join(storePath, "between.md");
        await replace(between, (at) => symlink(one.file, at));
        await replace(two.file, (at) => symlink("../../../between.md", at));
        await rm(one.file);
      }],
      ["a link to the folder, and the file is missing", (one, two) => replace(two.folder, (at) => symlink(one.folder, at)).then(() => rm(one.file))],
    ])("changes nothing when another skill has the file through %s", async (way, arrange) => {
      const [one, two] = [await atOwnPlace("One-" + way.replaceAll(/\W/g, "-")), await atOwnPlace("Two-" + way.replaceAll(/\W/g, "-"))];
      await arrange(one, two);
      const before = rows();
      const now = async () => readFile(one.file, "utf8").catch(() => "missing");
      const textBefore = await now();
      expect(await edit(one.id)).toEqual(inUse);
      expect(await edit(two.id)).toHaveProperty("error");
      expect(rows()).toEqual(before);
      expect(await now()).toBe(textBefore);
    }, 120_000);

    it("accepts a store that is missing or a link to a folder, and not a link to nothing", async () => {
      const base = join(storePath, "stores");
      await mkdir(join(base, "real"), { recursive: true });
      await symlink(join(base, "real"), join(base, "linked"));
      await symlink(join(base, "nothing"), join(base, "lost"));
      const check = (root: string) => () => skillPackages.assertSkillFileCanBeSaved([], "id", join(base, root, "workspace/a/SKILL.md"), join(base, root));
      for (const root of ["real", "linked", "missing"]) expect(check(root)).not.toThrow();
      expect(check("lost")).toThrow("cannot be written at its place in the store");
      // The save writes through the link, so the longer path of the link counts.
      const long = "l".repeat(200);
      await symlink(join(base, "real"), join(base, long));
      const names = ["workspace", ...Array.from({ length: 18 }, () => "n".repeat(200))].join("/");
      const at = (root: string) => join(base, root, names, "m".repeat(4096 - "//SKILL.md".length - join(base, long, names).length), "SKILL.md");
      // One character more than a path can have, while its folder still fits.
      expect(at(long)).toHaveLength(4096);
      expect(() => skillPackages.assertSkillFileCanBeSaved([], "id", at("real"), join(base, "real"))).not.toThrow();
      expect(() => skillPackages.assertSkillFileCanBeSaved([], "id", at(long), join(base, long))).toThrow("cannot be written at its place in the store");
    });

    it.each([
      ["a folder", ["gone", "n".repeat(300)]],
      ["the folder of the skill, two missing folders down,", ["gone", "deeper", "n".repeat(300)]],
      ["the whole path", ["gone", ...Array.from({ length: 30 }, () => "n".repeat(200))]],
    ])("changes nothing when the name of %s is too long and nothing of it exists yet", async (what, names) => {
      const { readSkillBundleHeadFromDatabase } = await import("../../skill-bundle-store");
      const { id } = await atOwnPlace("Long-" + names.length);
      patchSkill(id, { sourcePath: join(storePath, "workspace", ...names, "SKILL.md") });
      const before = { ...rows(), head: readSkillBundleHeadFromDatabase(id) };
      const answer = await edit(id).catch((err: Error) => ({ error: err.message }));
      expect({ ...rows(), head: readSkillBundleHeadFromDatabase(id) }).toEqual(before);
      expect(answer).toEqual({ error: expect.stringContaining("cannot be written at its place in the store") });
      expect(await readdir(join(storePath, "workspace"))).not.toContain("gone");
    }, 120_000);

    it("finds a stored skill without a rebuild, and a skill that is only on disk with one", async () => {
      const place = await atOwnPlace("Stored");
      // A rebuild removes this row.
      const { skills, skillPackages: packages } = rows();
      const gone = { ...skills[0]!, id: "installed:gone:old", packageId: "installed:gone", isCustom: false, isCustomSkill: false, source: null };
      db.replaceSkillCatalogInDatabase({ skillPackages: packages as Array<{ id: string }>, skills: [...skills, gone] as Array<{ id: string }> });
      expect(await edit(place.id)).toMatchObject({ content: text });
      expect(rows().skills.some((row) => row.id === gone.id)).toBe(true);

      await writeFiles(join(storePath + "-data", "found", "skills", "outline"), files);
      fileReads.length = 0;
      expect(await edit("installed:found:outline")).toMatchObject({ id: "installed:found:outline", content: text });
      expect(rows().skills.some((row) => row.id === gone.id)).toBe(false);
      // The record of the reads works: a rebuild reads the skills on disk.
      expect(fileReads).toContain(join(storePath + "-data", "found", "skills", "outline", "SKILL.md"));
    }, 120_000);

    it("leaves a personal skill with its owner and its agent when an administrator edits it", async () => {
      const { id } = await (await store()).upsertCustomSkill({ ownerUserId: "writer", agentId: "@acme/notes-agent", name: "Draft", content: "Mine." });
      await expectOnlyTextChanged(id, {});
      expect(stored(id)).toMatchObject({ ownerUserId: "writer", agentId: "@acme/notes-agent", isCustomSkill: true, level: "personal" });
      const { sourcePath } = stored(id);
      await rm(sourcePath);
      expect(await edit(id, { userId: "writer", platformRole: "member", description: " Notes " })).toMatchObject({ id, description: "Notes" });
      expect(stored(id)).toMatchObject({ description: "Notes", sourcePath });
      expect(await readFile(sourcePath, "utf8")).toBe(text);
    }, 120_000);

    it("leaves the only skill of an extension under the access rule of its package", async () => {
      const { id } = await fromExtension("acme/single", "@acme/single:outline");
      const { writeSkillPackageAccessPolicy, resolveEffectiveSkillAccessPolicy } = await store();
      expect(await writeSkillPackageAccessPolicy(String(stored(id).packageId), teamOnly as never)).toEqual({ ok: true });
      await expectOnlyTextChanged(id, files);
      const { skills, skillPackages: packages } = await skillPackages.readSkillsCatalogSnapshot();
      expect(resolveEffectiveSkillAccessPolicy(skills.find((skill) => skill.id === id)!, packages)).toMatchObject(teamOnly);
    }, 120_000);

    it("keeps the edit and the other files until the extension starts again, which brings the text of the extension", async () => {
      const { id, dir, start } = await fromExtension("acme/started", "@acme/started:outline");
      await expectOnlyTextChanged(id, files);
      await fromExtension("acme/another", "@acme/another:outline");
      expect(await filesOf(id)).toEqual({ ...files, "SKILL.md": text });
      await start();
      expect(stored(id).content).toBe(delivered);
      expect(await filesOf(id)).toEqual(files);
      const next = { ...files, "SKILL.md": delivered + "Second version.\n" };
      expect(await edit(id)).toMatchObject({ content: text });
      await writeFiles(dir, next);
      await start();
      expect(await filesOf(id)).toEqual(next);
    }, 120_000);

    it("writes nothing when another skill has the same file, whichever of the two is edited", async () => {
      const { id } = await fromExtension("other/short", "@other/short:outline", "mounted");
      const team = await (await store()).createSkillFromTemplate({ name: "Outline", packageName: "Other short", content: delivered });
      expect(team.sourcePath).toBe(stored(id).sourcePath);
      const before = rows();
      for (const skillId of [team.id, id]) {
        expect(await edit(skillId)).toEqual(inUse);
        expect(rows()).toEqual(before);
        expect(await filesOf(id)).toEqual(files);
      }
      await rm(team.sourcePath!);
      expect(await edit(id)).toEqual(inUse);
    }, 120_000);

    it("saves a skill that lies outside the store in the store, unless another skill has that file", async () => {
      const repositoryPath = join(storePath + "-data", "workspace", "acme", "guides");
      const packageId = "github:acme/guides";
      await writeFiles(join(repositoryPath, "skills", "outline"), files);
      await writeFile(join(repositoryPath, ".cinatra-skill-source.json"), JSON.stringify({ packageId }));
      const { skills } = await (await store()).upsertRepositoryBackedSkillPackage({
        packageId, name: "acme/guides", slug: "acme-guides", description: "Guides.", repositoryUrl: "https://github.com/acme/guides", repositoryPath,
      });
      const { id } = skills[0]!;
      const place = join(storePath, "workspace/acme-guides/outline/SKILL.md");
      const team = await (await store()).createSkillFromTemplate({ name: "Outline", packageName: "Acme guides", content: delivered });
      expect(team.sourcePath).toBe(place);
      const before = rows();
      expect(await edit(id)).toEqual(inUse);
      expect(rows()).toEqual(before);
      expect(await readFile(place, "utf8")).toBe(delivered);

      patchSkill(team.id, null);
      expect(await edit(id)).toMatchObject({ content: text, sourcePath: place });
      expect(await readFile(place, "utf8")).toBe(text);
      expect(await readFile(join(repositoryPath, "skills/outline/SKILL.md"), "utf8")).toBe(delivered);
    }, 120_000);

    it("saves over the skill as it is at the write, and only for a person who may still change it", async () => {
      const { upsertCustomSkill } = await store();
      const skill = (name: string) => upsertCustomSkill({ ownerUserId: "writer", agentId: "a", name, content: "Mine." });
      const [described, given, deleted] = [await skill("Described"), await skill("Given"), await skill("Deleted")];
      await sync();
      const writer = { userId: "writer", platformRole: "member" };
      beforeNextReplace = () => patchSkill(described.id, { description: "Changed meanwhile" });
      expect(await edit(described.id, writer)).toMatchObject({ content: text, description: "Changed meanwhile" });
      expect(beforeNextReplace).toBeUndefined();

      beforeNextReplace = () => patchSkill(given.id, { ownerUserId: "someone-else", scope: "someone-else" });
      expect(await edit(given.id, writer)).toMatchObject({ error: expect.stringContaining("Access denied") });
      expect(stored(given.id)).toMatchObject({ content: "Mine.", ownerUserId: "someone-else" });

      const moved = await skill("Moved");
      const atRightsCheck = () => patchSkill(moved.id, { ownerUserId: "someone-else", scope: "someone-else" });
      expect(await edit(moved.id, { ...writer, atRightsCheck })).toMatchObject({ error: expect.stringContaining("Access denied") });
      expect(stored(moved.id)).toMatchObject({ content: "Mine.", ownerUserId: "someone-else" });

      const alsoDeleted = await skill("Also deleted");
      beforeNextReplace = () => patchSkill(deleted.id, null);
      expect(await edit(deleted.id, writer)).toMatchObject({ error: expect.stringContaining("not found") });
      expect(await edit(alsoDeleted.id, { ...writer, atRightsCheck: () => patchSkill(alsoDeleted.id, null) })).toMatchObject({ error: expect.stringContaining("not found") });
      expect(rows().skills.some((row) => [deleted.id, alsoDeleted.id].includes(String(row.id)))).toBe(false);
    }, 120_000);
  });

  afterAll(async () => {
    beforeNextReplace = undefined;
    try {
      await cleanup.query(`DROP SCHEMA IF EXISTS "${chatSchema}" CASCADE`);
    } finally {
      await Promise.all([cleanup.end(), ...[storePath, storePath + "-data"].map((dir) => rm(dir, { recursive: true, force: true }))]);
    }
  }, 120_000);
});
