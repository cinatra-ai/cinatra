// What an agent package declares about its assistant is recorded as the LAST step of its
// install (cinatra#1927). So every failure before it leaves the record's declaration as it
// was, on every road, and the undo of an install does not know the declaration at all.
//
// The real dispatcher runs over a stand-in store and a stand-in for the host's pipeline.
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = {
  id: string;
  packageName: string;
  kind: string;
  status: string;
  ownerLevel: string;
  ownerId: string | null;
  organizationId: string | null;
  version: string;
  source: Record<string, unknown>;
  dependencies: unknown[];
  assistantDeclaration: unknown;
};
const store = vi.hoisted(() => ({ rows: [] as unknown[], steps: [] as string[] }));
const rows = () => store.rows as Row[];
const change = (id: string, over: Partial<Row>) => {
  store.rows = rows().map((r) => (r.id === id ? { ...r, ...over } : r));
  return rows().find((r) => r.id === id);
};

vi.mock("@cinatra-ai/agents", () => ({
  withInstallLock: async (_packageName: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageName: async () => rows(),
  readInstalledExtensionById: async (id: string) => rows().find((r) => r.id === id) ?? null,
  listInstalledExtensions: async () => [],
}));
const primitive = vi.hoisted(() => ({
  recordExtensionAssistantDeclaration: vi.fn(),
  supersedeOrganizationRowsForWorkspaceInstall: vi.fn(),
}));
vi.mock("../lifecycle-primitive", () => ({
  ...primitive,
  installExtensionManifest: async (row: Row) => {
    store.rows = [...rows(), { ...row, assistantDeclaration: row.assistantDeclaration ?? null }];
  },
  transitionExtensionLifecycle: async (id: string, to: string) =>
    change(id, { ["status"]: to === "archive" ? "archived" : "active" }),
  sourceSwitchExtension: async (id: string, source: Row["source"], opts: { version?: string }) =>
    change(id, { source, ...(opts.version ? { version: opts.version } : {}) }),
  recordExtensionDependencies: async (id: string, dependencies: unknown[]) => change(id, { dependencies }),
  // The undo of a take-over in one write (#8816). It does not know the declaration.
  putArchivedExtensionBack: async ({ id, source, version, dependencies }: Row) =>
    change(id, { ["status"]: "archived", source, version, dependencies }) !== undefined,
  deleteNonFinalizedCanonicalRow: async (id: string) => {
    store.rows = rows().filter((r) => r.id !== id);
  },
}));
vi.mock("../required-in-prod", () => ({
  isPackageRequiredInProd: () => false,
  checkRequiredExtensionVersionPin: () => ({ ok: true }),
}));
const { pipeline } = vi.hoisted(() => ({ pipeline: vi.fn() }));
vi.mock("../activate-hook", () => ({ fireExtensionActivate: pipeline }));

import { extensionRegistry } from "../index";
import type { Actor, PackageRef } from "../index";
import { makeHandler } from "./__mocks__/extension-handler";

const PACKAGE = "@acme/thing-agent";
const declared = (version: string) => ({ formatVersion: 1, block: version });
const actor = { actorType: "system", userId: "u1", source: "worker", orgId: null, platformRole: "platform_admin" } as Actor;
const workspace = { ownerLevel: "workspace", ownerId: "__platform__", organizationId: null };

const row = (source: Record<string, unknown>, over: Partial<Row> = {}): Row => ({
  id: "iext_row", packageName: PACKAGE, kind: "agent", status: "active", ...workspace, version: "1.0.0",
  source, dependencies: [], assistantDeclaration: declared("1.0.0"), ...over,
});
const fromRegistry = { type: "verdaccio", packageName: PACKAGE, version: "1.0.0" };
const registryRow = (over?: Partial<Row>) =>
  row({ ...fromRegistry, integrity: "sha512-old", activeDigest: "files-1.0.0" }, over);
const unfinishedRow = () => row({ ...fromRegistry, integrity: "dispatcher-install" });
const uploadedRow = (over?: Partial<Row>) =>
  row({ type: "local", path: "old.tgz", contentDigest: "a".repeat(64), activeDigest: "files-1.0.0" }, over);

const registry = { registryUrl: "https://registry.example.com", packageName: PACKAGE, version: "2.0.0" } as PackageRef;
const upload = {
  ...registry, provenance: { type: "local", path: "new.tgz", contentDigest: "c".repeat(64) },
} as PackageRef;

/** The records that a failure leaves: id, status and declaration. */
const live = [["iext_row", "active", declared("1.0.0")]];
const liveWithNone = [["iext_row", "active", null]];
const archived = [["iext_row", "archived", declared("1.0.0")]];
const newArchived = [[expect.stringMatching(/^iext_/), "archived", null]];
// The dispatcher leaves this one live today; whether it should is not the question here.
const keptArchivedOrLive = [["iext_row", expect.any(String), declared("1.0.0")]];

// The last two columns: what is left when the package is refused, and when the agent cannot be set up.
const roads = [
  ["a first install from the registry", "install", registry, [], {}, [], newArchived],
  ["a first install of an upload", "install", upload, [], {}, [], newArchived],
  ["a retry of an install that never finished", "install", registry, [unfinishedRow()], {}, [], archived],
  ["a registry install over an archived record", "install", registry, [registryRow({ status: "archived" })], {},
    keptArchivedOrLive, archived],
  ["an upload over an archived record", "install", upload, [uploadedRow({ status: "archived" })], {}, archived, archived],
  ["an update from the registry", "update", registry, [registryRow()], {}, live, live],
  ["an update of a record that holds none", "update", registry, [registryRow({ assistantDeclaration: null })], {},
    liveWithNone, liveWithNone],
  ["an upload that replaces the installed version", "install", upload, [uploadedRow()],
    { replaceInstalledRowId: "iext_row" }, live, live],
] as const;

const handler = makeHandler("agent");
const run = (op: "install" | "update", ref: PackageRef, options: object) =>
  op === "install"
    ? extensionRegistry.install("agent", ref, actor, { rowOwnership: workspace, ...options } as never)
    : extensionRegistry.update("agent", ref, actor, { rowSelector: { ownerLevel: "workspace" } } as never);

beforeEach(() => {
  vi.resetAllMocks();
  extensionRegistry._resetForTesting();
  extensionRegistry.register(handler);
  store.rows = [];
  store.steps = [];
  // The host's pipeline: installs the named version, records its source and says what it declares.
  pipeline.mockImplementation(
    async (_package: string, _org: null, version: string, anchor?: { suppliedSource?: Row["source"] }) => {
      const target = rows().find((r) => r.status !== "archived")!;
      const activeDigest = `files-${version}`;
      const source = anchor?.suppliedSource ?? { ...target.source, integrity: "sha512-real" };
      change(target.id, { version, source: { ...source, activeDigest } });
      store.steps.push("pipeline");
      return { finalized: true, activated: false, assistant: { activeDigest, declaration: declared(version) } };
    },
  );
  for (const op of ["install", "update"] as const) {
    vi.mocked(handler[op]).mockImplementation(async () => void store.steps.push("agent set up"));
  }
  primitive.supersedeOrganizationRowsForWorkspaceInstall.mockImplementation(
    async () => void store.steps.push("organization records archived"),
  );
  // The store's own condition: the record is live and holds the files just installed.
  primitive.recordExtensionAssistantDeclaration.mockImplementation(
    async (id: string, installed: { activeDigest: string; declaration: unknown }) => {
      const target = rows().find((r) => r.id === id);
      if (target?.status === "archived" || target?.source.activeDigest !== installed.activeDigest) {
        throw new Error("not live with these files");
      }
      change(id, { assistantDeclaration: installed.declaration });
      store.steps.push("declaration recorded");
    },
  );
});

describe.each(roads)("%s", (_name, op, ref, before, options, leftWhenRefused, leftWithoutAgent) => {
  beforeEach(() => {
    store.rows = structuredClone(before) as unknown as Row[];
  });
  const held = (before[0] as Row | undefined)?.assistantDeclaration ?? null;
  const left = () => rows().map((r) => [r.id, r.status, r.assistantDeclaration]);

  it("records the declaration of the installed files as its last step", async () => {
    await run(op, ref, options);
    expect(rows().map((r) => [r.status, r.source.activeDigest, r.assistantDeclaration])).toEqual([
      ["active", "files-2.0.0", declared("2.0.0")],
    ]);
    expect(store.steps).toEqual([
      "pipeline", "agent set up", ...(op === "install" ? ["organization records archived"] : []), "declaration recorded",
    ]);
  });

  it("keeps every record that had finished before, with its declaration, when the package is refused", async () => {
    pipeline.mockResolvedValue({ finalized: false, activated: false, reason: "refused" });
    await expect(run(op, ref, options)).rejects.toThrow(/did not finalize/);
    expect(left()).toEqual(leftWhenRefused);
    expect(store.steps).toEqual([]);
  });

  it("leaves the record's declaration as it was when the agent cannot be set up", async () => {
    vi.mocked(handler[op]).mockRejectedValue(new Error("bad flow"));
    await expect(run(op, ref, options)).rejects.toThrow("bad flow");
    expect(left()).toEqual(leftWithoutAgent);
    expect(store.steps).not.toContain("declaration recorded");
  });

  it("names the step that failed when it is the last one, and undoes nothing", async () => {
    primitive.recordExtensionAssistantDeclaration.mockRejectedValue(new Error("store down"));
    await expect(run(op, ref, options)).rejects.toThrow(
      new RegExp(`^The last step of the ${op} of ${PACKAGE} failed: .* could not be recorded .*\\(store down\\)`),
    );
    expect(rows().map((r) => [r.status, r.source.activeDigest, r.assistantDeclaration])).toEqual([
      ["active", "files-2.0.0", held],
    ]);
  });
});

it.each([
  ["archived", () => change("iext_row", { ["status"]: "archived" })],
  ["given other files", () => change("iext_row", { source: { ...fromRegistry, activeDigest: "other files" } })],
  ["removed", () => void (store.rows = [])],
])("does not say what is left when the record was %s before the last step", async (_how, meanwhile) => {
  store.rows = [registryRow()];
  vi.mocked(handler.update).mockImplementation(async () => void meanwhile());
  const failure = String(await run("update", registry, {}).catch((err: Error) => err));
  expect(failure).toContain("could not be recorded on install record 'iext_row' (not live with these files)");
  expect(failure).toContain("If the package is still installed");
  expect(failure).not.toMatch(/in place|keeps|is set up/);
});

it("leaves the declaration as it was when archiving the organization records fails", async () => {
  store.rows = [registryRow({ status: "archived" })];
  primitive.supersedeOrganizationRowsForWorkspaceInstall.mockRejectedValue(new Error("no"));
  await expect(run("install", registry, {})).rejects.toThrow("no");
  expect(rows().map((r) => r.assistantDeclaration)).toEqual([declared("1.0.0")]);
});

it("clears the declaration when the new version declares none", async () => {
  store.rows = [registryRow()];
  pipeline.mockImplementation(async () => {
    change("iext_row", { source: { ...rows()[0]!.source, version: "2.0.0", activeDigest: "files" } });
    return { finalized: true, activated: false, assistant: { activeDigest: "files", declaration: null } };
  });
  await run("update", registry, {});
  expect(rows().map((r) => r.assistantDeclaration)).toEqual([null]);
});

it("does nothing for a package whose pipeline names no assistant field", async () => {
  pipeline.mockResolvedValue({ finalized: true, activated: false });
  await run("install", registry, {});
  expect(primitive.recordExtensionAssistantDeclaration).not.toHaveBeenCalled();
});
