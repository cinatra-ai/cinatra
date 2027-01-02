// cinatra#6316 — the DIRECT agent installer (installAgentPackageWithDependencies,
// the non-saga road of the agent handler: reinstall-latest, the registry
// server actions) fetches its transitive dependencies by registry extract and
// never runs the install pipeline for them. When that registry is the
// instance's own local registry, every package it takes from there passes the
// pipeline's admission (the instance's own scope and the sha512 this instance
// recorded publishing for that exact version) or the whole install refuses
// before anything is written. Anyone who can reach the local registry can
// publish there; a marketplace registry keeps its rules.
// red-first-expect: instead of rejecting
// red-first-pin: a dependency whose bytes this instance published installs with its root
// red-first-pin: a package from the marketplace registry is taken as before
// cinatra#6362 — the cases #6316 left untested; each holds before and after:
// red-first-pin: the server actions' road checks a root that has no store payload
// red-first-pin: an instance with no registry of its own checks nothing
// red-first-pin: a dependency already installed at its pin is not fetched, so not checked
// red-first-pin: a first-party package from the instance's own registry is refused
// red-first-pin: an integrity that cannot be read refuses
import { identityClaimMockFrom } from "./helpers/identity-claim-mock";
import { describe, it, expect, vi, beforeEach } from "vitest";

const LOCAL = "http://verdaccio.local:4873";
const MARKETPLACE = "https://registry.cinatra.ai";

const m = vi.hoisted(() => ({
  planDependencyInstall: vi.fn(),
  installAgentFromPackage: vi.fn(),
  readAgentTemplateByPackageName: vi.fn(),
  records: new Map<string, string>(),
  servedIntegrity: new Map<string, string>(),
  recordStoreDown: false,
  privateDestination: false,
}));

vi.mock("@/lib/extension-dependency-plan", () => ({ planDependencyInstall: m.planDependencyInstall }));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: m.installAgentFromPackage }));
vi.mock("../store", () => ({ readAgentTemplateByPackageName: m.readAgentTemplateByPackageName }));
vi.mock("../agent-template-identity", async () =>
  identityClaimMockFrom((n: string) => (m.readAgentTemplateByPackageName as (p?: string) => unknown)(n) as never),
);
vi.mock("../wayflow-reload-client", () => ({ triggerWayflowReload: vi.fn(async () => ({ ok: true })) }));
vi.mock("../materialize-agent-package", () => ({
  withGlobalExtensionLifecycleLock: (fn: () => Promise<unknown>) => fn(),
}));
// The instance: its own registry, its namespace, the marketplace, its publish records.
const loadVerdaccioConfigForServer = vi.hoisted(() => vi.fn());
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForServer }));
vi.mock("@/lib/deployment-registry-config", () => ({
  loadDeploymentRegistryConfig: () => ({
    publicRegistryUrl: MARKETPLACE,
    privateRegistryUrl: m.privateDestination ? LOCAL : null,
    privateDestinationConfigured: m.privateDestination,
    privateDestinationId: m.privateDestination ? "dest-acme" : null,
  }),
}));
vi.mock("@/lib/extension-destinations-store", () => ({
  readDestinationCredential: async (id: string) => (id === "dest-acme" ? { id, registryUrl: LOCAL } : null),
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => ({ instanceNamespace: "acme-instance" }) }));
vi.mock("@/lib/database", () => ({
  readMetadataValueFromDatabase: (key: string, fallback: unknown) => {
    if (m.recordStoreDown) throw new Error("connect ECONNREFUSED");
    const integrity = m.records.get(key.replace(/^instance_local_publish:/, ""));
    return integrity ? { integrity } : fallback;
  },
}));
vi.mock("@cinatra-ai/registries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/registries")>()),
  resolveExtensionDistIntegrity: vi.fn(async (input: { packageName: string; packageVersion?: string }) => {
    const integrity = m.servedIntegrity.get(`${input.packageName}@${input.packageVersion}`);
    if (integrity === "unreadable") throw new Error("ETIMEDOUT reading the packument");
    return { integrity: integrity ?? "sha512-unknown", registryUrl: LOCAL };
  }),
}));

import { installAgentPackageWithDependencies } from "../install-package-with-dependencies";

const ROOT = "@acme-instance/writer-agent";
const DEP = "@acme-instance/helper-agent";

function member(packageName: string, version = "1.0.0") {
  return {
    packageName,
    version,
    typeId: "agent",
    edges: [],
    alreadyInstalled: false,
    rowOwnership: { ownerLevel: "organization", ownerId: "org-1", organizationId: "org-1" },
    action: "install" as const,
  };
}

function plan(depVersion = "1.0.0") {
  const ordered = [member(DEP, depVersion), member(ROOT)];
  m.planDependencyInstall.mockResolvedValue({
    ordered,
    root: { packageName: ROOT, version: "1.0.0" },
    source: "manifest-walk",
    memberKinds: new Map(ordered.map((x) => [x.packageName, "agent"])),
  });
}

/** The admitted root came from the pipeline (its finalized store payload), as on the handler road. */
const install = (registryUrl = LOCAL) =>
  installAgentPackageWithDependencies(
    { packageName: ROOT, packageVersion: "1.0.0", orgId: "org-1", anchorOrgId: "org-1", requireStorePayloadForRoot: true },
    { registryUrl, packageScope: "@acme-instance", token: "t", uiUrl: null },
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.records.clear();
  m.servedIntegrity.clear();
  m.recordStoreDown = false;
  m.privateDestination = false;
  loadVerdaccioConfigForServer.mockReset();
  loadVerdaccioConfigForServer.mockResolvedValue({ registryUrl: LOCAL, token: "t", packageScope: "@acme-instance" });
  m.readAgentTemplateByPackageName.mockResolvedValue(null);
  m.installAgentFromPackage.mockImplementation(async (i: { packageName: string }) => ({ templateId: `tpl-${i.packageName}` }));
  m.servedIntegrity.set(`${DEP}@1.0.0`, "sha512-helper-1-0-0");
});

describe("the direct agent installer and the instance's own registry (cinatra#6316)", () => {
  it("refuses an own-scope dependency without a publish record, before anything is written", async () => {
    plan();
    await expect(install()).rejects.toThrow(/helper-agent@1\.0\.0 from the instance's own registry .* is refused/);
    expect(m.installAgentFromPackage).not.toHaveBeenCalled();
  });

  it("a dependency whose bytes this instance published installs with its root", async () => {
    plan();
    m.records.set(`${DEP}@1.0.0`, "sha512-helper-1-0-0");
    await install();
    expect(m.installAgentFromPackage.mock.calls.map(([i]) => (i as { packageName: string }).packageName)).toEqual([DEP, ROOT]);
  });

  it("refuses a higher version of the dependency that this instance did not publish, and installs nothing", async () => {
    // The instance published 1.0.0; someone else put 1.1.0 on the registry and the plan resolves to it.
    m.records.set(`${DEP}@1.0.0`, "sha512-helper-1-0-0");
    m.servedIntegrity.set(`${DEP}@1.1.0`, "sha512-someone-else");
    plan("1.1.0");
    await expect(install()).rejects.toThrow(/helper-agent@1\.1\.0 .* is refused/);
    expect(m.installAgentFromPackage).not.toHaveBeenCalled();
  });

  it("refuses when the publish records cannot be read (fail-closed)", async () => {
    plan();
    m.records.set(`${DEP}@1.0.0`, "sha512-helper-1-0-0");
    m.recordStoreDown = true;
    await expect(install()).rejects.toThrow(/is refused/);
    expect(m.installAgentFromPackage).not.toHaveBeenCalled();
  });

  it("a package from the marketplace registry is taken as before", async () => {
    plan();
    await install(MARKETPLACE);
    expect(m.installAgentFromPackage).toHaveBeenCalledTimes(2);
  });

  // cinatra#6362
  it("installs every package it took from the instance's own registry with the integrity it checked", async () => {
    plan();
    m.records.set(`${DEP}@1.0.0`, "sha512-helper-1-0-0");
    await install();
    const dep = m.installAgentFromPackage.mock.calls.find(([i]) => (i as { packageName: string }).packageName === DEP)?.[0];
    expect(dep).toMatchObject({ expectedIntegrity: "sha512-helper-1-0-0" });
  });

  it("refuses when the instance's own registry configuration cannot be read", async () => {
    plan();
    m.records.set(`${DEP}@1.0.0`, "sha512-helper-1-0-0");
    loadVerdaccioConfigForServer.mockRejectedValue(new Error("The stored registry credential cannot be decrypted"));
    await expect(install()).rejects.toThrow(/registry configuration could not be read/);
    expect(m.installAgentFromPackage).not.toHaveBeenCalled();
  });

  it("an instance with no registry of its own checks nothing", async () => {
    plan();
    loadVerdaccioConfigForServer.mockRejectedValue(
      Object.assign(new Error("instance namespace not configured"), { code: "INSTANCE_NAMESPACE_NOT_CONFIGURED" }),
    );
    await install(MARKETPLACE);
    expect(m.installAgentFromPackage).toHaveBeenCalledTimes(2);
  });

  it("the server actions' road checks a root that has no store payload", async () => {
    plan();
    m.records.set(`${DEP}@1.0.0`, "sha512-helper-1-0-0");
    await expect(
      installAgentPackageWithDependencies(
        { packageName: ROOT, packageVersion: "1.0.0", orgId: "org-1" },
        { registryUrl: LOCAL, packageScope: "@acme-instance", token: "t", uiUrl: null },
      ),
    ).rejects.toThrow(/writer-agent@1\.0\.0 from the instance's own registry .* is refused/);
    expect(m.installAgentFromPackage).not.toHaveBeenCalled();
  });

  // cinatra#6400 — the listing and the pipeline take only recorded own-scope
  // versions from a configured private destination; the direct installer agrees.
  it("a configured private destination on that host is checked as the own registry is", async () => {
    plan();
    m.privateDestination = true;
    await expect(install()).rejects.toThrow(/helper-agent@1\.0\.0 from the instance's own registry .* is refused/);
    expect(m.installAgentFromPackage).not.toHaveBeenCalled();
    m.records.set(`${DEP}@1.0.0`, "sha512-helper-1-0-0");
    await install();
    expect(m.installAgentFromPackage).toHaveBeenCalledTimes(2);
  });

  it("a dependency already installed at its pin is not fetched, so not checked", async () => {
    const ordered = [{ ...member(DEP), alreadyInstalled: true }, member(ROOT)];
    m.planDependencyInstall.mockResolvedValue({
      ordered,
      root: { packageName: ROOT, version: "1.0.0" },
      source: "manifest-walk",
      memberKinds: new Map(ordered.map((x) => [x.packageName, "agent"])),
    });
    m.readAgentTemplateByPackageName.mockImplementation(async (name: string) =>
      name === DEP ? { id: "tpl-dep", packageVersion: "1.0.0" } : null,
    );
    await install();
    expect(m.installAgentFromPackage.mock.calls.map(([i]) => (i as { packageName: string }).packageName)).toEqual([ROOT]);
  });

  it("a first-party package from the instance's own registry is refused", async () => {
    const FIRST_PARTY = "@cinatra-ai/helper-agent";
    const ordered = [member(FIRST_PARTY), member(ROOT)];
    m.planDependencyInstall.mockResolvedValue({
      ordered,
      root: { packageName: ROOT, version: "1.0.0" },
      source: "manifest-walk",
      memberKinds: new Map(ordered.map((x) => [x.packageName, "agent"])),
    });
    m.records.set(`${FIRST_PARTY}@1.0.0`, "sha512-unknown");
    await expect(install()).rejects.toThrow(/@cinatra-ai\/helper-agent@1\.0\.0 .* is refused/);
    expect(m.installAgentFromPackage).not.toHaveBeenCalled();
  });

  // cinatra#9267
  it("an updated agent of the whole workspace keeps its place, and the agents it needs are the person's organization's", async () => {
    plan();
    await installAgentPackageWithDependencies(
      { packageName: ROOT, packageVersion: "1.0.0", anchorOrgId: null, installerOrgId: "org-1", requireStorePayloadForRoot: true },
      { registryUrl: MARKETPLACE, packageScope: "@acme-instance", token: "t", uiUrl: null },
    );
    expect(m.planDependencyInstall.mock.calls[0]![0]).toMatchObject({ orgId: "org-1" });
    expect(m.installAgentFromPackage.mock.calls.map(([i]) => [i.packageName, i.claimantOrgId])).toEqual([[DEP, "org-1"], [ROOT, null]]);
  });

  it("an integrity that cannot be read refuses", async () => {
    plan();
    m.records.set(`${DEP}@1.0.0`, "sha512-helper-1-0-0");
    m.servedIntegrity.set(`${DEP}@1.0.0`, "unreadable");
    await expect(install()).rejects.toThrow(/admission could not be checked/);
    expect(m.installAgentFromPackage).not.toHaveBeenCalled();
  });
});
