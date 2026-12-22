// cinatra#6601 — the server-side road that sends an extension of this instance
// to the marketplace for review. The marketplace client is mocked; nothing
// here reaches a network.
// red-first-expect: Cannot find module '/src/marketplace-submit'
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

function makeDeps(overrides: Record<string, unknown> = {}) {
  const extensionSubmitForReview = vi.fn(async () => pendingOutput());
  const createClient = vi.fn(() => ({ extensionSubmitForReview }));
  const deps = {
    resolveToken: vi.fn(async () => ({ ok: true as const, token: "fake-token" })),
    fetchTarball: vi.fn(async () => ({ ok: true as const, bytes: TARBALL })),
    createClient,
    ...overrides,
  };
  return { deps, extensionSubmitForReview, createClient };
}

describe("submitExtensionForMarketplaceReview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates a pending submission with the namespace, name, version and the exact tarball bytes", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, extensionSubmitForReview, createClient } = makeDeps();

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
    expect(deps.fetchTarball).toHaveBeenCalledWith({ packageName: "@acme/foo", packageVersion: "1.2.3" });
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
    const extensionSubmitForReview = vi.fn(async (_input: Record<string, unknown>) => pendingOutput({ idempotent_replay: true }));
    const { deps } = makeDeps({ createClient: vi.fn(() => ({ extensionSubmitForReview })) });

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toMatchObject({ ok: true, status: "pending", idempotentReplay: true });
    expect(extensionSubmitForReview.mock.calls[0][0]).not.toHaveProperty("description");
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

  it("refuses a version that is not semver", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, createClient } = makeDeps();

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "latest" },
      deps as never,
    );

    expect(result).toEqual({ ok: false, code: "invalid-version" });
    expect(createClient).not.toHaveBeenCalled();
  });

  it("stops when no marketplace login is available", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, createClient } = makeDeps({
      resolveToken: vi.fn(async () => ({ ok: false as const, code: "credentials-missing" as const })),
    });

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toEqual({ ok: false, code: "credentials-missing" });
    expect(deps.fetchTarball).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it("stops when the tarball cannot be read from the private registry", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, createClient } = makeDeps({
      fetchTarball: vi.fn(async () => ({ ok: false as const, code: "tarball-unavailable" as const })),
    });

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toEqual({ ok: false, code: "tarball-unavailable" });
    expect(createClient).not.toHaveBeenCalled();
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

    const result = await submitExtensionForReviewAction({ packageName: "@acme/foo", packageVersion: "1.2.3" });

    expect(result).toEqual(pending);
    expect(revalidatePath).toHaveBeenCalledWith("/configuration/marketplace/submissions");
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceId: "@acme/foo",
        operation: "submit_for_review",
        metadata: expect.objectContaining({ submission_id: "sub-1", status: "pending" }),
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
