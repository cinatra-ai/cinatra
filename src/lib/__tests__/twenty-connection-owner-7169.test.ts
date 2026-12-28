// red-first-expect: already registered to a different user
// cinatra#7169: the key store knows a key by its connection id only. So a save
// of the Twenty connection must never put a key under the id of a connection
// that belongs to somebody else, also when saves and a disconnect overlap.
//
// Real: the save and the disconnect. In memory: the registration, the
// connection records and the key store.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Owner = { userId: string; organizationId: string | null };
type Connection = { id: string; connectionId: string; ownerUserId: string; organizationId: string | null; live: boolean };

const db = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  connections: [] as Connection[],
  shared: new Map<string, string>(),
  keys: new Map<string, string>(),
  /** Runs before a key is written, with that key. */
  beforeKeyWrite: async (_key: string): Promise<void> => {},
  /** Runs before a connection record is written, with its organization. */
  beforeRecord: async (_organizationId: string | null): Promise<void> => {},
}));

vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: ({ queries: [query] }: { queries: { text: string; values?: unknown[] }[] }) => {
    if (/^\s*SELECT/i.test(query.text)) return [{ rows: db.row ? [db.row] : [], rowCount: db.row ? 1 : 0 }];
    if (/^\s*DELETE/i.test(query.text)) db.row = null;
    if (/^\s*INSERT/i.test(query.text)) {
      const v = query.values!;
      db.row = {
        id: v[0], label: v[1], server_url: v[2], nango_connection_id: v[3], scope: v[4], org_id: v[5], user_id: v[6],
        enabled: v[7], allowed_tools: v[8], allowed_catalog_tools: v[9], transport: v[10], created_at: "", updated_at: "",
      };
    }
    return [{ rows: [], rowCount: 1 }];
  },
}));
vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  ensurePostgresSchema: () => {},
  postgresSchema: "public",
}));
vi.mock("@/lib/url-policy", () => ({ isPrivateUrl: () => false }));
vi.mock("@cinatra-ai/mcp-server/credentials", () => ({ getMcpPublicBaseUrl: () => ({ publicBaseUrl: null }) }));
vi.mock("@/lib/connector-client-providers", () => ({ listManagedExternalMcpEndpointUrls: () => [] }));
vi.mock("@/lib/nango-system", () => ({
  isNangoConfigured: () => true,
  ensureNangoIntegration: async () => {},
  importNangoConnection: async (input: { connectionId: string; credentials: { apiKey: string } }) => {
    await db.beforeKeyWrite(input.credentials.apiKey);
    db.keys.set(input.connectionId, input.credentials.apiKey);
  },
  getNangoCredentials: async (_provider: string, connectionId: string) => ({ apiKey: db.keys.get(connectionId) }),
  deleteNangoConnection: async (_provider: string, connectionId: string) => void db.keys.delete(connectionId),
}));

const liveAt = (connectionId: string) => db.connections.find((c) => c.live && c.connectionId === connectionId);
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  readNangoConnectionByNaturalKey: async (_key: string, connectionId: string) => liveAt(connectionId) ?? null,
  softDeleteNangoConnection: async (id: string, onlyWhile?: () => boolean) => {
    if (onlyWhile && !onlyWhile()) return;
    for (const c of db.connections) if (c.id === id) c.live = false;
  },
}));
// As the real one: a live record stays as it is, and a record of somebody else refuses.
vi.mock("@/lib/connection-identity-seam", () => ({
  registerSavedConnectionIdentity: async (input: { connectionId: string; ownerUserId: string; organizationId: string | null }) => {
    await db.beforeRecord(input.organizationId);
    let held = liveAt(input.connectionId);
    if (!held) {
      held = { ...input, id: `record-${db.connections.length + 1}`, live: true };
      db.connections.push(held);
    }
    if (held.ownerUserId !== input.ownerUserId || held.organizationId !== input.organizationId) {
      throw new Error("already registered to a different user");
    }
    if (!db.shared.has(held.id)) db.shared.set(held.id, "workspace");
  },
}));

import { disconnectTwentyConnection, saveTwentyConnection } from "@/lib/external-mcp-registry";

const INSTANCE = "https://crm.example.com";
const FIRST: Owner = { userId: "person-1", organizationId: "org-1" };
const SECOND: Owner = { userId: "person-2", organizationId: "org-2" };
const save = (owner: Owner | undefined, apiKey: string, instanceUrl = INSTANCE) =>
  saveTwentyConnection({ instanceUrl, apiKey, owner });

/** Every live connection record, by person and organization, with the key the store holds under its id. */
const keysByOwner = () =>
  db.connections.filter((c) => c.live).map((c) => [c.ownerUserId, c.organizationId, db.keys.get(c.connectionId)]);
/** What a call reads: the registration, its live record and the key. */
const inUse = () => {
  const connectionId = String(db.row?.nango_connection_id);
  const held = liveAt(connectionId);
  return [held?.ownerUserId, held?.organizationId, db.keys.get(connectionId)];
};

beforeEach(() => {
  db.row = null;
  db.connections = [];
  db.shared.clear();
  db.keys.clear();
  db.beforeKeyWrite = async () => {};
  db.beforeRecord = async () => {};
  (globalThis as Record<string, unknown>).__cinatraExternalMcpServerCache = null;
  vi.stubGlobal("fetch", async () => new Response(null, { status: 200 }));
});

describe("a key stays with the owner who saved it (cinatra#7169)", () => {
  it("when two organizations connect the same address at the same moment", async () => {
    // Both saves have asked whose connection it is before a key is written; the
    // second one writes its key when the first is complete.
    const secondAsked = Promise.withResolvers<void>();
    const firstSaved = Promise.withResolvers<void>();
    db.beforeKeyWrite = async (key) => {
      if (key === "key-1") return secondAsked.promise;
      secondAsked.resolve();
      await firstSaved.promise;
    };
    await Promise.all([save(FIRST, "key-1").finally(firstSaved.resolve), save(SECOND, "key-2")]);

    expect(keysByOwner().sort()).toEqual([["person-1", "org-1", "key-1"], ["person-2", "org-2", "key-2"]]);
    expect(inUse()).toEqual(["person-2", "org-2", "key-2"]);
  });

  it("when a disconnect and the connection of another organization fall into a save", async () => {
    await save(FIRST, "key-1");
    db.beforeKeyWrite = async (key) => {
      if (key !== "key-1-changed") return;
      await disconnectTwentyConnection();
      await save(SECOND, "key-2");
    };
    await save(FIRST, "key-1-changed");

    expect(keysByOwner().sort()).toEqual([["person-1", "org-1", "key-1-changed"], ["person-2", "org-2", "key-2"]]);
    expect(inUse()).toEqual(["person-1", "org-1", "key-1-changed"]);
  });

  it("when its connection becomes current again while a save to another address replaces it", async () => {
    await save(FIRST, "key-1");
    // The first save knows the current connection and waits. The other save makes
    // its own current; the first completes before the other retires what it replaced.
    const firstAsked = Promise.withResolvers<void>();
    const otherIsCurrent = Promise.withResolvers<void>();
    const firstSaved = Promise.withResolvers<void>();
    db.beforeKeyWrite = async (key) => {
      if (key !== "key-1-changed") return;
      firstAsked.resolve();
      await otherIsCurrent.promise;
    };
    db.beforeRecord = async (organizationId) => {
      if (organizationId !== "org-2") return;
      otherIsCurrent.resolve();
      await firstSaved.promise;
    };
    const first = save(FIRST, "key-1-changed").finally(firstSaved.resolve);
    await firstAsked.promise;
    await Promise.all([first, save(SECOND, "key-2", "https://other.example.com")]);

    expect(inUse()).toEqual(["person-1", "org-1", "key-1-changed"]);
  });

  it("changing the own key keeps the connection and its sharing settings", async () => {
    await save(FIRST, "key-1");
    const before = db.row?.nango_connection_id;
    db.shared.set(db.connections[0].id, "chosen by its owner");
    await save(FIRST, "key-1-changed");

    expect(db.row?.nango_connection_id).toBe(before);
    expect(db.connections).toHaveLength(1);
    expect([...db.shared.values()]).toEqual(["chosen by its owner"]);
    expect(inUse()).toEqual(["person-1", "org-1", "key-1-changed"]);
  });

  const WITHOUT: Owner = { ...FIRST, organizationId: null };

  it.each([
    ["another person", FIRST, SECOND],
    ["another person, both without an organization", WITHOUT, { ...SECOND, organizationId: null }],
    ["the same person in another organization", FIRST, { ...FIRST, organizationId: "org-2" }],
    ["the same person without an organization", FIRST, WITHOUT],
    ["the same person in an organization, when the connection has none", WITHOUT, FIRST],
    ["a save that names nobody", FIRST, undefined],
    ["a save that names nobody, when the connection has no organization", WITHOUT, undefined],
  ])("%s cannot take over the connection at this address", async (_who, holder, caller) => {
    // red-first-expect: promise resolved "undefined" instead of rejecting
    await save(holder, "key-1");
    const before = structuredClone([db.row, db.connections, db.shared, db.keys]);
    await expect(save(caller, "key-2")).rejects.toThrow(/already connected under a different owner/);
    expect([db.row, db.connections, db.shared, db.keys]).toEqual(before);
  });

  it("changing the own key keeps the connection also when it has no organization", async () => {
    // red-first-pin: also when it has no organization
    await save(WITHOUT, "key-1");
    const before = db.row?.nango_connection_id;
    await save(WITHOUT, "key-1-changed");

    expect(db.row?.nango_connection_id).toBe(before);
    expect(inUse()).toEqual(["person-1", null, "key-1-changed"]);
  });
});
