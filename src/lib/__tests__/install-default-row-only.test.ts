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

const { store, pipeline, journal } = vi.hoisted(() => ({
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
}));

import { extensionRegistry, setExtensionActivateHook, type Actor } from "@cinatra-ai/extensions";
import { resolveInstallPlace } from "@cinatra-ai/extensions/lifecycle-target-resolver";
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

const handler = { install: vi.fn(), update: vi.fn() };
function registerKind(kind: string) {
  extensionRegistry._resetForTesting();
  extensionRegistry.register({
    typeId: kind,
    displayName: kind,
    install: handler.install,
    update: handler.update,
    uninstall: vi.fn(),
    archive: vi.fn(),
    restore: vi.fn(),
  } as never);
}
const run = (op: "install" | "update", kind: string, version: string, options?: object) =>
  op === "install"
    ? extensionRegistry.install(kind, ref(version), actor, options as never)
    : extensionRegistry.update(kind, ref(version), actor, options as never);

beforeEach(() => {
  vi.clearAllMocks();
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
const DEFAULTS: (State | "missing")[] = ["live", "archived", "never finished", "missing"];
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
    "a failed $op of a $kind, default $def, copy $copy: leaves the copy and every finished default",
    async ({ kind, op, def, copy }) => {
      given(kind, def, copy);
      pipeline.mockRejectedValue(new Error("the registry is away"));
      await expect(run(op, kind, "3.0.0")).rejects.toThrow(/the registry is away/);
      expect(copyNow()).toEqual(row("copy", "0.9.0", kind, copy));
      if (def === "live" || def === "archived") {
        expect(defaults()).toMatchObject([{ id: "default", source: { version: "1.0.0" } }]);
      } else {
        expect(defaults()).toEqual([]);
      }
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

  it.each(
    ["connector", "agent", "skill", "artifact"].flatMap((kind) =>
      (["install", "update"] as const).flatMap((op) => COPIES.map((copy) => ({ kind, op, copy }))),
    ),
  )("$op of a $kind at the version of a $copy copy, no default: refused with the reason, nothing written", async ({ kind, op, copy }) => {
    given(kind, "missing", copy);
    await expect(run(op, kind, "0.9.0")).rejects.toThrow(
      "@acme/harbor-thing 0.9.0 is already here as a copy beside the default version, and the default version is missing. " +
        "A version can be here only once, so it cannot be added as the default. Nothing was changed; choose another version.",
    );
    expect(store.rows).toEqual([row("copy", "0.9.0", kind, copy)]);
    expect(pipeline).not.toHaveBeenCalled();
    expect(handler[op]).not.toHaveBeenCalled();
  });

  // The REAL pipeline under the REAL dispatcher: the new version is fetched and
  // finished, then its start in this process fails.
  it.each(
    (["install", "update"] as const).flatMap((op) =>
      (["missing", "never finished"] as const).map((def) => ({ op, def })),
    ),
  )("$op of a connector, default $def, copy live, whose start fails: no live default stays, and no version is said to be kept", async ({ op, def }) => {
    given("connector", def, "live");
    const real = await vi.importActual<typeof import("@/lib/extension-install-pipeline")>("@/lib/extension-install-pipeline");
    const started: unknown[] = [];
    const write = async (source: Partial<Row["source"]>) => {
      const target = pickSingleActiveRow(store.rows, "org-1")!;
      target.source = { ...target.source, ...source };
    };
    pipeline.mockImplementation((input) =>
      real.installExtensionFromRegistry(input, {
        ...real.makeTestInstallPipelineDeps(),
        resolveIntegrity: async () => ({ integrity: "sha512-new", registryUrl: "https://registry.example.test" }),
        materialize: async () => ({ storeDir: "/none", digest: "new-digest", integrity: "sha512-new", contentHash: "c" }),
        readInstallOp: async () => ({ installOpId: "copy-op", phase: "finalized", digest: "copy-digest", ofCopy: true }),
        readCurrentSource: async () => structuredClone(pickSingleActiveRow(store.rows, "org-1")!.source) as never,
        recordProvenance: async (p: { version: string; integrity: string }) => write({ version: p.version, integrity: p.integrity }),
        activateInProcess: async () => (started.push("install"), { activated: false, reason: "register-threw" }),
        activateUpdateWithRollback: async (u: { priorDigest?: string | null; restoreDurableAnchor: () => Promise<{ complete: boolean }> }) => {
          started.push(u.priorDigest);
          return { activated: false, rolledBack: true, rollbackComplete: (await u.restoreDurableAnchor()).complete };
        },
      } as never),
    );
    const error = await run(op, "connector", "3.0.0").then(() => null, (e: Error) => e);
    expect({ started, said: error?.message }).toEqual({ started: ["install"], said: expect.any(String) });
    expect(error?.message).toContain("committed but could not activate in this process (register-threw)");
    expect(error?.message).not.toContain("previous version");
    expect(defaults().filter((r) => r.status !== "archived")).toEqual([]);
    expect(copyNow()).toEqual(row("copy", "0.9.0", "connector", "live"));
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
  ])("an update from an organization, only platform copies there ($copies): the missing default comes back at the platform level", async ({ copies }) => {
    const before = copies.map((state, i) => row(`copy-${i}`, `0.${i + 1}.0`, "agent", state, PLATFORM));
    store.rows = structuredClone(before);
    registerKind("agent");
    const admin: Actor = { ...actor, platformRole: "platform_admin" };
    await extensionRegistry.update("agent", ref("3.0.0"), admin);
    expect(defaults()).toMatchObject([{ source: { version: "3.0.0" }, status: "active", ...PLATFORM }]);
    expect(store.rows.filter((r) => !r.isDefault)).toEqual(before);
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
