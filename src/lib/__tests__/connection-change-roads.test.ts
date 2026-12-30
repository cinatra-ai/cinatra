// cinatra#5317 — EVERY ROAD that creates, replaces, re-points or deletes a
// connection passes one ownership decision before the connection gateway is
// called. The list below walks the roads; a road added without the decision
// reaches the gateway in the refused cases and fails here. A member the
// gateway's contract gains without an ownership rule does not compile
// (GATEWAY_MEMBER_RULES in src/lib/extension-capabilities-registry.ts), and one
// outside the contract is refused at the call (the last test).
//
// The gateway is an OAuth provider double that records every member that would
// change a connection. Three cases, all with made-up connection keys:
//   - one owner: the road reaches the gateway (so the walk proves the road is real);
//   - the owner archived, another connector the only declarer now: the saved
//     connection is recorded for the archived one, so it stays as it is;
//   - two declarers: the key has no owner.
// In the two refused cases the gateway is never called and nothing is stored.
// A key that the gateway states to hold ONE connection for the installation is
// walked once more: every road but the provider's callback asks for a manager.
import { beforeEach, describe, expect, it, vi } from "vitest";

const ME = "user-me";
const ORG = "org-1";
const SAVED = "c-1";

type Row = Record<string, unknown> & { packageName: string };
const world = vi.hoisted(() => ({
  installed: [] as Record<string, unknown>[],
  identities: [] as Record<string, unknown>[],
  saved: {} as Record<string, { connectionId: string; providerConfigKey: string; scope?: "app" | "user"; userId?: string }[]>,
  /** What this process kept of `saved`, as long as it does not read afresh. */
  kept: null as null | Record<string, never[]>,
  gatewayCalls: [] as string[],
  /** The same calls with their arguments. */
  called: [] as unknown[][],
  /** All connections that each such call reads. */
  read: [] as unknown[],
  softDeleted: [] as string[],
  /** What happens elsewhere while the first identity row is removed. */
  duringRevocation: null as null | (() => void),
  settingsWritten: 0,
  /** What another process has stored by the second reading. */
  savedNext: null as null | Record<string, never[]>,
  role: "org_admin" as "org_admin" | "org_member" | "no request" | null,
}));

// Two made-up packages stand in for packages compiled into the host: they are
// keys of the generated manifest, which is what the host reads as compiled in.
const COMPILED_IN_NAMES = vi.hoisted(() => ["@example/compiled-a", "@example/compiled-b"] as const);
vi.mock("@/lib/generated/extensions.server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    STATIC_EXTENSION_MANIFEST: {
      ...(actual.STATIC_EXTENSION_MANIFEST as Record<string, unknown>),
      ...Object.fromEntries(COMPILED_IN_NAMES.map((packageName) => [packageName, { packageName, kind: "connector" }])),
    },
  };
});
vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async () => world.installed,
  readInstalledExtensionsByPackageName: async (name: string) =>
    world.installed.filter((r) => r.packageName === name),
}));
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  readNangoConnectionByNaturalKey: async (connectorKey: string, connectionId: string) =>
    world.identities.find((r) => r.connectorKey === connectorKey && r.connectionId === connectionId) ?? null,
  insertNangoConnection: async (row: Record<string, unknown>) => ({ id: "identity-new", ...row, created: true }),
  softDeleteNangoConnection: async (id: string) => {
    world.softDeleted.push(id);
    world.duringRevocation?.();
  },
}));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  seedExtensionAccessPolicyIfAbsent: async () => true,
  readExtensionAccessPolicy: async () => null,
  readExtensionCoOwners: async () => [],
  readExtensionInstalledBy: async () => null,
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => world.role && ({
    user: { id: ME, name: "Me", email: "me@example.test" },
    session: { activeOrganizationId: ORG },
  }),
  isPlatformAdmin: () => false,
  resolveOrgRoleForSession: async () => world.role,
  getActorContext: async () => {
    if (world.role === "no request") throw new Error("`headers` was called outside a request scope.");
    return world.role ? { principalId: ME, organizationId: ORG, orgRole: world.role } : undefined;
  },
}));
// The install row of a connector that the policy of the manage actions reads.
vi.mock("@/lib/connector-access-resolver", () => ({ resolveConnectorCanonicalAccessSync: () => ({ status: "absent" }) }));
// The disconnect road's own settings write; the module is the package's barrel.
vi.mock("../../../packages/google-oauth-connection/src/index", () => ({
  writeStoredGoogleOAuthSettings: () => {
    world.settingsWritten += 1;
  },
  deleteStoredGoogleOAuthSettings: () => {
    world.settingsWritten += 1;
  },
  clearGoogleOAuthNangoSyncMarker: () => {
    world.settingsWritten += 1;
  },
}));

import { NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
  resolveCapabilityProviders,
} from "@/lib/extension-capabilities-registry";
import * as gateway from "@/lib/nango-system";
import { ConnectionKeyOwnershipError, revokeConnection } from "@/lib/connection-identity-seam";
import { clearGoogleOAuthConnection, clearUserGoogleOAuthConnection } from "@cinatra-ai/google-oauth-connection/disconnect";
import * as reading from "@/lib/connector-config-fresh-scope";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { POST as connectSession } from "@/app/api/nango/connect/session/route";
import { POST as saveConnection } from "@/app/api/nango/connections/save/route";
import { POST as webhook } from "@/app/api/nango/webhook/route";

const PROVIDER = { chat: "made-up-chat", googleOAuth: "made-up-google" } as const;

/** The saved connections of a key as the gateway reads them. */
const savedUnder = (key: string) => {
  const inScope = reading.readConnectorConfigInScope?.("the saved connections", () => {
    const stored = world.saved;
    world.saved = world.savedNext ?? stored;
    world.savedNext = null;
    return stored;
  });
  return (inScope?.value ?? world.kept ?? world.saved)[key] ?? [];
};

type Owner = { scope?: string; userId?: string };
const isOf = (c: Owner, owner?: Owner) => !owner?.scope || ((c.scope ?? "app") === owner.scope && (owner.scope !== "user" || c.userId === owner.userId));

/** Reads all lists, takes the matching connections out of the one, and writes all lists, as the gateway does. */
const takeOut = (key: string, matches: (c: Owner & { connectionId: string }) => boolean) => {
  const all = Object.fromEntries(Object.keys(PROVIDER).map((name) => [name, [...savedUnder(name)]]));
  world.saved = { ...all, [key]: all[key].filter((c) => !matches(c)) };
  // The process keeps what it wrote.
  if (world.kept) world.kept = world.saved as never;
};

/** The OAuth provider double: answers reads, keeps the records it removes from, records every member that would change a connection. */
function oauthProviderDouble({ states, only, shows, multiple = false }: { states?: true; only?: string; shows?: true; multiple?: boolean } = {}) {
  const stated = (key: string) => ({ oneForInstallation: (!only || only === key) && states });
  const removes = (member: string, remove: (...args: never[]) => void) => async (...args: unknown[]) => {
    world.gatewayCalls.push(member);
    world.called.push([member, ...args]);
    world.read.push({ chat: savedUnder("chat"), googleOAuth: savedUnder("googleOAuth") });
    remove(...(args as never[]));
  };
  const records = (member: string, answer: unknown = undefined) =>
    async (...args: unknown[]) => {
      world.gatewayCalls.push(member);
      world.called.push([member, ...args]);
      world.read.push({ chat: savedUnder("chat"), googleOAuth: savedUnder("googleOAuth") });
      return answer;
    };
  return {
    isNangoConfigured: () => true,
    getNangoStatus: () => ({ status: "connected" as const, detail: "" }),
    getNangoSettings: () => ({}),
    getNangoOAuthCallbackUrl: () => "https://example.test/oauth/callback",
    providerConfigKeys: PROVIDER,
    connectionIds: {},
    connectorDefinitions: { chat: { key: "chat", multiple, ...stated("chat") }, googleOAuth: { key: "googleOAuth", multiple: false, ...stated("googleOAuth") } },
    listSavedNangoConnections: (key: string, opts?: { scope?: string; userId?: string }) =>
      savedUnder(key).filter((c) => isOf(c, opts)),
    // Without a scope it answers with the one for everybody; with a person's own only where that one serves everybody.
    getPrimarySavedNangoConnection: (key: string, opts?: { scope?: string; userId?: string }) =>
      savedUnder(key).find((c) => (c.scope ?? "app") === (opts?.scope ?? "app")) ?? (!opts?.scope && shows ? savedUnder(key)[0] ?? null : null),
    saveNangoConnectionRecord: records("saveNangoConnectionRecord"),
    removeNangoConnectionRecord: removes("removeNangoConnectionRecord", (key: string, id: string, owner?: Owner) => takeOut(key, (c) => c.connectionId === id && isOf(c, owner))),
    clearNangoConnectionRecords: removes("clearNangoConnectionRecords", (key: string, owner?: Owner) => takeOut(key, (c) => isOf(c, owner))),
    importNangoConnection: records("importNangoConnection"),
    deleteNangoConnection: records("deleteNangoConnection"),
    deleteNangoConnectionStrict: records("deleteNangoConnectionStrict"),
    createNangoConnectSession: records("createNangoConnectSession", "session-token"),
    handleNangoConnectSessionRequest: records("handleNangoConnectSessionRequest", { body: { sessionToken: "t" } }),
    handleNangoConnectionSaveRequest: records("handleNangoConnectionSaveRequest", { body: { success: true } }),
    handleNangoWebhookRequest: records("handleNangoWebhookRequest", { body: { ok: true } }),
  };
}

const connector = (packageName: string, status = "active"): Row => ({
  id: `row-${packageName}`,
  packageName,
  kind: "connector",
  status,
  version: "1.0.0",
  ownerLevel: "platform",
  organizationId: null,
  isDefault: true,
  connectorConnectionDeclaration: { connectionKeys: ["chat", "googleOAuth"] },
});

type Case = "one owner" | "owner archived" | "two declarers";
/** Sets the installed connectors for a case; `first` saved the connection. */
function arrange(which: Case, first: string, second: string) {
  world.installed =
    which === "one owner"
      ? [connector(first)]
      : which === "owner archived"
        ? [connector(first, "archived"), connector(second)]
        : [connector(first), connector(second)];
  world.identities = (["chat", "googleOAuth"] as const).map((key) => ({
    id: `identity-${key}`,
    organizationId: ORG,
    connectorPackageId: first,
    connectorKey: key,
    connectionId: SAVED,
    ownerUserId: ME,
  }));
  world.saved = {
    chat: [{ connectionId: SAVED, providerConfigKey: PROVIDER.chat, scope: "user", userId: ME }],
    googleOAuth: [{ connectionId: SAVED, providerConfigKey: PROVIDER.googleOAuth, scope: "user", userId: ME }],
  };
}

const post = (body: Record<string, unknown>) =>
  new Request("http://localhost/api", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
/** A road's answer: refused (an ownership refusal, or the HTTP refusal of a route), passed, or the status of another failure. */
async function outcome(run: () => Promise<unknown>): Promise<"refused" | "passed" | number> {
  try {
    const result = await run();
    if (result instanceof Response && !result.ok) return [401, 409].includes(result.status) ? "refused" : result.status;
    return "passed";
  } catch (err) {
    if (err instanceof ConnectionKeyOwnershipError) return "refused";
    throw err;
  }
}

// Made-up connectors. The connector-port roads need packages compiled into the
// host (the port hands the gateway to those only): two made-up packages are
// entered into the generated manifest above for that, with made-up declarations.
const MADE_UP = ["@made-up/chat-connector", "@other-vendor/chat-connector"] as const;
const COMPILED_IN = COMPILED_IN_NAMES;

type Road = { name: string; connectors: readonly [string, string]; run: (caller: string) => Promise<unknown> };
const ROADS: Road[] = [
  { name: "connect session route: reconnect", connectors: MADE_UP, run: () => connectSession(post({ connectorKey: "chat", reconnectConnectionId: SAVED, scope: "user" })) },
  { name: "connect session route: a new connection that replaces the saved one", connectors: MADE_UP, run: () => connectSession(post({ connectorKey: "chat", scope: "user" })) },
  { name: "save route", connectors: MADE_UP, run: () => saveConnection(post({ connectorKey: "chat", providerConfigKey: PROVIDER.chat, connectionId: SAVED, scope: "user" })) },
  { name: "provider callback (webhook)", connectors: MADE_UP, run: () => webhook(post({ type: "auth", success: true, providerConfigKey: PROVIDER.chat, connectionId: SAVED })) },
  { name: "delete (revokeConnection)", connectors: MADE_UP, run: () => revokeConnection({ connectorKey: "chat", connectionId: SAVED, providerConfigKey: PROVIDER.chat }) },
  { name: "Google OAuth disconnect", connectors: MADE_UP, run: () => clearUserGoogleOAuthConnection(ME) },
  { name: "host: save a connection record", connectors: MADE_UP, run: () => gateway.saveNangoConnectionRecord("chat", { connectionId: SAVED, providerConfigKey: PROVIDER.chat, scope: "user", userId: ME }) },
  { name: "host: import a credential", connectors: MADE_UP, run: () => gateway.importNangoConnection({ connectorKey: "chat", providerConfigKey: PROVIDER.chat, connectionId: SAVED, credentials: { type: "API_KEY", apiKey: "k" } }) },
  { name: "host: delete a credential", connectors: MADE_UP, run: () => gateway.deleteNangoConnection(PROVIDER.chat, SAVED) },
  { name: "host: delete a credential strictly", connectors: MADE_UP, run: () => gateway.deleteNangoConnectionStrict(PROVIDER.chat, SAVED) },
  { name: "host: remove a connection record", connectors: MADE_UP, run: () => gateway.removeNangoConnectionRecord("chat", SAVED) },
  { name: "host: clear the connection records", connectors: MADE_UP, run: () => gateway.clearNangoConnectionRecords("chat") },
  { name: "host: open a connect session", connectors: MADE_UP, run: () => gateway.createNangoConnectSession({ connectorKey: "chat", reconnectConnectionId: SAVED, scope: "user", userId: ME }) },
  { name: "dev setup hook and background job (the registry's surface)", connectors: MADE_UP, run: async () => {
    const surface = resolveCapabilityProviders(NANGO_SYSTEM_CAPABILITY)[0].impl as unknown as ReturnType<typeof oauthProviderDouble>;
    return surface.deleteNangoConnection(PROVIDER.chat, SAVED);
  } },
  { name: "connector setup page and server action (the connector's port)", connectors: COMPILED_IN, run: async (caller) => {
    const ctx = createExtensionHostContext(caller, ["capabilities"], {}, { imageCode: true });
    const surface = ctx.capabilities.resolveProviders(NANGO_SYSTEM_CAPABILITY)[0].impl as unknown as ReturnType<typeof oauthProviderDouble>;
    return surface.deleteNangoConnection(PROVIDER.chat, SAVED);
  } },
  { name: "connector: connect session through ctx.nango", connectors: COMPILED_IN, run: async (caller) => {
    const ctx = createExtensionHostContext(caller, ["nango"]);
    return ctx.nango.ensureConnectSession({ connectorKey: "chat", reconnectConnectionId: SAVED });
  } },
];

beforeEach(() => {
  __resetCapabilityRegistry();
  registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, { packageName: "@made-up/connection-gateway", impl: oauthProviderDouble() });
  world.gatewayCalls = [];
  world.softDeleted = [];
  world.settingsWritten = 0;
  world.kept = null;
  world.savedNext = null;
  world.called = [];
  world.read = [];
  world.duringRevocation = null;
  world.role = "org_admin";
});

describe.each(ROADS)("$name", ({ connectors, run }) => {
  const [first, second] = connectors;

  it("reaches the gateway while one connector owns the key", async () => {
    arrange("one owner", first, second);
    expect(await outcome(() => run(first))).toBe("passed");
    expect(world.gatewayCalls.length + world.softDeleted.length).toBeGreaterThan(0);
  });

  it("leaves the connection of an archived owner as it is", async () => {
    arrange("owner archived", first, second);
    // The connector that owns the key now acts; for a host road the caller does not count.
    expect(await outcome(() => run(second))).toBe("refused");
    expect(world.gatewayCalls).toEqual([]);
    expect(world.softDeleted).toEqual([]);
    expect(world.settingsWritten).toBe(0);
  });

  it("refuses a key two installed connectors declare", async () => {
    arrange("two declarers", first, second);
    expect(await outcome(() => run(first))).toBe("refused");
    expect(world.gatewayCalls).toEqual([]);
    expect(world.softDeleted).toEqual([]);
    expect(world.settingsWritten).toBe(0);
  });
});

const CALLBACK = "provider callback (webhook)";
const KINDS = [{ how: "states", gatewayThat: { states: true } }, { how: "shows", gatewayThat: { shows: true } }] as const;
describe.each(ROADS.filter(({ name }) => name !== CALLBACK).flatMap((road) => KINDS.map((kind) => ({ ...road, ...kind }))))("$name, for the one connection of the installation, which the gateway $how", ({ connectors: [first, second], run, gatewayThat }) => {
  it("only a manager changes it", async () => {
    __resetCapabilityRegistry();
    registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, { packageName: "@made-up/connection-gateway", impl: oauthProviderDouble(gatewayThat) });
    arrange("one owner", first, second);
    for (const role of ["org_member", null] as const) {
      world.role = role;
      expect([role, await outcome(() => run(first))]).toEqual([role, "refused"]);
      expect([world.gatewayCalls, world.softDeleted, world.settingsWritten]).toEqual([[], [], 0]);
    }
    world.role = "org_admin";
    expect(await outcome(() => run(first))).toBe("passed");
    expect(world.gatewayCalls.length + world.softDeleted.length).toBeGreaterThan(0);
  });
});

// red-first-pin: the callback of the provider needs no person
it("the callback of the provider needs no person", async () => {
  const { connectors: [first, second], run } = ROADS.find(({ name }) => name === CALLBACK)!;
  for (const { gatewayThat } of KINDS) {
    __resetCapabilityRegistry();
    registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, { packageName: "@made-up/connection-gateway", impl: oauthProviderDouble(gatewayThat) });
    arrange("one owner", first, second);
    world.role = null;
    world.gatewayCalls = [];
    expect(await outcome(() => run(first))).toBe("passed");
    expect(world.gatewayCalls).toEqual(["handleNangoWebhookRequest"]);
  }
});

it("a page is answered with a sentence when a manager must change the connection", async () => {
  __resetCapabilityRegistry();
  registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, { packageName: "@made-up/connection-gateway", impl: oauthProviderDouble({ states: true }) });
  arrange("one owner", MADE_UP[0], MADE_UP[1]);
  world.role = "org_member";
  const start = { connectorKey: "chat", scope: "user" };
  for (const answer of [
    await connectSession(post(start)),
    await saveConnection(post({ ...start, providerConfigKey: PROVIDER.chat, connectionId: "c-2" })),
  ]) {
    expect([answer.status, await answer.json()]).toEqual([
      409, { error: 'The "chat" connection serves the whole installation, so only an admin can change it.' },
    ]);
  }
});

const [APP, MINE, THEIRS] = [{ scope: "app" }, { scope: "user", userId: ME }, { scope: "user", userId: "other" }] as const;
const OTHER_KEY_STATES = { states: true, only: "googleOAuth" } as const;
// What the gateway says about the key, what is saved under it, and whether a member can save a connection of their own.
it.each([
  ["states that it is one for all", { states: true }, [[], [APP], [MINE], [THEIRS]], false],
  ["shows that it is one for all", { shows: true }, [[APP], [MINE], [THEIRS]], false],
  ["states it for another key only", OTHER_KEY_STATES, [[], [APP], [MINE], [THEIRS], [APP, THEIRS]], true],
  ["states it for no key, and has more than the one of the workspace, or nothing", {}, [[], [MINE], [THEIRS], [APP, THEIRS], [APP, MINE]], true],
  ["states it for no key, and has the one of the workspace alone", {}, [[APP]], false],
] as const)("each saved connection, asked for with either scope, where the gateway %s", async (_what, gatewayThat, savedOnes, memberSavesOwn) => {
  for (const saved of savedOnes) {
    for (const scope of ["app", "user"] as const) {
      for (const role of ["org_admin", "org_member"] as const) {
        __resetCapabilityRegistry();
        registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, { packageName: "@made-up/connection-gateway", impl: oauthProviderDouble(gatewayThat) });
        arrange("one owner", MADE_UP[0], MADE_UP[1]);
        world.identities = [];
        world.saved.chat = saved.map((owner, at) => ({ connectionId: `saved-${at}`, providerConfigKey: PROVIDER.chat, ...owner }));
        world.role = role;
        world.gatewayCalls = [];
        const started = await connectSession(post({ connectorKey: "chat", scope }));
        const savedNow = await saveConnection(post({ connectorKey: "chat", providerConfigKey: PROVIDER.chat, connectionId: "new", scope }));
        // The route itself asks for a manager for a change of the workspace's own.
        const refusal = scope === "app" ? 403 : 409;
        const passes = role === "org_admin" || (scope === "user" && memberSavesOwn);
        expect({ saved, scope, role, answers: [started.status, savedNow.status], calls: world.gatewayCalls }).toEqual({
          saved, scope, role, answers: passes ? [200, 200] : [refusal, refusal],
          calls: passes ? ["handleNangoConnectSessionRequest", "handleNangoConnectionSaveRequest"] : [],
        });
      }
    }
  }
});

// red-first-pin: with the one of the workspace alone, a setup without a person renews it, and a key for several takes a person's own
it("with the one of the workspace alone, a setup without a person renews it, and a key for several takes a person's own", async () => {
  for (const [multiple, role, owner] of [[false, null, APP], [true, "org_member", MINE]] as const) {
    __resetCapabilityRegistry();
    registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, { packageName: "@made-up/connection-gateway", impl: oauthProviderDouble({ multiple }) });
    arrange("one owner", MADE_UP[0], MADE_UP[1]);
    world.saved.chat = [{ connectionId: SAVED, providerConfigKey: PROVIDER.chat, scope: "app" }];
    world.role = role;
    world.gatewayCalls = [];
    await gateway.saveNangoConnectionRecord("chat", { connectionId: "new", providerConfigKey: PROVIDER.chat, ...owner });
    expect(world.gatewayCalls).toEqual(["saveNangoConnectionRecord"]);
  }
});

it("every road leaves the connection of an archived owner as it is, also when this process kept none", async () => {
  const forTheInstallation: Road = { name: "Google OAuth disconnect of the installation", connectors: MADE_UP, run: () => clearGoogleOAuthConnection() };
  for (const { name, connectors: [first, second], run } of [...ROADS, forTheInstallation]) {
    arrange("owner archived", first, second);
    world.kept = {};
    expect([name, await outcome(() => run(second)), world.gatewayCalls, world.softDeleted, world.settingsWritten]).toEqual([name, "refused", [], [], 0]);
  }
});

it("a disconnect removes the connection that it was asked about, not the one that this process kept", async () => {
  const key = PROVIDER.googleOAuth;
  for (const [disconnect, owner] of [[() => clearUserGoogleOAuthConnection(ME), { scope: "user", userId: ME }], [clearGoogleOAuthConnection, { scope: "app" }]] as const) {
    const connection = (connectionId: string) => ({ googleOAuth: [{ connectionId, providerConfigKey: key, ...owner }] });
    // The kept one belongs to a connector that is archived now, the present one to the connector in use.
    arrange("owner archived", MADE_UP[0], MADE_UP[1]);
    world.identities.push({ ...world.identities[1], id: "identity-present", connectorPackageId: MADE_UP[1], connectionId: "present" });
    world.kept = connection(SAVED) as never;
    world.saved = connection("present") as never;
    // Another process saves one more as soon as the decision has read.
    world.savedNext = { googleOAuth: [...connection("present").googleOAuth, ...connection("later").googleOAuth], chat: [{ connectionId: "c-9", providerConfigKey: PROVIDER.chat }] } as never;
    [world.called, world.softDeleted] = [[], []];
    // A member changes nothing under a key that holds one connection, whatever this process kept.
    __resetCapabilityRegistry();
    registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, { packageName: "@made-up/connection-gateway", impl: oauthProviderDouble({ states: true }) });
    const [saved, savedNext] = [world.saved, world.savedNext];
    world.role = "org_member";
    expect([await outcome(disconnect), world.softDeleted, world.called]).toEqual(["refused", [], []]);
    [world.role, world.saved, world.savedNext, world.settingsWritten] = ["org_admin", saved, savedNext, 0];
    await disconnect();
    expect(world.softDeleted).toEqual(["identity-present"]);
    expect(world.called).toEqual([["deleteNangoConnection", key, "present"], ["removeNangoConnectionRecord", "googleOAuth", "present", undefined]]);
    expect(world.saved).toEqual({ ...connection("later"), chat: [{ connectionId: "c-9", providerConfigKey: PROVIDER.chat }] });
  }
});

it("a refused disconnect of the installation changes nothing, also where no record names its connection", async () => {
  const person = { connectionId: "own", providerConfigKey: PROVIDER.googleOAuth, ...MINE };
  for (const saved of [[], [person]]) {
    arrange("owner archived", MADE_UP[0], MADE_UP[1]);
    world.saved.googleOAuth = [...saved];
    // The service has it under its first id, saved by the connector that is archived now.
    world.identities = [{ ...world.identities[1], id: "identity-first", connectionId: "cinatra-google-oauth" }];
    expect([await outcome(clearGoogleOAuthConnection), world.settingsWritten, world.softDeleted, world.called]).toEqual(["refused", 0, [], []]);
    expect(world.saved.googleOAuth).toEqual(saved);
    // The connector that is in use now saved it: it goes, and a person's own stays.
    world.identities[0].connectorPackageId = MADE_UP[1];
    expect([await outcome(clearGoogleOAuthConnection), world.settingsWritten, world.softDeleted]).toEqual(["passed", 2, ["identity-first"]]);
    expect(world.called).toEqual([
      ["deleteNangoConnection", PROVIDER.googleOAuth, "cinatra-google-oauth"], ["removeNangoConnectionRecord", "googleOAuth", "cinatra-google-oauth", undefined],
    ]);
    expect(world.saved.googleOAuth).toEqual(saved);
    [world.called, world.softDeleted, world.settingsWritten] = [[], [], 0];
  }
});

it("a disconnect of the installation leaves a person's own connection, also under the first id", async () => {
  arrange("one owner", MADE_UP[0], MADE_UP[1]);
  const own = { connectionId: "cinatra-google-oauth", providerConfigKey: PROVIDER.googleOAuth, ...MINE };
  world.saved.googleOAuth = [own];
  world.identities[1].connectionId = own.connectionId;
  expect([await outcome(clearGoogleOAuthConnection), world.settingsWritten, world.softDeleted, world.called]).toEqual(["passed", 2, [], []]);
  expect(world.saved.googleOAuth).toEqual([own]);
});

it("a disconnect is refused before it changes anything where its connection stands under a key of the service that nobody may change", async () => {
  for (const [disconnect, owner] of [[clearGoogleOAuthConnection, APP], [() => clearUserGoogleOAuthConnection(ME), MINE]] as const) {
    // The key "chat" has no active connector, or two; "googleOAuth" has its one.
    for (const [first, second] of [[["googleOAuth"], []], [["googleOAuth", "chat"], ["chat"]]]) {
      arrange("two declarers", MADE_UP[0], MADE_UP[1]);
      world.installed = [[MADE_UP[0], first], [MADE_UP[1], second]].map(([name, connectionKeys]) =>
        ({ ...connector(name as string), connectorConnectionDeclaration: { connectionKeys } }));
      // The one before it could go: it stays too, as the disconnect is decided as a whole.
      const saved = [["g-1", PROVIDER.googleOAuth], [SAVED, PROVIDER.chat]].map(([connectionId, providerConfigKey]) => ({ connectionId, providerConfigKey, ...owner }));
      world.saved.googleOAuth = [...saved];
      expect([await outcome(disconnect), world.settingsWritten, world.softDeleted, world.called]).toEqual(["refused", 0, [], []]);
      expect(world.saved.googleOAuth).toEqual(saved);
    }
  }
});

it("a disconnect that is refused on the way keeps the settings", async () => {
  arrange("one owner", MADE_UP[0], MADE_UP[1]);
  world.saved.googleOAuth = [{ connectionId: SAVED, providerConfigKey: PROVIDER.googleOAuth, ...APP }];
  // A second connector that declares the key is installed after the decision.
  world.duringRevocation = () => void world.installed.push(connector(MADE_UP[1]));
  expect([await outcome(clearGoogleOAuthConnection), world.settingsWritten, world.softDeleted, world.called]).toEqual(["refused", 0, ["identity-googleOAuth"], []]);
});

it("on every road the gateway itself reads what is stored now, not what this process kept", async () => {
  for (const { name, connectors: [first, second], run } of ROADS) {
    arrange("one owner", first, second);
    const stored = world.saved;
    const gone = [{ connectionId: "gone", providerConfigKey: PROVIDER.chat, ...APP }];
    world.kept = { chat: gone, googleOAuth: gone } as never;
    [world.read, world.gatewayCalls] = [[], []];
    expect([name, await outcome(() => run(first))]).toEqual([name, "passed"]);
    expect(world.gatewayCalls.length).toBeGreaterThan(0);
    // Every call of the road, and the list of every key.
    expect([name, world.read]).toEqual([name, world.gatewayCalls.map(() => stored)]);
  }
});

it("a clearing takes out only what is stored now, and leaves what was saved meanwhile", async () => {
  const one = (connectionId: string, owner: object) => ({ connectionId, providerConfigKey: PROVIDER.chat, ...owner });
  for (const [next, left, calls] of [
    [null, [], ["clearNangoConnectionRecords"]],
    [[one("c-7", APP), one("later", THEIRS)], [one("later", THEIRS)], ["removeNangoConnectionRecord"]],
  ] as const) {
    arrange("one owner", MADE_UP[0], MADE_UP[1]);
    // This process kept no connection of the other key: a write from what it kept would lose that one.
    const googleOAuth = [{ connectionId: "g-1", providerConfigKey: PROVIDER.googleOAuth, ...APP }];
    [world.kept, world.gatewayCalls] = [{ chat: [one("gone", APP)], googleOAuth: [] } as never, []];
    world.saved = { chat: [one("c-7", APP)], googleOAuth } as never;
    world.savedNext = next && ({ chat: next, googleOAuth } as never);
    await gateway.clearNangoConnectionRecords("chat");
    expect([world.saved, world.gatewayCalls]).toEqual([{ chat: left, googleOAuth }, calls]);
  }
});

it("a decision goes by one reading of the saved connections, whatever another process stores meanwhile", async () => {
  const one = (connectionId: string, owner: object) => ({ chat: [{ connectionId, providerConfigKey: PROVIDER.chat, ...owner }] }) as never;
  const both = { chat: [{ connectionId: "c-7", providerConfigKey: PROVIDER.chat, ...APP }, { connectionId: "c-8", providerConfigKey: PROVIDER.chat, ...THEIRS }] } as never;
  const replaces = () => saveConnection(post({ connectorKey: "chat", providerConfigKey: PROVIDER.chat, connectionId: "new", scope: "user" }));
  for (const [now, next, answer] of [
    [one("c-7", APP), one("c-8", THEIRS), "refused"], [one("c-8", THEIRS), one("c-7", APP), "refused"], [both, one("c-8", THEIRS), "passed"],
  ] as const) {
    __resetCapabilityRegistry();
    registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, { packageName: "@made-up/connection-gateway", impl: oauthProviderDouble({ shows: true }) });
    arrange("one owner", MADE_UP[0], MADE_UP[1]);
    [world.role, world.saved, world.savedNext, world.gatewayCalls] = ["org_member", now, next, []];
    expect([await outcome(replaces), world.gatewayCalls]).toEqual([answer, answer === "passed" ? ["handleNangoConnectionSaveRequest"] : []]);
  }
});

it("the decision about a save reads what is stored now, not what this process kept", async () => {
  const saveOwn = () => saveConnection(post({ connectorKey: "chat", providerConfigKey: PROVIDER.chat, connectionId: "new", scope: "user" }));
  // The one of the installation was saved meanwhile, or one of a connector that is archived now.
  for (const [which, role, status, error] of [
    ["one owner", "org_member", 409, 'The "chat" connection serves the whole installation, so only an admin can change it.'],
    ["owner archived", "org_admin", 409, expect.stringContaining('A saved "chat" connection belongs to another connector')],
  ] as const) {
    __resetCapabilityRegistry();
    registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, { packageName: "@made-up/connection-gateway", impl: oauthProviderDouble({ shows: true }) });
    arrange(which, MADE_UP[0], MADE_UP[1]);
    world.role = role;
    world.kept = { chat: [] };
    const answer = await saveOwn();
    expect([answer.status, await answer.json()]).toEqual([status, { error }]);
    expect(world.gatewayCalls).toEqual([]);
  }
});

it("a change outside a request is refused as one without a manager", async () => {
  __resetCapabilityRegistry();
  registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, { packageName: "@made-up/connection-gateway", impl: oauthProviderDouble({ states: true }) });
  arrange("one owner", MADE_UP[0], MADE_UP[1]);
  world.role = "no request";
  await expect(gateway.deleteNangoConnection(PROVIDER.chat, SAVED)).rejects.toThrow(
    new ConnectionKeyOwnershipError('The "chat" connection serves the whole installation, so only an admin can change it.'));
  expect(world.gatewayCalls).toEqual([]);
});

// red-first-pin: a person without a manager's role still changes a connection of their own
it("a person without a manager's role still changes a connection of their own", async () => {
  arrange("one owner", MADE_UP[0], MADE_UP[1]);
  world.role = "org_member";
  // Also beside the one of the workspace, which a read that names no person gets.
  for (const beside of [[], [{ connectionId: "c-2", providerConfigKey: PROVIDER.chat, scope: "app" as const }]]) {
    world.saved.chat.push(...beside);
    world.gatewayCalls = [];
    expect((await saveConnection(post({ connectorKey: "chat", providerConfigKey: PROVIDER.chat, connectionId: SAVED, scope: "user" }))).status).toBe(200);
    expect(world.gatewayCalls).toEqual(["handleNangoConnectionSaveRequest"]);
  }
});

describe("the gateway's surface", () => {
  it("a connector never changes a connection under a key it does not own", async () => {
    arrange("one owner", COMPILED_IN[0], COMPILED_IN[1]);
    const ctx = createExtensionHostContext(COMPILED_IN[1], ["capabilities"], {}, { imageCode: true });
    const surface = ctx.capabilities.resolveProviders(NANGO_SYSTEM_CAPABILITY)[0].impl as unknown as ReturnType<typeof oauthProviderDouble>;
    expect(await outcome(() => surface.saveNangoConnectionRecord("chat", { connectionId: "c-2", providerConfigKey: PROVIDER.chat }))).toBe("refused");
    expect(world.gatewayCalls).toEqual([]);
  });

  it("refuses a member it has no ownership rule for", async () => {
    __resetCapabilityRegistry();
    registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, {
      packageName: "@made-up/connection-gateway",
      impl: { ...oauthProviderDouble(), replaceEveryConnection: async () => world.gatewayCalls.push("replaceEveryConnection") },
    });
    const surface = resolveCapabilityProviders(NANGO_SYSTEM_CAPABILITY)[0].impl as unknown as { replaceEveryConnection: () => unknown };
    expect(() => surface.replaceEveryConnection()).toThrow(/has no ownership rule/);
    expect(world.gatewayCalls).toEqual([]);
  });

  it("an external MCP server's credential keeps today's rule", async () => {
    arrange("two declarers", MADE_UP[0], MADE_UP[1]);
    await gateway.importNangoConnection({ providerConfigKey: "made-up-external-mcp", connectionId: "external-mcp-1", credentials: { type: "API_KEY", apiKey: "k" } });
    expect(world.gatewayCalls).toEqual(["importNangoConnection"]);
  });
});
