// cinatra#7661 — the four nullable run columns agree across schema paths.
// red-first-expect: agentRunOwnerSchemaQueries) is not a function
import { readFileSync } from "node:fs";
import { getTableColumns } from "drizzle-orm";
import { expect, it } from "vitest";
import { agentRuns } from "@cinatra-ai/agents/schema";
import { agentRunOwnerSchemaQueries } from "@/lib/agent-run-created-at-schema";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

it("matches bootstrap, Drizzle, migration and manifest for the run owner and limit", async () => {
  const names = ["owner_level", "owner_id", "limit_level", "limit_id"];
  const bootstrap = agentRunOwnerSchemaQueries('a"b');
  const all = buildCreateStoreSchemaQueries('a"b');
  const anchor = all.findIndex(({ text }) => text.includes('"agent_runs" ADD COLUMN IF NOT EXISTS launch_scope_anchor'));
  expect(anchor).toBeGreaterThan(-1);
  expect(all.slice(anchor + 1, anchor + 5)).toEqual(bootstrap);
  expect(bootstrap).toEqual(names.map((name) => ({
    text: `ALTER TABLE "a""b"."agent_runs" ADD COLUMN IF NOT EXISTS ${name} text`,
  })));
  const cols = getTableColumns(agentRuns);
  const fields = [cols.ownerLevel, cols.ownerId, cols.limitLevel, cols.limitId];
  expect(fields.map((c) => [c.name, c.getSQLType(), c.notNull, c.hasDefault]))
    .toEqual(names.map((name) => [name, "text", false, false]));

  const stem = "core__0163_agent-run-owner";
  const fragment = JSON.parse(readFileSync(`migrations/manifest.d/${stem}.json`, "utf8"));
  expect(fragment).toEqual({
    seq: "0163", file: `core/${stem}.mjs`, summary: expect.any(String),
    destructive: false, tables: ["agent_runs"],
  });
  const migration = await import(`../../../migrations/core/${stem}.mjs`);
  const statements: string[] = [];
  const pgm = { sql: (sql: string) => statements.push(...sql.trim().split(/;\s*/).filter(Boolean)) };
  migration.up(pgm);
  expect(statements).toEqual(names.map((name) => `ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS ${name} text`));
  statements.length = 0;
  migration.down(pgm);
  expect(statements.sort()).toEqual(names.map((name) => `ALTER TABLE agent_runs DROP COLUMN IF EXISTS ${name}`).sort());
});
