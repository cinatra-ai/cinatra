// cinatra#4112 — the preview attach of the Twenty connection read "not
// resolved" although the boot shell had pushed the first administrator.
//
// A reading of the Turbopack build of 2af80105 shows `external-mcp-registry.ts`
// under three module ids and the host binder under three. The boot shell
// pushes the owner through `setDevActorForExternalMcp` into the instance it
// shares with the binder that instrumentation loads; each binder instance
// publishes the process-wide external-MCP registry provider once, and a later
// publication replaces an earlier one. With a module-local holder, an attach
// through another instance reads no owner. The reading does not show that an
// entry evaluated another binder before the install hook ran.
//
// `vi.resetModules()` gives two module instances here: the first import is
// the instance the shell pushes into, the import after the reset is another
// instance whose attach a hook may call. The owner holder must be ONE per
// process.
//
// The second half pins the fixed failure word of an attach that does not
// resolve: one word per step, returned as `failure` and logged once on the
// line `[dev-attach:twenty] not resolved: <word>`, never with error text or a
// key.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// red-first-expect: Cannot find package '@/lib/test-support/connector-servers-in-memory'
import { answerForConnectorServers, connectionForCall, savedEarlier } from "@/lib/test-support/connector-servers-in-memory";

vi.mock("server-only", () => ({}));

const SECRET = "sk-twenty-synthetic-test-key";
const PACKAGE = "@unit/connector";
const INSTANCE = "http://localhost:3300";
const NEW_ID = expect.stringMatching(/^external-mcp-[0-9a-f-]{36}$/);
const EARLIER_ID = "twenty-workspace-earlier";
const OWNER = { userId: "admin-1", organizationId: "org-1" };
const OWNER_RECORD = { ownerUserId: OWNER.userId, organizationId: OWNER.organizationId };

// ---- the external_mcp_servers table, in memory ------------------------------
const faults = { transaction: false, dropInsert: false, readAfterSave: false, gate: false };
const state = vi.hoisted(() => ({
  servers: new Map<string, Record<string, unknown>>(),
  identities: [] as import("@/lib/test-support/connector-servers-in-memory").ConnectorServersInMemory["identities"],
  grants: new Set<string>(),
}));
const savedConnection = () => [...state.servers.values()][0]?.nango_connection_id;
const runPostgresQueriesAsync = vi.fn(
  async (input: { transaction?: boolean; queries: { text: string; values?: unknown[] }[] }) => {
    if (input.transaction && faults.transaction) throw new Error(`insert failed ${SECRET}`);
    if (!input.transaction && faults.readAfterSave && state.servers.size > 0) throw new Error(`select failed ${SECRET}`);
    const answers = input.queries.map((query) => answerForConnectorServers(state, query));
    if (input.transaction && faults.dropInsert) state.servers.clear();
    return answers;
  },
);
vi.mock("@/lib/postgres-async", () => ({
  runPostgresQueriesAsync: (input: never) => runPostgresQueriesAsync(input),
}));
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: () => [{ rows: [], rowCount: 0 }],
}));
vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  ensurePostgresSchema: () => {},
  postgresSchema: "public",
}));
vi.mock("@/lib/url-policy", () => ({ isPrivateUrl: () => false }));
vi.mock("@cinatra-ai/mcp-server/credentials", () => ({ getMcpPublicBaseUrl: () => ({ publicBaseUrl: null }) }));
vi.mock("@/lib/connector-client-providers", () => ({ listManagedExternalMcpEndpointUrls: () => [] }));

// ---- the connection service (Nango) -----------------------------------------
const isNangoConfigured = vi.fn(() => true);
const ensureNangoIntegration = vi.fn(async () => {});
const importNangoConnection = vi.fn(async () => {});
const getNangoCredentials = vi.fn(async (): Promise<unknown> => ({ apiKey: SECRET }));
const deleteNangoConnection = vi.fn(async () => {});
vi.mock("@/lib/nango-system", () => ({
  isNangoConfigured: () => isNangoConfigured(),
  ensureNangoIntegration: (...a: unknown[]) => ensureNangoIntegration(...(a as [])),
  importNangoConnection: (...a: unknown[]) => importNangoConnection(...(a as [])),
  getNangoCredentials: (...a: unknown[]) => getNangoCredentials(...(a as [])),
  deleteNangoConnection: (...a: unknown[]) => deleteNangoConnection(...(a as [])),
}));

// ---- the identity seam and the use gate --------------------------------------
vi.mock("@/lib/connection-identity-seam", () => ({ SHARED_CONNECTION_SEED: {} }));
vi.mock("@/lib/connection-use-gate", () => {
  class ConnectionUseDeniedError extends Error {}
  return {
    ConnectionUseDeniedError,
    EXTERNAL_MCP_CONNECTOR_PACKAGE_SENTINEL: "@unit/external-mcp",
    selectConnectionForCall: async (packageName: string, call: never) => connectionForCall(state, packageName, call),
  };
});
vi.mock("@/lib/external-mcp-server-use", () => ({
  decideExternalMcpServerUse: async (id: string) => {
    if (faults.gate) throw new Error(`gate store unavailable ${SECRET}`);
    const connectionId = state.servers.get(id)?.nango_connection_id;
    return {
      server: { nangoConnectionId: connectionId },
      readKey: async () => ((await (getNangoCredentials as (id: unknown) => Promise<unknown>)(connectionId)) as { apiKey: string } | null)?.apiKey ?? null,
    };
  },
}));
vi.mock("@/lib/authz/actor-context", () => ({ POLICY_VERSION: "test" }));

// ---- Twenty's REST probe -----------------------------------------------------
const twenty = { status: 200 };

type Registry = typeof import("@/lib/external-mcp-registry");
const CACHE_KEY = "__cinatraExternalMcpServerCache";

/** The connection that an earlier save made. */
const connectedBefore = (serverUrl: string, userId: string, organizationId: string) =>
  savedEarlier(state, { packageName: PACKAGE, userId, organizationId, connectionId: EARLIER_ID, serverUrl });

/** A fresh module instance of the registry (another module instance in the same process). */
async function freshInstance(): Promise<Registry> {
  vi.resetModules();
  return import("@/lib/external-mcp-registry");
}

let logSpy: ReturnType<typeof vi.spyOn>;

function loggedLines(): string[] {
  return logSpy.mock.calls.map((call: unknown[]) => call.map(String).join(" "));
}

beforeEach(async () => {
  vi.clearAllMocks();
  Object.assign(faults, { transaction: false, dropInsert: false, readAfterSave: false, gate: false });
  state.servers.clear();
  state.identities.length = 0;
  state.grants.clear();
  twenty.status = 200;
  isNangoConfigured.mockImplementation(() => true);
  getNangoCredentials.mockImplementation(async () => ({ apiKey: SECRET }));
  importNangoConnection.mockImplementation(async () => {});
  ensureNangoIntegration.mockImplementation(async () => {});
  deleteNangoConnection.mockImplementation(async () => {});
  (globalThis as Record<string, unknown>)[CACHE_KEY] = null;
  vi.stubGlobal("fetch", async () => new Response(null, { status: twenty.status }));
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  // No owner left over from another case, through whatever holder the module keeps.
  (await freshInstance()).setDevActorForExternalMcp(null);
});

afterEach(() => {
  logSpy.mockRestore();
  vi.unstubAllGlobals();
});

describe("the dev owner holder is one per process (cinatra#4112)", () => {
  it("an owner pushed through one module instance is read by another instance", async () => {
    const instrumentation = await freshInstance();
    instrumentation.setDevActorForExternalMcp(OWNER);

    const other = await freshInstance();
    expect(other).not.toBe(instrumentation);
    expect(other.getDevInstallConnectionOwner()).toEqual(OWNER);

    instrumentation.setDevActorForExternalMcp(null);
    expect(other.getDevInstallConnectionOwner()).toBeNull();
  });

  it("the holder keeps a copy: changing the pushed object after the push changes nothing", async () => {
    const reg = await freshInstance();
    const pushed = { userId: "admin-1", organizationId: "org-1" };
    reg.setDevActorForExternalMcp(pushed);
    pushed.userId = "someone-else";
    pushed.organizationId = "";
    expect(reg.getDevInstallConnectionOwner()).toEqual(OWNER);
    expect((await freshInstance()).getDevInstallConnectionOwner()).toEqual(OWNER);
  });

  it("the attach of another module instance makes the connection for the pushed owner", async () => {
    const instrumentation = await freshInstance();
    instrumentation.setDevActorForExternalMcp(OWNER);

    // Another binder's publication would hand the hook this instance's attach.
    const other = await freshInstance();
    const result = await other.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: SECRET });

    expect(result).toEqual({ resolved: true, connectionId: NEW_ID });
    expect(importNangoConnection).toHaveBeenCalledTimes(1);
    expect(result.connectionId).toBe(savedConnection());
    expect(state.identities).toEqual([expect.objectContaining({ ...OWNER_RECORD, connectionId: savedConnection() })]);
    expect(loggedLines().filter((l) => l.startsWith("[dev-attach:twenty]"))).toEqual([]);
  });

  it("the owner getter and the hand-over of another module instance read the same holder", async () => {
    const instrumentation = await freshInstance();
    instrumentation.setDevActorForExternalMcp(OWNER);

    const other = await freshInstance();
    expect(other.getDevInstallConnectionOwner()).toEqual(OWNER);
    // With the owner read, the hand-over goes on to the row (none here): not "no-owner".
    const checkKey = vi.fn(async () => "ok" as const);
    const outcome = await other.devReownRefusedFixtureConnection({
      packageName: PACKAGE,
      refusedFixtureUserId: "fixture-1",
      checkKey,
    });
    expect(outcome).toBe("no-connection");
    expect(checkKey).not.toHaveBeenCalled();

    // A clear through the instrumentation instance reaches both readers.
    instrumentation.setDevActorForExternalMcp(null);
    expect(other.getDevInstallConnectionOwner()).toBeNull();
    expect(
      await other.devReownRefusedFixtureConnection({
        packageName: PACKAGE,
        refusedFixtureUserId: "fixture-1",
        checkKey,
      }),
    ).toBe("no-owner");
  });
});

describe("an attach that does not resolve names its step with one fixed word (cinatra#4112)", () => {
  async function attachWith(setup: () => void, instanceUrl = INSTANCE) {
    const reg = await freshInstance();
    reg.setDevActorForExternalMcp(OWNER);
    setup();
    return reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl, apiKey: SECRET });
  }

  function expectOneLine(word: string) {
    const lines = loggedLines();
    expect(lines.filter((l) => l.startsWith("[dev-attach:twenty]"))).toEqual([
      `[dev-attach:twenty] not resolved: ${word}`,
    ]);
    // SECRET BOUNDARY: no logged line carries the key or a thrown message.
    expect(lines.some((l) => l.includes(SECRET))).toBe(false);
  }

  it("no-owner: no pushed owner, nothing is saved", async () => {
    const reg = await freshInstance();
    const result = await reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: SECRET });
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "no-owner" });
    expect(isNangoConfigured).not.toHaveBeenCalled();
    expectOneLine("no-owner");
  });

  it("no-owner: a pushed owner without an organisation", async () => {
    const reg = await freshInstance();
    reg.setDevActorForExternalMcp({ userId: "admin-1", organizationId: "" });
    const result = await reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: SECRET });
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "no-owner" });
    expectOneLine("no-owner");
  });

  it("key: a blank key stops the save at its first step", async () => {
    const reg = await freshInstance();
    reg.setDevActorForExternalMcp(OWNER);
    const result = await reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: "   " });
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "key" });
    expect(isNangoConfigured).not.toHaveBeenCalled();
    expectOneLine("key");
  });

  it("url: an address the connect rule refuses", async () => {
    const result = await attachWith(() => {}, "http://crm.example.com");
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "url" });
    expectOneLine("url");
  });

  it("nango-config: the connection service is not configured", async () => {
    const result = await attachWith(() => isNangoConfigured.mockImplementation(() => false));
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "nango-config" });
    expectOneLine("nango-config");
  });

  it("probe-unauthorized: Twenty refuses the key", async () => {
    const result = await attachWith(() => {
      twenty.status = 401;
    });
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "probe-unauthorized" });
    expect(importNangoConnection).not.toHaveBeenCalled();
    expectOneLine("probe-unauthorized");
  });

  it("probe-unreachable: Twenty does not answer the probe", async () => {
    const result = await attachWith(() => {
      twenty.status = 503;
    });
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "probe-unreachable" });
    expectOneLine("probe-unreachable");
  });

  it("nango-import: the import throws, and its message is not logged", async () => {
    const result = await attachWith(() =>
      importNangoConnection.mockImplementation(async () => {
        throw new Error(`import failed for ${SECRET}`);
      }),
    );
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "nango-import" });
    expectOneLine("nango-import");
  });

  it("readback: the stored key reads back different", async () => {
    const result = await attachWith(() => getNangoCredentials.mockImplementation(async () => ({ apiKey: "other" })));
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "readback" });
    expect(state.servers.size).toBe(0);
    expectOneLine("readback");
  });

  it("row-upsert: the row write throws, and its message is not logged", async () => {
    const result = await attachWith(() => {
      faults.transaction = true;
    });
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "row-upsert" });
    expect(importNangoConnection).toHaveBeenCalledTimes(1);
    expect(state.identities).toEqual([]);
    expectOneLine("row-upsert");
  });

  it("no-row: the save completed but the row reads back absent", async () => {
    const result = await attachWith(() => {
      faults.dropInsert = true;
    });
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "no-row" });
    expect(state.identities).toHaveLength(1);
    expectOneLine("no-row");
  });

  it("resolver-error: the gated resolver throws, and its message is not logged", async () => {
    const result = await attachWith(() => {
      faults.gate = true;
    });
    expect(result).toEqual({ resolved: false, connectionId: NEW_ID, failure: "resolver-error" });
    expectOneLine("resolver-error");
  });

  it("resolver-null: the save completed but the gated resolver mints no bearer", async () => {
    const reg = await freshInstance();
    reg.setDevActorForExternalMcp(OWNER);
    // The resolver's own credential read fails after the save's readback passed.
    let reads = 0;
    getNangoCredentials.mockImplementation(async () => (++reads === 1 ? { apiKey: SECRET } : null));
    const result = await reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: SECRET });
    expect(result).toEqual({ resolved: false, connectionId: NEW_ID, failure: "resolver-null" });
    expectOneLine("resolver-null");
  });
});

describe("the attach on the remaining branches of the save (cinatra#4112)", () => {
  async function pushed(owner: { userId: string; organizationId: string } | null = OWNER) {
    const reg = await freshInstance();
    reg.setDevActorForExternalMcp(owner);
    return reg;
  }

  function lastWord(): string[] {
    return loggedLines().filter((l) => l.startsWith("[dev-attach:twenty]"));
  }

  it("a throwing log sink never fails the attach", async () => {
    const reg = await pushed(null);
    logSpy.mockImplementation(() => {
      throw new Error("log sink down");
    });
    await expect(reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: SECRET })).resolves.toEqual({
      resolved: false,
      connectionId: null,
      failure: "no-owner",
    });
  });

  it("no-row: the read of the saved row throws after the save", async () => {
    const reg = await pushed();
    faults.readAfterSave = true;
    const result = await reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: SECRET });
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "no-row" });
    expect(savedConnection()).toEqual(NEW_ID);
    expect(lastWord()).toEqual(["[dev-attach:twenty] not resolved: no-row"]);
  });

  it("key: a nullish key stops the save at its first step", async () => {
    for (const apiKey of [undefined, null]) {
      const reg = await pushed();
      const result = await reg.devAttachTwentyBearerFromMintedKey(PACKAGE, {
        instanceUrl: INSTANCE,
        apiKey: apiKey as unknown as string,
      });
      expect(result).toEqual({ resolved: false, connectionId: null, failure: "key" });
    }
    expect(isNangoConfigured).not.toHaveBeenCalled();
  });

  it("no-owner: a pushed owner with an empty user id, nothing is saved", async () => {
    const reg = await pushed({ userId: "", organizationId: "org-1" });
    const result = await reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: SECRET });
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "no-owner" });
    expect(isNangoConfigured).not.toHaveBeenCalled();
  });

  it("probe-unreachable: the probe request rejects", async () => {
    const reg = await pushed();
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    const result = await reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: SECRET });
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "probe-unreachable" });
    expect(importNangoConnection).not.toHaveBeenCalled();
  });

  it("probe-unreachable: the probe times out after its 8 s limit", async () => {
    const reg = await pushed();
    vi.stubGlobal(
      "fetch",
      (_url: string, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      const pending = reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: SECRET });
      void pending.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(7999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ resolved: false, connectionId: null, failure: "probe-unreachable" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("the connection of another organization at the same address stays as it is", async () => {
    const reg = await pushed();
    connectedBefore(`${INSTANCE}/mcp`, OWNER.userId, "org-other");
    const result = await reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: SECRET });
    expect(result).toEqual({ resolved: true, connectionId: NEW_ID });
    expect(state.servers.get(`row-${EARLIER_ID}`)?.nango_connection_id).toBe(EARLIER_ID);
    expect(deleteNangoConnection).not.toHaveBeenCalled();
  });

  it("nango-import: the integration setup rejects", async () => {
    const reg = await pushed();
    ensureNangoIntegration.mockImplementation(async () => {
      throw new Error(`integration failed ${SECRET}`);
    });
    const result = await reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: SECRET });
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "nango-import" });
    expect(importNangoConnection).not.toHaveBeenCalled();
    expect(loggedLines().some((l) => l.includes(SECRET))).toBe(false);
  });

  it("readback: the credential readback rejects", async () => {
    const reg = await pushed();
    getNangoCredentials.mockImplementation(async () => {
      throw new Error(`readback failed ${SECRET}`);
    });
    const result = await reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: SECRET });
    expect(result).toEqual({ resolved: false, connectionId: null, failure: "readback" });
    expect(state.servers.size).toBe(0);
    expect(loggedLines().some((l) => l.includes(SECRET))).toBe(false);
  });

  it("the former key cannot be deleted and the attach still resolves", async () => {
    connectedBefore("https://old.example.com/mcp", OWNER.userId, OWNER.organizationId);
    deleteNangoConnection.mockImplementation(async () => {
      throw new Error(`delete failed ${SECRET}`);
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const reg = await pushed();
    const result = await reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: SECRET });
    expect(result).toEqual({ resolved: true, connectionId: NEW_ID });
    expect(deleteNangoConnection.mock.calls).toEqual([[expect.any(String), EARLIER_ID]]);
    expect([...loggedLines(), ...errors.mock.calls.map(String)].some((l) => l.includes(SECRET))).toBe(false);
    errors.mockRestore();
  });

  it("a writer that clears or replaces the holder during the save does not change the owner of that save", async () => {
    const reg = await pushed();
    const otherInstance = await freshInstance();
    importNangoConnection.mockImplementation(async () => {
      otherInstance.setDevActorForExternalMcp(null);
      otherInstance.setDevActorForExternalMcp({ userId: "someone-else", organizationId: "org-other" });
    });
    const result = await reg.devAttachTwentyBearerFromMintedKey(PACKAGE, { instanceUrl: INSTANCE, apiKey: SECRET });
    expect(result).toEqual({ resolved: true, connectionId: NEW_ID });
    expect(state.identities).toEqual([expect.objectContaining(OWNER_RECORD)]);
  });
});
