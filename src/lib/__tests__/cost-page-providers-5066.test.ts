// The Provider drop-down of the cost page (cinatra#5066): the provider a saved
// connection stands for is read from the connector that declares its key.
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const saved = vi.hoisted(() => ({
  connections: {} as Record<string, object | null>,
  definitions: {} as Record<string, { title: string }>,
}));
vi.mock("@/lib/nango-system", () => ({
  getPrimarySavedNangoConnections: () => saved.connections,
  get NANGO_CONNECTOR_DEFINITIONS() {
    return saved.definitions;
  },
}));
vi.mock("../../../packages/metric-cost-api/src/store", () => {
  const none = async () => [];
  return {
    readCostSummary: async () => ({}),
    readCostByProvider: none,
    readCostByAgent: none,
    readCostBySkill: none,
    readCostTimeSeries: none,
    readRecentEvents: none,
    readBudgetConfig: async () => ({}),
    readLegacyCosts: none,
    readModelPricing: none,
    readTracesByRunId: none,
    readRecentTraces: none,
    readTraceServices: none,
  };
});
vi.mock("../../../packages/metric-cost-api/src/actions", () => ({}));

import {
  clearActivatedLlmProviderDeclarationForPackage,
  recordActivatedLlmProviderDeclaration,
} from "@cinatra-ai/agents/llm-provider-policy";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
  setConnectionOwnershipReaders,
} from "@/lib/extension-capabilities-registry";
import {
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS,
  GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS,
} from "@/lib/generated/extensions.server";
import { LegacyCostList } from "../../../packages/metric-cost-api/src/components/legacy-cost-list";
import { MetricsCostOverviewScreen } from "../../../packages/metric-cost-api/src/screens";

const recorded = new Set<string>();
const reads = vi.fn();
let installed: Array<{ packageName: string; kind: string; status: string; connectorConnectionDeclaration?: unknown }> = [];

/** An installed connector that declares its connection keys and, when it has one, its model provider. */
function install(packageName: string, connectionKeys: string[], provider?: string, status = "active"): void {
  installed.push({ packageName, kind: "connector", status, connectorConnectionDeclaration: { connectionKeys } });
  if (provider === undefined || status !== "active") return;
  registerCapabilityProvider("llm-provider-surface", { packageName, impl: { providerId: provider } });
  recordActivatedLlmProviderDeclaration(packageName, { provider } as never);
  recorded.add(packageName);
}

function save(connections: Record<string, string>): void {
  saved.connections = Object.fromEntries(Object.keys(connections).map((key) => [key, {}]));
  saved.definitions = Object.fromEntries(Object.entries(connections).map(([key, title]) => [key, { title }]));
}

async function options(): Promise<Array<{ value: string; label: string }>> {
  const page = (await MetricsCostOverviewScreen({})) as ReactElement<{ children: ReactNode[] }>;
  const list = page.props.children.find((child) => isValidElement(child) && child.type === LegacyCostList);
  return (list as ReactElement<{ connectedProviders: Array<{ value: string; label: string }> }>).props.connectedProviders;
}

beforeEach(() => {
  __resetCapabilityRegistry();
  for (const packageName of recorded) clearActivatedLlmProviderDeclarationForPackage(packageName);
  recorded.clear();
  installed = [];
  reads.mockClear();
  setConnectionOwnershipReaders({
    listConnectorRecords: async () => {
      reads();
      return installed;
    },
    readConnectionIdentity: async () => null,
  });
  save({});
});

describe("the providers the cost page offers", () => {
  it("offers the provider that the connector of the connection declares", async () => {
    install("@example/model-connector", ["exampleKey"], "example-models");
    save({ exampleKey: "Example API" });
    expect(await options()).toEqual([{ value: "example-models", label: "Example API" }]);
  });

  it("offers the connection key when its connector declares no model provider", async () => {
    install("@example/model-connector", ["exampleKey"], "example-models");
    install("@example/mail-connector", ["exampleMail"]);
    save({ exampleMail: "Example Mail" });
    expect(await options()).toEqual([{ value: "exampleMail", label: "Example Mail" }]);
  });

  it("offers the connection key when no installed connector, or more than one, declares it", async () => {
    install("@example/old-connector", ["oldKey"], "old-models", "archived");
    install("@example/one-connector", ["sharedKey"], "one-models");
    install("@example/two-connector", ["sharedKey"], "two-models");
    save({ oldKey: "Old API", sharedKey: "Shared API" });
    expect(await options()).toEqual([
      { value: "oldKey", label: "Old API" },
      { value: "sharedKey", label: "Shared API" },
    ]);
    expect(reads, "the installed connectors are read once for the page").toHaveBeenCalledTimes(1);
  });

  it("offers every connection of this image's connectors under the declared provider, else under its key", async () => {
    const expected: Record<string, string> = {};
    for (const [packageName, declaration] of Object.entries(GENERATED_CONNECTOR_CONNECTION_DECLARATIONS)) {
      const keys = (declaration as { connectionKeys?: string[] }).connectionKeys ?? [];
      if (keys.length === 0) continue;
      const provider = (
        GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS[packageName] as { provider: string } | undefined
      )?.provider;
      install(packageName, keys, provider);
      for (const key of keys) expected[key] = provider ?? key;
    }
    for (const packageName of Object.keys(GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS)) {
      expect(recorded, `${packageName} declares a connection key`).toContain(packageName);
    }
    save(Object.fromEntries(Object.keys(expected).map((key) => [key, key])));
    expect(Object.fromEntries((await options()).map(({ label, value }) => [label, value]))).toEqual(expected);
  });
});
