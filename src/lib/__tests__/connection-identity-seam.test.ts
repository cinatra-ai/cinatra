// Save-seam contract tests (cinatra#952 W2, step A2): the foreign-row
// HARD-FAIL (global non-org-qualified unique index), seed idempotency (a
// reconnect never resets a widened policy), scope-aware seeding, the owner of
// a connection key read from the installed connectors' declared keys (equal to
// the W1 backfill map for each of its keys), and the revocation
// helper's identity-FIRST ordering.

import { describe, it, expect, vi, beforeEach } from "vitest";

const insertNangoConnection = vi.fn();
const softDeleteNangoConnection = vi.fn(async (_id: string) => {});
const readNangoConnectionByNaturalKey = vi.fn();
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  insertNangoConnection: (...a: unknown[]) => insertNangoConnection(...a),
  softDeleteNangoConnection: (id: string) => softDeleteNangoConnection(id),
  readNangoConnectionByNaturalKey: (...a: unknown[]) => readNangoConnectionByNaturalKey(...a),
}));

// Multi-scope W1: visibility fields are non-empty token arrays. This mirrors
// what `defaultAccessPolicyForKind` returns (the seam forwards it unchanged).
const OWNER_POLICY = {
  runListVisibility: ["owner"],
  runDataVisibility: ["owner"],
  runExecuteVisibility: ["owner"],
  allowRunSharing: false,
};
vi.mock("@cinatra-ai/extensions/install-access-contract", () => ({
  defaultAccessPolicyForKind: () => OWNER_POLICY,
}));

const seedExtensionAccessPolicyIfAbsent = vi.fn(async (..._a: unknown[]) => true);
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  seedExtensionAccessPolicyIfAbsent: (...a: unknown[]) => seedExtensionAccessPolicyIfAbsent(...a),
}));

const deleteNangoConnection = vi.fn(async (..._a: unknown[]) => {});
const removeNangoConnectionRecord = vi.fn(async (..._a: unknown[]) => {});
vi.mock("@/lib/nango-system", () => ({
  getNangoSystem: () => null,
  deleteNangoConnection: (...a: unknown[]) => deleteNangoConnection(...a),
  removeNangoConnectionRecord: (...a: unknown[]) => removeNangoConnectionRecord(...a),
}));

// The install records of the installed connectors (cinatra#5317). With `rows`
// null: one live record per connector built into this checkout, each carrying
// the connection fields its own pinned manifest declares (the generated map is
// what the boot registration stamps on those records). The other tests set one
// record of a connector that declares the key `github`.
vi.mock("server-only", () => ({}));
type InstallRow = Record<string, unknown>;
const installed = vi.hoisted(() => ({
  rows: null as Record<string, unknown>[] | null,
  installRow: (packageName: string, declaration: Record<string, unknown> | null, status = "active") => ({
    id: `row-${packageName}`,
    packageName,
    kind: "connector",
    status,
    version: "1.0.0",
    ownerLevel: "platform",
    organizationId: null,
    isDefault: true,
    connectorConnectionDeclaration: declaration,
  }),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", async () => {
  const { GENERATED_CONNECTOR_CONNECTION_DECLARATIONS } = await import("@/lib/generated/extensions.server");
  const builtIn = Object.entries(GENERATED_CONNECTOR_CONNECTION_DECLARATIONS).map(([packageName, declaration]) =>
    installed.installRow(packageName, declaration),
  );
  const rows = (): InstallRow[] => installed.rows ?? builtIn;
  return {
    listInstalledExtensions: async (f: { kind?: string } = {}) => rows().filter((r) => !f.kind || r.kind === f.kind),
    readInstalledExtensionsByPackageName: async (name: string) => rows().filter((r) => r.packageName === name),
  };
});

import {
  registerSavedConnectionIdentity,
  revokeConnection,
  ConnectionIdentityConflictError,
  connectorPackageForKey,
} from "@/lib/connection-identity-seam";
import { __resetInstalledConnectorViewForTests, loadInstalledConnectorView } from "@/lib/static-bundle-lifecycle";
import { CONNECTOR_KEY_TO_PACKAGE } from "../../../migrations/core/core__0014_nango-connection-identity-backfill.mjs";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const baseRow = {
  id: "conn-uuid",
  organizationId: "org-1",
  connectorPackageId: "@cinatra-ai/github-connector",
  connectorKey: "github",
  connectionId: "c-1",
  ownerUserId: "user-1",
  createdAt: new Date(),
  deletedAt: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  installed.rows = [installed.installRow(baseRow.connectorPackageId, { connectionKeys: [baseRow.connectorKey] })];
  __resetInstalledConnectorViewForTests();
  insertNangoConnection.mockResolvedValue(baseRow);
  seedExtensionAccessPolicyIfAbsent.mockResolvedValue(true);
});

// red-first-expect: connectorPackageForKey is not a function
describe("the owner of a connection key is read from the installed connectors' declarations", () => {
  // The W1 backfill's key -> package map holds the 16 keys of the hand list core
  // kept before the connectors declared their keys, each with the same owner.
  const TODAY = Object.entries(CONNECTOR_KEY_TO_PACKAGE);
  /** Whether the connector's pinned checkout is in this tree (CI's required-only jobs remove the optional ones). */
  const checkedOut = (pkg: string) =>
    existsSync(fileURLToPath(new URL(`../../../extensions/${pkg.slice(1)}/package.json`, import.meta.url)));

  it("reads, for every one of the 16 keys, the owner the hand list named", async () => {
    installed.rows = null;
    expect(TODAY).toHaveLength(16);
    for (const [key, pkg] of TODAY) {
      // A connector that is not in this tree is not installed, so its key has no owner.
      expect(await connectorPackageForKey(key), key).toBe(checkedOut(pkg) ? pkg : null);
    }
  });

  it("reads externalMcp as the host key, as before", async () => {
    expect(await connectorPackageForKey("externalMcp")).toBe("@cinatra-ai/host:external-mcp");
  });

  it("gives no owner to a key no installed connector declares, and the save seam refuses it", async () => {
    expect(await connectorPackageForKey("notDeclaredAnywhere")).toBeNull();
    expect(await connectorPackageForKey("toString")).toBeNull();
    await expect(
      registerSavedConnectionIdentity({
        connectorKey: "notDeclaredAnywhere",
        connectionId: "c-1",
        ownerUserId: "user-1",
        organizationId: "org-1",
      }),
    ).rejects.toBeInstanceOf(ConnectionIdentityConflictError);
    expect(insertNangoConnection).not.toHaveBeenCalled();
  });

  it("gives no owner to a key whose connector is not installed", async () => {
    installed.rows = [installed.installRow("@made-up/chat-connector", { connectionKeys: ["chat"] })];
    expect(await connectorPackageForKey("github")).toBeNull();
    expect(await connectorPackageForKey("chat")).toBe("@made-up/chat-connector");
  });

  it("gives no owner to a key two installed packages both declare", async () => {
    installed.rows = [
      installed.installRow("@made-up/chat-connector", { connectionKeys: ["chat"] }),
      installed.installRow("@other-vendor/chat-connector", { connectionKeys: ["chat"] }),
    ];
    expect(await connectorPackageForKey("chat")).toBeNull();
  });

  it("reads a connector installed after the view was loaded", async () => {
    installed.rows = [];
    expect(await connectorPackageForKey("chat")).toBeNull();
    installed.rows = [installed.installRow("@made-up/chat-connector", { connectionKeys: ["chat"] })];
    expect(await connectorPackageForKey("chat")).toBe("@made-up/chat-connector");
  });

  // Another process writes the install records: the view of this process is loaded and gets no signal.
  describe("a save after another process changed the install records", () => {
    const FIRST = "@made-up/chat-connector";
    const SECOND = "@other-vendor/chat-connector";
    const declaring = (pkg: string, status?: string) => installed.installRow(pkg, { connectionKeys: ["chat"] }, status);
    const saveChat = () =>
      registerSavedConnectionIdentity({
        connectorKey: "chat",
        connectionId: "c-1",
        ownerUserId: "user-1",
        organizationId: "org-1",
      });

    beforeEach(async () => {
      installed.rows = [declaring(FIRST)];
      await loadInstalledConnectorView();
      insertNangoConnection.mockImplementation(async (row: object) => ({ ...baseRow, ...row }));
    });

    it("writes the owner while nothing changed", async () => {
      expect((await saveChat()).connectorPackageId).toBe(FIRST);
    });

    it("refuses the key once a second connector that declares it was installed", async () => {
      installed.rows = [declaring(FIRST), declaring(SECOND)];
      await expect(saveChat()).rejects.toBeInstanceOf(ConnectionIdentityConflictError);
      expect(insertNangoConnection).not.toHaveBeenCalled();
    });

    it("refuses the key once its owner was archived", async () => {
      installed.rows = [declaring(FIRST, "archived")];
      await expect(saveChat()).rejects.toBeInstanceOf(ConnectionIdentityConflictError);
      expect(insertNangoConnection).not.toHaveBeenCalled();
    });

    it("writes the connector that declares the key now, never the archived one", async () => {
      installed.rows = [declaring(FIRST, "archived"), declaring(SECOND)];
      expect((await saveChat()).connectorPackageId).toBe(SECOND);
    });
  });

  it("refuses to save over a connection that is registered to another connector", async () => {
    installed.rows = [installed.installRow("@other-vendor/code-connector", { connectionKeys: ["github"] })];
    // The store answers with the standing row, which names the github connector.
    await expect(
      registerSavedConnectionIdentity({ connectorKey: "github", connectionId: "c-1", ownerUserId: "user-1", organizationId: "org-1" }),
    ).rejects.toBeInstanceOf(ConnectionIdentityConflictError);
    expect(seedExtensionAccessPolicyIfAbsent).not.toHaveBeenCalled();
  });

  it("does not read an archived connector's declaration", async () => {
    installed.rows = [installed.installRow("@made-up/chat-connector", { connectionKeys: ["chat"] }, "archived")];
    expect(await connectorPackageForKey("chat")).toBeNull();
  });
});

describe("registerSavedConnectionIdentity", () => {
  it("inserts + seeds the OWNER default via the ATOMIC if-absent seeder", async () => {
    await registerSavedConnectionIdentity({
      connectorKey: "github",
      connectionId: "c-1",
      ownerUserId: "user-1",
      organizationId: "org-1",
    });
    // cinatra#953 W3: the seed carries the seededDefault provenance marker so
    // the share surface can distinguish the untouched seed from an explicit
    // owner save (the zod parse on every explicit save strips it).
    expect(seedExtensionAccessPolicyIfAbsent).toHaveBeenCalledWith(
      "connection",
      "conn-uuid",
      { ...OWNER_POLICY, seededDefault: true },
      "user-1",
    );
  });

  it("seeds workspace visibility for org-admin APP-scope saves", async () => {
    await registerSavedConnectionIdentity({
      connectorKey: "github",
      connectionId: "c-1",
      ownerUserId: "user-1",
      organizationId: "org-1",
      seed: "workspace",
    });
    expect(seedExtensionAccessPolicyIfAbsent).toHaveBeenCalledWith(
      "connection",
      "conn-uuid",
      expect.objectContaining({ runDataVisibility: ["workspace"], seededDefault: true }),
      "user-1",
    );
  });

  it("force-seeds OWNER for a null-org identity row even when workspace was requested", async () => {
    insertNangoConnection.mockResolvedValue({ ...baseRow, organizationId: null });
    await registerSavedConnectionIdentity({
      connectorKey: "github",
      connectionId: "c-1",
      ownerUserId: "user-1",
      organizationId: null,
      seed: "workspace",
    });
    expect(seedExtensionAccessPolicyIfAbsent).toHaveBeenCalledWith(
      "connection",
      "conn-uuid",
      { ...OWNER_POLICY, seededDefault: true },
      "user-1",
    );
  });

  it("NEVER resets a widened policy on reconnect (atomic if-absent seed, round-2 finding 4)", async () => {
    // An existing (possibly widened) policy row: the atomic seeder's ON
    // CONFLICT DO NOTHING reports false and the reconnect succeeds without
    // any overwriting write path being invoked.
    seedExtensionAccessPolicyIfAbsent.mockResolvedValue(false);
    await expect(
      registerSavedConnectionIdentity({
        connectorKey: "github",
        connectionId: "c-1",
        ownerUserId: "user-1",
        organizationId: "org-1",
      }),
    ).resolves.toMatchObject({ id: "conn-uuid" });
    expect(seedExtensionAccessPolicyIfAbsent).toHaveBeenCalledTimes(1);
  });

  it("HARD-FAILS when the existing live row belongs to a different user", async () => {
    insertNangoConnection.mockResolvedValue({ ...baseRow, ownerUserId: "someone-else" });
    await expect(
      registerSavedConnectionIdentity({
        connectorKey: "github",
        connectionId: "c-1",
        ownerUserId: "user-1",
        organizationId: "org-1",
      }),
    ).rejects.toBeInstanceOf(ConnectionIdentityConflictError);
    expect(seedExtensionAccessPolicyIfAbsent).not.toHaveBeenCalled(); // never seeds the foreign row
  });

  it("HARD-FAILS on a non-null org mismatch; tolerates a null-org legacy row for its owner", async () => {
    insertNangoConnection.mockResolvedValue({ ...baseRow, organizationId: "org-OTHER" });
    await expect(
      registerSavedConnectionIdentity({
        connectorKey: "github",
        connectionId: "c-1",
        ownerUserId: "user-1",
        organizationId: "org-1",
      }),
    ).rejects.toBeInstanceOf(ConnectionIdentityConflictError);

    insertNangoConnection.mockResolvedValue({ ...baseRow, organizationId: null });
    await expect(
      registerSavedConnectionIdentity({
        connectorKey: "github",
        connectionId: "c-1",
        ownerUserId: "user-1",
        organizationId: "org-1",
      }),
    ).resolves.toMatchObject({ organizationId: null });
  });

  it("rejects unknown connector keys (fail-closed)", async () => {
    await expect(
      registerSavedConnectionIdentity({
        connectorKey: "not-a-connector",
        connectionId: "c-1",
        ownerUserId: "user-1",
        organizationId: "org-1",
      }),
    ).rejects.toBeInstanceOf(ConnectionIdentityConflictError);
    expect(insertNangoConnection).not.toHaveBeenCalled();
  });
});

describe("revokeConnection ordering (revocation-next-use)", () => {
  it("soft-deletes the identity row BEFORE the upstream token + blob pointer", async () => {
    const order: string[] = [];
    readNangoConnectionByNaturalKey.mockResolvedValue(baseRow);
    softDeleteNangoConnection.mockImplementation(async () => {
      order.push("identity");
    });
    deleteNangoConnection.mockImplementation(async () => {
      order.push("upstream");
    });
    removeNangoConnectionRecord.mockImplementation(async () => {
      order.push("blob");
    });
    await revokeConnection({
      connectorKey: "github",
      connectionId: "c-1",
      providerConfigKey: "cinatra-github",
    });
    expect(order).toEqual(["identity", "upstream", "blob"]);
  });

  it("skips the blob removal for record-less connections (external-MCP)", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(baseRow);
    await revokeConnection({
      connectorKey: "externalMcp",
      connectionId: "c-x",
      providerConfigKey: "cinatra-external-mcp",
      hasBlobRecord: false,
    });
    expect(removeNangoConnectionRecord).not.toHaveBeenCalled();
    expect(deleteNangoConnection).toHaveBeenCalled();
  });
});
