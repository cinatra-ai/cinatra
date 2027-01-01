import "server-only";

// ---------------------------------------------------------------------------
// The kind role rules at install (cinatra#5304, under #3828).
//
// The install road runs the SAME role rules CI runs for every extension
// repository (`checkKindRoles` in packages/extensions/check/,
// called by scripts/extensions/conformance-gate.mjs), over the package it is
// about to install, and refuses on a finding with the rule's own message. There
// is no second copy of a rule here: the reading
// (extension-install-check-reading.mjs) takes the two inputs of the rules (the parsed
// package.json and the store's regular files) off the materialized store dir, in a thread
// with a time limit. A package that is not read to its end there is refused.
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
// A file list beyond the limits of the check does not block an installation.
// The rules use the SDK constants the check reads (`manifestRuleValues`).
//
// ONE ENTRY (cinatra#7013): every rule above runs through `packageFindings` of the
// check package. This file calls no rule by itself but the one about sign-in
// methods, whose list is the application's own. What a finding does here is a
// setting: RULES_THAT_REFUSE_NO_INSTALL below names each rule that refuses
// nothing, with its reason, and an advisory finding never refuses. An installation
// says nothing about what those rules would find: the check in the repository of the
// extension and the one at a submission to the marketplace report it. A part of the
// check is not run here when every rule of it is in that list.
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

import { socialProviders } from "better-auth/social-providers";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";

import {
  FILE_LIST_RULES,
  MORE_ROLE_RULES,
  RULES_BY_PART,
  RULES_THAT_REFUSE_ONLY_BEFORE_AN_INSTALLATION,
  ScannerError,
} from "../../packages/extensions/check/src/index.mjs";
import { HEAP_LIMIT_MB, OUT_OF_MEMORY, RUN_TIME_LIMIT_MS, superviseThread } from "../../packages/extensions/check/src/supervise.mjs";
import { AGENT_DEFINITION_FILE, HOST_PASSTHROUGH_URL } from "@cinatra-ai/agents/artifact-binding";
import { categoryTakenProblem } from "@cinatra-ai/extensions/dependency-closure";
import { CONNECTOR_ACCESS_CONFIG_FORMAT_VERSION } from "@cinatra-ai/sdk-extensions/access-config";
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

/** Refusal raised when the package could not be read to the end. `reason` is a sentence of its own. */
export class PackageNotReadError extends Error {
  readonly reason: string;
  constructor(packageName: string, reason: string) {
    super(`refusing to install ${packageName}: ${reason}`);
    this.name = "PackageNotReadError";
    this.reason = reason;
  }
}

/** The application's own rule: only it has the list of sign-in methods. The reading gives the well-formed list of a connector. */
export function unknownSignInMethodFindings(signInMethods: unknown): KindRoleFinding[] {
  if (!Array.isArray(signInMethods)) return [];
  return signInMethods
    .filter((id: string) => !Object.hasOwn(socialProviders, id))
    .map((id) => ({ rule: "manifest.connector-connection-fields", file: "package.json", detail: `${JSON.stringify(id)} is not a sign-in method this Cinatra knows.` }));
}

/**
 * The rules that refuse no install, each group with its reason. This is the one
 * list of them: a rule that is not here refuses, unless its finding is a warning
 * by itself. An installation drops their findings.
 *
 * The manifest rules among them ask a question that an installed package answers
 * otherwise. The store folder holds the unpacked tarball, or every file a
 * repository or an archive gave, and a named file that is not there has a rule of
 * its own (`*-unresolved`, `manifest.agent-missing-oas`). One rule about shipping
 * refuses all the same, `manifest.agent-oas-unpublished`: every regular file of the
 * folder counts as shipped there, so it says that `cinatra/oas.json` is no regular
 * file and no assistant is declared.
 */
export const RULES_THAT_REFUSE_NO_INSTALL: ReadonlyArray<{ rules: readonly string[]; reason: string }> = [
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
  {
    rules: ["manifest.context-slot-fit"],
    reason: "The install pipeline refuses this itself, with the same functions and its own message (src/lib/extension-install-pipeline.ts).",
  },
  { rules: RULES_BY_PART.license, reason: "The license is a matter of publishing. An installed package runs without it." },
  { rules: RULES_BY_PART.readme, reason: "The README is a matter of publishing. An installed package runs without it." },
  { rules: RULES_BY_PART.manifestValues, reason: "Other functions of the installation judge the same, each named at its rule in the check package, with sentences of their own." },
  { rules: RULES_BY_PART.sdkCopy, reason: "The package store refuses a declared one itself (`validateBundledDependencies`). No installation has refused a copy that is only in the files." },
  { rules: RULES_BY_PART.finished, reason: "The package store judges the libraries and the start file itself, and the length of a path is judged where the installation packs the files." },
  { rules: RULES_BY_PART.connectorWork, reason: "No installation has refused this so far, and this list adds no refusal (cinatra#7013)." },
  { rules: ["border.connector-requests-artifact-writing-port"], reason: "No installation has refused this so far, and this list adds no refusal (cinatra#7013)." },
  { rules: RULES_BY_PART.hostPeerImport, reason: "No installation has refused this so far, and this list adds no refusal (cinatra#7013)." },
  {
    rules: RULES_THAT_REFUSE_ONLY_BEFORE_AN_INSTALLATION,
    reason: "The check in the repository of the extension and the one at a submission refuse by them. Versions that are installed or published already stay usable (cinatra#7019), and the installation compiles a flow itself.",
  },
  { rules: RULES_BY_PART.source, reason: "No installation has refused this so far, and this list adds no refusal (cinatra#7013). A built start file also holds the code of its libraries." },
  { rules: RULES_BY_PART.connectorSource, reason: "No installation has refused this so far, and this list adds no refusal (cinatra#7013). The recorded uses of the known connectors are not at hand." },
  { rules: RULES_BY_PART.publishedFiles, reason: "What npm publishes is a matter of publishing. An installed package runs with a file too many." },
  { rules: RULES_BY_PART.publishedText, reason: "What a public repository must not name is a matter of publishing. An installed package runs with it." },
  { rules: RULES_BY_PART.flowSteps, reason: "No installation has refused this so far, and this list adds no refusal (cinatra#7013). The recorded exceptions of the known agents are not at hand." },
  { rules: RULES_BY_PART.importedNames, reason: "No installation has refused a package for the capitals of a name in an import so far (cinatra#7013). The rule itself refuses for the other names that it reads." },
  { rules: FILE_LIST_RULES, reason: "An installation has no limit of its own for the list of files." },
];

const NOT_RUN_AT_INSTALL: ReadonlySet<string> = new Set(RULES_THAT_REFUSE_NO_INSTALL.flatMap(({ rules }) => rules));

/**
 * Starts the thread that reads a package. It stands by itself, with the address written out: only so does
 * the build of the application put the thread and what it imports in the server. Called from inside a long
 * function, the build copied the one file alone, and no reading ran (seen in the output of `next build`).
 */
function startReading(workerData: object): Worker {
  return new Worker(new URL("./extension-install-check-worker.mjs", import.meta.url), { workerData, resourceLimits: { maxOldGenerationSizeMb: HEAP_LIMIT_MB } });
}

type PackageToRead = { storeDir: string; packageName: string; expectedKind?: string; wholeTree?: boolean; /** The hash of its content in the store. */ contentHash?: string; /** The organization it is installed for; none means everybody. */ orgId?: string | null };
type Failure = { kind: string; message: string; code?: string };
/** What the thread answers: the findings that refuse the package, or why it could not be read. */
type Reading = { refusals: KindRoleFinding[]; signInMethods?: unknown } | { failure: Failure };

/** The failure of the thread as an error of this one, with the class that its callers ask for. */
function asError({ kind, message, code }: Failure): Error {
  const error = kind === "scanner" ? new ScannerError(message) : kind === "range" ? new RangeError(message) : new Error(message);
  return Object.assign(error, code === undefined ? {} : { code });
}

/**
 * The findings that refuse the package. It is read in one thread, which is ended after 20 seconds
 * whatever it does.
 *
 * It throws what the reading threw, and `PackageNotReadError` where the reading did not end: a
 * package that was not read is not installed.
 */
async function readPackage(input: PackageToRead): Promise<KindRoleFinding[]> {
  let loaded = false;
  const workerData = {
    storeDir: input.storeDir,
    expectedKind: input.expectedKind,
    wholeTree: input.wholeTree === true,
    rules: manifestRuleValues(),
    notRunAtInstall: NOT_RUN_AT_INSTALL,
    definitionFile: AGENT_DEFINITION_FILE,
    passthroughUrl: HOST_PASSTHROUGH_URL,
  };
  const answer = await superviseThread(() => () => startReading(workerData), {
    timeoutMs: RUN_TIME_LIMIT_MS,
    onPart: () => void (loaded = true),
  });
  if (answer.state !== "checked") {
    const why =
      answer.state === "stopped-after-20-seconds"
        ? "did not end within 20 seconds"
        : answer.reason.startsWith(OUT_OF_MEMORY)
          ? "ran out of memory"
          : loaded
            ? "failed"
            : "did not load";
    throw new PackageNotReadError(input.packageName, `the check of its files ${why}.`);
  }
  const reading = answer.findings as Reading;
  if ("failure" in reading) throw asError(reading.failure);
  return [...reading.refusals, ...unknownSignInMethodFindings(reading.signInMethods)];
}

/**
 * The kind role findings of the package materialized at `storeDir`. A store
 * dir without a package.json has no manifest for these rules to read; the
 * skill-packaging verdict, which runs just before, refuses such a package.
 */
export async function readKindRoleFindingsFromStore(storeDir: string, expectedKind?: string, wholeTree = false): Promise<KindRoleFinding[]> {
  return readPackage({ storeDir, packageName: "the package", expectedKind, wholeTree });
}

type EarlierReading = { contentHash: string; expectedKind?: string };
// On globalThis: the server can hold this file more than once, and the installation runs in another copy than the action.
const GLOBAL = globalThis as { __cinatraEarlierPackageReading?: AsyncLocalStorage<EarlierReading> };
const earlierReading = (GLOBAL.__cinatraEarlierPackageReading ??= new AsyncLocalStorage());

/**
 * Checks the package and, when it is not refused, runs `work`. An installation of the same content in
 * `work` does not read it again: a second reading could be stopped where the first was not.
 */
export async function withPackageRead<T>(input: PackageToRead & { contentHash: string }, work: () => Promise<T>): Promise<T> {
  await checkPackageAtInstall(input);
  return earlierReading.run({ contentHash: input.contentHash, expectedKind: input.expectedKind }, work);
}

const refusalOf = (packageName: string, findings: KindRoleFinding[]) =>
  new KindRoleRuleError(`refusing to install ${packageName}:\n${findings.map((f) => `  [${f.rule}] ${f.file}: ${f.detail}`).join("\n")}`, findings);

/** Refuses the package for its content. Content that an earlier reading did not refuse is not read again. */
async function readContentAtInstall(input: PackageToRead): Promise<void> {
  const earlier = earlierReading.getStore();
  if (earlier && !input.wholeTree && earlier.contentHash === input.contentHash && earlier.expectedKind === input.expectedKind) return;
  const refusals = await readPackage(input);
  if (refusals.length > 0) throw refusalOf(input.packageName, refusals);
}

/**
 * What the connector package at `storeDir` says about its category (`cinatra.category`), `null` where it
 * says nothing or is no connector (cinatra#7137). The kind is the one it is installed as, else its own.
 */
export async function categoryOfPackage(storeDir: string, expectedKind?: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path.join(storeDir, "package.json"), "utf8");
  } catch (err) {
    // The store refuses a package without the file. Any other failure to read it is not "no category".
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return null;
  }
  const { cinatra } = JSON.parse(text) as { cinatra?: { kind?: unknown; category?: unknown } };
  return (expectedKind ?? cinatra?.kind) === "connector" ? (cinatra?.category ?? null) : null;
}

/**
 * Refuses the package on a kind role finding, where it could not be read, and where its category has
 * another category connector (cinatra#7137). Deletes nothing.
 */
export async function checkPackageAtInstall(input: PackageToRead): Promise<void> {
  await readContentAtInstall(input);
  // It depends on what is installed now, so no earlier reading of the package answers it.
  const detail = await categoryTakenProblem({
    packageName: input.packageName,
    organizationId: input.orgId ?? null,
    category: await categoryOfPackage(input.storeDir, input.expectedKind),
  });
  if (detail) throw refusalOf(input.packageName, [{ rule: "category.one-connector", file: "package.json", detail }]);
}

/**
 * The same for the store dir of an installation: a refusal GCs it unless it is the live one.
 */
export async function enforceKindRoleRulesInertly(
  deps: { gcStoreDir?: (storeDir: string) => Promise<void> },
  input: PackageToRead & { isLiveDigest: () => boolean },
): Promise<void> {
  try {
    await checkPackageAtInstall(input);
  } catch (refusal) {
    if (deps.gcStoreDir && !input.isLiveDigest()) {
      try {
        await deps.gcStoreDir(input.storeDir);
      } catch {
        /* best-effort GC — a leftover dir is recovered by a later retry's gate. */
      }
    }
    throw refusal;
  }
}
