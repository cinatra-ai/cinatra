// cinatra#6400 — the direct agent installer plans a range through the SAME
// planner and the registry read of `buildAgentDependencyPlanDeps`. An agent
// dependency that is installed, in range, and hidden from the registry listing
// (an own-scope version without a publish record) is planned as already
// installed; the other states keep their answers.
//
// The real planner, the real agent registry read and the real registry client
// run here; only the network edge (`pacote`) carries made-up packuments of
// several packages with several versions, and the listing rule is a made-up
// predicate of the same kind as the host's (an own-scope version is listed only
// with a record). The host's real rule is exercised by the root-suite test of
// the same name.
//
// Before the change the first test fails with the refusal below (the dependency
// is installed and in range, and the registry lists none of its versions).
// red-first-expect: no published version of @acme/lib-agent satisfies "^1.0.0"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  registry: {} as Record<string, string[]>,
  recorded: new Set<string>(),
}));

vi.mock("pacote", () => ({
  packument: vi.fn(async (spec: string) => {
    const versions = state.registry[spec];
    if (!versions) throw new Error(`fixture: no package ${spec}`);
    return {
      name: spec,
      "dist-tags": { latest: versions[versions.length - 1] },
      versions: Object.fromEntries(
        versions.map((version) => [
          version,
          {
            name: spec,
            version,
            dist: { integrity: `sha512-${spec}-${version}` },
            cinatra: {
              kind: "agent",
              dependencies:
                spec === "@acme/app-agent"
                  ? [
                      { packageName: "@acme/lib-agent", edgeType: "runtime", versionConstraint: { kind: "semver-range", range: "^1.0.0" }, requirement: "required" },
                      { packageName: "@acme/other-agent", edgeType: "runtime", versionConstraint: { kind: "semver-range", range: "^2.0.0" }, requirement: "required" },
                    ]
                  : [],
            },
          },
        ]),
      ),
    };
  }),
  extract: vi.fn(),
  tarball: vi.fn(),
}));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn() }));
vi.mock("../store", () => ({ readAgentTemplateByPackageName: vi.fn() }));
vi.mock("../materialize-agent-package", () => ({
  withGlobalExtensionLifecycleLock: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("../wayflow-reload-client", () => ({ triggerWayflowReload: vi.fn() }));

import { setRegistryVersionAdmission } from "@cinatra-ai/registries";
import type { InstalledExtension } from "@cinatra-ai/extensions/canonical-types";
import { defaultOrgPlatformChain, planDependencyInstall } from "@/lib/extension-dependency-plan";
import { buildAgentDependencyPlanDeps } from "../install-package-with-dependencies";

const ROOT = "@acme/app-agent";
const LIB = "@acme/lib-agent";
const OTHER = "@acme/other-agent";
const ORG = "org-1";
const CONFIG = { registryUrl: "http://verdaccio.test:4873", packageScope: "@acme", token: "t", uiUrl: null };

function row(packageName: string, version: string): InstalledExtension {
  return {
    id: `row-${packageName}-${version}`,
    packageName,
    ownerLevel: "organization",
    ownerId: ORG,
    organizationId: ORG,
    kind: "agent",
    status: "active",
    source: { type: "verdaccio", version },
    version,
    isDefault: true,
    dependencies: [],
  } as unknown as InstalledExtension;
}

function plan(installed: InstalledExtension[]) {
  const deps = buildAgentDependencyPlanDeps({
    config: CONFIG,
    rowOwnership: { ownerLevel: "organization", ownerId: ORG, organizationId: ORG },
    actor: null,
    readInstalledRows: async () => installed,
  });
  return planDependencyInstall(
    { root: { packageName: ROOT, version: "1.0.0" }, orgId: ORG, closure: null },
    {
      ...deps,
      resolveScopeAncestry: (ro) => defaultOrgPlatformChain(ro.organizationId),
      authorizeExistingRowMutation: () => {},
    },
  );
}

beforeEach(() => {
  state.registry = {
    [ROOT]: ["1.0.0"],
    [LIB]: ["1.0.0", "1.1.0", "1.2.0", "2.0.0"],
    [OTHER]: ["2.0.0", "2.1.0"],
  };
  state.recorded = new Set([`${ROOT}@1.0.0`, `${OTHER}@2.0.0`, `${OTHER}@2.1.0`]);
  setRegistryVersionAdmission(async () => async ({ packageName, version }) =>
    !packageName.startsWith("@acme/") || state.recorded.has(`${packageName}@${version}`),
  );
});
afterEach(() => {
  setRegistryVersionAdmission(null);
});

describe("the direct agent installer plans an installed agent dependency in range (cinatra#6400)", () => {
  it("installed at 1.1.0 without a record, in ^1.0.0: already installed at 1.1.0, not at the unrecorded 1.2.0", async () => {
    const p = await plan([row(LIB, "1.1.0"), row(OTHER, "2.1.0")]);
    expect(p.ordered.find((m) => m.packageName === LIB)).toMatchObject({
      version: "1.1.0",
      alreadyInstalled: true,
      action: "install",
    });
    expect(p.ordered.find((m) => m.packageName === OTHER)).toMatchObject({ version: "2.1.0", alreadyInstalled: true });
  });

  it("installed at 2.0.0 (outside ^1.0.0): refused as before", async () => {
    await expect(plan([row(LIB, "2.0.0"), row(OTHER, "2.1.0")])).rejects.toThrow(
      /no published version of @acme\/lib-agent satisfies "\^1\.0\.0"/,
    );
  });

  it("not installed: refused as before, the unrecorded versions are not planned", async () => {
    await expect(plan([row(OTHER, "2.1.0")])).rejects.toThrow(/no published version of @acme\/lib-agent satisfies/);
  });

  it("a recorded newer version decides as before", async () => {
    state.recorded.add(`${LIB}@1.2.0`);
    const p = await plan([row(LIB, "1.1.0"), row(OTHER, "2.1.0")]);
    expect(p.ordered.find((m) => m.packageName === LIB)).toMatchObject({ version: "1.2.0", action: "update" });
  });
});
