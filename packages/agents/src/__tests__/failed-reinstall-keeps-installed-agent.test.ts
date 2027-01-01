/**
 * A FAILED INSTALL OVER AN INSTALLED AGENT LEAVES THE INSTALLED ONE IN PLACE
 * (cinatra#5567).
 *
 * The agent handler answered a failed skill registration by deleting the
 * template, the skills and the runtime files, also when the same version of the
 * agent was installed and working before. The installation stayed active with
 * nothing behind it.
 *
 * NOT MOCKED: the extension dispatcher, the agent handler, the agent installer's
 * own check of the stored version, and the deletion of files in a temporary
 * runtime folder. The row table and the template table stand in memory.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PACK = "@acme-agents/list-organizer-agent";

const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  template: null as Record<string, unknown> | null,
  root: "",
  installedVersion: "1.0.0",
}));

vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async () => (state.row ? [state.row] : [])),
  readInstalledExtensionById: vi.fn(async () => state.row),
  listInstalledExtensions: vi.fn(async () => (state.row ? [state.row] : [])),
}));
const activate = vi.hoisted(() => ({ fireExtensionActivate: vi.fn() }));
vi.mock("../../../extensions/src/activate-hook", () => activate);

vi.mock("@/lib/extension-store-payload", () => ({
  resolveFinalizedStorePayload: vi.fn(async () => ({
    storeDir: path.join(state.root, "store"),
    digest: "d".repeat(128),
    version: state.installedVersion,
    registryUrl: null,
  })),
}));
vi.mock("@cinatra-ai/extensions/destination-resolver", () => ({
  resolveInstallEnvironment: vi.fn(async () => ({
    args: ["--//registry.test/:_authToken=t"],
    registryUrl: "https://registry.test",
    routingMode: "shared-acl",
  })),
}));

const agents = vi.hoisted(() => ({
  installAgentFromPackage: vi.fn(),
  deleteAgentTemplate: vi.fn(async () => {
    state.template = null;
    return true;
  }),
  readAgentTemplateByPackageName: vi.fn(async () => state.template),
}));
vi.mock("@cinatra-ai/agents", () => ({
  ...agents,
  withInstallLock: (_n: string, fn: () => unknown) => fn(),
  installAgentPackageWithDependencies: vi.fn(),
  isSagaOwnedFanoutActive: vi.fn(() => false),
  updateAgentTemplate: vi.fn(),
  readActiveExtensionTemplates: vi.fn(async () => []),
  readArchivedExtensionTemplates: vi.fn(async () => []),
}));
const skills = vi.hoisted(() => ({
  upsertSkill: vi.fn(),
  deleteAgentSkillsForSlugs: vi.fn(async (_slugs: string[], _keepIds?: string[]) => ({ deletedIds: [] })),
  readSkillsCatalog: vi.fn(async () => ({ skillPackages: [], skills: [] })),
}));
vi.mock("@cinatra-ai/skills", async () => ({
  deriveSkillRegistration: (await vi.importActual<typeof import("../../../skills/src/extension-skill-resolver")>("../../../skills/src/extension-skill-resolver")).deriveSkillRegistration,
  ...skills,
  restoreSkillRows: vi.fn(),
  parseFrontmatter: vi.fn(() => ({ attributes: { name: "Sorting" } })),
  enqueueInlineForAgent: vi.fn(),
  cleanupForAgent: vi.fn(),
}));
vi.mock("../materialize-agent-package", () => ({
  withInstallLock: (_n: string, fn: () => unknown) => fn(),
  withGlobalExtensionLifecycleLock: (fn: () => unknown) => fn(),
}));
vi.mock("../agent-runtime-mount", () => ({ resolveAgentRuntimeMountDir: () => state.root }));
const reload = vi.hoisted(() => vi.fn(async () => ({ ok: true, report: { failed: [] } })));
vi.mock("../wayflow-reload-client", () => ({ triggerWayflowReload: reload }));

import { extensionRegistry } from "@cinatra-ai/extensions";
import { createAgentExtensionHandler } from "../extension-handler";

const agentDir = () => path.join(state.root, "acme-agents", "list-organizer-agent");
const actor = { actorType: "human", source: "ui", userId: "u1", orgId: "org-1" } as never;

const upload = (version: string) =>
  extensionRegistry.install(
    "agent",
    {
      registryUrl: "",
      packageName: PACK,
      version,
      provenance: { type: "local", path: "y.tgz", contentDigest: "b".repeat(64) },
    } as never,
    actor,
    { rowOwnership: { organizationId: "org-1", ownerLevel: "organization", ownerId: "org-1" } } as never,
  );

beforeEach(() => {
  vi.clearAllMocks();
  state.root = mkdtempSync(path.join(tmpdir(), "failed-reinstall-"));
  mkdirSync(agentDir(), { recursive: true });
  writeFileSync(path.join(agentDir(), "package.json"), '{"version":"1.0.0"}');
  mkdirSync(path.join(state.root, "store", "skills", "sorting"), { recursive: true });
  writeFileSync(path.join(state.root, "store", "skills", "sorting", "SKILL.md"), "# Sorting");
  state.installedVersion = "1.0.0";
  state.template = { id: "tpl-1", packageName: PACK, packageVersion: "1.0.0" };
  state.row = {
    id: "iext-1",
    packageName: PACK,
    ownerLevel: "organization",
    ownerId: "org-1",
    organizationId: "org-1",
    kind: "agent",
    status: "active",
    source: {
      type: "local",
      path: "x.tgz",
      contentDigest: "a".repeat(64),
      activeDigest: "d".repeat(128),
    },
    dependencies: [],
  };
  // As the installer does: over an installed agent it registers the skills itself.
  agents.installAgentFromPackage.mockImplementation(
    async (input: { whileReversible?: () => Promise<void> }) => {
      await input.whileReversible?.();
      return { templateId: "tpl-1" };
    },
  );
  skills.upsertSkill.mockRejectedValue(new Error("skill store error"));
  extensionRegistry._resetForTesting();
  extensionRegistry.register(createAgentExtensionHandler());
});

afterEach(() => rmSync(state.root, { recursive: true, force: true }));

function expectInstalledAgentInPlace() {
  expect(state.row).toMatchObject({ status: "active", source: { contentDigest: "a".repeat(64) } });
  expect(state.template).toMatchObject({ id: "tpl-1", packageVersion: "1.0.0" });
  expect(agents.deleteAgentTemplate).not.toHaveBeenCalled();
  // Skills go only by a call that names the ones to keep.
  for (const call of skills.deleteAgentSkillsForSlugs.mock.calls) expect(call).toHaveLength(2);
  expect(existsSync(path.join(agentDir(), "package.json"))).toBe(true);
}

describe("an upload over an installed agent", () => {
  it("of the same version, whose skill registration fails, keeps the installed agent", async () => {
    await expect(upload("1.0.0")).rejects.toThrow("skill store error");
    expectInstalledAgentInPlace();
  });

  it("over a template at another version, whose skill registration fails, deletes no installed agent", async () => {
    state.template = { id: "tpl-1", packageName: PACK, packageVersion: "0.9.0" };

    await expect(upload("1.0.0")).rejects.toThrow("skill store error");

    expect(agents.deleteAgentTemplate).not.toHaveBeenCalled();
    expect(state.template).toMatchObject({ id: "tpl-1", packageVersion: "0.9.0" });
  });

  it("of another version is refused before anything is written", async () => {
    const { installAgentFromPackage } = await vi.importActual<
      typeof import("../install-from-package")
    >("../install-from-package");
    agents.installAgentFromPackage.mockImplementation(installAgentFromPackage as never);

    await expect(upload("2.0.0")).rejects.toThrow("no FINALIZED store payload");

    // The store pipeline is not entered for a live installation, so the uploaded
    // files are never placed.
    expect(activate.fireExtensionActivate).not.toHaveBeenCalled();
    expectInstalledAgentInPlace();
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("what is still taken back", () => {
  it("a first install whose skill registration fails leaves no agent behind", async () => {
    state.template = null;
    agents.installAgentFromPackage.mockImplementation(async () => {
      state.template = { id: "tpl-new", packageName: PACK, packageVersion: "1.0.0" };
      return { templateId: "tpl-new" };
    });

    await expect(upload("1.0.0")).rejects.toThrow("skill store error");

    expect(state.template).toBeNull();
    expect(skills.deleteAgentSkillsForSlugs.mock.calls).toEqual([[[PACK]]]);
    expect(existsSync(agentDir())).toBe(false);
  });
});
