// DDL parity for `agent_run_optional_step_failures` (cinatra#6415): the fresh-install bootstrap leaf
// (src/lib/agent-run-created-at-schema.ts) and the operator-upgrade migration (migrations/core/core__0149)
// make the same table. Model: agent-run-waiting-conversation-schema.test.ts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { getTableColumns } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { agentRunOptionalStepFailures } from "@cinatra-ai/agents/schema";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

type Pgm = { sql: (s: string) => void; noTransaction: () => void };
type Mod = { optionalStepFailuresDdlSql: string[]; up: (pgm: Pgm) => void; down: (pgm: Pgm) => void };
const load = async () =>
  (await import("../../../migrations/core/core__0149_agent-run-optional-step-failures.mjs")) as unknown as Mod;

function record(fn: (pgm: Pgm) => void): string[] {
  const out: string[] = [];
  fn({ sql: (s) => out.push(s), noTransaction: () => out.push("no transaction") });
  return out;
}

describe("agent_run_optional_step_failures — DDL parity (core__0149)", () => {
  it("the bootstrap makes the table after agent_runs, with the migration's statements and the schema name quoted", async () => {
    const bootstrap = buildCreateStoreSchemaQueries('we"ird').map((q) => q.text);
    const own = bootstrap.filter((text) => text.includes("agent_run_optional_step_failures"));
    expect(own.length).toBeGreaterThan(0);
    expect(own.map((text) => text.replaceAll('"we""ird".', "").replaceAll('"', ""))).toEqual(
      (await load()).optionalStepFailuresDdlSql,
    );
    expect(own.every((text) => text.includes('"we""ird".'))).toBe(true);
    const runs = bootstrap.findIndex((text) => text.startsWith('CREATE TABLE IF NOT EXISTS "we""ird"."agent_runs"'));
    expect(runs).toBeGreaterThanOrEqual(0);
    expect(bootstrap.indexOf(own[0]!)).toBeGreaterThan(runs);
  });

  it("the migration runs outside a transaction under a bounded lock wait, twice with the same guarded statements", async () => {
    const mod = await load();
    const up = record(mod.up);
    expect(up).toEqual(["no transaction", "SET lock_timeout = 5000", ...mod.optionalStepFailuresDdlSql, "RESET lock_timeout"]);
    expect(record(mod.up)).toEqual(up);
    expect(mod.optionalStepFailuresDdlSql.every((s) => s.startsWith("CREATE ") && s.includes("IF NOT EXISTS"))).toBe(true);
    expect(record(mod.down)).toEqual(["DROP TABLE IF EXISTS agent_run_optional_step_failures"]);
  });

  it("a run, attempt and failing call have one row, and the rows are found by run and by organization", async () => {
    const ddl = (await load()).optionalStepFailuresDdlSql;
    expect(ddl).toContain(
      "CREATE UNIQUE INDEX IF NOT EXISTS agent_run_optional_step_failures_once_idx ON agent_run_optional_step_failures (run_id, execution_attempt_id, node_id)",
    );
    expect(ddl).toContain("CREATE INDEX IF NOT EXISTS agent_run_optional_step_failures_org_idx ON agent_run_optional_step_failures (org_id)");
    const store = readFileSync(path.join(process.cwd(), "packages/agents/src/optional-step-failure-store.ts"), "utf8");
    expect(store).toMatch(/onConflictDoNothing\(\{[\s\S]*?runId, agentRunOptionalStepFailures\.executionAttemptId, agentRunOptionalStepFailures\.nodeId\]/);
  });

  it("the Drizzle table and the manifest name what the migration makes", async () => {
    const [table] = (await load()).optionalStepFailuresDdlSql;
    const declared = [...table!.matchAll(/^ {2}(\w+) /gm)].map((m) => m[1]);
    const columns = Object.values(getTableColumns(agentRunOptionalStepFailures));
    expect(columns.map((c) => c.name)).toEqual(declared);
    expect(columns.every((c) => c.notNull)).toBe(true);
    const fragment = JSON.parse(
      readFileSync(path.join(process.cwd(), "migrations/manifest.d/core__0149_agent-run-optional-step-failures.json"), "utf8"),
    );
    expect(fragment).toMatchObject({
      seq: "0149",
      file: "core/core__0149_agent-run-optional-step-failures.mjs",
      destructive: false,
      tables: ["agent_run_optional_step_failures"],
    });
  });
});
