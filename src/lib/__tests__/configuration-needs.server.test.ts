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
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const DESCRIPTORS: Record<string, { packageId: string; slug: string; displayName: string }> = {
  "social-note-connector": {
    packageId: "@example/social-note-connector",
    slug: "social-note-connector",
    displayName: "NoteBoard",
  },
  "social-note-login-connector": {
    packageId: "@example/social-note-login-connector",
    slug: "social-note-login-connector",
    displayName: "NoteBoard Login",
  },
  "contact-source-connector": {
    packageId: "@example/contact-source-connector",
    slug: "contact-source-connector",
    displayName: "ContactSource & Co.",
  },
  // a (hypothetical) descriptor with an EMPTY displayName — exercises the slug
  // fallback so a name is ALWAYS rendered, never a blank primary label.
  "mystery-connector": {
    packageId: "@example/mystery-connector",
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
  getConnectorSetupHref: (slug: string) => `/connectors/example/${slug}/setup`,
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
      agent("@example/list-keeper-agent", [
        dep({ packageName: "@example/social-note-login-connector" }),
      ]),
      { userId: null, organizationId: null },
    );

    const need = summary.needs.find(
      (n) => n.packageName === "@example/social-note-login-connector",
    );
    expect(need).toBeDefined();
    expect(need!.displayName).toBe("NoteBoard Login");
    expect(need!.displayName).not.toBe(need!.packageName);
  });

  it("falls back to the slug only when a descriptor omits displayName", async () => {
    connectedPackageIds.clear();
    const summary = await resolveAgentConfigurationNeeds(
      agent("@example/mystery-agent", [dep({ packageName: "@example/mystery-connector" })]),
      { userId: null, organizationId: null },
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
        packageName: "@example/social-note-login-connector",
        dependencies: [dep({ packageName: "@example/feed-post-connector" })],
      },
      { userId: null, organizationId: null },
    );
    expect(summary.hasConnectors).toBe(false);
    expect(summary.needs).toEqual([]);
    expect(resolveConnectorBadgeState).not.toHaveBeenCalled();
  });

  it("skips OPTIONAL and PEER connector dependencies", async () => {
    connectedPackageIds.clear();
    const summary = await resolveAgentConfigurationNeeds(
      agent("@example/list-keeper-agent", [
        dep({ packageName: "@example/social-note-login-connector", requirement: "optional" }),
        dep({ packageName: "@example/mystery-connector", edgeType: "peer" }),
      ]),
      { userId: null, organizationId: null },
    );
    expect(summary.hasConnectors).toBe(false);
    expect(summary.needs).toEqual([]);
  });

  it("skips a required dependency that is not a catalog connector", async () => {
    connectedPackageIds.clear();
    const summary = await resolveAgentConfigurationNeeds(
      agent("@example/list-keeper-agent", [
        dep({ packageName: "@cinatra-ai/some-skill", kind: "skill" }),
        dep({ packageName: "@example/social-note-login-connector" }),
      ]),
      { userId: null, organizationId: null },
    );
    expect(summary.needs.map((n) => n.packageName)).toEqual([
      "@example/social-note-login-connector",
    ]);
  });
});

describe("resolveAgentConfigurationNeeds — another package with the short name of a connector", () => {
  const needsOf = async (...dependencies: ExtensionDependency[]) =>
    (await resolveAgentConfigurationNeeds(agent("@one/agent", dependencies), { userId: null, organizationId: null })).needs.map((n) => n.packageName);

  it.each([
    ["a skill", { packageName: "@one/mystery-connector", kind: "skill" as const }],
    ["a skill without a stored kind", { packageName: "@one/mystery-connector", kind: undefined }],
    ["a connector of another vendor", { packageName: "@one/mystery-connector" }],
    ["an edge that says skill for the connector's own name", { packageName: "@example/mystery-connector", kind: "skill" as const }],
  ])("asks for no setup because of %s", async (_name, edge) => {
    connectedPackageIds.clear();
    expect(await needsOf(dep(edge))).toEqual([]);
  });

  it("asks for the setup of the connector itself, also beside such a skill or without a stored kind", async () => {
    connectedPackageIds.clear();
    expect(await needsOf(
      dep({ packageName: "@one/mystery-connector", kind: "skill" }),
      dep({ packageName: "@example/mystery-connector" }),
    )).toEqual(["@example/mystery-connector"]);
    expect(await needsOf(dep({ packageName: "@example/mystery-connector", kind: undefined }))).toEqual(["@example/mystery-connector"]);
  });
});

describe("resolveAgentConfigurationNeeds — per-connector-authoritative (direct facades)", () => {
  it("evaluates each direct required connector by its OWN probe; a connected facade is not surfaced", async () => {
    // The agent requires two connector facades directly. One is connected (its
    // OWN probe is authoritative for its whole chain), the other is not.
    connectedPackageIds.clear();
    connectedPackageIds.add("@example/social-note-connector");

    const summary = await resolveAgentConfigurationNeeds(
      agent("@example/list-keeper-agent", [
        dep({ packageName: "@example/social-note-connector" }),
        dep({ packageName: "@example/contact-source-connector" }),
      ]),
      { userId: null, organizationId: null },
    );

    // The connected facade is NOT surfaced; only the unconfigured one is.
    expect(summary.needs.map((n) => n.packageName)).toEqual(["@example/contact-source-connector"]);
    expect(summary.needs[0].displayName).toBe("ContactSource & Co.");
    expect(summary.needs[0].settingsHref).toBe("/connectors/example/contact-source-connector/setup");
  });

  it("does NOT descend into a facade's transitive base/oauth deps (they are not the agent's direct edges)", async () => {
    // social-note-login-connector is social-note-connector's OWN required base, NOT a
    // direct edge of the agent. The agent card keys on the direct facade only —
    // descending into the probe-less base would leave it perpetually not-ready.
    // The facade's own row, with that edge, stands beside the agent's.
    connectedPackageIds.clear(); // nothing connected
    resolveConnectorBadgeState.mockClear();
    const facade = {
      kind: "connector" as const,
      packageName: "@example/social-note-connector",
      dependencies: [dep({ packageName: "@example/social-note-login-connector" })],
    };
    const map = await resolveConfigurationNeedsForAgents(
      [
        agent("@example/list-keeper-agent", [
          dep({ packageName: "@example/social-note-connector" }),
        ]),
        facade,
      ],
      { userId: null, organizationId: null },
    );
    expect(map["@example/list-keeper-agent"]?.needs.map((n) => n.packageName)).toEqual([
      "@example/social-note-connector",
    ]);
    expect(resolveConnectorBadgeState.mock.calls.map(([packageId]) => packageId)).toEqual([
      "@example/social-note-connector",
    ]);
  });
});

describe("resolveConfigurationNeedsForAgents — keyed map for the card grid", () => {
  it("keys only agent rows that have unconfigured required connectors", async () => {
    connectedPackageIds.clear();
    const map = await resolveConfigurationNeedsForAgents(
      [
        {
          packageName: "@example/list-keeper-agent",
          kind: "agent",
          dependencies: [dep({ packageName: "@example/social-note-login-connector" })],
        },
        // a connector row — never keyed (out of scope)
        {
          packageName: "@example/social-note-login-connector",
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
      { userId: null, organizationId: null },
    );

    expect(Object.keys(map)).toEqual(["@example/list-keeper-agent"]);
    expect(map["@example/list-keeper-agent"].needs[0].displayName).toBe("NoteBoard Login");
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
    const dependencies = ["contact-source", "social-note"].map((name) => dep({ packageName: `@example/${name}-connector` }));
    const summary = await resolveAgentConfigurationNeeds(agent("@test/agent", dependencies), { userId: null, organizationId: null });
    expect(summary.needs.map(({ slug, unknown }) => [slug, unknown])).toEqual([
      ["contact-source-connector", true],
      ["social-note-connector", undefined],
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
        dep({ packageName: "@example/social-note-connector" }),
        dep({ packageName: "@example/contact-source-connector" }),
      ],
    }));

    const map = await resolveConfigurationNeedsForAgents(agents, { userId: null, organizationId: null });

    expect(resolveConnectorBadgeState).toHaveBeenCalledTimes(2);
    expect(
      new Set(resolveConnectorBadgeState.mock.calls.map((c) => c[0])),
    ).toEqual(
      new Set(["@example/social-note-connector", "@example/contact-source-connector"]),
    );
    // Every agent still gets its full needs list, in the summarizer's own
    // package-name order (unchanged by the batching).
    expect(Object.keys(map)).toHaveLength(12);
    for (const a of agents) {
      expect(map[a.packageName].needs.map((n) => n.packageName)).toEqual([
        "@example/contact-source-connector",
        "@example/social-note-connector",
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
            dep({ packageName: "@example/social-note-connector" }),
            dep({ packageName: "@example/contact-source-connector" }),
          ],
        },
        {
          packageName: "@cinatra-ai/b",
          kind: "agent",
          dependencies: [dep({ packageName: "@example/mystery-connector" })],
        },
      ],
      { userId: null, organizationId: null },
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
          dependencies: [dep({ packageName: "@example/contact-source-connector" })],
        },
        {
          packageName: "@cinatra-ai/an-agent",
          kind: "agent",
          dependencies: [dep({ packageName: "@example/social-note-connector" })],
        },
      ],
      { userId: null, organizationId: null },
    );

    expect(resolveConnectorBadgeState).toHaveBeenCalledTimes(1);
    expect(resolveConnectorBadgeState).toHaveBeenCalledWith(
      "@example/social-note-connector",
      { userId: null, organizationId: null },
    );
  });
});

it("the extensions catalog asks for the needs in the person's organization", () => {
  const source = readFileSync("packages/extensions/src/screens/registry-catalog-screen.tsx", "utf8");
  const call = source.slice(source.indexOf("await resolveConfigurationNeedsForAgents("));
  expect(call.slice(0, call.indexOf(").catch("))).toContain("organizationId: session.session?.activeOrganizationId ?? null");
});
