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
// NOT YET AT INSTALL: the agent rule's crossings for a tool module
// (`cinatra.tools`) and for a renderer component (`cinatra.fieldRenderers[].component`).
// The product still runs both for an agent (the extension tool dispatch, the
// agent's own gate component); the generic host steps (cinatra#5571) and the
// A2UI step drawing (cinatra#5290) replace them, and core's own check
// (src/lib/__tests__/made-up-extension-border-proof.test.ts) proves today that a
// made-up agent using both installs and runs. CI records the pinned ones
// (cinatra#5107). They join this road with those issues.
// Who meets this road: a package installed while the app runs (the registry,
// a supplied archive or repository, an update). The extensions pinned in the
// two lock files do not: they are built into the image and activated from the
// generated manifest at boot, and boot reconciliation re-activates an installed
// row without this pipeline. So the pinned agents with recorded findings
// (cinatra#5107) still boot; a runtime install or update of such a version is
// refused with the rule named.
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
// are refused. NOT YET AT INSTALL of these: a flow step that calls `extension_tool`
// (it stands with the tool module it runs, above) and a dependency on a UI
// package (cinatra#5107 removes the last ones).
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
// Advisory findings and the ten rules below do not block installation.
// MANIFEST_RULES_NOT_AT_INSTALL explains each exception (shipping, the
// build road's exports, an access declaration without a scope, the LLM
// provider list). NOT AT INSTALL (other parts of the check, a next stage): the
// import rules (`imports.*`), the host ports a server entry uses (`ctx.*`), the
// published file list (`packlist.*`), the text rules (`hygiene.*`,
// `fs-ban.*`, `env-ban.*`), the connector border's source rule and the host
// peer import rule.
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

import {
  agentFilesShippedFromTree,
  checkAgentKindRoles,
  checkKindRoles,
  checkManifest,
  checkManifestShape,
  connectorConnectionProblems,
  extensionKindFindings,
  checkMoreRoleRules,
  fileListFindings,
  isAgentPack,
  loadTypeScriptParser,
  MORE_ROLE_RULES,
  packageTree,
  programFileInAgentFindings,
  SETUP_PAGE_FILES,
  SHARING_PANELS_SPECIFIERS,
  sharingPanelsImportFindings,
  uiImportFindings,
} from "../../packages/extensions/check/src/index.mjs";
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
  LLM_PROVIDERS,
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
    llmProviders: new Set<string>(LLM_PROVIDERS),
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

/**
 * The regular files at and below `rel`, added to `out`. With `optional`, `rel`
 * is a path the caller looks for and nothing may stand there; an entry a folder
 * listed must be there. Every other failure ends the check, so the install is
 * refused. One list is filled file by file: a list spread into a call's
 * arguments overflows the stack on a very large folder.
 */
async function regularFilesUnder(storeDir: string, rel: string, sizes?: Map<string, number>, optional = false, out: string[] = []): Promise<string[]> {
  let st;
  try {
    st = await lstat(path.join(storeDir, rel));
  } catch (err) {
    // ENOTDIR: a file stands where a folder of `rel` would, so nothing is there.
    const code = (err as NodeJS.ErrnoException)?.code;
    if (optional && (code === "ENOENT" || code === "ENOTDIR")) return out;
    throw err;
  }
  if (st.isFile()) {
    sizes?.set(rel, st.size);
    out.push(rel);
    return out;
  }
  if (!st.isDirectory()) return out;
  for (const e of await readdir(path.join(storeDir, rel), { withFileTypes: true })) {
    await regularFilesUnder(storeDir, rel ? `${rel}/${e.name}` : e.name, sizes, false, out);
  }
  return out;
}

/** The shared manifest rule already reports malformed lists. */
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
 * The kind role findings of the package materialized at `storeDir`. A store
 * dir without a package.json has no manifest for these rules to read; the
 * skill-packaging verdict, which runs just before, refuses such a package.
 */
export async function readKindRoleFindingsFromStore(storeDir: string, expectedKind?: string, wholeTree = false): Promise<KindRoleFinding[]> {
  let raw: string;
  try {
    raw = await readFile(path.join(storeDir, "package.json"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  const pkg = JSON.parse(raw);
  const block = pkg !== null && typeof pkg === "object" && !Array.isArray(pkg) && pkg.cinatra !== null && typeof pkg.cinatra === "object" && !Array.isArray(pkg.cinatra) ? pkg.cinatra : null;
  const declaredKind = typeof block?.kind === "string" ? block.kind : undefined;
  // The rules read the manifest as the product treats it: with the kind the store accepted.
  const kind = expectedKind ?? declaredKind;
  const judged = kind === undefined ? pkg : { ...pkg, cinatra: { ...(block ?? {}), kind } };
  const published: string[] = [];
  for (const rel of SETUP_PAGE_FILES) await regularFilesUnder(storeDir, rel, undefined, true, published);
  // cinatra#3828: the UI imports rule and the program file rule read every file
  // of the package (the program file rule only the shipped ones of a whole tree).
  // The UI imports rule reads code only for an agent, a skill or a workflow; a file that does not parse is an error, so the
  // install is refused, never passed.
  // As in CI, every rule here but the program file rule leaves out a
  // `node_modules` folder; that rule reads it (bundled code in an agent is
  // program code).
  const sizes = new Map<string, number>();
  const files = (await regularFilesUnder(storeDir, "", sizes)).sort();
  const sized = files.map((rel) => ({ path: rel, size: sizes.get(rel) ?? 0 }));
  for (const f of fileListFindings(sized)) console.warn(`[kind-role-rules] ${storeDir}: [${f.rule}] ${f.detail}`);
  // The shared rules use the application's own copy of the parser.
  loadTypeScriptParser(() => ts);
  const declared = declaredCodeFiles(judged, new Set(files));
  const outsideModules = files.filter((rel) => !rel.split("/").includes("node_modules"));
  const readText = (rel: string) => readFileSync(path.join(storeDir, rel), "utf8");
  const judgedAsAgent = isAgentPack(kind, files.map((rel) => ({ rel })));
  const shipped: string[] = wholeTree && judgedAsAgent ? agentFilesShippedFromTree(judged, files, readText) : files;
  return [
    ...checkKindRoles(judged, published),
    // cinatra#5421: the manifest rules of the conformance check, the same code
    // (`checkManifest`, `checkManifestShape`, `extensionKindFindings`), over the
    // store dir. An advisory finding of the check does not refuse.
    ...manifestFindings(storeDir, judged, files),
    ...(kind === "connector" ? unknownSignInMethodFindings(block?.signInMethods) : []),
    ...checkAgentKindRoles(judged).filter((f) => !NOT_YET_AT_INSTALL.test(f.item ?? "")),
    ...uiImportFindings(judged, outsideModules, readText),
    ...sharingPanelsImportFindings(judged, outsideModules, readText, SHARING_PANELS_SPECIFIERS),
    ...checkMoreRoleRules(judged, outsideModules, readText).filter((f) => !RULES_NOT_YET_AT_INSTALL.has(f.rule)),
    // The files of a declared tool module and renderer component stand with their
    // declarations, not refused at install yet (NOT YET AT INSTALL above).
    ...programFileInAgentFindings(judged, shipped.map((rel) => ({ rel, link: false }))).filter((f) => !declared.has(f.file)),
  ];
}

/**
 * The blocking findings of the conformance check's manifest rules for the
 * package at `storeDir`, read as the product treats it (`judged`). `files` are
 * its regular files (a symlink never reaches the store); as in CI, the shape
 * rules leave out a `node_modules` folder.
 */
function manifestFindings(storeDir: string, judged: Record<string, unknown>, files: string[]): KindRoleFinding[] {
  const rules = manifestRuleValues();
  // A file is read only when a rule reads it.
  const tree = packageTree(
    files.map((rel) => ({
      path: rel,
      get bytes() {
        return readFileSync(path.join(storeDir, rel));
      },
    })),
  );
  const regular = files.filter((rel) => !rel.split("/").includes("node_modules") && !rel.split("/").includes(".git"));
  const found: Array<KindRoleFinding & { severity?: string }> = [
    // The rules not judged at install are named, so a step that serves only
    // them does not run here (cinatra#6387).
    ...checkManifest(tree, judged, rules, { unusedRules: MANIFEST_RULES_NOT_AT_INSTALL }),
    ...checkManifestShape(judged, regular, rules),
    ...(judged.cinatra && typeof judged.cinatra === "object" ? extensionKindFindings(judged) : []),
  ];
  return found
    .filter((f) => f.severity !== "advisory" && !MANIFEST_RULES_NOT_AT_INSTALL.has(f.rule))
    .map(({ rule, file, detail, item }) => ({ rule, file, detail, ...(item ? { item } : {}) }));
}

/**
 * The manifest rules of the check that do not refuse an install (cinatra#5421).
 * Each asks a question an installed package answers otherwise:
 * - whether a file the manifest names ships in the package tarball. The
 *   store dir is the unpacked tarball, or every file a repository or an
 *   archive gave. A named file that is not there stands as its own finding
 *   (`*-unresolved`, `manifest.agent-missing-oas`). One rule of this question
 *   refuses all the same, `manifest.agent-oas-unpublished`: every regular file
 *   of the store folder counts as shipped there, so it says that
 *   `cinatra/oas.json` is no regular file and no assistant is declared.
 * - whether an artifact publishes its display through its own `exports` (the
 *   packaging rule of cinatra#3025): the build road imports a pinned artifact's
 *   display by that name. An artifact installed while the app runs reaches its
 *   display through the client bundle it declares, without that import (core's
 *   own proof, src/lib/__tests__/made-up-extension-border-proof.test.ts,
 *   `artifact.renderer-resolution`).
 * - whether a connector's access declaration names exactly one of `default`
 *   and `only`. The product reads a declaration without a scope as
 *   `default: "admin"` (packages/sdk-extensions/src/access-config.ts), and its
 *   own access gate at install refuses a declaration with both.
 * - whether an LLM provider block names one of the three providers the SDK
 *   lists. The product admits a provider an extension names (cinatra#5057, the
 *   same proof: its made-up connector declares its own provider). Next stage:
 *   the check reads the product's rule.
 */
const MANIFEST_RULES_NOT_AT_INSTALL: ReadonlySet<string> = new Set([
  "manifest.logo-out-of-scope",
  "manifest.artifact-ui-entry-out-of-scope",
  "manifest.artifact-ui-registry-item-entry-out-of-scope",
  "manifest.chat-views-entry-out-of-scope",
  "manifest.agent-assistant-config-unpublished",
  "manifest.artifact-ui-exports-invalid",
  "manifest.artifact-ui-exports-missing",
  "manifest.artifact-ui-entry-not-exported",
  "manifest.llm-provider-provider",
  "manifest.connector-access-config-scope-xor",
]);

/**
 * The files of a package that its declared tool modules and renderer components
 * name, resolved as the product resolves them: a tool module by its exact
 * package-relative path (extension-tool-module-loader.ts,
 * `resolveDeclaredToolModulePath`), a renderer component by its entry, then the
 * entry with `.ts` or `.tsx` (generate-extension-manifest.mjs). Only paths that
 * stay inside the package and name a file of it count.
 */
function declaredCodeFiles(pkg: { cinatra?: unknown }, files: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  const block = pkg.cinatra !== null && typeof pkg.cinatra === "object" ? (pkg.cinatra as Record<string, unknown>) : {};
  const rel = (p: unknown): string | null => {
    if (typeof p !== "string" || !p.trim().startsWith("./")) return null;
    const norm = path.posix.normalize(p.trim().slice(2));
    return norm.startsWith("../") || norm === ".." || path.posix.isAbsolute(norm) ? null : norm;
  };
  for (const t of Array.isArray(block.tools) ? block.tools : []) {
    const r = rel((t as { module?: unknown } | null)?.module);
    if (r !== null && files.has(r)) out.add(r);
  }
  for (const b of Array.isArray(block.fieldRenderers) ? block.fieldRenderers : []) {
    const r = rel((b as { component?: { entry?: unknown } } | null)?.component?.entry);
    if (r === null) continue;
    const hit = [r, `${r}.ts`, `${r}.tsx`].find((c) => files.has(c));
    if (hit) out.add(hit);
  }
  return out;
}

/** The agent rule's items not refused at install yet (see NOT YET AT INSTALL above). */
const NOT_YET_AT_INSTALL = /^cinatra\.(?:tools|fieldRenderers)(?:\[|$)/;

/** The shared rules not refused at install yet (see NOT YET AT INSTALL of these above). */
const RULES_NOT_YET_AT_INSTALL: ReadonlySet<string> = new Set([MORE_ROLE_RULES.extensionToolStep, MORE_ROLE_RULES.uiDependency]);

/** Refuses the install on a kind role finding; GCs the store dir unless it is the live one. */
export async function enforceKindRoleRulesInertly(
  deps: { gcStoreDir?: (storeDir: string) => Promise<void> },
  input: { storeDir: string; packageName: string; isLiveDigest: () => boolean; expectedKind?: string; wholeTree?: boolean },
): Promise<void> {
  let findings: KindRoleFinding[] = [];
  let failure: unknown = null;
  try {
    findings = await readKindRoleFindingsFromStore(input.storeDir, input.expectedKind, input.wholeTree);
  } catch (err) {
    failure = err;
  }
  if (failure === null && findings.length === 0) return;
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
