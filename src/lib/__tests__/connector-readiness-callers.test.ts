// Every caller of a connector's readiness against every answer it can get
// (cinatra#4518). The viewer has a connector version of their own installed;
// the default version says the opposite, so a caller that reads without the
// actor fails here. The connectors are made up.
//
// Callers: the card on /connectors, the setup page's badge and its re-check,
// the setup page's Check control, the "needs configuration" strip on the
// Extensions screen, and the start gate of a run.

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PACKAGE = vi.hoisted(() => "@example-vendor/made-up-connector");
const ACTOR = vi.hoisted(() => ({ principalType: "HumanUser", principalId: "u-1", organizationId: "org-1" }));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/connectors-catalog/descriptors.mjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cinatra-ai/connectors-catalog/descriptors.mjs")>();
  return {
    ...real,
    getConnectorDescriptorBySlug: (slug: string) =>
      slug === "made-up-connector"
        ? { packageId: PACKAGE, slug, displayName: "Made up" }
        : real.getConnectorDescriptorBySlug(slug),
  };
});
vi.mock("@/lib/extension-install-resolution", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveActiveInstallForActor: async (_name: string, actor?: { principalId: string } | null) =>
    actor?.principalId === "u-1" ? { id: "install-2", isDefault: false, version: "2.0.0" } : null,
  resolveRuntimeConnectorCardRecord: async () => ({ packageName: PACKAGE }),
}));
vi.mock("@/lib/auth-session", () => ({ getActorContext: async () => ACTOR }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({ buildActorContextFromRun: async () => ACTOR }));

import { resolveReadinessFailSoft } from "../../../packages/connectors/src/readiness-fail-soft";
import { assertAgentRunReadyByPackage } from "@/lib/agent-run-readiness";
import { resolveConfigurationNeedsForAgents } from "@/lib/configuration-needs.server";
import { recheckConnectorReadiness } from "@/lib/connector-readiness-action";
import {
  getConnectorReadinessProbe,
  hasConnectorReadinessProbe,
  resolveConnectorBadgeState,
} from "@/lib/connectors-registry.server";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";
import {
  __resetVersionKeyedServingForTests,
  beginVersionKeyedRegistration,
} from "@/lib/extension-version-keyed-serving";
import type { ActorContext } from "@/lib/authz/actor-context";
import type { ExtensionDependency } from "@cinatra-ai/extensions/canonical-types";

const actor = ACTOR as unknown as ActorContext;
const DEPENDENCIES: ExtensionDependency[] = [
  {
    packageName: PACKAGE,
    kind: "connector",
    edgeType: "runtime",
    requirement: "required",
    versionConstraint: { kind: "semver-range", range: "*" },
  },
];
const AGENT = { kind: "agent" as const, packageName: "@example-vendor/agent", dependencies: DEPENDENCIES };

const says = (connected: boolean) => ({ read: async () => ({ connected }) });
const provider = (impl: unknown) => ({ packageName: PACKAGE, impl });

/** Install version 2.0.0 with this provider; `commit: false` leaves it unservable. */
function version(impl: unknown, { commit = true } = {}): void {
  const sink = beginVersionKeyedRegistration(PACKAGE, "2.0.0");
  if (impl !== undefined) sink.retainCapabilityProvider("connector-readiness", provider(impl));
  if (commit) sink.commit();
}

const CONNECTED = { connected: true };
const MISSING = { connected: false };
const UNKNOWN = { connected: false, unknown: true };

type Row = {
  answer: string;
  set: () => void;
  defaultSays: boolean;
  reading: { connected: boolean; unknown?: true };
  check: boolean;
};
const ROWS: Row[] = [
  { answer: "provider missing", set: () => version(undefined), defaultSays: true, reading: MISSING, check: false },
  { answer: "version not servable", set: () => version(says(true), { commit: false }), defaultSays: true, reading: UNKNOWN, check: false },
  { answer: "version never activated", set: () => {}, defaultSays: true, reading: UNKNOWN, check: false },
  {
    answer: "provider throws",
    set: () => version({ read: async () => { throw new Error("down"); } }),
    defaultSays: true,
    reading: UNKNOWN,
    check: true,
  },
  { answer: "malformed answer", set: () => version({ read: async () => ({ connected: "yes" }) }), defaultSays: true, reading: UNKNOWN, check: true },
  { answer: "connected", set: () => version(says(true)), defaultSays: false, reading: CONNECTED, check: true },
  { answer: "not connected", set: () => version(says(false)), defaultSays: true, reading: MISSING, check: true },
];

beforeEach(() => {
  __resetCapabilityRegistry();
  __resetVersionKeyedServingForTests();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  return () => vi.restoreAllMocks();
});

describe.each(ROWS)("$answer", ({ set, defaultSays, reading, check }) => {
  beforeEach(() => {
    registerCapabilityProvider("connector-readiness", provider(says(defaultSays)));
    set();
  });

  it("the card on /connectors shows it", async () => {
    const card = await resolveReadinessFailSoft("made-up-connector", () =>
      getConnectorReadinessProbe(PACKAGE)({ userId: "u-1", actor }),
    );
    expect(card.connected).toBe(reading.connected);
  });

  it("the setup page badge and its re-check read it", async () => {
    expect(await resolveConnectorBadgeState(PACKAGE, { userId: "u-1", actor })).toStrictEqual(reading);
    expect(await recheckConnectorReadiness(PACKAGE)).toStrictEqual(reading);
  });

  it("the setup page offers Check or not", async () => {
    expect(await hasConnectorReadinessProbe(PACKAGE, actor)).toBe(check);
  });

  it("the Extensions screen lists the need unless connected", async () => {
    const needs = await resolveConfigurationNeedsForAgents([AGENT], { userId: "u-1", actor });
    expect(needs[AGENT.packageName]?.needs.length ?? 0).toBe(reading.connected ? 0 : 1);
  });

  it("the start gate refuses only a known missing connection", async () => {
    const refusal = await assertAgentRunReadyByPackage(
      AGENT.packageName,
      AGENT.packageName,
      { userId: "u-1", orgId: "org-1" },
      { readInstalled: async () => [AGENT], resolveAgentDisplayName: async () => null },
    );
    expect(refusal !== null).toBe(!reading.connected && !reading.unknown);
  });
});

// The screen is a server component; its call is pinned on the source, as the
// start gate's wiring is (agent-run-config-gate-wiring.test.ts).
it("the Extensions screen reads the needs as the viewer", () => {
  const screen = readFileSync("packages/extensions/src/screens/registry-catalog-screen.tsx", "utf8");
  expect(screen).toContain("await getActorContext()");
  expect(screen).toContain("{ userId: session.user?.id ?? null, actor },");
});
