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
// that own the constants it reads. The one exception is the UI imports role
// rule at the end of this file (cinatra#5331): it reads code with the
// TypeScript parser, which it loads on demand, only when it judges an agent,
// a skill or a workflow; both workflows that run the checker install that one
// package at a pinned version. A missing parser is an error of the check
// (exit 2), never a pass.

import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";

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
  // produce a false CI signal, never a security gap. This value is the
  // range a scaffold or doc generator writes; the gate does NOT demand it
  // (it asks `isSdkAbiRangeAdmitted`, below).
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
    // The present SDK ABI (X.Y.Z), for the "does the declared range admit it"
    // check of `cinatra.artifact.ui.sdkAbiRange` (cinatra#5131).
    sdkAbiVersion,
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
 * Does the declared SDK ABI range ADMIT the host ABI? (cinatra#5131)
 *
 * MIRRORS the host function `isSdkAbiRangeSatisfied` (with its helpers
 * `rangeBounds`, `parseSemverTriple`, `cmpTriple`) in
 * packages/sdk-extensions/src/register.ts. The checker runs on bare `node`
 * and cannot import that TypeScript module, so the logic is copied here: a
 * change to the host function needs the SAME change here, and a row in the
 * `HOST_RANGE_PARITY` table of the conformance-gate test.
 *
 * Accepted forms (as in the host): exact `X.Y.Z`, bare/x-range `X` / `X.Y` /
 * `X.x` / `X.Y.x` (`x`, `X` or `*` as the wildcard), caret `^X[.Y[.Z]]`,
 * tilde `~X[.Y[.Z]]`, `>=X[.Y[.Z]]` and `=X[.Y[.Z]]`. Major must be >= 1.
 * Everything else (`<`, `>`, `<=`, `||`, hyphen ranges, pre-release) is
 * rejected. Absent / "" / "*" count as unpinned (admitted), exactly like the
 * host; the artifact-ui rule additionally requires a non-empty string.
 */
export function isSdkAbiRangeAdmitted(hostAbi, range) {
  const triple = (v) => {
    const m = String(v).trim().match(/^(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const cmp = (a, b) => {
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    return 0;
  };
  const bounds = (r) => {
    const m = r.match(/^(\^|~|>=|=)?\s*(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?$/);
    if (!m) return null;
    const op = m[1] ?? "=";
    const maj = Number(m[2]);
    if (maj < 1) return null; // major-0 ABI semantics differ — fail closed
    const isWild = (t) => t === undefined || /^[xX*]$/.test(t);
    const min = isWild(m[3]) ? null : Number(m[3]);
    const pat = isWild(m[4]) ? null : Number(m[4]);
    const lower = [maj, min ?? 0, pat ?? 0];
    if (op === ">=") return { lower, upper: null };
    if (op === "^") return { lower, upper: [maj + 1, 0, 0] };
    if (op === "~") return { lower, upper: min === null ? [maj + 1, 0, 0] : [maj, min + 1, 0] };
    if (min === null) return { lower, upper: [maj + 1, 0, 0] };
    if (pat === null) return { lower, upper: [maj, min + 1, 0] };
    return { lower, upper: [maj, min, pat + 1] };
  };
  const r = (range ?? "").trim();
  if (r === "" || r === "*") return true;
  const host = triple(hostAbi);
  if (!host) return false;
  const b = bounds(r);
  if (!b) return false;
  if (cmp(host, b.lower) < 0) return false;
  if (b.upper && cmp(host, b.upper) >= 0) return false;
  return true;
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
 * `scripts/audit/extension-conformance-known-findings.json`, so that run reads an empty baseline. This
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
// parsed package.json and, for the page files, the list of its files (relative
// paths: every regular file of the package's tree, published or not). An
// extension's own repository meets them, and core's run over the pinned packs
// is this same check. All six rules live only here: core keeps no second copy
// (cinatra#3828). A form not read yet is a finding of its rule here: never a
// pass. No rule names an extension; the kind is the manifest's `cinatra.kind`,
// spelled exactly.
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
export const CONTRACT_CONNECTOR_EXPORT_SUBPATHS = Object.freeze(["./setup-page", "./settings-page"]);
/**
 * The connector subpaths the manifest generator loads that the contract does not
 * list (`emitConnectorSetupPages` in generate-extension-manifest.mjs, cinatra#3828).
 */
export const GENERATOR_CONNECTOR_EXPORT_SUBPATHS = Object.freeze(["./skills-settings-page"]);
/** Every subpath only a connector exports: the setup page exports rule reads exactly these keys. */
export const CONNECTOR_ONLY_EXPORT_SUBPATHS = Object.freeze([...CONTRACT_CONNECTOR_EXPORT_SUBPATHS, ...GENERATOR_CONNECTOR_EXPORT_SUBPATHS]);
/** The contract's other subpaths, each with the reason the setup page exports rule does not read it. */
export const OTHER_KIND_EXPORT_SUBPATHS = Object.freeze({
  "./register": "the one universal contract: every kind exposes it",
  "./mcp-module": "for every MCP-capability kind, not for connectors only",
});

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const kindOf = (pkg) => pkg?.cinatra?.kind;
const kindLabel = (pkg) => JSON.stringify(kindOf(pkg) ?? null);
/**
 * A finding. `item` (cinatra#5424) names the one crossing inside `file` when a
 * rule can report several crossings in the same file: the known-findings key
 * is then `rule::file::item`, so a recorded crossing never covers another one.
 */
const finding = (rule, file, detail, item) => (item === undefined ? { rule, file, detail } : { rule, file, detail, item });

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
 * Only a connector ships setup page files: a file at one of the exact
 * SETUP_PAGE_FILES paths, or an entry under a directory of that name (the
 * generator tests presence with `existsSync`, which is true for both).
 * `files` lists the package's regular files, published or not (the generator
 * reads the package folder, not its packlist), and `<path>/` for a directory
 * at one of the exact paths that holds an entry. A link at an exact path is
 * not in it: whether the product takes one depends on its target.
 */
export function setupPageFileFindings(pkg, files) {
  if (kindOf(pkg) === CONNECTOR_KIND) return [];
  return SETUP_PAGE_FILES.filter((path) => files.some((rel) => rel === path || rel.startsWith(`${path}/`))).map((path) =>
    finding(ROLE_RULES.setupPageFiles, path, `a package of kind ${kindLabel(pkg)} ships the setup page file "${path}"; only a connector package ships setup or settings pages.`),
  );
}

/**
 * The key of `patternKeys` (each holds exactly one `*`) that Node's package exports
 * resolution selects for `subpath` when no exact key matches, or null. A key matches when
 * the subpath starts with the text before its `*`, ends with the text after it and is at
 * least as long as the key; of the matching keys Node takes the one with the longest text
 * before the `*`, then the longest key (`PATTERN_KEY_COMPARE` in Node's `esm/resolve`; the
 * same order `scripts/route-graph.mjs` reads: longest prefix, then longest suffix).
 */
function selectedPatternKey(patternKeys, subpath) {
  let best = null;
  for (const key of patternKeys) {
    const star = key.indexOf("*");
    if (!subpath.startsWith(key.slice(0, star)) || !subpath.endsWith(key.slice(star + 1)) || subpath.length < key.length) continue;
    if (best === null) {
      best = key;
      continue;
    }
    const bestStar = best.indexOf("*");
    if (star > bestStar || (star === bestStar && key.length > best.length)) best = key;
  }
  return best;
}

// The conditions Node matches, besides `default`, when `import("<pkg>/<page>")` or `require("<pkg>/<page>")`
// resolves the value of an exports key (Node 22.12 and later, 24: `module-sync` and `node-addons` are on by
// default). A test runs real Node over every value form, so a change of Node's set is seen.
// Held as a list of two sets, one for each way of loading, with no name that spells the loader.
const NODE_CONDITION_SETS = Object.freeze([
  new Set(["node", "import", "module-sync", "node-addons"]),
  new Set(["node", "require", "module-sync", "node-addons"]),
]);
// Conditions the rule reads as matching nothing at run time: `types` only serves the TypeScript compiler.
// Every other key (`browser`, `module`, `webpack`, `turbopack`, `next`, `react-server`, `development` ...)
// may match in the host's bundler, which is not Node: see `exportValueServesNothing`.
const KNOWN_CONDITIONS = Object.freeze(["import", "require", "node", "default", "module-sync", "node-addons", "types"]);

// The outcomes of Node's `resolvePackageTarget` (lib/internal/modules/esm/resolve.js, read from the
// Node 24.20 binary and the same in 22.23), each its own result:
//   SERVED          a string that starts with "./" (the only outcome that serves a page);
//   BLOCKED         `null`, an empty array, and an array whose last result was null (Node returns null);
//   NO_MATCH        no condition of an object matched, or no item of an array did (Node returns undefined:
//                   the next key of an object, the next item of an array, is tried);
//   INVALID_TARGET  Node throws ERR_INVALID_PACKAGE_TARGET: a string that does not start with "./",
//                   `false`, `true`, a number. An ARRAY catches exactly this code and goes on to its next
//                   item (it throws it at the end when it was the last result); an object does not catch it;
//   INVALID_CONFIG  Node throws ERR_INVALID_PACKAGE_CONFIG: an object with an integer-like key ("0", "1" ...),
//                   checked for each object before any of its conditions. NOTHING catches it: an array
//                   rethrows every code but ERR_INVALID_PACKAGE_TARGET, so it ends the whole resolution.
// (Node also throws ERR_INVALID_MODULE_SPECIFIER for a matched part of a pattern that holds a `..` or
// `node_modules` segment; the three page paths hold none, so it never arises here.)
const SERVED = Symbol("served");
const BLOCKED = Symbol("blocked");
const NO_MATCH = Symbol("no match");
const INVALID_TARGET = Symbol("invalid package target");
const INVALID_CONFIG = Symbol("invalid package configuration");

// Node's `resolvePackageTarget` over one value, for one condition set; one of the five outcomes above.
function resolveNodeTarget(target, conditions) {
  if (target === null) return BLOCKED;
  if (typeof target === "string") return target.startsWith("./") ? SERVED : INVALID_TARGET;
  if (Array.isArray(target)) {
    if (target.length === 0) return BLOCKED;
    let last = NO_MATCH;
    for (const item of target) {
      const result = resolveNodeTarget(item, conditions);
      if (result === INVALID_CONFIG || result === SERVED) return result;
      if (result === INVALID_TARGET || result === BLOCKED) last = result;
    }
    return last;
  }
  if (isPlainObject(target)) {
    const keys = Object.keys(target);
    if (keys.some((k) => String(Number(k)) === k && Number(k) >= 0 && Number(k) < 2 ** 32 - 1)) return INVALID_CONFIG;
    for (const key of keys) {
      if (key !== "default" && !conditions.has(key)) continue;
      const result = resolveNodeTarget(target[key], conditions);
      if (result !== NO_MATCH) return result;
    }
    return NO_MATCH;
  }
  return INVALID_TARGET;
}

// Whether `value` holds a string target ("./...") under a condition the rule does not know.
function hasTargetUnderOtherCondition(value) {
  if (Array.isArray(value)) return value.some(hasTargetUnderOtherCondition);
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(([key, inner]) => {
    if (KNOWN_CONDITIONS.includes(key)) return hasTargetUnderOtherCondition(inner);
    const holdsTarget = (v) => (typeof v === "string" ? v.startsWith("./") : Array.isArray(v) ? v.some(holdsTarget) : isPlainObject(v) ? Object.values(v).some(holdsTarget) : false);
    return holdsTarget(inner);
  });
}

/**
 * Whether Node serves nothing for the value of an `exports` key, for sure: neither `import()` nor
 * `require()` of the page reaches a target. ONE reading for every value form and every kind of key
 * the rule meets (an exact page key, the selected pattern, a key with several `*`, a folder mapping):
 * Node's `resolvePackageTarget`, run for the import conditions and for the require conditions
 * (`resolveNodeTarget`, five outcomes: only SERVED serves a page; an invalid target is skipped by an
 * array and an invalid package configuration ends the whole resolution, see the outcomes above); a
 * string target counts when it starts with "./". The rule stays stricter than Node in two stated ways,
 * so it never passes what the host may serve: a target under a condition the rule does not know
 * (`browser`, `module`, `webpack` ..., and an integer-like key, which Node refuses for the whole object)
 * may match in the host's bundler, so the value is not "nothing", and that holds wherever the key stands,
 * also beside a numeric key or inside an array that Node would end first; and a string that starts with
 * "./" counts as served although Node refuses one with a `..` or `node_modules` segment, or whose file
 * is missing (the rule reads the manifest, not files), also as an array item before a valid target.
 * A test runs real Node over each value form alone and in combination.
 */
export function exportValueServesNothing(value) {
  if (hasTargetUnderOtherCondition(value)) return false;
  return !NODE_CONDITION_SETS.some((conditions) => resolveNodeTarget(value, conditions) === SERVED);
}

/** Only a connector has setup page exports: an `exports` subpath key of CONNECTOR_ONLY_EXPORT_SUBPATHS whose value Node resolves to a target (null and every other value that serves nothing export nothing). */
export function setupPageExportFindings(pkg) {
  if (kindOf(pkg) === CONNECTOR_KIND) return [];
  const value = pkg?.exports;
  // Absent, null, a string or an array: the package root only, no subpath key
  // (Node reads an array as fallback targets of "."; an object inside it is a
  // target, never a subpath map; the gate's `readExportsField` classifies it as
  // the "." sugar). A number or a boolean is a form not read yet below: never a pass.
  if (value === undefined || value === null || typeof value === "string" || Array.isArray(value)) return [];
  // cinatra#5424: the item of a finding is the export subpath it names (`exports["./setup-page"]`),
  // or `exports` for a form not read yet (that form is the package's only finding of this rule).
  const notYet = (what) => [
    finding(ROLE_RULES.setupPageExports, "package.json", `package.json \`exports\`${what}, a form not read yet (never a pass) for a package of kind ${kindLabel(pkg)}; only a connector package exports ${CONNECTOR_ONLY_EXPORT_SUBPATHS.join(" or ")}.`, "exports"),
  ];
  if (!isPlainObject(value)) return notYet(` is a ${typeof value}`);
  const keys = Object.keys(value);
  const subpathKeys = keys.filter((k) => k.startsWith("."));
  if (subpathKeys.length === 0) return [];
  if (subpathKeys.length !== keys.length) return notYet(" mixes subpath keys and condition keys");
  const items = [];
  const patternKeys = [];
  for (const key of keys) {
    if (CONNECTOR_ONLY_EXPORT_SUBPATHS.includes(key)) {
      // A value that serves nothing exports nothing (null blocks the subpath).
      if (exportValueServesNothing(value[key])) continue;
      items.push(`exports[${JSON.stringify(key)}]`);
      continue;
    }
    const stars = key.split("*").length - 1;
    if (stars > 1) {
      if (exportValueServesNothing(value[key])) continue;
      return notYet(`: the subpath pattern ${JSON.stringify(key)} has more than one \`*\``);
    }
    if (stars === 1) {
      patternKeys.push(key);
      continue;
    }
    if (key.endsWith("/")) {
      const hit = CONNECTOR_ONLY_EXPORT_SUBPATHS.find((s) => s.startsWith(key));
      if (hit && !exportValueServesNothing(value[key])) return notYet(`: the folder mapping ${JSON.stringify(key)} could match ${JSON.stringify(hit)}`);
    }
  }
  // Scope of this stage (cinatra#3828): the keys of `exports` that are subpath keys (no other
  // position of `exports` holds one), asked per PAGE PATH, because only all keys together decide
  // what Node serves at a path. For each of the three page paths: an exact key wins over every
  // pattern (read above, as before); otherwise Node selects the best of the keys with one `*`
  // (longest text before the `*`, then the longest key, `selectedPatternKey`). If that key's
  // value is exactly `null`, Node blocks the path and exports nothing: no finding from it,
  // whatever other pattern also matches (`{"./*": t, "./*-page": null}` exports no page). If it
  // is a pattern with a value that may serve, that is a form not read yet (as before). A pattern
  // that Node selects for no page path (it matches none, or an exact key or a better pattern wins)
  // gives no finding; main gave a finding for a pattern that merely could match a path an exact
  // key or a better pattern wins, which Node never serves from that pattern.
  // The VALUE of any key the rule meets (the exact page key, the selected pattern, a key with
  // more than one `*`, a folder mapping) is read by ONE function, `exportValueServesNothing`:
  // Node's package target resolution for `import()` and for `require()`, over every value form
  // (a string, an array, a conditions object nested to any depth, null, false, a number). Nothing
  // for sure: no finding. Anything else: a finding, an item for an exact key, a form not read yet
  // for the others. A key with more than one `*` is never selected by Node (it matches no path),
  // and a folder mapping (`"./lib/"`) is not read by Node 22 or later; both stay a form not read
  // yet when their value may serve, because the host's bundler is not Node: its reading of such a
  // key is not checked here. The rule stays stricter than Node in the two ways stated at
  // `exportValueServesNothing` (a condition the rule does not know; a "./" string that Node
  // refuses for a `..` or `node_modules` segment or a missing file). A pattern value is no longer
  // read with the pinned server-entry resolver, which reads an array and nested conditions as no
  // target where Node resolves them. A test runs real Node over every value form, as an exact key,
  // a selected pattern, a key with more than one `*` and a folder mapping.
  // Next stage (not read yet): the files of a target (a "./" string whose file the package does not
  // hold); the exports of a path other than the three page paths; whether a bundler condition the
  // rule does not know (`browser`, `module`, `webpack`) really serves a page, which would let such
  // a value pass.
  for (const page of CONNECTOR_ONLY_EXPORT_SUBPATHS) {
    if (Object.prototype.hasOwnProperty.call(value, page)) continue;
    const selected = selectedPatternKey(patternKeys, page);
    if (selected === null || exportValueServesNothing(value[selected])) continue;
    return notYet(`: the subpath pattern ${JSON.stringify(selected)} could match ${JSON.stringify(page)}`);
  }
  return items.sort().map((item) =>
    finding(ROLE_RULES.setupPageExports, "package.json", `a package of kind ${kindLabel(pkg)} declares the setup page export ${item}; only a connector package exports a setup or settings page.`, item),
  );
}

/** All six kind role rules over one package: its manifest and its files (see setupPageFileFindings). */
export function checkKindRoles(pkg, files) {
  return [
    ...artifactDisplayFindings(pkg),
    ...artifactClaimFindings(pkg),
    ...dashboardContributionFindings(pkg),
    ...setupSurfaceFindings(pkg),
    ...setupPageFileFindings(pkg, files),
    ...setupPageExportFindings(pkg),
  ];
}

// ---------------------------------------------------------------------------
// Agent role rule (cinatra#3828, second step): an agent declares no host-run
// code in its manifest. The rule reads ONE thing: the parsed `package.json` of
// one package. It reads no file of the package, no published-file list and no
// import statement. The kind is the manifest's `cinatra.kind`, spelled exactly
// `"agent"`; the kind is never inferred from files. Each field below is one the
// host really loads from a package of kind `agent` (the generator's collection
// carries no kind filter for it, or the host reads it for the calling pack),
// and the decision for each is "the field is present":
//   - `cinatra.tools`: a tool module the host runs
//     (`packages/sdk-extensions/src/manifest.ts` `parseDeclaredTools`,
//     `src/lib/extension-tool-dispatch.ts`);
//   - `cinatra.serverEntry`: the entry the host imports for every record that
//     declares one (`packages/sdk-extensions/src/loader.ts`
//     `runStaticBundleActivation`), whatever its kind;
//   - `cinatra.fieldRenderers[].component`: a renderer component the generator
//     turns into a literal import (`GENERATED_FIELD_RENDERER_COMPONENTS`);
//   - `cinatra.views`: a chat view component, same generator, every kind;
//   - `cinatra.migrationsDir` (cinatra#3828, next stage): a directory of
//     migration modules the host imports and runs at a trusted-signed install
//     (`src/lib/extension-install-pipeline.ts`, `src/lib/extension-migration-host.ts`),
//     with no kind filter. Here the decision is "the key holds any value":
//     the product counts every present value as a declaration
//     (`packages/sdk-extensions/src/runtime-loader.ts`, `!== undefined`) and
//     refuses a malformed one at install, so `null` and `""` are findings too.
//     Its findings carry the rule `roles.migrations-dir-declared-in-agent`
//     (key `roles.migrations-dir-declared-in-agent::package.json`).
// KEYS (cinatra#5424): each crossing has a key of its own in the known-findings
// list, `roles.host-run-code-declared-in-agent::package.json::<item>`, where
// <item> is `cinatra.tools["<declared name>"]` per tool entry,
// `cinatra.serverEntry`, `cinatra.fieldRenderers["<declared id>"]` per renderer
// entry with a component, and `cinatra.views` (the field). An entry without a
// string name or id is named by its JSON value; a value of `tools` or
// `fieldRenderers` that is not an array is the item `cinatra.tools` or
// `cinatra.fieldRenderers`. No item holds an index or a list, so removing one
// crossing leaves the keys of the others as they are.
// Fields the host does not read for an agent, or reads only under a condition
// the manifest cannot show, are not in the rule (see the pull request text).
// ---------------------------------------------------------------------------

export const AGENT_ROLE_RULES = Object.freeze({
  hostRunCode: "roles.host-run-code-declared-in-agent",
  // A rule of its own, so its key (`rule::file`) differs from the other fields': a package recorded
  // in the known-findings list for another field of this rule is not covered for this one.
  migrationsDir: "roles.migrations-dir-declared-in-agent",
});

const AGENT_KIND = "agent";
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const absent = (v) => v === undefined || v === null;

/** Each `cinatra.tools` declaration as a finding; a value that is present and is not an array is a finding too. Absent, `null` and `[]` pass. */
function toolDeclarationFindings(pkg, block) {
  const tools = hasOwn(block, "tools") ? block.tools : null;
  if (absent(tools)) return [];
  if (!Array.isArray(tools)) {
    return [finding(AGENT_ROLE_RULES.hostRunCode, "package.json", `cinatra.tools of a package of kind ${kindLabel(pkg)} is not an array (a form not read yet, never a pass); an agent declares no tool module.`, "cinatra.tools")];
  }
  return tools.map((t, i) => {
    const what = isPlainObject(t) && typeof t.name === "string"
      ? `the tool ${JSON.stringify(t.name)}${typeof t.module === "string" ? ` (module ${JSON.stringify(t.module)})` : ""}`
      : `the entry cinatra.tools[${i}]`;
    // The item is the tool's declared name (the product refuses a name declared twice); an entry
    // without a string name is named by its own declared value. Never its index.
    const item = `cinatra.tools[${isPlainObject(t) && typeof t.name === "string" ? JSON.stringify(t.name) : JSON.stringify(t)}]`;
    return finding(AGENT_ROLE_RULES.hostRunCode, "package.json", `a package of kind ${kindLabel(pkg)} declares ${what}: a tool module is program code the host runs. An agent declares no host-run code; a tool belongs in a skill or a connector.`, item);
  });
}

/** `cinatra.serverEntry`: any present value but `null`, `undefined` or an empty string is a finding. */
function serverEntryFindings(pkg, block) {
  const entry = hasOwn(block, "serverEntry") ? block.serverEntry : null;
  if (absent(entry) || entry === "") return [];
  return [finding(AGENT_ROLE_RULES.hostRunCode, "package.json", `a package of kind ${kindLabel(pkg)} declares cinatra.serverEntry ${JSON.stringify(entry)}: the host imports and runs a declared server entry. An agent declares no host-run code.`, "cinatra.serverEntry")];
}

/** `cinatra.fieldRenderers`: an entry that carries the key `component` (the product's own test is `component !== undefined`). A value that is not an array is a finding. */
function rendererComponentFindings(pkg, block) {
  const declared = hasOwn(block, "fieldRenderers") ? block.fieldRenderers : null;
  if (absent(declared)) return [];
  if (!Array.isArray(declared)) {
    return [finding(AGENT_ROLE_RULES.hostRunCode, "package.json", `cinatra.fieldRenderers of a package of kind ${kindLabel(pkg)} is not an array (a form not read yet, never a pass); an agent declares no renderer component.`, "cinatra.fieldRenderers")];
  }
  const found = [];
  declared.forEach((e, i) => {
    if (!isPlainObject(e) || e.component === undefined) return;
    const what = typeof e.id === "string" ? `the renderer ${JSON.stringify(e.id)}` : `the entry cinatra.fieldRenderers[${i}]`;
    // The item is the renderer's declared id (the host keys its components by id); an entry without
    // a string id is named by its own declared value. Never its index.
    const item = `cinatra.fieldRenderers[${typeof e.id === "string" ? JSON.stringify(e.id) : JSON.stringify(e)}]`;
    found.push(finding(AGENT_ROLE_RULES.hostRunCode, "package.json", `a package of kind ${kindLabel(pkg)} declares a renderer component for ${what}: the host loads the component it names. An agent declares no host-run code; the host draws a HITL step with its one generic gate.`, item));
  });
  return found;
}

/** `cinatra.views`: a present value (not `null`/`undefined`) is a finding; the host loads each entry of it as a chat view component. */
function chatViewFindings(pkg, block) {
  const views = hasOwn(block, "views") ? block.views : null;
  if (absent(views)) return [];
  return [finding(AGENT_ROLE_RULES.hostRunCode, "package.json", `a package of kind ${kindLabel(pkg)} declares cinatra.views: the host loads each entry as a chat view component. An agent declares no host-run code.`, "cinatra.views")];
}

/** `cinatra.migrationsDir`: the key with any value is a finding (the product's own test is `!== undefined`). */
function migrationsDirFindings(pkg, block) {
  if (!hasOwn(block, "migrationsDir") || block.migrationsDir === undefined) return [];
  return [finding(AGENT_ROLE_RULES.migrationsDir, "package.json", `a package of kind ${kindLabel(pkg)} declares cinatra.migrationsDir ${JSON.stringify(block.migrationsDir)}: the host imports and runs the migration modules of a declared directory at install. An agent declares no host-run code.`)];
}

/**
 * RULE: a package of kind `agent` declares no host-run code in its manifest:
 * no `cinatra.tools`, no `cinatra.serverEntry`, no `cinatra.fieldRenderers`
 * entry with a `component`, no `cinatra.views`, no `cinatra.migrationsDir`.
 * Reads the manifest only.
 */
export function hostRunCodeInAgentFindings(pkg) {
  if (kindOf(pkg) !== AGENT_KIND || !isPlainObject(pkg.cinatra)) return [];
  const block = pkg.cinatra;
  return [
    ...toolDeclarationFindings(pkg, block),
    ...serverEntryFindings(pkg, block),
    ...rendererComponentFindings(pkg, block),
    ...chatViewFindings(pkg, block),
    ...migrationsDirFindings(pkg, block),
  ];
}

/** The agent role rules over one package: its manifest. */
export function checkAgentKindRoles(pkg) {
  return hostRunCodeInAgentFindings(pkg);
}

// ---------------------------------------------------------------------------
// UI imports role rule (cinatra#5331, after cinatra#4532): an agent, a skill
// or a workflow has no screen of its own (core draws an agent's HITL step with
// its one generic gate from the declaration), so a code file of such a package
// imports and re-exports no UI package. This is the ONE reading: core's own
// checks over the pinned packs (scripts/audit/agent-extension-ui-imports-gate.mjs
// and the dependency class of scripts/audit/agent-extension-code-gate.mjs)
// import the list, the role-pack decision, the file test and the parse from
// here, so an extension's own repository and core decide alike.
//
// The reading parses with the TypeScript parser (never as text: a type-only
// import counts, JSX parses by file kind, an import inside a string or a
// comment is no import, a file that does not parse fails closed). The parser
// is loaded on demand by `loadTypeScriptParser`; when it cannot be loaded the
// rule throws a ScannerError, which the checker turns into exit 2.
// ---------------------------------------------------------------------------

/** An error of a check (exit 2), never a finding and never a pass. */
export class ScannerError extends Error {}

/** The UI packages: a code file of an agent, a skill or a workflow imports none of them, nor a subpath of one. */
export const UI_PACKAGES = Object.freeze(["react", "react-dom", "@cinatra-ai/sdk-ui", "@cinatra-ai/design-primitives"]);
/** The manifest kinds that are judged as role packs besides an agent. */
export const ROLE_KINDS = Object.freeze(["skill", "workflow"]);
/** The one agent definition file the product's discovery reads (see agent-extension-code-gate.mjs, THE AGENT RULE). */
export const AGENT_DEFINITION_PATHS = Object.freeze(["cinatra/oas.json"]);

/** Does one of `entries` (`{ rel }`) lie at, or below, the path `p`? */
export function holdsPath(entries, p) {
  return entries.some((e) => e.rel === p || e.rel.startsWith(`${p}/`));
}
/** An agent: manifest kind `agent`, or a tree that holds `cinatra/oas.json`. */
export function isAgentPack(kind, entries) {
  return kind === "agent" || AGENT_DEFINITION_PATHS.some((p) => holdsPath(entries, p));
}
/** An agent, a skill or a workflow. */
export function isRolePack(kind, entries) {
  return ROLE_KINDS.includes(kind) || isAgentPack(kind, entries);
}
/** True when the BASE NAME of `rel` is `*.test.<ext>` or `*.spec.<ext>`; a folder never decides (a `test/` folder holds helpers and runtime code too). */
export function isTestFile(rel) {
  return /\.(?:test|spec)\.[^./]+$/.test(rel.slice(rel.lastIndexOf("/") + 1));
}

export const CODE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
export const DECLARATION_FILE_RE = /\.d\.(?:[^./]+\.)?[mc]?ts$/i;

/** Is `rel` a code file the rule reads (a code kind, no declaration file, no test file)? */
export function isUiImportFile(rel) {
  const name = rel.slice(rel.lastIndexOf("/") + 1);
  return CODE_FILE_RE.test(name) && !DECLARATION_FILE_RE.test(name) && !isTestFile(rel);
}

/** Is `spec` a UI package, or a subpath of one? The spelling is exact. */
export function isUiSpecifier(spec) {
  return UI_PACKAGES.some((p) => spec === p || spec.startsWith(`${p}/`));
}

const PARSER_PACKAGE = "typescript";
let parserCache = null;

/**
 * The TypeScript parser, loaded once on demand from the place this file lies
 * in (core's own install, or the package the workflows install next to the
 * checker). `load` replaces the loader in a test. Throws a ScannerError that
 * names the package when it cannot be loaded.
 */
export function loadTypeScriptParser(load = () => createRequire(import.meta.url)(PARSER_PACKAGE)) {
  if (parserCache) return parserCache;
  let ts;
  try {
    ts = load();
  } catch (err) {
    throw new ScannerError(
      `the UI imports rule cannot load the TypeScript parser (the package "${PARSER_PACKAGE}": ${err?.code ?? err?.message ?? err}); ` +
        "the workflow that runs this check installs it at a pinned version. The check fails closed.",
    );
  }
  if (typeof ts?.createSourceFile !== "function") throw new ScannerError(`the package "${PARSER_PACKAGE}" carries no createSourceFile; the check fails closed.`);
  parserCache = ts;
  return ts;
}

function scriptKindOf(ts, rel) {
  const ext = rel.slice(rel.lastIndexOf(".") + 1).toLowerCase();
  if (ext === "tsx") return ts.ScriptKind.TSX;
  if (ext === "jsx") return ts.ScriptKind.JSX;
  if (ext === "js" || ext === "mjs" || ext === "cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** `text` parsed as the code file `rel`; a file that does not parse is a ScannerError naming `label`. */
function parseCodeFile(ts, rel, text, label) {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKindOf(ts, rel));
  const diag = sf.parseDiagnostics ?? [];
  if (diag.length) {
    const d = diag[0];
    const { line, character } = sf.getLineAndCharacterOfPosition(d.start ?? 0);
    throw new ScannerError(`${label} does not parse (${ts.flattenDiagnosticMessageText(d.messageText, " ")} at ${line + 1}:${character + 1}); the check fails closed`);
  }
  return sf;
}

/**
 * The UI specifiers of the static import and re-export declarations of `text`
 * (the file `rel`), sorted, each once. A file that does not parse is a
 * ScannerError naming `label`.
 */
export function uiImportSpecifiers(rel, text, label = rel) {
  const ts = loadTypeScriptParser();
  const sf = parseCodeFile(ts, rel, text, label);
  const found = new Set();
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      if (isUiSpecifier(node.moduleSpecifier.text)) found.add(node.moduleSpecifier.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...found].sort();
}

export const UI_IMPORT_RULES = Object.freeze({
  uiImport: "roles.ui-import-in-agent-skill-or-workflow",
});

/**
 * RULE: a code file of an agent, a skill or a workflow imports and re-exports
 * no UI package. `files` are the package's files (relative paths, regular
 * files only), `readText(rel)` reads one. A package of another kind is not
 * read and needs no parser. One finding per file and UI specifier, the item
 * `<path> -> <specifier>` of core's check. Throws a ScannerError (exit 2) on
 * a missing parser or a file that does not parse.
 */
export function uiImportFindings(pkg, files, readText) {
  const kind = kindOf(pkg);
  if (!isRolePack(kind, files.map((rel) => ({ rel })))) return [];
  loadTypeScriptParser();
  const found = [];
  for (const rel of files.filter(isUiImportFile).sort()) {
    for (const spec of uiImportSpecifiers(rel, readText(rel))) {
      // cinatra#5424: the item is the imported specifier as a JSON string (`imports[<specifier>]`); one finding per file and specifier.
      found.push(finding(UI_IMPORT_RULES.uiImport, rel, `a package of kind ${kindLabel(pkg)} imports or re-exports the UI package ${JSON.stringify(spec)} (${rel} -> ${spec}). An agent, a skill or a workflow ships no screen: core draws an agent's HITL step from its declaration.`, `imports[${JSON.stringify(spec)}]`));
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// cinatra#3968: an extension package does not import the sharing panels.
//
// The application draws a connector's Sharing tab; a package of any kind draws
// no Sharing page of its own. The panels live in the application
// (cinatra#5336) and the SDK no longer exports them, so the rule forbids two
// FIXED specifiers: the SDK path the panels had (no SDK export answers it any
// more), and the panels' module in the application in its `@/` alias form. The
// rule stays although the SDK path is gone: an extension must never draw
// Sharing, and this reader also reads the files and forms the general import
// rules do not (built output, `module.require()`, `import x = require()`, a type
// `import()`).
// ---------------------------------------------------------------------------

/** The SDK path the panels had until cinatra#5336; the SDK no longer exports it. */
export const SHARING_PANELS_SDK_SPECIFIER = "@cinatra-ai/sdk-ui/connector-sharing-panels";
/** The panels' module in the application, in its `@/` alias form. */
export const SHARING_PANELS_APP_SPECIFIER = "@/components/extensions/connector-sharing-panels";
/** The specifiers the rule forbids. */
export const SHARING_PANELS_SPECIFIERS = Object.freeze([SHARING_PANELS_SDK_SPECIFIER, SHARING_PANELS_APP_SPECIFIER]);

/**
 * The source extensions the product resolves for an import (tsconfig.json:5
 * `allowJs`: .js .jsx .mjs .cjs; tsconfig.json:15 `allowImportingTsExtensions`:
 * .ts .tsx .mts .cts).
 */
const SOURCE_EXTENSION_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/**
 * `spec` as the product's resolver reads it, for a comparison with a fixed
 * specifier: a query or hash after the path is dropped (the bundler's resource
 * query and fragment; a leading `#` is a package `imports` alias and stays), a
 * source extension is dropped, and then a trailing `/index` (tsconfig.json:12
 * `moduleResolution: "bundler"` resolves a folder to its index).
 */
export function normalizedModuleSpecifier(spec) {
  let s = String(spec);
  const cut = s.slice(1).search(/[?#]/);
  if (cut >= 0) s = s.slice(0, cut + 1);
  return s.replace(SOURCE_EXTENSION_RE, "").replace(/\/index$/, "");
}

export const SHARING_PANELS_RULES = Object.freeze({
  sharingPanelsImport: "imports.sharing-panels-in-extension",
});

/**
 * The module specifiers `text` (the code file `rel`) loads or names, sorted,
 * each once: a static import (type-only included) and `import x = require()`,
 * an export-from, a dynamic `import()`, a `require()` or `module.require()` and
 * a type `import()` whose argument is a string literal (a template without a
 * substitution included). A string elsewhere is no specifier. A file that does
 * not parse is a ScannerError naming `label`.
 */
export function moduleSpecifiers(rel, text, label = rel) {
  const ts = loadTypeScriptParser();
  const sf = parseCodeFile(ts, rel, text, label);
  const found = new Set();
  const take = (node) => {
    if (node && ts.isStringLiteralLike(node)) found.add(node.text);
  };
  const isRequire = (callee) =>
    (ts.isIdentifier(callee) && callee.text === "require") ||
    (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "module" && callee.name.text === "require");
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) take(node.moduleSpecifier);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) take(node.moduleReference.expression);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || isRequire(node.expression))) take(node.arguments[0]);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) take(node.argument.literal);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...found].sort();
}

/**
 * RULE (cinatra#3968): a code file of an extension package of any kind does
 * not import the sharing panels under any of `specifiers`
 * (`SHARING_PANELS_SPECIFIERS`). `files` and `readText` as for
 * `uiImportFindings`. A file whose text holds none of the specifiers is not
 * parsed; one that holds one is parsed, and only a parsed specifier is a
 * finding, compared after `normalizedModuleSpecifier`. One finding per file
 * and specifier, its `file` `<path> -> <specifier>` (the specifier as written),
 * so each crossing has a key of its own in the known-findings list.
 */
export function sharingPanelsImportFindings(pkg, files, readText, specifiers) {
  if (!Array.isArray(specifiers) || specifiers.length === 0) return [];
  const wanted = new Set(specifiers);
  const found = [];
  for (const rel of files.filter(isUiImportFile).sort()) {
    const text = readText(rel);
    if (!specifiers.some((s) => text.includes(s))) continue;
    for (const spec of moduleSpecifiers(rel, text)) {
      if (!wanted.has(normalizedModuleSpecifier(spec))) continue;
      found.push(finding(SHARING_PANELS_RULES.sharingPanelsImport, `${rel} -> ${spec}`, `a package of kind ${kindLabel(pkg)} imports the sharing panels ${JSON.stringify(spec)} (${rel}). The application draws a connector's Sharing tab; an extension package draws no Sharing page of its own.`));
    }
  }
  return found;
}
