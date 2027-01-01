// red-first-expect: Cannot find package '@/app/api/extensions/upload/route'
/**
 * AN UPLOAD OF ANOTHER VERSION OF AN INSTALLED EXTENSION (cinatra#5567), at the
 * upload screen's server action: what is asked, what is refused, what the answer
 * is bound to, and what the person is told when the new version fails.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const PKG = "@acme/thing-agent";
const OLD = "a".repeat(64);
const NEW = "b".repeat(64);

type Row = Record<string, unknown> & { version: string; status: string };
const state = vi.hoisted(() => ({
  rows: [] as unknown[],
  /** The install records of the dependencies. */
  dependencyRows: [] as Array<{ packageName: string }>,
  uploaded: { kind: "agent", version: "1.1.0" },
  unfinished: 0,
  countedWhere: [] as unknown[],
}));

vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(async () => ({ user: { id: "u1" }, session: { activeOrganizationId: "org-1" } })),
  isPlatformAdmin: vi.fn(() => true),
  getAuthSession: vi.fn(async () => ({ user: { id: "u1" }, session: { activeOrganizationId: "org-1" } })),
  buildCanDoOptsFromSession: vi.fn(async () => ({ orgRole: "org_admin" })),
}));
const authz = vi.hoisted(() => ({
  readActorRolesForInstall: vi.fn(() => ({})),
  assertTargetBelongsToActiveOrg: vi.fn(async () => ({ projectOwnership: null })),
  assertCanInstallAtTarget: vi.fn(async (_roles: unknown, _target: { level: string }) => undefined),
}));
vi.mock("../install-target-authz", () => authz);

const road = vi.hoisted(() => ({
  prepareSuppliedArchiveSnapshot: vi.fn(async () => ({ package: {} })),
  candidateFromPreparedArchive: vi.fn(),
  installSuppliedCandidate: vi.fn(async (_input: unknown) => undefined),
  prepareSuppliedRepositorySnapshot: vi.fn(),
}));
vi.mock("@/lib/supplied-package-install", () => road);

vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async () => [...state.rows]),
  readInstalledExtensionsByPackageNames: vi.fn(async (names: string[]) =>
    new Map(names.map((name) => [name, state.dependencyRows.filter((row) => row.packageName === name)]))),
  readInstalledExtensionByIdentity: vi.fn(async () => state.rows[0] ?? null),
}));
const access = vi.hoisted(() => ({ setExtensionInstallAccess: vi.fn(async () => undefined) }));
vi.mock("@cinatra-ai/extensions/install-access-contract", () => access);
vi.mock("@cinatra-ai/extensions", () => ({ extensionRegistry: { uninstall: vi.fn() } }));

/** Runs what another person did while this upload waited for the install lock. */
const whileWaiting = vi.hoisted(() => ({ run: () => {} }));
vi.mock("../materialize-agent-package", () => ({
  withInstallLock: (_pkg: string, fn: () => Promise<unknown>) => {
    whileWaiting.run();
    return fn();
  },
}));
vi.mock("../store", () => ({
  readAgentTemplateByPackageName: vi.fn(async () => ({ id: "tpl-1" })),
  readInstalledAgentTemplates: vi.fn(async () => []),
}));
vi.mock("../db", () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: async (w: unknown) => {
            state.countedWhere.push(w);
            return [{ count: state.unfinished }];
          },
        }),
      }),
    }),
  },
}));

import { installThroughRoute } from "./upload-route-harness";

const installed = (over: Record<string, unknown> = {}): Row => ({
  id: "iext-1",
  packageName: PKG,
  kind: "agent",
  status: "active",
  version: "1.0.0",
  ownerLevel: "workspace",
  ownerId: "workspace",
  organizationId: null,
  source: { type: "local", path: "old.tgz", contentDigest: OLD },
  ...over,
});
const upload = (
  replace?: { installedVersion: string; contentDigest: string },
  level: "workspace" | "organization" = "workspace",
) =>
  installThroughRoute({
    zipBase64: Buffer.from("zip").toString("base64"),
    accessTarget: { level, id: "org-1" },
    ...(replace ? { replace } : {}),
  } as never);
const yes = { installedVersion: "1.0.0", contentDigest: NEW };
const question = { installedVersion: "1.0.0", uploadedVersion: "1.1.0", contentDigest: NEW };

beforeEach(() => {
  vi.clearAllMocks();
  state.rows = [installed()];
  state.uploaded = { kind: "agent", version: "1.1.0" };
  state.unfinished = 0;
  state.dependencyRows = [];
  state.countedWhere = [];
  whileWaiting.run = () => {};
  road.installSuppliedCandidate.mockImplementation(async () => undefined);
  road.candidateFromPreparedArchive.mockImplementation(() => ({
    ...state.uploaded,
    packageName: PKG,
    provenance: { type: "local", path: "new.tgz", contentDigest: NEW },
    validatorRan: true,
  }));
});

const nothingWasInstalled = () => {
  expect(road.installSuppliedCandidate).not.toHaveBeenCalled();
  expect(access.setExtensionInstallAccess).not.toHaveBeenCalled();
};

describe("the question", () => {
  // red-first-expect: to match object
  it.each(["agent", "skill", "connector", "artifact"])(
    "is asked before anything is installed (%s)",
    async (kind) => {
      state.uploaded = { kind, version: "1.1.0" };
      state.rows = [installed({ kind })];
      expect(await upload()).toMatchObject({ ok: false, stage: "replace", question });
      nothingWasInstalled();
    },
  );

  // red-first-expect: to match object
  it("is asked again when the installed version changed since", async () => {
    state.rows = [installed({ version: "1.0.5" })];
    expect(await upload(yes)).toMatchObject({
      ok: false,
      stage: "replace",
      question: { ...question, installedVersion: "1.0.5" },
    });
    nothingWasInstalled();
  });

  // red-first-expect: to match object
  it("is asked again when the answer was given for another file", async () => {
    expect(await upload({ ...yes, contentDigest: OLD })).toMatchObject({ ok: false, stage: "replace", question });
    nothingWasInstalled();
  });

  // red-first-expect: to match object
  it("is asked again when another install came first while this one waited", async () => {
    whileWaiting.run = () => {
      state.rows = [installed({ version: "1.0.5" })];
    };
    expect(await upload(yes)).toMatchObject({
      ok: false,
      stage: "replace",
      question: { ...question, installedVersion: "1.0.5" },
    });
    nothingWasInstalled();
  });

  // red-first-pin: is not asked for the same version
  // red-first-pin: is not asked for a first install
  // red-first-pin: is not asked for the version inside the image
  it.each([
    ["the same version", [installed({ version: "1.1.0" })]],
    ["a first install", []],
    ["the version inside the image", [installed({ source: { type: "bundled", packageName: PKG, version: "1.0.0" } })]],
  ])("is not asked for %s", async (_name, rows) => {
    state.rows = rows;
    road.installSuppliedCandidate.mockImplementation(async () => {
      state.rows = [installed({ version: "1.1.0" })];
    });
    expect(await upload()).toMatchObject({ ok: true, version: "1.1.0" });
    expect(road.installSuppliedCandidate.mock.calls[0]?.[0]).not.toHaveProperty("replaceInstalledRowId");
  });
});

describe("the replacement", () => {
  // red-first-expect: to match object
  it("goes over the installed row, at its own scope, and leaves its access alone", async () => {
    const result = await upload(yes, "organization");
    expect(result).toMatchObject({ ok: true, version: "1.1.0", replacedVersion: "1.0.0" });
    expect(road.installSuppliedCandidate.mock.calls[0]?.[0]).toMatchObject({
      replaceInstalledRowId: "iext-1",
      rowOwnership: { ownerLevel: "workspace", organizationId: null },
    });
    expect(access.setExtensionInstallAccess).not.toHaveBeenCalled();
  });

  it("names what the new version declares, for the scope of the installed one (cinatra#7014)", async () => {
    const peer = (packageName: string) => ({
      packageName, kind: "connector", edgeType: "peer", requirement: "required", versionConstraint: { kind: "semver-range", range: "^1.0.0" },
    });
    state.rows = [installed({ dependencies: [peer("@acme/old-connector")] })];
    const packageJson = JSON.stringify({ name: PKG, version: "1.1.0", cinatra: { kind: "agent", dependencies: [peer("@acme/new-connector")] } });
    road.prepareSuppliedArchiveSnapshot.mockResolvedValueOnce({ package: { packageJson } });
    road.installSuppliedCandidate.mockImplementationOnce(async () => {
      state.rows = [installed({ version: "1.1.0", dependencies: [peer("@acme/new-connector")] })];
      return undefined;
    });
    // The organization on the screen has it, the workspace, where the package stands, does not.
    state.dependencyRows = [{ id: "iext-9", packageName: "@acme/new-connector", status: "active", isDefault: true, ownerLevel: "organization", organizationId: "org-1" } as never];
    const result = await upload(yes, "organization");
    expect(result).toMatchObject({ ok: true, version: "1.1.0", replacedVersion: "1.0.0" });
    expect(result.ok && result.notInstalledDependencies).toEqual([
      { packageName: "@acme/new-connector", kind: "connector", edgeType: "peer", requirement: "required", version: "^1.0.0" },
    ]);
  });

  // red-first-expect: expected true to be false
  it("needs the right to install at the installed version's scope", async () => {
    authz.assertCanInstallAtTarget.mockImplementation(async (_roles, target) => {
      if (target.level === "workspace") throw new Error("not allowed for the workspace");
    });
    try {
      const result = await upload(yes, "organization");
      expect(result.ok).toBe(false);
      expect(result).toMatchObject({ error: "not allowed for the workspace" });
      nothingWasInstalled();
    } finally {
      authz.assertCanInstallAtTarget.mockImplementation(async () => undefined);
    }
  });

  // red-first-expect: to match object
  it("says that the old version stays when the new one fails", async () => {
    road.installSuppliedCandidate.mockRejectedValueOnce(new Error("The flow file is not valid."));
    expect(await upload(yes)).toMatchObject({
      ok: false,
      error: `${PKG} 1.1.0 could not be installed, so version 1.0.0 stays installed. The flow file is not valid.`,
    });
    expect(access.setExtensionInstallAccess).not.toHaveBeenCalled();
  });

  // red-first-expect: to match object
  it("never claims the old version stays when its row says otherwise", async () => {
    road.installSuppliedCandidate.mockImplementationOnce(async () => {
      state.rows = [installed({ version: "1.1.0" })];
      throw new Error("The put-back failed.");
    });
    expect(await upload(yes)).toMatchObject({
      ok: false,
      error: expect.stringContaining("version 1.0.0 could not be put back completely"),
    });
  });
});

describe("what is refused instead of asked", () => {
  const refusal = async (pattern: RegExp, replace?: typeof yes) => {
    const result = await upload(replace);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(pattern) });
    expect(result).not.toHaveProperty("stage");
    nothingWasInstalled();
  };

  // red-first-expect: to match object
  it("an older version", async () => {
    state.rows = [installed({ version: "2.0.0" })];
    await refusal(/2\.0\.0 is installed and is newer than 1\.1\.0.*Uninstall 2\.0\.0 first/);
  });

  // red-first-expect: to match object
  it("an extension that was not installed from an uploaded package", async () => {
    state.rows = [installed({ source: { type: "verdaccio", packageName: PKG, version: "1.0.0" } })];
    await refusal(/was not installed from an uploaded package/);
  });

  // red-first-expect: to match object
  it("a package of another kind under the same name", async () => {
    state.rows = [installed({ kind: "skill" })];
    await refusal(/installed as another kind of extension/);
  });

  // red-first-expect: to match object
  it("an agent with runs that would be lost, even after the answer", async () => {
    state.unfinished = 2;
    await refusal(/^2 runs of @acme\/thing-agent are still working or waiting/, yes);
    expect(state.countedWhere).toHaveLength(1);
  });

  // red-first-expect: to match object
  it("a replacement whose old version is gone", async () => {
    state.rows = [];
    await refusal(/1\.0\.0 is no longer installed, so nothing was replaced/, yes);
  });
});

describe("the dependencies that a first upload did not bring (cinatra#7014)", () => {
  const upFirst = async (level: "workspace" | "organization") => {
    state.rows = [];
    const peer = (packageName: string, kind: string) => ({
      packageName, kind, edgeType: "peer", requirement: "required", versionConstraint: { kind: "semver-range", range: "^1.0.0" },
    });
    const dependencies = [peer("@acme/here-connector", "connector"), peer("@acme/helper-agent", "agent")];
    road.prepareSuppliedArchiveSnapshot.mockResolvedValueOnce({ package: { packageJson: JSON.stringify({ name: PKG, version: "1.1.0", cinatra: { kind: "agent", dependencies } }) } });
    state.dependencyRows = [{ id: "iext-9", packageName: "@acme/here-connector", status: "active", isDefault: true, ownerLevel: "organization", organizationId: "org-1" } as never];
    return upload(undefined, level);
  };

  it("are read for the organization it is installed for", async () => {
    const result = await upFirst("organization");
    expect(result).toMatchObject({ ok: true, notInstalledDependencies: [{ packageName: "@acme/helper-agent" }] });
    expect(result.ok && result.notInstalledDependencies).toHaveLength(1);
  });

  it("are not said to be missing for the workspace, where an agent can stand in an organization", async () => {
    const result = await upFirst("workspace");
    expect(result).toMatchObject({ ok: true, dependenciesNotRead: expect.stringContaining(PKG) });
    expect(result).not.toHaveProperty("notInstalledDependencies");
  });
});
