// cinatra #1057 / #1234 — the post-install resolver, narrowed to AGENT roots
// with REQUIRED connector dependencies. It must:
//   - short-circuit a non-agent root without probing,
//   - consider only DIRECT REQUIRED (non-peer) connector dependencies, each by
//     its OWN readiness probe (per-connector-authoritative; a facade's probe
//     reflects its whole chain — the resolver never descends into probe-less
//     base/oauth deps that would perpetually read not-connected),
//   - drop a required connector with no catalog descriptor (no setup surface),
//   - surface each connector's HUMAN-READABLE manifest displayName (the SAME
//     name the /connectors card grid renders), never the bare package name,
//     falling back to the slug only when a descriptor omits displayName.
// This pins the resolver boundary (`configuration-needs.server.ts`),
// complementing the pure-derivation and component-render tests.
//
// Both dependencies are mocked (the established pattern): the connector-catalog
// descriptor source and the readiness/setup-href registry. `server-only` is
// aliased to a stub by vitest.config, so importing the `.server` module works.
import { describe, expect, it, vi } from "vitest";

const DESCRIPTORS: Record<string, { holdsNoConnection?: true; packageId: string; slug: string; displayName: string }> = {
  "linkedin-connector": {
    packageId: "@cinatra-ai/linkedin-connector",
    slug: "linkedin-connector",
    displayName: "LinkedIn",
  },
  "linkedin-oauth-connector": {
    packageId: "@cinatra-ai/linkedin-oauth-connector",
    slug: "linkedin-oauth-connector",
    displayName: "LinkedIn OAuth",
  },
  "apollo-connector": {
    packageId: "@cinatra-ai/apollo-connector",
    slug: "apollo-connector",
    displayName: "Apollo",
  },
  "form-only-connector": {
    packageId: "@cinatra-ai/form-only-connector",
    slug: "form-only-connector",
    displayName: "Form only",
    holdsNoConnection: true,
  },
  // a (hypothetical) descriptor with an EMPTY displayName — exercises the slug
  // fallback so a name is ALWAYS rendered, never a blank primary label.
  "mystery-connector": {
    packageId: "@cinatra-ai/mystery-connector",
    slug: "mystery-connector",
    displayName: "",
  },
};

vi.mock("@cinatra-ai/connectors-catalog/descriptors.mjs", () => ({
  getConnectorDescriptorBySlug: (slug: string) => DESCRIPTORS[slug],
  getConnectorDescriptorByPackageId: (id: string) => Object.values(DESCRIPTORS).find((d) => d.packageId === id),
}));

// Hoisted so the spy is available both to the (hoisted) vi.mock factory and to
// the assertions below (`not.toHaveBeenCalled` for the non-agent short-circuit).
const { resolveConnectorBadgeState, connectedPackageIds } = vi.hoisted(() => {
  const connectedPackageIds = new Set<string>();
  return {
    connectedPackageIds,
    resolveConnectorBadgeState: vi.fn(async (packageId: string) => ({
      connected: connectedPackageIds.has(packageId),
    })),
  };
});
vi.mock("@/lib/connectors-registry.server", () => ({
  resolveConnectorBadgeState,
  getConnectorSetupHref: (slug: string) => `/connectors/cinatra-ai/${slug}/setup`,
}));

import {
  resolveAgentConfigurationNeeds,
  resolveConfigurationNeedsForAgents,
} from "@/lib/configuration-needs.server";
import type {
  ExtensionDependency,
  ExtensionKind,
} from "@cinatra-ai/extensions/canonical-types";

function dep(over: Partial<ExtensionDependency> & { packageName: string }): ExtensionDependency {
  return {
    edgeType: "runtime",
    requirement: "required",
    versionConstraint: { kind: "semver-range", range: "*" },
    kind: "connector",
    ...over,
  };
}

function agent(
  packageName: string,
  dependencies: ExtensionDependency[],
): { kind: ExtensionKind; packageName: string; dependencies: ExtensionDependency[] } {
  return { kind: "agent", packageName, dependencies };
}

describe("resolveAgentConfigurationNeeds — human-readable connector name", () => {
  it("uses the manifest displayName as the connector's name, not the package id", async () => {
    connectedPackageIds.clear();
    const summary = await resolveAgentConfigurationNeeds(
      agent("@cinatra-ai/list-curator-agent", [
        dep({ packageName: "@cinatra-ai/linkedin-oauth-connector" }),
      ]),
      { userId: null },
    );

    const need = summary.needs.find(
      (n) => n.packageName === "@cinatra-ai/linkedin-oauth-connector",
    );
    expect(need).toBeDefined();
    expect(need!.displayName).toBe("LinkedIn OAuth");
    expect(need!.displayName).not.toBe(need!.packageName);
  });

  it("falls back to the slug only when a descriptor omits displayName", async () => {
    connectedPackageIds.clear();
    const summary = await resolveAgentConfigurationNeeds(
      agent("@cinatra-ai/mystery-agent", [dep({ packageName: "@cinatra-ai/mystery-connector" })]),
      { userId: null },
    );

    expect(summary.needs).toHaveLength(1);
    expect(summary.needs[0].displayName).toBe("mystery-connector");
  });
});

describe("resolveAgentConfigurationNeeds — scope narrowing", () => {
  it("a non-agent root never probes and surfaces nothing", async () => {
    resolveConnectorBadgeState.mockClear();
    const summary = await resolveAgentConfigurationNeeds(
      {
        kind: "connector",
        packageName: "@cinatra-ai/linkedin-oauth-connector",
        dependencies: [dep({ packageName: "@cinatra-ai/social-media-connector" })],
      },
      { userId: null },
    );
    expect(summary.hasConnectors).toBe(false);
    expect(summary.needs).toEqual([]);
    expect(resolveConnectorBadgeState).not.toHaveBeenCalled();
  });

  it("skips OPTIONAL and PEER connector dependencies", async () => {
    connectedPackageIds.clear();
    const summary = await resolveAgentConfigurationNeeds(
      agent("@cinatra-ai/list-curator-agent", [
        dep({ packageName: "@cinatra-ai/linkedin-oauth-connector", requirement: "optional" }),
        dep({ packageName: "@cinatra-ai/mystery-connector", edgeType: "peer" }),
      ]),
      { userId: null },
    );
    expect(summary.hasConnectors).toBe(false);
    expect(summary.needs).toEqual([]);
  });

  it("skips a required dependency that is not a catalog connector", async () => {
    connectedPackageIds.clear();
    const summary = await resolveAgentConfigurationNeeds(
      agent("@cinatra-ai/list-curator-agent", [
        dep({ packageName: "@cinatra-ai/some-skill", kind: "skill" }),
        dep({ packageName: "@cinatra-ai/linkedin-oauth-connector" }),
      ]),
      { userId: null },
    );
    expect(summary.needs.map((n) => n.packageName)).toEqual([
      "@cinatra-ai/linkedin-oauth-connector",
    ]);
  });
});

describe("resolveAgentConfigurationNeeds — a connector that never has a connection", () => {
  it("asks for no setup of it, and still for the one beside it", async () => {
    connectedPackageIds.clear();
    resolveConnectorBadgeState.mockClear();
    const own = dep({ packageName: "@cinatra-ai/form-only-connector" });
    expect(await resolveAgentConfigurationNeeds(agent("@one/agent", [own]), { userId: null })).toMatchObject({ hasConnectors: false, needs: [] });
    expect(resolveConnectorBadgeState).not.toHaveBeenCalled();
    const both = await resolveAgentConfigurationNeeds(agent("@one/agent", [own, dep({ packageName: "@cinatra-ai/mystery-connector" })]), { userId: null });
    expect(both.needs.map((n) => n.packageName)).toEqual(["@cinatra-ai/mystery-connector"]);
  });
});

describe("resolveAgentConfigurationNeeds — another package with the short name of a connector", () => {
  const needsOf = async (...dependencies: ExtensionDependency[]) =>
    (await resolveAgentConfigurationNeeds(agent("@one/agent", dependencies), { userId: null })).needs.map((n) => n.packageName);

  it.each([
    ["a skill", { packageName: "@one/mystery-connector", kind: "skill" as const }],
    ["a skill without a stored kind", { packageName: "@one/mystery-connector", kind: undefined }],
    ["a connector of another vendor", { packageName: "@one/mystery-connector" }],
    ["an edge that says skill for the connector's own name", { packageName: "@cinatra-ai/mystery-connector", kind: "skill" as const }],
  ])("asks for no setup because of %s", async (_name, edge) => {
    connectedPackageIds.clear();
    expect(await needsOf(dep(edge))).toEqual([]);
  });

  it("asks for the setup of the connector itself, also beside such a skill or without a stored kind", async () => {
    connectedPackageIds.clear();
    expect(await needsOf(
      dep({ packageName: "@one/mystery-connector", kind: "skill" }),
      dep({ packageName: "@cinatra-ai/mystery-connector" }),
    )).toEqual(["@cinatra-ai/mystery-connector"]);
    expect(await needsOf(dep({ packageName: "@cinatra-ai/mystery-connector", kind: undefined }))).toEqual(["@cinatra-ai/mystery-connector"]);
  });
});

describe("resolveAgentConfigurationNeeds — per-connector-authoritative (direct facades)", () => {
  it("evaluates each direct required connector by its OWN probe; a connected facade is not surfaced", async () => {
    // The agent requires two connector facades directly. One is connected (its
    // OWN probe is authoritative for its whole chain), the other is not.
    connectedPackageIds.clear();
    connectedPackageIds.add("@cinatra-ai/linkedin-connector");

    const summary = await resolveAgentConfigurationNeeds(
      agent("@cinatra-ai/list-curator-agent", [
        dep({ packageName: "@cinatra-ai/linkedin-connector" }),
        dep({ packageName: "@cinatra-ai/apollo-connector" }),
      ]),
      { userId: null },
    );

    // The connected facade is NOT surfaced; only the unconfigured one is.
    expect(summary.needs.map((n) => n.packageName)).toEqual(["@cinatra-ai/apollo-connector"]);
    expect(summary.needs[0].displayName).toBe("Apollo");
    expect(summary.needs[0].settingsHref).toBe("/connectors/cinatra-ai/apollo-connector/setup");
  });

  it("does NOT descend into a facade's transitive base/oauth deps (they are not the agent's direct edges)", async () => {
    // linkedin-oauth-connector is linkedin-connector's OWN required base, NOT a
    // direct edge of the agent. The agent card keys on the direct facade only —
    // descending into the probe-less base would leave it perpetually not-ready.
    connectedPackageIds.clear(); // nothing connected
    const summary = await resolveAgentConfigurationNeeds(
      agent("@cinatra-ai/list-curator-agent", [
        dep({ packageName: "@cinatra-ai/linkedin-connector" }),
      ]),
      { userId: null },
    );
    expect(summary.needs.map((n) => n.packageName)).toEqual(["@cinatra-ai/linkedin-connector"]);
    expect(summary.needs.map((n) => n.packageName)).not.toContain(
      "@cinatra-ai/linkedin-oauth-connector",
    );
  });
});

describe("resolveConfigurationNeedsForAgents — keyed map for the card grid", () => {
  it("keys only agent rows that have unconfigured required connectors", async () => {
    connectedPackageIds.clear();
    const map = await resolveConfigurationNeedsForAgents(
      [
        {
          packageName: "@cinatra-ai/list-curator-agent",
          kind: "agent",
          dependencies: [dep({ packageName: "@cinatra-ai/linkedin-oauth-connector" })],
        },
        // a connector row — never keyed (out of scope)
        {
          packageName: "@cinatra-ai/linkedin-oauth-connector",
          kind: "connector",
          dependencies: [],
        },
        // an agent with no required connector deps — no entry
        {
          packageName: "@cinatra-ai/depless-agent",
          kind: "agent",
          dependencies: [],
        },
      ],
      { userId: null },
    );

    expect(Object.keys(map)).toEqual(["@cinatra-ai/list-curator-agent"]);
    expect(map["@cinatra-ai/list-curator-agent"].needs[0].displayName).toBe("LinkedIn OAuth");
  });
});

// ---------------------------------------------------------------------------
// cinatra#2539 — the probe fan-out is the amplifier, so it is pinned here.
//
// `resolveConnectorBadgeState` is a live readiness probe (a DB read, and for
// most connectors a call to the connection broker). It used to be awaited
// inside a nested loop: one probe per (agent × required connector edge), each
// waiting for the previous one, with the dedup set scoped to a SINGLE agent —
// so N agents sharing one connector produced N sequential probes of the same
// connector. On the extensions catalog that is the per-row retry storm the
// issue measured. The result is a property of the CONNECTOR and the viewer, so
// one pass must probe each distinct connector exactly once, concurrently.
// ---------------------------------------------------------------------------
describe("resolveConfigurationNeedsForAgents — bounded probe fan-out (cinatra#2539)", () => {
  it("a rejected check leaves the other connection missing -6981", async () => {
    resolveConnectorBadgeState
      .mockRejectedValueOnce(new Error("store is down"))
      .mockResolvedValueOnce({ connected: false });
    const dependencies = ["apollo", "linkedin"].map((name) => dep({ packageName: `@cinatra-ai/${name}-connector` }));
    const summary = await resolveAgentConfigurationNeeds(agent("@test/agent", dependencies), { userId: null });
    expect(summary.needs.map(({ slug, unknown }) => [slug, unknown])).toEqual([
      ["apollo-connector", true],
      ["linkedin-connector", undefined],
    ]);
  });

  it("probes each distinct connector ONCE across all agents, not once per agent", async () => {
    connectedPackageIds.clear();
    resolveConnectorBadgeState.mockClear();

    // Twelve agents, all requiring the SAME two connectors: 24 probes before,
    // 2 after.
    const agents = Array.from({ length: 12 }, (_, i) => ({
      packageName: `@cinatra-ai/agent-${i}`,
      kind: "agent" as ExtensionKind,
      dependencies: [
        dep({ packageName: "@cinatra-ai/linkedin-connector" }),
        dep({ packageName: "@cinatra-ai/apollo-connector" }),
      ],
    }));

    const map = await resolveConfigurationNeedsForAgents(agents, { userId: null });

    expect(resolveConnectorBadgeState).toHaveBeenCalledTimes(2);
    expect(
      new Set(resolveConnectorBadgeState.mock.calls.map((c) => c[0])),
    ).toEqual(
      new Set(["@cinatra-ai/linkedin-connector", "@cinatra-ai/apollo-connector"]),
    );
    // Every agent still gets its full needs list, in the summarizer's own
    // package-name order (unchanged by the batching).
    expect(Object.keys(map)).toHaveLength(12);
    for (const a of agents) {
      expect(map[a.packageName].needs.map((n) => n.packageName)).toEqual([
        "@cinatra-ai/apollo-connector",
        "@cinatra-ai/linkedin-connector",
      ]);
    }
  });

  it("issues the probes concurrently instead of one after another", async () => {
    connectedPackageIds.clear();
    resolveConnectorBadgeState.mockClear();

    let inFlight = 0;
    let peakInFlight = 0;
    resolveConnectorBadgeState.mockImplementation(async (packageId: string) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return { connected: connectedPackageIds.has(packageId) };
    });

    const startedAt = Date.now();
    await resolveConfigurationNeedsForAgents(
      [
        {
          packageName: "@cinatra-ai/a",
          kind: "agent",
          dependencies: [
            dep({ packageName: "@cinatra-ai/linkedin-connector" }),
            dep({ packageName: "@cinatra-ai/apollo-connector" }),
          ],
        },
        {
          packageName: "@cinatra-ai/b",
          kind: "agent",
          dependencies: [dep({ packageName: "@cinatra-ai/mystery-connector" })],
        },
      ],
      { userId: null },
    );
    const elapsed = Date.now() - startedAt;

    expect(peakInFlight).toBeGreaterThan(1);
    // Three 15 ms probes serialized would be ~45 ms; concurrently they are ~15 ms.
    expect(elapsed).toBeLessThan(45);

    resolveConnectorBadgeState.mockImplementation(async (packageId: string) => ({
      connected: connectedPackageIds.has(packageId),
    }));
  });

  it("never probes for a non-agent root even when agents in the same batch do", async () => {
    connectedPackageIds.clear();
    resolveConnectorBadgeState.mockClear();

    await resolveConfigurationNeedsForAgents(
      [
        {
          packageName: "@cinatra-ai/some-connector",
          kind: "connector",
          dependencies: [dep({ packageName: "@cinatra-ai/apollo-connector" })],
        },
        {
          packageName: "@cinatra-ai/an-agent",
          kind: "agent",
          dependencies: [dep({ packageName: "@cinatra-ai/linkedin-connector" })],
        },
      ],
      { userId: null },
    );

    expect(resolveConnectorBadgeState).toHaveBeenCalledTimes(1);
    expect(resolveConnectorBadgeState).toHaveBeenCalledWith(
      "@cinatra-ai/linkedin-connector",
      { userId: null },
    );
  });
});
