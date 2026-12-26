/**
 * cinatra#6177: the scope recorded as the origin of a published agent.
 *
 * The package name of an agent comes from the instance identity, so a package of
 * this instance records the instance's own scope, whatever scope the registry
 * config carries. Any other package keeps the scope of the config.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockReadInstanceIdentity } = vi.hoisted(() => ({
  mockReadInstanceIdentity: vi.fn(() => null as unknown),
}));

vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: mockReadInstanceIdentity,
}));
vi.mock("../agent-runtime-mount", () => ({ resolveDevExtensionSourceRoot: vi.fn() }));
vi.mock("../agent-definition-order", () => ({ findAgentDefinition: vi.fn() }));
vi.mock("@cinatra-ai/registries", () => {
  const safe = (s: unknown): boolean =>
    typeof s === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s);
  return {
    isSafePathSegment: safe,
    assertSafePathSegment: (s: unknown, label = "path segment"): void => {
      if (!safe(s)) throw new Error("unsafe " + label);
    },
  };
});

async function loadOriginScope(): Promise<(name: string, configScope: string) => string> {
  const mod = (await import("../mcp/agent-source-paths")) as Record<string, unknown>;
  expect(typeof mod.originScopeOfPublishedAgent).toBe("function");
  return mod.originScopeOfPublishedAgent as (name: string, configScope: string) => string;
}

describe("originScopeOfPublishedAgent (cinatra#6177)", () => {
  beforeEach(() => {
    mockReadInstanceIdentity.mockReset();
    mockReadInstanceIdentity.mockReturnValue({ vendorName: "acme" });
  });

  it("records the scope of the instance for a package of the instance, not the scope of the config", async () => {
    const originScope = await loadOriginScope();
    expect(originScope("@acme/my-agent", "@cinatra-ai")).toBe("@acme");
  });

  it("falls back to the first-party scope for an instance without identity", async () => {
    mockReadInstanceIdentity.mockReturnValue(null);
    const originScope = await loadOriginScope();
    expect(originScope("@cinatra-ai/my-agent", "@other")).toBe("@cinatra-ai");
  });

  it("keeps the scope of the config for a package of another scope", async () => {
    const originScope = await loadOriginScope();
    expect(originScope("@someone-else/my-agent", "@cinatra-ai")).toBe("@cinatra-ai");
  });

  it("does not match a scope that only starts with the scope of the instance", async () => {
    const originScope = await loadOriginScope();
    expect(originScope("@acme-labs/my-agent", "@cfg")).toBe("@cfg");
  });
});
