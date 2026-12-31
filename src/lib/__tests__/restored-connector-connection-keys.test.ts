// cinatra#5317 — a built-in connector that was archived when its install record
// got the column for the declared connection fields. The boot registration leaves
// an archived anchor as it is, so the record says nothing (or what an earlier
// image declared). A restore stamps what the image ships, so the connector owns
// its connection keys at once. Every package is made up; the store is in memory.
import { beforeEach, describe, expect, it, vi } from "vitest";

import { staticBundleAnchorSource } from "@cinatra-ai/extensions/static-bundle-anchor";

const CHAT = "@made-up/chat-connector";
const db = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], writeFails: false }));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async () => db.rows.map((r) => ({ ...r })),
  readInstalledExtensionsByPackageName: async (name: string) =>
    db.rows.filter((r) => r.packageName === name).map((r) => ({ ...r })),
}));
vi.mock("@cinatra-ai/extensions/lifecycle-primitive", () => ({
  onInstalledExtensionChanged: () => () => undefined,
  installExtensionManifest: async () => ({}),
  followSourceVersion: async () => ({}),
  sourceSwitchExtension: async () => ({}),
  recordExtensionAccessDeclaration: async () => ({}),
  recordExtensionConnectorConnectionDeclaration: async (id: string, declaration: unknown) => {
    if (db.writeFails) throw new Error("db down");
    const row = db.rows.find((r) => r.id === id);
    if (row) row.connectorConnectionDeclaration = declaration;
    return row;
  },
}));
vi.mock("@cinatra-ai/extensions/required-in-prod", () => ({ isPackageRequiredInProd: () => false }));
vi.mock("@/lib/bundled-digests", () => ({ readRecordedBundledDigests: () => new Map() }));
vi.mock("@/lib/bundled-fleet", () => ({ BUNDLED_FLEET_DEV: "dev", readBundledFleet: () => "required" }));
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_RECORDS: [
    {
      packageName: "@made-up/chat-connector",
      kind: "connector",
      version: "0.2.0",
      serverEntry: "./register",
      requestedHostPorts: [],
      sdkAbiRange: null,
      dependencies: [],
    },
  ],
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: {
    "@made-up/chat-connector": { mcpPrimitivePrefixes: ["chat_"], connectionKeys: ["chat"] },
  },
  GENERATED_EXTENSION_SERVER_ENTRIES: {},
}));

import { runHostExtensionInstallAndActivate } from "@/lib/extension-runtime-activate";
import { ensureStaticBundleLifecycleAnchors, readConnectionKeyOwner } from "@/lib/static-bundle-lifecycle";

const archivedAnchor = (connectorConnectionDeclaration: unknown): Record<string, unknown> => ({
  id: "row-chat",
  packageName: CHAT,
  kind: "connector",
  status: "archived",
  ownerLevel: "platform",
  ownerId: null,
  organizationId: null,
  isDefault: true,
  source: staticBundleAnchorSource(CHAT, "0.1.0"),
  dependencies: [],
  connectorConnectionDeclaration,
});

/** The dispatcher's restore of a connector: activate the row, then fire the host's activate hook. */
async function restore() {
  db.rows[0].status = "active";
  await runHostExtensionInstallAndActivate(CHAT, null, "");
}

beforeEach(() => {
  db.rows = [];
  db.writeFails = false;
});

describe("a restored built-in connector owns its connection keys at once", () => {
  it("when its record was written before the column existed", async () => {
    db.rows = [archivedAnchor(null)];
    await ensureStaticBundleLifecycleAnchors();
    expect(db.rows[0].connectorConnectionDeclaration).toBeNull();
    expect(await readConnectionKeyOwner("chat")).toBeNull();
    await restore();
    expect(await readConnectionKeyOwner("chat")).toBe(CHAT);
  });

  it("when its record holds what an earlier image declared", async () => {
    db.rows = [archivedAnchor({ connectionKeys: ["oldChat"] })];
    await restore();
    expect(await readConnectionKeyOwner("chat")).toBe(CHAT);
    expect(await readConnectionKeyOwner("oldChat")).toBeNull();
  });

  it("a stamp that fails is reported and does not change what the hook answers", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.rows = [{ ...archivedAnchor(null), status: "active" }];
    db.writeFails = true;
    expect(await runHostExtensionInstallAndActivate(CHAT, null, "")).toEqual({
      activated: false,
      reason: "non-verdaccio-source",
    });
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});
