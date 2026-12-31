// red-first-expect: Cannot find package
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { connectorConnectionProblems } from "../../../scripts/extensions/lib/connector-connection-fields.mjs";

vi.mock("server-only", () => ({}));
const execute = vi.fn();
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: { execute } }));
const readRows = vi.fn();
const readDeclarations = vi.fn();
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: readRows, readStoredConnectionDeclarations: readDeclarations,
}));
const resolveAnchors = vi.fn();
const makeDefaultInstallAnchorsResolver = vi.fn(async () => resolveAnchors);
vi.mock("@/lib/extension-install-anchor", async (original) => ({
  ...await original<Record<string, unknown>>(),
  makeDefaultInstallAnchorsResolver,
}));

const CONNECTOR = "@acme/login-connector";

/** An installation of one organization that offers the method "acme". */
function installation(id: string, other: Record<string, unknown> = {}) {
  return {
    packageName: CONNECTOR, id, status: "active", isDefault: true,
    ownerLevel: "organization", ownerId: "org-" + id, organizationId: "org-" + id,
    source: { type: "verdaccio" }, stored: object({ signInMethods: ["acme"] }), ...other,
  };
}
const object = (declaration: Record<string, unknown>) => ({ state: "object", declaration });
const without = { stored: object({ connectionKeys: ["acme"] }) };

/** The installations of the package, with what the store reads from their declaration column. */
function installed(...rows: ReturnType<typeof installation>[]) {
  readRows.mockResolvedValue(rows);
  readDeclarations.mockResolvedValue(new Map(rows.map((row) => [row.id, row.stored])));
}

async function count(installationId?: string) {
  const host = await import("@/lib/sign-in-use-host");
  return host.countPeopleWhoOnlySignInThrough(CONNECTOR, installationId);
}

beforeEach(() => {
  vi.clearAllMocks();
  resolveAnchors.mockReset().mockResolvedValue([{ installId: "b" }]);
  readRows.mockReset();
  readDeclarations.mockReset();
  installed(installation("a"));
  execute.mockReset().mockResolvedValue({ rows: [{ people: 3 }] });
});

describe("the installation that goes", () => {
  it("counts the people when it offers a method", async () => {
    expect(await count("a")).toBe(3);
    expect(await count()).toBe(3);
  });

  it("asks nothing more when it offers none, even when another installation cannot be read", async () => {
    installed(installation("a", without), installation("b"));
    resolveAnchors.mockRejectedValue(new Error("anchor read failed"));
    expect(await count("a")).toBe(0);
    expect(makeDefaultInstallAnchorsResolver).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([{ status: "archived" }, { isDefault: false }])("does not count when it is %j", async (other) => {
    installed(installation("a", other));
    expect(await count("a")).toBe(0);
  });

  it("counts for a locked one", async () => {
    installed(installation("a", { status: "locked" }));
    expect(await count("a")).toBe(3);
  });

  it.each<[string, unknown]>([
    ["no list", null], ["an empty list", []], ["an id in another form", ["Acme"]], ["the same id twice", ["acme", "acme"]],
  ])("refuses methods that the shared rule refuses (%s)", async (_, signInMethods) => {
    expect(connectorConnectionProblems({ signInMethods }, CONNECTOR)).toHaveLength(1);
    const refused = { stored: object({ signInMethods }) };
    installed(installation("a", refused));
    await expect(count("a")).rejects.toThrow("Invalid signInMethods");
    await expect(count()).rejects.toThrow("Invalid signInMethods");
    installed(installation("a"), installation("b", refused));
    await expect(count("a")).rejects.toThrow("Invalid signInMethods");
    expect(execute).not.toHaveBeenCalled();
  });

  it("reads every form that the shared rule accepts, whatever the other fields hold", async () => {
    const signInMethods = ["acme", "2-example", "a--b", "0"];
    expect(connectorConnectionProblems({ signInMethods }, CONNECTOR)).toEqual([]);
    installed(installation("a", { stored: object({ signInMethods, connectionKeys: "x" }) }));
    expect(await count("a")).toBe(3);
    expect(new PgDialect().sqlToQuery(execute.mock.calls[0][0]).params).toEqual(signInMethods);
  });

  it("refuses when its stored declaration is malformed or was not read", async () => {
    for (const stored of [{ state: "malformed" }, undefined]) {
      installed(installation("a", { stored }));
      await expect(count("a")).rejects.toThrow("Invalid connection declaration");
      await expect(count()).rejects.toThrow("Invalid connection declaration");
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([{ state: "absent" }, object({})])("offers no method when the store reads %j", async (stored) => {
    installed(installation("a", { stored }));
    expect(await count("a")).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("an installation that stays", () => {
  it.each(["active", "locked"])("keeps the method when it is %s and accepted", async (status) => {
    installed(installation("a"), installation("b", { status }));
    expect(await count("a")).toBe(0);
    expect(makeDefaultInstallAnchorsResolver).toHaveBeenCalledWith("org-b", "exact-org");
    expect(resolveAnchors).toHaveBeenCalledWith(CONNECTOR);
  });

  it("does not help when the whole package goes", async () => {
    installed(installation("b"));
    expect(await count()).toBe(3);
  });

  it("does not help when it is archived", async () => {
    installed(installation("a"), installation("b", { status: "archived" }));
    expect(await count("a")).toBe(3);
  });

  it("does not help with a version that is not the default one", async () => {
    installed(
      installation("a"),
      installation("c", { ...without, organizationId: "org-b" }),
      installation("b", { isDefault: false }),
    );
    resolveAnchors.mockResolvedValue([{ installId: "c" }, { installId: "b", isDefault: false }]);
    expect(await count("a")).toBe(3);
  });

  it("does not help and is not looked up when it offers another method", async () => {
    installed(
      installation("a"), installation("b", { stored: object({ signInMethods: ["other"] }) }),
    );
    expect(await count("a")).toBe(3);
    expect(makeDefaultInstallAnchorsResolver).not.toHaveBeenCalled();
  });

  it("keeps only the methods that it offers itself", async () => {
    installed(
      installation("a", { stored: object({ signInMethods: ["acme", "other"] }) }), installation("b"),
    );
    expect(await count("a")).toBe(3);
    expect(new PgDialect().sqlToQuery(execute.mock.calls[0][0]).params).toEqual(["other"]);
  });

  it("does not help when it is not accepted", async () => {
    installed(installation("a"), installation("b"));
    resolveAnchors.mockResolvedValue([{ installId: "a" }]);
    expect(await count("a")).toBe(3);
  });

  it("does not help when a start cannot choose between two", async () => {
    installed(installation("a"), installation("b"), installation("c"));
    expect(await count("a")).toBe(3);
  });

  it("stops the removal when its stored declaration is malformed", async () => {
    installed(installation("a"), installation("b", { stored: { state: "malformed" } }));
    await expect(count("a")).rejects.toThrow("Invalid connection declaration");
  });

  it("stops the removal when it cannot be looked up", async () => {
    const error = new Error("anchor read failed");
    installed(installation("a"), installation("b"));
    resolveAnchors.mockRejectedValue(error);
    await expect(count("a")).rejects.toBe(error);
  });
});

describe("a read that fails", () => {
  it("rejects when the installations or the accounts cannot be read", async () => {
    const error = new Error("read failed");
    execute.mockRejectedValueOnce(error);
    await expect(count("a")).rejects.toBe(error);
    readRows.mockRejectedValueOnce(error);
    await expect(count("a")).rejects.toBe(error);
    readDeclarations.mockRejectedValueOnce(error);
    await expect(count("a")).rejects.toBe(error);
  });

  it("rejects a missing number", async () => {
    execute.mockResolvedValue({ rows: [{}] });
    await expect(count("a")).rejects.toThrow("Invalid sign-in account count");
  });
});
