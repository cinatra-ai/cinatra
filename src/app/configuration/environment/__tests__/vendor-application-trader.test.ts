/**
 * applyVendorApplicationAction trader declaration (marketplace#354).
 *
 * The apply form asks the required question "Do you act as a trader?". The
 * action refuses an application without a yes/no answer (no marketplace call,
 * no local state write) and sends the answer as the boolean `is_trader` in the
 * existing vendor_application_apply request.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const applyMock = vi.fn();
const writeIdentityMock = vi.fn();

class RedirectSignal extends Error {
  constructor(public url: string) {
    super(`redirect:${url}`);
  }
}

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new RedirectSignal(url);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({ requireAdminSession: vi.fn(async () => undefined) }));
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: () => ({
    instanceNamespace: "acme",
    instanceDisplayName: "ACME Group",
    firstPublishedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    vendorState: "none",
  }),
  writeInstanceIdentity: (...args: unknown[]) => writeIdentityMock(...args),
  readRawInstanceIdentitySnapshot: vi.fn(),
  compareAndSwapInstanceIdentity: vi.fn(),
  decryptInstanceAttachSecret: vi.fn(),
  CONSUMER_MARKETPLACE_TOKEN_AAD: "consumer.marketplace",
  CONSUMER_VERDACCIO_TOKEN_AAD: "consumer.verdaccio",
}));
vi.mock("@/lib/instance-identity-cache", () => ({ invalidateInstanceIdentityCache: vi.fn() }));
vi.mock("@/lib/instance-secrets", () => ({ encryptSecret: vi.fn() }));
vi.mock("@/lib/gatekept-install", () => ({ isGatekeptInstallEnabled: () => false }));
vi.mock("@/lib/marketplace-credentials", () => ({
  resolveConsumerOrVendorMarketplaceToken: () => "test-token",
  VendorCredentialsMissingError: class extends Error {},
}));
vi.mock("@/lib/marketplace-terms", () => ({
  getMarketplaceTermsAcceptance: () => ({ termsVersion: "1.0.0", termsDigest: "sha256:abc" }),
}));
vi.mock("@cinatra-ai/marketplace-mcp-client/http-client", () => ({
  createHttpMarketplaceMcpClient: () => ({ vendorApplicationApply: applyMock }),
}));
vi.mock("../vendor-application-rollback", () => ({ attemptPersistFirstRollback: vi.fn() }));

function applyForm(trader?: string): FormData {
  const form = new FormData();
  form.set("tier", "free");
  form.set("termsAccepted", "on");
  form.set("display_name", "ACME Group");
  form.set("terms_version", "1.0.0");
  form.set("terms_digest", "sha256:abc");
  if (trader !== undefined) {
    form.set("is_trader", trader);
  }
  return form;
}

async function runApply(form: FormData): Promise<string> {
  const { applyVendorApplicationAction } = await import("../vendor-application-actions");
  try {
    await applyVendorApplicationAction(form);
  } catch (err) {
    if (err instanceof RedirectSignal) {
      return err.url;
    }
    throw err;
  }
  throw new Error("the action did not redirect");
}

beforeEach(() => {
  applyMock.mockReset();
  writeIdentityMock.mockReset();
  // A structured terms answer ends the action right after the request, which
  // is all these tests need to read.
  applyMock.mockResolvedValue({ error_code: "TERMS_VERSION_STALE" });
});

describe("applyVendorApplicationAction trader declaration", () => {
  it.each([undefined, "", "maybe", "true"])(
    "refuses an application whose trader answer is %j",
    async (answer) => {
      const url = await runApply(applyForm(answer));
      expect(url).toContain("vendor_application_error=trader-required");
      expect(applyMock).not.toHaveBeenCalled();
      expect(writeIdentityMock).not.toHaveBeenCalled();
    },
  );

  it("sends is_trader: true for the answer yes", async () => {
    await runApply(applyForm("yes"));
    expect(applyMock).toHaveBeenCalledTimes(1);
    expect(applyMock.mock.calls[0][0]).toMatchObject({ is_trader: true, display_name: "ACME Group" });
  });

  it("sends is_trader: false for the answer no", async () => {
    await runApply(applyForm("no"));
    expect(applyMock).toHaveBeenCalledTimes(1);
    expect(applyMock.mock.calls[0][0]).toMatchObject({ is_trader: false });
  });
});
