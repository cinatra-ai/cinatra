// cinatra#6400 — an installed dependency satisfies a range as it did before the
// listing rule of cinatra#6332.
//
// Since #6332 a registry listing, and so a range resolution, takes a version of
// the instance's own scope only when this instance recorded publishing exactly
// those bytes. An own-scope dependency that was installed WITHOUT such a record
// (published by the source tools or the CLI) was therefore no longer found by a
// range: "no published version satisfies", and the dependent's install failed
// although the dependency was installed and in range.
//
// Everything below runs through the REAL pieces, fed with made-up data only at
// the network edge (`pacote`) and the host's stores:
//   - the real planner (`planDependencyInstall`) and the real manifest edge
//     parser;
//   - the real registry read the install uses (`fetchRegistryExtensionSummary`)
//     over the real registry client (`resolveMaxSatisfyingVersion`,
//     `getPublishedExtensionSummary`), fed with made-up packuments of several
//     packages with several versions;
//   - the real listing rule (`localRegistryVersionAdmission`) registered by the
//     real `@/lib/verdaccio-config`, reading made-up publish records and a
//     made-up instance identity.
// Nothing mocks the result of the function under test.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  /** package name -> version -> the packument entry's `cinatra.dependencies` and kind. */
  registry: {} as Record<string, Record<string, { kind?: string; dependencies?: unknown[] }>>,
  /** instance_local_publish:<name>@<version> -> the record. */
  records: new Map<string, unknown>(),
  registryDown: false,
}));

// `pacote` is a dependency of the registries package only, so the root suite
// cannot name it: mock the very file the registry client imports.
const pacoteId = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const { fileURLToPath } = await import("node:url");
  return createRequire(fileURLToPath(new URL("../../../packages/registries/package.json", import.meta.url))).resolve(
    "pacote",
  );
});

vi.mock("server-only", () => ({}));
vi.mock(pacoteId, () => ({
  packument: vi.fn(async (spec: string) => {
    if (state.registryDown) throw new Error("the registry cannot be reached");
    const versions = state.registry[spec];
    if (!versions) throw new Error(`fixture: no package ${spec}`);
    const names = Object.keys(versions);
    return {
      name: spec,
      "dist-tags": { latest: names[names.length - 1] },
      versions: Object.fromEntries(
        names.map((version) => [
          version,
          {
            name: spec,
            version,
            dist: { integrity: `sha512-${spec}-${version}` },
            cinatra: { kind: versions[version]!.kind, dependencies: versions[version]!.dependencies ?? [] },
          },
        ]),
      ),
    };
  }),
  extract: vi.fn(),
  tarball: vi.fn(),
}));
// The root suite stubs the registries barrel; this test needs the real client,
// the real version helpers and the real registration of the listing rule.
vi.mock("@cinatra-ai/registries", async () => {
  const stub = await vi.importActual<Record<string, unknown>>("../../../tests/__stubs__/cinatra-registries");
  const client = await vi.importActual<typeof import("../../../packages/registries/src/verdaccio/client")>(
    "../../../packages/registries/src/verdaccio/client",
  );
  return {
    ...stub,
    resolveMaxSatisfyingVersion: client.resolveMaxSatisfyingVersion,
    getPublishedExtensionSummary: client.getPublishedExtensionSummary,
    resolveExtensionDistIntegrity: client.resolveExtensionDistIntegrity,
    setRegistryVersionAdmission: client.setRegistryVersionAdmission,
  };
});
vi.mock("@/lib/deployment-registry-config", () => ({
  loadDeploymentRegistryConfig: () => ({ publicRegistryUrl: "https://registry.cinatra.ai" }),
}));
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: () => ({
    instanceNamespace: "acme",
    tokenCiphertext: "cipher",
    tokenIv: "iv",
    registryUrl: "http://verdaccio.test:4873",
  }),
}));
vi.mock("@/lib/instance-secrets", () => ({ decryptSecret: () => "decrypted-token" }));
vi.mock("@/lib/gatekept-install", () => ({
  isGatekeptInstallEnabled: () => false,
  resolveGatekeptInstallConfig: async () => {
    throw new Error("the marketplace road is off in these states");
  },
}));
vi.mock("@/lib/marketplace-credentials", () => ({
  VendorCredentialsMissingError: class VendorCredentialsMissingError extends Error {
    constructor(message: string, readonly code = "VENDOR_CREDENTIALS_MISSING") {
      super(message);
    }
  },
}));
vi.mock("@/lib/database", () => ({
  readMetadataValueFromDatabase: (key: string, fallback: unknown) =>
    state.records.has(key) ? state.records.get(key) : fallback,
  writeMetadataValueIfAbsentToDatabase: () => undefined,
}));

import { fetchRegistryExtensionSummary } from "@/lib/extension-install-batch";
import {
  NO_SATISFYING_VERSION_CODE,
  defaultOrgPlatformChain,
  planDependencyInstall,
  type DependencyPlanDeps,
  type RowOwnership,
} from "@/lib/extension-dependency-plan";
import { WORKSPACE_ANCHOR_ROW_OWNERSHIP } from "@cinatra-ai/extensions/install-access-target";
import { isAutoInstallableEdge } from "@cinatra-ai/extensions/dependency-closure";
import { parseManifestDependencyEdges } from "@cinatra-ai/extensions/manifest-dependencies";
import type { InstalledExtension } from "@cinatra-ai/extensions/canonical-types";
// Registers the real listing rule with the registry client (as the host does).
import "@/lib/verdaccio-config";

const ROOT = "@acme/app";
const LIB = "@acme/lib";
const OTHER = "@acme/other";
const ORG = "org-1";

const edgeTo = (packageName: string, range: string) => ({
  packageName,
  edgeType: "runtime",
  versionConstraint: { kind: "semver-range", range },
  requirement: "required",
});

/** The record this instance wrote when it published name@version (the bytes the made-up registry serves). */
function recordPublish(packageName: string, version: string) {
  state.records.set(`instance_local_publish:${packageName}@${version}`, { integrity: `sha512-${packageName}-${version}` });
}

function row(
  packageName: string,
  version: string,
  organizationId: string | null = ORG,
  over: Partial<Pick<InstalledExtension, "kind" | "status" | "ownerLevel">> = {},
): InstalledExtension {
  return {
    id: `row-${packageName}-${version}-${organizationId}-${over.kind ?? "agent"}-${over.status ?? "active"}`,
    packageName,
    ownerLevel: over.ownerLevel ?? (organizationId ? "organization" : "platform"),
    ownerId: organizationId,
    organizationId,
    kind: over.kind ?? "agent",
    status: over.status ?? "active",
    source: { type: "verdaccio", version, registryUrl: "http://verdaccio.test:4873" },
    version,
    isDefault: true,
    requiredInProd: false,
    dependencies: [],
    manifestHash: null,
  } as unknown as InstalledExtension;
}

/**
 * The real planner over the real registry read; only the installed rows are the
 * test's. The scope ancestry is the extension saga's own seam (the
 * [organization, platform] binary of the tuple's organization).
 */
function plan(installed: InstalledExtension[], rowOwnership?: RowOwnership) {
  const deps: DependencyPlanDeps = {
    fetchSummary: fetchRegistryExtensionSummary,
    parseEdges: (manifest, packageName) => parseManifestDependencyEdges(manifest, { packageName }).edges,
    isAutoInstallableEdge,
    readInstalledRows: async () => installed,
    resolveScopeAncestry: (ro) => defaultOrgPlatformChain(ro.organizationId),
  };
  return planDependencyInstall(
    { root: { packageName: ROOT, version: "1.0.0" }, orgId: ORG, closure: null, ...(rowOwnership ? { rowOwnership } : {}) },
    deps,
  );
}

/** The root of every state names @acme/lib by `range` and @acme/other by "^2.0.0". */
function world(range: string, lib: Record<string, { kind?: string }>, rootKind = "agent") {
  state.registry = {
    [ROOT]: {
      "1.0.0": { kind: rootKind, dependencies: [edgeTo(LIB, range), edgeTo(OTHER, "^2.0.0")] },
    },
    [LIB]: lib,
    [OTHER]: { "2.0.0": { kind: "agent" }, "2.1.0": { kind: "agent" } },
  };
  recordPublish(ROOT, "1.0.0");
  recordPublish(OTHER, "2.0.0");
  recordPublish(OTHER, "2.1.0");
}

const member = (p: Awaited<ReturnType<typeof plan>>, name: string) => p.ordered.find((m) => m.packageName === name);

beforeEach(() => {
  for (const name of ["CINATRA_AGENT_REGISTRY_URL", "CINATRA_AGENT_REGISTRY_TOKEN", "CINATRA_AGENT_REGISTRY_SCOPE", "CINATRA_AGENT_REGISTRY_UI_URL"]) {
    vi.stubEnv(name, "");
  }
  vi.stubEnv("HOME", "/nonexistent-6400");
  state.registry = {};
  state.records.clear();
  state.registryDown = false;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("an installed own-scope dependency without a publish record satisfies a range (cinatra#6400)", () => {
  it("the installed version is in the range: planned as already installed, the highest INSTALLED one, nothing of the dependency is installed", async () => {
    // The registry lists 1.0.0, 1.1.0, 1.2.0 and 2.0.0 of @acme/lib; none carries a record
    // (published by the source tools). 1.1.0 is the one installed.
    world("^1.0.0", {
      "1.0.0": { kind: "agent" },
      "1.1.0": { kind: "agent" },
      "1.2.0": { kind: "agent" },
      "2.0.0": { kind: "agent" },
    });
    const p = await plan([row(LIB, "1.1.0"), row(OTHER, "2.0.0")]);

    expect(member(p, LIB)).toMatchObject({ version: "1.1.0", alreadyInstalled: true, action: "install" });
    // The other package is unaffected: installed at 2.0.0 with its record, the range ^2.0.0 resolves to 2.1.0 as before.
    expect(member(p, OTHER)).toMatchObject({ version: "2.1.0" });
    expect(p.ordered[p.ordered.length - 1]).toMatchObject({ packageName: ROOT, alreadyInstalled: false });
  });

  it("an installed version OUTSIDE the range is refused, as before", async () => {
    world("^1.0.0", { "1.0.0": { kind: "agent" }, "1.1.0": { kind: "agent" }, "2.0.0": { kind: "agent" } });
    await expect(plan([row(LIB, "2.0.0"), row(OTHER, "2.0.0")])).rejects.toThrow(
      /no published version of @acme\/lib satisfies "\^1\.0\.0"/,
    );
  });

  it("no installed version: refused, and a version the registry hides is never planned for install", async () => {
    world("^1.0.0", { "1.0.0": { kind: "agent" }, "1.1.0": { kind: "agent" } });
    await expect(plan([row(OTHER, "2.0.0")])).rejects.toThrow(/no published version of @acme\/lib satisfies/);
  });

  it("a newer version the registry lists WITH its record decides, as before (the installed one is not preferred)", async () => {
    world("^1.0.0", { "1.0.0": { kind: "agent" }, "1.1.0": { kind: "agent" }, "1.3.0": { kind: "agent" } });
    recordPublish(LIB, "1.3.0");
    const p = await plan([row(LIB, "1.1.0"), row(OTHER, "2.0.0")]);
    expect(member(p, LIB)).toMatchObject({ version: "1.3.0", alreadyInstalled: false, action: "update" });
  });

  it("the installed version carries its record: the same answer as before", async () => {
    world("^1.0.0", { "1.0.0": { kind: "agent" }, "1.1.0": { kind: "agent" }, "1.2.0": { kind: "agent" } });
    recordPublish(LIB, "1.1.0");
    const p = await plan([row(LIB, "1.1.0"), row(OTHER, "2.0.0")]);
    expect(member(p, LIB)).toMatchObject({ version: "1.1.0", alreadyInstalled: true });
  });

  it("a record for other bytes hides the version too; the installed one still satisfies the range", async () => {
    world("^1.0.0", { "1.0.0": { kind: "agent" }, "1.1.0": { kind: "agent" } });
    state.records.set(`instance_local_publish:${LIB}@1.1.0`, { integrity: "sha512-other-bytes" });
    const p = await plan([row(LIB, "1.1.0"), row(OTHER, "2.0.0")]);
    expect(member(p, LIB)).toMatchObject({ version: "1.1.0", alreadyInstalled: true });
  });

  it("the registry's manifest names another kind than the installed row has: refused", async () => {
    world("^1.0.0", { "1.0.0": { kind: "agent" }, "1.1.0": { kind: "agent" } });
    const installedAsConnector = { ...row(LIB, "1.1.0"), kind: "connector" } as InstalledExtension;
    await expect(plan([installedAsConnector, row(OTHER, "2.0.0")])).rejects.toThrow(
      /no published version of @acme\/lib satisfies/,
    );
  });

  it("a row of another organization is not this install's: refused", async () => {
    world("^1.0.0", { "1.0.0": { kind: "agent" }, "1.1.0": { kind: "agent" } });
    await expect(plan([row(LIB, "1.1.0", "org-2"), row(OTHER, "2.0.0")])).rejects.toThrow(
      /no published version of @acme\/lib satisfies/,
    );
  });

  it("a platform row is: the install's scope falls back to the platform", async () => {
    world("^1.0.0", { "1.0.0": { kind: "agent" }, "1.1.0": { kind: "agent" } });
    const p = await plan([row(LIB, "1.1.0", null), row(OTHER, "2.0.0")]);
    expect(member(p, LIB)).toMatchObject({ version: "1.1.0", alreadyInstalled: true });
  });

  // #9267: the installed row overrides the version of the image, so only its version counts.
  it.each([
    { image: "1.1.0", installed: "1.0.0" },
    { image: "1.0.0", installed: "1.1.0" },
  ])("beside a bundled $image the installed $installed is the one that counts", async ({ image, installed }) => {
    world("^1.0.0", { "1.0.0": { kind: "agent" }, "1.1.0": { kind: "agent" } });
    const bundled = { ...row(LIB, image, null), source: { type: "bundled", packageName: LIB, version: image } } as InstalledExtension;
    const p = await plan([bundled, row(LIB, installed, null, { ownerLevel: "workspace" }), row(OTHER, "2.0.0")]);
    expect(member(p, LIB)).toMatchObject({ version: installed, alreadyInstalled: true });
  });

  it("an installed version the registry no longer lists is refused (nothing to read it from)", async () => {
    world("^1.0.0", { "1.0.0": { kind: "agent" }, "2.0.0": { kind: "agent" } });
    await expect(plan([row(LIB, "1.5.0"), row(OTHER, "2.0.0")])).rejects.toThrow(
      /no published version of @acme\/lib satisfies/,
    );
  });
});

describe("pre-releases and ranges that are not valid (cinatra#6400)", () => {
  it("an installed pre-release is not taken for a range that names none, as the registry does not take one", async () => {
    world("^1.0.0", { "1.0.0": { kind: "agent" }, "1.1.0-beta.1": { kind: "agent" } });
    await expect(plan([row(LIB, "1.1.0-beta.1"), row(OTHER, "2.0.0")])).rejects.toThrow(
      /no published version of @acme\/lib satisfies/,
    );
  });

  it("an installed pre-release is taken when the range itself names a pre-release of that version", async () => {
    world(">=1.1.0-beta.0 <2.0.0", { "1.0.0": { kind: "agent" }, "1.1.0-beta.1": { kind: "agent" } });
    const p = await plan([row(LIB, "1.1.0-beta.1"), row(OTHER, "2.0.0")]);
    expect(member(p, LIB)).toMatchObject({ version: "1.1.0-beta.1", alreadyInstalled: true });
  });

  it("a range that is not valid is refused whatever is installed", async () => {
    world("not a range", { "1.0.0": { kind: "agent" }, "1.1.0": { kind: "agent" } });
    await expect(plan([row(LIB, "1.1.0"), row(OTHER, "2.0.0")])).rejects.toThrow();
  });
});

describe("only 'no listed version satisfies' is answered from the installed rows (cinatra#6400)", () => {
  it("a registry that cannot be read is not: the read error stands", async () => {
    world("^1.0.0", { "1.0.0": { kind: "agent" }, "1.1.0": { kind: "agent" } });
    state.registryDown = true;
    await expect(plan([row(LIB, "1.1.0"), row(OTHER, "2.0.0")])).rejects.toThrow(/cannot be reached/);
  });

  it("the registry read marks the refusal with the code the planner reads", async () => {
    world("^1.0.0", { "1.0.0": { kind: "agent" } });
    const refusal = await fetchRegistryExtensionSummary(LIB, "^3.0.0").catch((e: unknown) => e);
    expect(NO_SATISFYING_VERSION_CODE).toBe("NO_SATISFYING_VERSION");
    expect((refusal as { code?: string }).code).toBe("NO_SATISFYING_VERSION");
  });
});

// What the member is judged by is what the planner itself uses for that member
// (cinatra#6400): the anchor for its kind, that anchor's scope chain, the nearest
// level that holds a live row, and the kind the registry's manifest names.
describe("the installed dependency is judged in the member's own scope, with the planner's precedence (cinatra#6400)", () => {
  const RANGE_LIB = { "1.0.0": { kind: "agent" }, "1.1.0": { kind: "agent" }, "1.2.0": { kind: "agent" } };

  it("a workspace-anchored root: the agent dependency installed in the active organization is taken", async () => {
    world("^1.0.0", RANGE_LIB, "artifact");
    const p = await plan([row(LIB, "1.1.0", ORG), row(OTHER, "2.1.0", ORG)], { ...WORKSPACE_ANCHOR_ROW_OWNERSHIP });
    expect(member(p, LIB)).toMatchObject({ version: "1.1.0", alreadyInstalled: true, action: "install" });
    // The planner placed the agent member in the installer's organization, not at the workspace.
    expect(member(p, LIB)!.rowOwnership.organizationId).toBe(ORG);
  });

  it("a workspace-anchored root: the agent member's ladder is [organization, platform], so a platform row is found too, an organization row first", async () => {
    world("^1.0.0", RANGE_LIB, "artifact");
    const platformOnly = await plan([row(LIB, "1.2.0", null), row(OTHER, "2.1.0", ORG)], { ...WORKSPACE_ANCHOR_ROW_OWNERSHIP });
    expect(member(platformOnly, LIB)).toMatchObject({ version: "1.2.0", alreadyInstalled: true });
    const both = await plan([row(LIB, "1.1.0", ORG), row(LIB, "1.2.0", null), row(OTHER, "2.1.0", ORG)], {
      ...WORKSPACE_ANCHOR_ROW_OWNERSHIP,
    });
    expect(member(both, LIB)).toMatchObject({ version: "1.1.0", alreadyInstalled: true });
  });

  it("a nearer row decides over an ancestor's higher version: the organization's 1.0.0 is taken, not the platform's 1.2.0", async () => {
    world("^1.0.0", RANGE_LIB);
    const p = await plan([row(LIB, "1.0.0", ORG), row(LIB, "1.2.0", null), row(OTHER, "2.1.0", ORG)]);
    expect(member(p, LIB)).toMatchObject({ version: "1.0.0", alreadyInstalled: true, action: "install" });
  });

  it("a nearer row that is out of range shadows the ancestor's in-range one: the original refusal stands", async () => {
    world("^1.0.0", { ...RANGE_LIB, "2.0.0": { kind: "agent" } });
    await expect(plan([row(LIB, "2.0.0", ORG), row(LIB, "1.2.0", null), row(OTHER, "2.1.0", ORG)])).rejects.toThrow(
      /no published version of @acme\/lib satisfies "\^1\.0\.0"/,
    );
  });

  it("another organization's row and an archived row at the same version with a different kind are ignored: the valid row is taken", async () => {
    world("^1.0.0", RANGE_LIB);
    const p = await plan([
      row(LIB, "1.1.0", ORG),
      row(LIB, "1.1.0", "org-2", { kind: "connector" }),
      row(LIB, "1.1.0", ORG, { kind: "connector", status: "archived" }),
      row(OTHER, "2.1.0", ORG),
    ]);
    expect(member(p, LIB)).toMatchObject({ version: "1.1.0", alreadyInstalled: true });
  });

  it("an archived row alone is not installed: refused", async () => {
    world("^1.0.0", RANGE_LIB);
    await expect(plan([row(LIB, "1.1.0", ORG, { status: "archived" }), row(OTHER, "2.1.0", ORG)])).rejects.toThrow(
      /no published version of @acme\/lib satisfies/,
    );
  });

  it("a manifest without a kind is refused, as before: a hidden installed connector is not taken as an agent", async () => {
    world("^1.0.0", { "1.0.0": { kind: "connector" }, "1.1.0": {} });
    await expect(plan([row(LIB, "1.1.0", ORG, { kind: "connector" }), row(OTHER, "2.1.0", ORG)])).rejects.toThrow(
      /no published version of @acme\/lib satisfies/,
    );
  });

  it("a manifest with a kind the registry does not recognise is refused, as before", async () => {
    world("^1.0.0", { "1.0.0": { kind: "agent" }, "1.1.0": { kind: "widget" } });
    await expect(plan([row(LIB, "1.1.0", ORG), row(OTHER, "2.1.0", ORG)])).rejects.toThrow(
      /no published version of @acme\/lib satisfies/,
    );
  });
});
