/** The offer of tools a run keeps from its start (cinatra#8217): written once, read back with the run. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const captured = vi.hoisted((): { sql: string; params: unknown[] }[] => []);
vi.mock("server-only", () => ({}));
vi.mock("../db", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  return { db: drizzle(async (sql: string, params: unknown[]) => { captured.push({ sql, params }); return { rows: [] }; }) };
});

import { deserializeRun, parseToolOffer } from "../agent-run-serde";
import { setAgentRunToolOffer } from "../run-token-store";

beforeEach(() => { captured.length = 0; });

describe("setAgentRunToolOffer", () => {
  it.each([[["a_read"]], [[]], [null]])("writes %j only while the run keeps none", async (tools) => {
    await setAgentRunToolOffer("run-1", { tools });
    expect(captured).toHaveLength(1);
    const [set, where] = captured[0]!.sql.split(" where ");
    expect(set).toMatch(/^update .*"agent_runs" set "tool_offer" = \$1$/);
    expect(where).toMatch(/"id" = \$2 and .*"tool_offer" is null\)$/);
    expect(captured[0]!.params).toEqual([JSON.stringify({ tools }), "run-1"]);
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
