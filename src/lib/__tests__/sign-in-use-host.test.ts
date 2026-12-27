import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const execute = vi.fn();
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: { execute } }));
const readInstalledExtensionsByPackageName = vi.fn();
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ readInstalledExtensionsByPackageName }));
const resolveAnchors = vi.fn();
const makeDefaultInstallAnchorsResolver = vi.fn();
vi.mock("@/lib/extension-install-anchor", () => ({ makeDefaultInstallAnchorsResolver }));

const CONNECTOR = "@acme/login-connector";

function installation(id = "first", status = "active", packageName = CONNECTOR) {
  return { packageName, id, status, connectorConnectionDeclaration: { signInMethods: ["acme"] } };
}

async function count(packageName: string, installationId?: string) {
  const host = await import("@/lib/sign-in-use-host").catch((error: unknown) =>
    expect.fail(`Could not import @/lib/sign-in-use-host: ${error instanceof Error ? error.stack : String(error)}`),
  );
  return host.countPeopleWhoOnlySignInThrough(packageName, installationId);
}

beforeEach(() => {
  makeDefaultInstallAnchorsResolver.mockReset().mockResolvedValue(resolveAnchors);
  resolveAnchors.mockReset().mockResolvedValue([{ installId: "second" }]);
  readInstalledExtensionsByPackageName.mockResolvedValue([installation()]);
  execute.mockReset();
  execute.mockResolvedValue({ rows: [{ people: 3 }] });
});

describe("people who can sign in only through a package", () => {
  it("counts a live installation even when another live package declares the same method", async () => {
    const rows = [installation(), installation("second", "active", "@acme/second")];
    readInstalledExtensionsByPackageName.mockImplementation(async (name: string) =>
      rows.filter((row) => row.packageName === name),
    );
    expect(await count(CONNECTOR, "first")).toBe(3);
    expect(await count(CONNECTOR)).toBe(3);
    expect(await count("@acme/other")).toBe(0);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it.each(["active", "locked"])("a %s sibling preserves the method only for a single removal", async (status) => {
    readInstalledExtensionsByPackageName.mockResolvedValue([installation(), installation("second", status)]);
    expect(await count(CONNECTOR, "first")).toBe(0);
    expect(execute).not.toHaveBeenCalled();
    expect(await count(CONNECTOR)).toBe(3);
  });

  it("does not credit a sibling when the runtime accepts only another installation", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([installation(), installation("second")]);
    resolveAnchors.mockResolvedValue([{ installId: "first" }]);
    expect(await count(CONNECTOR, "first")).toBe(3);
    expect(makeDefaultInstallAnchorsResolver).toHaveBeenCalledWith(null, "exact-org");
    expect(resolveAnchors).toHaveBeenCalledWith(CONNECTOR);
  });

  it("propagates a failure to resolve the sibling's anchors", async () => {
    const error = new Error("anchor read failed");
    readInstalledExtensionsByPackageName.mockResolvedValue([
      installation(), { ...installation("second"), organizationId: "org-b" },
    ]);
    resolveAnchors.mockRejectedValue(error);
    await expect(count(CONNECTOR, "first")).rejects.toBe(error);
    expect(makeDefaultInstallAnchorsResolver).toHaveBeenCalledWith("org-b", "exact-org");
    expect(execute).not.toHaveBeenCalled();
  });

  it("ignores archived rows both as siblings and as removal targets", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([installation(), installation("second", "archived")]);
    expect(await count(CONNECTOR, "first")).toBe(3);
    expect(await count(CONNECTOR, "second")).toBe(0);
  });

  it("counts a locked row when its sibling declares a different method", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([
      installation("first", "locked"),
      { ...installation("second"), connectorConnectionDeclaration: { signInMethods: ["other"] } },
    ]);
    expect(await count(CONNECTOR, "first")).toBe(3);
  });

  const malformed = [
    false, 1, "acme", [], Object.assign(new Date(), { signInMethods: ["acme"] }),
    ...[null, "acme", [], [""], ["acme", 1], ["acme", " acme"], ["acme", "Acme"], ["acme", "-bad"]]
      .map((signInMethods) => ({ signInMethods })),
  ];

  it.each([null, undefined, {}])("skips a declaration without methods (%j)", async (connectorConnectionDeclaration) => {
    readInstalledExtensionsByPackageName.mockResolvedValue([{ ...installation(), connectorConnectionDeclaration }]);
    expect(await count(CONNECTOR)).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects malformed declarations on a row being removed but ignores them on a sibling", async () => {
    for (const connectorConnectionDeclaration of malformed) {
      readInstalledExtensionsByPackageName.mockResolvedValue([
        installation(), { ...installation("second"), connectorConnectionDeclaration },
      ]);
      await expect(count(CONNECTOR)).rejects.toThrow("Invalid signInMethods");
      await expect(count(CONNECTOR, "second")).rejects.toThrow("Invalid signInMethods");
      expect(await count(CONNECTOR, "first")).toBe(3);
    }
  });

  it("rejects a missing account count", async () => {
    execute.mockResolvedValue({ rows: [{}] });
    await expect(count(CONNECTOR)).rejects.toThrow("Invalid sign-in account count");
  });

  it("rejects when the installation rows cannot be read", async () => {
    const error = new Error("installation read failed");
    readInstalledExtensionsByPackageName.mockRejectedValue(error);
    await expect(count(CONNECTOR)).rejects.toBe(error);
  });

  it("rejects when the accounts cannot be read", async () => {
    const error = new Error("account read failed");
    execute.mockRejectedValue(error);
    await expect(count(CONNECTOR)).rejects.toBe(error);
  });
});
