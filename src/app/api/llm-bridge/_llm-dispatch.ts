import "server-only";

/**
 * Provider-aware dispatch resolver for /api/llm-bridge.
 *
 * Reads the optional `cinatra_llm` block from the bridge request body and
 * decides which provider + model the request should run against. Implements:
 *
 *   - preferredProvider is honored when its adapter is available; soft
 *     fallback only when no capabilityRequired gate is set; otherwise 503.
 *   - a capabilityRequired gate routes only to a provider whose activated
 *     declaration states that capability (`canProviderSatisfyCapability`);
 *     no provider is named here.
 *   - preferredModel must be in ALLOWED_MODEL_IDS[effectiveProvider];
 *     otherwise the resolver returns 400 model_provider_mismatch.
 *   - when cinatra_llm is undefined, the caller takes the legacy path with
 *     no extra arguments.
 *   - capability-only routing: when the step needs a capability or web search
 *     and preferredProvider is not honored, ask the instance's default provider
 *     first, then the others; only return 503 when none can (cinatra#6978).
 *
 * The helper is pure — all adapter resolution is injected by the route so
 * tests can mock `resolveProviderAdapter` without touching network or DB.
 */

import {
  ALLOWED_MODEL_IDS,
  LLM_PROVIDERS,
  canProviderSatisfyCapability,
  describeCapabilityRequirement,
  providerWebSearchStatement,
  type LlmProvider,
  type LlmCapability,
  type OasCinatraLlm,
} from "@cinatra-ai/agents";

// Capability matrix moved to the declared single source of truth
// (packages/agents/src/llm-provider-policy.ts). `canProviderSatisfyCapability`
// + `describeCapabilityRequirement` are imported above so the bridge resolver,
// the actionable error wording, and any future preflight all share ONE matrix.

// ---------------------------------------------------------------------------
// Media-branch helpers (pure; importable from tests)
//
// The exports below are deterministic helpers driving the media branch
// inside /api/llm-bridge route.ts. They live here (not route.ts) so vitest
// can drive them directly — Next.js restricts named imports from route files.
//
//   - The media types a provider accepts by file and the host names whose
//     URLs it reads itself are what the provider's ADAPTER states
//     (`mediaInput`, read by `readMediaInputStatement` below; cinatra#5113).
//     Core holds no list of its own. The host comparison is
//     `isUrlHostListed` in _url-validation.ts.
//   - MIME inference accepts only a type the adapter states, with no
//     audio/* / video/* wildcards. It falls back to URL pathname extension
//     when the Content-Type header is missing/unparseable, and the final MIME
//     must appear in the stated types or null is returned.
//   - The size cap uses a streaming reader that aborts mid-flight when
//     accumulated bytes exceed maxBytes, so oversize payloads never allocate
//     the full buffer. Content-Length is the fast-path short-circuit one
//     level up in route.ts.
// ---------------------------------------------------------------------------

/**
 * What core reads from an adapter's `mediaInput` statement: ONE answer, read
 * whole, that both the native-URL decision and the type check take.
 */
export type MediaInputStatement = {
  readonly mimeTypes: ReadonlySet<string>;
  readonly urlHosts: ReadonlySet<string>;
};

const NOTHING_STATED: MediaInputStatement = { mimeTypes: new Set(), urlHosts: new Set() };

// The contract's form of a media type entry: lowercase `type/subtype`, no
// parameters. Exactly one slash; each side starts with a lowercase letter or a
// digit and holds only lowercase letters, digits and the characters a
// registered media type name may hold (`!#$&-^_.+`). No uppercase, no
// whitespace, no semicolon.
// No flag: ^ and $ then match only at the input's ends, so a leading or trailing line break is refused; add no flag without the line-break tests.
const MEDIA_TYPE_FORM = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

// The contract's form of a host entry: one exact host name, lowercase, in its
// ASCII form. Labels of lowercase letters, digits and hyphens joined by single
// dots: no scheme, path, port, user part, wildcard, trailing dot, empty label
// or uppercase. A non-ASCII (internationalised) entry is not this form; such a
// host is listed in its ASCII (punycode) form.
// No flag: ^ and $ then match only at the input's ends, so a leading or trailing line break is refused; add no flag without the line-break tests.
const HOST_NAME_FORM = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;

// A list as the contract states it: an array whose every entry is a string of
// the given form. One entry that is not refuses the list (null). Duplicates are
// harmless (a set). No length cap: the contract states none.
function readEntryList(value: unknown, form: RegExp): ReadonlySet<string> | null {
  if (!Array.isArray(value)) return null;
  const entries = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || !form.test(entry)) return null;
    entries.add(entry);
  }
  return entries;
}

/**
 * Read the media input an adapter states (cinatra#5113), following the SDK
 * contract's `LlmMediaInputSurface`
 * (packages/sdk-extensions/src/llm-provider-adapter-contract.ts):
 *   - "`mimeTypes` — BY FILE. … Each entry is a bare media type
 *     (`type/subtype`, lowercase, no parameters)" — a REQUIRED list;
 *   - "`urlHosts` — BY URL. … Each entry is one EXACT host name, lowercase,
 *     without scheme, port, path or wildcard … Absent or empty ⇒ the provider
 *     reads no URL itself." — an OPTIONAL list.
 * Adapters are outside code, and the lists are compared with values from
 * outside (a fetched header, a URL), so the statement is valid as a whole or
 * refused as a whole. It is refused (no media type accepted AND no URL read by
 * the provider itself) when it is no object, its reading throws, `mimeTypes`
 * is missing or not a list, `urlHosts` is present but not a list, or ANY entry
 * of either list is not a string of the contract's form (MEDIA_TYPE_FORM,
 * HOST_NAME_FORM). With `urlHosts` absent the stated types are accepted and no
 * URL is read natively. The adapter's member is read ONCE; the one answer is
 * what both the native-URL decision and the type check read.
 */
export function readMediaInputStatement(adapter: unknown): MediaInputStatement {
  try {
    const statement: unknown =
      adapter !== null && typeof adapter === "object"
        ? (adapter as { mediaInput?: unknown }).mediaInput
        : undefined;
    if (statement === null || typeof statement !== "object") return NOTHING_STATED;
    const { mimeTypes, urlHosts } = statement as { mimeTypes?: unknown; urlHosts?: unknown };
    const types = readEntryList(mimeTypes, MEDIA_TYPE_FORM);
    if (types === null) return NOTHING_STATED;
    if (urlHosts === undefined) return { mimeTypes: types, urlHosts: new Set() };
    const hosts = readEntryList(urlHosts, HOST_NAME_FORM);
    if (hosts === null) return NOTHING_STATED;
    return { mimeTypes: types, urlHosts: hosts };
  } catch {
    // A statement whose reading throws (a getter, a proxy) states nothing.
    return NOTHING_STATED;
  }
}

// Pathname-extension → MIME map. Used only when the Content-Type header is
// missing or unparseable. Keys are lowercase pathname extensions including
// the leading dot. A mapped type counts only when the adapter states it.
const EXTENSION_MIME_MAP: ReadonlyMap<string, string> = new Map<string, string>([
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".m4a", "audio/mp4"], // NOTE: inferMimeTypeFromUrlOrHeader below filters
  // anything the adapter does not state to null; a type a provider does not
  // accept is surfaced by the route as HTTP 400 MEDIA-MIME-UNSUPPORTED.
  [".ogg", "audio/ogg"],
  [".flac", "audio/flac"],
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
  [".mov", "video/mov"],
  [".mpg", "video/mpeg"],
  [".mpeg", "video/mpeg"],
  [".3gp", "video/3gpp"],
  [".wmv", "video/wmv"],
  [".avi", "video/avi"],
  [".flv", "video/x-flv"],
]);

export function inferMimeTypeFromUrlOrHeader(
  url: string,
  contentTypeHeader: string | null,
  acceptedMimeTypes: ReadonlySet<string>,
): string | null {
  // Step 1 — try the header. Strip parameters (charset etc.) and lowercase, on
  // purpose: neither is part of the media type. Whatever that leaves can match
  // only an entry of the contract's form, the only kind the reader accepts.
  const headerMime =
    contentTypeHeader?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (headerMime && acceptedMimeTypes.has(headerMime)) {
    return headerMime;
  }

  // Step 2 — fall back to URL pathname extension.
  let pathname: string;
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    return null;
  }
  const dot = pathname.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = pathname.slice(dot);
  const mapped = EXTENSION_MIME_MAP.get(ext);
  if (mapped && acceptedMimeTypes.has(mapped)) {
    return mapped;
  }
  return null;
}

export const MEDIA_MAX_BYTES = 10 * 1024 * 1024; // 10 MB

export type StreamFetchResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: "exceeded"; bytesSeen: number };

export async function streamFetchWithSizeCap(
  response: Response,
  maxBytes: number,
): Promise<StreamFetchResult> {
  // Stream the response body chunk-by-chunk, aborting early if the
  // accumulated byte count crosses maxBytes. Never allocates the full buffer
  // for oversize payloads.
  if (!response.body) {
    // Defensive fallback — Response.body is non-null in modern Node runtimes
    // but the Web type union includes null. Buffer first, then check size.
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      return { ok: false, reason: "exceeded", bytesSeen: buf.byteLength };
    }
    return { ok: true, bytes: buf };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytesSeen = 0;
  // The loop must read until done or until the size cap fires. Each chunk is
  // a Uint8Array; we accumulate byteLength and bail on the first overflow.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      bytesSeen += value.byteLength;
      if (bytesSeen > maxBytes) {
        await reader.cancel("size-exceeded").catch(() => {
          // Cancel failure is non-fatal — we still return the overrun result.
        });
        return { ok: false, reason: "exceeded", bytesSeen };
      }
      chunks.push(value);
    }
  }
  // Concatenate the chunks into a single Uint8Array.
  const merged = new Uint8Array(bytesSeen);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

// ---------------------------------------------------------------------------
// Adapter availability probe — mockable seam for tests
// ---------------------------------------------------------------------------

export type AdapterAvailabilityProbe = (provider: LlmProvider) => Promise<boolean>;

/**
 * cinatra#6978: what one step needs of a provider, worked out once
 * (`readStepNeeds` in _step-needs.ts) and read by every road.
 */
export type StepNeeds = {
  /** The capability the step declares, if any. */
  readonly declared: LlmCapability | undefined;
  /** Capabilities the provider must state: the declared one, and `native_mcp` for a named MCP toolbox. */
  readonly capabilities: readonly LlmCapability[];
  /** The step names web search: a provider that states it cannot is out. */
  readonly webSearch: boolean;
  /** The requirement the adapter is told at the model call. */
  readonly adapterRequirement: LlmCapability | undefined;
};

export type StepRouting = {
  needs: StepNeeds;
  /** The one reading of the instance's default runtime (`scripted` is the test runtime). */
  defaultRuntime: () => Promise<{ provider: LlmProvider | "scripted" } | null>;
};

// ---------------------------------------------------------------------------
// Dispatch result — the discriminated outcome the route consumes
// ---------------------------------------------------------------------------

export type CinatraLlmDispatchOutcome =
  | {
      kind: "passthrough";
      // Back-compat: cinatra_llm undefined → null. Soft fallback (caller's
      // preferred provider unavailable AND no capability gate) → the
      // originally-requested provider id, so the route can log a single
      // machine-parseable warn line.
      requestedProvider: LlmProvider | null;
    }
  | {
      kind: "dispatch";
      effectiveProvider: LlmProvider;
      preferredModel: string | undefined;
      requestedProvider: LlmProvider | null;
      // True when the requested provider could not be honored AND no
      // capability gate forced a 503. The route logs a single warn line.
      softFellBack: boolean;
    }
  | {
      kind: "error";
      status: 400 | 503;
      body: Record<string, unknown>;
    };

// ---------------------------------------------------------------------------
// Resolver
// ---------------------------------------------------------------------------

export async function resolveCinatraLlmDispatch(
  cinatraLlm: OasCinatraLlm,
  isAdapterAvailable: AdapterAvailabilityProbe,
  /** cinatra#6978: the step's needs and the default asked first; without it only the declaration is read. */
  routing?: StepRouting,
): Promise<CinatraLlmDispatchOutcome> {
  const declared = cinatraLlm?.capabilityRequired;
  const capabilities = routing?.needs.capabilities ?? (declared ? [declared] : []);
  const webSearch = routing?.needs.webSearch ?? false;
  const gated = capabilities.length > 0 || webSearch;

  // Back-compat: no block and nothing needed, the caller takes the legacy path.
  // The null requestedProvider marks that no override was requested.
  if (!cinatraLlm && !gated) {
    return { kind: "passthrough", requestedProvider: null };
  }

  const requestedProvider: LlmProvider | null = cinatraLlm?.preferredProvider ?? null;

  // What the provider lacks of the step's needs, or null when it can run it.
  function lacking(provider: LlmProvider): LlmCapability | "web_search" | null {
    const capability = capabilities.find((c) => !canProviderSatisfyCapability(provider, c));
    if (capability) return capability;
    return webSearch && providerWebSearchStatement(provider) === false ? "web_search" : null;
  }

  function refusal(
    missing: LlmCapability | "web_search",
    effectiveProvider: LlmProvider,
  ): CinatraLlmDispatchOutcome {
    return {
      kind: "error",
      status: 503,
      body: {
        error: "capability_unsatisfiable",
        code: "CAPABILITY_UNSATISFIABLE",
        capability: missing,
        effectiveProvider,
        requestedProvider,
        // Actionable, human-readable guidance (shared SoT wording). The
        // WayFlow runtime surfaces a failing ApiNode's response body in the
        // task-failure text (RuntimeError), so this reaches the run's
        // RUN_ERROR instead of a generic "WayFlow task failed". The provider
        // is available but cannot satisfy the need.
        message:
          missing === "web_search"
            ? `This step uses web search, which the LLM provider "${effectiveProvider}" does not offer. ` +
              `Connect a provider that offers web search.`
            : describeCapabilityRequirement(missing, { incompatibleProvider: effectiveProvider }),
      },
    };
  }

  // Step 1 — try to honor the preferredProvider first.
  const preferred = cinatraLlm?.preferredProvider;
  const honored = preferred && (await isAdapterAvailable(preferred)) ? preferred : null;

  // Branch A — preferred provider honored.
  if (honored !== null) {
    // If the step needs something the honored provider cannot do, hard error.
    const missing = lacking(honored);
    if (missing) return refusal(missing, honored);
    return finalizeDispatch(honored, requestedProvider);
  }

  // Branch C — nothing needed, no honored provider.
  // If preferredProvider was set → soft fallback (signaled via the
  // requestedProvider field on passthrough so the route can log the warn).
  // Otherwise → plain back-compat passthrough.
  if (!gated) {
    return { kind: "passthrough", requestedProvider };
  }

  // Branch B — the step needs something. Never silently fall back: the default
  // provider first, then the others in their order, or 503.
  const runtime = (await routing?.defaultRuntime()) ?? null;
  // The test runtime stands for the default: tools a step names do not move it.
  if (runtime?.provider === "scripted" && !declared) return { kind: "passthrough", requestedProvider };
  const first = runtime && runtime.provider !== "scripted" ? runtime.provider : null;
  const order = first ? [first, ...LLM_PROVIDERS.filter((p) => p !== first)] : LLM_PROVIDERS;
  const connected = async (provider: LlmProvider) => provider === first || isAdapterAvailable(provider);

  for (const candidate of order) {
    if (lacking(candidate) || !(await connected(candidate))) continue;
    if (declared) return finalizeDispatch(candidate, requestedProvider);
    // A step that declares no capability keeps the default's own path, and a
    // model it names is not carried to another provider.
    if (candidate === first) return { kind: "passthrough", requestedProvider };
    return {
      kind: "dispatch",
      effectiveProvider: candidate,
      preferredModel: undefined,
      requestedProvider,
      softFellBack: false,
    };
  }

  // No connected provider can run the step. When it needs more than it declares,
  // name what a connected one lacks (the default first).
  if (routing && (!declared || capabilities.length > 1 || webSearch)) {
    for (const provider of order) {
      const missing = lacking(provider);
      if (missing && (await connected(provider))) return refusal(missing, provider);
    }
    // No provider is connected at all: the NO_LLM_PROVIDER answer stands.
    if (!declared) return { kind: "passthrough", requestedProvider };
  }
  const capability = declared as LlmCapability;
  return {
    kind: "error",
    status: 503,
    body: {
      error: "capability_unsatisfiable",
      code: "CAPABILITY_UNSATISFIABLE",
      capability,
      requestedProvider,
      // Actionable guidance (shared SoT wording) — no installed AND
      // configured connector provides this capability. Surfaced to the
      // run via the WayFlow task-failure text (see the note in `refusal`).
      message: describeCapabilityRequirement(capability),
    },
  };

  // ---------------------------------------------------------------------
  // Inner helper — runs Step 3 (model gate) and produces the dispatch outcome.
  // Hoisted out so both honored-path and capability-routed-path share the
  // model-gate logic without duplicating it.
  // ---------------------------------------------------------------------
  function finalizeDispatch(
    chosen: LlmProvider,
    requested: LlmProvider | null,
  ): CinatraLlmDispatchOutcome {
    const preferredModel = cinatraLlm?.preferredModel;
    if (preferredModel !== undefined) {
      const allowedForProvider = ALLOWED_MODEL_IDS[chosen];
      if (!allowedForProvider.includes(preferredModel)) {
        return {
          kind: "error",
          status: 400,
          body: {
            error: "model_provider_mismatch",
            code: "MODEL_PROVIDER_MISMATCH",
            preferredModel,
            effectiveProvider: chosen,
            allowedForProvider: [...allowedForProvider],
          },
        };
      }
    }
    return {
      kind: "dispatch",
      effectiveProvider: chosen,
      preferredModel,
      requestedProvider: requested,
      softFellBack: false,
    };
  }
}
