// POST /api/cli/extensions/install (cinatra#4920) — who may call it, which input
// it takes, the one call of the shared install batch, and that the answer to a
// failure is the batch's own message. The failures run through the real batch and
// the real planner, over packages and rows in memory.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const seams = vi.hoisted(() => ({
  authorize: vi.fn(),
  install: vi.fn(),
  notInstalled: vi.fn(),
  /** Installs begun so far, and that number when the handlers were registered. */
  installsBegun: 0,
  installsBegunBeforeRegistration: null as number | null,
}));

vi.mock("@/lib/cli-api/route-guard", () => ({ authorizeCliRequest: seams.authorize }));
vi.mock("@cinatra-ai/extensions/handler-bootstrap", () => {
  seams.installsBegunBeforeRegistration = seams.installsBegun;
  return {};
});
vi.mock("@cinatra-ai/extensions/not-installed-dependencies", () => ({ readNotInstalledDependencies: seams.notInstalled }));
vi.mock("@/lib/extension-install-batch", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  installExtensionWithDependencies: (input: unknown) => {
    seams.installsBegun++;
    return seams.install(input);
  },
}));

import { isAutoInstallableEdge } from "@cinatra-ai/extensions/dependency-closure";
import { parseManifestDependencyEdges } from "@cinatra-ai/extensions/manifest-dependencies";
import { planDependencyInstall } from "@/lib/extension-dependency-plan";
import type { installExtensionWithDependencies, InstallBatchSagaDeps } from "@/lib/extension-install-batch";

// Imported per call, so that without the route each test fails for that reason.
// red-first-expect: Cannot find module '/src/app/api/cli/extensions/install/route'
const POST = async (request: Request): Promise<Response> => (await import("../route")).POST(request);

const PACKAGE = "@example-org/planner-agent";
const INPUT = { packageName: PACKAGE, version: "1.2.3" };
const RESULT = {
  rootPackage: PACKAGE,
  rootVersion: "1.2.3",
  installed: [{ packageName: PACKAGE, version: "1.2.3" }],
  updated: [],
  installedSideBySide: [],
  alreadyInstalled: ["@example-org/skill"],
  batchId: "batch-1",
};
function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://inst.example/api/cli/extensions/install", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const DEPENDENCY = "@example-org/tool-skill";

/**
 * Lets the route's call reach the real batch. The requested agent needs one
 * skill, or nothing; the install of `failing` throws `failure`, and the removal
 * of `stuck` throws.
 */
function useRealBatch(options: { dependency: boolean; failing?: string; failure?: unknown; stuck?: string }): string[] {
  const installed: string[] = [];
  const dependencies = options.dependency
    ? [
        {
          packageName: DEPENDENCY,
          kind: "skill",
          edgeType: "runtime",
          requirement: "required",
          versionConstraint: { kind: "exact", version: "1.2.3" },
        },
      ]
    : [];
  let ledger: unknown;
  const deps = {
    isGatekeptInstallEnabled: () => false,
    getActiveGrantContext: () => null,
    withGlobalLifecycleLock: (run: () => unknown) => run(),
    withSagaOwnedFanout: (_root: string, run: () => unknown) => run(),
    withPackageInstallLock: (_name: string, run: () => unknown) => run(),
    plan: (input: Parameters<typeof planDependencyInstall>[0]) =>
      planDependencyInstall(input, {
        fetchSummary: async (name) => {
          const kind = name === DEPENDENCY ? "skill" : "agent";
          const manifest = { cinatra: { kind, dependencies: name === DEPENDENCY ? [] : dependencies } };
          return { resolvedVersion: "1.2.3", kind, manifest };
        },
        parseEdges: (manifest, name) => parseManifestDependencyEdges(manifest, { packageName: name }).edges,
        isAutoInstallableEdge,
        readInstalledRows: async () => [],
      }),
    triggerAgentRuntimeReload: async () => ({ ok: true }),
    agentRuntimeNotLoaded: async () => null,
    installMember: async ({ packageName }: { packageName: string }) => {
      if (packageName === options.failing) throw options.failure;
      installed.push(packageName);
    },
    uninstallMemberRowScoped: async ({ packageName }: { packageName: string }) => {
      if (packageName === options.stuck) throw new Error("the row could not be removed");
    },
    isMemberProtected: async () => false,
    listScopedRowIds: async (name: string) => (installed.includes(name) ? [`row-${name}`] : []),
    readInstallOp: async () => null,
    readLiveRowVersion: async () => ({ present: false }),
    ledger: {
      begin: async (batch: object) => (ledger = { ...batch }),
      setPhase: async () => ledger,
      updateMember: async () => ledger,
      listActive: async () => [],
    },
    now: () => Date.now(),
  } as unknown as InstallBatchSagaDeps;
  seams.install.mockImplementation(async (input: Parameters<typeof installExtensionWithDependencies>[0]) => {
    const batch =
      await vi.importActual<typeof import("@/lib/extension-install-batch")>("@/lib/extension-install-batch");
    return await batch.installExtensionWithDependencies(input, deps);
  });
  return installed;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  seams.authorize.mockReset().mockResolvedValue({
    ok: true,
    actor: { userId: "admin-1", isPlatformAdmin: true, orgRole: "org_owner", organizationId: "org-1", via: "bearer" },
  });
  seams.install.mockReset().mockResolvedValue(RESULT);
  seams.notInstalled.mockReset().mockResolvedValue({ notInstalledDependencies: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("who may call it", () => {
  it.each([
    [401, "Unauthorized: sign in to this instance."],
    [403, "Forbidden: this CLI endpoint requires platform admin."],
  ])("a caller the guard refuses with %i gets that answer and installs nothing", async (status, error) => {
    seams.authorize.mockResolvedValue({ ok: false, status, error });
    const res = await POST(post(INPUT));
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error });
    expect(seams.install).not.toHaveBeenCalled();
  });

  it("asks the guard for a platform admin and the write scope", async () => {
    await POST(post(INPUT));
    expect(seams.authorize).toHaveBeenCalledWith(expect.any(Request), {
      minTier: "platform-admin",
      requiredScope: "cli:extensions:write",
    });
  });

  it("refuses a cross-origin request before it reads the caller", async () => {
    const res = await POST(post(INPUT, { origin: "https://evil.example" }));
    expect(res.status).toBe(403);
    expect(seams.authorize).not.toHaveBeenCalled();
    expect(seams.install).not.toHaveBeenCalled();
  });
});

describe("the input", () => {
  it.each<[string, unknown]>([
    ["no body", ""],
    ["malformed JSON", "{not json"],
    ["an array", [INPUT]],
    ["null", "null"],
    ["no version", { packageName: PACKAGE }],
    ["no package name", { version: "1.2.3" }],
    ["another field", { ...INPUT, force: true }],
    ["an unscoped name", { ...INPUT, packageName: "planner-agent" }],
    ["a name with a version", { ...INPUT, packageName: `${PACKAGE}@1.2.3` }],
    ["a path as name", { ...INPUT, packageName: "@example-org/../x" }],
    ["a name that is not a string", { ...INPUT, packageName: 7 }],
    ["a tag", { ...INPUT, version: "latest" }],
    ["a range", { ...INPUT, version: "^1.2.3" }],
    ["a partial version", { ...INPUT, version: "1.2" }],
    ["a version with a prefix", { ...INPUT, version: "v1.2.3" }],
    ["a version with a space", { ...INPUT, version: "1.2.3 " }],
    ["an empty version", { ...INPUT, version: "" }],
  ])("%s gives 400 and installs nothing", async (_what, body) => {
    const res = await POST(post(body));
    expect(res.status).toBe(400);
    expect(seams.install).not.toHaveBeenCalled();
  });

  it.each(["text/plain", "text/plain; note=application/json"])(
    "a body sent as %s gives 415 and installs nothing",
    async (type) => {
      const res = await POST(post(INPUT, { "content-type": type }));
      expect(res.status).toBe(415);
      expect(seams.install).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])("a body over the cap gives 413 and installs nothing (declared length: %s)", async (declared) => {
    const large = JSON.stringify({ ...INPUT, version: "1".repeat(5000) });
    const res = await POST(post(large, declared ? { "content-length": String(large.length) } : {}));
    expect(res.status).toBe(413);
    expect(seams.install).not.toHaveBeenCalled();
  });

  it("takes an exact prerelease version", async () => {
    await POST(post({ ...INPUT, version: "1.2.3-beta.1" }));
    expect(seams.install.mock.calls[0]![0]).toMatchObject({ version: "1.2.3-beta.1" });
  });
});

describe("the install", () => {
  it("calls the shared batch once, for an agent, as the caller in the caller's organization", async () => {
    const res = await POST(post(INPUT));

    // The whole argument: a platform role on the actor would fail here.
    expect(seams.install.mock.calls).toEqual([
      [
        {
          packageName: PACKAGE,
          version: "1.2.3",
          actor: { actorType: "human", source: "route", userId: "admin-1", orgId: "org-1" },
          allowedRootKinds: ["agent"],
          accessTargets: "require",
        },
      ],
    ]);
    // The registration runs once per worker, so this holds for the first install
    // of the file, whichever test sent it.
    expect(seams.installsBegunBeforeRegistration).toBe(0);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      packageName: PACKAGE,
      version: "1.2.3",
      installed: [{ packageName: PACKAGE, version: "1.2.3" }],
      updated: [],
      installedSideBySide: [],
      alreadyInstalled: ["@example-org/skill"],
      notInstalledDependencies: [],
    });
  });

  it("names the optional and peer dependencies that were not installed, read after the install", async () => {
    const notInstalledDependencies = [
      { packageName: "@example-org/wish", kind: "skill", edgeType: "runtime", requirement: "optional", version: "^1.0.0" },
      { packageName: "@example-org/peer", kind: "connector", edgeType: "peer", requirement: "required", version: "^2.0.0" },
    ];
    seams.notInstalled.mockResolvedValue({ notInstalledDependencies });
    const res = await POST(post(INPUT));
    expect((await res.json()).notInstalledDependencies).toEqual(notInstalledDependencies);
    expect(seams.notInstalled.mock.calls).toEqual([
      [PACKAGE, { ownerLevel: "organization", ownerId: "org-1", organizationId: "org-1" }],
    ]);
    expect(seams.install.mock.invocationCallOrder[0]!).toBeLessThan(seams.notInstalled.mock.invocationCallOrder[0]!);
  });

  it("looks for them on the platform for the local operator, who has no organization", async () => {
    seams.authorize.mockResolvedValue({
      ok: true,
      actor: { userId: null, isPlatformAdmin: true, organizationId: null, via: "dev-admin-bypass" },
    });
    await POST(post(INPUT));
    expect(seams.notInstalled.mock.calls).toEqual([[PACKAGE, { ownerLevel: "platform", ownerId: null, organizationId: null }]]);
  });

  it("does not look for them after an install that failed", async () => {
    seams.install.mockRejectedValue(new Error("stopped"));
    expect((await POST(post(INPUT))).status).toBe(500);
    expect(seams.notInstalled).not.toHaveBeenCalled();
  });

  it("names no user and no organization for the local operator, who has none", async () => {
    seams.authorize.mockResolvedValue({
      ok: true,
      actor: { userId: null, isPlatformAdmin: true, organizationId: null, via: "dev-admin-bypass" },
    });
    await POST(post(INPUT));
    expect(seams.install.mock.calls[0]![0].actor).toStrictEqual({ actorType: "human", source: "route" });
  });

  it("passes the batch's warnings through", async () => {
    const warnings = ["The agent is installed, but the flow runtime has not loaded it."];
    seams.install.mockResolvedValue({ ...RESULT, warnings });
    const res = await POST(post(INPUT));
    expect(res.status).toBe(200);
    expect((await res.json()).warnings).toEqual(warnings);
  });
});

describe("the shared batch behind the route", () => {
  it("installs an agent that needs nothing", async () => {
    const installed = useRealBatch({ dependency: false });
    const res = await POST(post(INPUT));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ installed: [{ packageName: PACKAGE, version: "1.2.3" }] });
    expect(installed).toEqual([PACKAGE]);
  });

  it("installs what an agent needs before the agent", async () => {
    const installed = useRealBatch({ dependency: true });
    const res = await POST(post(INPUT));
    expect(res.status).toBe(200);
    expect(installed).toEqual([DEPENDENCY, PACKAGE]);
  });

  // With a code and a status on the error: neither may change the answer.
  const gone = () => Object.assign(new Error("No matching version found"), { code: "ETARGET", statusCode: 404 });

  it("a failed install of an agent that needs nothing gives 500 with the error's message", async () => {
    useRealBatch({ dependency: false, failing: PACKAGE, failure: gone() });
    const res = await POST(post(INPUT));
    expect(res.status).toBe(500);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "No matching version found" });
  });

  it("a failed install of an agent with a dependency gives 500 with the batch's message", async () => {
    useRealBatch({ dependency: true, failing: PACKAGE, failure: gone() });
    const res = await POST(post(INPUT));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: expect.stringMatching(/No matching version found.*Rolled back the dependencies/),
    });
  });

  it("a package the rollback could not remove is named", async () => {
    // The batch throws this error as it is, so only the list names the package.
    const failure = Object.assign(new Error("needs a rebuild"), { code: "REQUIRES_REBUILD" });
    useRealBatch({ dependency: true, failing: PACKAGE, failure, stuck: DEPENDENCY });
    const res = await POST(post(INPUT));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "needs a rebuild", rollbackIncomplete: [DEPENDENCY] });
  });

  it("a refusal of the plan gives 500 with the planner's message and installs nothing", async () => {
    const installed = useRealBatch({ dependency: false });
    const res = await POST(post({ ...INPUT, packageName: DEPENDENCY }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: expect.stringContaining(DEPENDENCY) });
    expect(installed).toEqual([]);
  });

  it("a thrown value that is not an error gives 500 with its text", async () => {
    useRealBatch({ dependency: false, failing: PACKAGE, failure: "stopped" });
    const res = await POST(post(INPUT));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "stopped" });
  });
});
