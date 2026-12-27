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
  expect(all.slice(anchor + 1, anchor + 1 + bootstrap.length)).toEqual(bootstrap);
  expect(bootstrap.slice(0, 4)).toEqual(names.map((name) => ({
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
    destructive: false, tables: ["agent_runs", "installed_extension"],
  });
  const migration = await import(`../../../migrations/core/${stem}.mjs`);
  const statements: string[] = [];
  const normalize = (sql: string) => sql.trim().replace(/\s+/g, " ");
  const pgm = { sql: (sql: string) => statements.push(normalize(sql)) };
  migration.up(pgm);
  expect(bootstrap[6].text).toContain("CREATE TRIGGER trg_agent_run_owner_fixed");
  const ddl = bootstrap.map(({ text }) => text.replaceAll(/"a""b"\."(\w+)"/g, "$1") + ";").join(" ");
  const installedFor = 'ALTER TABLE "a""b"."installed_extension" ADD COLUMN IF NOT EXISTS installed_for jsonb';
  expect(all.map(({ text }) => text)).toContain(installedFor);
  expect(statements).toEqual([normalize(ddl), `${installedFor.replace('"a""b"."installed_extension"', "installed_extension")};`]);
  statements.length = 0;
  migration.down(pgm);
  expect(statements).toEqual(["ALTER TABLE installed_extension DROP COLUMN IF EXISTS installed_for;", [
    "DROP TRIGGER IF EXISTS trg_agent_run_owner_fixed ON agent_runs;",
    "DROP FUNCTION IF EXISTS fn_agent_run_owner_fixed();",
    ...names.reverse().map(name => `ALTER TABLE agent_runs DROP COLUMN IF EXISTS ${name};`),
  ].join(" ")]);
});
