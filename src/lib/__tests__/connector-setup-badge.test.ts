// Per the owner ruling (wordpress-assistant-connector#36 ask-6) and
// design/specs/app-connectors.html §II, the connection-status BADGE no longer
// sits top-right of any connector setup page — it moved into the right-column
// "Connection status" card. This file pins two things:
//   1. `resolveConnectorBadgeState` is the fail-soft probe pipeline (a throwing
//      or absent probe degrades to "not connected", never throws) — it now SEEDS
//      the status cards instead of a header badge.
//   2. The dispatch route renders NO top-right badge on any branch.

import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ACTION_RESPONSE_TIMEOUT_MS } from "../../components/extensions/connector-connection-state";
import { evaluateAgentRunReadiness } from "@/lib/agent-run-readiness";
import { resolveAgentConfigurationNeeds } from "@/lib/configuration-needs.server";
import {
  registerConnectorReadinessProbe,
  resolveConnectorBadgeState,
} from "@/lib/connectors-registry.server";

const NEEDED = ["test-failing-connector", "test-no-probe-connector", "test-missing-connector"];

// Three made-up connectors beside the real catalog.
vi.mock("@cinatra-ai/connectors-catalog/descriptors.mjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cinatra-ai/connectors-catalog/descriptors.mjs")>();
  return {
    ...real,
    getConnectorDescriptorBySlug: (slug: string) =>
      NEEDED.includes(slug)
        ? { packageId: `@test/${slug}`, slug, displayName: slug }
        : real.getConnectorDescriptorBySlug(slug),
  };
});

describe("resolveConnectorBadgeState (host badge data)", () => {
  it("returns the registered probe's {connected,label}", async () => {
    const pkg = "@test/badge-connected-connector";
    registerConnectorReadinessProbe(pkg, async () => ({
      connected: true,
      connectedLabel: "3",
    }));
    const state = await resolveConnectorBadgeState(pkg, { userId: "u-1" });
    expect(state).toEqual({ connected: true, connectedLabel: "3" });
  });

  it("falls back to not-connected for a connector with no probe", async () => {
    const state = await resolveConnectorBadgeState(
      "@test/badge-no-probe-connector",
      { userId: "u-1" },
    );
    expect(state.connected).toBe(false);
  });

  it("is fail-soft: a THROWING probe degrades to not-connected (never 500s)", async () => {
    const pkg = "@test/badge-throwing-connector";
    registerConnectorReadinessProbe(pkg, async () => {
      throw new Error("status read blew up");
    });
    const state = await resolveConnectorBadgeState(pkg, { userId: "u-1" });
    expect(state).toEqual({ connected: false, unknown: true });
  });

  it("gives up a probe that never answers, before the setup page does", async () => {
    vi.useFakeTimers();
    try {
      const pkg = "@test/badge-hanging-connector";
      registerConnectorReadinessProbe(pkg, () => new Promise(() => {}));
      const settled = vi.fn();
      void resolveConnectorBadgeState(pkg, { userId: "u-1" }).then(settled);
      await vi.advanceTimersByTimeAsync(ACTION_RESPONSE_TIMEOUT_MS - 1);
      expect(settled).toHaveBeenCalledExactlyOnceWith({ connected: false, unknown: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("threads the readiness context (userId) through to the probe", async () => {
    const pkg = "@test/badge-ctx-connector";
    let seenUserId: string | null | undefined;
    registerConnectorReadinessProbe(pkg, async (ctx) => {
      seenUserId = ctx.userId;
      return { connected: false };
    });
    await resolveConnectorBadgeState(pkg, { userId: "u-42" });
    expect(seenUserId).toBe("u-42");
  });
});

it("only a connection known to be missing refuses the start -6981", async () => {
  registerConnectorReadinessProbe("@test/test-failing-connector", async () => {
    throw new Error("status read blew up");
  });
  registerConnectorReadinessProbe("@test/test-missing-connector", async () => ({ connected: false }));
  const summary = await resolveAgentConfigurationNeeds(
    {
      kind: "agent",
      packageName: "@test/some-agent",
      dependencies: NEEDED.map((slug) => ({
        packageName: `@test/${slug}`,
        kind: "connector",
        edgeType: "runtime",
        versionConstraint: { kind: "semver-range", range: "*" },
        requirement: "required",
      })),
    },
    { userId: "u-1" },
  );
  expect(summary.needs.map((n) => [n.packageName, n.unknown])).toEqual([
    ["@test/test-failing-connector", true],
    ["@test/test-missing-connector", undefined],
    ["@test/test-no-probe-connector", true],
  ]);
  const refusal = evaluateAgentRunReadiness({ agentIdentifier: "@test/some-agent", summary });
  expect(refusal?.unconfiguredConnectors.map((c) => c.packageName)).toEqual([
    "@test/test-missing-connector",
  ]);
  expect(refusal?.error).not.toContain("test-failing-connector");
});

describe("dispatch route: no top-right badge", () => {
  const ROUTE_SRC = readFileSync(
    join(
      __dirname,
      "..",
      "..",
      "app",
      "connectors",
      "[vendor]",
      "[slug]",
      "[subroute]",
      "page.tsx",
    ),
    "utf8",
  );

  it("no longer imports or renders the top-right ConnectorBadge", () => {
    // Owner ruling (wordpress-assistant-connector#36 ask-6) + app-connectors.html
    // §II: the status badge that once sat top-right is gone from every setup page.
    // (`resolveConnectorBadgeState` survives to SEED the cards — assert the badge
    // COMPONENT import + JSX + the `statusBadge` element are gone, precisely.)
    expect(ROUTE_SRC).not.toContain("@cinatra-ai/connectors/connector-badge");
    expect(ROUTE_SRC).not.toMatch(/<ConnectorBadge\b/);
    expect(ROUTE_SRC).not.toMatch(/\bstatusBadge\b/);
  });

  it("removes the pointer-events-none overlay from the bundled-react branch", () => {
    expect(ROUTE_SRC).not.toContain("pointer-events-none");
  });

  it("carries no header actions on any host-chromed PageHeader branch", () => {
    // Every fallback branch (probe-less schema-config, invalid-schema-config, the
    // two requires-rebuild sites) renders a bare <PageHeader> — no actions slot.
    expect(ROUTE_SRC).not.toMatch(/actions=\{statusBadge\}/);
  });

  it("still resolves the readiness state to SEED the connection status cards", () => {
    // badgeState survives only to seed the right-column Connection status card
    // of the schema-config path, from the SAME probe that feeds the /connectors
    // grid badge.
    expect(ROUTE_SRC).toContain("resolveConnectorBadgeState");
    expect(ROUTE_SRC).toContain('import "@/lib/connector-readiness.server"');
  });

  it("names no status card component in the source of the route", () => {
    // red-first-expect: the route names no status card component
    // The route test covers what is drawn; this reads the route's text only.
    const named = ["ConnectorStatusProbeCard", "ConnectionStatusCard", "ConnectionsStatusCard"].filter((card) => ROUTE_SRC.includes(card));
    expect(named, "the route names no status card component").toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// cinatra#3214 — the drawn setup shape is NOT gated on a declared status-probe.
//
// The ratified drawing (specs/app-connectors.html §II) draws ONE setup page for
// every schema-config connector — "a single generic form, never per-connector
// layout … splits into two columns". The route used to branch on
// `findStatusProbeActionId(...)` and hand a probe-less connector a bare
// single-column body with no Connection status card at all. The shape is now
// rendered through ONE shared component for every schema-config connector; the
// declared probe id only decides WHICH road the card's Check takes.
// ---------------------------------------------------------------------------
describe("dispatch route: one setup shape for every schema-config connector (#3214)", () => {
  const ROUTE_SRC = readFileSync(
    join(
      __dirname,
      "..",
      "..",
      "app",
      "connectors",
      "[vendor]",
      "[slug]",
      "[subroute]",
      "page.tsx",
    ),
    "utf8",
  );

  it("no longer gates the two-column shape on a declared status-probe", () => {
    expect(ROUTE_SRC).not.toMatch(/if \(statusProbeActionId\)/);
  });

  it("renders the schema-config branch through ONE shared setup component", () => {
    const mounts = ROUTE_SRC.match(/<SchemaConfigConnectorSetup\b/g) ?? [];
    expect(mounts).toHaveLength(1);
  });

  it("seeds that one shape with the host readiness state and the re-check road", () => {
    const mount = ROUTE_SRC.match(/<SchemaConfigConnectorSetup\b[\s\S]*?\/>/);
    expect(mount).not.toBeNull();
    // Scoped to THAT component's own JSX site: a `recheck` threaded into some
    // other card mount elsewhere in the route must not satisfy this pin.
    expect(mount![0]).toMatch(/hasConnectorReadinessProbe\(packageId\)\s*\? \{ reading: badgeState, recheck: recheckConnectorReadiness/);
  });
});
