// cinatra#7137 — a category has one category connector. On every road that serves a version, a second
// connector of a category is not served, and the one that is there stays. The category belongs to the
// version: the install journal keeps it beside the digest. The journal and the records are kept in
// memory; the pipeline, the dispatcher and the lifecycle changes are the real ones.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  journal: [] as { installOpId: string; packageName: string; orgId: string | null; digest: string | null; category: unknown; phase: string; version?: string }[],
  builtIn: {} as Record<string, unknown>,
  /** What happens while the next change waits for its turn. */
  beforeTurn: undefined as (() => void) | undefined,
  journalFails: false,
  recordFails: false,
  writeFails: false,
  writes: [] as string[],
  register: vi.fn(),
}));
const set = vi.hoisted(() => (id: string, over: Record<string, unknown>) => {
  state.rows = state.rows.map((r) => (r.id === id ? { ...r, ...over } : r));
  return state.rows.find((r) => r.id === id) ?? null;
});

vi.mock("@cinatra-ai/agents", () => ({ withInstallLock: async (_name: string, run: () => Promise<unknown>) => run() }));
vi.mock("@cinatra-ai/agents/materialize-agent-package", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  withInstallLock: async (_name: string, run: () => Promise<unknown>) => {
    const earlier = state.beforeTurn;
    state.beforeTurn = undefined;
    earlier?.();
    return run();
  },
}));
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listInstalledExtensions: async () => state.rows,
  readInstalledExtensionById: async (id: string) => {
    if (state.recordFails) throw new Error("the record cannot be read");
    return state.rows.find((r) => r.id === id) ?? null;
  },
  _internalUpdateInstalledExtensionSource: async (id: string, source: unknown) => set(id, { source }),
  _internalUpdateInstalledExtensionMetadata: async (id: string, patch: Record<string, unknown>) => set(id, patch),
  readInstalledExtensionsByPackageName: async (name: string) => state.rows.filter((r) => r.packageName === name),
  _internalUpdateInstalledExtensionStatus: async (id: string, status: string) => {
    if (state.writeFails) throw new Error("the status cannot be written");
    state.writes.push(`${id} ${status}`);
    return set(id, { status });
  },
  readStoredContent: async () => ({}),
  _internalUpdateInstalledExtensionStatusAndContent: async (row: { id: string; status: string }) => {
    state.writes.push(`${row.id} ${row.status}`);
    return set(row.id, row);
  },
  _internalReanchorInstallRowAtomic: async (a: { rowId: string; destination: Record<string, unknown> }) => ({
    ok: true,
    row: set(a.rowId, a.destination),
    supersededRowIds: [],
  }),
}));
vi.mock("@/lib/generated/extensions.server", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: state.builtIn,
  STATIC_EXTENSION_RECORDS: [{ packageName: "@other-maker/parcel-connector", serverEntry: "register", requestedHostPorts: [], resolution: "bundled" }],
  GENERATED_EXTENSION_SERVER_ENTRIES: { "@other-maker/parcel-connector": { load: async () => ({ register: state.register }) } },
}));
const finalizedOf = vi.hoisted(() => (packageName: string, orgId: string | null, version?: string) =>
  state.journal.find(
    (op) =>
      op.packageName === packageName && op.orgId === orgId && op.phase === "finalized" &&
      (version === undefined || (op.version ?? "0.0.0") === version),
  ),
);
vi.mock("@/lib/extension-install-ops", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readInstallCategory: async (packageName: string, digest: string) => {
    if (state.journalFails) throw new Error("the journal cannot be read");
    return state.journal.find((op) => op.packageName === packageName && op.digest === digest)?.category ?? null;
  },
  readInstallOp: async (packageName: string, orgId: string | null) => {
    const op = finalizedOf(packageName, orgId);
    return op ? { phase: "finalized", installOpId: op.installOpId, digest: op.digest } : null;
  },
  readInstallOpForVersion: async (packageName: string, orgId: string | null, version: string) => {
    const op = finalizedOf(packageName, orgId, version);
    return op ? { phase: "finalized", installOpId: op.installOpId, digest: op.digest } : null;
  },
}));

import { extensionRegistry, type Actor, type PackageRef } from "@cinatra-ai/extensions";
import { organizationRowAnchor } from "@cinatra-ai/extensions/canonical-types";
import { reanchorInstallRow, transitionExtensionLifecycle } from "@cinatra-ai/extensions/lifecycle-primitive";
import { lockExtensionByPackageName } from "@cinatra-ai/extensions/system-extension-inventory";
import { installExtensionFromRegistry, installExtensionFromSuppliedSnapshot } from "@/lib/extension-install-pipeline";
import { makeTestInstallPipelineDeps, makeTestSuppliedInstallPipelineDeps } from "@/lib/extension-install-pipeline-deps";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { makeHandler } from "../../../packages/extensions/src/__tests__/__mocks__/extension-handler";

const FIRST = "@made-up/parcel-connector";
const SECOND = "@other-maker/parcel-connector";
const states = (is: string) => ({ is, label: "Parcel", needsProvider: false });
const taken = (other: string) =>
  `${other} is already the category connector for Parcel (cinatra.category.is: "parcel"), ` +
  `and a category has only one. Archive or uninstall ${other} first.`;
const refusedInstall = `[kind-role-rules] refusing to install ${SECOND}:\n  [category.one-connector] package.json: ${taken(FIRST)}`;
const actor: Actor = { actorType: "system", userId: "u1", source: "worker", orgId: "org-1", orgRole: "org_admin" };
const record = (packageName: string, over: Record<string, unknown> = {}) => ({
  id: packageName,
  packageName,
  kind: "connector",
  status: "active",
  organizationId: null,
  ownerLevel: "platform",
  version: "1.0.0",
  isDefault: true,
  source: { type: "verdaccio", registryUrl: "https://registry.cinatra.ai", packageName, version: "1.0.0", integrity: "sha512-real", activeDigest: "earlier" },
  dependencies: [],
  ...over,
});
/** A finished installation, as the journal keeps it. */
const journaled = (packageName: string, is: string, orgId: string | null = null) => ({
  installOpId: `op-${packageName}`, packageName, orgId, digest: "earlier", category: states(is), phase: "finalized",
});
const status = (packageName: string) => state.rows.find((r) => r.packageName === packageName)?.status;
const servedCategory = (packageName: string) => (finalizedOf(packageName, null)?.category as { is: string } | undefined)?.is;

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
/** A connector package on disk whose manifest says it is the category connector of `is`. */
function folder(packageName: string, is: string, over: Record<string, unknown> = { kind: "connector" }): string {
  const dir = mkdtempSync(path.join(tmpdir(), "connector-category-roads-"));
  roots.push(dir);
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: packageName, version: "2.0.0", cinatra: { ...over, category: states(is) } }));
  mkdirSync(path.join(dir, "cinatra"));
  writeFileSync(path.join(dir, "cinatra", "config.json"), JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } }));
  return dir;
}

const journal = {
  beginInstallOp: async (b: { installOpId: string; packageName: string; orgId: string | null; digest?: string | null; category?: unknown }) => {
    state.journal.push({ ...b, digest: b.digest ?? null, category: b.category ?? null, phase: "materialized" });
  },
  advanceInstallOpPhase: async (a: { installOpId: string; phase: string }) => {
    state.journal.find((op) => op.installOpId === a.installOpId)!.phase = a.phase;
  },
  finalizeInstallOp: async (id: string) => {
    const next = state.journal.find((op) => op.installOpId === id)!;
    const earlier = finalizedOf(next.packageName, next.orgId);
    if (earlier) earlier.phase = "superseded";
    next.phase = "finalized";
  },
  readInstallOp: async (packageName: string, orgId: string | null) => {
    const op = finalizedOf(packageName, orgId);
    return op ? { phase: "finalized" as const, installOpId: op.installOpId, digest: op.digest } : null;
  },
};
/** The record names the digest the installation wrote, as the real provenance write does. */
const provenance = (packageName: string) => state.rows.find((r) => r.packageName === packageName)?.source as Record<string, unknown> | undefined;
const recordProvenance = async (p: { packageName: string; digest?: string | null }) => {
  const source = provenance(p.packageName);
  if (source) source.activeDigest = p.digest ?? undefined;
};
const integrity = sriForBytes(Buffer.from("made-up-tarball"));
const install = (packageName: string, storeDir: string, over: Record<string, unknown> = {}, orgId: string | null = null) =>
  installExtensionFromRegistry(
    { packageName, version: "2.0.0", orgId, expectedKind: "connector" },
    {
      ...makeTestInstallPipelineDeps(),
      ...journal,
      recordProvenance,
      readCurrentSource: async (name: string) => ({ ...provenance(name) }) as never,
      resolveIntegrity: async () => ({ integrity, registryUrl: "https://registry.cinatra.ai" }),
      materialize: async () => ({ storeDir, digest: "next", integrity, contentHash: "ch" }),
      ...over,
    },
  );
const refusalOf = (run: Promise<unknown>) => run.then(() => "not refused", (error: Error) => error.message);

beforeEach(() => {
  extensionRegistry._resetForTesting();
  extensionRegistry.register(makeHandler("connector"));
  state.rows = [record(FIRST)];
  state.journal = [journaled(FIRST, "parcel")];
  state.beforeTurn = undefined;
  state.journalFails = false;
  state.recordFails = false;
  state.writeFails = false;
  state.writes = [];
  state.register.mockClear();
  for (const key of Object.keys(state.builtIn)) delete state.builtIn[key];
});

// Before the rule several of these changes go through, and the failure is the promise that resolved.
// red-first-expect: instead of rejecting
describe("a second connector of a category is not served, and the one that is there stays", () => {
  const firstStays = () => {
    expect(status(FIRST)).toBe("active");
    expect(servedCategory(FIRST)).toBe("parcel");
  };

  it("first installation", async () => {
    expect(await refusalOf(install(SECOND, folder(SECOND, "parcel")))).toBe(refusedInstall);
    expect(servedCategory(SECOND)).toBeUndefined();
    firstStays();
  });

  // The rule refuses a shared category, not every statement: these do not meet the first one.
  it("a connector that does not meet the first one is installed", async () => {
    const finalized = (orgId: string | null, is: string) =>
      expect.objectContaining({ packageName: SECOND, orgId, phase: "finalized", category: states(is) });
    expect(await refusalOf(install(SECOND, folder(SECOND, "night-mail")))).toBe("not refused");
    expect(state.journal).toContainEqual(finalized(null, "night-mail"));
    // Two installed each for another organization do not meet either.
    state.rows = [record(FIRST, { organizationId: "org-1", ownerLevel: "organization" })];
    state.journal = [journaled(FIRST, "parcel", "org-1")];
    expect(await refusalOf(install(SECOND, folder(SECOND, "parcel"), {}, "org-2"))).toBe("not refused");
    expect(state.journal).toContainEqual(finalized("org-2", "parcel"));
  });

  // The package states no kind of its own: it is judged as the kind it is installed as.
  it("upload", async () => {
    const provenance = { type: "local" as const, path: "snapshots/new.tgz", contentDigest: "a".repeat(64) };
    const storeDir = folder(SECOND, "parcel", {});
    const run = installExtensionFromSuppliedSnapshot(
      { packageName: SECOND, version: "2.0.0", orgId: null, expectedKind: "connector", supplied: { tarball: new Uint8Array([1]), provenance } } as Parameters<typeof installExtensionFromSuppliedSnapshot>[0],
      makeTestSuppliedInstallPipelineDeps({
        treeDigest: provenance.contentDigest,
        ...journal,
        materializeSupplied: async () => ({ storeDir, digest: "next", integrity, contentHash: "ch" }),
      }),
    );
    expect(await refusalOf(run)).toBe(refusedInstall);
    expect(servedCategory(SECOND)).toBeUndefined();
    firstStays();
  });

  it("update", async () => {
    state.rows.push(record(SECOND));
    state.journal.push(journaled(SECOND, "night-mail"));
    expect(await refusalOf(install(SECOND, folder(SECOND, "parcel")))).toBe(refusedInstall);
    expect(servedCategory(SECOND)).toBe("night-mail");
    firstStays();
  });

  // The update is taken back after its version was finalized: the earlier version is served again,
  // and its category counts again without a write of its own.
  it("rollback", async () => {
    // Read inside the activation and asserted after it: the pipeline takes a failure there as its own.
    let during: string | undefined;
    await install(FIRST, folder(FIRST, "night-mail"), {
      activateUpdateWithRollback: async (a: { restoreDurableAnchor: () => Promise<unknown> }) => {
        during = servedCategory(FIRST);
        await a.restoreDurableAnchor();
        return { activated: false, rolledBack: true, rollbackComplete: true, reason: "made up" };
      },
    });
    expect(during).toBe("night-mail");
    firstStays();
    expect(await refusalOf(install(SECOND, folder(SECOND, "parcel")))).toBe(refusedInstall);
    expect(servedCategory(SECOND)).toBeUndefined();
  });

  it("restore", async () => {
    state.rows.push(record(SECOND, { status: "archived", organizationId: "org-1", ownerLevel: "organization" }));
    state.journal.push(journaled(SECOND, "parcel", "org-1"));
    const ref = { registryUrl: "https://registry.cinatra.ai", packageName: SECOND, version: "" } as PackageRef;
    expect(await refusalOf(extensionRegistry.restore("connector", ref, actor))).toBe(`Cannot restore ${SECOND}: ${taken(FIRST)}`);
    expect(status(SECOND)).toBe("archived");
    firstStays();
  });

  // A registry record that names no digest serves the finalized version of the journal.
  it("restore of a record that names no digest", async () => {
    const source = { type: "verdaccio", registryUrl: "https://registry.cinatra.ai", packageName: SECOND, version: "1.0.0", integrity: "sha512-real" };
    state.rows.push(record(SECOND, { status: "archived", source }));
    state.journal.push(journaled(SECOND, "parcel"));
    const restore = transitionExtensionLifecycle(SECOND, "activate", { actor: { source: "ui" }, reason: "made up" });
    await expect(restore).rejects.toThrow(`Cannot restore ${SECOND}: ${taken(FIRST)}`);
    expect(status(SECOND)).toBe("archived");
    firstStays();
  });

  // The start locks a system extension, which would make an archived record live again. A built-in one
  // runs what this image ships, so the generated map says its category.
  it("boot", async () => {
    state.rows.push(record(SECOND, { status: "archived", source: { type: "bundled", packageName: SECOND, version: "1.0.0" } }));
    state.builtIn[SECOND] = { category: states("night-mail") };
    const start = () => lockExtensionByPackageName(SECOND, "system-extension boot-lock");
    expect(await start()).toEqual({ locked: 1, skipped: 0 });
    set(SECOND, { status: "archived" });
    state.builtIn[SECOND] = { category: states("parcel") };
    // The start counts every failure as a skip, so the reason is read from the change itself.
    const lock = transitionExtensionLifecycle(SECOND, "lock", { actor: { source: "system-loader" }, reason: "made up" });
    await expect(lock).rejects.toThrow(`Cannot restore ${SECOND}: ${taken(FIRST)}`);
    expect(await start()).toEqual({ locked: 0, skipped: 1 });
    expect(status(SECOND)).toBe("archived");
    firstStays();
  });

  // A new version over an archived record first makes that record live, so the earlier version is asked.
  it("an installation over an archived record whose earlier version has the category leaves it archived", async () => {
    state.rows.push(record(SECOND, { status: "archived", organizationId: "org-1", ownerLevel: "organization" }));
    state.journal.push(journaled(SECOND, "parcel", "org-1"));
    const ref = { registryUrl: "https://registry.cinatra.ai", packageName: SECOND, version: "2.0.0" } as PackageRef;
    expect(await refusalOf(extensionRegistry.install("connector", ref, actor))).toBe(`Cannot restore ${SECOND}: ${taken(FIRST)}`);
    expect(status(SECOND)).toBe("archived");
    firstStays();
  });

  // The journal rows stay with the organization that wrote them; the digest still names the version.
  it("a connector that was moved keeps its category", async () => {
    state.rows = [record(FIRST, { organizationId: "org-1", ownerLevel: "organization", ownerId: "org-1" })];
    state.journal = [journaled(FIRST, "parcel", "org-1")];
    await reanchorInstallRow({ rowId: FIRST, resourceKind: "connector", destination: organizationRowAnchor("org-2"), policy: {} });
    expect(state.rows[0].organizationId).toBe("org-2");
    expect(await refusalOf(install(SECOND, folder(SECOND, "parcel"), {}, "org-2"))).toBe(refusedInstall);
    expect(state.journal.some((op) => op.packageName === SECOND)).toBe(false);
  });

  // The built-in version takes the place of an installed one: it is served again with its own category.
  it("the roll-back to a built-in version", async () => {
    state.builtIn[SECOND] = { category: states("parcel") };
    const { reactivateBundledFallbackInProcess } = await import("@/lib/static-bundle-loader");
    expect(await reactivateBundledFallbackInProcess(SECOND)).toEqual({ ok: false, reason: taken(FIRST) });
    firstStays();
    expect(state.register).not.toHaveBeenCalled();
    // One of another category is put back.
    state.builtIn[SECOND] = { category: states("night-mail") };
    expect(await reactivateBundledFallbackInProcess(SECOND)).toEqual({ ok: true });
    expect(state.register).toHaveBeenCalledTimes(1);
  });

  // An installation that could not make its archived record live says so; it is no silent success.
  it.each([
    ["the journal cannot be read", () => void (state.journalFails = true)],
    ["the record cannot be read", () => void (state.recordFails = true)],
    ["the status cannot be written", () => void (state.writeFails = true)],
    ["the turn cannot be taken", () => void (state.beforeTurn = () => { throw new Error("the turn cannot be taken"); })],
  ])("a change to active that fails is not answered as an installation: %s", async (reason, fail) => {
    state.rows.push(record(SECOND, { status: "archived", organizationId: "org-1", ownerLevel: "organization" }));
    state.journal.push(journaled(SECOND, "night-mail", "org-1"));
    fail();
    const ref = { registryUrl: "https://registry.cinatra.ai", packageName: SECOND, version: "2.0.0" } as PackageRef;
    const answer = await refusalOf(extensionRegistry.install("connector", ref, actor));
    expect(answer).toContain("could not ensure its canonical install row");
    expect(answer).toContain(reason);
    expect(status(SECOND)).toBe("archived");
  });

  // The uploaded version may state another category: the installation judges it, not the earlier one.
  // red-first-pin: an upload over an archived record is not refused for the earlier version
  it("an upload over an archived record is not refused for the earlier version", async () => {
    state.rows.push(record(SECOND, { status: "archived", organizationId: "org-1", ownerLevel: "organization", ownerId: "org-1" }));
    state.journal.push(journaled(SECOND, "parcel", "org-1"));
    const provenance = { type: "local" as const, path: "snapshots/new.tgz", contentDigest: "a".repeat(64) };
    const ref = { registryUrl: "https://registry.cinatra.ai", packageName: SECOND, version: "2.0.0", provenance } as PackageRef;
    const earlier = state.rows[1].source;
    const answer = await refusalOf(extensionRegistry.install("connector", ref, actor));
    // No installation runs after the change to active here, so the dispatcher takes the record back.
    expect(answer).toContain("could not hot-activate in-process (no-host-hook)");
    expect(answer).not.toContain("category connector");
    expect(state.writes).toEqual([`${SECOND} active`, `${SECOND} archived`]);
    expect([status(SECOND), state.rows[1].source]).toEqual(["archived", earlier]);
    firstStays();
  });

  // The change is judged from the record as it stands in its turn: a lock that came in the wait stays.
  it("a lock that came while a restore waited for its turn stays", async () => {
    state.rows.push(record(SECOND, { status: "archived" }));
    state.journal.push(journaled(SECOND, "night-mail"));
    state.beforeTurn = () => void set(SECOND, { status: "locked" });
    await transitionExtensionLifecycle(SECOND, "activate", { actor: { source: "ui" }, reason: "made up" });
    expect(status(SECOND)).toBe("locked");
    expect(state.writes).toEqual([]);
  });

  // A save that waits behind a move moves the record back: it is a move, and it is asked.
  it("a save that waited behind a move is asked as the move it has become", async () => {
    const here = organizationRowAnchor("org-1");
    state.rows = [record(FIRST, { ...here })];
    state.journal = [journaled(FIRST, "parcel", "org-1"), journaled(SECOND, "parcel", "org-1")];
    state.beforeTurn = () => {
      set(FIRST, organizationRowAnchor("org-2"));
      state.rows.push(record(SECOND, { ...here }));
    };
    const save = reanchorInstallRow({ rowId: FIRST, resourceKind: "connector", destination: here, policy: {} });
    await expect(save).rejects.toMatchObject({ code: "category_taken", message: `Cannot move ${FIRST}: ${taken(SECOND)}` });
    expect(state.rows[0].organizationId).toBe("org-2");
  });

  // A version kept beside the default one journals under its own version, as the start of the app reads it.
  it("a further version that names no digest is read from its own journal", async () => {
    const plain = (version: string) => ({ type: "verdaccio", registryUrl: "https://registry.cinatra.ai", packageName: FIRST, version, integrity: "sha512-real" });
    state.rows = [
      record(FIRST, { source: plain("1.0.0") }),
      record(FIRST, { id: "beside", version: "1.1.0", isDefault: false, source: plain("1.1.0") }),
    ];
    state.journal = [journaled(FIRST, "night-mail"), { ...journaled(FIRST, "parcel"), installOpId: "op-beside", version: "1.1.0", digest: "beside" }];
    expect(await refusalOf(install(SECOND, folder(SECOND, "parcel")))).toBe(refusedInstall);
  });

  // In development a recompile switches a record to its checkout. It serves what the image ships,
  // whatever the journal says for the package.
  it("a checkout of development has the category of the image", async () => {
    const checkout = { type: "local", path: "extensions/parcel", resolvedCommitOrTreeHash: "abc" };
    state.rows = [record(FIRST, { source: checkout })];
    state.journal = [journaled(FIRST, "night-mail")];
    state.builtIn[FIRST] = { category: states("parcel") };
    expect(await refusalOf(install(SECOND, folder(SECOND, "parcel")))).toBe(refusedInstall);
    // An archived one is asked for it too before it is made live.
    state.rows = [record(FIRST), record(SECOND, { status: "archived", source: checkout })];
    state.journal = [journaled(FIRST, "parcel")];
    state.builtIn[SECOND] = { category: states("parcel") };
    const restore = transitionExtensionLifecycle(SECOND, "activate", { actor: { source: "ui" }, reason: "made up" });
    await expect(restore).rejects.toThrow(`Cannot restore ${SECOND}: ${taken(FIRST)}`);
    expect(status(SECOND)).toBe("archived");
  });

  it("a move to where the category is taken is refused", async () => {
    const theirs = record(SECOND, { organizationId: "org-2", ownerLevel: "organization", ownerId: "org-2" });
    state.rows = [record(FIRST, { organizationId: "org-1", ownerLevel: "organization", ownerId: "org-1" }), theirs];
    state.journal = [journaled(FIRST, "parcel", "org-1"), journaled(SECOND, "parcel", "org-2")];
    const move = reanchorInstallRow({ rowId: SECOND, resourceKind: "connector", destination: organizationRowAnchor("org-1"), policy: {} });
    await expect(move).rejects.toMatchObject({ code: "category_taken", message: `Cannot move ${SECOND}: ${taken(FIRST)}` });
    expect(state.rows[1]).toEqual(theirs);
  });
});
