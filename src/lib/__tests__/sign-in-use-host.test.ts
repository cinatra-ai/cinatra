import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const execute = vi.fn();
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: { execute } }));
const listInstalledExtensions = vi.fn();
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ listInstalledExtensions }));

import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";

const CONNECTOR = "@acme/login-connector";
const CLIENT = { clientId: "id", clientSecret: "secret" };

function supply(packageName: string, signInId: string, readClient: () => Promise<unknown>) {
  registerCapabilityProvider("sign-in-client", { packageName, impl: { signInId, readClient } });
}

function installation(packageName = CONNECTOR, id = "first", status = "active") {
  return { packageName, id, status, connectorConnectionDeclaration: { signInMethods: ["acme"] } };
}

function withOther(status = "active") {
  listInstalledExtensions.mockResolvedValue([installation(), installation("@acme/second", "second", status)]);
}

async function count(packageName = CONNECTOR, installationId?: string) {
  const host = await import("@/lib/sign-in-use-host").catch((error: unknown) => {
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    return expect.fail(`Could not import @/lib/sign-in-use-host: ${detail}`);
  });
  const { countPeopleWhoOnlySignInThrough } = host;
  expect(countPeopleWhoOnlySignInThrough).toBeTypeOf("function");
  return countPeopleWhoOnlySignInThrough(packageName, installationId);
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  __resetCapabilityRegistry();
  listInstalledExtensions.mockResolvedValue([installation()]);
  execute.mockReset();
  execute.mockResolvedValue({ rows: [{ people: 3 }] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("people who can sign in only through a package", () => {
  it("counts a live installation restored in another process without local registration", async () => {
    expect(await count()).toBe(3);
  });

  it("does not rely on another live package without a local registration", async () => {
    withOther();
    expect(await count()).toBe(3);
  });

  it("a locked sibling preserves the method only for a single-row removal", async () => {
    listInstalledExtensions.mockResolvedValue([installation(), installation(CONNECTOR, "second", "locked")]);
    expect(await count(CONNECTOR, "first")).toBe(0);
    expect(execute).not.toHaveBeenCalled();
    expect(await count()).toBe(3);
  });

  it("a sibling without the declaration cannot take over", async () => {
    listInstalledExtensions.mockResolvedValue([
      installation(), { ...installation(CONNECTOR, "second"), connectorConnectionDeclaration: {} },
    ]);
    expect(await count(CONNECTOR, "first")).toBe(3);
  });

  const malformed = [
    false, 1, "acme", [], Object.assign(new Date(), { signInMethods: ["acme"] }),
    ...[null, "acme", [], [""], ["acme", 1], ["acme", " acme"], ["acme", "Acme"], ["acme", "-bad"]]
      .map((signInMethods) => ({ signInMethods })),
  ];

  it.each([null, undefined])("skips a declaration that is %s", async (connectorConnectionDeclaration) => {
    listInstalledExtensions.mockResolvedValue([{ ...installation(), connectorConnectionDeclaration }]);
    expect(await count()).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects malformed signInMethods on a live row being removed", async () => {
    for (const connectorConnectionDeclaration of malformed) {
      listInstalledExtensions.mockResolvedValue([{ ...installation(), connectorConnectionDeclaration }]);
      await expect(count()).rejects.toThrow("Invalid signInMethods");
      await expect(count(CONNECTOR, "first")).rejects.toThrow("Invalid signInMethods");
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([CONNECTOR, "@acme/second"])(
    "does not credit a remaining row of %s with malformed signInMethods",
    async (packageName) => {
      supply(packageName, "acme", async () => CLIENT);
      for (const connectorConnectionDeclaration of malformed) {
        listInstalledExtensions.mockResolvedValue([
          installation(),
          { ...installation(packageName, "second"), connectorConnectionDeclaration },
        ]);
        expect(await count(CONNECTOR, "first")).toBe(3);
      }
    },
  );

  it("ignores a registered client without a stored method", async () => {
    supply(CONNECTOR, "acme", async () => CLIENT);
    listInstalledExtensions.mockResolvedValue([{ ...installation(), connectorConnectionDeclaration: {} }]);
    expect(await count()).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects a missing account count", async () => {
    supply(CONNECTOR, "acme", async () => CLIENT);
    execute.mockResolvedValue({ rows: [{}] });
    await expect(count()).rejects.toThrow("Invalid sign-in account count");
  });

  it("counts the accounts of the method that the package offers", async () => {
    supply(CONNECTOR, "acme", async () => CLIENT);
    expect(await count()).toBe(3);
    expect(console.warn).not.toHaveBeenCalled();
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

  describe.each([CONNECTOR, "@acme/second"])("client supplied by %s", (packageName) => {
    const replacement = packageName !== CONNECTOR;
    beforeEach(() => {
      if (replacement) {
        supply(CONNECTOR, "acme", async () => CLIENT);
        withOther();
      }
    });

    it.each([
      { name: "missing id", client: { clientSecret: "secret" } },
      { name: "missing secret", client: { clientId: "id" } },
      ...[undefined, "", "   ", "\t", "\n"].flatMap((value) =>
        ["clientId", "clientSecret"].map((field) => ({
          name: `${field} = ${JSON.stringify(value)}`,
          client: { ...CLIENT, [field]: value },
        })),
      ),
    ])("is incomplete with $name", async ({ client }) => {
      supply(packageName, "acme", async () => client);
      expect(await count()).toBe(replacement ? 3 : 0);
      expect(console.warn).not.toHaveBeenCalled();
    });

    it.each([
      { name: "undefined", client: undefined },
      { name: "string", client: "client" },
      { name: "array", client: [] },
      ...[1, null].flatMap((value) =>
        ["clientId", "clientSecret"].map((field) => ({
          name: `${field} = ${value}`,
          client: { ...CLIENT, [field]: value },
        })),
      ),
    ])("is unreadable for $name", async ({ client }) => {
      supply(packageName, "acme", async () => client);
      expect(await count()).toBe(3);
      expect(console.warn).toHaveBeenCalledTimes(1);
    });

    it.each(["synchronous", "asynchronous"])("counts on a %s throw", async (kind) => {
      vi.useFakeTimers();
      const error = new Error("store down");
      supply(packageName, "acme", () => {
        if (kind === "synchronous") throw error;
        return Promise.reject(error);
      });
      expect(await count()).toBe(3);
      expect(console.warn).toHaveBeenCalledTimes(1);
      expect(console.warn).toHaveBeenCalledWith("[sign-in-use]", "read client", packageName, error);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("counts after ten seconds and ignores a late rejection", async () => {
      vi.useFakeTimers();
      const started = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<never>();
      supply(packageName, "acme", () => {
        started.resolve();
        return pending.promise;
      });
      const settled = vi.fn();
      const result = count().then(settled);
      await started.promise;
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(console.warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(console.warn).toHaveBeenCalledTimes(1);
      await result;
      expect(settled).toHaveBeenCalledWith(3);
      expect(vi.getTimerCount()).toBe(0);
      pending.reject(new Error("late rejection"));
      await vi.advanceTimersByTimeAsync(0);
      expect(console.warn).toHaveBeenCalledTimes(1);
    });
  });

  it("is 0 when another package supplies a client for the same method", async () => {
    supply(CONNECTOR, "acme", async () => CLIENT);
    withOther();
    supply("@acme/second", "acme", async () => CLIENT);
    expect(await count()).toBe(0);
  });

  it("counts when the other package has no client", async () => {
    supply(CONNECTOR, "acme", async () => CLIENT);
    withOther();
    supply("@acme/second", "acme", async () => null);
    expect(await count()).toBe(3);
  });

  it.each(["archived", "not installed"] as const)(
    "counts when the other package is still registered here but is %s",
    async (stored) => {
      if (stored === "archived") withOther("archived");
      supply(CONNECTOR, "acme", async () => CLIENT);
      supply("@acme/second", "acme", async () => CLIENT);
      expect(await count()).toBe(3);
    },
  );

  it("rejects when the installation rows cannot be read", async () => {
    supply(CONNECTOR, "acme", async () => CLIENT);
    withOther();
    supply("@acme/second", "acme", async () => CLIENT);
    const error = new Error("installation read failed");
    listInstalledExtensions.mockRejectedValue(error);
    await expect(count()).rejects.toBe(error);
  });

  it("does not take another method for the same one", async () => {
    supply(CONNECTOR, "acme", async () => CLIENT);
    withOther();
    supply("@acme/second", "other", async () => CLIENT);
    expect(await count()).toBe(3);
  });

  it("rejects when the accounts cannot be read", async () => {
    supply(CONNECTOR, "acme", async () => CLIENT);
    const error = new Error("account read failed");
    execute.mockRejectedValue(error);
    await expect(count()).rejects.toBe(error);
  });
});
