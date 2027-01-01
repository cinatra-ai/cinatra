import { describe, it, expect } from "vitest";
import { SDK_EXTENSIONS_ABI_VERSION } from "../register";
import type {
  HostNangoPort,
  HostObjectsPort,
  HostCapabilitiesPort,
  ExtensionHostContext,
  AbiScopedNangoPort,
  SdkAbiRangeMeets22,
  GrantedHostContext,
  HostPortName,
  HostMcpToolRegistration,
  ExtensionMcpToolConfig,
  ExtensionToolChatStep,
  ConnectorReadinessProvider,
  ConnectionServiceSetupProvider,
  SignInClientProvider,
  SourceRepositoryProvider,
  ModelPriceListProvider,
  ModelPriceListRow,
  ResolvedCapabilityProvider,
  LlmProviderSurface,
  HostUsageEvent,
  HostEmailRoutingService,
  HostServiceUsageEvent,
  CrmConnector,
  CrmPointerWritePayload,
  HostMcpPort,
  HostStoredFile,
  HostStoredFileRequest,
} from "../index";
import { NANGO_ABI_2_2_ADDED_METHODS, AMBIENT_HOST_PORTS } from "../index";
import { TEST_AMBIENT_PORTS } from "../test-host-context";
import { readFileSync } from "node:fs";

const contractSource = readFileSync(new URL("../mcp-connector-contract.ts", import.meta.url), "utf8");
const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const servicesSource = readFileSync(new URL("../host-connector-services-contract.ts", import.meta.url), "utf8");

// Tiny compile-time assertion helpers (no runtime footprint beyond the const).
type Expect<T extends true> = T;
type Equals<A, B> = (<G>() => G extends A ? 1 : 2) extends (<G>() => G extends B ? 1 : 2) ? true : false;
import type {
  ExtensionMcpToolServer,
  ExtensionPrimitiveRequest,
} from "../mcp-connector-contract";
import type { SemanticArtifactManifest } from "../artifact-contract";
import type { AgentIOSpec } from "../agent-io-contract";

// SDK foundation. Locks the single MINOR bump and asserts the new
// additive surface is OPTIONAL (so a host pinned to an older minor still type-checks).

describe("SDK ABI 2.2.0 foundation", () => {
  it("is at least 2.2.0 (current: 2.33.0 — see register.ts's ABI changelog)", () => {
    // This file locks in the minimum-minor ABI-evolution MACHINERY introduced
    // alongside the 2.2.0 bump (AbiScopedNangoPort / SdkAbiRangeMeets22 /
    // GrantedHostContext) — it is not re-created per bump, so the live-version
    // assertion tracks the CURRENT constant rather than re-pinning "2.2.0"
    // forever. The 2.2-keyed compile-time assertions below stay valid: a
    // >=2.2 floor's semantics do not change when the ABI advances further.
    expect(SDK_EXTENSIONS_ABI_VERSION).toBe("2.33.0");
  });

  it("declares the new nango render getters as OPTIONAL (additive minor)", () => {
    // A HostNangoPort with ONLY the pre-2.2.0 required methods must still satisfy
    // the type — proving the five new getters are optional.
    const legacyNango: HostNangoPort = {
      isConfigured: async () => false,
      getConnection: async () => null,
      ensureConnectSession: async () => ({}),
    };
    expect(legacyNango.getStatus).toBeUndefined();
    expect(legacyNango.getFrontendConfig).toBeUndefined();
    expect(legacyNango.getPrimarySavedConnection).toBeUndefined();
    expect(legacyNango.getPrimarySavedConnections).toBeUndefined();
    expect(legacyNango.listConnectionRecords).toBeUndefined();
    // getNangoOAuthCallbackUrl is a LATER post-2.2.0 additive optional getter
    // (NOT one of the five 2.2.0 methods) — also absent from the legacy port.
    expect(legacyNango.getNangoOAuthCallbackUrl).toBeUndefined();
  });

  it("keeps getNangoOAuthCallbackUrl optional even at a >= 2.2 floor (post-2.2.0, NOT minimum-minor gated)", () => {
    // It was added after the 2.2.0 baseline, so it is deliberately excluded from
    // NANGO_ABI_2_2_ADDED_METHODS: a >= 2.2 scoped port must NOT require it, and a
    // connector reads it null-safe regardless of its declared minor.
    expect(NANGO_ABI_2_2_ADDED_METHODS).not.toContain("getNangoOAuthCallbackUrl");
    const at22WithoutCallback: AbiScopedNangoPort<">=2.2"> = {
      isConfigured: async () => false,
      getConnection: async () => null,
      ensureConnectSession: async () => ({}),
      getStatus: async () => ({ status: "not_connected" }),
      getFrontendConfig: async () => ({}),
      getPrimarySavedConnection: async () => null,
      getPrimarySavedConnections: async () => ({}),
      listConnectionRecords: async () => [],
    };
    expect(at22WithoutCallback.getNangoOAuthCallbackUrl).toBeUndefined();
  });

  it("exposes the structural mcp + artifact contracts (compile-time)", () => {
    const server: ExtensionMcpToolServer = {
      registerTool: () => undefined,
    };
    const req: ExtensionPrimitiveRequest<{ x: number }> = {
      primitiveName: "thing_action",
      input: { x: 1 },
      actor: null,
      mode: "agentic",
    };
    const manifest: SemanticArtifactManifest = { accepts: { dashboard: true } };
    const io: AgentIOSpec = { input: [], output: [] };
    expect(typeof server.registerTool).toBe("function");
    expect(req.primitiveName).toBe("thing_action");
    expect(manifest.accepts.dashboard).toBe(true);
    expect(io.input).toHaveLength(0);
  });

  it("keeps the ABI version on the ExtensionHostContext type", () => {
    const ctxAbi: ExtensionHostContext["abiVersion"] = SDK_EXTENSIONS_ABI_VERSION;
    expect(ctxAbi).toBe("2.33.0");
  });

  it("declares objects.resolveType as OPTIONAL (additive 2.4.0 minor)", () => {
    // A HostObjectsPort with ONLY the pre-2.4.0 required methods must still
    // satisfy the type — proving `resolveType` (the edge-bound object-type
    // consume seam, cinatra#1392) is optional, so a host/extension pinned to an
    // older minor still type-checks.
    const legacyObjects: HostObjectsPort = {
      registerType: () => undefined,
      read: async () => null,
      write: async () => ({ id: "x" }),
      history: async () => [],
    };
    expect(legacyObjects.resolveType).toBeUndefined();
  });

  it("declares capabilities.resolveChosenProvider as OPTIONAL (additive 2.6.0 minor)", () => {
    // cinatra#5120. A capabilities port with only the pre-2.6.0 methods still
    // satisfies the type, so a host pinned to an older minor still type-checks.
    const legacyCapabilities: HostCapabilitiesPort = {
      registerProvider: () => undefined,
      resolveProviders: () => [],
    };
    expect(legacyCapabilities.resolveChosenProvider).toBeUndefined();
  });

  it("declares the delegated-chat declaration as OPTIONAL on BOTH registration shapes (additive 2.5.0 minor)", () => {
    // cinatra#2771. A registration written against an older minor sets no
    // `delegatedChat` and must still type-check on both paths — the
    // `ctx.mcp.registerTool` shape and the manifest-discovered config. An
    // absent declaration is NEUTRAL (it narrows nothing), which is what makes
    // this additive rather than a silent withdrawal of every extension
    // primitive from the chat surface.
    const legacyRegistration: HostMcpToolRegistration = {
      name: "acme_thing_list",
      handler: () => ({}),
    };
    expect(legacyRegistration.delegatedChat).toBeUndefined();

    const legacyConfig: ExtensionMcpToolConfig = { title: "t", description: "d" };
    expect(legacyConfig.delegatedChat).toBeUndefined();

    // And it accepts exactly the four declared classes when it IS set.
    const declared: HostMcpToolRegistration = {
      name: "acme_thing_list",
      handler: () => ({}),
      delegatedChat: "read",
    };
    const declaredConfig: ExtensionMcpToolConfig = { delegatedChat: "none" };
    expect(declared.delegatedChat).toBe("read");
    expect(declaredConfig.delegatedChat).toBe("none");
  });

  it("declares the outward declaration as OPTIONAL on the ctx.mcp.registerTool shape, with the config's own type", () => {
    // cinatra#3745. A `ctx.mcp.registerTool` registration states that its tool
    // acts outward on a person's behalf with the same type and the same meaning
    // as `ExtensionMcpToolConfig.outward`. A registration that states nothing
    // still type-checks, and a declaration can name the two input fields that
    // carry the stored item and its revision.
    const undeclared: HostMcpToolRegistration = {
      name: "example_outward_tool",
      handler: () => ({}),
    };
    expect(undeclared.outward).toBeUndefined();

    const declared: HostMcpToolRegistration = {
      name: "example_outward_tool",
      handler: () => ({}),
      outward: { subject: { artifactId: "itemId", representationRevisionId: "revisionId" } },
    };
    expect(declared.outward).toEqual({
      subject: { artifactId: "itemId", representationRevisionId: "revisionId" },
    });

    // One type on both registration shapes.
    type OutwardOnRegistration = HostMcpToolRegistration["outward"];
    type OutwardOnConfig = ExtensionMcpToolConfig["outward"];
    const sameType: Expect<Equals<OutwardOnRegistration, OutwardOnConfig>> = true;
    expect(sameType).toBe(true);
  });

  it("takes the five MCP tool markings as OPTIONAL annotations on the ctx.mcp.registerTool shape, with the config's own type (additive 2.14.0 minor)", () => {
    // cinatra#6423. A `ctx.mcp.registerTool` registration declares the markings
    // of the MCP standard revision 2026-07-28 in `annotations`, as a
    // `(name, config, handler)` registration does in its config.
    const unmarked: HostMcpToolRegistration = { name: "example_marked_tool", handler: () => ({}) };
    expect(unmarked.annotations).toBeUndefined();
    const marked: HostMcpToolRegistration = {
      name: "example_marked_tool",
      handler: () => ({}),
      annotations: { title: "Example", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    };
    expect(Object.keys(marked.annotations ?? {}).sort()).toEqual(["destructiveHint", "idempotentHint", "openWorldHint", "readOnlyHint", "title"]);
    type OnRegistration = HostMcpToolRegistration["annotations"];
    type OnConfig = ExtensionMcpToolConfig["annotations"];
    const sameType: Expect<Equals<OnRegistration, OnConfig>> = true;
    expect(sameType).toBe(true);
    type Markings = keyof NonNullable<OnRegistration>;
    const fiveMarkings: Expect<Equals<Markings, "title" | "readOnlyHint" | "destructiveHint" | "idempotentHint" | "openWorldHint">> = true;
    expect(fiveMarkings).toBe(true);
  });

  it("takes the provider package of a sent email as an OPTIONAL routing field (additive 2.16.0 minor)", () => {
    // cinatra#5121. A caller built against an older minor states none.
    type Routing = Parameters<NonNullable<HostEmailRoutingService["saveSentEmailObject"]>>[0]["routing"];
    const older: Routing = { connectorId: "example" };
    expect(older.providerPackageName).toBeUndefined();
    const stated: Routing = { connectorId: "example", providerPackageName: "@example/mail-provider" };
    expect(stated.providerPackageName).toBe("@example/mail-provider");
    const optionalString: Expect<Equals<Routing["providerPackageName"], string | undefined>> = true;
    expect(optionalString).toBe(true);
  });

  it("lets a registration state that its tool does not act outward, on both shapes (additive 2.9.0 minor)", () => {
    // cinatra#4515. `"none"` is the one text of the field's type; a boolean or
    // another text does not type-check, because the host reads it as outward.
    const registration: HostMcpToolRegistration = {
      name: "example_reading_tool",
      handler: () => ({}),
      outward: "none",
    };
    const config: ExtensionMcpToolConfig = { outward: "none" };
    expect(registration.outward).toBe("none");
    expect(config.outward).toBe("none");
    type Texts = Extract<ExtensionMcpToolConfig["outward"], string | boolean | number>;
    const onlyNone: Expect<Equals<Texts, "none">> = true;
    expect(onlyNone).toBe(true);
    expect(contractSource).toMatch(/export type ExtensionToolOutwardDeclaration =\s*\| \{[^;]*;[^}]*\} \}\s*\| "none";/);
  });

  it("declares the chat step as OPTIONAL on the (name, config, handler) shape, with an exported type", () => {
    // cinatra#5102. A connector's registration config states how the chat shows
    // a call of its tool: the label of a completed call, and whether a call gets
    // no step. A config that states nothing still type-checks, and each member
    // is optional on its own.
    const undeclared: ExtensionMcpToolConfig = { title: "t", description: "d" };
    expect(undeclared.chatStep).toBeUndefined();

    const declared: ExtensionMcpToolConfig = {
      title: "example_send",
      chatStep: { label: "Example sent" },
    };
    const hidden: ExtensionMcpToolConfig = { chatStep: { hidden: true } };
    expect(declared.chatStep).toEqual({ label: "Example sent" });
    expect(hidden.chatStep).toEqual({ hidden: true });

    // The config member carries the exported type, and that type has exactly
    // two optional members.
    type ChatStepOnConfig = NonNullable<ExtensionMcpToolConfig["chatStep"]>;
    const sameType: Expect<Equals<ChatStepOnConfig, ExtensionToolChatStep>> = true;
    const shape: Expect<Equals<ExtensionToolChatStep, { label?: string; hidden?: boolean }>> = true;
    expect(sameType && shape).toBe(true);

    // The member is declared on the config type itself, beside `outward`.
    const configBody = contractSource.slice(
      contractSource.indexOf("export type ExtensionMcpToolConfig = {"),
      contractSource.indexOf("export type ExtensionMcpToolServer = {"),
    );
    expect(configBody).toMatch(/\n {2}chatStep\?: ExtensionToolChatStep;\n/);
    expect(contractSource).toMatch(
      /export type ExtensionToolChatStep = \{\n {2}label\?: string;\n {2}hidden\?: boolean;\n\};/,
    );
  });

  it("exports the four provider types of the 2.13.0 minor from the public root, as types only", () => {
    // cinatra#5329 S1, S2, S3, S5. Each shape is the one the plan states; the
    // root exports them with `export type`, so no value joins the root.
    const readiness: Expect<Equals<ConnectorReadinessProvider, {
      read(ctx: { userId: string | null }): Promise<{ connected: boolean; connectedLabel?: string }>;
    }>> = true;
    const setup: Expect<Equals<ConnectionServiceSetupProvider, {
      describe(): Promise<{
        connected: boolean;
        description: string;
        fields: Array<{
          name: string; label: string; kind: "secret" | "url" | "text";
          required: boolean; value?: string; placeholder?: string; help?: string;
        }>;
      }>;
      save(formData: FormData): Promise<void>;
    }>> = true;
    const signIn: Expect<Equals<SignInClientProvider, {
      signInId: string;
      readClient(): Promise<{ clientId: string; clientSecret: string; redirectUri?: string } | null>;
    }>> = true;
    const repository: Expect<Equals<SourceRepositoryProvider, {
      parse(reference: string): { owner: string; repo: string; ref?: string } | null;
      resolveCommit(i: { owner: string; repo: string; ref?: string; connectionId?: string }): Promise<{ ref: string; commit: string }>;
      readTree(i: { owner: string; repo: string; commit: string; connectionId?: string }): Promise<Array<{ path: string; mode: string; size?: number; read(): Promise<Uint8Array> }>>;
      replaceTree?(i: { owner: string; repo: string; files: Array<{ path: string; bytes: Uint8Array }>; force?: boolean }): Promise<{ commit: string }>;
    }>> = true;
    expect(readiness && setup && signIn && repository).toBe(true);

    for (const [name, module] of [
      ["ConnectorReadinessProvider", "connector-readiness-contract"],
      ["ConnectionServiceSetupProvider", "connection-service-setup-contract"],
      ["SignInClientProvider", "sign-in-client-contract"],
      ["SourceRepositoryProvider", "source-repository-contract"],
    ] as const) {
      expect(indexSource).toContain(`export type { ${name} } from "./${module}";`);
    }
  });

  it("exports the two types of the model-price-list capability from the public root, as types only (additive 2.15.0 minor)", () => {
    // cinatra#5066. The provider has one read; its rows carry prices per
    // million tokens, and only the cached-input price is optional.
    const row: Expect<Equals<ModelPriceListRow, {
      provider: string; model: string; inputPerMillion: number; outputPerMillion: number; cachedInputPerMillion?: number;
    }>> = true;
    const provider: Expect<Equals<ModelPriceListProvider, { readPriceList(): Promise<ModelPriceListRow[]> }>> = true;
    const resolved: Expect<Equals<ResolvedCapabilityProvider<"model-price-list">["impl"], ModelPriceListProvider>> = true;
    expect(row && provider && resolved).toBe(true);
    expect(indexSource).toContain('export type { ModelPriceListRow, ModelPriceListProvider } from "./model-price-list-contract";');
  });

  it("declares readPricing as OPTIONAL on LlmProviderSurface (additive 2.13.0 minor)", () => {
    // cinatra#5329 S6. A surface written against an older minor still
    // type-checks; a model connector may state its prices.
    const legacySurface: LlmProviderSurface = { providerId: "example" };
    expect(legacySurface.readPricing).toBeUndefined();
    const priced: LlmProviderSurface = {
      providerId: "example",
      readPricing: () => [{ model: "example-model", inputPerMillion: 1, outputPerMillion: 2, asOf: "2026-12-21" }],
    };
    expect(priced.readPricing?.()).toHaveLength(1);
    type Pricing = ReturnType<NonNullable<LlmProviderSurface["readPricing"]>>[number];
    const pricingShape: Expect<Equals<Pricing, {
      model: string; inputPerMillion?: number; outputPerMillion?: number;
      cachedInputPerMillion?: number; perImageUsd?: number; batchMultiplier?: number; asOf: string;
    }>> = true;

    expect(pricingShape).toBe(true);

    expect(servicesSource).toMatch(/\n {2}readPricing\?\(\): Array<\{/);
  });

  it("declares storeEnvironmentKey as OPTIONAL on LlmProviderSurface (additive 2.30.0 minor)", async () => {
    // cinatra#5114. A surface written against an older minor still type-checks.
    const legacySurface: LlmProviderSurface = { providerId: "example" };
    expect(legacySurface.storeEnvironmentKey).toBeUndefined();
    let storedKey: string | null = null;
    const surface: LlmProviderSurface = {
      providerId: "example",
      storeEnvironmentKey: async ({ apiKey, replace }) => {
        if (storedKey !== null && !replace) return "kept";
        const outcome = storedKey === null ? "stored" : "replaced";
        storedKey = apiKey;
        return outcome;
      },
    };
    expect(await surface.storeEnvironmentKey?.({ apiKey: "made-up-1" })).toBe("stored");
    expect(await surface.storeEnvironmentKey?.({ apiKey: "made-up-2" })).toBe("kept");
    expect(await surface.storeEnvironmentKey?.({ apiKey: "made-up-3", replace: true })).toBe("replaced");
    type Store = NonNullable<LlmProviderSurface["storeEnvironmentKey"]>;
    const input: Expect<Equals<Parameters<Store>[0], {
      apiKey: string; projectId?: string; organizationId?: string; replace?: boolean;
    }>> = true;
    const outcome: Expect<Equals<Awaited<ReturnType<Store>>, "stored" | "replaced" | "kept">> = true;
    expect(input && outcome).toBe(true);
  });

  it("declares readStoredSettings as OPTIONAL on LlmProviderSurface (additive 2.31.0 minor)", async () => {
    // cinatra#5114. A surface written against an older minor still type-checks.
    const legacySurface: LlmProviderSurface = { providerId: "example" };
    expect(legacySurface.readStoredSettings).toBeUndefined();
    type Read = NonNullable<LlmProviderSurface["readStoredSettings"]>;
    const answer: Expect<Equals<Awaited<ReturnType<Read>>, {
      keyStored: boolean;
      projectId?: string;
      organizationId?: string;
      defaultModel?: string;
      serviceTier?: string;
      availableModels?: string[];
      lastValidatedAt?: string;
    }>> = true;
    const input: Expect<Equals<Parameters<Read>, []>> = true;
    expect(answer && input).toBe(true);
  });

  it("adds the service usage event beside the two standing ones (additive 2.17.0 minor)", () => {
    // cinatra#5066. The event carries its own cost and names no provider: the
    // host takes that from the extension that emits it.
    const sources: Expect<Equals<HostUsageEvent["source"], "llm" | "apollo" | "service">> = true;
    const shape: Expect<Equals<HostServiceUsageEvent, {
      source: "service"; operation: string; unit: string; quantity: number; costUsd: number | null;
      agentLabel?: string | null; idempotencyKey: string; occurredAt: string;
    }>> = true;
    expect(sources && shape).toBe(true);
    expect(indexSource).toContain("  HostServiceUsageEvent,\n");
  });

  it("adds the optional workspace question of a CRM provider (additive 2.19.0 minor)", () => {
    // cinatra#7129. A provider without the member still satisfies the contract.
    const optional: Expect<Equals<CrmConnector["describeWorkspace"], (() => Promise<{ workspaceId: string }>) | undefined>> = true;
    const payload: Expect<Equals<Pick<CrmPointerWritePayload, "providerId" | "workspaceId">, { providerId: string; workspaceId: string | null }>> = true;
    expect(optional && payload).toBe(true);
  });

  it("declares readStoredFile as OPTIONAL on HostMcpPort (additive 2.21.0 minor)", async () => {
    // cinatra#4893. A port written against an older minor still type-checks; a
    // host that has it answers the bytes for a reference.
    const legacyPort: HostMcpPort = {
      registerTool: () => {},
      callPrimitive: async <T>() => ({}) as T,
      listExternalServers: async () => [],
    };
    expect(legacyPort.readStoredFile).toBeUndefined();
    const port: HostMcpPort = {
      ...legacyPort,
      readStoredFile: async (request) => ({
        artifactId: request.artifactId,
        representationRevisionId: request.representationRevisionId ?? "latest",
        mimeType: request.mimeTypes[0]!,
        sizeBytes: 1,
        bytes: new Uint8Array(1),
      }),
    };
    const file = await port.readStoredFile?.({ artifactId: "a", mimeTypes: ["image/png"], maxBytes: 1 });
    expect(file).toMatchObject({ artifactId: "a", mimeType: "image/png" });
    const request: Expect<Equals<HostStoredFileRequest, {
      readonly artifactId: string; readonly representationRevisionId?: string;
      readonly mimeTypes: readonly string[]; readonly maxBytes: number;
    }>> = true;
    const bytes: Expect<Equals<HostStoredFile["bytes"], Uint8Array>> = true;
    expect(request && bytes).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// ABI-evolution policy: MINIMUM-MINOR semantics keyed off
// sdkAbiRange. At a declared >= 2.2 floor the five 2.2-added nango getters are
// REQUIRED (AbiScopedNangoPort); below 2.2 they stay OPTIONAL (the base port).
// ---------------------------------------------------------------------------
describe("ABI minimum-minor: AbiScopedNangoPort keyed off sdkAbiRange", () => {
  it("BELOW a 2.2 floor the 2.2 getters stay OPTIONAL (legacy contract preserved)", () => {
    // A port with ONLY the pre-2.2 required methods still satisfies the scoped
    // type for sub-2.2 ranges — proving the getters remain optional there.
    const caret2: AbiScopedNangoPort<"^2"> = {
      isConfigured: async () => false,
      getConnection: async () => null,
      ensureConnectSession: async () => ({}),
    };
    const tilde21: AbiScopedNangoPort<"~2.1"> = caret2;
    const exact203: AbiScopedNangoPort<"2.0.3"> = caret2;
    const unpinned: AbiScopedNangoPort<undefined> = caret2;
    const wildcard: AbiScopedNangoPort<"*"> = caret2;
    const major1: AbiScopedNangoPort<"^1"> = caret2;
    expect(caret2.getStatus).toBeUndefined();
    expect(tilde21.getFrontendConfig).toBeUndefined();
    expect(exact203.listConnectionRecords).toBeUndefined();
    expect(unpinned.getPrimarySavedConnection).toBeUndefined();
    expect(wildcard.getPrimarySavedConnections).toBeUndefined();
    expect(major1.getStatus).toBeUndefined();
    // Below 2.2 the scoped port is STRUCTURALLY the base optional-getter port.
    type _BelowIsBase = Expect<Equals<AbiScopedNangoPort<"^2">, HostNangoPort>>;
  });

  it("AT a >= 2.2 floor the five 2.2 getters are REQUIRED (minimum-minor)", () => {
    // A >= 2.2 scoped port MUST supply all five getters — an object missing any
    // would be a compile error, so providing them all is the only valid value.
    const full: AbiScopedNangoPort<">=2.2"> = {
      isConfigured: async () => false,
      getConnection: async () => null,
      ensureConnectSession: async () => ({}),
      getStatus: async () => ({ status: "not_connected" }),
      getFrontendConfig: async () => ({}),
      getPrimarySavedConnection: async () => null,
      getPrimarySavedConnections: async () => ({}),
      listConnectionRecords: async () => [],
    };
    // Every >= 2.2 floor form (caret/tilde/exact/2.2/2.2.x/2.10) admits the same value.
    const caret22: AbiScopedNangoPort<"^2.2"> = full;
    const caret225: AbiScopedNangoPort<"^2.2.5"> = full;
    const tilde22: AbiScopedNangoPort<"~2.2"> = full;
    const exact220: AbiScopedNangoPort<"2.2.0"> = full;
    const bare22: AbiScopedNangoPort<"2.2"> = full;
    const x22: AbiScopedNangoPort<"2.2.x"> = full;
    const minor210: AbiScopedNangoPort<"2.10"> = full; // 2.10 minor >= 2
    expect(typeof caret22.getStatus).toBe("function");
    expect(typeof caret225.getFrontendConfig).toBe("function");
    expect(typeof tilde22.getPrimarySavedConnection).toBe("function");
    expect(typeof exact220.getPrimarySavedConnections).toBe("function");
    expect(typeof bare22.listConnectionRecords).toBe("function");
    expect(typeof x22.getStatus).toBe("function");
    expect(typeof minor210.getStatus).toBe("function");
    // The five 2.2-added members are now non-optional on the >= 2.2 scoped port.
    type ReqKeys<T> = { [K in keyof T]-?: undefined extends T[K] ? never : K }[keyof T];
    type _StatusRequired = Expect<Equals<Extract<ReqKeys<AbiScopedNangoPort<">=2.2">>, "getStatus">, "getStatus">>;
  });

  it("the predicate SdkAbiRangeMeets22 matches the runtime lower-bound boundary", () => {
    type T = true; type F = false;
    type _a = Expect<Equals<SdkAbiRangeMeets22<">=2.2">, T>>;
    type _b = Expect<Equals<SdkAbiRangeMeets22<"^2.2">, T>>;
    type _c = Expect<Equals<SdkAbiRangeMeets22<"~2.2">, T>>;
    type _d = Expect<Equals<SdkAbiRangeMeets22<"2.2.0">, T>>;
    type _e = Expect<Equals<SdkAbiRangeMeets22<"2.2">, T>>;
    type _f = Expect<Equals<SdkAbiRangeMeets22<"2.10">, T>>;
    type _g = Expect<Equals<SdkAbiRangeMeets22<"^2">, F>>;
    type _h = Expect<Equals<SdkAbiRangeMeets22<"2.1">, F>>;
    type _i = Expect<Equals<SdkAbiRangeMeets22<"~2.1">, F>>;
    type _j = Expect<Equals<SdkAbiRangeMeets22<"2">, F>>;
    type _k = Expect<Equals<SdkAbiRangeMeets22<"^1">, F>>;
    type _l = Expect<Equals<SdkAbiRangeMeets22<"^3.2">, F>>;
    type _m = Expect<Equals<SdkAbiRangeMeets22<"">, F>>;
    type _n = Expect<Equals<SdkAbiRangeMeets22<"*">, F>>;
    type _o = Expect<Equals<SdkAbiRangeMeets22<undefined>, F>>;
    type _p = Expect<Equals<SdkAbiRangeMeets22<null>, F>>;
    // codex-flagged edge cases (must mirror runtime rangeBounds, fail closed):
    type _q = Expect<Equals<SdkAbiRangeMeets22<"2.01">, F>>;        // leading-zero minor (Number=1)
    type _r = Expect<Equals<SdkAbiRangeMeets22<"2.00">, F>>;        // leading-zero minor (Number=0)
    type _s = Expect<Equals<SdkAbiRangeMeets22<"2.2.0-beta">, F>>;  // malformed patch tail (runtime rejects)
    type _t = Expect<Equals<SdkAbiRangeMeets22<"2.2.foo">, F>>;     // non-numeric patch
    type _u = Expect<Equals<SdkAbiRangeMeets22<"2.2.">, F>>;        // trailing dot (empty patch)
    type _v = Expect<Equals<SdkAbiRangeMeets22<" >=2.2 ">, T>>;     // leading + trailing whitespace
    type _w = Expect<Equals<SdkAbiRangeMeets22<"2.2.0">, T>>;       // canonical exact patch
    type _x = Expect<Equals<SdkAbiRangeMeets22<"2.2.10">, T>>;      // canonical multi-digit patch
    type _y = Expect<Equals<SdkAbiRangeMeets22<"2.2.01">, F>>;      // leading-zero patch (non-canonical)
    type _z = Expect<Equals<SdkAbiRangeMeets22<"2.">, F>>;          // trailing dot, empty minor (runtime rejects)
    type _z2 = Expect<Equals<SdkAbiRangeMeets22<"2..0">, F>>;       // empty minor component
    type _z3 = Expect<Equals<SdkAbiRangeMeets22<">=2.">, F>>;       // empty minor after op
    type _z4 = Expect<Equals<SdkAbiRangeMeets22<"2.02">, F>>;       // leading-zero minor (non-canonical, fail closed)
    type _z5 = Expect<Equals<SdkAbiRangeMeets22<never>, F>>;        // never Range must not reach required branch
    // The five method names the policy keys off are stable + exhaustive.
    expect([...NANGO_ABI_2_2_ADDED_METHODS]).toEqual([
      "getStatus",
      "getFrontendConfig",
      "getPrimarySavedConnection",
      "getPrimarySavedConnections",
      "listConnectionRecords",
    ]);
  });
});

// ---------------------------------------------------------------------------
// ABI-evolution policy: least-privilege grant-typed ctx variant.
// GrantedHostContext exposes ONLY granted ports (+ ambient + identity); the
// runtime fail-loud stays as defense-in-depth. Additive: ExtensionHostContext
// (all ports required) is unchanged + still consumable.
// ---------------------------------------------------------------------------
describe("ABI least-privilege: GrantedHostContext compile-time grant typing", () => {
  it("exposes ONLY the granted ports + ambient ports + identity", () => {
    type Ctx = GrantedHostContext<"settings" | "nango">;
    type Keys = keyof Ctx;
    // Granted + ambient + identity are present.
    type _hasSettings = Expect<Equals<Extract<Keys, "settings">, "settings">>;
    type _hasNango = Expect<Equals<Extract<Keys, "nango">, "nango">>;
    type _hasLogger = Expect<Equals<Extract<Keys, "logger">, "logger">>; // ambient
    type _hasRuntime = Expect<Equals<Extract<Keys, "runtime">, "runtime">>; // ambient
    type _hasPkg = Expect<Equals<Extract<Keys, "packageName">, "packageName">>;
    type _hasAbi = Expect<Equals<Extract<Keys, "abiVersion">, "abiVersion">>;
    // UNGRANTED privileged ports are ABSENT from the type (compile-time least-privilege).
    type _noSecrets = Expect<Equals<Extract<Keys, "secrets">, never>>;
    type _noDb = Expect<Equals<Extract<Keys, "db">, never>>;
    type _noMcp = Expect<Equals<Extract<Keys, "mcp">, never>>;
    expect([...AMBIENT_HOST_PORTS]).toEqual(["logger", "runtime"]);
    // Parity with the test harness ambient list (and, by the test-host-context
    // tests, the host factory). Single canonical literal across all three.
    expect([...AMBIENT_HOST_PORTS]).toEqual([...TEST_AMBIENT_PORTS]);
  });

  it("is ADDITIVE — a full GrantedHostContext is assignable to ExtensionHostContext (sans nango-getter strictness)", () => {
    // A grant-typed ctx over the FULL port set with no >= 2.2 floor is structurally
    // the familiar surface: every full ExtensionHostContext satisfies it.
    type FullScoped = GrantedHostContext<HostPortName>;
    // ExtensionHostContext (the host factory result) is assignable to the full
    // grant-typed ctx — proving the new type does not break existing producers.
    type _producerCompat = Expect<
      Equals<ExtensionHostContext extends FullScoped ? true : false, true>
    >;
    expect(true).toBe(true);
  });

  it("a >= 2.2 grant-typed ctx gets the minimum-minor nango (getters required)", () => {
    // Within a >= 2.2 ctx, ctx.nango is the AbiScopedNangoPort with required getters.
    type Ctx = GrantedHostContext<"nango", ">=2.2">;
    type Nango = Ctx["nango"];
    type _scoped = Expect<Equals<Equals<Nango, AbiScopedNangoPort<">=2.2">>, true>>;
    // Sub-2.2 ctx keeps the base optional-getter nango.
    type CtxLow = GrantedHostContext<"nango", "^2">;
    type _base = Expect<Equals<Equals<CtxLow["nango"], HostNangoPort>, true>>;
    expect(true).toBe(true);
  });
});
