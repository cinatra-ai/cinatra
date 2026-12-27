import { afterEach, expect, it, vi } from "vitest";
import { activateDefaults } from "../../../packages/agents/src/__tests__/helpers/active-llm-defaults";
import {
  deleteConnectorConfig,
  readDefaultLlmProviderFromDatabase,
  writeConnectorConfigToDatabase,
  writeDefaultLlmProviderToDatabase,
} from "../database";
import { writeMetadataValueInternal } from "@/lib/database-metadata";
import { createSetupReadinessPorts } from "../setup-readiness-ports";

// Use the real connector-config cache and replace only persistence.
vi.mock("@/lib/database-metadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../database-metadata")>()),
  readMetadataValueInternal: (_key: string, fallback: unknown) => fallback,
  writeMetadataValueInternal: vi.fn(),
  deleteMetadataValueInternal: vi.fn(),
}));
vi.mock("@/lib/database", () => import("../database"));
vi.mock("@/lib/setup-readiness-saga", () => ({}));
vi.mock("@/lib/llm-provider-surfaces", () => ({}));

const key = "llm_default_provider";
afterEach(() => {
  deleteConnectorConfig(key);
  vi.restoreAllMocks();
});

it("keeps every stored id across deactivation and uses the initial default only without a value", () => {
  expect(readDefaultLlmProviderFromDatabase()).toBe("openai");
  for (const invalid of ["", null, 3, {}]) {
    writeConnectorConfigToDatabase(key, invalid);
    expect(readDefaultLlmProviderFromDatabase()).toBe("openai");
  }
  writeConnectorConfigToDatabase(key, "made-up-offline");
  expect(readDefaultLlmProviderFromDatabase()).toBe("made-up-offline");
  const deactivate = activateDefaults(["gemini"]);
  try {
    writeDefaultLlmProviderToDatabase("gemini");
    expect(readDefaultLlmProviderFromDatabase()).toBe("gemini");
  } finally {
    deactivate();
  }
  expect(readDefaultLlmProviderFromDatabase()).toBe("gemini");
});

it("preserves the prior default until the chosen connector is active", () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  writeConnectorConfigToDatabase(key, "anthropic");
  vi.mocked(writeMetadataValueInternal).mockClear();
  writeDefaultLlmProviderToDatabase("gemini");
  expect(writeMetadataValueInternal).not.toHaveBeenCalled();
  expect(readDefaultLlmProviderFromDatabase()).toBe("anthropic");
  const deactivate = activateDefaults(["gemini"]);
  try {
    writeDefaultLlmProviderToDatabase("gemini");
    expect(readDefaultLlmProviderFromDatabase()).toBe("gemini");
  } finally {
    deactivate();
  }
});

it("restores the earlier id through readiness ports even when it cannot be chosen", async () => {
  const ports = createSetupReadinessPorts();
  const stopPrior = activateDefaults(["anthropic"]);
  try {
    await ports.commitDefaultProvider("anthropic");
  } finally {
    stopPrior();
  }
  const prior = ports.readStoredDefaultProvider();
  expect(prior).toBe("anthropic");
  const deactivate = activateDefaults(["gemini"]);
  try {
    await ports.commitDefaultProvider("gemini");
    expect(ports.readStoredDefaultProvider()).toBe("gemini");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await ports.commitDefaultProvider("anthropic");
    expect(ports.readStoredDefaultProvider()).toBe("gemini");
    await ports.restoreDefaultProvider(prior);
    expect(ports.readStoredDefaultProvider()).toBe("anthropic");
    expect(writeMetadataValueInternal).toHaveBeenLastCalledWith(`connector_config:${key}`, prior);
  } finally {
    deactivate();
  }
});
