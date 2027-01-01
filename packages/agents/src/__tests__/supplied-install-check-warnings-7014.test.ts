/**
 * WHAT THE EXTENSION CHECK FOUND IS IN THE ANSWER OF AN UPLOAD AND OF A REPOSITORY INSTALL
 * (cinatra#7014), in a field of its own: the notices, which the screen shows, stay as they are.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PKG = "@acme/thing-connector";
const NEEDED = "@acme/needed-skill";
const DIGEST = "b".repeat(64);
const SHA = "e".repeat(40);

const state = vi.hoisted(() => ({ packageJson: "", dependencyRows: [] as Array<Record<string, unknown>> }));

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => ({ user: { id: "u1" }, session: { activeOrganizationId: "org-1" } })),
  requireAdminSession: vi.fn(async () => ({ user: { id: "u1" }, session: { activeOrganizationId: "org-1" } })),
  isPlatformAdmin: vi.fn(() => true),
  buildCanDoOptsFromSession: vi.fn(async () => ({ orgRole: "org_admin" })),
}));
vi.mock("../install-target-authz", () => ({
  readActorRolesForInstall: () => ({}),
  assertTargetBelongsToActiveOrg: async () => ({ projectOwnership: null }),
  assertCanInstallAtTarget: async () => undefined,
}));
const candidate = vi.hoisted(() => () => ({
  kind: "connector",
  packageName: "@acme/thing-connector",
  version: "1.1.0",
  provenance: { type: "local", path: "new.tgz", contentDigest: "b".repeat(64) },
  validatorRan: true,
}));
const road = vi.hoisted(() => ({ installSuppliedCandidate: vi.fn() }));
vi.mock("@/lib/supplied-package-install", () => ({
  ...road,
  prepareSuppliedArchiveSnapshot: async () => ({ package: { packageJson: state.packageJson } }),
  candidateFromPreparedArchive: candidate,
  prepareSuppliedRepositoryArchiveSnapshot: async () => ({ ...candidate(), packageJson: state.packageJson }),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: async () => [],
  readInstalledExtensionsByPackageNames: async (names: string[]) => new Map(names.map((name) => [name, state.dependencyRows.filter((row) => row.packageName === name)])),
  readInstalledExtensionByIdentity: async () => ({ id: "iext-1", kind: "connector", status: "active" }),
  listInstalledExtensions: async () => [],
}));
vi.mock("@cinatra-ai/extensions/install-access-contract", () => ({ setExtensionInstallAccess: async () => undefined }));
vi.mock("@cinatra-ai/extensions", () => ({ extensionRegistry: { uninstall: vi.fn() } }));
vi.mock("@cinatra-ai/extensions/handler-bootstrap", () => ({}));
vi.mock("../materialize-agent-package", () => ({ withInstallLock: (_name: string, run: () => Promise<unknown>) => run() }));
vi.mock("../store", () => ({ readAgentTemplateByPackageName: async () => null, readInstalledAgentTemplates: async () => [] }));
const batch = vi.hoisted(() => ({ installExtensionWithDependencies: vi.fn() }));
vi.mock("@/lib/extension-install-batch", () => ({
  ...batch,
  fetchRegistryExtensionSummary: async (packageName: string) => ({ resolvedVersion: "1.0.0", kind: "skill", manifest: { name: packageName } }),
}));

import { installSuppliedRepositoryAction } from "../supplied-install-actions";
import { installThroughRoute } from "./upload-route-harness";

const accessTarget = { level: "organization", id: "org-1" };
const ROADS = [
  ["an uploaded archive", () => installThroughRoute({ zipBase64: Buffer.from("zip").toString("base64"), accessTarget })],
  ["a repository", () => installSuppliedRepositoryAction({ repoUrl: "https://github.com/example/thing", ref: "main", pin: { resolvedSha: SHA, contentDigest: DIGEST }, accessTarget })],
] as const;

const edge = (packageName: string, kind: string, edgeType: string) => ({ packageName, kind, edgeType, requirement: "required", versionConstraint: { kind: "semver-range", range: "^1.0.0" } });
// A package of the check's own tests that has no finding, as a connector that starts without a rebuild.
const good = JSON.parse(readFileSync(join(__dirname, "../../../extensions/check/test-packages/connector-good/package.json"), "utf8"));
const declares = (license: string | undefined, ...dependencies: unknown[]) =>
  void (state.packageJson = JSON.stringify({ ...good, name: PKG, version: "1.1.0", license, cinatra: { ...good.cinatra, uiSurface: undefined, serverEntry: "./register.mjs", dependencies } }));
const needs = (...dependencies: unknown[]) => declares("Apache-2.0", ...dependencies);
const clean = { state: "checked", total: 0, warnings: [] };
const warned = { state: "checked", total: 1, warnings: [{ rule: "manifest.license-missing", file: "package.json", sentence: "Set license in package.json to the package’s license and include its matching text in LICENSE." }], note: "a note" };

beforeEach(() => {
  needs();
  state.dependencyRows = [];
  road.installSuppliedCandidate.mockReset().mockResolvedValue(clean);
  batch.installExtensionWithDependencies.mockReset();
});

describe.each(ROADS)("an install from %s", (_road, install) => {
  it.each([
    ["a warning", warned],
    ["no warning", clean],
    ["a check that could not run", { state: "could-not-run", sentence: "could not run" }],
    ["a check that stopped", { state: "stopped-after-20-seconds", sentence: "stopped" }],
  ])("answers with %s, beside the notices and not among them", async (_what, check) => {
    declares(check === warned ? undefined : "Apache-2.0");
    road.installSuppliedCandidate.mockResolvedValue(check);
    const result = await install();
    expect(result).toMatchObject({ ok: true, checkWarnings: check });
    expect(result).not.toHaveProperty("warnings");
    expect(result).not.toHaveProperty("dependencyCheckWarnings");
    expect(road.installSuppliedCandidate).toHaveBeenCalledTimes(1);
    expect(batch.installExtensionWithDependencies).not.toHaveBeenCalled();
  });

  it("names a needed package it brought that has warnings, and lists the missing one and not the installed one", async () => {
    needs(edge(NEEDED, "skill", "runtime"), edge("@acme/there", "connector", "peer"), edge("@acme/missing", "connector", "peer"));
    state.dependencyRows = [{ id: "iext-9", packageName: "@acme/there", status: "active", isDefault: true, ownerLevel: "organization", organizationId: "org-1" }];
    batch.installExtensionWithDependencies.mockResolvedValue({ checks: [{ packageName: NEEDED, check: warned }] });
    const result = await install();
    expect(result).toMatchObject({
      ok: true,
      checkWarnings: clean,
      dependencyCheckWarnings: { withWarnings: { total: 1, packageNames: [NEEDED] }, withoutResult: { total: 0, packageNames: [] } },
      notInstalledDependencies: [{ packageName: "@acme/missing" }],
    });
    expect(result.ok && result.notInstalledDependencies).toHaveLength(1);
    expect(batch.installExtensionWithDependencies.mock.calls.map(([input]) => input.packageName)).toEqual([NEEDED]);
  });
  it("names a needed package once that an earlier needed package had brought", async () => {
    needs(edge("@acme/first", "skill", "runtime"), edge(NEEDED, "skill", "runtime"));
    const again = { state: "not-checked", sentence: "installed already" };
    batch.installExtensionWithDependencies
      .mockResolvedValueOnce({ checks: [{ packageName: NEEDED, check: warned }, { packageName: "@acme/first", check: clean }] })
      .mockResolvedValueOnce({ checks: [{ packageName: NEEDED, check: again }] });
    expect(await install()).toMatchObject({
      ok: true,
      dependencyCheckWarnings: { withWarnings: { total: 1, packageNames: [NEEDED] }, withoutResult: { total: 0, packageNames: [] } },
    });
    expect(batch.installExtensionWithDependencies).toHaveBeenCalledTimes(2);
  });
});
