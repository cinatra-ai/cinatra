import { describe, expect, it } from "vitest";
import { agentRuns } from "@cinatra-ai/agents/schema";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

describe("agent_runs.execution_seconds_left", () => {
  // red-first-expect: to have a length of 1
  it("adds the column once with a replay guard and a quoted schema", () => {
    const queries = buildCreateStoreSchemaQueries('we"ird').filter((q) => q.text.includes("execution_seconds_left"));
    expect(queries).toHaveLength(1);
    expect(queries[0]?.text).toBe('ALTER TABLE "we""ird"."agent_runs" ADD COLUMN IF NOT EXISTS execution_seconds_left double precision');
  });

  // red-first-expect: to be defined
  it("allows null and has no default", () => {
    const column = agentRuns.executionSecondsLeft;
    expect(column).toBeDefined();
    expect(column).toMatchObject({ name: "execution_seconds_left", notNull: false, hasDefault: false });
    expect(column.getSQLType()).toBe("double precision");
  });
});
