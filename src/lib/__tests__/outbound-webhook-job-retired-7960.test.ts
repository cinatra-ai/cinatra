/**
 * cinatra#7960: core no longer sends a chat mention to the web address of an
 * assistant. The function, its job, the code that recorded failed deliveries, the
 * code that kept the addresses and the sender in the webhook package are gone.
 * This change drops no table; a later one does, with its own migration.
 *
 * What stays, with tests of its own in packages/webhooks: the check of incoming
 * webhooks, and the address guard that the page capture uses.
 */
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import * as webhooks from "@cinatra-ai/webhooks";
import { BACKGROUND_JOB_NAMES } from "../background-jobs-names";

const ROOT = path.resolve(__dirname, "..", "..", "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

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

  it("the webhook package no longer offers its sender", () => {
    expect(Object.keys(webhooks)).not.toContain("deliverOutbound");
    expect(Object.keys(JSON.parse(read("packages/webhooks/package.json")).exports)).not.toContain("./outbound");
  });
});
