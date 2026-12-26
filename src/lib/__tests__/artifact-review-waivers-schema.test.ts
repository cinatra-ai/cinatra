// DDL parity for the review waiver tables (cinatra#6436): the fresh-install bootstrap leaf
// (src/lib/artifacts/artifact-review-gate-schema.ts), the operator-upgrade migration (migrations/core/core__0151) and the
// Drizzle tables name the same thing. Model: agent-run-optional-step-failure-schema.test.ts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { getTableColumns } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import * as agentsSchema from "@cinatra-ai/agents/schema";
import { assignmentScopeConstraintsSql } from "@/lib/assignment-scope";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

type Pgm = { sql: (s: string) => void };
type Mod = { reviewWaiversDdlSql: string[]; up: (pgm: Pgm) => void; down: (pgm: Pgm) => void };
const load = async () => (await import("../../../migrations/core/core__0151_artifact-review-waivers.mjs")) as unknown as Mod;
const record = (fn: (pgm: Pgm) => void) => {
  const out: string[] = [];
  fn({ sql: (s) => out.push(s) });
  return out;
};
const flat = (s: string) => s.replace(/\s+/g, " ");

describe("the review waiver tables — DDL parity (core__0151)", () => {
  it("the bootstrap makes them with the migration's statements and the schema name quoted", async () => {
    const own = buildCreateStoreSchemaQueries('we"ird')
      .map((q) => q.text)
      .filter((text) => text.includes("artifact_review_waiver"));
    expect(own).toHaveLength(4);
    expect(own.every((text) => text.includes('"we""ird".'))).toBe(true);
    expect(own.map((text) => text.replaceAll('"we""ird".', "").replaceAll('"', ""))).toEqual((await load()).reviewWaiversDdlSql);
  });

  it("the migration only adds, replays, and its down drops the referencing table first", async () => {
    const mod = await load();
    expect(record(mod.up)).toEqual(mod.reviewWaiversDdlSql);
    expect(mod.reviewWaiversDdlSql.every((s) => /^CREATE (TABLE|INDEX|UNIQUE INDEX) IF NOT EXISTS /.test(s))).toBe(true);
    expect(record(mod.down)).toEqual([
      "DROP TABLE IF EXISTS artifact_review_waiver_records",
      "DROP TABLE IF EXISTS artifact_review_waivers",
    ]);
  });

  it("the scope checks are the exact-scope rule's own", async () => {
    expect(flat((await load()).reviewWaiversDdlSql[0]!)).toContain(flat(assignmentScopeConstraintsSql("artifact_review_waivers")));
  });

  it("the Drizzle tables and the manifest name what the migration makes", async () => {
    const [waivers, , records] = (await load()).reviewWaiversDdlSql;
    const declared = (ddl: string) => [...ddl.matchAll(/^ {2}([a-z_]+) /gm)].map((m) => m[1]);
    const columns = (table: Parameters<typeof getTableColumns>[0]) => Object.values(getTableColumns(table)).map((c) => c.name);
    expect(columns(agentsSchema.artifactReviewWaivers)).toEqual(declared(waivers!));
    expect(columns(agentsSchema.artifactReviewWaiverRecords)).toEqual(declared(records!));
    const fragment = JSON.parse(
      readFileSync(path.join(process.cwd(), "migrations/manifest.d/core__0151_artifact-review-waivers.json"), "utf8"),
    );
    expect(fragment).toMatchObject({
      seq: "0151",
      file: "core/core__0151_artifact-review-waivers.mjs",
      destructive: false,
      tables: ["artifact_review_waivers", "artifact_review_waiver_records"],
    });
  });
});
