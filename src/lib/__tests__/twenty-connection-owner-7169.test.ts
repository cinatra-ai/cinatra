// red-first-expect: not to be
// cinatra#7169: the key store knows a key by its connection id only. So a save
// of the Twenty connection never puts a key under the id of a connection that
// belongs to somebody else, and every save of one owner uses one id. Saves of
// two owners at the same moment are not covered here.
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
  /** Runs before a key is written. */
  beforeKeyWrite: async (): Promise<void> => {},
  /** The connection that was registered when a key was deleted. */
  registeredAtDelete: [] as unknown[],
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
    await db.beforeKeyWrite();
    db.keys.set(input.connectionId, input.credentials.apiKey);
  },
  getNangoCredentials: async (_provider: string, connectionId: string) => ({ apiKey: db.keys.get(connectionId) }),
  deleteNangoConnection: async (_provider: string, connectionId: string) => {
    db.registeredAtDelete.push(db.row?.nango_connection_id);
    db.keys.delete(connectionId);
  },
}));

const liveAt = (connectionId: string) => db.connections.find((c) => c.live && c.connectionId === connectionId);
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  readNangoConnectionByNaturalKey: async (_key: string, connectionId: string) => liveAt(connectionId) ?? null,
  softDeleteNangoConnection: async (id: string) => {
    for (const c of db.connections) if (c.id === id) c.live = false;
  },
}));
// As the real one: a live record stays as it is, and a record of somebody else refuses.
vi.mock("@/lib/connection-identity-seam", () => ({
  registerSavedConnectionIdentity: async (input: { connectionId: string; ownerUserId: string; organizationId: string | null }) => {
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
  db.registeredAtDelete = [];
  (globalThis as Record<string, unknown>).__cinatraExternalMcpServerCache = null;
  vi.stubGlobal("fetch", async () => new Response(null, { status: 200 }));
});

describe("a key stays with the owner who saved it (cinatra#7169)", () => {
  it.each([
    ["another person", { ...FIRST, userId: "person-2" }],
    ["the same person in another organization", { ...FIRST, organizationId: "org-2" }],
    ["the same person without an organization", { ...FIRST, organizationId: null }],
  ])("when %s connects the same address after a disconnect, under an id of its own", async (_who, next) => {
    await save(FIRST, "key-1");
    const before = db.row?.nango_connection_id;
    await disconnectTwentyConnection();
    await save(next, "key-2");

    expect(db.row?.nango_connection_id).not.toBe(before);
    expect(keysByOwner()).toEqual([[next.userId, next.organizationId, "key-2"]]);
    expect(inUse()).toEqual([next.userId, next.organizationId, "key-2"]);
  });

  it("two saves of one person at the same moment end in one connection, whose id is fixed", async () => {
    // red-first-pin: two saves of one person at the same moment end in one connection
    // The second one runs while the first one is about to write its key.
    const reached = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    db.beforeKeyWrite = async () => {
      db.beforeKeyWrite = async () => {};
      reached.resolve();
      await second.promise;
    };
    const first = save(FIRST, "key-1");
    await reached.promise;
    await save(FIRST, "key-1");
    second.resolve();
    await first;
    const before = db.row?.nango_connection_id;

    expect([...db.keys]).toEqual([[before, "key-1"]]);
    expect(keysByOwner()).toEqual([["person-1", "org-1", "key-1"]]);
    expect(inUse()).toEqual(["person-1", "org-1", "key-1"]);

    await disconnectTwentyConnection();
    expect([...db.keys]).toEqual([]);
    await save(FIRST, "key-2");
    expect(db.row?.nango_connection_id).toBe(before);
  });

  it("when a save to another address replaces the connection, which is retired with its key", async () => {
    // red-first-pin: replaces the connection, which is retired with its key
    await save(FIRST, "key-1");
    await save(SECOND, "key-2", "https://other.example.com");

    // The previous key goes only after the new connection is registered.
    expect(db.registeredAtDelete).toEqual([db.row?.nango_connection_id]);

    expect([...db.keys.values()]).toEqual(["key-2"]);
    expect(keysByOwner()).toEqual([["person-2", "org-2", "key-2"]]);
    expect(inUse()).toEqual(["person-2", "org-2", "key-2"]);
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

  it("a save writes nothing under an id that was handed to somebody else", async () => {
    // red-first-pin: writes nothing under an id that was handed to somebody else
    await save(FIRST, "key-1");
    db.connections[0].ownerUserId = "person-2";
    db.row = null;
    const before = structuredClone([db.row, db.connections, db.shared, db.keys]);
    await expect(save(FIRST, "key-2")).rejects.toThrow(/already connected under a different owner/);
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
