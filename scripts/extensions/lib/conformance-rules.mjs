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
  // The optional `skillDeliveryTransport` names (cinatra#5112), derived the same way.
  const llmSkillDeliveryTransports = extractStringArrayConst(
    llmProviderContractSrc,
    "LLM_SKILL_DELIVERY_TRANSPORTS",
  );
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
  if (!llmSkillDeliveryTransports || llmSkillDeliveryTransports.length === 0) {
    return { ok: false, missing: [], derivationFailed: "LLM_SKILL_DELIVERY_TRANSPORTS" };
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
    llmSkillDeliveryTransports: new Set(llmSkillDeliveryTransports),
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
// The day each rule came to core's main (cinatra#3828), as `YYYY-MM-DD` (UTC):
// every rule name of this file and of ../conformance-gate.mjs, once. Core's
// rule for the callers (scripts/ci/extension-suite-gate.mjs) counts 30 days from
// it: an extension repository's caller may lack a rule that long. The days up to
// 2026-12-15 were read from core's history. A NEW RULE is written here in the
// change that brings it, with the day of that change; a rule without a day
// fails the rule for the callers. A day is not moved later.
// ---------------------------------------------------------------------------
export const RULE_DAYS = Object.freeze({
  "2026-07-06": [
    "ctx-ports.undocumented-access",
    "env-ban.direct-process-env-access",
    "fs-ban.direct-filesystem-access",
    "hygiene.internal-hostname-reference",
    "hygiene.private-repo-reference",
    "imports.core-internal",
    "imports.deep-dist",
    "imports.non-sdk-first-party",
    "imports.undeclared-sdk-subpath",
    "manifest.agent-missing-oas",
    "manifest.agent-oas-invalid-json",
    "manifest.artifact-extraneous-keys",
    "manifest.artifact-sdk-abi-range-present",
    "manifest.connector-access-config-format-version",
    "manifest.connector-access-config-invalid-json",
    "manifest.connector-access-config-scope-xor",
    "manifest.connector-missing-access-config",
    "manifest.connector-sdk-abi-range-advisory",
    "manifest.missing",
    "manifest.sdk-abi-range-malformed",
    "manifest.webhooks-shape",
    "packlist.forbidden-file",
    "packlist.no-files-allowlist",
    "packlist.pack-dry-run-failed",
  ],
  "2026-07-15": [
    "manifest.artifact-ui-abi-version",
    "manifest.artifact-ui-entry-out-of-scope",
    "manifest.artifact-ui-entry-uncontained",
    "manifest.artifact-ui-entry-unresolved",
    "manifest.artifact-ui-extraneous-key",
    "manifest.artifact-ui-props-api-version",
    "manifest.artifact-ui-renderer-ports",
    "manifest.artifact-ui-renderer-shape",
    "manifest.artifact-ui-renderers-empty",
    "manifest.artifact-ui-representations",
    "manifest.artifact-ui-sdk-abi-range",
    "manifest.artifact-ui-shape",
    "manifest.artifact-ui-unknown-slot",
  ],
  "2026-07-16": [
    "manifest.artifact-ui-empty",
    "manifest.artifact-ui-registry-item-description",
    "manifest.artifact-ui-registry-item-duplicate-name",
    "manifest.artifact-ui-registry-item-entry-out-of-scope",
    "manifest.artifact-ui-registry-item-entry-uncontained",
    "manifest.artifact-ui-registry-item-entry-unresolved",
    "manifest.artifact-ui-registry-item-extraneous-key",
    "manifest.artifact-ui-registry-item-name",
    "manifest.artifact-ui-registry-item-shape",
    "manifest.artifact-ui-registry-item-type",
    "manifest.artifact-ui-registry-items-shape",
    "manifest.chat-views-abi-version",
    "manifest.chat-views-duplicate-viewtype",
    "manifest.chat-views-empty",
    "manifest.chat-views-entry-extraneous-key",
    "manifest.chat-views-entry-out-of-scope",
    "manifest.chat-views-entry-path",
    "manifest.chat-views-entry-shape",
    "manifest.chat-views-entry-unresolved",
    "manifest.chat-views-extraneous-key",
    "manifest.chat-views-props-api-version",
    "manifest.chat-views-shape",
    "manifest.chat-views-viewtype",
  ],
  "2026-07-17": [
    "manifest.llm-provider-abi-version",
    "manifest.llm-provider-capabilities-extraneous-key",
    "manifest.llm-provider-capabilities-missing",
    "manifest.llm-provider-capabilities-shape",
    "manifest.llm-provider-capability-flag",
    "manifest.llm-provider-extraneous-key",
    "manifest.llm-provider-models-allowed",
    "manifest.llm-provider-models-default",
    "manifest.llm-provider-models-default-not-allowed",
    "manifest.llm-provider-models-extraneous-key",
    "manifest.llm-provider-models-shape",
    "manifest.llm-provider-native-mcp-approval",
    "manifest.llm-provider-native-mcp-extraneous-key",
    "manifest.llm-provider-native-mcp-shape",
    "manifest.llm-provider-native-mcp-status",
    "manifest.llm-provider-native-mcp-transports",
    "manifest.llm-provider-provider",
    "manifest.llm-provider-shape",
  ],
  "2026-07-29": [
    "manifest.llm-provider-flag-type",
    "manifest.llm-provider-wizard-subset",
  ],
  "2026-08-07": [
    "manifest.logo-escapes-package",
    "manifest.logo-malformed",
    "manifest.logo-not-svg",
    "manifest.logo-out-of-scope",
    "manifest.logo-unresolved",
  ],
  "2026-08-29": [
    "manifest.artifact-ui-entry-not-exported",
    "manifest.artifact-ui-exports-invalid",
    "manifest.artifact-ui-exports-missing",
  ],
  "2026-09-30": [
    "border.connector-claims-artifact",
    "border.connector-creates-artifact",
    "border.connector-declares-produces",
    "border.connector-floor-stale",
    "floor.connector-known-finding-cured",
    "floor.connector-known-finding-stale",
  ],
  "2026-11-28": [
    "manifest.agent-assistant-config-invalid",
    "manifest.agent-assistant-config-unpublished",
    "manifest.agent-assistant-executor-exclusive",
    "manifest.agent-oas-unpublished",
  ],
  "2026-11-29": [
    "roles.artifact-claim-outside-artifact",
    "roles.artifact-display-outside-artifact",
    "roles.dashboard-contribution-outside-artifact",
    "roles.host-run-code-declared-in-agent",
    "roles.setup-page-export-outside-connector",
    "roles.setup-page-file-outside-connector",
    "roles.setup-surface-outside-connector",
  ],
  "2026-12-02": [
    "roles.ui-import-in-agent-skill-or-workflow",
  ],
  "2026-12-03": [
    "baseline.recorded-finding-gone",
    "imports.sharing-panels-in-extension",
    "roles.migrations-dir-declared-in-agent",
  ],
  "2026-12-15": [
    "roles.step-screen-component-declared",
  ],
  "2026-12-16": [
    "manifest.kind-missing-or-unknown",
    "roles.extension-tool-step",
    "roles.hitl-declaration-outside-agent",
    "roles.primitive-copy-in-agent-skill-or-workflow",
    "roles.program-file-in-agent",
    "roles.screen-file-in-skill-or-workflow",
    "roles.step-screen-component-in-artifact",
    "roles.ui-dependency-in-agent-skill-or-workflow",
  ],
  "2026-12-17": [
    "imports.host-peer-value-import",
    "manifest.artifact-descriptor-invalid",
    "manifest.config-schema-invalid",
    "manifest.dependencies-malformed",
    "manifest.first-party-dependency",
    "manifest.requested-host-ports-unknown",
    "manifest.server-entry-unresolved",
  ],
  "2026-12-18": [
    "manifest.llm-provider-skill-delivery-transport",
    "readme.section-contract",
  ],
});

// ---------------------------------------------------------------------------
// Kind role rules (cinatra#3828, first step): what only one kind of extension
// may declare or ship. Each rule is a pure function over ONE package: its
// parsed package.json and, for the page files, the list of its files (relative
// paths: every regular file of the package's tree, published or not). An
// extension's own repository meets them, and core's run over the pinned packs
// is this same check. All seven rules live only here: core keeps no second copy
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
  stepScreenComponent: "roles.step-screen-component-declared",
  stepScreenComponentInArtifact: "roles.step-screen-component-in-artifact",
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

// ---------------------------------------------------------------------------
// A PORT of how Node resolves an entry of `exports` (cinatra#3828).
//
// Source: lib/internal/modules/esm/resolve.js of Node 24.20.0 (the copy inside the binary, read with
// process.binding("natives")); the same functions, line for line apart from comments and code this
// port does not need, are in Node 22.23.2 (a diff of the two files differs only in unrelated places). It
// is one resolver for both loaders: `import()` calls packageExportsResolve with the conditions
// `node`, `import`, and `require.resolve` of the CommonJS loader calls the same function with `node`,
// `require` (`module-sync` and `node-addons` are in both sets on Node 22.12 and later and 24).
// Ported, in Node's order: invalidSegmentRegEx and deprecatedInvalidSegmentRegEx, patternRegEx,
// resolvePackageTargetString, isArrayIndex, resolvePackageTarget (with the array's last-exception
// and null rules and the conditions loop with its integer-key check and `default`),
// patternKeyCompare and packageExportsResolve (exact key, then the best pattern).
// What the port leaves out, for a reason each:
//   - `internal`, `base` and the branch of a bare specifier: they serve `imports` ("#..."), never `exports`;
//   - the deprecation warnings Node emits (DEP0166 for an empty segment, DEP0155 for a trailing slash):
//     Node goes on after them, so the port goes on, silently;
//   - `isPathMap` is only read to decide whether to warn, so it is not carried;
//   - the files of a target: Node looks for the file after this function; the rule reads the manifest.
// The URL of the package is a made-up constant (file:///package/package.json): Node resolves a target
// against it and checks that the result stays under the package folder; any base would do.
// The result of the port is an OUTCOME: "served" (a URL: a target is named), "not-exported" (Node's
// null and undefined results, which packageExportsResolve both turns into ERR_PACKAGE_PATH_NOT_EXPORTED),
// or the code of the error Node throws (ERR_INVALID_PACKAGE_TARGET, ERR_INVALID_PACKAGE_CONFIG,
// ERR_INVALID_MODULE_SPECIFIER). A test compares it with real Node on thousands of generated values.
// ---------------------------------------------------------------------------

class NodePackageError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const NODE_INVALID_SEGMENT_RE = /(^|\\|\/)((\.|%2e)(\.|%2e)?|(n|%6e|%4e)(o|%6f|%4f)(d|%64|%44)(e|%65|%45)(_|%5f)(m|%6d|%4d)(o|%6f|%4f)(d|%64|%44)(u|%75|%55)(l|%6c|%4c)(e|%65|%45)(s|%73|%53))?(\\|\/|$)/i;
const NODE_DEPRECATED_INVALID_SEGMENT_RE = /(^|\\|\/)((\.|%2e)(\.|%2e)?|(n|%6e|%4e)(o|%6f|%4f)(d|%64|%44)(e|%65|%45)(_|%5f)(m|%6d|%4d)(o|%6f|%4f)(d|%64|%44)(u|%75|%55)(l|%6c|%4c)(e|%65|%45)(s|%73|%53))(\\|\/|$)/i;
const NODE_PATTERN_RE = /\*/g;
const NODE_PACKAGE_JSON_URL = new URL("file:///package/package.json");

function nodeResolvePackageTargetString(target, subpath, match, pattern) {
  if (subpath !== "" && !pattern && target[target.length - 1] !== "/") throw new NodePackageError("ERR_INVALID_PACKAGE_TARGET");

  if (!target.startsWith("./")) throw new NodePackageError("ERR_INVALID_PACKAGE_TARGET");

  if (NODE_INVALID_SEGMENT_RE.exec(target.slice(2)) !== null) {
    if (NODE_DEPRECATED_INVALID_SEGMENT_RE.exec(target.slice(2)) === null) {
      // Node emits a deprecation warning here and goes on.
    } else {
      throw new NodePackageError("ERR_INVALID_PACKAGE_TARGET");
    }
  }

  const resolved = new URL(target, NODE_PACKAGE_JSON_URL);
  const resolvedPath = resolved.pathname;
  const packagePath = new URL(".", NODE_PACKAGE_JSON_URL).pathname;

  if (!resolvedPath.startsWith(packagePath)) throw new NodePackageError("ERR_INVALID_PACKAGE_TARGET");

  if (subpath === "") return resolved;

  if (NODE_INVALID_SEGMENT_RE.exec(subpath) !== null) {
    if (NODE_DEPRECATED_INVALID_SEGMENT_RE.exec(subpath) === null) {
      // Node emits a deprecation warning here and goes on.
    } else {
      throw new NodePackageError("ERR_INVALID_MODULE_SPECIFIER");
    }
  }

  if (pattern) return new URL(resolved.href.replace(NODE_PATTERN_RE, () => subpath));

  return new URL(subpath, resolved);
}

function nodeIsArrayIndex(key) {
  const keyNum = +key;
  if (`${keyNum}` !== key) return false;
  return keyNum >= 0 && keyNum < 0xffff_ffff;
}

function nodeResolvePackageTarget(target, subpath, packageSubpath, pattern, conditions) {
  if (typeof target === "string") {
    return nodeResolvePackageTargetString(target, subpath, packageSubpath, pattern);
  } else if (Array.isArray(target)) {
    if (target.length === 0) return null;

    let lastException;
    for (let i = 0; i < target.length; i++) {
      const targetItem = target[i];
      let resolveResult;
      try {
        resolveResult = nodeResolvePackageTarget(targetItem, subpath, packageSubpath, pattern, conditions);
      } catch (e) {
        lastException = e;
        if (e.code === "ERR_INVALID_PACKAGE_TARGET") continue;
        throw e;
      }
      if (resolveResult === undefined) continue;
      if (resolveResult === null) {
        lastException = null;
        continue;
      }
      return resolveResult;
    }
    if (lastException == null) return lastException;
    throw lastException;
  } else if (typeof target === "object" && target !== null) {
    const keys = Object.getOwnPropertyNames(target);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (nodeIsArrayIndex(key)) throw new NodePackageError("ERR_INVALID_PACKAGE_CONFIG");
    }
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === "default" || conditions.has(key)) {
        const conditionalTarget = target[key];
        const resolveResult = nodeResolvePackageTarget(conditionalTarget, subpath, packageSubpath, pattern, conditions);
        if (resolveResult === undefined) continue;
        return resolveResult;
      }
    }
    return undefined;
  } else if (target === null) {
    return null;
  }
  throw new NodePackageError("ERR_INVALID_PACKAGE_TARGET");
}

function nodePatternKeyCompare(a, b) {
  const aPatternIndex = a.indexOf("*");
  const bPatternIndex = b.indexOf("*");
  const baseLenA = aPatternIndex === -1 ? a.length : aPatternIndex + 1;
  const baseLenB = bPatternIndex === -1 ? b.length : bPatternIndex + 1;
  if (baseLenA > baseLenB) return -1;
  if (baseLenB > baseLenA) return 1;
  if (aPatternIndex === -1) return 1;
  if (bPatternIndex === -1) return -1;
  if (a.length > b.length) return -1;
  if (b.length > a.length) return 1;
  return 0;
}

// The outcome of one resolution (see the header): a result of Node's functions, or the error they throw.
function nodeOutcome(resolve, key, exact) {
  try {
    const result = resolve();
    return { outcome: result === null || result === undefined ? "not-exported" : "served", key, exact };
  } catch (e) {
    return { outcome: e?.code ?? "unexpected-error", key, exact };
  }
}

/**
 * Node's packageExportsResolve over the map of subpath keys `exportsMap` for the request
 * `packageSubpath` (`"./setup-page"`), with the condition sets `conditions` (anything with `has(key)`):
 * `{ outcome, key, exact }`, `key` being the key of the map Node selects (null when none), `exact`
 * whether it is an exact key and not a pattern.
 */
export function nodePackageExportsResolve(exportsMap, packageSubpath, conditions) {
  if (Object.prototype.hasOwnProperty.call(exportsMap, packageSubpath) && !packageSubpath.includes("*") && !packageSubpath.endsWith("/")) {
    const target = exportsMap[packageSubpath];
    return nodeOutcome(() => nodeResolvePackageTarget(target, "", packageSubpath, false, conditions), packageSubpath, true);
  }

  let bestMatch = "";
  let bestMatchSubpath;
  const keys = Object.getOwnPropertyNames(exportsMap);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const patternIndex = key.indexOf("*");
    if (patternIndex !== -1 && packageSubpath.startsWith(key.slice(0, patternIndex))) {
      const patternTrailer = key.slice(patternIndex + 1);
      if (packageSubpath.length >= key.length && packageSubpath.endsWith(patternTrailer) && nodePatternKeyCompare(bestMatch, key) === 1 && key.lastIndexOf("*") === patternIndex) {
        bestMatch = key;
        bestMatchSubpath = packageSubpath.slice(patternIndex, packageSubpath.length - patternTrailer.length);
      }
    }
  }

  if (bestMatch) {
    const target = exportsMap[bestMatch];
    return nodeOutcome(() => nodeResolvePackageTarget(target, bestMatchSubpath, bestMatch, true, conditions), bestMatch, false);
  }

  return { outcome: "not-exported", key: null, exact: false };
}

// The conditions Node matches, besides `default`, for `import("<pkg>/<page>")` and for
// `require.resolve("<pkg>/<page>")` (Node 22.12 and later and 24: `module-sync` and `node-addons` are on
// by default in both). A test compares the port with real Node, so a change of Node's sets is seen.
export const NODE_IMPORT_CONDITIONS = Object.freeze(new Set(["node", "import", "module-sync", "node-addons"]));
export const NODE_REQUIRE_CONDITIONS = Object.freeze(new Set(["node", "require", "module-sync", "node-addons"]));

// The conditions the rule knows: the ones above, `default`, and `types`, which only the TypeScript compiler
// matches. Any other key (`browser`, `module`, `webpack`, `turbopack`, `next`, `react-server`,
// `development` ...) is an UNKNOWN condition.
const KNOWN_CONDITIONS = new Set(["import", "require", "node", "default", "module-sync", "node-addons", "types"]);
const NODE_CONDITION_SETS = Object.freeze([NODE_IMPORT_CONDITIONS, NODE_REQUIRE_CONDITIONS]);

// WHAT THE RULE READS. The rule reads a value whose every condition key is one it knows (an integer-like
// key is read too: Node refuses it, and the port follows). For such a value it equals Node (a test
// compares the two on thousands of values). A value that holds ANY unknown condition key, at any depth,
// inside an array too, is NOT resolved: it is a form not read yet (never a pass), because the page is a
// literal import that the host's bundler resolves, a bundler is not Node, and which of its conditions
// are active (several at once, in the order of the keys) is not something the rule can model: a
// condition the bundler does not match is skipped and a later one is taken. Whether such a value really
// serves a page is the next stage.
//
// Not a difference but the edge of the question: the rule asks whether the map NAMES a target. Node then
// looks for the file; a "./" target whose file the package does not hold is a target for the rule (the
// rule reads the manifest, not files). The test counts a module-not-found of Node as "named a target".

/** Whether `value` holds an object key that is neither a condition the rule knows nor an integer-like key, at any depth (arrays included). */
function holdsUnknownCondition(value) {
  if (Array.isArray(value)) return value.some(holdsUnknownCondition);
  if (typeof value !== "object" || value === null) return false;
  return Object.getOwnPropertyNames(value).some((key) => (!KNOWN_CONDITIONS.has(key) && !nodeIsArrayIndex(key)) || holdsUnknownCondition(value[key]));
}

/**
 * Whether the page `packageSubpath` may be served from the map of subpath keys `exportsMap`:
 * `{ serves, unread, key, exact }`. `key` is the key Node selects (null when none) and `exact` whether it is
 * an exact key and not a pattern. `unread`: the value of that key holds an unknown condition, so it is not
 * resolved (never a pass). Otherwise `serves`: Node's packageExportsResolve (the port above) names a target
 * for `import()` or for `require()`.
 */
function exportsMayServe(exportsMap, packageSubpath) {
  const selected = nodePackageExportsResolve(exportsMap, packageSubpath, NODE_IMPORT_CONDITIONS);
  const where = { key: selected.key, exact: selected.exact };
  if (selected.key !== null && holdsUnknownCondition(exportsMap[selected.key])) return { serves: false, unread: true, ...where };
  const serves = NODE_CONDITION_SETS.some((conditions) => nodePackageExportsResolve(exportsMap, packageSubpath, conditions).outcome === "served");
  return { serves, unread: false, ...where };
}

/** Whether the value of a key that Node never selects may serve, were it an exact key; a value with an unknown condition is not read, so it may. */
function valueMayServe(value, key) {
  if (holdsUnknownCondition(value)) return true;
  return NODE_CONDITION_SETS.some((conditions) => nodeOutcome(() => nodeResolvePackageTarget(value, "", key, false, conditions), key, true).outcome === "served");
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
  // Scope (cinatra#3828): the keys of `exports` that are subpath keys (no other position of `exports`
  // holds one), asked per PAGE PATH, because only all keys together decide what Node serves at a path.
  // For each of the three page paths the rule asks Node's own steps (the port above,
  // `nodePackageExportsResolve`): which key Node selects (an exact key wins over every pattern; among
  // patterns the longest text before the `*`, then the longest key), and what Node does with its value,
  // for `import()` and for `require()`. If the value of that key holds a condition the rule does not know
  // (at any depth), it is not resolved: a form not read yet. Otherwise, if Node names a target, that is a
  // finding: an item for an exact key, a form not read yet for a pattern. Otherwise the path is not
  // exported and there is no finding, whatever other key also could match: `{"./*": t, "./*-page": null}`
  // exports no page; a pattern Node selects for no page path gives none. Every value form of known
  // conditions is read by the port (a string, an array, a conditions object nested to any depth, null,
  // false, a number, an integer-like key, a forbidden segment): the rule holds no reading of its own of
  // any of them. A test generates thousands of values from a grammar with a fixed seed and compares the
  // port with real Node (`import()` and `require.resolve`) on each.
  //
  // Keys Node never selects. A key with more than one `*` matches no path in Node, and Node 17 and later
  // does not read a folder mapping (`"./"`, `"./lib/"`); an older or another bundler may. Such a key whose
  // value may serve (read as an exact key, with the same port; a value with an unknown condition may) stays
  // a form not read yet, as it was; a folder mapping counts only when a page path starts with it.
  //
  // Next stage (not read yet): a value with a condition the rule does not know (`browser`, `module`,
  // `webpack` ...), which bundler conditions are active and whether the value then serves a page; the files
  // of a target (a "./" string whose file the package does not hold); the exports of a path other than
  // the three page paths; what a bundler does with a key Node never selects.
  for (const key of keys) {
    const stars = key.split("*").length - 1;
    if (stars > 1) {
      if (valueMayServe(value[key], key)) return notYet(`: the subpath pattern ${JSON.stringify(key)} has more than one \`*\``);
      continue;
    }
    if (stars === 0 && key.endsWith("/")) {
      const hit = CONNECTOR_ONLY_EXPORT_SUBPATHS.find((s) => s.startsWith(key));
      if (hit && valueMayServe(value[key], key)) return notYet(`: the folder mapping ${JSON.stringify(key)} could match ${JSON.stringify(hit)}`);
    }
  }
  const items = [];
  let notYetWhat = null; // the first form not read yet: a pattern that serves, or a value with an unknown condition
  for (const page of CONNECTOR_ONLY_EXPORT_SUBPATHS) {
    const served = exportsMayServe(value, page);
    if (served.unread) {
      if (notYetWhat === null) notYetWhat = `: the value of ${JSON.stringify(served.key)}, which Node selects for ${JSON.stringify(page)}, holds a condition the rule does not know`;
      continue;
    }
    if (!served.serves) continue;
    if (served.exact) items.push(`exports[${JSON.stringify(page)}]`);
    else if (notYetWhat === null) notYetWhat = `: the subpath pattern ${JSON.stringify(served.key)} could match ${JSON.stringify(page)}`;
  }
  if (notYetWhat !== null) return notYet(notYetWhat);
  return items.sort().map((item) =>
    finding(ROLE_RULES.setupPageExports, "package.json", `a package of kind ${kindLabel(pkg)} declares the setup page export ${item}; only a connector package exports a setup or settings page.`, item),
  );
}

/**
 * No step screen component in a package of any kind (cinatra#5649): an agent's step is never drawn by a
 * screen component an extension ships; core draws it from the data the step emits (A2UI), and an artifact
 * package carries only views of artifacts.
 * WHAT IT READS: the manifest's `cinatra.fieldRenderers` array, the entries that carry a `component`
 * (`rendererComponentEntries`, the reader the agent rule uses), in a package of EVERY kind:
 *   - kind `agent`: its own rule reads the same entries (`roles.host-run-code-declared-in-agent`), with
 *     findings and keys as they were; this rule gives no second finding for it;
 *   - kind `artifact`: the finding has a rule id of its own, `roles.step-screen-component-in-artifact`
 *     (second stage). The known findings list only shrinks for a rule its base already names, and the
 *     pinned artifact components that exist today (A2UI removes them, cinatra#5290 and #5291) are
 *     recorded in that list once, with the rule that first reads them. An artifact package's own
 *     repository runs the shared check with an empty list, so there the finding blocks wherever its
 *     caller enforces;
 *   - every other kind (connector, skill, workflow, a kind not known today, no kind):
 *     `roles.step-screen-component-declared`.
 * It does NOT read `cinatra.artifact.ui` (the views of an artifact: another block, a package of kind
 * artifact that only declares it has no finding), nor a flow's reference to a component, nor a file.
 * A `cinatra.fieldRenderers` that is present and is not an array is a form not read yet: a finding.
 * The finding is keyed by the renderer's declared id, as the agent rule's is.
 */
export function stepScreenComponentFindings(pkg) {
  const kind = kindOf(pkg);
  if (kind === "agent" || !isPlainObject(pkg?.cinatra)) return [];
  const read = rendererComponentEntries(pkg.cinatra);
  if (!read.declared) return [];
  const inArtifact = kind === ARTIFACT_KIND;
  const rule = inArtifact ? ROLE_RULES.stepScreenComponentInArtifact : ROLE_RULES.stepScreenComponent;
  const views = inArtifact ? "; an artifact package carries only views of artifacts (cinatra.artifact.ui)" : "";
  if (!read.array) {
    return [finding(rule, "package.json", `cinatra.fieldRenderers of a package of kind ${kindLabel(pkg)} is not an array (a form not read yet, never a pass); an agent's step is drawn by core from the step's data, not by a screen component an extension ships${views}.`, "cinatra.fieldRenderers")];
  }
  return read.components.map(({ entry: e, index: i }) => {
    const what = typeof e.id === "string" ? `the renderer ${JSON.stringify(e.id)}` : `the entry cinatra.fieldRenderers[${i}]`;
    return finding(rule, "package.json", `a package of kind ${kindLabel(pkg)} declares a step screen component for ${what}: an agent's step is drawn by core from the step's data, never by a screen component an extension ships${views}. Remove the component entry.`, rendererItem(e));
  });
}

/** All seven kind role rules over one package: its manifest and its files (see setupPageFileFindings). */
export function checkKindRoles(pkg, files) {
  return [
    ...artifactDisplayFindings(pkg),
    ...artifactClaimFindings(pkg),
    ...dashboardContributionFindings(pkg),
    ...setupSurfaceFindings(pkg),
    ...setupPageFileFindings(pkg, files),
    ...setupPageExportFindings(pkg),
    ...stepScreenComponentFindings(pkg),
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

/**
 * The `cinatra.fieldRenderers` of a manifest block, read once for the agent rule and the step screen rule:
 * `{ declared: false }` when the key is absent or null; `{ declared: true, array: false }` for a present value
 * that is not an array (a form not read yet); else `{ declared: true, array: true, components }`, the entries
 * that carry the key `component` (the product's own test is `component !== undefined`), each `{ entry, index }`.
 * It reads the manifest's `cinatra.fieldRenderers` and nothing else: `cinatra.artifact.ui` (the views of an
 * artifact) is another block.
 */
function rendererComponentEntries(block) {
  const declared = hasOwn(block, "fieldRenderers") ? block.fieldRenderers : null;
  if (absent(declared)) return { declared: false };
  if (!Array.isArray(declared)) return { declared: true, array: false };
  const components = [];
  declared.forEach((entry, index) => {
    if (isPlainObject(entry) && entry.component !== undefined) components.push({ entry, index });
  });
  return { declared: true, array: true, components };
}

/** The item of a renderer finding: the renderer's declared id (the host keys its components by id); an entry without a string id is named by its own declared value. Never its index. */
const rendererItem = (e) => `cinatra.fieldRenderers[${typeof e.id === "string" ? JSON.stringify(e.id) : JSON.stringify(e)}]`;

/** `cinatra.fieldRenderers`: an entry that carries the key `component` (the product's own test is `component !== undefined`). A value that is not an array is a finding. */
function rendererComponentFindings(pkg, block) {
  const read = rendererComponentEntries(block);
  if (!read.declared) return [];
  if (!read.array) {
    return [finding(AGENT_ROLE_RULES.hostRunCode, "package.json", `cinatra.fieldRenderers of a package of kind ${kindLabel(pkg)} is not an array (a form not read yet, never a pass); an agent declares no renderer component.`, "cinatra.fieldRenderers")];
  }
  return read.components.map(({ entry: e, index: i }) => {
    const what = typeof e.id === "string" ? `the renderer ${JSON.stringify(e.id)}` : `the entry cinatra.fieldRenderers[${i}]`;
    return finding(AGENT_ROLE_RULES.hostRunCode, "package.json", `a package of kind ${kindLabel(pkg)} declares a renderer component for ${what}: the host loads the component it names. An agent declares no host-run code; the host draws a HITL step with its one generic gate.`, rendererItem(e));
  });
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
// imports and re-exports no UI package. This is the ONE check of it: core runs
// it over the pinned packs in its conformance workflow and an extension's own
// repository runs it on itself, so both decide alike.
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
/**
 * The one agent definition file the product's discovery reads (`DEFINITION_PLACES` in
 * packages/agents/src/agent-source-dirs.ts); the product reports an old `cinatra/agent.json` or
 * `agent.json` and does not load it.
 */
export const AGENT_DEFINITION_PATHS = Object.freeze(["cinatra/oas.json"]);

/** Does one of `entries` (`{ rel }`) lie at, or below, the path `p`? */
export function holdsPath(entries, p) {
  return entries.some((e) => e.rel === p || e.rel.startsWith(`${p}/`));
}
/**
 * An agent: manifest kind `agent`, or a tree that holds `cinatra/oas.json`, or a
 * link (`{ link: true }`) at a folder of that path (`cinatra -> definitions`):
 * the product's discovery follows the link, so the definition may lie behind it
 * (cinatra#3828).
 */
export function isAgentPack(kind, entries) {
  return (
    kind === "agent" ||
    AGENT_DEFINITION_PATHS.some((p) => holdsPath(entries, p) || entries.some((e) => e.link === true && p.startsWith(`${e.rel}/`)))
  );
}
/** An agent, a skill or a workflow. */
export function isRolePack(kind, entries) {
  return ROLE_KINDS.includes(kind) || isAgentPack(kind, entries);
}
/** True when the BASE NAME of `rel` is `*.test.<ext>` or `*.spec.<ext>`; a folder never decides (a `test/` folder holds helpers and runtime code too). */
export function isTestFile(rel) {
  return /\.(?:test|spec)\.[^./]+$/.test(rel.slice(rel.lastIndexOf("/") + 1));
}

/**
 * THE CONTENT RULE, closed. A file is content when its extension, exact name
 * or top folder is listed here. Nothing else is content: a file under a
 * `skills/` folder of an agent pack counts like any other file.
 * `rootNames` are content only where the product reads them (cinatra#3828):
 * at the package root and beside the agent definition in `cinatra/`. They are
 * the license files license detection reads (`COPYING`, `.spdx`;
 * packages/extensions/src/license-detection.ts), that the agent materializer
 * carries from the root (packages/agents/src/materialize-agent-package.ts,
 * `_copyRuntimeFiles`) and that the definition loader reads from the root or,
 * failing that, beside `cinatra/oas.json` (packages/agents/src/ensure-agent-package.ts).
 * Its other legal files (`LICENSE`, `NOTICE` and their `.md` forms) are content
 * by `names` and `extensions`.
 */
export const CONTENT = Object.freeze({
  extensions: new Set([".json", ".md", ".txt", ".yaml", ".yml", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".csv"]),
  names: new Set(["LICENSE", "NOTICE", ".gitignore", ".gitattributes", ".npmignore", ".editorconfig"]),
  rootNames: new Set(["COPYING", ".spdx"]),
  topDirs: new Set([".github"]),
});
/** True when `rel` (forward slashes) is content. */
export function isContent(rel) {
  const parts = rel.split("/");
  if (CONTENT.rootNames.has(parts[parts.length - 1]) && (parts.length === 1 || (parts.length === 2 && parts[0] === "cinatra"))) return true;
  if (parts.length >= 2 && CONTENT.topDirs.has(parts[0])) return true;
  const name = parts[parts.length - 1];
  if (CONTENT.names.has(name)) return true;
  const dot = name.lastIndexOf(".");
  return dot > 0 && CONTENT.extensions.has(name.slice(dot).toLowerCase());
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
 * the imported specifier. Throws a ScannerError (exit 2) on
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
// Program file rule (cinatra#3828): an agent ships no program file. The agent
// role rule above reads what the manifest DECLARES; this rule reads the files,
// so a program file nothing declares is a finding too, and a declared one stays
// a finding when only its declaration goes.
//
// WHAT IT READS: the names of the files an agent ships, which are
//   - every file under `cinatra/`, `src/` or `skills/`, published or not, at
//     any depth: the product's publish walk carries every file but generated
//     folders into the tarball (packages/agents/src/verdaccio/client.ts,
//     `walkPackageFiles`), its materializer copies `cinatra/` and `skills/`
//     whole (materialize-agent-package.ts), and core takes an extension from
//     its repository's commit, so it can load an unpublished file of `src/`;
//   - every other file the package publishes (npm's own list in CI; the install
//     road reads a whole tree with `agentFilesShippedFromTree`); outside these
//     three folders the product carries only the root files its materializer
//     names, which are content.
// A shipped file is a finding unless it is content by the closed list CONTENT
// (so a file of an unknown kind is a finding, never a pass), a TypeScript
// declaration file (it holds no program), or a test file by its base name
// (`isTestFile`). A link is a finding whatever its name.
// NOT A FINDING: a repository's own tooling outside these three folders that
// npm does not publish (a check script, a test runner, a test config): the
// materializer does not carry it.
// A link at a folder above the agent definition (`cinatra -> definitions`) makes
// the package an agent (the product follows it) and is itself a finding.
// LIMITS: the content of a file is not read, so a program in a file of a
// content kind passes, and so does a program named like a test.
// ---------------------------------------------------------------------------

export const PROGRAM_FILE_RULES = Object.freeze({
  programFile: "roles.program-file-in-agent",
});

/** The folders of an agent the host reads from the repository's commit, published or not. */
export const AGENT_HOST_READ_DIRS = Object.freeze(["cinatra", "src", "skills"]);

// The files of a WHOLE REPOSITORY TREE an agent ships (cinatra#5421). CI asks
// npm for the published files. The install road runs no npm and may hold the
// whole repository (an install from a repository or an uploaded archive), so
// this reads the manifest's `files` itself. It errs to one side only: what it
// cannot read counts as shipped. A file outside AGENT_HOST_READ_DIRS counts when
//   - `files` lists it or a folder above it. No `files`, or an entry with a
//     pattern other than a trailing `/*` or `/**`, ships every file; an entry
//     with a leading `!` and an ignore file take nothing out. Names npm never
//     publishes (NEVER_PUBLISHED) do not count;
//   - a string of package.json names it, or names its folder with `./`;
//   - it lies in a `node_modules` folder (code names such a file by its package);
//   - code that counts names it: a string of it is a relative path to the file
//     or its folder, or ends with the file's name. Read again for each file found.
// LIMIT: a name put together at run time from parts that name no file or folder.
const NEVER_PUBLISHED = /(?:^|\/)\.npmrc$|^(?:yarn\.lock|bun\.lockb?)$/i;

/** Does the manifest's `files` publish `rel`? Compared without case, as npm does. */
function filesFieldReader(pkg) {
  const field = pkg?.files;
  if (!Array.isArray(field) || field.length === 0 || field.some((e) => typeof e !== "string")) return () => true;
  const entries = field
    .filter((e) => !e.startsWith("!"))
    .map((e) => e.replace(/^\.?\/+/, "").replace(/\/\*{1,2}(?:\/\*)?$/, "").replace(/\/+$/, "").toLowerCase());
  if (entries.some((e) => e === "" || e === "." || e.includes("..") || /[*?[\]{}()|\\]/.test(e))) return () => true;
  return (rel) => entries.some((e) => rel.toLowerCase() === e || rel.toLowerCase().startsWith(`${e}/`));
}

/** The files of `files` that the string `text`, written in a file of the folder `dir` ("" for the root), names. */
function filesNamedBy(text, dir, files) {
  const value = text.split(/[?#]/)[0].split("*")[0];
  const bare = value.replace(/^(?:\.{0,2}\/)+/, "");
  const byName = /\.[^./]+$/.test(bare) ? files.filter((f) => f === bare || f.endsWith(`/${bare}`)) : [];
  if (!/^\.{1,2}\//.test(value)) return byName;
  const parts = [];
  for (const p of `${dir}/${value}`.split("/")) {
    if (p === "..") parts.pop();
    else if (p !== "" && p !== ".") parts.push(p);
  }
  // A cut pattern or a template's start names the folder it stands in.
  if (value !== text && !value.endsWith("/")) parts.pop();
  const at = parts.join("/");
  const stem = at.replace(/\.[cm]?jsx?$/, "");
  return [...byName, ...files.filter((f) => at === "" || f === at || f.startsWith(`${at}/`) || (CODE_FILE_RE.test(f) && [at, stem].includes(f.replace(CODE_FILE_RE, ""))))];
}

/** Every string of the code file `rel`; a template with a substitution gives its start, marked as cut. */
function stringsOfCode(rel, text) {
  const ts = loadTypeScriptParser();
  const out = [];
  const visit = (node) => {
    if (ts.isStringLiteralLike(node)) out.push(node.text);
    else if (ts.isTemplateExpression(node)) {
      out.push(`${node.head.text}*`);
      for (const span of node.templateSpans) out.push(span.literal.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(parseCodeFile(ts, rel, text, rel));
  return out;
}

/** The files of `files` (a whole repository tree, regular files) that the agent package `pkg` ships; `readText(rel)` reads one. */
export function agentFilesShippedFromTree(pkg, files, readText) {
  const published = filesFieldReader(pkg);
  const counts = (rel) => AGENT_HOST_READ_DIRS.some((d) => rel === d || rel.startsWith(`${d}/`)) || rel.split("/").includes("node_modules") || (!NEVER_PUBLISHED.test(rel) && published(rel));
  const shipped = new Set(files.filter(counts));
  // A test file is followed only when something names it.
  const queue = [...shipped].filter((rel) => !isTestFile(rel));
  const followed = new Set();
  const take = (text, dir) => {
    for (const rel of filesNamedBy(text, dir, files)) {
      shipped.add(rel);
      if (!followed.has(rel)) queue.push(rel);
    }
  };
  const manifestStrings = (value, key) => {
    if (typeof value === "string") take(["main", "module", "bin"].includes(key) && !/^\.{0,2}\//.test(value) ? `./${value}` : value, "");
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) manifestStrings(v, key === "bin" ? key : k);
  };
  manifestStrings({ ...pkg, files: null }, "");
  while (queue.length > 0) {
    const rel = queue.pop();
    if (followed.has(rel)) continue;
    followed.add(rel);
    if (!CODE_FILE_RE.test(rel) || DECLARATION_FILE_RE.test(rel)) continue;
    for (const text of stringsOfCode(rel, readText(rel))) take(text, rel.split("/").slice(0, -1).join("/"));
  }
  return files.filter((rel) => shipped.has(rel));
}

/**
 * RULE: a package of kind `agent` (or one that holds an agent definition, see
 * `isAgentPack`) ships no program file. `shipped` are the files it ships, as
 * `{ rel, link }`. One finding per file; the file is the key.
 */
export function programFileInAgentFindings(pkg, shipped) {
  if (!isAgentPack(kindOf(pkg), shipped)) return [];
  return shipped
    .filter(({ rel, link }) => link || !(isContent(rel) || DECLARATION_FILE_RE.test(rel) || isTestFile(rel)))
    .map(({ rel, link }) =>
      finding(
        PROGRAM_FILE_RULES.programFile,
        rel,
        `an agent ships ${link ? "the link" : "the file"} ${rel}, which is ${link ? "not read as content" : "no content file"}. An agent ships its definition and content, no program code: a script belongs in a skill, a tool in a connector, and the host draws an agent's steps.`,
      ),
    )
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Five more role rules (cinatra#3828), which only core's own check read before.
// Each has this one copy: core runs it over the pinned packs, and an extension's
// own repository runs it on itself. Each reads one package: its manifest, or the names of its files, or its
// `cinatra/*.json` flow files. A form the rule does not read is a finding,
// never a pass. No rule names an extension.
//   - roles.extension-tool-step: a flow step of a package of any kind calls
//     the host's `extension_tool` (a module of the calling package the host
//     runs). It reads every object of a `cinatra/<file>.json` with a `data`
//     whose `tool` is `extension_tool`;
//     an API step whose `data` or `tool` cannot be read is a finding too, and
//     so is a `cinatra/oas.json` that does not parse (another JSON file there
//     that does not parse is left to the rules that read it).
//   - roles.ui-dependency-in-agent-skill-or-workflow: an agent, a skill or a
//     workflow declares no dependency on a UI package (`UI_PACKAGES`) in
//     `dependencies`, `peerDependencies`, `optionalDependencies`,
//     `devDependencies` (an `npm:` or `workspace:` alias included) or a bundle
//     field.
//   - roles.hitl-declaration-outside-agent: a skill, a workflow or a connector
//     that holds no agent definition declares no `cinatra.fieldRenderers`
//     entry, with or without a component.
//   - roles.primitive-copy-in-agent-skill-or-workflow: an agent, a skill or a
//     workflow keeps no file under `src/components/ui/` (its own copies of the
//     product's design primitives); a test file by its base name is left out.
//   - roles.screen-file-in-skill-or-workflow: a skill or a workflow that holds
//     no agent definition keeps no `.tsx` or `.jsx` file, published or not (it
//     has no screen; a script in another language is no finding); a test file
//     by its base name is left out, and so are the setup page paths, which
//     their own rule reports. The program file rule above reads an agent.
// ---------------------------------------------------------------------------

export const MORE_ROLE_RULES = Object.freeze({
  extensionToolStep: "roles.extension-tool-step",
  uiDependency: "roles.ui-dependency-in-agent-skill-or-workflow",
  hitlDeclaration: "roles.hitl-declaration-outside-agent",
  primitiveCopy: "roles.primitive-copy-in-agent-skill-or-workflow",
  screenFile: "roles.screen-file-in-skill-or-workflow",
});

// ---------------------------------------------------------------------------
// The kind itself (cinatra#3828): the kind rules read `cinatra.kind`, so a
// manifest names a kind the product knows, spelled exactly. A package without a
// `cinatra` block is the finding `manifest.missing`. The rule runs in CI only:
// an install takes an older published package without a kind as an agent on
// purpose and judges it by the agent rules
// (src/lib/extension-kind-role-install-gate.ts, THE EFFECTIVE KIND).
// ---------------------------------------------------------------------------

export const KIND_RULES = Object.freeze({ extensionKind: "manifest.kind-missing-or-unknown" });

/** The extension kinds the product knows (`EXTENSION_KINDS` in packages/extensions/src/canonical-types.ts). */
export const KNOWN_KINDS = Object.freeze(["agent", "connector", "artifact", "skill", "workflow"]);

/** RULE: a manifest names its extension kind, one the product knows. */
export function extensionKindFindings(pkg) {
  const kind = kindOf(pkg);
  if (KNOWN_KINDS.includes(kind)) return [];
  const what = absent(kind) ? "names no extension kind" : `names the unknown extension kind ${kindLabel(pkg)}`;
  return [finding(KIND_RULES.extensionKind, "package.json", `package.json ${what}. Set cinatra.kind to one of: ${KNOWN_KINDS.join(", ")}.`)];
}

// ---------------------------------------------------------------------------
// The README (cinatra#3828): a rule of the retired check script each extension
// repository copied (`extension-kind-gate.mjs`), ported with the same
// conditions.
//   - readme.section-contract: reads the README.md at the package root, for a
//     package of any kind with a `cinatra` block, against the README contract
//     (the same rules as validateReadmeContent of
//     scripts/audit/extension-readme-gate.mjs, core's own README check): 250 to
//     2500 bytes, no frontmatter, no raw HTML outside code, exactly one H1 with a
//     description paragraph (no bullets, not an italic line only) before the
//     first H2, no H3 or deeper, only the H2 sections "Works with" (optional, at
//     least one bullet, before "Capabilities") and "Capabilities" (required, at
//     least two bullets), and bullets only in each section. A package without
//     a README.md is a finding.
// Stated limits: a README in another file name or folder is not read; Markdown
// is read line by line as the script did (a setext heading, a numbered list or
// an indented code block is not recognised as such).
// ---------------------------------------------------------------------------

export const README_RULES = Object.freeze({ readme: "readme.section-contract" });

export const README_ALLOWED_H2 = Object.freeze(["Works with", "Capabilities"]);
export const README_REQUIRED_H2 = Object.freeze(["Capabilities"]);
export const README_MIN_BYTES = 250;
export const README_MAX_BYTES = 2500;
export const README_WORKS_WITH_MIN_BULLETS = 1;
export const README_CAPABILITIES_MIN_BULLETS = 2;

/** The text without fenced code blocks (``` or ~~~) and inline code spans. */
export function stripReadmeCode(text) {
  const out = [];
  let fence = null;
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (fence === null) {
      const open = trimmed.match(/^(```+|~~~+)/);
      if (open) {
        fence = open[1];
        continue;
      }
      out.push(line.replace(/`[^`\n]*`/g, ""));
    } else {
      const close = trimmed.match(/^(```+|~~~+)\s*$/);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
    }
  }
  return out.join("\n");
}

/** The README as blocks: headings, bullets, paragraphs and blank lines. */
export function readmeBlocks(strippedText) {
  const blocks = [];
  let para = null;
  const flushPara = () => {
    if (para) blocks.push({ type: "para", text: para.trim() });
    para = null;
  };
  for (const raw of strippedText.split("\n")) {
    const line = raw.trim();
    if (line.length === 0) {
      flushPara();
      blocks.push({ type: "blank" });
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      flushPara();
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2].trim() });
      continue;
    }
    const bullet = line.match(/^([-*+])\s+(.+)$/);
    if (bullet) {
      flushPara();
      blocks.push({ type: "bullet", text: bullet[2].trim() });
      continue;
    }
    para = para === null ? line : `${para} ${line}`;
  }
  flushPara();
  return blocks;
}

/** The problems of a README text against the README contract. */
export function readmeContractProblems(text) {
  const problems = [];
  const sizeBytes = Buffer.byteLength(text, "utf8");
  if (sizeBytes < README_MIN_BYTES) problems.push(`it is ${sizeBytes} bytes, under the minimum of ${README_MIN_BYTES}`);
  if (sizeBytes > README_MAX_BYTES) problems.push(`it is ${sizeBytes} bytes, over the maximum of ${README_MAX_BYTES}`);
  if (/^---\s*\r?\n/.test(text) || /^\+\+\+\s*\r?\n/.test(text)) problems.push("it has YAML or TOML frontmatter");
  const stripped = stripReadmeCode(text);
  const html = stripped.match(/<[a-zA-Z][a-zA-Z0-9-]*(\s[^>]*)?\/?>/g) ?? [];
  if (html.length) problems.push(`it has raw HTML outside code: ${html.slice(0, 3).join(", ")}`);

  const blocks = readmeBlocks(stripped);
  const headings = blocks.filter((b) => b.type === "heading");
  const h1s = headings.filter((h) => h.level === 1);
  const h2s = headings.filter((h) => h.level === 2);
  const deep = headings.filter((h) => h.level >= 3);
  if (h1s.length !== 1) problems.push(`it has ${h1s.length} H1 headings, not exactly 1`);
  if (deep.length) problems.push(`it has an H3 or deeper heading ("${deep[0].text}")`);

  const lower = (h) => h.text.trim().toLowerCase();
  const allowed = new Set(README_ALLOWED_H2.map((h) => h.toLowerCase()));
  for (const h of h2s) {
    if (!allowed.has(lower(h))) problems.push(`it has the H2 "## ${h.text}"; only ${README_ALLOWED_H2.map((x) => `"## ${x}"`).join(" and ")} are allowed`);
  }
  const present = new Set(h2s.map(lower));
  for (const req of README_REQUIRED_H2) {
    if (!present.has(req.toLowerCase())) problems.push(`it lacks the required section "## ${req}"`);
  }
  const worksIdx = h2s.findIndex((h) => lower(h) === "works with");
  const capsIdx = h2s.findIndex((h) => lower(h) === "capabilities");
  if (worksIdx >= 0 && capsIdx >= 0 && worksIdx > capsIdx) problems.push('"## Works with" comes after "## Capabilities"');

  if (h1s.length === 1) {
    const end = h2s.length ? blocks.indexOf(h2s[0]) : blocks.length;
    const lede = blocks.slice(blocks.indexOf(h1s[0]) + 1, end);
    const paragraphs = lede.filter((b) => b.type === "para");
    if (paragraphs.length === 0) problems.push("it has no description paragraph between the H1 and the first H2");
    if (lede.some((b) => b.type === "bullet")) problems.push("its description between the H1 and the first H2 holds bullets");
    if (paragraphs.length > 0 && (/^\*[^*]+\*$/.test(paragraphs[0].text) || /^_[^_]+_$/.test(paragraphs[0].text))) {
      problems.push("its description is an italic line only; the description paragraph is the lede");
    }
  }
  h2s.forEach((h, i) => {
    const end = i + 1 < h2s.length ? blocks.indexOf(h2s[i + 1]) : blocks.length;
    const section = blocks.slice(blocks.indexOf(h) + 1, end);
    const paragraphs = section.filter((b) => b.type === "para").length;
    const bullets = section.filter((b) => b.type === "bullet").length;
    if (paragraphs > 0) problems.push(`its section "## ${h.text}" holds ${paragraphs} paragraph(s); a section holds bullets only`);
    if (lower(h) === "capabilities" && bullets < README_CAPABILITIES_MIN_BULLETS) {
      problems.push(`its "## Capabilities" has ${bullets} bullet(s), fewer than ${README_CAPABILITIES_MIN_BULLETS}`);
    }
    if (lower(h) === "works with" && bullets < README_WORKS_WITH_MIN_BULLETS) {
      problems.push(`its "## Works with" has ${bullets} bullet(s), fewer than ${README_WORKS_WITH_MIN_BULLETS}`);
    }
  });
  return problems;
}

/**
 * RULE: the package root holds a README.md that meets the README contract.
 * `readText(rel)` returns the text of a file of the package and throws when it
 * cannot be read; a README that cannot be read is a finding.
 */
export function readmeFindings(pkg, readText) {
  if (!isPlainObject(pkg?.cinatra)) return [];
  let text;
  try {
    text = readText("README.md");
  } catch (err) {
    const why = err?.code === "ENOENT" ? "The package has no README.md at its root" : `README.md cannot be read (${err instanceof Error ? err.message : String(err)})`;
    return [finding(README_RULES.readme, "README.md", `${why}. Write one by the README contract: one H1, a description paragraph, an optional "## Works with" list and a "## Capabilities" list.`)];
  }
  return readmeContractProblems(text).map((p) => finding(README_RULES.readme, "README.md", `README.md: ${p}.`));
}

/** The host tool that runs a module of the calling package. */
export const EXTENSION_TOOL = "extension_tool";
/** A flow file of a package: `cinatra/<name>.json` at the package root. */
export const FLOW_FILE_RE = /^cinatra\/[^/]+\.json$/;

/** The steps of one parsed flow that call `extension_tool`, and the API steps whose call cannot be read, each as `{ id, what }`. */
export function extensionToolSteps(flow) {
  const steps = [];
  const unreadable = [];
  const seen = new WeakSet();
  const walk = (v) => {
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) return v.forEach(walk);
    if (Object.prototype.hasOwnProperty.call(v, "data")) {
      const id = typeof v.id === "string" && v.id ? v.id : typeof v.name === "string" && v.name ? v.name : "(no id)";
      const apiShape = Object.prototype.hasOwnProperty.call(v, "url") || Object.prototype.hasOwnProperty.call(v, "http_method") || v.component_type === "ApiNode";
      let data = v.data;
      if (typeof data === "string") {
        try {
          data = JSON.parse(data);
        } catch {
          data = undefined;
          if (apiShape) unreadable.push({ id, what: "its data is a string that does not parse as JSON" });
        }
      }
      if (isPlainObject(data) && Object.prototype.hasOwnProperty.call(data, "tool")) {
        if (typeof data.tool !== "string" || data.tool.includes("{{")) {
          if (apiShape) unreadable.push({ id, what: "its data.tool is not a plain name" });
        } else if (data.tool === EXTENSION_TOOL) {
          steps.push({ id, what: `it calls ${EXTENSION_TOOL}${isPlainObject(data.input) && typeof data.input.name === "string" ? ` with the module ${JSON.stringify(data.input.name)}` : ""}` });
        }
      }
    }
    for (const c of Object.values(v)) walk(c);
  };
  walk(flow);
  return { steps, unreadable };
}

/** RULE: no flow step calls `extension_tool`. `files` are the package's regular files, `readText(rel)` reads one. */
export function extensionToolStepFindings(pkg, files, readText) {
  const out = [];
  for (const rel of files.filter((f) => FLOW_FILE_RE.test(f)).sort()) {
    let flow;
    try {
      flow = JSON.parse(readText(rel));
    } catch {
      // The agent definition the product reads must parse; another JSON file that does not parse
      // holds no flow the product runs, and the rules that read that file judge it.
      if (AGENT_DEFINITION_PATHS.includes(rel)) {
        out.push(finding(MORE_ROLE_RULES.extensionToolStep, rel, `${rel} does not parse as JSON, so its steps cannot be read (a form not read yet, never a pass).`, "json"));
      }
      continue;
    }
    const { steps, unreadable } = extensionToolSteps(flow);
    for (const s of steps) {
      out.push(finding(MORE_ROLE_RULES.extensionToolStep, rel, `the step ${JSON.stringify(s.id)} of a package of kind ${kindLabel(pkg)}: ${s.what}. The host runs no module of an extension in a flow: such a step uses a generic host step, a connector tool or an agent.`, `steps[${JSON.stringify(s.id)}]`));
    }
    for (const s of unreadable) {
      out.push(finding(MORE_ROLE_RULES.extensionToolStep, rel, `the step ${JSON.stringify(s.id)}: ${s.what}, so the rule cannot tell whether it calls ${EXTENSION_TOOL} (a form not read yet, never a pass).`, `steps[${JSON.stringify(s.id)}]`));
    }
  }
  return out;
}

const DEPENDENCY_FIELDS = Object.freeze(["dependencies", "peerDependencies", "optionalDependencies", "devDependencies"]);
const BUNDLE_FIELDS = Object.freeze(["bundledDependencies", "bundleDependencies"]);
const ALIAS_RE = /^(?:npm:((?:@[^/@\s]+\/)?[^/@\s]+)(?:@.*)?|workspace:((?:@[^/@\s]+\/)?[a-z0-9][^/@\s]*)@.*)$/;

/** RULE: an agent, a skill or a workflow declares no dependency on a UI package. `files` decide only whether the package is an agent. */
export function uiDependencyFindings(pkg, files) {
  if (!isRolePack(kindOf(pkg), files.map((rel) => ({ rel })))) return [];
  const rule = MORE_ROLE_RULES.uiDependency;
  const out = [];
  const say = (field, what, item) => out.push(finding(rule, "package.json", `a package of kind ${kindLabel(pkg)} ${what} in ${field}. An agent, a skill or a workflow ships no screen, so it depends on no UI package.`, item));
  for (const field of DEPENDENCY_FIELDS) {
    const deps = pkg?.[field];
    if (deps === undefined || deps === null) continue;
    if (!isPlainObject(deps)) {
      out.push(finding(rule, "package.json", `${field} of a package of kind ${kindLabel(pkg)} is not an object (a form not read yet, never a pass).`, field));
      continue;
    }
    for (const [key, spec] of Object.entries(deps)) {
      const m = typeof spec === "string" ? ALIAS_RE.exec(spec.trim()) : null;
      const alias = m ? (m[1] ?? m[2]) : undefined;
      if (UI_PACKAGES.includes(key)) say(field, `declares the UI package ${JSON.stringify(key)}`, `${field}[${JSON.stringify(key)}]`);
      else if (alias && UI_PACKAGES.includes(alias)) say(field, `declares ${JSON.stringify(key)}, an alias of the UI package ${JSON.stringify(alias)},`, `${field}[${JSON.stringify(key)}]`);
    }
  }
  for (const field of BUNDLE_FIELDS) {
    const names = pkg?.[field];
    if (names === undefined || names === null || typeof names === "boolean") continue;
    if (!Array.isArray(names) || names.some((n) => typeof n !== "string")) {
      out.push(finding(rule, "package.json", `${field} of a package of kind ${kindLabel(pkg)} is not a list of names (a form not read yet, never a pass).`, field));
      continue;
    }
    for (const n of names) if (UI_PACKAGES.includes(n)) say(field, `bundles the UI package ${JSON.stringify(n)}`, `${field}[${JSON.stringify(n)}]`);
  }
  return out;
}

/** The kinds that declare no HITL step at all, unless the package holds an agent definition. */
export const HITL_FREE_KINDS = Object.freeze(["skill", "workflow", "connector"]);

/** RULE: a skill, a workflow or a connector that is no agent declares no `cinatra.fieldRenderers` entry. */
export function hitlDeclarationFindings(pkg, files) {
  const kind = kindOf(pkg);
  if (!HITL_FREE_KINDS.includes(kind) || isAgentPack(kind, files.map((rel) => ({ rel })))) return [];
  const block = isPlainObject(pkg?.cinatra) ? pkg.cinatra : {};
  const declared = Object.prototype.hasOwnProperty.call(block, "fieldRenderers") ? block.fieldRenderers : null;
  if (declared === undefined || declared === null) return [];
  const rule = MORE_ROLE_RULES.hitlDeclaration;
  if (!Array.isArray(declared)) return [finding(rule, "package.json", `cinatra.fieldRenderers of a package of kind ${kindLabel(pkg)} is not an array (a form not read yet, never a pass).`, "cinatra.fieldRenderers")];
  return declared.map((e) => {
    const name = isPlainObject(e) && typeof e.id === "string" ? JSON.stringify(e.id) : JSON.stringify(e);
    return finding(rule, "package.json", `a package of kind ${kindLabel(pkg)} declares the HITL step ${name} in cinatra.fieldRenderers. A HITL step belongs to an agent.`, `cinatra.fieldRenderers[${name}]`);
  });
}

/** The folder a pack keeps its own copies of the product's design primitives in. */
export const PRIMITIVE_COPY_DIR = "src/components/ui/";

/** RULE: an agent, a skill or a workflow keeps no file under `src/components/ui/` (a test file by its base name left out). */
export function primitiveCopyFindings(pkg, files) {
  if (!isRolePack(kindOf(pkg), files.map((rel) => ({ rel })))) return [];
  return files
    .filter((rel) => rel.startsWith(PRIMITIVE_COPY_DIR) && rel.length > PRIMITIVE_COPY_DIR.length && !isTestFile(rel))
    .sort()
    .map((rel) => finding(MORE_ROLE_RULES.primitiveCopy, rel, `a package of kind ${kindLabel(pkg)} keeps ${rel}, a copy of a design primitive. The product draws an agent's steps with its own primitives.`));
}

/** A screen file by its name, the case of the extension aside. */
export const SCREEN_FILE_RE = /\.(?:tsx|jsx)$/i;

/** RULE: a skill or a workflow that is no agent keeps no `.tsx` or `.jsx` file (a test file by its base name left out; a setup page path is the setup page rule's finding). */
export function screenFileFindings(pkg, files) {
  const kind = kindOf(pkg);
  if (!ROLE_KINDS.includes(kind) || isAgentPack(kind, files.map((rel) => ({ rel })))) return [];
  return files
    .filter((rel) => SCREEN_FILE_RE.test(rel) && !isTestFile(rel) && !SETUP_PAGE_FILES.includes(rel))
    .sort()
    .map((rel) => finding(MORE_ROLE_RULES.screenFile, rel, `a package of kind ${kindLabel(pkg)} keeps the screen file ${rel}. A skill or a workflow has no screen of its own.`));
}

/** The five rules over one package: its manifest, its regular files and their text. */
export function checkMoreRoleRules(pkg, files, readText) {
  return [...extensionToolStepFindings(pkg, files, readText), ...uiDependencyFindings(pkg, files), ...hitlDeclarationFindings(pkg, files), ...primitiveCopyFindings(pkg, files), ...screenFileFindings(pkg, files)];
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

// ---------------------------------------------------------------------------
// What the install or the loader refuses in a package of any kind (cinatra#3828).
// Until now only the check script that each extension repository copied read
// these, in more than 20 versions. Each rule reads one package; none names an
// extension. The product's own refusal stays the authority:
//   - manifest.dependencies-malformed: `cinatra.dependencies`, when present, is
//     what `parseManifestDependencyEdges` (packages/extensions/src/
//     manifest-dependencies.ts) takes: an array of well-formed entries, each
//     package once, none the package itself.
//   - manifest.requested-host-ports-unknown: `cinatra.requestedHostPorts` is an
//     array of names from HOST_PORT_NAMES.
//   - manifest.server-entry-unresolved: `cinatra.serverEntry` names a file of
//     the package as `resolveDeclaredServerEntry` (packages/sdk-extensions/src/
//     runtime-loader.ts) reads it. A TypeScript source is no finding: the
//     release builds the entry.
//   - manifest.first-party-dependency: `package.json` depends on no first-party
//     package but the two SDK packages and the modules the host serves.
//   - manifest.config-schema-invalid: a connector with
//     `uiSurface: "schema-config"` carries a valid `cinatra.configSchema`.
//   - manifest.artifact-descriptor-invalid: an artifact carries the descriptor
//     its install handler takes (packages/extensions/src/artifact-handler.ts),
//     its object type claims included. `cinatra.artifact.ui` has its own rules.
//   - imports.host-peer-value-import: no file the server entry loads at run time
//     imports a host peer as a value; a type-only import is erased and passes.
// Stated limits: a `cinatra/project-template.json` is read by the install only;
// a specifier put together at run time is not seen.
// ---------------------------------------------------------------------------

export const MANIFEST_SHAPE_RULES = Object.freeze({
  dependencies: "manifest.dependencies-malformed",
  requestedHostPorts: "manifest.requested-host-ports-unknown",
  serverEntry: "manifest.server-entry-unresolved",
  firstPartyDependency: "manifest.first-party-dependency",
  configSchema: "manifest.config-schema-invalid",
  artifactDescriptor: "manifest.artifact-descriptor-invalid",
  hostPeerValueImport: "imports.host-peer-value-import",
});

const DEPENDENCY_EDGE_TYPES = Object.freeze(["runtime", "install-time", "peer"]);
const DEPENDENCY_REQUIREMENTS = Object.freeze(["required", "optional"]);
const DEPENDENCY_KINDS = Object.freeze(["agent", "connector", "artifact", "skill", "workflow"]);
const DEPENDENCY_SKILL_ROLES = Object.freeze(["matcher", "authoring"]);
const VERSION_CONSTRAINT_VALUE = Object.freeze({ "semver-range": "range", exact: "version", "git-ref": "ref" });

function nonEmptyStr(v) {
  return typeof v === "string" && v.length > 0;
}

/** The problems of one `cinatra.dependencies` entry; the rules of `validateExtensionDependencyShape`. */
export function dependencyEntryProblems(dep, ownName) {
  if (!isPlainObject(dep)) return ["it is not an object"];
  const problems = [];
  if (!nonEmptyStr(dep.packageName)) problems.push("packageName must be a non-empty string");
  else if (dep.packageName === ownName) problems.push("a package cannot depend on itself");
  if (!DEPENDENCY_EDGE_TYPES.includes(dep.edgeType)) problems.push(`edgeType must be one of ${DEPENDENCY_EDGE_TYPES.join(", ")}`);
  if (!DEPENDENCY_REQUIREMENTS.includes(dep.requirement)) problems.push(`requirement must be one of ${DEPENDENCY_REQUIREMENTS.join(", ")}`);
  if (dep.kind !== undefined && !DEPENDENCY_KINDS.includes(dep.kind)) problems.push(`kind, when present, must be one of ${DEPENDENCY_KINDS.join(", ")}`);
  if (dep.role !== undefined) {
    if (!DEPENDENCY_SKILL_ROLES.includes(dep.role)) problems.push(`role, when present, must be one of ${DEPENDENCY_SKILL_ROLES.join(", ")}`);
    else if (dep.kind !== "skill") problems.push('role is only allowed with kind "skill"');
  }
  const vc = dep.versionConstraint;
  const field = isPlainObject(vc) && hasOwn(VERSION_CONSTRAINT_VALUE, vc.kind) ? VERSION_CONSTRAINT_VALUE[vc.kind] : null;
  if (field === null) problems.push(`versionConstraint.kind must be one of ${Object.keys(VERSION_CONSTRAINT_VALUE).join(", ")}`);
  else if (!nonEmptyStr(vc[field])) problems.push(`versionConstraint.${field} must be a non-empty string`);
  return problems;
}

/** RULE: `cinatra.dependencies`, when present, is an array of well-formed entries, each package once. */
export function dependenciesFindings(pkg) {
  const deps = pkg.cinatra.dependencies;
  if (deps === undefined) return [];
  const found = (detail) => finding(MANIFEST_SHAPE_RULES.dependencies, "package.json", detail);
  if (!Array.isArray(deps)) return [found("cinatra.dependencies must be an array; a package without dependencies writes [].")];
  const seen = new Set();
  return deps.flatMap((dep, i) => {
    const problems = dependencyEntryProblems(dep, pkg.name);
    if (nonEmptyStr(dep?.packageName)) {
      if (seen.has(dep.packageName)) problems.push(`${dep.packageName} is declared twice`);
      seen.add(dep.packageName);
    }
    return problems.length ? [found(`cinatra.dependencies[${i}] is malformed: ${problems.join("; ")}. An install refuses it.`)] : [];
  });
}

/** RULE: `cinatra.requestedHostPorts`, when present, names host ports the SDK has (`hostPortNames`, read live). */
export function requestedHostPortsFindings(pkg, hostPortNames) {
  const ports = pkg.cinatra.requestedHostPorts;
  if (ports === undefined) return [];
  const found = (detail) => finding(MANIFEST_SHAPE_RULES.requestedHostPorts, "package.json", detail);
  if (!Array.isArray(ports)) return [found("cinatra.requestedHostPorts must be an array of host port names.")];
  return ports.filter((p) => !hostPortNames.has(p)).map((p) => found(`cinatra.requestedHostPorts names the unknown port ${JSON.stringify(p)}. The ports are: ${[...hostPortNames].join(", ")}.`));
}

/** The relative target of an `exports` key as the loader picks it; null for a form it does not take. */
function loaderExportsTarget(exportsMap, key) {
  const entry = exportsMap[key];
  const target = isPlainObject(entry) ? (entry.import ?? entry.default ?? entry.require) : entry;
  return typeof target === "string" && target.startsWith("./") ? target : null;
}

/** `cinatra.serverEntry` as the loader resolves it: `{ rel }` (a path of the package), `{ problem }`, or null without one. */
export function declaredServerEntry(pkg) {
  const entry = pkg.cinatra?.serverEntry;
  if (absent(entry)) return null;
  if (!nonEmptyStr(entry)) return { problem: "it must be a non-empty string" };
  const declared = isPlainObject(pkg.exports) && hasOwn(pkg.exports, entry);
  const target = declared ? loaderExportsTarget(pkg.exports, entry) : entry;
  if (target === null) return { problem: 'its exports key has no target the loader takes (a "./" path, or one under import, default or require)' };
  const rel = target.replace(/^\.\//, "");
  if (rel.startsWith("/") || rel.split(/[\\/]/).includes("..")) return { problem: `${JSON.stringify(target)} leaves the package` };
  return { rel: normalizePackagePath(rel) };
}

/** A relative path without `.` and empty parts, `..` applied; null when it leaves the package. */
function normalizePackagePath(path) {
  const out = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") out.push(part);
    else if (out.pop() === undefined) return null;
  }
  return out.join("/");
}

/** RULE: a declared server entry names a code file of the package. `files` are its regular files. */
export function serverEntryFileFindings(pkg, files) {
  const entry = declaredServerEntry(pkg);
  if (entry === null) return [];
  const problem =
    entry.problem ??
    (!files.includes(entry.rel) ? `the package holds no file ${JSON.stringify(entry.rel)}` : !CODE_FILE_RE.test(entry.rel) ? `${JSON.stringify(entry.rel)} is no code file` : null);
  if (problem === null) return [];
  return [finding(MANIFEST_SHAPE_RULES.serverEntry, "package.json", `cinatra.serverEntry ${JSON.stringify(pkg.cinatra.serverEntry)} cannot be loaded: ${problem}.`)];
}

const FIRST_PARTY_PREFIX = "@cinatra-ai/";
const SDK_PACKAGE_NAMES = Object.freeze(["sdk-extensions", "sdk-ui"].map((name) => FIRST_PARTY_PREFIX + name));

/** RULE: `package.json` depends on no first-party package but the SDK packages and the modules the host serves (`hostModules`). */
export function firstPartyDependencyFindings(pkg, hostModules) {
  const allowed = new Set([...SDK_PACKAGE_NAMES, ...hostModules, pkg.name]);
  const names = ["dependencies", "peerDependencies", "optionalDependencies"].flatMap((field) => (isPlainObject(pkg[field]) ? Object.keys(pkg[field]) : []));
  return [...new Set(names)]
    .filter((name) => name.startsWith(FIRST_PARTY_PREFIX) && !allowed.has(name))
    .sort()
    .map((name) => finding(MANIFEST_SHAPE_RULES.firstPartyDependency, "package.json", `package.json depends on ${name}. An extension depends only on ${SDK_PACKAGE_NAMES.join(" and ")}; a dependency on another extension is declared in cinatra.dependencies.`, name));
}

/** RULE: a connector whose setup page is a declared form carries a valid form. */
export function configSchemaFindings(pkg) {
  if (kindOf(pkg) !== CONNECTOR_KIND || pkg.cinatra.uiSurface !== "schema-config") return [];
  return validateConfigSchema(pkg.cinatra.configSchema).map((e) => finding(MANIFEST_SHAPE_RULES.configSchema, "package.json", `cinatra.configSchema: ${e}.`));
}

const ARTIFACT_FORMS = Object.freeze(["file", "connectorRef", "dashboard"]);
const ARTIFACT_MIME_LIST = Object.freeze({ file: "mimeTypes", connectorRef: "resolvedMimeTypes" });
const ARTIFACT_SKILL_FACETS = Object.freeze(["authoring", "matchers", "validators", "enrichers"]);
const ARTIFACT_TEMPLATE_KEYS = Object.freeze(["id", "form", "mimeType", "path", "default"]);
const ARTIFACT_DESCRIPTOR_KEYS = Object.freeze(["accepts", "satisfies", "templates", "skills", "agentDependencies", "matcherConfidenceThreshold", "ui", "objectTypes"]);
const isStringList = (v) => Array.isArray(v) && v.every(nonEmptyStr);
const isSkillId = (v) => nonEmptyStr(v) && !/\.md$/i.test(v) && !/^\.{0,2}\//.test(v);
const unknownKeys = (obj, allowed, at) => Object.keys(obj).filter((k) => !allowed.includes(k)).map((k) => `${at} has the unknown key ${JSON.stringify(k)}`);

/** The problems of a `cinatra.artifact` block; the rules of the install handler's descriptor schema. */
export function artifactDescriptorProblems(a) {
  if (!isPlainObject(a)) return ["it must be an object"];
  const problems = unknownKeys(a, ARTIFACT_DESCRIPTOR_KEYS, "the descriptor");
  if (!isPlainObject(a.accepts)) problems.push("accepts must be an object");
  else {
    problems.push(...unknownKeys(a.accepts, ARTIFACT_FORMS, "accepts"));
    if (!ARTIFACT_FORMS.some((form) => a.accepts[form] !== undefined)) problems.push(`accepts must name one of ${ARTIFACT_FORMS.join(", ")}`);
    for (const [form, list] of Object.entries(ARTIFACT_MIME_LIST)) {
      const value = a.accepts[form];
      if (value === undefined) continue;
      if (!isPlainObject(value) || !isStringList(value[list]) || value[list].length === 0) problems.push(`accepts.${form} must hold a non-empty list ${list}`);
      else problems.push(...unknownKeys(value, [list], `accepts.${form}`));
    }
    if (a.accepts.dashboard !== undefined && a.accepts.dashboard !== true) problems.push("accepts.dashboard must be true");
  }
  for (const key of ["satisfies", "agentDependencies"]) if (a[key] !== undefined && !isStringList(a[key])) problems.push(`${key} must be a list of non-empty strings`);
  if (a.templates !== undefined && !Array.isArray(a.templates)) problems.push("templates must be a list");
  for (const [i, t] of (Array.isArray(a.templates) ? a.templates : []).entries()) {
    const at = `templates[${i}]`;
    if (!isPlainObject(t)) {
      problems.push(`${at} must be an object`);
      continue;
    }
    problems.push(...unknownKeys(t, ARTIFACT_TEMPLATE_KEYS, at));
    for (const key of ["id", "mimeType", "path"]) if (!nonEmptyStr(t[key])) problems.push(`${at}.${key} must be a non-empty string`);
    if (!ARTIFACT_FORMS.includes(t.form)) problems.push(`${at}.form must be one of ${ARTIFACT_FORMS.join(", ")}`);
    if (t.default !== undefined && typeof t.default !== "boolean") problems.push(`${at}.default must be true or false`);
  }
  if (a.skills !== undefined) {
    if (!isPlainObject(a.skills)) problems.push("skills must be an object");
    else {
      problems.push(...unknownKeys(a.skills, ARTIFACT_SKILL_FACETS, "skills"));
      for (const facet of ARTIFACT_SKILL_FACETS) {
        const ids = a.skills[facet];
        if (ids !== undefined && !(Array.isArray(ids) && ids.every(isSkillId))) problems.push(`skills.${facet} must be a list of skill ids, not file paths`);
      }
    }
  }
  const floor = a.matcherConfidenceThreshold;
  if (floor !== undefined && !(typeof floor === "number" && floor >= 0 && floor <= 1)) problems.push("matcherConfidenceThreshold must be a number from 0 to 1");
  return problems;
}

/** RULE: an artifact carries a valid descriptor, its object type claims included. */
export function artifactDescriptorFindings(pkg) {
  if (kindOf(pkg) !== ARTIFACT_KIND) return [];
  const { artifact } = pkg.cinatra;
  const problems = absent(artifact) ? ["an artifact must declare one"] : [...artifactDescriptorProblems(artifact), ...validateArtifactObjectTypeClaims(pkg.name, pkg.cinatra)];
  return problems.map((p) => finding(MANIFEST_SHAPE_RULES.artifactDescriptor, "package.json", `cinatra.artifact: ${p}.`));
}

/** The manifest rules above over one package. Without a `cinatra` block the finding `manifest.missing` stands alone. */
export function checkManifestShape(pkg, files, { hostPortNames, hostDesignPrimitivesModule, hostDashboardCompositionModule }) {
  if (!isPlainObject(pkg?.cinatra)) return [];
  return [
    ...dependenciesFindings(pkg),
    ...requestedHostPortsFindings(pkg, hostPortNames),
    ...serverEntryFileFindings(pkg, files),
    ...firstPartyDependencyFindings(pkg, [hostDesignPrimitivesModule, hostDashboardCompositionModule]),
    ...configSchemaFindings(pkg),
    ...artifactDescriptorFindings(pkg),
  ];
}

/** The packages the host keeps to itself: a loaded extension cannot resolve them (`HOST_PEERS` in scripts/audit/host-peer-value-import-ban.mjs). */
export const HOST_PEER_PACKAGES = Object.freeze([...SDK_PACKAGE_NAMES, "@cinatra-ai/mcp-client"]);

/**
 * The specifiers `text` (the code file `rel`) loads at run time: an import or
 * re-export that is not type-only as a whole (`import { type X }` still loads
 * the module), `import x = require()`, `import()` and `require()`.
 */
export function runtimeModuleSpecifiers(rel, text) {
  const ts = loadTypeScriptParser();
  const found = new Set();
  const take = (node) => {
    if (node && ts.isStringLiteralLike(node)) found.add(node.text);
  };
  const isRequire = (callee) =>
    (ts.isIdentifier(callee) && callee.text === "require") ||
    (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "module" && callee.name.text === "require");
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly) take(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly) take(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      if (!node.isTypeOnly) take(node.moduleReference.expression);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || isRequire(node.expression))) take(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(parseCodeFile(ts, rel, text, rel));
  return [...found].sort();
}

const RUNTIME_EXTENSIONS = Object.freeze([".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".jsx"]);

/** The file of the package a specifier of `from` loads, or null: a relative path, or the package's own name through `exports`. */
function packageFileOf(pkg, files, from, spec) {
  let path = null;
  if (/^\.\.?\//.test(spec)) path = normalizePackagePath(`${from}/../${spec}`);
  else if (nonEmptyStr(pkg.name) && (spec === pkg.name || spec.startsWith(`${pkg.name}/`)) && isPlainObject(pkg.exports)) {
    const target = loaderExportsTarget(pkg.exports, `.${spec.slice(pkg.name.length)}`);
    path = target === null ? null : normalizePackagePath(target);
  }
  if (path === null) return null;
  // A TypeScript source names the built file: `./x.js` is `./x.ts` or `./x.tsx` before the build.
  const sources = /\.[mc]?jsx?$/.test(path) ? [path.replace(/js(x?)$/, "ts$1"), path.replace(/js$/, "tsx")] : [];
  return [path, ...sources, ...RUNTIME_EXTENSIONS.map((ext) => path + ext), ...RUNTIME_EXTENSIONS.map((ext) => `${path}/index${ext}`)].find((p) => files.has(p)) ?? null;
}

/** RULE: no file the server entry loads at run time, followed through the package's own files, imports a host peer as a value. */
export function hostPeerValueImportFindings(pkg, files, readText) {
  const entry = isPlainObject(pkg?.cinatra) ? declaredServerEntry(pkg) : null;
  const all = new Set(files);
  if (!entry?.rel || !all.has(entry.rel)) return [];
  const queue = [entry.rel];
  const found = [];
  for (const rel of queue) {
    if (!CODE_FILE_RE.test(rel)) continue;
    for (const spec of runtimeModuleSpecifiers(rel, readText(rel))) {
      if (HOST_PEER_PACKAGES.some((p) => spec === p || spec.startsWith(`${p}/`))) {
        found.push(finding(MANIFEST_SHAPE_RULES.hostPeerValueImport, rel, `${rel} loads ${spec} at run time, from the server entry. The host keeps this package to itself: import types only ("import type"), and take values from the register context.`, spec));
      }
      const next = packageFileOf(pkg, all, rel, spec);
      if (next !== null && !queue.includes(next)) queue.push(next);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// The declared setup form (`cinatra.configSchema`). The generator of core's
// extension manifest uses this one copy.
// ---------------------------------------------------------------------------

// A plain-JS shape validator that MIRRORS the authoritative TS parser
// `parseSchemaConfig` (src/lib/extension-schema-config.ts) closely enough to
// FAIL the manifest generation when a connector declares
// `cinatra.uiSurface:"schema-config"` with a malformed `cinatra.configSchema`.
// This is a generation-time gate, not the runtime renderer's validation: the
// dispatch route still calls the real `parseSchemaConfig` for the fail-closed
// verdict it renders from. Returns an array of error strings ([] = valid).
//
// The .mjs build script cannot import the TS parser, so this duplicates its
// CORE rules (non-empty fields, known kind, per-kind required keys, key/actionId
// regex, duplicate-key detection, flat repeatable-list item fields). Kept
// deliberately conservative — any divergence errs toward REJECTING at
// generation, which is the safe direction (a connector with a malformed schema
// never reaches the manifest).
const SCHEMA_CONFIG_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const SCHEMA_CONFIG_FIELD_KINDS = new Set([
  "text",
  "secret",
  "nango-connect",
  "repeatable-list",
  "status-probe",
  "copyable-credential",
  "named-action",
  // cinatra#658 (PR-4) extended vocabulary.
  "select",
  "record-list",
  "banner",
  "advisory",
  // cinatra#782 field-kind expansion (openai): action-sourced select options,
  // boolean toggles, numeric inputs, free-form string lists.
  "dynamic-select-options",
  "boolean",
  "number",
  "free-list",
]);
// Exact per-kind key allowlists — mirror src/lib/extension-schema-config.ts so a
// smuggled executable/HTML carrier key is REJECTED at generation too (fail-closed
// pure-data invariant). Keep these in lockstep with the TS parser.
export const SCHEMA_CONFIG_FIELD_KEYS = {
  text: new Set(["kind", "key", "label", "placeholder", "required", "description"]),
  secret: new Set(["kind", "key", "label", "required", "description"]),
  "nango-connect": new Set(["kind", "label", "providerConfigKey", "description"]),
  "repeatable-list": new Set(["kind", "key", "label", "itemLabel", "itemFields", "description"]),
  "status-probe": new Set(["kind", "label", "actionId", "description"]),
  "copyable-credential": new Set(["kind", "key", "label", "description"]),
  "named-action": new Set(["kind", "label", "actionId", "confirm", "role", "description"]),
  select: new Set(["kind", "key", "label", "options", "defaultValue", "description"]),
  "record-list": new Set([
    "kind", "label", "listActionId", "deleteActionId", "emptyState", "emptyStateDetail",
    "itemTitleKey", "itemSubtitleKey", "itemBadges", "description",
  ]),
  banner: new Set(["kind", "label", "variants"]),
  advisory: new Set(["kind", "label", "tone", "probeActionId", "whenReady", "whenNotReady", "description"]),
  "dynamic-select-options": new Set([
    "kind", "key", "label", "optionsAction", "defaultValue", "placeholder", "description",
  ]),
  boolean: new Set(["kind", "key", "label", "defaultValue", "description"]),
  number: new Set([
    "kind", "key", "label", "min", "max", "step", "defaultValue", "placeholder", "required", "description",
  ]),
  "free-list": new Set(["kind", "key", "label", "itemLabel", "placeholder", "description"]),
};
const SCHEMA_CONFIG_ROOT_KEYS = new Set([
  "title",
  "description",
  "fields",
  "tabs",
  // The opt-in hydration read-action declaration (the SDK contract key
  // CONFIG_HYDRATION_SCHEMA_KEY; parity-pinned against the host parser +
  // SDK constant by schema-config-root-vocabulary-parity.test.ts).
  "hydrateAction",
]);
const SCHEMA_CONFIG_BADGE_VARIANTS = new Set([
  "outline", "secondary", "destructive", "success", "warning", "info", "ghost", "muted",
]);
const SCHEMA_CONFIG_BANNER_TONES = new Set([
  "default", "destructive", "warning", "success", "info",
]);
function finiteNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}
function rejectUnknownConfigKeys(raw, allowed, at, errors) {
  let ok = true;
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) {
      errors.push(`${at}: unexpected key ${JSON.stringify(k)}`);
      ok = false;
    }
  }
  return ok;
}
function validateConfigSchemaField(kind, raw, at, errors, seenKeys) {
  const allowed = SCHEMA_CONFIG_FIELD_KEYS[kind];
  if (allowed && !rejectUnknownConfigKeys(raw, allowed, at, errors)) {
    return;
  }
  if (!nonEmptyStr(raw.label)) {
    errors.push(`${at}: missing "label"`);
    return;
  }
  const needsKey =
    kind === "text" || kind === "secret" || kind === "copyable-credential" ||
    kind === "repeatable-list" || kind === "select" ||
    kind === "dynamic-select-options" || kind === "boolean" ||
    kind === "number" || kind === "free-list";
  if (needsKey) {
    if (!nonEmptyStr(raw.key) || !SCHEMA_CONFIG_KEY_RE.test(raw.key)) {
      errors.push(`${at}: invalid or missing "key"`);
      return;
    }
    if (seenKeys.has(raw.key)) {
      errors.push(`${at}: duplicate key "${raw.key}"`);
      return;
    }
    seenKeys.add(raw.key);
  }
  if (kind === "nango-connect" && !nonEmptyStr(raw.providerConfigKey)) {
    errors.push(`${at}: nango-connect requires "providerConfigKey"`);
  }
  if ((kind === "status-probe" || kind === "named-action") && (!nonEmptyStr(raw.actionId) || !SCHEMA_CONFIG_KEY_RE.test(raw.actionId))) {
    errors.push(`${at}: ${kind} requires a valid "actionId"`);
  }
  if (kind === "repeatable-list") {
    const items = raw.itemFields;
    if (!Array.isArray(items) || items.length === 0) {
      errors.push(`${at}: repeatable-list requires a non-empty "itemFields"`);
      return;
    }
    const itemSeen = new Set();
    items.forEach((item, j) => {
      const itemAt = `${at}.itemFields[${j}]`;
      if (!isPlainObject(item) || (item.kind !== "text" && item.kind !== "secret")) {
        errors.push(`${itemAt}: must be a flat text or secret field`);
        return;
      }
      validateConfigSchemaField(item.kind, item, itemAt, errors, itemSeen);
    });
  }
  if (kind === "select") {
    const options = raw.options;
    if (!Array.isArray(options) || options.length === 0) {
      errors.push(`${at}: select requires a non-empty "options"`);
      return;
    }
    const seenValues = new Set();
    options.forEach((opt, j) => {
      const optAt = `${at}.options[${j}]`;
      if (!isPlainObject(opt) || !rejectUnknownConfigKeys(opt, new Set(["value", "label", "adminOnly"]), optAt, errors)) {
        if (isPlainObject(opt)) return;
        errors.push(`${optAt}: must be an object`);
        return;
      }
      if (!nonEmptyStr(opt.value) || !nonEmptyStr(opt.label)) {
        errors.push(`${optAt}: requires string "value" and "label"`);
        return;
      }
      if (seenValues.has(opt.value)) {
        errors.push(`${optAt}: duplicate value ${JSON.stringify(opt.value)}`);
        return;
      }
      seenValues.add(opt.value);
    });
    if (nonEmptyStr(raw.defaultValue) && !seenValues.has(raw.defaultValue)) {
      errors.push(`${at}: defaultValue is not one of "options"`);
    }
  }
  if (kind === "record-list") {
    if (!nonEmptyStr(raw.listActionId) || !SCHEMA_CONFIG_KEY_RE.test(raw.listActionId)) {
      errors.push(`${at}: record-list requires a valid "listActionId"`);
    }
    if (raw.deleteActionId !== undefined && (!nonEmptyStr(raw.deleteActionId) || !SCHEMA_CONFIG_KEY_RE.test(raw.deleteActionId))) {
      errors.push(`${at}: record-list "deleteActionId" must be a valid action id`);
    }
    if (!nonEmptyStr(raw.emptyState)) errors.push(`${at}: record-list requires "emptyState"`);
    // cinatra#3231 — the optional Empty-state detail (helper + action label).
    // Mirrors the TS parser: object, allowlisted keys, non-empty strings, and
    // at least one of the two.
    if (raw.emptyStateDetail !== undefined) {
      const dAt = `${at}.emptyStateDetail`;
      const d = raw.emptyStateDetail;
      if (!isPlainObject(d)) {
        errors.push(`${dAt}: must be an object`);
      } else if (rejectUnknownConfigKeys(d, new Set(["helper", "actionLabel"]), dAt, errors)) {
        if (d.helper !== undefined && !nonEmptyStr(d.helper)) errors.push(`${dAt}: "helper" must be a non-empty string`);
        if (d.actionLabel !== undefined && !nonEmptyStr(d.actionLabel)) errors.push(`${dAt}: "actionLabel" must be a non-empty string`);
        if (d.helper === undefined && d.actionLabel === undefined) errors.push(`${dAt}: requires "helper" and/or "actionLabel"`);
      }
    }
    if (!nonEmptyStr(raw.itemTitleKey)) errors.push(`${at}: record-list requires "itemTitleKey"`);
    const badges = raw.itemBadges;
    if (!Array.isArray(badges)) {
      errors.push(`${at}: record-list requires an "itemBadges" array`);
    } else {
      badges.forEach((b, j) => {
        const bAt = `${at}.itemBadges[${j}]`;
        // cinatra#2368: `showsValue` is the opt-in that makes a badge render the
        // ROW's own value at `key` instead of the static `label` — mirrors the
        // authoritative parser in src/lib/extension-schema-config.ts.
        if (
          !isPlainObject(b) ||
          !rejectUnknownConfigKeys(b, new Set(["key", "label", "variant", "showsValue"]), bAt, errors)
        ) {
          if (isPlainObject(b)) return;
          errors.push(`${bAt}: must be an object`);
          return;
        }
        if (!nonEmptyStr(b.key) || !nonEmptyStr(b.label)) errors.push(`${bAt}: requires "key" and "label"`);
        if (b.showsValue !== undefined && typeof b.showsValue !== "boolean") {
          errors.push(`${bAt}: "showsValue" must be a boolean`);
        }
        if (!nonEmptyStr(b.variant) || !SCHEMA_CONFIG_BADGE_VARIANTS.has(b.variant)) {
          errors.push(`${bAt}: invalid badge variant ${JSON.stringify(b.variant)}`);
        }
      });
    }
  }
  if (kind === "banner") {
    const variants = raw.variants;
    if (!Array.isArray(variants) || variants.length === 0) {
      errors.push(`${at}: banner requires a non-empty "variants"`);
    } else {
      const seenNames = new Set();
      variants.forEach((v, j) => {
        const vAt = `${at}.variants[${j}]`;
        if (!isPlainObject(v) || !rejectUnknownConfigKeys(v, new Set(["name", "tone", "message"]), vAt, errors)) {
          if (isPlainObject(v)) return;
          errors.push(`${vAt}: must be an object`);
          return;
        }
        if (!nonEmptyStr(v.name) || !SCHEMA_CONFIG_KEY_RE.test(v.name)) {
          errors.push(`${vAt}: requires a valid "name"`);
        } else if (seenNames.has(v.name)) {
          errors.push(`${vAt}: duplicate variant name ${JSON.stringify(v.name)}`);
        } else {
          seenNames.add(v.name);
        }
        if (!nonEmptyStr(v.tone) || !SCHEMA_CONFIG_BANNER_TONES.has(v.tone)) errors.push(`${vAt}: invalid tone`);
        if (!nonEmptyStr(v.message)) errors.push(`${vAt}: requires a "message"`);
      });
    }
  }
  if (kind === "advisory") {
    if (!nonEmptyStr(raw.probeActionId) || !SCHEMA_CONFIG_KEY_RE.test(raw.probeActionId)) {
      errors.push(`${at}: advisory requires a valid "probeActionId"`);
    }
    if (!nonEmptyStr(raw.tone) || !SCHEMA_CONFIG_BANNER_TONES.has(raw.tone)) errors.push(`${at}: advisory requires a valid "tone"`);
    if (!nonEmptyStr(raw.whenReady) || !nonEmptyStr(raw.whenNotReady)) errors.push(`${at}: advisory requires "whenReady" and "whenNotReady"`);
  }
  if (kind === "dynamic-select-options") {
    if (!nonEmptyStr(raw.optionsAction) || !SCHEMA_CONFIG_KEY_RE.test(raw.optionsAction)) {
      errors.push(`${at}: dynamic-select-options requires a valid "optionsAction"`);
    }
  }
  if (kind === "boolean") {
    if (raw.defaultValue !== undefined && typeof raw.defaultValue !== "boolean") {
      errors.push(`${at}: boolean "defaultValue" must be a boolean`);
    }
  }
  if (kind === "number") {
    for (const prop of ["min", "max", "step", "defaultValue"]) {
      if (raw[prop] !== undefined && !finiteNum(raw[prop])) {
        errors.push(`${at}: number "${prop}" must be a finite number`);
      }
    }
    if (finiteNum(raw.step) && raw.step <= 0) errors.push(`${at}: number "step" must be greater than 0`);
    if (finiteNum(raw.min) && finiteNum(raw.max) && raw.min > raw.max) {
      errors.push(`${at}: number "min" must be <= "max"`);
    }
    if (
      finiteNum(raw.defaultValue) &&
      ((finiteNum(raw.min) && raw.defaultValue < raw.min) || (finiteNum(raw.max) && raw.defaultValue > raw.max))
    ) {
      errors.push(`${at}: number "defaultValue" is outside [min, max]`);
    }
  }
  // free-list: only key + label (both already validated above); no extra rules.
}
// Exact key allowlist for a tab GROUP (fail-closed, mirrors
// src/lib/extension-schema-config.ts's TAB_KEY_ALLOWLIST): a tab carries ONLY an
// `id`, a `label`, and a nested `fields` array — never an executable/HTML carrier
// key. The reserved Help-last ORDERING is a render-time concern (the runtime
// parseSchemaConfig sorts the reserved help tab last); the generator emits
// `configSchema` verbatim, so here it validates STRUCTURE only.
const SCHEMA_CONFIG_TAB_KEYS = new Set(["id", "label", "fields"]);

// Validate a raw field array into `errors`, threading `seenKeys` so a field key
// stays unique across the whole surface (the base `fields` AND every tab share
// one flat submit namespace). Mirrors parseFieldList in
// src/lib/extension-schema-config.ts. Extracted so the base list and each tab's
// `fields` run the identical per-field validation.
function validateConfigSchemaFieldList(rawFields, atPrefix, errors, seenKeys) {
  rawFields.forEach((field, i) => {
    const at = `${atPrefix}[${i}]`;
    if (!isPlainObject(field)) {
      errors.push(`${at}: must be an object`);
      return;
    }
    if (typeof field.kind !== "string" || !SCHEMA_CONFIG_FIELD_KINDS.has(field.kind)) {
      errors.push(`${at}: unknown field kind ${JSON.stringify(field.kind)}`);
      return;
    }
    validateConfigSchemaField(field.kind, field, at, errors, seenKeys);
  });
}

// Validate the optional `tabs` root key (cinatra#1239). Fail-closed: rejects a
// non-array, unknown per-tab keys, an invalid/missing `id` or `label`, an empty
// `fields`, and duplicate tab ids; field keys thread through `seenKeys` so they
// stay unique across the whole surface. Mirrors parseTabs in
// src/lib/extension-schema-config.ts (minus the render-time Help-last sort).
function validateConfigSchemaTabs(raw, errors, seenKeys) {
  if (!Array.isArray(raw)) {
    errors.push("configSchema.tabs must be an array");
    return;
  }
  const seenTabIds = new Set();
  raw.forEach((tab, i) => {
    const at = `tabs[${i}]`;
    if (!isPlainObject(tab)) {
      errors.push(`${at}: must be an object`);
      return;
    }
    // Fail-closed: reject any key outside the tab allowlist FIRST.
    if (!rejectUnknownConfigKeys(tab, SCHEMA_CONFIG_TAB_KEYS, at, errors)) return;
    if (!nonEmptyStr(tab.id) || !SCHEMA_CONFIG_KEY_RE.test(tab.id)) {
      errors.push(`${at}: invalid or missing "id"`);
      return;
    }
    if (seenTabIds.has(tab.id)) {
      errors.push(`${at}: duplicate tab id ${JSON.stringify(tab.id)}`);
      return;
    }
    seenTabIds.add(tab.id);
    if (!nonEmptyStr(tab.label)) {
      errors.push(`${at}: missing "label"`);
      return;
    }
    if (!Array.isArray(tab.fields) || tab.fields.length === 0) {
      errors.push(`${at}: tab requires a non-empty "fields" array`);
      return;
    }
    validateConfigSchemaFieldList(tab.fields, `${at}.fields`, errors, seenKeys);
  });
}
export function validateConfigSchema(raw) {
  if (!isPlainObject(raw)) return ["configSchema must be an object"];
  const errors = [];
  rejectUnknownConfigKeys(raw, SCHEMA_CONFIG_ROOT_KEYS, "configSchema", errors);
  if (!Array.isArray(raw.fields) || raw.fields.length === 0) {
    errors.push("configSchema.fields must be a non-empty array");
    return errors;
  }
  // The opt-in hydration read-action declaration. Fail-closed like the host
  // parser (parseSchemaConfig): present-but-malformed is a validation error,
  // never a silent degrade. Same actionId grammar as every other declared
  // action id; identical error string to the host parser.
  if (
    raw.hydrateAction !== undefined &&
    (!nonEmptyStr(raw.hydrateAction) || !SCHEMA_CONFIG_KEY_RE.test(raw.hydrateAction))
  ) {
    errors.push(`configSchema: "hydrateAction" must be a valid actionId string`);
  }
  const seenKeys = new Set();
  validateConfigSchemaFieldList(raw.fields, "fields", errors, seenKeys);
  // Optional tab groups (cinatra#1239). Validated with the SAME `seenKeys` so a
  // field key is unique across the base `fields` AND every tab. Absent → the
  // surface stays flat (back-compat). Mirrors parseSchemaConfig's tabs pass.
  if (raw.tabs !== undefined) {
    validateConfigSchemaTabs(raw.tabs, errors, seenKeys);
  }
  return errors;
}

// ---------------------------------------------------------------------------
// The object type claims of an artifact. The generator uses this one copy.
// ---------------------------------------------------------------------------

// Generation-time validation of `cinatra.artifact.objectTypes` claims
// (cinatra#1432). STRUCTURAL RESTATEMENT of the canonical TS rules — the
// generator is plain .mjs and cannot import the TS policy leaf
// (`packages/objects/src/claims.ts`), so the vocabulary is restated here,
// value-identical (the agent-binding-kinds.mjs precedent). Do not change one
// without the other:
//   - entry shape:      artifactObjectTypeClaimManifestSchema (claims.ts)
//   - schema-source:    validateObjectTypeClaimSchemaSources  (claims.ts)
// FAIL-CLOSED at generation: an invalid claim is a generation error, so
// nothing invalid can ever become byte-pinned exempt generated data.

/** Mirrors CLAIMED_OBJECT_TYPE_ID_RE (claims.ts). */
export const CLAIMED_OBJECT_TYPE_ID_RE = /^@[\w-]+\/[\w-]+:[\w-]+$/;

const CLAIM_KINDS = new Set(["dedicated", "default"]);
const CLAIM_PROJECTIONS = new Set(["raw", "artifact-safe", "none"]);
const CLAIM_SNAPSHOT_POLICIES = new Set(["content", "metadata", "none"]);
const CLAIM_SENSITIVITIES = new Set(["normal", "sensitive"]);
// Mirrors ARTIFACT_MUTABILITY_CLASSES (claims.ts, cinatra#1449).
const MUTABILITY_CLASSES = new Set(["draftable", "record", "external"]);
const DISPOSITION_KEYS = new Set([
  "projection",
  "pinnable",
  "snapshotPolicy",
  "redactionPolicyVersion",
  "sensitivity",
  "mutability",
]);
const CLAIM_ENTRY_KEYS = new Set(["type", "claim", "dispositions", "schema"]);

/** The registering package of a claimed type id (`@scope/pkg:slug` → `@scope/pkg`). */
export function claimedTypeRegisteringPackage(objectTypeId) {
  const idx = objectTypeId.indexOf(":");
  if (idx <= 0) return null;
  const pkg = objectTypeId.slice(0, idx);
  return /^@[\w-]+\/[\w-]+$/.test(pkg) ? pkg : null;
}

/**
 * Validate one package's `cinatra.artifact.objectTypes` declaration.
 * @param {string} packageName
 * @param {unknown} cinatra the package's whole `cinatra` manifest block
 * @returns {string[]} errors (empty = valid or no claims declared)
 */
export function validateArtifactObjectTypeClaims(packageName, cinatra) {
  const errors = [];
  const artifact =
    cinatra && typeof cinatra === "object" ? cinatra.artifact : undefined;
  const claims =
    artifact && typeof artifact === "object" ? artifact.objectTypes : undefined;
  if (claims === undefined) return errors;
  const p = (msg) => `${packageName}: ${msg}`;
  if (!Array.isArray(claims) || claims.length === 0) {
    return [p("cinatra.artifact.objectTypes must be a non-empty array of claim entries")];
  }
  const rawDeps = cinatra && typeof cinatra === "object" ? cinatra.dependencies : undefined;
  const declaredDeps = new Set(
    Array.isArray(rawDeps)
      ? rawDeps
          .map((d) =>
            d && typeof d === "object" && typeof d.packageName === "string"
              ? d.packageName
              : null,
          )
          .filter((n) => n != null)
      : [],
  );
  const seen = new Set();
  for (const entry of claims) {
    if (entry == null || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(p("objectTypes entry must be an object"));
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (!CLAIM_ENTRY_KEYS.has(key)) {
        errors.push(p(`objectTypes entry has unknown key '${key}'`));
      }
    }
    if (typeof entry.type !== "string" || !CLAIMED_OBJECT_TYPE_ID_RE.test(entry.type)) {
      errors.push(
        p(`objectTypes entry 'type' must be a namespaced id (@scope/package:local-id), got ${JSON.stringify(entry.type)}`),
      );
      continue;
    }
    if (seen.has(entry.type)) {
      errors.push(p(`duplicate objectTypes claim for '${entry.type}'`));
    }
    seen.add(entry.type);
    if (!CLAIM_KINDS.has(entry.claim)) {
      errors.push(
        p(`objectTypes claim '${entry.type}': 'claim' must be 'dedicated' or 'default'`),
      );
    }
    if (entry.dispositions !== undefined) {
      const d = entry.dispositions;
      if (d == null || typeof d !== "object" || Array.isArray(d)) {
        errors.push(p(`objectTypes claim '${entry.type}': dispositions must be an object`));
      } else {
        for (const key of Object.keys(d)) {
          if (!DISPOSITION_KEYS.has(key)) {
            errors.push(p(`objectTypes claim '${entry.type}': dispositions has unknown key '${key}'`));
          }
        }
        if (!CLAIM_PROJECTIONS.has(d.projection)) {
          errors.push(
            p(`objectTypes claim '${entry.type}': dispositions.projection must be raw | artifact-safe | none`),
          );
        }
        if (d.pinnable !== undefined && typeof d.pinnable !== "boolean") {
          errors.push(p(`objectTypes claim '${entry.type}': dispositions.pinnable must be a boolean`));
        }
        if (d.projection === "none" && d.pinnable === true) {
          // Never-projected rows cannot be pinned (claims.ts union rule).
          errors.push(
            p(`objectTypes claim '${entry.type}': a never-projected claim (projection 'none') cannot be pinnable`),
          );
        }
        if (d.snapshotPolicy !== undefined && !CLAIM_SNAPSHOT_POLICIES.has(d.snapshotPolicy)) {
          errors.push(
            p(`objectTypes claim '${entry.type}': dispositions.snapshotPolicy must be content | metadata | none`),
          );
        }
        if (d.sensitivity !== undefined && !CLAIM_SENSITIVITIES.has(d.sensitivity)) {
          errors.push(
            p(`objectTypes claim '${entry.type}': dispositions.sensitivity must be normal | sensitive`),
          );
        }
        if (
          d.redactionPolicyVersion !== undefined &&
          (typeof d.redactionPolicyVersion !== "string" || d.redactionPolicyVersion.length === 0)
        ) {
          errors.push(
            p(`objectTypes claim '${entry.type}': dispositions.redactionPolicyVersion must be a non-empty string`),
          );
        }
        // Per-claim mutability class (cinatra#1449). Optional; the enum mirrors
        // ARTIFACT_MUTABILITY_CLASSES (claims.ts). One cross-field invariant on
        // the union: an `external` claim points at live third-party-canonical
        // content and is never pinnable — pin the immutable snapshot record
        // instead. (projection:'none' already forces pinnable:false; this closes
        // the raw / artifact-safe external case, matching the TS superRefine.)
        if (d.mutability !== undefined && !MUTABILITY_CLASSES.has(d.mutability)) {
          errors.push(
            p(`objectTypes claim '${entry.type}': dispositions.mutability must be draftable | record | external`),
          );
        }
        if (d.mutability === "external" && d.pinnable === true) {
          errors.push(
            p(`objectTypes claim '${entry.type}': external mutability requires pinnable:false — pin the snapshot record, not the live pointer`),
          );
        }
      }
    }
    if (entry.schema !== undefined) {
      if (entry.schema == null || typeof entry.schema !== "object" || Array.isArray(entry.schema)) {
        errors.push(p(`objectTypes claim '${entry.type}': schema must be a JSON Schema object`));
      }
      continue; // inline schema satisfies the schema-source rule
    }
    // Schema-source rule (AC-4): no inline schema → self-registered or a
    // declared dependency on the registering extension.
    const registrant = claimedTypeRegisteringPackage(entry.type);
    if (registrant !== packageName && !declaredDeps.has(registrant)) {
      errors.push(
        p(
          `objectTypes claim '${entry.type}' has no schema source: ship a JSON Schema in the claim ` +
            `or declare a cinatra.dependencies entry on the type-registering extension '${registrant}'`,
        ),
      );
    }
  }
  return errors;
}
