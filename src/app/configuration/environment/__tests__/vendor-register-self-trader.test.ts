/**
 * The two callers of `vendor_register_self` send the person's own trader
 * declaration (marketplace#354): the first-run name step with a marketplace
 * token, and the publish card's registration.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const registerMock = vi.fn();
const writeIdentityMock = vi.fn();
const state = vi.hoisted(() => ({ identity: null as Record<string, unknown> | null }));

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
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(async () => ({ user: { id: "user-1", email: "operator@example.com" } })),
}));
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: () => state.identity,
  writeInstanceIdentity: (...args: unknown[]) => writeIdentityMock(...args),
  buildFreshInstanceIdentityDurableFields: () => ({}),
}));
vi.mock("@/lib/instance-identity-cache", () => ({ invalidateInstanceIdentityCache: vi.fn() }));
vi.mock("@/lib/instance-secrets", () => ({
  encryptSecret: (value: string) => ({ ciphertext: `enc:${value}`, iv: "iv" }),
}));
vi.mock("@/lib/instance-identity-deferred-write", () => ({ persistDeferredInstanceIdentity: vi.fn() }));
vi.mock("@/lib/instance-identity-write-lock", () => ({
  withInstanceIdentityWriteLock: (run: () => Promise<unknown>) => run(),
}));
vi.mock("@/lib/marketplace-terms", () => ({
  getMarketplaceTermsAcceptance: () => ({ termsVersion: "1.0.0", termsDigest: "abc", termsUrl: "" }),
}));
vi.mock("@/lib/marketplace-env-conflict", () => ({ detectMarketplaceEnvConflict: () => null }));
vi.mock("@/lib/marketplace-reconcile", () => ({
  reconcileRemoteFromVendorGet: () => ({ status: "connected" }),
  reconcileRemoteOnFailure: vi.fn(),
}));
vi.mock("@cinatra-ai/marketplace-mcp-client/http-client", () => ({
  createHttpMarketplaceMcpClient: () => ({ vendorRegisterSelf: registerMock }),
}));

import { saveInstanceIdentityAction } from "@/app/setup/name/actions";
import { SETUP_ERROR_MESSAGES } from "@/app/setup/setup-flash";
import { requestMarketplacePublishAction } from "../marketplace-publish-actions";
import { REGISTRIES_FLASH_TOASTS } from "../registries-flash";

const REGISTERED = {
  vendor_id: 7,
  namespace: "@acme-group",
  tier: "free",
  state: "active",
  profile_visibility: "private",
  published_count: 0,
  has_registry_token: true,
  registry_url: "https://registry.example.test",
  registry_token: { plaintext_token: "tok", token_id: "1", is_stub: false },
};

/** The client's error for a refusal: the marketplace's adapter passes the message only. */
function refusal(detail: string): Error {
  return Object.assign(new Error(`Marketplace vendor_register_self returned an error: ${detail}`), {
    httpStatus: 502,
    responseBody: detail,
  });
}

async function target(run: () => Promise<void>): Promise<string> {
  try {
    await run();
  } catch (err) {
    if (err instanceof RedirectSignal) return err.url;
    throw err;
  }
  throw new Error("the action did not redirect");
}

function form(fields: Record<string, string>, trader?: string): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  if (trader !== undefined) data.set("is_trader", trader);
  return data;
}

beforeEach(() => {
  vi.stubEnv("MARKETPLACE_INSTANCE_TOKEN", "instance-token");
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "0123456789abcdef0123456789abcdef");
  vi.spyOn(console, "error").mockImplementation(() => {});
  registerMock.mockReset().mockResolvedValue(REGISTERED);
  writeIdentityMock.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("first-run name step with a marketplace token", () => {
  const save = (trader?: string) =>
    target(() =>
      saveInstanceIdentityAction(
        form({ instanceDisplayName: "ACME Group", instanceNamespace: "acme-group" }, trader),
      ),
    );

  beforeEach(() => {
    state.identity = null;
  });

  it.each([
    ["yes", true],
    ["no", false],
  ])("sends the answer %s as is_trader: %s", async (answer, sent) => {
    expect(await save(answer)).toBe("/setup");
    expect(registerMock).toHaveBeenCalledTimes(1);
    expect(registerMock.mock.calls[0][0]).toMatchObject({ is_trader: sent, namespace: "@acme-group" });
  });

  it.each([undefined, "", "true"])("calls no marketplace when the answer is %j", async (answer) => {
    expect(await save(answer)).toBe("/setup/name?error=trader-required");
    expect(registerMock).not.toHaveBeenCalled();
    expect(writeIdentityMock).not.toHaveBeenCalled();
    expect(SETUP_ERROR_MESSAGES).toHaveProperty(
      "trader-required",
      expect.stringContaining("whether you act as a trader"),
    );
  });
});

describe("publish card registration", () => {
  const TAB = "/configuration/environment?tab=registries";
  const publish = (trader?: string) =>
    target(() => requestMarketplacePublishAction(form({ termsAccepted: "on" }, trader)));

  beforeEach(() => {
    state.identity = { instanceNamespace: "acme-group", instanceDisplayName: "ACME Group" };
  });

  it.each([
    ["yes", true],
    ["no", false],
  ])("sends the answer %s as is_trader: %s", async (answer, sent) => {
    expect(await publish(answer)).toBe(`${TAB}&publish_ok=1`);
    expect(registerMock.mock.calls[0][0]).toMatchObject({ is_trader: sent });
  });

  it("sends no declaration when the person gave none", async () => {
    expect(await publish()).toBe(`${TAB}&publish_ok=1`);
    expect(registerMock.mock.calls[0][0]).not.toHaveProperty("is_trader");
  });

  it("refuses a value that is not an answer before the marketplace call", async () => {
    expect(await publish("true")).toBe(`${TAB}&publish_error=trader_required`);
    expect(registerMock).not.toHaveBeenCalled();
  });

  it.each([
    "is_trader is required: declare whether you act as a trader (true or false).",
    '{"code":"cinatra.is_trader_required","message":"refused"}',
  ])("names the missing declaration when the marketplace refuses with %j", async (detail) => {
    registerMock.mockRejectedValue(refusal(detail));
    expect(await publish()).toBe(`${TAB}&publish_error=trader_required`);
    const toast = REGISTRIES_FLASH_TOASTS.find(
      (entry) => entry.param === "publish_error" && entry.value === "trader_required",
    );
    expect(toast?.message).toContain("Answer the question in the Cinatra Marketplace card");
  });

  it("keeps the general failure for every other refusal", async () => {
    registerMock.mockRejectedValue(refusal("is_trader must be true or false."));
    expect(await publish("yes")).toBe(`${TAB}&publish_error=submit_failed`);
  });
});
