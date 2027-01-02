# @cinatra-ai/sdk-extensions

The Cinatra extension SDK — the **frozen author-facing ABI** every Cinatra
extension (agent, connector, skill, artifact, workflow) builds against.

It is intentionally a leaf, host-agnostic contract package: an extension
peer-depends on `react` / `next` / `@cinatra-ai/sdk-*` only and reaches every
privileged host capability through the injected `ctx` ports — never via a
`@/lib/*`, `@/components/*`, or `@/app/*` import.

## What it provides

- **`register(ctx)` host-port surface** (`ExtensionHostContext`) — the privileged
  ports the host injects at activation: `db`, `settings`, `secrets`, `nango`,
  `authSession`, `mcp`, `objects`, `jobs`, `notifications`, `ui`, `logger`
  (including the host-owned request/response `capture`), `runtime`,
  `capabilities`, and `telemetry`.
- **Manifest + dependency contracts** — the `cinatra.*` package-manifest shape,
  the dependency-graph types, and the package-export contract.
  Connectors can declare `cinatra.connectionKeys` and `cinatra.outsideSystem`.
  The latter takes a non-blank `name` and an optional boolean `ordinaryWord`
  (default `false`) indicating whether the name is also an ordinary word.
  The host checks and records the declaration as written.
- **Loader / registry types** — the shared activation driver and ABI-range check.

## ABI version

The SDK ABI is **`2.34.0`** (`SDK_EXTENSIONS_ABI_VERSION` in
[`src/register.ts`](src/register.ts) — the authoritative source of truth, also
mirrored as `cinatra.sdkAbiVersion` in this package's `package.json`). A CI gate
asserts this README, the `register.ts` constant, and the `package.json` field
all agree, so the documented ABI can never drift from the code.

### Versioning policy

The ABI is semantic-versioned independently of the npm package version (see
*ABI vs npm version* below):

- **MAJOR** — a breaking change to the author-facing contract: removing or
  changing the signature of an existing host port or its methods, the
  `register`/`bootstrap`/`destroy` lifecycle, or a manifest field — **and adding
  a new host port** (the port set is declared FROZEN in
  [`src/host-context.ts`](src/host-context.ts): `ExtensionHostContext` exposes
  every port as a required property, so a new port widens the surface every
  extension is type-checked against — a breaking change). An extension built
  against an older MAJOR is not guaranteed to activate.
- **MINOR** — a backward-compatible, *additive* change: a new **optional** method
  on an existing host port. Extensions built against an older MINOR keep working
  unchanged; only those that need the new method must raise their declared range
  (or feature-detect it). If a minor release also makes a payload field
  mandatory, its changelog entry names the field and payload builders must
  include it in that release.
- **PATCH** — documentation/typing clarifications with no surface change.

An added **optional** manifest field that no host reads differently (every host
accepts, refuses and does the same with and without it) takes no ABI bump; its
section below says "NOT part of the ABI".

### ABI changelog

- **`2.0.0`** — added the `telemetry` host port (metered connectors).
- **`2.1.0`** — added optional `mcp.getPublicBaseUrl`.
- **`2.2.0`** — added optional `nango` render-time getters: `getStatus`,
  `getFrontendConfig`, `getPrimarySavedConnection(s)`, `listConnectionRecords`.
- **`2.3.0`** — added optional `logger.capture`/`logger.captureDirectory` —
  host-owned request/response log capture (replaces extension-side `node:fs`
  logging, cinatra#981).
- **`2.4.0`** — added optional `objects.resolveType` — the edge-bound CONSUME
  side of `objects.registerType` (an extension edge-bound to a non-default
  side-by-side version of an object-type-registering package resolves THAT
  version's descriptor, fail-closed; cinatra#1392).
- **`2.5.0`** — added optional `delegatedChat` on BOTH MCP registration
  shapes — `HostMcpToolRegistration` (the `mcp.registerTool` argument) and the
  manifest-discovered `ExtensionMcpToolConfig`. A registration may declare how
  it means its primitive to be used on the delegated chat surface:
  `"read" | "discovery" | "dispatch" | "none"`. The declaration can only
  **narrow** — it is never authorization on its own, an unreadable value
  normalizes to `"none"`, and the host's family denies, destructive-verb
  backstop and admission decision remain authoritative (cinatra#2771).
- **`2.6.0`** — added optional `capabilities.resolveChosenProvider(capability)`.
  It answers the provider the host chooses for a capability: the provider
  configured on the instance when it is registered, else the only registered
  provider — `{ kind: "chosen", providerId }`, or `{ kind: "none" }` /
  `{ kind: "ambiguous" }` (several registered, no valid choice). The answer
  carries only the provider's package name (cinatra#5120).
- **`2.7.0`** — added three transport-named `SkillDeliveryMode` members:
  `hosted_shell`, `system_prompt_inline` and `provider_container`. The
  vendor-named members they replace stay in the union as deprecated legacy
  names; the host reads them as their transport name. They are removed with
  the next MAJOR (cinatra#5111, cinatra#5128).
- **`2.8.0`** — added optional `readConfigurationPresence()` on the host
  Google OAuth service (`HostGoogleOAuthService`): `present`, `absent` or
  `unknown` for the application's Google OAuth client, as a new object with
  the one key `state` (any other answer of the source reads as `unknown`), read
  the way the host's connection preflight reads it. From this version the host
  context's `ctx.abiVersion` reports this ABI, the value the loader admits
  `sdkAbiRange` against; it had stayed at `2.4.0` since 2.5.0 (cinatra#5319).
- **`2.8.1`** — PATCH, a typing clarification with no surface change: the
  `options` of `HostGoogleOAuthService.apiFetch` now name `signal` (an
  `AbortSignal`). The host already passed it to the Google request; a caller
  that limits its own work in time can cancel the call (cinatra#5169).
- **`2.9.0`** — the optional `outward` of BOTH MCP registration shapes
  (`HostMcpToolRegistration` and `ExtensionMcpToolConfig`) takes the value
  `"none"`. A tool now has three states: `outward: {}` states that it acts
  outward (it sends, publishes, or writes into an outside system that other
  people see); `outward: "none"` states that it does not (it only reads, or
  changes only the instance's own records); without the field nothing is
  stated. Any other value the host cannot read counts as outward. The
  statement is never authorization: a tool the host names itself stays held.
  An older host that reads `outward` cannot read `"none"` and holds the tool
  during an agent run, so a connector that states it needs a host with this
  ABI (cinatra#4515).
- **`2.10.0`** — added the optional `skillDeliveryTransport` key of the
  `cinatra.llmProvider` block (`hosted_shell`, `system_prompt_inline` or
  `provider_container`): the transport a provider connector's skills reach the
  model through. Core reads a declared transport before its own provider map;
  without one, nothing changes (cinatra#5112).
- **`2.11.0`** — added the optional `attachmentInput` member of the LLM
  provider adapter (`LlmProviderAdapter`) and its check
  `validateLlmAttachmentInput`: per model, the file types a provider takes as
  attachments, their size limit, the adapter's own label for the resolved
  file, how long an uploaded file may be reused, and whether the provider's
  file reference is a URL. Core read a declared value before its own rules
  at first; since core's own rules left (cinatra#5113), the declared value is
  the only rule, and an adapter without one takes no attachment as a file.
  This version is also the first to carry the
  optional `mediaInput` member of the adapter (the media types and URL hosts
  a provider accepts as media input), added without a version raise
  (cinatra#5113).
- **`2.12.0`** — added the optional connector manifest field
  `cinatra.connectionKeys`: a list of unique non-empty strings, the keys under
  which the host stores the connector's connections. A host of this ABI checks
  the value at install and in the conformance check; it does not read it yet
  (cinatra#5317).
- **`2.13.0`** — added the provider types of four capability ids, registered
  through `ctx.capabilities`: `ConnectorReadinessProvider`
  (`connector-readiness`), `ConnectionServiceSetupProvider`
  (`connection-service-setup`), `SignInClientProvider` (`sign-in-client`) and
  `SourceRepositoryProvider` (`source-repository`); the optional `readPricing`
  member of `LlmProviderSurface`. Types only: a host of this ABI does not read
  them yet (cinatra#5329).
- **`2.14.0`** — added optional `annotations` on `HostMcpToolRegistration`
  (the `mcp.registerTool` argument), with the type `ExtensionMcpToolConfig`
  already carries (`ExtensionToolAnnotations`): the five tool markings of the
  MCP standard revision 2026-07-28, `title`, `readOnlyHint`,
  `destructiveHint`, `idempotentHint` and `openWorldHint`. The host passes a
  registration's markings to `tools/list` unchanged on both registration
  shapes. Declare all five on every tool: core's border check fails a new tool
  without them, and a tool marked `readOnlyHint: true` together with
  `destructiveHint: true` (cinatra#6423).
- **`2.15.0`** — added the types of the `model-price-list` capability,
  registered through `ctx.capabilities`: `ModelPriceListProvider`, with the one
  read `readPriceList()`, and its rows `ModelPriceListRow` (provider, model,
  input, output and optional cached-input price per million tokens, in US
  dollars). The host asks the chosen provider, checks every row and stores the
  prices; a failed or empty answer changes no stored price (cinatra#5066).
- **`2.16.0`** — added optional `providerPackageName` on the `routing` argument
  of `HostEmailRoutingService.saveSentEmailObject`: the package of the provider
  that sent. The host keeps it on the sent-email record, so that a later reply
  lookup can name that provider when two of them share a connector id
  (cinatra#5121).
- **`2.17.0`** — added `HostServiceUsageEvent`, a third event of
  `ctx.telemetry.emitUsage`, with `source: "service"`: a billed call to an
  outside service that carries its own cost in US dollars (`null` when it is
  not known), the unit the service bills for and the quantity. The host stores
  the cost as given under the package name of the emitting extension; it drops
  a malformed event and counts it in its log (cinatra#5066).
- **`2.18.0`** — added the optional connector manifest field `cinatra.outsideSystem` (cinatra#7560).
- **`2.19.0`** — added optional `describeWorkspace()` on `CrmConnector`: the
  CRM's own id of the workspace the connection reaches now, never an address.
  A CRM without workspaces leaves it out. `CrmPointerWritePayload` has two new
  mandatory fields, `providerId` and `workspaceId`. Anyone building the payload
  must send both, using `null` for `workspaceId` when the CRM names no workspace
  (cinatra#7129).
- **`2.20.0`** — the `provider` field of `cinatra.llmProvider` accepts any id
  that matches `LLM_PROVIDER_ID_PATTERN`. On activation the host records a new
  provider's declaration and models. It does not yet offer or call that provider
  (cinatra#5115, cinatra#5116). Older hosts do not record it.
- **`2.21.0`** — added optional `readStoredFile` on `ctx.mcp`: a connector's
  tool that was called with a reference to a stored binary file gets the file's
  bytes from the host, so the model never carries them. It works only during an
  agent run. The host judges the read by that run and rejects with a readable
  sentence and a stable `code` (`HostStoredFileRefusalCode`); the tool names the
  exact media types and the size it takes, and the host hands over at most
  25 MiB (cinatra#4893).
- **`2.22.0`** — added the optional connector manifest field
  `cinatra.signInMethods`, a non-empty list of unique sign-in method ids for
  which the connector supplies the OAuth client. The host checks the ids at
  install and stores them on the installation row. Core does not read them yet
  (cinatra#4526).
- **`2.23.0`** — the optional `toolAnswerInput` on an LLM adapter states which
  media types each model takes in the answer of a tool or in a following
  message, and the largest file (`maxBytes`). `validateLlmToolAnswerInput` checks
  it. `llmToolAnswerText` gives the text of a plain tool answer, and
  `prepareLlmToolAnswer` sorts the text, image and file parts that core hands
  over (cinatra#7742).
- **`2.24.0`** — added the optional `coreRecord` on an `objectTypes` claim of an
  artifact manifest: the kind of core record the rows of the type stand for
  (`dashboard` is the only kind today). Only the package that owns the type may
  declare it. A kind the host does not know is refused at install, and older
  hosts refuse the field (cinatra#8061).
- **`2.25.0`** — added optional `settings` and `secrets` ports to
  `ExtensionDevSetupContext`. They serve the install owner's organization
  (cinatra#5574). When the hook returns a status or throws, both ports close in
  that same step. If it returns a promise, they close in the host's first step
  after it settles. The host waits for calls already started to finish. Both
  ports refuse every later call. A hook that never answers keeps its ports.
  The host prints text from `log` and the hook's status as written, so keep
  secrets out of both.
- **`2.26.0`** — removed the host service
  `@cinatra-ai/host:content-editor-dispatch` with its types
  `HostContentEditorDispatchService`, `WidgetActorContext` and
  `WidgetActorOverride`. A connector starts no content edit: an edit from a
  website goes through the assistant. A connector that still looks the service
  up finds no provider (cinatra#7789).
- **`2.27.0`** — added `withConnectionForCurrentCall` on the host connection
  gate. A connector passes the connector key, the connection id, a source word
  and its own read of the connection. The host decides for the current call,
  runs the read, decides once more and only then returns what was read. A call
  that the person makes is answered, only for a key that the asking connector
  alone declares. A call of an agent run is refused (cinatra#7169).
- **`2.28.0`** — added the optional second argument `host` of `generate` and
  `stream` of an LLM adapter, with the function `finishToolAnswer`. The host gives
  it to an adapter that states `toolAnswerInput`. The adapter hands over the tool
  it ran and the result, and sends the parts it gets (cinatra#7758).
- **`2.29.0`** — a tool registration may state `records` (`typeId`,
  `resultField`): after a successful call the host stores what the result holds
  as records of a type an artifact dependency owns (the dependency states `kind: "artifact"`). Only a type with a record
  identity is stored: its manifest names it with `x-cinatra-identity` in the
  type's schema; the named fields are non-empty strings. A declaration the host
  cannot use (unreadable, or on a tool marked `readOnlyHint`) is not refused: the
  tool runs, nothing is stored and the host logs one warning. Only the default
  version of a package stores. The host takes such a tool's result once, as plain
  data, and that copy is what is stored and sent on. A type no artifact dependency owns is refused at the
  save, with a logged reason, and the call succeeds. Additive optional field.
- **`2.30.0`** — added the optional `storeEnvironmentKey` on
  `LlmProviderSurface`: the connector stores a key that the environment supplies,
  if none is stored yet. A stored key stays, also one that cannot be read, unless
  the host passes `replace`. The host does not call it yet (cinatra#5114).
- **`2.31.0`** — added the optional `readStoredSettings` on
  `LlmProviderSurface`: the stored settings of the connection and whether a key
  is stored, never the key. The host does not call it yet (cinatra#5114).
- **`2.32.0`** — removed the host service `@cinatra-ai/host:blog-routing`, its type
  and the two blog project store types, and the blog connector registration slot
  (`setBlogConnectorProvider`, `registerBlogConnectorViaProvider` and their type).
  A blog site connector registers under the `blog-provider` capability through
  `ctx.capabilities` (cinatra#4864).
- **`2.33.0`** — added the optional `getServerForCall()` on the host service
  `@cinatra-ai/host:external-mcp-registry`. A connector that keeps its saved
  connections as outside MCP servers gets the server whose connection the call
  takes, or `null`: the person's own first, else the only one that is shared with
  them. It rejects with `severalSharedConnections: true` when several are shared.
  `resolveBearer` gives the key of such a server only to the connector that saved
  it, for a call that may use the connection (cinatra#7174).
- **`2.34.0`** — removed the two provider connection host services and their
  two types. A connector keeps its connection in its own settings. A connector
  that still looks one of them up finds no provider (cinatra#5114).

### ABI-evolution policy

The port surface is **frozen**, but it evolves under a fixed policy. Each host
port carries a lifecycle **tier** (exported as `HOST_PORT_TIER`, a
`Record<HostPortName, HostPortTier>`; the derived reserved set is
`RESERVED_HOST_PORTS`):

| Tier | Meaning | Granting it |
| --- | --- | --- |
| `stable` | Wired, frozen, safe to use. | Returns the real host impl. |
| `reserved` | Declared in the frozen surface but **not wired** yet. | Fail-loud at runtime (`"not-implemented"`) until a future MINOR wires it. |

Today only **`db`** is `reserved` (the scoped, least-privilege escape hatch —
config goes through `settings`, credentials through `secrets`). An extension may
list a `reserved` port in `cinatra.requestedHostPorts`, but the manifest
generator **warns** (it is not build-blocked) and any access throws at runtime.

How the tier governs the version bump:

- **Adding a NEW port** → ABI **MAJOR**. Older hosts don't have it; an extension
  needing it is correctly skipped on a host below the new major.
- **Wiring a `reserved` → `stable` port** → ABI **MINOR**. The port already
  exists in the surface; an older host simply fail-louds it, and an extension
  that needs the wired behaviour declares the floor (`>=` the wiring minor).
- **Removing or reshaping a port** (changing its method signatures or privilege
  model) → ABI **MAJOR**.

`HOST_PORT_TIER` is the **canonical** tier table. The host's grant-aware factory
derives its `"not-implemented"` branch directly from it (in-process, a real TS
import). The build-time manifest generator (`scripts/extensions/generate-extension-manifest.mjs`)
runs under bare Node and cannot import the TS SDK, so it keeps a **literal mirror**
of the derived `reserved` set for its warning — that mirror is not trusted blindly:
a vitest parity test (`scripts/extensions/__tests__/host-port-tiers-parity.test.ts`)
asserts it exactly equals the SDK's derived `RESERVED_HOST_PORTS`, so any drift
fails CI. Wiring a reserved port is a one-line tier flip in `HOST_PORT_TIER` (the
host factory follows automatically); the generator's mirror is the one parity-guarded
copy you also update, and the test will flag it if you forget.

#### Future direction (not yet built)

- **Minimum-minor type folding** — making the optional MINOR-added methods (e.g.
  the 2.2.0 `nango` render getters) *non-optional* on the ctx type when an
  extension declares a high-enough `sdkAbiRange`, so the type system enforces the
  floor instead of feature-detection. This is a **breaking** type change (it
  would require an ABI 3.0); the policy is documented here, the type is deferred.
- **Grant-typed ctx** — a `ctx` parameterized by the manifest's
  `requestedHostPorts` so an ungranted port is a *compile-time* error rather than
  a runtime fail-loud. Deferred; runtime grant enforcement remains the boundary.

### Declaring a compatible range (`cinatra.sdkAbiRange`)

A server-entry extension pins the host ABI range it needs via
`cinatra.sdkAbiRange` in its package manifest; the loader refuses to activate an
extension whose declared range the host ABI does not satisfy
(`isSdkAbiRangeSatisfied` in [`src/register.ts`](src/register.ts)). The check is
**fail-closed**: an unsupported/malformed range, or a host ABI outside the
range's bounds, is refused.

Supported grammar (exactly what the loader accepts — anything else is rejected):

The bounds are `[lower, upperExclusive)` — the host ABI satisfies the range when
it is at or above `lower` and strictly below `upper` (a `∞` upper means no
ceiling):

| Form | Example | Satisfied by host ABI in |
| --- | --- | --- |
| Absent / `""` / `*` | *(unset)* | any (unpinned) |
| Exact | `2.2.0` (or `=2.2.0`) | `[2.2.0, 2.2.1)` |
| Bare major / x-range | `2`, `2.x`, `2.*` | `[2.0.0, 3.0.0)` |
| Minor x-range | `2.2`, `2.2.x`, `2.2.*` | `[2.2.0, 2.3.0)` |
| Caret (major only) | `^2` | `[2.0.0, 3.0.0)` |
| Caret (minor/patch) | `^2.2`, `^2.2.0` | `[2.2.0, 3.0.0)` |
| Tilde (major only) | `~2` | `[2.0.0, 3.0.0)` |
| Tilde (minor/patch) | `~2.2`, `~2.2.0` | `[2.2.0, 2.3.0)` |
| Minimum | `>=2`, `>=2.2.0` | `[2.0.0, ∞)`, `[2.2.0, ∞)` |

Notes that match the loader exactly:

- An operator may be followed by whitespace (`^ 2.2.0` is accepted).
- The `=` prefix is optional and equivalent to omitting it: a *full* `=2.2.0`
  is an exact pin, while a *partial* `=2` / `=2.2` widens exactly like the bare
  `2` / `2.2` x-range rows above (it does **not** narrow to an exact match).
  Prefer the bare spellings for clarity.
- The MAJOR must be **≥ 1** — major-`0` ranges are rejected (the ABI's major-`0`
  caret semantics differ; fail-closed).
- Any other comparator — `<`, `>`, `<=`, OR (`||`), hyphen ranges (`1 - 2`), and
  pre-release/build tags (`-rc.1`, `+meta`) — is **not** supported and is
  refused. The host ABI version is compared on its `MAJOR.MINOR.PATCH` prefix.

### Range-declaration guidance

Pick the *loosest* range that still guarantees the surface you use:

- Use **only** the frozen base surface? Declare `^2` (or `>=2.0.0`) — you ride
  every additive MINOR for free and only a MAJOR can lock you out.
- Need an **optional** method added in a MINOR? Either **feature-detect** it
  (`if (ctx.mcp.getPublicBaseUrl) …`) and keep `^2`, or declare the floor that
  guarantees it: `>=2.1.0` for `mcp.getPublicBaseUrl`, `>=2.2.0` for the `nango`
  render-time getters, `>=2.3.0` for `logger.capture`/`logger.captureDirectory`.
  Feature-detection keeps your extension installable on older hosts; a hard
  floor refuses activation there instead.
- Avoid exact (`2.2.0`) and tilde-minor (`~2.2`) pins unless you genuinely
  cannot tolerate a forward MINOR — they reject a perfectly compatible newer
  host.

### ABI vs npm version

The ABI version (`SDK_EXTENSIONS_ABI_VERSION`) and this package's npm `version`
are **independent** numbers: the ABI tracks the author-facing contract, the npm
`version` tracks releases of this package. They are not kept in lockstep — read
the host ABI an extension targets from `cinatra.sdkAbiRange`, never from a
package version. This package is currently `private: true` (not published); when
the types-only SDK split ships, the published npm version will carry its own
semver and the ABI changelog above remains the contract record.

### Testing against the ABI

`register(ctx)` is pure dependency injection — every privileged capability
arrives on `ctx`. A unit test constructs a fake `ExtensionHostContext` with just
the ports the extension touches (stub the methods you call; omit the rest) and
asserts your registrar wires them correctly — no live host, DB, or network. For
a port whose method talks to a local service in integration tests, point it at a
mock server on an ephemeral `localhost` port and inject that port through the
stubbed `ctx`; nothing about the ABI requires a fixed port.

## `cinatra.devSetup` — the connector-owned dev-provisioning hook (NOT part of the ABI)

A connector MAY declare `cinatra.devSetup` (a package-relative module path,
recommended `./src/dev-setup`) whose module exposes a single `runDevSetup(ctx)`
entry (`ExtensionDevSetupModule` in [`src/dev-setup.ts`](src/dev-setup.ts)). On
a **dev boot only**, the host's dev-only orchestration shell discovers each
materialized connector declaring the hook, imports it, and invokes it
**idempotently** to wire the connector's OWN local docker fixture (mint a
credential, register an instance row, push a widget config) — core owns the
orchestration mechanism, the connector owns its vendor provisioning
(cinatra#976, epic cinatra#978 wave W-D).

Key properties, per the contract module:

- **Dev-only, localhost-only, soft-fail.** The shell runs fire-and-forget under
  `CINATRA_RUNTIME_MODE === "development"`; a hook never throws to the shell —
  it returns a `created` / `already-wired` / `skipped` / `error` status, so one
  connector's docker hiccup never blocks dev boot.
- **Host-supplied IO.** The imperative IO a hook needs (argv-based
  `docker exec` capture, HTTP/container probes, loopback checks) arrives on
  `ctx.helpers` — a connector never imports `node:child_process` (or `node:fs`)
  for provisioning.
- **Resolve-only capabilities.** `ctx.capabilities` is the same string-keyed
  `resolveProviders` shape as the `register(ctx)` port, but read-only by
  contract: a devSetup hook only RESOLVES host services, never registers one.
- **Distinct from `cinatra.devFixtures`** — that sibling key is DECLARATIVE
  demo data (`setting`/`object` surfaces); devSetup is IMPERATIVE provisioning
  that cannot be expressed as static data.
- **NOT part of the frozen `register(ctx)` ABI.** The devSetup context is a
  separate, host-owned, dev-only shape; changing it is a dev-DX concern, not an
  SDK ABI break.

## `cinatra.category` — the category of a connector (NOT part of the ABI)

A connector MAY declare the category it belongs to (cinatra#7137). The host reads
this field, and nothing else, to know it; a connector without the field belongs to
no category.

The category connector, the one agents talk to, declares what each provider must supply.

```json
{
  "category": {
    "is": "example",
    "label": "Example",
    "providers": { "capability": "example-provider", "functions": ["findItem", "saveItem"] }
  }
}
```

`providers` is required beside `is` when `needsProvider` is true or omitted.
If the connector works without a provider, set `"needsProvider": false` and
omit `providers`. Only two keys belong in `providers`, both required.

- `capability` is the opaque ID under which providers register. Write a non-empty
  string without whitespace.
- `functions` lists the functions of a provider without which the category
  connector cannot work. Leave out a function it calls only when the provider
  has it. Write at least one name and list each name once. A name is what
  JavaScript accepts as a method name, so a letter of any alphabet counts.

A provider declares `"category": { "provides": ["example"] }`. It can name
several categories. Only a connector declaring `is` can set `label`,
`needsProvider` or `providers`. The check validates the declaration's form
without comparing it with a registration.

A category name starts with a lower-case letter and has only lower-case letters and
digits, with single hyphens between them. A connector cannot be the category connector and a provider of the
same category. A value of another form is refused at install and by the
conformance check.

A category has one category connector. A second one is refused at install, and
when an archived or moved one would count beside it, unless the two are installed
for different organizations only. Two of them built into one image stop the
manifest generator.

## `cinatra.settingsOwner` — who owns a connector's settings (NOT part of the ABI)

Settings include everything the connector saves, including keys and connections.
Use `"person"`, `"organization"` or `"installation"` for settings that belong to
one person, one organization or the whole installation. When each stored row
states its own owner, list at least two different values, each only once.

The host reads ownership only from this field. A connector that saves nothing
leaves it out. For a connector with a setup page, the check reports a missing
field as an advisory. A missing value never implies any of the three owners.

## `cinatra.llmRequirements` — what an agent needs from a model provider (NOT part of the ABI)

An agent package can state in `package.json` what its flow needs: a list with one
item for each different need, holding `preferredProvider`, `capabilityRequired`
(`media_input`, `function_tools` or `native_mcp`) or both. A provider id has 1 to
64 characters: lowercase letters and digits, in groups joined by single hyphens.
The type takes any text there; an entry with another id is badly formed.

```json
"llmRequirements": [{ "preferredProvider": "gemini", "capabilityRequired": "media_input" }]
```

The flow (`cinatra/oas.json`) stays the source of truth. A package that the
application publishes gets the entry from its flow; a flow that states no need
gets none. The conformance check reports a missing, different or badly formed
entry: as an advisory in CI, and as an error that refuses the package when it
judges a submission. An installation says nothing of it. When a need in the flow cannot be read,
no missing or different entry is reported; a badly formed one still is.
The entry is no dependency on a connector, and no host chooses a model by it.

## `cinatra.pairedBrand` — a card drawn paired with Cinatra (NOT part of the ABI)

A connector MAY declare the name of the brand it connects in both directions, for
example `"pairedBrand": "Example"`. Its card then shows the declared logo, an arrow
and the Cinatra mark, and names the brand for screen readers. Without the field, or
with a blank value, the card shows the logo alone.

## `cinatra.devServices` — the connector's development services (NOT part of the ABI)

A connector MAY declare `cinatra.devServices`: the package-relative path of one
compose file (recommended `./dev-services/compose.yml`) that starts the demo copy
of the outside system it talks to (cinatra#5374). The demo setup
(`make setup-demo`) reads the field from the cloned connectors, checks the file
and runs `docker compose up -d --wait` on it, so give each service that others
wait for a `healthcheck`. `devSetup` then connects to the running service.

The path is refused when it is not a string, is absolute, leaves the package or
does not name a `.yml` or `.yaml` file ([`src/dev-services.ts`](src/dev-services.ts)).

The compose file is checked against a fixed list of permitted keys
([`scripts/dev-services.mjs`](../../scripts/dev-services.mjs)), after YAML merge
keys are resolved. Any other key refuses the file by name:

- top level: `name`, `services`, `volumes`, `networks`;
- service: `image`, `build`, `pull_policy`, `container_name`, `command`,
  `entrypoint`, `environment`, `env_file`, `volumes`, `ports`, `networks`,
  `extra_hosts`, `depends_on`, `healthcheck`, `restart`, `profiles`;
- build: `context`, `args`;
- network: `driver`;
- volume: none.

Inside a service, `healthcheck` takes `test`, `interval`, `timeout` and
`retries`, a dependency takes `condition`, a joined network takes `aliases`, and
an env file takes `path` and `required`. The list has what the connectors' files
use. It grows only by a reviewed change that also adds the rule for the value.

The values:

- `name:` is the compose project. Neither another connector nor the
  application's own stack uses it. It and the names of volumes and networks have
  lower case letters, digits and `-`; a network is not named `host`, `none`,
  `bridge` or `default`;
- a port is on the loopback interface: `"127.0.0.1:3999:80"`. The address is
  written out, the port may be a variable;
- a mount is `"<source>:/<target>"`, with or without `:ro`. The source is a
  volume this file declares, or a path in the file's own folder, never the Docker
  socket;
- build contexts and env files come from that folder too. All these paths are
  written without a variable, also not one with a safe default;
- a service joins only networks this file declares, with the driver `bridge`;
- `environment` and `args` are mappings that give every name a value.

A refused file is named with its reasons and not started; the setup goes on.
Development only: no loader, install or production deployment reads the field.

## `cinatra.envOverrides` — manifest-declared env-first settings/secrets keys

An extension may declare `cinatra.envOverrides` (cinatra#982): a map from a
process-environment variable NAME the host process reads to the
`settings:`/`secrets:` key it overrides, e.g.
`{"NANGO_SERVER_URL": "settings:serverUrl", "NANGO_SECRET_KEY": "secrets:secretKey"}`.
The HOST's `settings`/`secrets` port implementation then serves that key
**env-first-else-DB** — the env-var names live in the extension's own manifest,
never in core, so core stays vendor-free. Security guard (validated host-side
by [`src/env-overrides.ts`](src/env-overrides.ts), never trusted unvalidated):
a marketplace extension may claim only a NAMESPACED env key
(`CINATRA_EXT_<PKG>_*`, derived from its own package name); a legacy
(non-namespaced) name is honored only for a `resolution: "required"` system
extension.

## `cinatra.serverEntry` — published packages ship BUILT artifacts

A runtime-store-installed package's `cinatra.serverEntry` must resolve —
exports-map key first, else literal `./`-relative path — to an existing
`.mjs`/`.cjs`/`.js` file inside the package (the recommended published shape
is a top-level `register.mjs` with `cinatra.serverEntry: "./register.mjs"`).
TypeScript source, extensionless, and missing entries are refused at install
time. Full normative contract, error families, and the operator refresh
runbook: [`docs/internals/contracts/extension-server-entry-contract.md`](../../docs/internals/contracts/extension-server-entry-contract.md).

## Public surface is types-first (the host bus stays fenced)

The package root (`@cinatra-ai/sdk-extensions`) is the **types-first author
surface**: the `register(ctx)` ports, the manifest/dependency contracts, the
loader/register helpers, and the per-concern `Host*Service` / provider **TYPES**
an extension uses to type a capability `impl` resolved from `ctx.capabilities`.

The host service-bus **addressing constants** — the `@cinatra-ai/host:*`
capability ids the host registers per-concern service impls under
(`HOST_CONNECTOR_SERVICE_CAPABILITIES`, `NANGO_SYSTEM_CAPABILITY`,
`*_CAPABILITY` / `*_CAPABILITY_ID`) — are **host-internal** and are NOT on the
public root. They live behind the host-only `@cinatra-ai/sdk-extensions/internal`
subpath. An extension never value-imports them: it inlines the capability-id
string literal (the host-peer value-import ban) and types the `impl` against the
public TYPE. Two gates keep the root constant-free:

- `scripts/audit/sdk-public-surface-ban.mjs` — static source-text gate over
  `src/index.ts` (fail-closed for any `*_CAPABILITY` / `*_CAPABILITY_ID`),
- `src/__tests__/public-surface.test.ts` — runtime reachability proof.

## Allowed first-party dependencies

A Cinatra extension's only permitted `@cinatra-ai/*` **code** dependencies are
the SDK packages: this package and `@cinatra-ai/sdk-ui` (visual primitives).
Everything else is reached through a `ctx` port.

## Schema migrations (`cinatra.migrationsDir`)

A **trusted-signed** extension that owns Postgres tables ships **standard
[node-pg-migrate](https://github.com/salsita/node-pg-migrate) migrations** —
the same engine, options, and shared ledger the host core uses (cinatra#115/#118).
The HOST runs them; the extension never receives a DB handle.

### Declaring

Point `cinatra.migrationsDir` at a package-relative directory of migration
modules:

```jsonc
{
  "name": "@acme/crm-connector",
  "cinatra": {
    "kind": "connector",
    "serverEntry": "./register.mjs",
    "migrationsDir": "cinatra/migrations"
  }
}
```

> The pre-#118 declarative JSON-DSL field (`cinatra.migrations`) is **retired**
> and rejected fail-closed at install, boot, and hot-activate.

The host pins identity before any DDL: the materialized `package.json`'s
`name` must match the trusted package identity of the install/loader record
exactly, or the migration preflight refuses the package.

### Naming — the per-source ledger namespace

Every module in the directory must be named

```
ext_<scope>_<pkg>__NNNN_<short-description>.mjs
```

- `ext_<scope>_<pkg>__` derives from the package name: `@acme/crm-connector`
  → `ext_acme_crm-connector__`. The package name MUST be scoped and
  lowercase kebab-case (`[a-z0-9-]` segments — no underscores or dots);
  anything else has no derivable namespace and is refused.
- `NNNN` is a zero-padded, strictly increasing 4-digit sequence (`0001`, …),
  unique within your package. Shipped migrations are immutable — never
  renumber, edit, or delete one; supersede it with a new sequence number.
- `<short-description>` is lowercase `[a-z0-9-]` (hyphens, no underscores),
  starting with a letter or digit.
- The host validates **every visible entry** in the directory against this
  contract — a stray `README.md`, helper module, or subdirectory fails the
  preflight (dotfiles are ignored). Keep the directory migrations-only.
- Ledger names are the filenames without `.mjs`, capped at 255 characters,
  recorded in the host's shared `pgmigrations` ledger alongside `core__…`
  rows — the namespace is what keeps independently versioned sources from
  colliding.

### Module shape

A migration is a plain **runtime ESM** module exporting `up(pgm)` and
`down(pgm)` (node-pg-migrate's `MigrationBuilder`):

```js
// cinatra/migrations/ext_acme_crm-connector__0001_create-leads.mjs
/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  pgm.sql(`CREATE TABLE IF NOT EXISTS ext_acme_crm_connector_leads (
  org_id text NOT NULL,
  id text PRIMARY KEY,
  email text
);`);
  pgm.sql(`CREATE INDEX IF NOT EXISTS ext_acme_crm_connector_leads_org_idx
  ON ext_acme_crm_connector_leads (org_id);`);
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  pgm.sql(`DROP TABLE IF EXISTS ext_acme_crm_connector_leads;`);
}
```

Rules (the host enforces the mechanical ones; the rest are the contract you
sign up to by being trusted):

- **Raw SQL via `pgm.sql`** is the default; the full `pgm.*` builder API and
  arbitrary async work are available. Use `pgm.noTransaction()` for
  statements that cannot run inside a transaction (e.g.
  `CREATE INDEX CONCURRENTLY`); otherwise each migration runs in its own
  transaction.
- **Unqualified table names** — the runner sets `search_path` to the host
  app schema.
- **Safe to re-run** on a schema already at target shape (`IF EXISTS` /
  `IF NOT EXISTS` guards): branch/clone flows can re-encounter applied
  states.
- **Write a real `down()`** (or document why it is irreversible).
- **Plain runtime ESM only** — no TypeScript, no build step. The host
  imports the module in-process; relative imports within your package work,
  but bare-specifier dependencies are NOT guaranteed to resolve (the store
  does not materialize your `node_modules`) — `pgm` already carries the full
  builder/SQL surface. No symlinks: the host refuses symlinked migration
  modules.
- One migration per concern; append-only.

### When migrations run, and the trust gate

The host applies your chain (always **up**, oldest pending first):

- at **install** — *before* the install is finalized: a failed migration
  aborts the install (it never becomes trusted/activatable);
- at **boot** and **hot-activate** — before your `register(ctx)` runs; a
  failed migration excludes the extension from activation.

Migrations run **only for `trusted-signed` packages** — the same Ed25519
signature gate that authorizes importing your server code in-process. An
unsigned or bootstrap-trusted package that declares `migrationsDir` is
**refused** (install refuses to finalize; the loader refuses to import).
Workflow-kind packages installed through the workflow path cannot declare
host migrations at all — ship a `serverEntry` and use the runtime install
path.

### Responsibility on the shared schema

Your migration is arbitrary SQL on the **shared multi-tenant app schema** —
the host does not sandbox it (the trust boundary is the signature + review,
cinatra#118). The contract:

- touch **only your own tables** — prefix them `ext_<scope>_<pkg>_…`;
- carry **`org_id text NOT NULL`** on every table and filter by it in your
  queries (host-side tenancy convention);
- never touch `core` tables, other extensions' tables, or the
  `pgmigrations` ledger itself.

### Rollback

The host never migrates an extension down. Operators can revert your newest
ledger rows with
`cinatra db migrate --down --dir <abs migrations dir> --namespace ext_<scope>_<pkg>__`;
rolling back is fenced per namespace (your rows only). Prefer shipping a
superseding forward migration.
