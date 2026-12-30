// The /connectors cards resolve readiness through the registry's per-connector
// probes, which the built-in probe module registers from host-owned signals and
// manifest-resolved connector modules. This locks the wiring: probes register
// for catalog connectors, resolve through the generated entry-module map, and
// an unprobed connector is read from its saved connections.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// What the saved connections say of a connector without a probe: they decide the made-up one only.
vi.mock("@/lib/connection-use-gate", () => ({
  readStoredConnectionReadiness: vi.fn(async (packageId: string, { userId }: { userId: string | null }) =>
    packageId.startsWith("@one/")
      ? { connected: true, connectedLabel: `${packageId} for ${userId}` }
      : { connected: false, undecided: true }),
}));

// Host-owned readiness signals — mocked so the probe module imports stay light.
vi.mock("@/lib/nango-system", () => ({
  getPrimarySavedNangoConnections: vi.fn(() => ({
    gmail: { connectionId: "c1" },
    googleCalendar: null,
    linkedin: null,
    youtube: null,
  })),
  listSavedNangoConnections: vi.fn(() => [{ connectionId: "a2a-1" }]),
}));
// The wordpress/drupal instance stores are CONNECTOR-owned (cinatra#975
// Wave 3): the probes resolve the relocated clients lazily. The drupal
// resolver returns null here (connector absent) to pin unknown readiness.
vi.mock("@/lib/connector-client-providers", () => ({
  resolveWordPressInstanceAdmin: vi.fn(() => ({
    getAPISettings: () => ({ instances: [{ id: "wp1" }, { id: "wp2" }] }),
  })),
  resolveDrupalInstanceAdmin: vi.fn(() => null),
}));
vi.mock("@/lib/better-auth-oauth-client", () => ({
  countExternalMcpOAuthClients: vi.fn(async () => 3),
}));
vi.mock("@cinatra-ai/google-oauth-connection", () => ({
  getGoogleOAuthStatus: vi.fn(async () => ({ status: "connected" })),
}));
// The WordPress widget-auth host service (its read() returns the generated
// credential pair or null; the resolver returns null when the owning connector
// is not installed/active). Mocked so the readiness import stays light and each
// test can drive the credential state.
vi.mock("@/lib/widget-auth-provider", () => ({
  resolveWordPressWidgetAuth: vi.fn(async () => null),
}));
// cinatra#2073: Twenty + Plane are WORKSPACE-scoped connectors. Their readiness
// signals are HOST-owned and workspace-scoped — the Twenty instance-global
// external-MCP singleton and the Plane instance-global connector-config row —
// so the probes NEVER consult the viewer's personal Nango scope. Mocked here so
// each test drives the workspace connection state directly and the heavy
// external-mcp-registry import stays out of this unit.
vi.mock("@/lib/external-mcp-registry", () => ({
  TWENTY_WORKSPACE_ROW_ID: "twenty-workspace",
  getExternalMcpServerById: vi.fn(() => null),
}));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: vi.fn((): unknown => null),
}));

// Manifest-resolved connector modules — the probe consumes each module's
// status export through the generated entry-module map.
vi.mock("@/lib/connector-modules.server", () => ({
  loadConnectorModule: vi.fn(async (slug: string) => {
    if (slug === "apollo-connector") {
      return { getApolloAPIStatus: () => ({ status: "connected" }) };
    }
    if (slug === "tailscale-connector") {
      return { getTailscaleConnectionStatus: () => ({ connected: false }) };
    }
    return null;
  }),
}));

import "@/lib/connector-readiness.server";
import { getPrimarySavedNangoConnections } from "@/lib/nango-system";
import { loadConnectorModule } from "@/lib/connector-modules.server";
import {
  getConnectorReadinessProbe,
  getConnectorRegistryEntryBySlug,
  listConnectorRegistryEntries,
  registerConnectorReadinessProbe,
  resolveConnectorBadgeState,
  type ConnectorReadinessProbe,
} from "@/lib/connectors-registry.server";
import { resolveWordPressInstanceAdmin } from "@/lib/connector-client-providers";
import { resolveWordPressWidgetAuth } from "@/lib/widget-auth-provider";
import { getExternalMcpServerById } from "@/lib/external-mcp-registry";
import { readConnectorConfigFromDatabase } from "@/lib/database";

const CTX = { userId: "user-1" };

const packageOf = (slug: string) => getConnectorRegistryEntryBySlug(slug)!.packageId;
const failWordPress = (value: unknown) =>
  vi.mocked(resolveWordPressInstanceAdmin).mockImplementationOnce(() => {
    throw value;
  });

type StartCheck = typeof import("@/lib/agent-run-readiness")["assertAgentRunReadyByPackage"];
/** The start check as a copy of its own, as the release job loads it. */
const separateStartCheck = () => {
  vi.resetModules();
  return import("@/lib/agent-run-readiness");
};
const checkStart = (assertReady: StartCheck, packageNames: string[]) =>
  assertReady("@test/some-agent", "@test/some-agent", CTX, {
    readInstalled: async () => [
      {
        kind: "agent",
        packageName: "@test/some-agent",
        dependencies: packageNames.map((packageName) => ({
          packageName,
          kind: "connector" as const,
          edgeType: "runtime" as const,
          versionConstraint: { kind: "semver-range" as const, range: "*" },
          requirement: "required" as const,
        })),
      },
    ],
    resolveAgentDisplayName: async () => null,
  });

describe("built-in connector readiness probes", () => {
  it("a module-backed probe reports the connector's own status", async () => {
    const entry = getConnectorRegistryEntryBySlug("apollo-connector");
    expect(entry).toBeDefined();
    await expect(entry!.readinessProbe(CTX)).resolves.toEqual({ connected: true });
  });

  it("a host-signal probe carries the connected count label", async () => {
    const wordpress = getConnectorRegistryEntryBySlug("wordpress-mcp-connector");
    await expect(wordpress!.readinessProbe(CTX)).resolves.toEqual({
      connected: true,
      connectedLabel: "2",
    });
    const mcpClient = getConnectorRegistryEntryBySlug("mcp-client-connector");
    await expect(mcpClient!.readinessProbe(CTX)).resolves.toEqual({
      connected: true,
      connectedLabel: "3",
    });
  });

  it("a per-user probe resolves from the actor's saved connections", async () => {
    const gmail = getConnectorRegistryEntryBySlug("gmail-connector");
    await expect(gmail!.readinessProbe(CTX)).resolves.toEqual({ connected: true });
    await expect(gmail!.readinessProbe({ userId: null })).resolves.toEqual({ connected: false, unknown: true });
  });

  it("a connector without a probe is read from its saved connections, and a disconnected one reports not connected", async () => {
    const probeless = "@one/probeless-connector";
    expect(await getConnectorReadinessProbe(probeless)(CTX)).toEqual({ connected: true, connectedLabel: `${probeless} for ${CTX.userId}` });
    const tailscale = getConnectorRegistryEntryBySlug("tailscale-connector");
    await expect(tailscale!.readinessProbe(CTX)).resolves.toEqual({ connected: false });
    const drupal = getConnectorRegistryEntryBySlug("drupal-mcp-connector");
    await expect(drupal!.readinessProbe(CTX)).resolves.toEqual({
      connected: false,
      unknown: true,
    });
  });

  it("a source that is not there is unknown, one that reports no connection is not -6981", async () => {
    const read = (slug: string, userId: string | null = "user-1") =>
      getConnectorRegistryEntryBySlug(slug)!.readinessProbe({ userId });
    for (const slug of [
      "openai-connector",
      "anthropic-connector",
      "gemini-connector",
      "apify-connector",
      "google-appointment-schedules-connector",
    ]) {
      expect(await read(slug), slug).toEqual({ connected: false, unknown: true });
    }
    expect(await read("linkedin-connector", null)).toEqual({ connected: false, unknown: true });
    expect(await read("linkedin-connector")).toEqual({ connected: false });
    vi.mocked(resolveWordPressInstanceAdmin).mockReturnValueOnce(null);
    expect(await read("wordpress-mcp-connector")).toEqual({ connected: false, unknown: true });
    vi.mocked(resolveWordPressInstanceAdmin).mockReturnValueOnce({
      getAPISettings: () => ({ instances: [] }),
    } as unknown as ReturnType<typeof resolveWordPressInstanceAdmin>);
    const empty = await read("wordpress-mcp-connector");
    expect(empty.connected).toBe(false);
    expect(empty.unknown).toBeUndefined();
  });

  it("the boot registers the probes, and a separately compiled start check reads them -6981", async () => {
    expect(readFileSync(join(__dirname, "../../instrumentation.node.ts"), "utf8")).toMatch(
      /^import "@\/lib\/connector-readiness\.server";/m,
    );
    const { assertAgentRunReadyByPackage } = await separateStartCheck();
    const check = (connector: string) => checkStart(assertAgentRunReadyByPackage, [packageOf(connector)]);
    expect(await check("apollo-connector")).toBeNull();
    expect((await check("linkedin-connector"))?.unconfiguredConnectors).toHaveLength(1);
  });

  const probeCase = (
    name: string,
    read: (() => unknown) | null,
    result: "connected" | "missing" | "unknown" | "undecided" | "rejects" = "unknown",
  ) => ({ name, read, result });

  // red-first-pin: built-in connector readiness probes registered probe: 'false' -6981
  it.each([
    probeCase("true", () => ({ connected: true, connectedLabel: 1 }), "connected"),
    probeCase("false", () => ({ connected: false }), "missing"),
    probeCase("no field", () => ({})),
    probeCase("undefined field", () => ({ connected: undefined })),
    probeCase("null field", () => ({ connected: null })),
    probeCase("yes string", () => ({ connected: "yes" })),
    probeCase("false string", () => ({ connected: "false" })),
    probeCase("zero", () => ({ connected: 0 })),
    probeCase("one", () => ({ connected: 1 })),
    probeCase("object field", () => ({ connected: {} })),
    probeCase("marked unknown", () => ({ connected: true, unknown: true })),
    probeCase("null answer", () => null),
    probeCase("undefined answer", () => undefined),
    probeCase("string answer", () => "connected"),
    probeCase("throwing getter", () => ({
      get connected(): boolean { throw new Error("cannot read the answer"); },
    }), "rejects"),
    probeCase("thrown error", () => { throw new Error("check failed"); }, "rejects"),
    probeCase("timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError")), "rejects"),
    probeCase("no check", null, "undecided"),
  ])("registered probe: $name -6981", async ({ read, result }) => {
    const missing = result === "missing";
    const id = packageOf(read ? "apollo-connector" : "github-connector");
    const other = packageOf("linkedin-connector");
    const original = getConnectorReadinessProbe(id);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      if (read) registerConnectorReadinessProbe(id, (async () => read()) as ConnectorReadinessProbe);
      const { assertAgentRunReadyByPackage } = await separateStartCheck();
      const alone = await checkStart(assertAgentRunReadyByPackage, [id]);
      if (missing) expect(alone?.unconfiguredConnectors.map((c) => c.packageName)).toEqual([id]);
      else expect(alone).toBeNull();

      const together = await checkStart(assertAgentRunReadyByPackage, [id, other]);
      expect(together?.unconfiguredConnectors.map((c) => c.packageName)).toEqual(
        missing ? [id, other] : [other],
      );

      const direct = getConnectorReadinessProbe(id)(CTX);
      if (result === "rejects") await expect(direct).rejects.toBeDefined();
      else if (result === "unknown" || result === "undecided") await expect(direct).resolves.toEqual({ connected: false, [result]: true });
      else await expect(direct).resolves.toEqual({ connected: !missing });
    } finally {
      if (read) registerConnectorReadinessProbe(id, original);
      warn.mockRestore();
    }
  });

  // red-first-pin: built-in connector readiness probes a user who never saved a connection is refused -6981
  it("a user who never saved a connection is refused -6981", async () => {
    const { assertAgentRunReadyByPackage } = await separateStartCheck();
    vi.mocked(getPrimarySavedNangoConnections).mockReturnValueOnce({} as ReturnType<typeof getPrimarySavedNangoConnections>);
    const refusal = await checkStart(assertAgentRunReadyByPackage, [packageOf("linkedin-connector")]);
    expect(refusal?.unconfiguredConnectors.map((c) => c.packageName)).toEqual([packageOf("linkedin-connector")]);
  });

  const apollo = (answer: unknown) => ({ getApolloAPIStatus: () => answer });
  const schedules = (answer: unknown) => ({ getStoredGoogleAppointmentSchedules: () => answer });
  const appointments = "google-appointment-schedules-connector";

  // red-first-pin: built-in connector readiness probes module answer: 'status not_connected' -6981
  // red-first-pin: built-in connector readiness probes module answer: 'status incomplete' -6981
  // red-first-pin: built-in connector readiness probes module answer: 'empty schedules' -6981
  it.each([
    { name: "missing status", slug: "apollo-connector", mod: apollo({}) },
    { name: "null status result", slug: "apollo-connector", mod: apollo(null) },
    { name: "invalid status", slug: "apollo-connector", mod: apollo({ status: false }) },
    { name: "unknown status", slug: "apollo-connector", mod: apollo({ status: "unknown" }) },
    { name: "empty status", slug: "apollo-connector", mod: apollo({ status: "" }) },
    { name: "status not_connected", slug: "apollo-connector", mod: apollo({ status: "not_connected" }), missing: true },
    { name: "status incomplete", slug: "apollo-connector", mod: apollo({ status: "incomplete" }), missing: true },
    { name: "missing schedules", slug: appointments, mod: schedules({}) },
    { name: "null schedules result", slug: appointments, mod: schedules(null) },
    { name: "invalid count", slug: appointments, mod: schedules({ schedules: { length: "0" } }) },
    { name: "empty schedules", slug: appointments, mod: schedules({ schedules: [] }), missing: true },
  ])("module answer: $name -6981", async ({ slug, mod, missing }) => {
    const { assertAgentRunReadyByPackage } = await separateStartCheck();
    const id = packageOf(slug);
    const load = vi.mocked(loadConnectorModule);
    const original = load.getMockImplementation()!;
    load.mockResolvedValue(mod);
    try {
      const answer = await getConnectorReadinessProbe(id)(CTX);
      expect([answer.connected, answer.unknown]).toEqual([false, missing ? undefined : true]);
      const refusal = await checkStart(assertAgentRunReadyByPackage, [id]);
      if (missing) expect(refusal?.unconfiguredConnectors.map((c) => c.packageName)).toEqual([id]);
      else expect(refusal).toBeNull();
    } finally {
      load.mockImplementation(original);
    }
  });

  it.each([
    { name: "no field", answer: {} },
    { name: "null", answer: null },
    { name: "unreadable fields", answer: { status: 0, connected: 0 } },
  ])("every connector module of the loader above, answering $name, is unknown -6981", async ({ answer }) => {
    const { assertAgentRunReadyByPackage } = await separateStartCheck();
    const load = vi.mocked(loadConnectorModule);
    const original = load.getMockImplementation()!;
    let modules = 0;
    for (const { slug, packageId } of listConnectorRegistryEntries()) {
      const mod = await original(slug);
      if (!mod) continue;
      modules += 1;
      load.mockResolvedValue(Object.fromEntries(Object.keys(mod).map((name) => [name, () => answer])));
      try {
        const read = await getConnectorReadinessProbe(packageId)(CTX);
        expect([read.connected, read.unknown], slug).toEqual([false, true]);
        expect(await checkStart(assertAgentRunReadyByPackage, [packageId]), slug).toBeNull();
      } finally {
        load.mockImplementation(original);
      }
    }
    expect(modules).toBe(2);
  });

  // red-first-pin: built-in connector readiness probes start check: 'not connected' -6981
  // red-first-pin: built-in connector readiness probes start check: 'an empty list' -6981
  // Every answer or failure of a check, and what the start makes of it.
  it.each([
    { answer: "connected", needs: ["apollo-connector"], refused: [] },
    { answer: "not connected", needs: ["linkedin-connector"], refused: ["linkedin-connector"] },
    { answer: "an empty list", needs: ["wordpress-mcp-connector"], instances: [], refused: ["wordpress-mcp-connector"] },
    { answer: "unknown, its source is not there", needs: ["openai-connector"], refused: [] },
    { answer: "no check for the connector", needs: ["github-connector"], refused: [] },
    { answer: "an error", needs: ["wordpress-mcp-connector"], fails: () => new Error("store is down"), refused: [] },
    {
      answer: "an error with an unreadable message",
      needs: ["wordpress-mcp-connector"],
      fails: () => Object.defineProperty(new Error(), "message", {
        get() { throw new Error("cannot read the message"); },
      }),
      refused: [],
    },
    { answer: "a thrown value without a text", needs: ["wordpress-mcp-connector"], fails: () => Object.create(null) as object, refused: [] },
  ])("start check: $answer -6981", async ({ needs, refused, ...source }) => {
    const fails = "fails" in source ? source.fails : undefined;
    // Once for the start, once for the badge.
    if (fails) {
      failWordPress(fails());
      failWordPress(fails());
    }
    if ("instances" in source) {
      vi.mocked(resolveWordPressInstanceAdmin).mockReturnValueOnce({
        getAPISettings: () => ({ instances: [] }),
      } as unknown as ReturnType<typeof resolveWordPressInstanceAdmin>);
    }
    // The line of a failed check, as before.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { assertAgentRunReadyByPackage } = await separateStartCheck();
      const refusal = await checkStart(
        assertAgentRunReadyByPackage,
        needs.map(packageOf),
      );
      expect((refusal?.unconfiguredConnectors ?? []).map((c) => c.packageName)).toEqual(refused.map(packageOf));
      expect(warn).toHaveBeenCalledTimes(fails ? 1 : 0);
      if (fails) {
        expect(await resolveConnectorBadgeState(packageOf(needs[0]), CTX)).toEqual({ connected: false, unknown: true });
        expect(warn).toHaveBeenCalledTimes(2);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("the wordpress-assistant widget probe reflects generated credentials", async () => {
    // ask-6: this connector's OWN readiness is whether its widget credentials
    // (API key + webhook secret) have been generated — the one thing its Setup
    // tab controls. It seeds both the /connectors grid badge and the host
    // Connection status card on the Setup tab.
    const wp = getConnectorRegistryEntryBySlug("wordpress-assistant-connector");
    expect(wp).toBeDefined();
    const mocked = vi.mocked(resolveWordPressWidgetAuth);

    // credentials generated → connected
    mocked.mockResolvedValueOnce({
      read: () => ({ apiKey: "k", webhookSecret: "s", generatedAt: "t" }),
      generate: vi.fn(),
    });
    await expect(wp!.readinessProbe(CTX)).resolves.toEqual({ connected: true });

    // no credentials yet → not connected
    mocked.mockResolvedValueOnce({ read: () => null, generate: vi.fn() });
    await expect(wp!.readinessProbe(CTX)).resolves.toEqual({ connected: false });

    // connector not installed / no unique trusted owner (resolver null) → not known
    mocked.mockResolvedValueOnce(null);
    await expect(wp!.readinessProbe(CTX)).resolves.toEqual({ connected: false, unknown: true });
  });

  // cinatra#2073: WORKSPACE-scoped connectors resolve the grid badge from the
  // scope the connection actually lives in — an instance-global workspace row —
  // NOT the viewer's personal Nango scope. These behavioral cases pin AC1 (a
  // healthy workspace connection → Connected even when the viewer has no
  // personal connection row) and AC2 (no connection in any applicable scope →
  // Not connected).
  it("Twenty (workspace-scoped) is Connected from the workspace row, ignoring personal scope (AC1)", async () => {
    const twenty = getConnectorRegistryEntryBySlug("twenty-connector");
    expect(twenty).toBeDefined();
    const mocked = vi.mocked(getExternalMcpServerById);
    const row = (over: Record<string, unknown>) =>
      ({
        id: "twenty-workspace",
        scope: "workspace",
        enabled: true,
        nangoConnectionId: "twenty-workspace-conn",
        ...over,
      }) as unknown as ReturnType<typeof getExternalMcpServerById>;

    // Enabled + healthy instance-global WORKSPACE row → Connected, even for a
    // viewer whose PERSONAL scope holds no connection row (userId: null, and the
    // probe never reads userId at all).
    mocked.mockReturnValueOnce(row({}));
    await expect(twenty!.readinessProbe({ userId: null })).resolves.toEqual({ connected: true });

    // No workspace row → Not connected (AC2).
    mocked.mockReturnValueOnce(null);
    await expect(twenty!.readinessProbe(CTX)).resolves.toEqual({ connected: false });

    // A disabled workspace row → Not connected.
    mocked.mockReturnValueOnce(row({ enabled: false }));
    await expect(twenty!.readinessProbe(CTX)).resolves.toEqual({ connected: false });

    // FAIL-CLOSED (codex): a spoofed PERSONAL row squatting the fixed id must
    // NOT light the workspace badge, even when enabled + connection-bound.
    mocked.mockReturnValueOnce(row({ scope: "user", userId: "attacker" }));
    await expect(twenty!.readinessProbe({ userId: null })).resolves.toEqual({ connected: false });
  });

  it("Plane (workspace-scoped) is Connected from the connector-config row, ignoring personal scope (AC1/AC2)", async () => {
    const plane = getConnectorRegistryEntryBySlug("plane-connector");
    expect(plane).toBeDefined();
    const mocked = vi.mocked(readConnectorConfigFromDatabase);

    // A persisted instance-global connector-config row (the same signal the
    // Plane setup page reflects) → Connected regardless of the viewer's
    // personal scope.
    mocked.mockReturnValueOnce({ instanceId: "plane-workspace" });
    await expect(plane!.readinessProbe({ userId: null })).resolves.toEqual({ connected: true });

    // No configured Plane instance → Not connected (AC2).
    mocked.mockReturnValueOnce(null);
    await expect(plane!.readinessProbe(CTX)).resolves.toEqual({ connected: false });
  });

  it("every registry entry carries a manifest-resolved vendor + setup href", () => {
    for (const entry of listConnectorRegistryEntries()) {
      expect(entry.vendor.length).toBeGreaterThan(0);
      expect(entry.setupHref).toBe(`/connectors/${entry.vendor}/${entry.slug}/${entry.setupSubroute}`);
    }
  });
});
