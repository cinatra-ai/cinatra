import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A package that supplies a sign-in method stays while somebody could no longer
// sign in without it. Each removal road is called as its callers call it, and is
// refused before it changes anything.

const countPeopleWhoOnlySignInThrough = vi.fn(async (_pkg: string) => 0);
vi.mock("@/lib/sign-in-use-host", () => ({
  countPeopleWhoOnlySignInThrough: (pkg: string) => countPeopleWhoOnlySignInThrough(pkg),
}));

// --- the minimum needed to import the dispatcher barrel DB-free --------------
const changes = vi.hoisted(() => [] as string[]);
const changed = vi.hoisted(() => (what: string) => async () => void changes.push(what));
const whileWaitingForTheLock = vi.hoisted(() => ({ happens: () => {} }));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentTemplateByPackageName: vi.fn(),
  countRunsForTemplate: vi.fn(),
  readAgentTemplatesDependingOn: vi.fn(),
  withInstallLock: async (_name: string, fn: () => unknown) => {
    whileWaitingForTheLock.happens();
    return fn();
  },
  removeReferencingRunRows: changed("run rows"),
}));
vi.mock("../audit-log", () => ({
  computeDanglingReferences: vi.fn(async () => ({})),
  writeExtensionLifecycleAuditEntry: changed("audit entry"),
  writeExtensionLifecycleTransitionAudit: changed("transition audit"),
}));
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForServer: vi.fn(async () => ({ registryUrl: "", packageScope: "@acme", token: "t" })),
}));
vi.mock("@cinatra-ai/agents/verdaccio/client", () => ({
  deprecateAgentPackageVersion: changed("registry unpublish"),
  deleteAgentPackageVersion: changed("registry delete"),
  downloadAgentPackageTarball: vi.fn(async () => true),
}));
vi.mock("../quarantine", () => ({ quarantineExtensionBeforePurge: changed("quarantine") }));
const readInstalledExtensionsByPackageName = vi.fn(async (_pkg: string) => [] as unknown[]);
vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageName: (pkg: string) => readInstalledExtensionsByPackageName(pkg),
  readInstalledExtensionById: vi.fn(async () => null),
  listInstalledExtensions: vi.fn(async () => []),
  readEffectiveStatusByPackageNames: vi.fn(async () => new Map()),
}));
vi.mock("../lifecycle-primitive", () => ({
  installExtensionManifest: vi.fn(async () => ({})),
  transitionExtensionLifecycle: changed("row transition"),
  deleteNonFinalizedCanonicalRow: vi.fn(async () => {}),
}));
vi.mock("../activate-hook", () => ({
  fireExtensionActivate: vi.fn(async () => ({
    finalized: true,
    activated: false,
    reason: "metadata-only-kind",
  })),
}));

import type { Actor } from "@cinatra-ai/extension-types";
import { setExtensionCapabilityTeardownHook } from "../capability-teardown-hook";
import { setExtensionDataTeardownHook } from "../data-teardown-hook";
import { extensionRegistry } from "../index";
import { createExtensionsPrimitiveHandlers } from "../mcp/handlers";
import { purgeExtension, type PurgeDeps } from "../purge";
import { classifyRemovalFailure } from "../removal-failure";

const SIGN_IN = "@acme/login-connector";
const ref = { registryUrl: "", packageName: SIGN_IN, version: "1.0.0" };
const admin: Actor = {
  actorType: "human",
  userId: "u-admin",
  source: "ui",
  platformRole: "platform_admin",
};

const purgeDeps = {
  withLifecycleLock: (_pkg: string, fn: () => unknown) => fn(),
  loadVerdaccioConfig: async () => ({ registryUrl: "", packageScope: "@acme", token: "t" }),
  resolvePackageKind: async () => "connector",
  getAgentPackage: async () => null,
  listVersions: async () => ({ versions: ["1.0.0"], distTags: {} }),
  readTemplateByPackageName: async () => null,
  extensionDirPresent: () => false,
  readTemplatesDependingOn: async () => [],
  readTemplatesReferencingChild: async () => [],
  listOnDiskOasDependents: async () => [],
  dbPurgeAtomic: changed("purge"),
  strictDiskPurge: changed("disk purge"),
} as unknown as PurgeDeps;

const mcp = () => createExtensionsPrimitiveHandlers();
const REMOVALS: [string, () => Promise<unknown>][] = [
  ["archive", () => extensionRegistry.archive("connector", ref, admin)],
  ["uninstall", () => extensionRegistry.uninstall("connector", ref, admin)],
  ["force delete", () => extensionRegistry.forceDelete("connector", ref, admin)],
  ["purge", () => purgeExtension({ packageName: SIGN_IN, actor: admin }, purgeDeps)],
  [
    "registry unpublish",
    () => mcp().extensions_registry_unpublish({ packageName: SIGN_IN, packageVersion: "1.0.0" }, admin),
  ],
  [
    "registry delete",
    () =>
      mcp().extensions_registry_delete(
        { packageName: SIGN_IN, packageVersion: "1.0.0", confirmDestructive: true },
        admin,
      ),
  ],
];

const refusalOf = (removal: Promise<unknown>) =>
  removal.then(
    () => "not refused",
    (error: unknown) => error,
  );

beforeEach(() => {
  vi.clearAllMocks();
  changes.length = 0;
  whileWaitingForTheLock.happens = () => {};
  readInstalledExtensionsByPackageName.mockResolvedValue([
    {
      id: "iext-login",
      packageName: SIGN_IN,
      kind: "connector",
      status: "active",
      ownerLevel: "platform",
      ownerId: null,
      organizationId: null,
      dependencies: [],
      source: { type: "verdaccio", version: "1.0.0" },
    },
  ]);
  countPeopleWhoOnlySignInThrough.mockImplementation(async (pkg) => (pkg === SIGN_IN ? 3 : 0));
  extensionRegistry._resetForTesting();
  extensionRegistry.register({
    typeId: "connector",
    install: changed("install"),
    update: changed("update"),
    uninstall: changed("uninstall"),
    archive: changed("archive"),
    restore: changed("restore"),
  });
  setExtensionCapabilityTeardownHook(() => void changes.push("capability teardown"));
  setExtensionDataTeardownHook(() => void changes.push("data teardown"));
});
afterEach(() => {
  setExtensionCapabilityTeardownHook(null);
  setExtensionDataTeardownHook(null);
});

describe("a package that people need to sign in", () => {
  it.each(REMOVALS)("%s is refused, and nothing is changed", async (_name, remove) => {
    const refusal = await refusalOf(remove());
    expect(refusal).toMatchObject({ code: "SIGN_IN_METHOD_IN_USE" });
    expect(classifyRemovalFailure(refusal)).toEqual({ ok: false, reason: "sign-in", people: 3 });
    expect(changes).toEqual([]);
  });

  it.each(REMOVALS)("%s is refused when the accounts cannot be read", async (_name, remove) => {
    countPeopleWhoOnlySignInThrough.mockRejectedValue(new Error("db down"));
    expect(await refusalOf(remove())).toMatchObject({ message: "db down" });
    expect(changes).toEqual([]);
  });

  // The other package with the same method goes while this removal waits.
  it.each(REMOVALS.slice(0, 3))("%s asks again under the lock", async (_name, remove) => {
    countPeopleWhoOnlySignInThrough.mockResolvedValue(0);
    whileWaitingForTheLock.happens = () => countPeopleWhoOnlySignInThrough.mockResolvedValue(3);
    expect(await refusalOf(remove())).toMatchObject({ code: "SIGN_IN_METHOD_IN_USE" });
    expect(changes).toEqual([]);
  });

  it("is removed once everybody has a password", async () => {
    countPeopleWhoOnlySignInThrough.mockResolvedValue(0);
    expect(await refusalOf(extensionRegistry.archive("connector", ref, admin))).toBe("not refused");
    expect(changes).toContain("row transition");
  });
});
