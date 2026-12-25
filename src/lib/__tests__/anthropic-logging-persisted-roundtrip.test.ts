// The host saves the Anthropic logging flag in connector config.
// The connector reads it.
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ store: new Map<string, unknown>(), KEY: "anthropic-logging" }));
const KEY = h.KEY;

vi.mock("@/lib/database", () => ({
  ANTHROPIC_LOGGING_CONFIG_KEY: h.KEY,
  writeConnectorConfigToDatabase: vi.fn((key: string, value: unknown) => {
    h.store.set(key, value);
  }),
}));

vi.mock("@/lib/connector-client-providers", () => ({
  resolveLinkedInConnectionClient: vi.fn(() => null),
  resolveWordPressInstanceAdmin: vi.fn(() => null),
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  listLlmProviderSurfaces: vi.fn(() => []),
}));
vi.mock("@/lib/mcp-logging", () => ({
  MCP_CLIENT_LOG_DIRECTORY: "/tmp/mcp-client",
  MCP_SERVER_LOG_DIRECTORY: "/tmp/mcp-server",
}));

import * as logging from "../logging";

beforeEach(() => {
  h.store.clear();
});

describe("Anthropic logging settings", () => {
  it("offers no host reader for the connector's logging setting", () => {
    expect(logging).not.toHaveProperty("getAnthropicLoggingSettings");
  });

  it("persists a disable", async () => {
    await logging.saveAnthropicLoggingSettings(false);
    expect(h.store.get(KEY)).toEqual({ enabled: false });
  });

  it("overwrites a disable when logging is enabled again", async () => {
    await logging.saveAnthropicLoggingSettings(false);
    await logging.saveAnthropicLoggingSettings(true);
    expect(h.store.get(KEY)).toEqual({ enabled: true });
  });
});
