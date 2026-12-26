// Shared cross-extension MCP tool/primitive STRUCTURAL contract.
//
// Lives in the SDK so a connector that registers MCP tools (or invokes host
// primitives) depends ONLY on `@cinatra-ai/sdk-extensions` for these shapes and
// never imports the internal host packages `@cinatra-ai/mcp-server` /
// `@cinatra-ai/mcp-client`. These are deliberately STRUCTURAL (no host-internal
// type imports) and modelled to be structurally EQUIVALENT to the host's real
// types: the real `McpRuntimeToolServer.registerTool` and
// `PrimitiveInvocationRequest<TInput>` are assignable to the shapes below (host
// → connector), AND a value that satisfies these shapes also satisfies the real
// host contract (connector → host). Both directions are asserted by type-level
// tests in the host so a drift in either fails the build.
//
// Consumed by apollo, crm, drupal, gmail, google-calendar, linkedin,
// media-feeds, twenty, wordpress connectors.

/**
 * Vendor-neutral Standard Schema v1 core (https://standardschema.dev) — the leaf
 * shape Zod v4 / Valibot / ArkType all carry on `~standard`, and the structural
 * subset the host MCP server's `StandardSchemaWithJSON` extends. Modelling
 * `inputSchema`/`outputSchema` as this (rather than `unknown` or a bare marker)
 * means a non-schema value (a number) AND a marker-only fake
 * (`{ "~standard": { version: 2, vendor } }`, no `validate`, wrong `version`)
 * both fail to type-check — without coupling the SDK to the MCP SDK's schema
 * machinery.
 */
/**
 * Standard Schema v1 `validate` result — the success/failure union the host's
 * `~standard.validate` returns. Typing the return as this (not `unknown`) rejects
 * a fake whose `validate` returns a scalar.
 */
export type ExtensionStandardSchemaResult =
  | { readonly value: unknown; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<{ readonly message: string }> };

/** Faithful copy of the vendored `StandardSchemaV1.Options`. */
export type ExtensionStandardSchemaOptions = {
  readonly libraryOptions?: Record<string, unknown> | undefined;
};

/** Faithful copy of the vendored `StandardJSONSchemaV1.Options` (carries `target`). */
export type ExtensionStandardJsonSchemaOptions = {
  readonly target: "draft-2020-12" | "draft-07" | "openapi-3.0" | (object & string);
  readonly libraryOptions?: Record<string, unknown> | undefined;
};

export type ExtensionStandardSchema = {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
      options?: ExtensionStandardSchemaOptions | undefined,
    ) => ExtensionStandardSchemaResult | Promise<ExtensionStandardSchemaResult>;
    // The host's `StandardSchemaWithJSON` additionally requires `jsonSchema` (a
    // `{ input, output }` converter pair taking the JSON-schema `Options`) —
    // `tools/list` advertises the argument shape through it. Requiring it here,
    // with the faithful option shapes, rejects a "validate-only" fake AND a fake
    // whose converters take a narrower options param. Zod v4 / Valibot / ArkType
    // all carry it.
    readonly jsonSchema: {
      readonly input: (options: ExtensionStandardJsonSchemaOptions) => Record<string, unknown>;
      readonly output: (options: ExtensionStandardJsonSchemaOptions) => Record<string, unknown>;
    };
  };
};

/**
 * One MCP content block — the discriminated union the host's `CallToolResult`
 * uses. Modelling `type` as a literal union (not `string`) rejects an unknown
 * block type, and each member requires its mandatory fields (e.g. a `"text"`
 * block must carry `text`).
 */
export type ExtensionMcpContentBlock =
  | { type: "text"; text: string; _meta?: Record<string, unknown> }
  | { type: "image"; data: string; mimeType: string; _meta?: Record<string, unknown> }
  | { type: "audio"; data: string; mimeType: string; _meta?: Record<string, unknown> }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      mimeType?: string;
      _meta?: Record<string, unknown>;
    }
  | {
      type: "resource";
      resource:
        | { uri: string; mimeType?: string; text: string }
        | { uri: string; mimeType?: string; blob: string };
      _meta?: Record<string, unknown>;
    };

/** Faithful copy of the vendored `_meta` shape on `CallToolResult` (loose: extra keys allowed). */
export type ExtensionMcpMeta = {
  progressToken?: string | number;
  "io.modelcontextprotocol/related-task"?: { taskId: string };
  [k: string]: unknown;
};

/**
 * Structural mirror of the MCP `CallToolResult` the host returns from a tool
 * handler. `content` is REQUIRED (the real `registerTool` callback requires it);
 * `structuredContent` is a `Record` (rejects a scalar); `content` items are the
 * block union above (rejects an unknown block type / a text block missing `text`);
 * `_meta` matches the vendored shape (`progressToken: string | number`).
 */
export type ExtensionMcpToolResult = {
  content: ExtensionMcpContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: ExtensionMcpMeta;
};

/**
 * The config object accepted by `registerTool`. `inputSchema` is OPTIONAL, which
 * covers BOTH input-bearing tools (pass a Standard Schema) and no-input tools
 * (omit it) without a discriminated overload.
 */
/**
 * Faithful copy of the vendored `ToolAnnotations` (all hints, typed): the five
 * tool markings of the MCP standard revision 2026-07-28. Accepted on both
 * registration shapes (`ExtensionMcpToolConfig.annotations` and, from ABI
 * 2.14.0, `HostMcpToolRegistration.annotations`) and passed to `tools/list`
 * unchanged. Every tool declares all five (core's border check, cinatra#6423):
 * a tool that only reads declares `readOnlyHint: true` and
 * `destructiveHint: false`; a tool that writes declares `readOnlyHint: false`.
 */
export type ExtensionToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

/**
 * How a registration DECLARES its primitive means to be used on the delegated
 * chat surface (cinatra#2771, owner ruling 2026-08-15).
 *
 * `read` / `discovery` / `dispatch` are the three chat-eligible classes — the
 * exact posture the delegated-chat policy has always described in prose.
 * `none` DECLINES the chat surface outright.
 *
 * A DECLARATION IS NEVER AUTHORIZATION. This field is a connector's own
 * self-classification, so it may only ever NARROW what the host has already
 * admitted:
 *
 *   - a chat-eligible class on a name the host has NOT admitted grants nothing;
 *   - `none` (or a malformed value, which normalizes to `none`) removes a name
 *     the host WOULD otherwise have admitted;
 *   - an ABSENT declaration is neutral and changes nothing.
 *
 * The authoritative decision stays the host's: the hard family denies, the
 * destructive-verb backstop, the separately-audited proposal override and the
 * handler-level authorization boundary all remain in force regardless of what
 * a registration declares. This is the same doctrine the site-annotation
 * classifier states — a declaration can only ADD friction, never loosen it.
 *
 * The runtime normalizer/reader for this enum lives with the policy that
 * enforces it (`@cinatra-ai/mcp-server/delegated-chat-tool-policy`), which is
 * dependency-free and reachable from both registration paths; this SDK
 * declaration is the author-facing TYPE only, so the contract stays type-only
 * and adds no module to any route graph. A drift test pins the two together.
 */
export type DelegatedChatToolClass = "read" | "discovery" | "dispatch" | "none";

/**
 * How a registration STATES whether its tool acts outward on a person's behalf
 * (cinatra#3745, cinatra#4515). There are three states:
 *
 * - `outward: {}`: the tool ACTS OUTWARD. It sends a message, publishes, or
 *   writes into an outside system that other people see. `subject`, when
 *   present, names the tool's two INPUT FIELDS that carry the stored item this
 *   call acts on and its revision; a tool that takes free text declares no
 *   subject.
 * - `outward: "none"` (ABI 2.9.0): the tool does NOT act outward. It only
 *   reads, or it changes only the instance's own records.
 * - no field: NOTHING IS STATED. The host decides such a tool by its other
 *   rules, as it decides one that states `"none"`, but it tells the two apart.
 *   State one of the first two for every tool.
 *
 * A DECLARATION IS NEVER AUTHORIZATION: a declaration can only add this tool to
 * what the host holds, never remove it. `"none"` is a statement, not a
 * permission: a tool the host names itself stays held. A value the host cannot
 * read reads as outward, and only the exact text `"none"` is the second state
 * (`false` is not). A host older than ABI 2.9.0 that reads this field cannot
 * read `"none"`, so it holds the tool during an agent run. The host reads this
 * field at the one choke point every `(name, config, handler)` registration
 * passes through, and during an agent run holds a declared tool exactly as it
 * holds the tools it names itself. This SDK declaration is the author-facing
 * TYPE only.
 */
export type ExtensionToolOutwardDeclaration =
  | { subject?: { artifactId: string; representationRevisionId: string } }
  | "none";

/**
 * How the chat shows a call of this tool as a step (cinatra#5102).
 *
 * `label` is the text the chat shows when a call completes. `hidden: true`
 * gives a call no step in the chat. Both are presentation only: the model sees
 * and calls the tool exactly as without this field, and the field grants and
 * refuses nothing. An absent field, an absent member or a value the host cannot
 * read leaves the host's own presentation in force. The host reads this field
 * at the one choke point every `(name, config, handler)` registration passes
 * through. This SDK declaration is the author-facing TYPE only.
 */
export type ExtensionToolChatStep = {
  label?: string;
  hidden?: boolean;
};

export type ExtensionMcpToolConfig = {
  title?: string;
  description?: string;
  inputSchema?: ExtensionStandardSchema;
  outputSchema?: ExtensionStandardSchema;
  annotations?: ExtensionToolAnnotations;
  _meta?: Record<string, unknown>;
  /**
   * The manifest-discovered registration path's delegated-chat declaration
   * (the `(name, config, handler)` shape). Optional and narrow-only — see
   * `DelegatedChatToolClass`. Read at the one choke point both registration
   * paths pass through (`policedRegisterTool`).
   */
  delegatedChat?: DelegatedChatToolClass;
  /**
   * Whether the tool acts outward on a person's behalf: `{}` states that it
   * does, `"none"` that it does not. Optional and narrow-only — see
   * `ExtensionToolOutwardDeclaration`.
   */
  outward?: ExtensionToolOutwardDeclaration;
  /**
   * How the chat shows a call of this tool as a step. Optional and
   * presentation only — see `ExtensionToolChatStep`.
   */
  chatStep?: ExtensionToolChatStep;
};

/**
 * The minimal tool-registration surface a connector's `registerCapabilities`
 * needs from the host MCP server. The host passes its real `McpRuntimeToolServer`
 * (whose `registerTool` is the MCP SDK's overloaded generic method); this
 * structural shape captures the `(name, config, handler)` call connectors make,
 * tight enough that an invalid `inputSchema` or handler-result is rejected.
 */
export type ExtensionMcpToolServer = {
  registerTool(
    name: string,
    config: ExtensionMcpToolConfig,
    handler: (
      input: unknown,
      extra: unknown,
    ) => ExtensionMcpToolResult | Promise<ExtensionMcpToolResult>,
  ): unknown;
};

/**
 * Structural mirror of `@cinatra-ai/mcp-client`'s `PrimitiveInvocationRequest`.
 * `actor` is `unknown` (the SDK does not enumerate the host actor shape) and
 * `mode` is the `PrimitiveInvocationMode` string union widened to `string` so
 * the contract carries no host-internal dependency. The key set MUST match the
 * real request (asserted by a drift check in the host test).
 */
export type ExtensionPrimitiveRequest<TInput = unknown> = {
  primitiveName: string;
  input: TInput;
  actor: unknown;
  mode: string;
  idempotencyKey?: string;
};
