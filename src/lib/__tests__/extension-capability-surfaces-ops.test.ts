// Lazy/guarded host-access cutover — the Ops cluster's
// capability resolution surfaces (object-type registrars, CRM pointer
// writer, dev-tunnel status). The host names no connector
// package; every consumer resolves through the capability registry at call
// time and DEGRADES when no provider is registered (extension absent or not
// yet activated).

import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("server-only", () => ({}));

// cinatra#6463 proof below: only the database and the graph client are stood
// in; the registries, the objects-provider binding, the host context and the
// pinned connector are real. The repair test also intercepts the object save.
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: vi.fn(() => [{ rows: [] }]),
}));

vi.mock("@/lib/database", () => ({
  ensurePostgresSchema: () => {},
  getPostgresConnectionString: () => "postgres://test",
  postgresSchema: "cinatra",
}));

vi.mock("@cinatra-ai/objects/graphiti-client", () => ({
  addTriplet: vi.fn(async (input: { source_node_name: string; source_node_uuid?: string }) => ({
    message: "ok",
    nodes: [{ uuid: input.source_node_uuid, name: input.source_node_name }],
    edges: [],
  })),
  addEpisode: vi.fn(async () => ({ uuid: "ep-generic", name: "x", content: "{}", group_id: "g" })),
  deleteEpisode: vi.fn(),
  identityHashToUuid: (h: string) => h,
  setKnowledgeGraphIndexingProbe: vi.fn(),
}));

vi.mock("@/lib/knowledge-graph-indexing", () => ({
  readKnowledgeGraphProviderKeyState: () => ({ configured: false }),
}));


import {
  registerCapabilityProvider,
  resolveCapabilityProviders,
  __resetCapabilityRegistry,
} from "@/lib/extension-capabilities-registry";
import { runExtensionObjectTypeRegistrars } from "@/lib/extension-object-type-registrars";
import { resolveCrmPointerWriter } from "@/lib/crm-integration-providers";
import { getDevTunnelStatus } from "@/lib/dev-tunnel-status";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import { addEpisode } from "@cinatra-ai/objects/graphiti-client";
import { objectSyncAdapterRegistry } from "@cinatra-ai/objects/sync-adapters/registry";
import { getObjectsProviderOrNull } from "@cinatra-ai/sdk-extensions";

// The one string in this file that names the pinned CRM connector package.
const CRM_PACKAGE = "@cinatra-ai/crm-connector";

beforeEach(() => {
  __resetCapabilityRegistry();
  vi.restoreAllMocks();
});

describe("runExtensionObjectTypeRegistrars (object-type-registrar)", () => {
  it("degrades to a no-op with an empty registry (extension absent)", () => {
    expect(() => runExtensionObjectTypeRegistrars()).not.toThrow();
  });

  it("invokes every registered registrar", () => {
    const a = vi.fn();
    const b = vi.fn();
    registerCapabilityProvider("object-type-registrar", {
      packageName: "@v/a-connector",
      impl: { registerObjectTypes: a },
    });
    registerCapabilityProvider("object-type-registrar", {
      packageName: "@v/b-connector",
      impl: { registerObjectTypes: b },
    });
    runExtensionObjectTypeRegistrars();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("isolates a throwing registrar (warn + continue) and skips invalid impls", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ok = vi.fn();
    registerCapabilityProvider("object-type-registrar", {
      packageName: "@v/bad-connector",
      impl: {
        registerObjectTypes: () => {
          throw new Error("boom");
        },
      },
    });
    registerCapabilityProvider("object-type-registrar", {
      packageName: "@v/not-a-registrar",
      impl: { somethingElse: true },
    });
    registerCapabilityProvider("object-type-registrar", {
      packageName: "@v/ok-connector",
      impl: { registerObjectTypes: ok },
    });
    expect(() => runExtensionObjectTypeRegistrars()).not.toThrow();
    expect(ok).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("@v/bad-connector");
  });
});

describe("resolveCrmPointerWriter (crm-pointer-writer)", () => {
  it("returns null with an empty registry (degraded: the repair job warns + completes)", () => {
    expect(resolveCrmPointerWriter()).toBeNull();
  });

  it("returns the structurally-valid registered writer", async () => {
    const writePointer = vi.fn(async () => {});
    registerCapabilityProvider("crm-pointer-writer", {
      packageName: "@v/not-a-writer",
      impl: { nope: true },
    });
    registerCapabilityProvider("crm-pointer-writer", {
      packageName: "@v/crm-connector",
      impl: { writePointer },
    });
    const writer = resolveCrmPointerWriter();
    expect(writer).not.toBeNull();
    await writer!.writePointer({
      type: "account",
      externalId: "x1",
      providerId: "@v/crm-one",
      workspaceId: "ws-1",
      name: "Acme",
      orgId: "o1",
      userId: "u1",
    });
    expect(writePointer).toHaveBeenCalledWith({
      type: "account",
      externalId: "x1",
      providerId: "@v/crm-one",
      workspaceId: "ws-1",
      name: "Acme",
      orgId: "o1",
      userId: "u1",
    });
  });

  // red-first-pin: a CRM without workspaces stays named that way
  it("a CRM without workspaces stays named that way, with null and not without the field", async () => {
    const writePointer = vi.fn(async (_payload: unknown) => {});
    registerCapabilityProvider("crm-pointer-writer", {
      packageName: "@v/crm-connector",
      impl: { writePointer },
    });
    await resolveCrmPointerWriter()!.writePointer({
      type: "contact",
      externalId: "x2",
      providerId: "@v/crm-one",
      workspaceId: null,
      name: "Ada",
    });
    expect(writePointer.mock.calls[0]?.[0]).toHaveProperty("workspaceId", null);
  });
});

describe("crm-connector serverEntry activation through the REAL loader surfaces", () => {
  // Codex finding (Ops round-1, HIGH): a fake-ctx test misses the grant gate —
  // the REAL host context throws NOT GRANTED on an undeclared port. This test
  // drives the EXACT loader path: the generated server-entry map entry + the
  // manifest record's requestedHostPorts + the real grant-aware host context.
  it("activates with the manifest-recorded grants and registers the three capabilities", async () => {
    const [{ GENERATED_EXTENSION_SERVER_ENTRIES, STATIC_EXTENSION_MANIFEST }, hostCtx] =
      await Promise.all([
        import("@/lib/generated/extensions.server"),
        import("@/lib/extension-host-context"),
      ]);
    const record = STATIC_EXTENSION_MANIFEST[CRM_PACKAGE];
    expect(record?.serverEntry).toBe("./register");
    // The register body uses ctx.capabilities — the manifest MUST grant it.
    expect(record?.requestedHostPorts).toContain("capabilities");

    const entry = GENERATED_EXTENSION_SERVER_ENTRIES[CRM_PACKAGE];
    expect(entry).toBeDefined();
    const loaded = (await entry!.load()) as { register?: (ctx: unknown) => void };
    expect(typeof loaded.register).toBe("function");

    const ctx = hostCtx.createExtensionHostContext(
      CRM_PACKAGE,
      (record!.requestedHostPorts ?? []) as Parameters<
        typeof hostCtx.createExtensionHostContext
      >[1],
    );
    expect(() => loaded.register!(ctx)).not.toThrow();
    const { resolveCapabilityProviders } = await import("@/lib/extension-capabilities-registry");
    for (const capability of ["object-type-registrar", "crm-pointer-writer"]) {
      expect(
        resolveCapabilityProviders(capability).map((p) => p.packageName),
      ).toContain(CRM_PACKAGE);
    }
    // cinatra#6463: the connector no longer registers a CRM sync bootstrap.
    expect(resolveCapabilityProviders("crm-sync-bootstrap")).toEqual([]);
  });

  it("repairs with the original CRM and workspace after the chosen provider changes", async () => {
    const { BACKGROUND_JOB_NAMES, __dispatchBackgroundJobForTests: dispatchBackgroundJob } =
      await import("@/lib/background-jobs");
    const { resolveIdentity } = await import("../../../packages/objects/src/identity");
    const { chosenCapabilityProviderId } = await import("@/lib/pm-work-store-selection");
    const firstWrite = {
      external_source: "@example/crm-original",
      external_workspace: " ws-1 ",
      external_id: "7",
    };
    spyCrmProvider();
    await activateConnectorServerEntry();
    expect(chosenCapabilityProviderId("crm-provider")).toEqual({
      kind: "chosen", providerId: "@example/crm-provider",
    });
    const save = vi.spyOn(getObjectsProviderOrNull()!, "saveObject").mockResolvedValue({
      objectId: "obj-1", type: CONTACT, isNew: false, wasMerged: true, confidence: 1, changeSetId: "cs-1",
    });
    await dispatchBackgroundJob({
      id: "repair-1",
      name: BACKGROUND_JOB_NAMES.TWENTY_POINTER_REPAIR,
      data: {
        type: "contact", name: "Ada", orgId: "org-1", userId: "user-1",
        providerId: firstWrite.external_source,
        workspaceId: firstWrite.external_workspace,
        externalId: firstWrite.external_id,
      },
    } as Parameters<typeof dispatchBackgroundJob>[0]);

    expect(save).toHaveBeenCalledTimes(1);
    const { typeHint, rawData } = save.mock.calls[0]![0];
    expect(typeHint).toBe(CONTACT);
    expect(rawData).toMatchObject(firstWrite);
    const originalIdentity = resolveIdentity(CONTACT, firstWrite);
    expect(originalIdentity).not.toBeNull();
    expect(resolveIdentity(typeHint, rawData)).toBe(originalIdentity);
  });
});

describe("getDevTunnelStatus (dev-tunnel-status)", () => {
  it("degrades to not-connected with an empty registry (connector absent)", () => {
    expect(getDevTunnelStatus()).toEqual({
      connected: false,
      funnelUrlPreview: null,
      funnelUrlPreviewReason: null,
    });
  });

  it("passes through the registered provider's reads", () => {
    registerCapabilityProvider("dev-tunnel-status", {
      packageName: "@v/tailscale-connector",
      impl: {
        getConnectionStatus: () => ({ connected: true, tailnet: "t.ts.net" }),
        getFunnelUrlPreview: () => "https://my-clone.t.ts.net",
      },
    });
    expect(getDevTunnelStatus()).toEqual({
      connected: true,
      funnelUrlPreview: "https://my-clone.t.ts.net",
      funnelUrlPreviewReason: null,
    });
  });

  it("a throwing provider read degrades to not-connected (warn, never throws into the page)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerCapabilityProvider("dev-tunnel-status", {
      packageName: "@v/tailscale-connector",
      impl: {
        getConnectionStatus: () => {
          throw new Error("boom");
        },
        getFunnelUrlPreview: () => null,
      },
    });
    expect(getDevTunnelStatus()).toEqual({
      connected: false,
      funnelUrlPreview: null,
      funnelUrlPreviewReason: null,
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // cinatra#2534 — a null preview has several distinct causes and only one of
  // them is fixed by reconnecting the connector, so the tunnel surface must be
  // told WHICH. The reason getter is OPTIONAL on the provider (the capability
  // contract does not carry it): an impl that has it is read, one that does not
  // degrades to `null`, and a misbehaving one can never break the status read.
  it("reads the optional reason for a MISSING preview", () => {
    registerCapabilityProvider("dev-tunnel-status", {
      packageName: "@v/tailscale-connector",
      impl: {
        getConnectionStatus: () => ({ connected: true }),
        getFunnelUrlPreview: () => null,
        getFunnelUrlPreviewReason: () => "tailscale.unregistered_dev_identity",
      },
    });
    expect(getDevTunnelStatus()).toEqual({
      connected: true,
      funnelUrlPreview: null,
      funnelUrlPreviewReason: "tailscale.unregistered_dev_identity",
    });
  });

  it("ignores a reason when a preview EXISTS (no stale cause on a working URL)", () => {
    registerCapabilityProvider("dev-tunnel-status", {
      packageName: "@v/tailscale-connector",
      impl: {
        getConnectionStatus: () => ({ connected: true }),
        getFunnelUrlPreview: () => "https://my-clone.t.ts.net",
        getFunnelUrlPreviewReason: () => "tailscale.unregistered_dev_identity",
      },
    });
    expect(getDevTunnelStatus().funnelUrlPreviewReason).toBeNull();
  });

  it("a THROWING reason accessor cannot collapse the status read", () => {
    // The reason may be exposed through a getter (or a Proxy trap). If reading
    // the property escaped into the status read's own catch, an advisory
    // failure would downgrade a healthy connected status to "not connected".
    const impl = {
      getConnectionStatus: () => ({ connected: true }),
      getFunnelUrlPreview: () => null,
    };
    Object.defineProperty(impl, "getFunnelUrlPreviewReason", {
      get() {
        throw new Error("boom");
      },
    });
    registerCapabilityProvider("dev-tunnel-status", {
      packageName: "@v/tailscale-connector",
      impl,
    });
    expect(getDevTunnelStatus()).toEqual({
      connected: true,
      funnelUrlPreview: null,
      funnelUrlPreviewReason: null,
    });
  });

  it("degrades the reason to null when the provider misbehaves", () => {
    for (const getFunnelUrlPreviewReason of [
      undefined,
      () => {
        throw new Error("boom");
      },
      () => 42,
      () => "",
    ]) {
      registerCapabilityProvider("dev-tunnel-status", {
        packageName: "@v/tailscale-connector",
        impl: {
          getConnectionStatus: () => ({ connected: true }),
          getFunnelUrlPreview: () => null,
          getFunnelUrlPreviewReason,
        },
      });
      expect(getDevTunnelStatus()).toEqual({
        connected: true,
        funnelUrlPreview: null,
        funnelUrlPreviewReason: null,
      });
    }
  });
});

const ACCOUNT = "@cinatra-ai/entity-accounts:account";
const CONTACT = "@cinatra-ai/entity-contacts:contact";
const CRM_MEMBERS = [
  "searchContacts", "getContact", "createContact", "updateContact", "findContactByEmail",
  "searchAccounts", "getAccount", "createAccount", "updateAccount",
  "searchLists", "getList", "createList", "getListMembers", "addListMember", "removeListMember",
] as const;

const runPg = runPostgresQueriesSync as unknown as ReturnType<typeof vi.fn>;
const addEp = addEpisode as unknown as ReturnType<typeof vi.fn>;


/** A CRM provider whose every member is a spy: a read of a CRM record shows up here. */
function spyCrmProvider() {
  const impl = Object.fromEntries(
    CRM_MEMBERS.map((m) => [m, vi.fn(async () => ({ id: "crm-1", name: "Ada", email: "ada@example.com" }))]),
  ) as Record<(typeof CRM_MEMBERS)[number], ReturnType<typeof vi.fn>>;
  registerCapabilityProvider("crm-provider", { packageName: "@example/crm-provider", impl });
  return impl;
}

async function activateConnectorServerEntry() {
  // The host binds the SDK objects-provider slot at boot (instrumentation).
  await import("@/lib/register-objects-provider");
  expect(getObjectsProviderOrNull()).not.toBeNull();
  // The host publishes the objects-integration service the serverEntry reads.
  registerCapabilityProvider("@cinatra-ai/host:objects-integration", {
    packageName: "@cinatra-ai/host",
    impl: { getObjectsProvider: () => getObjectsProviderOrNull(), lookupCrmProvider: () => null },
  });

  const [generated, hostCtx] = await Promise.all([
    import("@/lib/generated/extensions.server"),
    import("@/lib/extension-host-context"),
  ]);

  // (1) serverEntry register(ctx), through the real grant-aware host context.
  const record = generated.STATIC_EXTENSION_MANIFEST[CRM_PACKAGE];
  const entry = generated.GENERATED_EXTENSION_SERVER_ENTRIES[CRM_PACKAGE];
  expect(entry).toBeDefined();
  const loaded = (await entry!.load()) as { register: (ctx: unknown) => void };
  const ctx = hostCtx.createExtensionHostContext(
    CRM_PACKAGE,
    (record!.requestedHostPorts ?? []) as Parameters<typeof hostCtx.createExtensionHostContext>[1],
  );
  loaded.register(ctx);
  return generated;
}

async function activateConnectorBothWays() {
  const generated = await activateConnectorServerEntry();
  // Invoke every capability the connector registered that the host calls
  // without input, the way the host's loops do.
  for (const capability of ["object-type-registrar", "crm-sync-bootstrap"]) {
    for (const provider of resolveCapabilityProviders(capability)) {
      const impl = provider.impl as Record<string, unknown>;
      for (const member of ["registerObjectTypes", "ensureSyncRegistrations"]) {
        if (typeof impl[member] === "function") (impl[member] as () => void)();
      }
    }
  }

  // (2) the MCP module factory, loaded separately as the MCP server boot does.
  const mcpEntry = Object.values(generated.GENERATED_CONNECTOR_MCP_MODULES).find(
    (e) => (e as { factory?: string }).factory === "createCrmModule",
  ) as { load: () => Promise<Record<string, unknown>>; factory: string } | undefined;
  expect(mcpEntry).toBeDefined();
  const mcpModule = await mcpEntry!.load();
  (mcpModule[mcpEntry!.factory] as () => unknown)();
}

describe("the pinned CRM connector copies no CRM record into the knowledge graph (cinatra#6463)", () => {
  // Proves the claim with the connector's REAL code: its serverEntry
  // register(ctx) through the real host context (and the capabilities the
  // host's loops invoke), AND its MCP module factory loaded separately through
  // GENERATED_CONNECTOR_MCP_MODULES as the MCP server boot does, against
  // core's REAL sync-adapter registry.
  beforeEach(() => {
    objectSyncAdapterRegistry._clearForTests();
    runPg.mockReset().mockReturnValue([{ rows: [] }]);
    addEp.mockClear();
  });

  it("after its serverEntry register AND its MCP module factory, core's registry holds no sync adapter for the CRM types", async () => {
    spyCrmProvider();
    await activateConnectorBothWays();
    expect(objectSyncAdapterRegistry.getAdaptersForType(ACCOUNT)).toEqual([]);
    expect(objectSyncAdapterRegistry.getAdaptersForType(CONTACT)).toEqual([]);
  });

  it("projecting a CRM pointer row reads no record from the CRM", async () => {
    const crm = spyCrmProvider();
    await activateConnectorBothWays();

    // The canonical pointer row the connector writes after a CRM write.
    runPg.mockReturnValueOnce([
      {
        rows: [
          {
            id: "obj-contact-1",
            type: CONTACT,
            data: { type: "contact", external_id: "crm-1", name: "Ada" },
            version: 1,
            org_id: "org-1",
            run_id: null,
            agent_id: null,
            graphiti_episode_uuid: null,
            graphiti_projected_version: null,
            source: "agent",
            created_at: "2026-12-20T00:00:00Z",
          },
        ],
      },
    ]);
    const { projectObjectToGraphiti } = await import("@cinatra-ai/objects/graphiti-projector");
    const result = await projectObjectToGraphiti({ objectId: "obj-contact-1", objectVersion: 1, orgId: "org-1" });

    // The GENERIC projection ran (so the checks below are not vacuous): one
    // episode, built from what the pointer row itself holds.
    expect(result.skipped).not.toBe(true);
    expect(addEp).toHaveBeenCalledTimes(1);
    const episode = JSON.stringify(addEp.mock.calls[0]);
    expect(episode).toContain("obj-contact-1");
    expect(episode).toContain("crm-1");

    for (const member of CRM_MEMBERS) {
      expect(crm[member], member).not.toHaveBeenCalled();
    }
    // Whatever was written to the graph carries no field the CRM alone holds.
    for (const call of addEp.mock.calls) {
      expect(JSON.stringify(call)).not.toContain("ada@example.com");
    }
  });
});
