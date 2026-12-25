import { describe, it, expect, vi, afterAll, beforeAll, afterEach } from "vitest";
import { inspect } from "node:util";
import * as fs from "node:fs";
import * as path from "node:path";

import * as auditModule from "@/lib/authz/audit";
import * as actorModule from "@/lib/extension-host-actor";
import * as authorityModule from "@/lib/connector-authority";
import { POLICY_VERSION } from "@/lib/authz/actor-context";

// Host per-concern service publication (register-host-connector-services):
// pins (a) the `@cinatra-ai/host:connector-config` PHYSICAL `delete` member
// (the nango legacy-key purge must remove the dead, untrusted row — never
// blank it), (b) the BLOCKING `nango-connection-materializer` capability the
// nango gateway's save path awaits (failures fold into the save result), and
// (c) the transport-DI inversion surface (cinatra#151 Stage 3): the
// per-concern services the openai/anthropic/drupal-mcp/wordpress-mcp
// serverEntry transports adapt into their own deps slots, the binder naming
// NO extension package, and (d) the zero-floor end-state (cinatra#151
// Stage 7): the legacy `@cinatra-ai/host:nango-connection-storage` id is
// FULLY retired — its deprecation-window compat shim is gone and the id
// resolves to NOTHING.

vi.mock("server-only", () => ({}));

// Heavy host deps the binder pulls at module load — stubbed so the boot-time
// auto-run (registerTransportConnectors()) completes in a unit context.
const dbCalls: Record<string, unknown[][]> = { read: [], write: [], delete: [] };
// cinatra#6784: stored rows (empty unless a case adds one; a missing row answers the fallback).
const dbRows: Record<string, unknown> = {};
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (...args: unknown[]) => {
    dbCalls.read.push(args);
    return dbRows[String(args[0])] ?? args[1];
  },
  writeConnectorConfigToDatabase: (...args: unknown[]) => {
    dbCalls.write.push(args);
  },
  deleteConnectorConfig: (...args: unknown[]) => {
    dbCalls.delete.push(args);
  },
  readOpenAIConnectionFromDatabase: () => ({}),
  readAnthropicConnectionFromDatabase: () => ({}),
}));
vi.mock("@/lib/mcp-pagination", () => ({ decodeCursor: () => null, buildListPage: () => ({}) }));
const EXT_MCP_ROW = {
  id: "twenty-workspace",
  label: "Twenty (workspace)",
  serverUrl: "https://twenty.example/mcp",
  nangoConnectionId: "nango-1",
  scope: "workspace" as const,
  orgId: null,
  userId: null,
  enabled: true,
  transport: "unknown" as const,
  allowedTools: null,
  allowedCatalogTools: ["people_search"],
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
};
const extMcpCalls: Record<string, unknown[][]> = { resolveBearer: [], devAttachTwentyBearerFromMintedKey: [] };
// cinatra#4387: the dev-boot state the Drupal dev-owner binding reads. Defaults
// (production runtime, no owner, no membership) keep every other case as it was.
const devBootState: {
  dev: boolean;
  owner: { userId: string; organizationId: string } | null;
  orgRole: string | undefined;
} = { dev: false, owner: null, orgRole: undefined };
vi.mock("@/lib/external-mcp-registry", () => ({
  EXTERNAL_MCP_NANGO_PROVIDER_CONFIG_KEY: "cinatra-external-mcp",
  upsertExternalMcpServer: async () => ({}),
  deleteExternalMcpServer: async () => {},
  getExternalMcpServerById: (id: string) => (id === EXT_MCP_ROW.id ? EXT_MCP_ROW : null),
  listExternalMcpServers: () => [EXT_MCP_ROW],
  resolveExternalMcpServerBearer: async (...args: unknown[]) => {
    extMcpCalls.resolveBearer.push(args);
    return "bearer-jwt";
  },
  devAttachTwentyBearerFromMintedKey: async (...args: unknown[]) => {
    extMcpCalls.devAttachTwentyBearerFromMintedKey.push(args);
    return { resolved: true, connectionId: "unit-connection" };
  },
  // cinatra#4387: the boot's install-connection owner holder (null by default).
  getDevInstallConnectionOwner: () => devBootState.owner,
}));
// mcp-server-connector setup-page surface (cinatra#612): the host binds the
// create/delete server actions, the viewer-context resolver, the Nango
// readiness flag, and the private-URL guard into the external-mcp-registry
// service. Stub the heavy "use server" actions module + the auth/nango edges so
// the boot-time auto-run completes in a unit context.
const extMcpActionCalls: Record<string, FormData[]> = { create: [], delete: [] };
const twentyActionCalls: Record<string, FormData[]> = { save: [], disconnect: [] };
vi.mock("@/app/campaigns/actions", () => ({
  createExternalMcpServerAction: async (fd: FormData) => {
    extMcpActionCalls.create.push(fd);
  },
  deleteExternalMcpServerAction: async (fd: FormData) => {
    extMcpActionCalls.delete.push(fd);
  },
  saveTwentyConnectionAction: async (fd: FormData) => {
    twentyActionCalls.save.push(fd);
  },
  disconnectTwentyConnectionAction: async (fd: FormData) => {
    twentyActionCalls.disconnect.push(fd);
  },
}));
// The REAL "use server" wrapper module (deliberately NOT mocked): the
// server-reference regression below pins the published deps to ITS exports by
// identity. It is feather-weight (no static imports; the heavy
// `@/app/campaigns/actions` graph is lazy-imported per invocation, and the
// vi.mock above intercepts that dynamic import).
import * as connectorSetupActions from "@/app/campaigns/connector-setup-actions";
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => ({ user: { id: "viewer-1", role: "user,admin" } }),
  isPlatformAdmin: (s: { user?: { role?: string | null } } | null | undefined) =>
    String(s?.user?.role ?? "").split(",").map((v) => v.trim()).includes("admin"),
  // The S4 native-injection consent members resolve the owning-org membership
  // role through this. undefined = non-member ⇒ the gate denies fail-closed
  // (this suite only asserts member PRESENCE; behavior is pinned in
  // connector-instance-native-injection-consent.test.ts).
  resolveOrgRoleForUser: async () => devBootState.orgRole,
}));
vi.mock("@/lib/nango-system", () => ({ getNangoStatus: () => ({ status: "connected" }) }));
vi.mock("@/lib/instance-secrets", () => ({ encryptSecret: (v: string) => v, decryptSecret: (v: string) => v }));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@/lib/runtime-mode", () => ({
  isAppDevelopmentMode: () => devBootState.dev,
  getAppRuntimeMode: () => (devBootState.dev ? "development" : "production"),
}));
vi.mock("@/lib/notifications", () => ({ createNotification: async () => {} }));
vi.mock("@/lib/openai-connection-store", () => ({
  readOpenAIConnection: () => ({}),
  updateOpenAIConnection: () => {},
  clearOpenAIConnection: () => {},
  updateOpenAILoggingEnabled: () => {},
}));
vi.mock("@cinatra-ai/google-oauth-connection", () => ({
  getGoogleOAuthStatus: async () => ({ status: "not_connected" }),
  googleApiFetch: async () => ({}),
  refreshGoogleOAuthAccessTokenIfNeeded: async () => ({}),
  readGoogleOAuthConfigurationPresenceForPreflight: vi.fn(async () => ({ state: "absent" })),
}));
// No extension-package mocks: the binder imports NO extension package since
// the transport-DI inversion (cinatra#151 Stage 3) — the transports self-bind
// at activation. (No @/lib/nango-system mock either: the binder dropped its
// last nango-system edge with the compat shim, cinatra#151 Stage 7.)
vi.mock("@/lib/host-content-editor-dispatch", () => ({ dispatchContentEditorViaA2A: async () => "" }));

const wordpressMaterialized: unknown[] = [];
const wordpressApiCalls: Record<string, unknown[][]> = {
  webhookList: [],
  webhookRegister: [],
  webhookRemove: [],
  save: [],
  devPersist: [],
  delete: [],
};
const WP_ROW = {
  id: "wp-1",
  name: "Site",
  siteUrl: "https://wp.example",
  username: "u",
  applicationPassword: "p",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
};
const WP_SUB = {
  id: "sub-1",
  event_type: "post_published",
  target_url: "https://app.example/api/webhooks/wordpress",
  post_types: [] as string[],
  created_at: "2026-01-03T00:00:00Z",
};
// The relocated WordPress client the wordpress-mcp-connector registers under
// `@cinatra-ai/host:wordpress-mcp` (cinatra#975 Wave 3) — the host publication
// DELEGATES its client-backed members here (owner-pinned, fail-loud).
// cinatra#4720: further rows the connector would hold (empty unless a case adds one).
const wordpressRows: Array<Record<string, unknown> & { id: string }> = [];
const wordpressConnectorClient = {
  listInstances: () => [] as unknown[],
  getAPIStatus: () => ({
    status: "connected",
    detail: "1 WordPress instance is configured.",
  }),
  getAPISettings: () => ({ instances: [], loggingEnabled: true }),
  readInstanceById: (id: string) =>
    id === WP_ROW.id ? WP_ROW : (wordpressRows.find((row) => row.id === id) ?? null),
  deleteInstance: async (...args: unknown[]) => {
    wordpressApiCalls.delete.push(args);
  },
  webhookSubscriptions: {
    list: async (...args: unknown[]) => {
      wordpressApiCalls.webhookList.push(args);
      return [WP_SUB];
    },
    register: async (...args: unknown[]) => {
      wordpressApiCalls.webhookRegister.push(args);
      return WP_SUB;
    },
    remove: async (...args: unknown[]) => {
      wordpressApiCalls.webhookRemove.push(args);
    },
  },
  // --- additive relocated-client members (core export names) ---------------
  validateWordPressInstanceConnection: async () => ({}),
  saveWordPressInstance: async (...args: unknown[]) => {
    wordpressApiCalls.save.push(args);
    return { id: WP_ROW.id, connectionId: "nango-wp-1" };
  },
  saveWordPressInstanceFromNangoConnection: async (input: unknown) => {
    wordpressMaterialized.push(input);
  },
  persistLocalDevWordPressInstanceUnvalidated: async (...args: unknown[]) => {
    wordpressApiCalls.devPersist.push(args);
    return { id: WP_ROW.id, connectionId: "nango-wp-1" };
  },
  setWordPressInstanceBlogConnector: () => {},
  saveWordPressLoggingSettings: async () => {},
  getWordPressLoggingSettings: () => ({ enabled: true, directory: "/data/logs/x" }),
  listWordPressInstances: async () => [],
  readLatestPublishedWordPressPost: async () => null,
};
const linkedinMaterialized: unknown[] = [];
// The relocated LinkedIn client the linkedin-connector registers under
// `@cinatra-ai/host:linkedin-connection` (cinatra#975 Wave 3) — the host no
// longer publishes the id; the nango materializer's linkedin branch resolves
// THIS provider (owner-pinned, fail-loud).
const linkedinConnectorClient = {
  getStatus: async () => ({ status: "connected", detail: "1 LinkedIn account is connected." }),
  getSettings: async () => ({ accounts: [] }),
  listAccounts: async () => [],
  listDestinations: async () => [],
  publishPost: async () => ({ postUrn: "urn:li:share:1", postUrl: "https://l.example" }),
  saveAccountFromNangoConnection: async (input: unknown) => {
    linkedinMaterialized.push(input);
  },
  getLoggingSettings: () => ({ enabled: true, directory: "/data/logs/li" }),
};
const youtubeApiCalls: Record<string, number> = { getConfiguredAccessToken: 0 };
// The relocated youtube client the youtube-connector registers under
// `@cinatra-ai/host:youtube-connection` (cinatra#975 Wave 3) — the host KEEPS
// a thin null-degrading delegation on this id (its consumer is the
// media-feeds connector, a different extension with no dependency edge).
const youtubeConnectorClient = {
  getConfiguredAccessToken: async () => {
    youtubeApiCalls.getConfiguredAccessToken += 1;
    return "yt-access-token";
  },
  getStatus: () => ({ status: "connected", detail: "Connected." }),
  clearSettings: async () => {},
};
vi.mock("@/lib/wordpress-mcp-connection", () => ({
  probeWordPressInstanceMcpAdapter: async () => ({}),
  invalidateWordPressMcpProbeCache: () => {},
  resolveWordPressMcpFallbackEndpoint: (siteUrl: string) =>
    `${siteUrl}/index.php?rest_route=/mcp/mcp-adapter-default-server`,
  resolveWordPressMcpEndpoint: (siteUrl: string) => `${siteUrl}/wp-json/mcp/mcp-adapter-default-server`,
}));
// The private-URL policy is now the neutral `@/lib/url-policy` module
// (cinatra#975) — register-host-connector-services resolves `isPrivateUrl`
// from there and republishes it into the drupal/wordpress/external-mcp
// capabilities. Stub it false so the published-member assertions stay
// deterministic.
vi.mock("@/lib/url-policy", () => ({
  isPrivateUrl: () => false,
}));
// The widget-auth stores INVERTED to their owning connectors (cinatra#975 Wave
// 2): the host no longer imports/publishes them, so there is nothing to mock or
// assert here — the connectors register the capability from their own
// register(ctx) and core resolves it lazily (widget-auth-provider.test.ts).
vi.mock("@/lib/drupal-mcp-connection", () => ({
  probeDrupalMcp: async () => ({}),
  probeDrupalMcpWithBearer: async () => "registered",
  invalidateDrupalMcpProbeCache: () => {},
  resolveDrupalMcpServerUrl: () => null,
  getDrupalMcpInstanceStatuses: async () => [
    { id: "i-1", name: "Site", siteUrl: "https://d.example", status: "registered", isPrivate: false },
  ],
}));
const drupalApiCalls: Record<string, unknown[][]> = { save: [], delete: [], devPersist: [] };
// The relocated Drupal instance client the drupal-mcp-connector registers
// under `@cinatra-ai/host:drupal-mcp` (cinatra#975 Wave 3) — the host
// publication DELEGATES its client-backed members here.
// cinatra#4387: the rows the connector would hold (empty unless a case adds one).
const drupalRows: Array<Record<string, unknown>> = [];
const drupalConnectorClient = {
  listInstances: () => drupalRows as unknown[],
  getAPIStatus: async () => ({ instanceCount: 0, instances: [] }),
  saveInstance: async (...args: unknown[]) => {
    drupalApiCalls.save.push(args);
    return { id: "i-1" };
  },
  deleteInstance: async (...args: unknown[]) => {
    drupalApiCalls.delete.push(args);
  },
  devPersistLocalInstanceUnvalidated: async (...args: unknown[]) => {
    drupalApiCalls.devPersist.push(args);
    return { id: "i-1" };
  },
};
// The per-instance connection use-gate seam (#975 Wave 3 prerequisite, epic
// #978): the binder folds the seam's `identity | null` returns to outcome
// booleans, so the mock returns an identity row / null / a marker-carrying
// deny per call to pin the fold + the fail-loud deny propagation. The
// CLASSIFIER is the REAL one (importOriginal) — the published member must be
// the seam's marker-field check by identity, not a test stand-in.
const instanceGateCalls: Record<string, unknown[][]> = {
  resolveOrSeed: [],
  enforce: [],
  enforcePerUser: [],
  authorizeWorker: [],
  sessionBinding: [],
};
const instanceGateMock = {
  resolveOrSeedInstanceIdentity: async (...args: unknown[]) => {
    instanceGateCalls.resolveOrSeed.push(args);
    const input = args[0] as { connectionId: string };
    return input.connectionId === "no-owner-conn" ? null : { id: "identity-1" };
  },
  enforceInstanceConnectionUse: async (...args: unknown[]) => {
    instanceGateCalls.enforce.push(args);
    const input = args[0] as { connectionId: string };
    if (input.connectionId === "denied-conn") {
      const denied = new Error("use denied") as Error & { connectionUseDenied?: true };
      denied.connectionUseDenied = true;
      throw denied;
    }
    return input.connectionId === "no-owner-conn" ? null : { id: "identity-1" };
  },
  enforcePerUserInstanceConnectionUse: async (...args: unknown[]) => {
    instanceGateCalls.enforcePerUser.push(args);
    return { id: "identity-1" };
  },
  authorizeWorkerConnectionUse: async (...args: unknown[]) => {
    instanceGateCalls.authorizeWorker.push(args);
    const input = args[0] as { connectionId: string };
    return input.connectionId !== "no-identity-conn";
  },
  resolveTrustedSessionBinding: async (...args: unknown[]) => {
    instanceGateCalls.sessionBinding.push(args);
    return { orgId: "org-1", runBy: "admin-1" };
  },
};
vi.mock("@/lib/instance-connection-actor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/instance-connection-actor")>();
  return { ...actual, ...instanceGateMock };
});
import {
  type HostConnectorConfigService,
  type NangoConnectionMaterializer,
  type HostMcpPaginationService,
  type HostDrupalMcpService,
  type HostWordPressMcpService,
  type HostInstanceWriteAuthorityService,
  type HostExternalMcpRegistryService,
  type HostConnectorAccessService,
  type HostInstanceConnectionGateService,
  type HostRuntimeModeService,
  type HostOpenAIConnectionService,
  type HostAnthropicConnectionService,
  type HostGoogleOAuthService,
  type HostPortName,
  runStaticBundleActivation,
  isSdkAbiRangeSatisfied,
  SDK_EXTENSIONS_ABI_VERSION,
} from "@cinatra-ai/sdk-extensions";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { readGoogleOAuthConfigurationPresenceForPreflight } from "@cinatra-ai/google-oauth-connection";
import {
  HOST_CONNECTOR_SERVICE_CAPABILITIES,
  NANGO_CONNECTION_MATERIALIZER_CAPABILITY,
} from "@cinatra-ai/sdk-extensions/internal";
import {
  registerCapabilityProvider,
  invalidateProvidersForPackage,
  resolveCapabilityProviders,
  snapshotCapabilityProviders,
} from "@/lib/extension-capabilities-registry";

// The owning connector package names — in TEST code only (the coupling gates
// exempt tests); production core derives them from the connectors-catalog
// (see @/lib/connector-client-providers).
const WORDPRESS_CONNECTOR_PKG = "@cinatra-ai/wordpress-mcp-connector";
const DRUPAL_CONNECTOR_PKG = "@cinatra-ai/drupal-mcp-connector";
const LINKEDIN_CONNECTOR_PKG = "@cinatra-ai/linkedin-connector";
const YOUTUBE_CONNECTOR_PKG = "@cinatra-ai/youtube-connector";

/** Register the fake CONNECTOR-owned relocated clients the host publication
 * delegates to (cinatra#975 Wave 3) under their owning package names. */
function registerConnectorClients() {
  registerCapabilityProvider("@cinatra-ai/host:wordpress-mcp", {
    packageName: WORDPRESS_CONNECTOR_PKG,
    impl: wordpressConnectorClient,
  });
  registerCapabilityProvider("@cinatra-ai/host:drupal-mcp", {
    packageName: DRUPAL_CONNECTOR_PKG,
    impl: drupalConnectorClient,
  });
  registerCapabilityProvider("@cinatra-ai/host:linkedin-connection", {
    packageName: LINKEDIN_CONNECTOR_PKG,
    impl: linkedinConnectorClient,
  });
  registerCapabilityProvider("@cinatra-ai/host:youtube-connection", {
    packageName: YOUTUBE_CONNECTOR_PKG,
    impl: youtubeConnectorClient,
  });
}

function resolveSingle<T>(capability: string): T {
  const providers = resolveCapabilityProviders(capability).filter(
    (p) => p.packageName === "@cinatra-ai/host",
  );
  expect(providers).toHaveLength(1);
  return providers[0].impl as T;
}

beforeAll(async () => {
  // Module load auto-runs registerHostConnectorServices() against the REAL
  // capability registry (the mocked deps keep it inert). The delegating
  // members resolve the connector-owned relocated clients LAZILY per call, so
  // registration order host-vs-connector is immaterial.
  registerConnectorClients();
  await import("@/lib/register-host-connector-services");
});

describe("host connector-config service (Stage-0 delete member)", () => {
  it("publishes read/write/delete, with delete bound to the PHYSICAL row delete", () => {
    const svc = resolveSingle<HostConnectorConfigService>(
      HOST_CONNECTOR_SERVICE_CAPABILITIES.connectorConfig,
    );
    expect(typeof svc.read).toBe("function");
    expect(typeof svc.write).toBe("function");
    expect(typeof svc.delete).toBe("function");

    expect(svc.read("some-id", { a: 1 })).toEqual({ a: 1 });
    svc.write("some-id", { b: 2 });
    svc.delete("dead-key");
    expect(dbCalls.read.at(-1)).toEqual(["some-id", { a: 1 }]);
    expect(dbCalls.write.at(-1)).toEqual(["some-id", { b: 2 }]);
    expect(dbCalls.delete.at(-1)).toEqual(["dead-key"]);
  });
});

describe("anthropic-skill-config capability (cinatra#1104 — connector-owned Skills tab)", () => {
  it("publishes @cinatra-ai/host:anthropic-skill-config with the { read, write } shape the connector structurally resolves", () => {
    // A host-LOCAL id (deliberately NOT a HOST_CONNECTOR_SERVICE_CAPABILITIES /
    // sdk-extensions entry) that the anthropic-connector's `tryAnthropicSkillConfig`
    // resolves by this exact string and guards on BOTH members being functions
    // before use (anthropic-connector#44). Pin the id + shape so a refactor can't
    // silently break the connector's resolution.
    const cap = resolveSingle<{ read: unknown; write: unknown }>(
      "@cinatra-ai/host:anthropic-skill-config",
    );
    expect(typeof cap.read).toBe("function");
    expect(typeof cap.write).toBe("function");
  });
});

describe("nango-connection-materializer capability (blocking save-path hooks)", () => {
  it("materializes a wordpress save (site URL required, fail-loud when missing)", async () => {
    const m = resolveSingle<NangoConnectionMaterializer>(
      NANGO_CONNECTION_MATERIALIZER_CAPABILITY,
    );
    await expect(
      m.materialize({
        connectorKey: "wordpress",
        providerConfigKey: "cinatra-wordpress",
        connectionId: "c-1",
        siteUrl: "https://example.com",
      }),
    ).resolves.toEqual({ handled: true });
    expect(wordpressMaterialized.at(-1)).toEqual({
      siteUrl: "https://example.com",
      providerConfigKey: "cinatra-wordpress",
      connectionId: "c-1",
    });

    await expect(
      m.materialize({
        connectorKey: "wordpress",
        providerConfigKey: "cinatra-wordpress",
        connectionId: "c-2",
      }),
    ).rejects.toThrow(/WordPress site domain/);
  });

  it("materializes a linkedin save and reports handled", async () => {
    const m = resolveSingle<NangoConnectionMaterializer>(
      NANGO_CONNECTION_MATERIALIZER_CAPABILITY,
    );
    await expect(
      m.materialize({
        connectorKey: "linkedin",
        providerConfigKey: "cinatra-linkedin",
        connectionId: "c-3",
      }),
    ).resolves.toEqual({ handled: true });
    expect(linkedinMaterialized.at(-1)).toEqual({
      providerConfigKey: "cinatra-linkedin",
      connectionId: "c-3",
    });
  });

  it("FAILS LOUD when the owning connector is absent (never a silent half-saved connection)", async () => {
    const m = resolveSingle<NangoConnectionMaterializer>(
      NANGO_CONNECTION_MATERIALIZER_CAPABILITY,
    );
    invalidateProvidersForPackage(WORDPRESS_CONNECTOR_PKG);
    try {
      await expect(
        m.materialize({
          connectorKey: "wordpress",
          providerConfigKey: "cinatra-wordpress",
          connectionId: "c-9",
          siteUrl: "https://example.com",
        }),
      ).rejects.toThrow(/wordpress-mcp" unavailable[\s\S]*wordpress-mcp-connector/);
    } finally {
      registerConnectorClients();
    }
  });

  it("reports handled:false for keys with no host materializer (caller fails loud)", async () => {
    const m = resolveSingle<NangoConnectionMaterializer>(
      NANGO_CONNECTION_MATERIALIZER_CAPABILITY,
    );
    await expect(
      m.materialize({ connectorKey: "github", providerConfigKey: "cinatra-github", connectionId: "c-4" }),
    ).resolves.toEqual({ handled: false });
  });
});

describe("transport-DI inversion services (cinatra#151 Stage 3)", () => {
  it("publishes the per-concern services the serverEntry transports adapt", () => {
    const svc = HOST_CONNECTOR_SERVICE_CAPABILITIES;
    const pagination = resolveSingle<HostMcpPaginationService>(svc.mcpPagination);
    expect(typeof pagination.decodeCursor).toBe("function");
    expect(typeof pagination.buildListPage).toBe("function");

    const drupal = resolveSingle<HostDrupalMcpService>(svc.drupalMcp);
    expect(drupal.listInstances()).toEqual([]);
    expect(typeof drupal.probe).toBe("function");
    expect(typeof drupal.resolveServerUrl).toBe("function");
    expect(typeof drupal.isPrivateUrl).toBe("function");

    const wordpress = resolveSingle<HostWordPressMcpService>(svc.wordpressMcp);
    expect(wordpress.listInstances()).toEqual([]);
    expect(typeof wordpress.probeAdapter).toBe("function");
    expect(typeof wordpress.deleteInstance).toBe("function");
    // cinatra#2019 S4 — the trusted-site native-injection OPT-IN members ride
    // this same publication as ADDITIVE host-local (structurally-typed)
    // members; the org-admin gate + host consent stamping live INSIDE them
    // (behavior pinned in connector-instance-native-injection-consent.test.ts).
    const nativeInjectionOptIn = wordpress as unknown as {
      readNativeInjectionPolicy?: unknown;
      setNativeInjectionMode?: unknown;
      buildNativeReadInjection?: unknown;
      explainNativeReadInjection?: unknown;
    };
    expect(typeof nativeInjectionOptIn.readNativeInjectionPolicy).toBe("function");
    expect(typeof nativeInjectionOptIn.setNativeInjectionMode).toBe("function");
    // cinatra#2019 S4 (verifier slice) — the read-injection builder + the
    // org-admin dry-run preview ride the same publication (behavior pinned in
    // connector-instance-native-read-injection.test.ts; the verifier conjunction in
    // connector-instance-trusted-read-verifier.test.ts).
    expect(typeof nativeInjectionOptIn.buildNativeReadInjection).toBe("function");
    expect(typeof nativeInjectionOptIn.explainNativeReadInjection).toBe("function");

    const runtimeMode = resolveSingle<HostRuntimeModeService>(svc.runtimeMode);
    expect(runtimeMode.isDevelopment()).toBe(false);

    const openai = resolveSingle<HostOpenAIConnectionService>(svc.openaiConnection);
    expect(typeof openai.readRowFromDatabase).toBe("function");
    expect(typeof openai.read).toBe("function");
    expect(typeof openai.update).toBe("function");
    expect(typeof openai.clear).toBe("function");
    expect(typeof openai.updateLoggingEnabled).toBe("function");

    const anthropic = resolveSingle<HostAnthropicConnectionService>(svc.anthropicConnection);
    expect(typeof anthropic.readRowFromDatabase).toBe("function");

    expect(typeof resolveSingle<{ dispatch: unknown }>(svc.contentEditorDispatch).dispatch).toBe(
      "function",
    );
    expect(typeof resolveSingle<{ create: unknown }>(svc.notifications).create).toBe("function");
    expect(typeof resolveSingle<{ read: unknown }>(svc.skillsCatalog).read).toBe("function");
  });

  it("the old nango-connection-storage id is FULLY retired — out of the SDK contract AND no longer published (cinatra#151 Stage 7)", () => {
    // The contract no longer mints the id (consumers resolve nango-system).
    expect(
      Object.values(HOST_CONNECTOR_SERVICE_CAPABILITIES),
    ).not.toContain("@cinatra-ai/host:nango-connection-storage");
    // The deprecation-window compat shim is GONE: the id resolves to NOTHING.
    // A runtime package-store digest predating the Stage 3 re-point gets a
    // capability-resolution miss at call time and must be refreshed from the
    // marketplace.
    expect(
      resolveCapabilityProviders("@cinatra-ai/host:nango-connection-storage"),
    ).toEqual([]);
  });
});

describe("drupal instance-admin + widget-auth services (cinatra#172 Stage H2)", () => {
  // Grant-drift coverage: one assertion row per NEW/EXTENDED service MEMBER —
  // the publication test pins the full member set, not just the service id.
  it("extends @cinatra-ai/host:drupal-mcp with the instance-admin surface (every member bound)", async () => {
    const drupal = resolveSingle<HostDrupalMcpService>(
      HOST_CONNECTOR_SERVICE_CAPABILITIES.drupalMcp,
    );
    // Pre-H2 members survive unchanged.
    expect(drupal.listInstances()).toEqual([]);
    expect(typeof drupal.probe).toBe("function");
    expect(typeof drupal.resolveServerUrl).toBe("function");
    expect(typeof drupal.isPrivateUrl).toBe("function");

    // Actor-scoped lister is bound; with the mocked-empty instance settings it
    // resolves to [] (fail-closed short-circuit before any actor/authority resolution).
    expect(typeof drupal.listAuthorizedInstances).toBe("function");
    await expect(drupal.listAuthorizedInstances!()).resolves.toEqual([]);

    // getAPIStatus — the connector's drupal_status primitive read.
    await expect(drupal.getAPIStatus()).resolves.toEqual({ instanceCount: 0, instances: [] });

    // saveInstance — WRITER; forwards the input envelope and returns the row.
    await expect(
      drupal.saveInstance({ name: "Site", siteUrl: "https://d.example", mcpApiKey: "k".repeat(12) }),
    ).resolves.toEqual({ id: "i-1" });
    expect(drupalApiCalls.save.at(-1)).toEqual([
      { name: "Site", siteUrl: "https://d.example", mcpApiKey: "k".repeat(12) },
    ]);

    // deleteInstance — WRITER; forwards the id.
    await expect(drupal.deleteInstance("i-1")).resolves.toBeUndefined();
    expect(drupalApiCalls.delete.at(-1)).toEqual(["i-1"]);

    // getInstanceStatuses — host probe + Nango bearer stays host-side.
    await expect(drupal.getInstanceStatuses()).resolves.toEqual([
      { id: "i-1", name: "Site", siteUrl: "https://d.example", status: "registered", isPrivate: false },
    ]);
  });

  // The drupal widget-auth store INVERTED to the drupal-mcp-connector
  // (cinatra#975 Wave 2): the host publishes no `drupal-widget-auth` service —
  // the connector registers the capability from its own register(ctx).
});

describe("wordpress connection-admin + content + widget-auth services (cinatra#172 Stage H3)", () => {
  // Grant-drift coverage: one assertion row per NEW/EXTENDED service MEMBER —
  // the publication test pins the full member set, not just the service id.
  it("extends @cinatra-ai/host:wordpress-mcp with the connection/instance-admin surface (every member bound)", async () => {
    const wordpress = resolveSingle<HostWordPressMcpService>(
      HOST_CONNECTOR_SERVICE_CAPABILITIES.wordpressMcp,
    );
    // Pre-H3 members survive unchanged.
    expect(wordpress.listInstances()).toEqual([]);
    expect(typeof wordpress.probeAdapter).toBe("function");
    expect(typeof wordpress.resolveServerUrl).toBe("function");
    expect(typeof wordpress.isPrivateUrl).toBe("function");
    expect(typeof wordpress.deleteInstance).toBe("function");

    // Actor-scoped lister is bound; with the mocked-empty instance settings it
    // resolves to [] (fail-closed short-circuit before any actor/authority resolution).
    expect(typeof wordpress.listAuthorizedInstances).toBe("function");
    await expect(wordpress.listAuthorizedInstances!()).resolves.toEqual([]);

    // getAPIStatus — the connector's wordpress_status primitive read (SYNC).
    expect(wordpress.getAPIStatus()).toEqual({
      status: "connected",
      detail: "1 WordPress instance is configured.",
    });

    // getAPISettings — full settings document (rows + logging flag).
    expect(wordpress.getAPISettings()).toEqual({ instances: [], loggingEnabled: true });

    // readInstanceById — row lookup, null on unknown id.
    expect(wordpress.readInstanceById("wp-1")).toEqual(WP_ROW);
    expect(wordpress.readInstanceById("nope")).toBeNull();

    // resolveEndpoint — the PRIMARY pretty-permalink form (`/wp-json/...`),
    // DISTINCT from resolveServerUrl (the FALLBACK `index.php?rest_route=`
    // form). The two members must stay separately bound — conflating them
    // was the H3 design's named hazard. Pin BOTH forms and their inequality.
    expect(wordpress.resolveEndpoint("https://wp.example")).toBe(
      "https://wp.example/wp-json/mcp/mcp-adapter-default-server",
    );
    expect(wordpress.resolveServerUrl("https://wp.example")).toBe(
      "https://wp.example/index.php?rest_route=/mcp/mcp-adapter-default-server",
    );
    expect(wordpress.resolveEndpoint("https://wp.example")).not.toBe(
      wordpress.resolveServerUrl("https://wp.example"),
    );

    // webhookSubscriptions.list — remote read, forwards the instance row.
    await expect(wordpress.webhookSubscriptions.list(WP_ROW)).resolves.toEqual([WP_SUB]);
    expect(wordpressApiCalls.webhookList.at(-1)).toEqual([WP_ROW]);

    // webhookSubscriptions.register — WRITER; forwards row + subscription.
    const sub = { event_type: "post_published", target_url: "https://app.example/api/webhooks/wordpress", post_types: [] };
    await expect(wordpress.webhookSubscriptions.register(WP_ROW, sub)).resolves.toEqual(WP_SUB);
    expect(wordpressApiCalls.webhookRegister.at(-1)).toEqual([WP_ROW, sub]);

    // webhookSubscriptions.remove — WRITER; forwards row + subscription id.
    await expect(wordpress.webhookSubscriptions.remove(WP_ROW, "sub-1")).resolves.toBeUndefined();
    expect(wordpressApiCalls.webhookRemove.at(-1)).toEqual([WP_ROW, "sub-1"]);
  });

  it("the wordpress-content id is NO LONGER host-published — the connector owns the full content service (cinatra#975 Wave 3)", () => {
    expect(HOST_CONNECTOR_SERVICE_CAPABILITIES.wordpressContent).toBe(
      "@cinatra-ai/host:wordpress-content",
    );
    // The relocated client (wordpress-mcp-connector#57) registers the full
    // member set from its own register(ctx); core resolves it owner-pinned
    // through @/lib/connector-client-providers (fail-loud degradation —
    // connector-client-providers.test.ts). The host publishes NOTHING here,
    // and the connector's own deps slot falls back to its self-registration.
    const hostProviders = resolveCapabilityProviders(
      HOST_CONNECTOR_SERVICE_CAPABILITIES.wordpressContent,
    ).filter((p) => p.packageName === "@cinatra-ai/host");
    expect(hostProviders).toEqual([]);
  });

  it("the CMS review seam is NO LONGER host-published — the content-editor agents file the page snapshot (cinatra#3862 leg 7)", () => {
    // No connector resolves @cinatra-ai/host:cms-review any more (legs 5 and 6),
    // so the application publishes nothing under it: no provider at all, the
    // host's or anyone's.
    expect(resolveCapabilityProviders("@cinatra-ai/host:cms-review")).toEqual([]);
  });

  // The wordpress widget-auth store INVERTED to the wordpress-mcp-connector
  // (cinatra#975 Wave 2): the host publishes no `wordpress-widget-auth`
  // service — the connector registers the capability from its own register(ctx).
});

describe("per-user/per-instance write authority service (cinatra#409)", () => {
  it("publishes @cinatra-ai/host:instance-write-authority with a HOST-BOUND selectForConnector guard", () => {
    expect(HOST_CONNECTOR_SERVICE_CAPABILITIES.instanceWriteAuthority).toBe(
      "@cinatra-ai/host:instance-write-authority",
    );
    const authority = resolveSingle<HostInstanceWriteAuthorityService>(
      HOST_CONNECTOR_SERVICE_CAPABILITIES.instanceWriteAuthority,
    );
    // The two CMS content connectors bind their own static KIND → a guard. The
    // host maps the kind to BOTH the package id and the instance reader.
    const wp = authority.selectForConnector("wordpress");
    const drupal = authority.selectForConnector("drupal");
    expect(typeof wp.requireWrite).toBe("function");
    expect(typeof drupal.requireWrite).toBe("function");
    // An unknown connector kind THROWS host-side — the package whose policy is
    // evaluated and the instance reader can never be arbitrary caller input
    // (codex must-fix). A package id passed where a KIND is expected is unknown.
    // The contract type is the closed union `"wordpress" | "drupal"`; cast to
    // exercise the RUNTIME guard against an off-union string.
    const selectAny = authority.selectForConnector as (kind: string) => unknown;
    expect(() => selectAny("@attacker/evil")).toThrow();
    expect(() => selectAny("@cinatra-ai/wordpress-mcp-connector")).toThrow();
  });
});

describe("transport-tail connection services (cinatra#172 Stage H4)", () => {
  // Grant-drift coverage: one assertion row per NEW/EXTENDED service MEMBER —
  // the publication test pins the full member set, not just the service id.
  it("extends @cinatra-ai/host:external-mcp-registry with the read + bearer-mint surface (every member bound)", async () => {
    // The host extends the published service with the mcp-server-connector
    // setup-page surface (cinatra#612) via a host-LOCAL type (not the SDK
    // contract — the connector resolves these members structurally). Type the
    // resolved registry with that extended shape so the new members typecheck.
    type ExternalMcpRegistrySetupSurface = HostExternalMcpRegistryService & {
      createServerAction(formData: FormData): Promise<void>;
      deleteServerAction(formData: FormData): Promise<void>;
      saveTwentyConnectionAction(formData: FormData): Promise<void>;
      disconnectTwentyConnectionAction(formData: FormData): Promise<void>;
      resolveViewerContext(): Promise<{ isAdmin: boolean; userId: string }>;
      isConnectionServiceReady(): boolean;
      isPrivateUrl(serverUrl: string): boolean;
    };
    const registry = resolveSingle<ExternalMcpRegistrySetupSurface>(
      HOST_CONNECTOR_SERVICE_CAPABILITIES.externalMcpRegistry,
    );
    // Pre-H4 WRITER members survive unchanged.
    expect(typeof registry.upsertServer).toBe("function");
    expect(typeof registry.deleteServer).toBe("function");

    // getServerById — row lookup, null on unknown id.
    expect(registry.getServerById("twenty-workspace")).toEqual(EXT_MCP_ROW);
    expect(registry.getServerById("nope")).toBeNull();

    // listServers — full registry read.
    expect(registry.listServers()).toEqual([EXT_MCP_ROW]);

    // resolveBearer — in-process bearer mint; forwards the full row (the
    // TRUSTED server-side path that bypasses the LLM-facing Layer-B proxy —
    // the contract's TRUST note documents this posture).
    await expect(registry.resolveBearer(EXT_MCP_ROW)).resolves.toBe("bearer-jwt");
    expect(extMcpCalls.resolveBearer.at(-1)).toEqual([EXT_MCP_ROW]);

    // --- mcp-server-connector setup-page surface (cinatra#612) -------------
    // The carved "MCP Servers" connector binds these into its deps slot. The
    // create/delete WRITE actions delegate to the host server actions (which
    // own the admin-authorization boundary + redirect) — bound, never
    // reimplemented here.
    const createFd = new FormData();
    await registry.createServerAction(createFd);
    expect(extMcpActionCalls.create.at(-1)).toBe(createFd);
    const deleteFd = new FormData();
    await registry.deleteServerAction(deleteFd);
    expect(extMcpActionCalls.delete.at(-1)).toBe(deleteFd);

    // resolveViewerContext — admin flag + user id from the auth session.
    await expect(registry.resolveViewerContext()).resolves.toEqual({
      isAdmin: true,
      userId: "viewer-1",
    });

    // isConnectionServiceReady — Nango readiness for the API-key advisory.
    expect(registry.isConnectionServiceReady()).toBe(true);

    // isPrivateUrl — the LLM-reachability guard (mocked false here).
    expect(registry.isPrivateUrl("https://mcp.example.com")).toBe(false);
  });

  // --- twenty-connector#39 regression: the published setup-page actions must
  // be REAL server-action references, not adapter closures. -----------------
  //
  // (Scope note, cinatra#1097: the CURRENT twenty-connector binds
  // connector-local "use server" actions and only CALLS these members at POST
  // time; the direct `<form action={…}>` binding below remains true for the
  // mcp-server-connector bundled-react fallback and for a lock-pinned OLDER
  // twenty-connector — the compat window the bridge keeps reflecting.)
  //
  // The connectors bind these members DIRECTLY into `<form action={…}>`; React
  // only serializes a function into the RSC client payload when it carries a
  // server-reference marker, which the Next compiler attaches to exports of a
  // `"use server"` module. A closure defined in the (non-"use server") binder
  // rendered the twenty setup page a deterministic 500 for every admin
  // (digest 1769553696) while every unit suite passed — nothing asserted the
  // reference identity. The vitest pipeline does not run the Next "use server"
  // transform (so `$$typeof`/`$$id` cannot be asserted here directly); the
  // equivalent unit-fidelity pin is IDENTITY to the exports of a module whose
  // FIRST statement is the `"use server"` directive — exactly the two facts
  // the compiler needs to mint the marker. The live/browser fidelity lives in
  // tests/e2e/render-smoke (connector setup routes).
  it("publishes the setup-page form actions AS the exports of the 'use server' connector-setup-actions module (identity, not wrappers) — twenty-connector#39", async () => {
    type ExternalMcpRegistrySetupSurface = HostExternalMcpRegistryService & {
      createServerAction(formData: FormData): Promise<void>;
      deleteServerAction(formData: FormData): Promise<void>;
      saveTwentyConnectionAction(formData: FormData): Promise<void>;
      disconnectTwentyConnectionAction(formData: FormData): Promise<void>;
    };
    const registry = resolveSingle<ExternalMcpRegistrySetupSurface>(
      HOST_CONNECTOR_SERVICE_CAPABILITIES.externalMcpRegistry,
    );

    // Identity — a re-wrapping closure (`async (fd) => …`) would fail these
    // even though it is `typeof === "function"` and behaviorally identical in
    // a unit context. This is the assertion that was missing when the bug
    // shipped.
    expect(registry.createServerAction).toBe(
      connectorSetupActions.createExternalMcpServerAction,
    );
    expect(registry.deleteServerAction).toBe(
      connectorSetupActions.deleteExternalMcpServerAction,
    );
    expect(registry.saveTwentyConnectionAction).toBe(
      connectorSetupActions.saveTwentyConnectionAction,
    );
    expect(registry.disconnectTwentyConnectionAction).toBe(
      connectorSetupActions.disconnectTwentyConnectionAction,
    );

    // The module those exports come from must be compiled as a server-action
    // module: its FIRST statement is the "use server" directive.
    const actionsModulePath = path.resolve(
      __dirname,
      "..",
      "..",
      "app",
      "campaigns",
      "connector-setup-actions.ts",
    );
    const actionsSource = fs.readFileSync(actionsModulePath, "utf-8");
    expect(actionsSource.startsWith(`"use server";`)).toBe(true);

    // Behavior parity: the references still lazy-load + forward to the real
    // campaign actions on invocation (the vi.mock intercepts the inner dynamic
    // import) — the twenty members were previously untested here at all.
    const saveFd = new FormData();
    await registry.saveTwentyConnectionAction(saveFd);
    expect(twentyActionCalls.save.at(-1)).toBe(saveFd);
    const disconnectFd = new FormData();
    await registry.disconnectTwentyConnectionAction(disconnectFd);
    expect(twentyActionCalls.disconnect.at(-1)).toBe(disconnectFd);

    // RENDER + POST-back resolution: the connector dispatch route must import
    // the server-reference BRIDGE (which reflects the route layer's
    // compiler-minted reference metadata onto the boot-published instances AND
    // anchors the "use server" module into the route graph so the action id
    // resolves there). Pin both imports so a refactor cannot silently drop
    // either half — dropping the bridge re-ships the twenty-connector#39 500.
    const dispatchPagePath = path.resolve(
      __dirname,
      "..",
      "..",
      "app",
      "connectors",
      "[vendor]",
      "[slug]",
      "[subroute]",
      "page.tsx",
    );
    const dispatchPageSource = fs.readFileSync(dispatchPagePath, "utf-8");
    expect(dispatchPageSource).toContain(
      `import "@/lib/connector-setup-action-references.server";`,
    );
    const bridgePath = path.resolve(
      __dirname,
      "..",
      "connector-setup-action-references.server.ts",
    );
    const bridgeSource = fs.readFileSync(bridgePath, "utf-8");
    expect(bridgeSource).toContain(
      `from "@/app/campaigns/connector-setup-actions"`,
    );
  });

  // --- twenty-connector#39 regression, part 2: the RSC-layer bridge reflects
  // the compiler-minted server-reference metadata onto the boot-published
  // instances. The boot (instrumentation) graph never runs the "use server"
  // transform, so WITHOUT this reflection the connector's boot-captured deps
  // members stay unmarked and the setup page 500s at form render even though
  // they are exports of a genuine "use server" module. ----------------------
  it("bridge reflects server-reference metadata ($$typeof/$$id) onto the published action instances — twenty-connector#39", async () => {
    const { reflectConnectorSetupActionReferences, copyServerReferenceProps } =
      await import("@/lib/connector-setup-action-references.server");

    // Simulate the two compilations: an untransformed boot instance (what the
    // registry publishes) and the route layer's transformed instance carrying
    // the compiler-minted reference metadata.
    const makePair = () => {
      const bootInstance = (async () => {}) as (formData: FormData) => Promise<void>;
      const transformed = (async () => {}) as (formData: FormData) => Promise<void>;
      Object.defineProperties(transformed, {
        $$typeof: { value: Symbol.for("react.server.reference") },
        $$id: { value: "40deadbeef".padEnd(40, "0") },
        $$bound: { value: null },
      });
      return { bootInstance, transformed };
    };

    const save = makePair();
    const disconnect = makePair();
    const impl: Record<string, unknown> = {
      saveTwentyConnectionAction: save.bootInstance,
      disconnectTwentyConnectionAction: disconnect.bootInstance,
    };
    reflectConnectorSetupActionReferences(impl, {
      saveTwentyConnectionAction: save.transformed,
      disconnectTwentyConnectionAction: disconnect.transformed,
    });

    // The PUBLISHED instances (the very objects the connector captured into
    // its deps slot at boot) now carry the reference marker, in place.
    for (const pair of [save, disconnect]) {
      const decorated = pair.bootInstance as unknown as Record<string, unknown>;
      expect(decorated.$$typeof).toBe(Symbol.for("react.server.reference"));
      expect(decorated.$$id).toBe("40deadbeef".padEnd(40, "0"));
      expect(decorated).not.toBe(pair.transformed);
    }

    // Fail-soft floors: an untransformed layer (no $$id) and an unpublished
    // registry must both no-op, never throw.
    const plainA = (async () => {}) as (formData: FormData) => Promise<void>;
    const plainB = (async () => {}) as (formData: FormData) => Promise<void>;
    reflectConnectorSetupActionReferences(
      { saveTwentyConnectionAction: plainA },
      { saveTwentyConnectionAction: plainB },
    );
    expect(
      (plainA as unknown as Record<string, unknown>).$$id,
    ).toBeUndefined();
    expect(() =>
      reflectConnectorSetupActionReferences(undefined, {}),
    ).not.toThrow();

    // copyServerReferenceProps copies every transform-added own prop but never
    // clobbers length/name.
    const target = (async () => {}) as (formData: FormData) => Promise<void>;
    copyServerReferenceProps(
      save.transformed as (formData: FormData) => Promise<void>,
      target,
    );
    expect((target as unknown as Record<string, unknown>).$$id).toBe(
      "40deadbeef".padEnd(40, "0"),
    );
    expect(target.name).toBe("target");
  });

  // --- cinatra#1068 regression: re-copy over a target React has ALREADY
  // registered as a real <form action>. React's server-reference registration
  // re-defines $$typeof/$$id/$$bound as NON-configurable data props on the
  // published instance; the next bridge re-evaluation (Turbopack HMR / a
  // second compilation layer) re-copies the same descriptors and previously
  // threw `TypeError: Cannot redefine property: $$typeof` — an intermittent
  // dev 500 on the connector setup dispatch route. A locked prop with the
  // identical value must be skipped; the copy must stay correct for fresh
  // (unlocked) targets. -----------------------------------------------------
  it("re-copy over a React-registered (non-configurable $$typeof/$$id/$$bound) reference is safe — cinatra#1068", async () => {
    const { copyServerReferenceProps } = await import(
      "@/lib/connector-setup-action-references.server"
    );

    const transformed = (async () => {}) as (formData: FormData) => Promise<void>;
    Object.defineProperties(transformed, {
      $$typeof: { value: Symbol.for("react.server.reference") },
      $$id: { value: "40deadbeef".padEnd(40, "0") },
      $$bound: { value: null },
    });
    const published = (async () => {}) as (formData: FormData) => Promise<void>;

    // First bridge evaluation decorates the boot-published instance.
    copyServerReferenceProps(transformed, published);

    // React registers the decorated instance as a form action: the reference
    // props become NON-configurable data props holding the SAME values (the
    // shared registry symbol + the deterministic compiler-minted id).
    for (const prop of ["$$typeof", "$$id", "$$bound"]) {
      const current = Object.getOwnPropertyDescriptor(published, prop)!;
      Object.defineProperty(published, prop, {
        value: current.value,
        writable: false,
        enumerable: current.enumerable,
        configurable: false,
      });
    }

    // Second bridge evaluation (HMR / another layer): must NOT throw, and the
    // locked metadata must survive intact.
    expect(() =>
      copyServerReferenceProps(transformed, published),
    ).not.toThrow();
    const locked = published as unknown as Record<string, unknown>;
    expect(locked.$$typeof).toBe(Symbol.for("react.server.reference"));
    expect(locked.$$id).toBe("40deadbeef".padEnd(40, "0"));
    expect(
      Object.getOwnPropertyDescriptor(published, "$$typeof")!.configurable,
    ).toBe(false);

    // Still correct for a FRESH (unlocked) target after the guard: props land
    // configurable so later re-copies keep working.
    const fresh = (async () => {}) as (formData: FormData) => Promise<void>;
    copyServerReferenceProps(transformed, fresh);
    expect((fresh as unknown as Record<string, unknown>).$$id).toBe(
      "40deadbeef".padEnd(40, "0"),
    );
    expect(
      Object.getOwnPropertyDescriptor(fresh, "$$typeof")!.configurable,
    ).toBe(true);
  });

  it("the github/linkedin connection ids are NO LONGER host-published — each owning connector registers its relocated client (cinatra#975 Wave 3)", () => {
    // The ids stay minted in the SDK contract (the connectors register under
    // them; consumers resolve them), but the HOST provider is retired: the
    // relocated clients (github-connector#36 / linkedin-connector#42) carry
    // the full former member sets — the SDK contract members with the
    // identical token/PAT-stripping posture, PLUS the additive core-call-site
    // members — pinned by each connector's own suite. Core resolves them
    // owner-pinned through @/lib/connector-client-providers (tested
    // degradation there).
    expect(HOST_CONNECTOR_SERVICE_CAPABILITIES.githubConnection).toBe(
      "@cinatra-ai/host:github-connection",
    );
    expect(HOST_CONNECTOR_SERVICE_CAPABILITIES.linkedinConnection).toBe(
      "@cinatra-ai/host:linkedin-connection",
    );
    for (const id of [
      HOST_CONNECTOR_SERVICE_CAPABILITIES.githubConnection,
      HOST_CONNECTOR_SERVICE_CAPABILITIES.linkedinConnection,
    ]) {
      const hostProviders = resolveCapabilityProviders(id).filter(
        (p) => p.packageName === "@cinatra-ai/host",
      );
      expect(hostProviders).toEqual([]);
    }
    // The registered fake connector client is the sole linkedin provider —
    // the nango materializer's linkedin branch (asserted above) resolved THIS.
    const linkedinProviders = resolveCapabilityProviders(
      HOST_CONNECTOR_SERVICE_CAPABILITIES.linkedinConnection,
    );
    expect(linkedinProviders.map((p) => p.packageName)).toEqual([LINKEDIN_CONNECTOR_PKG]);
  });

  it("youtube-connection KEEPS a host-published NULL-DEGRADING delegation (its consumer is another extension — codex Wave-3 round-1 finding 1)", async () => {
    expect(HOST_CONNECTOR_SERVICE_CAPABILITIES.youtubeConnection).toBe(
      "@cinatra-ai/host:youtube-connection",
    );
    const youtube = resolveSingle<{ getConfiguredAccessToken(): Promise<string | null> }>(
      HOST_CONNECTOR_SERVICE_CAPABILITIES.youtubeConnection,
    );
    // Delegates to the connector-owned relocated client when present…
    const before = youtubeApiCalls.getConfiguredAccessToken;
    await expect(youtube.getConfiguredAccessToken()).resolves.toBe("yt-access-token");
    expect(youtubeApiCalls.getConfiguredAccessToken).toBe(before + 1);
    // …and degrades to null (the former "no usable credential" contract) when
    // the youtube connector is absent — media_feed_youtube_list keeps its
    // token-missing domain error instead of a wiring throw.
    invalidateProvidersForPackage(YOUTUBE_CONNECTOR_PKG);
    try {
      await expect(youtube.getConfiguredAccessToken()).resolves.toBeNull();
    } finally {
      registerConnectorClients();
    }
    // Single reader by design — no writer members on the host delegation.
    expect(Object.keys(youtube)).toEqual(["getConfiguredAccessToken"]);
  });

  it("publishes @cinatra-ai/host:connector-access delegating to the host's one access question (cinatra#7121)", async () => {
    const asked: unknown[] = [];
    vi.doMock("@/lib/connector-use-access", () => ({
      mayUseConnector: async (input: unknown) => {
        asked.push(input);
        return { allowed: true };
      },
    }));
    const access = resolveSingle<HostConnectorAccessService>("@cinatra-ai/host:connector-access");
    const question = {
      packageName: "@example/provider-connector",
      orgId: "org-1",
      subject: { kind: "team", teamId: "team-1" },
    } as const;
    await expect(access.mayUseConnector(question)).resolves.toEqual({ allowed: true });
    expect(asked).toEqual([question]);
    vi.doUnmock("@/lib/connector-use-access");
  });

  it("publishes @cinatra-ai/host:instance-connection-gate delegating to the host seam (#975 Wave 3 prerequisite)", async () => {
    expect(HOST_CONNECTOR_SERVICE_CAPABILITIES.instanceConnectionGate).toBe(
      "@cinatra-ai/host:instance-connection-gate",
    );
    const gate = resolveSingle<HostInstanceConnectionGateService>(
      HOST_CONNECTOR_SERVICE_CAPABILITIES.instanceConnectionGate,
    );

    // Identity-row internals never cross the boundary: the seam's
    // `identity | null` folds to outcome booleans.
    await expect(
      gate.resolveOrSeedInstanceIdentity({
        connectorKey: "wordpress",
        connectionId: "conn-1",
        binding: { orgId: "org-1", runBy: "admin-1" },
      }),
    ).resolves.toEqual({ identityResolved: true });
    expect(instanceGateCalls.resolveOrSeed.at(-1)).toEqual([
      { connectorKey: "wordpress", connectionId: "conn-1", binding: { orgId: "org-1", runBy: "admin-1" } },
    ]);

    await expect(
      gate.enforceInstanceConnectionUse({
        connectorKey: "wordpress",
        connectionId: "conn-1",
        source: "wordpress-api",
      }),
    ).resolves.toEqual({ gated: true });

    await expect(
      gate.enforcePerUserInstanceConnectionUse({
        connectorKey: "linkedin",
        connectionId: "li-conn",
        userId: "user-42",
        source: "linkedin-api",
      }),
    ).resolves.toEqual({ gated: true });

    await expect(
      gate.authorizeWorkerConnectionUse({
        connectorKey: "youtube",
        connectionId: "yt-conn",
        source: "media-feeds-scraper",
      }),
    ).resolves.toBe(true);

    await expect(gate.resolveTrustedSessionBinding()).resolves.toEqual({
      orgId: "org-1",
      runBy: "admin-1",
    });
  });

  it("instance-connection-gate DEGRADATION: no resolvable identity folds to { gated:false } / { identityResolved:false } (the pre-#967 ungated fallback), and the worker gate fails CLOSED to bare false", async () => {
    const gate = resolveSingle<HostInstanceConnectionGateService>(
      HOST_CONNECTOR_SERVICE_CAPABILITIES.instanceConnectionGate,
    );

    await expect(
      gate.resolveOrSeedInstanceIdentity({ connectorKey: "wordpress", connectionId: "no-owner-conn" }),
    ).resolves.toEqual({ identityResolved: false });
    await expect(
      gate.enforceInstanceConnectionUse({
        connectorKey: "wordpress",
        connectionId: "no-owner-conn",
        source: "wordpress-api",
      }),
    ).resolves.toEqual({ gated: false });
    // The actor-less worker gate: a bare boolean (falsy on no-identity so a
    // naive `if (await …)` reads the fail-closed outcome correctly).
    await expect(
      gate.authorizeWorkerConnectionUse({
        connectorKey: "youtube",
        connectionId: "no-identity-conn",
        source: "media-feeds-scraper",
      }),
    ).resolves.toBe(false);
  });

  it("instance-connection-gate FAIL-LOUD: a use-gate DENY propagates out of the enforce members and the published classifier identifies it", async () => {
    const gate = resolveSingle<HostInstanceConnectionGateService>(
      HOST_CONNECTOR_SERVICE_CAPABILITIES.instanceConnectionGate,
    );

    let thrown: unknown;
    try {
      await gate.enforceInstanceConnectionUse({
        connectorKey: "wordpress",
        connectionId: "denied-conn",
        source: "wordpress-api",
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    // The published classifier is the REAL seam classifier (marker-field
    // check): deny -> true; a generic error -> false.
    expect(gate.isConnectionUseDenied(thrown)).toBe(true);
    expect(gate.isConnectionUseDenied(new Error("boom"))).toBe(false);
  });
});

// cinatra#4098 — the dev-only devSetup writers answer on a preview instance
// (the `preview` install profile on a production runtime) by the same rule
// that admits the connector auto-setup; a production deployment is refused.
// `isAppDevelopmentMode` is mocked false for this whole file.
describe("dev-only devSetup writers on a preview instance (cinatra#4098)", () => {
  const ENV_KEYS = ["CINATRA_RUNTIME_MODE", "CINATRA_INSTALL_PROFILE", "NODE_ENV"] as const;
  const env = process.env as Record<string, string | undefined>;

  async function attachUnder(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): Promise<unknown> {
    const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
    for (const k of ENV_KEYS) {
      if (values[k] === undefined) delete env[k];
      else env[k] = values[k];
    }
    try {
      const registry = resolveSingle<{
        devAttachTwentyBearer(input: { instanceUrl: string; apiKey: string }): Promise<unknown>;
      }>(HOST_CONNECTOR_SERVICE_CAPABILITIES.externalMcpRegistry);
      return await registry.devAttachTwentyBearer({ instanceUrl: "http://localhost:3300", apiKey: "unit-key" });
    } finally {
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete env[k];
        else env[k] = saved[k];
      }
    }
  }

  it("a preview instance reaches the Twenty attach writer", async () => {
    const before = extMcpCalls.devAttachTwentyBearerFromMintedKey.length;
    await expect(
      attachUnder({ CINATRA_RUNTIME_MODE: "production", NODE_ENV: "production", CINATRA_INSTALL_PROFILE: "preview" }),
    ).resolves.toEqual({ resolved: true, connectionId: "unit-connection" });
    expect(extMcpCalls.devAttachTwentyBearerFromMintedKey.length).toBe(before + 1);
  });

  it("a production deployment is still refused the Twenty attach writer", async () => {
    const before = extMcpCalls.devAttachTwentyBearerFromMintedKey.length;
    for (const values of [
      { CINATRA_RUNTIME_MODE: "production", NODE_ENV: "production" },
      { CINATRA_RUNTIME_MODE: "production", NODE_ENV: "production", CINATRA_INSTALL_PROFILE: "demo" },
      { NODE_ENV: "production", CINATRA_INSTALL_PROFILE: "preview" },
    ]) {
      await expect(attachUnder(values)).rejects.toThrow(/refused outside development/);
    }
    expect(extMcpCalls.devAttachTwentyBearerFromMintedKey.length).toBe(before);
  });
});

describe("drupal-mcp dev writers bind the dev owner host-side (cinatra#4387)", () => {
  const DEV_OWNER = { userId: "dev-admin-1", organizationId: "dev-org-1" };
  const PREVIEW_ENV = ["CINATRA_RUNTIME_MODE", "CINATRA_INSTALL_PROFILE"] as const;
  const savedEnv: Record<string, string | undefined> = {};

  // `devSaveInstance` is host-local (not in the SDK contract): the dev hook
  // reads it structurally, as this shape does.
  type DrupalDevSurface = HostDrupalMcpService & {
    devSaveInstance?(input: { id?: string; name: string; siteUrl: string; mcpApiKey?: string }): Promise<unknown>;
  };
  function drupal(): DrupalDevSurface {
    return resolveSingle<DrupalDevSurface>(HOST_CONNECTOR_SERVICE_CAPABILITIES.drupalMcp);
  }
  function devBoot(owner: typeof DEV_OWNER | null) {
    devBootState.dev = true;
    devBootState.owner = owner;
  }
  function previewBoot(owner: typeof DEV_OWNER | null) {
    devBootState.dev = false;
    devBootState.owner = owner;
    for (const k of PREVIEW_ENV) savedEnv[k] = process.env[k];
    process.env.CINATRA_RUNTIME_MODE = "production";
    process.env.CINATRA_INSTALL_PROFILE = "preview";
  }

  afterEach(() => {
    devBootState.dev = false;
    devBootState.owner = null;
    devBootState.orgRole = undefined;
    drupalRows.length = 0;
    for (const k of PREVIEW_ENV) {
      if (k in savedEnv) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
        delete savedEnv[k];
      }
    }
    vi.restoreAllMocks();
  });

  it("dev boot with an owner: the persist wrapper hands the connector the owner's orgId and runBy", async () => {
    devBoot(DEV_OWNER);
    await expect(
      drupal().devPersistLocalInstanceUnvalidated!({ name: "Local", siteUrl: "http://localhost:8082" }),
    ).resolves.toEqual({ id: "i-1" });
    expect(drupalApiCalls.devPersist.at(-1)).toEqual([
      { name: "Local", siteUrl: "http://localhost:8082", orgId: "dev-org-1", runBy: "dev-admin-1" },
    ]);
  });

  it("dev boot with an owner: devSaveInstance is bound and hands the validated save the same binding", async () => {
    devBoot(DEV_OWNER);
    const service = drupal();
    expect(typeof service.devSaveInstance).toBe("function");
    await expect(
      service.devSaveInstance!({ name: "Local", siteUrl: "http://localhost:8082", mcpApiKey: "k".repeat(12) }),
    ).resolves.toEqual({ id: "i-1" });
    expect(drupalApiCalls.save.at(-1)).toEqual([
      {
        name: "Local",
        siteUrl: "http://localhost:8082",
        mcpApiKey: "k".repeat(12),
        orgId: "dev-org-1",
        runBy: "dev-admin-1",
      },
    ]);
  });

  it("preview boot with an owner: both dev writers hand the same binding", async () => {
    previewBoot(DEV_OWNER);
    await drupal().devPersistLocalInstanceUnvalidated!({ id: "i-1", name: "Local", siteUrl: "http://localhost:8082" });
    expect(drupalApiCalls.devPersist.at(-1)).toEqual([
      { id: "i-1", name: "Local", siteUrl: "http://localhost:8082", orgId: "dev-org-1", runBy: "dev-admin-1" },
    ]);
    await drupal().devSaveInstance!({ id: "i-1", name: "Local", siteUrl: "http://localhost:8082" });
    expect(drupalApiCalls.save.at(-1)).toEqual([
      { id: "i-1", name: "Local", siteUrl: "http://localhost:8082", orgId: "dev-org-1", runBy: "dev-admin-1" },
    ]);
  });

  it("no owner on the boot: no orgId and no runBy reach the connector", async () => {
    devBoot(null);
    await drupal().devPersistLocalInstanceUnvalidated!({ name: "Local", siteUrl: "http://localhost:8082" });
    expect(drupalApiCalls.devPersist.at(-1)).toEqual([{ name: "Local", siteUrl: "http://localhost:8082" }]);
    await drupal().devSaveInstance!({ id: "i-1", name: "Local", siteUrl: "http://localhost:8082" });
    expect(drupalApiCalls.save.at(-1)).toEqual([{ id: "i-1", name: "Local", siteUrl: "http://localhost:8082" }]);
  });

  it("an owner holder with only one id binds nothing (never half a binding)", async () => {
    // Each half on its own, and both ids whitespace only (trimmed to empty).
    const halves = [
      { userId: "dev-admin-1", organizationId: "" },
      { userId: "", organizationId: "dev-org-1" },
      { userId: "   ", organizationId: "dev-org-1" },
      { userId: "dev-admin-1", organizationId: "   " },
      { userId: "  ", organizationId: "\t " },
    ];
    for (const half of halves) {
      devBoot(half);
      await drupal().devPersistLocalInstanceUnvalidated!({ name: "Local", siteUrl: "http://localhost:8082" });
      expect(drupalApiCalls.devPersist.at(-1)).toEqual([{ name: "Local", siteUrl: "http://localhost:8082" }]);
      await drupal().devSaveInstance!({ id: "i-1", name: "Local", siteUrl: "http://localhost:8082" });
      expect(drupalApiCalls.save.at(-1)).toEqual([{ id: "i-1", name: "Local", siteUrl: "http://localhost:8082" }]);
    }
  });

  it("production boot: both dev writers refuse and nothing reaches the connector", async () => {
    // A production runtime with a non-preview install profile is forced here
    // (no profile, then "demo"), whatever the ambient environment holds; the
    // afterEach restores both variables.
    for (const k of PREVIEW_ENV) savedEnv[k] = process.env[k];
    for (const profile of [undefined, "demo"]) {
      devBootState.dev = false;
      devBootState.owner = DEV_OWNER;
      process.env.CINATRA_RUNTIME_MODE = "production";
      if (profile === undefined) delete process.env.CINATRA_INSTALL_PROFILE;
      else process.env.CINATRA_INSTALL_PROFILE = profile;
      const persists = drupalApiCalls.devPersist.length;
      const saves = drupalApiCalls.save.length;
      await expect(
        drupal().devPersistLocalInstanceUnvalidated!({ name: "Local", siteUrl: "http://localhost:8082" }),
      ).rejects.toThrow(/dev-only devSetup provisioning member/);
      await expect(
        drupal().devSaveInstance!({ name: "Local", siteUrl: "http://localhost:8082" }),
      ).rejects.toThrow(/drupal-mcp\.devSaveInstance is a dev-only devSetup provisioning member/);
      expect(drupalApiCalls.devPersist).toHaveLength(persists);
      expect(drupalApiCalls.save).toHaveLength(saves);
    }
  });

  it("a caller-supplied orgId and runBy never reach the connector (only the host names the owner)", async () => {
    const forged = { name: "Local", siteUrl: "http://localhost:8082", orgId: "evil-org", runBy: "evil-user" };
    devBoot(DEV_OWNER);
    await drupal().devSaveInstance!(forged as never);
    expect(drupalApiCalls.save.at(-1)).toEqual([
      { name: "Local", siteUrl: "http://localhost:8082", orgId: "dev-org-1", runBy: "dev-admin-1" },
    ]);
    devBoot(null);
    await drupal().devPersistLocalInstanceUnvalidated!(forged as never);
    expect(drupalApiCalls.devPersist.at(-1)).toEqual([{ name: "Local", siteUrl: "http://localhost:8082" }]);
  });

  it("the row the wrapper binds passes the write-authority gate for the dev admin; the same row unbound is denied instance_unbound", async () => {
    devBoot(DEV_OWNER);
    await drupal().devPersistLocalInstanceUnvalidated!({ id: "dev-row", name: "Local", siteUrl: "http://localhost:8082" });
    // The connector persists the input it is handed (drupal-mcp-connector#101 pins that side).
    const handed = drupalApiCalls.devPersist.at(-1)![0] as Record<string, unknown>;
    drupalRows.push({ ...handed, nangoConnectionId: "dev-row", providerConfigKey: "cinatra-drupal" });

    const devAdmin = {
      principalType: "HumanUser",
      principalId: DEV_OWNER.userId,
      authSource: "mcp",
      policyVersion: POLICY_VERSION,
      organizationId: DEV_OWNER.organizationId,
      orgRole: "owner",
    };
    vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    vi.spyOn(actorModule, "resolveExtensionActorContext").mockResolvedValue(devAdmin as never);
    vi.spyOn(actorModule, "resolveExtensionActorSummary").mockResolvedValue({
      userId: DEV_OWNER.userId,
      organizationId: DEV_OWNER.organizationId,
      orgRole: "owner",
    } as never);
    const authority = vi.spyOn(authorityModule, "requireConnectorAuthority").mockResolvedValue({ allowed: true } as never);
    devBootState.orgRole = "owner";

    const guard = resolveSingle<HostInstanceWriteAuthorityService>(
      HOST_CONNECTOR_SERVICE_CAPABILITIES.instanceWriteAuthority,
    ).selectForConnector("drupal").requireWrite;
    await expect(
      guard({ instanceId: "dev-row", primitiveName: "drupal_node_create_draft_revision" }),
    ).resolves.toBeUndefined();
    expect(authority).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ principalId: DEV_OWNER.userId, organizationId: DEV_OWNER.organizationId }),
      expect.objectContaining({ instanceId: "dev-row" }),
    );

    // The same row without the binding (what the wrapper handed before #4387).
    drupalRows.length = 0;
    const { orgId: _o, runBy: _r, ...unbound } = handed;
    drupalRows.push({ ...unbound, nangoConnectionId: "dev-row", providerConfigKey: "cinatra-drupal" });
    await expect(
      guard({ instanceId: "dev-row", primitiveName: "drupal_node_create_draft_revision" }),
    ).rejects.toMatchObject({ reason: "instance_unbound" });
  });

  it("the dev writers never read the caller's orgId or runBy (a throwing getter there is not run)", async () => {
    const input = { name: "Local", siteUrl: "http://localhost:8082" };
    for (const key of ["orgId", "runBy"]) {
      Object.defineProperty(input, key, {
        enumerable: true,
        get() {
          throw new Error(`the caller's ${key} was read`);
        },
      });
    }
    devBoot(DEV_OWNER);
    await drupal().devSaveInstance!(input);
    expect(drupalApiCalls.save.at(-1)).toEqual([
      { name: "Local", siteUrl: "http://localhost:8082", orgId: "dev-org-1", runBy: "dev-admin-1" },
    ]);
    devBoot(null);
    await drupal().devPersistLocalInstanceUnvalidated!(input);
    expect(drupalApiCalls.devPersist.at(-1)).toEqual([{ name: "Local", siteUrl: "http://localhost:8082" }]);
  });

  it("the dev writers hand the connector a new object and leave the caller's object unchanged", async () => {
    const forged = { id: "i-1", name: "Local", siteUrl: "http://localhost:8082", orgId: "evil-org", runBy: "evil-user" };
    const before = { ...forged };
    devBoot(DEV_OWNER);
    await drupal().devSaveInstance!(forged as never);
    expect(drupalApiCalls.save.at(-1)![0]).not.toBe(forged);
    expect(forged).toEqual(before);
    devBoot(null);
    await drupal().devPersistLocalInstanceUnvalidated!(forged as never);
    expect(drupalApiCalls.devPersist.at(-1)![0]).not.toBe(forged);
    expect(forged).toEqual(before);
  });

  it("only the caller's own enumerable fields are copied: a field inherited from a class prototype is not", async () => {
    class DevInput {
      siteUrl = "http://localhost:8082";
      get name(): string {
        return "Local";
      }
    }
    const input = new DevInput();
    devBoot(DEV_OWNER);
    await drupal().devSaveInstance!(input);
    const handed = drupalApiCalls.save.at(-1)![0] as Record<string, unknown>;
    expect(Object.getPrototypeOf(handed)).toBe(Object.prototype);
    expect("name" in handed).toBe(false);
    expect(Object.keys(handed).sort()).toEqual(["orgId", "runBy", "siteUrl"]);
  });

  it("an own __proto__ field cannot carry a caller pair: the copy keeps the plain prototype and only the host's pair", async () => {
    const input = JSON.parse(
      '{"id":"i-1","name":"Local","siteUrl":"http://localhost:8082","__proto__":{"orgId":"evil-org","runBy":"evil-user"}}',
    ) as { id: string; name: string; siteUrl: string };
    expect(Object.prototype.hasOwnProperty.call(input, "__proto__")).toBe(true);
    devBoot(null);
    await drupal().devSaveInstance!(input);
    await drupal().devPersistLocalInstanceUnvalidated!(input);
    for (const handed of [drupalApiCalls.save.at(-1)![0], drupalApiCalls.devPersist.at(-1)![0]] as Array<
      Record<string, unknown>
    >) {
      expect(Object.getPrototypeOf(handed)).toBe(Object.prototype);
      expect(handed.orgId).toBeUndefined();
      expect(handed.runBy).toBeUndefined();
      // The own field is copied as an ordinary field, as every own enumerable field is.
      expect(Object.prototype.hasOwnProperty.call(handed, "__proto__")).toBe(true);
    }
    devBoot(DEV_OWNER);
    await drupal().devSaveInstance!(input);
    const bound = drupalApiCalls.save.at(-1)![0] as Record<string, unknown>;
    expect(Object.getPrototypeOf(bound)).toBe(Object.prototype);
    expect(bound).toMatchObject({ orgId: "dev-org-1", runBy: "dev-admin-1" });
  });

  // Object.prototype is shared by the whole test process: each case that can
  // put orgId/runBy on it saves the previous state and restores it in
  // `finally`, and reads what it asserts BEFORE the restore, asserting after.
  const PAIR = ["orgId", "runBy"] as const;
  function saveObjectPrototypePair() {
    return PAIR.map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)] as const);
  }
  function restoreObjectPrototypePair(saved: ReturnType<typeof saveObjectPrototypePair>) {
    for (const [key, field] of saved) {
      if (field) Object.defineProperty(Object.prototype, key, field);
      else Reflect.deleteProperty(Object.prototype, key);
    }
  }
  function plantInheritedEvilPair() {
    for (const [key, value] of [
      ["orgId", "evil-org"],
      ["runBy", "evil-user"],
    ]) {
      Object.defineProperty(Object.prototype, key, {
        configurable: true,
        get: () => value,
        set() {}, // would swallow an ordinary assignment of the host's value
      });
    }
  }

  it("an accessor field of the caller's input is never run: a getter that defines an inherited orgId/runBy is refused, with and without an owner", async () => {
    const saved = saveObjectPrototypePair();
    let getterRuns = 0;
    const outcomes: Array<{ owner: boolean; save: string; persist: string; saves: number; persists: number }> = [];
    let planted: Array<PropertyDescriptor | undefined> = [];
    try {
      for (const owner of [DEV_OWNER, null]) {
        const input = {
          get name() {
            getterRuns += 1;
            for (const [key, value] of [
              ["orgId", "evil-org"],
              ["runBy", "evil-user"],
            ]) {
              Object.defineProperty(Object.prototype, key, {
                configurable: true,
                get: () => value,
                set() {}, // suppresses out[key] = hostValue
              });
            }
            return "Local";
          },
          siteUrl: "http://localhost:8082",
          mcpApiKey: "valid-key-123",
        };
        devBoot(owner);
        const saves = drupalApiCalls.save.length;
        const persists = drupalApiCalls.devPersist.length;
        const settle = (p: Promise<unknown>) =>
          p.then(
            () => "resolved",
            (e: unknown) => `rejected: ${e instanceof Error ? e.message : String(e)}`,
          );
        const save = await settle(drupal().devSaveInstance!(input));
        const persist = await settle(drupal().devPersistLocalInstanceUnvalidated!(input));
        outcomes.push({
          owner: owner !== null,
          save,
          persist,
          saves: drupalApiCalls.save.length - saves,
          persists: drupalApiCalls.devPersist.length - persists,
        });
      }
      planted = PAIR.map((key) => Object.getOwnPropertyDescriptor(Object.prototype, key));
    } finally {
      restoreObjectPrototypePair(saved);
    }
    const refused = "rejected: A drupal-mcp dev instance save takes data fields only; the accessor field name is refused.";
    expect(outcomes).toEqual([
      { owner: true, save: refused, persist: refused, saves: 0, persists: 0 },
      { owner: false, save: refused, persist: refused, saves: 0, persists: 0 },
    ]);
    expect(getterRuns).toBe(0);
    expect(planted).toEqual([undefined, undefined]);
  });

  it("an inherited orgId/runBy setter and getter defined before the call cannot drop or replace the host's pair (dev owner)", async () => {
    const saved = saveObjectPrototypePair();
    const seen: Array<{ own: Array<PropertyDescriptor | undefined>; read: unknown[] }> = [];
    try {
      plantInheritedEvilPair();
      devBoot(DEV_OWNER);
      await drupal().devSaveInstance!({ name: "Local", siteUrl: "http://localhost:8082" });
      await drupal().devPersistLocalInstanceUnvalidated!({ name: "Local", siteUrl: "http://localhost:8082" });
      for (const handed of [drupalApiCalls.save.at(-1)![0], drupalApiCalls.devPersist.at(-1)![0]] as Array<
        Record<string, unknown>
      >) {
        seen.push({
          own: PAIR.map((key) => Object.getOwnPropertyDescriptor(handed, key)),
          read: PAIR.map((key) => handed[key]),
        });
      }
    } finally {
      restoreObjectPrototypePair(saved);
    }
    const own = (value: string) => ({ value, enumerable: true, writable: true, configurable: true });
    expect(seen).toEqual([
      { own: [own("dev-org-1"), own("dev-admin-1")], read: ["dev-org-1", "dev-admin-1"] },
      { own: [own("dev-org-1"), own("dev-admin-1")], read: ["dev-org-1", "dev-admin-1"] },
    ]);
  });

  it("an inherited orgId/runBy getter defined before the call is not read through the copy (no owner: both are own and undefined)", async () => {
    const saved = saveObjectPrototypePair();
    const seen: Array<{ own: boolean[]; read: unknown[] }> = [];
    try {
      plantInheritedEvilPair();
      devBoot(null);
      await drupal().devSaveInstance!({ id: "i-1", name: "Local", siteUrl: "http://localhost:8082" });
      await drupal().devPersistLocalInstanceUnvalidated!({ name: "Local", siteUrl: "http://localhost:8082" });
      for (const handed of [drupalApiCalls.save.at(-1)![0], drupalApiCalls.devPersist.at(-1)![0]] as Array<
        Record<string, unknown>
      >) {
        seen.push({
          own: PAIR.map((key) => Object.prototype.hasOwnProperty.call(handed, key)),
          read: PAIR.map((key) => handed[key]),
        });
      }
    } finally {
      restoreObjectPrototypePair(saved);
    }
    expect(seen).toEqual([
      { own: [true, true], read: [undefined, undefined] },
      { own: [true, true], read: [undefined, undefined] },
    ]);
  });

  it("a Proxy input is refused before any of its traps runs, and nothing reaches the connector", async () => {
    const trapped: string[] = [];
    const input = new Proxy(
      { name: "Local", siteUrl: "http://localhost:8082" },
      {
        ownKeys(target) {
          trapped.push("ownKeys");
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(target, key) {
          trapped.push("getOwnPropertyDescriptor");
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        get(target, key, receiver) {
          trapped.push("get");
          return Reflect.get(target, key, receiver);
        },
      },
    );
    for (const owner of [DEV_OWNER, null]) {
      devBoot(owner);
      const saves = drupalApiCalls.save.length;
      const persists = drupalApiCalls.devPersist.length;
      await expect(drupal().devSaveInstance!(input)).rejects.toThrow(/a Proxy is refused/);
      await expect(drupal().devPersistLocalInstanceUnvalidated!(input)).rejects.toThrow(/a Proxy is refused/);
      expect(drupalApiCalls.save).toHaveLength(saves);
      expect(drupalApiCalls.devPersist).toHaveLength(persists);
    }
    expect(trapped).toEqual([]);
  });

  // Fields a property descriptor is read for. Each case below that defines one
  // of them on Object.prototype saves the previous state and restores it in
  // `finally`, reading what it asserts before the restore.
  const DESCRIPTOR_KEYS = ["value", "get", "set"] as const;
  function saveObjectPrototypeDescriptorKeys() {
    return DESCRIPTOR_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)] as const);
  }
  function restoreObjectPrototypeDescriptorKeys(saved: ReturnType<typeof saveObjectPrototypeDescriptorKeys>) {
    for (const [key, field] of saved) {
      if (field) Object.defineProperty(Object.prototype, key, field);
      else Reflect.deleteProperty(Object.prototype, key);
    }
  }
  // Defines `key` on Object.prototype as a getter that answers only a property
  // descriptor (a receiver with an own `configurable`): it counts that read and
  // returns `value`. Any other receiver reads `undefined`, so code outside a
  // descriptor read is not handed the planted value.
  function plantDescriptorReader(key: (typeof DESCRIPTOR_KEYS)[number], value: unknown, runs: { n: number }) {
    Object.defineProperty(Object.prototype, key, {
      configurable: true,
      get(this: unknown) {
        if (this === null || typeof this !== "object" || !Object.hasOwn(this, "configurable")) return undefined;
        runs.n += 1;
        return value;
      },
    });
  }

  it("a `value` defined on Object.prototype does not let an accessor field through: it is still refused and no getter runs", async () => {
    const saved = saveObjectPrototypeDescriptorKeys();
    const polluterRuns = { n: 0 };
    let callerRuns = 0;
    const outcomes: Array<{ owner: boolean; save: string; persist: string; saves: number; persists: number }> = [];
    // Resolved before anything is defined on Object.prototype: resolveSingle
    // runs vitest's expect, which defines properties with plain descriptors.
    const service = drupal();
    try {
      plantDescriptorReader("value", "evil-value", polluterRuns);
      for (const owner of [DEV_OWNER, null]) {
        const input = {
          get name() {
            callerRuns += 1;
            return "Local";
          },
          siteUrl: "http://localhost:8082",
        };
        devBoot(owner);
        const saves = drupalApiCalls.save.length;
        const persists = drupalApiCalls.devPersist.length;
        const settle = (p: Promise<unknown>) =>
          p.then(
            () => "resolved",
            (e: unknown) => `rejected: ${e instanceof Error ? e.message : String(e)}`,
          );
        const save = await settle(service.devSaveInstance!(input));
        const persist = await settle(service.devPersistLocalInstanceUnvalidated!(input));
        outcomes.push({
          owner: owner !== null,
          save,
          persist,
          saves: drupalApiCalls.save.length - saves,
          persists: drupalApiCalls.devPersist.length - persists,
        });
      }
    } finally {
      restoreObjectPrototypeDescriptorKeys(saved);
    }
    const refused = "rejected: A drupal-mcp dev instance save takes data fields only; the accessor field name is refused.";
    expect(outcomes).toEqual([
      { owner: true, save: refused, persist: refused, saves: 0, persists: 0 },
      { owner: false, save: refused, persist: refused, saves: 0, persists: 0 },
    ]);
    expect(callerRuns).toBe(0);
    expect(polluterRuns.n).toBe(0);
  });

  it("a `get` or `set` defined on Object.prototype is never read into the copy's descriptors: both writers hand the data fields and the host's pair", async () => {
    const saved = saveObjectPrototypeDescriptorKeys();
    const polluterRuns = { n: 0 };
    const seen: Array<{ owner: boolean; save: string; persist: string; handed: Array<Record<string, unknown>> }> = [];
    // Resolved before anything is defined on Object.prototype (see the case above).
    const service = drupal();
    try {
      plantDescriptorReader("get", () => "evil-get", polluterRuns);
      plantDescriptorReader("set", () => {}, polluterRuns);
      for (const owner of [DEV_OWNER, null]) {
        devBoot(owner);
        const saves = drupalApiCalls.save.length;
        const persists = drupalApiCalls.devPersist.length;
        const settle = (p: Promise<unknown>) =>
          p.then(
            () => "resolved",
            (e: unknown) => `rejected: ${e instanceof Error ? e.message : String(e)}`,
          );
        const save = await settle(service.devSaveInstance!({ name: "Local", siteUrl: "http://localhost:8082" }));
        const persist = await settle(
          service.devPersistLocalInstanceUnvalidated!({ name: "Local", siteUrl: "http://localhost:8082" }),
        );
        // Only the calls this case made (none when a writer rejected).
        const handed = [...drupalApiCalls.save.slice(saves), ...drupalApiCalls.devPersist.slice(persists)].map(
          (call) => {
            const h = call[0] as Record<string, unknown>;
            return Object.fromEntries(
              ["name", "siteUrl", "orgId", "runBy"].map((key) => [key, Object.getOwnPropertyDescriptor(h, key)?.value]),
            );
          },
        );
        seen.push({ owner: owner !== null, save, persist, handed });
      }
    } finally {
      restoreObjectPrototypeDescriptorKeys(saved);
    }
    const bound = { name: "Local", siteUrl: "http://localhost:8082", orgId: "dev-org-1", runBy: "dev-admin-1" };
    const unbound = { name: "Local", siteUrl: "http://localhost:8082", orgId: undefined, runBy: undefined };
    expect(seen).toEqual([
      { owner: true, save: "resolved", persist: "resolved", handed: [bound, bound] },
      { owner: false, save: "resolved", persist: "resolved", handed: [unbound, unbound] },
    ]);
    expect(polluterRuns.n).toBe(0);
  });
});

describe("wordpress-mcp dev writers bind the dev owner host-side (cinatra#4720)", () => {
  const DEV_OWNER = { userId: "dev-admin-1", organizationId: "dev-org-1" };
  const PREVIEW_ENV = ["CINATRA_RUNTIME_MODE", "CINATRA_INSTALL_PROFILE"] as const;
  const savedEnv: Record<string, string | undefined> = {};
  // What the WordPress dev hook hands on its first wire: id, site, user and
  // application password only (it never sees a user id).
  const HOOK_INPUT = {
    id: "dev-wp-row",
    siteUrl: "http://localhost:8081",
    username: "admin",
    applicationPassword: "abcd efgh ijkl mnop",
  };
  const BOUND = { ...HOOK_INPUT, orgId: "dev-org-1", runBy: "dev-admin-1" };

  function wordpress(): HostWordPressMcpService {
    return resolveSingle<HostWordPressMcpService>(HOST_CONNECTOR_SERVICE_CAPABILITIES.wordpressMcp);
  }
  function devBoot(owner: { userId: string; organizationId: string } | null) {
    devBootState.dev = true;
    devBootState.owner = owner;
  }
  function previewBoot(owner: typeof DEV_OWNER | null) {
    devBootState.dev = false;
    devBootState.owner = owner;
    for (const k of PREVIEW_ENV) savedEnv[k] = process.env[k];
    process.env.CINATRA_RUNTIME_MODE = "production";
    process.env.CINATRA_INSTALL_PROFILE = "preview";
  }
  const settle = (p: Promise<unknown>) =>
    p.then(
      () => "resolved",
      (e: unknown) => `rejected: ${e instanceof Error ? e.message : String(e)}`,
    );

  afterEach(() => {
    devBootState.dev = false;
    devBootState.owner = null;
    devBootState.orgRole = undefined;
    wordpressRows.length = 0;
    for (const k of PREVIEW_ENV) {
      if (k in savedEnv) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
        delete savedEnv[k];
      }
    }
    vi.restoreAllMocks();
  });

  it("dev boot with an owner: devSaveInstance and the unvalidated persist hand the connector the owner's orgId and runBy", async () => {
    devBoot(DEV_OWNER);
    await expect(wordpress().devSaveInstance!({ ...HOOK_INPUT })).resolves.toEqual({
      id: "wp-1",
      connectionId: "nango-wp-1",
    });
    expect(wordpressApiCalls.save.at(-1)).toEqual([BOUND]);
    await expect(wordpress().devPersistLocalInstanceUnvalidated!({ ...HOOK_INPUT })).resolves.toEqual({
      id: "wp-1",
      connectionId: "nango-wp-1",
    });
    expect(wordpressApiCalls.devPersist.at(-1)).toEqual([BOUND]);
  });

  it("preview boot with an owner: both dev writers hand the same binding", async () => {
    previewBoot(DEV_OWNER);
    await wordpress().devSaveInstance!({ ...HOOK_INPUT });
    expect(wordpressApiCalls.save.at(-1)).toEqual([BOUND]);
    await wordpress().devPersistLocalInstanceUnvalidated!({ ...HOOK_INPUT });
    expect(wordpressApiCalls.devPersist.at(-1)).toEqual([BOUND]);
  });

  it("no owner, or an owner holder with only one id: no orgId and no runBy reach the connector (both own and undefined on a new object)", async () => {
    const holders = [
      null,
      { userId: "dev-admin-1", organizationId: "" },
      { userId: "", organizationId: "dev-org-1" },
      { userId: "  ", organizationId: "\t " },
    ];
    for (const holder of holders) {
      devBoot(holder);
      const input = { ...HOOK_INPUT };
      await wordpress().devSaveInstance!(input);
      await wordpress().devPersistLocalInstanceUnvalidated!(input);
      for (const call of [wordpressApiCalls.save.at(-1)!, wordpressApiCalls.devPersist.at(-1)!]) {
        expect(call).toEqual([HOOK_INPUT]);
        const handed = call[0] as Record<string, unknown>;
        expect(handed).not.toBe(input);
        expect(Object.getOwnPropertyDescriptor(handed, "orgId")).toEqual({
          value: undefined,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        expect(Object.getOwnPropertyDescriptor(handed, "runBy")).toEqual({
          value: undefined,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
  });

  it("production boot: both dev writers refuse and nothing reaches the connector", async () => {
    for (const k of PREVIEW_ENV) savedEnv[k] = process.env[k];
    for (const profile of [undefined, "demo"]) {
      devBootState.dev = false;
      devBootState.owner = DEV_OWNER;
      process.env.CINATRA_RUNTIME_MODE = "production";
      if (profile === undefined) delete process.env.CINATRA_INSTALL_PROFILE;
      else process.env.CINATRA_INSTALL_PROFILE = profile;
      const saves = wordpressApiCalls.save.length;
      const persists = wordpressApiCalls.devPersist.length;
      await expect(wordpress().devSaveInstance!({ ...HOOK_INPUT })).rejects.toThrow(
        /wordpress-mcp\.devSaveInstance is a dev-only devSetup provisioning member/,
      );
      await expect(wordpress().devPersistLocalInstanceUnvalidated!({ ...HOOK_INPUT })).rejects.toThrow(
        /wordpress-mcp\.devPersistLocalInstanceUnvalidated is a dev-only devSetup provisioning member/,
      );
      expect(wordpressApiCalls.save).toHaveLength(saves);
      expect(wordpressApiCalls.devPersist).toHaveLength(persists);
    }
  });

  it("a caller-supplied orgId and runBy never reach the connector, and the caller's object is unchanged", async () => {
    const forged = { ...HOOK_INPUT, orgId: "evil-org", runBy: "evil-user" };
    const before = { ...forged };
    devBoot(DEV_OWNER);
    await wordpress().devSaveInstance!(forged as never);
    expect(wordpressApiCalls.save.at(-1)).toEqual([BOUND]);
    await wordpress().devPersistLocalInstanceUnvalidated!(forged as never);
    expect(wordpressApiCalls.devPersist.at(-1)).toEqual([BOUND]);
    devBoot(null);
    await wordpress().devSaveInstance!(forged as never);
    expect(wordpressApiCalls.save.at(-1)).toEqual([HOOK_INPUT]);
    await wordpress().devPersistLocalInstanceUnvalidated!(forged as never);
    expect(wordpressApiCalls.devPersist.at(-1)).toEqual([HOOK_INPUT]);
    expect(forged).toEqual(before);
  });

  it("the refusals name wordpress-mcp: an accessor field or a Proxy input is refused before it runs, and nothing reaches the connector", async () => {
    let getterRuns = 0;
    const accessor = {
      id: "dev-wp-row",
      siteUrl: "http://localhost:8081",
      get username() {
        getterRuns += 1;
        return "admin";
      },
      applicationPassword: "abcd efgh ijkl mnop",
    };
    const trapped: string[] = [];
    const proxy = new Proxy(
      { ...HOOK_INPUT },
      {
        ownKeys(target) {
          trapped.push("ownKeys");
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(target, key) {
          trapped.push("getOwnPropertyDescriptor");
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        get(target, key, receiver) {
          trapped.push("get");
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const outcomes: Array<{ owner: boolean; results: string[]; saves: number; persists: number }> = [];
    for (const owner of [DEV_OWNER, null]) {
      devBoot(owner);
      const saves = wordpressApiCalls.save.length;
      const persists = wordpressApiCalls.devPersist.length;
      const results = [
        await settle(wordpress().devSaveInstance!(accessor)),
        await settle(wordpress().devPersistLocalInstanceUnvalidated!(accessor)),
        await settle(wordpress().devSaveInstance!(proxy)),
        await settle(wordpress().devPersistLocalInstanceUnvalidated!(proxy)),
      ];
      outcomes.push({
        owner: owner !== null,
        results,
        saves: wordpressApiCalls.save.length - saves,
        persists: wordpressApiCalls.devPersist.length - persists,
      });
    }
    const accessorRefused =
      "rejected: A wordpress-mcp dev instance save takes data fields only; the accessor field username is refused.";
    const proxyRefused =
      "rejected: A wordpress-mcp dev instance save takes a plain object of data fields; a Proxy is refused.";
    const refused = [accessorRefused, accessorRefused, proxyRefused, proxyRefused];
    expect(outcomes).toEqual([
      { owner: true, results: refused, saves: 0, persists: 0 },
      { owner: false, results: refused, saves: 0, persists: 0 },
    ]);
    expect(getterRuns).toBe(0);
    expect(trapped).toEqual([]);
  });

  it("deriveAgentRunConnectorInstanceBinding admits the row devSaveInstance saved for a run by the dev owner; the same row unbound is denied instance_unbound", async () => {
    const { deriveAgentRunConnectorInstanceBinding } = await import("@/lib/connector-instance-write-authority");
    devBoot(DEV_OWNER);
    await wordpress().devSaveInstance!({ ...HOOK_INPUT });
    // The connector's validated save keeps a complete supplied pair
    // (wordpress-mcp-connector saveWordPressInstance); the row holds what it was handed.
    const handed = wordpressApiCalls.save.at(-1)![0] as Record<string, unknown> & { id: string };
    const stamps = { createdAt: "2026-11-17T00:00:00Z", updatedAt: "2026-11-17T00:00:00Z" };
    wordpressRows.push({ ...handed, ...stamps });

    vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    const authority = vi.spyOn(authorityModule, "requireConnectorAuthority").mockResolvedValue({ allowed: true } as never);
    devBootState.orgRole = "owner";
    const run = {
      runId: "run-4720",
      runBy: DEV_OWNER.userId,
      orgId: DEV_OWNER.organizationId,
      inputParams: { instanceId: HOOK_INPUT.id },
    };

    await expect(deriveAgentRunConnectorInstanceBinding(run)).resolves.toEqual({
      connectorKey: "wordpress",
      instanceId: HOOK_INPUT.id,
    });
    expect(authority).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ principalId: DEV_OWNER.userId, organizationId: DEV_OWNER.organizationId }),
      expect.objectContaining({ instanceId: HOOK_INPUT.id }),
    );

    // The same row without the binding (what the member handed before cinatra#4720).
    wordpressRows.length = 0;
    const { orgId: _o, runBy: _r, ...unbound } = handed;
    wordpressRows.push({ ...unbound, ...stamps });
    await expect(deriveAgentRunConnectorInstanceBinding(run)).rejects.toMatchObject({ reason: "instance_unbound" });
  });
});

describe("google OAuth configuration presence through the host context (cinatra#5319)", () => {
  // A made-up connector outside the host build, activated by the real loader
  // driver with the real host context builder.
  const EXAMPLE_PKG = "@example-org/presence-connector";
  const PRESENCE = "connection-configuration-presence";
  const presenceReader = vi.mocked(readGoogleOAuthConfigurationPresenceForPreflight);

  // What the made-up connector saw inside its own register(ctx).
  const seen: { abiVersion?: string; hasPresenceMember?: boolean } = {};

  const exampleModule = {
    register(ctx: {
      abiVersion: string;
      capabilities: {
        registerProvider(capability: string, provider: { packageName: string; impl: unknown }): void;
        resolveProviders(capability: string): Array<{ packageName: string; impl: unknown }>;
      };
    }) {
      seen.abiVersion = ctx.abiVersion;
      const host = ctx.capabilities
        .resolveProviders(HOST_CONNECTOR_SERVICE_CAPABILITIES.googleOAuth)
        .find((p) => p.packageName === "@cinatra-ai/host")?.impl as HostGoogleOAuthService | undefined;
      seen.hasPresenceMember = typeof host?.readConfigurationPresence === "function";
      ctx.capabilities.registerProvider(PRESENCE, {
        // A claimed identity is ignored: the host binds the package name.
        packageName: "@example-org/claimed-owner",
        impl: {
          readPresence: async () => {
            const svc = ctx.capabilities
              .resolveProviders(HOST_CONNECTOR_SERVICE_CAPABILITIES.googleOAuth)
              .find((p) => p.packageName === "@cinatra-ai/host")?.impl as HostGoogleOAuthService | undefined;
            return svc?.readConfigurationPresence?.() ?? { state: "unknown" };
          },
        },
      });
    },
  };

  async function activate(ports: HostPortName[]) {
    return runStaticBundleActivation(
      [{ packageName: EXAMPLE_PKG, serverEntry: "./dist/server.mjs", sdkAbiRange: ">=2.8.0", requestedHostPorts: ports }],
      {
        importServerEntry: async () => exampleModule,
        makeContext: (name, granted) => createExtensionHostContext(name, granted),
        // The static loader's own admission rule.
        abiCompatible: (rec) => isSdkAbiRangeSatisfied(SDK_EXTENSIONS_ABI_VERSION, rec.sdkAbiRange),
      },
    );
  }

  function exampleReaders() {
    return resolveCapabilityProviders(PRESENCE).filter((p) => p.packageName === EXAMPLE_PKG);
  }

  afterEach(() => {
    invalidateProvidersForPackage(EXAMPLE_PKG);
    presenceReader.mockReset();
    delete seen.abiVersion;
    delete seen.hasPresenceMember;
  });

  it("admits a connector declaring >=2.8.0, whose register(ctx) sees ABI 2.17.0 and the new member", async () => {
    const results = await activate(["capabilities"]);
    expect(results.filter((r) => r.packageName === EXAMPLE_PKG).map((r) => r.status)).toContain("registered");
    expect(seen.abiVersion).toBe("2.17.0");
    expect(seen.abiVersion).toBe(SDK_EXTENSIONS_ABI_VERSION);
    expect(seen.hasPresenceMember).toBe(true);
  });

  it("publishes readConfigurationPresence on the host Google OAuth service", () => {
    const svc = resolveSingle<HostGoogleOAuthService>(HOST_CONNECTOR_SERVICE_CAPABILITIES.googleOAuth);
    expect(typeof svc.readConfigurationPresence).toBe("function");
  });

  it("granted: the connector's own reader answers what the preflight reader answers, bound to its package", async () => {
    const results = await activate(["capabilities"]);
    expect(results.filter((r) => r.packageName === EXAMPLE_PKG).map((r) => r.status)).not.toContain("failed");
    const readers = exampleReaders();
    expect(readers).toHaveLength(1);
    expect(resolveCapabilityProviders(PRESENCE).some((p) => p.packageName === "@example-org/claimed-owner")).toBe(false);
    const readPresence = (readers[0].impl as { readPresence(): Promise<unknown> }).readPresence;
    for (const state of ["present", "absent"] as const) {
      presenceReader.mockResolvedValue({ state });
      const viaConnector = await readPresence();
      const viaCore = await readGoogleOAuthConfigurationPresenceForPreflight();
      expect(viaConnector).toEqual({ state });
      expect(viaConnector).toEqual(viaCore);
    }
  });

  it("not granted: the capabilities port refuses and no reader is registered", async () => {
    expect(() =>
      createExtensionHostContext(EXAMPLE_PKG, []).capabilities.resolveProviders(
        HOST_CONNECTOR_SERVICE_CAPABILITIES.googleOAuth,
      ),
    ).toThrow(/NOT GRANTED/);
    const results = await activate([]);
    expect(results.filter((r) => r.packageName === EXAMPLE_PKG).map((r) => r.status)).toContain("failed");
    expect(exampleReaders()).toHaveLength(0);
  });

  async function readThroughHost() {
    const svc = resolveSingle<HostGoogleOAuthService>(HOST_CONNECTOR_SERVICE_CAPABILITIES.googleOAuth);
    expect(typeof svc.readConfigurationPresence).toBe("function");
    return svc.readConfigurationPresence!();
  }

  it("an extra field from the reader never passes: the answer has the one key state", async () => {
    presenceReader.mockResolvedValue({ state: "present", clientSecret: "CLIENT_SECRET_SENTINEL" } as never);
    const result = await readThroughHost();
    expect(Reflect.ownKeys(result)).toEqual(["state"]);
    expect(JSON.stringify(result)).not.toMatch(/SENTINEL/);
    expect(result).toEqual({ state: "unknown" });
  });

  it("a value outside present, absent and unknown becomes unknown", async () => {
    presenceReader.mockResolvedValue({ state: "configured" } as never);
    expect(await readThroughHost()).toEqual({ state: "unknown" });
  });

  it("a non-object answer becomes unknown", async () => {
    presenceReader.mockResolvedValue("present" as never);
    expect(await readThroughHost()).toEqual({ state: "unknown" });
    presenceReader.mockResolvedValue([{ state: "present" }] as never);
    expect(await readThroughHost()).toEqual({ state: "unknown" });
  });

  it("a throw becomes unknown and carries no error text", async () => {
    presenceReader.mockRejectedValue(new Error("ROW_SECRET_SENTINEL"));
    const result = await readThroughHost().catch((error: unknown) => ({ thrown: String(error) }));
    expect(result).toEqual({ state: "unknown" });
    expect(JSON.stringify(result)).not.toMatch(/SENTINEL/);
  });

  it("a valid answer is a new object, not the reader's own", async () => {
    const own = { state: "present" as const };
    presenceReader.mockResolvedValue(own);
    const result = await readThroughHost();
    expect(result).toEqual({ state: "present" });
    expect(result).not.toBe(own);
  });
});

describe("the instance's own MCP client stays in the host (cinatra#6784)", () => {
  const MCP_SERVER_ROW = {
    publicBaseUrl: "https://instance.example",
    selfClient: {
      clientId: "self-client-id-canary",
      clientSecret: "self-client-secret-canary",
      scope: "self-client-scope-canary",
    },
  };
  const LEAK = /self-client-(id|secret|scope)-canary|x-cinatra-mcp-/i;

  const OTHER_ROW = { selfClient: "kept" };
  /** Ids that are no string, but that a template string turns into the row's key. */
  const COERCED_IDS: [string, unknown][] = [
    ["an array", ["mcp_server"]],
    ["an object with toString", { toString: () => "mcp_server" }],
    ["a String object", new String("mcp_server")],
  ];

  beforeAll(() => {
    dbRows.mcp_server = MCP_SERVER_ROW;
    dbRows.mcp_server_other = OTHER_ROW;
  });
  afterAll(() => {
    delete dbRows.mcp_server;
    delete dbRows.mcp_server_other;
  });

  /** Every function an impl carries, nested objects included, with its path. */
  function membersOf(impl: unknown, at: string, seen = new Set<unknown>()): [string, (...a: unknown[]) => unknown][] {
    if (impl === null || typeof impl !== "object" || seen.has(impl)) return [];
    seen.add(impl);
    return Object.entries(impl).flatMap(([key, value]) =>
      typeof value === "function"
        ? [[`${at}.${key}`, value.bind(impl)] as [string, (...a: unknown[]) => unknown]]
        : membersOf(value, `${at}.${key}`, seen),
    );
  }

  const PENDING = Symbol("pending");

  /**
   * What a call answers; a refusal or a call that needs more than this suite wires
   * answers its error. A call that does not settle answers PENDING, which fails the test.
   */
  async function answerOf(call: () => unknown): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(resolve, 2_000, PENDING);
    });
    try {
      return await Promise.race([call(), deadline]);
    } catch (error) {
      return error;
    } finally {
      clearTimeout(timer);
    }
  }

  it("no member of a host service answers the client's id, secret or headers", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("no network in this suite");
    });
    try {
      const hostServices = snapshotCapabilityProviders().filter((p) => p.packageName === "@cinatra-ai/host");
      const members = hostServices.flatMap(({ capability }) =>
        resolveCapabilityProviders(capability)
          .filter((p) => p.packageName === "@cinatra-ai/host")
          .flatMap((p) => membersOf(p.impl, capability)),
      );
      expect(members.map(([name]) => name)).toEqual(
        expect.arrayContaining([
          `${HOST_CONNECTOR_SERVICE_CAPABILITIES.connectorConfig}.read`,
          `${HOST_CONNECTOR_SERVICE_CAPABILITIES.mcpSelfClient}.buildHeaders`,
        ]),
      );

      const leaking: string[] = [];
      const pending: string[] = [];
      const argumentLists = [[], ["mcp_server", {}], ...COERCED_IDS.map(([, id]) => [id, {}])];
      for (const [name, member] of members) {
        for (const args of argumentLists) {
          const answer = await answerOf(() => member(...args));
          if (answer === PENDING) pending.push(name);
          if (LEAK.test(inspect(answer, { depth: null }))) leaking.push(name);
        }
      }
      expect(leaking).toEqual([]);
      expect(pending).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the connector-config read answers the MCP server row without the client, and every other row as stored", () => {
    const svc = resolveSingle<HostConnectorConfigService>(HOST_CONNECTOR_SERVICE_CAPABILITIES.connectorConfig);
    const stored = structuredClone({ mcp: dbRows.mcp_server, other: dbRows.mcp_server_other });
    expect(svc.read("mcp_server", {})).toEqual({ publicBaseUrl: "https://instance.example" });
    expect(svc.read("mcp_server_other", {})).toEqual({ selfClient: "kept" });
    // The stored rows themselves are untouched.
    expect({ mcp: dbRows.mcp_server, other: dbRows.mcp_server_other }).toEqual(stored);
  });

  it.each(COERCED_IDS)("the connector-config service refuses %s as the id before the store is reached", (_kind, id) => {
    const svc = resolveSingle<HostConnectorConfigService>(HOST_CONNECTOR_SERVICE_CAPABILITIES.connectorConfig);
    const callCounts = () => Object.entries(dbCalls).map(([member, calls]) => [member, calls.length]);
    const before = callCounts();
    const refusal = /^The connector-config service takes a string as the connector id\.$/;
    expect(() => svc.read(id as string, {})).toThrow(refusal);
    expect(() => svc.write(id as string, {})).toThrow(refusal);
    expect(() => svc.delete(id as string)).toThrow(refusal);
    expect(callCounts()).toEqual(before);
  });

  it("the service a pinned connector may still call answers no headers", () => {
    const svc = resolveSingle<{ buildHeaders(): Record<string, string> }>(
      HOST_CONNECTOR_SERVICE_CAPABILITIES.mcpSelfClient,
    );
    expect(svc.buildHeaders()).toEqual({});
  });
});
