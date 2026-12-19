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
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForServer: vi.fn(async () => ({ registryUrl: LOCAL, token: "t", packageScope: "@acme-instance" })),
}));
vi.mock("@/lib/deployment-registry-config", () => ({
  loadDeploymentRegistryConfig: () => ({
    publicRegistryUrl: MARKETPLACE,
    privateRegistryUrl: null,
    privateDestinationConfigured: false,
  }),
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
  resolveExtensionDistIntegrity: vi.fn(async (input: { packageName: string; packageVersion?: string }) => ({
    integrity: m.servedIntegrity.get(`${input.packageName}@${input.packageVersion}`) ?? "sha512-unknown",
    registryUrl: LOCAL,
  })),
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
});
