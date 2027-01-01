import "server-only";

// ---------------------------------------------------------------------------
// The kind role rules at install (cinatra#5304, under #3828).
//
// The install road runs the SAME role rules CI runs for every extension
// repository (`checkKindRoles` in packages/extensions/check/,
// called by scripts/extensions/conformance-gate.mjs), over the package it is
// about to install, and refuses on a finding with the rule's own message. There
// is no second copy of a rule here: this file only reads the two inputs the
// rules take (the parsed package.json and the store's regular files) off
// the materialized store dir.
//
// What is read: the store dir of a registry install is the unpacked package
// tarball, so each regular file in it is a published file. An install from a
// repository or an uploaded archive places every file it was given
// (`wholeTree`, cinatra#5421): the program file rule then judges the files the
// agent ships out of that tree (`agentFilesShippedFromTree` in the shared
// rules), as CI does, not the repository's own tooling. The only file rule (`setup page files`)
// looks at the exact paths of SETUP_PAGE_FILES and at the files under a
// directory of that name, so only those paths are read. Symlinks are not read
// (as in CI).
//
// Stage (cinatra#3828): the seven kind role rules and the agent role rules
// (`checkAgentKindRoles`: an agent declares no host-run code in its manifest,
// no `cinatra.migrationsDir` either). Both read the manifest; the agent rules
// read nothing else. A package with a finding is refused, whatever its name: the
// list of known findings CI keeps (scripts/audit/extension-conformance-known-findings.json)
// is not read here, so no package is excused at install.
// An agent brings no program code: neither a tool module (`cinatra.tools`, or a
// flow step that calls `extension_tool`) nor a renderer component
// (`cinatra.fieldRenderers[].component`). A connector brings the tool, and the
// shared fields draw a step's form. The files such a declaration names are
// program files like any other.
//
// Who meets this road: a package installed while the app runs (the registry,
// a supplied archive or repository, an update). The extensions pinned in the
// two lock files do not: they are built into the image and activated from the
// generated manifest at boot, and boot reconciliation re-activates an installed
// row without this pipeline.
//
// The UI imports rule and the program file rule run here too (cinatra#3828). The
// UI imports rule needs the TypeScript parser. The application already runs it
// (extension-package-store-core.ts imports it, and the generated build config
// keeps it external); this gate hands the same module to the shared rules.
//
// The sharing panels rule and the other role rules (`checkMoreRoleRules`) run here
// too (cinatra#5421): a package of any kind that imports the sharing panels, a
// skill, a workflow or a connector that declares a HITL step, an agent, a skill
// or a workflow that keeps copies of the product's design primitives, and a
// skill or a workflow that keeps a screen file (`.tsx` or `.jsx`, cinatra#3828)
// are refused, and so is a step of the agent's definition file that calls
// `extension_tool`: that file is the one flow the compiler reads.
//
// The fields a connector declares about its tools and its connection
// (cinatra#5317) are judged here too, by the function the manifest generator
// uses (scripts/extensions/lib/connector-connection-fields.mjs): the check's
// `checkManifest` (below) runs it as rule `manifest.connector-connection-fields`,
// as does the check in a connector's own repository.
//
// THE MANIFEST RULES (cinatra#5421): the rules of the conformance check that
// read the manifest and the files it names run here too, by the check's own
// code: `checkManifest` (the `manifest.*` rules per kind: the SDK ABI range,
// an artifact's allowed keys and its `ui` block, a connector's access
// declaration and webhooks, an agent's definition file and assistant
// declaration, the chat views, the LLM provider block and the logo; and the
// connector border rules of its manifest, `border.connector-declares-produces`
// and `border.connector-claims-artifact`), `checkManifestShape` (dependencies,
// requested host ports, server entry, first-party dependencies, setup form,
// artifact descriptor) and `extensionKindFindings`. The shared check gets the store's
// regular files as they are and starts no process (cinatra#7010). When the store
// holds a whole repository, the manifest rules judge every file in it. That
// includes the agent definition and assistant declaration even when the
// `files` field or an ignore file would exclude them from a published package.
// Exceeding a file list limit triggers a warning and does not block installation.
// The rules use the SDK constants the check reads (`manifestRuleValues`).
//
// ONE ENTRY (cinatra#7013): every rule above runs through `packageFindings` of the
// check package. This file calls no rule by itself but the one about sign-in
// methods, whose list is the application's own. What a finding does here is a
// setting: RULES_THAT_ONLY_WARN_AT_INSTALL below names each rule that refuses
// nothing, with its reason, and an advisory finding never refuses. A package that
// nothing refuses is read a second time with every rule (`installCheckWarnings`):
// what that finds is returned as warnings, is written to the server log at once
// (`logCheckWarning` below) and stops no installation. The rules about a finished package (`finished`) judge
// no repository and no uploaded archive: those can hold the sources. Not in that
// entry yet (a next stage): the import rules (`imports.*` but the sharing panels
// and the host peers), the host ports a server entry uses (`ctx.*`), the published
// file list (`packlist.*`), the text rules (`hygiene.*`, `fs-ban.*`, `env-ban.*`),
// the rules on the review and publish steps of a flow and the connector border's
// source rule.
//
// THE EFFECTIVE KIND (cinatra#3828): the rules judge the package by the kind
// the product will treat it as, not only by the manifest. The store places a
// package by the caller's expected kind when one is given (a manifest without
// `cinatra.kind` is accepted then, `extension-package-store.ts`, KIND
// RESOLUTION), so the rules read the manifest with that kind: the caller's
// expected kind, else the manifest's. The store has already refused a manifest
// kind that contradicts the expected kind, and a package with neither, before
// this gate runs, so the kind read here is the one the store accepted.
//
// The refusal deletes the materialized directory exactly as every other refusal
// of the pipeline does: only when this attempt placed it and no other
// installation uses it (`withOwnStoreDirDisposal`, cinatra#6094).
//
// Placement: in the install pipeline's inert window, beside the skill-packaging
// gate, before `beginInstallOp`; a refusal garbage-collects the just-materialized
// dir unless it is the live install's dir.
// ---------------------------------------------------------------------------

import { readFileSync } from "node:fs";
import { socialProviders } from "better-auth/social-providers";
import ts from "typescript";
import { readFile, lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";

import {
  agentFilesShippedFromTree,
  builtInRules,
  connectorConnectionProblems,
  FILE_LIST_RULES,
  isAgentManifest,
  isAgentPack,
  loadTypeScriptParser,
  MORE_ROLE_RULES,
  packageFindings,
  packageTree,
  RULES_BY_PART,
} from "../../packages/extensions/check/src/index.mjs";
import { HEAP_LIMIT_MB, RUN_TIME_LIMIT_MS, superviseThread } from "../../packages/extensions/check/src/supervise.mjs";
import { AGENT_DEFINITION_FILE, forEachNestedObject, isHostPassthroughUrl } from "@cinatra-ai/agents/artifact-binding";
import { categoryTakenProblem } from "@cinatra-ai/extensions/connector-category";
import { CONNECTOR_ACCESS_CONFIG_FORMAT_VERSION, CONNECTOR_ACCESS_SCOPES, PROTECTED_CONNECTOR_SLUGS } from "@cinatra-ai/sdk-extensions/access-config";
import { HOST_DASHBOARD_COMPOSITION_MODULE, HOST_DESIGN_PRIMITIVES_MODULE } from "@cinatra-ai/sdk-extensions/artifact-client-bundle";
import {
  ARTIFACT_ALLOWED_CINATRA_KEYS,
  ARTIFACT_UI_ABI_VERSION,
  ARTIFACT_UI_REGISTRY_ITEM_TYPES,
  ARTIFACT_UI_RESERVED_SLOTS,
  ARTIFACT_UI_SLOTS,
} from "@cinatra-ai/sdk-extensions/artifact-contract";
import { CHAT_VIEWS_ABI_VERSION } from "@cinatra-ai/sdk-extensions/chat-views-contract";
import { HOST_PORT_NAMES } from "@cinatra-ai/sdk-extensions/host-context";
import {
  LLM_CAPABILITIES,
  LLM_PROVIDER_ABI_VERSION,
  LLM_PROVIDER_ID_PATTERN,
  LLM_SKILL_DELIVERY_TRANSPORTS,
  MCP_APPROVAL_MODES,
  NATIVE_MCP_STATUSES,
} from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import { SDK_EXTENSIONS_ABI_VERSION } from "@cinatra-ai/sdk-extensions/register";
import { readConnectorConnectionDeclarationFromStore } from "@/lib/extension-install-canonical-row-deps";

export type KindRoleFinding = { rule: string; file: string; detail: string; item?: string };

/**
 * The values the manifest rules read (cinatra#5421), in the shape
 * `loadLiveRules` (scripts/extensions/lib/conformance-rules.mjs) returns. The
 * check reads these constants from the text of the SDK files; the application
 * does not ship those files, so the install takes the same constants from the
 * SDK itself. A test compares the two readings field by field.
 */
export function manifestRuleValues() {
  const abi = /^(\d+)\.(\d+)\.(\d+)/.exec(SDK_EXTENSIONS_ABI_VERSION);
  return {
    hostPortNames: new Set<string>(HOST_PORT_NAMES),
    artifactAllowedCinatraKeys: new Set<string>(ARTIFACT_ALLOWED_CINATRA_KEYS),
    connectorAccessConfigFormatVersion: CONNECTOR_ACCESS_CONFIG_FORMAT_VERSION,
    artifactUiSlots: new Set<string>(ARTIFACT_UI_SLOTS),
    artifactUiReservedSlots: new Set<string>(ARTIFACT_UI_RESERVED_SLOTS),
    artifactUiAbiVersion: ARTIFACT_UI_ABI_VERSION,
    artifactUiRegistryItemTypes: new Set<string>(ARTIFACT_UI_REGISTRY_ITEM_TYPES),
    artifactUiSdkAbiRange: abi ? `^${abi[1]}.${abi[2]}.${abi[3]}` : null,
    sdkAbiVersion: SDK_EXTENSIONS_ABI_VERSION as string,
    hostDesignPrimitivesModule: HOST_DESIGN_PRIMITIVES_MODULE,
    hostDashboardCompositionModule: HOST_DASHBOARD_COMPOSITION_MODULE,
    chatViewsAbiVersion: CHAT_VIEWS_ABI_VERSION,
    llmProviderAbiVersion: LLM_PROVIDER_ABI_VERSION as number,
    llmProviderIdPattern: LLM_PROVIDER_ID_PATTERN as string,
    llmCapabilities: [...LLM_CAPABILITIES] as string[],
    nativeMcpStatuses: new Set<string>(NATIVE_MCP_STATUSES),
    mcpApprovalModes: new Set<string>(MCP_APPROVAL_MODES),
    llmSkillDeliveryTransports: new Set<string>(LLM_SKILL_DELIVERY_TRANSPORTS),
  };
}

/** Refusal raised when a package breaks a kind role rule. */
export class KindRoleRuleError extends Error {
  readonly findings: KindRoleFinding[];
  constructor(message: string, findings: KindRoleFinding[]) {
    super(`[kind-role-rules] ${message}`);
    this.name = "KindRoleRuleError";
    this.findings = findings;
  }
}

/** What fails at an entry of the package says its path there. The file system says the path in the store, and JSON says none. */
const failedAt = (rel: string, failure: unknown) => Object.assign(failure as Error, { file: rel });

/**
 * The regular files at and below `rel`, added to `out`. Every failure to read an
 * entry ends the check, so the install is refused. One list is filled file by
 * file: a list spread into a call's arguments overflows the stack on a very large
 * folder.
 */
async function regularFilesUnder(storeDir: string, rel: string, sizes: Map<string, number>, out: string[] = []): Promise<string[]> {
  const read = <T>(entry: Promise<T>) => entry.catch((err: unknown): never => {
    throw failedAt(rel || ".", err);
  });
  const st = await read(lstat(path.join(storeDir, rel)));
  if (st.isFile()) {
    sizes.set(rel, st.size);
    out.push(rel);
    return out;
  }
  if (!st.isDirectory()) return out;
  // Only the names: with the types it can fail at an entry, and the failure would say the folder.
  for (const name of await read(readdir(path.join(storeDir, rel)))) {
    await regularFilesUnder(storeDir, rel ? `${rel}/${name}` : name, sizes, out);
  }
  return out;
}

/**
 * The application's own rule: only it has the list of sign-in methods. The shared manifest
 * rule already reports a malformed list, so such a list is not judged here.
 */
export function unknownSignInMethodFindings(signInMethods: unknown): KindRoleFinding[] {
  if (!Array.isArray(signInMethods) || connectorConnectionProblems({ signInMethods }, undefined).length) return [];
  const findings: KindRoleFinding[] = [];
  for (const id of signInMethods) {
    if (!Object.hasOwn(socialProviders, id)) {
      findings.push({
        rule: "manifest.connector-connection-fields",
        file: "package.json",
        detail: `${JSON.stringify(id)} is not a sign-in method this Cinatra knows.`,
      });
    }
  }
  return findings;
}

/**
 * The calls of a flow that the step rule reads at install: the API steps among
 * the components the compiler walks whose URL passes the compiler's own
 * passthrough check. A request to another address and a payload are no call.
 * The compiler refuses every other written form of that URL.
 */
function passthroughCalls(flow: unknown, visit: (step: Record<string, unknown>) => void): void {
  forEachNestedObject(flow, (step) => {
    if (step.component_type === "ApiNode" && isHostPassthroughUrl(step.url)) visit(step);
  });
}

/**
 * The package materialized at `storeDir`, as the rules read it: its files, its manifest
 * with the kind the product treats it as, and what each call of the entry is given.
 * Null without a package.json.
 *
 * A file is opened only when a rule reads it.
 */
async function readStorePackage(storeDir: string, expectedKind?: string) {
  let raw: string;
  let pkg;
  try {
    raw = await readFile(path.join(storeDir, "package.json"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw failedAt("package.json", err);
  }
  try {
    pkg = JSON.parse(raw);
  } catch (err) {
    throw failedAt("package.json", err);
  }
  const block = pkg !== null && typeof pkg === "object" && !Array.isArray(pkg) && pkg.cinatra !== null && typeof pkg.cinatra === "object" && !Array.isArray(pkg.cinatra) ? pkg.cinatra : null;
  const declaredKind = typeof block?.kind === "string" ? block.kind : undefined;
  // The rules read the manifest as the product treats it: with the kind the store accepted.
  const kind = expectedKind ?? declaredKind;
  const judged = kind === undefined ? pkg : { ...pkg, cinatra: { ...(block ?? {}), kind } };
  // Every file of the package is listed, a `node_modules` folder too (bundled code
  // in an agent is program code). A file is read only when a rule reads it.
  const sizes = new Map<string, number>();
  const files = (await regularFilesUnder(storeDir, "", sizes)).sort();
  const open = (rel: string) => {
    try {
      return readFileSync(path.join(storeDir, rel));
    } catch (err) {
      throw failedAt(rel, err);
    }
  };
  const tree = packageTree(
    files.map((rel) => ({
      path: rel,
      size: sizes.get(rel) ?? 0,
      get bytes() {
        return open(rel);
      },
    })),
  );
  return {
    judged,
    block,
    kind,
    files,
    sizes,
    tree,
    judgedAsAgent: isAgentPack(kind, files.map((rel) => ({ rel }))),
    // Bundled code is no code of the package.
    code: files.filter((rel) => !rel.split("/").includes("node_modules")),
  };
}

/**
 * The kind role findings of the package materialized at `storeDir`. A store
 * dir without a package.json has no manifest for these rules to read; the
 * skill-packaging verdict, which runs just before, refuses such a package.
 */
export async function readKindRoleFindingsFromStore(storeDir: string, expectedKind?: string, wholeTree = false): Promise<KindRoleFinding[]> {
  const store = await readStorePackage(storeDir, expectedKind);
  if (store === null) return [];
  const { judged, block, kind, files, code, tree, judgedAsAgent } = store;
  // The shared rules use the application's own copy of the parser.
  loadTypeScriptParser(() => ts);
  const found: Array<KindRoleFinding & { severity?: string }> = packageFindings(tree, judged, {
    rules: manifestRuleValues(),
    code,
    // It reads and parses files, so it is a function: the limits are logged before.
    shipped: (): string[] => (wholeTree && judgedAsAgent ? agentFilesShippedFromTree(judged, files, (rel: string) => tree.readText(rel)) : files),
    // The step rule reads the one flow the compiler reads, and its calls only,
    // and only for an agent: nothing compiles a definition of another kind.
    stepReading: { isFlowFile: (rel: string) => isAgentManifest(judged) && rel === AGENT_DEFINITION_FILE, walkFlow: passthroughCalls },
    unusedRules: NOT_RUN_AT_INSTALL,
    // No installation has refused a package for the capitals of a name in an import so far
    // (cinatra#7013). The rule itself refuses for the other names it reads.
    importedNames: false,
    onFileList: (limits: KindRoleFinding[]) => limits.forEach((limit) => logCheckWarning({ name: judged?.name, version: judged?.version, files: new Set() }, limit)),
  });
  // One fault, one finding: where the manifest rules already report a
  // definition that does not parse, the step rule does not report it again.
  const definitionReported = found.some((f) => f.rule === "manifest.agent-oas-invalid-json");
  return [
    ...found
      .filter((f) => f.severity !== "advisory" && !WARNS_ONLY.has(f.rule))
      .filter((f) => !(definitionReported && f.rule === MORE_ROLE_RULES.extensionToolStep && f.file === AGENT_DEFINITION_FILE && f.item === "json"))
      .map(({ rule, file, detail, item }) => ({ rule, file, detail, ...(item ? { item } : {}) })),
    // The list of sign-in methods is this application's own, so the rule about it stays here.
    ...(kind === "connector" ? unknownSignInMethodFindings(block?.signInMethods) : []),
  ];
}

/**
 * The rules that refuse no install, each group with its reason. This is the one
 * list of them: a rule that is not here refuses, unless its finding is a warning
 * by itself. Their findings are returned and logged as warnings of a package that these
 * rules do not refuse (`installCheckWarnings`); those of the file limits are logged for a refused one too.
 *
 * The manifest rules among them ask a question that an installed package answers
 * otherwise. The store folder holds the unpacked tarball, or every file a
 * repository or an archive gave, and a named file that is not there has a rule of
 * its own (`*-unresolved`, `manifest.agent-missing-oas`). One rule about shipping
 * refuses all the same, `manifest.agent-oas-unpublished`: every regular file of the
 * folder counts as shipped there, so it says that `cinatra/oas.json` is no regular
 * file and no assistant is declared.
 */
export const RULES_THAT_ONLY_WARN_AT_INSTALL: ReadonlyArray<{ rules: readonly string[]; reason: string }> = [
  {
    rules: [
      "manifest.logo-out-of-scope",
      "manifest.artifact-ui-entry-out-of-scope",
      "manifest.artifact-ui-registry-item-entry-out-of-scope",
      "manifest.chat-views-entry-out-of-scope",
      "manifest.agent-assistant-config-unpublished",
    ],
    reason: "They ask whether npm would publish a file. At install the file is there or it is not, and other rules judge that.",
  },
  {
    rules: ["manifest.artifact-ui-exports-invalid", "manifest.artifact-ui-exports-missing", "manifest.artifact-ui-entry-not-exported"],
    // Proof: src/lib/__tests__/made-up-extension-border-proof.test.ts, `artifact.renderer-resolution`.
    reason: "Only the build of the application imports a display by the name in `exports` (cinatra#3025). An artifact installed later is reached through its client bundle.",
  },
  {
    rules: ["manifest.connector-access-config-scope-xor"],
    reason: 'The product reads a declaration without a scope as `default: "admin"` (packages/sdk-extensions/src/access-config.ts), and its own access gate refuses one with both.',
  },
  { rules: [MORE_ROLE_RULES.uiDependency], reason: "Packages still depend on a UI package; cinatra#5107 removes the last ones." },
  { rules: RULES_BY_PART.license, reason: "The license is a matter of publishing. An installed package runs without it." },
  { rules: RULES_BY_PART.readme, reason: "The README is a matter of publishing. An installed package runs without it." },
  { rules: RULES_BY_PART.manifestValues, reason: "Other functions of the installation judge the same, each named at its rule in the check package, with sentences of their own." },
  { rules: RULES_BY_PART.sdkCopy, reason: "The package store refuses a declared one itself (`validateBundledDependencies`). No installation has refused a copy that is only in the files." },
  { rules: RULES_BY_PART.finished, reason: "The package store judges the libraries and the start file itself, and the length of a path is judged where the installation packs the files." },
  { rules: RULES_BY_PART.connectorWork, reason: "No installation has refused this so far, and this list adds no refusal (cinatra#7013)." },
  { rules: ["border.connector-requests-artifact-writing-port"], reason: "No installation has refused this so far, and this list adds no refusal (cinatra#7013)." },
  { rules: RULES_BY_PART.hostPeerImport, reason: "No installation has refused this so far, and this list adds no refusal (cinatra#7013)." },
  { rules: RULES_BY_PART.agentFlow, reason: "The check gives them as warnings only. The installation compiles the flow itself and refuses there what it cannot run." },
  { rules: FILE_LIST_RULES, reason: "An installation has no limit of its own for the list of files; a list beyond the limits is logged." },
];

const WARNS_ONLY: ReadonlySet<string> = new Set(RULES_THAT_ONLY_WARN_AT_INSTALL.flatMap(({ rules }) => rules));
const FILE_LIMITS: ReadonlySet<string> = new Set(FILE_LIST_RULES);
const NOT_RUN_AT_INSTALL: ReadonlySet<string> = new Set([...WARNS_ONLY].filter((rule) => !FILE_LIMITS.has(rule)));

/** Every value that a rule compares with: also those that only the rules read which refuse no install. */
const allRuleValues = () => ({ ...builtInRules(), ...manifestRuleValues(), connectorAccessScopes: [...CONNECTOR_ACCESS_SCOPES], protectedConnectorSlugs: PROTECTED_CONNECTOR_SLUGS });

/** One thing the check says about a package that installs. `message` can quote a file of the package. */
export type InstallCheckWarning = { rule: string; severity: "warning"; file?: string; line?: number; message: string; fix: string };

/** The warnings of the check. The other two states say that the look was not finished: they are no package without warnings. */
export type InstallCheckWarnings = { state: "checked"; warnings: InstallCheckWarning[] } | { state: "could-not-run" } | { state: "stopped-after-20-seconds" };

/**
 * Starts the thread of the second reading. It stands by itself, with the address written out: only so does
 * the build of the application put the thread and what it imports in the server. Called from inside a long
 * function, the build copied the one file alone, and no reading ran (seen in the output of `next build`).
 */
function startReading(workerData: object): Worker {
  return new Worker(new URL("./extension-install-check-worker.mjs", import.meta.url), { workerData, resourceLimits: { maxOldGenerationSizeMb: HEAP_LIMIT_MB } });
}

/**
 * What the check finds in a package that its rules do not refuse: every rule runs, also those
 * that refuse no install, and each finding is a warning. Only the rules about a finished
 * package are left out for a repository or an uploaded archive (`wholeTree`). A failure and the
 * end of the time are answers here and are not thrown, so the installation goes on.
 *
 * The rules run in a thread of their own, which is ended after 20 seconds whatever it does.
 *
 * Every install road gets its warnings here, and they are in the server log when this ends. A line
 * says what the check found, not that the package is there: a later step can still refuse it.
 */
export async function installCheckWarnings(input: { storeDir: string; packageName: string; packageVersion?: string; expectedKind?: string; wholeTree?: boolean }): Promise<InstallCheckWarnings> {
  const checked: CheckedPackage = { name: input.packageName, version: input.packageVersion, files: new Set() };
  let store: Awaited<ReturnType<typeof readStorePackage>> = null;
  try {
    store = await readStorePackage(input.storeDir, input.expectedKind);
    if (store === null) throw Object.assign(new Error("there is no package.json"), { file: "package.json" });
    const { files, sizes, judged, code, judgedAsAgent } = store;
    checked.files = new Set(files);
    const workerData = {
      storeDir: input.storeDir,
      files: files.map((rel) => ({ path: rel, size: sizes.get(rel) ?? 0 })),
      judged,
      code,
      shippedFromTree: input.wholeTree === true && judgedAsAgent,
      rules: allRuleValues(),
      finished: !input.wholeTree,
    };
    const answer = await superviseThread(() => () => startReading(workerData), { timeoutMs: RUN_TIME_LIMIT_MS });
    if (answer.state === "stopped-after-20-seconds") {
      write(checked, "stopped after 20 seconds; this is no clean result");
      return { state: "stopped-after-20-seconds" };
    }
    if (!Array.isArray(answer.findings)) {
      logCheckNotRun(checked, answer.findings?.failedAt);
      return { state: "could-not-run" };
    }
    const warnings = answer.findings.map((finding: object) => ({ ...finding, severity: "warning" }) as InstallCheckWarning);
    // The reading that refuses has logged the limits of the file list already.
    for (const warning of warnings) if (!FILE_LIMITS.has(warning.rule)) logCheckWarning(checked, warning);
    return { state: "checked", warnings };
  } catch (thrown) {
    // Until the files are listed only the reading of them can fail, and the path it says is one it read.
    if (store === null) checked.files = new Set([(thrown as { file: string }).file]);
    logCheckNotRun(checked, thrown);
    return { state: "could-not-run" };
  }
}

/**
 * Refuses the install on a kind role finding; GCs the store dir unless it is the live one.
 * Answers with the warnings of a package it does not refuse.
 */
export async function enforceKindRoleRulesInertly(
  deps: { gcStoreDir?: (storeDir: string) => Promise<void> },
  input: { storeDir: string; packageName: string; packageVersion?: string; orgId?: string | null; isLiveDigest: () => boolean; expectedKind?: string; wholeTree?: boolean },
): Promise<InstallCheckWarnings> {
  let findings: KindRoleFinding[] = [];
  let failure: unknown = null;
  try {
    findings = await readKindRoleFindingsFromStore(input.storeDir, input.expectedKind, input.wholeTree);
    // cinatra#7137: a category has one category connector. Read only for a package
    // whose own form is right. Without an organization it counts for everybody.
    if (findings.length === 0) {
      const declaration = await readConnectorConnectionDeclarationFromStore(input.storeDir, input.expectedKind);
      // A connector whose package.json cannot be read here cannot be judged.
      if (declaration === undefined && input.expectedKind === "connector") {
        throw new Error(`cannot judge ${input.packageName}: its package.json could not be read`);
      }
      const detail = await categoryTakenProblem({
        packageName: input.packageName,
        organizationId: input.orgId ?? null,
        declaration,
      });
      if (detail) findings = [{ rule: "category.one-connector", file: "package.json", detail }];
    }
  } catch (err) {
    failure = err;
  }
  if (failure === null && findings.length === 0) return installCheckWarnings(input);
  if (deps.gcStoreDir && !input.isLiveDigest()) {
    try {
      await deps.gcStoreDir(input.storeDir);
    } catch {
      /* best-effort GC — a leftover dir is recovered by a later retry's gate. */
    }
  }
  if (failure !== null) throw failure;
  const detail = findings.map((f) => `  [${f.rule}] ${f.file}: ${f.detail}`).join("\n");
  throw new KindRoleRuleError(`refusing to install ${input.packageName}:\n${detail}`, findings);
}

// ---------------------------------------------------------------------------
// What the extension check found, in the server log (cinatra#7013). Every install road comes
// here through `installCheckWarnings`. A package that these rules refuse has no line, but for
// the limits of the file list, which the reading that refuses writes.
// A line holds the name and the version of the package, the id of the rule and the path of a
// file of the package with its line. The sentence of a rule can quote a file, so no line holds
// it: it is in the result of the installation. The other text of a package is written only in
// the form of what it stands for, so that a package cannot write a line of its own.

// npm takes a name of at most 214 characters and a version of at most 256.
const PACKAGE_NAME = /^(?=.{1,214}$)(?:@[a-z0-9~-][\w.~-]*\/)?[a-z0-9~-][\w.~-]*$/i;
const PACKAGE_VERSION = /^[\w.+-]{1,256}$/; // One word: a repository or an archive can have a version that is not in the form of npm.
const RULE_ID = /^[a-z0-9-]+\.[a-z0-9-]+$/;

/** The package a line is about. `files` are the paths of its files, as far as they are known. */
type CheckedPackage = { name: unknown; version: unknown; files: ReadonlySet<string> };
type Place = { file?: unknown; line?: unknown };

const inForm = (value: unknown, form: RegExp, otherwise: string) => (typeof value === "string" && form.test(value) ? value : otherwise);

/** The path and the line where the path is one of a file of the package, with each control character written out; else nothing. */
function placeIn(files: ReadonlySet<string>, { file, line }: Place): string {
  if (typeof file !== "string" || !files.has(file)) return "";
  const shown = file.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
  return Number.isSafeInteger(line) ? `${shown}:${line}` : shown;
}

function write({ name, version }: CheckedPackage, text: string): void {
  try {
    console.warn(`[extension-check] ${inForm(name, PACKAGE_NAME, "unknown package")}@${inForm(version, PACKAGE_VERSION, "unknown version")}: ${text}`);
  } catch {
    /* A log that fails stops no installation, and there is no other place to say it. */
  }
}

/** One line for one warning. Two warnings that give the same line are two lines. */
function logCheckWarning(checked: CheckedPackage, warning: Place & { rule: string }): void {
  const place = placeIn(checked.files, warning);
  write(checked, `warning [${inForm(warning.rule, RULE_ID, "unknown rule")}]${place && ` ${place}`}`);
}

/** The line for a look for warnings that was not finished. `failure` is what it threw, which can be anything. */
function logCheckNotRun(checked: CheckedPackage, failure: unknown): void {
  let place = "";
  try {
    place = placeIn(checked.files, failure as Place);
  } catch {
    /* Nothing can be read of it: the line stands without a place. */
  }
  write(checked, `could not run${place && ` at ${place}`}; this is no clean result`);
}
