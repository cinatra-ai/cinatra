// A person's disconnect ends the registration of the connection. A made-up
// connector is activated through the two real loaders, from the image and from
// the store of installed packages, and pressed through the real action route.
// Its records are saved through the real save road. The tables, the session, the
// trust verdict and the connection service are stand-ins.
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { PACKAGE, KEY, ID } = vi.hoisted(() => ({
  PACKAGE: "@example/made-up-connector",
  KEY: "madeUp",
  ID: "made-up-connection",
}));

type ConnectionRow = {
  id: string; organization_id: string | null; connector_package_id: string; connector_key: string;
  connection_id: string; owner_user_id: string; created_at: Date; deleted_at: Date | null;
};
type Surface = ReturnType<typeof surface>;

const state = vi.hoisted(() => ({
  user: "admin-a",
  organization: "org-1" as string | null,
  first: undefined as Promise<unknown> | undefined,
  other: undefined as Promise<unknown> | undefined,
  waits: 0,
  failsFor: "",
  /** What happens during the next reads of a registration, in order. */
  duringReads: [] as (undefined | (() => Promise<unknown>))[],
  privately: [] as string[],
  rows: [] as ConnectionRow[],
  policies: new Map<string, Record<string, unknown>>(),
  saved: [] as string[],
  storeFails: "" as "" | "reading" | "ending",
  image: {} as Surface,
  installs: [] as Record<string, unknown>[],
  trusted: true,
  ranBy: "",
}));

/** The table of registrations: it answers the statements the real store sends. */
const query = async (sql: string, values: unknown[]) => {
  const { rows } = state;
  const live = (key: unknown, id: unknown) =>
    rows.filter((row) => !row.deleted_at && row.connector_key === key && row.connection_id === id);
  if (sql.includes("INSERT INTO")) {
    const [organization_id, connector_package_id, connector_key, connection_id, owner_user_id] = values as string[];
    if (live(connector_key, connection_id).length > 0) return { rows: [] };
    const row: ConnectionRow = {
      id: `row-${rows.length + 1}`, organization_id, connector_package_id, connector_key, connection_id,
      owner_user_id, created_at: new Date(), deleted_at: null,
    };
    rows.push(row);
    return { rows: [row] };
  }
  if (sql.includes("SET deleted_at = now()")) {
    if (state.storeFails === "ending" && (!state.failsFor || state.failsFor === values[0])) throw new Error("the store is unreachable");
    for (const row of rows) if (row.id === values[0] && !row.deleted_at) row.deleted_at = new Date();
    return { rows: [] };
  }
  // The gateway reads the registration too, before the record goes.
  if (state.storeFails === "reading" && state.saved.length === 0) throw new Error("the store is unreachable");
  const found = live(values[0], values[1]);
  await state.duringReads.shift()?.();
  return { rows: found };
};

vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  seedExtensionAccessPolicyIfAbsent: async (_kind: string, id: string, policy: Record<string, unknown>) => {
    if (state.policies.has(id)) return false;
    state.policies.set(id, policy);
    return true;
  },
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionById: async (id: string) => state.installs.find((install) => install.id === id) ?? null,
  readInstalledExtensionsByPackageName: async (name: string) => (name === PACKAGE ? state.installs : []),
  listInstalledExtensions: async () => state.installs,
}));
vi.mock("@cinatra-ai/extensions", () => ({
  fireExtensionCapabilityTeardown: async (name: string) =>
    (await import("@/lib/extension-capability-teardown")).teardownExtensionCapabilities(name),
}));
vi.mock("@cinatra-ai/agents", () => ({ withInstallLock: (_: string, run: () => Promise<unknown>) => run() }));
vi.mock("@cinatra-ai/extensions/enforce-extension-access", () => ({ canExtensionAccess: async () => ({ allowed: true }) }));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: state.user }, session: { activeOrganizationId: state.organization } }),
}));
vi.mock("@/lib/extension-host-actor", () => ({ resolveExtensionActorContext: async () => ({ principalId: state.user }) }));
vi.mock("@/lib/extensions", () => ({}));
vi.mock("@/lib/generated/extensions.server", () => {
  const record = () => ({
    packageName: PACKAGE, version: "1.0.0", serverEntry: "./register", requestedHostPorts: ["ui"],
    sdkAbiRange: "^2", envOverrides: null, resolution: "guardedOptional", ...state.image,
  });
  return {
    get STATIC_EXTENSION_RECORDS() { return [record()]; },
    STATIC_EXTENSION_MANIFEST: { get [PACKAGE]() { return record(); } },
    GENERATED_EXTENSION_SERVER_ENTRIES: { [PACKAGE]: { load: async () => ({ register }) } },
  };
});
vi.mock("@/lib/extension-package-store", () => ({ verifyMaterializedPackageIntegrity: async () => true }));
vi.mock("@/lib/extension-signature", () => ({ resolveSignatureVerdict: () => undefined, signaturesRequired: () => false }));
vi.mock("@/lib/extension-trust", () => ({
  classifyExtensionTrust: () => ({ trusted: state.trusted, tier: "made-up", reason: "made up" }),
  untrustedActivationMode: () => "refuse",
}));
vi.mock("@/lib/extension-migration-host", () => ({
  applyMigrationsForTrustedRecords: async () => ({ applied: [], refused: [] }),
  applyMigrationUnionForTrustedRecords: async () => ({ applied: [], refused: [] }),
}));

import { POST } from "@/app/api/extensions/[installId]/actions/[actionId]/route";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { __resetExtensionUiRegistry } from "@/lib/extension-ui-registry";
import { __resetVersionKeyedServingForTests } from "@/lib/extension-version-keyed-serving";
import { loadRuntimePackageExtensions } from "@/lib/runtime-package-loader";
import { reactivateBundledFallbackInProcess } from "@/lib/static-bundle-loader";
import { NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";

type Gateway = {
  saveNangoConnectionRecord(key: string, record: { connectionId: string; providerConfigKey: string; scope?: "user" }): Promise<void>;
  clearNangoConnectionRecords(key: string): Promise<void>;
  removeNangoConnectionRecord(key: string, connectionId: string): Promise<void>;
};
type Action = { id: string; handler: (input: unknown) => Promise<unknown> };

/** A setup surface. "swapped": the same two actions with the roles the other way round. */
function surface(kind: "fields" | "tab" | "no role" | "swapped") {
  const [connects, disconnects] = kind === "swapped" ? ["clear", "save"] : ["save", "clear"];
  const pair = [
    { kind: "named-action", label: "Connect", actionId: connects, role: "connect" },
    { kind: "named-action", label: "Disconnect", actionId: disconnects, ...(kind === "no role" ? {} : { role: "disconnect" }) },
  ];
  const check = { kind: "named-action", label: "Check", actionId: "check" };
  return {
    uiSurface: "schema-config" as const,
    configSchema: {
      title: "Made up",
      fields: kind === "tab" ? [check] : pair,
      ...(kind === "tab" ? { tabs: [{ id: "more", label: "More", fields: pair }] } : {}),
    },
  };
}

/** The connector's code: "save" and "clear" make the same call to drop the record. */
function register(ctx: { ui: { registerAction(action: Action): void } }, version = "image") {
  const gateway = () =>
    createExtensionHostContext(PACKAGE, ["capabilities"], {}, { imageCode: true })
      .capabilities.resolveProviders(NANGO_SYSTEM_CAPABILITY)[0].impl as Gateway;
  const save = async (input: unknown) => {
    state.ranBy = version;
    if (input === "bad key") {
      await gateway().clearNangoConnectionRecords(KEY);
      return { banner: "error" };
    }
    await gateway().saveNangoConnectionRecord(KEY, {
      connectionId: ID,
      providerConfigKey: "made-up",
      ...(input === "for me only" ? { scope: "user" } : {}),
    });
    return { banner: "saved" };
  };
  const clear = async (input: unknown) => {
    state.ranBy = version;
    if (input === "fails") throw new Error("the service is unreachable");
    if (input === "the second, and fails") {
      await gateway().removeNangoConnectionRecord(KEY, "second");
      throw new Error("the page could not be refreshed");
    }
    if (input === "the second, then waits") {
      await gateway().removeNangoConnectionRecord(KEY, "second");
      await state.other;
      return { banner: "cleared" };
    }
    if (input === "the second after the answer") {
      await gateway().removeNangoConnectionRecord(KEY, ID);
      void Promise.resolve(state.first).then(() => gateway().removeNangoConnectionRecord(KEY, "second"));
      return { banner: "cleared" };
    }
    if (input === "one of two") {
      state.waits += 1;
      await state.first;
      await gateway().removeNangoConnectionRecord(KEY, ID);
      return { banner: "cleared" };
    }
    if (input === "late") await new Promise((resolve) => setTimeout(resolve, 45_000));
    if (input !== "stays") await gateway().clearNangoConnectionRecords(KEY);
    if (input === "connected meanwhile") state.saved = [ID];
    if (input === "fails late") throw new Error("the page could not be refreshed");
    return { banner: "cleared" };
  };
  // What the call itself says about a role or a manifest does not count.
  const claims = { role: "disconnect", setupManifest: surface("swapped") };
  ctx.ui.registerAction({ id: "save", handler: save, ...claims } as Action);
  ctx.ui.registerAction({ id: "clear", handler: clear });
}

let root: string;
type Copy = { version: string; isDefault: boolean; kind: Parameters<typeof surface>[0] };
/** Install copies into the store and activate them as a start of the application does. */
async function install(...copies: Copy[]) {
  const anchors = await Promise.all(copies.map(async ({ version, isDefault, kind }, index) => {
    const digest = `${index}${version.replaceAll(".", "")}`.padEnd(128, "a");
    const dir = path.join(root, "connector", ...PACKAGE.split("/"), digest);
    await mkdir(dir, { recursive: true });
    const cinatra = { kind: "connector", serverEntry: "./register.mjs", requestedHostPorts: ["ui"], ...surface(kind) };
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: PACKAGE, version, cinatra }));
    await writeFile(path.join(dir, "register.mjs"), `export const register = (ctx) => globalThis.__madeUpRegister(ctx, "${version}");\n`);
    return {
      integrity: `sha512-${digest}`, contentHash: "made-up", registryUrl: "https://registry.example.com", trustDecision: true,
      approvedPorts: ["ui"], signature: null, kind: "connector", version, isDefault, digest, installId: `install-${index + 1}`,
    };
  }));
  state.installs = copies.map(({ version, isDefault }, index) => installed(`install-${index + 1}`, version, isDefault));
  await loadRuntimePackageExtensions(root, {
    resolveInstallAnchors: async () => anchors as never,
    readDependencyEdgesByPackage: async () => new Map(),
  } as never);
  await rm(path.join(root, "connector"), { recursive: true, force: true });
}
const installed = (id: string, version: string, isDefault = true) => ({
  id, version, isDefault, packageName: PACKAGE, kind: "connector", status: "active",
  ownerLevel: "platform", ownerId: null, organizationId: null, source: { type: "verdaccio", version },
  connectorConnectionDeclaration: { connectionKeys: [KEY] },
});
/** Activate the image's copy, after whatever was active before. */
async function startImage(kind: Copy["kind"] = "fields") {
  state.image = surface(kind);
  state.installs = [installed("install-1", "1.0.0")];
  expect(await reactivateBundledFallbackInProcess(PACKAGE)).toEqual({ ok: true });
}

const press = async (actionId: string, input?: string, installId = "install-1") => {
  const response = await POST(
    new Request("http://localhost", { method: "POST", body: JSON.stringify(input ?? null) }),
    { params: Promise.resolve({ installId, actionId }) },
  );
  return response.status;
};
const live = () => state.rows.filter((row) => !row.deleted_at);
const narrowed = { runListVisibility: ["team:t-1"], runDataVisibility: ["team:t-1"], runExecuteVisibility: ["team:t-1"] };

/** The connection service, with the records in the test's own state. */
const connectionService = () => ({
  packageName: "@example/connection-service",
  impl: {
    isNangoConfigured: () => true,
    getNangoStatus: () => ({ status: "connected", detail: "" }),
    getNangoSettings: () => ({}),
    providerConfigKeys: { [KEY]: "made-up" },
    connectionIds: { [KEY]: ID },
    listSavedNangoConnections: (key: string) =>
      state.saved
        .map((connectionId) => ({
          connectionId,
          connectorKey: connectionId === "other" ? "otherKey" : KEY,
          scope: state.privately.includes(connectionId) ? "user" : "app",
        }))
        .filter((saved) => saved.connectorKey === key),
    saveNangoConnectionRecord: async (_: string, record: { connectionId: string; scope?: string }) => {
      state.saved = [record.connectionId];
      state.privately = record.scope === "user" ? [record.connectionId] : [];
    },
    removeNangoConnectionRecord: async (_: string, connectionId: string) => {
      state.saved = state.saved.filter((id) => id !== connectionId);
    },
    clearNangoConnectionRecords: async () => {
      state.saved = [];
    },
  },
});

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "cinatra-disconnect-"));
  Object.assign(state, {
    user: "admin-a", organization: "org-1", first: undefined, other: undefined, waits: 0, failsFor: "", duringReads: [], rows: [], saved: [], privately: [], storeFails: "", trusted: true,
  });
  state.policies.clear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("__cinatraConnectionIdentityPool", { query });
  vi.stubGlobal("__madeUpRegister", register);
  __resetCapabilityRegistry();
  __resetExtensionUiRegistry();
  __resetVersionKeyedServingForTests();
  registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, connectionService());
  await startImage();
  expect(await press("save")).toBe(200);
  expect(live()).toMatchObject([{ owner_user_id: "admin-a", connector_package_id: PACKAGE }]);
  state.policies.set(live()[0].id, narrowed);
});
afterEach(async () => {
  __resetCapabilityRegistry();
  __resetExtensionUiRegistry();
  __resetVersionKeyedServingForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

/** What is stored for the live connections, without the id and the time of the row. */
const stored = () =>
  live().map((row) => ({ ...row, id: null, created_at: null, sharing: state.policies.get(row.id) }));

it.each([
  ["the workspace", undefined, "workspace"],
  ["one person", "for me only", "owner"],
])("stores for a connect after a disconnect what a first connect stores: %s", async (_, input, visibility) => {
  Object.assign(state, { rows: [], saved: [] });
  state.policies.clear();
  expect(await press("save", input)).toBe(200);
  const first = stored();
  expect(first).toMatchObject([
    { owner_user_id: "admin-a", sharing: { runListVisibility: [visibility], runExecuteVisibility: [visibility], seededDefault: true } },
  ]);
  const [{ id }] = live();
  state.policies.set(id, narrowed);

  expect(await press("clear")).toBe(200);
  expect(live()).toEqual([]);
  expect(await press("save", input)).toBe(200);
  expect(stored()).toEqual(first);
  expect(live()[0].id).not.toBe(id);
});

it.each(["fields", "tab"] as const)("reads the role from the manifest of the image's code: %s", async (kind) => {
  await startImage(kind);
  expect(await press("clear")).toBe(200);
  expect(live()).toEqual([]);
});

it.each(["fields", "tab"] as const)("reads the role from the manifest of the installed code: %s", async (kind) => {
  await startImage("no role");
  await install({ version: "1.0.0", isDefault: true, kind });
  expect(await press("clear")).toBe(200);
  expect(live()).toEqual([]);
});

it.each([
  ["the default's disconnect", "install-1", "clear", undefined, 0],
  ["the default's refused new key", "install-1", "save", "bad key", 1],
  ["the sibling's disconnect", "install-2", "save", "bad key", 0],
  ["the sibling's other action", "install-2", "clear", undefined, 1],
])("reads the role of the version that runs: %s", async (_, installId, actionId, input, left) => {
  await startImage("no role");
  await install({ version: "1.0.0", isDefault: true, kind: "fields" }, { version: "2.0.0", isDefault: false, kind: "swapped" });
  expect(await press(actionId, input, installId)).toBe(200);
  expect(state.saved).toEqual([]);
  expect(live()).toHaveLength(left);
});

it("replaces the handler and its role together: installed, upgraded, and back to the image", async () => {
  const ends = async (actionId: string, input?: string) => {
    Object.assign(state, { rows: [], saved: [] });
    expect(await press("save")).toBe(200);
    expect(await press(actionId, input)).toBe(200);
    expect(state.saved).toEqual([]);
    return live().length === 0;
  };
  const both = async () => ({ clear: await ends("clear"), save: await ends("save", "bad key"), ranBy: state.ranBy });
  expect(await both()).toEqual({ clear: true, save: false, ranBy: "image" });
  await install({ version: "1.1.0", isDefault: true, kind: "swapped" });
  expect(await both()).toEqual({ clear: false, save: true, ranBy: "1.1.0" });
  await install({ version: "1.2.0", isDefault: true, kind: "no role" });
  expect(await both()).toEqual({ clear: false, save: false, ranBy: "1.2.0" });
  await startImage();
  expect(await both()).toEqual({ clear: true, save: false, ranBy: "image" });
});

it.each([
  ["the image's code declares the role, the refused version does not", "fields", "no role", 0],
  ["the refused version declares the role, the image's code does not", "no role", "fields", 1],
] as const)("goes by the code that runs when an installed version is not trusted: %s", async (_, image, refused, left) => {
  await startImage(image);
  state.trusted = false;
  await install({ version: "2.0.0", isDefault: true, kind: refused });
  expect(await press("clear")).toBe(200);
  expect(state.saved).toEqual([]);
  expect(live()).toHaveLength(left);
});

it("ends the registration of an action that settles after the answer was given", async () => {
  vi.useFakeTimers();
  try {
    const answer = press("clear", "late");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await answer).toBe(504);
    expect(live()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(live()).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the other connection of the same connector", async () => {
  state.rows.push({ ...state.rows[0], id: "second", connection_id: "second" });
  state.saved.push("second");
  expect(await press("clear", "one of two")).toBe(200);
  expect(live().map((row) => row.id)).toEqual(["second"]);
});

const second = (owner: Partial<ConnectionRow> = {}, scope: "app" | "user" = "app") => {
  state.rows.push({ ...state.rows[0], ...owner, id: "second", connection_id: "second" });
  state.saved.push("second");
  if (scope === "user") state.privately.push("second");
};
const ids = () => live().map((row) => row.id);
const pause = () => {
  let go = () => {};
  const until = new Promise<void>((resolve) => { go = resolve; });
  return { until, go };
};

it("ends for each of two disconnects at once only what it removed itself", async () => {
  second();
  const [first, other] = [pause(), pause()];
  Object.assign(state, { first: first.until, other: other.until });
  const one = press("clear", "one of two");
  await vi.waitFor(() => expect(state.waits).toBe(1));
  const two = press("clear", "the second, then waits");
  await vi.waitFor(() => expect(state.saved).toEqual([ID]));
  first.go();
  expect(await one).toBe(200);
  expect(ids()).toEqual(["second"]);
  other.go();
  expect(await two).toBe(200);
  expect(ids()).toEqual([]);
});

it("keeps the registration of a disconnect that fails while another one succeeds", async () => {
  second();
  const first = pause();
  state.first = first.until;
  const one = press("clear", "one of two");
  await vi.waitFor(() => expect(state.waits).toBe(1));
  expect(await press("clear", "the second, and fails")).toBe(500);
  first.go();
  expect(await one).toBe(200);
  expect(state.saved).toEqual([]);
  expect(ids()).toEqual(["second"]);
});

it("does not count what is removed after the action has answered, while the registrations are being ended", async () => {
  second();
  const first = pause();
  state.first = first.until;
  // The first read is the ownership check of the removal, the second one is the cleanup's.
  state.duringReads = [undefined, async () => {
    first.go();
    await vi.waitFor(() => expect(state.saved).toEqual([]));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }];
  expect(await press("clear", "the second after the answer")).toBe(200);
  expect(state.saved).toEqual([]);
  expect(ids()).toEqual(["second"]);
});

it.each([
  ["for the whole app, of another organization", { organization_id: "org-2", owner_user_id: "admin-a" }, "app"],
  ["for the whole app, of another person without an organization", { organization_id: null, owner_user_id: "admin-b" }, "app"],
  ["of one other person in the same organization", { organization_id: "org-1", owner_user_id: "admin-b" }, "user"],
] as const)("keeps a registration outside the person's reach, although its record went away too: %s", async (_, owner, scope) => {
  second(owner, scope);
  expect(await press("clear")).toBe(200);
  expect(state.saved).toEqual([]);
  expect(ids()).toEqual(["second"]);
});

it("ends every other registration when ending one of them fails", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  second();
  state.storeFails = "ending";
  state.failsFor = "row-1";
  expect(await press("clear")).toBe(200);
  expect(ids()).toEqual(["row-1"]);
  expect(logged).toHaveBeenCalledOnce();
});

it.each([
  ["this copy of the module", false, 0],
  ["this copy of the module around another one", true, 2],
])("counts what went at the removal, not at the ownership check before it: guarded by %s", async (_, copied, readsBefore) => {
  if (copied) {
    vi.resetModules();
    const copy = await import("@/lib/extension-capabilities-registry");
    expect(copy.registerCapabilityProvider).not.toBe(registerCapabilityProvider);
    copy.registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, connectionService());
  }
  second();
  let other: number | undefined;
  state.duringReads = [
    ...Array.from({ length: readsBefore }, () => undefined),
    async () => { other = await press("clear", "the second, and fails"); },
  ];
  expect(await press("clear")).toBe(200);
  expect(other).toBe(500);
  expect(state.saved).toEqual([]);
  expect(ids()).toEqual(["second"]);
});

it("ends the registration of a connection of the whole app that another person of the organization made", async () => {
  state.user = "admin-b";
  expect(await press("clear")).toBe(200);
  expect(live()).toEqual([]);
});

it.each([
  ["ends the person's own registration without an organization, in a session without one", null, null, 0],
  ["ends the person's own registration without an organization, in a session with one", null, "org-1", 0],
  ["keeps the person's own registration of an organization, in a session without one", "org-1", null, 1],
])("%s", async (_, registered, session, left) => {
  state.rows[0].organization_id = registered;
  state.organization = session;
  expect(await press("clear")).toBe(200);
  expect(state.saved).toEqual([]);
  expect(live()).toHaveLength(left);
});

it("registers another person who connects next, with the default sharing", async () => {
  expect(await press("clear")).toBe(200);
  state.user = "admin-b";
  expect(await press("save")).toBe(200);
  expect(live()).toMatchObject([{ owner_user_id: "admin-b" }]);
  expect(state.policies.get(live()[0].id)).toMatchObject({ runListVisibility: ["workspace"], seededDefault: true });
});

it("keeps the registration when saving a new key fails", async () => {
  expect(await press("save", "bad key")).toBe(200);
  expect(state.saved).toEqual([]);
  expect(live()).toHaveLength(1);
});

it.each([
  ["fails", 500],
  ["stays", 200],
  ["connected meanwhile", 200],
])("keeps the registration while the record is there: %s", async (input, status) => {
  expect(await press("clear", input)).toBe(status);
  expect(state.saved).toEqual([ID]);
  expect(live()).toHaveLength(1);
});

it("keeps the registration when the disconnect ends in an error, although the record is gone", async () => {
  expect(await press("clear", "fails late")).toBe(500);
  expect(state.saved).toEqual([]);
  expect(live()).toHaveLength(1);
});

it("keeps a registration whose record was missing before the disconnect", async () => {
  await press("save", "bad key");
  expect(await press("clear")).toBe(200);
  expect(live()).toHaveLength(1);
});

it("keeps the registration for an action without the declared role", async () => {
  await startImage("no role");
  expect(await press("clear")).toBe(200);
  expect(state.saved).toEqual([]);
  expect(live()).toHaveLength(1);
});

it("leaves the registrations of other connectors alone", async () => {
  state.rows.push({ ...state.rows[0], id: "other", connector_package_id: "@example/other", connector_key: "otherKey", connection_id: "other" });
  state.saved.push("other");
  expect(await press("clear")).toBe(200);
  expect(live().map((row) => row.id)).toEqual(["other"]);
});

it.each(["reading", "ending"] as const)("lets the disconnect happen when the store fails: %s", async (step) => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  state.storeFails = step;
  expect(await press("clear")).toBe(200);
  expect(state.saved).toEqual([]);
  expect(logged).toHaveBeenCalled();
});
