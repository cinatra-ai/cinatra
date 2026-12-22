// cinatra#6600: on an attached instance WITHOUT `MARKETPLACE_INSTANCE_TOKEN`,
// vendor status, profile visibility and registry token rotation use the
// instance's stored marketplace login; a token set in the environment still
// wins. The shipped client talks to a local stand-in that records the
// Authorization header; the stored login is a fake app password.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  identity: null as Record<string, unknown> | null,
  writes: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/instance-identity-store", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/instance-identity-store")>()),
  readInstanceIdentity: () => h.identity,
  writeInstanceIdentity: (next: Record<string, unknown>) => {
    h.writes.push(next);
    h.identity = next;
  },
}));
vi.mock("@/lib/instance-identity-cache", () => ({ invalidateInstanceIdentityCache: () => undefined }));
vi.mock("@/lib/auth-session", () => ({ requireAdminSession: async () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));

import {
  readMarketplaceVendorStatus,
  rotateMarketplaceRegistryTokenAction,
  setMarketplaceProfileVisibilityAction,
} from "../marketplace-publish-actions";
import {
  FAKE_ENCRYPTION_KEY,
  STORED_LOGIN_HEADER,
  attachedIdentity,
  registryOnlyIdentity,
  saveMarketplaceEnv,
  startMarketplaceStub,
  type MarketplaceStub,
} from "../../marketplace/__tests__/stored-login-marketplace-stub";

const REGISTRY_ENV = ["CINATRA_AGENT_REGISTRY_TOKEN", "CINATRA_AGENT_REGISTRY_URL", "CINATRA_AGENT_REGISTRY_SCOPE"] as const;

let stub: MarketplaceStub;
let restoreEnv: () => void;
let savedRegistryEnv: Record<string, string | undefined>;

beforeEach(async () => {
  restoreEnv = saveMarketplaceEnv();
  savedRegistryEnv = Object.fromEntries(REGISTRY_ENV.map((k) => [k, process.env[k]]));
  for (const k of REGISTRY_ENV) delete process.env[k];
  delete process.env.MARKETPLACE_INSTANCE_TOKEN;
  process.env.CINATRA_ENCRYPTION_KEY = FAKE_ENCRYPTION_KEY;
  h.identity = attachedIdentity();
  h.writes = [];
  stub = await startMarketplaceStub();
});

afterEach(async () => {
  await stub.stop();
  restoreEnv();
  for (const k of REGISTRY_ENV) {
    if (savedRegistryEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedRegistryEnv[k];
  }
});

describe("vendor status (readMarketplaceVendorStatus)", () => {
  it("reads the vendor record with the stored login when no env token is set", async () => {
    const status = await readMarketplaceVendorStatus();
    expect(status).toMatchObject({ namespace: "@acme", state: "approved", profileVisibility: "public" });
    expect(stub.calls.map((c) => [c.tool, c.authorization])).toEqual([
      ["cinatra-vendor-get-self", STORED_LOGIN_HEADER],
    ]);
  });

  // red-first-pin: an env token still takes precedence
  it("an env token still takes precedence", async () => {
    process.env.MARKETPLACE_INSTANCE_TOKEN = "fake-env-instance-token";
    await readMarketplaceVendorStatus();
    expect(stub.calls.map((c) => c.authorization)).toEqual(["Bearer fake-env-instance-token"]);
  });

  // red-first-pin: stays not connected on an instance with no login at all
  it("stays not connected on an instance with no login at all", async () => {
    h.identity = null;
    expect(await readMarketplaceVendorStatus()).toBeNull();
    expect(stub.calls).toEqual([]);
  });
});

describe("an unattached instance with only a private registry credential", () => {
  it("never sends that credential to the marketplace (status, visibility, rotation)", async () => {
    h.identity = registryOnlyIdentity();
    expect(await readMarketplaceVendorStatus()).toBeNull();
    const form = new FormData();
    form.set("visibility", "private");
    await expect(setMarketplaceProfileVisibilityAction(form)).rejects.toThrow(
      "REDIRECT:/configuration/environment?tab=registries&visibility_error=set_failed",
    );
    await expect(rotateMarketplaceRegistryTokenAction()).rejects.toThrow(
      "REDIRECT:/configuration/environment?tab=registries&rotate_error=marketplace_unavailable",
    );
    expect(stub.calls).toEqual([]);
    expect(h.writes).toEqual([]);
  });
});

describe("profile visibility (setMarketplaceProfileVisibilityAction)", () => {
  it("sets the visibility with the stored login", async () => {
    const form = new FormData();
    form.set("visibility", "private");
    await expect(setMarketplaceProfileVisibilityAction(form)).rejects.toThrow(
      "REDIRECT:/configuration/environment?tab=registries&visibility_ok=1",
    );
    expect(stub.calls).toEqual([
      { tool: "cinatra-vendor-profile-visibility-set", authorization: STORED_LOGIN_HEADER, args: { visibility: "private" } },
    ]);
  });
});

describe("registry token rotation (rotateMarketplaceRegistryTokenAction)", () => {
  it("rotates with the stored login and stores the new registry token", async () => {
    const loginBefore = (h.identity as Record<string, unknown>).consumerAttachment;
    await expect(rotateMarketplaceRegistryTokenAction()).rejects.toThrow(
      "REDIRECT:/configuration/environment?tab=registries&rotate_ok=1",
    );
    expect(stub.calls.map((c) => [c.tool, c.authorization])).toEqual([
      ["cinatra-vendor-registry-token-rotate-self", STORED_LOGIN_HEADER],
      ["cinatra-vendor-get-self", STORED_LOGIN_HEADER],
    ]);
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0].tokenCiphertext).toEqual(expect.any(String));
    expect(h.writes[0].tokenCiphertext).not.toBe("");
    // The stored marketplace login itself is kept unchanged.
    expect(h.writes[0].consumerAttachment).toEqual(loginBefore);
  });
});
