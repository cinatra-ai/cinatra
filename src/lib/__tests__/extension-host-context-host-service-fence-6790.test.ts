import { readdirSync, readFileSync } from "node:fs";
import { inspect } from "node:util";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { packageIdForSlug } from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import {
  _resetExtensionActionGuardForTests,
  setExtensionActionGuard,
} from "@cinatra-ai/sdk-extensions";
import {
  HOST_CONNECTOR_SERVICE_CAPABILITIES as svc,
  NANGO_CONNECTION_MATERIALIZER_CAPABILITY as materializer,
} from "@cinatra-ai/sdk-extensions/internal";
import {
  createExtensionHostContext,
  createExtensionProbeHostContext,
  createNonDefaultVersionHostContext,
} from "@/lib/extension-host-context";
import { beginVersionKeyedRegistration } from "@/lib/extension-version-keyed-serving";
import { snapshotCapabilityProviders } from "@/lib/extension-capabilities-registry";

// Host services of the extension port: which of them only code of the image gets
// (cinatra#6790).
const { rows, stored, readRow } = vi.hoisted(() => {
  const rows = new Map<string, unknown>();
  const stored = { clientId: "test", clientSecret: "marker-6790" };
  const readRow = vi.fn((key: string, fallback: unknown) => rows.has(key) ? rows.get(key) : fallback);
  return { rows, stored, readRow };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: vi.fn() }));
vi.mock("@/lib/extension-host-actor", () => ({
  resolveExtensionActorContext: async () => null,
  resolveExtensionActorSummary: async () => null,
  requireExtensionOrganizationId: vi.fn(),
}));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: readRow,
  writeConnectorConfigToDatabase: (key: string, value: unknown) => { rows.set(key, value); },
  deleteConnectorConfig: (key: string) => { rows.delete(key); },
  readOpenAIConnectionFromDatabase: () => stored,
  readAnthropicConnectionFromDatabase: () => stored,
  readAnthropicSkillSyncEnabledFromDatabase: () => rows.get("sync") === true,
}));
vi.mock("@/lib/database-metadata", () => ({ readConnectorConfigurationForPreflight: () => stored }));
vi.mock("@/lib/connector-config-env-overrides", () => ({
  computeConnectorConfigEnvOverrides: (name: string) => ({ owner: name }),
}));
vi.mock("@/lib/anthropic-skill-config-service", () => ({ writeAnthropicSkillConfig: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ createNotification: vi.fn() }));
vi.mock("@cinatra-ai/skills", () => ({ readSkillsCatalog: async () => [] }));
vi.mock("@cinatra-ai/objects", () => ({
  createSessionObjectsClient: () => ({ save: async () => stored }),
  objectsClient: { save: async () => stored },
}));
vi.mock("@/lib/blog/store", () => ({
  readBlogPostsProjects: () => [{ id: "p", ...stored }],
  readBlogPostsProjectById: () => ({ id: "p", ...stored }),
  updateBlogPostDraftImage: vi.fn(),
}));
vi.mock("@/lib/host-content-editor-dispatch", () => ({ dispatchContentEditorViaA2A: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: vi.fn(), isPlatformAdmin: vi.fn(), resolveOrgRoleForUser: vi.fn(),
}));

const caller = "@example/one";
const imagePackage = packageIdForSlug("nango-connector");
const ports = ["capabilities"] as const;
const imageOnly = [svc.instanceConnectionGate, svc.openaiConnection, svc.anthropicConnection, materializer];
const sinks: ReturnType<typeof beginVersionKeyedRegistration>[] = [];

afterEach(() => {
  for (const sink of sinks.splice(0)) sink.abort();
  _resetExtensionActionGuardForTests();
  rows.clear();
  readRow.mockReset();
  vi.restoreAllMocks();
});

describe.each(["live", "probe", "non-default"])("%s capability port", (kind) => {
  function port(name: string, imageCode?: boolean) {
    const identity = { imageCode };
    if (kind === "live") return createExtensionHostContext(name, ports, {}, identity).capabilities;
    if (kind === "probe") return createExtensionProbeHostContext(name, ports, {}, identity).ctx.capabilities;
    const version = "1.0.0";
    const sink = beginVersionKeyedRegistration(name, version);
    const ctx = createNonDefaultVersionHostContext(name, ports, {}, sink, {
      ...identity, version, isDefault: false,
    });
    sinks.push(sink);
    return ctx.capabilities;
  }

  it("reserves image-only resolution and registration", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const caps = port(imagePackage);
    const image = port(imagePackage, true);
    for (const id of imageOnly) {
      expect(caps.resolveProviders(id)).toEqual([]);
      expect(caps.resolveChosenProvider?.(id)).toEqual({ kind: "none" });
      expect(() => caps.registerProvider(id, { packageName: imagePackage, impl: {} })).toThrow(/may not register/);
      expect(image.resolveProviders(id)).toHaveLength(1);
    }
  });
});

const routing = { connectorId: "test", orgId: "org", userId: "user" };
const tool = { toolName: "test", args: {} };
const instance = { instanceId: "test", primitiveName: "test" };
type Calls = { [name: string]: unknown[] | Calls | { args: unknown[]; denial: RegExp } };
const noSecret: Record<string, Calls> = {
  [svc.mcpSelfClient]: { buildHeaders: [] },
  [svc.runtimeMode]: { isDevelopment: [] },
  [svc.notifications]: { create: [{ title: "Test" }] },
  [svc.skillsCatalog]: { read: [] },
  [svc.objectsIntegration]: { getObjectsProvider: [], lookupCrmProvider: ["test"] },
  [svc.extensionActionGuard]: { require: [caller, "read"] },
  [svc.mcpPagination]: { decodeCursor: ["MA"], buildListPage: [["item"], 1, 0, 10] },
  [svc.emailRouting]: {
    resolveConnectorId: [{ explicitConnectorId: "test" }],
    applyDevModeOverride: [{ to: ["test@example.org"] }],
    saveSentEmailObject: [{ routing, msg: { to: ["test@example.org"] }, receipt: { providerId: "test", providerMessageId: "1" } }],
    saveReceivedReplyObject: [{ routing, match: { providerMessageId: "2" } }],
  },
  [svc.blogRouting]: {
    projectStore: {
      listProjects: [],
      getProject: ["p"],
      updatePostImageArtifactRefs: [{ projectId: "p", postId: "post", imageArtifactId: "image" }],
    },
  },
  [svc.instanceWriteAuthority]: { selectForConnector: ["wordpress"] },
  [svc.connectorInstanceInvoker]: {
    listSiteTools: { args: [{}], denial: /signed connector-instance pin/ },
    invokeSiteTool: { args: [tool], denial: /signed connector-instance pin/ },
    invokeSiteToolGuarded: {
      args: [{ ...tool, serverId: "test", expectedRawAnnotations: {} }],
      denial: /signed connector-instance pin/,
    },
  },
  "@cinatra-ai/host:anthropic-skill-config": { read: [], write: [true] },
  "connection-configuration-presence": { readPresence: [] },
};

const classes: Record<string, string[]> = {
  "image-only": imageOnly,
  "no-secret": Object.keys(noSecret),
  "not classified yet": [ // issue 6790
    svc.connectorConfig, svc.secretsCodec, svc.googleOAuth, svc.externalMcpRegistry, svc.instanceIdentity,
    svc.drupalMcp, svc.wordpressMcp, svc.drupalWidgetAuth, svc.wordpressWidgetAuth,
    svc.githubConnection, svc.linkedinConnection, svc.youtubeConnection,
    svc.wordpressContent, svc.contentEditorDispatch,
  ],
};

async function checkMembers(impl: unknown, calls: Calls) {
  const members = impl as Record<string, unknown>;
  expect(Object.keys(members).sort()).toEqual(Object.keys(calls).sort());
  for (const [name, plan] of Object.entries(calls)) {
    const member = members[name];
    if (typeof member !== "function") {
      expect(Array.isArray(plan)).toBe(false);
      await checkMembers(member, plan as Calls);
      continue;
    }
    const args = Array.isArray(plan) ? plan : plan.args;
    expect(Array.isArray(args)).toBe(true);
    const result = Promise.resolve().then(() => Reflect.apply(member, impl, args as unknown[]));
    if (!Array.isArray(plan) && plan.denial instanceof RegExp) {
      await expect(result).rejects.toThrow(plan.denial);
      continue;
    }
    const value = await result;
    expect(inspect(value, { depth: null, maxArrayLength: null, maxStringLength: null })).not.toContain(stored.clientSecret);
    if (name === "selectForConnector") {
      await checkMembers(value, {
        requireWrite: { args: [instance], denial: /no_trusted_actor/ },
        requireUse: { args: [null, instance], denial: /no_trusted_actor/ },
      });
    }
  }
}

// The host's register modules, read from the tree. A service a connector
// registers at activation is not loaded here, so the walk does not cover it.
const registerModules = readdirSync(new URL("..", import.meta.url))
  .filter((file) => /^register-.*\.ts$/.test(file))
  .filter((file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8").includes("registerCapabilityProvider("));

beforeAll(async () => {
  for (const file of registerModules) await import(`../${file.slice(0, -3)}.ts`);
});

it("classifies every declared and registered service exactly once and checks each no-secret member", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  setExtensionActionGuard(async () => {});
  rows.set("sync", stored);
  readRow.mockReturnValue({ ...stored, selfClient: stored });
  const caps = createExtensionHostContext(caller, ports).capabilities;
  const ids = new Set([
    ...Object.values(svc),
    ...snapshotCapabilityProviders().map(({ capability }) => capability),
    materializer,
  ]);
  for (const id of ids) {
    const matches = Object.keys(classes).filter((key) => classes[key].includes(id));
    expect(matches, id).toHaveLength(1);
    if (matches[0] === "not classified yet") continue;
    const providers = caps.resolveProviders(id);
    if (matches[0] === "image-only") {
      expect(providers, id).toEqual([]);
    } else {
      expect(providers.length, id).toBeGreaterThan(0);
      for (const { impl } of providers) await checkMembers(impl, noSecret[id]);
    }
  }
  for (const id of Object.keys(noSecret)) expect(ids.has(id), id).toBe(true);
});
