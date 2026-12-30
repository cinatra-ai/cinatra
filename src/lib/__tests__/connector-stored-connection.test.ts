// A connector that core has never heard of: the build answers for it, and core has
// no readiness probe for it (cinatra#5317). Real catalog, real reading, real start
// check, real decision about each connection; only the stored rows are made up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = { id: string; connectorPackageId: string; connectorKey: string; connectionId: string; ownerUserId: string; organizationId: string | null; deletedAt: null };
const world = vi.hoisted(() => ({
  /** The live install records of connectors. */
  installs: [] as { packageName: string; connectorConnectionDeclaration?: unknown }[],
  installDown: false,
  /** The saved connections, by key. */
  records: undefined as Record<string, unknown> | undefined,
  recordsDown: false,
  /** Whom a saved connection is registered for. */
  identities: [] as Row[],
  identitiesDown: false,
  /** Who else may use a connection, by its id. */
  shared: {} as Record<string, string[]>,
  actor: null as { principalId: string } | null,
  /** What the model of the last chat turn was given. */
  toolsOfTheTurn: undefined as { serverLabel?: string; allowedTools?: string[] | null }[] | undefined,
}));
vi.mock("@/lib/extension-host-actor", () => ({ resolveExtensionActorContext: async () => world.actor }));
// The chat reads the person's role in the organization anew: a member, with no team and no project.
vi.mock("@/lib/better-auth-db", async (importOriginal) => ({ ...(await importOriginal<object>()), betterAuthDb: {} }));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveActorGrantsForUserInOrg: async () => ({ orgRole: "member", teamIds: [], projectGrants: [] }),
}));
vi.mock("@/lib/database-metadata", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readConnectorConfigurationForPreflight: async () => {
    if (world.recordsDown) throw new Error("store down");
    return { connections: world.records };
  },
}));
vi.mock("@cinatra-ai/extensions/connection-identity-store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // As the query: the organization's rows and the person's own.
  listNangoConnectionsForScopeFilter: async (organizationId: string | null, userId: string) => {
    if (world.identitiesDown) throw new Error("store down");
    return world.identities.filter((row) => row.ownerUserId === userId || (organizationId !== null && row.organizationId === organizationId));
  },
  readNangoConnectionByNaturalKey: async (key: string, id: string) =>
    world.identities.find((row) => row.connectorKey === key && row.connectionId === id) ?? null,
}));
vi.mock("@cinatra-ai/extensions/permissions-store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readExtensionAccessPolicy: async (_kind: string, id: string) => {
    const to = world.shared[id];
    return to ? { runListVisibility: to, runDataVisibility: to, runExecuteVisibility: to, allowRunSharing: false } : null;
  },
  readExtensionCoOwners: async () => [],
  readExtensionInstalledBy: async () => null,
}));
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => {
  const read = () => {
    if (world.installDown) throw new Error("store down");
    return world.installs;
  };
  return {
    ...(await importOriginal<object>()),
    listInstalledExtensions: async () => read(),
    readInstalledExtensionsByPackageName: async (name: string) => read().filter((row) => row.packageName === name),
  };
});
vi.mock("@/lib/nango-system", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getNangoSystem: () => ({ providerConfigKeys: {} }),
  listNangoConnectionAddressesForPreflight: async ({ connectionIds }: { connectionIds: string[] }) => ({
    state: "present", addresses: connectionIds.map((connectionId) => ({ providerConfigKey: "p", connectionId })),
  }),
}));
// The chat turn is real. Around it stand no model, no real skills and no real address.
vi.mock("@/lib/register-host-connector-services", () => ({}));
vi.mock("@/app/api/chat/chat-user-context", () => ({ buildChatUserContextSections: async () => [] }));
vi.mock("@/app/api/chat/extension-confirmation", () => ({ buildExtensionImplementationConfirmationPolicy: () => "" }));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({ createDeterministicSkillsClient: () => ({ installed: { get: async () => ({ body: "" }) } }) }));
vi.mock("@cinatra-ai/skills", () => ({
  ensureInstalledSkillsRegistered: async () => undefined, resolveInstalledSkillSourcePath: async () => null, retireSupersededChatSkillsOnce: async () => undefined,
}));
vi.mock("@/lib/wizard-staging-store", () => ({ getAllStagedByType: () => [] }));
vi.mock("@/lib/wizard-manifest-registry", () => ({ getAllManifests: async () => [] }));
vi.mock("@/lib/chat-mcp-actor-token", () => ({ issueChatMcpActorToken: () => "made-up" }));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@/lib/artifacts/attachment-resolver-ports", () => ({ buildAttachmentResolverPorts: () => ({}) }));
vi.mock("@/lib/agent-run-skills-used", () => ({ recordTurnSkillDelivery: async () => 0 }));
vi.mock("@/lib/assistant-runtime/pending-confirmation-context", () => ({ buildPendingConfirmationContext: async () => "" }));
vi.mock("@cinatra-ai/mcp-server/credentials", async (importOriginal) => ({
  ...(await importOriginal<object>()), getPublicMcpServerUrl: () => "https://mcp.example.test/api/mcp",
}));
vi.mock("@cinatra-ai/llm", () => ({
  hasConfiguredLlmRuntime: async () => true,
  checkPublicMcpReachability: async () => ({ status: "reachable", url: "https://mcp.example.test/api/mcp" }),
  resolveBoundDefaultAdapter: async () => ({ provider: "openai", defaultModel: "made-up" }),
  BoundDefaultProviderUnavailableError: class extends Error {},
  selectSkillDeliveryAdapter: () => ({ provider: "openai", deliver: async () => ({ tools: [{ type: "function", name: "shell" }], systemContext: "", exposure: [] }) }),
  deliverInjectedSkillsInline: async () => ({ systemContext: "", exposure: [], dropped: [] }),
  resolveChatExternalMcpTools: async () => [],
  buildLlmMcpServerToolForChat: async (...of: Parameters<typeof import("@cinatra-ai/llm/mcp-access").buildLlmMcpServerToolForChat>) =>
    (await import("@cinatra-ai/llm/mcp-access")).buildLlmMcpServerToolForChat(...of),
  stream: async (input: { tools: { serverLabel?: string; allowedTools?: string[] | null }[] }) => { world.toolsOfTheTurn = input.tools; },
}));
// The registered tools; which connector a tool belongs to, the product's resolver says.
vi.mock("@/lib/mcp-server", () => ({
  buildDelegatedChatCapabilityPlan: async ({ resolveCapabilityKey }: { resolveCapabilityKey: (name: string) => string | null }) => ({
    servable: ["mail_send", "post_send", "projects_list"].map((name) => ({ name, registeredName: name, declaredClass: "read", capabilityKey: resolveCapabilityKey(name), declaredChatStep: null })),
  }),
}));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: async () => undefined, logDeniedAuditEventStrictWithCooldown: async () => ({ id: "audit" }) }));
vi.mock("@/lib/connector-access-resolver", () => ({
  resolveConnectorCanonicalAccessSync: () => world.installDown ? { status: "error" } : FOUND,
}));
const FOUND = vi.hoisted(() => ({ status: "found", access: { resourceId: "r", owner: { ownerLevel: "workspace", ownerId: null, organizationId: null }, policy: null, coOwnerUserIds: [], installedByUserId: null, accessDeclaration: { formatVersion: 1, mode: "default", scope: "workspace", source: "declared" } } }));

import { ConnectorNotConfiguredError, runConnectorPreflight } from "@/lib/agent-run-enqueue";
import { AmbiguousSharedConnectionError, ConnectionAvailabilityUnknownError } from "@/lib/connection-use-gate";
import { buildCinatraAssistantRuntimeConfig } from "@/lib/assistant-runtime/cinatra-assistant-config";
import { runAssistantTurn } from "@/lib/assistant-runtime/runtime";
import { evaluateAgentRunReadiness } from "@/lib/agent-run-readiness";
import { resolveConfigurationNeedsForAgents } from "@/lib/configuration-needs.server";
import { resolveConnectorBadgeState } from "@/lib/connectors-registry.server";
import { GENERATED_CONNECTOR_CONNECTION_DECLARATIONS as built } from "@/lib/generated/extensions.server";
import { __resetInstalledConnectorViewForTests } from "@/lib/static-bundle-lifecycle";

const PKG = "@one/mail";
const TWO = "@two/mail-too";
const host = globalThis as Record<symbol, unknown>;
const key = Symbol.for("cinatra.built-in-connector-descriptors");
const published = host[key] as unknown[] | undefined;
const TOOL: Record<string, string> = { [PKG]: "mail_send", [TWO]: "post_send" };
/** The image holds both connectors, each with a setup page and a tool prefix; the build decides what it publishes. */
async function publish(connectionKeys: string[]) {
  // red-first-expect: Cannot find module '/scripts/extensions/lib/built-in-connectors.mjs'
  const { servedConnectorDescriptors } = await import("../../../scripts/extensions/lib/built-in-connectors.mjs");
  const record = (packageName: string, prefix: string) => ({ packageName, kind: "connector", displayName: "Mail", hasSetupPage: true, connectorConnectionDeclaration: { mcpPrimitivePrefixes: [prefix], connectionKeys } });
  host[key] = [...(published ?? []), ...servedConnectorDescriptors([record(PKG, "mail_"), record(TWO, "post_")])];
}

/** A live install record of a connector. */
const install = (packageName: string, declaration: unknown, more: object = {}) => ({
  id: packageName, packageName, kind: "connector", status: "active", version: "1.0.0", organizationId: null, ownerId: null, ownerLevel: "platform", isDefault: true, dependencies: [],
  connectorConnectionDeclaration: declaration, accessDeclaration: { formatVersion: 1, mode: "default", scope: "workspace", source: "declared" }, ...more,
});
const person = (principalId: string, organizationId = "o", more: object = {}) =>
  ({ principalType: "HumanUser", principalId, organizationId, orgRole: "member", platformRole: "member", authSource: "ui", policyVersion: "1", ...more }) as never;
/** Save a connection as the connect flow does: a record, and whom it is registered for. */
function save(connectionId: string, owner: string, { scope = "user", organizationId = "o", connectorKey = "mail", packageId = PKG, registered = true, sharedWith = ["owner"] } = {}) {
  const records = (world.records ??= {}) as Record<string, unknown[]>;
  (records[connectorKey] ??= []).push({ connectionId, scope, ...(scope === "user" ? { userId: owner } : {}), providerConfigKey: "p" });
  if (registered) world.identities.push({ id: `row-${connectionId}`, connectorPackageId: packageId, connectorKey, connectionId, ownerUserId: owner, organizationId, deletedAt: null });
  world.shared[`row-${connectionId}`] = sharedWith;
}

beforeEach(async () => {
  __resetInstalledConnectorViewForTests();
  Object.assign(world, {
    installs: [install(PKG, { connectionKeys: ["mail"] })], installDown: false, records: undefined, recordsDown: false,
    identities: [], identitiesDown: false, shared: {}, actor: person("ada"),
  });
  await publish(["mail"]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  host[key] = published;
  delete built[PKG];
  vi.restoreAllMocks();
});

const dependency = { kind: "connector" as const, edgeType: "runtime" as const, requirement: "required" as const, versionConstraint: { kind: "semver-range" as const, range: "*" } };

/** Why a start is refused; an error that no case expects shows as itself. */
function refusalOf(error: unknown): unknown {
  if (error instanceof AmbiguousSharedConnectionError) return "several are shared";
  if (error instanceof ConnectionAvailabilityUnknownError) return "not confirmed";
  if (error instanceof ConnectorNotConfiguredError) return error.reason === "no_usable_connection" ? "refused" : `refused: ${error.reason}`;
  return error;
}

/** Whether a chat turn of this person gives the model the tool. A turn without a list gives every one. */
async function chatOffers(tool: string, userId: string | null) {
  world.toolsOfTheTurn = undefined;
  await runAssistantTurn(buildCinatraAssistantRuntimeConfig(), {
    messages: [{ role: "user", content: "hello" }], actorContext: world.actor as never, userId: userId ?? "", platformRole: "member",
    sessionOrgId: (world.actor as { organizationId?: string } | null)?.organizationId ?? null, send: () => {}, turnIdentity: { turnId: "t", runId: "r" },
  });
  const own = world.toolsOfTheTurn!.find((entry) => entry.serverLabel === "cinatra")!;
  // A tool of no connector is offered whatever is connected.
  if (own.allowedTools !== null) expect(own.allowedTools).toContain("projects_list");
  return own.allowedTools === null ? "every tool" : own.allowedTools!.includes(tool);
}

/** What the page shows, what the agent asks for, whether its start goes on, and whether the chat offers the tools. */
async function met(userId: string | null = "ada", packageName = PKG) {
  const actor = world.actor;
  const state = await resolveConnectorBadgeState(packageName, { userId });
  const byAgent = await resolveConfigurationNeedsForAgents([{ kind: "agent", packageName: "@one/agent", dependencies: [{ packageName, ...dependency }] }], { userId });
  const summary = byAgent["@one/agent"] ?? { needs: [], hasConnectors: true, allConfigured: true };
  // Whatever the first check says here, the second one decides on its own.
  const start = await runConnectorPreflight({ [packageName]: "*" }, actor as never, "use").then(() => "goes on", refusalOf);
  // The page and the start choose the same connection, in every case below.
  expect(state.connected).toBe(start === "goes on");
  const chat = await chatOffers(TOOL[packageName]!, userId);
  const refusal = evaluateAgentRunReadiness({ agentIdentifier: "@one/agent", summary });
  return { connected: state.connected, asksFor: summary.needs.map((need) => need.packageName), refusedAtOnce: refusal !== null, start, chat };
}
const CONNECTED = { connected: true, asksFor: [], refusedAtOnce: false, start: "goes on", chat: true };
const MISSING = { connected: false, asksFor: [PKG], refusedAtOnce: true, start: "refused", chat: false };
const UNDECIDED = { connected: false, asksFor: [], refusedAtOnce: false, start: "refused", chat: false };

describe("page, agent card, start and chat give one answer", () => {
  it("a connection of the person's own", async () => {
    save("a", "ada");
    save("c", "ben");
    expect(await met()).toEqual(CONNECTED);
  });

  it("one that another person shares with them", async () => {
    save("b", "ben", { scope: "app", sharedWith: ["workspace"] });
    expect(await met()).toEqual(CONNECTED);
  });

  it("nothing saved: the setup is asked for", async () => {
    expect(await met()).toEqual(MISSING);
    for (const mail of [[], [null]]) {
      world.records = { mail };
      expect(await met()).toEqual(MISSING);
    }
  });

  it("one whose sharing was narrowed to its owner", async () => {
    save("b", "ben", { scope: "app" });
    expect(await met()).toEqual(MISSING);
    world.actor = person("ben");
    expect(await met("ben")).toEqual(CONNECTED);
  });

  it("another person's of another organization, whatever its sharing says", async () => {
    save("b", "ben", { scope: "app", organizationId: "other", sharedWith: ["workspace"] });
    expect(await met()).toEqual(MISSING);
    world.actor = person("ada", "other");
    expect(await met()).toEqual(CONNECTED);
  });

  it("one that is registered for nobody: not known", async () => {
    save("b", "ben", { scope: "app", registered: false });
    expect(await met()).toEqual(UNDECIDED);
  });

  it("the unregistered one of another person says nothing about this one", async () => {
    save("b", "ben", { registered: false });
    expect(await met()).toEqual(MISSING);
  });

  it("a key that two packages declare: not known, for the package that saved one and for the other", async () => {
    world.installs.push(install(TWO, { connectionKeys: ["mail"] }));
    const both = async () => [await met("ada", PKG), await met("ada", TWO)];
    const neither = [UNDECIDED, UNDECIDED];
    expect(await both()).toEqual(neither);
    save("a", "ada");
    expect(await both()).toEqual(neither);
    world.identities[0]!.connectorPackageId = TWO;
    expect(await both()).toEqual(neither);
  });

  it("a second key that another package declares too: not known", async () => {
    world.installs = [install(PKG, { connectionKeys: ["mail", "letters"] }), install("@two/letters", { connectionKeys: ["letters"] })];
    expect(await met()).toEqual(UNDECIDED);
  });

  it("their own beside several shared ones", async () => {
    save("b", "ben", { scope: "app", sharedWith: ["workspace"] });
    save("d", "dan", { scope: "app", sharedWith: ["workspace"] });
    save("a", "ada");
    expect(await met()).toEqual(CONNECTED);
  });

  it("their own that was taken away, beside one that is shared: the shared one counts", async () => {
    save("a", "ada");
    world.records = {};
    save("b", "ben", { scope: "app", sharedWith: ["workspace"] });
    expect(await met()).toEqual(CONNECTED);
  });

  it("their own whose record cannot be found under its key, beside one that is shared: their own decides", async () => {
    world.installs = [install(PKG, { connectionKeys: ["mail", "letters"] })];
    save("a", "ada", { connectorKey: "letters" });
    world.records = {};
    save("b", "ben", { scope: "app", sharedWith: ["workspace"] });
    expect(await met()).toEqual({ ...MISSING, chat: true });
  });

  it("one that another package saved under the key it no longer declares is not this package's", async () => {
    save("a", "ada", { packageId: TWO });
    expect(await met()).toEqual(MISSING);
  });

  it("the usable one of another connector is not this connector's", async () => {
    world.installs.push(install("@two/letters", { connectionKeys: ["letters"] }));
    save("a", "ada", { connectorKey: "letters", packageId: "@two/letters" });
    expect(await met()).toEqual(MISSING);
  });

  it("one that was taken away and is still registered", async () => {
    save("a", "ada");
    world.records = { mail: [] };
    expect(await met()).toEqual({ ...MISSING, chat: true });
  });

  it("several that are shared with the person: not known, and the start says why", async () => {
    save("b", "ben", { scope: "app", sharedWith: ["workspace"] });
    save("d", "dan", { scope: "app", sharedWith: ["workspace"] });
    expect(await met()).toEqual({ ...UNDECIDED, start: "several are shared", chat: true });
  });

  it("two of their own under two keys: the one that a start takes decides", async () => {
    world.installs = [install(PKG, { connectionKeys: ["mail", "letters"] })];
    save("old", "ada", { connectorKey: "letters" });
    save("new", "ada");
    expect(await met()).toEqual(CONNECTED);
    delete world.records!.letters;
    expect(await met()).toEqual({ ...MISSING, chat: true });
    world.identities.reverse();
    expect(await met()).toEqual(CONNECTED);
  });

  it("two of their own, and the records of one key cannot be read: only the one that a start takes counts", async () => {
    world.installs = [install(PKG, { connectionKeys: ["mail", "letters"] })];
    save("a", "ada");
    save("b", "ada", { connectorKey: "letters" });
    world.records!.letters = "broken";
    expect(await met()).toEqual(CONNECTED);
    world.identities.reverse();
    expect(await met()).toEqual({ ...UNDECIDED, start: "not confirmed", chat: true });
  });

  it("one whose record does not say where the provider keeps it", async () => {
    save("a", "ada");
    world.records = { mail: [{ connectionId: "a", scope: "user", userId: "ada" }] };
    expect(await met()).toEqual({ ...MISSING, chat: true });
  });

  it("the connector states no key: not known, the start needs a connection as before, and no tool is held back", async () => {
    world.installs = [install(PKG, { connectionKeys: [] })];
    await publish([]);
    expect(await met()).toEqual({ ...UNDECIDED, chat: true });
  });

  it("two organizations have two versions: each person gets the answer of their own", async () => {
    const of = (organizationId: string, connectionKeys: string[]) =>
      install(PKG, { connectionKeys }, { id: organizationId, version: organizationId === "o" ? "1.0.0" : "2.0.0", ownerLevel: "organization", ownerId: organizationId, organizationId });
    const both = [of("o", []), of("other", ["mail"])];
    for (const installs of [both, [...both].reverse()]) {
      world.installs = installs;
      for (const more of [{}, { platformRole: "platform_admin" }]) {
        world.actor = person("ada", "o", more);
        expect(await met()).toEqual(UNDECIDED);
        world.actor = person("ada", "other", more);
        expect(await met()).toEqual(MISSING);
      }
    }
    world.installs = [of("other", ["mail"])];
    world.actor = person("ada");
    expect(await met()).toEqual(UNDECIDED);
  });

  it.each([
    ["recordsDown", { start: "not confirmed", chat: true }],
    ["identitiesDown", { start: "not confirmed", chat: "every tool" }],
    ["installDown", { start: "refused: access_read_error", chat: false }],
  ] as const)("a store that cannot be read: %s", async (down, more) => {
    save("a", "ada");
    world[down] = true;
    expect(await met()).toEqual({ ...UNDECIDED, ...more });
  });

  it("none registered, and the saved records cannot be read: not known", async () => {
    world.recordsDown = true;
    expect(await met()).toEqual(UNDECIDED);
    Object.assign(world, { recordsDown: false, records: { mail: "broken" } });
    expect(await met()).toEqual(UNDECIDED);
  });

  it("their own that they saved in another organization goes with them", async () => {
    save("a", "ada", { organizationId: "other" });
    expect(await met()).toEqual(CONNECTED);
  });

  it("reads every key that the connector states", async () => {
    world.installs = [install(PKG, { connectionKeys: ["mail", "letters"] })];
    save("b", "ben", { scope: "app", connectorKey: "letters", registered: false });
    expect(await met()).toEqual(UNDECIDED);
  });

  it("one that is saved under the second key", async () => {
    world.installs = [install(PKG, { connectionKeys: ["mail", "letters"] })];
    save("a", "ada", { connectorKey: "letters" });
    expect(await met()).toEqual(CONNECTED);
  });

  it("an empty entry before theirs in the saved list is passed over, with one connection and with two", async () => {
    save("a", "ada");
    world.records!.mail = [null, ...(world.records!.mail as unknown[])];
    expect(await met()).toEqual(CONNECTED);
    save("c", "ada");
    expect(await met()).toEqual(CONNECTED);
  });

  it("their own that was taken away, an empty entry in the list, and one that is shared: the shared one counts", async () => {
    save("a", "ada");
    world.records = { mail: [null] };
    save("b", "ben", { scope: "app", sharedWith: ["workspace"] });
    expect(await met()).toEqual(CONNECTED);
  });

  /** Their own ("ada") and shared ones, each "saved" or "gone": taken away and still registered. */
  function arrange(own: string[], shared: string[], { goneKey, entries, turned }: { goneKey: string; entries: unknown[]; turned: boolean }) {
    Object.assign(world, { records: { mail: [], letters: [] }, identities: [], shared: {}, installs: [install(PKG, { connectionKeys: ["mail", "letters"] })] });
    own.forEach((state, n) => save(`own-${n}-${state}`, "ada", { connectorKey: state === "gone" ? goneKey : "mail" }));
    shared.forEach((state, n) => save(`shared-${n}-${state}`, `other-${n}`, { scope: "app", sharedWith: ["workspace"], connectorKey: state === "gone" ? goneKey : "mail" }));
    if (turned) world.identities.reverse();
    for (const [connectorKey, list] of Object.entries(world.records as Record<string, { connectionId: string }[]>)) {
      const left = list.filter((record) => !record.connectionId.endsWith("gone"));
      world.records![connectorKey] = turned ? [...left, ...entries] : [...entries, ...left];
    }
  }
  // Those that were taken away stand under the key of the others, then under another one.
  const PLACES = ["mail", "letters"].flatMap((goneKey) => [false, true].map((turned) => ({ goneKey, turned })));
  const SEVERAL = { ...UNDECIDED, start: "several are shared", chat: true };
  const GONE = { ...MISSING, chat: true };
  it.each<[own: string[], shared: string[], answer: object]>([
    [[], [], MISSING],
    [[], ["saved"], CONNECTED],
    [[], ["gone"], GONE],
    [[], ["gone", "saved"], CONNECTED],
    [[], ["gone", "gone"], GONE],
    [[], ["saved", "saved"], SEVERAL],
    [["saved"], [], CONNECTED],
    [["saved"], ["saved"], CONNECTED],
    [["saved"], ["gone"], CONNECTED],
    [["saved"], ["saved", "saved"], CONNECTED],
    [["gone"], [], GONE],
    [["gone"], ["saved"], CONNECTED],
    [["gone"], ["gone"], GONE],
    [["gone"], ["gone", "saved"], CONNECTED],
    [["gone"], ["saved", "saved"], SEVERAL],
    [["gone", "saved"], [], CONNECTED],
    [["gone", "saved"], ["saved"], CONNECTED],
    [["gone", "saved"], ["saved", "saved"], CONNECTED],
    [["gone", "gone"], [], GONE],
    [["gone", "gone"], ["saved"], CONNECTED],
    [["saved", "saved"], ["saved"], CONNECTED],
  ])("their own %j beside shared ones %j, with and without an empty entry in the saved lists", async (own, shared, answer) => {
    for (const place of PLACES) {
      for (const entries of [[], [null]]) {
        arrange(own, shared, { ...place, entries });
        expect(await met(), JSON.stringify({ ...place, entries })).toEqual(answer);
      }
    }
  });

  // Such a record could be that of any of them, so none counts as gone.
  it.each<[own: string[], shared: string[], answer: object]>([
    [[], [], UNDECIDED],
    [["gone"], ["saved"], { ...UNDECIDED, chat: true }],
    [["saved"], ["gone"], CONNECTED],
    [[], ["gone", "saved"], SEVERAL],
  ])("their own %j beside shared ones %j, where a saved record names no connection", async (own, shared, answer) => {
    for (const place of PLACES) {
      for (const entry of [{}, { connectionId: "" }]) {
        arrange(own, shared, { ...place, entries: [entry] });
        expect(await met(), JSON.stringify({ ...place, entry })).toEqual(answer);
      }
    }
  });

  it.each([["nobody", null], ["another person", person("ben")]])("is not known where the acting person is %s", async (_name, actor) => {
    save("a", "ada");
    world.actor = actor;
    expect(await resolveConnectorBadgeState(PKG, { userId: "ada" })).toEqual({ connected: false, undecided: true });
  });
});

describe("where the key is stated", () => {
  const state = () => resolveConnectorBadgeState(PKG, { userId: "ada" });

  it("nowhere, or by nobody who is installed: not known", async () => {
    world.installs = [install(PKG, { connectionKeys: [] })];
    expect(await state()).toEqual({ connected: false, undecided: true });
    world.installs = [install(PKG, null)];
    built[PKG] = { connectionKeys: ["mail"] };
    expect(await state()).toEqual({ connected: false, undecided: true });
  });

  it("a usable connection counts also when the install record holds nothing", async () => {
    world.installs = [install(PKG, null)];
    save("a", "ada");
    expect(await state()).toEqual({ connected: true });
  });
});
