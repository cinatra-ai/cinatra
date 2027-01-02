// cinatra #1057 ruling (b) — the shared agent RUN-READINESS gate.
//
// Proves the enforcement predicate every dispatch surface routes through:
//   - PURE `evaluateAgentRunReadiness`: fail-closed structured error naming each
//     unconfigured connector when in scope + not ready; null when out of scope or
//     fully configured (the error-shape test),
//   - `assertAgentRunReadyByPackage` with INJECTED deps (no DB / no probe chain):
//     no package / no agent-kind row → out of scope (never blocked); agent with an
//     unconfigured required connector → blocked; agent fully configured → allowed;
//     the caller's readiness ctx (userId) is threaded to the derivation.
//
// `server-only` is aliased to a stub by vitest.config; the derivation +
// canonical-store readers are INJECTED, so this test never loads the probe chain.
import { describe, expect, it, vi } from "vitest";

// One organization has a connection to Twenty. Only the last test loads the probe chain.
vi.mock("@/lib/external-mcp-registry", () => ({
  TWENTY_WORKSPACE_ROW_ID: "twenty-workspace",
  getExternalMcpServerById: () => null,
  getServerForCall: async (_packageName: string, call: { organizationId: string | null }) =>
    call.organizationId === "org-1" ? { enabled: true, nangoConnectionId: "connection-1" } : null,
}));

import {
  AGENT_RUN_CONNECTIONS_UNCONFIGURED,
  assertAgentRunReadyByPackage,
  evaluateAgentRunReadiness,
} from "@/lib/agent-run-readiness";
import type { ConfigurationNeedsSummary } from "@/lib/extension-dependency-ux";
import type {
  ExtensionDependency,
  ExtensionKind,
} from "@cinatra-ai/extensions/canonical-types";

const need = (displayName: string, packageName: string, slug: string) => ({
  displayName,
  packageName,
  slug,
  settingsHref: `/connectors/example/${slug}/setup`,
});

const summary = (over: Partial<ConfigurationNeedsSummary>): ConfigurationNeedsSummary => ({
  needs: [],
  hasConnectors: false,
  allConfigured: true,
  ...over,
});

describe("evaluateAgentRunReadiness (pure)", () => {
  it("returns null when the agent is out of scope (no connectors)", () => {
    expect(
      evaluateAgentRunReadiness({
        agentIdentifier: "@cinatra-ai/some-agent",
        summary: summary({ hasConnectors: false, allConfigured: true, needs: [] }),
      }),
    ).toBeNull();
  });

  it("returns null when every required connector is configured", () => {
    expect(
      evaluateAgentRunReadiness({
        agentIdentifier: "@cinatra-ai/some-agent",
        summary: summary({ hasConnectors: true, allConfigured: true, needs: [] }),
      }),
    ).toBeNull();
  });

  it("fails closed with a structured error NAMING each unconfigured connector", () => {
    const result = evaluateAgentRunReadiness({
      agentIdentifier: "@cinatra-ai/social-agent",
      summary: summary({
        hasConnectors: true,
        allConfigured: false,
        needs: [
          need("LinkedIn", "@example/social-note-connector", "social-note-connector"),
          need("Apollo", "@example/contact-source-connector", "contact-source-connector"),
        ],
      }),
    });
    expect(result).not.toBeNull();
    expect(result!.code).toBe(AGENT_RUN_CONNECTIONS_UNCONFIGURED);
    // No displayName supplied → the human label falls back to the identifier;
    // the stable `agent` identifier field is unchanged.
    expect(result!.agent).toBe("@cinatra-ai/social-agent");
    expect(result!.agentDisplayName).toBe("@cinatra-ai/social-agent");
    // displayNames + package ids are carried structurally...
    expect(result!.unconfiguredConnectors).toEqual([
      {
        displayName: "LinkedIn",
        packageName: "@example/social-note-connector",
        settingsHref: "/connectors/example/social-note-connector/setup",
      },
      {
        displayName: "Apollo",
        packageName: "@example/contact-source-connector",
        settingsHref: "/connectors/example/contact-source-connector/setup",
      },
    ]);
    // ...and the human string names both displayNames.
    expect(result!.error).toContain("LinkedIn");
    expect(result!.error).toContain("Apollo");
    expect(result!.error).toContain("@cinatra-ai/social-agent");
  });

  it("names the agent by its manifest displayName; identifier kept as `agent` (cinatra #1234)", () => {
    const result = evaluateAgentRunReadiness({
      agentIdentifier: "@cinatra-ai/social-agent",
      agentDisplayName: "Social Outreach Agent",
      summary: summary({
        hasConnectors: true,
        allConfigured: false,
        needs: [need("LinkedIn", "@example/social-note-connector", "social-note-connector")],
      }),
    });
    expect(result).not.toBeNull();
    // The HUMAN name is the label the refusal string carries...
    expect(result!.agentDisplayName).toBe("Social Outreach Agent");
    expect(result!.error).toContain('Agent "Social Outreach Agent"');
    expect(result!.error).not.toContain("@cinatra-ai/social-agent");
    // ...and the bare package id survives only as the stable machine field.
    expect(result!.agent).toBe("@cinatra-ai/social-agent");
  });

  it("falls back to the identifier when the resolved displayName is blank", () => {
    const result = evaluateAgentRunReadiness({
      agentIdentifier: "@cinatra-ai/social-agent",
      agentDisplayName: "   ",
      summary: summary({
        hasConnectors: true,
        allConfigured: false,
        needs: [need("LinkedIn", "@example/social-note-connector", "social-note-connector")],
      }),
    });
    expect(result!.agentDisplayName).toBe("@cinatra-ai/social-agent");
    expect(result!.error).toContain('Agent "@cinatra-ai/social-agent"');
  });
});

describe("assertAgentRunReadyByPackage (injected deps — no DB / no probes)", () => {
  const agentRow = {
    kind: "agent" as ExtensionKind,
    packageName: "@cinatra-ai/social-agent",
    dependencies: [] as ExtensionDependency[],
  };

  it("returns null (never blocked) when no packageName is given", async () => {
    const readInstalled = vi.fn();
    const resolveNeeds = vi.fn();
    expect(
      await assertAgentRunReadyByPackage(null, "x", { userId: "u1", organizationId: null }, {
        readInstalled,
        resolveNeeds,
      }),
    ).toBeNull();
    expect(readInstalled).not.toHaveBeenCalled();
    expect(resolveNeeds).not.toHaveBeenCalled();
  });

  it("returns null when there is no agent-kind canonical row (out of scope)", async () => {
    const readInstalled = vi.fn(async () => [
      {
        kind: "connector" as ExtensionKind,
        packageName: "@example/social-note-connector",
        dependencies: [] as ExtensionDependency[],
      },
    ]);
    const resolveNeeds = vi.fn();
    expect(
      await assertAgentRunReadyByPackage(
        "@example/social-note-connector",
        "@example/social-note-connector",
        { userId: "u1", organizationId: null },
        { readInstalled, resolveNeeds },
      ),
    ).toBeNull();
    expect(resolveNeeds).not.toHaveBeenCalled();
  });

  it("BLOCKS (fail-closed) and names the agent by its resolved manifest displayName (cinatra #1234)", async () => {
    const readInstalled = vi.fn(async () => [agentRow]);
    const resolveNeeds = vi.fn(async () =>
      summary({
        hasConnectors: true,
        allConfigured: false,
        needs: [need("LinkedIn", "@example/social-note-connector", "social-note-connector")],
      }),
    );
    // The descriptor lookup the canonical row cannot supply — injected here so
    // the unit test never touches the agent-template store / DB.
    const resolveAgentDisplayName = vi.fn(async () => "Social Outreach Agent");
    const result = await assertAgentRunReadyByPackage(
      "@cinatra-ai/social-agent",
      "@cinatra-ai/social-agent",
      { userId: "u-owner", organizationId: "org-1" },
      { readInstalled, resolveNeeds, resolveAgentDisplayName },
    );
    expect(result).not.toBeNull();
    expect(result!.code).toBe(AGENT_RUN_CONNECTIONS_UNCONFIGURED);
    expect(result!.unconfiguredConnectors.map((c) => c.displayName)).toEqual(["LinkedIn"]);
    // The human name is resolved from the agent's package name and rendered as
    // the primary label; the package id survives only as the secondary field.
    expect(resolveAgentDisplayName).toHaveBeenCalledWith("@cinatra-ai/social-agent");
    expect(result!.agentDisplayName).toBe("Social Outreach Agent");
    expect(result!.error).toContain('Agent "Social Outreach Agent"');
    expect(result!.agent).toBe("@cinatra-ai/social-agent");
    // the readiness ctx (owner userId) is threaded into the derivation.
    expect(resolveNeeds).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "agent", packageName: "@cinatra-ai/social-agent" }),
      { userId: "u-owner", organizationId: "org-1" },
    );
  });

  it("falls back to the package-id label when the displayName lookup fails (fail-soft)", async () => {
    const readInstalled = vi.fn(async () => [agentRow]);
    const resolveNeeds = vi.fn(async () =>
      summary({
        hasConnectors: true,
        allConfigured: false,
        needs: [need("LinkedIn", "@example/social-note-connector", "social-note-connector")],
      }),
    );
    const resolveAgentDisplayName = vi.fn(async () => null);
    const result = await assertAgentRunReadyByPackage(
      "@cinatra-ai/social-agent",
      "@cinatra-ai/social-agent",
      { userId: "u-owner", organizationId: "org-1" },
      { readInstalled, resolveNeeds, resolveAgentDisplayName },
    );
    expect(result!.agent).toBe("@cinatra-ai/social-agent");
    expect(result!.agentDisplayName).toBe("@cinatra-ai/social-agent");
    expect(result!.error).toContain('Agent "@cinatra-ai/social-agent"');
  });

  it("ALLOWS (null) — and skips the displayName lookup — when all required connectors are configured", async () => {
    const readInstalled = vi.fn(async () => [agentRow]);
    const resolveNeeds = vi.fn(async () =>
      summary({ hasConnectors: true, allConfigured: true, needs: [] }),
    );
    const resolveAgentDisplayName = vi.fn(async () => "Social Outreach Agent");
    expect(
      await assertAgentRunReadyByPackage(
        "@cinatra-ai/social-agent",
        "@cinatra-ai/social-agent",
        { userId: "u-owner", organizationId: "org-1" },
        { readInstalled, resolveNeeds, resolveAgentDisplayName },
      ),
    ).toBeNull();
    // Runnable fast path must NOT pay for the extra descriptor lookup.
    expect(resolveAgentDisplayName).not.toHaveBeenCalled();
  });
});

it("an agent that needs Twenty starts only in an organization that is connected", async () => {
  await import("@/lib/connector-readiness.server");
  const { getConnectorRegistryEntryBySlug } = await import("@/lib/connectors-registry.server");
  const connector = getConnectorRegistryEntryBySlug("twenty-connector")!.packageId;
  const readInstalled = async () => [
    {
      kind: "agent" as ExtensionKind,
      packageName: "@example/some-agent",
      dependencies: [
        {
          packageName: connector,
          kind: "connector",
          edgeType: "runtime",
          requirement: "required",
          versionConstraint: { kind: "semver-range", range: "*" },
        } satisfies ExtensionDependency,
      ],
    },
  ];
  const start = (organizationId: string | null) =>
    assertAgentRunReadyByPackage("@example/some-agent", "@example/some-agent", { userId: "user-1", organizationId }, {
      readInstalled,
      resolveAgentDisplayName: async () => null,
    });
  expect(await start("org-1")).toBeNull();
  for (const organizationId of ["org-2", null]) {
    expect((await start(organizationId))?.unconfiguredConnectors.map((one) => one.packageName)).toEqual([connector]);
  }
}, 60_000);
