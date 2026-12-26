// red-first-expect: Cannot find module '/migrations/core/core__0137_agent-template-seeded-flow-digest.mjs'
// DDL parity for the digest of the flow a row was seeded or installed with
// (cinatra#4903): `agent_templates.seeded_flow_digest`.
//
// The column has TWO homes that must agree: the fresh-install bootstrap DDL
// (`buildCreateStoreSchemaQueries`, its own line beside the agent_templates
// run-gate leaf) and the operator-upgrade migration (`migrations/core/core__0137`).
// This suite pins both, that the migration can run twice (the guard makes a
// replay change nothing: the same idempotent statements both times), its lock
// posture (outside a transaction, lock_timeout set first and reset last), its
// down, and the Drizzle table definition. Model:
// agent-template-publish-rows-schema.test.ts. Migrations are proven against a
// real database only by scripts/ci/upgrade-proof.sh; this suite, like its
// neighbours, records the statements.
import { describe, expect, it } from "vitest";

import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { agentTemplates } from "@cinatra-ai/agents/schema";

type Pgm = { sql: (s: string) => void; noTransaction: () => void };
type Mod = { agentTemplateSeededFlowDigestDdlSql: string; up: (pgm: Pgm) => void; down: (pgm: Pgm) => void };

function record(fn: (pgm: Pgm) => void): { sql: string[]; noTransaction: number } {
  const out = { sql: [] as string[], noTransaction: 0 };
  fn({ sql: (s) => out.sql.push(s), noTransaction: () => (out.noTransaction += 1) });
  return out;
}

const load = async () =>
  (await import("../../../migrations/core/core__0137_agent-template-seeded-flow-digest.mjs")) as unknown as Mod;

describe("agent_templates.seeded_flow_digest — DDL parity", () => {
  it("the fresh-install bootstrap ALTERs the table, idempotently, once, with the schema name quoted", () => {
    const bootstrap = buildCreateStoreSchemaQueries('we"ird').map((q) => q.text);
    expect(
      bootstrap.filter((text) => text === 'ALTER TABLE "we""ird"."agent_templates" ADD COLUMN IF NOT EXISTS seeded_flow_digest text'),
    ).toHaveLength(1);
  });

  it("the migration adds the same column, idempotently, outside a transaction, under a bounded lock wait", async () => {
    const mod = await load();
    expect(mod.agentTemplateSeededFlowDigestDdlSql).toBe("ALTER TABLE agent_templates ADD COLUMN IF NOT EXISTS seeded_flow_digest text");
    const up = record(mod.up);
    expect(up.noTransaction).toBe(1);
    expect(up.sql).toEqual([
      "SET lock_timeout = 5000",
      "ALTER TABLE agent_templates ADD COLUMN IF NOT EXISTS seeded_flow_digest text",
      "RESET lock_timeout",
    ]);
  });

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

  it("down drops only this column, with IF EXISTS", async () => {
    const mod = await load();
    expect(record(mod.down).sql).toEqual(["ALTER TABLE agent_templates DROP COLUMN IF EXISTS seeded_flow_digest"]);
  });

  it("the Drizzle table definition declares the column nullable text with no default (no backfill)", () => {
    const column = (agentTemplates as unknown as Record<string, { name: string; notNull: boolean; hasDefault: boolean; columnType: string } | undefined>).seededFlowDigest;
    expect(column).toBeDefined();
    expect(column!.name).toBe("seeded_flow_digest");
    expect(column!.notNull).toBe(false);
    expect(column!.hasDefault).toBe(false);
    expect(column!.columnType).toBe("PgText");
  });
});
