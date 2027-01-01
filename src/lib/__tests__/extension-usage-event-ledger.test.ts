/**
 * cinatra#5066: what an extension can and cannot get stored on the usage
 * ledger. The event goes through the real extension host context, the real bus
 * and the real cost subscriber; only the insert and the price tables are
 * replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const insert = vi.hoisted(() => vi.fn<(row: Record<string, unknown>) => Promise<void>>());
vi.mock("../../../packages/metric-cost-api/src/store", () => ({ insertUsageEvent: insert }));
vi.mock("../../../packages/metric-cost-api/src/pricing", () => ({
  computeLlmCostUsd: () => 1,
  computeImageCostUsd: () => 1,
}));

// The root test config puts a stub in the place of the bus; this is the real one.
vi.mock("@cinatra-ai/metric-usage-api", () => import("../../../packages/metric-contracts/src/index"));

import type { HostUsageEvent } from "@cinatra-ai/sdk-extensions";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { startUsageEventSubscriber } from "../../../packages/metric-cost-api/src/event-subscriber";

const PKG = "@acme/ledger-connector";
const at = "2026-12-24T10:00:00.000Z";

const service = {
  source: "service",
  operation: "company_lookup",
  unit: "credit",
  quantity: 3,
  costUsd: 0.125,
  agentLabel: null,
  idempotencyKey: "call-1",
  occurredAt: at,
};
/** What only the host may put on the bus, with what the reading would refuse. */
const forged = {
  ...service,
  source: "extension-service",
  provider: "@acme/other-connector",
  costUsd: -5,
  idempotencyKey: "raw-key",
};
const llm = {
  source: "llm",
  provider: "@acme/model-connector",
  model: "acme-large",
  operation: "generate",
  agentLabel: null,
  inputTokens: 1,
  outputTokens: 1,
  cachedInputTokens: 0,
  reasoningOutputTokens: 0,
  idempotencyKey: "llm-1",
  occurredAt: at,
};
/** An event kind of one connector that the SDK still declares. */
const former = {
  source: "apollo",
  operation: "people_search",
  agentLabel: null,
  requestCount: 1,
  resultCount: 2,
  creditsConsumed: 1,
  idempotencyKey: "apollo-1",
  occurredAt: at,
};

const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
const { emitUsage } = createExtensionHostContext(PKG, ["telemetry"]).telemetry;

/** Emit `event`, then a marker event, and answer the rows stored before it. */
async function rowsFor(event: unknown, after?: () => void) {
  emitUsage(event as HostUsageEvent);
  after?.();
  await new Promise((resolve) => setTimeout(resolve, 20));
  emitUsage({ ...llm, idempotencyKey: "marker" } as HostUsageEvent);
  await vi.waitFor(() => expect(insert.mock.lastCall?.[0].idempotencyKey).toBe("marker"));
  return insert.mock.calls.map(([row]) => row).slice(0, -1);
}
const drops = () =>
  warn.mock.calls
    .map((call) => call.at(-1) as { field?: string; dropped?: number })
    .filter((fields) => fields?.dropped !== undefined);

beforeEach(() => {
  insert.mockReset().mockResolvedValue(undefined);
  warn.mockClear();
  startUsageEventSubscriber(); // internally idempotent
});

describe("the ledger rows an extension can cause", () => {
  it("a valid service event stores one row, under the extension's own name", async () => {
    expect(await rowsFor(service)).toEqual([
      expect.objectContaining({
        source: "service",
        provider: PKG,
        costUsd: "0.12500000",
        idempotencyKey: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    ]);
    expect(drops()).toEqual([]);
  });

  it.each([
    ["the host's own source", forged],
    ["core's knowledge graph source", { ...forged, source: "graphiti" }],
    ["a name every object has", { ...forged, source: "constructor" }],
    ["the source of an event kind of one connector", former],
    ["an object that prints as a declared source", { ...llm, source: new String("llm") }],
    ["no source", { ...forged, source: undefined }],
  ])("an event with %s stores no row and is counted", async (_what, event) => {
    expect(await rowsFor(event)).toEqual([]);
    expect(drops()).toEqual([{ field: "source", dropped: expect.any(Number) }]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("raw-key");
  });

  it("an event whose source cannot be read, or that is no object, stores no row and is counted", async () => {
    const unreadable = Object.defineProperty({ ...forged }, "source", {
      get() {
        throw new Error("no");
      },
    });
    for (const event of [unreadable, null, "service"]) {
      insert.mockClear();
      expect(await rowsFor(event)).toEqual([]);
    }
    expect(drops().map(({ field }) => field)).toEqual(["source", "source", "source"]);
  });

  it("a source that changes after the check is not believed", async () => {
    let reads = 0;
    const turning = Object.defineProperty({ ...forged }, "source", {
      get: () => (reads++ === 0 ? "llm" : "extension-service"),
    });
    expect((await rowsFor(turning)).map((row) => row.source)).toEqual(["llm"]);

    insert.mockClear();
    const changed: Record<string, unknown> = { ...llm };
    const rows = await rowsFor(changed, () => Object.assign(changed, forged));
    expect(rows.map((row) => row.source)).toEqual(["llm"]);
  });
});
