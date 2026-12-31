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
  source: { type: string; registryUrl: string; packageName: string; version: string; integrity: string };
  dependencies: unknown[];
};

const { store, pipeline, agent } = vi.hoisted(() => ({
  agent: { runs: 0 },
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
// No entry in the journal: a row counts as unfinished by its own integrity.
vi.mock("@/lib/extension-install-ops", async (original) => ({
  ...(await original<object>()),
  readInstallOp: async () => null,
  readInstallOpForVersion: async () => null,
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
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("../../../packages/extensions/src/handler-bootstrap", () => ({}));
vi.mock("../../../packages/extensions/src/utils", async (original) => ({
  ...(await original<object>()),
  resolveExtensionPackageForLifecycle: async () => ({ resolvedVersion: "3.0.0", typeId: store.rows[0]!.kind }),
}));

import { extensionRegistry, setExtensionActivateHook, type Actor } from "@cinatra-ai/extensions";
import { reinstallLatestExtensionPackage } from "@cinatra-ai/extensions/actions";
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
  source: { ...ref(version), type: "verdaccio", integrity: state === "never finished" ? "dispatcher-install" : "sha512-real" },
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
      source: { ...ref(input.version), type: "verdaccio", integrity: "sha512-real" },
    });
    // The package of these tests declares no assistant; the dispatcher records that as its last step.
    return { installed: true, activated: true, version: input.version, storeDir: "/none", packageName: input.packageName, digest: "files", assistantDeclaration: null };
  });
});

const KINDS = ["connector", "agent"];
const COPIES: State[] = ["live", "archived", "never finished"];
const DEFAULTS: State[] = ["live", "archived", "never finished"];
const TABLE = KINDS.flatMap((kind) => DEFAULTS.flatMap((def) => COPIES.map((copy) => ({ kind, def, copy }))));
/** An archived copy comes back with an install, as before this rule. */
const after = (copy: State): State => (copy === "archived" ? "live" : copy);
/** The copy stands first: a choice by the order of the rows would take it. */
function given(kind: string, def: State | "missing", copy: State) {
  store.rows = [row("copy", "0.9.0", kind, copy), ...(def === "missing" ? [] : [row("default", "1.0.0", kind, def)])];
  registerKind(kind);
}

describe("an install works on the default row only (cinatra#8353)", () => {
  it.each(TABLE)("a $kind, default $def, copy $copy: ends with one live default, the copy at its version", async ({ kind, def, copy }) => {
    given(kind, def, copy);
    await install(kind, "3.0.0");
    expect(copyNow()).toEqual(row("copy", "0.9.0", kind, after(copy)));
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
      expect(copyNow()).toEqual(row("copy", "0.9.0", kind, after(copy)));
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

  it("an upload that fails over an archived default and an archived copy: the default is as it was, and the copy never took the upload's source", async () => {
    given("agent", "archived", "archived");
    const uploaded = { ...ref("3.0.0"), provenance: { type: "local", path: "/none/upload.tgz", contentDigest: "a".repeat(64) } };
    await expect(extensionRegistry.install("agent", uploaded as never, actor)).rejects.toThrow(/did not finalize/);
    expect(store.rows).toEqual([row("copy", "0.9.0", "agent", "live"), row("default", "1.0.0", "agent", "archived")]);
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
      expect(store.rows).toEqual([row("copy", "0.9.0", kind, after(copy), PLATFORM), { ...now, source: { ...now.source, version } }]);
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
});
