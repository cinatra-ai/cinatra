// The shared extension rules live in packages/extensions/check/ and judge a list
// of files (src/conformance-rules.mjs there). This file is what stays at the old path: the
// same names as before, over a package FOLDER. It reads the folder from disk,
// reads the values the rules compare with from the SDK source files, and asks
// npm which files the published package holds.

import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  checkConnectorManifestBorder as checkConnectorManifestBorderOfTree,
  checkDeclaredLogo as checkDeclaredLogoOfTree,
  checkManifest as checkManifestOfTree,
  setTypeScriptParserLoader,
} from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { placeInFolder } from "../../../packages/extensions/check/src/package-files.mjs";

export * from "../../../packages/extensions/check/src/conformance-rules.mjs";
export { placeInFolder };

// The workflows install the parser next to this check, not inside the package.
setTypeScriptParserLoader(() => createRequire(import.meta.url)("typescript"));

// ---------------------------------------------------------------------------
// The exception lists of this repository's check. They name single packages, so
// they are not rules and do not belong to the package.
// ---------------------------------------------------------------------------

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
 * The recorded object writes of connectors (cinatra#4529): `"<packageName>:<posix-relative-path>"`
 * to the number of `saveObject` uses the file has today. The list ONLY SHRINKS:
 * a use above the recorded number fails, a write in any other file fails, and a
 * number above the live one is stale (a note in the single-package run, a
 * failure in the fleet reading), as for CONNECTOR_ARTIFACT_BORDER_FLOOR.
 *
 * The one entry writes POINTERS to records of an outside system (the record's
 * type, its external id and its name), not authored content.
 */
export const CONNECTOR_OBJECT_WRITE_FLOOR = Object.freeze({
  "@cinatra-ai/crm-connector:src/integration/pointer-writer-core.ts": 1,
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
export const CONNECTOR_KNOWN_FINDINGS_FLOOR = Object.freeze({});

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

/**
 * Extract a `export const NAME: Type = Object.freeze({ ... });` literal of names,
 * strings and objects of the same. Null when it is absent or holds anything else.
 */
export function extractFrozenObjectConst(sourceText, constName) {
  const m = sourceText.match(new RegExp(`export const ${constName}\\b[^=]*=\\s*Object\\.freeze\\((\\{[\\s\\S]*?\\})\\);`, "m"));
  if (!m) return null;
  try {
    return JSON.parse(m[1].replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":').replace(/,(\s*\})/g, "$1"));
  } catch {
    return null;
  }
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
  const connectorAccessScopes = extractStringArrayConst(accessConfigSrc, "CONNECTOR_ACCESS_SCOPES");
  const protectedConnectorSlugs = extractFrozenObjectConst(accessConfigSrc, "PROTECTED_CONNECTOR_SLUGS");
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
  // The host ports whose calls write artifact content (cinatra#4529): DERIVED
  // from the SDK's declaration (artifact-contract.ts ARTIFACT_WRITING_HOST_PORTS),
  // never typed here. A connector whose manifest requests one is refused.
  const artifactWritingHostPorts = extractStringArrayConst(
    artifactContractSrc,
    "ARTIFACT_WRITING_HOST_PORTS",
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
  // Read the ABI version, provider id pattern and vocabularies from the SDK contract.
  const llmProviderAbiVersion = extractNumberConst(
    llmProviderContractSrc,
    "LLM_PROVIDER_ABI_VERSION",
  );
  const llmProviderIdPattern = extractStringConst(llmProviderContractSrc, "LLM_PROVIDER_ID_PATTERN");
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
  if (!connectorAccessScopes || connectorAccessScopes.length === 0) {
    return { ok: false, missing: [], derivationFailed: "CONNECTOR_ACCESS_SCOPES" };
  }
  if (!protectedConnectorSlugs) {
    return { ok: false, missing: [], derivationFailed: "PROTECTED_CONNECTOR_SLUGS" };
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
  if (
    !artifactWritingHostPorts ||
    artifactWritingHostPorts.length === 0 ||
    !artifactWritingHostPorts.every((p) => hostPortNames?.includes(p))
  ) {
    return { ok: false, missing: [], derivationFailed: "ARTIFACT_WRITING_HOST_PORTS" };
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
  if (!llmProviderIdPattern) {
    return { ok: false, missing: [], derivationFailed: "LLM_PROVIDER_ID_PATTERN" };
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
    connectorAccessScopes,
    protectedConnectorSlugs,
    artifactUiSlots: new Set(artifactUiSlots),
    artifactUiReservedSlots: new Set(artifactUiReservedSlots),
    artifactUiAbiVersion,
    artifactUiRegistryItemTypes: new Set(artifactUiRegistryItemTypes),
    artifactUiSdkAbiRange,
    // The present SDK ABI (X.Y.Z), for the "does the declared range admit it"
    // check of `cinatra.artifact.ui.sdkAbiRange` (cinatra#5131).
    sdkAbiVersion,
    artifactCreatingRoads,
    artifactWritingHostPorts,
    hostDesignPrimitivesModule,
    hostDashboardCompositionModule,
    chatViewsAbiVersion,
    llmProviderAbiVersion,
    llmProviderIdPattern,
    llmCapabilities,
    nativeMcpStatuses: new Set(nativeMcpStatuses),
    mcpApprovalModes: new Set(mcpApprovalModes),
    llmSkillDeliveryTransports: new Set(llmSkillDeliveryTransports),
    sdkExtensionsExports: Object.keys(sdkExtensionsPkg.exports ?? {}),
    sdkUiExports: Object.keys(sdkUiPkg.exports ?? {}),
  };
}

// npm's AUTHORITATIVE "what actually ships" list for a package dir, memoized per
// run (cinatra#2469, codex round-8). `npm pack --dry-run` is the only thing that
// resolves the FULL rule stack — `files`, root and NESTED `.npmignore`, npm's
// built-in ignores, glob semantics, symlink handling — none of which the
// `isInScope` heuristic models. Several checks consume it (`checkPacklist`,
// `checkDeclaredLogo`, the name rules of the gate), and `npm pack` is the slowest thing this gate does, so
// one run of the gate makes the list once and hands it on. Nothing is remembered
// after it: the files of a folder can change before the next run (cinatra#7012).
//
// Returns `{ files: string[] }` on success or `{ files: null, error }` — never
// throws. A failure is reported ONCE, by `checkPacklist`
// (`packlist.pack-dry-run-failed`), so consumers degrade without double-flagging
// the same infra problem.
//
// The run (cinatra#6387) reads the package folder and nothing of the calling
// process: the child gets only the variables `packlistRunEnv` names (a throwaway
// home, cache and temp folder; no user or global configuration file; no update
// notice, audit or funding call; offline), `--location=global` (npm reads no
// project `.npmrc` in global mode, so a configuration file in the package folder
// does not configure the run; the file is left in place), a time limit and an
// output bound. npm writes the archive into the throwaway home, and `tar` unpacks it
// there under the same limits: the list is what the archive holds. A timeout, an
// output past the bound or an archive that cannot be unpacked is a failure like any
// other: the consumers fall back to the `files` list.
// `timeoutMs` exists for tests.
//
// The run loads the folder as a package tree: it expands the manifest's
// `workspaces` patterns from the folder (npm's tree loader maps them with a glob
// that accepts `..`) and packs the bundled dependencies it names. The run is not
// started, and the consumers fall back, when the manifest declares `workspaces`,
// `bundleDependencies` or `bundledDependencies`, or names a `files`, `main` or
// `bin` path with a `..` segment or a drive letter, or has a name or version that is no
// plain part of a file name (`packlistRunRefusal`).
// A run takes about a second; on a busy CI runner it can take ten or more, and
// a timeout there is a failed check, so the limit only ends a run that hangs.
export const PACKLIST_RUN_TIMEOUT_MS = 60_000;
export const PACKLIST_RUN_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
export const PACKLIST_RUN_ARGS = Object.freeze(["pack", "--ignore-scripts", "--location=global"]);

// The programs of the read: npm starts node, and tar starts gzip.
const PROGRAMS = ["npm", "node", "tar", "gzip"];

/**
 * The absolute entries of PATH, each as the real folder it names now. An entry is left out when
 * its folder does not exist or has the separator of PATH in its name, or when a folder or a
 * link on the way to it, or to one of the PROGRAMS in it, lies in `pkgDir`.
 */
function programFolders(pkgDir) {
  const root = realpathSync(pkgDir);
  const inPackage = (path) => path === root || path.startsWith(root + sep);
  const passesPackage = (path) => {
    if (inPackage(realpathSync(path))) return true;
    const parent = dirname(path);
    if (parent === path) return false;
    if (passesPackage(parent)) return true;
    return lstatSync(path).isSymbolicLink() && passesPackage(resolve(realpathSync(parent), readlinkSync(path)));
  };
  const folders = (process.env.PATH ?? "").split(delimiter).flatMap((entry) => {
    try {
      const folder = realpathSync(entry);
      const places = [resolve(entry), ...PROGRAMS.map((name) => join(folder, name)).filter((file) => existsSync(file))];
      return isAbsolute(entry) && !folder.includes(delimiter) && !places.some(passesPackage) ? [folder] : [];
    } catch {
      return [];
    }
  });
  return folders.join(delimiter);
}

/** The real path of the program `name` in the folders `path` (`programFolders`). */
function programPath(name, path) {
  const file = path.split(delimiter).map((folder) => join(folder, name)).find((candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
  if (file === undefined) throw new Error(`PATH holds no program ${name} outside the package`);
  return realpathSync(file);
}

/** The whole environment of the packlist run of `pkgDir`; `home` is a fresh, empty folder. */
export function packlistRunEnv(home, pkgDir) {
  const env = {
    PATH: programFolders(pkgDir),
    HOME: home,
    TMPDIR: home,
    npm_config_cache: join(home, "cache"),
    // Two files that do not exist (npm refuses one file for both).
    npm_config_userconfig: join(home, "user-config"),
    npm_config_globalconfig: join(home, "global-config"),
    npm_config_update_notifier: "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_offline: "true",
    // Corepack takes its own default npm, not one that the package folder names.
    COREPACK_ENABLE_PROJECT_SPEC: "0",
  };
  if (process.platform === "win32") {
    env.TEMP = home;
    env.TMP = home;
    for (const name of ["SystemRoot", "PATHEXT", "ComSpec"]) if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

// npm names the archive `<name>-<version>.tgz`: a name with at most its scope before a "/", and a version without one.
const isPlainPart = (value, scope) => value === undefined || (typeof value === "string" && !/[\\/]/.test(value.replace(scope, "")));

// npm reads a leading "/" in these paths as the package root (npm-packlist
// joins a `files` entry to the folder and writes `!/<main>`), so only a ".."
// segment or a drive letter leaves the folder.
const leavesFolder = (p) => typeof p === "string" && (/^[A-Za-z]:/.test(p) || p.split(/[\\/]/).includes(".."));

/** Why the dry run is not started for this folder, or null. */
export function packlistRunRefusal(pkgDir) {
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  } catch (err) {
    return `package.json cannot be read: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (pkg === null || typeof pkg !== "object" || Array.isArray(pkg)) return "package.json is not an object";
  const declared = ["workspaces", "bundleDependencies", "bundledDependencies"].filter((k) => k in pkg);
  if (declared.length > 0) return `the dry run is not started for a package that declares ${declared.join(", ")}`;
  if (!isPlainPart(pkg.name, /^@[^\\/]+\//) || !isPlainPart(pkg.version, "")) return "the dry run is not started for a package that has no plain name and version";
  const paths = [
    ...(Array.isArray(pkg.files) ? pkg.files : []),
    pkg.main,
    ...(typeof pkg.bin === "string" ? [pkg.bin] : pkg.bin !== null && typeof pkg.bin === "object" ? Object.values(pkg.bin) : []),
  ];
  const outside = paths.filter(leavesFolder);
  if (outside.length > 0) return `the dry run is not started for a package that names a path outside its folder (${outside.join(", ")})`;
  return null;
}

/**
 * The files of the archive that npm wrote into the folder `home`, by their paths in the
 * package. They are the names of the unpacked files: npm's report masks a UUID and what
 * looks like an npm token in a name (cinatra#7012). npm packs regular files only, no link
 * and nothing below a linked folder.
 */
function packedFiles(home, run) {
  const archives = readdirSync(home).filter((name) => name.endsWith(".tgz"));
  if (archives.length !== 1) throw new Error(`the run ended well and wrote ${archives.length} archives, not one`);
  mkdirSync(join(home, "unpacked"));
  run("tar", ["-xzf", `./${archives[0]}`, "-C", "unpacked"], home);
  const root = join(home, "unpacked", "package");
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
  // npm always publishes package.json, so an archive without it is no package.
  if (!files.includes("package.json")) throw new Error("the run ended well and its archive holds no package.json");
  return files;
}

/** Does package.json of the folder `pkgDir` declare a script `prepare`? The file was read before (`packlistRunRefusal`). */
const declaresPrepare = (pkgDir) => JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).scripts?.prepare !== undefined;

/** @param {{ timeoutMs?: number }} [options] */
export function resolvePacklist(pkgDir, { timeoutMs = PACKLIST_RUN_TIMEOUT_MS } = {}) {
  let result;
  let home = null;
  const refusal = packlistRunRefusal(pkgDir);
  try {
    if (refusal !== null) throw new Error(refusal);
    home = mkdtempSync(join(tmpdir(), "cinatra-packlist-"));
    const env = packlistRunEnv(home, pkgDir);
    if (env.PATH === "") throw new Error("PATH holds no folder outside the package, so npm is not run");
    // --ignore-scripts: never execute lifecycle scripts from a package this
    // checker is merely INSPECTING (see checkPacklist's note).
    const run = (program, args, cwd) =>
      execFileSync(programPath(program, env.PATH), args, {
        argv0: program,
        cwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: PACKLIST_RUN_MAX_OUTPUT_BYTES,
        windowsHide: true,
      });
    // The list of a package that declares `prepare` is made with npm 11 or newer. Both runs start in
    // the package folder, because a version manager can choose npm by the folder.
    if (declaresPrepare(pkgDir)) {
      const version = run("npm", ["--version", "--location=global"], pkgDir).trim();
      if (!(Number.parseInt(version, 10) >= 11)) throw new Error(`the list of this package needs npm 11 or newer, not ${version}`);
    }
    run("npm", [...PACKLIST_RUN_ARGS, `--pack-destination=${home}`], pkgDir);
    result = { files: packedFiles(home, run), error: null };
  } catch (err) {
    result = { files: null, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (home !== null) rmSync(home, { recursive: true, force: true });
  }
  return result;
}

/**
 * The package folder `pkgDir`, as the rules read a package. `packed` is npm's list when the
 * caller has it (`resolvePacklist`); otherwise it is made when a rule asks for it first.
 */
export function folderTree(pkgDir, packed) {
  return {
    shippedBy: "`npm pack --dry-run`",
    exists: (rel) => existsSync(join(pkgDir, rel)),
    isFile: (rel) => statSync(join(pkgDir, rel), { throwIfNoEntry: false })?.isFile() ?? false,
    size: (rel) => statSync(join(pkgDir, rel)).size,
    readBytes: (rel) => readFileSync(join(pkgDir, rel)),
    readText: (rel) => readFileSync(join(pkgDir, rel), "utf8"),
    locate: (raw) => placeInFolder(pkgDir, raw),
    leavesThroughLink: (rel) => !realpathSync(join(pkgDir, rel)).startsWith(realpathSync(resolve(pkgDir)) + sep),
    packedFiles: () => (packed ??= resolvePacklist(pkgDir)),
  };
}

export function checkManifest(pkgDir, pkg, rules, { packed, ...options } = {}) {
  return checkManifestOfTree(folderTree(pkgDir, packed), pkg, rules, options);
}

export function checkDeclaredLogo(pkgDir, pkg, { packed, ...options } = {}) {
  return checkDeclaredLogoOfTree(folderTree(pkgDir, packed), pkg, options);
}

export function checkConnectorManifestBorder(pkgDir, pkg, rules) {
  return checkConnectorManifestBorderOfTree(folderTree(pkgDir), pkg, rules);
}
