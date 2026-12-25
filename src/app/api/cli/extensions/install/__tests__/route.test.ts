// POST /api/cli/extensions/install (cinatra#4920) — who may call it, which input
// it takes, the one call of the shared install batch, and what each outcome of
// the batch answers. The origin guard, the error classes and the marketplace
// failure classifier are the real ones; the caller check and the batch are not.

import { beforeEach, describe, expect, it, vi } from "vitest";

const seams = vi.hoisted(() => ({
  authorize: vi.fn(),
  install: vi.fn(),
  handlersRegistered: false,
}));

vi.mock("@/lib/cli-api/route-guard", () => ({ authorizeCliRequest: seams.authorize }));
vi.mock("@cinatra-ai/extensions/handler-bootstrap", () => {
  seams.handlersRegistered = true;
  return {};
});
vi.mock("@/lib/extension-install-batch", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  installExtensionWithDependencies: seams.install,
}));

import { PackageNotVisibleError } from "@cinatra-ai/extensions/package-visibility";
import { DependencyPlanError } from "@/lib/extension-dependency-plan";
import { BatchMemberInstallError } from "@/lib/extension-install-batch";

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

/** An error shaped as the marketplace client throws it. */
function marketplaceError(httpStatus: number, responseBody: string): Error {
  return Object.assign(new Error(UPSTREAM), { httpStatus, responseBody });
}

/** Sends the good input while the batch fails with `error`. */
async function failWith(error: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  seams.install.mockRejectedValue(error);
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
    let registeredBefore = false;
    seams.install.mockImplementation(async () => {
      registeredBefore = seams.handlersRegistered;
      return RESULT;
    });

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
    expect(registeredBefore).toBe(true);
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

  it.each<[string, unknown, number, string]>([
    ["a package the registry does not have", Object.assign(new Error(UPSTREAM), { code: "E404" }), 404, "PACKAGE_NOT_FOUND"],
    ["a package the marketplace does not list", marketplaceError(502, "cinatra.install_not_listed"), 404, "PACKAGE_NOT_FOUND"],
    ["a package this instance is not entitled to", marketplaceError(502, "cinatra.install_not_entitled"), 403, "INSTALL_NOT_ALLOWED"],
    ["a marketplace connection that is not valid", marketplaceError(502, "cinatra.app_password_revoke_failed"), 409, "MARKETPLACE_NOT_CONNECTED"],
    ["a marketplace that is down", marketplaceError(503, UPSTREAM), 503, "TEMPORARILY_UNAVAILABLE"],
    ["any other error", new Error(UPSTREAM), 500, "INSTALL_FAILED"],
    ["a thrown text", UPSTREAM, 500, "INSTALL_FAILED"],
  ])("%s", async (_what, error, status, code) => {
    const answer = await failWith(error);
    expect(answer).toMatchObject({ status, body: { code } });
    expect(answer.body).not.toHaveProperty("rollbackIncomplete");
  });

  it("a dependency that fails after the install began gives 500, whatever its cause says", async () => {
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
