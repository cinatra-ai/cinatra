// DDL parity for the record that a leg of a run's execution has ended
// (cinatra#5961): `agent_runs.execution_leg` and `agent_runs.execution_leg_ended_at`.
//
// The columns have TWO homes that must agree: the fresh-install bootstrap DDL
// (`buildCreateStoreSchemaQueries`, their own lines beside the agent_runs
// reset_generation leaf) and the operator-upgrade migration
// (`migrations/core/core__0142`). This suite pins both, that the migration can
// run twice (the guard makes a replay change nothing: the same idempotent
// statements both times), its lock posture (outside a transaction,
// lock_timeout set first and reset last), its down, the manifest fragment and
// the Drizzle table definition. Model:
// agent-template-seeded-flow-digest-schema.test.ts. Migrations are proven
// against a real database only by scripts/ci/upgrade-proof.sh; this suite, like
// its neighbours, records the statements.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { agentRuns } from "@cinatra-ai/agents/schema";
import type { AgentRunRecord } from "../../../packages/agents/src/agent-run-record";

type Pgm = { sql: (s: string) => void; noTransaction: () => void };
type Mod = { executionLegDdlSql: string[]; up: (pgm: Pgm) => void; down: (pgm: Pgm) => void };

function record(fn: (pgm: Pgm) => void): { sql: string[]; noTransaction: number } {
  const out = { sql: [] as string[], noTransaction: 0 };
  fn({ sql: (s) => out.sql.push(s), noTransaction: () => (out.noTransaction += 1) });
  return out;
}

const load = async () =>
  (await import("../../../migrations/core/core__0142_agent-run-execution-leg-ended.mjs")) as unknown as Mod;

const ADD_LEG = "ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS execution_leg integer";
const ADD_ENDED = "ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS execution_leg_ended_at timestamptz";

describe("agent_runs.execution_leg and execution_leg_ended_at — DDL parity (core__0142)", () => {
  // red-first-expect: to have a length of 1
  it("the fresh-install bootstrap ALTERs the table, idempotently, once each, with the schema name quoted", () => {
    const bootstrap = buildCreateStoreSchemaQueries('we"ird').map((q) => q.text);
    expect(
      bootstrap.filter((text) => text === 'ALTER TABLE "we""ird"."agent_runs" ADD COLUMN IF NOT EXISTS execution_leg integer'),
    ).toHaveLength(1);
    expect(
      bootstrap.filter((text) => text === 'ALTER TABLE "we""ird"."agent_runs" ADD COLUMN IF NOT EXISTS execution_leg_ended_at timestamptz'),
    ).toHaveLength(1);
  });

  // red-first-expect: Cannot find module
  it("the migration adds the same columns, idempotently, outside a transaction, under a bounded lock wait", async () => {
    const mod = await load();
    expect(mod.executionLegDdlSql).toEqual([ADD_LEG, ADD_ENDED]);
    const up = record(mod.up);
    expect(up.noTransaction).toBe(1);
    expect(up.sql).toEqual(["SET lock_timeout = 5000", ADD_LEG, ADD_ENDED, "RESET lock_timeout"]);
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
    expect(second!.sql.filter((s) => s.startsWith("ALTER")).every((s) => s.includes("IF NOT EXISTS"))).toBe(true);
  });

  // red-first-expect: Cannot find module
  it("down drops only these columns, with IF EXISTS", async () => {
    const mod = await load();
    expect(record(mod.down).sql).toEqual([
      "ALTER TABLE agent_runs DROP COLUMN IF EXISTS execution_leg_ended_at",
      "ALTER TABLE agent_runs DROP COLUMN IF EXISTS execution_leg",
    ]);
  });

  // red-first-expect: ENOENT
  it("the manifest fragment names the migration and its one table, not destructive", () => {
    const fragment = JSON.parse(
      readFileSync(path.join(process.cwd(), "migrations/manifest.d/core__0142_agent-run-execution-leg-ended.json"), "utf8"),
    ) as { seq: string; file: string; destructive: boolean; tables: string[] };
    expect(fragment).toMatchObject({
      seq: "0142",
      file: "core/core__0142_agent-run-execution-leg-ended.mjs",
      destructive: false,
      tables: ["agent_runs"],
    });
  });

  // red-first-expect: expected undefined to match object
  it("the Drizzle table definition declares both columns nullable with no default (no backfill)", () => {
    const columns = agentRuns as unknown as Record<string, { name: string; notNull: boolean; hasDefault: boolean; columnType: string } | undefined>;
    expect(columns.executionLeg).toMatchObject({ name: "execution_leg", notNull: false, hasDefault: false, columnType: "PgInteger" });
    expect(columns.executionLegEndedAt).toMatchObject({
      name: "execution_leg_ended_at",
      notNull: false,
      hasDefault: false,
      columnType: "PgTimestamp",
    });
    // The run record carries the leg number (the end stamp is a table column only). Its field and the
    // table's column are one name: a rename on one side fails the typecheck (the key must exist on
    // the record) or this comparison (the table must carry the column the field names).
    const legFields: readonly (keyof AgentRunRecord)[] = ["executionLeg"];
    expect(legFields.map((field) => columns[field]?.name)).toEqual(["execution_leg"]);
  });
});
