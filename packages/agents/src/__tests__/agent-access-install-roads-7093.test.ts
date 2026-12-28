/**
 * cinatra#7093: exercise both template writers without an explicit access policy.
 * Apply the store's scope rule to each captured create input, then check who
 * can start the agent and which members can access a run without co-owners.
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { identityClaimMockFrom } from "./helpers/identity-claim-mock";

let extractDir = "";
const PKG = "@example/agent-7093";

beforeEach(async () => {
  vi.clearAllMocks();
  extractDir = await mkdtemp(join(tmpdir(), "cinatra-install-roads-"));
  await mkdir(join(extractDir, "cinatra"));
  await writeFile(join(extractDir, "cinatra", "oas.json"), JSON.stringify({
    component_type: "Flow", id: "install-fixture", inputs: [],
    start_node: { $component_ref: "start" },
    $referenced_components: { start: { component_type: "StartNode", id: "start", inputs: [] } },
  }));
});
afterEach(async () => {
  await rm(extractDir, { recursive: true, force: true });
});

vi.mock("next/navigation", () => ({ redirect: () => { throw new Error("no redirect here"); } }));
vi.mock("@cinatra-ai/extensions/destination-resolver", () => ({
  resolvePublishDestination: async () => ({ registryUrl: "https://registry.test" }),
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@cinatra-ai/extensions/license-detection", () => ({
  detectSpdxLicense: async () => ({ tier: "permissive", spdxId: "Apache-2.0" }),
  LicenseDetectionRejectedError: class extends Error {},
  LicenseAcknowledgementRequiredError: class extends Error {},
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  logAuditEvent: vi.fn(async () => undefined),
}));
vi.mock("@cinatra-ai/extensions/manifest-dependencies", () => ({
  parseManifestDependencyEdges: vi.fn(() => ({ edges: [], source: "canonical" })),
  resolveLiveCanonicalEdgeTargets: vi.fn(async () => []),
  writeDependencyEdgesToCanonicalRows: vi.fn(async () => ({ patchedRowIds: [] })),
  versionConstraintToRange: (vc: { kind: string; range?: string; version?: string; ref?: string }) =>
    vc.kind === "semver-range" ? vc.range! : vc.kind === "exact" ? vc.version! : vc.ref!,
}));
vi.mock("@cinatra-ai/extensions/required-in-prod", () => ({
  checkRequiredExtensionVersionPin: () => ({ ok: true }),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: vi.fn(async () => []),
}));
vi.mock("@cinatra-ai/extensions/agent-produces-reader", () => ({
  readAgentProducesFromPackageManifest: () => [],
}));

vi.mock("@cinatra-ai/registries", () => ({
  isSafePathSegment: () => true,
  assertSafePathSegment: () => {},
  ensureConfig: (c: unknown) =>
    c ?? { registryUrl: "https://registry.cinatra.ai", packageScope: "@cinatra-ai", token: "t", uiUrl: null },
  resolveMaxSatisfyingVersion: async () => "1.0.0",
  getPublishedExtensionSummary: async () => ({ kind: "agent" as const, resolvedVersion: "1.0.0", manifest: null }),
  extractAgentPackage: async () => ({
    packageName: PKG,
    packageVersion: "1.0.0",
    tempDir: extractDir,
    manifest: {
      name: PKG,
      version: "1.0.0",
      cinatra: {
        packageType: "agent-package",
        manifestVersion: "1",
        type: "leaf",
              },
    },
    payload: {
      title: "Repairing agent",
      description: "d",
      template: { name: "Repairing agent", description: "d", sourceNl: "src" },
      version: { snapshot: { nodes: [] } },
    },
  }),
  cleanupExtractedAgentPackage: async () => {},
  dependencyScopePrefixesFor: () => ["@cinatra-ai/"],
  installPackageWithDependencies: async () => {
    throw new Error("not used in this test");
  },
}));

vi.mock("../verdaccio/package-contract", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../verdaccio/package-contract")>();
  return {
    ...actual,
    parseAgentPackageManifestForInstall: (x: unknown) => x,
    CINATRA_AGENT_PACKAGE_TYPE: "agent-package",
    CINATRA_AGENT_MANIFEST_VERSION: "1",
  };
});
vi.mock("../verdaccio/cli-flags", () => ({ buildRegistryAuthArgs: () => [] }));

const createTemplate = vi.fn(async (input: { id?: string }) => ({ id: input.id ?? "tpl" }));
const readTemplate = vi.fn(async (): Promise<{ id: string; status: string } | null> => null);
const updateTemplate = vi.fn(async (..._a: unknown[]) => {});
vi.mock("../store", () => ({
  readAgentTemplateByPackageName: (...a: unknown[]) => readTemplate(...(a as [])),
  createAgentTemplate: (input: unknown) => createTemplate(input as { id?: string }),
  updateAgentTemplateOrigin: vi.fn(async () => {}),
  // cinatra#2616: the install/import paths now treat a null result as a
  // REFUSAL, so the stub must return the row it "updated".
  updateAgentTemplate: async (...a: unknown[]) =>
    (await updateTemplate(...(a as []))) ?? { id: (a as [string])[0] },
  updateAgentTemplatePackageVersion: vi.fn(async () => {}),
  createAgentVersion: (...a: unknown[]) => createVersion(...(a as [])),
}));
const createVersion = vi.fn(async (..._a: unknown[]) => {});
vi.mock("../agent-template-identity", async () => identityClaimMockFrom((n: string) => (readTemplate as (p?: string) => unknown)(n) as never));

vi.mock("../oas-compiler", () => ({
  compileOasAgentJson: async () => ({
    ok: true,
    value: {
      approvalPolicy: { steps: [] },
      inputSchema: { type: "object", properties: {} },
      outputSchema: null,
      prompt: null,
      packageName: PKG,
      packageVersion: "1.0.0",
      agentDependencies: {},
      type: "leaf",
      compiledPlan: [],
      hitlScreens: [],
      llmConfig: null,
      toolboxes: [],
      agentSpecVersion: "26.1.0",
      triggerMode: "full",
      gatedSteps: [],
      cinatraConfig: null,
    },
  }),
}));
vi.mock("@cinatra-ai/objects/registry", () => ({ objectTypeRegistry: { resolve: () => null } }));
vi.mock("../agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => "/tmp/agents-fixture",
  resolveDevExtensionSourceRoot: () => "/tmp/agents-fixture",
}));
vi.mock("../materialize-agent-package", () => ({
  materializeAgentPackageToDisk: async () => ({
    materialized: true,
    targetDir: "/tmp/agents-fixture/pkg",
    wasReinstall: false,
  }),
  commitMaterialize: async () => {},
  rollbackMaterialize: async () => {},
  withInstallLock: async (_pkg: string, fn: () => Promise<unknown>) => fn(),
  withGlobalExtensionLifecycleLock: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("../wayflow-reload-client", () => ({
  triggerWayflowReload: async () => ({
    ok: true,
    report: { agents: 1, added: [PKG.slice(1)], changed: [], removed: [], failed: [] },
  }),
}));

import { installAgentFromPackage } from "../install-from-package";
import { importAgentTemplateCore } from "../import-agent-core";
import { createZipBuffer } from "../zip-helpers";
import {
  DEFAULT_AGENT_AUTH_POLICY,
  enforceRunAccess,
  evaluateActorWithinAgentTemplateScope,
  resolveEffectivePolicy,
  withDeterminateInstallScope,
} from "../auth-policy";

const ORG = "aaaaaaaa-0000-4000-8000-0000000000a1";
const OTHER_ORG = "bbbbbbbb-0000-4000-8000-0000000000b1";
const TEAM = "cccccccc-0000-4000-8000-0000000000c1";
const PROJECT = "dddddddd-0000-4000-8000-0000000000d1";

type Person = { org: string; teams: string[]; projects: string[] };
const PEOPLE: Record<string, Person> = {
  installer: { org: ORG, teams: [], projects: [] },
  teammate: { org: ORG, teams: [TEAM], projects: [] },
  "project member": { org: ORG, teams: [], projects: [PROJECT] },
  member: { org: ORG, teams: [], projects: [] },
  outsider: { org: OTHER_ORG, teams: [], projects: [] },
};
const grants = (p: Person) => p.projects.map((projectId) => ({ projectId, effectiveRole: "write" as const, accessSource: "user" as const }));
const startsWith = (row: Record<string, unknown>) =>
  Object.keys(PEOPLE).filter((id) => {
    const p = PEOPLE[id]!;
    return evaluateActorWithinAgentTemplateScope(
      { id: "tpl", orgId: row.orgId ?? null, ownerLevel: row.ownerLevel ?? null, ownerId: row.ownerId ?? null } as never,
      {
        principalType: "HumanUser", principalId: id, organizationId: p.org, orgRole: "member",
        teamIds: p.teams, projectGrants: grants(p), authSource: "ui", policyVersion: "v2",
      } as never,
    ).allowed;
  });

/** Check that the starter can perform every operation and list any allowed for other members. */
async function othersOnARun(row: Record<string, unknown>, starter: string): Promise<string[]> {
  const reached: string[] = [];
  const effectivePolicy = resolveEffectivePolicy(null, { agentAuthPolicy: (row.agentAuthPolicy ?? null) as never });
  expect(effectivePolicy).toEqual(DEFAULT_AGENT_AUTH_POLICY);
  for (const id of Object.keys(PEOPLE)) {
    const p = PEOPLE[id]!;
    for (const op of ["list", "read", "execute", "approveHitl", "respondToHitl", "editOutput", "cancel", "share"] as const) {
      const asked = enforceRunAccess(
        { id: "run", runBy: starter, orgId: ORG, effectivePolicy, coOwnerUserIds: [] },
        { actorType: "human", source: "ui", userId: id, platformRole: "member" },
        op,
        { platformRole: "member", orgRole: "member", actorOrganizationId: p.org, teamIds: p.teams, projectGrants: grants(p) },
      );
      if (id === starter) {
        await expect(asked, `${starter}: ${op}`).resolves.toBeUndefined();
        continue;
      }
      try {
        await asked;
        reached.push(`${id}: ${op}`);
      } catch (err) {
        expect((err as { name?: string }).name).toBe("AuthzError");
      }
    }
  }
  return reached;
}

/** The row the registry, repository and upload installs write for a chosen scope. */
async function installed(ownerLevel: string, ownerId: string): Promise<Record<string, unknown>> {
  await installAgentFromPackage({ packageName: PKG, orgId: ORG, ownerLevel, ownerId, creatorId: "installer" } as never);
  // What reaches the store; the store itself adds the determinate scope to it.
  return withDeterminateInstallScope(createTemplate.mock.calls[0]![0] as never) as Record<string, unknown>;
}

async function expectOrganizationImport(options: NonNullable<Parameters<typeof importAgentTemplateCore>[2]>) {
  const zip = createZipBuffer([
    { name: "cinatra/oas.json", content: JSON.stringify({ agentspec_version: "26.1.0", component_type: "Flow", name: "Agent", metadata: { cinatra: { packageName: PKG } } }) },
    { name: "manifest.json", content: JSON.stringify({ version: 1 }) },
    { name: "package.json", content: JSON.stringify({ name: PKG, version: "1.0.0", license: "Apache-2.0", cinatra: { type: "flow" } }) },
  ]).toString("base64");
  await importAgentTemplateCore(zip, undefined, options);
  const input = createTemplate.mock.calls[0]![0];
  expect(input).toMatchObject({ orgId: ORG });
  const row = withDeterminateInstallScope(input as never) as Record<string, unknown>;
  expect({ level: row.ownerLevel, id: row.ownerId, setting: row.agentAuthPolicy ?? null }).toEqual({ level: "organization", id: ORG, setting: null });
  expect(startsWith(row)).toEqual(EVERYBODY_IN_THE_ORGANIZATION);
  expect(await othersOnARun(row, "member")).toEqual([]);
}

const EVERYBODY_IN_THE_ORGANIZATION = ["installer", "teammate", "project member", "member"];
const SCOPES: [string, string, string[]][] = [
  ["user", "installer", ["installer"]],
  ["team", TEAM, ["teammate"]],
  ["project", PROJECT, ["project member"]],
  ["organization", ORG, EVERYBODY_IN_THE_ORGANIZATION],
];
// A workspace install reaches the writer of an agent as an organization install (../extension-handler).

describe("an installed agent stores no access setting, and its install scope decides the start (cinatra#7093)", () => {
  it.each(SCOPES)("a registry, repository or upload install for the %s scope", async (level, id, who) => {
    const row = await installed(level, id);
    expect({ level: row.ownerLevel, id: row.ownerId, setting: row.agentAuthPolicy ?? null }).toEqual({ level, id, setting: null });
    expect(startsWith(row)).toEqual(who);
    expect(await othersOnARun(row, who[0]!)).toEqual([]);
  });

  it("writes the place chosen for an install, on a new agent and on an installed one (cinatra#7661)", async () => {
    const installedFor = { level: "team", id: TEAM } as const;
    const input = { packageName: PKG, orgId: ORG, ownerLevel: "team", ownerId: TEAM, creatorId: "installer" } as const;
    await installAgentFromPackage({ ...input, installedFor } as never);
    expect(createTemplate.mock.calls[0]![0]).toMatchObject({ installedFor });
    readTemplate.mockResolvedValue({ id: "tpl", status: "published" });
    await installAgentFromPackage({ ...input, installedFor } as never);
    await installAgentFromPackage(input as never);
    readTemplate.mockResolvedValue(null);
    const written = updateTemplate.mock.calls.map((call) => (call[1] as { installedFor?: unknown }).installedFor);
    // An install that names no place leaves the stored one.
    expect(written).toEqual([installedFor, undefined]);
  });

  it("derives organization scope from the claimant on an authenticated import", async () => {
    await expectOrganizationImport({
      redirect: false,
      creatorId: "installer",
      claimantOrgId: ORG,
      requireRuntimeMount: true,
    });
  });

  it("uses the explicit organization supplied by the development loader", async () => {
    await expectOrganizationImport({
      redirect: false,
      status: "published",
      orgId: ORG,
      licenseAcknowledged: false,
      lifecycleDeclarationAuthoritative: true,
    });
  });
});
