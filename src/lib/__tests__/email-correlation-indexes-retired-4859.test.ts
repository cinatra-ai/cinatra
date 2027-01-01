import { describe, expect, it } from "vitest";

import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { buildUpSql } from "../../../migrations/core/core__0062_email-correlation-data-indexes.mjs";
import { down, up } from "../../../migrations/core/core__0155_drop-email-correlation-data-indexes.mjs";
import manifest from "../../../migrations/manifest.d/core__0155_drop-email-correlation-data-indexes.json";

const indexes = [
  "objects_data_thread_idx",
  "objects_data_campaign_idx",
  "objects_data_contact_idx",
];

describe("email correlation index retirement (cinatra#4859)", () => {
  it("omits the indexes from the fresh objects schema", () => {
    const ddl = buildCreateStoreSchemaQueries("cinatra").map((query) => query.text).join("\n");
    expect(ddl).toContain('"objects"');
    for (const index of indexes) expect(ddl).not.toContain(index);
  });

  it("drops exactly the three indexes in order", () => {
    const statements: string[] = [];
    up({ sql: (sql: string) => { statements.push(sql); } } as Parameters<typeof up>[0]);
    expect(statements).toEqual(indexes.map((index) => `DROP INDEX IF EXISTS ${index};`));
  });

  it("restores only the core__0062 index definitions on rollback", () => {
    const statements: string[] = [];
    down({ sql: (sql: string) => { statements.push(sql); } } as Parameters<typeof down>[0]);
    expect(statements.map((sql) => sql.trim().replace(/;$/, "").replace(/\s+/g, " "))).toEqual(
      buildUpSql().map((sql) => sql.trim().replace(/;$/, "").replace(/\s+/g, " ")),
    );
  });

  it("registers the migration as non-destructive for objects", () => {
    expect(manifest).toMatchObject({
      seq: "0155",
      file: "core/core__0155_drop-email-correlation-data-indexes.mjs",
      destructive: false,
      tables: ["objects"],
    });
  });
});
