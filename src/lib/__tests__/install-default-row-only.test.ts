import { beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#8353: an install works on the default row only. A package
// can hold copies beside it, each at a version of its own. This drives the REAL
// dispatcher, the REAL lifecycle functions and the REAL activation with its REAL
// choice of the row. Doubles: the store (in memory, with the database's rule that
// a place holds a version once), the pipeline that fetches the package, and the
// handler of the kind.

type Row = {
  id: string;
  packageName: string;
  kind: string;
  status: string;
  version: string;
  isDefault: boolean;
  organizationId: string | null;
  ownerLevel: string;
  ownerId: string | null;
  source: { type: string; version: string; integrity: string };
  dependencies: unknown[];
};

const { store, pipeline, journal, agent, saveAccess } = vi.hoisted(() => ({
  saveAccess: vi.fn(),
  agent: { runs: 0 },
  journal: { ops: [] as Array<{ version: string; installOpId: string; phase: string; place?: null }>, advanceInstallOpPhase: vi.fn() },
  store: { rows: [] as Row[] },
  pipeline: vi.fn(),
}));
const at = (r: { organizationId?: string | null; ownerLevel: string; ownerId: string | null }) =>
  [r.organizationId ?? null, r.ownerLevel, r.ownerId].join("/");

vi.mock("@cinatra-ai/extensions/canonical-store", () => {
  const change = (id: string, patch: Partial<Row>) => {
    const row = store.rows.find((r) => r.id === id)!;
    Object.assign(row, patch);
    return structuredClone(row);
  };
  return {
    readInstalledExtensionsByPackageName: async (name: string) =>
      structuredClone(store.rows.filter((r) => r.packageName === name)),
    readInstalledExtensionById: async (id: string) =>
      structuredClone(store.rows.find((r) => r.id === id) ?? null),
    readInstalledExtensionByIdentity: async (place: Pick<Row, "packageName" | "organizationId" | "ownerLevel" | "ownerId">) =>
      structuredClone(store.rows.find((r) => r.packageName === place.packageName && at(r) === at(place) && r.isDefault) ?? null),
    listInstalledExtensions: async () => structuredClone(store.rows),
    readEffectiveStatusByPackageNames: async () => new Map(),
    _internalInsertInstalledExtension: async (input: Row) => {
      const row = { ...input, isDefault: input.isDefault ?? true, version: input.version ?? input.source.version };
      const twin = store.rows.find((r) => at(r) === at(row) && (r.version === row.version || (r.isDefault && row.isDefault)));
      if (twin) throw new Error("duplicate key value violates unique constraint");
      store.rows.push(structuredClone(row));
      return row;
    },
    _internalUpdateInstalledExtensionStatus: async (id: string, status: string) => change(id, { status }),
    _internalUpdateInstalledExtensionSource: async (id: string, source: Row["source"], version?: string) =>
      change(id, { source, ...(version ? { version } : {}) }),
    _internalUpdateInstalledExtensionMetadata: async (id: string, patch: Partial<Row>) => change(id, patch),
    _internalDeleteInstalledExtension: async (id: string) => {
      store.rows = store.rows.filter((r) => r.id !== id);
    },
    _internalDeleteSideBySideRowIfUnbound: async (id: string) => {
      store.rows = store.rows.filter((r) => r.id !== id);
      return { deleted: true, boundDependents: [] };
    },
    _internalReanchorInstallRowAtomic: async () => {
      throw new Error("not used");
    },
  };
});
vi.mock("@/lib/extension-install-pipeline", () => ({
  installExtensionFromRegistry: pipeline,
  makeDefaultInstallPipelineDeps: async () => ({}),
}));
// The journal in memory, with the two readings of the real one: finished entries
// first and the default's namespace first among them, or one namespace only. An
// entry belongs to the organization, or with `place: null` to none.
vi.mock("@/lib/extension-install-ops", async (original) => ({
  ...(await original<object>()),
  advanceInstallOpPhase: journal.advanceInstallOpPhase,
  readInstallOp: async (_name: string, orgId: string | null) => {
    const ops = journal.ops.filter((op) => (op.place === null) === (orgId === null));
    const finished = ops.filter((op) => op.phase === "finalized");
    return finished.find((op) => op.version === "0.0.0") ?? finished.at(-1) ?? ops.at(-1) ?? null;
  },
  readInstallOpForVersion: async (_name: string, orgId: string | null, version: string) =>
    journal.ops.filter((op) => (op.place === null) === (orgId === null) && op.version === version).at(-1) ?? null,
}));
vi.mock("@cinatra-ai/agents", () => ({
  withInstallLock: async (_name: string, fn: () => Promise<unknown>) => fn(),
  readAgentTemplateByPackageName: async () => (agent.runs > 0 ? { id: "template" } : null),
  readAgentTemplatesDependingOn: async () => [],
  countRunsForTemplate: async () => agent.runs,
  removeReferencingRunRows: vi.fn(),
}));
vi.mock("../../../packages/extensions/src/sign-in-use", () => ({ assertNobodyOnlySignsInThrough: async () => undefined }));
vi.mock("../../../packages/extensions/src/audit-log", () => ({
  computeDanglingReferences: async () => ({}),
  writeExtensionLifecycleAuditEntry: vi.fn(),
  writeExtensionLifecycleTransitionAudit: vi.fn(),
}));

// What the reinstall action needs around the dispatcher: a session, the latest
// version, and no real handlers.
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: async () => ({ user: { id: "u1" }, session: { activeOrganizationId: "org-1" } }),
  buildCanDoOptsFromSession: async () => ({ orgRole: "org_admin" }),
  isPlatformAdmin: () => false,
}));
// What the marketplace's install action needs besides: the person may install at the
// place, a package that is not protected, and the store of the access rights. Its
// plan of the dependencies is one step here, through the real dispatcher.
vi.mock("@cinatra-ai/agents/install-target-authz", () => ({
  readActorRolesForInstall: () => ({}),
  assertTargetBelongsToActiveOrg: async () => ({}),
  assertCanInstallAtTarget: async () => undefined,
}));
vi.mock("../../../packages/extensions/src/install-access-contract", () => ({ setExtensionInstallAccess: saveAccess }));
vi.mock("../../../packages/extensions/src/protected-extension", async (original) => ({
  ...(await original<object>()),
  resolveDeclaredProtection: async () => false,
}));
vi.mock("@/lib/extension-install-batch", async (original) => {
  const real = await original<typeof import("@/lib/extension-install-batch")>();
  return {
    ...real,
    installExtensionWithDependencies: async (...[input, deps]: Parameters<typeof real.installExtensionWithDependencies>) =>
      deps
        ? real.installExtensionWithDependencies(input, deps)
        : extensionRegistry.install(store.rows[0]!.kind, { registryUrl: "", packageName: input.packageName, version: input.version }, input.actor, {
            rowOwnership: input.rowOwnership as typeof ORGANIZATION | undefined,
          }),
  };
});
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("../../../packages/extensions/src/handler-bootstrap", () => ({}));
vi.mock("../../../packages/extensions/src/utils", async (original) => ({
  ...(await original<object>()),
  resolveExtensionPackageForLifecycle: async () => ({ resolvedVersion: "3.0.0", typeId: store.rows[0]!.kind }),
}));

import { extensionRegistry, setExtensionActivateHook, type Actor } from "@cinatra-ai/extensions";
import { installExtensionPackageFormAction, reinstallLatestExtensionPackage } from "@cinatra-ai/extensions/actions";
import { setExtensionArtifactClaimArchivalHook } from "../../../packages/extensions/src/artifact-claim-lifecycle-hook";
import { setExtensionCapabilityTeardownHook } from "../../../packages/extensions/src/capability-teardown-hook";
import { setExtensionDataTeardownHook } from "../../../packages/extensions/src/data-teardown-hook";
import { pickSingleActiveRow, pickSingleWorkspaceAnchoredActiveRow } from "@/lib/extension-install-anchor";
import { runHostExtensionInstallAndActivate } from "@/lib/extension-runtime-activate";

const PACKAGE = "@acme/harbor-thing";
const ORGANIZATION = { organizationId: "org-1", ownerLevel: "organization" as const, ownerId: "org-1" };
const WORKSPACE = { organizationId: null, ownerLevel: "workspace" as const, ownerId: "__platform__" };
const PLATFORM = { organizationId: null, ownerLevel: "platform", ownerId: null };
const actor: Actor = { actorType: "human", userId: "u1", source: "ui", orgId: "org-1", orgRole: "org_admin" };

type State = "live" | "archived" | "never finished";
const row = (id: string, version: string, kind: string, state: State, place: Pick<Row, "organizationId" | "ownerLevel" | "ownerId"> = ORGANIZATION): Row => ({
  id,
  packageName: PACKAGE,
  kind,
  status: state === "archived" ? "archived" : "active",
  version,
  isDefault: id === "default",
  ...place,
  source: { type: "verdaccio", version, integrity: state === "never finished" ? "dispatcher-install" : "sha512-real" },
  dependencies: [],
});
const ref = (version: string) => ({ registryUrl: "http://localhost:4873", packageName: PACKAGE, version });
const defaults = () => store.rows.filter((r) => r.isDefault);
const copyNow = () => store.rows.find((r) => r.id === "copy");

const handler = { install: vi.fn(), update: vi.fn(), uninstall: vi.fn(), archive: vi.fn() };
const teardown = vi.fn();
function registerKind(kind: string) {
  extensionRegistry._resetForTesting();
  extensionRegistry.register({
    typeId: kind,
    displayName: kind,
    install: handler.install,
    update: handler.update,
    uninstall: handler.uninstall,
    archive: handler.archive,
    restore: vi.fn(),
  } as never);
}
const install = (kind: string, version: string) => extensionRegistry.install(kind, ref(version), actor);

beforeEach(() => {
  vi.clearAllMocks();
  agent.runs = 0;
  journal.ops = [];
  setExtensionCapabilityTeardownHook(teardown);
  // These packages stored no settings; an uninstall that deletes them asks for this to have run.
  setExtensionDataTeardownHook(async () => undefined);
  setExtensionArtifactClaimArchivalHook(async () => undefined as never);
  handler.install.mockResolvedValue(undefined);
  handler.update.mockResolvedValue(undefined);
  setExtensionActivateHook(runHostExtensionInstallAndActivate as never);
  // The pipeline writes the source it installed onto the row in force; it does not
  // write the version column.
  pipeline.mockImplementation(async (input: { packageName: string; version: string; orgId: string | null }) => {
    const target = pickSingleActiveRow(store.rows, input.orgId) ?? pickSingleWorkspaceAnchoredActiveRow(store.rows);
    Object.assign(target!, {
      source: { type: "verdaccio", version: input.version, integrity: "sha512-real" },
    });
    // The package of these tests declares no assistant; the dispatcher records that as its last step.
    return { installed: true, activated: true, version: input.version, storeDir: "/none", packageName: input.packageName, digest: "files", assistantDeclaration: null };
  });
});

const KINDS = ["connector", "agent"];
const COPIES: State[] = ["live", "archived", "never finished"];
const DEFAULTS: State[] = ["live", "archived", "never finished"];
const TABLE = KINDS.flatMap((kind) => DEFAULTS.flatMap((def) => COPIES.map((copy) => ({ kind, def, copy }))));
/** The copy stands first: a choice by the order of the rows would take it. */
function given(kind: string, def: State | "missing", copy: State) {
  store.rows = [row("copy", "0.9.0", kind, copy), ...(def === "missing" ? [] : [row("default", "1.0.0", kind, def)])];
  registerKind(kind);
}

describe("an install works on the default row only (cinatra#8353)", () => {
  it.each(TABLE)("a $kind, default $def, copy $copy: ends with one live default, the copy as it was", async ({ kind, def, copy }) => {
    given(kind, def, copy);
    await install(kind, "3.0.0");
    expect(copyNow()).toEqual(row("copy", "0.9.0", kind, copy));
    expect(defaults()).toHaveLength(1);
    expect(defaults()[0]).toMatchObject({ status: "active", source: { integrity: "sha512-real" }, ...ORGANIZATION });
    // An install over a finished default is not asked here for its version.
    if (def !== "live") expect(defaults()[0]!.source.version).toBe("3.0.0");
  });

  it.each(TABLE.filter((t) => !(t.kind === "agent" && t.def === "live")))(
    "a failed install of a $kind, default $def, copy $copy: leaves the copy, and a finished default at its version and live",
    async ({ kind, def, copy }) => {
      given(kind, def, copy);
      pipeline.mockRejectedValue(new Error("the registry is away"));
      await expect(install(kind, "3.0.0")).rejects.toThrow(/the registry is away/);
      expect(copyNow()).toEqual(row("copy", "0.9.0", kind, copy));
      // An archived default is brought back before the download, so it stays live at its version.
      // What becomes of one that was never finished is not asked here.
      if (def !== "never finished") expect(defaults()).toEqual([row("default", "1.0.0", kind, "live")]);
    },
  );

  const KEPT = {
    1: '"@acme/harbor-thing" is here only in a version that was kept beside the main one, and the main version is gone',
    2: '"@acme/harbor-thing" is here only in versions that were kept beside the main one, and the main version is gone',
  };
  const refusal = (copies: 1 | 2) =>
    `${KEPT[copies]} — refusing to install it. Force-delete the extension, then install it again; ` +
    `that removes it everywhere in Cinatra.`;

  it.each(
    ["connector", "agent", "skill", "artifact"].flatMap((kind) => COPIES.map((copy) => ({ kind, copy }))),
  )("a $kind, no default, only a $copy copy: refused with the reason, nothing written or started", async ({ kind, copy }) => {
    given(kind, "missing", copy);
    // Another version, and the version the copy has.
    for (const version of ["3.0.0", "0.9.0"]) {
      const error = await install(kind, version).then(() => null, (e: Error) => e);
      expect(error?.message).toBe(refusal(1));
    }
    expect(store.rows).toEqual([row("copy", "0.9.0", kind, copy)]);
    expect(pipeline).not.toHaveBeenCalled();
    expect(handler.install).not.toHaveBeenCalled();
  });

  it("what the refusal tells to do works: a force-delete removes every copy at every place, and the install then goes through", async () => {
    given("agent", "missing", "live");
    store.rows.push(
      row("archived-copy", "0.8.0", "agent", "archived"),
      row("elsewhere", "1.0.0", "agent", "live", { organizationId: "org-2", ownerLevel: "organization", ownerId: "org-2" }),
      { ...row("other-package", "1.0.0", "agent", "live"), packageName: "@acme/other" },
    );
    const error = await install("agent", "3.0.0").then(() => null, (e: Error) => e);
    expect(error?.message).toBe(refusal(2));
    await extensionRegistry.forceDelete("agent", ref("0.9.0"), { ...actor, platformRole: "platform_admin" });
    expect(store.rows.map((r) => r.id)).toEqual(["other-package"]);
    await install("agent", "3.0.0");
    expect(defaults().filter((r) => r.packageName === PACKAGE)).toMatchObject([
      { status: "active", source: { version: "3.0.0" }, ...ORGANIZATION },
    ]);
  });

  // A reinstall is an uninstall and then an install. Where the first step archives,
  // it must not begin when the second would be refused.
  const platformAdmin: Actor = { ...actor, platformRole: "platform_admin" };
  it.each([
    ...COPIES.map((copy) => ({ who: "a platform administrator, a used agent", by: platformAdmin, kind: "agent", runs: 1, copy, place: ORGANIZATION })),
    { who: "a platform administrator, a used agent for the whole workspace", by: platformAdmin, kind: "agent", runs: 1, copy: "live" as const, place: WORKSPACE },
    ...["connector", "agent", "skill", "artifact"].map((kind) => ({ who: `an organization administrator, a ${kind}`, by: actor, kind, runs: 0, copy: "live" as const, place: ORGANIZATION })),
  ])("reinstall by $who, only a $copy copy: refused before anything is archived", async ({ by, kind, runs, copy, place }) => {
    store.rows = [row("copy", "0.9.0", kind, copy, place)];
    registerKind(kind);
    agent.runs = runs;
    expect(await reinstallLatestExtensionPackage(PACKAGE, by)).toEqual({ success: false, error: refusal(1) });
    expect(store.rows).toEqual([row("copy", "0.9.0", kind, copy, place)]);
    for (const step of [handler.archive, handler.uninstall, handler.install, teardown, pipeline]) expect(step).not.toHaveBeenCalled();
  });

  // The scope of the person holds only a copy, and the default stands in another one.
  const elsewhere = [
    { where: "at the platform", copy: ORGANIZATION, def: PLATFORM },
    { where: "in the organization, below a live copy for the workspace", copy: WORKSPACE, def: ORGANIZATION },
  ];
  it.each(elsewhere)("the default stands $where: a used agent is not reinstalled, and nothing changes", async ({ copy, def }) => {
    const before = [row("copy", "0.9.0", "agent", "live", copy), row("default", "1.0.0", "agent", "live", def)];
    store.rows = structuredClone(before);
    registerKind("agent");
    agent.runs = 1;
    expect(await reinstallLatestExtensionPackage(PACKAGE, platformAdmin)).toEqual({ success: false, error: refusal(1) });
    expect(store.rows).toEqual(before);
    for (const step of [handler.archive, handler.uninstall, handler.install, teardown, pipeline]) expect(step).not.toHaveBeenCalled();
  });

  it("reinstall of an agent nobody used, only a copy: the uninstall removes the copy, and the install goes through", async () => {
    given("agent", "missing", "live");
    expect(await reinstallLatestExtensionPackage(PACKAGE, platformAdmin)).toEqual({ success: true });
    expect(store.rows).toMatchObject([{ isDefault: true, status: "active", source: { version: "3.0.0" }, ...ORGANIZATION }]);
  });

  it.each([
    { who: "a platform administrator", by: platformAdmin, runs: 1 },
    { who: "an organization administrator", by: actor, runs: 0 },
  ])("reinstall of a default by $who: it is archived and comes back at the new version", async ({ by, runs }) => {
    store.rows = [row("default", "1.0.0", "agent", "live")];
    registerKind("agent");
    agent.runs = runs;
    expect(await reinstallLatestExtensionPackage(PACKAGE, by)).toEqual({ success: true });
    expect(handler.archive).toHaveBeenCalledTimes(1);
    expect(store.rows).toMatchObject([{ id: "default", status: "active", source: { version: "3.0.0" } }]);
  });

  it.each([
    { def: "live" as const, copy: "archived" as const },
    { def: "archived" as const, copy: "live" as const },
    { def: "archived" as const, copy: "archived" as const },
  ])("a $def default beside an $copy copy: a reinstall is refused as ambiguous and changes nothing", async ({ def, copy }) => {
    const before = [row("default", "1.0.0", "agent", def), row("copy", "0.9.0", "agent", copy)];
    registerKind("agent");
    agent.runs = 1;
    for (const by of [actor, platformAdmin]) {
      store.rows = structuredClone(before);
      expect(await reinstallLatestExtensionPackage(PACKAGE, by)).toEqual({ success: false, error: expect.stringMatching(/ambiguous/i) });
      expect(store.rows).toEqual(before);
      for (const step of [handler.archive, handler.uninstall, handler.install, teardown, pipeline]) expect(step).not.toHaveBeenCalled();
    }
  });

  it("an uninstall without an install behind it still archives a copy", async () => {
    given("agent", "missing", "live");
    agent.runs = 1;
    await extensionRegistry.uninstall("agent", ref("0.9.0"), platformAdmin);
    expect(store.rows).toMatchObject([{ id: "copy", status: "archived" }]);
  });

  it("a copy of that version at another place does not stand in the way", async () => {
    given("agent", "missing", "live");
    Object.assign(store.rows[0]!, { organizationId: "org-2", ownerId: "org-2" });
    await install("agent", "0.9.0");
    expect(defaults()).toMatchObject([{ version: "0.9.0", status: "active", ...ORGANIZATION }]);
  });

  // A copy that is made beside the workspace's default is stored at the platform's
  // place. An install without an organization looks there, and its default is the
  // workspace's: it is not gone.
  const noOrganization: Actor = { ...actor, orgId: undefined, orgRole: undefined, platformRole: "platform_admin" };
  const finished = COPIES.filter((copy) => copy !== "never finished");
  it.each(KINDS.flatMap((kind) => finished.map((copy) => ({ kind, copy }))))(
    "without an organization, a $kind, a $copy copy of the workspace's live default: the install works on that default",
    async ({ kind, copy }) => {
      store.rows = [row("copy", "0.9.0", kind, copy, PLATFORM), row("default", "1.0.0", kind, "live", WORKSPACE)];
      registerKind(kind);
      await extensionRegistry.install(kind, ref("3.0.0"), noOrganization);
      // As over any live default: a connector is loaded again, for the others it is there already.
      const version = kind === "connector" ? "3.0.0" : "1.0.0";
      const now = row("default", "1.0.0", kind, "live", WORKSPACE);
      expect(store.rows).toEqual([row("copy", "0.9.0", kind, copy, PLATFORM), { ...now, source: { ...now.source, version } }]);
    },
  );

  it.each(KINDS.flatMap((kind) => finished.map((copy) => ({ kind, copy }))))(
    "without an organization, a $kind, a $copy copy of the workspace's archived default: refused with that reason, and what it tells to do works",
    async ({ kind, copy }) => {
      const before = [row("copy", "0.9.0", kind, copy, PLATFORM), row("default", "1.0.0", kind, "archived", WORKSPACE)];
      store.rows = structuredClone(before);
      registerKind(kind);
      const error = await extensionRegistry.install(kind, ref("3.0.0"), noOrganization).then(() => null, (e: Error) => e);
      expect(error?.message).toBe(
        '"@acme/harbor-thing" is here only in a version that was kept beside the main one, and the main version ' +
          "is archived for the workspace — refusing to install it. Install it for the workspace instead.",
      );
      expect(store.rows).toEqual(before);
      expect(pipeline).not.toHaveBeenCalled();
      await extensionRegistry.install(kind, ref("3.0.0"), noOrganization, { rowOwnership: WORKSPACE });
      expect(copyNow()).toEqual(before[0]);
      expect(defaults()).toMatchObject([{ id: "default", status: "active", source: { version: "3.0.0" }, ...WORKSPACE }]);
    },
  );

  // An install that cannot save who may use the extension is undone. The undo takes
  // back the default it brought back, by its id: beside a copy the package's name
  // alone means two rows, and the default stayed live with the rights it had before.
  const team = { level: "team" as const, id: "11111111-2222-4333-8444-555555555555" };
  const noRights = [
    { why: "the rights of a team cannot be saved", accessTarget: team, place: ORGANIZATION, stage: "access" },
    { why: "the rights of the workspace cannot be saved", accessTarget: { level: "workspace" as const, id: "org-1" }, place: WORKSPACE, stage: "access" },
    { why: "nobody was chosen who may use it", accessTarget: undefined, place: ORGANIZATION, stage: "access-required" },
  ];
  it.each(
    noRights.flatMap((t) => ["connector", "artifact"].flatMap((kind) => COPIES.map((copy) => ({ ...t, kind, copy })))),
  )("$why, a $kind, archived default beside a $copy copy: the default is archived again, the copy as it was", async ({ accessTarget, place, stage, kind, copy }) => {
    store.rows = [row("copy", "0.9.0", kind, copy, place), row("default", "1.0.0", kind, "archived", place)];
    registerKind(kind);
    saveAccess.mockRejectedValue(new Error("the store of the rights is away"));
    const answer = await installExtensionPackageFormAction({ packageName: PACKAGE, packageVersion: "3.0.0", accessTarget });
    expect(pipeline).toHaveBeenCalled();
    expect(saveAccess).toHaveBeenCalledTimes(accessTarget ? 1 : 0);
    expect(answer).toEqual({ ok: false, category: "unrecoverable", stage });
    expect(defaults()).toMatchObject([{ id: "default", status: "archived", ...place }]);
    expect(copyNow()).toEqual(row("copy", "0.9.0", kind, copy, place));
  });

  it.each(noRights)("$why, and a live extension uses the live copy: the default is archived again", async ({ accessTarget, place, stage }) => {
    const user = { ...row("user", "1.0.0", "connector", "live", place), packageName: "@acme/other" };
    user.dependencies = [
      { packageName: PACKAGE, edgeType: "runtime", requirement: "required", versionConstraint: { kind: "semver-range", range: "0.9.0" }, resolvedInstallId: "copy" },
    ];
    store.rows = [row("copy", "0.9.0", "connector", "live", place), row("default", "1.0.0", "connector", "archived", place), user];
    registerKind("connector");
    // The uninstall of the package is refused for that user.
    await expect(extensionRegistry.uninstall("connector", ref("0.9.0"), { ...actor, platformRole: "platform_admin" })).rejects.toThrow(/required by active dependents/);
    saveAccess.mockRejectedValue(new Error("the store of the rights is away"));
    const answer = await installExtensionPackageFormAction({ packageName: PACKAGE, packageVersion: "3.0.0", accessTarget });
    expect(answer).toEqual({ ok: false, category: "unrecoverable", stage });
    expect(store.rows.map((r) => [r.id, r.status])).toEqual([["copy", "active"], ["default", "archived"], ["user", "active"]]);
  });

  const copyOp = { version: "0.9.0", installOpId: "copy-op", phase: "finalized" };
  const defaultOp = { version: "0.0.0", installOpId: "op", phase: "finalized" };
  it.each([
    { of: "a copy only", ops: [copyOp], marked: [] },
    { of: "the default and a copy", ops: [defaultOp, copyOp], marked: [{ installOpId: "op", phase: "rolled_back" }] },
    { of: "a finished copy and an unfinished default", ops: [copyOp, { ...defaultOp, phase: "failed" }], marked: [{ installOpId: "op", phase: "rolled_back" }] },
  ])("the undo of an install in several steps, journal entries of $of: removes the default it made and marks only the default's entry", async ({ ops, marked }) => {
    const { makeDefaultInstallBatchSagaDeps } = await import("@/lib/extension-install-batch");
    const deps = await makeDefaultInstallBatchSagaDeps();
    given("agent", "live", "live");
    journal.ops = ops;
    await deps.uninstallMemberRowScoped(
      { typeId: "agent", packageName: PACKAGE, version: "1.0.0", scopeOrgId: "org-1", createdRowIds: ["default"] },
      actor,
    );
    expect(store.rows).toEqual([row("copy", "0.9.0", "agent", "live")]);
    expect(journal.advanceInstallOpPhase.mock.calls.map(([change]) => change)).toEqual(marked);
  });

  // The whole install in several steps with its real readings of rows and journal,
  // and with the REAL dispatcher for the step that is asked about. Doubles: the plan,
  // the other steps, the updates and copies, and the ledger that is read here.
  // `platformDefault` is a live default of the same package at another place.
  const platformDefault = { ...row("other-default", "5.0.0", "agent", "live", PLATFORM), isDefault: true };
  const platformOp = { ...defaultOp, installOpId: "platform-op", place: null };
  const workspaceOp = { ...platformOp, installOpId: "workspace-op" };
  const made = { ...defaultOp, installOpId: "made" };
  /** `makes`: the entry the installation itself writes. `refused`: how the real dispatcher answers. */
  type Step = { name: string; def: State | "missing"; noCopy?: boolean; other?: Row; place?: typeof WORKSPACE; ops: typeof journal.ops; member?: object; makes?: (typeof journal.ops)[number]; before: object; refused?: string; step?: object };
  const atWorkspace = { place: WORKSPACE, member: { rowOwnership: WORKSPACE } };
  it.each<Step>([
    { name: "only a copy", def: "missing", ops: [copyOp], before: { present: false }, refused: refusal(1) },
    { name: "the default and a copy", def: "live", ops: [defaultOp, copyOp], before: { present: true, version: "1.0.0", installOpId: "op", installOpPhase: "finalized" }, step: { installOpId: "op" } },
    { name: "a finished copy and an unfinished default", def: "live", ops: [copyOp, { ...defaultOp, phase: "failed" }], before: { present: true, version: "1.0.0", installOpId: "op", installOpPhase: "failed" }, step: { installOpId: "op" } },
    { name: "an archived default and a copy", def: "archived", ops: [defaultOp, copyOp], before: { present: false, installOpId: "op", installOpPhase: "finalized" }, step: { installOpId: "op" } },
    { name: "only a copy, and the platform's default", def: "missing", other: platformDefault, ops: [copyOp, platformOp], before: { present: false }, refused: refusal(1) },
    { name: "only a copy after a failed default, and the platform's default", def: "missing", other: platformDefault, ops: [{ ...defaultOp, phase: "failed" }, platformOp], before: { present: false, installOpId: "op", installOpPhase: "failed" }, refused: refusal(1) },
    { name: "the default, and the platform's default", def: "live", other: platformDefault, ops: [defaultOp, platformOp], before: { present: true, version: "1.0.0", installOpId: "op", installOpPhase: "finalized" }, step: { installOpId: "op" } },
    { name: "nothing, and the platform's default", def: "missing", noCopy: true, other: platformDefault, ops: [platformOp], makes: made, before: { present: false }, step: { installOpId: "made" } },
    { name: "a member without a planned place, and the platform's default", def: "missing", noCopy: true, other: platformDefault, ops: [platformOp], member: { rowOwnership: undefined }, makes: made, before: { present: false }, step: { installOpId: "made" } },
    { name: "in the workspace the default and a copy", def: "live", ...atWorkspace, ops: [workspaceOp], before: { present: true, version: "1.0.0", installOpId: "workspace-op", installOpPhase: "finalized" }, step: { installOpId: "workspace-op" } },
    { name: "in the workspace an archived default", def: "archived", noCopy: true, ...atWorkspace, ops: [workspaceOp], before: { present: false, installOpId: "workspace-op", installOpPhase: "finalized" }, step: { installOpId: "workspace-op" } },
    { name: "in the workspace an archived default and a copy", def: "archived", ...atWorkspace, ops: [workspaceOp], before: { present: false, installOpId: "workspace-op", installOpPhase: "finalized" }, step: { installOpId: "workspace-op" } },
    { name: "in the workspace an archived default without an entry", def: "archived", noCopy: true, ...atWorkspace, ops: [], before: { present: false }, step: {} },
    { name: "in the workspace only a copy, and the platform's default", def: "missing", other: platformDefault, ...atWorkspace, ops: [platformOp], before: { present: false }, refused: refusal(1) },
    { name: "in the workspace nothing, and the platform's default", def: "missing", noCopy: true, other: platformDefault, ...atWorkspace, ops: [platformOp], makes: { ...made, place: null }, before: { present: false }, step: { installOpId: "made" } },
  ])("an install in several steps writes the state and journal entry of its own place to its ledger, never a copy's: $name", async (given) => {
    await ledgerOfInstall(given);
    // What the real dispatcher did: the default stands live at its place, or nothing changed.
    const here = store.rows.filter((r) => r.isDefault && r.packageName === PACKAGE && r.id !== "other-default");
    if (given.refused) expect(here).toEqual([]);
    else expect(here).toMatchObject([{ status: "active", ...(given.place ?? ORGANIZATION) }]);
    if (given.other) expect(store.rows.find((r) => r.id === "other-default")).toEqual(given.other);
    if (!given.noCopy) expect(copyNow()).toEqual(row("copy", "0.9.0", "agent", "live", given.place));
  });

  // Not a fresh install, so as before this change: the row of the organization, a
  // copy too, else the platform's.
  it.each<Step>([
    { name: "an update where only a copy is left", def: "missing", other: platformDefault, ops: [copyOp, platformOp], member: { action: "update" }, before: { present: true, version: "0.9.0", installOpId: "copy-op", installOpPhase: "finalized" }, step: { installOpId: "copy-op" } },
    { name: "a copy that satisfies the member", def: "missing", other: platformDefault, ops: [copyOp, platformOp], member: { alreadyInstalled: true }, before: { present: true, version: "0.9.0", installOpId: "copy-op", installOpPhase: "finalized" } },
    { name: "an update of the platform's default", def: "missing", noCopy: true, other: platformDefault, ops: [], member: { action: "update" }, before: { present: true, version: "5.0.0" }, step: {} },
    { name: "a platform's default that satisfies the member", def: "missing", noCopy: true, other: platformDefault, ops: [], member: { alreadyInstalled: true }, before: { present: true, version: "5.0.0" } },
    { name: "a new copy beside the default", def: "live", noCopy: true, ops: [defaultOp, { ...copyOp, version: "2.0.0" }], member: { action: "install-side-by-side", version: "2.0.0", sideBySideScopeOrgId: "org-1" }, before: { present: true, version: "1.0.0", installOpId: "op", installOpPhase: "finalized" }, step: { installOpId: "copy-op" } },
  ])("an install in several steps writes for every other member what it wrote before: $name", ledgerOfInstall);

  async function ledgerOfInstall({ def, noCopy, other, place, ops, member: own, makes, before, refused, step }: Step) {
    const { makeDefaultInstallBatchSagaDeps, installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
    given("agent", def, "live");
    if (noCopy) store.rows.shift();
    if (place) for (const r of store.rows) Object.assign(r, place);
    // First, so that a choice by the order of the rows would take it.
    if (other) store.rows.unshift(structuredClone(other));
    journal.ops = [...ops];
    const member = (packageName: string) => ({ packageName, version: "1.0.0", typeId: "agent" as const, action: "install" as const, alreadyInstalled: false, requestedBy: [], rowOwnership: ORGANIZATION });
    const members: Array<Record<string, unknown>> = [];
    const batch = { batchId: "b", rootPackage: "@acme/root", orgId: "org-1", phase: "installing", members, createdAt: "", updatedAt: "" } as never;
    const written: Array<Record<string, unknown>> = [];
    const real = await makeDefaultInstallBatchSagaDeps();
    const run = installExtensionWithDependencies({ packageName: "@acme/root", version: "1.0.0", actor }, {
      ...real,
      isGatekeptInstallEnabled: () => false,
      withGlobalLifecycleLock: async (run) => run(),
      withSagaOwnedFanout: async (_root, run) => run(),
      withPackageInstallLock: async (_name, run) => run(),
      triggerAgentRuntimeReload: async () => ({ ok: true }) as never,
      agentRuntimeNotLoaded: async () => null,
      plan: async () => ({ ordered: [{ ...member(PACKAGE), ...own }, member("@acme/second"), member("@acme/root")], root: { packageName: "@acme/root", version: "1.0.0" }, source: "manifest-walk", memberKinds: new Map() }) as never,
      installMember: async (step, by) => {
        if (step.packageName !== PACKAGE) return;
        await real.installMember(step, by);
        if (makes) journal.ops.push(makes);
      },
      updateMemberPackage: async () => undefined,
      installMemberSideBySide: async () => undefined,
      ledger: {
        begin: async (input) => {
          members.push(...(input.members as never[]));
          return batch;
        },
        setPhase: async () => batch,
        updateMember: async (_id, name, patch) => {
          if (name === PACKAGE && patch.status === "installed") written.push(patch as Record<string, unknown>);
          return batch;
        },
        listActive: async () => [],
      },
    });
    if (refused) await expect(run).rejects.toThrow(refused);
    else await run;
    expect(members.find((m) => m.packageName === PACKAGE)!.preState).toEqual(before);
    expect(written).toEqual(step ? [{ status: "installed", ...step }] : []);
  }

  it("an install in several steps reads the default for its state before, never a copy", async () => {
    const { makeDefaultInstallBatchSagaDeps } = await import("@/lib/extension-install-batch");
    const deps = await makeDefaultInstallBatchSagaDeps();
    given("agent", "live", "live");
    expect(await deps.readLiveRowVersion(PACKAGE, "org-1", ORGANIZATION)).toEqual({ present: true, version: "1.0.0" });
    given("agent", "missing", "live");
    expect(await deps.readLiveRowVersion(PACKAGE, "org-1", ORGANIZATION)).toEqual({ present: false });
    given("agent", "archived", "live");
    expect(await deps.readLiveRowVersion(PACKAGE, "org-1", ORGANIZATION)).toEqual({ present: false, archived: true });
    // A copy of the workspace's default stands at the platform's place; the install works on that default.
    store.rows = [row("copy", "0.9.0", "agent", "live", PLATFORM), row("default", "1.0.0", "agent", "live", WORKSPACE)];
    expect(await deps.readLiveRowVersion(PACKAGE, null, PLATFORM as never)).toEqual({ present: true, version: "1.0.0" });
  });
});
