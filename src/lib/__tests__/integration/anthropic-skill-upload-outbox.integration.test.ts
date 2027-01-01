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
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readdir, open as openFile, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { constants, readFileSync, renameSync, writeFileSync } from "node:fs";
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
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import type { McpRequestContext } from "@cinatra-ai/mcp-server/request-context";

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

// The real bridge starts a thread for every call, and this file makes thousands of
// calls: that was most of its time. Here one thread answers all of them. As in the
// real one, each call has its own connection and reads the environment of its moment:
// the setup of the schema holds a lock until its connection ends, and a test sets
// PGOPTIONS.
vi.mock("@/lib/postgres-sync", async (original) => {
  const real = await original<typeof import("@/lib/postgres-sync")>();
  type Input = Parameters<typeof real.runPostgresQueriesSync>[0];
  const threads = await import("node:worker_threads");
  const { MessageChannel, receiveMessageOnPort, Worker } = threads;
  const { port1, port2 } = new MessageChannel();
  const answered = new Int32Array(new SharedArrayBuffer(4));
  let worker: InstanceType<typeof Worker> | undefined;
  let silent = false;
  const source = `
    const { workerData: { port, answered } } = require("node:worker_threads");
    const { Client } = require("pg");
    port.on("message", async ({ connectionString, queries, transaction }) => {
      const client = new Client({ connectionString });
      let answer;
      try {
        await client.connect();
        if (transaction) await client.query("BEGIN");
        const results = [];
        for (const { text, values, skipWhen } of queries) {
          if (skipWhen && results[skipWhen.result]?.rows[0]?.[skipWhen.column] === true) {
            results.push({ rows: [], rowCount: 0 });
            continue;
          }
          const { rows, rowCount } = await client.query(text, values || []);
          results.push({ rows, rowCount: rowCount ?? 0 });
        }
        if (transaction) await client.query("COMMIT");
        answer = JSON.stringify({ results });
      } catch (error) {
        if (transaction) await client.query("ROLLBACK").catch(() => {});
        answer = JSON.stringify({ error: { name: error.name, message: error.message, code: error.code, stack: error.stack } });
      }
      await client.end().catch(() => {});
      port.postMessage(answer);
      Atomics.store(answered, 0, 1);
      Atomics.notify(answered, 0);
    });`;
  return {
    ...real,
    runPostgresQueriesSync: (input: Input) => {
      if (!worker) {
        worker = new Worker(source, { eval: true, env: threads.SHARE_ENV, workerData: { port: port2, answered }, transferList: [port2] });
        worker.unref();
      }
      Atomics.store(answered, 0, 0);
      port1.postMessage({ connectionString: input.connectionString, queries: input.queries, transaction: input.transaction === true });
      // The signal of the call before this one can come as late as now and end a wait
      // too: only the value says that this answer is there.
      const until = Date.now() + (input.timeoutMs ?? 30_000);
      while (!silent && Atomics.load(answered, 0) === 0) {
        silent = Atomics.wait(answered, 0, 0, Math.max(0, until - Date.now())) === "timed-out";
      }
      // An answer that comes after this would be taken for that of a later call.
      if (silent) throw new Error("Timed out while executing Postgres query.");
      return real.resultsOrThrow(JSON.parse(receiveMessageOnPort(port1)!.message as string));
    },
  };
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

/** The requests in a schema: that of the first suite, unless another suite names its own. */
const firstSuite = SCHEMA;
async function outboxRows(SCHEMA = firstSuite, on = client): Promise<
  Array<{ id: string; kind: string; reason: string; status: string; not_before: Date | null }>
> {
  const r = await on.query(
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
    for (const table of ["extension_co_owners", "skill_co_owners", "skills", "skill_packages", "metadata"]) {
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
    await one.query(`CREATE TABLE "${S}"."extension_co_owners" (resource_kind text, resource_id text, user_id text)`);
  });

  afterAll(async () => {
    await one.query(`DROP SCHEMA IF EXISTS "${S}" CASCADE`);
    await one.end();
    await two.end();
  });

  it.each([
    ["has no access policy", {}, {}, undefined],
    ["names its owner in its scope only", { ownerUserId: undefined, scope: "u1" }, {}, undefined],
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
    ["has another owner than its scope names", { ownerUserId: "u2", scope: "u1" }, {}, undefined],
    ["names another owner in its scope only", { ownerUserId: undefined, scope: "u2" }, {}, undefined],
    ["names no owner", { ownerUserId: undefined }, {}, undefined],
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

  it.each([
    ["aborts", "lists another co-owner of the skill", [["skill", "s1", "u2"]], "aborted"],
    ["lets through", "lists only the owner, another kind or another skill", [["skill", "s1", "u1"], ["skill_package", "s1", "u2"], ["skill", "s2", "u2"]], "written"],
  ])("%s the write when the shared co-owner table %s", async (_verb, _case, rows, expected) => {
    await seed();
    for (const row of rows) await one.query(`INSERT INTO "${S}"."extension_co_owners" VALUES ($1, $2, $3)`, row);
    expect(await write(one, buildPrivateSkillUnchangedGuard(S, read))).toBe(expected);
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
let failNextAssignment = false;
/** What happens once, right after the save of an edit. */
let afterSave: (() => void) | undefined;
/** What happens once, right after the stored rows were read for a second skill with the same file. */
let afterRowsRead: (() => void) | undefined;
/** What happens once, right after the catalog was read. */
let afterCatalogRead: (() => void) | undefined;

vi.mock("@/lib/database", async () => {
  const db = await vi.importActual<Database>("../../database");
  return {
    ...db,
    replaceSkillCatalogInDatabase(input: Parameters<Database["replaceSkillCatalogInDatabase"]>[0]) {
      // Only a guarded write takes the hook: a rebuild of the catalog can come first.
      const hook = input.rowGuard && beforeNextReplace;
      if (hook) beforeNextReplace = undefined;
      hook?.();
      const written = db.replaceSkillCatalogInDatabase(input);
      const after = input.rowGuard && afterNextReplace;
      if (after) afterNextReplace = undefined;
      after?.();
      return written;
    },
    readSkillCatalogFromDatabase() {
      const found = db.readSkillCatalogFromDatabase();
      const hook = afterCatalogRead;
      afterCatalogRead = undefined;
      hook?.();
      return found;
    },
    readStoredSkillRowsFromDatabase() {
      const found = db.readStoredSkillRowsFromDatabase();
      const hook = afterRowsRead;
      afterRowsRead = undefined;
      hook?.();
      return found;
    },
    updateSkillTextInDatabase(input: Parameters<Database["updateSkillTextInDatabase"]>[0]) {
      const hook = beforeNextReplace;
      beforeNextReplace = undefined;
      hook?.();
      db.updateSkillTextInDatabase(input);
      const after = afterSave;
      afterSave = undefined;
      after?.();
    },
    upsertCustomSkillAssignment(input: Parameters<Database["upsertCustomSkillAssignment"]>[0]) {
      const fail = failNextAssignment;
      failNextAssignment = false;
      if (fail) throw new Error("assignment not written");
      return db.upsertCustomSkillAssignment(input);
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

/** What happens once, right after a file was opened, and right after a text was written into it. `full`: the next write into an open file stops half way. */
const disk = vi.hoisted((): { opened?: () => Promise<unknown>; written?: () => Promise<unknown>; full?: boolean } => ({}));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  const writeFileSync: typeof actual.writeFileSync = (file, data, options) => {
    if (typeof file !== "number" || !disk.full) return actual.writeFileSync(file, data, options);
    disk.full = false;
    actual.writeSync(file, data as Buffer, 0, Math.floor((data as Buffer).length / 2), 0);
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  };
  return { ...actual, writeFileSync, default: { ...actual, writeFileSync } };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  const open: typeof actual.open = async (...args) => {
    const handle = await actual.open(...args);
    const { opened } = disk;
    disk.opened = undefined;
    await opened?.();
    const sync = handle.sync.bind(handle);
    handle.sync = async () => {
      const { written } = disk;
      disk.written = undefined;
      await written?.();
      return sync();
    };
    return handle;
  };
  return { ...actual, open, default: { ...actual, open } };
});

vi.mock("@/lib/agents-store", () => ({
  readAgentsForSkillMatching: async () => [{
    id: "review", packageId: "@test/review", identifier: "review",
    humanReadableName: "Review", description: "Review drafts", content: "Review the draft.",
  }],
  readAgentSkillMatches: async () => ({ matches: [], matchedAt: "" }),
  getAssignedSkillIdsForAgent: async () => ["custom:personal-skills:review-base"],
}));
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: async () => undefined, BACKGROUND_JOB_NAMES: {} }));
vi.mock("../../../../packages/skills/src/llm-matching", () => ({}));
describe.skipIf(!hasDb)("guarded personal skill saves", () => {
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

  function readCatalog() {
    // Database reads return untyped payloads. Validate the id required by the writer.
    const withId = (row: Record<string, unknown>): Record<string, unknown> & { id: string } => {
      if (typeof row.id !== "string") throw new Error("Missing catalog id");
      return { ...row, id: row.id };
    };
    const catalog = db.readSkillCatalogFromDatabase();
    return { skillPackages: catalog.skillPackages.map(withId), skills: catalog.skills.map(withId) };
  }

  // The shared co-owner table references the people it names.
  async function addUsers(...ids: string[]) {
    for (const id of ids) {
      await cleanup.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true) ON CONFLICT (id) DO NOTHING`,
        [id],
      );
    }
  }

  describe("review answers", () => {
    const agentId = "@test/review";
    const packageId = "custom:personal-skills";
    const privateAccess = skillPackages.OWNER_ONLY_SKILL_ACCESS;

    beforeAll(async () => {
      const { upsertSkill } = await import("../../../../packages/skills/src/skills-store");
      await upsertSkill({
        type: "personal", packageName: "Custom Skills", skillId: packageId + ":review-base",
        ownerUserId: "base-owner", name: "Review base", content: "Check wording.",
      });
    }, 120_000);

    function seed(userId: string, accessPolicy: unknown, missingDescription = false) {
      const catalog = readCatalog();
      const base = catalog.skills.find((row) => row.id === packageId + ":review-base")!;
      const id = packageId + ":" + userId;
      const row = {
        ...base, id, agentId, ownerUserId: userId, scope: userId, name: userId, slug: userId,
        description: missingDescription ? undefined : "Preferences", content: "Original delta", accessPolicy,
      };
      db.replaceSkillCatalogInDatabase({ ...catalog, skills: [...catalog.skills, row] });
      return id;
    }

    async function save(userId: string, existingSkillId: string, prompt = "Use metric units.") {
      const { createOrUpdateCustomSkillForAgent } = await import("../../../../packages/skills/src/personal-skills");
      const { FIXT_ADMIN } = await import("../../authz/__tests__/fixtures");
      return createOrUpdateCustomSkillForAgent({
        agentId, userId, actor: { ...FIXT_ADMIN, principalId: userId },
        skillName: userId, existingSkillId, automaticSave: true,
        promptEntries: [{ id: "answer", kind: "initial", prompt, savedAt: new Date().toISOString() }],
      });
    }

    const stored = (id: string) => readCatalog().skills.find((row) => row.id === id);
    const shared = (grant: string) => ({ ...privateAccess.accessPolicy, runListVisibility: ["owner", grant] });

    it.each(["team:t1", "project:p1", "org:o1", "workspace"])(
      "keeps answers private after sharing with %s", async (grant) => {
        const user = "review-" + grant.replace(":", "-");
        const id = seed(user, shared(grant));
        const before = stored(id);
        const hash = createHash("sha256").update(user + "\n" + agentId).digest("hex").slice(0, 12);
        const next = await save(user, id);
        expect(next.id).toBe(packageId + ":autosave-" + hash);
        expect(distill.mock.calls.at(-1)?.[0].user).not.toContain("Original delta");
        expect(stored(next.id)).toMatchObject({
          ...privateAccess, level: "personal", scope: user, ownerUserId: user,
          content: expect.stringContaining("Use metric units."),
        });
        expect((await save(user, id, "Use headings.")).id).toBe(next.id);
        expect(distill.mock.calls.at(-1)?.[0].user).toContain(next.content);
        expect(stored(next.id)?.content).toContain("Use headings.");
        expect(stored(id)).toEqual(before);
      }, 120_000,
    );

    it.each([
      ["an unreadable policy of its own", "invalid-override", {}, undefined],
      ["an unreadable policy of its package", "invalid-package-policy", undefined, {}],
      ["a missing description", "missing-description", privateAccess.accessPolicy, shared("workspace")],
    ] as const)("saves separately for a skill with %s", async (problem, user, own, ofPackage) => {
      const missing = problem === "a missing description";
      const id = seed(user, own, missing);
      const catalog = readCatalog();
      const pkg = catalog.skillPackages.find((p) => p.id === packageId)!;
      pkg.accessPolicy = ofPackage;
      db.replaceSkillCatalogInDatabase(catalog);
      try {
        const next = await save(user, id);
        expect(next.id).not.toBe(id);
        expect(stored(next.id)).toMatchObject({
          ...privateAccess, ownerUserId: user, content: expect.stringContaining("Use metric units."),
        });
        expect(distill.mock.calls.at(-1)?.[0].user).not.toContain("Original delta");
        if (!missing) expect(stored(id)?.content).toBe("Original delta");
      } finally {
        const current = readCatalog();
        delete current.skillPackages.find((p) => p.id === packageId)!.accessPolicy;
        db.replaceSkillCatalogInDatabase(current);
      }
    }, 120_000);

    it.each([
      ["has another owner", { ownerUserId: "someone-else", scope: "someone-else" }],
      ["has no owner", { ownerUserId: undefined, scope: undefined }],
      ["is no personal skill any more", { level: "system", isCustomSkill: false }],
      ["is deleted", null],
    ])("saves in a new skill if the named skill %s after it was read", async (_reason, change) => {
      const user = "stale-" + String(_reason).replaceAll(" ", "-");
      const id = seed(user, privateAccess.accessPolicy);
      let changed: unknown;
      distill.mockClear();
      distill.mockImplementationOnce(async ({ user: prompt }: { user: string }) => {
        const catalog = readCatalog();
        const skills = change
          ? catalog.skills.map((row) => (row.id === id ? { ...row, ...change } : row))
          : catalog.skills.filter((row) => row.id !== id);
        db.replaceSkillCatalogInDatabase({ ...catalog, skills });
        changed = stored(id);
        return { text: JSON.stringify({ description: "Preferences", content: prompt }) };
      });
      const next = await save(user, id);
      expect(distill).toHaveBeenCalledTimes(1);
      expect(next.id).not.toBe(id);
      expect(stored(next.id)).toMatchObject({
        ...privateAccess, ownerUserId: user, content: expect.stringContaining("Use metric units."),
      });
      expect(stored(id)).toEqual(changed);
    }, 120_000);

    it("saves once in a new skill if the named skill changes before the write", async () => {
      const user = "during-save";
      const id = seed(user, privateAccess.accessPolicy);
      distill.mockClear();
      let changed: unknown;
      beforeNextReplace = () => {
        const catalog = readCatalog();
        catalog.skills.find((row) => row.id === id)!.accessPolicy = shared("workspace");
        db.replaceSkillCatalogInDatabase(catalog);
        changed = stored(id);
      };
      const next = await save(user, id);
      expect(distill).toHaveBeenCalledTimes(1);
      expect(distill.mock.calls[0][0].user).toContain("Original delta");
      expect(next.id).not.toBe(id);
      expect(stored(next.id)).toMatchObject({
        ...privateAccess, ownerUserId: user, content: expect.stringContaining("Use metric units."),
      });
      expect(stored(id)).toEqual(changed);
    }, 120_000);

    it.each([
      ["its prefill text is written", "prefilled", async (id: string) => {
        expect(db.updateSkillPrefillTextInDatabase(id, "Write this way.")).toBe(true);
      }],
      ["its package row is stored again with another key order", "reordered", async () => {
        const table = `"${chatSchema}"."skill_packages"`;
        const { rows } = await cleanup.query(`SELECT payload FROM ${table} WHERE id = $1`, [packageId]);
        const turned = Object.fromEntries(Object.entries(JSON.parse(rows[0].payload)).reverse());
        await cleanup.query(`UPDATE ${table} SET payload = $2 WHERE id = $1`, [packageId, JSON.stringify(turned)]);
      }],
    ] as const)("updates the named skill when %s during the generation", async (_what, user, change) => {
      const id = seed(user, privateAccess.accessPolicy);
      const skills = readCatalog().skills.length;
      distill.mockClear();
      distill.mockImplementationOnce(async ({ user: prompt }: { user: string }) => {
        await change(id);
        return { text: JSON.stringify({ description: "Preferences", content: prompt }) };
      });
      const next = await save(user, id);
      expect(next.id).toBe(id);
      expect(stored(id)?.content).toContain("Use metric units.");
      expect(readCatalog().skills).toHaveLength(skills);
    }, 120_000);

    it.each([
      ["the named skill", "its assignment is not written", "assignment not written"],
      ["a new skill", "its assignment is not written", "assignment not written"],
      ["the named skill", "the answer to its write is lost", "no answer"],
    ])("makes no second skill when %s is stored but %s", async (target, failure, message) => {
      const user = `${target}-${failure}`.replaceAll(" ", "-");
      const id = target === "the named skill" ? seed(user, privateAccess.accessPolicy) : "";
      distill.mockClear();
      if (message === "no answer") {
        afterNextReplace = () => {
          throw new Error(message);
        };
      } else failNextAssignment = true;
      const outcome = await save(user, id).then(() => "saved", (error: Error) => error.message);
      const mine = readCatalog().skills.filter((row) => row.ownerUserId === user);
      expect(mine.map((row) => row.content)).toEqual([expect.stringContaining("Use metric units.")]);
      if (id) expect(mine[0].id).toBe(id);
      expect(outcome).toBe(message);
      expect(distill).toHaveBeenCalledTimes(1);
    }, 120_000);

    it("keeps to one further skill once the autosave's own skill is shared", async () => {
      const user = "own-skill-shared";
      const first = await save(user, "");
      const catalog = readCatalog();
      catalog.skills.find((row) => row.id === first.id)!.accessPolicy = shared("workspace");
      db.replaceSkillCatalogInDatabase(catalog);
      const before = stored(first.id);
      const second = await save(user, first.id, "Use headings.");
      const third = await save(user, first.id, "Use lists.");
      expect(third.id).toBe(second.id);
      expect(second.id).toBe(`${first.id}-2`);
      expect(distill.mock.calls.at(-1)?.[0].user).toContain(second.content);
      expect(stored(first.id)).toEqual(before);
      expect(readCatalog().skills.filter((row) => row.ownerUserId === user)).toHaveLength(2);
    }, 120_000);

    it.each(["review answers", "a chat instruction"])(
      "adds a co-owner only after the guarded write of %s is done", async (kind) => {
        const user = `co-owner-wait-${kind}`.replaceAll(" ", "-");
        const other = `${user}-other`;
        const id = seed(user, privateAccess.accessPolicy);
        const row = stored(id)!;
        const { addExtensionCoOwner } = await import("../../../../packages/extensions/src/permissions-store");
        const guard = kind === "review answers"
          ? await (await skillPackages.readAutosaveTarget(id, user, agentId))!.guardWrite()
          : skillPackages.buildPrivateSkillUnchangedGuard(db.postgresSchema, {
              id, ownerUserId: user, agentId, name: String(row.name),
              content: String(row.content), description: String(row.description),
            });
        await addUsers(user, other);
        try {
          await cleanup.query("BEGIN");
          try {
            for (const query of guard) await cleanup.query(query.text, (query.values ?? []) as never[]);
            vi.stubEnv("PGOPTIONS", "-c lock_timeout=500ms");
            await expect(addExtensionCoOwner("skill", id, other, user)).rejects.toThrow("lock timeout");
          } finally {
            vi.stubEnv("PGOPTIONS", "");
            await cleanup.query("ROLLBACK");
          }
          await addExtensionCoOwner("skill", id, other, user);
          await expect(skillPackages.runSkillGuard(guard)).rejects.toThrow(skillPackages.PRIVATE_SKILL_CHANGED);
          const next = await save(user, id);
          expect(next.id).not.toBe(id);
          expect(stored(id)?.content).toBe("Original delta");
        } finally {
          await cleanup.query(`DELETE FROM "${chatSchema}"."extension_co_owners" WHERE resource_id = $1`, [id]);
          await cleanup.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [[user, other]]);
        }
      }, 120_000,
    );
  });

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

  it("does not write a chat skill that has a co-owner in the shared table only", async () => {
    const { first, save, readCatalog } = await createChatSkill("chat-co-owner");
    const table = `"${chatSchema}"."extension_co_owners"`;
    const ids = ["chat-co-owner", "chat-co-owner-other"];
    await addUsers(...ids);
    try {
      await cleanup.query(
        `INSERT INTO ${table} (resource_kind, resource_id, user_id, granted_by) VALUES ('skill', $1, $2, $3)`,
        [first.id, ids[1], ids[0]],
      );
      const stored = () => readCatalog().skills.find((row) => row.id === first.id);
      const before = stored();
      expect(await save("Use metric units.", "two")).toBeNull();
      expect(stored()).toEqual(before);
      expect(distill).toHaveBeenCalledTimes(1);
    } finally {
      await cleanup.query(`DELETE FROM ${table} WHERE resource_id = $1`, [first.id]);
      await cleanup.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [ids]);
    }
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
    /** The recorded permissions of those files. */
    async function modes(id: string) {
      const { readCurrentSkillBundleFromDatabase } = await import("../../skill-bundle-store");
      return Object.fromEntries(readCurrentSkillBundleFromDatabase(id)!.files.map((file) => [file.path, file.mode]));
    }
    /** What happens once, at the next check of the rights after that of `atRightsCheck`. */
    let atNextCheck: (() => void) | undefined;
    type Caller = { userId?: string; platformRole?: string; frame?: McpRequestContext; oboCeiling?: unknown };
    async function edit(skillId: string, input: Caller & { content?: string; description?: string; atRightsCheck?: () => void } = {}) {
      const { createSkillsPrimitiveHandlers } = await import("../../../../packages/skills/src/mcp/handlers");
      const { userId = "admin", platformRole = "platform_admin", content = text, description, frame = {}, oboCeiling } = input;
      const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
      let { atRightsCheck } = input;
      const actor = {
        actorType: "human", source: "ui", userId, principalId: userId, platformRole, oboCeiling,
        // The rights check reads the organization after it has read the skill.
        get orgId() {
          const change = atRightsCheck ?? atNextCheck;
          atRightsCheck = atNextCheck = undefined;
          change?.();
          return "org";
        },
      };
      return mcpRequestContextStorage.run(frame, () => createSkillsPrimitiveHandlers().skills_installed_upsert({
        primitiveName: "skills_installed_upsert", actor: actor as never, mode: "deterministic", input: { skillId, content, description },
      }));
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

    /**
     * Edits the skill twice, without and with a description, and expects the new
     * text and the right description at the same place, with all the rest as it
     * was, right after each edit and after a rebuild.
     */
    async function expectOnlyTextChanged(id: string, others: Record<string, string>, caller: Caller = {}) {
      await sync();
      const before = untouched(id);
      const recordedBefore = await recorded(id);
      const modesBefore = await modes(id);
      if (Object.keys(others).length > 0) expect(recordedBefore).toEqual(others);
      for (const [content, description] of [[text, undefined], [text + "Once more.\n", "Described in the edit"]] as const) {
        const expected = description ?? before.row.description;
        expect(await edit(id, { ...caller, content, description })).toMatchObject({ id, content, description: expected });
        expect(await recorded(id)).toEqual({ ...recordedBefore, "SKILL.md": content });
        expect(await modes(id)).toEqual(modesBefore);
        for (const rebuild of [async () => undefined, sync]) {
          await rebuild();
          expect(stored(id)).toMatchObject({ content, source: { revision: { value: createHash("sha256").update(content).digest("hex") } } });
          expect(untouched(id)).toEqual({ ...before, row: { ...before.row, description: expected } });
          expect(await readFile(stored(id).sourcePath, "utf8")).toBe(content);
          if (Object.keys(others).length > 0) expect(await filesOf(id)).toEqual({ ...others, "SKILL.md": content });
        }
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
      expect(stored(id)).toMatchObject({ agentId, sourcePath });
    }, 120_000);

    it("leaves a skill that an extension brings for its agent a skill of both", async () => {
      const agentId = "@acme/brought-agent";
      const dir = join(storePath, "source/extensions/acme/brought-agent/skills/outline");
      await writeFiles(dir, files);
      const { registerPackageAgentSkill } = await registrars();
      const { id, sourcePath } = await registerPackageAgentSkill({ skillId: `${agentId}:outline`, packageName: agentId, agentId, skillMdPath: join(dir, "SKILL.md") });
      await expectOnlyTextChanged(id, files);
      expect(stored(id)).toMatchObject({ agentId, sourcePath, source: { origin: "extension" } });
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

      expect(await edit(id)).toMatchObject({ id, sourcePath });
      expect(await recorded(id)).toEqual({ ...files, "SKILL.md": text });
      expect(await readFile(sourcePath!, "utf8")).toBe(text);
      expect(await readFile(join(dirname(sourcePath!), "references/added.md"), "utf8")).toBe("Added.\n");
    }, 120_000);

    /** A team skill, stored at a place of its own that its names do not lead to. */
    async function atOwnPlace(name: string) {
      const { id } = await (await store()).createSkillFromTemplate({ name, packageName: "Own place", content: delivered });
      const folder = join(storePath, "workspace/own-place-moved", name.toLowerCase());
      const file = join(folder, "SKILL.md");
      await writeFiles(folder, { "SKILL.md": delivered });
      patchSkill(id, { sourcePath: file });
      const [inside, beyond] = [join(storePath, "elsewhere", name), join(outside(), name)];
      for (const dir of [inside, beyond]) await writeFiles(dir, { "SKILL.md": delivered });
      return { id, folder, file, inside, beyond };
    }
    const outside = () => storePath + "-data/outside";
    /** `inside` and `beyond`: folders with a skill file, in the store and outside of it, that belong to no skill. */
    type Place = { id: string; folder: string; file: string; inside: string; beyond: string };
    const replace = async (path: string, by: (path: string) => Promise<unknown>) => {
      await rm(path, { recursive: true, force: true });
      await by(path);
    };
    /** The bytes of every file below the folders, and what each link or folder is. */
    async function bytesBelow(...dirs: string[]) {
      const found: Record<string, string> = {};
      for (const dir of dirs) {
        for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
          const at = join(entry.parentPath, entry.name);
          found[at] = entry.isFile() ? await readFile(at, "utf8") : entry.isSymbolicLink() ? "link to " + (await readlink(at)) : "other";
        }
      }
      return found;
    }
    /** The catalog, the number of revisions of the skill, its current revision and every file. */
    async function stateOf(id: string) {
      const { readSkillBundleHeadFromDatabase } = await import("../../skill-bundle-store");
      await mkdir(outside(), { recursive: true });
      const { rows: [revisions] } = await cleanup.query(`SELECT count(*)::int AS n FROM "${chatSchema}"."skill_revisions" WHERE skill_id = $1`, [id]);
      return { ...rows(), head: readSkillBundleHeadFromDatabase(id), revisions: revisions.n as number, files: await bytesBelow(storePath, outside()) };
    }
    /** Edits the skill and expects this refusal, with all of that as it was, but for what `meanwhile` does to the files. */
    async function expectRefused(id: string, reason: string, meanwhile: Record<string, string> = {}) {
      const before = await stateOf(id);
      expect(await edit(id)).toEqual({ error: `The file of the skill "${String(stored(id).name)}" ${reason}, so the skill was not changed.` });
      expect(await stateOf(id)).toEqual({ ...before, files: { ...before.files, ...meanwhile } });
    }
    const missing = "is missing at its stored place";
    const unusable = "cannot be written at its stored place";
    const notItsOwn = "is not a file of its own at its stored place";

    it.each<[string, string, (place: Place) => Promise<unknown>]>([
      ["the file is missing", missing, ({ file }) => rm(file)],
      ["the folder is missing", missing, ({ folder }) => rm(folder, { recursive: true })],
      ["the folder is a link to nothing", missing, ({ folder, inside }) => replace(folder, (at) => symlink(join(inside, "nothing"), at))],
      ["the file is a folder", unusable, ({ file }) => replace(file, (at) => mkdir(at))],
      ["the file is a pipe that nobody reads", unusable, ({ file }) => replace(file, async (at) => execFileSync("mkfifo", [at]))],
      ["the folder is a file", unusable, ({ folder }) => replace(folder, (at) => writeFile(at, "A file."))],
      ["the file is a link to a file in the store", unusable, ({ file, inside }) => replace(file, (at) => symlink(join(inside, "SKILL.md"), at))],
      ["the file is a link to nothing", unusable, ({ file, inside }) => replace(file, (at) => symlink(join(inside, "nothing.md"), at))],
      ["the name is too long", unusable, async ({ id }) => patchSkill(id, { sourcePath: join(storePath, "workspace", "n".repeat(300), "SKILL.md") })],
      ["the folder is a link to a folder in the store", notItsOwn, ({ folder, inside }) => replace(folder, (at) => symlink(inside, at))],
      ["the folder is a link to a folder outside the store", notItsOwn, ({ folder, beyond }) => replace(folder, (at) => symlink(beyond, at))],
      ["the file has a hard link among its own reference files", notItsOwn, ({ folder, file }) => link(file, join(folder, "guide.md"))],
    ])("changes nothing when %s", async (state, reason, arrange) => {
      const place = await atOwnPlace(state.replaceAll(" ", "-"));
      await arrange(place);
      await expectRefused(place.id, reason);
    }, 120_000);

    const alsoOf = (id: string) => `is also the file of the skill "${String(stored(id).name ?? id)}" (${id})`;

    it("changes nothing when an extension's file is stored for two skills, whichever is edited", async () => {
      const { id, dir } = await fromExtension("acme/notes-skill", "@acme/notes-skill:outline");
      // The bridge names a skill by its folder when a step gives the path of the file.
      const { registerExtensionSkill } = await registrars();
      const { id: other } = await registerExtensionSkill({ skillId: "@acme/outline:outline", packageName: "@acme/outline", skillMdPath: join(dir, "SKILL.md") });
      expect(stored(other).sourcePath).toBe(stored(id).sourcePath);
      await expectRefused(id, alsoOf(other));
      await expectRefused(other, alsoOf(id));
    }, 120_000);

    // Each row is written behind the catalog that the application has read, as a writer does that does not move its marker.
    it.each<[string, (place: Place) => Promise<Record<string, unknown>>]>([
      ["names no skill", async ({ file }) => ({ sourcePath: file })],
      ["leads there past a folder that does not exist", async ({ file, folder }) => ({ name: "Past", sourcePath: `${folder}/nothing/../${file.slice(folder.length + 1)}` })],
      ["leads there through a link", async ({ file, inside }) => {
        await replace(join(inside, "SKILL.md"), (at) => symlink(file, at));
        return { name: "Linked", sourcePath: join(inside, "SKILL.md") };
      }],
    ])("changes nothing when another stored row %s", async (what, row) => {
      const place = await atOwnPlace("Shared " + what.replaceAll(" ", "-"));
      const other = "custom:own-place:" + what.replaceAll(" ", "-");
      const payload = { id: other, ...(await row(place)) };
      rows();
      await setPayload(other, payload);
      // Whether a person may read such a row is not known, so it is not named.
      await expectRefused(place.id, "is also the file of another skill");
      await cleanup.query(`DELETE FROM "${db.postgresSchema}"."skills" WHERE id = $1`, [other]);
    }, 120_000);

    const personal = (owner: string) => ({ level: "personal", ownerUserId: owner, scope: owner, isCustomSkill: true });

    it("names the other skill as the person may read it at that moment", async () => {
      const [place, other] = [await atOwnPlace("Read by the writer"), await atOwnPlace("Name before")];
      patchSkill(place.id, personal("writer"));
      patchSkill(other.id, { ...personal("someone-else"), sourcePath: place.file });
      afterRowsRead = () => patchSkill(other.id, { ...personal("writer"), name: "Name now" });
      expect(await edit(place.id, writer)).toEqual({ error: `The file of the skill "Read by the writer" is also the file of the skill "Name now" (${other.id}), so the skill was not changed.` });
      expect(afterRowsRead).toBeUndefined();
    }, 120_000);

    const writer = { userId: "writer", platformRole: "member" };

    it("checks the rights again when the owner, the name and the place change after the check", async () => {
      const { id, folder } = await atOwnPlace("Given before");
      patchSkill(id, personal("writer"));
      const atRightsCheck = () => patchSkill(id, { ...personal("someone-else"), name: "New name", sourcePath: join(folder, "gone", "SKILL.md") });
      expect(await edit(id, { ...writer, atRightsCheck })).toEqual({ error: expect.stringContaining("Access denied") });
      expect(stored(id)).toMatchObject({ content: delivered, name: "New name" });
    }, 120_000);

    /** A skill of the organization "org", whose package gives it to one team until `open` takes that rule away. */
    async function ofOneTeam(name: string) {
      const place = await atOwnPlace(name);
      patchSkill(place.id, { level: "organization", scope: "org", ownerUserId: undefined, accessPolicy: null });
      const { packageId } = stored(place.id);
      const setPolicy = (accessPolicy: unknown) => {
        const { skills, skillPackages: packages } = rows();
        db.replaceSkillCatalogInDatabase({
          skills: skills as Array<{ id: string }>,
          skillPackages: (packages as Array<{ id: string; packageId?: string }>).map((row) => (row.packageId === packageId ? { ...row, accessPolicy } : row)),
        });
      };
      setPolicy(teamOnly);
      return { ...place, open: () => setPolicy(null), close: () => setPolicy(teamOnly) };
    }

    it("checks a skill and the rule of its package as they were at one moment", async () => {
      const { id, file, open } = await ofOneTeam("Rule before");
      await rm(file);
      expect(await edit(id, { ...writer, atRightsCheck: open })).toEqual({ error: expect.stringContaining("Access denied") });
      expect(await edit(id, writer)).toEqual({ error: expect.stringContaining(missing) });
    }, 120_000);

    it("checks another skill with the same file and the rule of its package as they were at one moment", async () => {
      const [place, other] = [await atOwnPlace("Beside the rule"), await ofOneTeam("Under the rule")];
      patchSkill(place.id, personal("writer"));
      patchSkill(other.id, { sourcePath: place.file });
      const refusal = (named: string) => ({ error: `The file of the skill "Beside the rule" ${named}, so the skill was not changed.` });
      afterRowsRead = () => {
        atNextCheck = other.open;
      };
      expect(await edit(place.id, writer)).toEqual(refusal("is also the file of another skill"));
      expect(atNextCheck).toBeUndefined();
      expect(await edit(place.id, writer)).toEqual(refusal(alsoOf(other.id)));
    }, 120_000);

    it("takes a name from the catalog whose rule was checked, for the skill and for another one with the same file", async () => {
      const own = await ofOneTeam("Open name");
      own.open();
      await rm(own.file);
      const closing = (id: string) => () => {
        patchSkill(id, { name: "Closed name" });
        own.close();
      };
      afterCatalogRead = closing(own.id);
      expect(await edit(own.id, writer)).toEqual({ error: `The file of the skill "Open name" ${missing}, so the skill was not changed.` });
      expect(afterCatalogRead).toBeUndefined();

      const [place, other] = [await atOwnPlace("Beside the name"), await ofOneTeam("Open name too")];
      other.open();
      patchSkill(place.id, personal("writer"));
      patchSkill(other.id, { sourcePath: place.file });
      const named = alsoOf(other.id);
      afterRowsRead = () => {
        afterCatalogRead = closing(other.id);
      };
      expect(await edit(place.id, writer)).toEqual({ error: `The file of the skill "Beside the name" ${named}, so the skill was not changed.` });
      expect(afterCatalogRead).toBeUndefined();
      other.open();
    }, 120_000);

    it("says so when another writer changes the text while the last check of the file runs", async () => {
      const { id, file } = await atOwnPlace("Overtaken late");
      disk.written = async () => {
        afterRowsRead = () => patchSkill(id, { content: "Another text." });
      };
      expect(await edit(id)).toEqual(savedBut(id, "the skill changed meanwhile"));
      expect(afterRowsRead).toBeUndefined();
      expect(stored(id).content).toBe("Another text.");
      expect(await readFile(file, "utf8")).toBe(text);
    }, 120_000);

    it("answers a save with the skill as the same person can read it then", async () => {
      const { id, file } = await atOwnPlace("Given after");
      patchSkill(id, personal("writer"));
      disk.written = async () => patchSkill(id, { ...personal("someone-else"), name: "New name" });
      expect(await edit(id, writer)).toEqual({ error: 'The new text of the skill "Given after" was saved, but you can no longer read this skill.' });
      expect(disk.written).toBeUndefined();
      expect(stored(id)).toMatchObject({ content: text, name: "New name" });
      expect(await readFile(file, "utf8")).toBe(text);
    }, 120_000);

    it("names the other skill only to a person who may read it, before and after the save", async () => {
      const [place, other] = [await atOwnPlace("Of the writer"), await atOwnPlace("Of somebody else")];
      patchSkill(place.id, personal("writer"));
      patchSkill(other.id, personal("someone-else"));
      const own = stored(other.id).sourcePath;
      const share = () => patchSkill(other.id, { sourcePath: place.file });
      for (const [who, named] of [[writer, "is also the file of another skill"], [{}, alsoOf(other.id)]] as const) {
        patchSkill(other.id, { sourcePath: own });
        disk.written = async () => share();
        expect(await edit(place.id, who)).toEqual(savedBut(place.id, `the file ${named}`));
        expect(disk.written).toBeUndefined();
        expect(await edit(place.id, who)).toEqual({ error: `The file of the skill "Of the writer" ${named}, so the skill was not changed.` });
      }
    }, 120_000);

    it("changes nothing when another skill gets the file right before the save", async () => {
      const [place, other] = [await atOwnPlace("Shared before"), await atOwnPlace("Shares before")];
      beforeNextReplace = () => patchSkill(other.id, { sourcePath: place.file });
      expect(await edit(place.id)).toEqual({ error: `The file of the skill "Shared before" ${alsoOf(other.id)}, so the skill was not changed.` });
      expect(beforeNextReplace).toBeUndefined();
      expect(stored(place.id).content).toBe(delivered);
      expect(await recorded(place.id)).toEqual({ "SKILL.md": delivered });
      expect(await readFile(place.file, "utf8")).toBe(delivered);
    }, 120_000);

    it("changes nothing when another file takes the place right before the save", async () => {
      const { id, folder, file } = await atOwnPlace("Moved before the save");
      const aside = join(folder, "aside.md");
      // After the first check of the place, while the other skills are looked at.
      afterRowsRead = () => {
        renameSync(file, aside);
        writeFileSync(file, "Another file.");
      };
      await expectRefused(id, notItsOwn, { [aside]: delivered, [file]: "Another file." });
      expect(afterRowsRead).toBeUndefined();
      expect(stored(id).content).toBe(delivered);
    }, 120_000);

    it("changes nothing when the file is a pipe that somebody reads", async () => {
      const place = await atOwnPlace("Read pipe");
      await replace(place.file, async (at) => execFileSync("mkfifo", [at]));
      const reader = await openFile(place.file, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        await expectRefused(place.id, notItsOwn);
      } finally {
        await reader.close();
      }
    }, 120_000);

    it("writes neither file when another one takes the place while the file is opened", async () => {
      const place = await atOwnPlace("Swapped");
      const moved = join(place.folder, "moved.md");
      disk.opened = async () => {
        await rename(place.file, moved);
        await writeFile(place.file, "Another file.");
      };
      await expectRefused(place.id, notItsOwn, { [moved]: delivered, [place.file]: "Another file." });
      expect(disk.opened).toBeUndefined();
    }, 120_000);

    it("changes nothing when the file cannot be written", async () => {
      const place = await atOwnPlace("Read only");
      await chmod(place.file, 0o444);
      await expectRefused(place.id, unusable);
    }, 120_000);

    it("saves in a store whose own folder is a link, and in a file that the server can write but not read", async () => {
      const { getSkillStoreRootPath, writeSkillsStorageConfig } = await store();
      expect(getSkillStoreRootPath()).toBe(storePath);
      const place = await atOwnPlace("Through link");
      const linked = storePath + "-data/linked-store";
      await mkdir(dirname(linked), { recursive: true });
      await symlink(storePath, linked);
      patchSkill(place.id, { sourcePath: place.file.replace(storePath, linked) });
      await chmod(place.file, 0o200);
      writeSkillsStorageConfig({ storePath: linked, dataPath: storePath + "-data" });
      try {
        expect(await edit(place.id)).toMatchObject({ content: text });
      } finally {
        writeSkillsStorageConfig({ storePath, dataPath: storePath + "-data" });
        await chmod(place.file, 0o600);
      }
      expect(await readFile(place.file, "utf8")).toBe(text);
    }, 120_000);

    const savedBut = (id: string, reason: string) => ({
      error: `The new text of the skill "${String(stored(id).name)}" was saved in the catalog, but the file of the skill may not hold the text of the catalog (${reason}). Make sure which text is right, then save that text again.`,
    });

    it("says so when the text is saved but its file cannot be written, and a second save repairs it", async () => {
      const place = await atOwnPlace("Full disk");
      disk.full = true;
      expect(await edit(place.id)).toEqual(savedBut(place.id, "ENOSPC"));
      expect(disk.full).toBe(false);
      expect(stored(place.id).content).toBe(text);
      expect(await recorded(place.id)).toEqual({ "SKILL.md": text });
      expect(await readFile(place.file, "utf8")).not.toBe(text);
      expect(await edit(place.id)).toMatchObject({ content: text });
      expect(await readFile(place.file, "utf8")).toBe(text);
    }, 120_000);

    it("says so when the file is replaced while the text is saved", async () => {
      const place = await atOwnPlace("Replaced");
      beforeNextReplace = () => {
        renameSync(place.file, join(place.folder, "moved.md"));
        writeFileSync(place.file, "Another file.");
      };
      expect(await edit(place.id)).toEqual(savedBut(place.id, "the file was moved"));
      expect(beforeNextReplace).toBeUndefined();
      expect(stored(place.id).content).toBe(text);
      expect(await readFile(place.file, "utf8")).toBe("Another file.");
    }, 120_000);

    it("says so when another save overtakes it, and keeps the text of that save in the catalog and in the file", async () => {
      const place = await atOwnPlace("Overtaken");
      const later = text + "Later.\n";
      disk.written = async () => expect(await edit(place.id, { content: later })).toMatchObject({ content: later });
      expect(await edit(place.id)).toEqual(savedBut(place.id, "the skill changed meanwhile"));
      expect(stored(place.id).content).toBe(later);
      expect(await readFile(place.file, "utf8")).toBe(later);
    }, 120_000);

    it("has the whole new text in the file before anything else can run after the save", async () => {
      const place = await atOwnPlace("In one go");
      for (const content of [text + "Long.\n".repeat(40_000), text]) {
        let seen: string | undefined;
        afterSave = () => process.nextTick(() => {
          seen = readFileSync(place.file, "utf8");
        });
        expect(await edit(place.id, { content })).toMatchObject({ content });
        expect(seen === content).toBe(true);
      }
    }, 120_000);

    it("says so when another skill gets the file after the save", async () => {
      const [place, other] = [await atOwnPlace("Shared after"), await atOwnPlace("Shares after")];
      disk.written = async () => patchSkill(other.id, { sourcePath: place.file });
      expect(await edit(place.id)).toEqual(savedBut(place.id, `the file ${alsoOf(other.id)}`));
      expect(disk.written).toBeUndefined();
    }, 120_000);

    // What another writer can change after the save and before its check.
    it.each<[string, (place: Place) => unknown]>([
      ["the text", ({ id }) => patchSkill(id, { content: "Another text." })],
      ["the description", ({ id }) => patchSkill(id, { description: "Another description" })],
      ["the stored place", ({ id, inside }) => patchSkill(id, { sourcePath: join(inside, "SKILL.md") })],
      ["only the revision, by a save of the same text", async ({ id }) => expect(await edit(id)).toMatchObject({ content: text })],
      ["the skill, which is deleted", ({ id }) => patchSkill(id, null)],
    ])("says so when another writer changes %s after the save, and keeps that change", async (what, change) => {
      const place = await atOwnPlace("Meanwhile " + what.replaceAll(/\W/g, "-"));
      const answer = savedBut(place.id, "the skill changed meanwhile");
      let after: unknown;
      disk.written = async () => {
        await change(place);
        after = rows();
      };
      expect(await edit(place.id)).toEqual(answer);
      expect(after).toBeDefined();
      expect(rows()).toEqual(after);
    }, 120_000);

    it("answers with the owner and the access rule that the skill has by then", async () => {
      const { id, file } = await atOwnPlace("Given away");
      disk.written = async () => patchSkill(id, { ownerUserId: "someone-else", accessPolicy: teamOnly });
      expect(await edit(id)).toMatchObject({ content: text, ownerUserId: "someone-else", accessPolicy: teamOnly });
      expect(stored(id)).toMatchObject({ content: text, ownerUserId: "someone-else", accessPolicy: teamOnly });
      expect(await readFile(file, "utf8")).toBe(text);
    }, 120_000);

    it.each(["custom:own-place", "installed:own-place"])("records the new text of a skill of %s whose row names no source, and still names none", async (packageId) => {
      const { readSkillBundleHeadFromDatabase } = await import("../../skill-bundle-store");
      const place = await atOwnPlace("No source " + packageId.split(":")[0]);
      patchSkill(place.id, { source: null, packageId });
      const before = untouched(place.id);
      const { revisionId } = readSkillBundleHeadFromDatabase(place.id)!;
      expect(await edit(place.id)).toMatchObject({ content: text });
      expect(readSkillBundleHeadFromDatabase(place.id)!.revisionId).not.toBe(revisionId);
      expect(await recorded(place.id)).toEqual({ "SKILL.md": text });
      expect(stored(place.id).source ?? null).toBeNull();
      expect(untouched(place.id)).toEqual(before);
    }, 120_000);

    /** Records files of a skill as the recording of its folder commits them. That does not move the marker of the catalog. */
    async function recordFiles(id: string, set: Record<string, string>, permissions: Record<string, number> = {}, isRouter?: false) {
      const { writeRevisionBundleToDatabase, readSkillBundleHeadFromDatabase } = await import("../../skill-bundle-store");
      const revisionId = "bundle:" + createHash("sha256").update(id + JSON.stringify(set)).digest("hex");
      return () => {
        writeRevisionBundleToDatabase({ revisionId, skillId: id, files: bundleOf(set).map((file) => ({ ...file, isRouter, mode: permissions[file.path] })) }, { headGuard: "only-derived" });
        expect(readSkillBundleHeadFromDatabase(id)?.revisionId).toBe(revisionId);
      };
    }
    const forgetRecord = (id: string) => cleanup.query(`DELETE FROM "${db.postgresSchema}"."skill_bundle_heads" WHERE skill_id = $1`, [id]);

    it.each([undefined, false] as const)("keeps the recorded permissions of every file, with SKILL.md marked %s", async (isRouter) => {
      const { id } = await atOwnPlace("Permissions " + isRouter);
      await forgetRecord(id);
      (await recordFiles(id, files, { "SKILL.md": 0o600, "references/guide.md": 0o755 }, isRouter))();
      const before = await modes(id);
      expect(before).toEqual({ "SKILL.md": 0o600, "references/guide.md": 0o755, "references/more/list.md": 0o644 });
      expect(await edit(id)).toMatchObject({ content: text });
      expect(await recorded(id)).toEqual({ ...files, "SKILL.md": text });
      expect(await modes(id)).toEqual(before);
    }, 120_000);

    it.each(["over an earlier record", "as the first record"])("keeps files that are recorded while it saves, %s", async (how) => {
      const { id } = await atOwnPlace("Recorded " + how);
      await forgetRecord(id);
      if (how === "over an earlier record") (await recordFiles(id, files))();
      const newer = { ...files, "references/guide.md": "# Newer guide\n", "references/added.md": "Added.\n" };
      beforeNextReplace = await recordFiles(id, newer);
      expect(await edit(id)).toMatchObject({ content: text });
      expect(beforeNextReplace).toBeUndefined();
      expect(await recorded(id)).toEqual({ ...newer, "SKILL.md": text });
    }, 120_000);

    /** Every row of both tables, with all its columns, by id. */
    async function tables() {
      const read = async (table: string) => (await cleanup.query(`SELECT id, to_jsonb(entry)::text AS entry FROM "${db.postgresSchema}"."${table}" entry`)).rows as Array<{ id: string; entry: string }>;
      return Object.fromEntries([...(await read("skills")), ...(await read("skill_packages"))].map((row) => [row.id, row.entry]));
    }
    const setPayload = (id: string, payload: Record<string, unknown>) => cleanup.query(
      `INSERT INTO "${db.postgresSchema}"."skills" (id, payload) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload`, [id, JSON.stringify(payload)],
    );

    type Statement = { text: string; values?: unknown[] };
    /** Runs `during` while a transaction on a second connection has done `first` and not yet `then`. */
    async function whileHalfDone(first: Statement[], then: Statement[], during: () => Promise<void>) {
      const other = new Client({ connectionString: dbUrl, application_name: "half-done" });
      await other.connect();
      try {
        // One script, as the save blocks this process.
        const script = [...first, { text: "SELECT pg_sleep(4)" }, ...then].map(({ text: sql, values }: Statement) => sql.replaceAll(/\$(\d+)/g, (_, n) => other.escapeLiteral(String(values![Number(n) - 1]))));
        const finished = other.query(["BEGIN", ...script, "COMMIT"].join(";\n"));
        finished.catch(() => undefined);
        await vi.waitFor(async () => {
          const { rows: waiting } = await cleanup.query("SELECT 1 FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND application_name = 'half-done'");
          if (waiting.length !== 1) throw new Error("not half done yet");
        }, 3_000);
        await during();
        await finished;
      } finally {
        await other.end();
      }
    }

    it("waits for a recording that is half done, and saves on what it recorded", async () => {
      const { buildRevisionBundleQueries } = await import("../../skill-bundle-store");
      const { id } = await atOwnPlace("Half recorded");
      await forgetRecord(id);
      const content = text + "Not recorded yet.\n";
      const newer = { ...files, "SKILL.md": content, "references/guide.md": "# Newer guide\n" };
      const queries = buildRevisionBundleQueries(db.postgresSchema, { revisionId: "bundle:half-" + id, skillId: id, files: bundleOf(newer) }, { headGuard: "only-derived" });
      await whileHalfDone(queries.slice(0, -1), queries.slice(-1), async () => {
        expect(await edit(id, { content })).toMatchObject({ content });
      });
      expect(await recorded(id)).toEqual(newer);
    }, 120_000);

    it("waits for a recording that has locked the row of the skill and not yet its current revision", async () => {
      const { buildRevisionBundleQueries } = await import("../../skill-bundle-store");
      const { id } = await atOwnPlace("Half healed");
      await forgetRecord(id);
      (await recordFiles(id, files))();
      const newer = { ...files, "references/guide.md": "# Healed guide\n" };
      const queries = buildRevisionBundleQueries(db.postgresSchema, { revisionId: "bundle:healed-" + id, skillId: id, files: bundleOf(newer) }, { headGuard: "only-derived" });
      const lockRow = { text: `SELECT 1 FROM "${db.postgresSchema}"."skills" WHERE id = $1 FOR UPDATE`, values: [id] };
      await whileHalfDone([...queries.slice(0, -1), lockRow], queries.slice(-1), async () => {
        expect(await edit(id)).toMatchObject({ content: text });
      });
      expect(await recorded(id)).toEqual({ ...newer, "SKILL.md": text });
    }, 120_000);

    it("waits for a save of the catalog that is half done, so that neither overwrites the other", async () => {
      const { id } = await atOwnPlace("Half saved");
      // As a save of the whole catalog: under its lock it writes the row that it read before.
      const payload = JSON.stringify({ ...stored(id), description: "Changed meanwhile" });
      const save = [
        buildBumpSkillCatalogGenerationQuery(db.postgresSchema),
        { text: `UPDATE "${db.postgresSchema}"."skills" SET payload = $2 WHERE id = $1`, values: [id, payload] },
      ];
      await whileHalfDone([buildSkillUploadConsentLockQuery(db.postgresSchema)], save, async () => {
        expect(await edit(id)).toMatchObject({ content: text });
      });
      expect(stored(id)).toMatchObject({ content: text, description: "Changed meanwhile" });
    }, 120_000);

    it("asks once for a new upload of the skills and starts it at once, and does neither when it is refused", async () => {
      const place = await atOwnPlace("Uploaded");
      const requests = async () => (await outboxRows(db.postgresSchema, cleanup)).filter((row) => row.kind === "reconcile" && row.status === "pending").length;
      const before = await requests();
      const start = vi.fn(async () => undefined);
      vi.stubGlobal("__cinatraAnthropicSkillReconcileKick", start);
      try {
        expect(await edit(place.id)).toMatchObject({ content: text });
        expect(await requests()).toBe(before + 1);
        expect(start).toHaveBeenCalledTimes(1);
        await rm(place.file);
        expect(await edit(place.id)).toEqual({ error: expect.stringContaining(missing) });
        expect(await requests()).toBe(before + 1);
        expect(start).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllGlobals();
      }
    }, 120_000);

    it("reads a skill again after each way that the message for its missing file names", async () => {
      const { createSkillsPrimitiveHandlers } = await import("../../../../packages/skills/src/mcp/handlers");
      const read = (skillId: string) => createSkillsPrimitiveHandlers().skills_installed_get({
        primitiveName: "skills_installed_get", mode: "deterministic", input: { skillId },
        actor: { actorType: "human", source: "ui", userId: "admin", principalId: "admin", platformRole: "platform_admin", orgId: "org" } as never,
      });
      const advice = (file: string) => ({
        error: `Skill file missing at ${file}, so the skill cannot be used now. An administrator of the server can put the file back at this path. ` +
          "For a skill that comes with a skill or artifact extension, a restart of the application also writes the file again, with the text of the extension, if the extension still has its own copy of it.",
      });

      const place = await atOwnPlace("Put back");
      await rm(place.file);
      expect(await read(place.id)).toEqual(advice(place.file));
      await writeFile(place.file, delivered);
      expect(await read(place.id)).toMatchObject({ content: delivered });
      expect(await edit(place.id)).toMatchObject({ content: text });
      // An edit that loses its file leads here, too.
      beforeNextReplace = () => renameSync(place.file, join(place.folder, "moved.md"));
      expect(await edit(place.id)).toEqual(savedBut(place.id, "the file was moved"));
      expect(await read(place.id)).toEqual(advice(place.file));

      const { id, start } = await fromExtension("acme/restarted", "@acme/restarted:outline");
      expect(await edit(id)).toMatchObject({ content: text });
      await rm(stored(id).sourcePath);
      expect(await read(id)).toEqual(advice(stored(id).sourcePath));
      await start();
      expect(await read(id)).toMatchObject({ content: delivered });
    }, 120_000);

    it("writes no other row, and leaves the rest of its own row exactly as stored but for its current revision", async () => {
      const place = await atOwnPlace("As stored");
      const { id: otherId } = await (await store()).upsertCustomSkill({ ownerUserId: "writer", agentId: "a", name: "Without level", content: "Mine." });
      await setPayload("custom:own-place:unnamed", { id: "custom:own-place:unnamed", note: "no name" });
      await cleanup.query(`UPDATE "${db.postgresSchema}"."skill_packages" SET skill_slug = 'as-registered' WHERE id = $1`, [stored(place.id).packageId]);
      patchSkill(place.id, { level: undefined, scope: undefined, note: "kept" });
      await setPayload(otherId, { ...stored(otherId), level: undefined, scope: undefined, note: "kept" });
      await cleanup.query(`UPDATE "${db.postgresSchema}"."skill_packages" SET skill_slug = 'as-registered' WHERE id = $1`, [stored(place.id).packageId]);
      const { [place.id]: own, ...others } = await tables();
      const before = stored(place.id);
      const sourceBefore = before.source as { revision: object };

      expect(await edit(place.id)).toMatchObject({ content: text });
      const { [place.id]: edited, ...othersAfter } = await tables();
      expect(othersAfter).toEqual(others);
      const [columns, columnsAfter] = [own, edited].map((entry) => JSON.parse(entry!) as Record<string, unknown>);
      expect(columnsAfter!.active_revision_id).not.toBe(columns!.active_revision_id);
      expect({ ...columnsAfter, payload: columns!.payload, active_revision_id: columns!.active_revision_id }).toEqual(columns);
      const { content, updatedAt, source, ...after } = stored(place.id);
      expect(content).toBe(text);
      expect(updatedAt).not.toBe(before.updatedAt);
      expect(source).toEqual({ ...sourceBefore, revision: { ...sourceBefore.revision, value: createHash("sha256").update(text).digest("hex") } });
      expect({ ...after, content: before.content, updatedAt: before.updatedAt, source: before.source }).toEqual(before);
    }, 120_000);

    it("does not find a skill that is only on disk", async () => {
      await writeFiles(join(storePath + "-data", "found", "skills", "outline"), files);
      const before = rows();
      expect(await edit("installed:found:outline")).toEqual({ error: expect.stringContaining("not found") });
      expect(rows()).toEqual(before);
      // A rebuild finds it there.
      await sync();
      expect(stored("installed:found:outline").content).toBe(delivered);
    }, 120_000);

    it("leaves a personal skill with its owner and its agent when an administrator edits it", async () => {
      const { id } = await (await store()).upsertCustomSkill({ ownerUserId: "writer", agentId: "@acme/notes-agent", name: "Draft", content: "Mine." });
      await expectOnlyTextChanged(id, {});
      expect(stored(id)).toMatchObject({ ownerUserId: "writer", agentId: "@acme/notes-agent", isCustomSkill: true, level: "personal" });
      const { sourcePath } = stored(id);
      expect(await edit(id, { userId: "writer", platformRole: "member", description: " Notes " })).toMatchObject({ id, description: "Notes" });
      await sync();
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

    it("saves a skill that lies outside the store in the store, as before, and leaves it deleted when it is deleted meanwhile", async () => {
      const onDisk = join(storePath + "-data", "scanned", "skills");
      for (const name of ["kept", "removed"]) await writeFiles(join(onDisk, name), files);
      await sync();
      expect(await edit("installed:scanned:kept")).toMatchObject({ content: text, sourcePath: expect.stringContaining(storePath + "/workspace/") });
      expect(await readFile(join(onDisk, "kept", "SKILL.md"), "utf8")).toBe(delivered);

      beforeNextReplace = () => patchSkill("installed:scanned:removed", null);
      expect(await edit("installed:scanned:removed")).toEqual({ error: expect.stringContaining("not found") });
      expect(beforeNextReplace).toBeUndefined();
      expect(rows().skills.some((row) => row.id === "installed:scanned:removed")).toBe(false);
      // Its folder is still on disk, where a rebuild finds it.
      await sync();
      expect(stored("installed:scanned:removed").content).toBe(delivered);
    }, 120_000);

    it("refuses a skill that lies outside the store when it gets another owner after the check of the rights", async () => {
      const file = join(storePath + "-data", "given", "skills", "outline", "SKILL.md");
      await writeFiles(dirname(file), files);
      await sync();
      const id = "installed:given:outline";
      patchSkill(id, { level: "workspace", ownerUserId: "writer" });
      const writer = { userId: "writer", platformRole: "member" };
      let checked = false;
      const atRightsCheck = () => {
        checked = true;
        patchSkill(id, { ownerUserId: "someone-else" });
      };
      expect(await edit(id, { ...writer, atRightsCheck })).toMatchObject({ error: expect.stringContaining("Access denied") });
      expect(checked).toBe(true);
      expect(stored(id)).toMatchObject({ content: delivered, ownerUserId: "someone-else", sourcePath: file });
      patchSkill(id, { ownerUserId: "writer", agentId: "@acme/given-agent" });
      expect(await edit(id, writer)).toMatchObject({ content: text, agentId: "@acme/given-agent" });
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

    describe("by a run", () => {
      const oboCeiling: McpRequestContext["oboCeiling"] = [{ tier: "organization", id: "org" }];
      const token = (userId: string, platformRole: "member" | "platform_admin") => ({ delegation: "agent_run", userId, orgId: "org", runId: "run", platformRole, oboCeiling }) as const;
      const run = { frame: { runId: "run" } };
      const ofWriter = { frame: { runId: "run", oboCeiling, delegatedActor: token("writer", "member") }, oboCeiling, userId: "writer", platformRole: "member" };
      const callers: [string, Caller][] = [["its owner", ofWriter], ["an administrator", run]];
      const notPersonal = { error: "This skill was not changed, because a run can change only a personal skill, not a skill of a package." };
      const notPrivate = { error: "This skill was not changed, because a run can change a personal skill only while its owner alone reads it." };
      const changed = { error: "This skill was not changed, because it or its access changed during the save. Load it again, then save." };
      const readBy = (...tokens: string[]) => ({ runListVisibility: tokens, runDataVisibility: tokens, runExecuteVisibility: tokens, allowRunSharing: false });
      const personalSkill = async (name: string) =>
        (await store()).upsertCustomSkill({ ownerUserId: "writer", agentId: "@acme/notes-agent", name, content: "Mine." });

      beforeAll(() => addUsers("writer", "reader"));

      /** Expects this refusal, with the catalog, the revisions and every file as `change` left them. */
      async function expectNothingWritten(id: string, caller: Caller, refusal: { error: string }, change?: () => void) {
        let left: Awaited<ReturnType<typeof stateOf>> | undefined;
        if (change) {
          const before = await stateOf(id);
          beforeNextReplace = () => {
            change();
            left = { ...before, ...rows() };
          };
        } else left = await stateOf(id);
        expect(await edit(id, caller)).toEqual(refusal);
        expect(beforeNextReplace).toBeUndefined();
        expect(await stateOf(id)).toEqual(left);
      }

      it.each(callers)("saves a personal skill that its owner alone reads, for %s, and changes only its text", async (who, caller) => {
        const { id } = await personalSkill("Private for " + who);
        await expectOnlyTextChanged(id, {}, caller);
        expect(stored(id)).toMatchObject({ ownerUserId: "writer", scope: "writer", level: "personal", agentId: "@acme/notes-agent", packageId: "custom:personal-skills", isCustomSkill: true });
        expect(await (await store()).writeSkillAccessPolicy(id, readBy("owner") as never)).toEqual({ ok: true });
        await expectOnlyTextChanged(id, {}, caller);
        expect(stored(id)).toMatchObject({ accessPolicy: readBy("owner"), level: "personal", scope: "writer" });
      }, 120_000);

      it.each(callers)("saves a personal skill that names its owner in its scope only, for %s", async (who, caller) => {
        const { id } = await personalSkill("In scope for " + who);
        patchSkill(id, { ownerUserId: undefined, agentId: undefined });
        await expectOnlyTextChanged(id, {}, caller);
        expect(stored(id)).toMatchObject({ scope: "writer", level: "personal", isCustomSkill: true });
        expect(stored(id).ownerUserId).toBeUndefined();
      }, 120_000);

      const shares: [string, (id: string) => unknown][] = [
        ...["team:group", "project:plan", "org:org", "workspace"].map((grant): [string, (id: string) => unknown] => [
          grant, async (id) => (await store()).writeSkillAccessPolicy(id, readBy("owner", grant) as never),
        ]),
        ["a team by its level only", (id) => patchSkill(id, { level: "team", scope: "group" })],
        ["a co-owner", async (id) => (await store()).addSkillCoOwner(id, "reader", "writer")],
        ["a co-owner in the shared table", async (id) => {
          const { addExtensionCoOwner } = await import("../../../../packages/extensions/src/permissions-store");
          await addExtensionCoOwner("skill", id, "reader", "writer");
        }],
      ];
      it.each(shares)("refuses a personal skill shared with %s, also for an administrator", async (who, share) => {
        const { id } = await personalSkill("Shared with " + who);
        await share(id);
        for (const [, caller] of callers) await expectNothingWritten(id, caller, notPrivate);
      }, 120_000);

      it("leaves a shared personal skill to be saved by a person, as before", async () => {
        const { id } = await personalSkill("Shared and saved by a person");
        await (await store()).writeSkillAccessPolicy(id, readBy("owner", "workspace") as never);
        await expectOnlyTextChanged(id, {}, { userId: "writer", platformRole: "member" });
      }, 120_000);

      it("refuses a personal skill when two people are named as its owner or nobody is", async () => {
        const { id } = await personalSkill("Unclear owner");
        for (const owner of [{ ownerUserId: "writer", scope: "reader" }, { ownerUserId: undefined, scope: undefined }]) {
          patchSkill(id, owner);
          await expectNothingWritten(id, run, notPrivate);
        }
      }, 120_000);

      const team = async (packageName: string) => (await (await store()).createSkillFromTemplate({ name: "Team " + packageName, packageName, content: delivered })).id;
      const ofPackages: [string, () => Promise<string>][] = [
        ["an extension", async () => (await fromExtension("acme/run-refused", "@acme/run-refused:outline")).id],
        ["an agent", async () => {
          const { id } = await (await store()).upsertSkill({
            type: "agent", packageName: "@acme/run-agent", agentId: "@acme/run-agent", name: "outline", content: delivered, prefillText: "-", skillId: "custom:acme-run-agent:outline",
          });
          return id;
        }],
        ["a team", () => team("Run team")],
        ["a team in a package named like that of the personal skills", () => team("Personal Skills")],
      ];
      it.each(ofPackages)("refuses a skill of %s, also when its owner alone reads it, and leaves it a skill of its package", async (_what, make) => {
        const id = await make();
        await expectNothingWritten(id, run, notPersonal);
        // The level of such a skill is then that of a personal one.
        patchSkill(id, { ownerUserId: "writer" });
        expect(await (await store()).writeSkillAccessPolicy(id, readBy("owner") as never)).toEqual({ ok: true });
        expect(stored(id)).toMatchObject({ level: "personal", scope: "writer", isCustomSkill: false });
        for (const [, caller] of callers) await expectNothingWritten(id, caller, notPersonal);
      }, 120_000);

      it("leaves a skill of a package to be saved by a person, as before, also when its owner alone reads it", async () => {
        const id = (await fromExtension("acme/run-saved-by-person", "@acme/run-saved-by-person:outline")).id;
        patchSkill(id, { ownerUserId: "writer" });
        expect(await (await store()).writeSkillAccessPolicy(id, readBy("owner") as never)).toEqual({ ok: true });
        await expectOnlyTextChanged(id, {});
        expect(stored(id)).toMatchObject({ level: "personal", scope: "writer", isCustomSkill: false });
      }, 120_000);

      it("refuses a skill of a folder on disk, of a repository and of a registry", async () => {
        await writeFiles(join(storePath + "-data", "run-refused", "skills", "outline"), files);
        await sync();
        const onDisk = "installed:run-refused:outline";
        for (const packageId of ["installed:run-refused", "github:acme/run-refused", "verdaccio:@acme/run-refused"]) {
          patchSkill(onDisk, { packageId });
          await expectNothingWritten(onDisk, run, notPersonal);
        }
        await sync();
      }, 120_000);

      it("refuses a personal skill whose file is not in the store, where a save would give it another file", async () => {
        const { id, name } = await personalSkill("Filed elsewhere");
        const file = join(outside(), "filed-elsewhere", "SKILL.md");
        await writeFiles(dirname(file), { "SKILL.md": "Mine." });
        for (const sourcePath of [file, undefined]) {
          patchSkill(id, { sourcePath });
          await expectNothingWritten(id, ofWriter, { error: `The file of the skill "${name}" is not in the skill store, so a run cannot change the skill.` });
        }
      }, 120_000);

      const inDatabase = (text: string, values: unknown[]) => void runPostgresQueriesSync({ connectionString: dbUrl!, queries: [{ text, values }] });
      it.each<[string, (id: string) => void, { error: string }]>([
        ["shared with a team", (id) => patchSkill(id, { accessPolicy: readBy("owner", "team:group"), level: "team", scope: "group" }), notPrivate],
        ["given to another package", (id) => patchSkill(id, { packageId: "custom:own-place" }), notPersonal],
        ["deleted", (id) => patchSkill(id, null), { error: expect.stringContaining("not found") as unknown as string }],
        // These writers leave the generation of the catalog as it is.
        ["given a co-owner", (id) => inDatabase(`INSERT INTO "${chatSchema}"."skill_co_owners" (skill_id, user_id, granted_by) VALUES ($1, 'reader', 'writer')`, [id]), changed],
        ["shared by a write of its row alone", (id) => inDatabase(
          `UPDATE "${chatSchema}"."skills" SET payload = (payload::jsonb || $2::jsonb)::text WHERE id = $1`, [id, JSON.stringify({ accessPolicy: readBy("workspace") })],
        ), changed],
        ["given another text by a write of its row alone", (id) => inDatabase(
          `UPDATE "${chatSchema}"."skills" SET payload = (payload::jsonb || $2::jsonb)::text WHERE id = $1`, [id, JSON.stringify({ content: "Theirs." })],
        ), changed],
      ])("writes nothing when the skill is %s between the check and the write", async (what, change, refusal) => {
        for (const [who, caller] of callers) {
          const { id } = await personalSkill(`Meanwhile ${what} for ${who}`);
          await expectNothingWritten(id, caller, refusal, () => change(id));
        }
      }, 120_000);

      it.each<[string, Caller]>([
        ["the id of the run", { frame: { runId: "run" } }],
        ["the verified id of the run", { frame: { verifiedRunScopeId: "run" } }],
        ["the attempt of the run", { frame: { runAttempt: { runId: "run", resetGeneration: 0 } } }],
        ["the ceiling of the run", { frame: { oboCeiling } }],
        ["the token of the run", { frame: { delegatedActor: token("admin", "platform_admin") } }],
        ["the ceiling of the caller", { oboCeiling }],
      ])("knows a run by %s", async (by, caller) => {
        const { id } = await personalSkill("Known by " + by);
        await (await store()).writeSkillAccessPolicy(id, readBy("owner", "workspace") as never);
        await expectNothingWritten(id, caller, notPrivate);
      }, 120_000);

      it("takes the call of a person in the chat for that of a person", async () => {
        const { id } = await personalSkill("From the chat");
        await (await store()).writeSkillAccessPolicy(id, readBy("owner", "workspace") as never);
        const frame: McpRequestContext = { delegatedActor: { delegation: "chat", userId: "writer", orgId: "org", platformRole: "member" } };
        expect(await edit(id, { userId: "writer", platformRole: "member", frame })).toMatchObject({ id, content: text });
      }, 120_000);
    });
  });

  afterAll(async () => {
    beforeNextReplace = undefined;
    afterNextReplace = undefined;
    failNextAssignment = false;
    try {
      await cleanup.query(`DROP SCHEMA IF EXISTS "${chatSchema}" CASCADE`);
    } finally {
      await Promise.all([cleanup.end(), ...[storePath, storePath + "-data"].map((dir) => rm(dir, { recursive: true, force: true }))]);
    }
  }, 120_000);
});
