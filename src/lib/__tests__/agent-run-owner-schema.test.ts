// cinatra#7661: the bootstrap and its migration twin make the same columns and the same trigger.
// What the trigger refuses is shown on a real database in run-owner.integration.test.ts.
import { expect, it } from "vitest";
import * as schema from "@/lib/agent-run-created-at-schema";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

// red-first-expect: agentRunOwnerSchemaQueries is not a function
it("the bootstrap carries the statements of core__0172, after the table exists", async () => {
  const queries = schema.agentRunOwnerSchemaQueries('a"b').map(({ text }) => text);
  const all = buildCreateStoreSchemaQueries('a"b').map(({ text }) => text);
  const at = all.indexOf(queries[0]);
  expect(at).toBeGreaterThan(all.findIndex((text) => /^CREATE TABLE IF NOT EXISTS "a""b"\."agent_runs"/.test(text)));
  expect(all.slice(at, at + queries.length)).toEqual(queries);

  const { up } = await import("../../../migrations/core/core__0172_agent-run-owner.mjs");
  const ran: string[] = [];
  up({ sql: (text: string) => ran.push(text) } as never);
  const unqualified = queries.map((text) => text.replaceAll('"a""b".', "").replaceAll('"', ""));
  expect(ran.join("\n").trim()).toBe(unqualified.map((text) => `${text};`).join("\n"));
});
