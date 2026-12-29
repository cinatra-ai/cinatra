import { beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#8353: an install and an update work on the default row only. A package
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

const { store, pipeline, journal, agent } = vi.hoisted(() => ({
  agent: { runs: 0 },
  journal: { readInstallOp: vi.fn(), advanceInstallOpPhase: vi.fn() },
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
vi.mock("@/lib/extension-install-ops", async (original) => ({ ...(await original<object>()), ...journal }));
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
vi.mock("@/lib/auth-session", () => ({ requireAdminSession: async () => ({ user: { id: "u1" }, session: {} }) }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("../../../packages/extensions/src/handler-bootstrap", () => ({}));
vi.mock("../../../packages/extensions/src/utils", async (original) => ({
  ...(await original<object>()),
  resolveExtensionPackageForLifecycle: async () => ({ resolvedVersion: "3.0.0", typeId: store.rows[0]!.kind }),
}));

import { extensionRegistry, setExtensionActivateHook, type Actor } from "@cinatra-ai/extensions";
import { reinstallLatestExtensionPackage } from "@cinatra-ai/extensions/actions";
import { setExtensionCapabilityTeardownHook } from "../../../packages/extensions/src/capability-teardown-hook";
import { lifecycleRowAnchor, resolveInstallPlace, resolveLifecycleScope } from "@cinatra-ai/extensions/lifecycle-target-resolver";
import { pickSingleActiveRow, pickSingleWorkspaceAnchoredActiveRow } from "@/lib/extension-install-anchor";
import { runHostExtensionInstallAndActivate } from "@/lib/extension-runtime-activate";

const PACKAGE = "@acme/harbor-thing";
const ORGANIZATION = { organizationId: "org-1", ownerLevel: "organization", ownerId: "org-1" };
const WORKSPACE = { organizationId: null, ownerLevel: "workspace", ownerId: "__platform__" };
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
const run = (op: "install" | "update", kind: string, version: string, options?: object) =>
  op === "install"
    ? extensionRegistry.install(kind, ref(version), actor, options as never)
    : extensionRegistry.update(kind, ref(version), actor, options as never);

beforeEach(() => {
  vi.clearAllMocks();
  agent.runs = 0;
  setExtensionCapabilityTeardownHook(teardown);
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
    return { installed: true, activated: true, version: input.version, storeDir: "/none", packageName: input.packageName };
  });
});

const KINDS = ["connector", "agent"];
const COPIES: State[] = ["live", "archived", "never finished"];
const DEFAULTS: State[] = ["live", "archived", "never finished"];
const TABLE = KINDS.flatMap((kind) =>
  (["install", "update"] as const).flatMap((op) =>
    DEFAULTS.flatMap((def) => COPIES.map((copy) => ({ kind, op, def, copy }))),
  ),
);
/** The copy stands first: a choice by the order of the rows would take it. */
function given(kind: string, def: State | "missing", copy: State) {
  store.rows = [row("copy", "0.9.0", kind, copy), ...(def === "missing" ? [] : [row("default", "1.0.0", kind, def)])];
  registerKind(kind);
}

describe("an install and an update work on the default row only (cinatra#8353)", () => {
  it.each(TABLE)("$op of a $kind, default $def, copy $copy: ends with one live default, the copy as it was", async ({ kind, op, def, copy }) => {
    given(kind, def, copy);
    await run(op, kind, "3.0.0");
    expect(copyNow()).toEqual(row("copy", "0.9.0", kind, copy));
    expect(defaults()).toHaveLength(1);
    expect(defaults()[0]).toMatchObject({ status: "active", source: { integrity: "sha512-real" }, ...ORGANIZATION });
    // An install over a finished default is not asked here for its version.
    if (!(op === "install" && def === "live")) expect(defaults()[0]!.source.version).toBe("3.0.0");
  });

  it.each(TABLE.filter((t) => !(t.kind === "agent" && t.op === "install" && t.def === "live")))(
    "a failed $op of a $kind, default $def, copy $copy: leaves the copy, and a finished default at its version and live",
    async ({ kind, op, def, copy }) => {
      given(kind, def, copy);
      pipeline.mockRejectedValue(new Error("the registry is away"));
      await expect(run(op, kind, "3.0.0")).rejects.toThrow(/the registry is away/);
      expect(copyNow()).toEqual(row("copy", "0.9.0", kind, copy));
      // An archived default is brought back before the download, so it stays live at its version.
      // What becomes of one that was never finished is not asked here.
      if (def !== "never finished") expect(defaults()).toEqual([row("default", "1.0.0", kind, "live")]);
    },
  );

  it.each(COPIES)("an agent update that fails after the download goes back to the default's version, copy %s", async (copy) => {
    given("agent", "live", copy);
    handler.update.mockRejectedValue(new Error("the agent is not readable"));
    await expect(run("update", "agent", "3.0.0")).rejects.toThrow(/the agent is not readable/);
    expect(pipeline.mock.calls.map(([input]) => input.version)).toEqual(["3.0.0", "1.0.0"]);
    expect(defaults()).toMatchObject([{ id: "default", source: { version: "1.0.0" } }]);
    expect(copyNow()).toEqual(row("copy", "0.9.0", "agent", copy));
  });

  const KEPT = {
    1: '"@acme/harbor-thing" is here only in a version that was kept beside the main one, and the main version is gone',
    2: '"@acme/harbor-thing" is here only in versions that were kept beside the main one, and the main version is gone',
  };
  const refusal = (op: string, copies: 1 | 2) =>
    `${KEPT[copies]} — refusing to ${op} it. Force-delete the extension, then install it again; ` +
    `that removes it everywhere in Cinatra.`;

  it.each(
    ["connector", "agent", "skill", "artifact"].flatMap((kind) =>
      (["install", "update"] as const).flatMap((op) => COPIES.map((copy) => ({ kind, op, copy }))),
    ),
  )("$op of a $kind, no default, only a $copy copy: refused with the reason, nothing written or started", async ({ kind, op, copy }) => {
    given(kind, "missing", copy);
    // Another version, and the version the copy has.
    for (const version of ["3.0.0", "0.9.0"]) {
      const error = await run(op, kind, version).then(() => null, (e: Error) => e);
      expect(error?.message).toBe(refusal(op, 1));
    }
    expect(store.rows).toEqual([row("copy", "0.9.0", kind, copy)]);
    expect(pipeline).not.toHaveBeenCalled();
    expect(handler[op]).not.toHaveBeenCalled();
  });

  it("what the refusal tells to do works: a force-delete removes every copy at every place, and the install then goes through", async () => {
    given("agent", "missing", "live");
    store.rows.push(
      row("archived-copy", "0.8.0", "agent", "archived"),
      row("elsewhere", "1.0.0", "agent", "live", { organizationId: "org-2", ownerLevel: "organization", ownerId: "org-2" }),
      { ...row("other-package", "1.0.0", "agent", "live"), packageName: "@acme/other" },
    );
    const error = await run("install", "agent", "3.0.0").then(() => null, (e: Error) => e);
    expect(error?.message).toBe(refusal("install", 2));
    await extensionRegistry.forceDelete("agent", ref("0.9.0"), { ...actor, platformRole: "platform_admin" });
    expect(store.rows.map((r) => r.id)).toEqual(["other-package"]);
    await run("install", "agent", "3.0.0");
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
    expect(await reinstallLatestExtensionPackage(PACKAGE, by)).toEqual({ success: false, error: refusal("install", 1) });
    expect(store.rows).toEqual([row("copy", "0.9.0", kind, copy, place)]);
    for (const step of [handler.archive, handler.uninstall, handler.install, teardown, pipeline]) expect(step).not.toHaveBeenCalled();
  });

  // The scope of the person holds only a copy, and the default stands in another one.
  const elsewhere = [
    { where: "at the platform", copy: ORGANIZATION, def: PLATFORM },
    { where: "in the organization, below a live copy for the workspace", copy: WORKSPACE, def: ORGANIZATION },
  ];
  it.each(elsewhere)("the default stands $where: a used agent is not reinstalled or updated, and nothing changes", async ({ copy, def }) => {
    const before = [row("copy", "0.9.0", "agent", "live", copy), row("default", "1.0.0", "agent", "live", def)];
    store.rows = structuredClone(before);
    registerKind("agent");
    agent.runs = 1;
    expect(await reinstallLatestExtensionPackage(PACKAGE, platformAdmin)).toEqual({ success: false, error: refusal("install", 1) });
    const error = await extensionRegistry.update("agent", ref("3.0.0"), platformAdmin).then(() => null, (e: Error) => e);
    expect(error?.message).toBe(refusal("update", 1));
    expect(store.rows).toEqual(before);
    for (const step of [handler.archive, handler.uninstall, handler.install, handler.update, teardown, pipeline]) expect(step).not.toHaveBeenCalled();
  });

  it("the uninstall of a reinstall archives nothing when the install goes to another place", async () => {
    const before = [row("default", "1.0.0", "agent", "live"), row("other", "1.0.0", "agent", "live", PLATFORM)];
    store.rows = structuredClone(before);
    registerKind("agent");
    agent.runs = 1;
    for (const by of [actor, platformAdmin]) {
      await expect(extensionRegistry.uninstall("agent", ref("3.0.0"), by, { thenInstall: { rowOwnership: PLATFORM as never } })).rejects.toThrow(/was changed meanwhile/);
    }
    expect(store.rows).toEqual(before);
    expect(handler.archive).not.toHaveBeenCalled();
  });

  it("whenever an uninstall finds its row, an install or an update goes to the place of that row", () => {
    const kinds = [ORGANIZATION, WORKSPACE, PLATFORM].flatMap((place) =>
      (["live", "archived"] as const).flatMap((state) => [
        { ...row("default", "1.0.0", "agent", state, place) },
        { ...row("copy", "0.9.0", "agent", state, place) },
        ...(place === PLATFORM ? [{ ...row("default", "0.0.0", "agent", state, place), source: { type: "bundled", version: "0.0.0" } }] : []),
      ]),
    );
    const sets = [...kinds.map((a) => [a]), ...kinds.flatMap((a) => kinds.map((b) => [a, b])), ...kinds.flatMap((a) => kinds.flatMap((b) => kinds.map((c) => [a, b, c])))];
    let found = 0;
    for (const rows of sets) {
      for (const by of [actor, platformAdmin, { ...platformAdmin, orgId: null }]) {
        const target = resolveLifecycleScope(rows as never, by as Actor);
        if (!target.ok) continue;
        found += 1;
        expect([rows, by, resolveInstallPlace(rows as never, by as Actor)]).toEqual([rows, by, lifecycleRowAnchor(target.row)]);
      }
    }
    expect(found).toBeGreaterThan(1_000);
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
  ])("a $def default beside an $copy copy: a reinstall is refused as ambiguous and changes nothing, and the default names the place of an install or an update", async ({ def, copy }) => {
    const before = [row("default", "1.0.0", "agent", def), row("copy", "0.9.0", "agent", copy)];
    registerKind("agent");
    agent.runs = 1;
    for (const by of [actor, platformAdmin]) {
      store.rows = structuredClone(before);
      expect(await reinstallLatestExtensionPackage(PACKAGE, by)).toEqual({ success: false, error: expect.stringMatching(/ambiguous/i) });
      expect(store.rows).toEqual(before);
      for (const step of [handler.archive, handler.uninstall, handler.install, teardown, pipeline]) expect(step).not.toHaveBeenCalled();
      expect(resolveInstallPlace(before as never, by)).toEqual(lifecycleRowAnchor(before[0] as never));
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
    await run("install", "agent", "0.9.0");
    expect(defaults()).toMatchObject([{ version: "0.9.0", status: "active", ...ORGANIZATION }]);
  });

  // A copy outside an organization stands at the platform level.
  it.each<{ copies: State[] }>([
    { copies: ["live"] },
    { copies: ["live", "live"] },
    { copies: ["archived", "live"] },
    { copies: ["archived", "archived", "live"] },
    { copies: ["archived", "archived"] },
  ])("an update from an organization, only platform copies there ($copies): refused, nothing written", async ({ copies }) => {
    const before = copies.map((state, i) => row(`copy-${i}`, `0.${i + 1}.0`, "agent", state, PLATFORM));
    store.rows = structuredClone(before);
    registerKind("agent");
    const admin: Actor = { ...actor, platformRole: "platform_admin" };
    const error = await extensionRegistry.update("agent", ref("3.0.0"), admin).then(() => null, (e: Error) => e);
    expect(error?.message).toBe(refusal("update", before.length === 1 ? 1 : 2));
    expect(store.rows).toEqual(before);
  });

  it("an archived install of the organization beside an archived one for the workspace names no place, as before", () => {
    const rows = [
      row("default", "1.0.0", "agent", "archived"),
      row("default", "1.0.0", "agent", "archived", WORKSPACE),
      { ...row("default", "0.0.0", "agent", "live", PLATFORM), source: { type: "bundled", version: "0.0.0" } },
    ] as never;
    expect(resolveLifecycleScope(rows, platformAdmin)).toMatchObject({ ok: false, code: "ambiguous_target" });
    expect(resolveInstallPlace(rows, platformAdmin)).toBeNull();
    expect(resolveInstallPlace(rows, platformAdmin, { ownerLevel: "workspace" })).toEqual(WORKSPACE);
    expect(resolveInstallPlace(rows, actor)).toEqual(ORGANIZATION);
  });

  it("copies at different places name none of them", () => {
    const rows = [row("a", "0.1.0", "agent", "live", PLATFORM), row("b", "0.2.0", "agent", "live", WORKSPACE)] as never;
    const admin: Actor = { ...actor, platformRole: "platform_admin" };
    expect(resolveInstallPlace(rows, admin)).toBeNull();
    expect(resolveInstallPlace(rows, admin, { ownerLevel: "workspace" })).toEqual(WORKSPACE);
  });

  it.each([
    { left: "archived" as State, copy: "live" as State },
    { left: "live" as State, copy: "live" as State },
  ])("an update from an organization keeps the place of a workspace default ($left) beside a copy", async ({ left, copy }) => {
    store.rows = [row("copy", "0.9.0", "agent", copy, PLATFORM), row("default", "1.0.0", "agent", left, WORKSPACE)];
    registerKind("agent");
    await extensionRegistry.update("agent", ref("3.0.0"), { ...actor, platformRole: "platform_admin" });
    expect(defaults()).toMatchObject([{ id: "default", source: { version: "3.0.0" }, status: "active", ...WORKSPACE }]);
    expect(copyNow()).toEqual(row("copy", "0.9.0", "agent", copy, PLATFORM));
  });

  it("the version check of an update reads the default, and refuses when only a copy is there", async () => {
    given("agent", "live", "live");
    await expect(run("update", "agent", "3.0.0", { expectedInstalledVersion: "0.9.0" })).rejects.toThrow(/1\.0\.0/);
    await run("update", "agent", "3.0.0", { expectedInstalledVersion: "1.0.0" });
    expect(defaults()[0]!.source.version).toBe("3.0.0");
    given("agent", "missing", "live");
    await expect(run("update", "agent", "3.0.0", { expectedInstalledVersion: "0.9.0" })).rejects.toThrow();
    expect(store.rows).toEqual([row("copy", "0.9.0", "agent", "live")]);
  });

  it.each([
    { of: "a copy", op: { installOpId: "copy-op", phase: "finalized", digest: "c", ofCopy: true }, marked: [] },
    { of: "the default", op: { installOpId: "op", phase: "finalized", digest: "d" }, marked: [{ installOpId: "op", phase: "rolled_back" }] },
  ])("the undo of an install in several steps, journal entry of $of: removes the default it made and marks only the default's entry", async ({ op, marked }) => {
    const { makeDefaultInstallBatchSagaDeps } = await import("@/lib/extension-install-batch");
    const deps = await makeDefaultInstallBatchSagaDeps();
    given("agent", "live", "live");
    journal.readInstallOp.mockResolvedValue(op);
    await deps.uninstallMemberRowScoped(
      { typeId: "agent", packageName: PACKAGE, version: "1.0.0", scopeOrgId: "org-1", createdRowIds: ["default"] },
      actor,
    );
    expect(store.rows).toEqual([row("copy", "0.9.0", "agent", "live")]);
    expect(journal.advanceInstallOpPhase.mock.calls.map(([change]) => change)).toEqual(marked);
  });

  it("an install in several steps reads the default for its state before, never a copy", async () => {
    const { makeDefaultInstallBatchSagaDeps } = await import("@/lib/extension-install-batch");
    const deps = await makeDefaultInstallBatchSagaDeps();
    given("agent", "live", "live");
    expect(await deps.readLiveRowVersion(PACKAGE, "org-1")).toEqual({ present: true, version: "1.0.0" });
    expect(await deps.updateFindsRow!(PACKAGE, actor)).toBe(true);
    given("agent", "missing", "live");
    expect(await deps.readLiveRowVersion(PACKAGE, "org-1")).toEqual({ present: false });
    expect(await deps.updateFindsRow!(PACKAGE, actor)).toBe(false);
  });
});
