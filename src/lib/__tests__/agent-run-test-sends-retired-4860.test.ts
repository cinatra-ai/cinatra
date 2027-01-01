// cinatra#4860: the ledger of the former test send in core is gone. The fresh-install
// bootstrap and the Drizzle schema no longer make the table, and core__0153 drops it where it exists.
import { readFileSync } from "node:fs";
import path from "node:path";
import { getTableName, isTable } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import * as agentsSchema from "@cinatra-ai/agents/schema";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

const TABLE = "agent_run_test_sends";
const FILE = "core__0153_drop-agent-run-test-sends";

type Pgm = { sql: (s: string) => void };
type Mod = { up: (pgm: Pgm) => void; down: (pgm: Pgm) => void };
const record = (fn: (pgm: Pgm) => void) => {
  const out: string[] = [];
  fn({ sql: (s) => out.push(s) });
  return out;
};

describe("the test send ledger is gone (core__0153)", () => {
  it("the bootstrap names the table nowhere", () => {
    const texts = buildCreateStoreSchemaQueries("cinatra").map((q) => q.text);
    // The list must be the real one, or an empty list passes.
    expect(texts.some((text) => text.includes('"agent_run_hitl_prompts"'))).toBe(true);
    expect(texts.filter((text) => text.includes(TABLE))).toEqual([]);
  });

  it("the Drizzle schema declares no such table", () => {
    const names = Object.values(agentsSchema).filter((value) => isTable(value)).map((table) => getTableName(table));
    expect(names).toContain("agent_run_hitl_prompts");
    expect(names).not.toContain(TABLE);
  });

  it("the migration drops exactly that table, and its down makes it again in the shape it had", async () => {
    const drop = (await import(`../../../migrations/core/${FILE}.mjs`)) as unknown as Mod;
    const made = (await import("../../../migrations/core/core__0067_agent-run-test-sends-ledger.mjs")) as unknown as Mod;
    expect(record(drop.up)).toEqual([`DROP TABLE IF EXISTS ${TABLE};`]);
    expect(record(drop.down)).toEqual(record(made.up));
  });

  it("the manifest says that it is destructive and which table it is", () => {
    const entry = JSON.parse(readFileSync(path.join(process.cwd(), `migrations/manifest.d/${FILE}.json`), "utf8"));
    expect(entry).toMatchObject({ seq: "0153", file: `core/${FILE}.mjs`, destructive: true, tables: [TABLE] });
  });
});
