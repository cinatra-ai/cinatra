// DDL parity for `artifact_review_audit.note` (cinatra#7513): the fresh-install bootstrap leaf
// (src/lib/artifacts/artifact-review-gate-schema.ts), the operator-upgrade migration (migrations/core/core__0171) and the
// Drizzle table name the same column. What is written into it is proven against Postgres in
// packages/agents/src/__tests__/artifact-review-gate-store.integration.test.ts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { getTableColumns } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import * as agentsSchema from "@cinatra-ai/agents/schema";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

type Pgm = { sql: (s: string) => void; noTransaction: () => void };
type Mod = { reviewAuditNoteDdlSql: string; up: (pgm: Pgm) => void; down: (pgm: Pgm) => void };
const load = async () => (await import("../../../migrations/core/core__0171_review-audit-note.mjs")) as unknown as Mod;
const record = (fn: (pgm: Pgm) => void) => {
  const out: string[] = [];
  fn({ sql: (s) => out.push(s), noTransaction: () => out.push("no transaction") });
  return out;
};

describe("artifact_review_audit.note — DDL parity (core__0171)", () => {
  it("the bootstrap adds it once, after the table, with the migration's statement and the schema name quoted", async () => {
    const texts = buildCreateStoreSchemaQueries('we"ird').map((q) => q.text);
    const table = texts.findIndex((t) => t.includes('CREATE TABLE IF NOT EXISTS "we""ird"."artifact_review_audit"'));
    const adds = texts.flatMap((t, i) => (/"artifact_review_audit" ADD COLUMN IF NOT EXISTS note /.test(t) ? [i] : []));
    expect(adds).toHaveLength(1);
    expect(adds[0]).toBeGreaterThan(table);
    expect(texts[adds[0]!]!.replace('"we""ird"."artifact_review_audit"', "artifact_review_audit")).toBe(
      (await load()).reviewAuditNoteDdlSql,
    );
  });

  it("the migration adds the column under a bounded lock wait, and its down drops that column alone", async () => {
    const mod = await load();
    expect(record(mod.up)).toEqual([
      "no transaction",
      "SET lock_timeout = 5000",
      "ALTER TABLE artifact_review_audit ADD COLUMN IF NOT EXISTS note text",
      "RESET lock_timeout",
    ]);
    expect(record(mod.down)).toEqual(["ALTER TABLE artifact_review_audit DROP COLUMN IF EXISTS note"]);
  });

  it("the Drizzle table and the manifest name it", () => {
    const { note } = getTableColumns(agentsSchema.artifactReviewAudit);
    expect(note).toMatchObject({ name: "note", notNull: false });
    const fragment = JSON.parse(
      readFileSync(path.join(process.cwd(), "migrations/manifest.d/core__0171_review-audit-note.json"), "utf8"),
    );
    expect(fragment).toMatchObject({
      seq: "0171",
      file: "core/core__0171_review-audit-note.mjs",
      destructive: false,
      tables: ["artifact_review_audit"],
    });
  });
});
