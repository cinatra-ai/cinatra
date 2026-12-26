import { identityClaimMockFrom } from "./helpers/identity-claim-mock";
/**
 * A FAILED UPDATE TO ANOTHER VERSION LEAVES THE INSTALLED AGENT AS IT WAS
 * (cinatra#5567).
 *
 * The update is asked of the extension dispatcher, as the screens, the tools and
 * the automatic update ask it. NOT MOCKED: the dispatcher with its compensation,
 * the agent handler, the agent installer for one package and for a package with
 * its dependencies, and the runtime files in a temporary folder. The database
 * tables (installation, template, versions, skills) stand in memory, and the
 * install pipeline in front of the handler is a stand-in that records the version.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PACK = "@acme-agents/list-organizer-agent";
const OLD_EDGES = [
  {
    packageName: "@acme-agents/old-connector",
    kind: "connector",
    edgeType: "runtime",
    versionConstraint: { kind: "semver-range", range: "^1.0.0" },
    requirement: "required",
  },
];

type Skill = Record<string, unknown> & { id: string };
const state = vi.hoisted(() => ({
  root: "",
  storeVersion: "1.0.0",
  rows: [] as Record<string, unknown>[],
  template: null as Record<string, unknown> | null,
  versions: [] as string[],
  skills: [] as Skill[],
  inBatch: false,
  servedAtReload: [] as string[],
}));

// --- the installation table and the pipeline in front of the handler --------
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async () => state.rows),
  readInstalledExtensionById: vi.fn(async (id: string) => state.rows.find((r) => r.id === id) ?? null),
  listInstalledExtensions: vi.fn(async () => state.rows),
}));
vi.mock("@cinatra-ai/extensions/lifecycle-primitive", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  restoreExtensionDependencies: async (id: string, snapshot: typeof state.rows) => {
    const row = state.rows.find((r) => r.id === id)!;
    row.dependencyEdges = snapshot;
    row.dependencies = snapshot.map(({ resolvedInstallId: _id, resolutionReason: _reason, ...edge }) => edge);
  },
}));
const edges = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock("@cinatra-ai/extensions/manifest-dependencies", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  writeDependencyEdgesToCanonicalRows: edges.write,
}));
vi.mock("../../../extensions/src/activate-hook", () => ({
  fireExtensionActivate: vi.fn(async (_pkg: string, _org: string | null, version: string) => {
    const previousVersion = state.storeVersion;
    const source = state.rows[0].source;
    state.storeVersion = version;
    state.rows[0].source = { ...(source as object), version };
    return {
      finalized: true,
      activated: false,
      restorePrevious: async () => {
        state.storeVersion = previousVersion;
        state.rows[0].source = source;
        return { complete: true };
      },
    };
  }),
}));
vi.mock("@/lib/extension-store-payload", () => ({
  resolveFinalizedStorePayload: vi.fn(async () => ({
    storeDir: path.join(state.root, "store", state.storeVersion),
    digest: "d".repeat(128),
    version: state.storeVersion,
    registryUrl: null,
  })),
}));
vi.mock("@/lib/extension-dependency-plan", () => ({
  planDependencyInstall: vi.fn(async (input: { root: { packageName: string; version: string } }) => ({
    ordered: [{ ...input.root, action: "update", alreadyInstalled: false }],
    memberKinds: new Map([[input.root.packageName, "agent"]]),
  })),
}));
vi.mock("@cinatra-ai/extensions/destination-resolver", () => ({
  resolveInstallEnvironment: vi.fn(async () => ({
    args: ["--//registry.test/:_authToken=t"],
    registryUrl: "https://registry.test",
    routingMode: "shared-acl",
  })),
}));

// --- the template, version and skill tables ----------------------------------
const createVersion = vi.hoisted(() => vi.fn());
vi.mock("../store", () => ({
  readAgentTemplateByPackageName: async () => state.template,
  updateAgentTemplate: async (_id: string, patch: Record<string, unknown>) => {
    const set = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    delete set.recordSeededFlowDigest;
    if (patch.recordSeededFlowDigest) set.seededFlowDigest = "digest-of-the-new-flow";
    state.template = { ...state.template, ...set };
    return state.template;
  },
  createAgentVersion: createVersion,
}));
// The claim answers with the identity columns only, as the store's projection does.
vi.mock("../agent-template-identity", async () =>
  identityClaimMockFrom(() => {
    const { id, orgId, ownerLevel, ownerId, status, packageVersion, lifecycleConfig } = state.template ?? {};
    return (id ? { id, orgId, ownerLevel, ownerId, status, packageVersion, lifecycleConfig } : null) as never;
  }),
);
const deleteAgentTemplate = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/agents", async () => ({
  installAgentFromPackage: (await import("../install-from-package")).installAgentFromPackage,
  installAgentPackageWithDependencies: (await import("../install-package-with-dependencies"))
    .installAgentPackageWithDependencies,
  withInstallLock: (_name: string, fn: () => unknown) => fn(),
  isSagaOwnedFanoutActive: () => state.inBatch,
  deleteAgentTemplate,
  readAgentTemplateByPackageName: async () => state.template,
  updateAgentTemplate: vi.fn(),
  readActiveExtensionTemplates: vi.fn(async () => []),
  readArchivedExtensionTemplates: vi.fn(async () => []),
}));
const upsertSkill = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/skills", () => ({
  upsertSkill,
  readSkillsCatalog: async () => ({ skillPackages: [], skills: state.skills }),
  deleteAgentSkillsForSlugs: async (_slugs: string[], keepIds: string[] = []) => {
    state.skills = state.skills.filter((s) => keepIds.includes(s.id));
    return { deletedIds: [] };
  },
  parseFrontmatter: () => ({ attributes: {} }),
  enqueueInlineForAgent: vi.fn(),
  cleanupForAgent: vi.fn(),
}));

// --- leaves ------------------------------------------------------------------
vi.mock("../oas-compiler", () => ({
  compileOasAgentJson: async (input: { packageName: string }) => ({
    ok: true,
    value: {
      approvalPolicy: { steps: [] },
      inputSchema: { type: "object", properties: { added: { type: "string" } } },
      outputSchema: null,
      prompt: "new prompt",
      packageName: input.packageName,
      packageVersion: state.storeVersion,
      agentDependencies: {},
      type: "leaf",
      compiledPlan: [],
      hitlScreens: [],
      hasArtifactBindings: false,
      artifactBindings: null,
      publishingSteps: [],
      llmConfig: null,
      toolboxes: [],
      agentSpecVersion: "26.1.0",
      triggerMode: "full",
      gatedSteps: [],
      cinatraConfig: null,
    },
  }),
}));
vi.mock("../agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => path.join(state.root, "mount"),
  resolveDevExtensionSourceRoot: () => path.join(state.root, "mount"),
}));
vi.mock("../wayflow-reload-client", () => ({
  triggerWayflowReload: vi.fn(async () => {
    state.servedAtReload.push(existsSync(agentFile("package.json")) ? flowOnDisk() : "none");
    return { ok: true, report: { failed: [] } };
  }),
}));

import { extensionRegistry } from "@cinatra-ai/extensions";
import { createAgentExtensionHandler } from "../extension-handler";

const agentFile = (file: string) =>
  path.join(state.root, "mount", "acme-agents", "list-organizer-agent", file);
const flowOnDisk = () => JSON.parse(readFileSync(agentFile("package.json"), "utf8")).version as string;

/** A pack of `version` as the store holds it, with a skill of each given name. */
function packInStore(version: string, skills: string[]) {
  const dir = path.join(state.root, "store", version);
  mkdirSync(path.join(dir, "cinatra"), { recursive: true });
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: PACK,
      version,
      cinatra: {
        kind: "agent",
        packageType: "agent",
        manifestVersion: 1,
        type: "leaf",
        dependencies: [],
        sourceTemplateId: "t",
        sourceVersionId: "v",
        sourceVersionNumber: 1,
        ownerOrgId: null,
        riskLevel: "low",
        toolAccess: [],
        hasApprovalGates: false,
      },
    }),
  );
  writeFileSync(
    path.join(dir, "cinatra", "oas.json"),
    JSON.stringify({
      component_type: "Flow",
      id: "flow",
      name: `List organizer ${version}`,
      inputs: [],
      start_node: { $component_ref: "start" },
      $referenced_components: { start: { component_type: "StartNode", id: "start", inputs: [] } },
    }),
  );
  for (const skill of skills) {
    mkdirSync(path.join(dir, "skills", skill), { recursive: true });
    writeFileSync(path.join(dir, "skills", skill, "SKILL.md"), `# ${skill} ${version}`);
  }
}

const actor = { actorType: "human", source: "ui", userId: "u1", orgId: "org-1" } as never;
const update = () =>
  extensionRegistry.update(
    "agent",
    { registryUrl: "https://registry.test", packageName: PACK, version: "2.0.0" } as never,
    actor,
  );

const skillId = (name: string) => `custom:acme-agents-list-organizer-agent:${name}`;
const storedSkills = () =>
  state.skills.map(({ id, content, accessPolicy }) => ({ id, content, accessPolicy }));
const snapshot = () =>
  structuredClone({
    template: state.template,
    rows: state.rows,
    versions: state.versions,
    skills: storedSkills(),
  });

let before: ReturnType<typeof snapshot>;
beforeEach(() => {
  vi.clearAllMocks();
  state.root = mkdtempSync(path.join(tmpdir(), "failed-update-"));
  state.storeVersion = "1.0.0";
  state.inBatch = false;
  state.servedAtReload = [];
  packInStore("1.0.0", ["sorting"]);
  packInStore("2.0.0", ["naming", "sorting"]);
  mkdirSync(path.dirname(agentFile("x")), { recursive: true });
  writeFileSync(agentFile("package.json"), JSON.stringify({ name: PACK, version: "1.0.0" }));
  state.template = {
    id: "tpl-1",
    packageName: PACK,
    packageVersion: "1.0.0",
    name: "List organizer 1.0.0",
    description: null,
    sourceNl: "old",
    compiledPlan: [],
    inputSchema: { type: "object", properties: {} },
    outputSchema: null,
    approvalPolicy: { steps: [] },
    type: "leaf",
    taskSpec: "old prompt",
    lgGraphCode: null,
    lgGraphId: null,
    executionProvider: "default",
    status: "active",
    orgId: "org-1",
    ownerLevel: "organization",
    ownerId: "org-1",
    lifecycleConfig: '{"repairCapable":true}',
    hasArtifactBindings: true,
    artifactBindings: null,
    publishingSteps: null,
    publishRows: null,
    agentDependencies: {},
    connectorDependencies: { "@acme-agents/old-connector": { range: "^1.0.0", requirement: "required" } },
    hitlScreens: null,
    seededFlowDigest: "digest-of-the-old-flow",
    agentAuthPolicy: { runPolicy: "kept" },
  };
  state.versions = ["version-of-1.0.0"];
  state.rows = [
    {
      id: "iext-1",
      packageName: PACK,
      ownerLevel: "organization",
      ownerId: "org-1",
      organizationId: "org-1",
      kind: "agent",
      status: "active",
      source: {
        type: "verdaccio",
        registryUrl: "https://registry.test",
        packageName: PACK,
        version: "1.0.0",
        integrity: `sha512-${"a".repeat(86)}==`,
      },
      dependencies: OLD_EDGES,
      dependencyEdges: OLD_EDGES.map((edge) => ({ ...edge, resolvedInstallId: "old", resolutionReason: "scoped:org" })),
    },
  ];
  state.skills = [
    {
      id: skillId("sorting"),
      level: "agent",
      name: "sorting",
      description: "How to sort",
      content: "# sorting 1.0.0",
      agentId: PACK,
      prefillText: "-",
      isCustom: true,
      accessPolicy: { runPolicy: "admins" },
    },
  ];
  deleteAgentTemplate.mockImplementation(async () => {
    state.template = null;
    return true;
  });
  createVersion.mockImplementation(async (input: { id: string }) => {
    state.versions.push(input.id);
  });
  edges.write.mockImplementation(async (targets: { id: string }[], next: unknown[]) => {
    for (const row of state.rows) {
      if (!targets.some((t) => t.id === row.id)) continue;
      row.dependencies = next;
      row.dependencyEdges = next;
    }
    return { patchedRowIds: [] };
  });
  // As the store does: an existing row keeps its access settings.
  upsertSkill.mockImplementation(async (input: Record<string, unknown>) => {
    const id = input.skillId as string;
    const held = state.skills.find((s) => s.id === id);
    const row = { ...held, ...input, id, level: "agent" } as Skill;
    state.skills = [...state.skills.filter((s) => s.id !== id), row];
    return row;
  });
  extensionRegistry._resetForTesting();
  extensionRegistry.register(createAgentExtensionHandler());
  before = snapshot();
});
afterEach(() => rmSync(state.root, { recursive: true, force: true }));

function expectOldVersionInPlace() {
  expect(snapshot()).toEqual(before);
  expect(flowOnDisk()).toBe("1.0.0");
  // No copy of either version is left beside the agent.
  expect(readdirSync(path.join(state.root, "mount", "acme-agents"))).toEqual(["list-organizer-agent"]);
  expect(deleteAgentTemplate).not.toHaveBeenCalled();
  // Whatever the runtime was told to load last is the old version's files.
  expect(state.servedAtReload.at(-1) ?? "1.0.0").toBe("1.0.0");
}

/** Every skill is written, and the registration fails after the last one. */
function failAtTheLastSkill() {
  const write = upsertSkill.getMockImplementation()!;
  upsertSkill.mockImplementation(async (input: { content: string }) => {
    const row = await write(input);
    if (input.content === "# sorting 2.0.0") throw new Error("skill store error");
    return row;
  });
}

describe.each([
  ["asked for on its own", false],
  ["asked for by an install with several packages", true],
])("an update to another version %s", (_label, inBatch) => {
  beforeEach(() => {
    state.inBatch = inBatch;
  });

  it("replaces the installed version when nothing fails", async () => {
    await update();

    expect(state.template).toMatchObject({
      id: "tpl-1",
      packageVersion: "2.0.0",
      taskSpec: "new prompt",
      agentAuthPolicy: { runPolicy: "kept" },
    });
    expect(state.rows[0]).toMatchObject({ source: { version: "2.0.0" }, dependencies: [] });
    expect(flowOnDisk()).toBe("2.0.0");
    expect(state.versions).toHaveLength(2);
    expect(storedSkills().sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: skillId("naming"), content: "# naming 2.0.0", accessPolicy: undefined },
      { id: skillId("sorting"), content: "# sorting 2.0.0", accessPolicy: { runPolicy: "admins" } },
    ]);
  });

  it("whose skills cannot be registered leaves the old version", async () => {
    failAtTheLastSkill();
    await expect(update()).rejects.toThrow("skill store error");
    expectOldVersionInPlace();
  });

  it("whose new version row cannot be written leaves the old version", async () => {
    createVersion.mockRejectedValue(new Error("version insert failed"));
    await expect(update()).rejects.toThrow("version insert failed");
    expectOldVersionInPlace();
  });

  it("whose dependencies cannot be recorded leaves the old version", async () => {
    edges.write.mockRejectedValueOnce(new Error("edge write failed"));
    await expect(update()).rejects.toThrow("edge write failed");
    expectOldVersionInPlace();
  });
});
