// red-first-expect: Cannot find package '@/app/api/extensions/upload/route'
/**
 * THE UNDO OF AN UPLOAD INSTALL WHOSE ACCESS WRITE FAILED (cinatra#5596).
 *
 * The undo used to act as a system actor with no role. The lifecycle checks
 * refuse that actor, so the package stayed active with its default access.
 *
 * NOT MOCKED, because it is what is measured: the extension dispatcher, its
 * lifecycle authorization, the lifecycle primitive and the agent handler's own
 * uninstall, which deletes real files in a temporary runtime folder. The row
 * table, the template table, the names of the agents with attached context and
 * the install step itself stand in memory.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = {
  id: string;
  packageName: string;
  ownerLevel: string;
  ownerId: string | null;
  organizationId: string | null;
  kind: string;
  status: string;
  version?: string;
  source: Record<string, unknown>;
  requiredInProd: boolean;
  dependencies: unknown[];
  manifestHash: null;
  createdAt: Date;
  updatedAt: Date;
};

const PACK = "@acme-agents/list-organizer-agent";
const DIGEST = "a".repeat(64);
const PROVENANCE = { type: "local", path: "x.tgz", contentDigest: DIGEST };

const db = vi.hoisted(() => ({
  rows: [] as Row[],
  template: null as { id: string; packageName: string } | null,
  mountRoot: "",
  deleteTemplateFails: false,
  removeFilesFails: false,
  activateFailsFor: null as string | null,
}));

const auth = vi.hoisted(() => ({ role: "admin", admitted: true, targetAllowed: true }));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(async () => {
    if (!auth.admitted) throw new Error("NEXT_REDIRECT:/not-authorized");
    return { user: { id: "u1", role: auth.role }, session: { activeOrganizationId: "org-1" } };
  }),
  // What the upload route reads; nobody who is not admitted has a session.
  getAuthSession: vi.fn(async () =>
    auth.admitted ? { user: { id: "u1", role: auth.role }, session: { activeOrganizationId: "org-1" } } : null,
  ),
  buildCanDoOptsFromSession: vi.fn(async () => ({})),
  isPlatformAdmin: (s: { user: { role: string } }) => s.user.role.split(",").includes("admin"),
}));
vi.mock("../install-target-authz", () => ({
  readActorRolesForInstall: vi.fn(() => ({ principalId: "u1", organizationId: "org-1" })),
  assertTargetBelongsToActiveOrg: vi.fn(async () => ({ projectOwnership: null })),
  assertCanInstallAtTarget: vi.fn(async () => {
    if (!auth.targetAllowed) throw new Error("You may not install at this scope.");
  }),
}));

// The row table. Everything above it (lifecycle primitive, resolver) is real.
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async (name: string) =>
    db.rows.filter((r) => r.packageName === name).map((r) => ({ ...r })),
  ),
  readInstalledExtensionById: vi.fn(
    async (id: string) => db.rows.filter((r) => r.id === id).map((r) => ({ ...r }))[0] ?? null,
  ),
  readInstalledExtensionByIdentity: vi.fn(
    async (i: { organizationId: string | null; ownerLevel: string; packageName: string }) =>
      db.rows
        .filter(
          (r) =>
            r.packageName === i.packageName &&
            r.organizationId === i.organizationId &&
            r.ownerLevel === i.ownerLevel,
        )
        .map((r) => ({ ...r }))[0] ?? null,
  ),
  listInstalledExtensions: vi.fn(async () => db.rows.map((r) => ({ ...r }))),
  // No connection declaration is stored for these packages.
  readStoredConnectionDeclarations: vi.fn(
    async (name: string) =>
      new Map(db.rows.filter((r) => r.packageName === name).map((r) => [r.id, { state: "absent" }])),
  ),
  readEffectiveStatusByPackageNames: vi.fn(async () => new Map()),
  _internalDeleteInstalledExtension: vi.fn(async (id: string) => {
    db.rows = db.rows.filter((r) => r.id !== id);
  }),
  _internalDeleteSideBySideRowIfUnbound: vi.fn(async (id: string) => {
    db.rows = db.rows.filter((r) => r.id !== id);
    return { deleted: true, boundDependents: [] };
  }),
  _internalUpdateInstalledExtensionStatus: vi.fn(async (id: string, status: string) => {
    if (status === "active" && db.activateFailsFor === id) throw new Error("row table is down");
    const row = db.rows.find((r) => r.id === id)!;
    row.status = status;
    return { ...row };
  }),
  _internalInsertInstalledExtension: vi.fn(),
  _internalReanchorInstallRowAtomic: vi.fn(),
  _internalUpdateInstalledExtensionMetadata: vi.fn(),
  _internalUpdateInstalledExtensionSource: vi.fn(),
}));
vi.mock("../../../extensions/src/permissions-store", () => ({
  deleteExtensionPermissions: vi.fn(async () => undefined),
}));
vi.mock("../../../extensions/src/audit-log", () => ({
  computeDanglingReferences: vi.fn(async () => ({})),
  writeExtensionLifecycleAuditEntry: vi.fn(async () => undefined),
  writeExtensionLifecycleTransitionAudit: vi.fn(async () => undefined),
}));

const templates = vi.hoisted(() => ({
  readAgentTemplateByPackageName: vi.fn(async () => db.template),
  readInstalledAgentTemplates: vi.fn(async () => []),
}));
vi.mock("../store", () => templates);
vi.mock("@cinatra-ai/agents", () => ({
  ...templates,
  deleteAgentTemplate: vi.fn(async () => {
    if (db.deleteTemplateFails) throw new Error("template table is down");
    db.template = null;
    return true;
  }),
  countRunsForTemplate: vi.fn(async () => 0),
  readAgentTemplatesDependingOn: vi.fn(async () => []),
  withInstallLock: (_n: string, fn: () => unknown) => fn(),
  installAgentFromPackage: vi.fn(),
  installAgentPackageWithDependencies: vi.fn(),
  isSagaOwnedFanoutActive: vi.fn(() => false),
  updateAgentTemplate: vi.fn(),
  readActiveExtensionTemplates: vi.fn(async () => []),
  readArchivedExtensionTemplates: vi.fn(async () => []),
}));
vi.mock("@cinatra-ai/skills", () => ({
  upsertSkill: vi.fn(),
  parseFrontmatter: vi.fn(),
  deleteAgentSkillsForSlugs: vi.fn(async () => ({ deletedIds: [] })),
  enqueueInlineForAgent: vi.fn(),
  cleanupForAgent: vi.fn(async () => undefined),
}));
const attached = vi.hoisted(() => ({ agents: new Set<string>() }));
vi.mock("@/lib/agent-assigned-context-store", () => ({
  deleteAssignedContextForAgentPackage: async (name: string) => (attached.agents.delete(name), { removed: [] }),
}));
vi.mock("@/lib/agent-assigned-skills-store", () => ({
  deleteAssignedSkillsForAgentPackage: vi.fn(async () => ({ deletedCount: 0 })),
}));
vi.mock("../materialize-agent-package", () => ({
  withInstallLock: (_n: string, fn: () => unknown) => fn(),
}));
vi.mock("../agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => db.mountRoot,
}));
vi.mock("../extension-handler-rollback", async (original) => {
  const real = await original<typeof import("../extension-handler-rollback")>();
  return {
    ...real,
    rmDirForRolledBackInstall: async (name: string) => {
      if (db.removeFilesFails) throw new Error("permission denied");
      await real.rmDirForRolledBackInstall(name);
    },
  };
});
const reload = vi.hoisted(() => vi.fn(async () => ({ ok: true, report: { failed: [] } })));
vi.mock("../wayflow-reload-client", () => ({ triggerWayflowReload: reload }));

const access = vi.hoisted(() => ({ setExtensionInstallAccess: vi.fn() }));
vi.mock("@cinatra-ai/extensions/install-access-contract", () => access);

const road = vi.hoisted(() => ({
  prepareSuppliedArchiveSnapshot: vi.fn(),
  candidateFromPreparedArchive: vi.fn(),
  installSuppliedCandidate: vi.fn(),
}));
vi.mock("@/lib/supplied-package-install", () => road);

import { extensionRegistry, setExtensionDataTeardownHook } from "@cinatra-ai/extensions";
import { supersedeOrganizationRowsForWorkspaceInstall } from "@cinatra-ai/extensions/lifecycle-primitive";
import { createAgentExtensionHandler } from "../extension-handler";
import { installThroughRoute } from "./upload-route-harness";

const ZIP = Buffer.from("zip").toString("base64");
const ORGANIZATION = { level: "organization", id: "org-1" } as const;
const WORKSPACE = { level: "workspace", id: "org-1" } as const;

const agentDir = () => path.join(db.mountRoot, "acme-agents", "list-organizer-agent");

function row(id: string, organizationId: string | null, extra: Partial<Row> = {}): Row {
  return {
    id,
    packageName: PACK,
    ownerLevel: organizationId === null ? "workspace" : "organization",
    ownerId: organizationId,
    organizationId,
    kind: "agent",
    status: "active",
    source: { ...PROVENANCE },
    requiredInProd: false,
    dependencies: [],
    manifestHash: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...extra,
  };
}

function placeFiles() {
  mkdirSync(agentDir(), { recursive: true });
  writeFileSync(path.join(agentDir(), "package.json"), "{}");
}

const install = (accessTarget: typeof ORGANIZATION | typeof WORKSPACE) =>
  installThroughRoute({ zipBase64: ZIP, accessTarget });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  db.rows = [];
  db.template = null;
  db.deleteTemplateFails = false;
  db.removeFilesFails = false;
  db.activateFailsFor = null;
  db.mountRoot = mkdtempSync(path.join(tmpdir(), "supplied-undo-"));
  Object.assign(auth, { role: "admin", admitted: true, targetAllowed: true });
  extensionRegistry._resetForTesting();
  extensionRegistry.register(createAgentExtensionHandler());
  // As in a server: without a hook an uninstall that deletes fails.
  setExtensionDataTeardownHook(() => {});
  access.setExtensionInstallAccess.mockRejectedValue(new Error("access store down"));
  road.prepareSuppliedArchiveSnapshot.mockResolvedValue({ package: {} });
  road.candidateFromPreparedArchive.mockReturnValue({
    kind: "agent",
    packageName: PACK,
    version: "0.2.0",
    provenance: PROVENANCE,
    validatorRan: true,
  });
  // What the dispatcher's install leaves: the row, the template, the files, and
  // for a workspace install the organization rows it replaces, archived.
  road.installSuppliedCandidate.mockImplementation(
    async ({ rowOwnership }: { rowOwnership: { organizationId: string | null } }) => {
      const existing = db.rows.find((r) => r.organizationId === rowOwnership.organizationId);
      if (existing) existing.status = "active";
      else db.rows.push(row("iext-new", rowOwnership.organizationId));
      db.template ??= { id: "tpl-1", packageName: PACK };
      placeFiles();
      if (rowOwnership.organizationId === null) {
        await supersedeOrganizationRowsForWorkspaceInstall(PACK, { source: "ui" });
      }
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(db.mountRoot, { recursive: true, force: true });
});

describe("a first install whose access write fails is undone", () => {
  it.each([
    ["organization", ORGANIZATION],
    ["workspace", WORKSPACE],
  ])("%s install: no row, no agent, no attached context and no runtime files are left", async (_name, target) => {
    attached.agents.add(PACK);
    const result = await install(target);

    expect(result).toMatchObject({ ok: false, stage: "access" });
    expect(!result.ok && result.error).toContain("the install was rolled back");
    expect(db.rows).toEqual([]);
    expect(db.template).toBeNull();
    expect([...attached.agents]).toEqual([]);
    expect(existsSync(agentDir())).toBe(false);
  });
});

describe("the undo never removes what another installation uses", () => {
  it("another organization's installation keeps its row, the agent and the files", async () => {
    db.rows = [row("iext-other", "org-2")];
    db.template = { id: "tpl-other", packageName: PACK };

    const result = await install(ORGANIZATION);

    expect(result).toMatchObject({ ok: false, stage: "access" });
    expect(!result.ok && result.error).toContain("What was there of this package before");
    expect(db.rows).toEqual([expect.objectContaining({ id: "iext-other", status: "active" })]);
    expect(db.template).toEqual({ id: "tpl-other", packageName: PACK });
    expect(existsSync(agentDir())).toBe(true);
  });

  it("another organization's ARCHIVED installation is kept, so it can be restored", async () => {
    db.rows = [row("iext-other", "org-2", { status: "archived" })];
    db.template = { id: "tpl-other", packageName: PACK };

    const result = await install(ORGANIZATION);

    expect(!result.ok && result.error).not.toContain("Nothing was left installed");
    expect(!result.ok && result.error).toContain("files may be those of the version you uploaded");
    expect(db.rows).toEqual([expect.objectContaining({ id: "iext-other", status: "archived" })]);
    expect(db.template).not.toBeNull();
    expect(existsSync(agentDir())).toBe(true);
  });

  it("an organization installation the workspace install replaced is in force again", async () => {
    db.rows = [row("iext-org", "org-1"), row("iext-old", "org-2", { status: "archived" })];
    db.template = { id: "tpl-org", packageName: PACK };

    await install(WORKSPACE);

    expect(db.rows.map((r) => [r.id, r.status])).toEqual([
      ["iext-org", "active"],
      ["iext-old", "archived"],
    ]);
    expect(db.template).not.toBeNull();
  });

  it("an archived installation the upload switched on again is archived again, not removed", async () => {
    db.rows = [row("iext-mine", "org-1", { status: "archived" })];
    db.template = { id: "tpl-mine", packageName: PACK };

    const result = await install(ORGANIZATION);

    expect(result).toMatchObject({ ok: false, stage: "access" });
    expect(db.rows).toEqual([expect.objectContaining({ id: "iext-mine", status: "archived" })]);
    expect(db.template).not.toBeNull();
  });

  it("an agent that was registered before, without an installation, keeps its template", async () => {
    db.template = { id: "tpl-before", packageName: PACK };

    await install(ORGANIZATION);

    expect(db.rows).toEqual([]);
    expect(db.template).toEqual({ id: "tpl-before", packageName: PACK });
  });
});

describe("an undo that fails", () => {
  it("leaves the package archived, not active, and says what is left", async () => {
    db.deleteTemplateFails = true;

    const result = await install(ORGANIZATION);

    expect(result).toMatchObject({ ok: false, stage: "access-partial" });
    expect(!result.ok && result.error).toContain("it was taken out of use");
    expect(!result.ok && result.error).toContain("may still be on the server");
    expect(db.rows).toEqual([expect.objectContaining({ id: "iext-new", status: "archived" })]);
  });

  it("says that the package may still be installed when its row is locked", async () => {
    road.installSuppliedCandidate.mockImplementationOnce(async () => {
      db.rows.push(row("iext-new", "org-1", { status: "locked" }));
      db.template = { id: "tpl-1", packageName: PACK };
    });

    const result = await install(ORGANIZATION);

    expect(result).toMatchObject({ ok: false, stage: "access-partial" });
    expect(!result.ok && result.error).toContain("may still be installed with its default access");
  });
});

describe("the undo gives nobody more than the install they may make", () => {
  const untouched = () => {
    expect(road.installSuppliedCandidate).not.toHaveBeenCalled();
    expect(db.rows).toEqual([expect.objectContaining({ id: "iext-mine", status: "active" })]);
    expect(db.template).not.toBeNull();
    expect(existsSync(agentDir())).toBe(true);
  };

  beforeEach(() => {
    // The same version again: another one is a replacement, which asks first.
    db.rows = [row("iext-mine", "org-1", { version: "0.2.0" })];
    db.template = { id: "tpl-mine", packageName: PACK };
    placeFiles();
  });

  it("a person who is not an administrator reaches neither the install nor the undo", async () => {
    auth.admitted = false;
    await install(ORGANIZATION).catch(() => undefined);
    untouched();
  });

  it("a person who may not install at the chosen scope reaches neither", async () => {
    auth.targetAllowed = false;
    const result = await install(ORGANIZATION).catch(() => ({ ok: false }));
    expect(result.ok).toBe(false);
    untouched();
  });

  it("the dispatcher still refuses an uninstall by an actor with no role", async () => {
    const ref = { registryUrl: "", packageName: PACK, version: "0.2.0" };
    for (const actor of [
      { actorType: "system", source: "ui" },
      { actorType: "human", source: "ui", userId: "u2", orgId: "org-1" },
    ]) {
      await expect(
        extensionRegistry.uninstall("agent", ref as never, actor as never),
      ).rejects.toThrow();
    }
    untouched();
  });

  it("the undo adds no role: without the platform role the removal is refused", async () => {
    db.rows = [];
    db.template = null;
    auth.role = "user";

    // The install function itself: the route refuses a session without the role
    // before it is reached, and this is about what the undo may do.
    const { installSuppliedArchive } = await import("../supplied-install-actions");
    const result = await installSuppliedArchive({
      archive: new Uint8Array(Buffer.from(ZIP, "base64")),
      accessTarget: ORGANIZATION,
    });

    // Refused by the lifecycle checks, so only this install's own row is
    // archived; the package-wide removal did not run.
    expect(result).toMatchObject({ ok: false, stage: "access-partial" });
    expect(db.rows).toEqual([expect.objectContaining({ id: "iext-new", status: "archived" })]);
    expect(db.template).not.toBeNull();
  });
});

describe("the undo module: each way an undo can end, and what it says is left", () => {
  // Loaded here, not at the top, so that this file still loads where the module
  // does not exist yet; each test below then fails by this assertion.
  let undoModule: typeof import("../supplied-install-undo");
  beforeEach(async () => {
    const loaded = await import("../supplied-install-undo").catch((err: unknown) => String(err));
    expect(loaded, "the undo module loads").toBeTypeOf("object");
    undoModule = loaded as typeof undoModule;
  });

  const identity = (organizationId: string | null) => ({
    organizationId,
    ownerLevel: organizationId === null ? "workspace" : "organization",
    ownerId: organizationId,
    packageName: PACK,
  });

  /** Install at the scope, undo it through the module, and answer how it ended. */
  async function installAndUndo(organizationId: string | null) {
    const before = await undoModule.readBeforeSuppliedInstall({ kind: "agent", packageName: PACK });
    await road.installSuppliedCandidate({ rowOwnership: identity(organizationId) });
    return undoModule.undoSuppliedInstall({
      identity: identity(organizationId),
      version: "0.2.0",
      provenance: PROVENANCE,
      actor: {
        actorType: "human",
        source: "ui",
        userId: "u1",
        orgId: "org-1",
        platformRole: "platform_admin",
      },
      before,
    });
  }

  const statuses = () => Object.fromEntries(db.rows.map((r) => [r.id, r.status]));

  it("undone: nothing is left, so there is nothing to tell", async () => {
    expect(await installAndUndo("org-1")).toBe("undone");
    expect(db.rows).toEqual([]);
    expect(db.template).toBeNull();
    expect(existsSync(agentDir())).toBe(false);
  });

  it.each<[string, () => void, Record<string, string>]>([
    [
      "another live installation",
      () => db.rows.push(row("iext-other", "org-2")),
      { "iext-other": "active" },
    ],
    [
      "another archived installation",
      () => db.rows.push(row("iext-other", "org-2", { status: "archived" })),
      { "iext-other": "archived" },
    ],
    [
      "an own archived installation",
      () => db.rows.push(row("iext-mine", "org-1", { status: "archived" })),
      { "iext-mine": "archived" },
    ],
    ["a registered agent without an installation", () => undefined, {}],
  ])("undone-shared: %s stays, with the uploaded files", async (_name, arrange, left) => {
    arrange();
    db.template = { id: "tpl-before", packageName: PACK };

    expect(await installAndUndo("org-1")).toBe("undone-shared");
    expect(statuses()).toEqual(left);
    expect(db.template).toEqual({ id: "tpl-before", packageName: PACK });
    expect(existsSync(agentDir())).toBe(true);
    expect(undoModule.incompleteUndoMessage("undone-shared")).toBe(
      "The install was rolled back. What was there of this package before the upload stays, but its files may be those of the version you uploaded.",
    );
  });

  it("files-left: the entry and the agent are gone, the runtime files are not", async () => {
    db.removeFilesFails = true;

    expect(await installAndUndo("org-1")).toBe("files-left");
    expect(db.rows).toEqual([]);
    expect(db.template).toBeNull();
    expect(existsSync(agentDir())).toBe(true);
    expect(undoModule.incompleteUndoMessage("files-left")).toBe(
      "The install was rolled back, but the agent's files could not be deleted from the flow runtime's folder on the server. An administrator of the server has to delete them.",
    );
  });

  it("archived: the entry is archived, the agent and its files are still there", async () => {
    db.deleteTemplateFails = true;

    expect(await installAndUndo("org-1")).toBe("archived");
    expect(statuses()).toEqual({ "iext-new": "archived" });
    expect(db.template).not.toBeNull();
    expect(existsSync(agentDir())).toBe(true);
    expect(undoModule.incompleteUndoMessage("archived")).toBe(
      "The install could not be removed completely, so it was taken out of use. Files of the version you uploaded may still be on the server. If the package is on the archived extensions list, uninstall it there before retrying.",
    );
  });

  it("archived: the settings cannot be deleted, so the entry stays, archived; the agent and its files are gone", async () => {
    setExtensionDataTeardownHook(() => ({ dataDeleted: false }));

    expect(await installAndUndo("org-1")).toBe("archived");
    expect(statuses()).toEqual({ "iext-new": "archived" });
    expect(db.template).toBeNull();
    expect(existsSync(agentDir())).toBe(false);
  });

  it("replaced-left: the install is gone, the installation it replaced is still archived", async () => {
    db.rows = [row("iext-org", "org-1")];
    db.template = { id: "tpl-org", packageName: PACK };
    db.activateFailsFor = "iext-org";

    expect(await installAndUndo(null)).toBe("replaced-left");
    expect(statuses()).toEqual({ "iext-org": "archived" });
    expect(existsSync(agentDir())).toBe(true);
    expect(undoModule.incompleteUndoMessage("replaced-left")).toBe(
      "The install was taken out of use, but an installation it had replaced is still archived. Restore it from the archived extensions list. Files of the version you uploaded may still be on the server.",
    );
  });

  it("still-live: a locked entry can be neither removed nor archived", async () => {
    road.installSuppliedCandidate.mockImplementationOnce(async () => {
      db.rows.push(row("iext-new", "org-1", { status: "locked" }));
      placeFiles();
    });

    expect(await installAndUndo("org-1")).toBe("still-live");
    expect(statuses()).toEqual({ "iext-new": "locked" });
    expect(undoModule.incompleteUndoMessage("still-live")).toBe(
      "The install could not be rolled back, so the package may still be installed with its default access — this needs recovery. Archive or uninstall it on the installed-extensions list before retrying.",
    );
  });
});

describe("over an agent that was already installed", () => {
  beforeEach(() => {
    // The same version again: another one is a replacement, which asks first.
    db.rows = [row("iext-mine", "org-1", { version: "0.2.0" })];
    placeFiles();
  });

  it("a failed access write keeps the installation and asks for no runtime reload", async () => {
    db.template = { id: "tpl-mine", packageName: PACK };

    const result = await install(ORGANIZATION);

    expect(result).toMatchObject({ ok: false, stage: "access-partial" });
    expect(db.rows).toEqual([expect.objectContaining({ id: "iext-mine", status: "active" })]);
    expect(existsSync(agentDir())).toBe(true);
    expect(reload).not.toHaveBeenCalled();
  });

  it("a refused registration keeps the installation and asks for no runtime reload", async () => {
    road.installSuppliedCandidate.mockResolvedValueOnce(undefined);
    templates.readAgentTemplateByPackageName
      // before the install
      .mockResolvedValueOnce(null)
      // the registration step's own read
      .mockRejectedValueOnce(new Error("no agent here"));

    const result = await install(ORGANIZATION);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain("nothing was uninstalled");
    expect(db.rows).toEqual([expect.objectContaining({ id: "iext-mine", status: "active" })]);
    expect(existsSync(agentDir())).toBe(true);
    expect(reload).not.toHaveBeenCalled();
  });
});
