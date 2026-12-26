import { describe, expect, it } from "vitest";

import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { down, up } from "../../../migrations/core/core__0154_drop-email-send-events.mjs";
import manifest from "../../../migrations/manifest.d/core__0154_drop-email-send-events.json";

describe("email send ledger retirement (cinatra#4859)", () => {
  it("omits the ledger from the bootstrap schema", () => {
    const sql = buildCreateStoreSchemaQueries("cinatra").map((query) => query.text).join("\n");
    expect(sql).toContain("agent_run_trigger_waits");
    expect(sql).not.toContain("email_send_events");
  });

  it("drops only the ledger and recreates the empty table and both indexes on rollback", () => {
    const calls: string[] = [];
    const pgm = { sql: (sql: string) => calls.push(sql) } as unknown as Parameters<typeof up>[0];
    up(pgm);
    expect(calls).toEqual(["DROP TABLE IF EXISTS email_send_events;"]);

    calls.length = 0;
    down(pgm);
    const sql = calls.join("\n");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS email_send_events (");
    expect(sql).toContain("CREATE INDEX IF NOT EXISTS email_send_events_cooldown_lookup_idx");
    expect(sql).toContain("CREATE INDEX IF NOT EXISTS email_send_events_run_id_idx");
  });

  it("registers the destructive migration", () => {
    expect(manifest).toMatchObject({
      seq: "0154",
      file: "core/core__0154_drop-email-send-events.mjs",
      destructive: true,
      tables: ["email_send_events"],
    });
  });
});
