// `agent_run_models` (cinatra#6978): the bootstrap DDL (src/lib/agent-run-created-at-schema.ts) and the Drizzle table name
// the same columns and the same key. A new table needs no migration artifact (migrations/README.md, "Additive").
import { getTableColumns } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { expect, it } from "vitest";

import { agentRunModels } from "@cinatra-ai/agents/schema";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

it("the bootstrap makes agent_run_models after agent_runs, as the Drizzle table declares it", () => {
  const bootstrap = buildCreateStoreSchemaQueries('we"ird').map((q) => q.text);
  const own = bootstrap.filter((text) => text.includes("agent_run_models"));
  expect(own).toHaveLength(1);
  const [ddl] = own as [string];
  expect(ddl).toMatch(/^CREATE TABLE IF NOT EXISTS "we""ird"\."agent_run_models"/);
  expect(ddl).toContain('REFERENCES "we""ird"."agent_runs"(id) ON DELETE CASCADE');
  const runs = bootstrap.findIndex((text) => text.startsWith('CREATE TABLE IF NOT EXISTS "we""ird"."agent_runs"'));
  expect(runs).toBeGreaterThanOrEqual(0);
  expect(bootstrap.indexOf(ddl)).toBeGreaterThan(runs);

  const columns = Object.values(getTableColumns(agentRunModels));
  expect(columns.map((c) => c.name)).toEqual([...ddl.matchAll(/^ {2}([a-z_]+) /gm)].map((m) => m[1]));
  expect(columns.every((c) => c.notNull)).toBe(true);
  const primary = columns.filter((c) => c.primary).map((c) => c.name);
  expect([...ddl.matchAll(/^ {2}([a-z_]+) .*PRIMARY KEY/gm)].map((m) => m[1])).toEqual(primary);
  const { foreignKeys } = getTableConfig(agentRunModels);
  expect(foreignKeys.map((f) => f.onDelete)).toEqual(["cascade"]);
});
