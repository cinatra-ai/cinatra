// Shared rule-derivation for the #979 extension-side conformance checker.
//
// DESIGN PRINCIPLE (cinatra#979 checker-rules addendum, captured codex
// convergence): the checker must DERIVE its rules from the LIVE kind-gates /
// host constants, never from a hand-copied prose list. The #978 fleet audit's
// prose checklist contradicted the live artifact gate on the `sdkAbiRange`
// question and only a mass-fix judge caught it — this module exists so that
// mistake structurally can't repeat.
//
// Every function below reads the CURRENT source text of the SDK file that
// owns a given rule and extracts the rule from it (a regex over an `export
// const X = [...]`/`= new Set([...])` literal), rather than re-declaring the
// list as a second, independently-maintained literal in this file. When the
// SDK file changes the list, the checker picks it up on the next run with NO
// checker-side edit required. This mirrors the existing static-source-read
// idiom already used elsewhere in this script family (e.g.
// `generate-extension-manifest.mjs` reading `tsconfig.json` text directly).
//
// Deliberately dependency-free (no TypeScript compilation): these are plain
// regexes over `.ts` source text. Both enforcement points run this file with
// nothing but a bare `node` — the per-repo reusable workflow (cinatra#979
// enforcement point 2) has NO `tsx`/TypeScript toolchain guaranteed, only a
// pinned-SHA checkout of this script family plus the handful of SDK files
// that own the constants it reads.

import { readFileSync, existsSync } from "node:fs";

/**
 * Extract a `export const NAME = [ "a", "b", ... ] as const;`-shaped string
 * array literal from TS source text. Tolerant of trailing commas, single or
 * double quotes, and an optional `as const`.
 */
export function extractStringArrayConst(sourceText, constName) {
  const re = new RegExp(
    `export const ${constName}\\s*(?::[^=]+)?=\\s*\\[([\\s\\S]*?)\\]`,
    "m",
  );
  const m = sourceText.match(re);
  if (!m) return null;
  const body = m[1];
  const items = [...body.matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
  return items;
}

/**
 * Extract a `export const NAME: ReadonlySet<string> = new Set([ ... ]);` (or
 * plain `new Set([...])`) string-set literal from TS source text.
 */
export function extractStringSetConst(sourceText, constName) {
  const re = new RegExp(
    `export const ${constName}[^=]*=\\s*new Set\\(\\s*\\[([\\s\\S]*?)\\]\\s*\\)`,
    "m",
  );
  const m = sourceText.match(re);
  if (!m) return null;
  const body = m[1];
  const items = [...body.matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
  return new Set(items);
}

/**
 * Extract a `export const NAME = "value";` string literal (single or double
 * quotes, an optional type annotation, no expression). Null when absent or
 * empty.
 */
export function extractStringConst(sourceText, constName) {
  const re = new RegExp(`export const ${constName}\\s*(?::[^=]+)?=\\s*(["'])([^"'\\n]+)\\1\\s*;`, "m");
  const m = sourceText.match(re);
  return m ? m[2] : null;
}

/** Extract a bare numeric `export const NAME = <int>;` literal. */
export function extractNumberConst(sourceText, constName) {
  const re = new RegExp(`export const ${constName}\\s*=\\s*(\\d+)`, "m");
  const m = sourceText.match(re);
  return m ? Number(m[1]) : null;
}

function readIfExists(path) {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/**
 * Load every rule this checker derives from live SDK source, given the
 * absolute path to the checked-out cinatra repo root that owns
 * `packages/sdk-extensions` (the current repo in core-CI mode; a pinned-SHA
 * sparse checkout in per-repo reusable-workflow mode — cinatra#979
 * enforcement point 2).
 *
 * Every field is nullable: a missing/renamed source file is an INFRA failure
 * (surfaced by the caller as exit code 2), never a silent skip.
 */
export function loadLiveRules(sdkRepoRoot) {
  const hostContextPath = `${sdkRepoRoot}/packages/sdk-extensions/src/host-context.ts`;
  const artifactContractPath = `${sdkRepoRoot}/packages/sdk-extensions/src/artifact-contract.ts`;
  const chatViewsContractPath = `${sdkRepoRoot}/packages/sdk-extensions/src/chat-views-contract.ts`;
  const llmProviderContractPath = `${sdkRepoRoot}/packages/sdk-extensions/src/llm-provider-contract.ts`;
  const accessConfigPath = `${sdkRepoRoot}/packages/sdk-extensions/src/access-config.ts`;
  const artifactClientBundlePath = `${sdkRepoRoot}/packages/sdk-extensions/src/artifact-client-bundle.ts`;
  const sdkExtensionsPkgPath = `${sdkRepoRoot}/packages/sdk-extensions/package.json`;
  const sdkUiPkgPath = `${sdkRepoRoot}/packages/sdk-ui/package.json`;

  const hostContextSrc = readIfExists(hostContextPath);
  const artifactContractSrc = readIfExists(artifactContractPath);
  const chatViewsContractSrc = readIfExists(chatViewsContractPath);
  const llmProviderContractSrc = readIfExists(llmProviderContractPath);
  const accessConfigSrc = readIfExists(accessConfigPath);
  const artifactClientBundleSrc = readIfExists(artifactClientBundlePath);
  const sdkExtensionsPkgRaw = readIfExists(sdkExtensionsPkgPath);
  const sdkUiPkgRaw = readIfExists(sdkUiPkgPath);

  const missing = [];
  if (!hostContextSrc) missing.push(hostContextPath);
  if (!artifactContractSrc) missing.push(artifactContractPath);
  if (!chatViewsContractSrc) missing.push(chatViewsContractPath);
  if (!llmProviderContractSrc) missing.push(llmProviderContractPath);
  if (!accessConfigSrc) missing.push(accessConfigPath);
  if (!artifactClientBundleSrc) missing.push(artifactClientBundlePath);
  if (!sdkExtensionsPkgRaw) missing.push(sdkExtensionsPkgPath);
  if (!sdkUiPkgRaw) missing.push(sdkUiPkgPath);
  if (missing.length > 0) {
    return { ok: false, missing };
  }

  const sdkExtensionsPkg = JSON.parse(sdkExtensionsPkgRaw);
  const sdkUiPkg = JSON.parse(sdkUiPkgRaw);

  const hostPortNames = extractStringArrayConst(hostContextSrc, "HOST_PORT_NAMES");
  const artifactAllowedCinatraKeys = extractStringSetConst(
    artifactContractSrc,
    "ARTIFACT_ALLOWED_CINATRA_KEYS",
  );
  const connectorAccessConfigFormatVersion = extractNumberConst(
    accessConfigSrc,
    "CONNECTOR_ACCESS_CONFIG_FORMAT_VERSION",
  );
  // artifact-ui (cinatra#1621): DERIVED from live source — the slot enum + the
  // `ui` ABI version from the leaf's artifact-contract.ts, and the canonical SDK
  // ABI from `packages/sdk-extensions/package.json`'s `cinatra.sdkAbiVersion`.
  // We read the canonical ABI from the package.json (already in this checker's
  // minimal sparse checkout) rather than register.ts (which is NOT) so a
  // per-repo reusable-workflow run never hits a missing-file infra failure. The
  // `sdk-abi-readme-gate` pins package.json `cinatra.sdkAbiVersion` byte-equal to
  // register.ts's `SDK_EXTENSIONS_ABI_VERSION` (the value the leaf's
  // `generateArtifactUiSdkAbiRange` uses at runtime), so this derived pin always
  // matches the leaf. Never a re-listed literal (#979 addendum principle).
  const artifactUiSlots = extractStringArrayConst(artifactContractSrc, "ARTIFACT_UI_SLOTS");
  const artifactUiReservedSlots = extractStringArrayConst(
    artifactContractSrc,
    "ARTIFACT_UI_RESERVED_SLOTS",
  );
  const artifactUiAbiVersion = extractNumberConst(artifactContractSrc, "ARTIFACT_UI_ABI_VERSION");
  // artifact-ui registryItems (cinatra#1623, S5): the closed shadcn item-TYPE
  // enum, DERIVED from the live leaf source (never a re-listed copy). The
  // `<component>`-name grammar is a one-line regex hand-mirrored in the gate
  // (like `isUiEntryContained` mirrors `isContainedEntryPath`); only the enum is
  // a data literal, so only it is derived here.
  const artifactUiRegistryItemTypes = extractStringArrayConst(
    artifactContractSrc,
    "ARTIFACT_UI_REGISTRY_ITEM_TYPES",
  );
  // The roads by which extension code makes the application create an
  // artifact (cinatra#3821): DERIVED from the SDK's declaration
  // (artifact-contract.ts ARTIFACT_CREATING_ROADS), never typed here. A
  // connector whose code names one of them is refused (class 5).
  const artifactCreatingRoads = extractStringArrayConst(
    artifactContractSrc,
    "ARTIFACT_CREATING_ROADS",
  );
  // The host-served design-primitives module (cinatra#3867): the ONE
  // first-party module besides the two SDK packages an extension may import
  // (the build-time road of host-shared-primitives-contract.md). DERIVED from
  // the SDK's declaration (artifact-client-bundle.ts HOST_DESIGN_PRIMITIVES_MODULE,
  // which the reusable workflow checks out), never typed here. The import
  // rule admits this exact specifier only, never a subpath of it.
  // The file is read as TEXT, never imported, so its own imports need not be present.
  const hostDesignPrimitivesModule = extractStringConst(
    artifactClientBundleSrc,
    "HOST_DESIGN_PRIMITIVES_MODULE",
  );
  // The host-served read-only dashboard composition module (cinatra#3092,
  // cinatra#3828): the import rule admits this EXACT specifier, never its base
  // package or another subpath, the way scripts/extensions/inventory.mjs
  // admits it. DERIVED from the same SDK file, never typed here.
  const hostDashboardCompositionModule = extractStringConst(
    artifactClientBundleSrc,
    "HOST_DASHBOARD_COMPOSITION_MODULE",
  );
  // cinatra.views (cinatra#1626, S9): the chat renderable-view declaration
  // surface's OWN ABI version, DERIVED from the live leaf source
  // (chat-views-contract.ts's CHAT_VIEWS_ABI_VERSION) — never a re-listed copy
  // (#979 addendum principle). The viewType grammar + entry containment are a
  // one-line regex hand-mirrored in the gate (like `isUiEntryContained`); only
  // the version literal is derived here.
  const chatViewsAbiVersion = extractNumberConst(chatViewsContractSrc, "CHAT_VIEWS_ABI_VERSION");
  // cinatra.llmProvider (cinatra#1712, epic #1711 S1 AC1): the LLM-provider
  // declaration surface's OWN ABI version + closed vocabularies, DERIVED from
  // the live leaf source (llm-provider-contract.ts) — never a re-listed copy
  // (#979 addendum principle). The leaf is the EXACT public mirror of the host
  // `llm-provider-policy.ts` declaration model; the gate's `checkLlmProvider`
  // hand-mirrors the object grammar / cross-field rules as JS (bare `node`, no
  // TS toolchain), but every DATA literal (the abi version + the four
  // vocabularies) is derived here so the gate can never drift LOOSER than the
  // leaf schema. Drift here can only produce a false CI signal, never a
  // security gap; the leaf schema stays the runtime authority.
  const llmProviderAbiVersion = extractNumberConst(
    llmProviderContractSrc,
    "LLM_PROVIDER_ABI_VERSION",
  );
  const llmProviders = extractStringArrayConst(llmProviderContractSrc, "LLM_PROVIDERS");
  const llmCapabilities = extractStringArrayConst(llmProviderContractSrc, "LLM_CAPABILITIES");
  const nativeMcpStatuses = extractStringArrayConst(llmProviderContractSrc, "NATIVE_MCP_STATUSES");
  const mcpApprovalModes = extractStringArrayConst(llmProviderContractSrc, "MCP_APPROVAL_MODES");
  const sdkAbiVersion =
    typeof sdkExtensionsPkg?.cinatra?.sdkAbiVersion === "string"
      ? sdkExtensionsPkg.cinatra.sdkAbiVersion
      : null;

  if (!hostPortNames || hostPortNames.length === 0) {
    return { ok: false, missing: [], derivationFailed: "HOST_PORT_NAMES" };
  }
  if (!artifactAllowedCinatraKeys || artifactAllowedCinatraKeys.size === 0) {
    return { ok: false, missing: [], derivationFailed: "ARTIFACT_ALLOWED_CINATRA_KEYS" };
  }
  if (connectorAccessConfigFormatVersion === null) {
    return { ok: false, missing: [], derivationFailed: "CONNECTOR_ACCESS_CONFIG_FORMAT_VERSION" };
  }
  if (!artifactUiSlots || artifactUiSlots.length === 0) {
    return { ok: false, missing: [], derivationFailed: "ARTIFACT_UI_SLOTS" };
  }
  if (!artifactUiReservedSlots) {
    return { ok: false, missing: [], derivationFailed: "ARTIFACT_UI_RESERVED_SLOTS" };
  }
  if (artifactUiAbiVersion === null) {
    return { ok: false, missing: [], derivationFailed: "ARTIFACT_UI_ABI_VERSION" };
  }
  if (!artifactUiRegistryItemTypes || artifactUiRegistryItemTypes.length === 0) {
    return { ok: false, missing: [], derivationFailed: "ARTIFACT_UI_REGISTRY_ITEM_TYPES" };
  }
  if (!artifactCreatingRoads || artifactCreatingRoads.length === 0) {
    return { ok: false, missing: [], derivationFailed: "ARTIFACT_CREATING_ROADS" };
  }
  if (!hostDesignPrimitivesModule || !hostDesignPrimitivesModule.startsWith("@cinatra-ai/")) {
    return { ok: false, missing: [], derivationFailed: "HOST_DESIGN_PRIMITIVES_MODULE" };
  }
  if (!hostDashboardCompositionModule || !hostDashboardCompositionModule.startsWith("@cinatra-ai/")) {
    return { ok: false, missing: [], derivationFailed: "HOST_DASHBOARD_COMPOSITION_MODULE" };
  }
  if (chatViewsAbiVersion === null) {
    return { ok: false, missing: [], derivationFailed: "CHAT_VIEWS_ABI_VERSION" };
  }
  if (llmProviderAbiVersion === null) {
    return { ok: false, missing: [], derivationFailed: "LLM_PROVIDER_ABI_VERSION" };
  }
  if (!llmProviders || llmProviders.length === 0) {
    return { ok: false, missing: [], derivationFailed: "LLM_PROVIDERS" };
  }
  if (!llmCapabilities || llmCapabilities.length === 0) {
    return { ok: false, missing: [], derivationFailed: "LLM_CAPABILITIES" };
  }
  if (!nativeMcpStatuses || nativeMcpStatuses.length === 0) {
    return { ok: false, missing: [], derivationFailed: "NATIVE_MCP_STATUSES" };
  }
  if (!mcpApprovalModes || mcpApprovalModes.length === 0) {
    return { ok: false, missing: [], derivationFailed: "MCP_APPROVAL_MODES" };
  }
  // Mirror `generateArtifactUiSdkAbiRange` (leaf): caret over maj.min.patch of
  // the canonical SDK ABI. The generation RULE is one line — drift here can only
  // produce a false CI signal, never a security gap.
  const abiTriple = /^(\d+)\.(\d+)\.(\d+)/.exec(sdkAbiVersion ?? "");
  if (!abiTriple) {
    return { ok: false, missing: [], derivationFailed: "cinatra.sdkAbiVersion" };
  }
  const artifactUiSdkAbiRange = `^${abiTriple[1]}.${abiTriple[2]}.${abiTriple[3]}`;

  return {
    ok: true,
    hostPortNames: new Set(hostPortNames),
    artifactAllowedCinatraKeys,
    connectorAccessConfigFormatVersion,
    artifactUiSlots: new Set(artifactUiSlots),
    artifactUiReservedSlots: new Set(artifactUiReservedSlots),
    artifactUiAbiVersion,
    artifactUiRegistryItemTypes: new Set(artifactUiRegistryItemTypes),
    artifactUiSdkAbiRange,
    artifactCreatingRoads,
    hostDesignPrimitivesModule,
    hostDashboardCompositionModule,
    chatViewsAbiVersion,
    llmProviderAbiVersion,
    llmProviders: new Set(llmProviders),
    llmCapabilities,
    nativeMcpStatuses: new Set(nativeMcpStatuses),
    mcpApprovalModes: new Set(mcpApprovalModes),
    sdkExtensionsExports: Object.keys(sdkExtensionsPkg.exports ?? {}),
    sdkUiExports: Object.keys(sdkUiPkg.exports ?? {}),
  };
}

/**
 * Non-port keys on `ExtensionHostContext` that are identity fields, not
 * ports — never flagged by the ctx-port-discipline check.
 */
export const CTX_NON_PORT_KEYS = new Set(["abiVersion", "packageName"]);

/**
 * Deny-by-default source rules (cinatra#981 node:fs ban, cinatra#982
 * process.env ban). Each entry is `"<packageName>:<posix-relative-path>"` —
 * an explicit, auditable, single-place exception list rather than a
 * scattered inline-comment mechanism. Every entry MUST cite the tracking
 * issue that owns the remediation.
 *
 * NON-EXHAUSTIVE BY CONSTRUCTION: this checker's own first fleet-wide run
 * found the node:fs pattern in MORE connectors than #981's text names
 * (#981 names only gemini/openai; a local spot-check while building this
 * checker also found it in apollo-connector's identical log-retention.ts,
 * plus a distinct devSetup-hook use in drupal-mcp-connector/
 * wordpress-mcp-connector). This is exactly why the core-CI materialized-
 * tree job (enforcement point 1) runs in REPORT posture first: the real,
 * full-fleet baseline gets generated from a live CI run with `clone-extensions`
 * access to all 82 repos, not from this session's partial local checkout.
 * `--write-baseline` (per-package, monotonic-shrink-only, same convention as
 * `extension-import-ban.mjs`) is how that gets captured for real.
 */
export const NODE_FS_ALLOWLIST = new Set([
  // Tracked by cinatra#981 (ctx.logger.capture port + migration). Remove the
  // entry the moment that PR lands — the checker will then correctly flag a
  // regression.
  "@cinatra-ai/gemini-connector:src/log-retention.ts",
  "@cinatra-ai/gemini-connector:src/index.ts",
  "@cinatra-ai/openai-connector:src/log-retention.ts",
  "@cinatra-ai/openai-connector:src/index.ts",
  "@cinatra-ai/openai-connector:src/openai-skills.ts",
  "@cinatra-ai/apollo-connector:src/log-retention.ts",
  "@cinatra-ai/apollo-connector:src/index.ts",
  // Tracked by cinatra#976 (connector-owned devSetup hook, epic #978 wave
  // W-D) — a distinct dev-boot-only provisioning use, not the #981 log
  // capture pattern, but still under this deny-by-default rule as written.
  "@cinatra-ai/drupal-mcp-connector:src/dev-setup.ts",
  "@cinatra-ai/wordpress-mcp-connector:src/dev-setup.ts",
]);

export const PROCESS_ENV_ALLOWLIST = new Set([
  // Tracked by cinatra#982 (manifest-declared env-override layer). Remove
  // once nango-connector migrates to the settings/secrets ports.
  "@cinatra-ai/nango-connector:src/nango.ts",
  "@cinatra-ai/nango-connector:src/pages/nango-settings-page.tsx",
  // Same env-first-else-default pattern #982 targets (a dev-mode A2A URL
  // override), found in a connector #982's text doesn't name.
  "@cinatra-ai/drupal-mcp-connector:src/mcp/handlers.ts",
  // A local spot-check while building this checker found `process.env` reads
  // in SEVERAL more connectors than #982's text names (drupal/wordpress-mcp-
  // connector, google-oauth-connector, resend-connector, tailscale-connector,
  // plane-connector, drupal/wordpress-assistant-connector — mostly runtime-
  // mode / feature-flag reads, not #982's credential-precedence pattern
  // specifically). None are individually re-verified/allowlisted here — see
  // the NODE_FS_ALLOWLIST comment above for why: the real, full-fleet list
  // is a job for the live core-CI materialized-tree run (`clone-extensions`
  // access to all 82), not this session's partial local checkout. This is
  // exactly why the core-CI job ships in REPORT posture first.
]);

/**
 * The connector border floor (cinatra#3821, class 5). Each key is
 * `"<packageName>:<posix-relative-path>:<road>"` — a connector file that
 * names a road by which the application creates an artifact TODAY. A finding
 * whose key is here is reported as `known` (not failing; `--strict` fails it,
 * as for the baseline). The floor ONLY SHRINKS: for a package of kind
 * connector, an entry of that package with no matching finding is itself a
 * failing finding (`border.connector-floor-stale`), so a new road in a floored
 * file fails, a new file fails, and a fixed connector must drop its entry.
 * Every value names the rule and the follow-up item that removes the entry.
 * There is no floor for class 4 (no connector declares a produced type or
 * claims an artifact type today).
 */
export const CONNECTOR_ARTIFACT_BORDER_FLOOR = Object.freeze({
  "@cinatra-ai/email-connector:src/register.ts:@cinatra-ai/host:email-routing":
    "border.connector-creates-artifact — removed by cinatra#3821's follow-up (@cinatra-ai/host:email-routing)",
});

/**
 * The floor of the KNOWN OLDER FINDINGS of connectors (cinatra#3867): a
 * connector file whose finding under the node:fs ban or the process.env ban
 * (cinatra#981, cinatra#982) is true, older than the border rule and known at
 * the connector rollout of the gate. Each key is the package name, the
 * package-relative POSIX path and the rule, joined by colons; each value names
 * the rule and the item that cures it. It is a DEBT, not a road: the allow lists above admit
 * a road and do not grow; this floor records findings that are still findings.
 *
 * WHY A FLOOR AND NOT THE BASELINE: a connector repository runs this checker
 * through the reusable workflow, whose sparse checkout holds no
 * `conformance-gate.baseline.json`, so that run reads an empty baseline. This
 * file is in the checkout, so the floor reaches both enforcement points.
 *
 * For a package of kind connector only, a finding whose key is here is
 * reported as `known` (not failing; `--strict` fails it), as for
 * CONNECTOR_ARTIFACT_BORDER_FLOOR; a finding of the same rule in another file,
 * or of another rule in a floored file, still fails. The floor ONLY SHRINKS,
 * and a line with no matching finding is answered by the run that can act on
 * it: the single-package run (`--package`, a connector's own repository at a
 * pinned commit) prints it as a NOTE and passes, so the cure's own pull
 * request can merge; the fleet run over the materialized tree
 * (`checkKnownFindingsFloorOverTree`) fails it as
 * `floor.connector-known-finding-stale`, and the change that drops the line
 * turns it green. A test of record pins the exact lines.
 */
export const CONNECTOR_KNOWN_FINDINGS_FLOOR = Object.freeze({
  "@cinatra-ai/anthropic-connector:src/telemetry.ts:fs-ban.direct-filesystem-access":
    "fs-ban.direct-filesystem-access — removed by cinatra#3828",
  "@cinatra-ai/openai-connector:src/adapter/openai-adapter.ts:env-ban.direct-process-env-access":
    "env-ban.direct-process-env-access — removed by cinatra#3828",
  "@cinatra-ai/plane-connector:src/dev-setup.ts:env-ban.direct-process-env-access":
    "env-ban.direct-process-env-access — removed by cinatra#3828",
});

/**
 * Non-public org repos: a public extension repo may never reference these.
 * Matched as WHOLE names (cinatra#3867): a longer package or repository name
 * that merely begins with one of them is no reference (see `checkHygiene`).
 * Verified against live visibility (`gh repo view <slug> --json isPrivate`),
 * not assumed from informal shorthand — `cinatra-ai/ci` and
 * `cinatra-ai/extension-release-tooling` are themselves PUBLIC (they are
 * exactly the shared-tooling repos a public extension repo legitimately
 * references, e.g. `extension-kind-gate.mjs`'s single-source-of-truth repo),
 * so they are deliberately NOT on this list.
 */
export const PRIVATE_ORG_REPO_SLUGS = [
  "cinatra-ai/engineering",
  "cinatra-ai/cinatra-business",
  "cinatra-ai/design",
  "cinatra-ai/ops",
];

/** Internal-infra hostname fragments that must never leak into a public repo. */
export const INTERNAL_HOSTNAME_PATTERNS = [
  /\.internal\.cinatra\.ai\b/,
  /konsoleh/i,
  /coolify/i,
  /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
  /\b192\.168\.\d{1,3}\.\d{1,3}\b/,
];

// ---------------------------------------------------------------------------
// Kind role rules (cinatra#3828, first step): what only one kind of extension
// may declare or ship. Each rule is a pure function over ONE package: its
// parsed package.json and, for the page files, the list of its published
// files (relative paths inside the package's `files` scope). The decisions are
// those of the core-only checks over the pinned packs
// (scripts/audit/extension-artifact-display-gate.mjs,
// extension-artifact-claim-gate.mjs, extension-dashboard-contribution-gate.mjs,
// extension-setup-surface-gate.mjs, extension-setup-page-files-gate.mjs,
// extension-setup-page-exports-gate.mjs), so an extension's own repository
// meets them too. Where a core check stops with "form not read yet", the
// shared check reports a finding of the same rule: never a pass. No rule names
// an extension; the kind is the manifest's `cinatra.kind`, spelled exactly.
// ---------------------------------------------------------------------------

export const ROLE_RULES = Object.freeze({
  artifactDisplay: "roles.artifact-display-outside-artifact",
  artifactClaim: "roles.artifact-claim-outside-artifact",
  dashboardContribution: "roles.dashboard-contribution-outside-artifact",
  setupSurface: "roles.setup-surface-outside-connector",
  setupPageFiles: "roles.setup-page-file-outside-connector",
  setupPageExports: "roles.setup-page-export-outside-connector",
});

const ARTIFACT_KIND = "artifact";
const CONNECTOR_KIND = "connector";
/** The declared setup surface kinds (UI_SURFACE_KINDS in packages/sdk-extensions/src/manifest.ts). */
export const UI_SURFACE_VALUES = Object.freeze(["schema-config", "bundled-react"]);
/** The exact page file paths the manifest generator looks for (`entryFlags` in generate-extension-manifest.mjs). */
export const SETUP_PAGE_FILES = Object.freeze(["src/setup-page.tsx", "src/settings-page.tsx", "src/skills-settings-page.tsx"]);
/** The connector subpaths of EXTENSION_PACKAGE_EXPORT_CONTRACTS (packages/sdk-extensions/src/register.ts). */
export const CONNECTOR_ONLY_EXPORT_SUBPATHS = Object.freeze(["./setup-page", "./settings-page"]);

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const kindOf = (pkg) => pkg?.cinatra?.kind;
const kindLabel = (pkg) => JSON.stringify(kindOf(pkg) ?? null);
const finding = (rule, file, detail) => ({ rule, file, detail });

/** Only an artifact declares a display: `cinatra.artifact` that carries `ui`. */
export function artifactDisplayFindings(pkg) {
  if (kindOf(pkg) === ARTIFACT_KIND) return [];
  const block = pkg?.cinatra?.artifact;
  if (block === undefined || block === null) return [];
  if (!isPlainObject(block)) {
    return [finding(ROLE_RULES.artifactDisplay, "package.json", `cinatra.artifact of a package of kind ${kindLabel(pkg)} is not an object (a form not read yet, never a pass); only an artifact package declares cinatra.artifact.`)];
  }
  if (!Object.prototype.hasOwnProperty.call(block, "ui")) return [];
  return [finding(ROLE_RULES.artifactDisplay, "package.json", `a package of kind ${kindLabel(pkg)} declares an artifact display (cinatra.artifact.ui); only an artifact package renders a display. Move the block into the artifact extension that owns the type.`)];
}

/** Only an artifact declares a type claim: `cinatra.artifact` without `ui` (the display rule counts a block with `ui`). */
export function artifactClaimFindings(pkg) {
  if (kindOf(pkg) === ARTIFACT_KIND) return [];
  const block = pkg?.cinatra?.artifact;
  if (block === undefined || block === null) return [];
  // A block that is not an object is reported once, by the display rule.
  if (!isPlainObject(block)) return [];
  if (Object.prototype.hasOwnProperty.call(block, "ui")) return [];
  return [finding(ROLE_RULES.artifactClaim, "package.json", `a package of kind ${kindLabel(pkg)} declares an artifact type claim (cinatra.artifact); only an artifact package claims a type.`)];
}

/** Only an artifact declares a dashboard contribution: `cinatra.dashboardContribution`. */
export function dashboardContributionFindings(pkg) {
  if (kindOf(pkg) === ARTIFACT_KIND) return [];
  const claim = pkg?.cinatra?.dashboardContribution;
  if (claim === undefined || claim === null) return [];
  if (!isPlainObject(claim)) {
    return [finding(ROLE_RULES.dashboardContribution, "package.json", `cinatra.dashboardContribution of a package of kind ${kindLabel(pkg)} is not an object (a form not read yet, never a pass); only an artifact package declares one.`)];
  }
  return [finding(ROLE_RULES.dashboardContribution, "package.json", `a package of kind ${kindLabel(pkg)} declares a dashboard contribution (cinatra.dashboardContribution); only an artifact package contributes to the dashboard.`)];
}

/** Only a connector declares a setup surface: `cinatra.uiSurface`. */
export function setupSurfaceFindings(pkg) {
  if (kindOf(pkg) === CONNECTOR_KIND) return [];
  const surface = pkg?.cinatra?.uiSurface;
  if (surface === undefined || surface === null) return [];
  if (typeof surface !== "string" || !UI_SURFACE_VALUES.includes(surface)) {
    return [finding(ROLE_RULES.setupSurface, "package.json", `cinatra.uiSurface of a package of kind ${kindLabel(pkg)} is not ${UI_SURFACE_VALUES.map((v) => JSON.stringify(v)).join(" or ")} (a form not read yet, never a pass); only a connector package declares a setup surface.`)];
  }
  return [finding(ROLE_RULES.setupSurface, "package.json", `a package of kind ${kindLabel(pkg)} declares a setup surface (cinatra.uiSurface ${JSON.stringify(surface)}); only a connector package has a setup surface.`)];
}

/**
 * Only a connector ships setup page files: a published file at one of the
 * exact SETUP_PAGE_FILES paths, or a published file under a directory of that
 * name. `publishedFiles` lists the package's published regular files.
 */
export function setupPageFileFindings(pkg, publishedFiles) {
  if (kindOf(pkg) === CONNECTOR_KIND) return [];
  return SETUP_PAGE_FILES.filter((path) => publishedFiles.some((rel) => rel === path || rel.startsWith(`${path}/`))).map((path) =>
    finding(ROLE_RULES.setupPageFiles, path, `a package of kind ${kindLabel(pkg)} ships the setup page file "${path}"; only a connector package ships setup or settings pages.`),
  );
}

function exportsPatternMatch(key) {
  const star = key.indexOf("*");
  const base = key.slice(0, star);
  const trailer = key.slice(star + 1);
  return CONNECTOR_ONLY_EXPORT_SUBPATHS.find((s) => s.length >= key.length && s.startsWith(base) && s.endsWith(trailer)) ?? null;
}

/** Only a connector has setup page exports: an `exports` subpath key of CONNECTOR_ONLY_EXPORT_SUBPATHS. */
export function setupPageExportFindings(pkg) {
  if (kindOf(pkg) === CONNECTOR_KIND) return [];
  const value = pkg?.exports;
  // A string, an array or null is no subpath map: it declares neither key (the
  // product's runtime loader reads such a value as "no subpath map").
  if (value === undefined || value === null || typeof value === "string" || Array.isArray(value)) return [];
  const notYet = (what) => [
    finding(ROLE_RULES.setupPageExports, "package.json", `package.json \`exports\`${what}, a form not read yet (never a pass) for a package of kind ${kindLabel(pkg)}; only a connector package exports ${CONNECTOR_ONLY_EXPORT_SUBPATHS.join(" or ")}.`),
  ];
  if (!isPlainObject(value)) return notYet(` is a ${typeof value}`);
  const keys = Object.keys(value);
  const subpathKeys = keys.filter((k) => k.startsWith("."));
  if (subpathKeys.length === 0) return [];
  if (subpathKeys.length !== keys.length) return notYet(" mixes subpath keys and condition keys");
  const items = [];
  for (const key of keys) {
    if (CONNECTOR_ONLY_EXPORT_SUBPATHS.includes(key)) {
      items.push(`exports[${JSON.stringify(key)}]`);
      continue;
    }
    const stars = key.split("*").length - 1;
    if (stars > 1) return notYet(`: the subpath pattern ${JSON.stringify(key)} has more than one \`*\``);
    if (stars === 1) {
      const hit = exportsPatternMatch(key);
      if (hit) return notYet(`: the subpath pattern ${JSON.stringify(key)} could match ${JSON.stringify(hit)}`);
      continue;
    }
    if (key.endsWith("/")) {
      const hit = CONNECTOR_ONLY_EXPORT_SUBPATHS.find((s) => s.startsWith(key));
      if (hit) return notYet(`: the folder mapping ${JSON.stringify(key)} could match ${JSON.stringify(hit)}`);
    }
  }
  return items.sort().map((item) =>
    finding(ROLE_RULES.setupPageExports, "package.json", `a package of kind ${kindLabel(pkg)} declares the setup page export ${item}; only a connector package exports a setup or settings page.`),
  );
}

/** All six kind role rules over one package: its manifest and its published files. */
export function checkKindRoles(pkg, publishedFiles) {
  return [
    ...artifactDisplayFindings(pkg),
    ...artifactClaimFindings(pkg),
    ...dashboardContributionFindings(pkg),
    ...setupSurfaceFindings(pkg),
    ...setupPageFileFindings(pkg, publishedFiles),
    ...setupPageExportFindings(pkg),
  ];
}

// ---------------------------------------------------------------------------
// Agent role rules (cinatra#3828, second step): what an agent, a skill or a
// workflow package may not ship. Pure functions over ONE package: its parsed
// package.json, the list of its published regular files (npm's own packlist,
// as for the kind role rules above) and, for the import rule, a reader that
// gives the module specifiers of one published file (the shared check's own
// import reader). The decisions follow the core-only checks over the pinned
// packs (scripts/audit/agent-extension-ui-imports-gate.mjs and
// scripts/audit/agent-extension-code-gate.mjs), read here over the PUBLISHED
// files of one package instead of the tracked tree of a pinned commit: a file
// that is not published (a vendored check script outside `files`, a test
// helper) is not read. No rule names an extension; the kind is the manifest's
// `cinatra.kind`, spelled exactly.
// ---------------------------------------------------------------------------

export const AGENT_ROLE_RULES = Object.freeze({
  uiImport: "roles.ui-import-in-agent-skill-workflow",
  programCode: "roles.program-code-in-agent",
});

const AGENT_KIND = "agent";
/** The kinds that are no agent and have no screen of their own either (ROLE_KINDS of the core code gate). */
export const NO_SCREEN_KINDS = Object.freeze(["skill", "workflow"]);
/** The one agent definition file the product's discovery reads (AGENT_DEFINITION_PATHS of the core code gate). */
export const AGENT_DEFINITION_FILE = "cinatra/oas.json";
/** The UI packages (UI_PACKAGES of the core code gate; a test holds the two equal). */
export const UI_PACKAGES = Object.freeze(["react", "react-dom", "@cinatra-ai/sdk-ui", "@cinatra-ai/design-primitives"]);
/** A code file by its base name (CODE_FILE_RE of the core UI imports gate). */
export const CODE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
/** A declaration file by its base name (DECLARATION_FILE_RE of the core UI imports gate). */
export const DECLARATION_FILE_RE = /\.d\.(?:[^./]+\.)?[mc]?ts$/i;
/** THE CONTENT RULE, closed (CONTENT of the core code gate; a test holds the two equal). Nothing else is content. */
export const CONTENT_FILES = Object.freeze({
  extensions: new Set([".json", ".md", ".txt", ".yaml", ".yml", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".csv"]),
  names: new Set(["LICENSE", "NOTICE", ".gitignore", ".gitattributes", ".npmignore", ".editorconfig"]),
  topDirs: new Set([".github"]),
});

const baseName = (rel) => rel.slice(rel.lastIndexOf("/") + 1);
const holdsPath = (files, p) => files.some((rel) => rel === p || rel.startsWith(`${p}/`));

/** An agent: manifest kind `agent`, or a package that publishes the agent definition file. */
export function isAgentPackage(pkg, publishedFiles) {
  return kindOf(pkg) === AGENT_KIND || holdsPath(publishedFiles, AGENT_DEFINITION_FILE);
}

/** An agent, a skill or a workflow: the packages without a screen of their own. */
export function isNoScreenPackage(pkg, publishedFiles) {
  return NO_SCREEN_KINDS.includes(kindOf(pkg)) || isAgentPackage(pkg, publishedFiles);
}

/** A test file by its BASE NAME only (`*.test.<ext>`, `*.spec.<ext>`); a folder never decides. */
export function isTestFileName(rel) {
  return /\.(?:test|spec)\.[^./]+$/.test(baseName(rel));
}

/** Content by its extension, exact base name or top folder (CONTENT_FILES). */
export function isContentFile(rel) {
  const parts = rel.split("/");
  if (parts.length >= 2 && CONTENT_FILES.topDirs.has(parts[0])) return true;
  const name = parts[parts.length - 1];
  if (CONTENT_FILES.names.has(name)) return true;
  const dot = name.lastIndexOf(".");
  return dot > 0 && CONTENT_FILES.extensions.has(name.slice(dot).toLowerCase());
}

/** A code file the import rule reads: a code kind, no declaration file, no test file. */
export function isImportReadFile(rel) {
  const name = baseName(rel);
  return CODE_FILE_RE.test(name) && !DECLARATION_FILE_RE.test(name) && !isTestFileName(rel);
}

/** A UI package of UI_PACKAGES, or a subpath of one; the spelling is exact. */
export function isUiPackageSpecifier(spec) {
  return typeof spec === "string" && UI_PACKAGES.some((p) => spec === p || spec.startsWith(`${p}/`));
}

// A word after which a `/` starts a regular-expression literal, not a division.
const REGEX_AFTER_WORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "case", "do", "else", "yield", "await", "throw", "extends"]);
// Words that end an import or export clause that has no `from` (the next statement starts).
const CLAUSE_STOP_WORDS = new Set(["import", "export", "const", "let", "var", "function", "class", "async", "default", "interface", "enum", "namespace", "declare", "abstract", "if", "for", "while", "return"]);
const IDENT_RE = /[\p{ID_Start}$_][\p{ID_Continue}$‌‍]*/uy;
const NUMBER_RE = /[0-9][0-9A-Za-z_.]*/y;

/** One pass over `text`: its significant tokens (code only) and, when a template literal never closed, where that one opened. */
function lexCode(text, plainBackticks) {
  const tokens = [];
  const open = []; // open template literals: { start, depth, subs }
  const n = text.length;
  let mode = "code";
  let i = text.startsWith("#!") ? text.indexOf("\n") : 0;
  if (i < 0) i = n;
  const prev = () => tokens[tokens.length - 1];
  const regexAllowed = () => {
    const t = prev();
    if (!t) return true;
    if (t.t === "id") return REGEX_AFTER_WORDS.has(t.v);
    if (t.t === "p") return !(t.v === ")" || t.v === "]" || t.v === "++" || t.v === "--");
    return false;
  };
  while (i < n) {
    if (mode === "tmpl") {
      const top = open[open.length - 1];
      const c = text[i];
      if (c === "\\") i += 2;
      else if (c === "`") {
        open.pop();
        tokens.push({ t: "tmpl", v: top.subs ? null : text.slice(top.start + 1, i) });
        mode = "code";
        i += 1;
      } else if (c === "$" && text[i + 1] === "{") {
        top.subs = true;
        top.depth = 0;
        tokens.push({ t: "p", v: "${" });
        mode = "code";
        i += 2;
      } else i += 1;
      continue;
    }
    const c = text[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v" || c === " " || c === "﻿" || c === " " || c === " ") {
      i += 1;
    } else if (c === "/" && text[i + 1] === "/") {
      const e = text.indexOf("\n", i);
      i = e < 0 ? n : e;
    } else if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      i = e < 0 ? n : e + 2;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const d = text[j];
        if (d === "\\") j += 2;
        else if (d === c) { closed = true; break; }
        else if (d === "\n" || d === "\r") break;
        else j += 1;
      }
      tokens.push({ t: "str", v: closed ? text.slice(i + 1, j) : null });
      i = closed ? j + 1 : Math.min(j, n);
    } else if (c === "`" && !plainBackticks.has(i)) {
      open.push({ start: i, depth: 0, subs: false });
      mode = "tmpl";
      i += 1;
    } else if (c === "/" && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      let end = -1;
      while (j < n) {
        const d = text[j];
        if (d === "\n" || d === "\r") break;
        if (d === "\\") j += 2;
        else if (d === "[") { inClass = true; j += 1; }
        else if (d === "]") { inClass = false; j += 1; }
        else if (d === "/" && !inClass) { end = j; break; }
        else j += 1;
      }
      if (end < 0) {
        tokens.push({ t: "p", v: "/" });
        i += 1;
      } else {
        j = end + 1;
        while (j < n && /[A-Za-z]/.test(text[j])) j += 1;
        tokens.push({ t: "regex", v: null });
        i = j;
      }
    } else {
      IDENT_RE.lastIndex = i;
      const m = IDENT_RE.exec(text);
      if (m) {
        tokens.push({ t: "id", v: m[0] });
        i += m[0].length;
        continue;
      }
      NUMBER_RE.lastIndex = i;
      const num = NUMBER_RE.exec(text);
      if (num) {
        tokens.push({ t: "num", v: num[0] });
        i += num[0].length;
        continue;
      }
      const top = open[open.length - 1];
      if (c === "}" && top && top.depth === 0) {
        mode = "tmpl";
      } else {
        if (top && c === "{") top.depth += 1;
        else if (top && c === "}") top.depth -= 1;
        const two = text.slice(i, i + 2);
        const v = two === "++" || two === "--" ? two : c;
        tokens.push({ t: "p", v });
        i += v.length;
        continue;
      }
      i += 1;
    }
  }
  return { tokens, unclosed: open.length > 0 ? open[0].start : -1 };
}

const CLAUSE_PUNCT = new Set(["{", "}", ",", "*"]);

/** The string token (or a template without substitution) at `tokens[k]`, as its text; otherwise null. */
function specAt(tokens, k) {
  const t = tokens[k];
  if (!t) return null;
  if (t.t === "str" || t.t === "tmpl") return typeof t.v === "string" ? t.v : null;
  return null;
}

/** From `tokens[k]`: an import or export clause (names, `*`, `as`, `type`, braces, commas) then `from "<spec>"`; the spec or null. */
function clauseSpec(tokens, k) {
  for (; k < tokens.length; k += 1) {
    const t = tokens[k];
    if (t.t === "id") {
      if (t.v === "from" && tokens[k + 1]?.t === "str") return specAt(tokens, k + 1);
      if (CLAUSE_STOP_WORDS.has(t.v)) return null;
    } else if (t.t === "str") {
      // a quoted export name, `import { "a-b" as c } from "x"`
    } else if (!(t.t === "p" && CLAUSE_PUNCT.has(t.v))) return null;
  }
  return null;
}

/**
 * The module specifiers a source text imports, read from CODE only (cinatra#3828).
 *
 * One lexical pass over the text sorts it into code, comments, string literals,
 * template literals (a `${ ... }` substitution is code again, nested to any
 * depth) and regular-expression literals. The import forms are then looked for
 * in the code tokens only, so an import statement inside a string, a template
 * text, a comment or a regular expression is no import:
 *   - `import <clause> from "<spec>"` and `import "<spec>"`
 *   - `export <clause> from "<spec>"`
 *   - `require("<spec>")` and `import("<spec>")`; the spec is a string literal,
 *     or a template literal with no substitution.
 * Names follow the language's rule (letters, digits, `_`, `$`, Unicode letters),
 * so `import $ from "x"` is read. Type-only forms are read (the specifier is
 * the same). The order is the order of the text. No parser: this runs where only
 * a bare `node` and the listed files exist.
 *
 * LIMITS (the pass is lexical, not a parser; where it cannot tell, it fails
 * toward REPORTING an import that is really there, and it never skips a whole
 * file):
 *   - `/` is a regular expression after an operator, an opening bracket, `}`,
 *     a keyword such as `return`, or at the start; after `)`, `]`, a name, a
 *     number, a string or `++`/`--` it is a division. Rare cases go the wrong
 *     way (`if (x) /re/.test(y)`, `a++ /re/`). A wrongly read regular expression
 *     or division can hide or invent text only up to the end of its LINE, as a
 *     regular expression and a string end at a line break.
 *   - JSX text is not modelled: an apostrophe or `//` in JSX text is read as a
 *     string or a comment up to the end of that line.
 *   - A template literal that never closes (a stray backtick in JSX text, for
 *     example) is read again with that backtick as plain text, so the rest of
 *     the file is still read.
 *   - A specifier written with escapes (`"react"`) or built at run time
 *     (`require(name)`, `"re" + "act"`) is not decoded or followed.
 */
export function codeImportSpecifiers(text) {
  const plainBackticks = new Set();
  let lexed = lexCode(text, plainBackticks);
  while (lexed.unclosed >= 0 && !plainBackticks.has(lexed.unclosed)) {
    plainBackticks.add(lexed.unclosed);
    lexed = lexCode(text, plainBackticks);
  }
  const { tokens } = lexed;
  const specs = [];
  for (let k = 0; k < tokens.length; k += 1) {
    const t = tokens[k];
    if (t.t !== "id") continue;
    const next = tokens[k + 1];
    if (t.v === "import") {
      if (next?.t === "str") specs.push(specAt(tokens, k + 1));
      else if (next?.t === "p" && next.v === "(") specs.push(specAt(tokens, k + 2));
      else specs.push(clauseSpec(tokens, k + 1));
    } else if (t.v === "export") {
      specs.push(clauseSpec(tokens, k + 1));
    } else if (t.v === "require" && next?.t === "p" && next.v === "(") {
      specs.push(specAt(tokens, k + 2));
    }
  }
  return specs.filter((s) => typeof s === "string");
}

/**
 * RULE A. An agent, a skill or a workflow package imports no UI package: per
 * published code file (`isImportReadFile`), each UI specifier
 * (`isUiPackageSpecifier`) that `importsOf(rel)` gives, once per file.
 */
export function uiImportFindings(pkg, publishedFiles, importsOf) {
  if (!isNoScreenPackage(pkg, publishedFiles)) return [];
  const out = [];
  for (const rel of [...publishedFiles].filter(isImportReadFile).sort()) {
    for (const spec of [...new Set(importsOf(rel).filter(isUiPackageSpecifier))].sort()) {
      out.push(finding(AGENT_ROLE_RULES.uiImport, rel, `a package of kind ${kindLabel(pkg)} imports the UI package "${spec}"; an agent, a skill or a workflow has no screen of its own (core draws an agent's step from the declaration).`));
    }
  }
  return out;
}

/** Each `cinatra.tools` declaration as a finding; a value the product does not read is a finding too (never a pass). */
function toolDeclarationFindings(pkg) {
  const block = pkg?.cinatra;
  const tools = isPlainObject(block) && Object.prototype.hasOwnProperty.call(block, "tools") ? block.tools : null;
  if (tools === null || tools === undefined) return [];
  if (!Array.isArray(tools)) {
    return [finding(AGENT_ROLE_RULES.programCode, "package.json", `cinatra.tools of a package of kind ${kindLabel(pkg)} is not an array (a form not read yet, never a pass); an agent declares no tool module.`)];
  }
  return tools.map((t, i) => {
    const what = isPlainObject(t) && typeof t.name === "string"
      ? `the tool ${JSON.stringify(t.name)}${typeof t.module === "string" ? ` (module ${JSON.stringify(t.module)})` : ""}`
      : `the entry cinatra.tools[${i}]`;
    return finding(AGENT_ROLE_RULES.programCode, "package.json", `a package of kind ${kindLabel(pkg)} declares ${what}: a tool module is program code the host runs. An agent ships no program code; a tool belongs in a skill or a connector.`);
  });
}

/**
 * RULE B. An agent ships no program code: each published file that is not
 * content (`isContentFile`), not a test file by its base name and not under a
 * `.git` folder; and each `cinatra.tools` declaration.
 */
export function agentProgramCodeFindings(pkg, publishedFiles) {
  if (!isAgentPackage(pkg, publishedFiles)) return [];
  const files = [...publishedFiles]
    .filter((rel) => !rel.split("/").slice(0, -1).includes(".git") && !isTestFileName(rel) && !isContentFile(rel))
    .sort()
    .map((rel) => finding(AGENT_ROLE_RULES.programCode, rel, `a package of kind ${kindLabel(pkg)} publishes the program file "${rel}"; an agent ships no program code. Scripts go into a skill package the agent depends on; outside calls go into a connector.`));
  return [...files, ...toolDeclarationFindings(pkg)];
}

/** Both agent role rules over one package: its manifest, its published files and an import reader. */
export function checkAgentKindRoles(pkg, publishedFiles, importsOf) {
  return [...uiImportFindings(pkg, publishedFiles, importsOf), ...agentProgramCodeFindings(pkg, publishedFiles)];
}
