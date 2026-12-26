// cinatra#6601 — the server-side road that sends an extension of this instance
// to the marketplace for review. The marketplace client is mocked; nothing
// here reaches a network.
import { createHash } from "node:crypto";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const requireAdminSession = vi.fn();
const revalidatePath = vi.fn();
const logAuditEvent = vi.fn();
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: () => requireAdminSession(),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (p: string) => revalidatePath(p),
}));
vi.mock("@/lib/authz", () => ({
  logAuditEvent: (e: unknown) => logAuditEvent(e),
  POLICY_VERSION: "test",
}));

// The stored-login road of an attached instance (the resolver itself is
// covered where it lives; here only its wiring into the submit road).
class VendorCredentialsMissingError extends Error {}
const readInstanceIdentity = vi.fn();
const resolveConsumerOrVendorMarketplaceToken = vi.fn();
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: () => readInstanceIdentity(),
}));
vi.mock("@/lib/marketplace-credentials", () => ({
  resolveConsumerOrVendorMarketplaceToken: (identity: unknown) =>
    resolveConsumerOrVendorMarketplaceToken(identity),
  VendorCredentialsMissingError,
}));

const TARBALL = Buffer.from("fake tarball bytes for a test package");

function pendingOutput(overrides: Record<string, unknown> = {}) {
  return {
    submission_id: "sub-1",
    target_final_identity: "@acme/foo@1.2.3",
    status: "pending",
    idempotent_replay: false,
    ...overrides,
  };
}

function makeDeps(
  overrides: Record<string, unknown> = {},
  fetchTarball: (input: { packageName: string; packageVersion: string }) => Promise<Buffer> = async () => TARBALL,
) {
  const extensionSubmitForReview = vi.fn(async (_input: Record<string, unknown>) => pendingOutput());
  const createClient = vi.fn(() => ({ extensionSubmitForReview }));
  const fetchTarballMock = vi.fn(fetchTarball);
  const deps = {
    resolveToken: vi.fn(async () => ({ ok: true as const, token: "fake-token" })),
    resolveRegistry: vi.fn(async () => ({
      ok: true as const,
      ownScope: "@acme",
      fetchTarball: fetchTarballMock,
    })),
    createClient,
    ...overrides,
  };
  return { deps, extensionSubmitForReview, createClient, fetchTarball: fetchTarballMock };
}

describe("submitExtensionForMarketplaceReview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates a pending submission with the namespace, name, version and the exact tarball bytes", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, extensionSubmitForReview, createClient, fetchTarball } = makeDeps();

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3", description: " A foo " },
      deps as never,
    );

    expect(result).toEqual({
      ok: true,
      submissionId: "sub-1",
      status: "pending",
      targetFinalIdentity: "@acme/foo@1.2.3",
      idempotentReplay: false,
    });
    expect(createClient).toHaveBeenCalledWith("fake-token");
    expect(fetchTarball).toHaveBeenCalledWith({ packageName: "@acme/foo", packageVersion: "1.2.3" });
    expect(extensionSubmitForReview).toHaveBeenCalledWith({
      namespace: "@acme",
      extension_name: "foo",
      version: "1.2.3",
      artifact_digest_sha256: createHash("sha256").update(TARBALL).digest("hex"),
      artifact_size_bytes: TARBALL.byteLength,
      tarball_base64: TARBALL.toString("base64"),
      description: "A foo",
    });
  });

  it("reports the same pending submission on an idempotent replay", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const extensionSubmitForReview = vi.fn(async (_input: Record<string, unknown>) =>
      pendingOutput({ submission_id: "sub-earlier", idempotent_replay: true }),
    );
    const { deps } = makeDeps({ createClient: vi.fn(() => ({ extensionSubmitForReview })) });

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toMatchObject({
      ok: true,
      submissionId: "sub-earlier",
      status: "pending",
      idempotentReplay: true,
    });
    expect(extensionSubmitForReview.mock.calls[0][0]).not.toHaveProperty("description");
  });

  // red-first-expect: to deeply equal
  it("passes the notices of the answer on to the caller: code and message only, bounded", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const notices = [
      { code: "lower_than_published", message: "Version 1.2.3 is lower than the published 2.0.0.", extra: "x" },
      { code: 7, message: "no string code" },
      null,
      { code: "c".repeat(80), message: "line\u0007" + "m".repeat(2000) },
      { code: "\u0007".repeat(64), message: "\u0007".repeat(1000) },
      ...Array.from({ length: 20 }, (_, i) => ({ code: `n${i}`, message: "more" })),
    ];
    const extensionSubmitForReview = vi.fn(async () => pendingOutput({ notices }));
    const { deps } = makeDeps({ createClient: vi.fn(() => ({ extensionSubmitForReview })) });

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    const passed = result.ok ? result.notices : undefined;
    expect(passed?.[0]).toEqual({
      code: "lower_than_published",
      message: "Version 1.2.3 is lower than the published 2.0.0.",
    });
    expect(passed?.[1]).toEqual({ code: "c".repeat(64), message: "line\\u0007" + "m".repeat(990) });
    // The limits hold for the text as written out; an escape is not cut in two.
    expect(passed?.[2]).toEqual({ code: "\\u0007".repeat(10), message: "\\u0007".repeat(166) });
    expect(passed).toHaveLength(16);
  });

  it("an answer without usable notices reads as before", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    for (const notices of [undefined, [], "text", [{ code: "only" }]]) {
      const extensionSubmitForReview = vi.fn(async () => pendingOutput({ notices }));
      const { deps } = makeDeps({ createClient: vi.fn(() => ({ extensionSubmitForReview })) });

      const result = await submitExtensionForMarketplaceReview(
        { packageName: "@acme/foo", packageVersion: "1.2.3" },
        deps as never,
      );

      expect(result).toMatchObject({ ok: true, submissionId: "sub-1" });
      expect(result).not.toHaveProperty("notices");
    }
  });

  it("refuses a package name without a scope before any marketplace call", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, createClient } = makeDeps();

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toEqual({ ok: false, code: "invalid-package-name" });
    expect(deps.resolveToken).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it.each(["latest", "01.2.3", "1.2.3-01", "1.2.3-alpha..1", "=1.2.3"])(
    "refuses the version %s, which is not a strict semver version, before any registry read",
    async (version) => {
      const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
      const { deps, createClient, fetchTarball } = makeDeps();

      const result = await submitExtensionForMarketplaceReview(
        { packageName: "@acme/foo", packageVersion: version },
        deps as never,
      );

      expect(result).toEqual({ ok: false, code: "invalid-version" });
      expect(deps.resolveToken).not.toHaveBeenCalled();
      expect(fetchTarball).not.toHaveBeenCalled();
      expect(createClient).not.toHaveBeenCalled();
    },
  );

  it("refuses a package outside the instance's own scope before anything is read or sent", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, createClient, fetchTarball } = makeDeps();

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@other/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toEqual({ ok: false, code: "not-own-package" });
    expect(deps.resolveToken).not.toHaveBeenCalled();
    expect(fetchTarball).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it("stops when no private registry is configured", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, createClient } = makeDeps({
      resolveRegistry: vi.fn(async () => ({ ok: false as const, code: "registry-not-configured" as const })),
    });

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toEqual({ ok: false, code: "registry-not-configured" });
    expect(deps.resolveToken).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it("stops when no marketplace login is available", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, createClient, fetchTarball } = makeDeps({
      resolveToken: vi.fn(async () => ({ ok: false as const, code: "credentials-missing" as const })),
    });

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toEqual({ ok: false, code: "credentials-missing" });
    expect(fetchTarball).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it("stops when the tarball cannot be read from the private registry", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, createClient } = makeDeps({}, async () => {
      throw new Error("404 not found");
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toEqual({ ok: false, code: "tarball-unavailable" });
    expect(createClient).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("returns submit-failed when the marketplace refuses the submission", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const extensionSubmitForReview = vi.fn(async () => {
      throw new Error("marketplace said no");
    });
    const { deps } = makeDeps({ createClient: vi.fn(() => ({ extensionSubmitForReview })) });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toEqual({ ok: false, code: "submit-failed" });
    errSpy.mockRestore();
  });
});

describe("the default marketplace login of the submit road", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses the shared resolver with the instance identity (stored login of an attached instance)", async () => {
    const { marketplaceSubmitDefaultDeps } = await import("../marketplace-submit");
    const identity = { instanceNamespace: "acme" };
    readInstanceIdentity.mockReturnValue(identity);
    resolveConsumerOrVendorMarketplaceToken.mockReturnValue("stored-login-token");

    await expect(marketplaceSubmitDefaultDeps.resolveToken()).resolves.toEqual({
      ok: true,
      token: "stored-login-token",
    });
    expect(resolveConsumerOrVendorMarketplaceToken).toHaveBeenCalledWith(identity);
  });

  it("maps a missing login to credentials-missing and a missing identity to identity-not-configured", async () => {
    const { marketplaceSubmitDefaultDeps } = await import("../marketplace-submit");
    readInstanceIdentity.mockReturnValue({ instanceNamespace: "acme" });
    resolveConsumerOrVendorMarketplaceToken.mockImplementation(() => {
      throw new VendorCredentialsMissingError("none");
    });
    await expect(marketplaceSubmitDefaultDeps.resolveToken()).resolves.toEqual({
      ok: false,
      code: "credentials-missing",
    });

    readInstanceIdentity.mockReturnValue(null);
    await expect(marketplaceSubmitDefaultDeps.resolveToken()).resolves.toEqual({
      ok: false,
      code: "identity-not-configured",
    });
  });
});

describe("the default private registry of the submit road", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("answers registry-not-configured when a production instance has no deployment registry config", async () => {
    class DeploymentRegistryConfigNotConfiguredError extends Error {}
    class PublishDestinationNotConfiguredError extends Error {}
    vi.doMock("@/lib/deployment-registry-config", () => ({ DeploymentRegistryConfigNotConfiguredError }));
    vi.doMock("../destination-resolver", () => ({
      PublishDestinationNotConfiguredError,
      resolvePublishDestination: vi.fn(async () => {
        throw new DeploymentRegistryConfigNotConfiguredError("not configured");
      }),
    }));
    const { marketplaceSubmitDefaultDeps } = await import("../marketplace-submit");

    await expect(marketplaceSubmitDefaultDeps.resolveRegistry()).resolves.toEqual({
      ok: false,
      code: "registry-not-configured",
    });
  });

  it("names the instance's own publish scope from the private destination", async () => {
    class DeploymentRegistryConfigNotConfiguredError extends Error {}
    class PublishDestinationNotConfiguredError extends Error {}
    vi.doMock("@/lib/deployment-registry-config", () => ({ DeploymentRegistryConfigNotConfiguredError }));
    vi.doMock("../destination-resolver", () => ({
      PublishDestinationNotConfiguredError,
      resolvePublishDestination: vi.fn(async () => ({
        registryUrl: "https://registry.example.test",
        packageScope: "@acme",
        token: "fake-registry-token",
        uiUrl: "https://registry.example.test",
      })),
    }));
    const { marketplaceSubmitDefaultDeps } = await import("../marketplace-submit");

    await expect(marketplaceSubmitDefaultDeps.resolveRegistry()).resolves.toMatchObject({
      ok: true,
      ownScope: "@acme",
    });
  });
});

describe("submitExtensionForReviewAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("requires an administrator before anything else", async () => {
    requireAdminSession.mockRejectedValue(new Error("not an admin"));
    const submit = vi.fn();
    vi.doMock("../marketplace-submit", () => ({ submitExtensionForMarketplaceReview: submit }));
    const { submitExtensionForReviewAction } = await import("../marketplace-submit-action");

    await expect(
      submitExtensionForReviewAction({ packageName: "@acme/foo", packageVersion: "1.2.3" }),
    ).rejects.toThrow("not an admin");
    expect(submit).not.toHaveBeenCalled();
  });

  it("returns the pending submission, refreshes the submissions page and writes an audit row", async () => {
    requireAdminSession.mockResolvedValue({ user: { id: "admin-1" } });
    const pending = {
      ok: true,
      submissionId: "sub-1",
      status: "pending",
      targetFinalIdentity: "@acme/foo@1.2.3",
      idempotentReplay: false,
    };
    vi.doMock("../marketplace-submit", () => ({
      submitExtensionForMarketplaceReview: vi.fn(async () => pending),
    }));
    const { submitExtensionForReviewAction } = await import("../marketplace-submit-action");

    const result = await submitExtensionForReviewAction({ packageName: " @acme/foo ", packageVersion: "1.2.3 " });

    expect(result).toEqual(pending);
    expect(revalidatePath).toHaveBeenCalledWith("/configuration/marketplace/submissions");
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceId: "@acme/foo",
        operation: "submit_for_review",
        metadata: expect.objectContaining({
          package_name: "@acme/foo",
          package_version: "1.2.3",
          submission_id: "sub-1",
          status: "pending",
        }),
      }),
    );
  });

  it("returns the refusal code and refreshes nothing when the submission fails", async () => {
    requireAdminSession.mockResolvedValue({ user: { id: "admin-1" } });
    vi.doMock("../marketplace-submit", () => ({
      submitExtensionForMarketplaceReview: vi.fn(async () => ({ ok: false, code: "credentials-missing" })),
    }));
    const { submitExtensionForReviewAction } = await import("../marketplace-submit-action");

    const result = await submitExtensionForReviewAction({ packageName: "@acme/foo", packageVersion: "1.2.3" });

    expect(result).toEqual({ ok: false, code: "credentials-missing" });
    expect(revalidatePath).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });
});
