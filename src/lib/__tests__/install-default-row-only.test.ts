import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#8353: an install works on the default row only. A package
// can hold copies beside it, each at a version of its own. This drives the REAL
// dispatcher, the REAL lifecycle functions and the REAL activation with its REAL
// choice of the row. Doubles: the store (in memory, with the database's rule that
// a place holds a version once, and a list of every write), the pipeline that
// fetches the package, and the handler of the kind. A double that is asked for a
// row, a name or a kind it does not have records that, and every case fails on such a
// record: the product catches many errors, so a double that only throws could pass for a
// refusal. Two doubles replace single functions and keep the rest of the real module.
//
// How an ARCHIVED COPY comes back with an install is not changed and not asked here.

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
  source: { type: string; registryUrl: string; packageName: string; version: string; integrity: string; activeDigest?: string };
  dependencies: unknown[];
};

type Write = { id: string; wrote: object | "insert" | "delete" };
const { store, write, pipeline, snapshot, agent, accidents, accident, strict } = vi.hoisted(() => {
  const accidents: string[] = [];
  const accident = (what: string): never => {
    accidents.push(what);
    throw new Error(`accident of a double: ${what}`);
  };
  const store = {
    rows: [] as Row[],
    // Every write in its order, so one that is undone later still shows.
    writes: [] as Write[],
    // Every write that was asked for, also a refused one; `refuse` names those by their number.
    asked: [] as Write[],
    refuse: (() => false) as (number: number) => boolean,
    // What a refused write throws.
    refusal: (() => new Error("the store refused a write")) as () => Error,
  };
  return {
    accidents,
    accident,
    /** A module double: a name it does not have is an accident. */
    strict: <T extends object>(module: string, double: T): T =>
      new Proxy(double, {
        get: (all, name) => (typeof name === "string" && name !== "then" && !(name in all) ? accident(`${module} has no ${name}`) : Reflect.get(all, name)),
      }),
    agent: { runs: 0, kind: "" },
    store,
    write: (id: string, wrote: Write["wrote"]) => {
      store.asked.push({ id, wrote: structuredClone(wrote) });
      if (store.refuse(store.asked.length)) throw store.refusal();
      store.writes.push({ id, wrote: structuredClone(wrote) });
    },
    pipeline: vi.fn(),
    snapshot: vi.fn(),
  };
});
const at = (r: { organizationId?: string | null; ownerLevel: string; ownerId: string | null }) =>
  [r.organizationId ?? null, r.ownerLevel, r.ownerId].join("/");

vi.mock("@cinatra-ai/extensions/canonical-store", () => {
  const change = (id: string, patch: Partial<Row>) => {
    const row = store.rows.find((r) => r.id === id) ?? accident(`a write on ${id}, which is not there`);
    write(id, patch);
    Object.assign(row, patch);
    return structuredClone(row);
  };
  const remove = (id: string) => {
    if (!store.rows.some((r) => r.id === id)) accident(`a delete of ${id}, which is not there`);
    write(id, "delete");
    store.rows = store.rows.filter((r) => r.id !== id);
  };
  return strict("canonical-store", {
    readInstalledExtensionsByPackageName: async (name: string) =>
      structuredClone(store.rows.filter((r) => r.packageName === name)),
    readInstalledExtensionById: async (id: string) =>
      structuredClone(store.rows.find((r) => r.id === id) ?? null),
    listInstalledExtensions: async () => structuredClone(store.rows),
    readEffectiveStatusByPackageNames: async () => new Map(),
    _internalInsertInstalledExtension: async (input: Row) => {
      const row = { ...input, isDefault: input.isDefault ?? true, version: input.version ?? input.source.version };
      const twin = store.rows.find((r) => at(r) === at(row) && (r.version === row.version || (r.isDefault && row.isDefault)));
      if (twin) accident("duplicate key value violates unique constraint");
      write(row.id, "insert");
      store.rows.push(structuredClone(row));
      return row;
    },
    _internalUpdateInstalledExtensionStatus: async (id: string, status: string) => change(id, { status }),
    _internalUpdateInstalledExtensionSource: async (id: string, source: Row["source"], version?: string) =>
      change(id, { source, ...(version ? { version } : {}) }),
    readStoredContent: async (id: string) => {
      const row = store.rows.find((r) => r.id === id) ?? accident(`a read of ${id}, which is not there`);
      return { source: JSON.stringify(row.source), accessDeclaration: null, widgetAuthTokenKeys: null, connectorConnectionDeclaration: null };
    },
    _internalUpdateInstalledExtensionStatusAndContent: async (row: Row, stored: { source: string }) =>
      change(row.id, { status: row.status, source: JSON.parse(stored.source), version: row.version }),
    _internalUpdateInstalledExtensionMetadata: async (id: string, patch: Partial<Row>, onlyIf?: { installedFiles: string }) => {
      // As the store: with `onlyIf`, only a live row that holds these files is written.
      const row = store.rows.find((r) => r.id === id);
      if (onlyIf && (!["active", "locked"].includes(row?.status ?? "") || row?.source.activeDigest !== onlyIf.installedFiles)) {
        throw new Error(`installed_extension ${id} is not live with the files just installed`);
      }
      return change(id, patch);
    },
    _internalDeleteInstalledExtension: async (id: string) => remove(id),
    _internalDeleteSideBySideRowIfUnbound: async (id: string) => {
      remove(id);
      return { deleted: true, boundDependents: [] };
    },
    _internalReanchorInstallRowAtomic: async () => accident("a row was moved to another place"),
  });
});
vi.mock("@/lib/extension-install-pipeline", () => strict("extension-install-pipeline", {
  installExtensionFromRegistry: pipeline,
  installExtensionFromSuppliedSnapshot: pipeline,
  makeDefaultInstallPipelineDeps: async () => ({}),
}));
// The bytes of an upload: not readable unless a test says so.
vi.mock("@/lib/extension-package-store", async (original) => ({ ...(await original<object>()), readSuppliedSnapshot: snapshot }));
// No entry in the journal: a row counts as unfinished by its own integrity.
vi.mock("@/lib/extension-install-ops", async (original) => ({
  ...(await original<object>()),
  readInstallOp: async () => null,
  readInstallOpForVersion: async () => null,
}));
vi.mock("@cinatra-ai/agents", () => strict("agents", {
  withInstallLock: async (_name: string, fn: () => Promise<unknown>) => fn(),
  readAgentTemplateByPackageName: async () => (agent.runs > 0 ? { id: "template" } : null),
  readAgentTemplatesDependingOn: async () => [],
  countRunsForTemplate: async () => agent.runs,
  removeReferencingRunRows: vi.fn(),
}));
// The turns for changes: no other change waits here.
vi.mock("@cinatra-ai/agents/materialize-agent-package", () => strict("materialize-agent-package", {
  withInstallLock: async (_name: string, fn: () => Promise<unknown>) => fn(),
  withGlobalExtensionLifecycleLock: async (fn: () => Promise<unknown>) => fn(),
}));
// The read of the new package before a reinstall, and the category of a connector: neither refuses here.
vi.mock("@/lib/extension-reinstall-check", () => strict("extension-reinstall-check", {
  withPackageReadBeforeReinstall: async (_input: unknown, reinstall: () => Promise<unknown>) => reinstall(),
}));
vi.mock("../../../packages/extensions/src/dependency-closure", async (original) => ({
  ...(await original<object>()),
  recordCategoryProblem: async () => null,
}));
vi.mock("../../../packages/extensions/src/sign-in-use", () => strict("sign-in-use", { assertNobodyOnlySignsInThrough: async () => undefined }));
vi.mock("../../../packages/extensions/src/audit-log", () => strict("audit-log", {
  computeDanglingReferences: async () => ({}),
  writeExtensionLifecycleAuditEntry: vi.fn(),
  writeExtensionLifecycleTransitionAudit: vi.fn(),
}));

// What the reinstall action needs around the dispatcher: a session, the latest
// version, and no real handlers.
vi.mock("@/lib/auth-session", () => strict("auth-session", {
  requireAdminSession: async () => ({ user: { id: "u1" }, session: { activeOrganizationId: "org-1" } }),
  buildCanDoOptsFromSession: async () => ({ orgRole: "org_admin" }),
  isPlatformAdmin: () => false,
}));
vi.mock("next/navigation", () => strict("next/navigation", { redirect: vi.fn() }));
vi.mock("../../../packages/extensions/src/handler-bootstrap", () => strict("handler-bootstrap", {}));
vi.mock("../../../packages/extensions/src/utils", async (original) => ({
  ...(await original<object>()),
  // The published kind, as the registry knows it: also when no row is there.
  resolveExtensionPackageForLifecycle: async () => ({ resolvedVersion: "3.0.0", typeId: agent.kind || accident("no kind is published") }),
}));

import { extensionRegistry, setExtensionActivateHook, type Actor } from "@cinatra-ai/extensions";
import { reinstallLatestExtensionPackage } from "@cinatra-ai/extensions/actions";
import { setExtensionArtifactClaimArchivalHook } from "../../../packages/extensions/src/artifact-claim-lifecycle-hook";
import { setExtensionCapabilityTeardownHook } from "../../../packages/extensions/src/capability-teardown-hook";
import { setExtensionInstallOpPhaseReader } from "../../../packages/extensions/src/install-op-phase-hook";
import { setExtensionDataTeardownHook } from "../../../packages/extensions/src/data-teardown-hook";
import { LifecycleTransitionError } from "../../../packages/extensions/src/lifecycle-primitive";
import { pickSingleActiveRow, pickSingleWorkspaceAnchoredActiveRow } from "@/lib/extension-install-anchor";
import { runHostExtensionInstallAndActivate } from "@/lib/extension-runtime-activate";

const PACKAGE = "@acme/harbor-thing";
const ORGANIZATION = { organizationId: "org-1", ownerLevel: "organization" as const, ownerId: "org-1" };
const WORKSPACE = { organizationId: null, ownerLevel: "workspace" as const, ownerId: "__platform__" };
const PLATFORM = { organizationId: null, ownerLevel: "platform" as const, ownerId: null };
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
  source: state === "never finished" ? { ...ref(version), type: "verdaccio", integrity: "dispatcher-install" } : finishedSource(version),
  dependencies: [],
});
const ref = (version: string) => ({ registryUrl: "http://localhost:4873", packageName: PACKAGE, version });
/** What the pipeline records for a version it installed, with the digest of its files. */
const finishedSource = (version: string) => ({ ...ref(version), type: "verdaccio", integrity: "sha512-real", activeDigest: `files of ${version}` });
const writesOn = (id: string) => store.writes.filter((w) => w.id === id).map((w) => w.wrote);
/** An archived row comes back by this write. */
const comesBack = (state: State) => (state === "archived" ? [{ status: "active" }] : []);
/** And this one archives the default again as it was, when the run fails. */
const goesBack = (state: State) => (state === "archived" ? [{ status: "archived", version: "1.0.0", source: finishedSource("1.0.0") }] : []);
const defaults = () => store.rows.filter((r) => r.isDefault);
const copyNow = () => store.rows.find((r) => r.id === "copy");

const handler = { install: vi.fn(), update: vi.fn(), uninstall: vi.fn(), archive: vi.fn(), restore: vi.fn() };
const teardown = vi.fn();
const claimsArchived = vi.fn(async () => undefined as never);
const dataTeardown = vi.fn(async () => undefined);
/** Refused: no row was written, not even for a moment, and no handler, teardown or pipeline began. */
function expectNothingBegan(undo: Write[] = []) {
  expect(store.writes).toEqual(undo);
  for (const step of [...Object.values(handler), teardown, dataTeardown, claimsArchived, pipeline]) expect(step).not.toHaveBeenCalled();
}
function registerKind(kind: string) {
  agent.kind = kind;
  extensionRegistry._resetForTesting();
  extensionRegistry.register({
    typeId: kind,
    displayName: kind,
    install: handler.install,
    update: handler.update,
    uninstall: handler.uninstall,
    archive: handler.archive,
    restore: handler.restore,
  } as never);
}
const install = (kind: string, version: string) => extensionRegistry.install(kind, ref(version), actor);

afterEach(() => {
  expect(accidents).toEqual([]);
});
beforeEach(() => {
  accidents.length = 0;
  vi.clearAllMocks();
  store.writes = [];
  store.asked = [];
  store.refuse = () => false;
  store.refusal = () => new Error("the store refused a write");
  snapshot.mockRejectedValue(new Error("the uploaded file is not there"));
  agent.runs = 0;
  agent.kind = "";
  setExtensionInstallOpPhaseReader(null);
  setExtensionCapabilityTeardownHook(teardown);
  // These packages stored no settings; an uninstall that deletes them asks for this to have run.
  setExtensionDataTeardownHook(dataTeardown);
  setExtensionArtifactClaimArchivalHook(claimsArchived);
  handler.install.mockResolvedValue(undefined);
  handler.update.mockResolvedValue(undefined);
  setExtensionActivateHook(runHostExtensionInstallAndActivate as never);
  // The pipeline writes the source it installed onto the row in force; it does not
  // write the version column.
  pipeline.mockImplementation(async (input: { packageName: string; version: string; orgId: string | null }) => {
    const target = pickSingleActiveRow(store.rows, input.orgId) ?? pickSingleWorkspaceAnchoredActiveRow(store.rows) ?? accident("the pipeline ran without a row in force");
    const files = finishedSource(input.version);
    const source = target.source.type === "verdaccio" ? files : { ...target.source, activeDigest: files.activeDigest };
    write(target.id, { source });
    Object.assign(target, { source });
    // The package of these tests declares no assistant; the dispatcher records that as its last step.
    return { installed: true, activated: true, version: input.version, storeDir: "/none", packageName: input.packageName, digest: source.activeDigest, assistantDeclaration: null };
  });
});

const KINDS = ["connector", "agent"];
const COPIES: State[] = ["live", "never finished"];
const DEFAULTS: State[] = ["live", "archived", "never finished"];
const TABLE = KINDS.flatMap((kind) => DEFAULTS.flatMap((def) => COPIES.map((copy) => ({ kind, def, copy }))));
/** The copy stands first: a choice by the order of the rows would take it. */
function given(kind: string, def: State | "missing", copy: State) {
  store.rows = [row("copy", "0.9.0", kind, copy), ...(def === "missing" ? [] : [row("default", "1.0.0", kind, def)])];
  registerKind(kind);
}

describe("an install works on the default row only (cinatra#8353)", () => {
  it.each(TABLE)("a $kind, default $def, copy $copy: ends with one live default, the copy at its version", async ({ kind, def, copy }) => {
    given(kind, def, copy);
    await install(kind, "3.0.0");
    expect(copyNow()).toEqual(row("copy", "0.9.0", kind, copy));
    expect(writesOn("copy")).toEqual([]);
    expect(defaults()).toHaveLength(1);
    expect(defaults()[0]).toMatchObject({ status: "active", source: { integrity: "sha512-real" }, ...ORGANIZATION });
    // A finished agent is there already; every other install runs the pipeline once.
    expect(pipeline).toHaveBeenCalledTimes(kind === "agent" && def === "live" ? 0 : 1);
    if (def !== "live") expect(defaults()[0]!.source.version).toBe("3.0.0");
    // The last step of the run is recorded on the default. A finished agent is there already: its row is not written.
    if (kind === "agent") {
      if (def === "live") expect(writesOn("default")).toEqual([]);
      else expect(writesOn("default").at(-1)).toEqual({ assistantDeclaration: null });
    }
  });

  it.each(TABLE.filter((t) => !(t.kind === "agent" && t.def === "live")))(
    "a failed install of a $kind, default $def, copy $copy: leaves the copy, and a finished default as it was",
    async ({ kind, def, copy }) => {
      given(kind, def, copy);
      pipeline.mockRejectedValue(new Error("the registry is away"));
      await expect(install(kind, "3.0.0")).rejects.toThrow(/the registry is away/);
      expect(copyNow()).toEqual(row("copy", "0.9.0", kind, copy));
      expect(writesOn("copy")).toEqual([]);
      // An archived default is brought back before the download, and archived again after the failure.
      // What becomes of one that was never finished is not asked here.
      if (def !== "never finished") {
        expect(defaults()).toEqual([row("default", "1.0.0", kind, def)]);
        expect(writesOn("default")).toEqual([...comesBack(def), ...goesBack(def)]);
      }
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
    ["connector", "agent", "skill", "artifact"].flatMap((kind) => (["live", "archived"] as const).map((copy) => ({ kind, copy }))),
  )("a $kind, no default, only a $copy copy: refused with the reason, nothing written or started", async ({ kind, copy }) => {
    given(kind, "missing", copy);
    // Another version, and the version the copy has.
    for (const version of ["3.0.0", "0.9.0"]) {
      const error = await install(kind, version).then(() => null, (e: Error) => e);
      expect(error?.message).toBe(refusal(1));
    }
    expect(store.rows).toEqual([row("copy", "0.9.0", kind, copy)]);
    expectNothingBegan();
  });

  // Where every copy left is a live one that never finished, there is nothing to keep.
  const UNFINISHED = {
    1: '"@acme/harbor-thing" was here only in a version that never finished installing. That version was removed. Install it again.',
    2: '"@acme/harbor-thing" was here only in versions that never finished installing. These versions were removed. Install it again.',
  };
  it.each(
    ["connector", "agent", "skill", "artifact"].flatMap((kind) =>
      // A connector is never installed at the platform's place.
      [ORGANIZATION, WORKSPACE, ...(kind === "connector" ? [] : [PLATFORM])].flatMap((place) => ([1, 2] as const).map((copies) => ({ kind, place, where: place.ownerLevel, copies }))),
    ),
  )("a $kind, place $where, only $copies copy(s) that never finished: the install removes them and fails, the next one works", async ({ kind, place, copies }) => {
    const other = { ...row("other-place", "0.9.0", kind, "never finished"), organizationId: "org-2", ownerId: "org-2" };
    store.rows = [row("copy", "0.9.0", kind, "never finished", place), row("copy-2", "0.8.0", kind, "never finished", place)].slice(0, copies);
    store.rows.push(other);
    registerKind(kind);
    const run = () =>
      place === PLATFORM
        ? extensionRegistry.install(kind, ref("3.0.0"), noOrganization)
        : extensionRegistry.install(kind, ref("3.0.0"), place === WORKSPACE ? platformAdmin : actor, { rowOwnership: place });
    const error = await run().then(() => null, (e: Error) => e);
    expect(error?.message).toBe(UNFINISHED[copies]);
    expect(store.rows).toEqual([other]);
    expect(store.writes).toEqual(["copy", "copy-2"].slice(0, copies).map((id) => ({ id, wrote: "delete" })));
    store.writes = [];
    expectNothingBegan();
    await run();
    expect(store.rows.filter((r) => r.isDefault)).toMatchObject([{ status: "active", source: { version: "3.0.0", integrity: "sha512-real" }, ...place }]);
  });

  it("without an organization, only a copy that never finished, the workspace's default archived: the copy is removed, and the way named works", async () => {
    const archived = row("default", "1.0.0", "agent", "archived", WORKSPACE);
    store.rows = [row("copy", "0.9.0", "agent", "never finished", PLATFORM), archived];
    registerKind("agent");
    const error = await extensionRegistry.install("agent", ref("3.0.0"), noOrganization).then(() => null, (e: Error) => e);
    expect(error?.message).toBe(UNFINISHED[1].replace("Install it again.", "Install it for the workspace instead."));
    expect(store.rows).toEqual([archived]);
    expect(store.writes).toEqual([{ id: "copy", wrote: "delete" }]);
    await extensionRegistry.install("agent", ref("3.0.0"), platformAdmin, { rowOwnership: WORKSPACE });
    expect(store.rows).toMatchObject([{ id: "default", status: "active", ...WORKSPACE }]);
  });

  const finishedUpload = { type: "local", path: "/none/kept.tgz", contentDigest: "b".repeat(64), resolvedCommitOrTreeHash: "b".repeat(64), activeDigest: "files" };
  it.each([
    { what: "a live finished copy", kept: () => row("kept", "0.8.0", "agent", "live") },
    { what: "an archived copy", kept: () => row("kept", "0.8.0", "agent", "archived") },
    { what: "an archived copy that never finished", kept: () => ({ ...row("kept", "0.8.0", "agent", "never finished"), status: "archived" }) },
    { what: "a finished copy of an upload", kept: () => ({ ...row("kept", "0.8.0", "agent", "live"), source: finishedUpload as never }) },
  ])("$what is never removed, alone or beside one that never finished, also when the journal calls the install unfinished", async ({ kept }) => {
    registerKind("agent");
    setExtensionInstallOpPhaseReader(async () => "materialized");
    for (const others of [[], [row("copy", "0.9.0", "agent", "never finished")]]) {
      const before = [...others, kept()];
      store.rows = structuredClone(before);
      const error = await install("agent", "3.0.0").then(() => null, (e: Error) => e);
      expect(error?.message).toBe(refusal(before.length as 1 | 2));
      expect(store.rows).toEqual(before);
      expectNothingBegan();
    }
  });

  it.each([1, 2])("the removal of copy %i of two is refused: the install fails and says so, and the next one finishes the removal", async (at) => {
    store.rows = [row("copy", "0.9.0", "agent", "never finished"), row("copy-2", "0.8.0", "agent", "never finished")];
    registerKind("agent");
    store.refuse = (n) => n === at;
    const error = await install("agent", "3.0.0").then(() => null, (e: Error) => e);
    expect(error?.message).toBe(
      '"@acme/harbor-thing" is here only in versions that never finished installing, and they could not all be removed ' +
        "(the store refused a write). Install it again to retry the removal.",
    );
    expect(store.rows.map((r) => r.id)).toEqual(["copy", "copy-2"].slice(at - 1));
    store.writes = [];
    expectNothingBegan();
    store.refuse = () => false;
    await expect(install("agent", "3.0.0")).rejects.toThrow(/removed. Install it again/);
    await install("agent", "3.0.0");
    expect(store.rows).toMatchObject([{ isDefault: true, status: "active", source: { version: "3.0.0" } }]);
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
    expect(writesOn("other-package")).toEqual([]);
  });

  // A reinstall is an uninstall and then an install. Where the first step archives,
  // it must not begin when the second would be refused.
  const platformAdmin: Actor = { ...actor, platformRole: "platform_admin" };
  it.each([
    ...[...COPIES, "archived" as const].map((copy) => ({ who: "a platform administrator, a used agent", by: platformAdmin, kind: "agent", runs: 1, copy, place: ORGANIZATION })),
    { who: "a platform administrator, a used agent for the whole workspace", by: platformAdmin, kind: "agent", runs: 1, copy: "live" as const, place: WORKSPACE },
    ...["connector", "agent", "skill", "artifact"].map((kind) => ({ who: `an organization administrator, a ${kind}`, by: actor, kind, runs: 0, copy: "live" as const, place: ORGANIZATION })),
  ])("reinstall by $who, only a $copy copy: refused before anything is archived", async ({ by, kind, runs, copy, place }) => {
    store.rows = [row("copy", "0.9.0", kind, copy, place)];
    registerKind(kind);
    agent.runs = runs;
    expect(await reinstallLatestExtensionPackage(PACKAGE, by)).toEqual({ success: false, error: refusal(1) });
    expect(store.rows).toEqual([row("copy", "0.9.0", kind, copy, place)]);
    expectNothingBegan();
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
    expectNothingBegan();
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
      expectNothingBegan();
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
    expect(writesOn("copy")).toEqual([]);
  });

  it("an upload that fails over an archived default beside a live copy: the default is as it was, and the copy never took the upload's source", async () => {
    given("agent", "archived", "live");
    const uploaded = { ...ref("3.0.0"), provenance: { type: "local", path: "/none/upload.tgz", contentDigest: "a".repeat(64) } };
    await expect(extensionRegistry.install("agent", uploaded as never, actor)).rejects.toThrow(/did not finalize .*the uploaded file is not there/);
    expect(store.rows).toEqual([row("copy", "0.9.0", "agent", "live"), row("default", "1.0.0", "agent", "archived")]);
    // Not even for a moment: a source that was written and put back would stand in this list.
    expect(writesOn("copy")).toEqual([]);
  });

  // A copy that is made beside the workspace's default is stored at the platform's
  // place. An install without an organization looks there, and its default is the
  // workspace's: it is not gone.
  const noOrganization: Actor = { ...actor, orgId: undefined, orgRole: undefined, platformRole: "platform_admin" };
  // Never a connector: none is installed at the platform's place.
  const AT_PLATFORM = ["agent", "skill", "artifact"];
  it.each(AT_PLATFORM)("without an organization, a %s, a live copy of the workspace's live default: the install works on that default", async (kind) => {
    const copy = row("copy", "0.9.0", kind, "live", PLATFORM);
    store.rows = [copy, row("default", "1.0.0", kind, "live", WORKSPACE)];
    registerKind(kind);
    await extensionRegistry.install(kind, ref("3.0.0"), noOrganization);
    // As over any live default of these kinds: it is there already.
    expect(store.rows).toEqual([row("copy", "0.9.0", kind, "live", PLATFORM), row("default", "1.0.0", kind, "live", WORKSPACE)]);
    expect(store.writes).toEqual([]);
  });

  it.each(AT_PLATFORM)("without an organization, a %s, a live copy of a workspace default that never finished: the retry works on that default, and one that fails removes it", async (kind) => {
    const copy = row("copy", "0.9.0", kind, "live", PLATFORM);
    const before = () => [structuredClone(copy), row("default", "1.0.0", kind, "never finished", WORKSPACE)];
    store.rows = before();
    registerKind(kind);
    await extensionRegistry.install(kind, ref("3.0.0"), noOrganization);
    expect(defaults()).toMatchObject([{ id: "default", status: "active", source: finishedSource("3.0.0"), ...WORKSPACE }]);
    expect(copyNow()).toEqual(copy);
    store.rows = before();
    pipeline.mockRejectedValue(new Error("the registry is away"));
    await expect(extensionRegistry.install(kind, ref("3.0.0"), noOrganization)).rejects.toThrow(/the registry is away/);
    expect(store.rows).toEqual([copy]);
    expect(writesOn("copy")).toEqual([]);
  });

  it.each(AT_PLATFORM)("without an organization, a %s, an ARCHIVED copy of a workspace default that never finished: as before, a failed run is never about that default", async (kind) => {
    const before = [row("copy", "0.9.0", kind, "archived", PLATFORM), row("default", "1.0.0", kind, "never finished", WORKSPACE)];
    registerKind(kind);
    pipeline.mockRejectedValue(new Error("the registry is away"));
    snapshot.mockResolvedValue(new Uint8Array());
    store.rows = structuredClone(before);
    await expect(extensionRegistry.install(kind, ref("3.0.0"), noOrganization)).rejects.toThrow(/the registry is away/);
    expect(store.rows).toEqual(before);
    const upload = { ...ref("3.0.0"), provenance: { type: "local", path: "/none/upload.tgz", contentDigest: "a".repeat(64) } };
    await expect(extensionRegistry.install(kind, upload as never, noOrganization)).rejects.toThrow(/the registry is away/);
    expect(store.rows).toEqual(before);
    expect(writesOn("default")).toEqual([]);
  });

  it.each(AT_PLATFORM.flatMap((kind) => (["live", "archived"] as const).map((copy) => ({ kind, copy }))))(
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
      expectNothingBegan();
      await extensionRegistry.install(kind, ref("3.0.0"), noOrganization, { rowOwnership: WORKSPACE });
      expect(copyNow()).toEqual(before[0]);
      expect(writesOn("copy")).toEqual([]);
      expect(defaults()).toMatchObject([{ id: "default", status: "active", source: { version: "3.0.0" }, ...WORKSPACE }]);
    },
  );
});

// After which failed write does the caller still hear success? Each run is made once to
// count its writes. Then each write is refused, alone and with every one after it, so
// that the undo of the run fails too.
describe("a run with a refused write never ends as a success, and names a reason (cinatra#8353)", () => {
  const platformAdmin: Actor = { ...actor, platformRole: "platform_admin" };
  const upload = { ...ref("3.0.0"), provenance: { type: "local", path: "/none/upload.tgz", contentDigest: "a".repeat(64) } };
  const reinstall = async () => {
    const result = await reinstallLatestExtensionPackage(PACKAGE, actor);
    if (!result.success) throw new Error(result.error);
  };
  const forWorkspace = (kind: string) => extensionRegistry.install(kind, ref("3.0.0"), platformAdmin, { rowOwnership: WORKSPACE });
  const RUNS: Record<string, (kind: string) => Promise<unknown>> = {
    install: (kind) => install(kind, "3.0.0"),
    upload: (kind) => extensionRegistry.install(kind, upload as never, actor),
    update: (kind) => extensionRegistry.update(kind, ref("3.0.0"), actor),
    reinstall,
    "install for the workspace": forWorkspace,
    "install for the workspace, the rows are the organization's": forWorkspace,
  };
  const REFUSED = /is here only in a version that was kept/;
  /** The activation finds no default row in force. */
  const NO_ROW = /no-active-canonical-row/;
  /** How the run ends when every write goes through. */
  const expected = (run: string, kind: string, def: State | "missing", copy: State | "missing"): string | RegExp => {
    if (run === "update" && copy !== "missing") {
      // Unchanged: an update still chooses among all rows. The activation works on the default, and
      // where the update took the copy, the last step of an agent does not fit it: a failure too.
      if (def === "missing") return NO_ROW;
      if (kind === "agent" && (def === "live" || copy === "never finished")) return /The last step of the update .* failed/;
      return "success";
    }
    if (run.endsWith("organization's")) return "success"; // The workspace itself has no row yet.
    if (run === "reinstall") {
      if (def === "missing" && copy === "missing") return /No addressable installed_extension row/;
      if (def === "archived" && copy !== "missing") return /Ambiguous/;
    }
    if (def !== "missing" || copy === "missing") return "success";
    return copy === "never finished" && run !== "reinstall" ? /never finished installing/ : REFUSED;
  };
  const FAULTS: Record<string, () => void> = {
    "nothing else fails": () => undefined,
    "the pipeline fails": () => pipeline.mockRejectedValue(new Error("the registry is away")),
    "the handler fails": () => [handler.install, handler.update].forEach((step) => step.mockRejectedValue(new Error("the handler broke"))),
    "the package does not start": () => {
      const works = pipeline.getMockImplementation()!;
      pipeline.mockImplementation(async (input) => ({ ...(await works(input)), activated: false }));
    },
  };
  const STORE = "the store refused a write";
  /** What a run names when a write is refused: that, or the step that failed before it. */
  const NAMED: Record<string, RegExp> = {
    "nothing else fails": new RegExp(STORE),
    "the pipeline fails": new RegExp(`${STORE}|the registry is away`),
    "the handler fails": new RegExp(`${STORE}|the handler broke`),
    "the package does not start": new RegExp(`${STORE}|could not activate in this process`),
  };
  const CASES = Object.keys(RUNS).flatMap((run) =>
    KINDS.flatMap((kind) =>
      (["missing", ...DEFAULTS] as const).flatMap((def) => (["missing", ...COPIES] as const).map((copy) => ({ run, kind, def, copy }))),
    ),
  );

  it.each(CASES)("$run of a $kind, default $def, copy $copy", async ({ run, kind, def, copy }) => {
    registerKind(kind);
    snapshot.mockResolvedValue(new Uint8Array());
    const place = run === "install for the workspace" ? WORKSPACE : ORGANIZATION;
    const before = () => [
      ...(copy === "missing" ? [] : [row("copy", "0.9.0", kind, copy, place)]),
      ...(def === "missing" ? [] : [row("default", "1.0.0", kind, def, place)]),
    ];
    const attempt = async (refuse: (n: number) => boolean) => {
      store.rows = before();
      store.asked = [];
      store.writes = [];
      store.refuse = refuse;
      return RUNS[run]!(kind).then(() => "success", (e: Error) => e.message);
    };
    const works = pipeline.getMockImplementation()!;
    let undisturbed = "";
    for (const [fault, begin] of Object.entries(FAULTS)) {
      pipeline.mockImplementation(works);
      handler.install.mockResolvedValue(undefined);
      handler.update.mockResolvedValue(undefined);
      begin();
      for (const step of [pipeline, handler.install, handler.update]) step.mockClear();
      const outcome = await attempt(() => false);
      // A step that fails and was run is heard, also when every write goes through.
      const pipelineRan = pipeline.mock.calls.length > 0;
      const handlerRan = handler.install.mock.calls.length + handler.update.mock.calls.length > 0;
      if (fault === "the pipeline fails" && pipelineRan) expect(outcome, fault).toMatch(/the registry is away/);
      if (fault === "the handler fails" && handlerRan) expect(outcome, fault).toMatch(/the handler broke/);
      // Only a connector is started here.
      if (fault === "the package does not start" && pipelineRan && kind === "connector") expect(outcome, fault).toMatch(/could not activate in this process/);
      if (fault === "nothing else fails") undisturbed = outcome;
      // A step that was not run cannot change the end, and a package that is no connector is not started.
      const met = { "the pipeline fails": pipelineRan, "the handler fails": handlerRan, "the package does not start": pipelineRan && kind === "connector" }[fault];
      if (!met) expect(outcome, fault).toBe(undisturbed);
      const total = store.asked.length;
      const wanted = expected(run, kind, def, copy);
      if (fault === "nothing else fails") expect(outcome).toEqual(typeof wanted === "string" ? wanted : expect.stringMatching(wanted));
      if (fault === "nothing else fails" && wanted === "success") {
        expect(defaults().filter((r) => r.status === "active")).toHaveLength(1);
        // A finished agent is there already for an install; every other run brings the new files.
        const already = kind === "agent" && def === "live" && ["install", "upload", "install for the workspace"].includes(run);
        expect(defaults().find((r) => r.status === "active")!.source.activeDigest).toBe(`files of ${already ? "1.0.0" : "3.0.0"}`);
        const status = run.endsWith("organization's") ? "archived" : "active";
        if (copy !== "missing") expect(copyNow()).toEqual({ ...row("copy", "0.9.0", kind, copy, place), status });
      }
      // A run that asks for no write leaves the rows as they are; one that installs does ask.
      if (total === 0) expect(store.rows).toEqual(before());
      if (outcome === "success" && def !== "live") expect(total).toBeGreaterThan(0);
      for (let n = 1; n <= total; n++) {
        for (const refuse of [(i: number) => i === n, (i: number) => i >= n]) {
          const now = await attempt(refuse);
          const refused = store.asked[n - 1]!;
          const heard = `${fault}, write ${n} of ${total} refused (${refused.id} ${JSON.stringify(refused.wrote)}): ${now}`;
          if (run === "update" && NO_ROW.test(now)) continue;
          expect(now, heard).toMatch(NAMED[fault]!);
        }
      }
    }
  });

  const beside = (kind: string, copy: State | "missing") => [
    ...(copy === "missing" ? [] : [row("copy", "0.9.0", kind, copy)]),
    row("default", "1.0.0", kind, "archived"),
  ];
  // A refused transition (a lock, a race) is passed over, and then nothing is live. Any other
  // failure of the same write is the answer of the install itself.
  const REFUSALS = [
    {
      by: "the transition is refused",
      refusal: () => new LifecycleTransitionError("ILLEGAL_TRANSITION", "the transition is refused"),
      named: /could not ensure its canonical install row \(its main version is archived and could not be brought back\)/,
      undo: [],
    },
    {
      by: "the store fails",
      refusal: () => new Error("the store refused a write"),
      named: /could not ensure its canonical install row \(the store refused a write\)/,
      // The write can have happened all the same, so the record is archived again.
      undo: goesBack("archived").map((wrote) => ({ id: "default", wrote })),
    },
  ];
  const ARCHIVED = KINDS.flatMap((kind) => (["missing", ...COPIES] as const).flatMap((copy) => REFUSALS.map((how) => ({ kind, copy, ...how }))));
  it.each(ARCHIVED)(
    "an archived default of a $kind, copy $copy, stays archived because $by: the install fails, and no row and no copy is changed",
    async ({ kind, copy, refusal, named, undo }) => {
      store.rows = beside(kind, copy);
      registerKind(kind);
      store.refuse = (n) => n === 1;
      store.refusal = refusal;
      await expect(install(kind, "3.0.0")).rejects.toThrow(named);
      expect(store.asked).toEqual([{ id: "default", wrote: { status: "active" } }, ...undo]);
      expect(store.rows).toEqual(beside(kind, copy));
      expectNothingBegan(undo);
    },
  );

  it.each(REFUSALS)("an upload over an archived default that stays archived because $by: its source is put back, and the install fails", async ({ refusal, named }) => {
    store.rows = beside("agent", "live");
    registerKind("agent");
    store.refuse = (n) => n === 2;
    store.refusal = refusal;
    await expect(extensionRegistry.install("agent", upload as never, actor)).rejects.toThrow(named);
    expect(store.rows).toEqual(beside("agent", "live"));
    expect(writesOn("copy")).toEqual([]);
    expect(pipeline).not.toHaveBeenCalled();
  });
});

it("a double that is asked for what it cannot answer leaves a record, also when its error is caught", async () => {
  const canonical = await import("@cinatra-ai/extensions/canonical-store");
  await canonical._internalDeleteInstalledExtension("nobody").catch(() => undefined);
  await canonical._internalUpdateInstalledExtensionStatus("nobody", "active").catch(() => undefined);
  expect(() => (canonical as unknown as Record<string, unknown>).notThere).toThrow();
  expect(accidents.splice(0)).toEqual([
    "a delete of nobody, which is not there",
    "a write on nobody, which is not there",
    "canonical-store has no notThere",
  ]);
});
