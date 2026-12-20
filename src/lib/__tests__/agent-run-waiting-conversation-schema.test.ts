// DDL parity for `agent_run_waiting_conversations` (cinatra#5989): the fresh-install bootstrap leaf
// (src/lib/agent-run-created-at-schema.ts) and the operator-upgrade migration (migrations/core/core__0144)
// make the same table. Model: agent-run-execution-leg-schema.test.ts. The statements run on a real database in
// packages/agents/src/__tests__/waiting-conversation-store.integration.test.ts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { getTableColumns } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { agentRunWaitingConversations } from "@cinatra-ai/agents/schema";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

type Pgm = { sql: (s: string) => void; noTransaction: () => void };
type Mod = { waitingConversationsDdlSql: string[]; up: (pgm: Pgm) => void; down: (pgm: Pgm) => void };
const load = async () =>
  (await import("../../../migrations/core/core__0144_agent-run-waiting-conversations.mjs")) as unknown as Mod;

function record(fn: (pgm: Pgm) => void): string[] {
  const out: string[] = [];
  fn({ sql: (s) => out.push(s), noTransaction: () => out.push("no transaction") });
  return out;
}

describe("agent_run_waiting_conversations — DDL parity (core__0144)", () => {
  it("the bootstrap makes the table after agent_runs, with the migration's statements and the schema name quoted", async () => {
    const bootstrap = buildCreateStoreSchemaQueries('we"ird').map((q) => q.text);
    const own = bootstrap.filter((text) => text.includes("agent_run_waiting_conversations"));
    expect(own.length).toBeGreaterThan(0);
    expect(own.map((text) => text.replaceAll('"we""ird".', "").replaceAll('"', ""))).toEqual(
      (await load()).waitingConversationsDdlSql,
    );
    expect(own.every((text) => text.includes('"we""ird".'))).toBe(true);
    const runs = bootstrap.findIndex((text) => text.startsWith('CREATE TABLE IF NOT EXISTS "we""ird"."agent_runs"'));
    expect(runs).toBeGreaterThanOrEqual(0);
    expect(bootstrap.indexOf(own[0]!)).toBeGreaterThan(runs);
  });

  it("the migration runs outside a transaction under a bounded lock wait, twice with the same guarded statements", async () => {
    const mod = await load();
    const up = record(mod.up);
    expect(up).toEqual(["no transaction", "SET lock_timeout = 5000", ...mod.waitingConversationsDdlSql, "RESET lock_timeout"]);
    expect(record(mod.up)).toEqual(up);
    expect(mod.waitingConversationsDdlSql.every((s) => s.startsWith("CREATE ") && s.includes("IF NOT EXISTS"))).toBe(true);
    expect(record(mod.down)).toEqual(["DROP TABLE IF EXISTS agent_run_waiting_conversations"]);
  });

  it("the Drizzle table and the manifest name what the migration makes", async () => {
    const [table] = (await load()).waitingConversationsDdlSql;
    const declared = [...table!.matchAll(/^ {2}(\w+) /gm)].map((m) => m[1]);
    const columns = Object.values(getTableColumns(agentRunWaitingConversations));
    expect(columns.map((c) => c.name)).toEqual(declared);
    expect(columns.every((c) => c.notNull)).toBe(true);
    const fragment = JSON.parse(
      readFileSync(path.join(process.cwd(), "migrations/manifest.d/core__0144_agent-run-waiting-conversations.json"), "utf8"),
    );
    expect(fragment).toMatchObject({
      seq: "0144",
      file: "core/core__0144_agent-run-waiting-conversations.mjs",
      destructive: false,
      tables: ["agent_run_waiting_conversations"],
    });
  });
});
