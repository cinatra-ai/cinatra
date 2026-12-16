import "server-only";

// ---------------------------------------------------------------------------
// The kind role rules at install (cinatra#5304, under #3828).
//
// The install road runs the SAME role rules CI runs for every extension
// repository (`checkKindRoles` in scripts/extensions/lib/conformance-rules.mjs,
// called by scripts/extensions/conformance-gate.mjs), over the package it is
// about to install, and refuses on a finding with the rule's own message. There
// is no second copy of a rule here: this file only reads the two inputs the
// rules take (the parsed package.json and the package's published files) off
// the materialized store dir.
//
// What is read: the store dir is the unpacked package tarball, so each regular
// file in it is a published file. The only file rule (`setup page files`)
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
// Not run here yet: the UI imports rule needs the TypeScript parser, which the
// runtime image does not ship (it is a development dependency and the Next
// standalone trace does not carry it); the program file rule comes with its
// shared rule.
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
// of the pipeline does. That a directory shared with another organization can
// be deleted this way is cinatra#6094.
//
// Placement: in the install pipeline's inert window, beside the skill-packaging
// gate, before `beginInstallOp`; a refusal garbage-collects the just-materialized
// dir unless it is the live install's dir.
// ---------------------------------------------------------------------------

import { readFile, lstat, readdir } from "node:fs/promises";
import path from "node:path";

import { checkAgentKindRoles, checkKindRoles, SETUP_PAGE_FILES } from "../../scripts/extensions/lib/conformance-rules.mjs";

export type KindRoleFinding = { rule: string; file: string; detail: string; item?: string };

/** Refusal raised when a package breaks a kind role rule. */
export class KindRoleRuleError extends Error {
  readonly findings: KindRoleFinding[];
  constructor(message: string, findings: KindRoleFinding[]) {
    super(`[kind-role-rules] ${message}`);
    this.name = "KindRoleRuleError";
    this.findings = findings;
  }
}

async function regularFilesUnder(storeDir: string, rel: string): Promise<string[]> {
  let st;
  try {
    st = await lstat(path.join(storeDir, rel));
  } catch {
    return [];
  }
  if (st.isFile()) return [rel];
  if (!st.isDirectory()) return [];
  const out: string[] = [];
  for (const e of await readdir(path.join(storeDir, rel), { withFileTypes: true })) {
    out.push(...(await regularFilesUnder(storeDir, `${rel}/${e.name}`)));
  }
  return out;
}

/**
 * The kind role findings of the package materialized at `storeDir`. A store
 * dir without a package.json has no manifest for these rules to read; the
 * skill-packaging verdict, which runs just before, refuses such a package.
 */
export async function readKindRoleFindingsFromStore(storeDir: string, expectedKind?: string): Promise<KindRoleFinding[]> {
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
  for (const rel of SETUP_PAGE_FILES) published.push(...(await regularFilesUnder(storeDir, rel)));
  return [...checkKindRoles(judged, published), ...checkAgentKindRoles(judged).filter((f) => !NOT_YET_AT_INSTALL.test(f.item ?? ""))];
}

/** The agent rule's items not refused at install yet (see NOT YET AT INSTALL above). */
const NOT_YET_AT_INSTALL = /^cinatra\.(?:tools|fieldRenderers)(?:\[|$)/;

/** Refuses the install on a kind role finding; GCs the store dir unless it is the live one. */
export async function enforceKindRoleRulesInertly(
  deps: { gcStoreDir?: (storeDir: string) => Promise<void> },
  input: { storeDir: string; packageName: string; isLiveDigest: () => boolean; expectedKind?: string },
): Promise<void> {
  let findings: KindRoleFinding[] = [];
  let failure: unknown = null;
  try {
    findings = await readKindRoleFindingsFromStore(input.storeDir, input.expectedKind);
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
