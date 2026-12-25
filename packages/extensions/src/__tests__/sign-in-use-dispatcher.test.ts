import { beforeEach, describe, expect, it, vi } from "vitest";

// Every removal road runs `assertNoLockedCanonicalRow`. A package that supplies a
// sign-in method stays while somebody could no longer sign in without it, also
// when a caller reaches the road directly (MCP, a hand-written request).

const countPeopleWhoOnlySignInThrough = vi.fn(async (_pkg: string) => 0);
vi.mock("@/lib/sign-in-use-host", () => ({
  countPeopleWhoOnlySignInThrough: (pkg: string) => countPeopleWhoOnlySignInThrough(pkg),
}));

// --- the minimum needed to import the dispatcher barrel DB-free --------------
vi.mock("@cinatra-ai/agents", () => ({
  readAgentTemplateByPackageName: vi.fn(),
  countRunsForTemplate: vi.fn(),
  readAgentTemplatesDependingOn: vi.fn(),
  withInstallLock: vi.fn((_name: string, fn: () => unknown) => fn()),
  removeReferencingRunRows: vi.fn(async () => ({
    agent_runs: 0,
    agent_versions: 0,
    agent_template_versions: 0,
    agent_registry_entries: 0,
    agent_forks: 0,
    runIds: [] as string[],
    runIdsTruncated: false,
  })),
}));
vi.mock("../audit-log", () => ({
  computeDanglingReferences: vi.fn(async () => ({})),
  writeExtensionLifecycleAuditEntry: vi.fn(async () => {}),
  writeExtensionLifecycleTransitionAudit: vi.fn(async () => {}),
}));
const readInstalledExtensionsByPackageName = vi.fn(async (_pkg: string) => [] as unknown[]);
vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageName: (pkg: string) => readInstalledExtensionsByPackageName(pkg),
  readInstalledExtensionById: vi.fn(async () => null),
  listInstalledExtensions: vi.fn(async () => []),
  readEffectiveStatusByPackageNames: vi.fn(async () => new Map()),
}));
vi.mock("../lifecycle-primitive", () => ({
  installExtensionManifest: vi.fn(async () => ({})),
  transitionExtensionLifecycle: vi.fn(async () => null),
  deleteNonFinalizedCanonicalRow: vi.fn(async () => {}),
}));
vi.mock("../activate-hook", () => ({
  fireExtensionActivate: vi.fn(async () => ({
    finalized: true,
    activated: false,
    reason: "metadata-only-kind",
  })),
}));

import { assertNoLockedCanonicalRow } from "../index";
import { classifyRemovalFailure } from "../removal-failure";

const SIGN_IN = "@acme/login-connector";
const REMOVALS = ["archive", "uninstall", "force_delete", "purge", "registry_remove"] as const;

beforeEach(() => {
  vi.clearAllMocks();
  readInstalledExtensionsByPackageName.mockResolvedValue([]);
  countPeopleWhoOnlySignInThrough.mockImplementation(async (pkg) => (pkg === SIGN_IN ? 3 : 0));
});

describe("a package that people need to sign in", () => {
  it.each(REMOVALS)("is not removed by `%s`", async (op) => {
    const refusal = await assertNoLockedCanonicalRow(SIGN_IN, op).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: "SIGN_IN_METHOD_IN_USE" });
    expect(classifyRemovalFailure(refusal)).toEqual({ ok: false, reason: "sign-in", people: 3 });
  });

  it("is not removed when the accounts cannot be read", async () => {
    countPeopleWhoOnlySignInThrough.mockRejectedValue(new Error("db down"));
    await expect(assertNoLockedCanonicalRow(SIGN_IN, "archive")).rejects.toThrow("db down");
  });

  it("is removed once everybody has a password", async () => {
    await expect(assertNoLockedCanonicalRow(SIGN_IN, "archive")).rejects.toThrow();
    countPeopleWhoOnlySignInThrough.mockResolvedValue(0);
    await expect(assertNoLockedCanonicalRow(SIGN_IN, "archive")).resolves.toBeUndefined();
  });
});
