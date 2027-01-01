// HONEST ROW PROVENANCE AND EXPLICIT SOURCE ROUTING (cinatra#3204 D2 —
// criterion 20, and the routing half of the heuristic replacement).
//
// Two things are pinned here, and they are the two the issue names:
//
//   1. the row a SUPPLIED install creates records `local` / `github` with the
//      content digest — never the synthetic `type:"verdaccio"`,
//      `integrity:"dispatcher-install"` row this seam used to write for every
//      install, and never `registryUrl`;
//   2. the carve-out is decided by DECLARED provenance, not by the package NAME.
//      The regression fence is the pair of refs the name-shape guess got wrong:
//      a scoped name and a versioned ref, both supplied — previously classified
//      registry-backed and driven down a road they did not come from.
//
// The canonical store, lifecycle primitive and activate hook are mocked with the
// same scaffolding dispatcher-install-row-anchor.test.ts uses, so this isolates
// the dispatch decision with no DB.
import { describe, it, expect, vi, beforeEach } from "vitest";

type Row = {
  id: string;
  packageName: string;
  status: string;
  ownerLevel?: string;
  ownerId?: string | null;
  organizationId: string | null;
  source: Record<string, unknown> | null;
  version?: string;
  dependencies?: unknown[];
};
let rows: Row[] = [];
const replaceRow = (id: string, state: string | null, over: Partial<Row>) => {
  rows = rows.map((r) => (r.id === id ? { ...r, ...over, ...(state ? { ["status"]: state } : {}) } : r));
  return rows.find((r) => r.id === id);
};

const installExtensionManifest = vi.fn(async (row: Row) => {
  // Match the canonical store: supplied provenance has no version fallback.
  const stored = { ...row, version: row.version ?? (row.source?.version as string | undefined) ?? "0.0.0" };
  rows.push(stored);
  return stored;
});
const dropRow = vi.fn(async (id: string) => {
  rows = rows.filter((r) => r.id !== id);
});
const readInstalledExtensionById = vi.fn(async (id: string) => rows.find((r) => r.id === id) ?? null);
const readInstalledExtensionsByPackageName = vi.fn(async (pkg: string) =>
  rows.filter((r) => r.packageName === pkg),
);

vi.mock("@cinatra-ai/agents", () => ({
  withInstallLock: async (_packageName: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageName: (...a: unknown[]) =>
    readInstalledExtensionsByPackageName(...(a as [string])),
  readInstalledExtensionById: (...a: unknown[]) => readInstalledExtensionById(...(a as [string])),
  listInstalledExtensions: vi.fn(async (): Promise<unknown[]> => []),
  readEffectiveStatusByPackageNames: vi.fn(async () => new Map()),
}));

/** How the undo of a take-over goes in a test. */
const undo = vi.hoisted(() => ({ failsWith: null as Error | null }));

vi.mock("../lifecycle-primitive", () => ({
  LifecycleTransitionError: class extends Error {},
  installExtensionManifest: (...a: unknown[]) => installExtensionManifest(...(a as [Row])),
  supersedeOrganizationRowsForWorkspaceInstall: vi.fn(async () => [] as string[]),
  transitionExtensionLifecycle: vi.fn(async (id: string, to: string) =>
    replaceRow(id, to === "archive" ? "archived" : "active", {}),
  ),
  sourceSwitchExtension: vi.fn(
    async (id: string, source: Row["source"], opts: { version?: string }) =>
      replaceRow(id, null, { source, ...(opts.version ? { version: opts.version } : {}) }),
  ),
  recordExtensionDependencies: vi.fn(async (id: string, dependencies: unknown[]) =>
    replaceRow(id, null, { dependencies }),
  ),
  prepareArchivedExtensionUndo: vi.fn(async (row: Row) => async () => {
    if (undo.failsWith) throw undo.failsWith;
    replaceRow(row.id, "archived", row);
  }),
  // Every install below finalizes, so the rollback path is never taken; the
  // stub exists so a regression that DID roll back would be visible as a
  // dropped row rather than an unmocked-import crash. It deliberately does not
  // name the canonical store's internal writers — the drift guard
  // (drift-canonical-gate-reach.test.ts) allow-lists those by file, and a test
  // fixture has no business appearing on that list.
  deleteNonFinalizedCanonicalRow: async (id: string) => {
    await dropRow(id);
  },
}));

vi.mock("../required-in-prod", () => ({
  isPackageRequiredInProd: () => false,
  checkRequiredExtensionVersionPin: () => ({ ok: true }),
}));

const fireExtensionActivate = vi.fn();
vi.mock("../activate-hook", () => ({
  fireExtensionActivate: (...a: unknown[]) =>
    fireExtensionActivate(...(a as [string, string | null, string | undefined])),
}));

import { extensionRegistry } from "../index";
import { resolveInstallAccessTargetContract } from "../install-access-target";
import { makeHandler } from "./__mocks__/extension-handler";
import type { Actor, PackageRef } from "../index";

const DIGEST = "a".repeat(64);
const SHA = "b".repeat(40);

const actor: Actor = {
  actorType: "system",
  userId: "u1",
  source: "worker",
  orgId: "org-1",
  orgRole: "org_admin",
};

const ref = (over: Partial<PackageRef> & Record<string, unknown>): PackageRef =>
  ({
    registryUrl: "https://registry.example.com",
    packageName: "@acme/thing-skill",
    version: "1.0.0",
    ...over,
  }) as PackageRef;

const localRef = (over: Record<string, unknown> = {}) =>
  ref({
    provenance: { type: "local", path: "snapshots/thing.tgz", contentDigest: DIGEST },
    ...over,
  });

beforeEach(() => {
  undo.failsWith = null;
  extensionRegistry._resetForTesting();
  rows = [];
  vi.clearAllMocks();
  fireExtensionActivate.mockResolvedValue({ finalized: true, activated: false });
});

describe("criterion 20 — the row records where the package actually came from", () => {
  it("a LOCAL supplied install writes local provenance with the content digest", async () => {
    extensionRegistry.register(makeHandler("skill"));
    await extensionRegistry.install("skill", localRef(), actor);

    expect(installExtensionManifest).toHaveBeenCalledTimes(1);
    const written = installExtensionManifest.mock.calls[0]![0];
    expect(written.source).toMatchObject({
      type: "local",
      path: "snapshots/thing.tgz",
      contentDigest: DIGEST,
    });
  });

  it("a GITHUB supplied install writes github provenance with BOTH the sha and the digest", async () => {
    extensionRegistry.register(makeHandler("skill"));
    await extensionRegistry.install(
      "skill",
      ref({
        provenance: {
          type: "git", host: "git.example.test",
          repo: "owner/repo",
          ref: "v1.0.0",
          resolvedSha: SHA,
          contentDigest: DIGEST,
        },
      }),
      actor,
    );

    const written = installExtensionManifest.mock.calls[0]![0];
    expect(written.source).toMatchObject({
      type: "git", host: "git.example.test",
      repo: "owner/repo",
      resolvedSha: SHA,
      contentDigest: DIGEST,
    });
    // The revision identifier and the content digest are both there, and they
    // are different values: one says which commit, the other which bytes.
    expect((written.source as Record<string, unknown>).resolvedSha).not.toBe(
      (written.source as Record<string, unknown>).contentDigest,
    );
  });

  it("a supplied row is NEVER presented as registry-attested", async () => {
    extensionRegistry.register(makeHandler("skill"));
    await extensionRegistry.install("skill", localRef(), actor);

    const source = installExtensionManifest.mock.calls[0]![0].source as Record<string, unknown>;
    expect(source.type).not.toBe("verdaccio");
    expect(source.integrity).toBeUndefined();
    expect(source.registryUrl).toBeUndefined();
    expect(JSON.stringify(source)).not.toContain("dispatcher-install");
  });

  it("REGRESSION: a registry install still writes the placeholder verdaccio row", async () => {
    extensionRegistry.register(makeHandler("skill"));
    await extensionRegistry.install("skill", ref({}), actor);

    const source = installExtensionManifest.mock.calls[0]![0].source as Record<string, unknown>;
    expect(source.type).toBe("verdaccio");
    expect(source.integrity).toBe("dispatcher-install");
  });
});

describe("the carve-out is decided by DECLARED provenance, not by the package NAME", () => {
  it("a SCOPED supplied ref gets a row and the pipeline — the name no longer decides", async () => {
    extensionRegistry.register(makeHandler("skill"));
    await extensionRegistry.install("skill", localRef({ packageName: "@acme/scoped-skill" }), actor);

    expect(installExtensionManifest).toHaveBeenCalledTimes(1);
    expect(fireExtensionActivate).toHaveBeenCalled();
    expect(installExtensionManifest.mock.calls[0]![0].source).toMatchObject({ type: "local" });
  });

  it("a VERSIONED supplied ref gets a row and the pipeline — a version is not a source", async () => {
    extensionRegistry.register(makeHandler("skill"));
    await extensionRegistry.install(
      "skill",
      localRef({ packageName: "owner/repo", version: "1.2.3" }),
      actor,
    );

    expect(installExtensionManifest).toHaveBeenCalledTimes(1);
    expect(installExtensionManifest.mock.calls[0]![0].source).toMatchObject({ type: "local" });
  });

  it("REGRESSION: a ref that declares NOTHING and looks handler-owned still gets no row", async () => {
    extensionRegistry.register(makeHandler("skill"));
    // Bare `owner/repo`, no version, no declared provenance — the legacy
    // github/local skill carve-out, unchanged.
    await extensionRegistry.install(
      "skill",
      ref({ packageName: "owner/repo", version: undefined }),
      actor,
    );

    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(fireExtensionActivate).not.toHaveBeenCalled();
  });

  it("REGRESSION: a supplied ref with an INCOMPLETE declaration falls back, never widens", async () => {
    extensionRegistry.register(makeHandler("skill"));
    // No content digest: there is nothing for the supplied entry to verify, so
    // the ref must NOT be promoted onto the supplied road on the strength of an
    // unverifiable claim.
    await extensionRegistry.install(
      "skill",
      ref({
        packageName: "owner/repo",
        version: undefined,
        // Deliberately incomplete — the type says a content digest is required,
        // and this asserts the RUNTIME check that stands behind that type when a
        // row or a wire payload arrives without one.
        provenance: { type: "local", path: "snapshots/x.tgz" } as never,
      }),
      actor,
    );

    expect(installExtensionManifest).not.toHaveBeenCalled();
  });
});


// cinatra#3693: the supplied package's resolved version is independent of its
// local/github provenance and the install target's audience/row ownership.
describe("resolved supplied versions", () => {
  it.each(["local", "git"] as const)("retains the resolved %s agent version", async (type) => {
    extensionRegistry.register(makeHandler("agent"));
    const provenance = type === "local"
      ? { type, path: "snapshots/agent.tgz", contentDigest: DIGEST }
      : { type, host: "git.example.test", repo: "acme/agent", ref: "v0.2.0", resolvedSha: SHA, contentDigest: DIGEST };
    await extensionRegistry.install("agent", ref({ version: "0.2.0", provenance }), actor);

    const written = installExtensionManifest.mock.calls[0]![0];
    expect(written.version).toBe("0.2.0");
    expect(rows[0]?.version).toBe("0.2.0");
    expect(written.source).toMatchObject({ type, contentDigest: DIGEST });
    expect(written.source).not.toHaveProperty("registryUrl");
    expect(fireExtensionActivate.mock.calls[0]?.[2]).toBe("0.2.0");
  });

  it("preserves a versionless supplied reference's existing storage floor", async () => {
    extensionRegistry.register(makeHandler("agent"));
    await extensionRegistry.install("agent", localRef({ version: undefined }), actor);

    const written = installExtensionManifest.mock.calls[0]![0];
    expect(written.version).toBeUndefined();
    expect(written.source).toMatchObject({ type: "local", contentDigest: DIGEST });
    expect(rows[0]?.version).toBe("0.0.0");
  });

  it("keeps registry version and provenance unchanged", async () => {
    extensionRegistry.register(makeHandler("agent"));
    await extensionRegistry.install("agent", ref({ version: "0.2.0" }), actor);

    expect(rows[0]?.version).toBe("0.2.0");
    expect(rows[0]?.source).toMatchObject({ type: "verdaccio", version: "0.2.0", integrity: "dispatcher-install" });
  });

  it("keeps the platform install while a project audience gets its organization anchor", async () => {
    extensionRegistry.register(makeHandler("agent"));
    const packageName = "@acme/project-agent";
    const platform: Row = {
      id: "existing-platform-agent", packageName, status: "active",
      ownerLevel: "platform", ownerId: "__platform__", organizationId: null,
      version: "0.2.0", source: { type: "local", path: "bundled/agent", contentDigest: DIGEST },
    };
    rows.push({ ...platform });
    const contract = resolveInstallAccessTargetContract({ level: "project", id: "project-1" }, "org-1");
    expect(contract.rowOwnership).toEqual({ ownerLevel: "organization", ownerId: "org-1", organizationId: "org-1" });
    expect(contract.policy).toEqual({
      runListVisibility: ["project:project-1"], runDataVisibility: ["project:project-1"],
      runExecuteVisibility: ["project:project-1"], allowRunSharing: false,
    });

    await extensionRegistry.install("agent", localRef({ packageName, version: "0.2.0" }), actor, { rowOwnership: contract.rowOwnership });

    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === platform.id)).toEqual(platform);
    expect(rows.find((row) => row.organizationId === "org-1")).toMatchObject({
      packageName, ownerLevel: "organization", ownerId: "org-1", version: "0.2.0",
      source: { type: "local", contentDigest: DIGEST },
    });
    expect(installExtensionManifest).toHaveBeenCalledTimes(1);
  });
});

// An upload whose install failed leaves an archived row. The corrected package,
// uploaded under the same name, has to be what the next install reads.
describe("an upload over an archived row of the same package", () => {
  const NEW_DIGEST = "c".repeat(64);
  const archived = (): Row => ({
    id: "iext_archived",
    packageName: "@acme/thing-agent",
    status: "archived",
    ownerLevel: "organization",
    ownerId: "org-1",
    organizationId: "org-1",
    version: "0.1.0",
    source: { type: "local", path: "snapshots/old.tgz", contentDigest: DIGEST, activeDigest: "old" },
    dependencies: [],
  });
  const corrected = (version: string) =>
    ref({
      packageName: "@acme/thing-agent",
      version,
      provenance: { type: "local", path: "snapshots/new.tgz", contentDigest: NEW_DIGEST },
    });
  /** The host's hook reads the bytes the row names, so the row is what counts. */
  let readByTheHook: unknown[];
  const hookAnswers = (finalized: boolean) =>
    fireExtensionActivate.mockImplementation(async () => {
      readByTheHook.push(rows.map((r) => [r.status, r.version, r.source?.path, r.source?.contentDigest]));
      return { finalized, activated: false };
    });

  beforeEach(() => {
    readByTheHook = [];
    rows = [archived()];
  });

  it.each(["0.1.0", "0.1.1"])("installs the new file (version %s), not the old one", async (version) => {
    hookAnswers(true);
    extensionRegistry.register(makeHandler("agent"));

    await extensionRegistry.install("agent", corrected(version), actor);

    const taken = ["active", version, "snapshots/new.tgz", NEW_DIGEST];
    expect(readByTheHook).toEqual([[taken]]);
    expect(rows.map((r) => [r.id, r.status, r.version])).toEqual([["iext_archived", "active", version]]);
  });

  it("puts the archived row back as it was when the new file is refused", async () => {
    hookAnswers(false);
    extensionRegistry.register(makeHandler("agent"));

    await expect(extensionRegistry.install("agent", corrected("0.1.1"), actor)).rejects.toThrow(
      /did not finalize/,
    );

    expect(rows).toEqual([archived()]);
  });

  it("puts the archived row back as it was when the new file cannot be registered", async () => {
    hookAnswers(true);
    const handler = makeHandler("agent");
    vi.mocked(handler.install).mockRejectedValueOnce(new Error("no owner"));
    extensionRegistry.register(handler);

    await expect(extensionRegistry.install("agent", corrected("0.1.1"), actor)).rejects.toThrow("no owner");

    expect(rows).toEqual([archived()]);
  });
});

// The registry road reactivates the archived row too, so it owes the same undo.
describe("a registry install over an archived row of the same package", () => {
  const PACKAGE = "@acme/thing";
  const archived = (): Row => ({
    id: "iext_archived",
    packageName: PACKAGE,
    status: "archived",
    ownerLevel: "organization",
    ownerId: "org-1",
    organizationId: "org-1",
    version: "1.0.0",
    source: { type: "verdaccio", packageName: PACKAGE, version: "1.0.0", integrity: "sha512-old", activeDigest: "old" },
    dependencies: [{ packageName: "@acme/old-dep" }],
  });
  const newer = ref({ packageName: PACKAGE, version: "2.0.0" });
  /** The host's pipeline: records the new version on the row, then answers. */
  const pipelineAnswers = (answer: Record<string, unknown>) =>
    fireExtensionActivate.mockImplementation(async (_pkg: string, _org: string | null, version: string) => {
      statusInThePipeline.push(rows[0]?.status);
      if (answer.finalized === true) {
        replaceRow("iext_archived", null, {
          version,
          source: { ...archived().source, version, integrity: "sha512-new", activeDigest: "new" },
          dependencies: [],
        });
      }
      return answer;
    });

  /** The row's status each time the pipeline ran. */
  let statusInThePipeline: unknown[];

  beforeEach(() => {
    statusInThePipeline = [];
    rows = [archived()];
  });

  const failures = [
    ["agent", "the pipeline refuses it", { finalized: false, activated: false, reason: "bad file" },
      /did not finalize the store install pipeline \(bad file\)/],
    ["connector", "the pipeline refuses it", { finalized: false, activated: false, reason: "bad file" },
      /did not finalize the real-integrity pipeline \(bad file\)/],
    ["agent", "no pipeline is wired", { activated: false, reason: "not wired" },
      /could not run the store install pipeline \(not wired\)/],
    ["connector", "no pipeline is wired", { activated: false, reason: "not wired" },
      /could not hot-activate in-process \(not wired\)/],
    ["connector", "it does not start", { finalized: true, activated: false, reason: "no start" },
      /committed but could not activate[^]*no start/],
    ["connector", "the update is rolled back",
      { finalized: true, activated: false, rolledBack: true, rollbackComplete: true, reason: "went back" },
      /did NOT take[^]*went back/],
  ] as const;

  it.each(failures)("puts the row of an archived %s back as it was when %s", async (kind, _when, answer, says) => {
    pipelineAnswers(answer);
    extensionRegistry.register(makeHandler(kind));

    const outcome = await extensionRegistry.install(kind, newer, actor).catch((err: Error) => err);

    expect(statusInThePipeline).toEqual(["active"]);
    expect(String(outcome)).toMatch(says);
    expect(rows).toEqual([archived()]);
    expect(String(outcome)).not.toContain("remains active");
    expect(String(outcome)).not.toContain("placeholder");
  });

  it.each([
    ["agent", "install"],
    ["agent", "update"],
    ["connector", "install"],
    ["connector", "update"],
  ] as const)("does not report the %s as done when its record cannot be made live on %s", async (kind, op) => {
    pipelineAnswers({ finalized: true, activated: true });
    const { transitionExtensionLifecycle } = await import("../lifecycle-primitive");
    vi.mocked(transitionExtensionLifecycle).mockRejectedValueOnce(new Error("the database did not answer"));
    const handler = makeHandler(kind);
    extensionRegistry.register(handler);

    const outcome = await extensionRegistry[op](kind, newer, actor).then(() => "done", (err: Error) => err.message);

    expect(outcome).toContain("the database did not answer");
    expect(statusInThePipeline).toEqual([]);
    expect(handler[op]).not.toHaveBeenCalled();
    expect(rows).toEqual([archived()]);
  });

  it("puts back the record it took over when the next one cannot be made live", async () => {
    const second = { ...archived(), id: "iext_second", version: "0.9.0" };
    rows = [archived(), second];
    pipelineAnswers({ finalized: true, activated: true });
    const { transitionExtensionLifecycle } = await import("../lifecycle-primitive");
    vi.mocked(transitionExtensionLifecycle)
      .mockImplementationOnce(async (id: string) => replaceRow(id, "active", {}) as never)
      .mockRejectedValueOnce(new Error("the database did not answer"));
    extensionRegistry.register(makeHandler("agent"));

    const outcome = await extensionRegistry.install("agent", newer, actor).then(() => "done", (err: Error) => err.message);

    expect(outcome).toContain("the database did not answer");
    expect(rows).toEqual([archived(), second]);
  });

  it("puts back a copy that came back when the main record is refused", async () => {
    const copy = { ...archived(), id: "iext_copy", version: "0.9.0", isDefault: false };
    rows = [copy, archived()];
    const { transitionExtensionLifecycle, LifecycleTransitionError } = await import("../lifecycle-primitive");
    vi.mocked(transitionExtensionLifecycle)
      .mockImplementationOnce(async (id: string) => replaceRow(id, "active", {}) as never)
      .mockRejectedValueOnce(new LifecycleTransitionError("ILLEGAL_TRANSITION", "the transition is refused"));
    const handler = makeHandler("agent");
    extensionRegistry.register(handler);

    const outcome = await extensionRegistry.install("agent", newer, actor).then(() => "done", (err: Error) => err.message);

    expect(outcome).toContain("its main version is archived and could not be brought back");
    expect(handler.install).not.toHaveBeenCalled();
    expect(rows).toEqual([copy, archived()]);
  });

  it("goes on with the main record when a copy is refused", async () => {
    const copy = { ...archived(), id: "iext_copy", version: "0.9.0", isDefault: false };
    rows = [archived(), copy];
    pipelineAnswers({ finalized: true, activated: true });
    const { transitionExtensionLifecycle, LifecycleTransitionError } = await import("../lifecycle-primitive");
    vi.mocked(transitionExtensionLifecycle)
      .mockImplementationOnce(async (id: string) => replaceRow(id, "active", {}) as never)
      .mockRejectedValueOnce(new LifecycleTransitionError("ILLEGAL_TRANSITION", "the transition is refused"));
    extensionRegistry.register(makeHandler("agent"));

    await extensionRegistry.install("agent", newer, actor);

    expect(rows).toMatchObject([{ id: "iext_archived", status: "active" }, copy]);
  });

  it("puts back the record it took over when the next one cannot be read", async () => {
    const second = { ...archived(), id: "iext_second", version: "0.9.0" };
    rows = [archived(), second];
    pipelineAnswers({ finalized: true, activated: true });
    const { prepareArchivedExtensionUndo } = await import("../lifecycle-primitive");
    vi.mocked(prepareArchivedExtensionUndo)
      .mockImplementationOnce(async (row) => async () => void replaceRow(row.id, "archived", row as never))
      .mockRejectedValueOnce(new Error("the database did not answer"));
    extensionRegistry.register(makeHandler("agent"));

    const outcome = await extensionRegistry.install("agent", newer, actor).then(() => "done", (err: Error) => err.message);

    expect(outcome).toContain("the database did not answer");
    expect(rows).toEqual([archived(), second]);
  });

  it("names both reasons when a record cannot be made live and the one before it cannot be archived again", async () => {
    rows = [archived(), { ...archived(), id: "iext_second", version: "0.9.0" }];
    undo.failsWith = new Error("store down");
    const { transitionExtensionLifecycle } = await import("../lifecycle-primitive");
    vi.mocked(transitionExtensionLifecycle)
      .mockImplementationOnce(async (id: string) => replaceRow(id, "active", {}) as never)
      .mockRejectedValueOnce(new Error("the database did not answer"));
    extensionRegistry.register(makeHandler("agent"));

    const outcome = await extensionRegistry.install("agent", newer, actor).then(() => "done", (err: Error) => err.message);

    expect(outcome).toMatch(/the database did not answer.*'iext_archived'.*could not be archived again \(store down\)/);
  });

  it("does not call the earlier record a placeholder to remove when it cannot be archived again", async () => {
    undo.failsWith = new Error("store down");
    pipelineAnswers({ finalized: false, activated: false, reason: "bad file" });
    extensionRegistry.register(makeHandler("agent"));

    const outcome = String(await extensionRegistry.install("agent", newer, actor).catch((err: Error) => err));

    expect(outcome).toMatch(/record 'iext_archived'.*could not be archived again \(store down\).*do not remove it/);
    expect(outcome).not.toContain("placeholder");
  });

  it.each([
    ["agent", "install"],
    ["agent", "update"],
    ["connector", "install"],
    ["connector", "update"],
  ] as const)("puts the row of an archived %s back as it was when its handler fails on %s", async (kind, op) => {
    pipelineAnswers({ finalized: true, activated: true });
    const handler = makeHandler(kind);
    const statusInTheHandler: unknown[] = [];
    vi.mocked(handler[op]).mockImplementationOnce(async () => {
      statusInTheHandler.push(rows[0]?.status);
      throw new Error("not registered");
    });
    extensionRegistry.register(handler);

    const outcome = await extensionRegistry[op](kind, newer, actor).catch((err: Error) => err);

    expect(statusInTheHandler).toEqual(["active"]);
    expect(rows).toEqual([archived()]);
    expect(String(outcome)).toContain("not registered");
  });
});

// cinatra#5567: the person confirmed that an uploaded package replaces the
// installed version of it. The old row names the installed bytes until the new
// ones are in, so every failure leaves the old version the installed one.
describe("an upload that replaces the installed version", () => {
  const NEW_DIGEST = "c".repeat(64);
  const PACKAGE = "@acme/thing-agent";
  const installed = (): Row & { kind: string } => ({
    id: "iext_live",
    packageName: PACKAGE,
    kind: "agent",
    status: "active",
    ownerLevel: "organization",
    ownerId: "org-1",
    organizationId: "org-1",
    version: "1.0.0",
    source: { type: "local", path: "snapshots/old.tgz", contentDigest: DIGEST, activeDigest: "old" },
    dependencies: [],
  });
  const uploaded = ref({
    packageName: PACKAGE,
    version: "1.1.0",
    provenance: { type: "local", path: "snapshots/new.tgz", contentDigest: NEW_DIGEST },
  });
  const replace = (kind = "agent", id = "iext_live") =>
    extensionRegistry.install(kind, uploaded, actor, {
      rowOwnership: { ownerLevel: "organization", ownerId: "org-1", organizationId: "org-1" },
      replaceInstalledRowId: id,
    } as never);
  /** What each run of the pipeline was asked to install, and what the row said then. */
  let asked: unknown[][];

  beforeEach(() => {
    asked = [];
    rows = [installed()];
    // The host's pipeline: installs the named bytes and records them on the row.
    fireExtensionActivate.mockImplementation(
      async (_pkg: string, _org: string | null, version: string, anchor?: { suppliedSource?: Row["source"] }) => {
        asked.push([version, anchor?.suppliedSource?.contentDigest, rows[0]?.version]);
        replaceRow("iext_live", null, { version, source: anchor?.suppliedSource ?? null });
        return { finalized: true, activated: false };
      },
    );
  });

  it("installs the uploaded bytes over the row, which names the old version until then", async () => {
    const handler = makeHandler("agent");
    extensionRegistry.register(handler);
    await replace();
    expect(asked).toEqual([["1.1.0", NEW_DIGEST, "1.0.0"]]);
    expect(rows.map((r) => [r.id, r.status, r.version])).toEqual([["iext_live", "active", "1.1.0"]]);
    expect(handler.install).toHaveBeenCalledTimes(1);
  });

  it("installs the old version's own bytes again when the new one cannot be registered", async () => {
    const handler = makeHandler("agent");
    vi.mocked(handler.install).mockRejectedValueOnce(new Error("bad flow"));
    extensionRegistry.register(handler);
    await expect(replace()).rejects.toThrow("bad flow");
    expect(asked).toEqual([
      ["1.1.0", NEW_DIGEST, "1.0.0"],
      ["1.0.0", DIGEST, "1.1.0"],
    ]);
    expect(rows).toEqual([installed()]);
    // The agent handler puts its own agent back; it is not asked a second time.
    expect(handler.install).toHaveBeenCalledTimes(1);
  });

  it("registers the old version of a skill package again", async () => {
    rows = [{ ...installed(), kind: "skill" } as Row];
    const handler = makeHandler("skill");
    vi.mocked(handler.install).mockRejectedValueOnce(new Error("bad skill"));
    extensionRegistry.register(handler);
    await expect(replace("skill")).rejects.toThrow("bad skill");
    expect(vi.mocked(handler.install).mock.calls.map(([r]) => r.version)).toEqual(["1.1.0", "1.0.0"]);
    expect(rows[0]).toMatchObject({ version: "1.0.0", source: { contentDigest: DIGEST } });
  });

  it("leaves the row alone when the new bytes are refused", async () => {
    fireExtensionActivate.mockResolvedValue({ finalized: false, activated: false, reason: "refused" });
    const handler = makeHandler("agent");
    extensionRegistry.register(handler);
    await expect(replace()).rejects.toThrow(/did not finalize.*left intact/);
    expect(rows).toEqual([installed()]);
    expect(handler.install).not.toHaveBeenCalled();
  });

  it("refuses when the installation the person was asked about is gone", async () => {
    extensionRegistry.register(makeHandler("agent"));
    await expect(replace("agent", "iext_other")).rejects.toThrow(/no longer there/);
    expect(fireExtensionActivate).not.toHaveBeenCalled();
    expect(rows).toEqual([installed()]);
  });
});
