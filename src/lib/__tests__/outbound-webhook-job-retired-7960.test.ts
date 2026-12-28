/**
 * cinatra#7960: core no longer sends a chat mention to the web address of an
 * assistant. The function, its job, the record of failed deliveries, the store
 * of the addresses and the sender in the webhook package are gone.
 *
 * What stays, with tests of its own in packages/webhooks: the check of incoming
 * webhooks, and the address guard that the page capture uses.
 */
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import * as webhooks from "@cinatra-ai/webhooks";
import { BACKGROUND_JOB_NAMES } from "../background-jobs-names";

const ROOT = path.resolve(__dirname, "..", "..", "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

function sqlOf(step: (pgm: never) => void): string {
  const out: string[] = [];
  step({ sql: (text: string) => out.push(text) } as never);
  return out.join("\n");
}

describe("the outgoing webhook job is gone", () => {
  it("no job of that name exists, and the registry holds no handler for it", () => {
    expect(Object.values(BACKGROUND_JOB_NAMES)).not.toContain("webhook-outbound-delivery");
    expect(read("src/lib/background-jobs-registry.ts")).not.toMatch(/WEBHOOK_OUTBOUND_DELIVERY|deliverOutbound/);
  });

  it.each([
    "src/lib/assistant-webhook.ts",
    "src/lib/assistant-profiles.ts",
    "src/lib/webhook-outbound-deadletter.server.ts",
    "packages/webhooks/src/outbound.ts",
    "packages/webhooks/src/outbound-types.ts",
  ])("%s is deleted", (rel) => {
    expect(existsSync(path.join(ROOT, rel))).toBe(false);
  });

  it("the webhook package sends nothing", () => {
    expect(Object.keys(webhooks)).not.toContain("deliverOutbound");
    expect(Object.keys(JSON.parse(read("packages/webhooks/package.json")).exports)).not.toContain("./outbound");
  });

  // The statements a fresh database is built from, the imported schema parts included.
  it("a fresh database gets neither of the two tables", async () => {
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const statements = buildCreateStoreSchemaQueries("cinatra").map((query) => (query as { text: string }).text).join("\n");
    expect(statements).toContain('"agent_run_triggers"');
    expect(statements).not.toMatch(/webhook_outbound_dead_letter|assistant_profiles/);
  });

  it("the migration drops both tables, and its way back creates both", async () => {
    const file = path.join(ROOT, "migrations/core/core__0172_drop-outbound-webhook-tables.mjs");
    expect(existsSync(file)).toBe(true);
    const { up, down } = await import(pathToFileURL(file).href);
    expect(sqlOf(up)).toContain("DROP TABLE IF EXISTS webhook_outbound_dead_letter;");
    expect(sqlOf(up)).toContain("DROP TABLE IF EXISTS public.assistant_profiles;");
    expect(sqlOf(down)).toContain("CREATE TABLE IF NOT EXISTS webhook_outbound_dead_letter (");
    expect(sqlOf(down)).toContain("CREATE TABLE IF NOT EXISTS public.assistant_profiles (");
  });
});
