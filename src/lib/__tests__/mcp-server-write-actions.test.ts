// cinatra#658 (PR-4 + TOCTOU hardening) — HOST-side write-action authorization
// for the mcp-server-connector schema-config surface (createServer / deleteServer).
//
// These prove the per-operation authorization the host enforces INSIDE the
// handler (defense in depth over the action endpoint's `use`-tier gate):
//   - a `global` write/delete requires platform admin;
//   - a `user` write/delete needs only an authenticated actor + own-row ownership;
//   - an unsafe scope (org/team/workspace) is REJECTED fail-closed (codex finding
//     2: the store can't scope it safely today);
//   - an id-overwrite re-derives authority from the EXISTING row.
//
// TOCTOU hardening (Refs cinatra#658): the authorization read is FRESH (bypasses
// the registry's 30s TTL cache) and the write is CONDITIONAL on the row still
// matching the witnessed scope+owner. The mock below models that compare-and-write:
// `getExternalMcpServerByIdFresh` returns the configurable AUTHZ view, while the
// guarded writers compare against the REAL `servers` map — so a stale authz view
// over a row that has since flipped surfaces as a write conflict (fail-closed),
// exactly the cross-worker cache-staleness race.

import { describe, it, expect, vi, beforeEach } from "vitest";

// --- mocks ----------------------------------------------------------------
let sessionUserId = "u1";
let platformAdmin = false;
// The organization the signed-in actor is acting in (better-auth's active
// organization on the session). Null models a person who belongs to none.
let sessionActiveOrganizationId: string | null = null;
type Row = {
  id: string;
  scope: string;
  userId: string | null;
  label: string;
  serverUrl: string;
  // cinatra#1407 defect 1: the stored connection id (apiKeyConfigured is derived
  // connector-side as `nangoConnectionId != null`).
  nangoConnectionId?: string | null;
  // cinatra#3485 fix leg 2: the stamps a real store keeps. A row hand-placed by
  // a case starts without them, exactly as a legacy row reaches the store.
  createdAt?: string;
  updatedAt?: string;
};

// The store clock. Every write reads it once, so two writes are two instants
// and a case never depends on a wall clock.
let storeClock = 0;
function nextStamp(): string {
  storeClock += 1;
  return new Date(Date.UTC(2026, 0, 1, 0, 0, storeClock)).toISOString();
}
// A row a case places by hand is a row that was ALREADY THERE when the case
// began. The columns are NOT NULL in the store, so such a row carries stamps
// too, and they are older than anything this case writes.
const PLACED_BEFORE = "2025-12-31T00:00:00.000Z";
function stampsOf(row: Row | undefined): { createdAt: string; updatedAt: string } {
  return {
    createdAt: row?.createdAt ?? PLACED_BEFORE,
    updatedAt: row?.updatedAt ?? PLACED_BEFORE,
  };
}
// The REAL backing store (what the guarded compare-and-write checks against).
const servers = new Map<string, Row>();
// The AUTHZ view the FRESH read returns. Defaults to mirroring `servers`; a test
// can OVERRIDE a single id to a stale row to simulate the TOCTOU race (authz sees
// the stale row, the guarded write sees the real — flipped — row).
const authzOverride = new Map<string, Row | null>();

// cinatra#1407 defect 1 — record the connection-service calls the handlers make
// (plain-data recorders, mirroring the `servers`/`authzOverride` pattern so the
// vi.mock factory closes over them without a hoisting concern). Never records or
// asserts anything a real log would leak beyond the key the TEST itself supplies.
const importedApiKeys: { connectionId: string; apiKey: string; identity: unknown }[] = [];
const revokedConnections: string[] = [];
// cinatra#3485 (codex convergence finding 4): the KEYLESS identity road is
// identity-only, so its retirements are recorded apart from the credential
// revokes above — a keyed delete must still make exactly ONE credential call.
const retiredKeylessIdentities: string[] = [];
// The derived ids the keyless road actually registered. The fix leg guards the
// registration on the row it describes, so "nothing was registered" is itself an
// outcome a case has to be able to read.
const registeredKeylessIdentities: string[] = [];
// Whose live keyless identity the reconciling roads find, or null for none.
let keylessIdentityOwner: string | null = "u1";
let apiKeyImportShouldFail = false;

class ExternalMcpServerWriteConflictError extends Error {
  constructor(message = "conflict") {
    super(message);
    this.name = "ExternalMcpServerWriteConflictError";
  }
}

class ExternalMcpServerManagedEndpointError extends Error {
  constructor(message = "managed endpoint") {
    super(message);
    this.name = "ExternalMcpServerManagedEndpointError";
  }
}

function guardMatches(
  real: Row | undefined,
  expected: { scope: string; userId: string | null; nangoConnectionId?: string | null },
): boolean {
  if (!real) return false;
  // NULL-safe equality, mirroring `user_id IS NOT DISTINCT FROM`.
  if (real.scope !== expected.scope || real.userId !== expected.userId) return false;
  // cinatra#1407: when a nango witness is provided, the row's current connection
  // must ALSO still match (NULL-safe), mirroring the SQL `nango_connection_id IS
  // NOT DISTINCT FROM $n` the guarded write/delete adds.
  if (expected.nangoConnectionId !== undefined) {
    return (real.nangoConnectionId ?? null) === (expected.nangoConnectionId ?? null);
  }
  return true;
}

vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => ({
    user: { id: sessionUserId },
    session: { activeOrganizationId: sessionActiveOrganizationId },
  }),
  isPlatformAdmin: () => platformAdmin,
}));

vi.mock("@/lib/external-mcp-registry", () => ({
  ExternalMcpServerWriteConflictError,
  ExternalMcpServerManagedEndpointError,
  // llm-providers S2 (#1713): the write handler coerces a posted transport
  // through this helper; mirror the real closed-vocabulary coercion.
  normalizeExternalMcpTransport: (value: unknown) =>
    value === "streamable-http" || value === "sse" ? value : "unknown",
  getExternalMcpServerByIdFresh: (id: string) => {
    const row = authzOverride.has(id) ? authzOverride.get(id) : servers.get(id) ?? null;
    return row ? { ...row, ...stampsOf(row) } : row;
  },
  // cinatra#3485 fix leg 2: one reading of a stamp, for both sides of a
  // comparison, mirroring the real helper.
  normalizeExternalMcpRowStamp: (value: unknown) => {
    if (value instanceof Date) return value.toISOString();
    if (typeof value !== "string" || value.trim() === "") return null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  },
  // The guarded writes STAMP the row and hand their stamps back, as the real
  // ones do: an INSERT mints a creation instant, an UPDATE leaves it standing
  // and mints a new update instant. That is what tells the row a save wrote
  // apart from a replacement created at the same id.
  insertExternalMcpServerStrict: (input: Row) => {
    if (servers.has(input.id)) throw new ExternalMcpServerWriteConflictError("id exists");
    const stamp = nextStamp();
    servers.set(input.id, { ...input, createdAt: stamp, updatedAt: stamp });
    return { createdAt: stamp, updatedAt: stamp };
  },
  updateExternalMcpServerGuarded: (
    input: Row,
    expected: { scope: string; userId: string | null; nangoConnectionId?: string | null },
  ) => {
    const real = servers.get(input.id);
    if (!guardMatches(real, expected)) {
      throw new ExternalMcpServerWriteConflictError("guard miss");
    }
    const { createdAt } = stampsOf(real);
    const updatedAt = nextStamp();
    servers.set(input.id, { ...input, createdAt, updatedAt });
    return { createdAt, updatedAt };
  },
  deleteExternalMcpServerGuarded: (
    id: string,
    expected: { scope: string; userId: string | null; nangoConnectionId?: string | null },
  ) => {
    if (!guardMatches(servers.get(id), expected)) {
      throw new ExternalMcpServerWriteConflictError("guard miss");
    }
    servers.delete(id);
  },
  // cinatra#1407 defect 1 — the sanctioned credential path. The import records
  // its args (so a test can assert the key round-trips + the identity seed) and
  // can be flipped to fail (fail-closed path). Revoke records the ids it revokes.
  importExternalMcpApiKeyConnection: async (
    connectionId: string,
    apiKey: string,
    identity: unknown,
  ) => {
    if (apiKeyImportShouldFail) {
      throw new Error("The connection service could not store the API key. Please try again.");
    }
    importedApiKeys.push({ connectionId, apiKey, identity });
  },
  revokeExternalMcpApiKeyConnection: async (connectionId: string | null | undefined) => {
    if (connectionId) revokedConnections.push(connectionId);
  },
  // cinatra#3485 — the KEYLESS identity road. A row that lands with NO stored
  // credential still registers its `externalMcp` connection IDENTITY, and the
  // delete road derives the SAME id to retire it. The derivation mirrors the real
  // helper’s own namespace so the revoke recorder above reads exactly the string
  // production writes; the registration has no credential half to record at all
  // (its identity write is proved over the REAL seam in
  // `mcp-server-connection-workspace-share.test.ts`).
  externalMcpKeylessConnectionId: (serverId: string) => `external-mcp-keyless-${serverId}`,
  registerExternalMcpKeylessConnectionIdentity: async (connectionId: string) => {
    registeredKeylessIdentities.push(connectionId);
  },
  // The live identity the derived id addresses. This file holds no identity
  // store, so nothing is ever registered here; the owner/workspace
  // reconciliation itself is measured over the REAL seam in
  // `mcp-server-connection-workspace-share.test.ts`.
  // A live identity row for every derived id, so the reconciling roads have
  // something to witness. The row id carries the connection id it belongs to,
  // which is what the recorder reads back. `keylessIdentityOwner` decides whose
  // it is; set it to null for a row that has no identity at all.
  readExternalMcpKeylessConnectionIdentity: async (connectionId: string) =>
    keylessIdentityOwner === null
      ? null
      : { id: `identity:${connectionId}`, ownerUserId: keylessIdentityOwner, organizationId: null },
  // cinatra#3485 fix leg 5: the caller's own condition travels down to the
  // write, so the store asks it once more before it retires anything.
  retireExternalMcpKeylessConnectionIdentityRow: async (
    identityId: string,
    onlyWhile?: () => boolean,
  ) => {
    if (onlyWhile !== undefined && !onlyWhile()) return;
    retiredKeylessIdentities.push(identityId.replace(/^identity:/, ""));
  },
}));

// Import AFTER the mocks are registered.
const { createServerHandler, deleteServerHandler } = await import("@/lib/mcp-server-write-actions");

beforeEach(() => {
  sessionUserId = "u1";
  platformAdmin = false;
  sessionActiveOrganizationId = null;
  servers.clear();
  authzOverride.clear();
  storeClock = 0;
  importedApiKeys.length = 0;
  revokedConnections.length = 0;
  retiredKeylessIdentities.length = 0;
  registeredKeylessIdentities.length = 0;
  keylessIdentityOwner = "u1";
  apiKeyImportShouldFail = false;
});

describe("createServerHandler authz", () => {
  it("a non-admin can create a PERSONAL (user) server bound to their own id", async () => {
    const r = await createServerHandler({ label: "Mine", serverUrl: "https://a", scope: "user" });
    expect(r.banner).toBe("saved");
    const created = [...servers.values()][0];
    expect(created.scope).toBe("user");
    expect(created.userId).toBe("u1");
  });

  it("a non-admin CANNOT create a GLOBAL server (platform admin required)", async () => {
    platformAdmin = false;
    await expect(createServerHandler({ label: "G", serverUrl: "https://a", scope: "global" })).rejects.toThrow(/platform admin/i);
  });

  it("an admin CAN create a GLOBAL server", async () => {
    platformAdmin = true;
    const r = await createServerHandler({ label: "G", serverUrl: "https://a", scope: "global" });
    expect(r.banner).toBe("saved");
    expect([...servers.values()][0].scope).toBe("global");
  });

  it("rejects an unsafe scope (org/team/workspace) fail-closed", async () => {
    for (const scope of ["org", "team", "workspace", "nonsense"]) {
      await expect(createServerHandler({ label: "X", serverUrl: "https://a", scope })).rejects.toThrow(/not yet supported/i);
    }
  });

  it("requires label + serverUrl", async () => {
    await expect(createServerHandler({ serverUrl: "https://a", scope: "user" })).rejects.toThrow(/label/i);
    await expect(createServerHandler({ label: "L", scope: "user" })).rejects.toThrow(/server URL/i);
  });

  it("id-overwrite guard: a non-admin cannot overwrite an existing GLOBAL row", async () => {
    servers.set("g1", { id: "g1", scope: "global", userId: null, label: "G", serverUrl: "https://g" });
    platformAdmin = false;
    await expect(createServerHandler({ id: "g1", label: "G2", serverUrl: "https://g2", scope: "user" })).rejects.toThrow(/platform admin/i);
  });

  it("id-overwrite guard: a non-admin cannot overwrite ANOTHER user's row", async () => {
    servers.set("o1", { id: "o1", scope: "user", userId: "other", label: "O", serverUrl: "https://o" });
    sessionUserId = "u1";
    platformAdmin = false;
    await expect(createServerHandler({ id: "o1", label: "O2", serverUrl: "https://o2", scope: "user" })).rejects.toThrow(/your own/i);
  });

  it("id-overwrite guard: a user CAN overwrite their OWN row", async () => {
    servers.set("m1", { id: "m1", scope: "user", userId: "u1", label: "M", serverUrl: "https://m" });
    const r = await createServerHandler({ id: "m1", label: "M2", serverUrl: "https://m2", scope: "user" });
    expect(r.banner).toBe("saved");
    expect(servers.get("m1")?.label).toBe("M2");
  });

  it("an admin editing a USER row PRESERVES the existing owner (no ownership steal)", async () => {
    // codex final-r1 finding 1: an admin overwrite of someone else's user row must
    // NOT silently reassign the row to the admin.
    servers.set("owned", { id: "owned", scope: "user", userId: "alice", label: "A", serverUrl: "https://a" });
    sessionUserId = "admin";
    platformAdmin = true;
    const r = await createServerHandler({ id: "owned", label: "A2", serverUrl: "https://a2", scope: "user" });
    expect(r.banner).toBe("saved");
    expect(servers.get("owned")?.userId).toBe("alice"); // preserved, NOT "admin"
  });

  it("an existing ORG-scoped row can be modified ONLY by a platform admin", async () => {
    // codex final-r1 finding 2: a scope the module can't safely reason about is
    // admin-only to touch.
    servers.set("org1", { id: "org1", scope: "org", userId: null, label: "O", serverUrl: "https://o" });
    platformAdmin = false;
    await expect(createServerHandler({ id: "org1", label: "O2", serverUrl: "https://o2", scope: "user" })).rejects.toThrow(/platform admin/i);
  });

  // --- TOCTOU race (Refs cinatra#658) -------------------------------------
  it("REFUSES an overwrite when the row was promoted to GLOBAL under the actor (stale-cache race)", async () => {
    // The actor (u1) owns the row per the AUTHZ view, so the per-operation authz
    // checks pass. But the REAL row has been promoted to `global` (no owner) by a
    // concurrent admin — the guarded UPDATE must refuse rather than clobber the
    // now-global row by id.
    servers.set("row1", { id: "row1", scope: "global", userId: null, label: "G", serverUrl: "https://g" });
    authzOverride.set("row1", { id: "row1", scope: "user", userId: "u1", label: "G", serverUrl: "https://g" });
    sessionUserId = "u1";
    platformAdmin = false;
    await expect(
      createServerHandler({ id: "row1", label: "hijack", serverUrl: "https://attacker", scope: "user" }),
    ).rejects.toThrow(/changed while saving|not authorized/i);
    // The real global row is untouched.
    expect(servers.get("row1")?.scope).toBe("global");
    expect(servers.get("row1")?.label).toBe("G");
  });

  it("REFUSES a strict-insert when a row with the supplied id was created concurrently", async () => {
    // Fresh authz read sees no row (authzOverride → null), so the create path is
    // chosen — but a concurrent worker created the id. The strict INSERT must
    // refuse (no ON CONFLICT clobber).
    authzOverride.set("c1", null);
    servers.set("c1", { id: "c1", scope: "global", userId: null, label: "real", serverUrl: "https://real" });
    sessionUserId = "u1";
    platformAdmin = false;
    await expect(
      createServerHandler({ id: "c1", label: "evil", serverUrl: "https://evil", scope: "user" }),
    ).rejects.toThrow(/changed while saving|not authorized/i);
    expect(servers.get("c1")?.label).toBe("real");
  });
});

describe("createServerHandler API key persistence (cinatra#1407 defect 1)", () => {
  it("persists a supplied API key and sets nangoConnectionId (apiKeyConfigured round-trip)", async () => {
    const r = await createServerHandler({
      label: "Keyed",
      serverUrl: "https://k",
      scope: "user",
      apiKey: "sk-secret",
    });
    expect(r.banner).toBe("saved");
    const created = [...servers.values()][0];
    // apiKeyConfigured is derived connector-side as `nangoConnectionId != null` —
    // it can now become true (the whole point of the fix).
    expect(created.nangoConnectionId).toBeTruthy();
    expect(created.nangoConnectionId).toMatch(/^external-mcp-/);
    // Exactly one credential import, under the SAME id stored on the row, with the
    // key routed straight through, plus an OWNER-seeded identity (per-user row).
    expect(importedApiKeys).toHaveLength(1);
    expect(importedApiKeys[0].connectionId).toBe(created.nangoConnectionId);
    expect(importedApiKeys[0].apiKey).toBe("sk-secret");
    // A user row's credential is personal and owner-seeded. THIS session's
    // person belongs to no organization, so the identity carries none
    // (cinatra#3397: a person of no organization still creates the
    // connection, without one).
    expect(importedApiKeys[0].identity).toMatchObject({
      ownerUserId: "u1",
      organizationId: null,
      seed: "owner",
    });
    expect(revokedConnections).toHaveLength(0);
  });

  it("a blank / absent API key leaves nangoConnectionId null and imports nothing", async () => {
    await createServerHandler({ label: "NoKey", serverUrl: "https://n", scope: "user" });
    await createServerHandler({ label: "Blank", serverUrl: "https://b", scope: "user", apiKey: "   " });
    for (const row of servers.values()) expect(row.nangoConnectionId ?? null).toBeNull();
    expect(importedApiKeys).toHaveLength(0);
  });

  it("a GLOBAL keyed server is WORKSPACE-seeded (org-shared) for the org-bound mint", async () => {
    platformAdmin = true;
    await createServerHandler({ label: "G", serverUrl: "https://g", scope: "global", apiKey: "sk-g" });
    expect(importedApiKeys).toHaveLength(1);
    expect(importedApiKeys[0].identity).toMatchObject({ ownerUserId: "u1", seed: "workspace" });
  });

  it("FAIL-CLOSED: a key that cannot be persisted never lands a row (and rolls back)", async () => {
    apiKeyImportShouldFail = true;
    await expect(
      createServerHandler({ label: "X", serverUrl: "https://x", scope: "user", apiKey: "sk-x" }),
    ).rejects.toThrow(/could not store the api key|connection service/i);
    // No row persisted — never advertise a key it cannot mint.
    expect(servers.size).toBe(0);
  });

  it("preserves an existing row's stored connection on a KEYLESS edit (no silent key drop)", async () => {
    servers.set("k1", {
      id: "k1",
      scope: "user",
      userId: "u1",
      label: "K",
      serverUrl: "https://k",
      nangoConnectionId: "external-mcp-old",
    });
    const r = await createServerHandler({ id: "k1", label: "K-renamed", serverUrl: "https://k", scope: "user" });
    expect(r.banner).toBe("saved");
    expect(servers.get("k1")?.nangoConnectionId).toBe("external-mcp-old");
    expect(importedApiKeys).toHaveLength(0);
    expect(revokedConnections).toHaveLength(0);
  });

  it("a changed address asks for the key again (cinatra#8258)", async () => {
    const stored = { id: "k1", scope: "user", userId: "u1", label: "Stored name", serverUrl: "https://k", nangoConnectionId: "external-mcp-old" };
    servers.set("k1", stored);
    const moved = { id: "k1", label: "New name", serverUrl: "https://k2", scope: "user" };
    for (const apiKey of [undefined, "", "  "]) {
      const answer = await createServerHandler({ ...moved, apiKey }).catch((err: Error) => err.message);
      expect(answer).toBe(
        "The URL of Stored name changed, and the saved API key belongs to the old one. Enter the key again, or delete this server and add it with the new URL.",
      );
    }
    expect(servers.get("k1")).toBe(stored);
    expect([importedApiKeys, revokedConnections]).toEqual([[], []]);
    // With the key, the server moves and its connection is a new one.
    await createServerHandler({ ...moved, apiKey: "sk-new" });
    const saved = servers.get("k1")!;
    expect(saved.serverUrl).toBe("https://k2");
    expect(importedApiKeys.map((one) => one.connectionId)).toEqual([saved.nangoConnectionId]);
    expect(revokedConnections).toEqual(["external-mcp-old"]);
  });

  it("a server without a key changes its address without being asked for one (cinatra#8258)", async () => {
    servers.set("k1", { id: "k1", scope: "user", userId: "u1", label: "K", serverUrl: "https://k", nangoConnectionId: null });
    await createServerHandler({ id: "k1", label: "K", serverUrl: "https://k2", scope: "user" });
    expect(servers.get("k1")).toMatchObject({ serverUrl: "https://k2", nangoConnectionId: null });
  });

  it("RE-KEYING imports a NEW connection and revokes the PRIOR one", async () => {
    servers.set("k1", {
      id: "k1",
      scope: "user",
      userId: "u1",
      label: "K",
      serverUrl: "https://k",
      nangoConnectionId: "external-mcp-old",
    });
    const r = await createServerHandler({ id: "k1", label: "K", serverUrl: "https://k", scope: "user", apiKey: "sk-new" });
    expect(r.banner).toBe("saved");
    const stored = servers.get("k1")!;
    expect(stored.nangoConnectionId).toMatch(/^external-mcp-/);
    expect(stored.nangoConnectionId).not.toBe("external-mcp-old");
    expect(importedApiKeys[0].connectionId).toBe(stored.nangoConnectionId);
    // Prior credential revoked AFTER the successful re-key (no stale credential).
    expect(revokedConnections).toContain("external-mcp-old");
  });

  it("EVERY keyed save reconciles the row's keyless identity, not only its first upgrade", async () => {
    // A row that already carries a credential: the first upgrade is long past,
    // so a keyless identity still live here is one an earlier retire failed to
    // take away. The save has to retire it anyway.
    servers.set("k1", {
      id: "k1",
      scope: "user",
      userId: "u1",
      label: "K",
      serverUrl: "https://k",
      nangoConnectionId: "external-mcp-old",
    });
    await createServerHandler({ id: "k1", label: "K", serverUrl: "https://k", scope: "user", apiKey: "sk-new" });
    expect(retiredKeylessIdentities).toEqual(["external-mcp-keyless-k1"]);
    // IDENTITY-ONLY: a keyless id never reaches the credential service, on this
    // road or any other. The only credential call is the prior key's revoke.
    expect(revokedConnections).toEqual(["external-mcp-old"]);
    expect(registeredKeylessIdentities).toEqual([]);
  });

  it("a keyless save whose row is GONE by the time the identity is registered registers nothing", async () => {
    // The row lands, then the other request deletes it: the fresh re-read the
    // registration is guarded on no longer finds it.
    authzOverride.set("gone-1", null);
    await createServerHandler({ id: "gone-1", label: "G", serverUrl: "https://g", scope: "user" });
    expect(registeredKeylessIdentities).toEqual([]);
  });

  it("an ordinary keyless save registers exactly ONE identity for the row it wrote", async () => {
    // The witness the two cases below rest on must not be one that refuses
    // everything: a plain save of a plain row still gets its identity.
    await createServerHandler({ id: "plain-1", label: "P", serverUrl: "https://p", scope: "user" });
    expect(registeredKeylessIdentities).toEqual(["external-mcp-keyless-plain-1"]);
    expect(revokedConnections).toEqual([]);
  });

  it("a keyless save whose row was REPLACED at the same id registers nothing and retires nothing", async () => {
    // cinatra#3485 fix leg 2. The row the fresh read hands back has the same
    // scope, the same absent owner and no key, and it is still not this save's
    // row: it was created at a different instant, which is what a delete and a
    // fresh registration at the same id leave behind. Scope, owner and the
    // missing key cannot tell the two apart, so without the stamps this save
    // would retire the replacement's identity and register its own over it.
    platformAdmin = true;
    servers.set("g9", {
      id: "g9",
      scope: "global",
      userId: null,
      label: "G",
      serverUrl: "https://g",
      nangoConnectionId: null,
      createdAt: "2026-01-01T00:00:10.000Z",
      updatedAt: "2026-01-01T00:00:10.000Z",
    });
    // What every fresh read of this id returns: the replacement, with the
    // stamps of a row this save never wrote.
    authzOverride.set("g9", {
      id: "g9",
      scope: "global",
      userId: null,
      label: "G",
      serverUrl: "https://g",
      nangoConnectionId: null,
      createdAt: "2026-02-02T00:00:00.000Z",
      updatedAt: "2026-02-02T00:00:00.000Z",
    });
    // The identity the replacement's own registration left behind, owned by the
    // person who registered it.
    keylessIdentityOwner = "other-admin";
    await createServerHandler({ id: "g9", label: "G", serverUrl: "https://g", scope: "global" });
    expect(registeredKeylessIdentities).toEqual([]);
    expect(retiredKeylessIdentities).toEqual([]);
  });

  it("rolls back the just-imported credential when the guarded write CONFLICTS (TOCTOU)", async () => {
    // Real row is global; authz view says the actor owns a user row → per-op authz
    // passes, guarded UPDATE conflicts. The imported credential must be revoked and
    // the real row untouched.
    servers.set("row1", { id: "row1", scope: "global", userId: null, label: "G", serverUrl: "https://g" });
    authzOverride.set("row1", { id: "row1", scope: "user", userId: "u1", label: "G", serverUrl: "https://g" });
    sessionUserId = "u1";
    platformAdmin = false;
    await expect(
      createServerHandler({ id: "row1", label: "hijack", serverUrl: "https://x", scope: "user", apiKey: "sk-x" }),
    ).rejects.toThrow(/changed while saving/i);
    expect(importedApiKeys).toHaveLength(1);
    expect(revokedConnections).toContain(importedApiKeys[0].connectionId);
    expect(servers.get("row1")?.scope).toBe("global");
    expect(servers.get("row1")?.label).toBe("G");
  });

  // cinatra#3397 — the identity's ORGANIZATION. A connection created by
  // registering a server on the MCP Servers page carries the creating person's
  // own organization, read from the signed-in actor; without it the Sharing
  // tab's workspace share is refused by the ratified write-time veto (a
  // workspace locus on a null-org identity row is `invalid_locus`).
  it("a SELF-registered user row stores the CREATING person's OWN organization on the identity", async () => {
    sessionActiveOrganizationId = "org-1";
    await createServerHandler({
      label: "Mine",
      serverUrl: "https://m",
      scope: "user",
      apiKey: "sk-mine",
    });
    expect(importedApiKeys).toHaveLength(1);
    expect(importedApiKeys[0].identity).toMatchObject({
      ownerUserId: "u1",
      organizationId: "org-1",
      seed: "owner",
    });
  });

  it("an admin RE-KEYING ANOTHER person's user row never re-homes the identity to the ADMIN's organization", async () => {
    // Cross-org safety stands: the row's owner is preserved, and the credential
    // it points at stays org-less — it is not the acting admin's connection.
    servers.set("k1", {
      id: "k1",
      scope: "user",
      userId: "other",
      label: "K",
      serverUrl: "https://k",
      nangoConnectionId: "external-mcp-old",
    });
    sessionUserId = "admin";
    platformAdmin = true;
    sessionActiveOrganizationId = "org-admin";
    const r = await createServerHandler({
      id: "k1",
      label: "K",
      serverUrl: "https://k",
      scope: "user",
      apiKey: "sk-new",
    });
    expect(r.banner).toBe("saved");
    expect(servers.get("k1")?.userId).toBe("other");
    expect(importedApiKeys).toHaveLength(1);
    expect(importedApiKeys[0].identity).toMatchObject({
      ownerUserId: "other",
      organizationId: null,
      seed: "owner",
    });
  });

  it("RESURRECTION guard: a keyless edit CONFLICTS when the connection moved under it", async () => {
    // Real row already re-keyed to a NEW connection; the actor's fresh-authz view
    // still shows the OLD one. A keyless edit that would write the OLD connection
    // back must FAIL CLOSED — never resurrect the revoked pointer (which would
    // leave the row advertising an unmintable key).
    servers.set("k1", { id: "k1", scope: "user", userId: "u1", label: "K", serverUrl: "https://k", nangoConnectionId: "external-mcp-NEW" });
    authzOverride.set("k1", { id: "k1", scope: "user", userId: "u1", label: "K", serverUrl: "https://k", nangoConnectionId: "external-mcp-OLD" });
    await expect(
      createServerHandler({ id: "k1", label: "renamed", serverUrl: "https://k", scope: "user" }),
    ).rejects.toThrow(/changed while saving/i);
    // The row keeps its NEW connection (not resurrected to OLD).
    expect(servers.get("k1")?.nangoConnectionId).toBe("external-mcp-NEW");
  });
});

describe("deleteServerHandler authz", () => {
  it("a non-admin CANNOT delete a GLOBAL server", async () => {
    servers.set("g1", { id: "g1", scope: "global", userId: null, label: "G", serverUrl: "https://g" });
    platformAdmin = false;
    await expect(deleteServerHandler({ id: "g1" })).rejects.toThrow(/platform admin/i);
    expect(servers.has("g1")).toBe(true);
  });

  it("an admin CAN delete a GLOBAL server", async () => {
    servers.set("g1", { id: "g1", scope: "global", userId: null, label: "G", serverUrl: "https://g" });
    platformAdmin = true;
    const r = await deleteServerHandler({ id: "g1" });
    expect(r.banner).toBe("deleted");
    expect(servers.has("g1")).toBe(false);
  });

  it("a user CAN delete their OWN server but NOT another user's", async () => {
    servers.set("mine", { id: "mine", scope: "user", userId: "u1", label: "M", serverUrl: "https://m" });
    servers.set("theirs", { id: "theirs", scope: "user", userId: "other", label: "T", serverUrl: "https://t" });
    expect((await deleteServerHandler({ id: "mine" })).banner).toBe("deleted");
    await expect(deleteServerHandler({ id: "theirs" })).rejects.toThrow(/your own/i);
    expect(servers.has("theirs")).toBe(true);
  });

  it("an ORG/team/workspace row can be deleted ONLY by a platform admin", async () => {
    servers.set("org1", { id: "org1", scope: "org", userId: null, label: "O", serverUrl: "https://o" });
    platformAdmin = false;
    await expect(deleteServerHandler({ id: "org1" })).rejects.toThrow(/platform admin/i);
    expect(servers.has("org1")).toBe(true);
    platformAdmin = true;
    expect((await deleteServerHandler({ id: "org1" })).banner).toBe("deleted");
  });

  it("a missing id is idempotent success (no over-exposure)", async () => {
    const r = await deleteServerHandler({ id: "gone" });
    expect(r.banner).toBe("deleted");
  });

  it("requires an id", async () => {
    await expect(deleteServerHandler({})).rejects.toThrow(/id is required/i);
  });

  it("REVOKES the row's stored API key connection on delete (cinatra#1407 defect 1)", async () => {
    servers.set("k1", {
      id: "k1",
      scope: "user",
      userId: "u1",
      label: "K",
      serverUrl: "https://k",
      nangoConnectionId: "external-mcp-x",
    });
    const r = await deleteServerHandler({ id: "k1" });
    expect(r.banner).toBe("deleted");
    expect(revokedConnections).toContain("external-mcp-x");
    // The keyed delete road is UNCHANGED at the credential store: exactly the
    // row's own stored connection, and no request for the derived keyless id
    // (codex convergence finding 4).
    expect(revokedConnections).toEqual(["external-mcp-x"]);
    expect(retiredKeylessIdentities).toEqual(["external-mcp-keyless-k1"]);
  });

  it("a KEYLESS row delete retires its own identity and revokes NOTHING at the credential store", async () => {
    servers.set("k2", { id: "k2", scope: "user", userId: "u1", label: "K2", serverUrl: "https://k2" });
    await deleteServerHandler({ id: "k2" });
    // cinatra#3485 CHANGED this case’s expectation. A keyless row now carries an
    // `externalMcp` connection identity of its own (addressed by the id derived
    // from the row, not by a credential pointer), so the delete takes the same
    // identity-first road to soft-delete it — previously it revoked nothing at
    // all and the identity would have outlived the server on the Sharing tab.
    // The row still stores no credential, so no credential connection id is
    // revoked: the credential road is not travelled at all, and the identity is
    // retired identity-ONLY (codex convergence finding 4 changed this from a
    // credential-road revoke of the derived id).
    expect(revokedConnections).toEqual([]);
    expect(retiredKeylessIdentities).toEqual(["external-mcp-keyless-k2"]);
  });

  it("delete guard CONFLICTS when the row was re-keyed under the actor (keeps the live connection)", async () => {
    // Real row re-keyed to NEW; the actor's fresh-authz view still shows OLD. The
    // witnessed guarded delete must refuse (the row keeps its NEW, live connection)
    // rather than removing the row and orphaning the new credential.
    servers.set("k1", { id: "k1", scope: "user", userId: "u1", label: "K", serverUrl: "https://k", nangoConnectionId: "external-mcp-NEW" });
    authzOverride.set("k1", { id: "k1", scope: "user", userId: "u1", label: "K", serverUrl: "https://k", nangoConnectionId: "external-mcp-OLD" });
    await expect(deleteServerHandler({ id: "k1" })).rejects.toThrow(/changed while deleting/i);
    expect(servers.has("k1")).toBe(true);
    expect(servers.get("k1")?.nangoConnectionId).toBe("external-mcp-NEW");
  });

  // --- TOCTOU race (Refs cinatra#658) -------------------------------------
  it("REFUSES a delete when the row was promoted to GLOBAL under the actor (stale-cache race)", async () => {
    // Authz view says the actor owns a user row → owner-delete authz passes. The
    // REAL row is global. The guarded DELETE must refuse rather than delete the
    // now-global row by id.
    servers.set("d1", { id: "d1", scope: "global", userId: null, label: "G", serverUrl: "https://g" });
    authzOverride.set("d1", { id: "d1", scope: "user", userId: "u1", label: "G", serverUrl: "https://g" });
    sessionUserId = "u1";
    platformAdmin = false;
    await expect(deleteServerHandler({ id: "d1" })).rejects.toThrow(/changed while deleting|not authorized/i);
    expect(servers.has("d1")).toBe(true);
  });
});
