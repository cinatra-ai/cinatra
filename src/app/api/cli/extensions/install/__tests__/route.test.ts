// POST /api/cli/extensions/install (cinatra#4920) — who may call it, which input
// it takes, the one call of the shared install batch, and what each outcome of
// the batch answers. The origin guard, the error classes and the marketplace call
// of an install are the real ones; the caller check, the batch and the network
// are not.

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
vi.mock("@/lib/marketplace-credentials", () => ({ resolveConsumerOrVendorMarketplaceToken: () => "example-token" }));

import { PackageNotVisibleError } from "@cinatra-ai/extensions/package-visibility";
import { DependencyPlanError } from "@/lib/extension-dependency-plan";
import { BatchMemberInstallError } from "@/lib/extension-install-batch";
import {
  GrantRefreshRefusedError,
  GrantRefreshUnavailableError,
  resolveGatekeptInstallConfig,
} from "@/lib/gatekept-install";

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
/** Text no answer may carry: what a registry or the marketplace put into an error. */
const UPSTREAM = "GET https://registry.internal.example/ failed, token example-token-value";

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://inst.example/api/cli/extensions/install", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** Sends the good input while the batch fails with `error`. */
async function failWith(error: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  seams.install.mockRejectedValue(error);
  return await sendAndRead();
}

/** Sends the good input while the batch asks the marketplace, whose answers `fetchStub` gives. */
async function failAtMarketplace(fetchStub: typeof fetch): Promise<{ status: number; body: Record<string, unknown> }> {
  vi.stubGlobal("fetch", fetchStub);
  seams.install.mockImplementation(() => resolveGatekeptInstallConfig(PACKAGE, "1.2.3"));
  return await sendAndRead();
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

/** The tool's own error, as the marketplace sends it: an error result with a JSON text. */
const toolError = (payload: unknown) =>
  marketplace((id) =>
    Response.json({
      jsonrpc: "2.0",
      id,
      result: { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] },
    }),
  );
const httpAnswer = (status: number, headers?: Record<string, string>) =>
  marketplace(() => new Response(UPSTREAM, { status, headers }));
const rpcError = (code: number) =>
  marketplace((id) => Response.json({ jsonrpc: "2.0", id, error: { code, message: UPSTREAM } }));

async function sendAndRead(): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await POST(post(INPUT));
  const text = await res.text();
  for (const upstream of ["registry.internal.example", "example-token-value", "route.test.ts", "    at "]) {
    expect(text).not.toContain(upstream);
  }
  return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  seams.authorize.mockReset().mockResolvedValue({
    ok: true,
    actor: { userId: "admin-1", isPlatformAdmin: true, orgRole: "org_owner", organizationId: "org-1", via: "bearer" },
  });
  seams.install.mockReset().mockResolvedValue(RESULT);
});

afterEach(() => {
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

describe("a refused or failed install", () => {
  it("a package private to another vendor gives 403 with the batch's sentence", async () => {
    expect(await failWith(new PackageNotVisibleError(PACKAGE))).toEqual({
      status: 403,
      body: {
        code: "PACKAGE_NOT_VISIBLE",
        error: `Package ${PACKAGE} is private and not accessible from this instance.`,
      },
    });
  });

  it.each(["ROOT_KIND_NOT_ALLOWED", "ACCESS_TARGET_REQUIRED", "INSTALLED_VERSION_CONFLICT"] as const)(
    "the plan refusal %s gives 422 with the batch's sentence",
    async (code) => {
      expect(await failWith(new DependencyPlanError(code, "The planner's sentence."))).toEqual({
        status: 422,
        body: { code, error: "The planner's sentence." },
      });
    },
  );

  it.each(["REQUIRES_REBUILD", "AGENT_PACKAGE_CONTRACT_VIOLATION"])(
    "%s gives 422 with a sentence of this route",
    async (code) => {
      const { status, body } = await failWith(Object.assign(new Error(UPSTREAM), { code }));
      expect(status).toBe(422);
      expect(body.code).toBe(code);
      expect(body.error).toContain(`${PACKAGE}@1.2.3 cannot be installed`);
    },
  );

  const REGISTRY_DOWN = "request to https://registry.cinatra.ai/@example-org%2fplanner-agent failed";
  const coded = (code: string, message = UPSTREAM) => Object.assign(new Error(message), { code });
  const named = (name: string) => Object.assign(new Error(UPSTREAM), { name });

  it.each<[string, unknown, number, string]>([
    ["a package the registry does not have", coded("E404"), 404, "PACKAGE_NOT_FOUND"],
    ["a version the registry does not have", coded("ETARGET"), 404, "PACKAGE_NOT_FOUND"],
    ["a dependency range no version satisfies", coded("NO_SATISFYING_VERSION"), 404, "PACKAGE_NOT_FOUND"],
    ["a registry that refuses the credentials", coded("E401"), 409, "MARKETPLACE_NOT_CONNECTED"],
    ["a registry that refuses the package", coded("E403"), 403, "INSTALL_NOT_ALLOWED"],
    ["a registry that is down", coded("E503"), 503, "TEMPORARILY_UNAVAILABLE"],
    ["a registry that cannot be reached", coded("ECONNREFUSED", REGISTRY_DOWN), 503, "TEMPORARILY_UNAVAILABLE"],
    [
      "a registry that cannot be reached, as fetch reports it",
      new TypeError("fetch failed", { cause: coded("UND_ERR_CONNECT_TIMEOUT") }),
      503,
      "TEMPORARILY_UNAVAILABLE",
    ],
    [
      "a registry read the marketplace refuses with its code",
      coded("E401", "401 Unauthorized - cinatra.install_not_entitled"),
      403,
      "INSTALL_NOT_ALLOWED",
    ],
    ["an instance without credentials", named("VendorCredentialsMissingError"), 409, "MARKETPLACE_NOT_CONNECTED"],
    ["an instance without a namespace", coded("INSTANCE_NAMESPACE_NOT_CONFIGURED"), 409, "MARKETPLACE_NOT_CONNECTED"],
    ["registry settings that cannot be used", coded("REGISTRY_SETTINGS_UNUSABLE"), 409, "MARKETPLACE_NOT_CONNECTED"],
    ["any other error", new Error(UPSTREAM), 500, "INSTALL_FAILED"],
    ["an error with a code this route does not know", coded("EINTEGRITY"), 500, "INSTALL_FAILED"],
    ["a thrown text", UPSTREAM, 500, "INSTALL_FAILED"],
  ])("%s", async (_what, error, status, code) => {
    const answer = await failWith(error);
    expect(answer).toMatchObject({ status, body: { code } });
    expect(answer.body).not.toHaveProperty("rollbackIncomplete");
  });

  const refused: typeof fetch = async () => {
    throw new TypeError("fetch failed", { cause: new Error(UPSTREAM) });
  };
  const brokenOff = () =>
    new Response(new ReadableStream({ start: (stream) => stream.error(new TypeError("terminated")) }), {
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
    ["cannot be reached", refused, 503, "TEMPORARILY_UNAVAILABLE"],
    ["breaks off its answer", marketplace(brokenOff), 503, "TEMPORARILY_UNAVAILABLE"],
    ["loses the connection after its first answer", marketplace(() => refused("")), 503, "TEMPORARILY_UNAVAILABLE"],
    ["answers with malformed JSON", marketplace(() => new Response("{not", { headers: json })), 503, "TEMPORARILY_UNAVAILABLE"],
    ["speaks an unknown protocol revision", badRevision, 503, "TEMPORARILY_UNAVAILABLE"],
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
    ["refuses the sign-in by JSON-RPC", rpcError(-32010), 409, "MARKETPLACE_NOT_CONNECTED"],
    ["answers with another JSON-RPC error", rpcError(-32603), 502, "MARKETPLACE_ERROR"],
    [
      "authorizes nothing: not found, by status only",
      toolError({ message: UPSTREAM, data: { status: 404 } }),
      404,
      "PACKAGE_NOT_FOUND",
    ],
    ["fails in the tool without a code", toolError({ message: UPSTREAM }), 503, "TEMPORARILY_UNAVAILABLE"],
    [
      "refuses with a code this route does not know",
      toolError({ code: "cinatra.install_new_reason", data: { status: 404 } }),
      502,
      "MARKETPLACE_ERROR",
    ],
    [
      "answers the tool call with text that is not JSON",
      marketplace((id) => Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "no" }] } })),
      503,
      "TEMPORARILY_UNAVAILABLE",
    ],
    [
      "answers the tool call with nothing",
      marketplace((id) => Response.json({ jsonrpc: "2.0", id, result: { content: [] } })),
      503,
      "TEMPORARILY_UNAVAILABLE",
    ],
  ])("a marketplace that %s", async (_what, fetchStub, status, code) => {
    expect(await failAtMarketplace(fetchStub)).toMatchObject({ status, body: { code } });
  });

  it("a marketplace call that times out gives 503", async () => {
    // The client's own timeout is a minute long, so its error is given here.
    const timeout = Object.assign(new Error(UPSTREAM), { name: "SdkError", code: "REQUEST_TIMEOUT" });
    const client = { extensionInstallAuthorize: () => Promise.reject(timeout) };
    seams.install.mockImplementation(() =>
      resolveGatekeptInstallConfig(PACKAGE, "1.2.3", client as unknown as Parameters<typeof resolveGatekeptInstallConfig>[2]),
    );
    expect(await sendAndRead()).toMatchObject({ status: 503, body: { code: "TEMPORARILY_UNAVAILABLE" } });
  });

  it.each<[string, number, string]>([
    ["install_not_listed", 404, "PACKAGE_NOT_FOUND"],
    ["install_not_found", 404, "PACKAGE_NOT_FOUND"],
    ["invalid_package_name", 422, "PACKAGE_NOT_INSTALLABLE"],
    ["invalid_version", 422, "PACKAGE_NOT_INSTALLABLE"],
    ["install_closure_unresolved", 422, "PACKAGE_NOT_INSTALLABLE"],
    ["install_member_integrity_mismatch", 422, "PACKAGE_NOT_INSTALLABLE"],
    ["install_not_entitled", 403, "INSTALL_NOT_ALLOWED"],
    ["install_unauthenticated", 409, "MARKETPLACE_NOT_CONNECTED"],
    ["install_closure_changed", 503, "TEMPORARILY_UNAVAILABLE"],
    ["install_not_covered", 503, "TEMPORARILY_UNAVAILABLE"],
    ["install_rate_limited", 503, "TEMPORARILY_UNAVAILABLE"],
    ["install_proxy_unconfigured", 503, "TEMPORARILY_UNAVAILABLE"],
    ["install_upstream_unavailable", 503, "TEMPORARILY_UNAVAILABLE"],
  ])("the marketplace's code %s gives %i", async (contractCode, status, code) => {
    const fetchStub = toolError({ code: `cinatra.${contractCode}`, message: UPSTREAM });
    expect(await failAtMarketplace(fetchStub)).toMatchObject({ status, body: { code } });
  });

  it.each([new GrantRefreshUnavailableError(UPSTREAM), new GrantRefreshRefusedError(UPSTREAM, 409), coded("ECONNRESET")])(
    "a dependency that fails for a passing reason ($name) gives 503",
    async (cause) => {
      const error = new BatchMemberInstallError(UPSTREAM, "@example-org/dep", [], [], cause);
      expect(await failWith(error)).toMatchObject({ status: 503, body: { code: "TEMPORARILY_UNAVAILABLE" } });
    },
  );

  it("a dependency that fails after the install began gives 500 when a later try cannot help", async () => {
    const cause = Object.assign(new Error(UPSTREAM), { code: "E404", httpStatus: 503 });
    const error = new BatchMemberInstallError(UPSTREAM, "@example-org/dep", [], [], cause);
    expect(await failWith(error)).toEqual({
      status: 500,
      body: {
        code: "INSTALL_FAILED",
        error: `${PACKAGE}@1.2.3 could not be installed. The server log has the reason.`,
      },
    });
  });

  it("names the packages whose rollback did not finish", async () => {
    const error = Object.assign(new BatchMemberInstallError(UPSTREAM, PACKAGE, [], ["@example-org/dep"]), {
      rollbackIncomplete: ["@example-org/dep", UPSTREAM],
    });
    expect(await failWith(error)).toMatchObject({
      status: 500,
      body: { code: "INSTALL_FAILED", rollbackIncomplete: ["@example-org/dep"] },
    });
  });

  it("an unfinished rollback gives 500 also on a refusal that keeps its own code", async () => {
    const error = Object.assign(new Error(UPSTREAM), {
      code: "REQUIRES_REBUILD",
      rollbackIncomplete: ["@example-org/dep"],
    });
    expect(await failWith(error)).toMatchObject({
      status: 500,
      body: { code: "REQUIRES_REBUILD", rollbackIncomplete: ["@example-org/dep"] },
    });
  });
});
