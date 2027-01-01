// cinatra#5317, step 1 — the boot road: every built-in connector gets its install
// record at boot, also on the production (required) set, and the connection
// fields its own manifest declares (the generated map, the bytes the image
// ships) are stamped on that record where the access declaration is stamped.
// Drift-gated; a failure is loud and keeps the anchor. Every package is made up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InstalledExtension } from "@cinatra-ai/extensions/canonical-types";

const readInstalledExtensionsByPackageName = vi.fn();
const installExtensionManifest = vi.fn();
const sourceSwitchExtension = vi.fn();
const recordExtensionAccessDeclaration = vi.fn();
const recordExtensionConnectorConnectionDeclaration = vi.fn();
const readBundledFleet = vi.fn(() => "required");

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: (...a: unknown[]) => readInstalledExtensionsByPackageName(...a),
}));
vi.mock("@cinatra-ai/extensions/lifecycle-primitive", () => ({
  installExtensionManifest: (...a: unknown[]) => installExtensionManifest(...a),
  sourceSwitchExtension: (...a: unknown[]) => sourceSwitchExtension(...a),
  followSourceVersion: vi.fn(async () => ({})),
  recordExtensionAccessDeclaration: (...a: unknown[]) => recordExtensionAccessDeclaration(...a),
  recordExtensionConnectorConnectionDeclaration: (...a: unknown[]) =>
    recordExtensionConnectorConnectionDeclaration(...a),
}));
vi.mock("@cinatra-ai/extensions/required-in-prod", () => ({ isPackageRequiredInProd: () => false }));
vi.mock("@/lib/bundled-digests", () => ({ readRecordedBundledDigests: () => new Map() }));
vi.mock("@/lib/bundled-fleet", () => ({
  BUNDLED_FLEET_REQUIRED: "required",
  BUNDLED_FLEET_DEV: "dev",
  readBundledFleet: () => readBundledFleet(),
}));

const SERVER_ENTRY = "@made-up/server-entry-connector";
const UI_ONLY = "@made-up/ui-only-connector";
const QUIET = "@made-up/quiet-connector";
const AGENT = "@made-up/writer-agent";
const ACCESS = { formatVersion: 1, access: { scope: { default: "workspace" } } };
const record = (packageName: string, kind: string, serverEntry: string | null) => ({
  packageName,
  kind,
  version: "0.1.0",
  serverEntry,
  requestedHostPorts: [],
  sdkAbiRange: null,
  accessConfig: kind === "connector" ? ACCESS : undefined,
  dependencies: [],
});
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_RECORDS: [
    record("@made-up/server-entry-connector", "connector", "./register"),
    record("@made-up/ui-only-connector", "connector", null),
    record("@made-up/quiet-connector", "connector", null),
    record("@made-up/writer-agent", "agent", null),
  ],
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: {
    "@made-up/server-entry-connector": { mcpPrimitivePrefixes: ["server_"] },
    "@made-up/ui-only-connector": { mcpPrimitivePrefixes: [], connectionConfigurationOnly: true },
  },
  GENERATED_EXTENSION_SERVER_ENTRIES: {},
}));

const row = (packageName: string, over: Partial<InstalledExtension> = {}): InstalledExtension =>
  ({
    id: `row-${packageName}`,
    packageName,
    ownerLevel: "platform",
    ownerId: null,
    organizationId: null,
    kind: "connector",
    status: "active",
    source: { type: "local", path: `connector:${packageName}`, resolvedCommitOrTreeHash: "x" },
    requiredInProd: false,
    dependencies: [],
    manifestHash: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  }) as InstalledExtension;

async function runSeeder() {
  const { ensureStaticBundleLifecycleAnchors } = await import("@/lib/static-bundle-lifecycle");
  return ensureStaticBundleLifecycleAnchors();
}
const anchored = () => installExtensionManifest.mock.calls.map((c) => (c[0] as { packageName: string }).packageName).sort();
const stamped = () =>
  Object.fromEntries(recordExtensionConnectorConnectionDeclaration.mock.calls.map((c) => [c[0], c[1]]));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CINATRA_RUNTIME_MODE", "production");
  readBundledFleet.mockReturnValue("required");
  readInstalledExtensionsByPackageName.mockResolvedValue([]);
  installExtensionManifest.mockImplementation(async (r: { packageName: string; id: string }) => row(r.packageName, { id: r.id }));
  sourceSwitchExtension.mockImplementation(async (id: string) => row("x", { id }));
  recordExtensionAccessDeclaration.mockResolvedValue(row("x"));
  recordExtensionConnectorConnectionDeclaration.mockResolvedValue(row("x"));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the boot road of the declared connection fields (cinatra#5317)", () => {
  it("on the production set every built-in connector gets its install record, another kind does not", async () => {
    const result = await runSeeder();
    expect(anchored()).toEqual([QUIET, SERVER_ENTRY, UI_ONLY].sort());
    expect(anchored()).not.toContain(AGENT);
    expect(result.failed).toEqual([]);
  });

  it("each seeded connector record is stamped with what its manifest declares, null when it declares none", async () => {
    const result = await runSeeder();
    const byPackage = Object.fromEntries(
      installExtensionManifest.mock.calls.map((c) => [(c[0] as { id: string }).id, (c[0] as { packageName: string }).packageName]),
    );
    const stampedByPackage = Object.fromEntries(Object.entries(stamped()).map(([id, d]) => [byPackage[id], d]));
    expect(stampedByPackage).toEqual({
      [SERVER_ENTRY]: { mcpPrimitivePrefixes: ["server_"] },
      [UI_ONLY]: { mcpPrimitivePrefixes: [], connectionConfigurationOnly: true },
    });
    expect((result as { connectionDeclarationFailed?: string[] }).connectionDeclarationFailed).toEqual([]);
    const call = recordExtensionConnectorConnectionDeclaration.mock.calls[0];
    expect((call[2] as { actor: { source: string } }).actor.source).toBe("static-bundle-lifecycle");
  });

  it("a live record that already holds the declaration is not written again; a drifted one is", async () => {
    const { staticBundleAnchorSource } = await import("@cinatra-ai/extensions/static-bundle-anchor");
    readInstalledExtensionsByPackageName.mockImplementation(async (name: string) => {
      if (name === SERVER_ENTRY) {
        return [row(name, { source: staticBundleAnchorSource(name, "0.1.0"), connectorConnectionDeclaration: { mcpPrimitivePrefixes: ["server_"] } } as Partial<InstalledExtension>)];
      }
      if (name === UI_ONLY) {
        return [row(name, { source: staticBundleAnchorSource(name, "0.1.0"), connectorConnectionDeclaration: { mcpPrimitivePrefixes: ["stale_"] } } as Partial<InstalledExtension>)];
      }
      return [];
    });
    await runSeeder();
    expect(stamped()).toEqual({ [`row-${UI_ONLY}`]: { mcpPrimitivePrefixes: [], connectionConfigurationOnly: true } });
  });

  it("a record whose stored declaration differs only in the order of its keys is not written again", async () => {
    const { staticBundleAnchorSource } = await import("@cinatra-ai/extensions/static-bundle-anchor");
    readInstalledExtensionsByPackageName.mockImplementation(async (name: string) =>
      name === UI_ONLY
        ? [row(name, { source: staticBundleAnchorSource(name, "0.1.0"), connectorConnectionDeclaration: { connectionConfigurationOnly: true, mcpPrimitivePrefixes: [] } } as Partial<InstalledExtension>)]
        : [],
    );
    await runSeeder();
    expect(Object.keys(stamped())).not.toContain(`row-${UI_ONLY}`);
  });

  it("a stamp that fails is reported and the record stays anchored", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    recordExtensionConnectorConnectionDeclaration.mockRejectedValue(new Error("db down"));
    const result = await runSeeder();
    expect((result as { connectionDeclarationFailed?: string[] }).connectionDeclarationFailed?.sort()).toEqual(
      [SERVER_ENTRY, UI_ONLY].sort(),
    );
    expect(result.failed).toEqual([]);
    expect(result.seededLive.sort()).toEqual([QUIET, SERVER_ENTRY, UI_ONLY].sort());
    errorSpy.mockRestore();
  });
});
