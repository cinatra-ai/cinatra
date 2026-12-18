import { beforeEach, describe, expect, it, vi } from "vitest";

// The `llm_mcp_access` value carries only the client record. A tool-name list
// stored beside it was read by nothing, so it is no longer written; a value
// stored before still loads, and the extra key is not returned.

const store = vi.hoisted(() => ({ values: new Map<string, unknown>() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) =>
    store.values.has(key) ? structuredClone(store.values.get(key)) : fallback,
  writeConnectorConfigToDatabase: (key: string, value: unknown) => {
    store.values.set(key, structuredClone(value));
  },
}));

import * as credentials from "../llm-credentials";

const CLIENT = { clientId: "c-1", clientSecret: "s-1", clientName: "Cinatra OpenAI", scope: "mcp:connect" };

beforeEach(() => {
  store.values.clear();
});

describe("llm_mcp_access stored fields", () => {
  it("exports no blocked tool pattern list", () => {
    expect(credentials).not.toHaveProperty("LLM_BLOCKED_TOOL_PATTERNS");
  });

  it("writes only the client record, also when a caller passes an extra list", () => {
    credentials.writeLlmMcpCredentials("openai", {
      ...CLIENT,
      blockedToolPatterns: ["_jobs_"],
    } as typeof CLIENT);
    const stored = store.values.get("llm_mcp_access") as { providers: Record<string, unknown> };
    expect(stored.providers.openai).toEqual(CLIENT);
    expect(stored.providers.openai).not.toHaveProperty("blockedToolPatterns");
  });

  it("loads an old stored value that still carries the list, without the list", () => {
    store.values.set("llm_mcp_access", {
      providers: { anthropic: { ...CLIENT, blockedToolPatterns: ["permissions_", "_jobs_"] } },
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const loaded = credentials.getLlmMcpCredentials("anthropic");
    expect(loaded).toEqual(CLIENT);
    expect(loaded).not.toHaveProperty("blockedToolPatterns");
    expect(credentials.getLlmMcpAccessStatus().providers.anthropic).toEqual({ configured: true });
  });

  it("still returns null for a provider with no client record", () => {
    expect(credentials.getLlmMcpCredentials("gemini")).toBeNull();
  });
});
