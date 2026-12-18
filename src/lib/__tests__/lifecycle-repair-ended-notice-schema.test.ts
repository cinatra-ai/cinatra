// DDL parity for the notice a repair owes when its run ended with nothing
// (cinatra#5961): `lifecycle_repair.ended_notice`.
//
// The column has TWO homes that must agree: the fresh-install bootstrap DDL
// (`lifecycleRepairSchemaQueries`, its own line beside the lifecycle_repair
// provenance columns) and the operator-upgrade migration
// (`migrations/core/core__0143`). This suite pins both, that the migration can
// run twice, its lock posture, its down, the manifest fragment and the Drizzle
// table definition. Model: agent-run-execution-leg-schema.test.ts. Migrations are
// proven against a real database only by scripts/ci/upgrade-proof.sh; this suite,
// like its neighbours, records the statements.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { lifecycleRepairSchemaQueries } from "../artifacts/artifact-review-gate-schema";
import { lifecycleRepair } from "@cinatra-ai/agents/schema";

type Pgm = { sql: (s: string) => void; noTransaction: () => void };
type Mod = { lifecycleRepairEndedNoticeDdlSql: string; up: (pgm: Pgm) => void; down: (pgm: Pgm) => void };

function record(fn: (pgm: Pgm) => void): { sql: string[]; noTransaction: number } {
  const out = { sql: [] as string[], noTransaction: 0 };
  fn({ sql: (s) => out.sql.push(s), noTransaction: () => (out.noTransaction += 1) });
  return out;
}

const load = async () =>
  (await import("../../../migrations/core/core__0143_lifecycle-repair-ended-notice.mjs")) as unknown as Mod;

const ADD = "ALTER TABLE lifecycle_repair ADD COLUMN IF NOT EXISTS ended_notice text";

describe("lifecycle_repair.ended_notice — DDL parity (core__0143)", () => {
  // red-first-expect: expected [] to have a length of 1 but got +0
  it("the fresh-install bootstrap ALTERs the table, idempotently, once, with the schema name quoted", () => {
    const bootstrap = lifecycleRepairSchemaQueries('we"ird').map((q) => q.text);
    expect(
      bootstrap.filter((text) => text === 'ALTER TABLE "we""ird"."lifecycle_repair" ADD COLUMN IF NOT EXISTS ended_notice text'),
    ).toHaveLength(1);
  });

  // red-first-expect: Cannot find module
  it("the migration adds the same column, idempotently, outside a transaction, under a bounded lock wait", async () => {
    const mod = await load();
    expect(mod.lifecycleRepairEndedNoticeDdlSql).toBe(ADD);
    const up = record(mod.up);
    expect(up.noTransaction).toBe(1);
    expect(up.sql).toEqual(["SET lock_timeout = 5000", ADD, "RESET lock_timeout"]);
  });

  // red-first-expect: Cannot find module
  it("the migration runs twice without error: the second run issues the same guarded statements", async () => {
    const mod = await load();
    const first = record(mod.up);
    let second: ReturnType<typeof record> | null = null;
    expect(() => {
      second = record(mod.up);
    }).not.toThrow();
    expect(second!.sql).toEqual(first.sql);
  });

  // red-first-expect: Cannot find module
  it("down drops only this column, with IF EXISTS", async () => {
    const mod = await load();
    expect(record(mod.down).sql).toEqual(["ALTER TABLE lifecycle_repair DROP COLUMN IF EXISTS ended_notice"]);
  });

  // red-first-expect: ENOENT
  it("the manifest fragment names the migration and its one table, not destructive", () => {
    const fragment = JSON.parse(
      readFileSync(path.join(process.cwd(), "migrations/manifest.d/core__0143_lifecycle-repair-ended-notice.json"), "utf8"),
    ) as { seq: string; file: string; destructive: boolean; tables: string[] };
    expect(fragment).toMatchObject({
      seq: "0143",
      file: "core/core__0143_lifecycle-repair-ended-notice.mjs",
      destructive: false,
      tables: ["lifecycle_repair"],
    });
  });

  // red-first-expect: expected undefined to match object
  it("the Drizzle table definition declares the column nullable text with no default (no backfill)", () => {
    const columns = lifecycleRepair as unknown as Record<string, { name: string; notNull: boolean; hasDefault: boolean; columnType: string } | undefined>;
    expect(columns.endedNotice).toMatchObject({ name: "ended_notice", notNull: false, hasDefault: false, columnType: "PgText" });
  });
});
