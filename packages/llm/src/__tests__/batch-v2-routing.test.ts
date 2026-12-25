/**
 * cinatra#2396, cinatra#5112 — CORE batch routing: the capability probe and the
 * one surface a batch runs on, the neutral `batchV2` the adapter declares.
 *
 * What each block proves:
 *   - PROBE      — whether a provider offers the neutral surface. The v1 method
 *                  names alone never count, whichever provider carries them.
 *   - PREFERENCE — an adapter carrying BOTH surfaces is driven through v2, and
 *                  its v1 methods are never touched.
 *   - V1 ONLY    — an adapter without `batchV2` is refused and its v1 methods are
 *                  never called, for every provider alike.
 *   - V1 ENTRY   — the v1 entry points ignore `batchV2` entirely.
 *   - SEAM       — `outputSchema` is sanitized ONCE, core-side.
 *   - MIXED      — succeeded/errored/canceled/expired all land, and a partial
 *                  success keeps its successful rows.
 *
 * Harness mirrors `batch-api.test.ts` (the v1 dispatch suite) so the two read
 * as one story; adapters are supplied through the connector-registered surface
 * exactly as in production.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const v2 = {
    submit: vi.fn(),
    retrieve: vi.fn(),
    download: vi.fn(),
    cancel: vi.fn(),
  };
  const v1 = {
    submitBatch: vi.fn(),
    retrieveBatch: vi.fn(),
    downloadBatchResults: vi.fn(),
    cancelBatch: vi.fn(),
  };
  return {
    v2,
    v1,
    // Mutated per test so one module graph can serve every skew combination.
    adaptersByProvider: {} as Record<string, object>,
  };
});

vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderAdapterSurface: vi.fn((providerId: string) => {
    const adapter = h.adaptersByProvider[providerId];
    return adapter
      ? { abiVersion: 1 as const, providerId, createAdapter: async () => adapter }
      : null;
  }),
  getLlmProviderSurface: vi.fn(() => null),
  requireLlmProviderSurface: vi.fn((providerId: string) => {
    throw new Error(`The "${providerId}" LLM provider connector is not installed/active`);
  }),
  listLlmProviderSurfaces: vi.fn(() => []),
}));

vi.mock("../mcp-access", () => ({
  // cinatra#2565 — the reserved-first-party-label guard; identity here
  // (these suites do not exercise external-label impostors).
  withoutReservedFirstPartyLabelTools: vi.fn((tools: unknown[]) => tools),
  buildLlmMcpServerTool: vi.fn(async () => null),
  buildExternalMcpServerTools: vi.fn(async () => []),
  getLlmMcpCredentials: vi.fn(),
  hasLlmMcpAccess: vi.fn(),
  getLlmMcpAccessStatus: vi.fn(),
  getPublicMcpServerUrl: vi.fn(),
  buildA2aBearerToken: vi.fn(),
}));
vi.mock("@/lib/external-mcp-registry", () => ({
  buildRegisteredExternalMcpServerTools: vi.fn(async () => []),
  buildSingleExternalMcpTool: vi.fn(async () => null),
}));
vi.mock("@/lib/database", () => ({
  readDefaultLlmProviderFromDatabase: vi.fn(() => "openai"),
  readDefaultImageProviderFromDatabase: vi.fn(() => null),
  readLlmProviderFailoverPolicyFromDatabase: vi.fn(() => "exact"),
}));
vi.mock("../tools/skills", () => ({
  buildSkillTools: vi.fn().mockResolvedValue([]),
  buildSkillContext: vi.fn().mockResolvedValue(""),
  readSkillContent: vi.fn().mockResolvedValue(null),
  createShellTool: vi.fn(),
  createLocalSkillShellTool: vi.fn(),
  createMcpServerTool: vi.fn(),
  createWebSearchTool: vi.fn(),
  buildMcpTools: vi.fn(),
}));

import {
  probeBatchCapability,
  orchestrateSubmitBatchV2,
  orchestrateRetrieveBatchV2,
  orchestrateDownloadBatchOutcomesV2,
  orchestrateCancelBatchV2,
  orchestrateSubmitBatch,
  isBatchNotSupportedError,
} from "../index";
import type { LlmBatchV2Request } from "../index";

// ---------------------------------------------------------------------------
// Adapter fixtures.
// ---------------------------------------------------------------------------

/** A connector carrying BOTH surfaces. */
function migratedAdapter(provider: string) {
  return {
    provider,
    defaultModel: `${provider}-default-model`,
    ...h.v1,
    batchV2: { version: 2 as const, ...h.v2 },
  };
}

/** Only the v1 methods, no neutral surface. */
function legacyAdapter(provider: string) {
  return { provider, defaultModel: `${provider}-default-model`, ...h.v1 };
}

/** No batch surface at all (today: gemini). */
function batchlessAdapter(provider: string) {
  return { provider, defaultModel: `${provider}-default-model` };
}

const REQUESTS: LlmBatchV2Request[] = [
  {
    customId: "row-1",
    system: "You are terse.",
    messages: [{ role: "user", content: "hi" }],
  },
];

beforeEach(() => {
  process.env.CINATRA_REQUIRE_ACTOR_CONTEXT = "false";
  for (const fn of [...Object.values(h.v1), ...Object.values(h.v2)]) fn.mockReset();
  h.adaptersByProvider = {};
});

// ---------------------------------------------------------------------------
// PROBE
// ---------------------------------------------------------------------------
describe("probeBatchCapability", () => {
  it("reports version 2 for an adapter declaring the neutral surface", async () => {
    h.adaptersByProvider.anthropic = migratedAdapter("anthropic");
    expect(await probeBatchCapability("anthropic")).toEqual({
      provider: "anthropic",
      batchVersion: 2,
      cancelSupported: true,
    });
  });

  it.each(["openai", "anthropic", "gemini"] as const)(
    "the v1 methods alone are NOT a batch surface, whoever carries them (%s)",
    async (provider) => {
      h.adaptersByProvider[provider] = legacyAdapter(provider);
      expect(await probeBatchCapability(provider)).toEqual({
        provider,
        batchVersion: null,
        cancelSupported: false,
      });
    },
  );

  it("reports null for an adapter with no batch surface, and for an unresolvable provider", async () => {
    h.adaptersByProvider.gemini = batchlessAdapter("gemini");
    expect(await probeBatchCapability("gemini")).toMatchObject({ batchVersion: null });
    expect(await probeBatchCapability("openai")).toEqual({
      provider: "openai",
      batchVersion: null,
      cancelSupported: false,
    });
  });

  it("FAIL-CLOSED: an UNRECOGNISED batchV2.version is not treated as a newer surface", async () => {
    h.adaptersByProvider.anthropic = {
      ...batchlessAdapter("anthropic"),
      batchV2: { version: 99, submit: h.v2.submit, retrieve: h.v2.retrieve, download: h.v2.download },
    };
    expect(await probeBatchCapability("anthropic")).toMatchObject({ batchVersion: null });
  });

  it("cancelSupported is probed SEPARATELY — a v2 surface may omit cancel", async () => {
    h.adaptersByProvider.anthropic = {
      ...batchlessAdapter("anthropic"),
      batchV2: { version: 2 as const, submit: h.v2.submit, retrieve: h.v2.retrieve, download: h.v2.download },
    };
    expect(await probeBatchCapability("anthropic")).toEqual({
      provider: "anthropic",
      batchVersion: 2,
      cancelSupported: false,
    });
  });
});

// ---------------------------------------------------------------------------
// PREFERENCE — v2 wins whenever it is declared
// ---------------------------------------------------------------------------
describe("core PREFERS v2 when the adapter declares it", () => {
  beforeEach(() => {
    h.adaptersByProvider.anthropic = migratedAdapter("anthropic");
  });

  it("submit goes to batchV2.submit and NEVER to the v1 method", async () => {
    h.v2.submit.mockResolvedValue({ batchId: "msgbatch_1", status: "in_progress" });
    const result = await orchestrateSubmitBatchV2({
      provider: "anthropic",
      requests: REQUESTS,
      metadata: { run: "r1" },
    });
    expect(result).toEqual({ batchId: "msgbatch_1", status: "in_progress" });
    expect(h.v2.submit).toHaveBeenCalledWith({
      requests: [
        { customId: "row-1", system: "You are terse.", messages: [{ role: "user", content: "hi" }] },
      ],
      metadata: { run: "r1" },
    });
    expect(h.v1.submitBatch).not.toHaveBeenCalled();
  });

  it("retrieve/download/cancel all route to the v2 surface", async () => {
    const state = {
      batchId: "msgbatch_1",
      status: "ended",
      counts: { total: 1, processing: 0, succeeded: 1, errored: 0, canceled: 0, expired: 0 },
      endedAt: "2026-08-04T00:00:00.000Z",
      expiresAt: "2026-08-05T00:00:00.000Z",
      errorMessage: null,
    };
    h.v2.retrieve.mockResolvedValue(state);
    h.v2.download.mockResolvedValue([]);
    h.v2.cancel.mockResolvedValue({ ...state, status: "canceling" });

    expect(await orchestrateRetrieveBatchV2({ provider: "anthropic", batchId: "msgbatch_1" })).toBe(state);
    expect(h.v2.retrieve).toHaveBeenCalledWith("msgbatch_1");
    await orchestrateDownloadBatchOutcomesV2({ provider: "anthropic", batchId: "msgbatch_1" });
    expect(h.v2.download).toHaveBeenCalledWith("msgbatch_1");
    expect(
      (await orchestrateCancelBatchV2({ provider: "anthropic", batchId: "msgbatch_1" })).status,
    ).toBe("canceling");
    expect(h.v1.retrieveBatch).not.toHaveBeenCalled();
    expect(h.v1.downloadBatchResults).not.toHaveBeenCalled();
    expect(h.v1.cancelBatch).not.toHaveBeenCalled();
  });

  it("rejects a malformed batch BEFORE any adapter call", async () => {
    await expect(
      orchestrateSubmitBatchV2({ provider: "anthropic", requests: [] }),
    ).rejects.toThrow(/at least one request/);
    expect(h.v2.submit).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// V1 ONLY — refused, and never driven
// ---------------------------------------------------------------------------
describe("an adapter that carries ONLY the v1 methods is refused, never driven", () => {
  it.each(["openai", "anthropic", "gemini"] as const)(
    "all four v2 entry points refuse %s and call none of its v1 methods",
    async (provider) => {
      h.adaptersByProvider[provider] = legacyAdapter(provider);
      for (const call of [
        () => orchestrateSubmitBatchV2({ provider, requests: REQUESTS }),
        () => orchestrateRetrieveBatchV2({ provider, batchId: "x" }),
        () => orchestrateDownloadBatchOutcomesV2({ provider, batchId: "x" }),
        () => orchestrateCancelBatchV2({ provider, batchId: "x" }),
      ]) {
        const err = await call().catch((e: unknown) => e);
        expect(isBatchNotSupportedError(err)).toBe(true);
        expect(err).toMatchObject({ provider });
      }
      for (const fn of Object.values(h.v1)) expect(fn).not.toHaveBeenCalled();
    },
  );
});

// ---------------------------------------------------------------------------
// NO SURFACE — the unchanged capability-routing signal
// ---------------------------------------------------------------------------
describe("a provider with NEITHER surface keeps raising BatchNotSupportedError", () => {
  it("all four v2 entry points raise the signal a capability router already handles", async () => {
    h.adaptersByProvider.gemini = batchlessAdapter("gemini");
    for (const call of [
      () => orchestrateSubmitBatchV2({ provider: "gemini", requests: REQUESTS }),
      () => orchestrateRetrieveBatchV2({ provider: "gemini", batchId: "x" }),
      () => orchestrateDownloadBatchOutcomesV2({ provider: "gemini", batchId: "x" }),
      () => orchestrateCancelBatchV2({ provider: "gemini", batchId: "x" }),
    ]) {
      const err = await call().catch((e: unknown) => e);
      expect(isBatchNotSupportedError(err)).toBe(true);
      expect(err).toMatchObject({ provider: "gemini" });
    }
  });

  it("a v2 surface WITHOUT cancel raises BatchNotSupportedError for cancel only", async () => {
    h.adaptersByProvider.anthropic = {
      ...batchlessAdapter("anthropic"),
      batchV2: { version: 2 as const, submit: h.v2.submit, retrieve: h.v2.retrieve, download: h.v2.download },
    };
    h.v2.retrieve.mockResolvedValue({
      batchId: "b",
      status: "ended",
      counts: null,
      endedAt: null,
      expiresAt: null,
      errorMessage: null,
    });
    await expect(
      orchestrateRetrieveBatchV2({ provider: "anthropic", batchId: "b" }),
    ).resolves.toMatchObject({ status: "ended" });
    const err = await orchestrateCancelBatchV2({ provider: "anthropic", batchId: "b" }).catch(
      (e: unknown) => e,
    );
    expect(isBatchNotSupportedError(err)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// V1 ENTRY — the v1 entry points
// ---------------------------------------------------------------------------
describe("the v1 entry points ignore batchV2 entirely", () => {
  it("orchestrateSubmitBatch (v1) still forwards the caller's native body verbatim", async () => {
    h.adaptersByProvider.openai = migratedAdapter("openai");
    const adapterResult = { batchId: "batch_1", inputFileId: "file_in", status: "validating" };
    h.v1.submitBatch.mockResolvedValue(adapterResult);
    const requests = [{ customId: "abc", body: { model: "gpt-4o-mini", messages: [] } }];

    const result = await orchestrateSubmitBatch({ provider: "openai", requests });

    expect(h.v1.submitBatch).toHaveBeenCalledWith({ requests });
    expect(result).toBe(adapterResult);
    expect(h.v2.submit).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// SEAM — sanitization happens ONCE, core-side
// ---------------------------------------------------------------------------
describe("SCHEMA SANITIZATION at the batch seam (cinatra#2339/#2343)", () => {
  const schema = {
    type: "object",
    properties: { confidence: { type: "number", minimum: 0, maximum: 1 } },
    additionalProperties: false,
  };

  it("ANTHROPIC v2: the adapter receives an ALREADY-SANITIZED schema", async () => {
    h.adaptersByProvider.anthropic = migratedAdapter("anthropic");
    h.v2.submit.mockResolvedValue({ batchId: "b", status: "in_progress" });
    await orchestrateSubmitBatchV2({
      provider: "anthropic",
      requests: [{ ...REQUESTS[0], outputSchema: schema }],
    });
    const delivered = h.v2.submit.mock.calls[0][0].requests[0].outputSchema;
    expect(delivered.properties.confidence.minimum).toBeUndefined();
    expect(delivered.properties.confidence.maximum).toBeUndefined();
    expect(String(delivered.properties.confidence.description)).toContain("minimum 0 (inclusive)");
    // The caller's object is untouched — sanitization is a copy, not a mutation.
    expect(schema.properties.confidence.minimum).toBe(0);
  });

  it("a provider without a schema policy receives the caller's schema itself (same reference)", async () => {
    h.adaptersByProvider.openai = migratedAdapter("openai");
    h.v2.submit.mockResolvedValue({ batchId: "b", status: "in_progress" });
    await orchestrateSubmitBatchV2({
      provider: "openai",
      requests: [{ ...REQUESTS[0], outputSchema: schema }],
    });
    expect(h.v2.submit.mock.calls[0][0].requests[0].outputSchema).toBe(schema);
  });
});

// ---------------------------------------------------------------------------
// MIXED OUTCOMES
// ---------------------------------------------------------------------------
describe("MIXED-outcome batches", () => {
  it("v2: succeeded / errored / canceled / expired all survive the routing layer", async () => {
    h.adaptersByProvider.anthropic = migratedAdapter("anthropic");
    const outcomes = [
      { customId: "a", status: "succeeded", text: "yes", model: "claude", stopReason: "end_turn", rawBody: "{}" },
      {
        customId: "b",
        status: "errored",
        error: { code: "not_found", message: "no model", providerCode: "not_found_error", providerStatus: 404 },
        rawBody: "{}",
      },
      { customId: "c", status: "canceled" },
      { customId: "d", status: "expired" },
    ];
    h.v2.download.mockResolvedValue(outcomes);
    expect(
      await orchestrateDownloadBatchOutcomesV2({ provider: "anthropic", batchId: "b1" }),
    ).toEqual(outcomes);
  });
});
