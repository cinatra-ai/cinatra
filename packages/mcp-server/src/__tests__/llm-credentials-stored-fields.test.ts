import { beforeEach, describe, expect, it, vi } from "vitest";

// The `llm_mcp_access` value carries only the client record. A tool-name list
// stored beside it was read by nothing, so it is no longer written; a value
// stored before still loads, and the extra key is not returned.

/** `oldCopy` is what this process read earlier. */
const store = vi.hoisted(() => ({ values: new Map<string, unknown>(), oldCopy: new Map<string, unknown>() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) => {
    const from = store.oldCopy.has(key) ? store.oldCopy : store.values;
    return from.has(key) ? structuredClone(from.get(key)) : fallback;
  },
  writeConnectorConfigToDatabase: (key: string, value: unknown) => {
    store.values.set(key, structuredClone(value));
  },
}));
vi.mock("@/lib/connector-config-update", () => ({
  updateConnectorConfigInDatabase: (key: string, change: (stored: unknown) => unknown) => {
    store.values.set(key, change(structuredClone(store.values.get(key) ?? {})));
  },
}));

import * as credentials from "../llm-credentials";

const CLIENT = { clientId: "c-1", clientSecret: "s-1", clientName: "Cinatra OpenAI", scope: "mcp:connect" };
const NEW_CLIENT = { ...CLIENT, clientId: "c-2", clientSecret: "s-2" };

beforeEach(() => {
  store.values.clear();
  store.oldCopy.clear();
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

  it.each([
    { name: "granting access", creds: NEW_CLIENT, want: { gemini: CLIENT, openai: NEW_CLIENT } },
    { name: "removing access", creds: null, want: { gemini: CLIENT } },
  ])("$name keeps the other providers as they are stored", ({ creds, want }) => {
    store.oldCopy.set("llm_mcp_access", { providers: { openai: CLIENT } });
    store.values.set("llm_mcp_access", { providers: { gemini: CLIENT, openai: CLIENT } });
    credentials.writeLlmMcpCredentials("openai", creds);
    expect(store.values.get("llm_mcp_access")).toMatchObject({ providers: want });
    expect(Object.keys((store.values.get("llm_mcp_access") as { providers: object }).providers).sort()).toEqual(Object.keys(want).sort());
  });

  it("still returns null for a provider with no client record", () => {
    expect(credentials.getLlmMcpCredentials("gemini")).toBeNull();
  });
});
