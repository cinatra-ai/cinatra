// Static-bundle lifecycle seeding (the manifest-completeness half of the
// static-bundle lifecycle-correctness contract). The seeder ensures ONE platform-scoped
// ANCHOR row per bundled serverEntry package so the loader's strict allow-list
// can read "no row" as retirement — and it must NEVER resurrect an operator's
// archive/uninstall decision.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import type { InstalledExtension } from "@cinatra-ai/extensions/canonical-types";

const readInstalledExtensionsByPackageName = vi.fn();
const installExtensionManifest = vi.fn();
const sourceSwitchExtension = vi.fn();
const recordExtensionAccessDeclaration = vi.fn();
const isPackageRequiredInProd = vi.fn<(pkg: string) => boolean>(() => false);
const listInstalledExtensions = vi.fn<() => Promise<InstalledExtension[]>>();

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: (...args: unknown[]) =>
    readInstalledExtensionsByPackageName(...args),
  listInstalledExtensions: () => listInstalledExtensions(),
}));
vi.mock("@cinatra-ai/extensions/lifecycle-primitive", () => ({
  installExtensionManifest: (...args: unknown[]) => installExtensionManifest(...args),
  sourceSwitchExtension: (...args: unknown[]) => sourceSwitchExtension(...args),
  // cinatra#951: the access-declaration cache writer (drift-gated per record).
  recordExtensionAccessDeclaration: (...args: unknown[]) =>
    recordExtensionAccessDeclaration(...args),

  recordExtensionConnectorConnectionDeclaration: async () => ({}),
}));
vi.mock("@cinatra-ai/extensions/required-in-prod", () => ({
  isPackageRequiredInProd: (pkg: string) => isPackageRequiredInProd(pkg),
}));
// Image-recorded bundled digests (cinatra#795). Default: empty map — the dev
// boot shape; every pre-#795 case below is digest-free and unchanged by it.
const readRecordedBundledDigests = vi.fn<() => Map<string, { version: string; kind: string | null; digest: string }>>(
  () => new Map(),
);
vi.mock("@/lib/bundled-digests", () => ({
  readRecordedBundledDigests: () => readRecordedBundledDigests(),
}));
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_RECORDS: [
    {
      packageName: "@cinatra-ai/bundled-connector",
      kind: "connector",
      version: "0.1.0",
      serverEntry: "./register",
      requestedHostPorts: [],
      sdkAbiRange: null,
      // cinatra#955: bundled connectors SHIP cinatra/config.json — the raw
      // pass-through is the normal case; its absence is a refusal (tested below).
      accessConfig: { formatVersion: 1, access: { scope: { default: "workspace" } } },
      dependencies: [
        {
          packageName: "@cinatra-ai/dep-connector",
          kind: "connector",
          edgeType: "runtime",
          versionConstraint: { kind: "semver-range", range: "*" },
          requirement: "required",
        },
      ],
    },
    {
      packageName: "@cinatra-ai/ui-only-ext",
      // Another kind than connector: since cinatra#5317 every bundled connector
      // is anchored at boot, so this record stands for the serverEntry-less kind.
      kind: "skill",
      version: "0.1.0",
      serverEntry: null, // not activation-relevant → seeded ONLY when required-in-prod
      requestedHostPorts: [],
      sdkAbiRange: null,
      dependencies: [],
    },
  ],
  GENERATED_EXTENSION_SERVER_ENTRIES: {},
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: {},
}));

// The real anchor helpers (pure) — the seeder and the assertions below must
// agree on the provenance shape, so we deliberately do NOT mock them.
import {
  isStaticBundleAnchorSource,
  staticBundleAnchorSource,
} from "@cinatra-ai/extensions/static-bundle-anchor";

const row = (over: Partial<InstalledExtension>): InstalledExtension => ({
  id: "iext_x",
  packageName: "@cinatra-ai/bundled-connector",
  ownerLevel: "organization",
  ownerId: "org-1",
  organizationId: "org-1",
  kind: "connector",
  status: "active",
  source: { type: "local", path: "connector:@cinatra-ai/bundled-connector", resolvedCommitOrTreeHash: "dev-fixture" },
  requiredInProd: false,
  dependencies: [],
  manifestHash: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...over,
});

/** The dependencies the image states for the bundled connector. */
const imageDependencies: InstalledExtension["dependencies"] = [
  {
    packageName: "@cinatra-ai/dep-connector",
    kind: "connector",
    edgeType: "runtime",
    versionConstraint: { kind: "semver-range", range: "*" },
    requirement: "required",
  },
];

const dependencyRow = (status: InstalledExtension["status"]): InstalledExtension =>
  row({ id: "iext_dep", packageName: "@cinatra-ai/dep-connector", ownerLevel: "platform", ownerId: null, organizationId: null, status });

const anchorRow = (status: InstalledExtension["status"]): InstalledExtension =>
  row({
    id: "iext_anchor",
    ownerLevel: "platform",
    ownerId: null,
    organizationId: null,
    status,
    source: staticBundleAnchorSource("@cinatra-ai/bundled-connector", "0.1.0"),
    dependencies: imageDependencies,
  });

/** A platform-scoped row that is NOT the anchor (e.g. a dispatcher install
 *  done without an active org) — it occupies the unique platform identity
 *  slot, so the seeder must ADOPT it instead of inserting a second row. */
const platformNonAnchorRow = (status: InstalledExtension["status"]): InstalledExtension =>
  row({
    id: "iext_platform",
    ownerLevel: "platform",
    ownerId: null,
    organizationId: null,
    status,
    source: {
      type: "verdaccio",
      registryUrl: "http://localhost:4873",
      packageName: "@cinatra-ai/bundled-connector",
      version: "0.1.0",
      integrity: "sha512-x",
    },
  });

async function runSeeder() {
  const { ensureStaticBundleLifecycleAnchors } = await import("@/lib/static-bundle-lifecycle");
  return ensureStaticBundleLifecycleAnchors();
}

describe("ensureStaticBundleLifecycleAnchors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("CINATRA_RUNTIME_MODE", "development");
    installExtensionManifest.mockImplementation(async (r: Record<string, unknown>) => ({
      ...row({}),
      ...r,
    }));
    sourceSwitchExtension.mockImplementation(async (id: string) => row({ id }));
    // The dependency the image declares is installed and live.
    listInstalledExtensions.mockResolvedValue([dependencyRow("active")]);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("fresh DB (no rows) → seeds a LIVE platform anchor through the canonical primitive", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([]);
    const result = await runSeeder();
    expect(result.seededLive).toEqual(["@cinatra-ai/bundled-connector"]);
    expect(result.seededArchived).toEqual([]);
    expect(installExtensionManifest).toHaveBeenCalledTimes(1); // ui-only-ext NOT seeded
    const arg = installExtensionManifest.mock.calls[0][0];
    expect(arg.ownerLevel).toBe("platform");
    expect(arg.status).toBe("active");
    expect(isStaticBundleAnchorSource(arg.source)).toBe(true);
    expect(sourceSwitchExtension).not.toHaveBeenCalled();
  });

  /** What each switch wrote: the row, the new source and the dependencies, of the same call. */
  const switched = () => sourceSwitchExtension.mock.calls.map((call) => [call[0], call[1], call[2].dependencies]);
  const imageSource = staticBundleAnchorSource("@cinatra-ai/bundled-connector", "0.1.0");

  it("LIVE anchor whose dependencies are behind the image → they change with the provenance", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([{ ...anchorRow("active"), dependencies: [] }]);
    await runSeeder();
    expect(switched()).toEqual([["iext_anchor", imageSource, imageDependencies]]);
  });

  it("an image upgrade writes provenance and dependencies in one call", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([
      {
        ...anchorRow("active"),
        dependencies: [],
        source: staticBundleAnchorSource("@cinatra-ai/bundled-connector", "0.0.9"),
      },
    ]);
    await runSeeder();
    expect(switched()).toEqual([["iext_anchor", imageSource, imageDependencies]]);
  });

  describe("a new required dependency that is not live", () => {
    const stale = () => ({ ...anchorRow("active"), dependencies: [] });

    it.each([
      ["archived", [dependencyRow("archived")]],
      ["missing", []],
    ])("leaves an optional package as it is when the dependency is %s", async (_name, dependency) => {
      vi.spyOn(console, "error").mockImplementationOnce(() => {});
      readInstalledExtensionsByPackageName.mockResolvedValue([stale()]);
      listInstalledExtensions.mockResolvedValue([stale(), ...dependency]);
      const result = await runSeeder();
      expect(sourceSwitchExtension).not.toHaveBeenCalled();
      expect(result.refreshFailed).toEqual(["@cinatra-ai/bundled-connector"]);
      // The start's closure check finds nothing broken on the records as they stayed.
      const { findBrokenClosures } = await import("@cinatra-ai/extensions/dependency-closure");
      expect(findBrokenClosures([stale(), ...dependency])).toEqual([]);
    });

    it("is written for a package required in production, which the closure check then reports", async () => {
      isPackageRequiredInProd.mockImplementation((name) => name === "@cinatra-ai/bundled-connector");
      readInstalledExtensionsByPackageName.mockResolvedValue([stale()]);
      listInstalledExtensions.mockResolvedValue([stale(), dependencyRow("archived")]);
      await runSeeder();
      expect(sourceSwitchExtension).toHaveBeenCalledTimes(1);
      isPackageRequiredInProd.mockImplementation(() => false);
    });

    it("leaves an adopted live platform row as it is too", async () => {
      vi.spyOn(console, "error").mockImplementationOnce(() => {});
      readInstalledExtensionsByPackageName.mockResolvedValue([platformNonAnchorRow("active")]);
      listInstalledExtensions.mockResolvedValue([platformNonAnchorRow("active"), dependencyRow("archived")]);
      await runSeeder();
      expect(sourceSwitchExtension).not.toHaveBeenCalled();
    });
  });

  it("an upgrade moves the version with the source, for a live row only", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([
      { ...anchorRow("active"), source: staticBundleAnchorSource("@cinatra-ai/bundled-connector", "0.0.9") },
    ]);
    await runSeeder();
    expect(sourceSwitchExtension.mock.calls[0]![2]).toMatchObject({ version: "0.1.0", liveOnly: true });
  });

  it("an adopted live platform row takes the image dependencies with its new provenance", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([platformNonAnchorRow("active")]);
    await runSeeder();
    expect(switched()).toEqual([["iext_platform", imageSource, imageDependencies]]);
  });

  it("an adopted archived platform row keeps the dependencies it was retired with", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([platformNonAnchorRow("archived")]);
    await runSeeder();
    expect(sourceSwitchExtension).toHaveBeenCalledTimes(1);
    expect(sourceSwitchExtension.mock.calls[0]![2]).not.toHaveProperty("dependencies");
  });

  it("ARCHIVED anchor with other dependencies → never rewritten", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([{ ...anchorRow("archived"), dependencies: [] }]);
    await runSeeder();
    expect(sourceSwitchExtension).not.toHaveBeenCalled();
  });

  it("anchor already exists (live) → no write", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([
      // A field of the edge that the image does not declare is no difference.
      { ...anchorRow("active"), dependencies: imageDependencies.map((d) => ({ ...d, resolvedInstallId: null })) },
    ]);
    const result = await runSeeder();
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(sourceSwitchExtension).not.toHaveBeenCalled();
    expect(result.seededLive).toEqual([]);
  });

  it("ARCHIVED anchor (uninstall tombstone) → never re-seeded, never resurrected", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([anchorRow("archived")]);
    const result = await runSeeder();
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(sourceSwitchExtension).not.toHaveBeenCalled();
    expect(result.seededLive).toEqual([]);
    expect(result.seededArchived).toEqual([]);
  });

  it("pre-existing LIVE platform non-anchor row → ADOPTED via source switch (no second platform row)", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([platformNonAnchorRow("active")]);
    const result = await runSeeder();
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(sourceSwitchExtension).toHaveBeenCalledTimes(1);
    const [id, newSource] = sourceSwitchExtension.mock.calls[0];
    expect(id).toBe("iext_platform");
    expect(isStaticBundleAnchorSource(newSource)).toBe(true);
    expect(result.seededLive).toEqual(["@cinatra-ai/bundled-connector"]);
  });

  it("pre-existing ARCHIVED platform non-anchor row → adopted with status PRESERVED (no resurrection)", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([platformNonAnchorRow("archived")]);
    const result = await runSeeder();
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(sourceSwitchExtension).toHaveBeenCalledTimes(1); // status-preserving provenance switch
    expect(result.seededArchived).toEqual(["@cinatra-ai/bundled-connector"]);
    expect(result.seededLive).toEqual([]);
  });

  it("LEGACY stringly `static-bundle:` platform anchor row → idempotently REWRITTEN to the typed source (cinatra#792 cutover)", async () => {
    // Clean cutover, no legacy-row reader shims: the retired encoding no longer
    // matches isStaticBundleAnchorSource, so the platform-row ADOPTION branch
    // source-switches it to the typed `type:"bundled"` shape (status preserved).
    const legacyAnchor = row({
      id: "iext_legacy",
      ownerLevel: "platform",
      ownerId: null,
      organizationId: null,
      status: "active",
      source: {
        type: "local",
        path: "static-bundle:@cinatra-ai/bundled-connector",
        resolvedCommitOrTreeHash: "bundled@0.1.0",
      },
    });
    readInstalledExtensionsByPackageName.mockResolvedValue([legacyAnchor]);
    const result = await runSeeder();
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(sourceSwitchExtension).toHaveBeenCalledTimes(1);
    const [id, newSource] = sourceSwitchExtension.mock.calls[0];
    expect(id).toBe("iext_legacy");
    expect(newSource).toEqual({
      type: "bundled",
      packageName: "@cinatra-ai/bundled-connector",
      version: "0.1.0",
    });
    expect(result.seededLive).toEqual(["@cinatra-ai/bundled-connector"]);
  });

  it("LEGACY stringly anchor TOMBSTONE (archived) → rewritten typed with status PRESERVED", async () => {
    const legacyTombstone = row({
      id: "iext_legacy_tomb",
      ownerLevel: "platform",
      ownerId: null,
      organizationId: null,
      status: "archived",
      source: {
        type: "local",
        path: "static-bundle:@cinatra-ai/bundled-connector",
        resolvedCommitOrTreeHash: "bundled@0.1.0",
      },
    });
    readInstalledExtensionsByPackageName.mockResolvedValue([legacyTombstone]);
    const result = await runSeeder();
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(sourceSwitchExtension).toHaveBeenCalledTimes(1);
    expect(result.seededArchived).toEqual(["@cinatra-ai/bundled-connector"]);
    expect(result.seededLive).toEqual([]);
  });

  it("live org rows but no platform row → seeds a live anchor (matches effective state)", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([row({ status: "active" })]);
    const result = await runSeeder();
    expect(result.seededLive).toEqual(["@cinatra-ai/bundled-connector"]);
    const arg = installExtensionManifest.mock.calls[0][0];
    expect(arg.status).toBe("active");
  });

  it("org rows exist but NONE live (legacy retired) → anchor is created DIRECTLY archived (no live window)", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([row({ status: "archived" })]);
    const result = await runSeeder();
    expect(result.seededArchived).toEqual(["@cinatra-ai/bundled-connector"]);
    expect(result.seededLive).toEqual([]);
    expect(installExtensionManifest).toHaveBeenCalledTimes(1);
    const arg = installExtensionManifest.mock.calls[0][0];
    expect(arg.status).toBe("archived"); // tombstone seed — never transitions through live
    expect(isStaticBundleAnchorSource(arg.source)).toBe(true);
  });

  it("legacy retired + required-in-prod → still anchored ARCHIVED (retired state preserved, loud warn)", async () => {
    vi.stubEnv("CINATRA_RUNTIME_MODE", "production");
    isPackageRequiredInProd.mockImplementation((pkg) => pkg === "@cinatra-ai/bundled-connector");
    readInstalledExtensionsByPackageName.mockResolvedValue([row({ status: "archived" })]);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await runSeeder();
    expect(result.seededArchived).toEqual(["@cinatra-ai/bundled-connector"]);
    const arg = installExtensionManifest.mock.calls[0][0];
    expect(arg.status).toBe("archived");
    expect(arg.requiredInProd).toBe(true);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("insert race: install throws but a re-read finds the anchor → benign, not a failure", async () => {
    readInstalledExtensionsByPackageName
      .mockResolvedValueOnce([]) // initial read: no anchor
      .mockResolvedValueOnce([anchorRow("active")]); // re-read after the race
    installExtensionManifest.mockRejectedValueOnce(new Error("duplicate key"));
    const result = await runSeeder();
    expect(result.failed).toEqual([]);
    expect(result.seededLive).toEqual([]);
  });

  it("persistent install failure → reported in failed[] and logged, boot continues", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([]);
    installExtensionManifest.mockRejectedValueOnce(new Error("provenance invalid"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runSeeder();
    expect(result.failed).toEqual(["@cinatra-ai/bundled-connector"]);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("required-in-prod package WITHOUT a serverEntry → seeded (the closure boot gate's premise)", async () => {
    // The prod acquisition path materializes source but inserts no rows, and
    // the extension-closure boot gate fails a prod boot closed when a required
    // package has no live row — so the seeder must anchor the FULL bundled
    // required set, not just the serverEntry half.
    isPackageRequiredInProd.mockImplementation((pkg) => pkg === "@cinatra-ai/ui-only-ext");
    readInstalledExtensionsByPackageName.mockResolvedValue([]);
    const result = await runSeeder();
    expect(result.seededLive).toEqual([
      "@cinatra-ai/bundled-connector",
      "@cinatra-ai/ui-only-ext",
    ]);
    expect(installExtensionManifest).toHaveBeenCalledTimes(2);
    const uiOnlyArg = installExtensionManifest.mock.calls.find(
      (c) => (c[0] as { packageName: string }).packageName === "@cinatra-ai/ui-only-ext",
    )?.[0] as Record<string, unknown>;
    expect(uiOnlyArg).toBeDefined();
    expect(uiOnlyArg.ownerLevel).toBe("platform");
    expect(uiOnlyArg.requiredInProd).toBe(true);
    expect(isStaticBundleAnchorSource(uiOnlyArg.source as never)).toBe(true);
  });

  it("anchor rows carry the generated manifest's dependency edges (closure scan is not vacuous)", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([]);
    await runSeeder();
    const arg = installExtensionManifest.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.packageName).toBe("@cinatra-ai/bundled-connector");
    expect(arg.dependencies).toEqual([
      {
        packageName: "@cinatra-ai/dep-connector",
        kind: "connector",
        edgeType: "runtime",
        versionConstraint: { kind: "semver-range", range: "*" },
        requirement: "required",
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// cinatra#795 — image-recorded digest stamping + live-anchor provenance refresh
// ---------------------------------------------------------------------------
describe("ensureStaticBundleLifecycleAnchors — bundled digest identity (cinatra#795)", () => {
  const PKG = "@cinatra-ai/bundled-connector";
  const DIGEST = "ab".repeat(64);
  const NEW_DIGEST = "cd".repeat(64);

  const recorded = (over: Partial<{ version: string; kind: string | null; digest: string }> = {}) =>
    new Map([[PKG, { version: "0.1.0", kind: "connector" as string | null, digest: DIGEST, ...over }]]);

  /** A live typed anchor row with explicit source fields. */
  const typedAnchor = (
    source: { version: string; digest?: string },
    status: InstalledExtension["status"] = "active",
  ): InstalledExtension =>
    row({
      id: "iext_anchor",
      ownerLevel: "platform",
      ownerId: null,
      organizationId: null,
      status,
      source: { type: "bundled", packageName: PKG, ...source },
      dependencies: imageDependencies,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("CINATRA_RUNTIME_MODE", "development");
    // clearAllMocks keeps implementations — reset the required-in-prod
    // predicate explicitly (an earlier describe re-implements it).
    isPackageRequiredInProd.mockImplementation(() => false);
    readRecordedBundledDigests.mockReturnValue(new Map());
    installExtensionManifest.mockImplementation(async (r: Record<string, unknown>) => ({
      ...row({}),
      ...r,
    }));
    sourceSwitchExtension.mockImplementation(async (id: string) => row({ id }));
    // The dependency the image declares is installed and live.
    listInstalledExtensions.mockResolvedValue([dependencyRow("active")]);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("fresh seed carries the recorded digest (version + kind matched)", async () => {
    readRecordedBundledDigests.mockReturnValue(recorded());
    readInstalledExtensionsByPackageName.mockResolvedValue([]);
    const result = await runSeeder();
    expect(result.seededLive).toEqual([PKG]);
    const arg = installExtensionManifest.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.source).toEqual({ type: "bundled", packageName: PKG, version: "0.1.0", digest: DIGEST });
  });

  it("recorded VERSION mismatch → seeded WITHOUT a digest (warn; never a false identity claim)", async () => {
    readRecordedBundledDigests.mockReturnValue(recorded({ version: "0.0.9" }));
    readInstalledExtensionsByPackageName.mockResolvedValue([]);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runSeeder();
    const arg = installExtensionManifest.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.source).toEqual({ type: "bundled", packageName: PKG, version: "0.1.0" });
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("recorded KIND mismatch → seeded WITHOUT a digest", async () => {
    readRecordedBundledDigests.mockReturnValue(recorded({ kind: "skill" }));
    readInstalledExtensionsByPackageName.mockResolvedValue([]);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runSeeder();
    const arg = installExtensionManifest.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.source).toEqual({ type: "bundled", packageName: PKG, version: "0.1.0" });
    warnSpy.mockRestore();
  });

  it("platform-row ADOPTION carries the digest", async () => {
    readRecordedBundledDigests.mockReturnValue(recorded());
    readInstalledExtensionsByPackageName.mockResolvedValue([platformNonAnchorRow("active")]);
    const result = await runSeeder();
    expect(result.seededLive).toEqual([PKG]);
    const [, newSource] = sourceSwitchExtension.mock.calls[0];
    expect(newSource).toEqual({ type: "bundled", packageName: PKG, version: "0.1.0", digest: DIGEST });
  });

  it("LIVE anchor with VERSION drift → provenance refreshed (new version + digest), status untouched", async () => {
    readRecordedBundledDigests.mockReturnValue(recorded());
    readInstalledExtensionsByPackageName.mockResolvedValue([
      typedAnchor({ version: "0.0.9", digest: NEW_DIGEST }),
    ]);
    const result = await runSeeder();
    expect(result.refreshed).toEqual([PKG]);
    expect(result.seededLive).toEqual([]);
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(sourceSwitchExtension).toHaveBeenCalledTimes(1);
    const [id, newSource] = sourceSwitchExtension.mock.calls[0];
    expect(id).toBe("iext_anchor");
    expect(newSource).toEqual({ type: "bundled", packageName: PKG, version: "0.1.0", digest: DIGEST });
  });

  it("LIVE anchor, version bump but NO matching recorded digest → stale digest DROPPED", async () => {
    readRecordedBundledDigests.mockReturnValue(new Map()); // dev boot / no record
    readInstalledExtensionsByPackageName.mockResolvedValue([
      typedAnchor({ version: "0.0.9", digest: NEW_DIGEST }),
    ]);
    const result = await runSeeder();
    expect(result.refreshed).toEqual([PKG]);
    const [, newSource] = sourceSwitchExtension.mock.calls[0];
    expect(newSource).toEqual({ type: "bundled", packageName: PKG, version: "0.1.0" });
  });

  it("LIVE anchor, same version, digest newly recorded → refresh ADDS the digest", async () => {
    readRecordedBundledDigests.mockReturnValue(recorded());
    readInstalledExtensionsByPackageName.mockResolvedValue([typedAnchor({ version: "0.1.0" })]);
    const result = await runSeeder();
    expect(result.refreshed).toEqual([PKG]);
    const [, newSource] = sourceSwitchExtension.mock.calls[0];
    expect(newSource).toEqual({ type: "bundled", packageName: PKG, version: "0.1.0", digest: DIGEST });
  });

  it("LIVE anchor already identical (version + digest) → no write (no per-boot churn)", async () => {
    readRecordedBundledDigests.mockReturnValue(recorded());
    readInstalledExtensionsByPackageName.mockResolvedValue([
      typedAnchor({ version: "0.1.0", digest: DIGEST }),
    ]);
    const result = await runSeeder();
    expect(sourceSwitchExtension).not.toHaveBeenCalled();
    expect(result.refreshed).toEqual([]);
  });

  it("LIVE anchor with a digest, same version, NO recorded digest (dev boot) → digest never stripped", async () => {
    readRecordedBundledDigests.mockReturnValue(new Map());
    readInstalledExtensionsByPackageName.mockResolvedValue([
      typedAnchor({ version: "0.1.0", digest: DIGEST }),
    ]);
    const result = await runSeeder();
    expect(sourceSwitchExtension).not.toHaveBeenCalled();
    expect(result.refreshed).toEqual([]);
  });

  it("ARCHIVED anchor tombstone with drift → NEVER rewritten (historical retirement record)", async () => {
    readRecordedBundledDigests.mockReturnValue(recorded());
    readInstalledExtensionsByPackageName.mockResolvedValue([
      typedAnchor({ version: "0.0.9" }, "archived"),
    ]);
    const result = await runSeeder();
    expect(sourceSwitchExtension).not.toHaveBeenCalled();
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(result.refreshed).toEqual([]);
    expect(result.seededArchived).toEqual([]);
  });

  it("refresh failure → refreshFailed[] (NOT failed[], NOT swallowed as an insert race)", async () => {
    readRecordedBundledDigests.mockReturnValue(recorded());
    readInstalledExtensionsByPackageName.mockResolvedValue([typedAnchor({ version: "0.0.9" })]);
    sourceSwitchExtension.mockRejectedValueOnce(new Error("db down"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runSeeder();
    expect(result.refreshFailed).toEqual([PKG]);
    expect(result.failed).toEqual([]);
    expect(result.refreshed).toEqual([]);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});


// ---------------------------------------------------------------------------
// cinatra#951 — connector access-declaration caching at boot registration.
// The seeder resolves each connector record's raw `accessConfig` through the
// SDK validator and caches the outcome on the registration record via
// recordExtensionAccessDeclaration — drift-gated (no per-boot write churn),
// loud + anchor-preserving on failure. Since cinatra#955 a record WITHOUT an
// accessConfig pass-through REFUSES (accessDeclarationFailed) instead of
// resolving an absence default.
// ---------------------------------------------------------------------------
describe("ensureStaticBundleLifecycleAnchors — access-declaration caching (cinatra#951)", () => {
  const PKG = "@cinatra-ai/bundled-connector";
  const DECLARED_RESOLVED = { formatVersion: 1, mode: "default", scope: "workspace", source: "declared" };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("CINATRA_RUNTIME_MODE", "development");
    installExtensionManifest.mockImplementation(async (r: Record<string, unknown>) => ({
      ...row({}),
      ...r,
    }));
    sourceSwitchExtension.mockImplementation(async (id: string) => row({ id }));
    // The dependency the image declares is installed and live.
    listInstalledExtensions.mockResolvedValue([dependencyRow("active")]);
    recordExtensionAccessDeclaration.mockResolvedValue(row({}));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("fresh seed caches the DECLARED declaration from the record's accessConfig pass-through", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([]);
    const result = await runSeeder();
    expect(result.accessDeclarationFailed).toEqual([]);
    const call = recordExtensionAccessDeclaration.mock.calls.find((c) => c[1] !== null);
    expect(call).toBeTruthy();
    expect(call![1]).toEqual(DECLARED_RESOLVED);
    expect((call![2] as { actor: { source: string } }).actor.source).toBe("static-bundle-lifecycle");
  });

  it("LIVE anchor whose cached declaration already matches → NO write (drift-gated)", async () => {
    const anchored = {
      ...anchorRow("active"),
      accessDeclaration: DECLARED_RESOLVED,
    } as InstalledExtension;
    readInstalledExtensionsByPackageName.mockResolvedValue([anchored]);
    await runSeeder();
    expect(recordExtensionAccessDeclaration).not.toHaveBeenCalled();
  });

  it("LIVE anchor with a DRIFTED cached declaration → re-cached to the declared value", async () => {
    const anchored = {
      ...anchorRow("active"),
      accessDeclaration: { formatVersion: 1, mode: "default", scope: "user", source: "declared" },
    } as InstalledExtension;
    readInstalledExtensionsByPackageName.mockResolvedValue([anchored]);
    await runSeeder();
    expect(recordExtensionAccessDeclaration).toHaveBeenCalledWith(
      "iext_anchor",
      DECLARED_RESOLVED,
      expect.anything(),
    );
  });

  it("a record WITHOUT accessConfig REFUSES (cinatra#955): accessDeclarationFailed, cache untouched, anchor preserved", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Strip the fixture's shipped accessConfig for THIS test only (the mocked
    // records array is module-shared — restore in finally).
    const generated = await import("@/lib/generated/extensions.server");
    const rec = generated.STATIC_EXTENSION_RECORDS.find(
      (r: { packageName: string }) => r.packageName === PKG,
    ) as { accessConfig?: unknown };
    const savedAccessConfig = rec.accessConfig;
    rec.accessConfig = undefined;
    try {
      readInstalledExtensionsByPackageName.mockResolvedValue([anchorRow("active")]);
      const result = await runSeeder();
      expect(result.accessDeclarationFailed).toEqual([PKG]);
      expect(result.failed).toEqual([]);
      expect(recordExtensionAccessDeclaration).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      rec.accessConfig = savedAccessConfig;
      errorSpy.mockRestore();
    }
  });

  it("cache-write failure → accessDeclarationFailed[] (loud, anchor unaffected)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    readInstalledExtensionsByPackageName.mockResolvedValue([anchorRow("active")]);
    recordExtensionAccessDeclaration.mockRejectedValue(new Error("db down"));
    const result = await runSeeder();
    expect(result.accessDeclarationFailed).toEqual([PKG]);
    expect(result.failed).toEqual([]);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("non-connector records never trigger a declaration write", async () => {
    // ui-only-ext is of another kind and is not seeded (no
    // serverEntry, not required-in-prod) — the only seeded record is the
    // bundled connector, asserted above. This pins the kind gate directly:
    readInstalledExtensionsByPackageName.mockResolvedValue([]);
    await runSeeder();
    for (const call of recordExtensionAccessDeclaration.mock.calls) {
      expect(call[1]).toEqual(DECLARED_RESOLVED);
    }
  });
});
