/** The offer of tools a run keeps from its start (cinatra#8217): written once, read back with the run. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const captured = vi.hoisted((): { sql: string; params: unknown[] }[] => []);
const kept = vi.hoisted((): { rows: unknown[][] } => ({ rows: [] }));
vi.mock("server-only", () => ({}));
vi.mock("../db", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  return { db: drizzle(async (sql: string, params: unknown[]) => { captured.push({ sql, params }); return { rows: kept.rows }; }) };
});

import { deserializeRun, parseToolOffer } from "../agent-run-serde";
import { setAgentRunToolOffer } from "../run-token-store";

beforeEach(() => { captured.length = 0; });

describe("setAgentRunToolOffer", () => {
  it.each([[["a_read"]], [[]], [null]])("writes %j only while the run keeps none, and gives it back", async (tools) => {
    kept.rows = [[JSON.stringify({ tools })]];
    expect(await setAgentRunToolOffer("run-1", { tools })).toEqual({ tools });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.sql).toMatch(
      /^update \S*"agent_runs" set "tool_offer" = coalesce\(\S*"tool_offer", \$1\) where \S*"id" = \$2 returning "tool_offer"$/,
    );
    expect(captured[0]!.params).toEqual([JSON.stringify({ tools }), "run-1"]);
  });

  it("gives back the offer the run keeps, not the caller's own", async () => {
    kept.rows = [['{"tools":["kept_read"]}']];
    expect(await setAgentRunToolOffer("run-1", { tools: ["a_read"] })).toEqual({ tools: ["kept_read"] });
    expect(await setAgentRunToolOffer("run-1", { tools: null })).toEqual({ tools: ["kept_read"] });
  });

  it("gives no tool when there is no such run", async () => {
    kept.rows = [];
    expect(await setAgentRunToolOffer("run-1", { tools: null })).toEqual({ tools: [] });
  });
});

describe("the offer on the run record", () => {
  it.each([
    [null, null],
    ['{"tools":null}', { tools: null }],
    ['{"tools":["a_read"]}', { tools: ["a_read"] }],
    ["", { tools: [] }],
    ["{", { tools: [] }],
    ["null", { tools: [] }],
    ["{}", { tools: [] }],
    ['{"tools":[1]}', { tools: [] }],
    ['{"tools":"a_read"}', { tools: [] }],
  ])("reads %j", (raw, offer) => {
    expect(parseToolOffer(raw)).toEqual(offer);
    const row = { id: "run-1", inputParams: "{}", createdAt: new Date(0), toolOffer: raw } as unknown as Parameters<typeof deserializeRun>[0];
    expect(deserializeRun(row).toolOffer).toEqual(offer);
  });
});
