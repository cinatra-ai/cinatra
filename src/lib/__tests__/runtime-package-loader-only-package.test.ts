import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PackageStoreRecord, ActivationResult } from "@cinatra-ai/sdk-extensions";

// DI-UNIT (no real registry / no real fs / no DB): proves that
// `loadRuntimePackageExtensions({ onlyPackage })` narrows the store scan to the
// SINGLE matching record so only it runs the trust gate + activation, leaves the
// non-matching records UN-touched (never imported), and treats a zero-match
// `onlyPackage` exactly like an empty store ([]).
//
// The sdk-extensions discovery + activation driver, the host integrity verifier,
// the host-context factory, and the migration-host pass are all mocked so the
// test exercises ONLY the loader's onlyPackage-filter + per-candidate trust
// wiring, with zero IO.

// --- mocked SDK surface -------------------------------------------------------
const discoverPackageStoreRecords = vi.fn<() => Promise<PackageStoreRecord[]>>();
const runRuntimePackageActivation =
  vi.fn<(...args: unknown[]) => Promise<ActivationResult[]>>();

vi.mock("@cinatra-ai/sdk-extensions", () => ({
  runRuntimePackageActivation: (...args: unknown[]) =>
    runRuntimePackageActivation(...args),
  // Real predicate shape (#118): none of these fixture records declare host
  // migrations, so the loader's bootstrap-with-migrations refusal stays empty.
  recordDeclaresHostMigrations: (rec: { migrationsDir?: string; legacyMigrationsDeclared?: boolean }) =>
    typeof rec.migrationsDir === "string" || rec.legacyMigrationsDeclared === true,
}));

// cinatra#791: the loader now discovers via the host-side V2 store IO.
vi.mock("@/lib/extension-store-io", () => ({
  discoverStoreRecordsV2: (...args: unknown[]) =>
    discoverPackageStoreRecords(...(args as [])),
  realStoreFs: {},
}));

// Host-side static deps the loader imports — stubbed so no DB / fs / registries
// are touched. The integrity verifier + signature verdict + trust classifier are
// real-shaped fakes; the host-context factory returns an opaque ctx.
const verifyMaterializedPackageIntegrity = vi.fn(async () => true);
vi.mock("@/lib/extension-package-store", () => ({
  verifyMaterializedPackageIntegrity: (...a: unknown[]) =>
    verifyMaterializedPackageIntegrity(...(a as [])),
}));

vi.mock("@/lib/extension-host-context", () => ({
  createExtensionHostContext: (packageName: string) => ({ packageName }),
  storeCopyRefusal: () => null,
}));

vi.mock("@/lib/extension-signature", () => ({
  resolveSignatureVerdict: () => undefined, // no signing configured → no-op
  // extension-trust-config reads `signaturesRequired` to derive
  // allowMarketplaceBootstrapTrust. This DI-unit test models "no signing
  // configured", so signatures are NOT required (bootstrap trust allowed).
  signaturesRequired: () => false,
}));

const classifyExtensionTrust = vi.fn(() => ({ trusted: true, reason: "ok" }));
vi.mock("@/lib/extension-trust", () => ({
  classifyExtensionTrust: (...a: unknown[]) => classifyExtensionTrust(...(a as [])),
  untrustedActivationMode: () => "refuse",
}));

// Migration pre-flight: a clean no-op (no refusals) so every trusted record stays
// activatable.
const applyMigrationsForTrustedRecords = vi.fn(async () => ({ applied: [], refused: [] }));
vi.mock("@/lib/extension-migration-host", () => ({
  applyMigrationsForTrustedRecords: (...a: unknown[]) =>
    applyMigrationsForTrustedRecords(...(a as [])),
  applyMigrationUnionForTrustedRecords: (...a: unknown[]) =>
    applyMigrationsForTrustedRecords(...(a as [])),
}));

import { loadRuntimePackageExtensions } from "@/lib/runtime-package-loader";

vi.mock("@/lib/generated/agent-bindings", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  GENERATED_SECRET_SETTINGS: { quill: ["ink"] },
}));

import { prepareSealedWrite, secretFieldsFor, unsealSecretFields } from "@/lib/connector-config-secret-fields";

const REGISTRY = "https://registry.cinatra.ai";

function rec(packageName: string, storeDir: string): PackageStoreRecord {
  return {
    packageName,
    serverEntry: "./register",
    requestedHostPorts: [],
    sdkAbiRange: "^2",
    storeDir,
  } as PackageStoreRecord;
}

function anchor(name: string) {
  return {
    integrity: `sha512-${name}`,
    contentHash: `ch-${name}`,
    registryUrl: REGISTRY,
    trustDecision: true,
    approvedPorts: [],
    version: "1.0.0",
    signature: null,
  };
}

describe("loadRuntimePackageExtensions — onlyPackage targeted activation (DI-unit, no registry)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    verifyMaterializedPackageIntegrity.mockResolvedValue(true);
    classifyExtensionTrust.mockReturnValue({ trusted: true, reason: "ok" });
    applyMigrationsForTrustedRecords.mockResolvedValue({ applied: [], refused: [] });
    runRuntimePackageActivation.mockResolvedValue([]);
  });

  async function activate(name: string, secretSettingsFields: unknown, version = "1.0.0") {
    const record = { ...rec(name, "/store/quill"), secretSettingsFields };
    discoverPackageStoreRecords.mockResolvedValue([record]);
    return loadRuntimePackageExtensions("/store", {
      onlyPackage: name, resolveInstallAnchor: async () => ({ ...anchor(name), version }),
    });
  }

  // red-first-expect: image and installed fields sealed before registration
  it("adds each installed version to the image before registration", async () => {
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "0123456789abcdef".repeat(4));
    try {
      await activate("@example/quill", { quill: ["paper"] });
      const value = { ink: "dummy", paper: "dummy", nib: "dummy" };
      runRuntimePackageActivation.mockImplementationOnce(async () => {
        const row = prepareSealedWrite("quill", value, null);
        expect(row, "image and installed fields sealed before registration").toMatchObject({
          ink: { __enc: 1 }, paper: { __enc: 1 }, nib: { __enc: 1 },
        });
        expect(unsealSecretFields("quill", row).value).toEqual(value);
        return [];
      });
      await activate("@example/quill", { quill: ["nib"] }, "2.0.0");
      expect(runRuntimePackageActivation).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the declaration of a version whose activation fails", async () => {
    await activate("@example/reed", { reed: ["ink"] });
    runRuntimePackageActivation.mockResolvedValueOnce([
      { packageName: "@example/reed", status: "failed", reason: "register-threw" },
    ] as never);
    await activate("@example/reed", { reed: ["paper"] }, "2.0.0");
    expect(secretFieldsFor("reed")).toEqual(["ink", "paper"]);
  });

  it("adds paths across packages and refuses a name that is both a field and a list", async () => {
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "0123456789abcdef".repeat(4));
    try {
      await activate("@example/pen", { pen: ["ink", "tips[].color"] });
      await activate("@example/second", { pen: ["cap"] });
      const refused = await activate("@example/third", { pen: ["tips"] });
      expect(refused).toEqual([expect.objectContaining({ packageName: "@example/third", status: "failed" })]);
      expect(runRuntimePackageActivation).toHaveBeenCalledTimes(2);
      const value = { ink: "blue", cap: "red", tips: [{ color: "green" }, { size: 2 }] };
      const row = prepareSealedWrite("pen", value, null);
      expect(row).toMatchObject({
        ink: { __enc: 1 }, cap: { __enc: 1 }, tips: [{ color: { __enc: 1 } }, { size: 2 }],
      });
      expect(unsealSecretFields("pen", row).value).toEqual(value);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // red-first-expect: refused package reached registration
  it.each([{ bad: ["tips[].color.more"] }, { bad: ["tips[0].color"] }, { bad: [] }, { bad: ["a.b"] }, { bad: ["x", "x"] }])(
    "refuses malformed declarations before writes %j", async claim => {
      const results = await activate("@example/second", { unused: ["dummy"], ...claim });
      expect(runRuntimePackageActivation, "refused package reached registration").not.toHaveBeenCalled();
      expect(applyMigrationsForTrustedRecords).not.toHaveBeenCalled();
      expect(String(results[0]?.error)).toContain("secretSettingsFields");
      expect(secretFieldsFor("unused")).toEqual([]);
    },
  );

  it("narrows 3 discovered records to ONLY the matching package: trust gate + activation run for it alone", async () => {
    const THREE = [
      rec("@cinatra-ai/alpha", "/store/alpha"),
      rec("@cinatra-ai/beta", "/store/beta"),
      rec("@cinatra-ai/gamma", "/store/gamma"),
    ];
    discoverPackageStoreRecords.mockResolvedValue(THREE);
    runRuntimePackageActivation.mockResolvedValue([
      { packageName: "@cinatra-ai/beta", status: "registered" },
    ]);

    // The injected anchor resolver is the per-candidate trust gate; spy it so we
    // can prove it ran for the matching package only.
    const resolveInstallAnchor = vi.fn(async (name: string) => anchor(name));

    const results = await loadRuntimePackageExtensions("/store", {
      onlyPackage: "@cinatra-ai/beta",
      resolveInstallAnchor,
    });

    // The trust gate (anchor resolution + classifier) ran for the MATCHING
    // package only — never the other two.
    expect(resolveInstallAnchor).toHaveBeenCalledTimes(1);
    expect(resolveInstallAnchor).toHaveBeenCalledWith("@cinatra-ai/beta");
    expect(classifyExtensionTrust).toHaveBeenCalledTimes(1);
    expect(classifyExtensionTrust).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: "@cinatra-ai/beta" }),
    );
    expect(verifyMaterializedPackageIntegrity).toHaveBeenCalledTimes(1);

    // Activation was driven for the single matching record (and that record only).
    expect(runRuntimePackageActivation).toHaveBeenCalledTimes(1);
    const driverArgs = runRuntimePackageActivation.mock.calls[0]![1] as {
      records: PackageStoreRecord[];
    };
    expect(driverArgs.records.map((r) => r.packageName)).toEqual(["@cinatra-ai/beta"]);

    expect(results).toEqual([{ packageName: "@cinatra-ai/beta", status: "registered" }]);
  });

  it("never imports / trust-gates the NON-matching records", async () => {
    discoverPackageStoreRecords.mockResolvedValue([
      rec("@cinatra-ai/alpha", "/store/alpha"),
      rec("@cinatra-ai/beta", "/store/beta"),
      rec("@cinatra-ai/gamma", "/store/gamma"),
    ]);
    const resolveInstallAnchor = vi.fn(async (name: string) => anchor(name));

    await loadRuntimePackageExtensions("/store", {
      onlyPackage: "@cinatra-ai/gamma",
      resolveInstallAnchor,
    });

    const probed = resolveInstallAnchor.mock.calls.map((c) => c[0]);
    expect(probed).toEqual(["@cinatra-ai/gamma"]);
    expect(probed).not.toContain("@cinatra-ai/alpha");
    expect(probed).not.toContain("@cinatra-ai/beta");

    // Only the matching record was ever handed to the activation driver.
    const driverArgs = runRuntimePackageActivation.mock.calls[0]![1] as {
      records: PackageStoreRecord[];
    };
    expect(driverArgs.records.map((r) => r.packageName)).toEqual(["@cinatra-ai/gamma"]);
  });

  it("onlyPackage matching ZERO of the discovered records returns [] (clean no-op, like an empty store)", async () => {
    discoverPackageStoreRecords.mockResolvedValue([
      rec("@cinatra-ai/alpha", "/store/alpha"),
      rec("@cinatra-ai/beta", "/store/beta"),
      rec("@cinatra-ai/gamma", "/store/gamma"),
    ]);
    const resolveInstallAnchor = vi.fn(async (name: string) => anchor(name));

    const results = await loadRuntimePackageExtensions("/store", {
      onlyPackage: "@cinatra-ai/not-in-store",
      resolveInstallAnchor,
    });

    expect(results).toEqual([]);
    // No candidate ⇒ no trust gate, no activation.
    expect(resolveInstallAnchor).not.toHaveBeenCalled();
    expect(classifyExtensionTrust).not.toHaveBeenCalled();
    expect(runRuntimePackageActivation).not.toHaveBeenCalled();
  });

  // cinatra#158 — ANCHOR DIGEST BINDING (fail-closed). The finalized journal op's
  // digest must name the SAME install as the on-disk digest-pinned store dir.
  describe("install-anchor digest binding (cinatra#158)", () => {
    const recWithDigest = (name: string, declaredDigest?: string): PackageStoreRecord =>
      ({ packageName: name, serverEntry: "./register", requestedHostPorts: [], sdkAbiRange: "^2", storeDir: `/store/${name}`, ...(declaredDigest ? { declaredDigest } : {}) }) as PackageStoreRecord;
    const anchorWithDigest = (name: string, digest: string | null) => ({ ...anchor(name), digest });

    it("ACTIVATES when the anchor digest matches the on-disk declaredDigest", async () => {
      discoverPackageStoreRecords.mockResolvedValue([recWithDigest("@cinatra-ai/d", "abc123")]);
      runRuntimePackageActivation.mockResolvedValue([{ packageName: "@cinatra-ai/d", status: "registered" }]);
      const results = await loadRuntimePackageExtensions("/store", { resolveInstallAnchor: async (n) => anchorWithDigest(n, "abc123") });
      expect(results.some((r) => r.packageName === "@cinatra-ai/d")).toBe(true);
      expect(runRuntimePackageActivation).toHaveBeenCalledTimes(1);
    });

    it("REFUSES (fail-closed) when the anchor digest does NOT match the on-disk declaredDigest", async () => {
      discoverPackageStoreRecords.mockResolvedValue([recWithDigest("@cinatra-ai/d", "ON-DISK-NEW")]);
      const results = await loadRuntimePackageExtensions("/store", { resolveInstallAnchor: async (n) => anchorWithDigest(n, "OLD-ANCHOR") });
      expect(results).toEqual([]); // refused before activation
      expect(runRuntimePackageActivation).not.toHaveBeenCalled();
    });

    it("REFUSES (fail-closed) a FLAT record (no declaredDigest) when the anchor IS digest-bound — a real-pipeline install is always digest-pinned", async () => {
      discoverPackageStoreRecords.mockResolvedValue([recWithDigest("@cinatra-ai/d" /* no declaredDigest */)]);
      const results = await loadRuntimePackageExtensions("/store", { resolveInstallAnchor: async (n) => anchorWithDigest(n, "BOUND") });
      expect(results).toEqual([]);
      expect(runRuntimePackageActivation).not.toHaveBeenCalled();
    });

    it("does NOT enforce binding when the anchor has NO digest (legacy/unbound) — the integrity re-verify is the backstop", async () => {
      discoverPackageStoreRecords.mockResolvedValue([recWithDigest("@cinatra-ai/d", "abc123")]);
      runRuntimePackageActivation.mockResolvedValue([{ packageName: "@cinatra-ai/d", status: "registered" }]);
      const results = await loadRuntimePackageExtensions("/store", { resolveInstallAnchor: async (n) => anchorWithDigest(n, null) });
      expect(results.some((r) => r.packageName === "@cinatra-ai/d")).toBe(true);
    });
  });
});
