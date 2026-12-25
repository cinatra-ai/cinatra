import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const execute = vi.fn();
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: { execute } }));

import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";

const CONNECTOR = "@acme/login-connector";
const CLIENT = { clientId: "id", clientSecret: "secret" };

function supply(packageName: string, signInId: string, readClient: () => Promise<unknown>) {
  registerCapabilityProvider("sign-in-client", { packageName, impl: { signInId, readClient } });
}

async function count(packageName = CONNECTOR) {
  const { countPeopleWhoOnlySignInThrough } = await import("@/lib/sign-in-use-host");
  return countPeopleWhoOnlySignInThrough(packageName);
}

beforeEach(() => {
  __resetCapabilityRegistry();
  execute.mockReset();
  execute.mockResolvedValue({ rows: [{ people: 3 }] });
});

describe("people who can sign in only through a package", () => {
  it("counts the accounts of the method that the package offers", async () => {
    supply(CONNECTOR, "acme", async () => CLIENT);
    expect(await count()).toBe(3);
  });

  it("is 0 for a package without a sign-in method, and reads no accounts", async () => {
    supply(CONNECTOR, "acme", async () => CLIENT);
    expect(await count("@acme/other")).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it("is 0 while the package has no client: the sign-in page does not offer it", async () => {
    supply(CONNECTOR, "acme", async () => null);
    expect(await count()).toBe(0);
  });

  it("counts when the client cannot be read", async () => {
    supply(CONNECTOR, "acme", async () => {
      throw new Error("store down");
    });
    expect(await count()).toBe(3);
  });

  it("is 0 when another package supplies a client for the same method", async () => {
    supply(CONNECTOR, "acme", async () => CLIENT);
    supply("@acme/second", "acme", async () => CLIENT);
    expect(await count()).toBe(0);
  });

  it.each([
    ["has no client", async () => null],
    [
      "cannot be read",
      async () => {
        throw new Error("store down");
      },
    ],
  ])("counts when the other package %s", async (_name, readClient) => {
    supply(CONNECTOR, "acme", async () => CLIENT);
    supply("@acme/second", "acme", readClient);
    expect(await count()).toBe(3);
  });

  it("does not take another method for the same one", async () => {
    supply(CONNECTOR, "acme", async () => CLIENT);
    supply("@acme/second", "other", async () => CLIENT);
    expect(await count()).toBe(3);
  });

  it("rejects when the accounts cannot be read", async () => {
    supply(CONNECTOR, "acme", async () => CLIENT);
    execute.mockRejectedValue(new Error("db down"));
    await expect(count()).rejects.toThrow("db down");
  });
});
