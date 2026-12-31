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
/** An agent that needs PACK. */
const DEPENDENT = "@acme-agents/planner-agent";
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
  /** The template of the agent that needs PACK, for an update that brings PACK along. */
  dependent: null as Record<string, unknown> | null,
}));

// --- the installation table and the pipeline in front of the handler --------
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async () => state.rows),
  readInstalledExtensionById: vi.fn(async (id: string) => state.rows.find((r) => r.id === id) ?? null),
  listInstalledExtensions: vi.fn(async () => state.rows),
}));
const edges = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock("@cinatra-ai/extensions/manifest-dependencies", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  writeDependencyEdgesToCanonicalRows: edges.write,
}));
vi.mock("../../../extensions/src/activate-hook", () => ({
  fireExtensionActivate: vi.fn(async (_pkg: string, _org: string | null, version: string) => {
    state.storeVersion = version;
    state.rows[0].source = { ...(state.rows[0].source as object), version };
    return { finalized: true, activated: false };
  }),
}));
vi.mock("@/lib/extension-store-payload", () => ({
  resolveFinalizedStorePayload: vi.fn(async ({ packageName }: { packageName: string }) => ({
    storeDir: path.join(state.root, "store", ...(packageName === DEPENDENT ? ["dependent"] : []), state.storeVersion),
    digest: "d".repeat(128),
    version: state.storeVersion,
    registryUrl: null,
  })),
}));
vi.mock("@/lib/extension-dependency-plan", () => ({
  planDependencyInstall: vi.fn(async (input: { root: { packageName: string; version: string } }) => ({
    ordered: [...(input.root.packageName === DEPENDENT ? [{ packageName: PACK, version: "2.0.0" }] : []), input.root].map(
      (member) => ({ ...member, action: "update", alreadyInstalled: false }),
    ),
    memberKinds: new Map([[PACK, "agent"], [DEPENDENT, "agent"]]),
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
  readAgentTemplateByPackageName: async (name: string) => (name === DEPENDENT ? state.dependent : state.template),
  updateAgentTemplate: async (id: string, patch: Record<string, unknown>) => {
    const set = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    delete set.recordSeededFlowDigest;
    if (patch.recordSeededFlowDigest) set.seededFlowDigest = "digest-of-the-new-flow";
    const slot = id === state.dependent?.id ? "dependent" : "template";
    state[slot] = { ...state[slot], ...set };
    return state[slot];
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
  readAgentTemplateByPackageName: async (name: string) => (name === DEPENDENT ? state.dependent : state.template),
  updateAgentTemplate: vi.fn(),
  readActiveExtensionTemplates: vi.fn(async () => []),
  readArchivedExtensionTemplates: vi.fn(async () => []),
}));
const upsertSkill = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/skills", async () => ({
  deriveSkillRegistration: (await vi.importActual<typeof import("../../../skills/src/extension-skill-resolver")>("../../../skills/src/extension-skill-resolver")).deriveSkillRegistration,
  upsertSkill,
  restoreSkillRows: async (rows: Skill[]) => {
    state.skills = state.skills.map((now) => rows.find((row) => row.id === now.id && row.content === now.content) ?? now);
  },
  readSkillsCatalog: async () => ({ skillPackages: [], skills: state.skills }),
  deleteAgentSkillsForSlugs: async (slugs: string[], keepIds: string[] = []) => {
    state.skills = state.skills.filter((s) => s.level !== "agent" || !slugs.includes(s.packageSlug as string) || keepIds.includes(s.id));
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
import { installAgentPackageWithDependencies } from "../install-package-with-dependencies";

const agentFile = (file: string) =>
  path.join(state.root, "mount", "acme-agents", "list-organizer-agent", file);
const flowOnDisk = () => JSON.parse(readFileSync(agentFile("package.json"), "utf8")).version as string;

/** A pack of `version` as the store holds it, with a skill of each given name. */
function packInStore(version: string, skills: string[], name = PACK) {
  const dir = path.join(state.root, "store", ...(name === DEPENDENT ? ["dependent"] : []), version);
  mkdirSync(path.join(dir, "cinatra"), { recursive: true });
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name,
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

const skillId = (name: string) => `${PACK}:${name}`;
/** The store gives every skill the slug of its package. */
const slugOf = (name: string) => name.slice(1).replace("/", "-");
const storedSkills = () =>
  state.skills.map(({ id, content, accessPolicy, level, agentId }) => ({ id, content, accessPolicy, level, agentId }));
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
  state.dependent = null;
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
    },
  ];
  state.skills = [
    {
      id: skillId("sorting"),
      level: "agent",
      packageSlug: slugOf(PACK),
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
    for (const row of state.rows) if (targets.some((t) => t.id === row.id)) row.dependencies = next;
    return { patchedRowIds: [] };
  });
  // As the store does: an existing row keeps its access settings, and with them its level.
  upsertSkill.mockImplementation(async (input: Record<string, unknown>) => {
    const id = input.skillId as string;
    const held = state.skills.find((s) => s.id === id);
    const row = { ...held, ...input, id, level: held?.accessPolicy ? held.level : "agent", packageSlug: slugOf(input.packageName as string) } as Skill;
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
      { id: skillId("naming"), content: "# naming 2.0.0", accessPolicy: undefined, level: "agent", agentId: PACK },
      { id: skillId("sorting"), content: "# sorting 2.0.0", accessPolicy: { runPolicy: "admins" }, level: "agent", agentId: PACK },
    ]);
  });

  it("whose skills cannot be registered leaves the old version", async () => {
    failAtTheLastSkill();
    await expect(update()).rejects.toThrow("skill store error");
    expectOldVersionInPlace();
  });

  it.each([
    ["that a run stored for the workspace", { level: "workspace", agentId: undefined, accessPolicy: undefined }],
    ["that is shared with a team", { level: "team" }],
  ])("whose skills cannot be registered leaves the text, the level and the agent of a skill %s", async (_what, row) => {
    state.skills = [{ ...state.skills[0]!, ...row, content: "# sorting, edited" }];
    before = snapshot();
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

describe.each([
  ["on the Extensions page", () => installAgentPackageWithDependencies(
    { packageName: DEPENDENT, packageVersion: "2.0.0", orgId: "org-1", ownerLevel: "organization", ownerId: "org-1", status: "active" },
    { registryUrl: "https://registry.test", packageScope: "@acme-agents", token: "t", uiUrl: "https://registry.test" },
  )],
  ["by a tool", () => createAgentExtensionHandler().update(
    { registryUrl: "https://registry.test", packageName: DEPENDENT, version: "2.0.0" } as never,
    actor,
  )],
])("an update of an agent, asked for %s, that brings along a newer version of an agent it needs", (_label, updateDependent) => {
  beforeEach(() => {
    state.storeVersion = "2.0.0";
    state.dependent = { ...state.template, id: "tpl-2", packageName: DEPENDENT };
    packInStore("2.0.0", ["planning"], DEPENDENT);
  });

  it("stores the skills of the new version for both agents", async () => {
    await updateDependent();
    expect(flowOnDisk()).toBe("2.0.0");
    expect(state.skills.map(({ id, agentId, content }) => [id, agentId, content]).sort()).toEqual([
      [skillId("naming"), PACK, "# naming 2.0.0"],
      [skillId("sorting"), PACK, "# sorting 2.0.0"],
      [`${DEPENDENT}:planning`, DEPENDENT, "# planning 2.0.0"],
    ]);
    expect(upsertSkill).toHaveBeenCalledTimes(3);
  });

  it("leaves the skills of the needed agent when its new version cannot be installed", async () => {
    createVersion.mockRejectedValueOnce(new Error("version insert failed"));
    await expect(updateDependent()).rejects.toThrow("version insert failed");
    expectOldVersionInPlace();
  });
});
