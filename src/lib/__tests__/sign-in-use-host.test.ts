// red-first-expect: Cannot find package
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { connectorConnectionProblems } from "../../../scripts/extensions/lib/connector-connection-fields.mjs";

vi.mock("server-only", () => ({}));
const execute = vi.fn();
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: { execute } }));
const readRows = vi.fn();
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ readInstalledExtensionsByPackageName: readRows }));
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
    source: { type: "verdaccio" }, connectorConnectionDeclaration: { signInMethods: ["acme"] }, ...other,
  };
}
const without = { connectorConnectionDeclaration: { connectionKeys: ["acme"] } };

async function count(installationId?: string) {
  const host = await import("@/lib/sign-in-use-host");
  return host.countPeopleWhoOnlySignInThrough(CONNECTOR, installationId);
}

beforeEach(() => {
  vi.clearAllMocks();
  resolveAnchors.mockReset().mockResolvedValue([{ installId: "b" }]);
  readRows.mockReset().mockResolvedValue([installation("a")]);
  execute.mockReset().mockResolvedValue({ rows: [{ people: 3 }] });
});

describe("the installation that goes", () => {
  it("counts the people when it offers a method", async () => {
    expect(await count("a")).toBe(3);
    expect(await count()).toBe(3);
  });

  it("asks nothing more when it offers none, even when another installation cannot be read", async () => {
    readRows.mockResolvedValue([installation("a", without), installation("b")]);
    resolveAnchors.mockRejectedValue(new Error("anchor read failed"));
    expect(await count("a")).toBe(0);
    expect(makeDefaultInstallAnchorsResolver).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([{ status: "archived" }, { isDefault: false }])("does not count when it is %j", async (other) => {
    readRows.mockResolvedValue([installation("a", other)]);
    expect(await count("a")).toBe(0);
  });

  it("counts for a locked one", async () => {
    readRows.mockResolvedValue([installation("a", { status: "locked" })]);
    expect(await count("a")).toBe(3);
  });

  // One case or more for each condition of the shared rule for this field.
  it.each<[string, unknown]>([
    ["no list: null", null], ["no list: a text", "acme"], ["no list: a number", 1], ["no list: an object", { id: "acme" }],
    ["an empty list", []],
    ["an id that is no text", ["acme", 1]], ["an id that is null", [null]], ["an id that is a list", [["acme"]]],
    ["an empty id", [""]], ["an id with a capital letter", ["Acme"]], ["an id that starts with a hyphen", ["-bad"]],
    ["an id with a space", ["acme id"]], ["an id with another character", ["acme_id"]], ["an id with a line break", ["acme\n"]],
    ["the same id twice", ["acme", "acme"]], ["the same id twice, not side by side", ["acme", "other", "acme"]],
  ])("refuses a declaration that the shared rule refuses (%s)", async (_, signInMethods) => {
    expect(connectorConnectionProblems({ signInMethods }, CONNECTOR)).toHaveLength(1);
    const connectorConnectionDeclaration = { signInMethods };
    readRows.mockResolvedValue([installation("a", { connectorConnectionDeclaration })]);
    await expect(count("a")).rejects.toThrow("Invalid signInMethods");
    await expect(count()).rejects.toThrow("Invalid signInMethods");
    readRows.mockResolvedValue([installation("a"), installation("b", { connectorConnectionDeclaration })]);
    await expect(count("a")).rejects.toThrow("Invalid signInMethods");
    expect(execute).not.toHaveBeenCalled();
  });

  it("reads every form that the shared rule accepts, whatever the other fields hold", async () => {
    const signInMethods = ["acme", "2-example", "a--b", "0"];
    expect(connectorConnectionProblems({ signInMethods }, CONNECTOR)).toEqual([]);
    readRows.mockResolvedValue([installation("a", { connectorConnectionDeclaration: { signInMethods, connectionKeys: "x" } })]);
    expect(await count("a")).toBe(3);
    expect(new PgDialect().sqlToQuery(execute.mock.calls[0][0]).params).toEqual(signInMethods);
  });

  it.each(["", "acme", '{"signInMethods":["acme"]}', [], ["acme"], [{ signInMethods: ["acme"] }], 0, 1, false, true]
    .map((declaration) => [declaration]))(
    "refuses when the stored declaration is %j and no object", async (connectorConnectionDeclaration) => {
      readRows.mockResolvedValue([installation("a", { connectorConnectionDeclaration })]);
      await expect(count("a")).rejects.toThrow("Invalid connection declaration");
      await expect(count()).rejects.toThrow("Invalid connection declaration");
      expect(execute).not.toHaveBeenCalled();
    });

  it.each([null, undefined, {}])("offers no method when the stored declaration is %j", async (connectorConnectionDeclaration) => {
    readRows.mockResolvedValue([installation("a", { connectorConnectionDeclaration })]);
    expect(await count("a")).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("an installation that stays", () => {
  it.each(["active", "locked"])("keeps the method when it is %s and accepted", async (status) => {
    readRows.mockResolvedValue([installation("a"), installation("b", { status })]);
    expect(await count("a")).toBe(0);
    expect(makeDefaultInstallAnchorsResolver).toHaveBeenCalledWith("org-b", "exact-org");
    expect(resolveAnchors).toHaveBeenCalledWith(CONNECTOR);
  });

  it("does not help when the whole package goes", async () => {
    readRows.mockResolvedValue([installation("b")]);
    expect(await count()).toBe(3);
  });

  it("does not help when it is archived", async () => {
    readRows.mockResolvedValue([installation("a"), installation("b", { status: "archived" })]);
    expect(await count("a")).toBe(3);
  });

  it("does not help with a version that is not the default one", async () => {
    readRows.mockResolvedValue([
      installation("a"),
      installation("c", { ...without, organizationId: "org-b" }),
      installation("b", { isDefault: false }),
    ]);
    resolveAnchors.mockResolvedValue([{ installId: "c" }, { installId: "b", isDefault: false }]);
    expect(await count("a")).toBe(3);
  });

  it("does not help and is not looked up when it offers another method", async () => {
    readRows.mockResolvedValue([
      installation("a"), installation("b", { connectorConnectionDeclaration: { signInMethods: ["other"] } }),
    ]);
    expect(await count("a")).toBe(3);
    expect(makeDefaultInstallAnchorsResolver).not.toHaveBeenCalled();
  });

  it("keeps only the methods that it offers itself", async () => {
    readRows.mockResolvedValue([
      installation("a", { connectorConnectionDeclaration: { signInMethods: ["acme", "other"] } }), installation("b"),
    ]);
    expect(await count("a")).toBe(3);
    expect(new PgDialect().sqlToQuery(execute.mock.calls[0][0]).params).toEqual(["other"]);
  });

  it("does not help when it is not accepted", async () => {
    readRows.mockResolvedValue([installation("a"), installation("b")]);
    resolveAnchors.mockResolvedValue([{ installId: "a" }]);
    expect(await count("a")).toBe(3);
  });

  it("does not help when a start cannot choose between two", async () => {
    readRows.mockResolvedValue([installation("a"), installation("b"), installation("c")]);
    expect(await count("a")).toBe(3);
  });

  it("stops the removal when its stored declaration is no object", async () => {
    readRows.mockResolvedValue([installation("a"), installation("b", { connectorConnectionDeclaration: ["acme"] })]);
    await expect(count("a")).rejects.toThrow("Invalid connection declaration");
  });

  it("stops the removal when it cannot be looked up", async () => {
    const error = new Error("anchor read failed");
    readRows.mockResolvedValue([installation("a"), installation("b")]);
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
  });

  it("rejects a missing number", async () => {
    execute.mockResolvedValue({ rows: [{}] });
    await expect(count("a")).rejects.toThrow("Invalid sign-in account count");
  });
});
