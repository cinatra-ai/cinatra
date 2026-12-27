/**
 * cinatra#2093 (epic #2086 S6) — `resolveConfiguredLlmRuntime` EXACT BINDING.
 *
 * Replaces the cinatra#1850 `allowAnthropicFallback` matrix, whose whole reason
 * to exist (Anthropic was architecturally barred from the global default, so a
 * per-purpose caller needed an escape hatch to reach an Anthropic-only install)
 * is retired by S6's un-fencing.
 *
 * The resolution matrix this pins:
 *   - the implicit-global list is EXACTLY [storedProvider] under the default
 *     "exact" failover policy — an unavailable stored provider resolves null
 *     rather than hopping to another configured provider;
 *   - Anthropic is a first-class stored default (the un-fencing): an
 *     Anthropic-only install with dbDefault=anthropic resolves it with no flag;
 *   - the stored "ordered" admin policy restores fallthrough, and only then,
 *     over the `defaultCapable` set;
 *   - an explicit `preferredProviders` list stays authoritative and verbatim.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./mcp-access", () => ({
  // cinatra#2565 — the reserved-first-party-label guard; identity here
  // (these suites do not exercise external-label impostors).
  withoutReservedFirstPartyLabelTools: vi.fn((tools: unknown[]) => tools),
  buildLlmMcpServerTool: vi.fn(async () => null),
  buildExternalMcpServerTools: vi.fn(async () => []),
}));

vi.mock("@/lib/external-mcp-registry", () => ({
  buildRegisteredExternalMcpServerTools: vi.fn(async () => []),
  buildSingleExternalMcpTool: vi.fn(async () => null),
}));

// Per-provider availability: `resolveProviderAdapter(provider)` resolves an
// adapter iff the connector-registered adapter surface is present AND its
// `createAdapter()` returns non-null. Both "connector absent" and "connector
// present but unconfigured" collapse to "provider unavailable" here.
const availability = { openai: false, gemini: false, anthropic: false } as Record<string, boolean>;
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderAdapterSurface: vi.fn((providerId: string) =>
    availability[providerId]
      ? {
          abiVersion: 1 as const,
          providerId,
          // `defaultModel` is what the resolved-runtime `model` seam
          // (cinatra#2396) reads — the CONNECTOR's configured default, never a
          // core guess. Distinct per provider so a mis-wired read is visible.
          createAdapter: async () => ({
            provider: providerId,
            defaultModel: `${providerId}-configured-default`,
          }),
        }
      : null,
  ),
  getLlmProviderSurface: vi.fn(() => null),
  requireLlmProviderSurface: vi.fn((providerId: string) => {
    throw new Error(`The "${providerId}" LLM provider connector is not installed/active`);
  }),
  listLlmProviderSurfaces: vi.fn(() => []),
}));

// cinatra#5110 — resolution no longer loads any connector module by name. The
// module loader stays mocked only so a test can prove it is never reached.
vi.mock("@/lib/connector-modules.server", () => ({
  loadConnectorModule: vi.fn(async () => null),
}));

vi.mock("@/lib/database", () => ({
  readDefaultLlmProviderFromDatabase: vi.fn(() => "openai"),
  readDefaultImageProviderFromDatabase: vi.fn(() => null),
  readLlmProviderFailoverPolicyFromDatabase: vi.fn(() => "exact"),
}));

// Break the circular workspace self-import (./index -> ./tools/skills ->
// @cinatra-ai/skills -> @cinatra-ai/llm).
vi.mock("./tools/skills", () => ({
  buildSkillTools: vi.fn().mockResolvedValue([]),
  buildSkillContext: vi.fn().mockResolvedValue(""),
  readSkillContent: vi.fn().mockResolvedValue(null),
  createShellTool: vi.fn(),
  createLocalSkillShellTool: vi.fn(),
  createMcpServerTool: vi.fn(),
  createWebSearchTool: vi.fn(),
  buildMcpTools: vi.fn(),
}));

vi.mock("@cinatra-ai/metric-usage-api", () => ({
  emitUsageEvent: vi.fn(),
}));

import { activateDefaults } from "../../agents/src/__tests__/helpers/active-llm-defaults";
import { resolveConfiguredLlmRuntime } from "./index";
import { loadConnectorModule } from "@/lib/connector-modules.server";
import { getLlmProviderAdapterSurface } from "@/lib/llm-provider-surfaces";
import {
  readDefaultLlmProviderFromDatabase,
  readLlmProviderFailoverPolicyFromDatabase,
} from "@/lib/database";

// Per-test provider availability + stored-policy knobs.
function configure(opts: {
  dbDefault?: "openai" | "gemini" | "anthropic";
  failover?: "exact" | "ordered";
  openai?: boolean;
  gemini?: boolean;
  anthropic?: boolean;
}) {
  vi.mocked(readDefaultLlmProviderFromDatabase).mockReturnValue(opts.dbDefault ?? "openai");
  vi.mocked(readLlmProviderFailoverPolicyFromDatabase).mockReturnValue(opts.failover ?? "exact");
  availability.openai = Boolean(opts.openai);
  availability.gemini = Boolean(opts.gemini);
  availability.anthropic = Boolean(opts.anthropic);
}

let deactivate: () => void;
beforeEach(() => {
  deactivate = activateDefaults();
  vi.clearAllMocks();
  availability.openai = false;
  availability.gemini = false;
  availability.anthropic = false;
  return deactivate;
});

describe("resolveConfiguredLlmRuntime — exact binding to the stored provider (cinatra#2093)", () => {
  it("resolves the STORED provider when it is available", async () => {
    configure({ dbDefault: "openai", openai: true, gemini: true, anthropic: true });
    expect(await resolveConfiguredLlmRuntime()).toEqual({
      provider: "openai",
      model: "openai-configured-default",
    });
  });

  it("UN-FENCED: an Anthropic-only install with dbDefault=anthropic resolves Anthropic — no flag, no special case", async () => {
    configure({ dbDefault: "anthropic", openai: false, gemini: false, anthropic: true });
    expect(await resolveConfiguredLlmRuntime()).toEqual({ provider: "anthropic", model: "anthropic-configured-default" });
  });

  it("Anthropic is preferred over an available OpenAI when it is the STORED default (the pre-S6 order is gone)", async () => {
    configure({ dbDefault: "anthropic", openai: true, gemini: true, anthropic: true });
    expect(await resolveConfiguredLlmRuntime()).toEqual({ provider: "anthropic", model: "anthropic-configured-default" });
  });

  it("NO SILENT HOP: an unavailable stored provider resolves null even though another provider IS configured", async () => {
    configure({ dbDefault: "openai", openai: false, gemini: true, anthropic: true });
    expect(await resolveConfiguredLlmRuntime()).toBeNull();
  });

  it("NO SILENT HOP: an unavailable stored Anthropic does not fall back to a configured OpenAI", async () => {
    configure({ dbDefault: "anthropic", openai: true, gemini: false, anthropic: false });
    expect(await resolveConfiguredLlmRuntime()).toBeNull();
  });

  it("no provider configured at all -> null", async () => {
    configure({ dbDefault: "openai", openai: false, gemini: false, anthropic: false });
    expect(await resolveConfiguredLlmRuntime()).toBeNull();
  });
});

describe("resolveConfiguredLlmRuntime — the explicit 'ordered' failover admin policy (cinatra#2093)", () => {
  it("skips a fallback whose declaration is no longer active", async () => {
    configure({ dbDefault: "openai", failover: "ordered", anthropic: true });
    deactivate();
    expect(await resolveConfiguredLlmRuntime()).toBeNull();
    expect(getLlmProviderAdapterSurface).toHaveBeenCalledTimes(1);
    expect(getLlmProviderAdapterSurface).toHaveBeenCalledWith("openai");
  });

  it("falls through to the next default-capable provider ONLY under the stored ordered policy", async () => {
    configure({ dbDefault: "openai", failover: "ordered", openai: false, gemini: true, anthropic: true });
    expect(await resolveConfiguredLlmRuntime()).toEqual({ provider: "anthropic", model: "anthropic-configured-default" });
  });

  it("ordered failover still prefers the stored provider when it is available", async () => {
    configure({ dbDefault: "gemini", failover: "ordered", openai: true, gemini: true, anthropic: true });
    expect(await resolveConfiguredLlmRuntime()).toEqual({ provider: "gemini", model: "gemini-configured-default" });
  });

  it("ordered failover can now reach Anthropic (it is defaultCapable) — the pre-S6 exclusion is gone", async () => {
    configure({ dbDefault: "openai", failover: "ordered", openai: false, gemini: false, anthropic: true });
    expect(await resolveConfiguredLlmRuntime()).toEqual({ provider: "anthropic", model: "anthropic-configured-default" });
  });

  it("ordered failover with nothing configured -> null", async () => {
    configure({ dbDefault: "openai", failover: "ordered", openai: false, gemini: false, anthropic: false });
    expect(await resolveConfiguredLlmRuntime()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// cinatra#2396 — the RESOLVED-MODEL seam.
//
// A caller that must freeze a run context (`{provider, model, evaluatorVersion}`)
// could previously learn the provider here but had no seam for the model:
// `defaultModel` lives on the resolved adapter, and the adapter is not returned.
// These pin that `model` is the CONNECTOR's own default for the provider that
// actually resolved — not a core constant, and not the stored default's model
// when resolution landed somewhere else.
// ---------------------------------------------------------------------------
describe("resolveConfiguredLlmRuntime — the resolved-model seam (cinatra#2396)", () => {
  it("carries the resolved ADAPTER's defaultModel, not a core-side guess", async () => {
    configure({ dbDefault: "anthropic", anthropic: true });
    const runtime = await resolveConfiguredLlmRuntime();
    expect(runtime?.model).toBe("anthropic-configured-default");
  });

  it("the model belongs to the provider that ACTUALLY resolved under ordered failover", async () => {
    configure({ dbDefault: "openai", failover: "ordered", openai: false, gemini: true });
    const runtime = await resolveConfiguredLlmRuntime();
    expect(runtime).toMatchObject({ provider: "gemini", model: "gemini-configured-default" });
  });

  it("the openai runtime has the same shape as every other provider: provider and model, no connection", async () => {
    configure({ dbDefault: "openai", openai: true });
    const runtime = await resolveConfiguredLlmRuntime();
    expect(runtime).toEqual({
      provider: "openai",
      model: "openai-configured-default",
    });
  });
});

describe("resolveConfiguredLlmRuntime — explicit preferredProviders stays authoritative", () => {
  it("an explicit list is walked verbatim and never widened by the stored default", async () => {
    configure({ dbDefault: "anthropic", openai: false, gemini: false, anthropic: true });
    expect(await resolveConfiguredLlmRuntime({ preferredProviders: ["openai"] })).toBeNull();
  });

  it("preferredProviders:[anthropic] resolves Anthropic verbatim (unchanged contract)", async () => {
    configure({ dbDefault: "openai", openai: false, gemini: false, anthropic: true });
    expect(await resolveConfiguredLlmRuntime({ preferredProviders: ["anthropic"] })).toEqual({
      provider: "anthropic",
      model: "anthropic-configured-default",
    });
  });

  it("an explicit list is NOT subject to the exact-binding restriction (it may name several)", async () => {
    configure({ dbDefault: "openai", openai: false, gemini: true, anthropic: false });
    expect(await resolveConfiguredLlmRuntime({ preferredProviders: ["openai", "gemini"] })).toEqual({
      provider: "gemini",
      model: "gemini-configured-default",
    });
  });
});

// cinatra#5110 — core no longer names the openai provider or its connector in
// resolution: every provider takes the one generic path.
describe("resolveConfiguredLlmRuntime — one generic path for every provider (cinatra#5110)", () => {
  it("resolving openai loads no connector module by name", async () => {
    configure({ dbDefault: "openai", openai: true });
    await resolveConfiguredLlmRuntime();
    expect(loadConnectorModule).not.toHaveBeenCalled();
  });

  // red-first-pin: a connector that is present but not configured is skipped as before
  it("a connector that is present but not configured is skipped as before", async () => {
    configure({ dbDefault: "openai", failover: "ordered", gemini: true });
    // The openai surface IS registered, but its createAdapter() answers null.
    vi.mocked(getLlmProviderAdapterSurface).mockImplementation(((providerId: string) =>
      providerId === "openai" || availability[providerId]
        ? {
            abiVersion: 1 as const,
            providerId,
            createAdapter: async () =>
              providerId === "openai"
                ? null
                : { provider: providerId, defaultModel: `${providerId}-configured-default` },
          }
        : null) as never);
    expect(await resolveConfiguredLlmRuntime()).toEqual({
      provider: "gemini",
      model: "gemini-configured-default",
    });
  });

  // red-first-pin: a made-up provider id resolves through the generic path
  it("a made-up provider id resolves through the generic path", async () => {
    configure({ dbDefault: "openai" });
    availability["acme-llm"] = true;
    try {
      expect(
        await resolveConfiguredLlmRuntime({ preferredProviders: ["acme-llm" as never] }),
      ).toEqual({ provider: "acme-llm", model: "acme-llm-configured-default" });
      expect(loadConnectorModule).not.toHaveBeenCalled();
    } finally {
      delete availability["acme-llm"];
    }
  });
});
