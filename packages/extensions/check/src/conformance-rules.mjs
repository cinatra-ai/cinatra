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

import { createRequire } from "node:module";
import { LOGO_FORM, logoProblem, MAX_LOGO_BYTES } from "./logo-content.mjs";
// The assistant validator the manifest rules read (a mirror of the product's
// assistant schema).
import {
  ASSISTANT_EXECUTOR_EXCLUSION_MESSAGE,
  hasAssistantBlock,
  hasConnectorExecutorBlock,
  validateAssistantConfig,
} from "./assistant-declaration.mjs";
import { checkParentSatisfiedContextSlots, contextSlotProblemsInFlow, readContextSlotComposition, SCOPED_PACKAGE_NAME_RE } from "./context-slots.mjs";
import { authoredCatchFindings, compileShapeRefusals, environmentPlaceholderFindings, flowShapeErrors, modelStepPlaceFindings } from "./agent-flow.mjs";
import { artifactStepRefusals } from "./artifact-materialize.mjs";
import { agentLabelOf, packageNameOf, unsatisfiableHiddenInputFindings, visibleInputFindings } from "./agent-flow-inputs.mjs";
import { scanForCinatraLlmInSource, scanForStepToolDeclarations, scanForToolboxIdsInSource } from "./agent-flow-model-steps.mjs";
import { iterFlowComponents } from "./agent-flow-graph.mjs";
import { inputGateMountFindings, scanAgentRunIdPropagation, scanApiNodePlaceholderInputsParity, scanEndNodeOutputSources, scanForFloatPropertyIntegerDefault, scanForJsTernaryPlaceholders } from "./agent-flow-runtime.mjs";
import { optionalStepFormFindings } from "./agent-flow-optional.mjs";
import { flowStructureFindings, modelSettingsFindings, scanForInternalA2aAgentMisuse, scanOasForLlmBridgeWiring, scanOasForUntrustedUrls } from "./agent-flow-structure.mjs";
import { itemRowFaults, listRows, readSteps, stepsWithoutItem } from "./agent-flow-steps.mjs";
import { reviewTargetFindings } from "./agent-flow-review.mjs";
import { builtInRules } from "./constants.mjs";
import { UnreadableNeed, llmRequirementsFromFlow, sameNeeds, templateTextDataPlaces } from "./llm-requirements.mjs";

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

/** The rules over the text of a package's source files; their names stand here, beside their day. */
export const SOURCE_RULES = Object.freeze({
  coreInternal: "imports.core-internal",
  deepDist: "imports.deep-dist",
  undeclaredSdkSubpath: "imports.undeclared-sdk-subpath",
  nonSdkFirstParty: "imports.non-sdk-first-party",
  undocumentedPort: "ctx-ports.undocumented-access",
  fileSystem: "fs-ban.direct-filesystem-access",
  processEnv: "env-ban.direct-process-env-access",
});

/** The rules over the text of a connector's source files; their names stand here, beside their day. */
export const CONNECTOR_SOURCE_RULES = Object.freeze({
  createsArtifact: "border.connector-creates-artifact",
  writesObject: "border.connector-writes-object",
  floorStale: "border.connector-floor-stale",
});

/** The rules over the list of the published files (`checkPacklist`). */
export const PUBLISHED_FILE_RULES = Object.freeze({
  noList: "packlist.pack-dry-run-failed",
  forbidden: "packlist.forbidden-file",
  noAllowlist: "packlist.no-files-allowlist",
});

/** The rules over the text of the published files (`checkHygiene`). */
export const PUBLISHED_TEXT_RULES = Object.freeze({
  privateRepository: "hygiene.private-repo-reference",
  internalHost: "hygiene.internal-hostname-reference",
});

/** The host capability that hands a connector the objects provider (cinatra#4529). */
export const OBJECTS_INTEGRATION_ROAD = "@cinatra-ai/host:objects-integration";

/** The method of the objects provider that writes an object row. `registerObjectType` and `registerSyncAdapter` write none. */
export const OBJECTS_PROVIDER_WRITE_METHOD = "saveObject";

/** The method of the objects provider that writes a text the caller composes into the organization's knowledge graph. */
export const OBJECTS_PROVIDER_EPISODE_METHOD = "addGraphitiEpisodeForObject";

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

/** The end of an escape (`\n`, `\u003c`) or of a percent code (`%2F`): its letters and digits are no part of what follows it. */
const ESCAPE_END = String.raw`\\[nrt]|\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2}`;
/** One part of an address, 0 to 255. Four numbers with a larger part among them are a version number. */
const PART = String.raw`(?:25[0-5]|2[0-4]\d|[01]?\d?\d)`;
/** An address in a text: no letter from A to Z and no digit stands beside it (an escape before it is neither), and no dot with a
 *  digit, which makes the four numbers a piece of a longer dotted number (a version of five parts, an object identifier). An
 *  underscore may stand there (`_..._` is emphasis in Markdown), so this is not `\b`. */
const address = (parts) => new RegExp(String.raw`(?:(?<![0-9A-Za-z])|(?<=${ESCAPE_END}))(?<![0-9]\.)${parts}(?![0-9A-Za-z]|\.[0-9])`);

/** Internal-infra hostname fragments that must never leak into a public repo. */
export const INTERNAL_HOSTNAME_PATTERNS = [
  /\.internal\.cinatra\.ai\b/i,
  /konsoleh/i,
  /coolify/i,
  address(String.raw`10\.${PART}\.${PART}\.${PART}`),
  // The private range 172.16/12
  address(String.raw`172\.(?:1[6-9]|2\d|3[01])\.${PART}\.${PART}`),
  address(String.raw`192\.168\.${PART}\.${PART}`),
  // The shared range of network providers, 100.64/10
  address(String.raw`100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.${PART}\.${PART}`),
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
    "manifest.connector-connection-fields",
    "manifest.llm-provider-skill-delivery-transport",
    "readme.section-contract",
  ],
  "2026-12-21": [
    "border.connector-requests-artifact-writing-port",
  ],
  "2026-12-23": [
    "border.connector-writes-object",
  ],
  "2026-12-26": [
    "connector.calls-chat-route",
    "connector.starts-agent",
  ],
  "2026-12-27": [
    "assistant.chat-manifest-field",
    "assistant.chat-port",
    "assistant.chat-provider",
    "manifest.sdk-copy-in-package",
  ],
  "2026-12-28": [
    "manifest.agent-llm-requirements-malformed",
    "manifest.connector-settings-owner-advisory",
    "manifest.file-name-case",
    "manifest.logo-not-shown",
    "manifest.logo-too-large",
  ],
  "2026-12-29": [
    "connector.asks-model",
    "install.lifecycle-script",
    "install.machine-code",
    "connector.undeclared-skill",
    "manifest.context-slots-invalid",
    "flow.catch-node-or-reserved-name",
    "manifest.sdk-abi-range-missing",
    "flow.environment-placeholder",
    "flow.visible-input-not-asked",
    "manifest.dependency-kind-retired",
    "manifest.kind-retired",
  ],
  "2026-12-30": [
    "files.path-too-long",
    "manifest.agent-entrypoint",
    "manifest.agent-field-invalid",
    "manifest.agent-graph-not-in-package",
    "manifest.agent-llm-requirements-differs",
    "manifest.agent-llm-requirements-missing",
    "flow.model-step-data-as-text",
    "flow.model-step-not-read",
    "flow.name-defined-twice",
    "flow.publish-list-row",
    "flow.publish-step-without-item",
    "flow.review-targets-not-supplied",
    "flow.step-reached-again",
    "flow.two-steps-of-one-kind",
    "manifest.agent-dependencies-invalid",
    "manifest.agent-top-level-dependencies",
    "manifest.connector-access-config-invalid",
    "manifest.connector-fixed-scope",
    "manifest.connector-start-file-missing",
    "manifest.connector-visibility",
    "manifest.dependency-git-reference",
    "manifest.library-not-in-package",
    "manifest.migrations-folder-invalid",
    "manifest.migrations-retired",
    "manifest.package-identity",
    "manifest.start-file-not-built",
    "secrets.key-in-package",
  ],
  "2026-12-31": [
    "flow.agent-step-field-invalid",
    "flow.end-step-not-one",
    "flow.model-step-without-model",
    "flow.model-step-without-toolboxes",
    "flow.node-listed-twice",
    "flow.number-default-whole",
    "flow.old-field",
    "flow.placeholder-condition-form",
    "flow.publish-item-not-filled",
    "flow.publish-item-not-sent",
    "flow.reference-without-target",
    "flow.start-step-not-one",
    "flow.step-inputs-not-as-used",
    "flow.step-tools-invalid",
    "manifest.agent-assistant-without-oas",
    "manifest.skill-file-at-another-place",
    "manifest.skill-more-than-one",
    "manifest.skill-not-in-package",
  ],
  "2027-01-01": [
    "connector.setup-page-only-in-image",
    "flow.address-outside",
    "flow.agent-called-over-a2a",
    "flow.compile-refused",
    "flow.hidden-input-not-supplied",
    "flow.input-step-form",
    "flow.model-settings-form",
    "flow.model-step-without-agent-id",
    "flow.optional-step-form",
    "flow.output-without-source",
    "flow.run-id-not-supplied",
    "manifest.context-slot-fit",
  ],
  "2027-01-02": [
    "manifest.agent-package-name",
    "manifest.agent-produced-type-without-dependency",
    "manifest.agent-project-template-invalid",
    "manifest.declared-tables-invalid",
    "manifest.start-file-without-register",
    "manifest.skill-head-invalid",
    "manifest.skill-in-another-kind",
    "manifest.skill-name-mismatch",
    "manifest.skill-package-name",
    "manifest.skill-reference-missing",
    "manifest.skill-role-invalid",
    "manifest.skill-too-large",
    "manifest.skill-too-long",
  ],
});

/** The rules for a submitted package; their names stand here, beside their day. */
export const SUBMISSION_RULES = Object.freeze({
  installScript: "install.lifecycle-script",
  machineCode: "install.machine-code",
  secret: "secrets.key-in-package",
  imageOnlySetupPage: "connector.setup-page-only-in-image",
});

/** The rules of ./installation-refusals.mjs, which run at a submission: what an installation refuses that only the package shows. */
export const INSTALLATION_REFUSAL_RULES = Object.freeze({
  declaredTables: "manifest.declared-tables-invalid",
  agentName: "manifest.agent-package-name",
  projectTemplate: "manifest.agent-project-template-invalid",
  producedType: "manifest.agent-produced-type-without-dependency",
  startFileRegister: "manifest.start-file-without-register",
});

/** The rules of ./skill-packaging.mjs, which run at a submission: for a reason of the installation's verdict the rule that reports it. */
export const SKILL_PACKAGING_RULES = Object.freeze({
  "invalid-frontmatter": "manifest.skill-head-invalid",
  "bundle-name-mismatch": "manifest.skill-name-mismatch",
  "router-too-long": "manifest.skill-too-long",
  "dangling-reference": "manifest.skill-reference-missing",
  "bundle-oversize": "manifest.skill-too-large",
  "package-name": "manifest.skill-package-name",
  "invalid-skill-role": "manifest.skill-role-invalid",
  "skill-md-in-non-skill-package": "manifest.skill-in-another-kind",
});

// ---------------------------------------------------------------------------
// The fields a connector declares about its tools, its connection (cinatra#5317),
// its category (cinatra#7137), the outside system it connects to and who owns its
// settings (cinatra#7175), and the ONE rule that judges them. What each field means is
// stated in scripts/extensions/lib/connector-connection-fields.mjs, the module the generator, the
// install road and the runtime package store import; `checkManifest` (below)
// judges them as rule manifest.connector-connection-fields, so the check in a
// connector's own repository (../conformance-gate.mjs) and the install road
// refuse the same value with the same sentence.
// ---------------------------------------------------------------------------

/** The fields, in the order they are read and reported. */
export const CONNECTOR_CONNECTION_FIELDS = Object.freeze(["mcpPrimitivePrefixes", "consumesConnectionFrom", "connectionConfigurationOnly", "connectionKeys", "category", "outsideSystem", "settingsOwner", "signInMethods"]);

/**
 * The fields of one `cinatra` block that are present, values as written, or
 * `undefined` when the package is no connector or declares none of them.
 * @param {unknown} kind the kind the product treats the package as
 * @param {unknown} cin the `cinatra` block
 * @returns {Record<string, unknown> | undefined}
 */
export function connectorConnectionDeclarationOf(kind, cin) {
  if (kind !== "connector" || cin === null || typeof cin !== "object" || Array.isArray(cin)) return undefined;
  const block = /** @type {Record<string, unknown>} */ (cin);
  const declared = CONNECTOR_CONNECTION_FIELDS.filter((field) => Object.prototype.hasOwnProperty.call(block, field));
  return declared.length === 0 ? undefined : Object.fromEntries(declared.map((field) => [field, block[field]]));
}

/**
 * The problems of a declaration (`connectorConnectionDeclarationOf`), one full
 * sentence each; empty when it is sound or absent.
 * @param {Record<string, unknown> | undefined} declaration
 * @param {unknown} ownName the package's own name
 * @returns {string[]}
 */
export function connectorConnectionProblems(declaration, ownName) {
  if (declaration === undefined) return [];
  /** @param {string} field */
  const has = (field) => Object.prototype.hasOwnProperty.call(declaration, field);
  /** @type {string[]} */
  const problems = [];
  if (has("mcpPrimitivePrefixes")) {
    const prefixes = declaration.mcpPrimitivePrefixes;
    if (!Array.isArray(prefixes) || !prefixes.every((p) => typeof p === "string" && p.length > 0)) {
      problems.push(`cinatra.mcpPrimitivePrefixes must be a list of non-empty strings, such as ["example_"], or [] for a connector without tools; it is ${JSON.stringify(prefixes)}.`);
    }
  }
  if (has("consumesConnectionFrom")) {
    const from = declaration.consumesConnectionFrom;
    if (typeof from !== "string" || !SCOPED_PACKAGE_NAME_RE.test(from)) {
      problems.push(`cinatra.consumesConnectionFrom must be the full package name of a connector, such as "@example/mail-connector"; it is ${JSON.stringify(from)}.`);
    } else if (from === ownName) {
      problems.push(`cinatra.consumesConnectionFrom must name another connector; ${JSON.stringify(from)} is this package itself.`);
    }
  }
  if (has("connectionConfigurationOnly") && typeof declaration.connectionConfigurationOnly !== "boolean") {
    problems.push(`cinatra.connectionConfigurationOnly must be true or false; it is ${JSON.stringify(declaration.connectionConfigurationOnly)}.`);
  }
  if (has("connectionKeys")) {
    const keys = declaration.connectionKeys;
    if (!Array.isArray(keys) || !keys.every((k) => typeof k === "string" && k.length > 0)) {
      problems.push(`cinatra.connectionKeys must be a list of non-empty strings, such as ["exampleMail"]; it is ${JSON.stringify(keys)}.`);
    } else if (new Set(keys).size !== keys.length) {
      problems.push(`cinatra.connectionKeys must name each key once; it is ${JSON.stringify(keys)}.`);
    }
  }
  if (has("category")) problems.push(...connectorCategoryProblems(declaration.category));
  if (has("outsideSystem")) {
    const outsideSystem = declaration.outsideSystem;
    if (
      !isPlainObject(outsideSystem) ||
      !Object.hasOwn(outsideSystem, "name") ||
      typeof outsideSystem.name !== "string" ||
      outsideSystem.name.trim() === "" ||
      (Object.hasOwn(outsideSystem, "ordinaryWord") && typeof outsideSystem.ordinaryWord !== "boolean") ||
      Object.keys(outsideSystem).some((key) => key !== "name" && key !== "ordinaryWord")
    ) {
      problems.push(`cinatra.outsideSystem must be {"name": a non-empty string, "ordinaryWord": true or false}, the second optional, such as {"name":"examplecrm"}; it is ${JSON.stringify(outsideSystem)}.`);
    }
  }
  if (has("settingsOwner")) {
    const owner = declaration.settingsOwner;
    const owners = ["person", "organization", "installation"];
    const valid = Array.isArray(owner)
      ? owner.length >= 2 && new Set(owner).size === owner.length && owner.every((value) => owners.includes(value))
      : typeof owner === "string" && owners.includes(owner);
    if (!valid) {
      problems.push(`cinatra.settingsOwner must be "person", "organization" or "installation", or a list of at least two distinct values from these three, but the declared value is ${JSON.stringify(owner)}.`);
    }
  }
  // Only install asks whether the sign-in library knows each id.
  if (has("signInMethods")) {
    const methods = declaration.signInMethods;
    if (!Array.isArray(methods) || methods.length === 0 || !Array.from(methods).every((id) => typeof id === "string" && /^[a-z0-9][a-z0-9-]*$/.test(id))) {
      problems.push(`cinatra.signInMethods must be a non-empty list of sign-in method ids in lower-case letters, digits and hyphens, starting with a letter or digit, such as ["example"], but it is ${JSON.stringify(methods)}.`);
    } else if (new Set(methods).size !== methods.length) {
      problems.push(`cinatra.signInMethods must name each id once, but it is ${JSON.stringify(methods)}.`);
    }
  }
  return problems;
}

// A category's name is an opaque key: a lower-case letter first, then lower-case
// letters and digits in groups joined by one hyphen. No list of names stands anywhere in core.
const CATEGORY_NAME_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const CATEGORY_KEYS = Object.freeze(["is", "label", "needsProvider", "providers", "provides"]);
const PROVIDER_KEYS = Object.freeze(["capability", "functions"]);
// A provider's function is a method of the object the connector registers, so its
// name is what JavaScript accepts as a method name: a letter of any alphabet, and
// also a reserved word such as `delete`.
const PROVIDER_FUNCTION_RE = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u;
const CATEGORY_NAME_FORM = "a lower-case letter first, then lower-case letters and digits, with single hyphens between them";

/**
 * The problems of one `cinatra.category` value (cinatra#7137), one full sentence
 * each. Only its form is judged here, never whether the category exists.
 * @param {unknown} category
 * @returns {string[]}
 */
function connectorCategoryProblems(category) {
  if (category === null || typeof category !== "object" || Array.isArray(category)) {
    return [`cinatra.category must be an object, such as { "is": "example", "label": "Example", "needsProvider": false } or { "provides": ["example"] }; it is ${JSON.stringify(category)}.`];
  }
  const block = /** @type {Record<string, unknown>} */ (category);
  /** @param {string} key */
  const has = (key) => Object.prototype.hasOwnProperty.call(block, key);
  /** @param {unknown} name */
  const isName = (name) => typeof name === "string" && CATEGORY_NAME_RE.test(name);
  /** @type {string[]} */
  const problems = [];
  const unknown = Object.keys(block).filter((key) => !CATEGORY_KEYS.includes(key));
  if (unknown.length > 0) {
    problems.push(`cinatra.category may only declare ${CATEGORY_KEYS.join(", ")}; unexpected: ${unknown.join(", ")}.`);
  }
  if (!has("is") && !has("provides")) {
    problems.push('cinatra.category must say "is" (this connector is the category connector) or "provides" (it is a provider); leave the field out for a connector of no category.');
  }
  if (has("is")) {
    if (!isName(block.is)) {
      problems.push(`cinatra.category.is must be the name of one category, ${CATEGORY_NAME_FORM}; it is ${JSON.stringify(block.is)}.`);
    }
    if (typeof block.label !== "string" || block.label.trim() === "") {
      problems.push(`cinatra.category.label must be the name people read for the category, such as "Example"; it is ${JSON.stringify(block.label)}.`);
    }
    if (has("needsProvider") && typeof block.needsProvider !== "boolean") {
      problems.push(`cinatra.category.needsProvider must be true or false; it is ${JSON.stringify(block.needsProvider)}.`);
    }
    if (block.needsProvider === false) {
      if (has("providers")) problems.push('Leave out cinatra.category.providers when "needsProvider" is false.');
    } else {
      problems.push(...categoryProvidersProblems(block.providers));
    }
  } else {
    for (const key of ["label", "needsProvider", "providers"]) {
      if (has(key)) problems.push(`cinatra.category.${key} belongs to a category connector; write it only beside "is".`);
    }
  }
  if (has("provides")) {
    const provides = block.provides;
    if (!Array.isArray(provides) || provides.length === 0 || !provides.every(isName)) {
      problems.push(`cinatra.category.provides must be a list of at least one category name (${CATEGORY_NAME_FORM}), such as ["example"]; it is ${JSON.stringify(provides)}.`);
    } else {
      if (new Set(provides).size !== provides.length) {
        problems.push(`cinatra.category.provides must name each category once; it is ${JSON.stringify(provides)}.`);
      }
      if (isName(block.is) && provides.includes(block.is)) {
        problems.push(`A connector cannot be the category connector and a provider of the same category; take ${JSON.stringify(block.is)} out of cinatra.category.is or out of cinatra.category.provides.`);
      }
    }
  }
  return problems;
}

/** @param {unknown} providers */
function categoryProvidersProblems(providers) {
  if (providers === null || typeof providers !== "object" || Array.isArray(providers)) {
    return [`cinatra.category.providers must be an object, such as { "capability": "example-provider", "functions": ["findItem"] }; it is ${JSON.stringify(providers)}.`];
  }
  const { capability, functions } = /** @type {Record<string, unknown>} */ (providers);
  const problems = [];
  const unknown = Object.keys(providers).filter((key) => !PROVIDER_KEYS.includes(key));
  if (unknown.length > 0) {
    problems.push(`cinatra.category.providers may only declare ${PROVIDER_KEYS.join(", ")}; unexpected: ${unknown.join(", ")}.`);
  }
  if (typeof capability !== "string" || !/^\S+$/.test(capability)) {
    problems.push(`cinatra.category.providers.capability must be a non-empty string without whitespace, such as "example-provider"; it is ${JSON.stringify(capability)}.`);
  }
  if (!Array.isArray(functions) || functions.length === 0 || !functions.every((name) => typeof name === "string" && PROVIDER_FUNCTION_RE.test(name))) {
    problems.push(`cinatra.category.providers.functions must be a list of at least one plain JavaScript function name, such as ["findItem", "saveItem"]; it is ${JSON.stringify(functions)}.`);
  } else if (new Set(functions).size !== functions.length) {
    problems.push(`cinatra.category.providers.functions must name each function once; it is ${JSON.stringify(functions)}.`);
  }
  return problems;
}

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
/** A value of a package file where a text or a key is wanted: the text, or "" for any other value. */
const textOrEmpty = (value) => (typeof value === "string" ? value : "");
/**
 * A finding. `item` (cinatra#5424) names the one crossing inside `file` when a
 * rule can report several crossings in the same file: the known-findings key
 * is then `rule::file::item`, so a recorded crossing never covers another one.
 * `line` is where the first crossing stands in `file`, counted from 1; it is no
 * part of that key, and a rule that only knows the file gives none.
 */
const finding = (rule, file, detail, item, line) => {
  const made = { rule, file, detail };
  if (item !== undefined) made.item = item;
  if (line !== undefined) made.line = line;
  return made;
};

/** The line of the parsed file `sf` on which `node` starts, after its comments, counted from 1. */
const lineOf = (sf, node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

/** Keep the first line of `key`. The keys keep the order in which they came. */
function keepFirst(lines, key, line) {
  if (!(lines.get(key) <= line)) lines.set(key, line);
}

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
    const url = resolve();
    return url === null || url === undefined ? { outcome: "not-exported", key, exact } : { outcome: "served", key, exact, url };
  } catch (e) {
    // A stack that runs out is no outcome of the resolution: it goes on to the caller.
    if (e instanceof RangeError) throw e;
    return { outcome: e?.code ?? "unexpected-error", key, exact };
  }
}

/**
 * Node's packageExportsResolve over the map of subpath keys `exportsMap` for the request
 * `packageSubpath` (`"./setup-page"`), with the condition sets `conditions` (anything with `has(key)`):
 * `{ outcome, key, exact }`, `key` being the key of the map Node selects (null when none), `exact`
 * whether it is an exact key and not a pattern. A served one also has the `url` of the target, below
 * `file:///package/`.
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
/** A manifest of the agent kind: the one whose definition the manifest rules read and the install compiles. */
export const isAgentManifest = (pkg) => kindOf(pkg) === AGENT_KIND;
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, textOrEmpty(key));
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
/** A name that differs from an expected one only in capitals; the rule stands in ./file-name-case.mjs. */
export const FILE_NAME_RULES = Object.freeze({ fileNameCase: "manifest.file-name-case" });

/** The rules of ./manifest-values.mjs; their names stand here, beside their day. */
export const MANIFEST_VALUE_RULES = Object.freeze({
  identity: "manifest.package-identity",
  agentDependencies: "manifest.agent-dependencies-invalid",
  gitReference: "manifest.dependency-git-reference",
  accessConfig: "manifest.connector-access-config-invalid",
  fixedScope: "manifest.connector-fixed-scope",
  migrationsRetired: "manifest.migrations-retired",
  migrationsFolder: "manifest.migrations-folder-invalid",
  startFile: "manifest.connector-start-file-missing",
  visibility: "manifest.connector-visibility",
  skill: "manifest.skill-not-in-package",
  moreSkills: "manifest.skill-more-than-one",
  straySkillFile: "manifest.skill-file-at-another-place",
});

/** The rules of ./finished-package.mjs. */
export const FINISHED_PACKAGE_RULES = Object.freeze({
  libraryMissing: "manifest.library-not-in-package",
  startFileNotBuilt: "manifest.start-file-not-built",
  pathTooLong: "files.path-too-long",
});

/** What an installation asks of the manifest of an agent (./agent-manifest.mjs), and of its flow file beside an assistant declaration (`checkAgentManifest`). */
export const AGENT_MANIFEST_RULES = Object.freeze({
  field: "manifest.agent-field-invalid",
  libraries: "manifest.agent-top-level-dependencies",
  entrypoint: "manifest.agent-entrypoint",
  graph: "manifest.agent-graph-not-in-package",
  assistantWithoutOas: "manifest.agent-assistant-without-oas",
});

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
/**
 * Is `rel` a test file? Every rule that leaves test files out, or refuses them, asks here.
 * True when its BASE NAME is `*.test.*` or `*.spec.*`, with any number of parts after it
 * (`a.test.ts`, `a.test.browser.ts`); a folder never decides (a `test/` folder holds helpers and runtime code too).
 */
export function isTestFile(rel) {
  // Two plain questions, so the time stays linear in the length of the name.
  const name = rel.slice(rel.lastIndexOf("/") + 1);
  return !name.endsWith(".") && /\.(?:test|spec)\.[^]/.test(name);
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

let parserLoader = () => createRequire(import.meta.url)(PARSER_PACKAGE);

/**
 * Where the parser is read from. The package reads its own dependency; the
 * check in core's scripts sets the place its workflows install the parser in.
 */
export function setTypeScriptParserLoader(load) {
  parserLoader = load;
}

/**
 * The TypeScript parser, loaded once on demand. `load` replaces the loader in a test. Throws a ScannerError that
 * names the package when it cannot be loaded.
 */
export function loadTypeScriptParser(load = parserLoader) {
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

/** `text` parsed as the code file `rel`; a file that does not parse is a ScannerError naming `label`. A failure of the parser itself names it too. */
function parseCodeFile(ts, rel, text, label) {
  let sf;
  try {
    sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKindOf(ts, rel));
  } catch (err) {
    // A file that is nested too deep runs the parser out of stack.
    throw Object.assign(err, { file: label });
  }
  const diag = sf.parseDiagnostics ?? [];
  if (diag.length) {
    const d = diag[0];
    const { line, character } = sf.getLineAndCharacterOfPosition(d.start ?? 0);
    const failed = new ScannerError(`${label} does not parse (${ts.flattenDiagnosticMessageText(d.messageText, " ")} at ${line + 1}:${character + 1}); the check fails closed`);
    throw Object.assign(failed, { file: label, line: line + 1 });
  }
  return sf;
}

const OBJECTS_PROVIDER_NAMES =
  /(?<![A-Za-z0-9_\-:/@])@cinatra-ai\/host:objects-integration(?![A-Za-z0-9_\-:/@])|\b(?:objectsIntegration|ObjectsProvider|getObjectsProvider|requireObjectsProvider|getObjectsProviderOrNull)\b/;

/**
 * Visits every node of a syntax tree, each before its children and these in the order they stand.
 * It keeps a stack of its own: a long chain of operators or calls is deeper than the call stack.
 */
function walkTree(ts, root, visit) {
  const open = [root];
  while (open.length > 0) {
    const node = open.pop();
    visit(node);
    const children = [];
    ts.forEachChild(node, (child) => void children.push(child));
    while (children.length > 0) open.push(children.pop());
  }
}

/** Whether comment-stripped source text names the objects provider: the capability id, its SDK constant, or the SDK's own type and resolvers. */
export function namesObjectsProvider(text) {
  return OBJECTS_PROVIDER_NAMES.test(text);
}

/** Whether the node is only written around a value: brackets, a type, or `!`. */
const isWrapper = (ts, n) =>
  ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isTypeAssertionExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n);

/** The value itself, without what is only written around it. */
function unwrapped(ts, node) {
  let n = node;
  while (n && isWrapper(ts, n)) n = n.expression;
  return n;
}

/**
 * The lines on which the code file `rel` takes `saveObject` off a value: a
 * member access (`provider.saveObject`, `provider?.saveObject`,
 * `provider["saveObject"]`), called or not, and a destructured `saveObject`, in
 * a declaration, a parameter or an assignment.
 *
 * Two uses are the connector's own method of that name, not the provider's: one
 * on `this` or `super`, and a call whose request is an object literal (in place,
 * or a `const` of the same file that gets no `typeHint` later) without
 * `typeHint`, which the provider's request always carries.
 *
 * A `const` gets it later by a write to that same declaration, anywhere in the
 * file: an assignment to `<const>.typeHint` or `<const>["typeHint"]`, or
 * `Object.assign(<const>, ...)` with any source. A read of the property, a
 * variable in the brackets and a write to another value of the same name do not
 * count. A write through a second name of the object is not read, and neither is
 * `Object.defineProperty(<const>, "typeHint", ...)`.
 */
export function objectWriteLines(rel, text, label = rel) {
  // The parser is loaded only for a file that spells the method.
  if (!text.includes(OBJECTS_PROVIDER_WRITE_METHOD)) return [];
  const ts = loadTypeScriptParser();
  // A name of the program's own, as in refusedRegistrations.
  const sf = parseCodeFile(ts, `/checked${rel.slice(rel.lastIndexOf(".")).toLowerCase()}`, text, label);
  const unwrap = (node) => unwrapped(ts, node);
  const nameOf = (n) => {
    const key = n && ts.isComputedPropertyName(n) ? unwrap(n.expression) : n;
    if (!key || (key !== n && ts.isIdentifier(key))) return null;
    return ts.isIdentifier(key) || ts.isStringLiteralLike(key) || ts.isNumericLiteral(key) || ts.isBigIntLiteral(key) ? key.text : null;
  };
  /** Whether a value is written to: by an assignment, or as a part of one that takes a value apart. */
  const isAssignmentTarget = (target) => {
    let node = target;
    for (;;) {
      const p = node.parent;
      if (ts.isBinaryExpression(p)) {
        const { kind } = p.operatorToken;
        return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment && p.left === node;
      }
      if (ts.isForOfStatement(p) || ts.isForInStatement(p)) return p.initializer === node;
      const passes =
        isWrapper(ts, p) ||
        ts.isArrayLiteralExpression(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p) || ts.isObjectLiteralExpression(p) ||
        (ts.isPropertyAssignment(p) && p.initializer === node);
      if (!passes) return false;
      node = p;
    }
  };
  let declarationOf;
  let completed;
  /** The name of the member an access takes, where it is written out: `x.name` or `x["name"]`. */
  const memberOf = (node) => {
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    const key = ts.isElementAccessExpression(node) ? unwrap(node.argumentExpression) : null;
    return key && ts.isStringLiteralLike(key) ? key.text : null;
  };
  const isObjectAssign = (callee) => {
    if (memberOf(callee) !== "assign") return false;
    const object = unwrap(callee.expression);
    return ts.isIdentifier(object) && object.text === "Object";
  };
  /** The declarations whose object gets a `typeHint`, or unread properties, after it is built. */
  const completedDeclarations = () => {
    const found = new Set();
    const collect = (node) => {
      let target = null;
      if (memberOf(node) === "typeHint" && isAssignmentTarget(node)) target = unwrap(node.expression);
      else if (ts.isCallExpression(node) && node.arguments.length > 1 && isObjectAssign(unwrap(node.expression))) target = unwrap(node.arguments[0]);
      if (target && ts.isIdentifier(target)) found.add(declarationOf(target));
    };
    walkTree(ts, sf, collect);
    return found;
  };
  const carriesNoTypeHint = (arg) => {
    let value = unwrap(arg);
    if (value && ts.isIdentifier(value)) {
      declarationOf ??= declarationReader(ts, sf);
      const declared = declarationOf(value);
      if (!declared || !ts.isVariableDeclaration(declared) || !ts.isIdentifier(declared.name) || (declared.parent.flags & ts.NodeFlags.Const) === 0) return false;
      completed ??= completedDeclarations();
      if (completed.has(declared)) return false;
      value = unwrap(declared.initializer);
    }
    if (!value || !ts.isObjectLiteralExpression(value)) return false;
    return value.properties.every((p) => {
      const name = nameOf(p.name);
      return name !== null && name !== "typeHint";
    });
  };
  const lines = [];
  const add = (node) => lines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
  const visit = (node) => {
    if (memberOf(node) === OBJECTS_PROVIDER_WRITE_METHOD) {
      const receiver = unwrap(node.expression);
      const own = receiver.kind === ts.SyntaxKind.ThisKeyword || receiver.kind === ts.SyntaxKind.SuperKeyword;
      let outer = node;
      while (isWrapper(ts, outer.parent)) outer = outer.parent;
      const call = ts.isCallExpression(outer.parent) && outer.parent.expression === outer ? outer.parent : null;
      if (!own && !(call && carriesNoTypeHint(call.arguments[0]))) add(ts.isPropertyAccessExpression(node) ? node.name : unwrap(node.argumentExpression));
    } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && nameOf(node.propertyName ?? node.name) === OBJECTS_PROVIDER_WRITE_METHOD) {
      add(node);
    } else if (
      (ts.isShorthandPropertyAssignment(node) || ts.isPropertyAssignment(node)) &&
      nameOf(node.name) === OBJECTS_PROVIDER_WRITE_METHOD &&
      isAssignmentTarget(node.parent)
    ) {
      add(node);
    }
  };
  walkTree(ts, sf, visit);
  return lines;
}

/**
 * The lines on which the code file `rel` writes a text into the knowledge graph:
 * a call written as `<value>.addGraphitiEpisodeForObject(...)` or
 * `<value>?.addGraphitiEpisodeForObject(...)`, with any argument, where the value
 * is not `this` or `super`. No other appearance of the name is read.
 */
export function episodeWriteLines(rel, text, label = rel) {
  if (!text.includes(OBJECTS_PROVIDER_EPISODE_METHOD)) return [];
  const ts = loadTypeScriptParser();
  const sf = parseCodeFile(ts, rel, text, label);
  const lines = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === OBJECTS_PROVIDER_EPISODE_METHOD) {
      const { expression: value, name } = node.expression;
      const own = value.kind === ts.SyntaxKind.ThisKeyword || value.kind === ts.SyntaxKind.SuperKeyword;
      if (!own) lines.push(sf.getLineAndCharacterOfPosition(name.getStart(sf)).line + 1);
    }
  };
  walkTree(ts, sf, visit);
  return lines;
}

/**
 * The UI specifiers of the static import and re-export declarations of `text`
 * (the file `rel`), sorted, each once. A file that does not parse is a
 * ScannerError naming `label`.
 */
export function uiImportSpecifiers(rel, text, label = rel) {
  return [...uiImportLines(rel, text, label).keys()].sort();
}

/** The same specifiers, each with the first line that writes it. */
function uiImportLines(rel, text, label) {
  const ts = loadTypeScriptParser();
  const sf = parseCodeFile(ts, rel, text, label);
  const found = new Map();
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      if (isUiSpecifier(node.moduleSpecifier.text)) keepFirst(found, node.moduleSpecifier.text, lineOf(sf, node.moduleSpecifier));
    }
  };
  walkTree(ts, sf, visit);
  return found;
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
    const lines = uiImportLines(rel, readText(rel), rel);
    for (const spec of [...lines.keys()].sort()) {
      // cinatra#5424: the item is the imported specifier as a JSON string (`imports[<specifier>]`); one finding per file and specifier.
      found.push(finding(UI_IMPORT_RULES.uiImport, rel, `a package of kind ${kindLabel(pkg)} imports or re-exports the UI package ${JSON.stringify(spec)} (${rel} -> ${spec}). An agent, a skill or a workflow ships no screen: core draws an agent's HITL step from its declaration.`, `imports[${JSON.stringify(spec)}]`, lines.get(spec)));
    }
  }
  return found;
}

/**
 * A connector starts no agent and calls no chat route (cinatra#7330).
 *
 * Read "@cinatra-ai/host:content-editor-dispatch" anywhere as a whole string.
 * Read contentEditorDispatch as any identifier or whole string, whatever the file
 * imports. The cost: a connector's own thing of exactly this name is refused too.
 * Read /api/chat or /api/assistants/chat only as the first argument of
 * fetch, x.fetch or x["fetch"]. Strings include templates without substitutions.
 * Parentheses, type assertions, satisfies and ! around the route, the callee or
 * the key "fetch" are looked through: they are gone when the code runs.
 *
 * Ignore comments and escaped spellings. Do not follow constants, built or
 * longer routes.
 */
export const CONNECTOR_WORK_RULES = Object.freeze({
  startsAgent: "connector.starts-agent",
  callsChatRoute: "connector.calls-chat-route",
});

const DISPATCH_ID = "@cinatra-ai/host:content-editor-dispatch";
const DISPATCH_KEY = "contentEditorDispatch";
const CHAT_ROUTES = ["/api/chat", "/api/assistants/chat"];

/** The rules the file breaks; `lines` gets the first line of each. */
function connectorWorkInFile(rel, text, lines) {
  const ts = loadTypeScriptParser();
  const sf = parseCodeFile(ts, rel, text, rel);
  const literal = (node) => ts.isStringLiteralLike(node) ? node.getText(sf).slice(1, -1) : undefined;
  const unwrap = (node) => unwrapped(ts, node);
  const isFetch = (callee) =>
    (ts.isIdentifier(callee) && callee.getText(sf) === "fetch") ||
    (ts.isPropertyAccessExpression(callee) && callee.name.getText(sf) === "fetch") ||
    (ts.isElementAccessExpression(callee) && literal(unwrap(callee.argumentExpression)) === "fetch");

  const found = new Set();
  const visit = (node) => {
    const value = literal(node);
    if (value === DISPATCH_ID || (ts.isIdentifier(node) ? node.getText(sf) : value) === DISPATCH_KEY) {
      found.add(CONNECTOR_WORK_RULES.startsAgent);
      keepFirst(lines, CONNECTOR_WORK_RULES.startsAgent, lineOf(sf, node));
    }
    if (ts.isCallExpression(node) && node.arguments.length &&
      CHAT_ROUTES.includes(literal(unwrap(node.arguments[0]))) && isFetch(unwrap(node.expression))) {
      found.add(CONNECTOR_WORK_RULES.callsChatRoute);
      keepFirst(lines, CONNECTOR_WORK_RULES.callsChatRoute, lineOf(sf, unwrap(node.arguments[0])));
    }
  };
  walkTree(ts, sf, visit);
  return found;
}

export function connectorWorkFindings(pkg, files, readText) {
  if (kindOf(pkg) !== CONNECTOR_KIND) return [];
  const found = [];
  for (const rel of [...new Set(files)].sort()) {
    if (!isUiImportFile(rel) || /(?:^|\/)(?:__tests__|node_modules)\//.test(rel)) continue;
    const text = readText(rel);
    // Only files that spell a capability or a chat path need the parser.
    if (!text.includes(DISPATCH_ID) && !text.includes(DISPATCH_KEY) && !CHAT_ROUTES.some((route) => text.includes(route))) continue;
    const lines = new Map();
    for (const rule of connectorWorkInFile(rel, text, lines)) {
      const detail = rule === CONNECTOR_WORK_RULES.startsAgent
        ? "This file references content editor dispatch. Leave agent starts to the platform."
        : "This file calls a chat route with fetch. Leave chat calls to an agent or the platform.";
      found.push(finding(rule, rel, detail, undefined, lines.get(rule)));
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
//   - `files` lists it or a folder above it (an empty list lists nothing). No `files`, or an entry with a
//     pattern other than a trailing `/*`, `/**` or `/**/*`, ships every file; an entry
//     with a leading `!` and an ignore file take nothing out. Names npm never
//     publishes (NEVER_PUBLISHED) do not count;
//   - a string of package.json names it, or names its folder with `./`;
//   - it lies in a `node_modules` folder (code names such a file by its package);
//   - code that counts names it: a string of it is a relative path to the file
//     or its folder, or ends with the file's name. Read again for each file found.
// LIMIT: a name put together at run time from parts that name no file or folder.
const NEVER_PUBLISHED = /(?:^|\/)\.npmrc$|^(?:yarn\.lock|bun\.lockb?)$/i;

// These rules read the files of a foreign package, so no expression here may
// cost more than one pass over its text: what an expression would find by going
// back over a long run is read by a scan.

/** `text` without the slashes at its end, found from the end. */
function withoutTrailingSlashes(text) {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end -= 1;
  return text.slice(0, end);
}

/** True for one blank character; false past the end of a text. */
const isBlank = (char) => char !== undefined && /\s/.test(char);

/** A line terminator: a heading or a bullet text holds none. */
const LINE_END = /[\n\r\u2028\u2029]/;

/** Does the manifest's `files` publish `rel`? Compared without case, as npm does. An empty list publishes nothing, as for npm; no list publishes everything. */
function filesFieldReader(pkg) {
  const field = pkg?.files;
  if (!Array.isArray(field) || field.some((e) => typeof e !== "string")) return () => true;
  const entries = field
    .filter((e) => !e.startsWith("!"))
    .map((e) => withoutTrailingSlashes(e.replace(/\/{2,}/g, "/").replace(/^\.?\/+/, "").replace(/\/(?:\*|\*\*|\*\*\/\*)$/, "")).toLowerCase());
  if (entries.some((e) => e === "" || e === "." || e.includes("..") || /[*?[\]{}()|\\]/.test(e))) return () => true;
  return (rel) => entries.some((e) => rel.toLowerCase() === e || rel.toLowerCase().startsWith(`${e}/`));
}

// What npm leaves out of a package if nothing else names it, by the name of a file or a folder. Also `build/config.gypi`.
const LEFT_OUT_NAME = /^(?:\.npmignore|\.gitignore|\.git|\.svn|\.hg|cvs|npm-debug\.log|\.npmrc|\.lock-wscript|\.wafpickle-.*|\..*\.swp|\.ds_store|\._.*|.*\.orig)$/s;
// The folders that it leaves out with all they hold.
const LEFT_OUT_FOLDER = /^(?:\.git|\.svn|\.hg|cvs|\.ds_store|\._.*|archived-packages)$/s;
// What it publishes whatever `files` says, and what it never does, in the root folder.
const ALWAYS_PUBLISHED = /^(?:package\.json|(?:readme|copying|licen[cs]e)(?:\.[^/]*[^/~$])?)$/;
const NEVER_IN_THE_ROOT = /^(?:\.git|node_modules|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb)$/;
const isPattern = (name) => /[*?[\]{}()|\r\n]/.test(name);

/** Is `rel` a file of the package itself, and not one below a folder `node_modules`? A file of that name is one. */
export const isOwnFile = (rel) => !rel.split("/").slice(0, -1).includes("node_modules");

/**
 * The files of `paths` (a whole repository or an archive) that the package publishes, where npm is not
 * asked. It follows the order of npm's rules (npm-packlist 10), in which the last rule that fits decides:
 * what npm leaves out by itself, the folders and patterns of `files`, the files that `files` names (of
 * them the first decides), README, license and package.json, lock files, `browser`, `main` and `bin`.
 * In each folder below the root, what npm leaves out by itself counts once more.
 *
 * LIMITS: an ignore file takes nothing out. An entry of `files` with a pattern other than `/*`, `/**` or
 * `/**\/*` at its end publishes every file, and takes nothing out where it starts with `!`. A pattern in
 * `main` or `browser` is read as a name. An entry with a part `.` after its first one, or that ends in
 * `..`, is read as if it were not there. A library that the package brings along (below `node_modules`)
 * is no file of the package itself. Of the programs in the folder `directories.bin` npm keeps one for
 * each name of a file or folder, whichever it reads last: here all count.
 */
export function publishedPaths(pkg, paths) {
  const all = new Set(paths);
  const folders = new Set(paths.flatMap((rel) => [...rel.matchAll(/\//g)].map(({ index }) => rel.slice(0, index))));
  const field = Array.isArray(pkg?.files) && pkg.files.every((e) => typeof e === "string") ? pkg.files : null;
  // A rule is `{ at, out }`; of two at one place the one with the higher `at` decides.
  const later = (a, b) => (!a || (b && b.at > a.at) ? b : a);
  const byName = new Map();
  const foldersByName = new Map();
  const root = { next: new Map() };
  let everything = null;
  const addName = (names, name, rule) => names.set(name, later(names.get(name), rule));
  /** `self`: the path; `folder`: the path if it is a folder; `below`: what the folder holds. npm enters each folder on the way to what is published. */
  const addPath = (path, rule, { self = true, folder = false, below = false }) => {
    let node = root;
    for (const part of path.split("/")) {
      if (node !== root && !rule.out) node.enter = later(node.enter, rule);
      if (!node.next.has(part)) node.next.set(part, { next: new Map() });
      node = node.next.get(part);
    }
    if (self) node.self = later(node.self, rule);
    if (folder) node.folder = later(node.folder, rule);
    if (below) node.below = later(node.below, rule);
  };
  const isNowhere = (parts) => parts.includes(".") || parts.includes("..");
  /** The parts of a path, each folder before a `..` taken away with it. */
  const partsOf = (path) => {
    const at = [];
    for (const part of withoutTrailingSlashes(path.replace(/^\//, "")).split("/")) {
      if (part === ".." && at.length > 0 && !isNowhere(at.slice(-1))) at.pop();
      else at.push(part);
    }
    return at;
  };
  const count = field?.length ?? 0;
  // For a folder of the root, the names of the files in it that `files` names.
  const required = new Map();
  for (const [i, entry] of (field ?? []).entries()) {
    const marks = entry.match(/^!*/)[0].length;
    const out = marks % 2 === 1;
    // npm takes `./` away here, and not after a `!`. A `\\` is no sign between folders to it: it drops out. It asks for a file or folder with the blanks at the end, and compares without.
    const asked = (marks > 0 ? entry.slice(marks) : entry.replace(/^\.\//, "/")).replace(/\\/g, "").replace(/\/{2,}/g, "/");
    const written = asked.trimEnd();
    const exists = (set) => asked === written && set.has(exact);
    const text = asked !== written ? written : written.replace(/\/(?:\*|\*\*|\*\*\/\*)$/, "");
    const below = text !== written;
    const parts = partsOf(text);
    const exact = parts.join("/");
    const name = exact.toLowerCase();
    const rule = { at: i + 1, out };
    // npm finds nothing under a name with such a part, or with a `\\` at its end.
    if (isNowhere(parts) || entry.endsWith("\\") || (name === "" && asked !== written)) continue;
    if (/^\**$/.test(name)) everything = rule;
    else if (isPattern(name)) everything = out ? everything : rule;
    else if (below) addPath(name, rule, { self: false, below });
    else if (text.endsWith("/")) {
      // Only a folder fits, and one of this name in any folder.
      if (/^[^/]+\/$/.test(text)) addName(foldersByName, name, rule);
      addPath(name, rule, { self: false, folder: true, below: exists(folders) });
    } else {
      const isFile = exists(all);
      if (isFile) rule.at = 2 * count + 1 - i;
      if (isFile && marks === 0 && parts.length === 2) {
        if (!required.has(parts[0])) required.set(parts[0], new Set());
        required.get(parts[0]).add(parts[1].toLowerCase());
      }
      if (text.includes("/")) addPath(name, rule, {});
      else addName(byName, name, rule);
      if (exists(folders)) addPath(name, rule, { self: false, below: true });
    }
  }
  // npm writes each program as a path from the root folder, with `/` for `\\` and `:`.
  const programPath = (name) => {
    const at = [];
    for (const part of (typeof name === "string" ? name : "").split(/[\\/:]/)) {
      if (part === "..") at.pop();
      else if (part !== "" && part !== ".") at.push(part);
    }
    return at.join("/");
  };
  // With a `/` at its end npm keeps it, and then no file fits.
  const programFile = (path) => programPath(path) + (/[^\\/:.][\\/:]+$/.test(path) ? "/" : "");
  // Each program has the last part of its name. Where two share it npm keeps the last one, and of a name
  // that it had to change before one that it did not.
  const lastPart = (name) => name.split("/").filter(Boolean).at(-1) ?? "";
  const given = Array.isArray(pkg?.bin) ? pkg.bin.map((name) => [lastPart(String(name)), name]) : isPlainObject(pkg?.bin) ? Object.entries(pkg.bin) : [["program", pkg?.bin]];
  const isChanged = ([name]) => lastPart(programPath(name)) !== name;
  const inOrder = [...given.filter((one) => !isChanged(one)), ...given.filter(isChanged)].filter(([name, path]) => typeof path === "string" && lastPart(programPath(name)) !== "");
  const bin = [...new Map(inOrder.map(([name, path]) => [lastPart(programPath(name)), programFile(path)])).values()];
  // A folder of programs stands for what it holds where the manifest has no `bin`.
  const inFolder = pkg?.directories?.bin;
  const start = programPath(inFolder) === "" ? "" : `${programPath(inFolder)}/`;
  const inPrograms = pkg?.bin || !inFolder || typeof inFolder !== "string" ? [] : [...paths, ...folders].filter((rel) => rel.startsWith(start) && !/(?:^|\/)\./.test(rel.slice(start.length)));
  const named = [pkg?.browser, pkg?.main, ...bin, ...inPrograms];
  for (const name of named) {
    if (typeof name !== "string" || name === "") continue;
    const written = name.replace(/\\/g, "").replace(/\/{2,}/g, "/").trimEnd();
    const parts = partsOf(written);
    // npm takes `./` away from a name in `bin` alone: it does not publish the file of a `main` that starts with it.
    if (isNowhere(parts) || name.endsWith("\\")) continue;
    addPath(parts.join("/").toLowerCase(), { at: 2 * count + 4, out: false }, written.endsWith("/") ? { self: false, folder: true } : {});
  }

  const leftOut = { at: -1, out: true };
  const noEntry = field ? { at: 0, out: true } : null;
  const always = { at: 2 * count + 2, out: false };
  const never = { at: 2 * count + 3, out: true };
  return paths.filter((rel) => {
    if (!isOwnFile(rel) || rel.includes("*")) return false;
    const path = rel.toLowerCase();
    const parts = path.split("/");
    let node = root;
    let below;
    let isNamed = false;
    const requiredHere = required.get(rel.split("/")[0]);
    for (const [i, part] of parts.entries()) {
      const isFile = i === parts.length - 1;
      // In a folder of the root npm asks once more for these names, also in the folders below it.
      const isRequired = i > 0 && requiredHere?.has(part) === true;
      const byItsName = LEFT_OUT_NAME.test(part) || (!isFile && LEFT_OUT_FOLDER.test(part));
      const byItsPath = part === "config.gypi" && parts[i - 1] === "build";
      if ((i > 0 && byItsName && !(i === 1 && isRequired)) || (i > 1 && byItsPath && !(i === 2 && isRequired))) return false;
      node = node?.next.get(part);
      let rule = [noEntry, everything, below, byName.get(part), node?.self].reduce(later, byItsName || byItsPath || (i > 0 && LEFT_OUT_FOLDER.test(parts[0])) ? leftOut : undefined);
      if (i === 0 && ALWAYS_PUBLISHED.test(part)) rule = later(rule, always);
      if (part === ".npmrc" || (i === 0 && NEVER_IN_THE_ROOT.test(part))) rule = later(rule, never);
      if (!isFile) {
        below = later(below, node?.below);
        const asFolder = [below, foldersByName.get(part), node?.folder].reduce(later, rule);
        if (i === 0) isNamed = !rule?.out || !asFolder?.out;
        rule = later(asFolder, node?.enter);
      }
      if (rule?.out && !(isRequired && isNamed)) return false;
    }
    return true;
  });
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
  };
  walkTree(ts, parseCodeFile(ts, rel, text, rel), visit);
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

/**
 * The rules of a flow document, by the code the app shows: those it refuses at an installation
 * (./agent-flow.mjs, ./agent-flow-inputs.mjs, ./agent-flow-review.mjs) and those it refuses only
 * where an agent is written (./agent-flow-structure.mjs and ./agent-flow-optional.mjs, some of
 * whose faults the compile at an installation refuses too, ./agent-flow-model-steps.mjs and ./agent-flow-runtime.mjs).
 */
export const AGENT_FLOW_RULES = Object.freeze({
  "legacy_field": "flow.old-field",
  "agent_node_field_invalid": "flow.agent-step-field-invalid",
  "component_ref_unresolved": "flow.reference-without-target",
  "duplicate_node_reference": "flow.node-listed-twice",
  "start_node_count": "flow.start-step-not-one",
  "end_node_count": "flow.end-step-not-one",
  "untrusted_external_url": "flow.address-outside",
  "llm_bridge_missing_agent_id": "flow.model-step-without-agent-id",
  "OAS-LLM-001": "flow.model-settings-form",
  "OAS-LLM-003": "flow.model-settings-form",
  "OAS-LLM-004": "flow.model-settings-form",
  "OPTIONAL_MALFORMED": "flow.optional-step-form",
  "visible_input_setup_omission": "flow.visible-input-not-asked",
  "OAS-RUNTIME-001": "flow.step-inputs-not-as-used",
  "OAS-RUNTIME-002": "flow.placeholder-condition-form",
  "OAS-RUNTIME-003": "flow.number-default-whole",
  "OAS-RUNTIME-004": "flow.run-id-not-supplied",
  "OAS-RUNTIME-005": "flow.output-without-source",
  "OAS-RUNTIME-006": "flow.model-step-without-model",
  "OAS-RUNTIME-007": "flow.model-step-without-toolboxes",
  "OAS-RUNTIME-008": "flow.agent-called-over-a2a",
  "OAS-RUNTIME-013": "flow.review-targets-not-supplied",
  "OAS-RUNTIME-014": "flow.hidden-input-not-supplied",
  "OAS-RUNTIME-015": "flow.step-tools-invalid",
  "OAS-RUNTIME-016": "flow.model-step-not-read",
  "OAS-RUNTIME-017": "flow.environment-placeholder",
  "OAS-RUNTIME-018": "flow.catch-node-or-reserved-name",
});
/** The input steps that the flow service does not load. The app shows them by the code of the review targets (OAS-RUNTIME-013). */
export const INPUT_STEP_RULES = Object.freeze({ form: "flow.input-step-form" });
/** What the compile of an installation refuses about the shape and the steps of a flow (cinatra#7704). */
export const COMPILE_RULES = Object.freeze({ refused: "flow.compile-refused" });

/** So many faults of one kind in a flow are listed, and so many characters of a place and of a text on its build. */
const LISTED_FLOW_FAULTS = 100;
const LISTED_FLOW_TEXT = 1_000;
/** A sentence of the other rules says what to write instead, and a document can put long names into it. */
const LISTED_FLOW_SENTENCE = 4_000;
/** @param {string} text */
const cutText = (text, most = LISTED_FLOW_TEXT) => (text.length > most ? `${text.slice(0, most)}…` : text);

const cutPlace = (/** @type {string} */ place) => cutText(place);

/**
 * The first hundred findings of each code, and for the others of it one finding with their number.
 * @param {any[]} findings
 */
function firstOfEach(findings) {
  const counts = new Map();
  const listed = findings.filter((f) => {
    const count = (counts.get(f.code)?.count ?? 0) + 1;
    counts.set(f.code, { count, one: f });
    return count <= LISTED_FLOW_FAULTS;
  }).map((f) => ({ ...f, message: cutText(f.message, LISTED_FLOW_SENTENCE), location: cutText(f.location) }));
  for (const { count, one } of counts.values()) {
    if (count > LISTED_FLOW_FAULTS) listed.push({ ...one, message: `${count - LISTED_FLOW_FAULTS} more of these faults are not listed`, location: "$" });
  }
  return listed;
}

/**
 * What the app refuses in the flow document of an agent package: at an
 * installation (cinatra#7020), or only where an agent is written (cinatra#7021), by the
 * same functions. A package of another kind, one without the document (an
 * assistant) and a document that is no JSON give nothing here; the manifest rules
 * judge those. A list or `null` gives only what the compile says of it. A finding
 * of one component names its place as `item`.
 * @param {any} pkg
 * @param {readonly string[]} files
 * @param {(rel: string) => string} readText
 * @param {any} [rules] the values the rules compare with; the written ones by default.
 *   `hiddenInputsFilledByCallers`, the hidden inputs that a known caller gives an agent, by the
 *   package name that its document states, is not written in: a caller that has core's list adds it.
 *   Without the list `flow.hidden-input-not-supplied` is a warning.
 */
export function agentFlowFindings(pkg, files, readText, rules = builtInRules()) {
  if (kindOf(pkg) !== "agent") return [];
  return AGENT_DEFINITION_PATHS.filter((rel) => files.includes(rel)).flatMap((rel) => {
    const text = readText(rel);
    let document;
    try {
      document = JSON.parse(text);
    } catch (err) {
      if (err instanceof SyntaxError) return [];
      throw err;
    }
    // What the compile of an installation says of the shape and the steps of the flow, one finding
    // each. The steps that file or save are read only once the shape passes, as the compile does.
    const refusals = compileShapeRefusals(document, textOrEmpty(pkg.name));
    if (flowShapeErrors(document).length === 0) refusals.push(...artifactStepRefusals(document, pkg.cinatra?.produces));
    const compile = refusals.slice(0, LISTED_FLOW_FAULTS).map((message) => finding(COMPILE_RULES.refused, rel, `An installation refuses this flow: ${cutText(message)}`));
    if (refusals.length > LISTED_FLOW_FAULTS) {
      compile.push(finding(COMPILE_RULES.refused, rel, `${refusals.length - LISTED_FLOW_FAULTS} more of these faults are not listed`));
    }
    if (document === null || typeof document !== "object" || Array.isArray(document)) return compile;
    // The placeholders of the file's text and of the parsed document, as the compile reads both: a
    // repeated key leaves its first value in the text only, a JSON escape shows its name when parsed.
    const atInstall = firstOfEach([
      ...visibleInputFindings(document, textOrEmpty(pkg.name)),
      ...reviewTargetFindings(document),
      ...modelStepPlaceFindings(document),
      ...environmentPlaceholderFindings([text, document], textOrEmpty(pkg.name)),
      ...authoredCatchFindings(document),
    ]);
    const flows = [...iterFlowComponents(document)];
    const filled = rules.hiddenInputsFilledByCallers ?? {};
    // The name that the document states, as where an agent is written.
    const name = packageNameOf(document);
    const filledHere = Object.hasOwn(filled, name) ? filled[name] : [];
    const whereWritten = [
      ...flowStructureFindings(document, LISTED_FLOW_FAULTS, LISTED_FLOW_TEXT).map((f) => ({ ...f, message: cutText(f.message), location: cutText(f.location) })),
      ...firstOfEach([
        ...scanOasForUntrustedUrls(document),
        ...scanOasForLlmBridgeWiring(document),
        ...modelSettingsFindings(document, rules),
        ...optionalStepFormFindings(document),
        ...scanForInternalA2aAgentMisuse(document),
        ...scanForJsTernaryPlaceholders(document),
        ...scanForFloatPropertyIntegerDefault(document),
        ...scanForCinatraLlmInSource(document),
        ...scanForToolboxIdsInSource(document),
        ...scanForStepToolDeclarations(document),
        ...inputGateMountFindings(document).map((f) => ({ ...f, inputStep: true })),
        // These three read one flow at a time: the root flow and each flow inside it.
        ...flows.flatMap((flow) => [
          ...scanApiNodePlaceholderInputsParity(flow),
          ...scanAgentRunIdPropagation(flow),
          ...scanEndNodeOutputSources(flow),
        ]),
        // A start message goes to the root flow only, which is the first of them.
        ...(document.component_type === "Flow" ? flows.slice(0, 1) : []).flatMap((flow) =>
          unsatisfiableHiddenInputFindings(flow, agentLabelOf(document), (title) => filledHere.includes(title)),
        ),
      ]),
    ];
    const refused = [
      ...atInstall.map((f) => ({ ...f, by: "An installation refuses this flow" })),
      ...whereWritten.map((f) => ({ ...f, by: "The application refuses this flow when an agent is written or changed there" })),
    ].map((f) => finding(f.inputStep ? INPUT_STEP_RULES.form : AGENT_FLOW_RULES[f.code], rel, `${f.by} (${f.code}): ${f.message}`, f.location === "$" ? undefined : f.location));
    const texts = templateTextDataPlaces(document);
    const unread = texts.slice(0, LISTED_FLOW_FAULTS).map(cutPlace).map((place) =>
      finding(
        LLM_NEED_RULES.dataAsText,
        rel,
        `The data at ${place} is written as a text with a sign of a template ({{, {% or {#), so a need for a model that it states is not read. ` +
          "Write the data as an object, with the provider and the capability in cinatra_llm written out; a template can stand in its other values.",
        place,
      ),
    );
    if (texts.length > LISTED_FLOW_FAULTS) {
      unread.push(finding(LLM_NEED_RULES.dataAsText, rel, `${texts.length - LISTED_FLOW_FAULTS} more places with data written as such a text are not listed`));
    }
    // Core's record of the hidden inputs that a known caller fills names single packages, so it is handed over
    // and not written in. Without it a recorded input cannot be told from a missing one, and the rule warns
    // (cinatra#7019), as the rules on review and publish steps do without their recorded exceptions.
    const recordAtHand = rules.hiddenInputsFilledByCallers !== undefined;
    const judged = refused.map((f) =>
      recordAtHand || f.rule !== AGENT_FLOW_RULES["OAS-RUNTIME-014"]
        ? f
        : { ...f, detail: `${f.detail} This is a warning, because core's record of the inputs that a known caller fills is not at hand here.`, severity: "advisory" },
    );
    return [...compile, ...judged, ...unread, ...needFindings(pkg.cinatra.llmRequirements, document, rules)];
  });
}

/** The rules on the review and publish steps of a flow (cinatra#7909; scripts/audit/lifecycle-content-gate.md says what each reads). */
export const FLOW_STEP_RULES = Object.freeze({
  definedTwice: "flow.name-defined-twice",
  listRow: "flow.publish-list-row",
  returns: "flow.step-reached-again",
  pairs: "flow.two-steps-of-one-kind",
  withoutItem: "flow.publish-step-without-item",
  notFilled: "flow.publish-item-not-filled",
  notSent: "flow.publish-item-not-sent",
});
/** Core's file with what is recorded for a package, each step with its reason. A caller hands its content over. */
export const FLOW_RECORDED_REL = "scripts/audit/lifecycle-content-gate.recorded.json";
export { readRecorded } from "./agent-flow-recorded.mjs";

/**
 * What the review and publish steps of a package's flow files break and `recorded`, the list of
 * FLOW_RECORDED_REL as `readRecorded` gives it without a problem, does not hold for this package and file. Without `recorded` nothing is known to be
 * recorded, so the findings are warnings, except a name with two definitions and an item row that nothing fills, which cannot be recorded. A file that is no JSON, or whose root is
 * no Flow, gives nothing here. An entry that matches nothing is no finding: the package may be ahead
 * of core's pin of it, and core's own check fails such an entry.
 */
export function flowStepFindings(pkg, files, readText, recorded = null) {
  const found = files.filter((rel) => FLOW_FILE_RE.test(rel)).sort().flatMap((rel) => {
    let flow;
    try {
      flow = JSON.parse(readText(rel));
    } catch (err) {
      if (err instanceof SyntaxError) return [];
      throw err;
    }
    if (!isPlainObject(flow) || flow.component_type !== "Flow") return [];
    const listed = (part) => (recorded?.[part] ?? []).filter((e) => e.pack === pkg.name && e.file === rel);
    const { twice, returns, pairs } = readSteps(flow);
    const out = twice.map((name) => finding(FLOW_STEP_RULES.definedTwice, rel, `the name ${name} is defined twice; give each its own name.`, `name[${name}]`));
    const rows = listRows(flow);
    const known = listed("flows")[0]?.count ?? 0;
    if (rows > known) {
      out.push(finding(FLOW_STEP_RULES.listRow, rel, `the flow gives the publish card ${rows} rows of kind "list" (${known} recorded). An agent files an item and gives the card that item: a publish row of kind "artifacts".`));
    }
    for (const step of returns) {
      if (listed("returns").some((e) => e.step === step)) continue;
      out.push(finding(FLOW_STEP_RULES.returns, rel, `one run can reach the review or publish step ${step} more than once. One item gets one review and one publish card, in one whole revision. When the flow has to come back, for example with a new revision after a refusal, the change of core that pins this commit records the step, with an issue and the reason, under "returns" in ${FLOW_RECORDED_REL}.`, `returns[${step}]`));
    }
    for (const { first, second } of pairs) {
      if (listed("pairs").some((e) => e.first === first && e.second === second)) continue;
      out.push(finding(FLOW_STEP_RULES.pairs, rel, `one run can pass both ${first} and ${second}, two review steps or two publish steps. One item gets one of each, never one for each part. When they are not two parts of one item, the change of core that pins this commit records the pair, with an issue and what each of them carries, under "pairs" in ${FLOW_RECORDED_REL}.`, `pairs[${first}, then ${second}]`));
    }
    for (const step of stepsWithoutItem(flow)) {
      if (listed("withoutItem").some((e) => e.step === step)) continue;
      out.push(finding(FLOW_STEP_RULES.withoutItem, rel, `the publish step ${step} shows no item. File the item and give the step a publish row of kind "artifacts" with it. When the step releases no item, the change of core that pins this commit records it, with an issue and the reason, under "withoutItem" in ${FLOW_RECORDED_REL}.`, `withoutItem[${step}]`));
    }
    const { notFilled, notSent } = itemRowFaults(flow);
    for (const { step, input, why } of notFilled) {
      out.push(finding(FLOW_STEP_RULES.notFilled, rel, `the publish card of ${step} shows no item in its row over the input ${input}: ${why}. Declare the input as a list of items, each with its artifactId and representationRevisionId, and lead a data edge into it.`, `notFilled[${step}, ${input}]`));
    }
    for (const { step, input } of notSent) {
      if (listed("notSent").some((e) => e.step === step && e.input === input)) continue;
      out.push(finding(FLOW_STEP_RULES.notSent, rel, `the publish step ${step} shows the item in its input ${input}, but its call does not hand that input on. Use the input in the call: in data.input of a passthrough call, in data.user or data.system of a call of the model. When the call names the item in another way, the change of core that pins this commit records it, with an issue and the reason, under "notSent" in ${FLOW_RECORDED_REL}.`, `notSent[${step}, ${input}]`));
    }
    return out;
  });
  if (recorded !== null) return found;
  return found.map((f) => [FLOW_STEP_RULES.definedTwice, FLOW_STEP_RULES.notFilled].includes(f.rule) ? f : ({ ...f, detail: `${f.detail} This is a warning, because core's recorded exceptions are not at hand here. Core refuses it when it pins this commit, unless it is recorded.`, severity: "advisory" }));
}

/** The rules that compare `cinatra.llmRequirements` with the flow, and the one for step data that is not read for it (cinatra#7022). */
export const LLM_NEED_RULES = Object.freeze({
  missing: "manifest.agent-llm-requirements-missing",
  differs: "manifest.agent-llm-requirements-differs",
  dataAsText: "flow.model-step-data-as-text",
});

/**
 * The written entry beside what the flow states. The flow is the
 * source of truth. A badly formed entry has its own rule (`checkWrittenLlmRequirements`)
 * and is not compared; neither is a flow with a need that cannot be read.
 * @param {unknown} written
 * @param {unknown} flow
 * @param {any} rules
 */
function needFindings(written, flow, rules) {
  if (written !== undefined && llmRequirementsProblem(written, rules) !== undefined) return [];
  let needs;
  try {
    needs = llmRequirementsFromFlow(flow, rules);
  } catch (err) {
    if (err instanceof UnreadableNeed) return [];
    throw err;
  }
  if (written === undefined ? needs.length === 0 : sameNeeds(written, needs)) return [];
  const list = JSON.stringify(needs);
  const write = `Write into "cinatra" of package.json: "llmRequirements": ${list.length > 400 ? `a list of the ${needs.length} different needs of the flow (longer than the 400 signs that are shown here)` : list}.`;
  if (written === undefined) {
    // A warning until core's pin of the author agent states its need (cinatra#6409, cinatra#7019).
    return [{ ...finding(LLM_NEED_RULES.missing, "package.json", `The flow states a need for a model that cinatra.llmRequirements does not. ${write}`), severity: "advisory" }];
  }
  return [finding(LLM_NEED_RULES.differs, "package.json", `cinatra.llmRequirements does not state what the flow states. ${needs.length === 0 ? "The flow states no need. Take cinatra.llmRequirements out." : write}`)];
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
  connectorSkill: "connector.undeclared-skill",
  connectorModel: "connector.asks-model",
});

// ---------------------------------------------------------------------------
// The kind itself (cinatra#3828): the kind rules read `cinatra.kind`, so a
// manifest names a kind the product knows, spelled exactly. A package without a
// `cinatra` block is the finding `manifest.missing`. The rule runs in CI only:
// an install takes an older published package without a kind as an agent on
// purpose and judges it by the agent rules
// (src/lib/extension-kind-role-install-gate.ts, THE EFFECTIVE KIND).
// ---------------------------------------------------------------------------

export const KIND_RULES = Object.freeze({ extensionKind: "manifest.kind-missing-or-unknown", retiredKind: "manifest.kind-retired" });

/** The extension kinds a package can have (`CinatraManifest["kind"]` in packages/sdk-extensions/src/manifest.ts). */
export const KNOWN_KINDS = Object.freeze(["agent", "connector", "artifact", "skill"]);

/**
 * The kinds the product had once and no longer has (cinatra#7017). A package or
 * a dependency entry that names one is refused at a submission and fails its own
 * repository; no installation refuses it (cinatra#7019). The product
 * still reads its stored rows (`EXTENSION_KINDS` in
 * packages/extensions/src/canonical-types.ts), and the role rules still judge
 * such a package (`ROLE_KINDS`).
 */
export const RETIRED_KINDS = Object.freeze(["workflow"]);

/** The finding that a retired kind is named. */
const retiredKindFinding = (rule, what, item) =>
  finding(rule, "package.json", `${what}. This kind is retired: the product has no such extension any more. The kinds are: ${KNOWN_KINDS.join(", ")}.`, item);

/** RULE: a manifest names its extension kind, one the product knows; a retired kind has a rule of its own. */
export function extensionKindFindings(pkg) {
  const kind = kindOf(pkg);
  if (KNOWN_KINDS.includes(kind)) return [];
  if (RETIRED_KINDS.includes(kind)) return [retiredKindFinding(KIND_RULES.retiredKind, `package.json names the extension kind ${kindLabel(pkg)}`)];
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

/**
 * The heading of a line without blanks at its ends: one to six `#`, a blank and
 * a text; a closing run of `#` is left out. Null for any other line.
 */
function readmeHeading(line) {
  let level = 0;
  while (line[level] === "#") level += 1;
  if (level < 1 || level > 6 || !isBlank(line[level])) return null;
  let start = level;
  while (isBlank(line[start])) start += 1;
  let end = line.length;
  while (end > 0 && line[end - 1] === "#") end -= 1;
  while (end > 0 && isBlank(line[end - 1])) end -= 1;
  // The text is one character at least, also when it is all `#`.
  const text = line.slice(start, Math.max(end, start + 1));
  return LINE_END.test(text) ? null : { level, text };
}

/** The text of a bullet line without blanks at its ends: `-`, `*` or `+`, a blank and a text. Null for any other line. */
function readmeBullet(line) {
  if (!["-", "*", "+"].includes(line[0]) || !isBlank(line[1])) return null;
  let start = 1;
  while (isBlank(line[start])) start += 1;
  const text = line.slice(start);
  return LINE_END.test(text) ? null : text;
}

/**
 * The raw HTML tags of a text, each as written: `<name>`, `<name/>`, or a name,
 * a blank and everything up to the next `>`.
 */
function rawHtmlTags(text) {
  const tags = [];
  let from = 0;
  // The first ">" at or after the last place asked for; it is looked for again only past it.
  let close = -1;
  for (let at = text.indexOf("<"); at !== -1; at = text.indexOf("<", from)) {
    from = at + 1;
    if (!/[a-zA-Z]/.test(text[at + 1] ?? "")) continue;
    let end = at + 2;
    while (/[a-zA-Z0-9-]/.test(text[end] ?? "")) end += 1;
    let last = null;
    if (isBlank(text[end])) {
      if (close < end) {
        close = text.indexOf(">", end);
        if (close === -1) close = Infinity;
      }
      if (close !== Infinity) last = close;
    } else if (text[end] === ">") last = end;
    else if (text[end] === "/" && text[end + 1] === ">") last = end + 1;
    if (last === null) continue;
    tags.push(text.slice(at, last + 1));
    from = last + 1;
  }
  return tags;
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
    const heading = readmeHeading(line);
    if (heading !== null) {
      flushPara();
      blocks.push({ type: "heading", level: heading.level, text: heading.text.trim() });
      continue;
    }
    const bullet = readmeBullet(line);
    if (bullet !== null) {
      flushPara();
      blocks.push({ type: "bullet", text: bullet.trim() });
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
  const html = rawHtmlTags(stripped);
  if (html.length) problems.push(`it has raw HTML outside code: ${html.slice(0, 3).join(", ")}`);

  const blocks = readmeBlocks(stripped);
  const placeOf = new Map(blocks.map((block, place) => [block, place]));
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
    const end = h2s.length ? placeOf.get(h2s[0]) : blocks.length;
    const lede = blocks.slice(placeOf.get(h1s[0]) + 1, end);
    const paragraphs = lede.filter((b) => b.type === "para");
    if (paragraphs.length === 0) problems.push("it has no description paragraph between the H1 and the first H2");
    if (lede.some((b) => b.type === "bullet")) problems.push("its description between the H1 and the first H2 holds bullets");
    if (paragraphs.length > 0 && (/^\*[^*]+\*$/.test(paragraphs[0].text) || /^_[^_]+_$/.test(paragraphs[0].text))) {
      problems.push("its description is an italic line only; the description paragraph is the lede");
    }
  }
  h2s.forEach((h, i) => {
    const end = i + 1 < h2s.length ? placeOf.get(h2s[i + 1]) : blocks.length;
    const section = blocks.slice(placeOf.get(h) + 1, end);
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
/**
 * What a catch around the reading of the JSON file `rel` may answer itself: text
 * that is no JSON, or a folder in place of the file. Every other failure to read
 * goes on to the caller, a listed file that is gone included, so it never counts
 * as a file that was judged.
 */
const isNoJson = (err, tree, rel) => err instanceof SyntaxError || (tree.exists(rel) && !tree.isFile(rel));

/** A flow file of a package: `cinatra/<name>.json` at the package root. */
export const FLOW_FILE_RE = /^cinatra\/[^/]+\.json$/;

/** Visits every object of a parsed document, whatever key holds it. */
function everyObject(document, visit) {
  const seen = new WeakSet();
  const walk = (v) => {
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (!Array.isArray(v)) visit(v);
    for (const c of Object.values(v)) walk(c);
  };
  walk(document);
}

/**
 * The steps of one parsed flow that call `extension_tool`, and the API steps
 * whose call cannot be read, each as `{ id, what }`. `walkFlow(flow, visit)`
 * gives the objects that are read. A host that has the compiler passes a walk
 * over the passthrough calls of a flow, so neither a payload nor a request to
 * another address is read as a step; without it every object is read.
 */
export function extensionToolSteps(flow, walkFlow = everyObject) {
  const steps = [];
  const unreadable = [];
  walkFlow(flow, (v) => {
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
  });
  return { steps, unreadable };
}

/**
 * RULE: no flow step calls `extension_tool`. `files` are the package's regular
 * files, `readText(rel)` reads one. `isFlowFile(rel)` names the files that are
 * read as flows: every `cinatra/*.json` file, unless a host passes the one file
 * its compiler reads.
 */
export function extensionToolStepFindings(pkg, files, readText, { isFlowFile = (rel) => FLOW_FILE_RE.test(rel), walkFlow } = {}) {
  const out = [];
  for (const rel of files.filter((f) => isFlowFile(f)).sort()) {
    let flow;
    try {
      flow = JSON.parse(readText(rel));
    } catch (err) {
      // `files` holds regular files only, so every failure to read one goes on.
      if (!(err instanceof SyntaxError)) throw err;
      // The agent definition the product reads must parse; another JSON file that does not parse
      // holds no flow the product runs, and the rules that read that file judge it.
      if (AGENT_DEFINITION_PATHS.includes(rel)) {
        out.push(finding(MORE_ROLE_RULES.extensionToolStep, rel, `${rel} does not parse as JSON, so its steps cannot be read (a form not read yet, never a pass).`, "json"));
      }
      continue;
    }
    const { steps, unreadable } = extensionToolSteps(flow, walkFlow);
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

// ---------------------------------------------------------------------------
// cinatra#7999: a connector ships no skill it does not declare. Work that needs
// judgement or writing is done by an agent with a skill; a connector carries a
// call to its outside system.
//
// WHAT IT READS: file paths only, no file content. Every path the road gives
// whose file name is exactly `SKILL.md`, outside `node_modules`, `__tests__` and
// `__fixtures__`.
// WHAT PASSES: `skills/<name>/SKILL.md` at the package root where <name> is a
// value of `cinatra.capabilities`, the field by which core finds a skill of a
// connector. Every other such path is refused.
// NOT READ: instruction text in code or in a file of another name; a `SKILL.md`
// inside a bundled package or a test folder. Whether a connector asks a model is
// the next rule.
// ---------------------------------------------------------------------------

const SKILL_NOT_READ_DIRS = new Set(["node_modules", "__tests__", "__fixtures__"]);

export function connectorSkillFindings(pkg, files) {
  if (kindOf(pkg) !== CONNECTOR_KIND) return [];
  const declared = isPlainObject(pkg.cinatra.capabilities) ? Object.values(pkg.cinatra.capabilities) : [];
  return files
    .filter((rel) => {
      const parts = rel.split("/");
      if (parts.at(-1) !== "SKILL.md" || parts.some((part) => SKILL_NOT_READ_DIRS.has(part))) return false;
      return !(parts.length === 3 && parts[0] === "skills" && declared.includes(parts[1]));
    })
    .sort()
    .map((rel) => finding(MORE_ROLE_RULES.connectorSkill, rel, `this connector ships the skill ${rel}, which its manifest does not declare. An installation refuses a SKILL.md in a connector: publish the skill as an extension of kind skill of its own.`));
}

// ---------------------------------------------------------------------------
// cinatra#7999: a connector asks no model. A connector whose manifest declares
// `cinatra.llmProvider` is the connection to a model, so it may.
//
// WHAT IS A MODEL'S comes from the product, no name stands here. Each connector
// that declares a model provider says it (`modelFactsOf`):
//   - its LIBRARIES: the entries of its `cinatra.serverExternalPackages` that it
//     also depends on;
//   - its HOSTS: the host of every address in its code.
// The host's own two services that reach a model are MODEL_SERVICES.
//
// WHERE: wherever this check runs: on the command line, for a submitted package
// and at an installation. The libraries and hosts are those of the providers that
// core pins, and ship with the check (`model-provider-facts.mjs`, a plain committed
// list that the callers hand in). A test compares the list with the pinned commits
// (scripts/extensions/__tests__/connector-model-rule.test.mjs).
//
// WHICH FILES: package.json, and every code file under `src/` or that is
// published. The conformance gate has npm's list: that list and the start file
// `cinatra.serverEntry` names are what is published there. Every other caller,
// the installation among them, goes by the manifest's `files`
// (`filesFieldReader`: `dist/*`, `dist/**` and
// `dist/**/*` are the folder `dist`, as npm packs them; an entry with any other
// pattern, or no `files`, counts as everything, an empty list as nothing; an entry that starts with `!` is
// dropped before that is asked, also one that npm reads as a pattern, `!(...)`).
// Not read: declaration files, `node_modules`, and tests (`*.test.*`,
// `*.spec.*`, `__tests__/`, `tests/`, `test/`). With the TypeScript parser every
// one of these files is parsed, also a declared provider's, and one that does not
// parse is an error. Without
// it (the product and both workflows have it) only a file that writes a service id
// is parsed, and that run fails closed; libraries and hosts in code are not read
// there, and a library is refused as a dependency.
// WHAT IT REFUSES, compared exactly:
//   - a library as a key of `dependencies`, `optionalDependencies` or
//     `peerDependencies`;
//   - a static `import` or `export ... from` of a library or a subpath of it,
//     unless the declaration or every name in it is marked `type`;
//   - the same loaded with `import()`, its name written as one plain string, also
//     with brackets or a type around it (`import("x" as const)`);
//   - an address with one of the hosts: a string that is an address as a whole,
//     or a template that begins with one (http, https, ws, wss);
//   - one of the hosts as the whole text of a string (`hostname: "api.example.com"`),
//     but for a word without a dot (`localhost`) and a host of digits and dots only. A
//     provider's hosts are still learned from its addresses only;
//   - a string that is as a whole one of MODEL_SERVICES.
// What is gone when the code runs is no use and passes: a comment, a type, an
// import or an export of types only, a name marked `type` in a mixed list, and
// what is only declared: with `declare`, an abstract member, and a function,
// method or constructor without a body (an overload). So do the name of a class
// field without a value, in quotes or in brackets, and the plain quoted value of
// an attribute of a page element (a link).
// NEXT STAGE: a load by `require`, `module.require`, what `createRequire` answers
// or `import x = require()`; an address with a blank anywhere, without its `//`,
// after a control character or with a dot after the host; a name or a host put
// together from parts, or a host without its scheme in other letters or with more
// text beside it; an address in JSON or another field of the manifest; a library or
// host that no pinned provider names; an alias in the dependencies; code of a bundled
// package, or of an unpublished file outside `src/` that other code loads; without
// npm's list, a file that `main`, `bin`, `browser` or `serverEntry` names and `files`
// leaves out, and one a `files` entry that npm reads as a pattern with `!` would
// publish; a service id taken from a constant of the SDK.
// LIMITS: an address that no provider writes in its own code cannot be learned (one
// pinned provider has its address only inside its library); `import()` of a name that stands in a constant;
// without the parser, a library or host that only the code names, and a service id
// written with an escape;
// every address in a provider's code counts as its host, also one that
// is no model's; an address that is a setting; the model of a connected MCP
// client; instruction text in code, which the review judges; a connector that
// declares a model provider and is none.
// ---------------------------------------------------------------------------

/** The host services that reach a model: ask it, and hand it skills. */
export const MODEL_SERVICES = Object.freeze(["llm-provider-adapter", "llm-skill-delivery-adapter"]);

const NO_MODEL_FACTS = Object.freeze({ libraries: [], hosts: [] });
const MODEL_DEPENDENCY_FIELDS = Object.freeze(["dependencies", "optionalDependencies", "peerDependencies"]);

const declaresModelProvider = (pkg) => kindOf(pkg) === CONNECTOR_KIND && isPlainObject(pkg.cinatra.llmProvider);

/** The code files of a connector that the model rule reads: `src/`, and what is published (`ships`, from a caller that has npm's list). */
function modelRuleFiles(pkg, files, ships = filesFieldReader(pkg)) {
  const read = files.filter((rel) => isUiImportFile(rel) && !/(?:^|\/)(?:node_modules|tests?|__tests__)\//.test(rel) && (rel.startsWith("src/") || ships(rel)));
  return [...new Set(read)].sort();
}

/** The host of `text` when it is an address as a whole, or undefined. */
function addressHostOf(text) {
  return /^(?:https?|wss?):\/\/\S+$/i.test(text) && URL.canParse(text) ? new URL(text).hostname : undefined;
}

/** What the code file `rel` uses: `modules` it imports as a value or loads with `import()`, `hosts` of its addresses, `texts` it writes as a string of their own, `services` of the host that reach a model; each with the first line that writes it. */
function modelUses(rel, text) {
  const ts = loadTypeScriptParser();
  const uses = { modules: new Map(), hosts: new Map(), texts: new Map(), services: new Map() };
  const typesOnly = (node) => {
    const clause = ts.isImportDeclaration(node) ? node.importClause : node;
    if (!clause) return false;
    if (clause.isTypeOnly) return true;
    const names = ts.isImportDeclaration(node) ? clause.namedBindings : clause.exportClause;
    return !clause.name && names !== undefined && (ts.isNamedImports(names) || ts.isNamedExports(names)) && names.elements.length > 0 && names.elements.every((e) => e.isTypeOnly);
  };
  // What is gone when the code runs: a type, an import or an export of types only, one such name in a mixed list, and what is only declared.
  const isErased = (node) =>
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) ||
    ts.isTypeOnlyImportOrExportDeclaration(node) ||
    ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && typesOnly(node)) ||
    (ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.DeclareKeyword || (m.kind === ts.SyntaxKind.AbstractKeyword && ts.isClassElement(node)))) ||
    ((ts.isFunctionDeclaration(node) || (ts.isClassElement(node) && ts.isFunctionLike(node))) && !node.body);
  // The name of a class field without a value, `"x"`, `["x"]` or `["x" as const]`, asks nobody. A call in the brackets runs.
  const isEmptyFieldName = (node) => {
    if (!ts.isPropertyDeclaration(node.parent) || node.parent.name !== node || node.parent.initializer) return false;
    let name = ts.isComputedPropertyName(node) ? node.expression : node;
    while (ts.isParenthesizedExpression(name) || ts.isAsExpression(name) || ts.isTypeAssertionExpression(name) || ts.isSatisfiesExpression(name) || ts.isNonNullExpression(name)) name = name.expression;
    return ts.isStringLiteralLike(name);
  };
  // A list of its own, no recursion: a packed file joins thousands of calls in one expression, each one level deeper.
  const sf = parseCodeFile(ts, rel, text, rel);
  const open = [sf];
  const add = (node) => void open.push(node);
  while (open.length > 0) {
    const node = open.pop();
    if (isErased(node)) {
      // A decorator runs, also one of a field that is only declared.
      if (ts.canHaveDecorators(node)) ts.getDecorators(node)?.forEach(add);
      continue;
    }
    if (node.parent && isEmptyFieldName(node)) continue;
    if (ts.isJsxAttribute(node) && node.initializer && ts.isStringLiteral(node.initializer)) continue;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) keepFirst(uses.modules, node.moduleSpecifier.text, lineOf(sf, node.moduleSpecifier));
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const name = unwrapped(ts, node.arguments[0]);
      if (name && ts.isStringLiteralLike(name)) keepFirst(uses.modules, name.text, lineOf(sf, name));
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) {
      const host = addressHostOf(node.text);
      if (host) keepFirst(uses.hosts, host, lineOf(sf, node));
      if (ts.isStringLiteralLike(node)) keepFirst(uses.texts, node.text, lineOf(sf, node));
      if (ts.isStringLiteralLike(node) && MODEL_SERVICES.includes(node.text)) keepFirst(uses.services, node.text, lineOf(sf, node));
    }
    ts.forEachChild(node, add);
  }
  return uses;
}

/** The libraries and hosts of the model that this connector connects, none for a package that declares no model provider. */
export function modelFactsOf(pkg, files, readText) {
  if (!declaresModelProvider(pkg)) return NO_MODEL_FACTS;
  const declared = pkg.cinatra.serverExternalPackages;
  const dependsOn = (name) => MODEL_DEPENDENCY_FIELDS.some((field) => isPlainObject(pkg[field]) && hasOwn(pkg[field], name));
  const hosts = modelRuleFiles(pkg, files).flatMap((rel) => [...modelUses(rel, readText(rel)).hosts.keys()]);
  const libraries = Array.isArray(declared) ? declared.map(textOrEmpty).filter((name) => name !== "" && dependsOn(name)) : [];
  return { libraries, hosts: [...new Set(hosts)].sort() };
}

function hasTypeScriptParser() {
  try {
    loadTypeScriptParser();
    return true;
  } catch {
    return false;
  }
}

/** RULE: every file of a connector that this rule reads parses, and a connector that declares no model provider asks no model. `facts` are what the model providers name; the host's services are looked for without them too. */
export function connectorModelFindings(pkg, files, readText, facts = NO_MODEL_FACTS, ships) {
  if (kindOf(pkg) !== CONNECTOR_KIND) return [];
  const isProvider = declaresModelProvider(pkg);
  // First every file is parsed, also a provider's and also one that nothing imports: a string can write an address in more than one form, and a
  // file that does not parse is an error, never a pass. A connector's own run may have no TypeScript parser. No text search tells a load or an
  // address from a comment or a string, so then only a file that writes the id of a model service is parsed, and only where the id is refused.
  const canParse = hasTypeScriptParser();
  const mustParse = (text) => canParse || (!isProvider && MODEL_SERVICES.some((id) => text.includes(id)));
  const parsed = [];
  for (const rel of modelRuleFiles(pkg, files, ships)) {
    const text = readText(rel);
    if (mustParse(text)) parsed.push([rel, modelUses(rel, text)]);
  }
  // Only then the question who asks a model, from which a declared provider is exempt.
  if (isProvider) return [];
  const refused = (file, what, item, line) =>
    finding(MORE_ROLE_RULES.connectorModel, file, `this connector ${what}, with which a model is asked. Work that needs a model is done by an agent with a skill; only a connector that declares cinatra.llmProvider is the connection to one.`, item, line);
  const { libraries, hosts } = facts;
  const found = [];
  for (const field of MODEL_DEPENDENCY_FIELDS) {
    for (const name of isPlainObject(pkg[field]) ? Object.keys(pkg[field]) : []) {
      if (libraries.includes(name)) found.push(refused("package.json", `declares the library ${name} in ${field}`, `${field} ${name}`));
    }
  }
  for (const [rel, uses] of parsed) {
    // The first line that writes the host, in an address or as a string of its own.
    const hostLine = (host) => Math.min(uses.hosts.get(host) ?? Infinity, (host.includes(".") && !/^[\d.]+$/.test(host) && uses.texts.get(host)) || Infinity);
    // The first line that loads the library or one of its subpaths.
    // A loop, not a spread into Math.min: the package decides how many specifiers there are.
    const libraryLine = (name) => {
      let first = Infinity;
      for (const [spec, line] of uses.modules) if (line < first && (spec === name || spec.startsWith(`${name}/`))) first = line;
      return first;
    };
    const items = [
      ...libraries.map((name) => [`library ${name}`, libraryLine(name)]).filter(([, line]) => line !== Infinity),
      ...hosts.map((host) => [`host ${host}`, hostLine(host)]).filter(([, line]) => line !== Infinity),
      ...[...uses.services].map(([id, line]) => [`service ${id}`, line]),
    ];
    for (const [item, line] of items.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) found.push(refused(rel, `uses the ${item}`, item, line));
  }
  return found;
}

/** The rule over packages that stand together, `{ pkg, files, readText }` each: what the model providers among them name is refused in every other connector. */
export function connectorModelFindingsTogether(packages) {
  const facts = packages.map(({ pkg, files, readText }) => modelFactsOf(pkg, files, readText));
  const all = { libraries: [...new Set(facts.flatMap((f) => f.libraries))].sort(), hosts: [...new Set(facts.flatMap((f) => f.hosts))].sort() };
  return packages.flatMap(({ pkg, files, readText }) => connectorModelFindings(pkg, files, readText, all).map((f) => ({ ...f, package: pkg.name })));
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

/** The five rules, the two connector rules and the assistant rule over one package: its manifest, its regular files and their text. */
export function checkMoreRoleRules(pkg, files, readText, stepReading, modelFacts, modelShips) {
  return [...connectorSkillFindings(pkg, files), ...connectorModelFindings(pkg, files, readText, modelFacts, modelShips), ...extensionToolStepFindings(pkg, files, readText, stepReading), ...uiDependencyFindings(pkg, files), ...hitlDeclarationFindings(pkg, files), ...primitiveCopyFindings(pkg, files), ...screenFileFindings(pkg, files), ...assistantChatFindings(pkg, files, readText)];
}

// ---------------------------------------------------------------------------
// cinatra#8000: an extension of one assistant brings no chat function of its own.
//
// What is the same for every assistant (the waiting messages, the stop, the
// failure messages, the cards of a run) is built once, in core's chat. The rule
// was decided without a fault before it: no pinned package breaks it.
//
// WHICH PACKAGE: one whose manifest declares `cinatra.llmProvider` or
// `cinatra.widgetStream`, or whose cinatra/config.json has an `assistant` block.
// WHAT IT REFUSES: only what can carry a chat function, the three lists below.
// Everything else passes, so an assistant can be a mail or CRM connector too.
//   - `cinatra.requestedHostPorts` is the whole truth about ports: the host
//     throws on a port that is not requested.
//   - A capability id is read in ONE POSITION: the first argument of a call of
//     `registerProvider` on an object, `x.registerProvider(...)`, also with
//     `?.`. There it is read written whole; as a name of a `const` of the file
//     whose value is the text written whole; as such a `const` of another file of
//     the package, declared there with `export const` and imported by its name
//     (also under another name) over a relative path that names exactly one file of
//     the package (`onlyFileNamed`), read as Node reads it, or over the package's own
//     name, through the path `exports` gives it (`ownNamePath`); or as the SDK's constant
//     imported the same way from `@cinatra-ai/sdk-extensions` or a subpath of it.
//     Which declaration a name stands for is the parser's own scope reading of that
//     one file. The id, the name and the call are read through parentheses, type
//     assertions, `satisfies` and `!`. Any other form passes.
// WHICH FILES: every code file of the package, whoever loads it, but declaration
// files, `node_modules`, and what its name or folder marks as a test:
// `*.test.<ending>`, `*.spec.<ending>` and what lies under `__tests__/`, `tests/`
// or `test/`. These are left out as the place of a registration; a `const` that a
// read file imports from one of them is read. A code file that does not parse is an
// error.
// Limits: a role that needs the jobs or objects port (a CRM, say) is refused
// too, because no manifest field names such a role yet; another capability id
// passes, whatever its provider does; the id of a `registerAction` is not
// judged by its meaning; a package without one of the three marks is not an
// assistant here.
// Not read yet: an id behind a member, a `let` or `var`, a name taken out of a
// value or got by `require`, a `const` whose value is another name; a `const` of
// another file that is exported apart from its declaration, passed on by a file in
// between or taken as the default; an import over a name of the package's
// `imports`; a path that names no file exactly and can name two (`./ids` for `ids.ts`
// beside `ids.tsx`, `ids.json` or `ids/index.ts`), that names the folder itself or
// ends in a slash (`"."`, `"./"`, `"./ids/"`), that holds two slashes in a row, a
// space, a letter outside ASCII or a code of an address (`%20`), that leads to a
// folder with a `package.json` of its own, or that leaves the package and comes back
// by the name of its folder; an id put together from texts; arguments
// spread from a list, `registerProvider(...args)`; `registerProvider` in brackets or
// under another name;
// a test the package publishes; reading the capability instead of registering it.
// ---------------------------------------------------------------------------

export const ASSISTANT_RULES = Object.freeze({
  manifestField: "assistant.chat-manifest-field",
  port: "assistant.chat-port",
  provider: "assistant.chat-provider",
});

/** The host ports that can carry a chat function, each with the reason. */
export const ASSISTANT_REFUSED_PORTS = Object.freeze({
  db: "it can store a conversation",
  jobs: "it can queue the waiting messages",
  notifications: "it can bring failure messages of its own",
  objects: "it can store a conversation",
});

/** The capability ids that carry a chat function, each with the reason. */
export const ASSISTANT_REFUSED_PROVIDERS = Object.freeze({
  "chat-user-context": "it carries text into every conversation",
});

const VIEWS_REASON = "it draws a card into the chat";
const RENDERER_REASON = "it draws a step of a run";
const CHAT_IS_CORES = "What is the same for every assistant (waiting messages, stop, failure messages, cards of a run) is built once in core's chat; an extension brings none of its own.";

/** What marks the package as an assistant, or null. */
function assistantMarkOf(pkg, files, readText) {
  if (!isPlainObject(pkg?.cinatra)) return null;
  for (const key of ["llmProvider", "widgetStream"]) if (!absent(pkg.cinatra[key])) return `cinatra.${key}`;
  if (!files.includes("cinatra/config.json")) return null;
  try {
    return hasAssistantBlock(JSON.parse(readText("cinatra/config.json"))) ? "the assistant block of cinatra/config.json" : null;
  } catch (err) {
    // A config that does not parse is the finding of the config rules.
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

/** The SDK's constants that name a refused capability id. */
const ASSISTANT_SDK_ID_CONSTANTS = Object.freeze({ CHAT_USER_CONTEXT_CAPABILITY_ID: "chat-user-context" });

/**
 * The declaration a name of the parsed file `sf` stands for, by the parser's own
 * scope reading. The program takes that one file: no disk, no library, no other module.
 */
export function declarationReader(ts, sf) {
  const host = {
    getSourceFile: (name) => (name === sf.fileName ? sf : undefined),
    getDefaultLibFileName: () => "lib.d.ts",
    writeFile: () => {},
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => name === sf.fileName,
    readFile: () => undefined,
  };
  const options = { allowJs: true, noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.ESNext, moduleDetection: ts.ModuleDetectionKind.Force };
  const checker = ts.createProgram([sf.fileName], options, host).getTypeChecker();
  return (identifier) => {
    const symbol = checker.getSymbolAtLocation(identifier);
    // An import shares its name with a type or an interface of the file: the
    // value the code reads is the import's, wherever the type stands.
    return symbol?.valueDeclaration ?? symbol?.declarations?.find((node) => ts.isImportSpecifier(node)) ?? symbol?.declarations?.[0];
  };
}

/** The folder of the package in the address of a path. No real folder has this name. */
const PACKAGE_FOLDER = "/the-package-under-check/";

/**
 * The file of the package a relative import of the file `from` names, or null when it names none or can
 * name more than one. The path is read as an address, as Node reads it: a query or a fragment is no part
 * of the file's name. A file named with its ending is that file, also beside its source. Between two
 * others the rule does not choose, so the endings here are every one a bundler looks for, `.css` and
 * `.json` too.
 */
function onlyFileNamed(files, from, spec) {
  // What the import itself writes: a code, a space or a letter outside ASCII is not read.
  const [written] = spec.split(/[?#]/);
  if (!/^\.\.?\//.test(written) || /%|[^!-~]/.test(written)) return null;
  // The folders of `from` are names on a disk, so they are encoded for the address and decoded after it.
  const { pathname } = new URL(written, `file://${PACKAGE_FOLDER}${from.split("/").map(encodeURIComponent).join("/")}`);
  const address = decodeURIComponent(pathname);
  if (!address.startsWith(PACKAGE_FOLDER)) return null;
  const path = address.slice(PACKAGE_FOLDER.length);
  if (files.has(path)) return path;
  // `./x.js` names the source `./x.ts` or `./x.tsx` before the build.
  const built = /^(.*\.[mc]?)jsx?$/.exec(path);
  const sources = built ? [`${built[1]}ts`, `${built[1]}tsx`] : [];
  const endings = [...RUNTIME_EXTENSIONS, ".css", ".json"];
  const named = [...sources, ...endings.map((ext) => path + ext), ...endings.map((ext) => `${path}/index${ext}`), `${path}/package.json`].filter((p) => files.has(p));
  return named.length === 1 ? named[0] : null;
}

/** The registrations of a refused capability id in the code file `rel`, in the order of their lines: `{ id, line }` each. `readImported(spec)` gives another file of the package, `{ rel, text }`, or null. */
function refusedRegistrations(rel, text, readImported) {
  const ts = loadTypeScriptParser();
  // A name of the program's own, so that the parsed file and the program agree on it.
  // The ending in lower case, the one form the program takes.
  const sf = parseCodeFile(ts, `/checked${rel.slice(rel.lastIndexOf(".")).toLowerCase()}`, text, rel);
  const bare = (node) => unwrapped(ts, node);
  /** The text of a `const` declaration whose value is written whole, or null. */
  const constText = (declared) => {
    const written = ts.isIdentifier(declared.name) && (declared.parent.flags & ts.NodeFlags.Const) !== 0 ? bare(declared.initializer) : null;
    return written && ts.isStringLiteralLike(written) ? written.text : null;
  };
  /** The text of `export const <name>` of another file of the package, or null. */
  const importedText = (spec, name) => {
    const file = readImported(spec);
    if (file === null) return null;
    const exported = parseCodeFile(ts, file.rel, file.text, file.rel).statements.filter((s) => ts.isVariableStatement(s) && s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    const declared = exported.flatMap((s) => [...s.declarationList.declarations]).find((d) => ts.isIdentifier(d.name) && d.name.text === name);
    return declared ? constText(declared) : null;
  };
  let declarationOf;
  /** The id the argument stands for, or null where the rule cannot tell. */
  const idOf = (argument) => {
    const value = bare(argument);
    if (!value || ts.isStringLiteralLike(value)) return value?.text ?? null;
    if (!ts.isIdentifier(value)) return null;
    declarationOf ??= declarationReader(ts, sf);
    const declared = declarationOf(value);
    if (!declared) return null;
    if (ts.isVariableDeclaration(declared)) return constText(declared);
    const specifier = ts.isImportSpecifier(declared) ? declared.parent.parent.parent.moduleSpecifier : null;
    if (!specifier || !ts.isStringLiteralLike(specifier)) return null;
    const from = specifier.text;
    const imported = (declared.propertyName ?? declared.name).text;
    const sdk = from === "@cinatra-ai/sdk-extensions" || from.startsWith("@cinatra-ai/sdk-extensions/");
    if (sdk) return hasOwn(ASSISTANT_SDK_ID_CONSTANTS, imported) ? ASSISTANT_SDK_ID_CONSTANTS[imported] : null;
    return importedText(from, imported);
  };
  const found = [];
  const visit = (node) => {
    const callee = ts.isCallExpression(node) ? bare(node.expression) : null;
    if (callee && ts.isPropertyAccessExpression(callee) && callee.name.text === "registerProvider") {
      const id = idOf(node.arguments[0]);
      if (id !== null && hasOwn(ASSISTANT_REFUSED_PROVIDERS, id)) {
        found.push({ id, line: sf.getLineAndCharacterOfPosition(callee.name.getStart(sf)).line + 1 });
      }
    }
  };
  walkTree(ts, sf, visit);
  // A chain of calls is visited from its end.
  return found.sort((a, b) => a.line - b.line);
}

/** RULE: an assistant declares and requests nothing of the lists above, and registers no refused id in the one form. */
export function assistantChatFindings(pkg, files, readText) {
  const mark = assistantMarkOf(pkg, files, readText);
  if (mark === null) return [];
  const refused = (rule, file, what, reason, item, line) => finding(rule, file, `This package is an assistant (${mark}) and ${what}: ${reason}. ${CHAT_IS_CORES}`, item, line);
  const { requestedHostPorts: ports, views } = pkg.cinatra;
  const found = [];
  if (!absent(views)) found.push(refused(ASSISTANT_RULES.manifestField, "package.json", "declares cinatra.views", VIEWS_REASON, "cinatra.views"));
  for (const { entry } of rendererComponentEntries(pkg.cinatra).components ?? []) {
    found.push(refused(ASSISTANT_RULES.manifestField, "package.json", `brings the component of ${rendererItem(entry)}`, RENDERER_REASON, rendererItem(entry)));
  }
  for (const port of new Set(Array.isArray(ports) ? ports : [])) {
    if (hasOwn(ASSISTANT_REFUSED_PORTS, port)) found.push(refused(ASSISTANT_RULES.port, "package.json", `requests the host port ${port}`, ASSISTANT_REFUSED_PORTS[port], port));
  }
  const isTest = (rel) => isTestFile(rel) || /(?:^|\/)(?:tests?|__tests__)\//.test(rel);
  const read = files.filter((rel) => CODE_FILE_RE.test(rel) && !DECLARATION_FILE_RE.test(rel) && !isTest(rel));
  const all = new Set(files);
  for (const rel of [...new Set(read)].sort()) {
    const readImported = (spec) => {
      // The own name stands for the path `exports` gives it, looked up as a relative path of the package root.
      const own = ownNamePath(pkg, all, rel, spec, /\.cts$/i.test(rel) ? NODE_REQUIRE_CONDITIONS : NODE_IMPORT_CONDITIONS);
      const target = own === undefined ? onlyFileNamed(all, rel, spec) : own && onlyFileNamed(all, "package.json", `./${own}`);
      return target !== null && CODE_FILE_RE.test(target) ? { rel: target, text: readText(target) } : null;
    };
    const uses = new Map(refusedRegistrations(rel, readText(rel), readImported).reverse().map(({ id, line }) => [id, line]));
    for (const [id, line] of uses) found.push(refused(ASSISTANT_RULES.provider, rel, `registers the capability ${id} (line ${line})`, ASSISTANT_REFUSED_PROVIDERS[id], id, line));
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
  return [...moduleSpecifierLines(rel, text, label).keys()].sort();
}

/** The same specifiers, each with the first line that writes it. */
function moduleSpecifierLines(rel, text, label) {
  const ts = loadTypeScriptParser();
  const sf = parseCodeFile(ts, rel, text, label);
  const found = new Map();
  const take = (node) => {
    if (node && ts.isStringLiteralLike(node)) keepFirst(found, node.text, lineOf(sf, node));
  };
  const isRequire = (callee) =>
    (ts.isIdentifier(callee) && callee.text === "require") ||
    (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "module" && callee.name.text === "require");
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) take(node.moduleSpecifier);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) take(node.moduleReference.expression);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || isRequire(node.expression))) take(node.arguments[0]);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) take(node.argument.literal);
  };
  walkTree(ts, sf, visit);
  return found;
}

/**
 * The names of the rules the code `text` (the file `rel`) holds, read from its
 * syntax tree: the string value of a `rule` property (both values of a
 * condition), and the direct string values of `X_RULES = Object.freeze({ ... })`
 * in a variable declaration, assignment or class field.
 * A string elsewhere, a comment included, is no rule name. A file that does
 * not parse is a ScannerError.
 */
export function ruleNamesInCode(rel, text) {
  const ts = loadTypeScriptParser();
  const found = new Set();
  const take = (node) => {
    if (ts.isStringLiteralLike(node)) found.add(node.text);
    else if (ts.isParenthesizedExpression(node)) take(node.expression);
    else if (ts.isConditionalExpression(node)) {
      take(node.whenTrue);
      take(node.whenFalse);
    }
  };
  const isFreeze = (node) =>
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "Object" &&
    node.expression.name.text === "freeze";
  const takeMap = (name, value) => {
    if (!(ts.isIdentifier(name) || ts.isStringLiteralLike(name)) || !name.text.endsWith("_RULES")) return;
    if (!value || !isFreeze(value)) return;
    const [map] = value.arguments;
    if (!map || !ts.isObjectLiteralExpression(map)) return;
    for (const property of map.properties) {
      if (ts.isPropertyAssignment(property)) take(property.initializer);
    }
  };
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && node.name.text === "rule") take(node.initializer);
    if (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) takeMap(node.name, node.initializer);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      takeMap(ts.isPropertyAccessExpression(node.left) ? node.left.name : node.left, node.right);
    }
  };
  walkTree(ts, parseCodeFile(ts, rel, text, rel), visit);
  return found;
}

/**
 * RULE (cinatra#3968): a code file of an extension package of any kind does
 * not import the sharing panels under any of `specifiers`
 * (`SHARING_PANELS_SPECIFIERS`). `files` and `readText` as for
 * `uiImportFindings`. A file whose text holds none of the specifiers is not
 * parsed; one that holds one is parsed, and only a parsed specifier is a
 * finding, compared after `normalizedModuleSpecifier`. One finding per file
 * and specifier, its `file` `<path> -> <specifier>` (the specifier as written),
 * so each crossing has a key of its own in the known-findings list;
 * `sourceFile` is the path alone.
 */
export function sharingPanelsImportFindings(pkg, files, readText, specifiers) {
  if (!Array.isArray(specifiers) || specifiers.length === 0) return [];
  const wanted = new Set(specifiers);
  const found = [];
  for (const rel of files.filter(isUiImportFile).sort()) {
    const text = readText(rel);
    if (!specifiers.some((s) => text.includes(s))) continue;
    const lines = moduleSpecifierLines(rel, text, rel);
    for (const spec of [...lines.keys()].sort()) {
      if (!wanted.has(normalizedModuleSpecifier(spec))) continue;
      found.push({ ...finding(SHARING_PANELS_RULES.sharingPanelsImport, `${rel} -> ${spec}`, `a package of kind ${kindLabel(pkg)} imports the sharing panels ${JSON.stringify(spec)} (${rel}). The application draws a connector's Sharing tab; an extension package draws no Sharing page of its own.`, undefined, lines.get(spec)), sourceFile: rel });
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
//   - manifest.sdk-copy-in-package: the package brings no copy of a host peer.
//     `dependencies` names none (the package store refuses that,
//     `validateBundledDependencies` in src/lib/extension-package-store-core.ts),
//     and no shipped file lies in a `node_modules` folder of one. The install
//     check does not call this rule: the store has its own refusal.
// Stated limits: a `cinatra/project-template.json` is read by the install only;
// a specifier put together at run time is not seen.
// ---------------------------------------------------------------------------

export const MANIFEST_SHAPE_RULES = Object.freeze({
  dependencies: "manifest.dependencies-malformed",
  dependencyKindRetired: "manifest.dependency-kind-retired",
  requestedHostPorts: "manifest.requested-host-ports-unknown",
  serverEntry: "manifest.server-entry-unresolved",
  firstPartyDependency: "manifest.first-party-dependency",
  configSchema: "manifest.config-schema-invalid",
  artifactDescriptor: "manifest.artifact-descriptor-invalid",
  hostPeerValueImport: "imports.host-peer-value-import",
  sdkCopy: "manifest.sdk-copy-in-package",
});

const DEPENDENCY_EDGE_TYPES = Object.freeze(["runtime", "install-time", "peer"]);
const DEPENDENCY_REQUIREMENTS = Object.freeze(["required", "optional"]);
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
  if (dep.kind !== undefined && ![...KNOWN_KINDS, ...RETIRED_KINDS].includes(dep.kind)) problems.push(`kind, when present, must be one of ${KNOWN_KINDS.join(", ")}`);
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

/** RULE: `cinatra.dependencies`, when present, is an array of well-formed entries, each package once; an entry of a retired kind has a rule of its own. */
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
    return [
      ...(problems.length ? [found(`cinatra.dependencies[${i}] is malformed: ${problems.join("; ")}. An install refuses it.`)] : []),
      ...(RETIRED_KINDS.includes(dep?.kind) ? [retiredKindFinding(MANIFEST_SHAPE_RULES.dependencyKindRetired, `cinatra.dependencies[${i}] names the extension kind ${JSON.stringify(dep.kind)}`, `dependencies[${i}]`)] : []),
    ];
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

/** `cinatra.serverEntry` as the loader resolves it: `{ rel, written }` (a path of the package, and as the manifest writes it), `{ problem }`, or null without one. */
export function declaredServerEntry(pkg) {
  const entry = pkg.cinatra?.serverEntry;
  if (absent(entry)) return null;
  if (!nonEmptyStr(entry)) return { problem: "it must be a non-empty string" };
  const declared = isPlainObject(pkg.exports) && hasOwn(pkg.exports, entry);
  const target = declared ? loaderExportsTarget(pkg.exports, entry) : entry;
  if (target === null) return { problem: 'its exports key has no target the loader takes (a "./" path, or one under import, default or require)' };
  const rel = target.replace(/^\.\//, "");
  if (rel.startsWith("/") || rel.split(/[\\/]/).includes("..")) return { problem: `${JSON.stringify(target)} leaves the package` };
  return { rel: normalizePackagePath(rel), written: target };
}

/** A relative path without `.` and empty parts, `..` applied; null when it leaves the package. */
export function normalizePackagePath(path) {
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
// A list of a package's content goes in one item at a time: spread into a
// call's arguments, a very long one overflows the stack.
const appendAll = (into, items) => {
  for (const item of items) into.push(item);
};
const unknownKeys = (obj, allowed, at) => Object.keys(obj).filter((k) => !allowed.includes(k)).map((k) => `${at} has the unknown key ${JSON.stringify(k)}`);

/** The problems of a `cinatra.artifact` block; the rules of the install handler's descriptor schema. */
export function artifactDescriptorProblems(a) {
  if (!isPlainObject(a)) return ["it must be an object"];
  const problems = unknownKeys(a, ARTIFACT_DESCRIPTOR_KEYS, "the descriptor");
  if (!isPlainObject(a.accepts)) problems.push("accepts must be an object");
  else {
    appendAll(problems, unknownKeys(a.accepts, ARTIFACT_FORMS, "accepts"));
    if (!ARTIFACT_FORMS.some((form) => a.accepts[form] !== undefined)) problems.push(`accepts must name one of ${ARTIFACT_FORMS.join(", ")}`);
    for (const [form, list] of Object.entries(ARTIFACT_MIME_LIST)) {
      const value = a.accepts[form];
      if (value === undefined) continue;
      if (!isPlainObject(value) || !isStringList(value[list]) || value[list].length === 0) problems.push(`accepts.${form} must hold a non-empty list ${list}`);
      else appendAll(problems, unknownKeys(value, [list], `accepts.${form}`));
    }
    if (a.accepts.dashboard !== undefined && a.accepts.dashboard !== true) problems.push("accepts.dashboard must be true");
  }
  if (a.agentDependencies !== undefined && !isStringList(a.agentDependencies)) problems.push("agentDependencies must be a list of non-empty strings");
  if (a.satisfies !== undefined && !(isStringList(a.satisfies) && a.satisfies.every((name) => SCOPED_PACKAGE_NAME_RE.test(name)))) {
    problems.push("satisfies must be a list of package names such as @vendor/name");
  }
  if (a.templates !== undefined && !Array.isArray(a.templates)) problems.push("templates must be a list");
  for (const [i, t] of (Array.isArray(a.templates) ? a.templates : []).entries()) {
    const at = `templates[${i}]`;
    if (!isPlainObject(t)) {
      problems.push(`${at} must be an object`);
      continue;
    }
    appendAll(problems, unknownKeys(t, ARTIFACT_TEMPLATE_KEYS, at));
    for (const key of ["id", "mimeType", "path"]) if (!nonEmptyStr(t[key])) problems.push(`${at}.${key} must be a non-empty string`);
    if (!ARTIFACT_FORMS.includes(t.form)) problems.push(`${at}.form must be one of ${ARTIFACT_FORMS.join(", ")}`);
    if (t.default !== undefined && typeof t.default !== "boolean") problems.push(`${at}.default must be true or false`);
  }
  if (a.skills !== undefined) {
    if (!isPlainObject(a.skills)) problems.push("skills must be an object");
    else {
      appendAll(problems, unknownKeys(a.skills, ARTIFACT_SKILL_FACETS, "skills"));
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

/** A file of a copy of one of them, at any depth: the folder of the copy. */
const HOST_PEER_COPY_RE = new RegExp(`(?:^|/)node_modules/(?:${HOST_PEER_PACKAGES.join("|")})(?=/)`, "g");

/** RULE: the package brings no copy of a package the application provides. `shipped` are the files that ship in it. */
export function sdkCopyFindings(pkg, shipped, roleFiles = shipped) {
  const found = (file, detail, item) => finding(MANIFEST_SHAPE_RULES.sdkCopy, file, detail, item);
  const declared = HOST_PEER_PACKAGES.filter((name) => isPlainObject(pkg.dependencies) && hasOwn(pkg.dependencies, name));
  // The first file of each copy, by its folder.
  const copies = new Map();
  for (const rel of [...shipped].sort()) {
    for (const match of rel.matchAll(HOST_PEER_COPY_RE)) {
      const folder = rel.slice(0, match.index + match[0].length);
      if (!copies.has(folder)) copies.set(folder, rel);
    }
  }
  return [
    ...declared.map((name) => {
      const canMove = SDK_PACKAGE_NAMES.includes(name) &&
        !(UI_PACKAGES.includes(name) && isRolePack(kindOf(pkg), [...roleFiles].map((rel) => ({ rel }))));
      const action = canMove ? 'Move it to "peerDependencies"' : "Remove it";
      return found("package.json", `dependencies names ${name}, which the application provides. ${action}; an install refuses it here.`, name);
    }),
    ...[...copies].map(([folder, rel]) => found(rel, `The package brings its own copy of a package that the application provides. Leave the folder ${folder} out of the package.`, folder)),
  ];
}

/**
 * The specifiers `text` (the code file `rel`) loads at run time: an import or
 * re-export that is not type-only as a whole (`import { type X }` still loads
 * the module), `import x = require()`, `import()` and `require()`.
 * What stands around the name of an `import()` or `require()` (brackets, a type, `!`) is taken off.
 * Without `byRequire` only what is loaded as an import: neither `require()` in both its
 * forms, nor the static imports of a `.cts` file, which TypeScript builds into calls of it.
 */
export function runtimeModuleSpecifiers(rel, text, options) {
  return [...runtimeModuleLines(rel, text, options).keys()].sort();
}

/** The same specifiers, each with the first line that loads it. `loadedBy` is given the condition sets of each. */
function runtimeModuleLines(rel, text, { byRequire = true, loadedBy } = {}) {
  const ts = loadTypeScriptParser();
  const sf = parseCodeFile(ts, rel, text, rel);
  const found = new Map();
  // A static import of a .cts file is built to require().
  const declared = /\.cts$/i.test(rel) ? NODE_REQUIRE_CONDITIONS : NODE_IMPORT_CONDITIONS;
  const take = (written, conditions) => {
    const node = unwrapped(ts, written);
    if (!node || !ts.isStringLiteralLike(node)) return;
    keepFirst(found, node.text, lineOf(sf, node));
    loadedBy?.set(node.text, (loadedBy.get(node.text) ?? new Set()).add(conditions));
  };
  const staticallyRead = byRequire || !/\.cts$/i.test(rel);
  const isRequire = (callee) =>
    (ts.isIdentifier(callee) && callee.text === "require") ||
    (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "module" && callee.name.text === "require");
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      if (staticallyRead && !node.importClause?.isTypeOnly) take(node.moduleSpecifier, declared);
    } else if (ts.isExportDeclaration(node)) {
      if (staticallyRead && !node.isTypeOnly) take(node.moduleSpecifier, declared);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      if (byRequire && !node.isTypeOnly) take(node.moduleReference.expression, NODE_REQUIRE_CONDITIONS);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (byRequire && isRequire(node.expression)))) {
      take(node.arguments[0], node.expression.kind === ts.SyntaxKind.ImportKeyword ? NODE_IMPORT_CONDITIONS : NODE_REQUIRE_CONDITIONS);
    }
  };
  walkTree(ts, sf, visit);
  return found;
}

const RUNTIME_EXTENSIONS = Object.freeze([".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".jsx"]);

/** The first file that is tried for `path`, or null. With `anyCapitals` the ending of a built file counts in capitals too. */
function fileTried(files, path, { anyCapitals = false } = {}) {
  // A TypeScript source names the built file: `./x.js` is `./x.ts` or `./x.tsx` before the build.
  const built = anyCapitals ? path.replace(/\.[mc]?jsx?$/i, (ending) => ending.toLowerCase()) : path;
  const sources = /\.[mc]?jsx?$/.test(built) ? [built.replace(/js(x?)$/, "ts$1"), built.replace(/js$/, "tsx")] : [];
  return [path, ...sources, ...RUNTIME_EXTENSIONS.map((ext) => path + ext), ...RUNTIME_EXTENSIONS.map((ext) => `${path}/index${ext}`)].find((p) => files.has(p)) ?? null;
}

/**
 * The path in the package that the file `from` means by `spec`, the package's OWN name or a path below it:
 * what `exports` gives for it under `conditions`, as Node resolves it (cinatra#7704). Node knows the own
 * name only through `exports` of the package.json nearest to the file. Null where that gives none, undefined
 * where `spec` is not the own name. Each rule that follows a package's own files reads the path as it
 * reads a relative one.
 */
export function ownNamePath(pkg, files, from, spec, conditions = NODE_IMPORT_CONDITIONS) {
  const name = pkg?.name;
  if (!nonEmptyStr(name) || (spec !== name && !spec.startsWith(`${name}/`))) return undefined;
  const folders = from.split("/").slice(0, -1);
  if (folders.some((_, at) => files.has(`${folders.slice(0, at + 1).join("/")}/package.json`))) return null;
  const { exports } = pkg;
  if (exports === undefined || exports === null) return null;
  // A text, a list or a map of conditions stands for the root alone; a map with keys of both kinds gives nothing.
  const keys = isPlainObject(exports) ? Object.keys(exports) : [];
  const subpaths = keys.filter((key) => key.startsWith("."));
  if (subpaths.length > 0 && subpaths.length !== keys.length) return null;
  const { url } = nodePackageExportsResolve(subpaths.length > 0 ? exports : { ".": exports }, `.${spec.slice(name.length)}`, conditions);
  if (!url || /%2f|%5c/i.test(url.pathname)) return null;
  try {
    return normalizePackagePath(decodeURIComponent(url.pathname.slice("/package/".length)));
  } catch {
    return null; // a "%" that is no code of a character
  }
}

/** The files of the package a specifier of `from` loads: by a relative path, or by the own name under each of the condition sets `loadedBy`. */
function packageFilesOf(pkg, files, from, spec, loadedBy) {
  const paths = /^\.\.?\//.test(spec) ? [normalizePackagePath(`${from}/../${spec}`)] : [...loadedBy].map((conditions) => ownNamePath(pkg, files, from, spec, conditions) ?? null);
  return paths.filter((path) => path !== null).map((path) => fileTried(files, path)).filter((file) => file !== null);
}

/**
 * The path in the package that a file `from` imports by the relative name `spec`, or null. The name
 * is an address, as Node reads it. The path of a folder is "" or ends in "/".
 */
function importedPath(from, spec) {
  if (!/^\.\.?(\/|$)/.test(spec)) return null;
  // The folders of `from` are names on a disk, so they are encoded for the address.
  const address = new URL(spec, `file://${PACKAGE_FOLDER}${from.split("/").map(encodeURIComponent).join("/")}`).pathname;
  if (!address.startsWith(PACKAGE_FOLDER) || /%2f|%5c/i.test(address)) return null;
  try {
    return decodeURIComponent(address.slice(PACKAGE_FOLDER.length)).replace(/\/{2,}/g, "/").replace(/^\//, "");
  } catch {
    return null; // a "%" that is no code of a character
  }
}

/** The file that an imported `path` leads to, or null. `files` answers `has(path)`; `options` as in `fileTried`. */
export function importedFile(files, path, options) {
  // A folder is asked for its index file, and no file beside the folder.
  if (path === "" || path.endsWith("/")) return RUNTIME_EXTENSIONS.map((ext) => `${path}index${ext}`).find((p) => files.has(p)) ?? null;
  return fileTried(files, path, options);
}

/**
 * What the files `start` import by a relative name or by the own name of the package `pkg`, whose files are
 * `files`, followed through the package's own code files: each `spec` of a file `rel`, and the `path` in the
 * package it names. `filesAt(path)` gives the files that are read there. Each file stands under the name `as`
 * that it should have: its own imports are looked up from that name.
 * No file below node_modules is read. `require()` is not read.
 */
export function* serverEntryImports(start, filesAt, readText, { pkg, files } = {}) {
  const queue = new Map();
  const follow = (files) => {
    for (const { rel, as } of files) if (CODE_FILE_RE.test(rel) && !rel.split("/").includes("node_modules")) queue.set(JSON.stringify([rel, as]), { rel, as });
  };
  follow(start);
  for (const { rel, as } of queue.values()) {
    for (const spec of runtimeModuleSpecifiers(rel, readText(rel), { byRequire: false })) {
      const path = ownNamePath(pkg, files, as, spec) ?? importedPath(as, spec);
      if (path === null) continue;
      yield { rel, spec, path };
      follow(filesAt(path));
    }
  }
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
    const loadedBy = new Map();
    const lines = runtimeModuleLines(rel, readText(rel), { loadedBy });
    for (const spec of [...lines.keys()].sort()) {
      if (HOST_PEER_PACKAGES.some((p) => spec === p || spec.startsWith(`${p}/`))) {
        found.push(finding(MANIFEST_SHAPE_RULES.hostPeerValueImport, rel, `${rel} loads ${spec} at run time, from the server entry. The host keeps this package to itself: import types only ("import type"), and take values from the register context.`, spec, lines.get(spec)));
      }
      for (const next of packageFilesOf(pkg, all, rel, spec, loadedBy.get(spec))) if (!queue.includes(next)) queue.push(next);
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
const CLAIM_ENTRY_KEYS = new Set(["type", "claim", "coreRecord", "dispositions", "schema"]);
// Mirrors CORE_RECORD_KINDS (claims.ts, cinatra#8061).
export const CORE_RECORD_KINDS = Object.freeze(["dashboard"]);

// The published fields of a type (cinatra#6401). Mirrors, value-identical,
// CLAIM_PUBLISHED_FIELDS_KEYWORD, PUBLISHED_FIELD_KINDS, PUBLISHED_FIELDS_MAX,
// PUBLISHED_FIELD_NAME_RE, CORE_ARTIFACT_DATA_KEYS,
// publishedFieldDeclarationProblem and parseClaimPublishedFields (claims.ts).
export const CLAIM_PUBLISHED_FIELDS_KEYWORD = "x-cinatra-published";
const PUBLISHED_FIELD_KINDS = ["text", "address"];
const PUBLISHED_FIELDS_MAX = 16;
const PUBLISHED_FIELD_NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
export const CORE_ARTIFACT_DATA_KEYS = Object.freeze([
  "artifactType",
  "latestRepresentationRevisionId",
  "latestDigest",
  "mime",
  "size",
  "originKind",
  "viewerHint",
  "title",
  "excerpt",
  "connectorRef",
]);

function publishedFieldDeclarationProblem(field, kind) {
  if (typeof field !== "string" || !PUBLISHED_FIELD_NAME_RE.test(field)) {
    return "must be letters and digits, start with a letter, and be at most 64 characters";
  }
  if (CORE_ARTIFACT_DATA_KEYS.includes(field)) return "is a key core writes on every artifact row";
  if (field in Object.prototype) return "is a property of every object";
  if (!PUBLISHED_FIELD_KINDS.includes(kind)) return `must have the kind ${PUBLISHED_FIELD_KINDS.join(" or ")}`;
  return null;
}

/**
 * The problems of a claim schema's published fields declaration; empty when the
 * schema declares none or declares them within the bound.
 * @param {Record<string, unknown>} schema
 * @returns {string[]}
 */
export function publishedFieldsDeclarationProblems(schema) {
  const k = CLAIM_PUBLISHED_FIELDS_KEYWORD;
  if (!isPlainObject(schema) || !Object.hasOwn(schema, k)) return [];
  const declared = schema[k];
  if (!isPlainObject(declared) || Object.keys(declared).length === 0) {
    return [`${k} must be an object that maps one or more field names to a kind`];
  }
  const names = Object.keys(declared);
  const problems = [];
  if (names.length > PUBLISHED_FIELDS_MAX) {
    problems.push(`${k} declares ${names.length} fields; at most ${PUBLISHED_FIELDS_MAX} are allowed`);
  }
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  for (const field of names) {
    const problem = publishedFieldDeclarationProblem(field, declared[field]);
    if (problem !== null) {
      problems.push(`${k} field '${field}' ${problem}`);
      continue;
    }
    const property = Object.hasOwn(properties, field) ? properties[field] : undefined;
    if (!isPlainObject(property) || property.type !== "string") {
      problems.push(`${k} field '${field}' must be a property of the schema with "type": "string"`);
    }
  }
  return problems;
}

// The record address of a type (cinatra#3092). Mirrors, value-identical,
// CLAIM_RECORD_ADDRESS_KEYWORD, RECORD_ADDRESS_PATH_MAX_KEYS,
// recordAddressPathKeys and parseClaimRecordAddress (claims.ts).
export const CLAIM_RECORD_ADDRESS_KEYWORD = "x-cinatra-record-address";
const RECORD_ADDRESS_PATH_MAX_KEYS = 3;

/**
 * The problem of a claim schema's record address declaration, or null when the
 * schema declares none or declares one within the bound.
 * @param {Record<string, unknown>} schema
 * @returns {string | null}
 */
export function recordAddressDeclarationProblem(schema) {
  if (!isPlainObject(schema) || !Object.hasOwn(schema, CLAIM_RECORD_ADDRESS_KEYWORD)) return null;
  const declared = schema[CLAIM_RECORD_ADDRESS_KEYWORD];
  const keys = typeof declared === "string" ? declared.split(".") : [];
  const valid =
    keys.length > 0 &&
    keys.length <= RECORD_ADDRESS_PATH_MAX_KEYS &&
    keys.every((key) => PUBLISHED_FIELD_NAME_RE.test(key) && !(key in Object.prototype));
  return valid
    ? null
    : `${CLAIM_RECORD_ADDRESS_KEYWORD} must be one string: a dotted path of at most ` +
        `${RECORD_ADDRESS_PATH_MAX_KEYS} plain keys (letters and digits, starting with a letter)`;
}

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
  const p = (msg) => `${textOrEmpty(packageName)}: ${msg}`;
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
    if (entry.coreRecord !== undefined) {
      if (!CORE_RECORD_KINDS.includes(entry.coreRecord)) {
        errors.push(p(`objectTypes claim '${entry.type}': coreRecord names ${JSON.stringify(entry.coreRecord)}, which is no record kind of this Cinatra version (known: ${CORE_RECORD_KINDS.join(", ")})`));
      }
      if (claimedTypeRegisteringPackage(entry.type) !== packageName) {
        errors.push(p(`objectTypes claim '${entry.type}': coreRecord may only be declared on a type this package owns`));
      }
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
      } else {
        // The published fields (cinatra#6401) and the record address
        // (cinatra#3092) of a type: declared only on a type this package owns,
        // within the bounds of the canonical parses in claims.ts.
        for (const keyword of [CLAIM_PUBLISHED_FIELDS_KEYWORD, CLAIM_RECORD_ADDRESS_KEYWORD]) {
          if (Object.hasOwn(entry.schema, keyword) && claimedTypeRegisteringPackage(entry.type) !== packageName) {
            errors.push(
              p(`objectTypes claim '${entry.type}': ${keyword} may only be declared on a type this package owns`),
            );
          }
        }
        for (const problem of publishedFieldsDeclarationProblems(entry.schema)) {
          errors.push(p(`objectTypes claim '${entry.type}': ${problem}`));
        }
        const addressProblem = recordAddressDeclarationProblem(entry.schema);
        if (addressProblem !== null) errors.push(p(`objectTypes claim '${entry.type}': ${addressProblem}`));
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

// ---------------------------------------------------------------------------
// The manifest rules (cinatra#5421): moved here unchanged from
// scripts/extensions/conformance-gate.mjs, so the conformance check
// (`runConformanceGate`) and the install road
// (src/lib/extension-kind-role-install-gate.ts) run the same code. The rule
// ids and their texts are those of the check. `rules` is the object
// `loadLiveRules` returns (the install road builds it from the same SDK
// constants, see that file).
// ---------------------------------------------------------------------------

/** The file extensions of source code, as the check reads them. */
export const SOURCE_EXTENSIONS = Object.freeze([".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".jsx"]);

/**
 * The file of a package path given without its extension: the path itself, the
 * path with a source extension, or its `index` file. Null when there is none.
 */
export function candidateFile(tree, relNoExt) {
  const candidates = [relNoExt, ...SOURCE_EXTENSIONS.map((ext) => `${relNoExt}${ext}`), ...SOURCE_EXTENSIONS.map((ext) => `${relNoExt}/index${ext}`)];
  return candidates.find((c) => tree.isFile(c)) ?? null;
}

// The published-package scope: package.json's own `files` allowlist (npm's
// authoritative "what ships" declaration), or a sane default when absent.
// This is the boundary EVERY check below runs against — a repo's dev-only
// tooling (eslint.config.mjs, tools/, a root vitest config) is real content
// but outside the extension→host boundary #979 polices; the actual shipped
// runtime tree is what the manifest generator, the install pipeline, and
// npm's own `pack` all agree on.
export const DEFAULT_SCOPE_DIRS = ["src", "cinatra"];

export function isInScope(relPath, filesField) {
  const entries = (Array.isArray(filesField) && filesField.length > 0 ? filesField : DEFAULT_SCOPE_DIRS).map(textOrEmpty);
  // npm's `files` glob entries tolerate a trailing slash on a directory
  // entry ("src/__tests__/" === "src/__tests__") — strip it before matching,
  // or a trailing-slash negation silently fails to exclude anything (found
  // live on drupal-mcp-connector/wordpress-mcp-connector's "!src/__tests__/"
  // during this checker's own fleet spot-check).
  const norm = withoutTrailingSlashes;
  const positive = entries.filter((e) => !e.startsWith("!")).map(norm);
  const negative = entries.filter((e) => e.startsWith("!")).map((e) => norm(e.slice(1)));
  const matches = (pattern) => relPath === pattern || relPath.startsWith(`${pattern}/`);
  if (!positive.some(matches)) return false;
  if (negative.some(matches)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// 2. Manifest, per kind.
// ---------------------------------------------------------------------------

// `options.unusedRules`: the rule ids whose findings the caller drops (the
// install road's list of rules not judged at install). A step that serves only
// such rules is not run; every other finding is the same as without the option.
/** @param {{ unusedRules?: ReadonlySet<string> }} [options] */
export function checkManifest(tree, pkg, rules, options = {}) {
  const findings = [];
  const cinatra = pkg.cinatra;
  if (!isPlainObject(cinatra)) {
    findings.push({ rule: "manifest.missing", file: "package.json", detail: "no cinatra manifest block." });
    return findings;
  }
  const kind = cinatra.kind;

  // sdkAbiRange: any kind that DECLARES one must have it parse under the
  // supported forms register.ts's rangeBounds() accepts — a MIRROR (not an
  // import: register.ts's parser is a TS function, not a data literal, so it
  // cannot be regex-derived the way the Set/array constants above are) of
  // `packages/sdk-extensions/src/register.ts` rangeBounds(). Drift here can
  // only produce a false CI signal, never a security gap — register.ts
  // itself stays the fail-closed install-time authority regardless.
  if (typeof cinatra.sdkAbiRange === "string" && cinatra.sdkAbiRange.trim() !== "" && cinatra.sdkAbiRange.trim() !== "*") {
    const RANGE_RE = /^(\^|~|>=|=)?\s*\d+(\.(\d+|[xX*]))?(\.(\d+|[xX*]))?$/;
    if (!RANGE_RE.test(cinatra.sdkAbiRange.trim())) {
      findings.push({
        rule: "manifest.sdk-abi-range-malformed",
        file: "package.json",
        detail: `cinatra.sdkAbiRange "${cinatra.sdkAbiRange}" does not parse under a supported range form (bare/^/~/>= + major[.minor[.patch]]) — this fails CLOSED at install, not just here.`,
      });
    }
  }

  // cinatra#7023: no statement, an empty one, `*` and a value that is no text let
  // the package run on every host (`isSdkAbiRangeSatisfied`; the loader reads
  // only a text), so nobody learns that a new major version of the SDK breaks
  // it. A warning until core's pins of the author agent and of the chat
  // assistant's skill state it (cinatra#6409, cinatra#7019).
  const range = cinatra.sdkAbiRange;
  if (["agent", "connector", "skill"].includes(kind) && (typeof range !== "string" || ["", "*"].includes(range.trim()))) {
    const major = rules.sdkAbiVersion.split(".")[0];
    findings.push({
      rule: "manifest.sdk-abi-range-missing",
      file: "package.json",
      severity: "advisory",
      detail: `the ${kind} does not state the version of the SDK it works with: cinatra.sdkAbiRange is ${range === undefined ? "missing" : JSON.stringify(range)}, so every version takes it. Write "sdkAbiRange": "^${major}" into the cinatra block, the major version of the present SDK.`,
    });
  }

  if (kind === "artifact") {
    const extraneous = Object.keys(cinatra).filter((k) => !rules.artifactAllowedCinatraKeys.has(k));
    if (extraneous.length > 0) {
      findings.push({
        rule: "manifest.artifact-extraneous-keys",
        file: "package.json",
        detail: `artifact extensions may only declare cinatra.{${[...rules.artifactAllowedCinatraKeys].join(",")}}; unexpected key(s): ${extraneous.join(", ")}.`,
      });
    }
    // #979 addendum: absent sdkAbiRange is unpinned→allowed everywhere EXCEPT
    // for the artifact kind, which must not declare it at all (mirrors
    // ARTIFACT_ALLOWED_CINATRA_KEYS — sdkAbiRange isn't even in that set, so
    // this is really the same rule, called out because the #978 fleet audit
    // got exactly this wrong).
    if ("sdkAbiRange" in cinatra) {
      findings.push({
        rule: "manifest.artifact-sdk-abi-range-present",
        file: "package.json",
        detail: "artifact-kind extensions must not declare cinatra.sdkAbiRange (metadata-only kind; absent is the only conformant state).",
      });
    }
    // cinatra.artifact.ui (cinatra#1621): the versioned renderer block. NESTED
    // (cinatra.artifact.ui.sdkAbiRange), so it is NOT the top-level
    // artifact-sdkAbiRange ban above — that stays. Derived, fail-closed checks.
    appendAll(findings, checkArtifactUi(tree, pkg, rules));
  } else if (kind === "connector") {
    appendAll(findings, checkConnectorAccessConfig(tree, rules));
    appendAll(findings, checkWebhooksDeclaration(pkg));
    // The fields a connector declares about its tools and its connection
    // (cinatra#5317): the one rule the manifest generator and the install road
    // use, with the same sentence.
    for (const detail of connectorConnectionProblems(connectorConnectionDeclarationOf(kind, cinatra), pkg.name)) {
      findings.push({ rule: "manifest.connector-connection-fields", file: "package.json", detail });
    }
    // cinatra#3821 class 4: a connector declares no produced type, claims no
    // artifact type and registers no artifact display.
    appendAll(findings, checkConnectorManifestBorder(tree, pkg, rules));
    if (cinatra.uiSurface != null && !("settingsOwner" in cinatra)) {
      findings.push({
        rule: "manifest.connector-settings-owner-advisory",
        file: "package.json",
        severity: "advisory",
        detail: 'A connector with a setup page should declare who owns its settings in cinatra.settingsOwner. Use "person", "organization" or "installation", or a list of at least two different values when each row states its owner.',
      });
    }
  } else if (isAgentManifest(pkg)) {
    appendAll(findings, checkAgentManifest(tree, pkg));
    appendAll(findings, checkWrittenLlmRequirements(cinatra, rules));
  }
  // kind === "workflow" | "skill": metadata-only, no rule (#979 addendum).

  // The context slots of a flow file (cinatra#7743): whatever the kind, because
  // the flow loader and the install gate go by the file as well.
  appendAll(findings, checkContextSlots(tree, pkg));

  // cinatra.views chat renderable-view providers (cinatra#1626, S9): CROSS-KIND
  // (the carrier kinds are extendable), so this runs regardless of kind —
  // fail-closed on a malformed block, exactly as the host path degrades it.
  appendAll(findings, checkChatViews(tree, pkg, rules));

  // cinatra.llmProvider LLM-provider declaration (cinatra#1712, S1 AC1):
  // OPTIONAL (no connector declares it yet — AC6 is a later cross-repo wave),
  // so an absent block yields zero findings; a present block validates
  // fail-closed against the leaf. Cross-kind for the same reason checkChatViews
  // is (the carrier is a connector, but running it regardless is strictly safe).
  appendAll(findings, checkLlmProvider(pkg, rules));

  // cinatra.logo self-declared card glyph (cinatra#2469): CROSS-KIND by the
  // maintainer decision "every extension kind must be able to self-define
  // cinatra.logo". Absent → zero findings (the documented default); declared →
  // fail-closed, including the PACKAGING check that no other layer can make.
  appendAll(findings, checkDeclaredLogo(tree, pkg, options));

  return findings;
}

// ---------------------------------------------------------------------------
// cinatra.logo — the self-declared card glyph (cinatra#2469, follow-up to
// #1482/#2467).
//
// SCOPE, stated precisely (codex round-8): this gate polices the DECLARATION and
// its PACKAGING. For the declaration it mirrors `resolveDeclaredLogo`'s rules
// rule-for-rule — trimmed `.svg` suffix test, RAW path resolution, lexical AND
// realpath containment — because an extension repo's own CI runs this checker
// with no host generator to lean on and must reach the same verdict on the same
// manifest.
//
// A file that the host does not show refuses the package. Whether the host shows it is asked
// of the function that its picture goes through, `logoProblem` (./logo-content.mjs). A logo
// holds less than an SVG may, so a valid SVG can be refused; the sentence says what is wrong.
//
// The `files`-scope check has NO counterpart anywhere else, and it is the one
// this gate uniquely can make (codex round-7). A package with
// `files: ["src","cinatra"]` that declares `cinatra.logo: "./logo.svg"` is
// perfectly resolvable ON DISK — the generator is happy, the file exists — but
// `npm pack` obeys `files`, so the published tarball carries the POINTER and not
// the ASSET. Every consumer then resolves nothing and silently falls back to the
// generic kind emblem: the dangling-logo state, arriving through packaging
// rather than through a bad path. Mirrors the existing
// `manifest.artifact-ui-entry-out-of-scope` / `manifest.chat-views-entry-out-of-scope`
// rules, which police exactly this boundary for their own declared entries.
// ---------------------------------------------------------------------------
/** @param {{ unusedRules?: ReadonlySet<string> }} [options] */
export function checkDeclaredLogo(tree, pkg, { unusedRules } = {}) {
  const findings = [];
  const file = "package.json";
  const raw = pkg?.cinatra?.logo;
  // ABSENT (missing or explicit null) is the documented default — byte-mirroring
  // resolveDeclaredLogo, which returns no error for exactly those two.
  if (raw === undefined || raw === null) return findings;

  if (typeof raw !== "string" || raw.trim().length === 0) {
    findings.push({
      rule: "manifest.logo-malformed",
      file,
      detail: `cinatra.logo must be a non-empty package-relative ".svg" path (got ${
        typeof raw === "string" ? "an empty/blank string" : typeof raw
      }).`,
    });
    return findings;
  }
  // Suffix tested on the TRIMMED value, path resolved RAW — the split
  // resolveDeclaredLogo documents explicitly (trimming before resolve would
  // silently START resolving `" ./logo.svg "`, which must stay a failure).
  if (!raw.trim().toLowerCase().endsWith(".svg")) {
    findings.push({
      rule: "manifest.logo-not-svg",
      file,
      detail: `cinatra.logo "${raw}" is not a ".svg" path — the host inlines a sanitized SVG, no other format is read.`,
    });
    return findings;
  }

  // The tree reads the path as the product resolves it: `rel` is the
  // package-relative POSIX path, with no leading "./" (the form npm reports).
  const { inside, rel } = tree.locate(raw);
  if (!inside) {
    findings.push({
      rule: "manifest.logo-escapes-package",
      file,
      detail: `cinatra.logo "${raw}" escapes the package directory.`,
    });
    return findings;
  }

  if (!tree.isFile(rel)) {
    findings.push({
      rule: "manifest.logo-unresolved",
      file,
      detail: `cinatra.logo "${raw}" does not resolve to a readable file inside the package.`,
    });
    return findings;
  }
  // Realpath containment — a file read FOLLOWS symlinks, so the lexical check
  // above cannot see a symlinked PARENT directory pointing out of the package.
  // resolveDeclaredLogo performs the same second pass.
  try {
    if (tree.leavesThroughLink(rel)) {
      findings.push({
        rule: "manifest.logo-escapes-package",
        file,
        detail: `cinatra.logo "${raw}" resolves (through a symlink) outside the package directory.`,
      });
      return findings;
    }
  } catch {
    findings.push({
      rule: "manifest.logo-unresolved",
      file,
      detail: `cinatra.logo "${raw}" does not resolve to a readable file inside the package.`,
    });
    return findings;
  }

  // The size is asked first: a package is untrusted, so an oversize file is never read.
  if (tree.size(rel) > MAX_LOGO_BYTES) {
    findings.push({
      rule: "manifest.logo-too-large",
      file: rel,
      detail: `The file that cinatra.logo names is larger than ${MAX_LOGO_BYTES} bytes, so the application does not read it. Export the logo again as a smaller SVG.`,
    });
  } else {
    const problem = logoProblem(tree.readBytes(rel));
    if (problem !== null) findings.push({
      rule: "manifest.logo-not-shown",
      file: rel,
      detail: `The application does not show the file that cinatra.logo names. ${problem} The application shows ${LOGO_FORM}. Export the logo again as a plain SVG with shapes and gradients only.`,
    });
  }

  // SHIPMENT — proved against npm's OWN packlist, not a `files` heuristic
  // (codex round-8). `isInScope` models only the `files` array; npm additionally
  // applies root AND NESTED `.npmignore` files, its built-in ignores, and full
  // glob semantics. `files:["assets"]` + `assets/.npmignore` containing `*.svg`
  // passes the heuristic and ships NO logo — the dangling state, straight
  // through the release path. The heuristic survives only as a FLOOR for the
  // case where the dry run could not be performed at all (reported separately
  // and once, by `checkPacklist`), so an infra failure degrades to the weaker
  // check instead of to a silent pass. A caller that drops this rule's finding
  // does not start the dry run for it.
  if (unusedRules?.has("manifest.logo-out-of-scope")) return findings;
  const { files: packed } = tree.packedFiles();
  const ships = packed === null ? isInScope(rel, pkg.files) : packed.includes(rel);
  if (!ships) {
    findings.push({
      rule: "manifest.logo-out-of-scope",
      file,
      detail:
        `cinatra.logo "${raw}" resolves on disk but does NOT ship in the published package` +
        `${packed === null ? ' (per the "files" allowlist; `npm pack --dry-run` was unavailable)' : ` (per ${tree.shippedBy})`}` +
        ` — every consumer would install the declaration WITHOUT the asset and fall back to the generic kind ` +
        `emblem. Add "${rel}" to package.json "files" and make sure no .npmignore excludes it.`,
    });
  }
  return findings;
}

// cinatra#1621 — the versioned `cinatra.artifact.ui` renderer block, FAIL-CLOSED
// at the publish/conformance gate (the boot path degrades-with-diagnostic on the
// SAME shape). Every rule DERIVES from the live leaf source (the slot enum, the
// ui ABI version, the generated sdkAbiRange — loaded in `loadLiveRules`), never
// a re-listed literal. Mirrors the leaf's `parseArtifactUi`/`isContainedEntryPath`
// as regex/JS (the checker runs on bare `node`, no TS toolchain).
const ARTIFACT_UI_ALLOWED_KEYS = new Set(["abiVersion", "sdkAbiRange", "renderers", "registryItems"]);
const ARTIFACT_UI_RENDERER_ALLOWED_KEYS = new Set(["entry", "propsApiVersion", "representations"]);
// cinatra#1623 (S5): the presentational-only registryItems DECLARATION keys.
const ARTIFACT_UI_REGISTRY_ITEM_ALLOWED_KEYS = new Set(["name", "entry", "type", "description"]);
// Mirror of REGISTRY_COMPONENT_NAME_RE (leaf artifact-contract.ts) — a one-line
// grammar hand-mirrored as JS (like `isUiEntryContained` mirrors the leaf's
// `isContainedEntryPath`). Drift here can only produce a false CI signal, never
// a security gap; the leaf schema stays the runtime authority.
const REGISTRY_COMPONENT_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// cinatra.views (cinatra#1626, S9): the closed v1 entry keys + the viewType
// grammar, hand-mirrored from the leaf `chat-views-contract.ts` (its
// `chatViewEntrySchema`/`CHAT_VIEW_TYPE_RE`) — the checker runs on bare `node`,
// no TS toolchain. The `abiVersion` literal is DERIVED (loadLiveRules), never
// re-listed. Drift here can only produce a false CI signal, never a security
// gap; the leaf schema stays the runtime authority.
const CHAT_VIEW_ENTRY_ALLOWED_KEYS = new Set(["viewType", "entry", "propsApiVersion"]);
const CHAT_VIEW_TYPE_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;

// cinatra.llmProvider (cinatra#1712, epic #1711 S1 AC1): the closed object-key
// sets at each strict level, hand-mirrored from the leaf `llm-provider-contract.ts`
// (its `LlmProvider*Schema` `.strict()` shapes) — the checker runs on bare
// `node`, no TS toolchain. The abiVersion literal + the provider / capability /
// native_mcp-status / approval VOCABULARIES are DERIVED (loadLiveRules), never
// re-listed. Drift in these structural key sets can only produce a false CI
// signal, never a security gap; the leaf schema stays the runtime authority.
// ABI v2 (cinatra#2093, epic #2086 S6) adds the two setup-time provider-choice
// flags. Kept as a hand-mirror of the leaf's `.strict()` key set, exactly like
// the nested key sets below — only the DATA literals (abi version + the four
// vocabularies) are derived.
const LLM_PROVIDER_ALLOWED_KEYS = new Set([
  "abiVersion",
  "provider",
  "capabilities",
  "models",
  "defaultCapable",
  "wizardEligible",
  // Optional (cinatra#5112): its value is checked against the derived names.
  "skillDeliveryTransport",
]);
const LLM_PROVIDER_NATIVE_MCP_ALLOWED_KEYS = new Set(["status", "transports", "approval"]);
const LLM_PROVIDER_MODELS_ALLOWED_KEYS = new Set(["default", "allowed"]);

/** Whether a display entry of the manifest is a path below the package folder, written from "./" on. */
export function isUiEntryContained(entry) {
  if (typeof entry !== "string" || entry.length === 0) return false;
  if (!entry.startsWith("./")) return false;
  if (entry.includes("\\")) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(entry)) return false; // protocol / URL
  const segments = entry.slice(2).split("/");
  return !segments.some((s) => s === "" || s === "." || s === "..");
}

function checkArtifactUi(tree, pkg, rules) {
  const findings = [];
  const file = "package.json";
  const artifact = pkg?.cinatra?.artifact;
  const ui = artifact && typeof artifact === "object" ? artifact.ui : undefined;
  if (ui === undefined) return findings; // ui is optional
  if (typeof ui !== "object" || ui === null || Array.isArray(ui)) {
    findings.push({
      rule: "manifest.artifact-ui-shape",
      file,
      detail: "cinatra.artifact.ui must be an object ({ abiVersion, sdkAbiRange, renderers }).",
    });
    return findings;
  }
  // Reject extra TOP-LEVEL ui keys, matching the leaf schema's `.strict()` (so
  // the gate is never LOOSER than the boot/handler verdict).
  const extraUiKeys = Object.keys(ui).filter((k) => !ARTIFACT_UI_ALLOWED_KEYS.has(k));
  if (extraUiKeys.length > 0) {
    findings.push({
      rule: "manifest.artifact-ui-extraneous-key",
      file,
      detail: `cinatra.artifact.ui may only declare { abiVersion, sdkAbiRange, renderers }; unexpected key(s): ${extraUiKeys.join(", ")}.`,
    });
  }
  if (ui.abiVersion !== rules.artifactUiAbiVersion) {
    findings.push({
      rule: "manifest.artifact-ui-abi-version",
      file,
      detail: `cinatra.artifact.ui.abiVersion must be exactly ${rules.artifactUiAbiVersion} (got ${JSON.stringify(ui.abiVersion)}).`,
    });
  }
  // cinatra#5131: the host only checks that the declared range ADMITS the
  // present SDK ABI (`isSdkAbiRangeSatisfied`), so a minor step of the ABI must
  // not turn every package into a finding. Same semantics as the host; a
  // missing / empty / non-string value is a finding too (schema: min(1)).
  const declaredRange = ui.sdkAbiRange;
  if (
    typeof declaredRange !== "string" ||
    declaredRange.trim() === "" ||
    !isSdkAbiRangeAdmitted(rules.sdkAbiVersion, declaredRange)
  ) {
    findings.push({
      rule: "manifest.artifact-ui-sdk-abi-range",
      file,
      detail: `cinatra.artifact.ui.sdkAbiRange ${JSON.stringify(declaredRange)} does not admit the SDK ABI ${rules.sdkAbiVersion} (a missing value, a range form the host does not accept, or a range that excludes this ABI; for example "${rules.artifactUiSdkAbiRange}").`,
    });
  }
  const renderers = ui.renderers;
  const registryItems = ui.registryItems;
  // cinatra#1623 (S5): `renderers` is now OPTIONAL — a ui block may declare
  // renderers, registryItems, or both, but at least one non-empty (mirrors the
  // leaf's at-least-one-of refinement).
  if (renderers === undefined && registryItems === undefined) {
    findings.push({
      rule: "manifest.artifact-ui-empty",
      file,
      detail: `cinatra.artifact.ui must declare at least one of \`renderers\` (a non-empty v1 slot map over {${[...rules.artifactUiSlots].join(", ")}}) or \`registryItems\` (a non-empty list).`,
    });
    return findings;
  }
  const renderersIsValidMap =
    renderers !== undefined &&
    typeof renderers === "object" &&
    renderers !== null &&
    !Array.isArray(renderers) &&
    Object.keys(renderers).length > 0;
  if (renderers !== undefined && !renderersIsValidMap) {
    findings.push({
      rule: "manifest.artifact-ui-renderers-empty",
      file,
      detail: `cinatra.artifact.ui.renderers, when present, must be a NON-EMPTY partial map over the v1 slot enum {${[...rules.artifactUiSlots].join(", ")}}.`,
    });
  }
  if (renderersIsValidMap) {
    appendAll(findings, checkArtifactUiRenderers(tree, pkg, renderers, rules));
  }
  appendAll(findings, checkArtifactUiRegistryItems(tree, pkg, registryItems, rules));
  return findings;
}

// THE PACKAGING RULE (cinatra#3025, plan `PLAN: Agents Lifecycle (C)` §4.1
// item 0.8 / §8.5): "every artifact extension declares its display through its
// own `exports`". A renderer entry that is only a deep INTERNAL source path
// (`@vendor/pkg/src/renderers/detail`) cannot be imported by a consumer at all
// unless the host keeps a hand-maintained per-extension path alias alive — "a
// host edit per extension is exactly the coupling the program removes". So the
// display must sit at a declared, literal `exports` subpath, and the host
// imports the bare specifier the package publishes.
//
// SCOPE: artifact-kind packages only (`checkArtifactUi` runs under
// `kind === "artifact"`). The aliases that AGENT extensions use for their form
// field renderers are untouched by this rule, exactly as item 0.8 says — agent
// extensions are deliberately excluded from the workspace and cannot resolve a
// bare specifier.
//
// SELECTION, NOT PRESENCE. Node resolves a subpath to exactly ONE target: the
// first matching key of an ORDERED conditions object, the first valid entry of
// a fallback array. A check that merely asked "does some leaf under this
// subpath name the renderer" would pass
// `{"./renderers/detail": {"default": "./src/index.ts", "types": "./src/detail.tsx"}}`,
// whose bare import resolves to index.ts. So the gate SIMULATES the host's own
// resolution (`selectExportTargets` below) and requires the display to be the
// only thing that resolution can land on, and to be guaranteed to land at all.
//
// AT THE GENERATOR'S KEY. The manifest generator already derives ONE key from
// the renderer entry — the entry minus its source extension — and refuses to
// generate unless a tsconfig alias or that exact `exports` key resolves it. The
// gate checks the SAME key, so a package that passes here still generates once
// item 0.8 deletes the aliases; accepting any other subpath would not.

/** True for an `exports` node that is a CONDITIONS object (`{ import, default }`)
 * rather than a subpath map — Node's own rule: a subpath map's keys all start
 * with ".". An empty object is neither and carries no target. */
function isExportsConditionsObject(node) {
  if (node === null || typeof node !== "object" || Array.isArray(node)) return false;
  const keys = Object.keys(node);
  return keys.length > 0 && !keys.some((k) => k.startsWith("."));
}

/** TypeScript's DECLARATION conditions — `types` and its versioned
 * `types@{selector}` form. They name declarations, never the module a consumer
 * executes, so they take no part in runtime selection. */
function isDeclarationOnlyCondition(key) {
  return key === "types" || key.startsWith("types@");
}

/** Conditions the host's resolution can never take. The generated build map
 * emits `import()` (scripts/extensions/generate-extension-manifest.mjs), and
 * `import` and `require` are mutually exclusive, so a subpath reachable only
 * through `require` is not importable by the host at all. */
function isImportUnreachableCondition(key) {
  return key === "require";
}

/** A stand-in for a target Node would reject outright. It is not a string, so
 * it can never resolve to the display, which is exactly the effect wanted. */
const INVALID_PACKAGE_TARGET = Object.freeze({ invalidPackageTarget: true });

/** Conditions that ALWAYS match an import-side resolution. Node takes the FIRST
 * matching key, so every later key of the same conditions object is
 * unreachable once one of these is reached. */
function isAlwaysMatchedCondition(key) {
  return key === "import" || key === "default";
}

/** Resolve a contained export target just like a display entry, including
 * a folder that names a sibling module or an index file. */
function resolveExportTargetFile(tree, target) {
  if (typeof target !== "string" || !isUiEntryContained(target)) return null;
  return resolveDisplayEntry(tree, target.replace(/^\.\//, ""));
}

/** Walk an `exports` subpath value the way NODE resolves it, and report:
 *   `targets`    — every target the host could end up selecting;
 *   `guaranteed` — whether selection is certain to land on one of them.
 *
 * Node takes ONE target: the first matching condition key in DECLARATION ORDER,
 * or the first valid entry of a fallback array. So:
 *  - declaration-only and import-unreachable conditions are skipped outright;
 *  - reaching an always-matched condition (`import`, `default`) whose value
 *    always resolves ENDS the walk — later keys cannot be selected, which is why
 *    `{ "default": <display>, "node": <other> }` is conformant while the reverse
 *    order is not; an always-matched branch that resolves nowhere does NOT end
 *    it, because Node falls through to the next key;
 *  - any other condition (`node`, `browser`, a custom one) MIGHT match, so its
 *    target joins the candidate set and the walk continues;
 *  - a conditions object with no always-matched branch is NOT guaranteed to
 *    resolve at all (a `require`-only or custom-condition-only subpath is not
 *    importable), and a `null` target is a deliberately BLOCKED subpath.
 * Depth-capped: a malformed manifest must produce a finding, never a hang. */
function selectExportTargets(tree, node, depth = 0) {
  if (depth > 8) return { targets: [], guaranteed: false };
  if (node === null) return { targets: [null], guaranteed: false };
  if (typeof node === "string") return { targets: [node], guaranteed: true };
  if (Array.isArray(node)) {
    // A fallback array resolves to the first target Node can USE. Node walks
    // past a malformed entry, a `null` entry, and a branch that yields nothing
    // — but NOT past a well-formed target whose file happens to be missing:
    // that one is selected and the import then fails. Testing existence here
    // would wrongly pass `["./src/missing.tsx", "./src/detail.tsx"]`; skipping
    // nulls is what keeps `[null, "./src/detail.tsx"]` conformant.
    const fallbackTargets = [];
    let fallbackGuaranteed = false;
    for (const entry of node) {
      if (entry === null) continue;
      if (typeof entry === "string" && !isUiEntryContained(entry)) continue;
      const selected = selectExportTargets(tree, entry, depth + 1);
      appendAll(fallbackTargets, selected.targets);
      if (selected.guaranteed) {
        // This entry always resolves, so nothing after it is reachable.
        fallbackGuaranteed = true;
        break;
      }
      // This entry MIGHT be skipped (a conditions branch that need not match),
      // so a later entry can still be the one selected: keep both in the
      // candidate set and walk on. `[{ node: X }, X]` selects X either way and
      // is conformant; `[{ node: Y }, X]` could select either and is not.
    }
    return { targets: fallbackTargets, guaranteed: fallbackGuaranteed };
  }
  // An invalid package target (a number, a boolean) is not "no target": Node
  // THROWS when it selects one. Carry it so it can never resolve, rather than
  // letting a later branch stand in for it.
  if (typeof node !== "object") return { targets: [node], guaranteed: false };
  if (Object.keys(node).some((k) => /^\d+$/.test(k))) {
    // Node rejects a numeric key in a conditions object as an invalid package
    // configuration and throws — the object publishes nothing, however good its
    // other branches look.
    return { targets: [INVALID_PACKAGE_TARGET], guaranteed: false };
  }
  const targets = [];
  let guaranteed = false;
  for (const [condition, value] of Object.entries(node)) {
    if (isDeclarationOnlyCondition(condition)) continue;
    if (isImportUnreachableCondition(condition)) continue;
    const r = selectExportTargets(tree, value, depth + 1);
    appendAll(targets, r.targets);
    if (isAlwaysMatchedCondition(condition) && r.guaranteed) {
      // The condition matches AND its value always resolves, so every later key
      // is unreachable. When the value does NOT always resolve — an `import`
      // branch that is itself a `require`-only object, say — Node falls through
      // to the next key, and so does this walk.
      guaranteed = true;
      break;
    }
  }
  return { targets, guaranteed };
}

/** An `exports` key a consumer can actually import: "." or a contained "./…".
 * A key such as ".not-a-subpath" or "./../x" names no importable specifier, so
 * it can never publish the display however it resolves on disk. Kept SEPARATE
 * from the shape classification below, which counts every dot-prefixed key to
 * decide whether the map is a subpath map at all. */
function isImportableSubpathKey(key) {
  return key === "." || isUiEntryContained(key);
}

/** Read the package's `exports` field the way Node does:
 *   "absent"   — no map at all;
 *   "sugar"    — a string / array / conditions object: the "." subpath alone;
 *   "subpaths" — a subpath map (every key starts with ".");
 *   "mixed"    — an object mixing subpath keys with condition keys, which Node
 *                REJECTS outright; the map is unusable and is reported as such
 *                rather than half-read.
 * PATTERN subpaths (any key containing "*") are excluded from the map: the gate
 * must be able to name the exact specifier the host will import, and a pattern
 * makes that specifier a function of the package's internal path — the coupling
 * item 0.8 removes. A pattern is therefore not a declaration OF THIS DISPLAY,
 * however narrow it is. */
function readExportsField(tree, exportsField) {
  if (exportsField === undefined || exportsField === null) {
    return { kind: "absent", map: new Map(), offending: [] };
  }
  if (
    typeof exportsField === "string" ||
    Array.isArray(exportsField) ||
    isExportsConditionsObject(exportsField)
  ) {
    return {
      kind: "sugar",
      map: new Map([[".", selectExportTargets(tree, exportsField)]]),
      offending: [],
    };
  }
  if (typeof exportsField !== "object") {
    return { kind: "absent", map: new Map(), offending: [] };
  }
  const keys = Object.keys(exportsField);
  const dotted = keys.filter((k) => k.startsWith("."));
  if (dotted.length > 0 && dotted.length !== keys.length) {
    return { kind: "mixed", map: new Map(), offending: keys.filter((k) => !k.startsWith(".")) };
  }
  const map = new Map();
  for (const [subpath, node] of Object.entries(exportsField)) {
    if (subpath.includes("*")) continue; // pattern — see above
    if (!isImportableSubpathKey(subpath)) continue; // names no importable specifier
    map.set(subpath, selectExportTargets(tree, node));
  }
  return { kind: "subpaths", map, offending: [] };
}

/** The `exports` key the HOST'S GENERATOR derives for a renderer entry: the
 * entry path minus its source extension. This is not a choice the gate makes —
 * scripts/extensions/generate-extension-manifest.mjs computes exactly this key
 * (`importSubpath` / `exportsKey`) and refuses to generate when neither a
 * tsconfig path alias nor `package.json exports[<key>]` resolves it. The gate
 * is that check's PUBLISH-TIME MIRROR: it refuses at publish what generation
 * would refuse at build, minus the per-extension alias escape hatch item 0.8
 * deletes. Accepting some OTHER subpath would pass a package here that breaks
 * generation the moment its alias goes.
 *
 * The generator tries the literal path, then `.ts`, then `.tsx`. Resolve its
 * first existing candidate as a display entry, even when it is a folder.
 * A missing `./src/detail.js` backed by `src/detail.ts` still fails here
 * because the generator never tries that file. */
function generatorResolvesEntryFile(tree, entry) {
  const rel = entry.replace(/^\.\//, "");
  for (const candidate of [rel, `${rel}.ts`, `${rel}.tsx`]) {
    if (tree.exists(candidate)) return resolveDisplayEntry(tree, candidate);
  }
  return null;
}

function generatorExportsKeyForEntry(entry) {
  const rel = entry.replace(/^\.\//, "");
  return `./${rel.replace(/\.(ts|tsx)$/, "")}`;
}

/** Whether the package publishes `resolvedRel` AT THE GENERATOR'S KEY. A subpath
 * publishes the display only when its resolution is GUARANTEED to land
 * somewhere, lands on at least one target, and every target it could land on is
 * this module — if two branches disagree, WHICH module draws the artifact is a
 * function of the consumer's condition set, and that is not a declaration. */
function publishesDisplayAtGeneratorKey(tree, exportedSubpaths, entry, resolvedRel) {
  // The generator must be able to resolve the entry FILE at all, by its own
  // candidate list — otherwise generation throws whatever the exports say.
  if (generatorResolvesEntryFile(tree, entry) !== resolvedRel) return null;
  const key = generatorExportsKeyForEntry(entry);
  const selection = exportedSubpaths.get(key);
  if (!selection) return null;
  // POLICY, stated rather than simulated: the display must be reachable under a
  // PORTABLE always-matched condition (`import` or `default`). A branch behind
  // `node` alone would resolve for today's server-only build map and for nobody
  // else, and the same package must draw the artifact for every consumer of
  // that map.
  if (!selection.guaranteed) return null;
  if (selection.targets.length === 0) return null;
  if (!selection.targets.every((t) => resolveExportTargetFile(tree, t) === resolvedRel)) {
    return null;
  }
  return key;
}

/**
 * The module a display entry names: the file itself; for a folder, what its name
 * resolves to (a file with a source extension beside it, or its index file). For
 * a path that is not there: the full name with `.ts` or `.tsx`, the extensions
 * the generator adds (a name with a dot, `detail.v2`), and then the name without
 * its last part with a source extension. Null when nothing resolves.
 */
export function resolveDisplayEntry(tree, rel) {
  if (tree.isFile(rel)) return rel;
  if (tree.exists(rel)) return candidateFile(tree, rel);
  const whole = [`${rel}.ts`, `${rel}.tsx`].find((candidate) => tree.isFile(candidate));
  return whole ?? candidateFile(tree, rel.replace(/\.[^./]+$/, ""));
}

// Per-slot renderer checks (cinatra#1621), extracted so the registryItems
// addition (cinatra#1623) keeps `checkArtifactUi` linear. Only runs when
// `renderers` is a valid non-empty slot map.
function checkArtifactUiRenderers(tree, pkg, renderers, rules) {
  const findings = [];
  const file = "package.json";
  // THE PACKAGING RULE (cinatra#3025, item 0.8): read once per package.
  const exportsInfo = readExportsField(tree, pkg.exports);
  if (exportsInfo.kind === "mixed") {
    findings.push({
      rule: "manifest.artifact-ui-exports-invalid",
      file,
      detail:
        `package.json "exports" mixes subpath keys with condition key(s) [${exportsInfo.offending.join(", ")}] — ` +
        `Node REJECTS such a map outright, so nothing it appears to publish resolves. Declare one shape: a subpath ` +
        `map whose keys all start with "." (conditions go INSIDE a subpath's value).`,
    });
  }
  for (const [slot, renderer] of Object.entries(renderers)) {
    const at = `cinatra.artifact.ui.renderers.${slot}`;
    if (!rules.artifactUiSlots.has(slot)) {
      const reserved = rules.artifactUiReservedSlots.has(slot);
      findings.push({
        rule: "manifest.artifact-ui-unknown-slot",
        file,
        detail: `${slot} is not a v1 renderer slot (v1 = ${[...rules.artifactUiSlots].join(", ")})${reserved ? " — RESERVED for a later wave and rejected in v1" : ""}.`,
      });
      continue;
    }
    if (typeof renderer !== "object" || renderer === null || Array.isArray(renderer)) {
      findings.push({
        rule: "manifest.artifact-ui-renderer-shape",
        file,
        detail: `${at} must be an object ({ entry, propsApiVersion[, representations] }).`,
      });
      continue;
    }
    const extra = Object.keys(renderer).filter((k) => !ARTIFACT_UI_RENDERER_ALLOWED_KEYS.has(k));
    if (extra.length > 0) {
      findings.push({
        rule: "manifest.artifact-ui-renderer-ports",
        file,
        detail: `${at} declares disallowed field(s) [${extra.join(", ")}] — v1 renderers request NO host ports and carry only { entry, propsApiVersion, representations? } (a read-only renderer port needs an ABI-major process).`,
      });
    }
    if (typeof renderer.entry !== "string" || !isUiEntryContained(renderer.entry)) {
      findings.push({
        rule: "manifest.artifact-ui-entry-uncontained",
        file,
        detail: `${at}.entry must be a package-relative, path-contained subpath ("./…", no "..", no absolute path or URL); got ${JSON.stringify(renderer.entry)}.`,
      });
    } else {
      const rel = renderer.entry.replace(/^\.\//, "");
      const resolved = resolveDisplayEntry(tree, rel);
      if (!resolved) {
        findings.push({
          rule: "manifest.artifact-ui-entry-unresolved",
          file,
          detail: `${at}.entry "${renderer.entry}" does not resolve to a file in the package (must resolve via the package's exports/files).`,
        });
      } else if (!tree.shipsEveryFile && !publishedFiles(tree, pkg).isPublished(resolved)) {
        findings.push({
          rule: "manifest.artifact-ui-entry-out-of-scope",
          file,
          detail: `${at}.entry "${renderer.entry}" resolves outside the published files — it would not ship in the package tarball.`,
        });
      }
      // THE PACKAGING RULE (cinatra#3025, item 0.8). Only asked of an entry
      // that RESOLVED — an unresolved entry already carries its own finding and
      // one defect must not raise two.
      if (
        resolved &&
        exportsInfo.kind !== "mixed" &&
        publishesDisplayAtGeneratorKey(tree, exportsInfo.map, renderer.entry, resolved) === null
      ) {
        if (exportsInfo.kind === "absent") {
          findings.push({
            rule: "manifest.artifact-ui-exports-missing",
            file,
            detail:
              `${at} declares a display but the package declares NO "exports" subpath map — an artifact extension ` +
              `publishes its display through its OWN exports, so a consumer imports ` +
              `"${textOrEmpty(pkg.name)}/${generatorExportsKeyForEntry(renderer.entry).slice(2)}" rather than a deep internal path the ` +
              `host has to keep alive with a per-extension alias. Add ` +
              `"exports": { "${generatorExportsKeyForEntry(renderer.entry)}": "${renderer.entry}" }.`,
          });
        } else {
          findings.push({
            rule: "manifest.artifact-ui-entry-not-exported",
            file,
            detail:
              `${at}.entry "${renderer.entry}" is not published at "${generatorExportsKeyForEntry(renderer.entry)}" — ` +
              `the exact key the manifest generator derives from the entry and demands (literal subpaths declared: ` +
              `${[...exportsInfo.map.keys()].join(", ") || "none"}). A PATTERN subpath ("./*", "./renderers/*") does not ` +
              `count, because the specifier it yields is a function of the package's internal path rather than a ` +
              `declaration of this display; the key's target must resolve to this module under a portable ` +
              `always-matched condition ("import" or "default"), and every branch it could select must be this module. ` +
              `Add "exports": { "${generatorExportsKeyForEntry(renderer.entry)}": "${renderer.entry}" }.`,
          });
        }
      }
    }
    if (
      typeof renderer.propsApiVersion !== "number" ||
      !Number.isInteger(renderer.propsApiVersion) ||
      renderer.propsApiVersion < 1
    ) {
      findings.push({
        rule: "manifest.artifact-ui-props-api-version",
        file,
        detail: `${at}.propsApiVersion must be an integer >= 1 (got ${JSON.stringify(renderer.propsApiVersion)}).`,
      });
    }
    if (renderer.representations !== undefined) {
      const reps = renderer.representations;
      if (
        !Array.isArray(reps) ||
        reps.length === 0 ||
        !reps.every((r) => typeof r === "string" && r.length > 0)
      ) {
        findings.push({
          rule: "manifest.artifact-ui-representations",
          file,
          detail: `${at}.representations, when present, must be a non-empty array of MIME pattern strings.`,
        });
      }
    }
  }
  return findings;
}

// cinatra#1623 (S5) — the presentational-only `registryItems` DECLARATION,
// FAIL-CLOSED at the publish/conformance gate. Mirrors the leaf's
// `artifactUiRegistryItemsSchema` (never LOOSER than the boot/handler verdict):
// each item is { name, entry, type, description } — name a strict-lowercase
// `<component>` token, entry a path-contained subpath that resolves within the
// published `files` scope, type one of the DERIVED item-type enum, description a
// non-empty string; item names are unique within the manifest.
function checkArtifactUiRegistryItems(tree, pkg, registryItems, rules) {
  const findings = [];
  const file = "package.json";
  if (registryItems === undefined) return findings; // optional
  if (!Array.isArray(registryItems) || registryItems.length === 0) {
    findings.push({
      rule: "manifest.artifact-ui-registry-items-shape",
      file,
      detail: "cinatra.artifact.ui.registryItems, when present, must be a NON-EMPTY array of { name, entry, type, description } items.",
    });
    return findings;
  }
  const seenNames = new Set();
  for (const [i, item] of registryItems.entries()) {
    const at = `cinatra.artifact.ui.registryItems[${i}]`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      findings.push({
        rule: "manifest.artifact-ui-registry-item-shape",
        file,
        detail: `${at} must be an object ({ name, entry, type, description }).`,
      });
      continue;
    }
    const extra = Object.keys(item).filter((k) => !ARTIFACT_UI_REGISTRY_ITEM_ALLOWED_KEYS.has(k));
    if (extra.length > 0) {
      findings.push({
        rule: "manifest.artifact-ui-registry-item-extraneous-key",
        file,
        detail: `${at} declares disallowed field(s) [${extra.join(", ")}] — a registry item is presentational-only and carries ONLY { name, entry, type, description } (npm + registry deps are extracted from the item SOURCE by the publish pipeline, never declared here).`,
      });
    }
    if (typeof item.name !== "string" || !REGISTRY_COMPONENT_NAME_RE.test(item.name)) {
      findings.push({
        rule: "manifest.artifact-ui-registry-item-name",
        file,
        detail: `${at}.name (the \`<component>\` token) must be strict lowercase kebab ([a-z0-9], hyphen-joined); got ${JSON.stringify(item.name)}.`,
      });
    } else if (seenNames.has(item.name)) {
      findings.push({
        rule: "manifest.artifact-ui-registry-item-duplicate-name",
        file,
        detail: `${at}.name "${item.name}" duplicates an earlier registry item — item names must be unique within the manifest.`,
      });
    } else {
      seenNames.add(item.name);
    }
    if (typeof item.entry !== "string" || !isUiEntryContained(item.entry)) {
      findings.push({
        rule: "manifest.artifact-ui-registry-item-entry-uncontained",
        file,
        detail: `${at}.entry must be a package-relative, path-contained subpath ("./…", no "..", no absolute path or URL); got ${JSON.stringify(item.entry)}.`,
      });
    } else {
      const rel = item.entry.replace(/^\.\//, "");
      const resolved = resolveDisplayEntry(tree, rel);
      if (!resolved) {
        findings.push({
          rule: "manifest.artifact-ui-registry-item-entry-unresolved",
          file,
          detail: `${at}.entry "${item.entry}" does not resolve to a file in the package (must resolve via the package's exports/files).`,
        });
      } else if (!tree.shipsEveryFile && !publishedFiles(tree, pkg).isPublished(resolved)) {
        findings.push({
          rule: "manifest.artifact-ui-registry-item-entry-out-of-scope",
          file,
          detail: `${at}.entry "${item.entry}" resolves outside the published files — it would not ship in the package tarball.`,
        });
      }
    }
    if (typeof item.type !== "string" || !rules.artifactUiRegistryItemTypes.has(item.type)) {
      findings.push({
        rule: "manifest.artifact-ui-registry-item-type",
        file,
        detail: `${at}.type must be one of {${[...rules.artifactUiRegistryItemTypes].join(", ")}}; got ${JSON.stringify(item.type)}.`,
      });
    }
    if (typeof item.description !== "string" || item.description.length === 0) {
      findings.push({
        rule: "manifest.artifact-ui-registry-item-description",
        file,
        detail: `${at}.description must be a non-empty string.`,
      });
    }
  }
  return findings;
}

function checkConnectorAccessConfig(tree, rules) {
  const findings = [];
  const configPath = "cinatra/config.json";
  if (!tree.exists(configPath)) {
    findings.push({
      rule: "manifest.connector-missing-access-config",
      file: "cinatra/config.json",
      detail: "connector extensions must ship cinatra/config.json with a valid access block.",
    });
    return findings;
  }
  let raw;
  try {
    raw = JSON.parse(tree.readText(configPath));
  } catch (err) {
    if (!isNoJson(err, tree, configPath)) throw err;
    findings.push({
      rule: "manifest.connector-access-config-invalid-json",
      file: "cinatra/config.json",
      detail: `not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    });
    return findings;
  }
  if (raw?.formatVersion !== rules.connectorAccessConfigFormatVersion) {
    findings.push({
      rule: "manifest.connector-access-config-format-version",
      file: "cinatra/config.json",
      detail: `formatVersion must be exactly ${rules.connectorAccessConfigFormatVersion} (got ${JSON.stringify(raw?.formatVersion)}).`,
    });
  }
  const scope = raw?.access?.scope;
  const hasDefault = scope && scope.default !== undefined;
  const hasOnly = scope && scope.only !== undefined;
  if (hasDefault === hasOnly) {
    findings.push({
      rule: "manifest.connector-access-config-scope-xor",
      file: "cinatra/config.json",
      detail: `access.scope must declare EXACTLY ONE of "default"/"only" (${hasDefault && hasOnly ? "both present" : "neither present"}).`,
    });
  }
  return findings;
}

// cinatra.views chat renderable-view declaration (cinatra#1626, epic #1620
// S9/M4): the top-level provider field, FAIL-CLOSED at the publish/conformance
// gate (the host path degrades an unsupported block to RenderableViewFallback on
// the SAME shape). Cross-kind (the carrier kinds are extendable), so this runs
// for every kind. Rules mirror the leaf `chat-views-contract.ts` schema; the
// abiVersion literal is DERIVED (loadLiveRules), never re-listed — the #979
// addendum principle, exactly as checkArtifactUi does.
function checkChatViews(tree, pkg, rules) {
  const findings = [];
  const file = "package.json";
  const views = pkg?.cinatra?.views;
  if (views === undefined) return findings; // views is optional
  if (typeof views !== "object" || views === null || Array.isArray(views)) {
    findings.push({
      rule: "manifest.chat-views-shape",
      file,
      detail: "cinatra.views must be an object ({ abiVersion, entries: [...] }).",
    });
    return findings;
  }
  // Reject extra TOP-LEVEL keys, matching the leaf schema's `.strict()` (so the
  // gate is never LOOSER than the host/publish verdict).
  const extraKeys = Object.keys(views).filter((k) => k !== "abiVersion" && k !== "entries");
  if (extraKeys.length > 0) {
    findings.push({
      rule: "manifest.chat-views-extraneous-key",
      file,
      detail: `cinatra.views may only declare { abiVersion, entries }; unexpected key(s): ${extraKeys.join(", ")}.`,
    });
  }
  if (views.abiVersion !== rules.chatViewsAbiVersion) {
    findings.push({
      rule: "manifest.chat-views-abi-version",
      file,
      detail: `cinatra.views.abiVersion must be exactly ${rules.chatViewsAbiVersion} (got ${JSON.stringify(views.abiVersion)}).`,
    });
  }
  if (!Array.isArray(views.entries) || views.entries.length === 0) {
    findings.push({
      rule: "manifest.chat-views-empty",
      file,
      detail: "cinatra.views.entries must be a NON-EMPTY array of { viewType, entry, propsApiVersion } entries.",
    });
    return findings;
  }
  const seen = new Set();
  for (const [i, entry] of views.entries.entries()) {
    const at = `cinatra.views.entries[${i}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      findings.push({ rule: "manifest.chat-views-entry-shape", file, detail: `${at} must be an object ({ viewType, entry, propsApiVersion }).` });
      continue;
    }
    const extra = Object.keys(entry).filter((k) => !CHAT_VIEW_ENTRY_ALLOWED_KEYS.has(k));
    if (extra.length > 0) {
      findings.push({ rule: "manifest.chat-views-entry-extraneous-key", file, detail: `${at} may only declare { viewType, entry, propsApiVersion }; unexpected key(s): ${extra.join(", ")}.` });
    }
    if (typeof entry.viewType !== "string" || !CHAT_VIEW_TYPE_RE.test(entry.viewType)) {
      findings.push({ rule: "manifest.chat-views-viewtype", file, detail: `${at}.viewType must be strict lowercase snake_case (e.g. "chart", "content_change_proposal").` });
    } else if (seen.has(entry.viewType)) {
      findings.push({ rule: "manifest.chat-views-duplicate-viewtype", file, detail: `${at}.viewType "${entry.viewType}" duplicates an earlier entry — one effective provider per viewType.` });
    } else {
      seen.add(entry.viewType);
    }
    if (typeof entry.entry !== "string" || !isUiEntryContained(entry.entry)) {
      findings.push({ rule: "manifest.chat-views-entry-path", file, detail: `${at}.entry must be a package-relative, path-contained subpath ("./…", no "..", no absolute path or URL).` });
    } else {
      // Verify the renderer module actually SHIPS (resolves to a real file
      // within the published `files` allowlist) — mirrors checkArtifactUiRenderers
      // so the gate is as rigorous for a chat-view entry as for an artifact-ui
      // renderer entry (the generated literal import would otherwise fail).
      const rel = entry.entry.replace(/^\.\//, "");
      const resolved = resolveDisplayEntry(tree, rel);
      if (!resolved) {
        findings.push({ rule: "manifest.chat-views-entry-unresolved", file, detail: `${at}.entry "${entry.entry}" does not resolve to a file in the package (must resolve via the package's exports/files).` });
      } else if (!tree.shipsEveryFile && !publishedFiles(tree, pkg).isPublished(resolved)) {
        findings.push({ rule: "manifest.chat-views-entry-out-of-scope", file, detail: `${at}.entry "${entry.entry}" resolves outside the published files — it would not ship in the package tarball.` });
      }
    }
    if (!Number.isInteger(entry.propsApiVersion) || entry.propsApiVersion < 1) {
      findings.push({ rule: "manifest.chat-views-props-api-version", file, detail: `${at}.propsApiVersion must be an integer >= 1.` });
    }
  }
  return findings;
}

// Check an optional cinatra.llmProvider block on any kind of extension.
// The SDK contract supplies the ABI version, provider id pattern and vocabularies.
function checkLlmProvider(pkg, rules) {
  const findings = [];
  const file = "package.json";
  const decl = pkg?.cinatra?.llmProvider;
  if (decl === undefined) return findings; // llmProvider is optional
  if (typeof decl !== "object" || decl === null || Array.isArray(decl)) {
    findings.push({
      rule: "manifest.llm-provider-shape",
      file,
      detail:
        "cinatra.llmProvider must be an object ({ abiVersion, provider, capabilities, models, defaultCapable, wizardEligible }).",
    });
    return findings;
  }
  // Reject extra TOP-LEVEL keys, matching the leaf schema's `.strict()` (so the
  // gate is never LOOSER than the host/publish verdict).
  const extraKeys = Object.keys(decl).filter((k) => !LLM_PROVIDER_ALLOWED_KEYS.has(k));
  if (extraKeys.length > 0) {
    findings.push({
      rule: "manifest.llm-provider-extraneous-key",
      file,
      detail: `cinatra.llmProvider may only declare { ${[...LLM_PROVIDER_ALLOWED_KEYS].join(", ")} }; unexpected key(s): ${extraKeys.join(", ")}.`,
    });
  }
  if (decl.abiVersion !== rules.llmProviderAbiVersion) {
    findings.push({
      rule: "manifest.llm-provider-abi-version",
      file,
      detail: `cinatra.llmProvider.abiVersion must be exactly ${rules.llmProviderAbiVersion} (got ${JSON.stringify(decl.abiVersion)}).`,
    });
  }
  // --- ABI v2 flags (cinatra#2093, epic #2086 S6) -------------------------
  // REQUIRED booleans, plus the cross-field subset rule: the setup wizard's
  // only act is committing the stored default, so offering a provider that
  // could never BE the default is incoherent and is rejected here rather than
  // discovered at setup time. FAIL-CLOSED at publish: a connector RELEASE must
  // carry v2 (the host's transitional v1 acceptance is host-side only and is
  // gated by an allowlist that this gate deliberately does not honour).
  for (const flag of ["defaultCapable", "wizardEligible"]) {
    if (typeof decl[flag] !== "boolean") {
      findings.push({
        rule: "manifest.llm-provider-flag-type",
        file,
        detail: `cinatra.llmProvider.${flag} must be a boolean (got ${JSON.stringify(decl[flag])}).`,
      });
    }
  }
  if (decl.wizardEligible === true && decl.defaultCapable !== true) {
    findings.push({
      rule: "manifest.llm-provider-wizard-subset",
      file,
      detail:
        "cinatra.llmProvider.wizardEligible requires defaultCapable: wizard eligibility is a strict subset of default capability (the wizard's only act is committing the stored default).",
    });
  }
  // Optional skill delivery transport (cinatra#5112): when present, one of the
  // names derived from the leaf.
  if (
    decl.skillDeliveryTransport !== undefined &&
    (typeof decl.skillDeliveryTransport !== "string" ||
      !rules.llmSkillDeliveryTransports.has(decl.skillDeliveryTransport))
  ) {
    findings.push({
      rule: "manifest.llm-provider-skill-delivery-transport",
      file,
      detail: `cinatra.llmProvider.skillDeliveryTransport, when present, must be one of ${[...rules.llmSkillDeliveryTransports].join(", ")} (got ${JSON.stringify(decl.skillDeliveryTransport)}).`,
    });
  }
  if (typeof decl.provider !== "string" || !new RegExp(rules.llmProviderIdPattern).test(decl.provider)) {
    findings.push({
      rule: "manifest.llm-provider-provider",
      file,
      detail: `cinatra.llmProvider.provider must be 1–64 characters in lowercase kebab case (a-z, 0-9 and single hyphens between groups) (got ${JSON.stringify(decl.provider)}).`,
    });
  }

  // capabilities — the closed { function_tools, media_input, native_mcp } shape.
  const caps = decl.capabilities;
  if (typeof caps !== "object" || caps === null || Array.isArray(caps)) {
    findings.push({
      rule: "manifest.llm-provider-capabilities-shape",
      file,
      detail: `cinatra.llmProvider.capabilities must be an object declaring { ${rules.llmCapabilities.join(", ")} }.`,
    });
  } else {
    const capKeys = new Set(Object.keys(caps));
    // Required-and-only: exactly the derived capability vocabulary keys (missing
    // OR extra both fail — the leaf's `.strict()` object with three required
    // fields).
    const missingCaps = rules.llmCapabilities.filter((k) => !capKeys.has(k));
    const extraCaps = [...capKeys].filter((k) => !rules.llmCapabilities.includes(k));
    if (missingCaps.length > 0) {
      findings.push({
        rule: "manifest.llm-provider-capabilities-missing",
        file,
        detail: `cinatra.llmProvider.capabilities is missing required key(s): ${missingCaps.join(", ")}.`,
      });
    }
    if (extraCaps.length > 0) {
      findings.push({
        rule: "manifest.llm-provider-capabilities-extraneous-key",
        file,
        detail: `cinatra.llmProvider.capabilities may only declare { ${rules.llmCapabilities.join(", ")} }; unexpected key(s): ${extraCaps.join(", ")}.`,
      });
    }
    // Every capability EXCEPT the structured `native_mcp` is a plain boolean
    // flag. The boolean-flag key set is DERIVED (llmCapabilities minus the one
    // structured capability), never re-listed — so a future vocabulary addition
    // automatically gets boolean type-validation (the #979 addendum principle;
    // the native_mcp special-case is a SHAPE distinction inherent to the leaf's
    // `LlmProviderCapabilitiesSchema`, not a re-listed data literal).
    const booleanCapKeys = rules.llmCapabilities.filter((k) => k !== "native_mcp");
    for (const flag of booleanCapKeys) {
      if (flag in caps && typeof caps[flag] !== "boolean") {
        findings.push({
          rule: "manifest.llm-provider-capability-flag",
          file,
          detail: `cinatra.llmProvider.capabilities.${flag} must be a boolean (got ${JSON.stringify(caps[flag])}).`,
        });
      }
    }
    // native_mcp — { status (required), transports? (nonempty string[]),
    // approval? } with derived status/approval vocabularies.
    const nm = caps.native_mcp;
    if ("native_mcp" in caps) {
      if (typeof nm !== "object" || nm === null || Array.isArray(nm)) {
        findings.push({
          rule: "manifest.llm-provider-native-mcp-shape",
          file,
          detail: "cinatra.llmProvider.capabilities.native_mcp must be an object ({ status, transports?, approval? }).",
        });
      } else {
        const nmExtra = Object.keys(nm).filter((k) => !LLM_PROVIDER_NATIVE_MCP_ALLOWED_KEYS.has(k));
        if (nmExtra.length > 0) {
          findings.push({
            rule: "manifest.llm-provider-native-mcp-extraneous-key",
            file,
            detail: `cinatra.llmProvider.capabilities.native_mcp may only declare { status, transports, approval }; unexpected key(s): ${nmExtra.join(", ")}.`,
          });
        }
        if (typeof nm.status !== "string" || !rules.nativeMcpStatuses.has(nm.status)) {
          findings.push({
            rule: "manifest.llm-provider-native-mcp-status",
            file,
            detail: `cinatra.llmProvider.capabilities.native_mcp.status must be one of ${[...rules.nativeMcpStatuses].join(", ")} (got ${JSON.stringify(nm.status)}).`,
          });
        }
        if ("transports" in nm) {
          const ts = nm.transports;
          if (!Array.isArray(ts) || ts.length === 0 || !ts.every((t) => typeof t === "string" && t.length > 0)) {
            findings.push({
              rule: "manifest.llm-provider-native-mcp-transports",
              file,
              detail: "cinatra.llmProvider.capabilities.native_mcp.transports, when present, must be a NON-EMPTY array of non-empty strings.",
            });
          }
        }
        if ("approval" in nm && (typeof nm.approval !== "string" || !rules.mcpApprovalModes.has(nm.approval))) {
          findings.push({
            rule: "manifest.llm-provider-native-mcp-approval",
            file,
            detail: `cinatra.llmProvider.capabilities.native_mcp.approval, when present, must be one of ${[...rules.mcpApprovalModes].join(", ")} (got ${JSON.stringify(nm.approval)}).`,
          });
        }
      }
    }
  }

  // models — the closed { default, allowed[] } catalog with the
  // default ∈ allowed cross-field rule.
  const models = decl.models;
  if (typeof models !== "object" || models === null || Array.isArray(models)) {
    findings.push({
      rule: "manifest.llm-provider-models-shape",
      file,
      detail: "cinatra.llmProvider.models must be an object ({ default, allowed: [...] }).",
    });
  } else {
    const modelExtra = Object.keys(models).filter((k) => !LLM_PROVIDER_MODELS_ALLOWED_KEYS.has(k));
    if (modelExtra.length > 0) {
      findings.push({
        rule: "manifest.llm-provider-models-extraneous-key",
        file,
        detail: `cinatra.llmProvider.models may only declare { default, allowed }; unexpected key(s): ${modelExtra.join(", ")}.`,
      });
    }
    const allowed = models.allowed;
    const allowedOk = Array.isArray(allowed) && allowed.length > 0 && allowed.every((m) => typeof m === "string" && m.length > 0);
    if (!allowedOk) {
      findings.push({
        rule: "manifest.llm-provider-models-allowed",
        file,
        detail: "cinatra.llmProvider.models.allowed must be a NON-EMPTY array of non-empty model-id strings.",
      });
    }
    if (typeof models.default !== "string" || models.default.length === 0) {
      findings.push({
        rule: "manifest.llm-provider-models-default",
        file,
        detail: "cinatra.llmProvider.models.default must be a non-empty model-id string.",
      });
    } else if (allowedOk && !allowed.includes(models.default)) {
      // The leaf's `.refine()` cross-field rule — a default the connector does
      // not declare as routable would fall back to a model it never listed.
      findings.push({
        rule: "manifest.llm-provider-models-default-not-allowed",
        file,
        detail: `cinatra.llmProvider.models.default must be a member of models.allowed (default ${JSON.stringify(models.default)} is not in the allowlist).`,
      });
    }
  }

  return findings;
}

// Mirrors `validateWebhooksDeclaration` in generate-extension-manifest.mjs
// (cinatra#340's `cinatra.webhooks` shape: `{ hooks: [{id, handler, factory,
// label?, rejectStatus?, schemaVersion?}] }`) — a connector's ONLY sanctioned
// inbound-hook declaration; a bespoke receiver (a hand-rolled route/handler
// not reachable through this manifest key) is what #979 requirement (2)'s
// "never a bespoke receiver" clause bans.
const WEBHOOK_HOOK_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const WEBHOOK_FACTORY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const WEBHOOK_HANDLER_SUBPATH_RE = /^\.\/[A-Za-z0-9._/-]+$/;

function checkWebhooksDeclaration(pkg) {
  const findings = [];
  const decl = pkg?.cinatra?.webhooks;
  if (decl === undefined) return findings;
  if (typeof decl !== "object" || decl === null || Array.isArray(decl)) {
    findings.push({ rule: "manifest.webhooks-shape", file: "package.json", detail: "cinatra.webhooks must be an object ({ hooks: [...] })." });
    return findings;
  }
  if (!Array.isArray(decl.hooks) || decl.hooks.length === 0) {
    findings.push({ rule: "manifest.webhooks-shape", file: "package.json", detail: "cinatra.webhooks.hooks must be a non-empty array." });
    return findings;
  }
  const seen = new Set();
  for (const [i, hook] of decl.hooks.entries()) {
    const at = `cinatra.webhooks.hooks[${i}]`;
    if (!hook || typeof hook !== "object") {
      findings.push({ rule: "manifest.webhooks-shape", file: "package.json", detail: `${at} must be an object.` });
      continue;
    }
    if (typeof hook.id !== "string" || !WEBHOOK_HOOK_ID_RE.test(hook.id)) {
      findings.push({ rule: "manifest.webhooks-shape", file: "package.json", detail: `${at}.id must be a kebab-case hook id.` });
    } else if (seen.has(hook.id)) {
      findings.push({ rule: "manifest.webhooks-shape", file: "package.json", detail: `${at}.id: duplicate hook id "${hook.id}".` });
    } else {
      seen.add(hook.id);
    }
    if (typeof hook.handler !== "string" || !WEBHOOK_HANDLER_SUBPATH_RE.test(hook.handler)) {
      findings.push({
        rule: "manifest.webhooks-shape",
        file: "package.json",
        detail: `${at}.handler must be a package-relative subpath (e.g. "./src/webhooks/post").`,
      });
    }
    if (typeof hook.factory !== "string" || !WEBHOOK_FACTORY_RE.test(hook.factory)) {
      findings.push({ rule: "manifest.webhooks-shape", file: "package.json", detail: `${at}.factory must be a non-empty identifier.` });
    }
  }
  return findings;
}

// The definition of an agent extension is cinatra/oas.json, the only file the
// product reads (#4920). The check judges the PUBLISHED files, because that is
// what the product installs: npm's own packlist (`npm pack --dry-run`), or, only
// when the dry run cannot run, the `files` heuristic the logo check uses
// (isInScope: without a `files` list it counts src/ and cinatra/ only, so a root
// agent.json then counts as not published). The dry-run failure itself is
// reported once, by checkPacklist.
//   - A published cinatra/oas.json must parse (the materializer refuses a
//     tarball without it: packages/agents/src/materialize-agent-package.ts; the
//     install compiles it). One in the checkout that is not published is
//     reported as such; beside an assistant declaration, by the warning below.
//   - A published old cinatra/agent.json or root agent.json without a published
//     cinatra/oas.json fails with the file to move. An old file that is not
//     published is ignored: the product never sees it.
//   - The other agent form is a config-only assistant: cinatra/config.json with
//     an `assistant` block. The product reads the PUBLISHED cinatra/config.json
//     of every agent package (src/lib/assistant-declaration-host.ts,
//     packages/sdk-extensions/src/assistant-declaration.ts), and so does this
//     check: a published config that cannot be read or parsed is refused (own
//     lines); an assistant block (hasAssistantBlock) gets the product's file and
//     block schema (validateAssistantConfig); an assistant block beside a
//     non-null `access` block is refused (the assistant/executor exclusion,
//     hasConnectorExecutorBlock). A config that is not published is not judged,
//     with one exception: when it parses and declares an assistant block, it
//     fails as unpublished, because its author meant an assistant the product
//     would never see. An unpublished config that does not parse is ignored.
//   - No install road makes an agent of such a package today: an upload and a
//     repository refuse it (`resolveSuppliedPackageTree`,
//     packages/extension-types/src/index.ts), and an install from the registry
//     compiles cinatra/oas.json (`buildAgentTemplateInstallSeed`,
//     packages/agents/src/build-agent-template-seed.ts). So an assistant with no
//     published cinatra/oas.json gets a warning here and an error in a
//     submission (./run-findings.mjs). The gate of an installation lists the
//     warning and refuses nothing for it. The rule goes, or narrows, when the
//     installation learns the form (cinatra#1876).
// Not checked here: the platform-scope rule (an assistant installs only at
// platform scope) is a property of the install request, not of the package; the
// install gate (assertAssistantInstallConstraints) enforces it.
export const OLD_AGENT_DEFINITIONS = ["cinatra/agent.json", "agent.json"];

// Whether `rel` ships in the published package: npm's packlist, or the `files`
// heuristic when the dry run is unavailable (the same rule as checkDeclaredLogo).
function publishedFiles(tree, pkg) {
  const { files: packed } = tree.packedFiles();
  return {
    viaDryRun: packed !== null,
    shippedBy: tree.shippedBy,
    isPublished: (rel) =>
      packed === null ? tree.exists(rel) && isInScope(rel, pkg.files) : packed.includes(rel),
  };
}

const notPublishedHow = (viaDryRun, shippedBy) =>
  viaDryRun ? ` (per ${shippedBy})` : ' (per the "files" allowlist; `npm pack --dry-run` was unavailable)';

// A written `cinatra.llmRequirements` (cinatra#7022) is judged by its form
// alone, whether or not the package ships a flow. The provider has the one form
// of a provider name, so an expression that a template engine fills in is none;
// whether a provider of that name exists is not asked.
function checkWrittenLlmRequirements(cinatra, rules) {
  const written = cinatra.llmRequirements;
  if (written === undefined) return [];
  const problem = llmRequirementsProblem(written, rules);
  if (problem === undefined) return [];
  return [
    {
      rule: "manifest.agent-llm-requirements-malformed",
      file: "package.json",
      detail:
        `cinatra.llmRequirements ${problem}. Write a list with at least one item; each item holds preferredProvider ` +
        `(a provider name of 1–64 characters in lowercase kebab case), capabilityRequired (${rules.llmCapabilities.join(", ")}) or both, and no other key.`,
    },
  ];
}

// What the advice shows of a value it did not expect: at most the first 40
// characters of a text, and only the type of anything else. A manifest can hold
// a text of any length and lists nested deeper than a serializer can follow.
const shownText = (text) => (text.length > 40 ? `${JSON.stringify(text.slice(0, 40))} and ${text.length - 40} more characters` : JSON.stringify(text));

function shownValue(value) {
  if (typeof value === "string") return shownText(value);
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

/** Why a written entry is badly formed, or `undefined` when it is well formed. */
function llmRequirementsProblem(written, rules) {
  if (!Array.isArray(written)) return "is not a list";
  if (written.length === 0) return "is an empty list";
  const holds = {
    preferredProvider: (value) => typeof value === "string" && new RegExp(rules.llmProviderIdPattern).test(value),
    capabilityRequired: (value) => rules.llmCapabilities.includes(value),
  };
  for (const [index, item] of written.entries()) {
    if (!isPlainObject(item)) return `has an item ${index} that is not an object`;
    const keys = Object.keys(item);
    if (keys.length === 0) return `has an item ${index} without a key`;
    for (const key of keys) {
      if (!Object.hasOwn(holds, key)) return `has an item ${index} with the unknown key ${shownText(key)}`;
      if (!holds[key](item[key])) return `has an item ${index} whose ${key} is none of the values it can have (got ${shownValue(item[key])})`;
    }
  }
  return undefined;
}

/**
 * Judges the flow file that ships. A draft that is not published is no part of the
 * package, and a file that is no JSON has findings of other rules.
 */
function checkContextSlots(tree, pkg) {
  const file = "cinatra/oas.json";
  if (!tree.exists(file) || !publishedFiles(tree, pkg).isPublished(file)) return [];
  let oas;
  try {
    oas = JSON.parse(tree.readText(file));
  } catch (err) {
    if (!isNoJson(err, tree, file)) throw err;
    return [];
  }
  const wrongLists = contextSlotProblemsInFlow(oas);
  if (wrongLists.length > 0) return wrongLists.map((detail) => ({ rule: "manifest.context-slots-invalid", file, detail }));
  // The lines of a composite agent against the agents it embeds (cinatra#3032), by the installation's own functions.
  // The lists are read first: a line is not judged against a list that could not be read.
  const verdict = checkParentSatisfiedContextSlots(readContextSlotComposition(oas));
  if (verdict.compatible) return [];
  return verdict.conflicts.map((conflict) => ({ rule: "manifest.context-slot-fit", file, detail: `An installation refuses this agent. ${conflict}` }));
}

function checkAgentManifest(tree, pkg) {
  const published = publishedFiles(tree, pkg);
  const config = checkAgentConfig(tree, pkg, published);
  const oasRel = "cinatra/oas.json";
  if (published.isPublished(oasRel)) {
    try {
      JSON.parse(tree.readText(oasRel));
      return config.findings;
    } catch (err) {
      if (!isNoJson(err, tree, oasRel)) throw err;
      return [
        {
          rule: "manifest.agent-oas-invalid-json",
          file: oasRel,
          detail: `not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        },
        ...config.findings,
      ];
    }
  }
  const old = OLD_AGENT_DEFINITIONS.filter((rel) => published.isPublished(rel));
  if (old.length > 0) {
    return [
      {
        rule: "manifest.agent-missing-oas",
        file: oasRel,
        detail: `move ${old.join(" and ")} to cinatra/oas.json: the product reads only cinatra/oas.json and does not load ${old.join(" or ")}.`,
      },
      ...config.findings,
    ];
  }
  // An assistant with no flow file: the findings of its config, and what an
  // installation does with it. A config that does not parse: its own findings.
  if (config.assistant) return [...config.findings, assistantWithoutOas(tree, published)];
  if (config.findings.length > 0) return config.findings;
  if (tree.exists(oasRel)) {
    return [
      {
        rule: "manifest.agent-oas-unpublished",
        file: oasRel,
        detail:
          `cinatra/oas.json exists but is not published${notPublishedHow(published.viaDryRun, published.shippedBy)}; ` +
          `add "cinatra" to package.json "files" and make sure no .npmignore excludes it.`,
      },
    ];
  }
  return [
    {
      rule: "manifest.agent-missing-oas",
      file: oasRel,
      detail: "agent extensions must ship cinatra/oas.json, the agent's one definition file: no installation takes an agent without it.",
    },
  ];
}

// A warning, so the repository of an assistant stays green until the installation
// takes the form; a submission refuses it (REFUSED_IN_A_RUN, ./run-findings.mjs).
function assistantWithoutOas(tree, published) {
  const file = "cinatra/oas.json";
  const unpublished = tree.exists(file)
    ? ` The file is there but is not published${notPublishedHow(published.viaDryRun, published.shippedBy)}; add "cinatra" to package.json "files" and make sure no .npmignore excludes it.`
    : "";
  return {
    rule: AGENT_MANIFEST_RULES.assistantWithoutOas,
    file,
    severity: "advisory",
    detail: `cannot be installed: the package holds no cinatra/oas.json. An installation reads the flow of each agent from that file.${unpublished}`,
  };
}

// Returns { assistant: whether cinatra/config.json declares an assistant block,
// findings }.
function checkAgentConfig(tree, pkg, published) {
  const rel = "cinatra/config.json";
  const configPath = rel;
  if (!tree.exists(configPath)) return { assistant: false, findings: [] };
  if (!published.isPublished(rel)) {
    // The product never reads it. Only a parseable assistant declaration counts.
    let unpublished;
    try {
      unpublished = JSON.parse(tree.readText(configPath));
    } catch (err) {
      if (!isNoJson(err, tree, configPath)) throw err;
      return { assistant: false, findings: [] };
    }
    if (!hasAssistantBlock(unpublished)) return { assistant: false, findings: [] };
    return {
      assistant: true,
      findings: [
        {
          rule: "manifest.agent-assistant-config-unpublished",
          file: rel,
          detail:
            `cinatra/config.json declares the assistant but does not ship in the published package${notPublishedHow(published.viaDryRun, published.shippedBy)}` +
            `; add "cinatra" to package.json "files" and make sure no .npmignore excludes it.`,
        },
      ],
    };
  }
  let config;
  try {
    config = JSON.parse(tree.readText(configPath));
  } catch (err) {
    if (!isNoJson(err, tree, configPath)) throw err;
    return {
      assistant: false,
      findings: [
        {
          rule: "manifest.agent-assistant-config-invalid",
          file: rel,
          detail: `not valid JSON: ${err instanceof Error ? err.message : String(err)} (the product reads this file of every agent package and refuses the install).`,
        },
      ],
    };
  }
  if (!hasAssistantBlock(config)) return { assistant: false, findings: [] };
  const findings = [];
  const errors = validateAssistantConfig(config, pkg.name);
  if (errors.length > 0) {
    findings.push({
      rule: "manifest.agent-assistant-config-invalid",
      file: rel,
      detail: `the assistant declaration is invalid: ${errors.join("; ")}.`,
    });
  }
  if (hasConnectorExecutorBlock(config)) {
    findings.push({ rule: "manifest.agent-assistant-executor-exclusive", file: rel, detail: `cinatra/config.json ${ASSISTANT_EXECUTOR_EXCLUSION_MESSAGE}.` });
  }
  return { assistant: true, findings };
}

/**
 * Class 4 — the connector's manifest. Returns findings (empty for any other kind).
 * `rules` (from loadLiveRules) carries the SDK's ARTIFACT_WRITING_HOST_PORTS; a
 * caller without it gets the other class 4 findings only.
 */
export function checkConnectorManifestBorder(tree, pkg, rules) {
  const findings = [];
  const cinatra = pkg?.cinatra;
  if (!cinatra || typeof cinatra !== "object" || cinatra.kind !== "connector") return findings;

  if ("produces" in cinatra) {
    findings.push({
      rule: "border.connector-declares-produces",
      file: "package.json",
      detail: "a connector declares cinatra.produces — a connector produces no artifact type; the agent extension whose flow creates the artifact declares what it produces.",
    });
  }
  const oasPath = "cinatra/oas.json";
  if (tree.exists(oasPath)) {
    let oas = null;
    try {
      oas = JSON.parse(tree.readText(oasPath));
    } catch (err) {
      if (!isNoJson(err, tree, oasPath)) throw err;
      oas = null; // a file that does not parse adds no finding here
    }
    const meta = oas?.metadata?.cinatra;
    if (meta && typeof meta === "object" && "produces" in meta) {
      findings.push({
        rule: "border.connector-declares-produces",
        file: "cinatra/oas.json",
        detail: "a connector's cinatra/oas.json declares metadata.cinatra.produces — a connector produces no artifact type.",
      });
    }
  }
  if ("artifact" in cinatra) {
    const block = cinatra.artifact;
    const keys = block && typeof block === "object" && !Array.isArray(block) ? Object.keys(block) : [];
    const named = keys.map((k) =>
      k === "objectTypes" ? "objectTypes (a claimed object type)" : k === "ui" ? "ui (a registered artifact display)" : k,
    );
    findings.push({
      rule: "border.connector-claims-artifact",
      file: "package.json",
      detail: `a connector carries a cinatra.artifact block${named.length ? ` (${named.join(", ")})` : ""} — artifact types and their display belong to an artifact extension, never a connector.`,
    });
  }
  // cinatra#4529: a connector requests no host port whose calls write artifact
  // content (the SDK's ARTIFACT_WRITING_HOST_PORTS). The host grants a port only
  // when requestedHostPorts names it, so the request is the road to the call.
  const writingPorts = rules?.artifactWritingHostPorts ?? [];
  const requested = Array.isArray(cinatra.requestedHostPorts) ? cinatra.requestedHostPorts : [];
  for (const port of writingPorts) {
    if (!requested.includes(port)) continue;
    findings.push({
      rule: "border.connector-requests-artifact-writing-port",
      file: "package.json",
      detail: `a connector requests the host port "${port}" in cinatra.requestedHostPorts, whose calls write artifact content — a connector gives an agent its connection and its tools; the agent files the content.`,
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// 4. Packaging — the published tarball contains exactly the intended files.
// ---------------------------------------------------------------------------

// The suffix can cross slashes, but a dot in the old pattern could
// never consume a line terminator. Only the last eligible prefix matters.
export function isEnvFile(path) {
  if (path.endsWith(".env")) return true;
  // Reserve at least one character for the suffix.
  const prefix = path.slice(0, -1);
  const start = prefix.lastIndexOf("/.env.") + 1;
  if (!start && !prefix.startsWith(".env.")) return false;
  return !/[\r\n\u2028\u2029]/.test(path.slice(start + 5));
}

const FORBIDDEN_PACK_PATTERNS = [
  { re: { test: isEnvFile }, label: "an env file" },
  { re: /(^|\/)\.git(\/|$)/, label: "a .git path" },
  { re: /(^|\/)node_modules(\/|$)/, label: "a vendored node_modules path" },
  { re: /(^|\/)coverage(\/|$)/, label: "a coverage report" },
  { re: { test: (path) => isTestFile(path) && CODE_FILE_RE.test(path) }, label: "a test file" },
  { re: /(^|\/)__tests__(\/|$)/, label: "a __tests__ directory" },
  { re: /(^|\/)\.DS_Store$/, label: "a .DS_Store artifact" },
  { re: /\.log$/, label: "a log file" },
  { re: /(^|\/)\.planning(\/|$)/, label: "a .planning working file" },
];

export function checkPacklist(pkg, { files, error }, hasNpmIgnore) {
  const findings = [];
  // Shared, memoized (`resolvePacklist`) — the SAME list `checkDeclaredLogo`
  // proves the declared logo against, so the two can never disagree about what
  // ships. This is the sole reporter of a dry-run failure.
  if (files === null) {
    findings.push({
      rule: PUBLISHED_FILE_RULES.noList,
      file: "package.json",
      detail: `\`npm pack --dry-run\` failed: ${error}`,
    });
    return findings;
  }
  for (const path of files) {
    for (const { re, label } of FORBIDDEN_PACK_PATTERNS) {
      if (re.test(path)) {
        findings.push({
          rule: PUBLISHED_FILE_RULES.forbidden,
          file: path,
          detail: `published tarball contains ${label} ("${path}") — repo-internal files must never leak into the published package.`,
        });
      }
    }
  }
  if (!pkg.files && !hasNpmIgnore()) {
    findings.push({
      rule: PUBLISHED_FILE_RULES.noAllowlist,
      file: "package.json",
      severity: "advisory",
      detail: 'no package.json "files" allowlist and no .npmignore — npm falls back to its default ignore rules, which is how a regression class (repo-internal files leaking into the package) has happened before. Declare "files" explicitly.',
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// 5. Hygiene for public repos — no private-repo / internal-hostname refs.
// ---------------------------------------------------------------------------

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A private repository's name is matched as a WHOLE name (cinatra#3867): the
// match fails when the name goes on — a name character follows, or a dot and a
// name character (a longer package or repository name: the name followed by
// "-primitives" or by ".pages"). The one dotted suffix that still ends
// the name is ".git". Everything else after it ends the name: the end of the
// text, a slash, a quote, white space, a fragment or query mark, a closing
// bracket, and also any other punctuation (fail closed).
// Nor does it match when a longer owner name stands before it (cinatra#8725): a letter
// or a digit, with or without one hyphen between (`other-` or `x` before the name). An
// underscore, a dot, two hyphens and the end of an escape leave the name on its own.
const REPO_NAME_CHAR = "[A-Za-z0-9_-]";
// Before a name more escapes are read than before an address, where `\v10` can start a folder of a path.
// The name is read without regard to capitals, as GitHub reads it, and with it the letters of the escapes.
const NAME_START = String.raw`(?:(?<![0-9A-Za-z]-?)|(?<=(?:${ESCAPE_END}|\\[bfv0]|\\x[0-9A-Fa-f]{2})-?))`;
const PRIVATE_REPO_NAME_MATCHERS = PRIVATE_ORG_REPO_SLUGS.map((slug) => ({
  slug,
  re: new RegExp(`${NAME_START}${escapeRegExp(slug)}(?!${REPO_NAME_CHAR})(?!\\.(?!git(?!${REPO_NAME_CHAR}))${REPO_NAME_CHAR})`, "i"),
}));

export function checkHygiene(readText, allRelFiles) {
  const findings = [];
  for (const rel of allRelFiles) {
    let text;
    try {
      text = readText(rel);
    } catch {
      continue;
    }
    for (const { slug, re } of PRIVATE_REPO_NAME_MATCHERS) {
      if (re.test(text)) {
        findings.push({
          rule: PUBLISHED_TEXT_RULES.privateRepository,
          file: rel,
          detail: `references non-public org repo "${slug}" — a public extension repo must not name it.`,
        });
      }
    }
    for (const pattern of INTERNAL_HOSTNAME_PATTERNS) {
      if (pattern.test(text)) {
        findings.push({
          rule: PUBLISHED_TEXT_RULES.internalHost,
          file: rel,
          detail: `matches internal-infra hostname pattern ${pattern} — must not appear in a public repo.`,
        });
      }
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// cinatra#3867 — the floor of the known older findings of connectors
// (CONNECTOR_KNOWN_FINDINGS_FLOOR, the node:fs and process.env bans).
//
// TWO RUNS, TWO ANSWERS FOR A LINE WITH NO FINDING:
//   - the SINGLE-PACKAGE run (`--package`, the reusable workflow in the
//     connector's own repository, at a PINNED commit of the application) reads
//     only the lines of its own package. A line of that package with no finding
//     is a NOTE ("cured here"), never a failure: the cure's own pull request
//     must be able to pass while the pinned list still holds the line.
//   - the FLEET run over the materialized tree
//     (`checkKnownFindingsFloorOverTree`, the root unit tier of the
//     application) FAILS on such a line, and on a floored package that is not
//     materialized: there the list's owner drops the line in the same change.
// ---------------------------------------------------------------------------

const KNOWN_FINDINGS_FLOOR_RULES = new Set(["fs-ban.direct-filesystem-access", "env-ban.direct-process-env-access"]);

/**
 * Route a package's findings through the floor. Returns `{ findings, floored,
 * cured }`: `findings` are the ones the floor does not hold, `floored` the ones
 * it holds (each with its `floorKey`), `cured` one note per line of THIS
 * package that no finding matches. Lines of other packages are not read. A
 * package of any other kind than connector gets no floor.
 */
export function applyConnectorKnownFindingsFloor(pkg, findings, CONNECTOR_KNOWN_FINDINGS_FLOOR) {
  const out = { findings: [], floored: [], cured: [] };
  if (pkg?.cinatra?.kind !== "connector") {
    out.findings = [...findings];
    return out;
  }
  const seenKeys = new Set();
  for (const f of findings) {
    const floorKey = `${textOrEmpty(pkg.name)}:${f.file}:${f.rule}`;
    const hard = f.severity !== "advisory" && f.severity !== "info";
    if (hard && KNOWN_FINDINGS_FLOOR_RULES.has(f.rule) && Object.prototype.hasOwnProperty.call(CONNECTOR_KNOWN_FINDINGS_FLOOR, floorKey)) {
      seenKeys.add(floorKey);
      out.floored.push({ ...f, floorKey, detail: `${f.detail} Floored: ${CONNECTOR_KNOWN_FINDINGS_FLOOR[floorKey]}.` });
    } else {
      out.findings.push(f);
    }
  }
  const prefix = `${textOrEmpty(pkg.name)}:`;
  for (const key of Object.keys(CONNECTOR_KNOWN_FINDINGS_FLOOR)) {
    if (!key.startsWith(prefix) || seenKeys.has(key)) continue;
    const rest = key.slice(prefix.length);
    const cut = rest.lastIndexOf(":");
    out.cured.push({
      rule: "floor.connector-known-finding-cured",
      file: rest.slice(0, cut),
      floorKey: key,
      detail: `cured here; the application's list drops the line "${key}" at its next pin (CONNECTOR_KNOWN_FINDINGS_FLOOR only shrinks).`,
    });
  }
  return out;
}

export function staleKnownFinding(note) {
  return {
    rule: "floor.connector-known-finding-stale",
    file: note.file,
    floorKey: note.floorKey,
    detail: `the floor line "${note.floorKey}" matches no finding in the materialized tree — remove it from CONNECTOR_KNOWN_FINDINGS_FLOOR (the floor only shrinks).`,
  };
}

/**
 * The key of a finding in the known-findings list: `rule::file`, and
 * `rule::file::item` when the rule names the crossing inside the file
 * (cinatra#5424), so that a recorded crossing never covers another one.
 */
export function findingKey(f) {
  return f.item === undefined ? `${f.rule}::${f.file}` : `${f.rule}::${f.file}::${f.item}`;
}

export function partitionAgainstBaseline(pkgName, findings, baseline, strict, BASELINE_REL) {
  const warns = (f) => f.severity === "advisory" || f.severity === "info";
  const advisory = findings.filter(warns);
  const hard = findings.filter((f) => !warns(f));
  const name = textOrEmpty(pkgName);
  const recorded = hasOwn(baseline, name) ? baseline[name] : {};
  const blocking = [];
  const known = [];
  const matched = new Set();
  for (const f of hard) {
    const key = findingKey(f);
    if (!strict && Object.prototype.hasOwnProperty.call(recorded, key)) {
      matched.add(key);
      known.push({ ...f, detail: `${f.detail} Recorded; removed by ${recorded[key]}.` });
    } else {
      blocking.push(f);
    }
  }
  if (!strict) {
    for (const key of Object.keys(recorded)) {
      if (matched.has(key)) continue;
      blocking.push({
        rule: "baseline.recorded-finding-gone",
        file: key.slice(key.indexOf("::") + 2).split("::")[0],
        detail: `the list ${BASELINE_REL} records "${key}" (${recorded[key]}) for this package, but the package no longer has that finding: remove the entry from the list (the list only shrinks).`,
      });
    }
  }
  return { blocking, known, advisory };
}
