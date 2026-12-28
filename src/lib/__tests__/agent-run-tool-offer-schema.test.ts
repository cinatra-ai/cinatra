import { describe, expect, it } from "vitest";
import { agentRuns } from "@cinatra-ai/agents/schema";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

describe("agent_runs.tool_offer (cinatra#8217)", () => {
  it("adds the column once with a replay guard and a quoted schema", () => {
    const queries = buildCreateStoreSchemaQueries('we"ird').filter((q) => q.text.includes("tool_offer"));
    expect(queries.map((q) => q.text)).toEqual(['ALTER TABLE "we""ird"."agent_runs" ADD COLUMN IF NOT EXISTS tool_offer text']);
  });

  it("allows null and has no default", () => {
    expect(agentRuns.toolOffer).toMatchObject({ name: "tool_offer", notNull: false, hasDefault: false });
  });
});
