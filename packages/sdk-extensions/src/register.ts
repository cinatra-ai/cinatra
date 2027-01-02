// The `register(ctx)` activation contract.
//
// STATUS: ABI FROZEN. The author-facing ABI (this file + host-context.ts +
// manifest.ts + dependencies.ts) is stable: the port surface, the register/
// bootstrap/destroy lifecycle, and the manifest fields will not change without an
// SDK ABI MAJOR bump. Proven against real consumers (capabilities → resend;
// mcp.registerTool + settings round-trip → google-calendar) + dev-UAT.
//
// One activation path, two loaders: the dev `StaticBundleLoader` (generated
// manifest) and the prod `RuntimePackageLoader` (verified package store) both
// normalize to the same `ExtensionModule` and call the SAME
// `registerWithHost(ctx)`. A parity gate keeps them from diverging.
//
// Strapi split-entrypoint model: an extension exposes `server`, `admin`, and
// `config` entrypoints (mapped to the package `exports` contracts
// `./register`, `./setup-page`, `./settings-page`, `./mcp-module`) so server
// registrars never drag `server-only`/DB across the React `"use client"`
// boundary (the three-file split).

import type { ExtensionHostContext } from "./host-context";

/** The FROZEN SDK ABI version. Bump the MAJOR for any breaking change to the
 * author-facing contract (ports, lifecycle, manifest fields); MINOR for additive
 * OPTIONAL methods on existing ports.
 * 2.0.0: added the `telemetry` host port — see `host-context.ts`.
 * 2.1.0: added optional `mcp.getPublicBaseUrl`.
 * 2.2.0: added optional `nango` render-time getters (getStatus,
 *   getFrontendConfig, getPrimarySavedConnection(s), listConnectionRecords).
 * 2.3.0: added optional `logger.capture`/`logger.captureDirectory` — host-owned
 *   request/response log capture (cinatra#981).
 * 2.4.0: added optional `objects.resolveType` — the edge-bound CONSUME side of
 *   `objects.registerType` (cinatra#1392 object-type serve).
 * 2.5.0: added optional `delegatedChat` on BOTH MCP registration shapes —
 *   `HostMcpToolRegistration` (`mcp.registerTool`) and the
 *   manifest-discovered `ExtensionMcpToolConfig`. A registration may declare
 *   how it means to be used on the delegated chat surface
 *   (`read`/`discovery`/`dispatch`/`none`). NARROW-ONLY: it is never
 *   authorization, and the host's deny rules stay authoritative
 *   (cinatra#2771).
 * 2.6.0: added optional `capabilities.resolveChosenProvider` — the provider
 *   id the host chooses for a capability (the configured one, else the only
 *   registered one), or `none` / `ambiguous` (cinatra#5120).
 * 2.7.0: added transport-named `SkillDeliveryMode` members — `hosted_shell`,
 *   `system_prompt_inline`, `provider_container`. The vendor-named members
 *   stay as deprecated legacy names until the next major (cinatra#5111,
 *   cinatra#5128).
 * 2.8.0: added optional `readConfigurationPresence` on the host Google OAuth
 *   service — whether the application's Google OAuth client is configured,
 *   as presence only (cinatra#5319).
 * 2.8.1: `HostGoogleOAuthService.apiFetch` options name `signal` (typing
 *   clarification only; the host already passed it on, cinatra#5169).
 * 2.9.0: the optional `outward` of BOTH MCP registration shapes takes the
 *   value `"none"`: the tool states that it does not act outward. An absent
 *   field stays "nothing stated" (cinatra#4515).
 * 2.10.0: added optional `skillDeliveryTransport` on the `cinatra.llmProvider`
 *   block — the transport a provider connector's skills reach the model
 *   through; core reads it before its own provider map (cinatra#5112).
 * 2.11.0: added optional `attachmentInput` on the LLM provider adapter
 *   (with its check `validateLlmAttachmentInput`) — the files a provider
 *   takes as attachments, per model; core reads it before its own rules.
 *   This version also first carries the optional `mediaInput` member of the
 *   adapter (cinatra#5113).
 * 2.12.0: added the optional connector manifest field `cinatra.connectionKeys`
 *   — the keys under which the host stores the connector's connections; checked
 *   at install, not read yet (cinatra#5317).
 * 2.13.0: added four provider types — `ConnectorReadinessProvider`,
 *   `ConnectionServiceSetupProvider`, `SignInClientProvider`,
 *   `SourceRepositoryProvider` — and the optional `readPricing` on
 *   `LlmProviderSurface`; types only, not read yet (cinatra#5329 S1, S2, S3,
 *   S5, S6).
 * 2.14.0: added optional `annotations` on `HostMcpToolRegistration` (the
 *   `mcp.registerTool` argument), the type `ExtensionMcpToolConfig` already
 *   carries: the five tool markings of the MCP standard, passed to
 *   `tools/list` unchanged (cinatra#6423).
 * 2.15.0: added the types of the `model-price-list` capability —
 *   `ModelPriceListProvider` and `ModelPriceListRow`: an extension supplies a
 *   price list of models, and the host reads it (cinatra#5066).
 * 2.16.0: added optional `providerPackageName` on the `routing` argument of
 *   `HostEmailRoutingService.saveSentEmailObject` — the package of the
 *   provider that sent; the host keeps it on the sent-email record
 *   (cinatra#5121).
 * 2.17.0: added `HostServiceUsageEvent`, a member of `HostUsageEvent` with
 *   `source: "service"`: an extension reports a billed call together with its
 *   cost, and the host stores that cost as given (cinatra#5066).
 * 2.18.0: added the optional connector manifest field `cinatra.outsideSystem`
 *   to name the system the connector connects to (cinatra#7560).
 * 2.19.0: added optional `describeWorkspace` on `CrmConnector` — the CRM's own
 *   id of the workspace the connection reaches. `CrmPointerWritePayload` has
 *   two new mandatory fields, `providerId` and `workspaceId`. Anyone building
 *   the payload must send both, using `null` for `workspaceId` when the CRM
 *   names no workspace (cinatra#7129).
 * 2.20.0: the `provider` field of `cinatra.llmProvider` accepts any id that
 *   matches `LLM_PROVIDER_ID_PATTERN`. On activation the host records a new
 *   provider's declaration and models. It does not yet offer or call that
 *   provider (cinatra#5115, cinatra#5116). Older hosts do not record it.
 * 2.21.0: added optional `mcp.readStoredFile` — the bytes of a stored binary
 *   file, given to a connector's tool by reference during an agent run
 *   (cinatra#4893).
 * 2.22.0: added the optional connector manifest field `cinatra.signInMethods`
 *   — the ids of the sign-in methods whose OAuth client the connector supplies.
 *   The host checks and stores them at install. Core does not read them yet
 *   (cinatra#4526).
 * 2.23.0: added the optional `toolAnswerInput` on LLM adapters, its check, and
 *   two functions for core: one gives the text of a plain tool answer, one sorts
 *   the text, image and file parts of an answer for a model (cinatra#7742).
 * 2.24.0: added the optional `coreRecord` on an `objectTypes` claim of an
 *   artifact manifest: the kind of core record the rows of the type stand for
 *   (cinatra#8061). Older hosts refuse the field.
 * 2.25.0: added optional `settings` and `secrets` ports to
 *   `ExtensionDevSetupContext`. They end with the hook (cinatra#5574).
 * 2.26.0: removed the host service `@cinatra-ai/host:content-editor-dispatch` and
 *   its three types. A connector starts no content edit (cinatra#7789).
 * 2.27.0: added `withConnectionForCurrentCall` on the host connection gate: the
 *   host decides whether the current call may use a saved connection, around
 *   the connector's own read of it (cinatra#7169).
 * 2.28.0: added the optional second argument `host` of `generate` and `stream`
 *   of an LLM adapter. Its `finishToolAnswer` gives the finished parts of a
 *   tool's answer (cinatra#7758).
 *
 * 2.29.0: a tool registration (`HostMcpToolRegistration`) may state `records`,
 * the field of its result that the host stores as records of an object type an
 * artifact dependency owns. Additive optional field.
 *
 * 2.30.0: added the optional `storeEnvironmentKey` on `LlmProviderSurface`: the
 *   connector stores a key that the environment supplies, if none is stored yet.
 *
 * 2.31.0: added the optional `readStoredSettings` on `LlmProviderSurface`: the
 *   stored settings of a connection and whether a key is stored, never the key.
 *
 * 2.32.0: removed the host service `@cinatra-ai/host:blog-routing`, its type and
 *   the two blog project store types, and the blog connector registration slot
 *   (`setBlogConnectorProvider`, `registerBlogConnectorViaProvider` and their
 *   type). A blog site connector registers under the `blog-provider` capability
 *   (cinatra#4864).
 *
 * 2.33.0: added the optional `getServerForCall` on the host service of the
 *   outside MCP servers: the server of the calling connector whose connection
 *   the call takes (cinatra#7174).
 *
 * 2.34.0: removed the two provider connection host services and their two types.
 *   A connector keeps its connection in its own settings (cinatra#5114).
 */
export const SDK_EXTENSIONS_ABI_VERSION = "2.34.0" as const;

/**
 * The package `exports` subpaths every extension package must expose.
 * The extension-template scaffolds these; the loaders + manifest generator
 * resolve them. Not all kinds use every subpath
 * (`./setup-page`/`./settings-page` are connector/UI; `./mcp-module` is for
 * MCP-capability kinds) — `./register` is the one universal contract.
 */
export const EXTENSION_PACKAGE_EXPORT_CONTRACTS = [
  "./register",
  "./setup-page",
  "./settings-page",
  "./mcp-module",
] as const;

export type ExtensionPackageExportContract = (typeof EXTENSION_PACKAGE_EXPORT_CONTRACTS)[number];

/** Server-side activation: the privileged half. Runs under `server-only`. */
export type ExtensionServerEntry = {
  /** Called once at host activation with the granted port subset. */
  register(ctx: ExtensionHostContext): void | Promise<void>;
  /** Optional post-register hook (after all extensions registered). */
  bootstrap?(ctx: ExtensionHostContext): void | Promise<void>;
  /** Optional teardown for hot-reload / uninstall (runtime path). */
  destroy?(ctx: ExtensionHostContext): void | Promise<void>;
};

/** Admin/client-side activation: true client widgets only (no server-only). */
export type ExtensionAdminEntry = {
  /** Registers client surfaces (setup/settings pages) into the host admin. */
  register(host: unknown): void;
};

/** Config entrypoint: feature-flag + dynamic resolution (Strapi `config`). */
export type ExtensionConfigEntry = {
  /** Statically enabled? Host short-circuits activation when false. */
  enabled?: boolean;
  /** Optional dynamic resolution (e.g. enabled only when a dep is present). */
  resolve?(ctx: { installedPackages: ReadonlySet<string> }): boolean | Promise<boolean>;
};

/**
 * The normalized extension shape BOTH loaders produce. Either a unified module
 * exposing `register` directly, or the Strapi split (`server`/`admin`/`config`).
 */
export type ExtensionModule = {
  packageName: string;
  abiVersion: string;
  server?: ExtensionServerEntry;
  admin?: ExtensionAdminEntry;
  config?: ExtensionConfigEntry;
  /** Convenience: a top-level `register` is treated as `server.register`. */
  register?: ExtensionServerEntry["register"];
};

/** Author-facing helper: define a server entry with inferred typing. */
export function defineServerEntry(entry: ExtensionServerEntry): ExtensionServerEntry {
  return entry;
}

/** Author-facing helper: define a full module (split or unified). */
export function defineExtension(mod: Omit<ExtensionModule, "abiVersion">): ExtensionModule {
  return { abiVersion: SDK_EXTENSIONS_ABI_VERSION, ...mod };
}

/**
 * Host-side normalization helper used by both loaders before activation:
 * resolve a module's server entry whether it used the unified `register`
 * shortcut or the split `server` entrypoint.
 */
export function resolveServerEntry(mod: ExtensionModule): ExtensionServerEntry | null {
  if (mod.server) return mod.server;
  if (mod.register) return { register: mod.register };
  return null;
}

/**
 * Normalize a dynamically-imported `./register` module namespace into a full
 * `ExtensionModule`, used by BOTH loaders. CRITICAL: it preserves the WHOLE
 * activation shape — the split `server` entry, top-level `register`/`bootstrap`/
 * `destroy` exports, AND the `config` gate. (The earlier loader reduced an
 * import to just `{ register }`, silently dropping `bootstrap`/`destroy`/
 * `config` so the config gate never fired and post-register/teardown hooks never
 * ran.) Accepts either named exports (`export function register…`) or a
 * `defineExtension({...})` value on `default`. Returns null when no `register`
 * function is resolvable (the loader then records `no-server-entry`).
 */
export function normalizeServerModule(packageName: string, imported: unknown): ExtensionModule | null {
  if (!imported || typeof imported !== "object") return null;
  const ns = imported as Record<string, unknown>;
  // Support `export default defineExtension({...})` / a default ExtensionModule.
  const def = ns.default;
  const src =
    def && typeof def === "object" && ("register" in (def as object) || "server" in (def as object))
      ? (def as Record<string, unknown>)
      : ns;

  const config = (src.config ?? undefined) as ExtensionConfigEntry | undefined;
  let server = (src.server ?? undefined) as ExtensionServerEntry | undefined;
  if (!server) {
    const register = src.register as ExtensionServerEntry["register"] | undefined;
    if (typeof register === "function") {
      server = {
        register,
        bootstrap: typeof src.bootstrap === "function" ? (src.bootstrap as ExtensionServerEntry["bootstrap"]) : undefined,
        destroy: typeof src.destroy === "function" ? (src.destroy as ExtensionServerEntry["destroy"]) : undefined,
      };
    }
  }
  if (!server || typeof server.register !== "function") return null;
  return { packageName, abiVersion: SDK_EXTENSIONS_ABI_VERSION, server, config };
}

type SemverTriple = [number, number, number];

function parseSemverTriple(v: string): SemverTriple | null {
  const m = v.trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function cmpTriple(a: SemverTriple, b: SemverTriple): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

/**
 * Compute the [lower, upperExclusive) bounds a SUPPORTED range admits, or null if
 * the form is unsupported (→ fail closed). Supported forms (the ones extensions
 * realistically declare): exact `X.Y.Z`, bare/x-range `X` / `X.Y` / `X.x` /
 * `X.Y.x`, caret `^X[.Y[.Z]]`, tilde `~X[.Y[.Z]]`, and `>=X[.Y[.Z]]`. Major must
 * be ≥ 1 (the ABI's major-0 has different caret semantics; rejected). Comparators
 * other than `>=` (`<`, `>`, `<=`, `||`, hyphen ranges, pre-release) are rejected.
 */
function rangeBounds(range: string): { lower: SemverTriple; upper: SemverTriple | null } | null {
  const m = range.match(/^(\^|~|>=|=)?\s*(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?$/);
  if (!m) return null;
  const op = m[1] ?? "=";
  const maj = Number(m[2]);
  if (maj < 1) return null; // major-0 ABI semantics differ — fail closed
  const isWild = (t: string | undefined) => t === undefined || /^[xX*]$/.test(t);
  const min = isWild(m[3]) ? null : Number(m[3]);
  const pat = isWild(m[4]) ? null : Number(m[4]);
  const lower: SemverTriple = [maj, min ?? 0, pat ?? 0];
  if (op === ">=") return { lower, upper: null };
  if (op === "^") return { lower, upper: [maj + 1, 0, 0] };
  if (op === "~") return { lower, upper: min === null ? [maj + 1, 0, 0] : [maj, min + 1, 0] };
  // "=" / bare / x-range: the upper bound narrows with each specified component.
  if (min === null) return { lower, upper: [maj + 1, 0, 0] }; // "1" / "1.x"
  if (pat === null) return { lower, upper: [maj, min + 1, 0] }; // "1.2" / "1.2.x"
  return { lower, upper: [maj, min, pat + 1] }; // exact "1.2.3"
}

/**
 * SDK-ABI compatibility verdict the host injects as the loader's `abiCompatible`
 * for each record (consulting the manifest's declared `cinatra.sdkAbiRange`):
 * does the host's frozen ABI version SATISFY the extension's declared range?
 *  - absent / "" / "*"  → compatible (unpinned).
 *  - else: parse the range's [lower, upperExclusive) bounds and check the host is
 *    inside. FAIL CLOSED on an unsupported/malformed range OR a host outside the
 *    bounds (e.g. host 1.0.0 vs a range requiring ≥ 1.1.0 / 1.0.1 / ^2 → refused).
 * Host-generic: ^1.0.0 IS satisfied by a future host 1.5.0; ~1.0 / exact 1.0.0 are not.
 */
export function isSdkAbiRangeSatisfied(hostAbi: string, range: string | null | undefined): boolean {
  const r = (range ?? "").trim();
  if (r === "" || r === "*") return true;
  const host = parseSemverTriple(hostAbi);
  if (!host) return false;
  const bounds = rangeBounds(r);
  if (!bounds) return false; // unsupported / malformed → fail closed
  if (cmpTriple(host, bounds.lower) < 0) return false; // host below the floor
  if (bounds.upper && cmpTriple(host, bounds.upper) >= 0) return false; // host at/above the (exclusive) ceiling
  return true;
}
