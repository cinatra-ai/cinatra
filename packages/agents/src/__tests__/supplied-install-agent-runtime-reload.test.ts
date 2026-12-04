/**
 * AN AGENT INSTALLED THROUGH THE UPLOAD EXTENSION SCREEN IS LOADED BY THE FLOW
 * RUNTIME (cinatra#5461).
 *
 * The defect this file pins: the upload road wrote the agent's files into the
 * runtime's mount, but the agent handler installs a supplied package root-only
 * and leaves the runtime reload to the batch saga, which this road does not
 * run. No reload request reached the runtime, so the agent was not mounted.
 *
 * What is measured here, on the road's server boundary:
 *
 *   - a successful supplied install of an AGENT asks the runtime to reload
 *     exactly once, on the file road and on the repository road alike, and
 *     for an update over a row that was already live too;
 *   - an update whose access write fails keeps the new bytes installed, so it
 *     asks for the reload too, and its answer is unchanged;
 *   - a supplied install of another kind does not ask for a reload (the batch
 *     saga reloads only when an agent was installed);
 *   - a reload that cannot be delivered, that throws, or that is delivered but
 *     reports THIS agent as failed does not fail the completed install: the
 *     install answers ok with a warning carrying the reason; a failure of
 *     ANOTHER agent in the report gives no warning;
 *   - the verdict reads the runtime, never this install's row: an install
 *     re-anchored to a new row, for an agent the runtime already serves, gives
 *     no warning when the report says `changed` or names nothing for it and
 *     the agent's card answers; a package the report names nowhere and whose
 *     card is not served gives the warning;
 *   - a fresh install whose access write fails and that IS rolled back (the
 *     canonical row is gone afterwards) never asks for a reload; one whose
 *     rollback FAILS keeps its bytes installed and does ask for it.
 *
 * The reload client is mocked as `agent-source-publish-detail-path-and-freeze`
 * mocks it; the rest of the module boundary is the one
 * `supplied-install-registers-agent-template.test.ts` installs.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// THE RUNTIME MOUNT AS REAL FILES. The road decides "rolled back" by the
// agent's folder under the mount; the folder lives in a temporary directory,
// reached through the one root the mount path is built from.
const dataRoot = vi.hoisted(() => ({ dir: "" }));
vi.mock("@/lib/extension-data-root", () => ({
  resolveExtensionDataRoot: () => dataRoot.dir,
}));

const session = vi.hoisted(() => ({
  user: { id: "u1" },
  session: { activeOrganizationId: "org-1" },
}));
const authState = vi.hoisted(() => ({
  requireAdminSession: vi.fn(async () => session),
  buildCanDoOptsFromSession: vi.fn(async () => ({ orgRole: "org_admin" })),
}));
vi.mock("@/lib/auth-session", () => authState);

const authz = vi.hoisted(() => ({
  readActorRolesForInstall: vi.fn(() => ({ principalId: "u1", organizationId: "org-1" })),
  assertTargetBelongsToActiveOrg: vi.fn(async () => ({ projectOwnership: null })),
  assertCanInstallAtTarget: vi.fn(async () => undefined),
}));
vi.mock("../install-target-authz", () => authz);

const PACK = "@acme-agents/list-organizer-agent";
const PACK_VERSION = "0.2.0";

function preparedOf(kind: "agent" | "artifact", packageName: string) {
  return {
    package: {
      kind,
      packageName,
      version: PACK_VERSION,
      contentDigest: "a".repeat(64),
      provenance: { type: "local", path: "x.tgz", contentDigest: "a".repeat(64) },
    },
    tarball: new Uint8Array([1]),
    provenance: { type: "local", path: "x.tgz", contentDigest: "a".repeat(64) },
    validatorRan: true,
  };
}

const road = vi.hoisted(() => ({
  prepareSuppliedArchiveSnapshot: vi.fn(),
  candidateFromPreparedArchive: vi.fn(
    (prepared: { package: Record<string, unknown>; provenance: unknown; validatorRan: boolean }) => ({
      kind: prepared.package.kind,
      packageName: prepared.package.packageName,
      version: prepared.package.version,
      provenance: prepared.provenance,
      validatorRan: prepared.validatorRan,
    }),
  ),
  installSuppliedCandidate: vi.fn(async () => undefined),
  prepareSuppliedRepositoryArchiveSnapshot: vi.fn(),
  previewSuppliedRepositoryArchive: vi.fn(),
}));
vi.mock("@/lib/supplied-package-install", () => road);

const canonical = vi.hoisted(() => ({
  readInstalledExtensionByIdentity: vi.fn(async () => null as Record<string, unknown> | null),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionByIdentity: (...a: unknown[]) =>
    canonical.readInstalledExtensionByIdentity(...(a as [])),
}));

const access = vi.hoisted(() => ({
  setExtensionInstallAccess: vi.fn(async () => undefined),
}));
vi.mock("@cinatra-ai/extensions/install-access-contract", () => access);

const registry = vi.hoisted(() => ({
  extensionRegistry: { uninstall: vi.fn(async () => undefined) },
}));
vi.mock("@cinatra-ai/extensions", () => registry);

// The lifecycle lock, recording whether it is held: the reload must run while
// it is (it rescans every agent folder, another upload's included).
const lock = vi.hoisted(() => ({ held: false }));
vi.mock("../materialize-agent-package", () => ({
  withInstallLock: async (_pkg: string, fn: () => Promise<unknown>) => {
    lock.held = true;
    try {
      return await fn();
    } finally {
      lock.held = false;
    }
  },
}));

const store = vi.hoisted(() => ({
  readAgentTemplateByPackageName: vi.fn(async () => ({ id: "tpl-curator" }) as { id: string } | null),
  readInstalledAgentTemplates: vi.fn(async () => [
    {
      id: "tpl-curator",
      packageName: "@acme-agents/list-organizer-agent",
      hitlRequired: true,
      hitlScreens: ["review"],
      gatedSteps: null,
      agentDependencies: null,
      sourceType: "internal",
    },
  ]),
}));
vi.mock("../store", () => store);

// THE RUNTIME RELOAD — the call this road was missing.
const { mockTriggerWayflowReload } = vi.hoisted(() => ({
  mockTriggerWayflowReload: vi.fn(),
}));
vi.mock("../wayflow-reload-client", () => ({
  triggerWayflowReload: mockTriggerWayflowReload,
}));

// The agent's own card is read over HTTP when the report names nothing for the
// package. Only `fetch` is replaced: every module that could send a second
// reload runs as it is, and every reload goes through the mocked client above.
const mockFetch = vi.fn();

import {
  installSuppliedArchiveAction,
  installSuppliedRepositoryAction,
} from "../supplied-install-actions";

const ZIP = Buffer.from("zip").toString("base64");
const TARGET = { level: "workspace", id: "org-1" } as const;
const REPO_URL = "https://github.com/acme-agents/list-organizer-agent";
const PIN = { resolvedSha: "e".repeat(40), contentDigest: "a".repeat(64) };

const RELOADED = {
  ok: true,
  report: {
    // The runtime labels a mount `<vendor>/<slug>`: the package name without `@`.
    added: ["acme-agents/list-organizer-agent"],
    changed: [],
    removed: [],
    failed: [],
    agents: 1,
    last_reload_at: "2026-12-04T00:00:00+00:00",
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  road.prepareSuppliedArchiveSnapshot.mockResolvedValue(preparedOf("agent", PACK) as never);
  road.prepareSuppliedRepositoryArchiveSnapshot.mockResolvedValue({
    kind: "agent",
    packageName: PACK,
    version: PACK_VERSION,
    provenance: { type: "github", contentDigest: "a".repeat(64) },
    validatorRan: true,
  } as never);
  road.installSuppliedCandidate.mockResolvedValue(undefined as never);
  registry.extensionRegistry.uninstall.mockResolvedValue(undefined as never);
  // Nothing was live before this install, then the install's own row.
  canonical.readInstalledExtensionByIdentity
    .mockResolvedValueOnce(null as never)
    .mockResolvedValue({ id: "iext-1", kind: "agent", status: "active" } as never);
  access.setExtensionInstallAccess.mockResolvedValue(undefined as never);
  store.readAgentTemplateByPackageName.mockResolvedValue({ id: "tpl-curator" } as never);
  mockTriggerWayflowReload.mockResolvedValue(RELOADED);
  mockFetch.mockReset();
  mockFetch.mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", mockFetch);
  process.env.WAYFLOW_BASE_URL = "http://runtime.test";
  dataRoot.dir = mkdtempSync(join(tmpdir(), "supplied-reload-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.WAYFLOW_BASE_URL;
  const vendorDir = join(dataRoot.dir, ".agent-mount", "acme-agents");
  if (existsSync(vendorDir)) chmodSync(vendorDir, 0o755);
  rmSync(dataRoot.dir, { recursive: true, force: true });
});

/** The agent's folder in the runtime mount, where the materializer writes it. */
function agentFolder(): string {
  return join(dataRoot.dir, ".agent-mount", "acme-agents", "list-organizer-agent");
}

describe("a supplied agent install asks the flow runtime to reload (cinatra#5461)", () => {
  it("reloads exactly once after an agent is installed on the FILE road", async () => {
    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    expect(result.ok).toBe(true);
    expect(mockTriggerWayflowReload).toHaveBeenCalledTimes(1);
    // The reload comes after every durable write of the install.
    expect(mockTriggerWayflowReload.mock.invocationCallOrder[0]!).toBeGreaterThan(
      access.setExtensionInstallAccess.mock.invocationCallOrder[0]!,
    );
    expect(result.ok && result.warnings).toBeFalsy();
  });

  it("asks for the reload while the lifecycle lock is still held", async () => {
    const heldAtReload: boolean[] = [];
    mockTriggerWayflowReload.mockImplementationOnce(async () => {
      heldAtReload.push(lock.held);
      return RELOADED;
    });

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    expect(result.ok).toBe(true);
    expect(heldAtReload).toEqual([true]);
  });

  it("reloads exactly once on the REPOSITORY road too", async () => {
    const result = await installSuppliedRepositoryAction({
      repoUrl: REPO_URL,
      ref: "main",
      pin: PIN,
      accessTarget: TARGET,
    });

    expect(result.ok).toBe(true);
    expect(mockTriggerWayflowReload).toHaveBeenCalledTimes(1);
  });

  it("reloads for an UPDATE over an agent that was already installed", async () => {
    canonical.readInstalledExtensionByIdentity.mockReset();
    canonical.readInstalledExtensionByIdentity.mockResolvedValue({
      id: "iext-1",
      kind: "agent",
      status: "active",
    } as never);

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    expect(result.ok).toBe(true);
    expect(mockTriggerWayflowReload).toHaveBeenCalledTimes(1);
  });

  it("does not reload for a kind other than agent", async () => {
    road.prepareSuppliedArchiveSnapshot.mockResolvedValue(
      preparedOf("artifact", "@acme/thing-artifact") as never,
    );

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    expect(result.ok).toBe(true);
    expect(mockTriggerWayflowReload).not.toHaveBeenCalled();
  });

  it("reloads for an UPDATE whose access write fails, and answers as before", async () => {
    canonical.readInstalledExtensionByIdentity.mockReset();
    canonical.readInstalledExtensionByIdentity.mockResolvedValue({
      id: "iext-1",
      kind: "agent",
      status: "active",
    } as never);
    access.setExtensionInstallAccess.mockRejectedValueOnce(new Error("access store down") as never);

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    // The update stays installed (a live row is never rolled back) …
    expect(registry.extensionRegistry.uninstall).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: false,
      error:
        "The package installed, but the access scope could not be saved. The previous access still applies — set it on the extension's permissions page.",
      stage: "access-partial",
    });
    // … so the runtime is told to load the bytes now on disk.
    expect(mockTriggerWayflowReload).toHaveBeenCalledTimes(1);
  });

  /** The canonical row and the agent's folder as STATE: the dispatcher writes
   *  both; the uninstall removes the row, and the folder only when its disk
   *  cleanup works (the real one swallows that failure). `retryFails` makes
   *  the vendor folder read-only, so removing the agent's folder again fails. */
  function installTrackedOnRowAndDisk(opts: {
    uninstallRemovesTheRow: boolean;
    uninstallRemovesTheFiles: boolean;
    retryFails?: boolean;
  }) {
    let row: Record<string, unknown> | null = null;
    canonical.readInstalledExtensionByIdentity.mockReset();
    canonical.readInstalledExtensionByIdentity.mockImplementation(async () => row as never);
    road.installSuppliedCandidate.mockImplementation(async () => {
      row = { id: "iext-1", kind: "agent", status: "active" };
      mkdirSync(join(agentFolder(), "cinatra"), { recursive: true });
      writeFileSync(join(agentFolder(), "cinatra", "oas.json"), "{}");
      return undefined as never;
    });
    registry.extensionRegistry.uninstall.mockImplementation(async () => {
      if (opts.uninstallRemovesTheRow) row = null;
      if (opts.uninstallRemovesTheFiles) rmSync(agentFolder(), { recursive: true, force: true });
      if (opts.retryFails) chmodSync(join(dataRoot.dir, ".agent-mount", "acme-agents"), 0o555);
      return undefined as never;
    });
  }

  it("does not reload when the access write fails and both the row and the agent's files are removed", async () => {
    installTrackedOnRowAndDisk({ uninstallRemovesTheRow: true, uninstallRemovesTheFiles: true });
    access.setExtensionInstallAccess.mockRejectedValueOnce(new Error("access store down") as never);

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    expect(registry.extensionRegistry.uninstall).toHaveBeenCalledTimes(1);
    expect(existsSync(agentFolder())).toBe(false);
    // The road's own answer for a rollback that worked.
    expect(result).toEqual({
      ok: false,
      error:
        "The access scope could not be saved, so the install was rolled back. Nothing was left installed at a broader scope than you chose.",
      stage: "access",
    });
    expect(mockTriggerWayflowReload).not.toHaveBeenCalled();
  });

  it("removes the agent's files the uninstall left behind, and then counts the rollback (no reload)", async () => {
    installTrackedOnRowAndDisk({ uninstallRemovesTheRow: true, uninstallRemovesTheFiles: false });
    access.setExtensionInstallAccess.mockRejectedValueOnce(new Error("access store down") as never);

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    expect(existsSync(agentFolder())).toBe(false);
    expect(result).toMatchObject({ ok: false, stage: "access" });
    expect(mockTriggerWayflowReload).not.toHaveBeenCalled();
  });

  it("does not count a rollback whose row is gone but whose agent files stay: it says so and reloads", async () => {
    installTrackedOnRowAndDisk({
      uninstallRemovesTheRow: true,
      uninstallRemovesTheFiles: false,
      retryFails: true,
    });
    access.setExtensionInstallAccess.mockRejectedValueOnce(new Error("access store down") as never);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    expect(existsSync(agentFolder())).toBe(true);
    expect(result).toEqual({
      ok: false,
      error:
        "The access scope could not be saved and the install could not be rolled back — this needs recovery. The agent's files are still in the flow runtime's folder, so the runtime can load it. Check the installed-extensions list before retrying.",
      stage: "access-partial",
    });
    expect(mockTriggerWayflowReload).toHaveBeenCalledTimes(1);
  });

  it("reloads when the access write fails and the canonical row of the fresh install stays live", async () => {
    installTrackedOnRowAndDisk({ uninstallRemovesTheRow: false, uninstallRemovesTheFiles: false });
    access.setExtensionInstallAccess.mockRejectedValueOnce(new Error("access store down") as never);

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    expect(registry.extensionRegistry.uninstall).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      ok: false,
      error:
        "The access scope could not be saved and the install could not be rolled back — this needs recovery. Check the installed-extensions list before retrying.",
      stage: "access-partial",
    });
    expect(mockTriggerWayflowReload).toHaveBeenCalledTimes(1);
  });
});

describe("a reload that cannot be delivered never fails the completed install", () => {
  it("answers ok with a warning when the runtime refuses or cannot be reached", async () => {
    mockTriggerWayflowReload.mockResolvedValueOnce({
      ok: false,
      reason: "network",
      detail: "connect ECONNREFUSED",
    });

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    expect(result.ok).toBe(true);
    expect(mockTriggerWayflowReload).toHaveBeenCalledTimes(1);
    expect(registry.extensionRegistry.uninstall).not.toHaveBeenCalled();
    const warnings = result.ok ? (result.warnings ?? []) : [];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/flow runtime has not loaded it/);
  });

  it("answers ok with a warning when the reload throws", async () => {
    mockTriggerWayflowReload.mockRejectedValueOnce(new Error("unexpected client error"));

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    expect(result.ok).toBe(true);
    expect(registry.extensionRegistry.uninstall).not.toHaveBeenCalled();
    const warnings = result.ok ? (result.warnings ?? []) : [];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/flow runtime has not loaded it/);
  });

  it("answers ok with a warning naming the runtime's reason when the delivered report lists THIS agent as failed", async () => {
    mockTriggerWayflowReload.mockResolvedValueOnce({
      ok: true,
      report: {
        added: [],
        changed: [],
        removed: [],
        failed: [
          {
            label: "acme-agents/list-organizer-agent",
            kind: "added",
            error: "ValueError: unknown component type",
          },
        ],
        agents: 3,
        last_reload_at: "2026-12-04T00:00:00+00:00",
      },
    });

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    expect(result.ok).toBe(true);
    expect(registry.extensionRegistry.uninstall).not.toHaveBeenCalled();
    const warnings = result.ok ? (result.warnings ?? []) : [];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/flow runtime has not loaded it/);
    expect(warnings[0]).toContain("ValueError: unknown component type");
  });

  it("gives no warning when the delivered report lists only ANOTHER agent as failed", async () => {
    mockTriggerWayflowReload.mockResolvedValueOnce({
      ok: true,
      report: {
        ...RELOADED.report,
        failed: [{ label: "acme-agents/other-agent", kind: "added", error: "ValueError: boom" }],
      },
    });

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    expect(result.ok).toBe(true);
    expect(result.ok && result.warnings).toBeFalsy();
  });
});

describe("the verdict reads the runtime, not this install's row", () => {
  // A re-anchored install (organization to workspace): the target row is NEW,
  // so nothing was live at this identity before, but the runtime already
  // serves the package.
  const EMPTY_DELTA = { ...RELOADED.report, added: [], changed: [], agents: 4 };

  it("gives no warning for a re-anchored install the report names under `changed`", async () => {
    mockTriggerWayflowReload.mockResolvedValueOnce({
      ok: true,
      report: { ...EMPTY_DELTA, changed: ["acme-agents/list-organizer-agent"] },
    });

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    expect(result.ok).toBe(true);
    expect(result.ok && result.warnings).toBeFalsy();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("gives no warning for a re-anchored install with an empty delta whose card the runtime serves", async () => {
    mockTriggerWayflowReload.mockResolvedValueOnce({ ok: true, report: EMPTY_DELTA });
    mockFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    expect(result.ok).toBe(true);
    expect(result.ok && result.warnings).toBeFalsy();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(String(mockFetch.mock.calls[0]![0])).toBe(
      "http://runtime.test/agents/acme-agents/list-organizer-agent/.well-known/agent-card.json",
    );
    expect(mockTriggerWayflowReload).toHaveBeenCalledTimes(1);
  });

  it("warns for a package the report names nowhere and whose card the runtime does not serve", async () => {
    mockTriggerWayflowReload.mockResolvedValueOnce({ ok: true, report: EMPTY_DELTA });
    mockFetch.mockResolvedValue(new Response("not found", { status: 404 }));

    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: TARGET });

    // The card read only asks: one reload in total, never a second one.
    expect(mockTriggerWayflowReload).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    const warnings = result.ok ? (result.warnings ?? []) : [];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/flow runtime has not loaded it/);
    expect(warnings[0]).toContain("does not serve acme-agents/list-organizer-agent");
  });
});
