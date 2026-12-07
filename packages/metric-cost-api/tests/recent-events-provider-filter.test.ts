import { describe, it, expect, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

// cinatra#5066: the recent-events filter of the cost page takes the provider id
// of any installed connector. Core holds no list of provider ids, so a provider
// it has never heard of filters like any other, and the value only ever reaches
// the database as a bound parameter.
const { mockExecute } = vi.hoisted(() => ({ mockExecute: vi.fn() }));

vi.mock("../src/db", () => ({ db: { execute: mockExecute } }));

import { readRecentEvents } from "../src/store";

const dialect = new PgDialect();

function renderedQuery(): { sql: string; params: unknown[] } {
  expect(mockExecute).toHaveBeenCalledOnce();
  const query = dialect.sqlToQuery(mockExecute.mock.calls[0][0] as SQL);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

beforeEach(() => {
  mockExecute.mockReset();
  mockExecute.mockResolvedValue({ rows: [] });
});

describe("readRecentEvents provider filter", () => {
  it("filters by a provider id that core does not name", async () => {
    await readRecentEvents({ limit: 50, provider: "example-org-llm" });

    const { sql, params } = renderedQuery();
    expect(sql).toMatch(/where provider = \$1/i);
    expect(params).toEqual(["example-org-llm", 50]);
  });

  it("passes a hostile provider value only as a bound parameter", async () => {
    const hostile = "x' OR '1'='1";
    await readRecentEvents({ limit: 10, provider: hostile });

    const { sql, params } = renderedQuery();
    expect(sql).not.toContain(hostile);
    expect(params).toEqual([hostile, 10]);
  });

  it("reads every provider when no provider is given", async () => {
    await readRecentEvents({ limit: 25, provider: "" });

    const { sql, params } = renderedQuery();
    expect(sql).not.toMatch(/where/i);
    expect(params).toEqual([25]);
  });
});
