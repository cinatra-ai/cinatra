// cinatra#7016: the answer of an installation says when an LLM provider that the agent needs is
// not configured. The install tool and the resolver of a run start are the real ones; made up are
// the provider declarations, which providers are configured, and the package that is installed.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  configured: new Set<string>(),
  broken: new Set<string>(),
  default: "openai",
  kind: "agent",
  manifest: {} as unknown,
  install: vi.fn(),
  summary: vi.fn(),
}));
vi.mock("@cinatra-ai/agents", () => vi.importActual("@cinatra-ai/agents/llm-provider-policy"));
vi.mock("@cinatra-ai/llm", () => {
  const adapterOf = async (provider: string) => {
    if (host.broken.has(provider)) throw new Error("the connection could not be read");
    return host.configured.has(provider) ? { defaultModel: "made-up" } : null;
  };
  return {
    resolveProviderAdapter: adapterOf,
    resolveConfiguredLlmRuntime: async () => ((await adapterOf(host.default)) ? { provider: host.default, model: "made-up" } : null),
  };
});
vi.mock("@cinatra-ai/registries", () => ({ listExtensionPackages: vi.fn() }));
vi.mock("../../../packages/extensions/src/index", () => ({ extensionRegistry: {} }));
vi.mock("../../../packages/extensions/src/utils", () => ({
  deriveTypeId: (kind: string) => kind,
  resolveExtensionPackageForLifecycle: async () => ({ typeId: host.kind, resolvedVersion: "1.2.0", manifest: host.manifest }),
}));
vi.mock("@/lib/gatekept-install", () => ({ isGatekeptInstallEnabled: () => false, resolveGatekeptInstallConfig: vi.fn() }));
vi.mock("@/lib/extension-install-batch", () => ({
  installExtensionWithDependencies: host.install,
  fetchRegistryExtensionSummary: host.summary,
}));

import { createExtensionsPrimitiveHandlers } from "../../../packages/extensions/src/mcp/handlers";
import { assertLlmProviderAvailableForRun, LlmProviderNotConfiguredError } from "@/lib/agent-llm-preflight";
import { LLM_CAPABILITIES, LLM_PROVIDERS } from "@cinatra-ai/agents/llm-provider-policy";
import {
  madeUpLlmProviderCatalog,
  recordLlmProviderDeclarations,
} from "../../../packages/agents/src/__tests__/helpers/activated-llm-provider-declarations";

const AGENT = "@acme/thing-agent";
/** The provider beside openai and gemini. The made-up catalog gives it native_mcp, and no media_input. */
const [THIRD] = LLM_PROVIDERS.filter((provider) => provider !== "openai" && provider !== "gemini");
const actor = { actorType: "model" as const, userId: "user-1", source: "agent" as const, orgId: "org-a" };
const needs = (llmRequirements?: unknown) => {
  host.manifest = { name: AGENT, version: "1.2.0", cinatra: { kind: "agent", ...(llmRequirements === undefined ? {} : { llmRequirements }) } };
};
const configured = (...providers: string[]) => void (host.configured = new Set(providers));
const install = async () =>
  createExtensionsPrimitiveHandlers().extensions_install({ packageName: AGENT, packageVersion: "latest" }, actor);
const answer = (...notices: unknown[]) => ({
  success: true,
  packageName: AGENT,
  packageVersion: "1.2.0",
  checkWarnings: expect.objectContaining({ state: "not-checked" }),
  notInstalledDependencies: [],
  ...(notices.length > 0 ? { llmProviderNotices: { settingsHref: "/configuration/llm", notices } } : {}),
});
const NOT_KNOWN = { state: "not-known", sentence: `It could not be told whether every LLM provider that ${AGENT} needs is configured.` };

let forget = () => {};
beforeAll(() => {
  // media_input on gemini only; native_mcp on the other two.
  forget = recordLlmProviderDeclarations(madeUpLlmProviderCatalog());
});
afterAll(() => forget());
beforeEach(() => {
  configured();
  host.broken = new Set();
  host.default = "openai";
  host.kind = "agent";
  host.install.mockReset().mockResolvedValue({ checks: [] });
  host.summary.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("the answer of an installation about the LLM providers of an agent", () => {
  it("installs an agent whose needed capability no configured provider has, and says that it cannot start, with the capability", async () => {
    needs([{ capabilityRequired: "media_input" }]);
    configured("openai");
    expect(await install()).toEqual(
      answer({
        state: "capability-missing",
        capability: "media_input",
        sentence:
          `With the LLM providers that can be used now, ${AGENT} cannot start, or the step that has this need cannot run. ` +
          'This agent requires the "media_input" LLM capability, but no installed and configured LLM provider supports it. ' +
          "Install and configure an LLM connector for one of these providers: gemini.",
      }),
    );
    expect(host.install).toHaveBeenCalledTimes(1);
  });

  it("says that another provider will be used when the preferred one is not configured and the default one is", async () => {
    needs([{ preferredProvider: "gemini" }]);
    configured("openai");
    expect(await install()).toEqual(
      answer({
        state: "other-provider",
        preferredProvider: "gemini",
        sentence: `${AGENT} prefers the LLM provider "gemini", which cannot be used now: it is not configured, or its connection could not be read. Another configured provider will be used. A step that names a model or tools which that provider does not have can fail.`,
      }),
    );
  });

  it("says that another provider will be used when it has the needed capability, also without the default one", async () => {
    needs([{ preferredProvider: "openai", capabilityRequired: "native_mcp" }]);
    configured(THIRD);
    expect(await install()).toMatchObject({ llmProviderNotices: { notices: [{ state: "other-provider", preferredProvider: "openai", capability: "native_mcp" }] } });
  });

  it("does not say that another provider will be used when the default one is not configured", async () => {
    needs([{ preferredProvider: "openai" }]);
    configured(THIRD);
    expect(await install()).toEqual(
      answer({
        state: "no-provider",
        preferredProvider: "openai",
        sentence:
          `${AGENT} prefers the LLM provider "openai", which cannot be used now: it is not configured, or its connection could not be read. ` +
          "The default LLM provider cannot be used either, so a step that runs on it cannot run.",
      }),
    );
  });

  // red-first-pin: says nothing when the provider of each need is configured
  it("says nothing when the provider of each need is configured", async () => {
    needs([{ preferredProvider: "gemini", capabilityRequired: "media_input" }, { capabilityRequired: "native_mcp" }, { preferredProvider: "openai" }]);
    configured("gemini", "openai");
    expect(await install()).toEqual(answer());
  });

  // red-first-pin: installs a version without the entry as before, with no message
  it("installs a version without the entry as before, with no message", async () => {
    needs();
    expect(await install()).toEqual(answer());
    expect(host.install.mock.calls).toEqual([[{ packageName: AGENT, version: "1.2.0", actor }]]);
  });

  // red-first-pin: says nothing for a package that is no agent
  it("says nothing for a package that is no agent", async () => {
    needs([{ preferredProvider: "openai" }]);
    host.kind = "skill";
    expect(await install()).toEqual(answer());
  });

  it("reads the manifest once from the registry when the resolution holds none", async () => {
    needs([{ capabilityRequired: "media_input" }]);
    host.summary.mockResolvedValue({ manifest: host.manifest });
    host.manifest = null;
    expect(await install()).toMatchObject({ llmProviderNotices: { notices: [{ state: "capability-missing" }] } });
    expect(host.summary.mock.calls).toEqual([[AGENT, "1.2.0"]]);
  });

  it("says one thing for each need that is not met", async () => {
    needs([{ capabilityRequired: "media_input" }, { capabilityRequired: "native_mcp" }, { preferredProvider: "gemini" }]);
    configured("openai");
    expect(await install()).toMatchObject({
      llmProviderNotices: { notices: [{ state: "capability-missing", capability: "media_input" }, { state: "other-provider", preferredProvider: "gemini" }] },
    });
  });

  it("keeps the capability and the provider of each need, also when two needs have the same sentence", async () => {
    needs([{ preferredProvider: "gemini" }, { preferredProvider: "gemini", capabilityRequired: "native_mcp" }]);
    configured("openai");
    const { llmProviderNotices: said } = (await install()) as { llmProviderNotices: { notices: Array<{ sentence: string }> } };
    expect(said.notices.map(({ sentence: _sentence, ...fields }) => fields)).toEqual([
      { state: "other-provider", preferredProvider: "gemini" },
      { state: "other-provider", preferredProvider: "gemini", capability: "native_mcp" },
    ]);
  });

  it("says that no configured provider can be used beside a refused need, and never that a run can start or is stopped", async () => {
    needs([{ capabilityRequired: "media_input" }, { preferredProvider: "openai" }]);
    const result = await install();
    expect(result).toMatchObject({ llmProviderNotices: { notices: [{ state: "capability-missing" }, { state: "no-provider" }] } });
    expect(JSON.stringify(result)).not.toMatch(/can start|stop/);
  });

  it("says that the preferred provider lacks the needed capability although it is configured", async () => {
    needs([{ preferredProvider: "openai", capabilityRequired: "media_input" }]);
    configured("openai", "gemini");
    expect(await install()).toMatchObject({ llmProviderNotices: { notices: [{ state: "capability-missing", sentence: expect.stringContaining('the active provider "openai" cannot satisfy it') }] } });
  });
});

describe("a question that could not be answered", () => {
  it.each([
    ["the entry is null", null],
    ["the entry is no list", { preferredProvider: "openai" }],
    ["the list is empty", []],
    ["an item is empty", [{}]],
    ["an item names a model", [{ preferredProvider: "openai", preferredModel: "m" }]],
    ["an item names a provider that no run asks for", [{ preferredProvider: "example-ai" }]],
    ["an item names an unknown capability", [{ capabilityRequired: "example" }]],
  ])("is said as that when %s", async (_what, entry) => {
    needs(entry);
    configured("openai", "gemini");
    expect(await install()).toEqual(answer(NOT_KNOWN));
  });

  it("is said as that when the manifest could not be read", async () => {
    host.manifest = null;
    host.summary.mockRejectedValue(new Error("the registry does not answer"));
    expect(await install()).toMatchObject({ success: true, llmProviderNotices: { notices: [NOT_KNOWN] } });
  });

  it("is said as that when a provider could not be looked at, and a need is not met without it", async () => {
    needs([{ preferredProvider: "openai" }]);
    host.broken = new Set(["openai"]);
    expect(await install()).toEqual(answer(NOT_KNOWN));
  });

  it("is said once, beside what is known of the other needs", async () => {
    needs([{ capabilityRequired: "media_input" }, { preferredProvider: THIRD }, { preferredProvider: "example-ai" }, {}]);
    host.broken = new Set([THIRD]);
    expect(await install()).toMatchObject({ llmProviderNotices: { notices: [{ state: "capability-missing", capability: "media_input" }, NOT_KNOWN] } });
  });

  // red-first-pin: is not raised by a provider that no need has to be looked at for
  it("is not raised by a provider that no need has to be looked at for", async () => {
    needs([{ preferredProvider: "openai" }]);
    configured("openai");
    host.broken = new Set([THIRD]);
    expect(await install()).toEqual(answer());
  });

  it("is said as that when the default provider could not be looked at", async () => {
    needs([{ preferredProvider: "gemini" }]);
    host.broken = new Set(["openai"]);
    expect(await install()).toEqual(answer(NOT_KNOWN));
  });
});

describe("an installation and the start of a run", () => {
  it("agree on which need is refused, for every need and every set of configured providers", async () => {
    const providers = [undefined, ...LLM_PROVIDERS];
    const capabilities = [undefined, ...LLM_CAPABILITIES];
    let refused = 0;
    for (let set = 0; set < 2 ** LLM_PROVIDERS.length; set++) {
      configured(...LLM_PROVIDERS.filter((_, i) => set & (1 << i)));
      for (const preferredProvider of providers) {
        for (const capabilityRequired of capabilities) {
          if (!preferredProvider && !capabilityRequired) continue;
          const need = { ...(preferredProvider ? { preferredProvider } : {}), ...(capabilityRequired ? { capabilityRequired } : {}) };
          needs([need]);
          const { llmProviderNotices: said } = (await install()) as { llmProviderNotices?: { settingsHref: string; notices: Array<{ state: string; sentence: string }> } };
          const refusal: unknown = await assertLlmProviderAvailableForRun(need).then(() => null, (error: unknown) => error);
          const place = JSON.stringify({ need, configured: [...host.configured] });
          expect(said?.notices.some((notice) => notice.state === "capability-missing") ?? false, place).toBe(refusal !== null);
          if (refusal instanceof LlmProviderNotConfiguredError) {
            refused++;
            expect(said?.notices[0].sentence, place).toContain(refusal.message);
            expect(said?.settingsHref).toBe(refusal.settingsHref);
          }
        }
      }
    }
    expect(refused).toBeGreaterThan(0);
  });
});
