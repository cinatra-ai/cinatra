// POST /api/cli/extensions/install (cinatra#4920) — who may call it, which input
// it takes, the one call of the shared install batch, and what each failure
// answers. The failures come from the code that throws them: the real batch and
// planner over in-memory seams, the real registry client against a local server,
// and the real marketplace client over a stubbed fetch.

import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const seams = vi.hoisted(() => ({
  authorize: vi.fn(),
  install: vi.fn(),
  /** Installs begun so far, and that number when the handlers were registered. */
  installsBegun: 0,
  installsBegunBeforeRegistration: null as number | null,
}));

vi.mock("@/lib/cli-api/route-guard", () => ({ authorizeCliRequest: seams.authorize }));
vi.mock("@cinatra-ai/extensions/handler-bootstrap", () => {
  seams.installsBegunBeforeRegistration = seams.installsBegun;
  return {};
});
vi.mock("@/lib/extension-install-batch", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  installExtensionWithDependencies: (input: unknown) => {
    seams.installsBegun++;
    return seams.install(input);
  },
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@/lib/marketplace-credentials", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveConsumerOrVendorMarketplaceToken: () => "example-token",
}));
// The test config replaces the registry client by an empty stand-in; here it is the real one.
vi.mock("@cinatra-ai/registries", () => vi.importActual("../../../../../../../packages/registries/src/index"));

import { ConnectorRequiresRebuildError } from "@cinatra-ai/extensions/connector-handler";
import { isAutoInstallableEdge } from "@cinatra-ai/extensions/dependency-closure";
import { parseManifestDependencyEdges } from "@cinatra-ai/extensions/manifest-dependencies";
import { extractExtensionPackage } from "@cinatra-ai/registries";
import { planDependencyInstall } from "@/lib/extension-dependency-plan";
import { fetchRegistryExtensionSummary, type InstallBatchSagaDeps } from "@/lib/extension-install-batch";
import { refreshGatekeptInstallGrant, resolveGatekeptInstallConfig } from "@/lib/gatekept-install";

// Imported per call, so that without the route each test fails for that reason.
// red-first-expect: Cannot find module '/src/app/api/cli/extensions/install/route'
const POST = async (request: Request): Promise<Response> => (await import("../route")).POST(request);

const { installExtensionWithDependencies: realInstall } =
  await vi.importActual<typeof import("@/lib/extension-install-batch")>("@/lib/extension-install-batch");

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
type Answer = { status: number; body: Record<string, unknown> };
/** Text no answer may carry: what a registry or the marketplace put into an error. */
const UPSTREAM = "GET https://registry.internal.example/ failed, token example-token-value";

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://inst.example/api/cli/extensions/install", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** Sends the good input while the install does `run`, and gives the answer. */
async function answerWhile(run: () => unknown, input = INPUT): Promise<Answer> {
  seams.install.mockImplementation(async () => await run());
  const res = await POST(post(input));
  const text = await res.text();
  for (const upstream of ["registry.internal.example", "example-token-value", "route.test.ts", "    at "]) {
    expect(text).not.toContain(upstream);
  }
  return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
}

type Manifest = Record<string, unknown>;
type Batch = {
  /** The packages the registry has, by name; ignored when `fetchSummary` is given. */
  manifests?: Record<string, Manifest>;
  fetchSummary?: typeof fetchRegistryExtensionSummary;
  /** The install of this package throws `failure`. */
  failing?: string;
  failure?: unknown;
  /** The removal of this package throws. */
  rollbackFails?: string;
  resolution?: Awaited<ReturnType<typeof resolveGatekeptInstallConfig>>;
};

const agent = (dependencies: unknown = []): Manifest => ({ cinatra: { kind: "agent", dependencies } });
const skill: Manifest = { cinatra: { kind: "skill", dependencies: [] } };
const needs = (packageName: string, version = "1.2.3", kind = "exact") => ({
  packageName,
  kind: "skill",
  edgeType: "runtime",
  requirement: "required",
  versionConstraint: kind === "exact" ? { kind, version } : kind === "git-ref" ? { kind, ref: version } : { kind, range: version },
});

/** Runs the real batch and the real planner on in-memory rows. */
function runBatch(batch: Batch, packageName = PACKAGE): Promise<unknown> {
  const rows = new Map<string, string[]>();
  let ledger: { batchId: string } & Record<string, unknown>;
  const deps = {
    isGatekeptInstallEnabled: () => batch.resolution !== undefined,
    getActiveGrantContext: () => null,
    authorizeRoot: async () => batch.resolution,
    refreshGrant: refreshGatekeptInstallGrant,
    withGrantContext: (_context: unknown, run: () => unknown) => run(),
    withGlobalLifecycleLock: (run: () => unknown) => run(),
    withSagaOwnedFanout: (_root: string, run: () => unknown) => run(),
    withPackageInstallLock: (_name: string, run: () => unknown) => run(),
    plan: (input: Parameters<typeof planDependencyInstall>[0]) =>
      planDependencyInstall(input, {
        fetchSummary:
          batch.fetchSummary ??
          (async (name) => {
            const manifest = batch.manifests![name]!;
            const { kind = null } = manifest.cinatra as { kind?: string };
            return { resolvedVersion: "1.2.3", kind, manifest } as Awaited<ReturnType<typeof fetchRegistryExtensionSummary>>;
          }),
        parseEdges: (manifest, name) => parseManifestDependencyEdges(manifest, { packageName: name }).edges,
        isAutoInstallableEdge,
        readInstalledRows: async () => [],
      }),
    installMember: async (member: { packageName: string }) => {
      if (member.packageName === batch.failing) throw batch.failure;
      rows.set(member.packageName, [`row-${member.packageName}`]);
    },
    uninstallMemberRowScoped: async (member: { packageName: string }) => {
      if (member.packageName === batch.rollbackFails) throw new Error("the row could not be removed");
    },
    isMemberProtected: async () => false,
    listScopedRowIds: async (name: string) => [...(rows.get(name) ?? [])],
    readInstallOp: async () => null,
    readLiveRowVersion: async () => ({ present: false }),
    ledger: {
      begin: async (input: typeof ledger) => (ledger = { ...input }),
      setPhase: async () => ledger,
      updateMember: async () => ledger,
      listActive: async () => [],
    },
    now: () => Date.now(),
  } as unknown as InstallBatchSagaDeps;
  return realInstall(
    {
      packageName,
      version: "1.2.3",
      actor: { actorType: "human", source: "route", userId: "admin-1", orgId: "org-1" },
      allowedRootKinds: ["agent"],
      accessTargets: "require",
    },
    deps,
  );
}

/** Sends the good input while the install asks the marketplace, whose answers `fetchStub` gives. */
async function failAtMarketplace(fetchStub: typeof fetch): Promise<Answer> {
  vi.stubGlobal("fetch", fetchStub);
  return await answerWhile(() => resolveGatekeptInstallConfig(PACKAGE, "1.2.3"));
}

/** A marketplace that answers the tool call with `answerCall` and the messages before it normally. */
function marketplace(answerCall: (id: unknown) => Response | Promise<Response>): typeof fetch {
  return async (_url, init) => {
    if ((init?.method ?? "GET") !== "POST") return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init!.body)) as {
      id?: unknown;
      method: string;
      params?: { protocolVersion?: string };
    };
    if (method === "tools/call") return await answerCall(id);
    if (id === undefined) return new Response(null, { status: 202 });
    if (method !== "initialize") {
      return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    }
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params!.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "marketplace", version: "1.0.0" },
      },
    });
  };
}

const toolResult = (result: unknown) => marketplace((id) => Response.json({ jsonrpc: "2.0", id, result }));
/** The tool's own refusal, as a JSON text. */
const toolError = (payload: unknown) =>
  toolResult({ isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] });
const httpAnswer = (status: number, headers?: Record<string, string>) =>
  marketplace(() => new Response(UPSTREAM, { status, headers }));
const rpcError = (code: number) =>
  marketplace((id) => Response.json({ jsonrpc: "2.0", id, error: { code, message: UPSTREAM } }));

type RegistryAnswer = { status: number; body: unknown };
let registry: Server | undefined;

/** A registry that gives every request this answer; its address goes to the real registry settings. */
async function startRegistry({ status, body }: RegistryAnswer): Promise<string> {
  registry = createServer((_request, response) => {
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((done) => registry!.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
  vi.stubEnv("CINATRA_AGENT_REGISTRY_URL", url);
  vi.stubEnv("CINATRA_AGENT_REGISTRY_SCOPE", "@example-org");
  return url;
}

const packument = (name: string, versions: string[]) => ({
  name,
  "dist-tags": {},
  versions: Object.fromEntries(versions.map((version) => [version, { name, version, ...agent() }])),
});

// The registry package's own copy of the registry client, called directly where
// the client would repeat a failed request for half a minute.
const pacote = createRequire(join(process.cwd(), "packages/registries/package.json"))("pacote") as {
  packument(name: string, options: Record<string, unknown>): Promise<unknown>;
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  seams.authorize.mockReset().mockResolvedValue({
    ok: true,
    actor: { userId: "admin-1", isPlatformAdmin: true, orgRole: "org_owner", organizationId: "org-1", via: "bearer" },
  });
  seams.install.mockReset().mockResolvedValue(RESULT);
});

afterEach(async () => {
  await new Promise((done) => (registry ? registry.close(done) : done(undefined)));
  registry = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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
    });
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

describe("a refusal of the plan", () => {
  it("a package private to another vendor gives 403 with the batch's sentence", async () => {
    const manifest = { cinatra: { ...(agent().cinatra as object), origin: { visibility: "private", scope: "@other-org" } } };
    const { status, body } = await answerWhile(() => runBatch({ manifests: { [PACKAGE]: manifest } }));
    expect(status).toBe(403);
    expect(body).toEqual({ code: "PACKAGE_NOT_VISIBLE", error: expect.stringContaining(PACKAGE) });
  });

  const DEP = "@example-org/tool-skill";
  it.each<[string, Record<string, Manifest>]>([
    ["ROOT_KIND_NOT_ALLOWED", { [PACKAGE]: skill }],
    ["NONCONFORMANT_METADATA", { [PACKAGE]: { cinatra: {} } }],
    ["MEMBER_UNRESOLVABLE", { [PACKAGE]: { cinatra: { kind: "widget" } } }],
    ["DEPENDENCY_SCOPE", { [PACKAGE]: agent([needs("@other-org/tool-skill")]) }],
    ["UNSUPPORTED_CONSTRAINT", { [PACKAGE]: agent([needs(DEP, "main", "git-ref")]), [DEP]: skill }],
    ["RANGE_VIOLATION", { [PACKAGE]: agent([needs(DEP, "9.0.0")]), [DEP]: skill }],
    [
      "ACCESS_TARGET_REQUIRED",
      {
        [PACKAGE]: agent([{ ...needs(DEP), kind: "connector" }]),
        [DEP]: { cinatra: { kind: "connector", dependencies: [] } },
      },
    ],
  ])("the plan refusal %s gives 422 with the planner's sentence", async (code, manifests) => {
    const { status, body } = await answerWhile(() => runBatch({ manifests }));
    expect(status).toBe(422);
    expect(body).toEqual({ code, error: expect.stringMatching(/\S/) });
    expect(body.error).not.toContain("The server log");
  });

  it.each<[string, Manifest]>([
    ["an entry without packageName", agent([{ ...needs(DEP), packageName: undefined }])],
    ["a list that is not a list", agent(null)],
    ["a dependency named twice", agent([needs(DEP), needs(DEP)])],
    [
      "two lists that contradict each other",
      { cinatra: { kind: "agent", dependencies: [needs(DEP)], agentDependencies: { "@example-org/b-agent": "1.0.0" } } },
    ],
  ])("dependency metadata with %s gives 422", async (_what, manifest) => {
    expect(await answerWhile(() => runBatch({ manifests: { [PACKAGE]: manifest, [DEP]: skill } }))).toMatchObject({
      status: 422,
      body: { code: "PACKAGE_NOT_INSTALLABLE" },
    });
  });
});

describe("a failure while the batch installs", () => {
  const HELPER = "@vendor/-helper";
  const ROOT = "@vendor/planner-agent";
  const manifests = { [ROOT]: agent([needs(HELPER)]), [HELPER]: skill };
  const install = (batch: Batch) => answerWhile(() => runBatch({ manifests, ...batch }, ROOT), { ...INPUT, packageName: ROOT });
  const connectionLost = () => Object.assign(new Error(UPSTREAM), { code: "ECONNRESET" });
  const malformed = () => {
    try {
      return parseManifestDependencyEdges(agent(null), { packageName: ROOT });
    } catch (error) {
      return error;
    }
  };

  it.each<[string, () => unknown]>([
    ["a passing reason", connectionLost],
    ["a needed rebuild", () => new ConnectorRequiresRebuildError(ROOT, "install")],
    ["any other reason", () => new Error(UPSTREAM)],
  ])("an unfinished rollback after %s gives 500 and names the package, whatever its name", async (_what, failure) => {
    expect(await install({ failing: ROOT, failure: failure(), rollbackFails: HELPER })).toEqual({
      status: 500,
      body: {
        code: "ROLLBACK_INCOMPLETE",
        error: expect.stringContaining(`${ROOT}@1.2.3 could not be installed`),
        rollbackIncomplete: [HELPER],
      },
    });
  });

  it.each<[string, () => unknown, number, string]>([
    ["a lost connection", connectionLost, 503, "TEMPORARILY_UNAVAILABLE"],
    ["a needed rebuild", () => new ConnectorRequiresRebuildError(ROOT, "install"), 422, "REQUIRES_REBUILD"],
    [
      "incomplete agent metadata",
      () => Object.assign(new Error(UPSTREAM), { code: "AGENT_PACKAGE_CONTRACT_VIOLATION" }),
      422,
      "AGENT_PACKAGE_CONTRACT_VIOLATION",
    ],
    ["invalid metadata in the download", malformed, 422, "PACKAGE_NOT_INSTALLABLE"],
    ["a version that is gone", () => Object.assign(new Error(UPSTREAM), { code: "ETARGET" }), 500, "INSTALL_FAILED"],
    ["any other error", () => new Error(UPSTREAM), 500, "INSTALL_FAILED"],
    ["a thrown text", () => UPSTREAM, 500, "INSTALL_FAILED"],
  ])("after a finished rollback, %s gives its own answer", async (_what, failure, status, code) => {
    const answer = await install({ failing: ROOT, failure: failure(), rollbackFails: undefined });
    expect(answer).toMatchObject({ status, body: { code } });
    expect(answer.body).not.toHaveProperty("rollbackIncomplete");
  });

  /** A grant that is about to end, so the batch asks the marketplace for a new one. */
  const nearlyEnded: Batch["resolution"] = {
    config: { registryUrl: "https://broker.example", packageScope: "@vendor", token: "example-grant", uiUrl: null },
    authorize: {
      kind: "agent",
      resolvedVersion: "1.2.3",
      closure: [{ name: HELPER, version: "1.2.3" }],
      expiresAt: new Date(Date.now() + 1000).toISOString(),
    },
  };
  it.each<[string, typeof fetch, number, string]>([
    ["cannot renew its permission", async () => Promise.reject(new TypeError("fetch failed")), 503, "TEMPORARILY_UNAVAILABLE"],
    ["refuses to renew its permission", toolError({ data: { status: 409 } }), 500, "INSTALL_FAILED"],
  ])("a marketplace that %s", async (_what, fetchStub, status, code) => {
    vi.stubGlobal("fetch", fetchStub);
    expect(await install({ resolution: nearlyEnded })).toMatchObject({ status, body: { code } });
  });
});

describe("a failure of the registry", () => {
  const CODE_IN_NAME = "@vendor/cinatra.install_not_entitled";

  /** The message of the error the route wrote to the server log: the failure the test means, not another one. */
  const logged = () => String((vi.mocked(console.error).mock.calls.at(-1)?.[1] as Error).message);

  it.each<[string, string, RegistryAnswer, number, string, RegExp?]>([
    ["does not have the package", PACKAGE, { status: 404, body: {} }, 404, "PACKAGE_NOT_FOUND"],
    ["refuses the credentials", PACKAGE, { status: 401, body: {} }, 409, "MARKETPLACE_NOT_CONNECTED"],
    ["refuses the package", PACKAGE, { status: 403, body: {} }, 403, "INSTALL_NOT_ALLOWED"],
    // Stated limit: the registry client gives this error a message only.
    [
      "does not list the version",
      PACKAGE,
      { status: 200, body: packument(PACKAGE, ["1.0.0"]) },
      500,
      "INSTALL_FAILED",
      /version 1\.2\.3 of @example-org\/planner-agent not found/,
    ],
    [
      "does not list the version of a package named like a code",
      CODE_IN_NAME,
      { status: 200, body: packument(CODE_IN_NAME, ["1.0.0"]) },
      500,
      "INSTALL_FAILED",
      /version 1\.2\.3 of @vendor\/cinatra\.install_not_entitled not found/,
    ],
  ])("a registry that %s", async (_what, packageName, registryAnswer, status, code, message = /^40\d /) => {
    await startRegistry(registryAnswer);
    expect(
      await answerWhile(() => runBatch({ fetchSummary: fetchRegistryExtensionSummary }, packageName), { ...INPUT, packageName }),
    ).toMatchObject({ status, body: { code } });
    expect(logged()).toMatch(message);
  });

  it("a dependency range that no version satisfies gives 404", async () => {
    await startRegistry({ status: 200, body: packument("@example-org/tool-skill", ["1.0.0"]) });
    expect(await answerWhile(() => fetchRegistryExtensionSummary("@example-org/tool-skill", "^2.0.0"))).toMatchObject({
      status: 404,
      body: { code: "PACKAGE_NOT_FOUND" },
    });
  });

  it.each([[["1.0.0"]], [[]]])("a download of a version that is not among %j gives 404", async (versions) => {
    const registryUrl = await startRegistry({ status: 200, body: packument(PACKAGE, versions) });
    const config = { registryUrl, packageScope: "@example-org", token: null, uiUrl: null };
    expect(
      await answerWhile(() => extractExtensionPackage({ packageName: PACKAGE, packageVersion: "1.2.3" }, config)),
    ).toMatchObject({ status: 404, body: { code: "PACKAGE_NOT_FOUND" } });
  });

  it.each([
    [503, 503, "TEMPORARILY_UNAVAILABLE"],
    [429, 503, "TEMPORARILY_UNAVAILABLE"],
    [500, 500, "INSTALL_FAILED"],
  ])("a registry that answers HTTP %i", async (httpStatus, status, code) => {
    const url = await startRegistry({ status: httpStatus, body: {} });
    expect(await answerWhile(() => pacote.packument(PACKAGE, { registry: url, fetchRetries: 0 }))).toMatchObject({
      status,
      body: { code },
    });
  });

  it("a registry that cannot be reached gives 503", async () => {
    const url = await startRegistry({ status: 200, body: {} });
    await new Promise((done) => registry!.close(done));
    registry = undefined;
    expect(await answerWhile(() => pacote.packument(PACKAGE, { registry: url, fetchRetries: 0 }))).toMatchObject({
      status: 503,
      body: { code: "TEMPORARILY_UNAVAILABLE" },
    });
  });
});

describe("registry settings and credentials that are missing or unusable", () => {
  it("give 409 for no namespace", async () => {
    vi.stubEnv("CINATRA_AGENT_REGISTRY_URL", "");
    vi.stubEnv("CINATRA_AGENT_REGISTRY_SCOPE", "");
    vi.stubEnv("CINATRA_AGENT_REGISTRY_TOKEN", "");
    expect(await answerWhile(() => fetchRegistryExtensionSummary(PACKAGE, "1.2.3"))).toMatchObject({
      status: 409,
      body: { code: "MARKETPLACE_NOT_CONNECTED" },
    });
  });

  it("give 409 for an address that is not one", async () => {
    vi.stubEnv("CINATRA_AGENT_REGISTRY_URL", "not an address");
    vi.stubEnv("CINATRA_AGENT_REGISTRY_SCOPE", "@example-org");
    expect(await answerWhile(() => fetchRegistryExtensionSummary(PACKAGE, "1.2.3"))).toMatchObject({
      status: 409,
      body: { code: "MARKETPLACE_NOT_CONNECTED" },
    });
  });

  it("give 409 for no marketplace credential", async () => {
    const { resolveConsumerOrVendorMarketplaceToken } =
      await vi.importActual<typeof import("@/lib/marketplace-credentials")>("@/lib/marketplace-credentials");
    vi.stubEnv("MARKETPLACE_INSTANCE_TOKEN", "");
    expect(await answerWhile(() => resolveConsumerOrVendorMarketplaceToken(null))).toMatchObject({
      status: 409,
      body: { code: "MARKETPLACE_NOT_CONNECTED" },
    });
  });
});

describe("a failure of the marketplace", () => {
  const socketError = (code: string) => new TypeError("fetch failed", { cause: Object.assign(new Error(UPSTREAM), { code }) });
  const brokenOff = () =>
    new Response(new ReadableStream({ start: (stream) => stream.error(socketError("UND_ERR_SOCKET")) }), {
      headers: { "content-type": "application/json" },
    });
  const badRevision: typeof fetch = async (_url, init) => {
    const { id } = JSON.parse(String(init?.body ?? "{}")) as { id?: unknown };
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { protocolVersion: "1999-01-01", capabilities: {}, serverInfo: { name: "m", version: "1" } },
    });
  };
  const json = { "content-type": "application/json" };

  it.each<[string, typeof fetch, number, string]>([
    ["cannot be reached", () => Promise.reject(new TypeError("fetch failed")), 503, "TEMPORARILY_UNAVAILABLE"],
    ["breaks off its answer", marketplace(brokenOff), 503, "TEMPORARILY_UNAVAILABLE"],
    [
      "loses the connection after its first answer",
      marketplace(() => Promise.reject(socketError("ECONNRESET"))),
      503,
      "TEMPORARILY_UNAVAILABLE",
    ],
    ["answers HTTP 503", httpAnswer(503), 503, "TEMPORARILY_UNAVAILABLE"],
    ["answers HTTP 429", httpAnswer(429), 503, "TEMPORARILY_UNAVAILABLE"],
    ["answers HTTP 401", httpAnswer(401), 409, "MARKETPLACE_NOT_CONNECTED"],
    ["answers HTTP 403", httpAnswer(403), 403, "INSTALL_NOT_ALLOWED"],
    [
      "answers that the credentials lack a scope",
      httpAnswer(403, { "www-authenticate": 'Bearer error="insufficient_scope", scope="x"' }),
      409,
      "MARKETPLACE_NOT_CONNECTED",
    ],
    ["answers HTTP 404 at its address", httpAnswer(404), 502, "MARKETPLACE_ERROR"],
    ["answers HTTP 500", httpAnswer(500), 502, "MARKETPLACE_ERROR"],
    ["refuses the sign-in by JSON-RPC", rpcError(-32010), 409, "MARKETPLACE_NOT_CONNECTED"],
    ["answers with another JSON-RPC error", rpcError(-32603), 502, "MARKETPLACE_ERROR"],
    ["answers with malformed JSON", marketplace(() => new Response("{not", { headers: json })), 502, "MARKETPLACE_ERROR"],
    ["speaks an unknown protocol revision", badRevision, 502, "MARKETPLACE_ERROR"],
    ["gives a result that is not JSON", toolResult({ content: [{ type: "text", text: "no" }] }), 502, "MARKETPLACE_ERROR"],
    ["gives an empty result", toolResult({ content: [] }), 502, "MARKETPLACE_ERROR"],
  ])("a marketplace that %s", async (_what, fetchStub, status, code) => {
    expect(await failAtMarketplace(fetchStub)).toMatchObject({ status, body: { code } });
  });

  it("a marketplace that never answers gives 503", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const answer = failAtMarketplace(marketplace(() => new Promise<Response>(() => undefined)));
    await vi.advanceTimersByTimeAsync(180_000);
    expect(await answer).toMatchObject({ status: 503, body: { code: "TEMPORARILY_UNAVAILABLE" } });
  });

  it.each<[string, unknown, number, string]>([
    ["the code install_not_listed", { code: "cinatra.install_not_listed" }, 404, "PACKAGE_NOT_FOUND"],
    ["the code install_not_entitled", { code: "cinatra.install_not_entitled" }, 403, "INSTALL_NOT_ALLOWED"],
    ["the code invalid_package_name", { code: "cinatra.invalid_package_name" }, 422, "PACKAGE_NOT_INSTALLABLE"],
    ["the code invalid_version", { code: "cinatra.invalid_version" }, 422, "PACKAGE_NOT_INSTALLABLE"],
    ["the code install_closure_unresolved", { code: "cinatra.install_closure_unresolved" }, 422, "PACKAGE_NOT_INSTALLABLE"],
    ["status 401 only", { data: { status: 401 } }, 409, "MARKETPLACE_NOT_CONNECTED"],
    ["status 403 only", { data: { status: 403 } }, 403, "INSTALL_NOT_ALLOWED"],
    ["status 404 only", { data: { status: 404 } }, 404, "PACKAGE_NOT_FOUND"],
    ["status 502 only", { data: { status: 502 } }, 502, "MARKETPLACE_ERROR"],
    ["status 503 only", { data: { status: 503 } }, 502, "MARKETPLACE_ERROR"],
    ["an unknown code", { code: "cinatra.install_new_reason" }, 502, "MARKETPLACE_ERROR"],
    ["a code in its text only", { message: "cinatra.install_not_entitled" }, 502, "MARKETPLACE_ERROR"],
  ])("a tool that refuses with %s", async (_what, payload, status, code) => {
    const expected = { status, body: { code } };
    expect(await failAtMarketplace(toolError(payload))).toMatchObject(expected);
    expect(await failAtMarketplace(toolResult({ isError: true, structuredContent: payload, content: [] }))).toMatchObject(expected);
  });
});
