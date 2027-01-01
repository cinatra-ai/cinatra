// No "use server" — safe to import from instrumentation.node.ts and other
// server-startup paths that run outside a request scope.
//
// Contains the auth-free core of importAgentTemplate so it can be called from:
//   1. importAgentTemplate (server action, after requireAdminSession())
//   2. ensureAgentPackage / ensureAgentPackageFromGitFile (startup, no request)

import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { tmpdir } from "node:os";
import { redirect } from "next/navigation";
import {
  createAgentTemplate,
  createAgentVersion,
  updateAgentTemplate,
  updateAgentTemplateOrigin,
} from "./store";
import type { CreateAgentTemplateInput } from "./store";
// cinatra#2616 — this path claims a package-name identity too (it upserts by
// package name directly, never through installAgentFromPackage).
import {
  agentTemplateIdentityClaimOrgToRecord,
  deriveAgentTemplateIdentityClaim,
  resolveAgentTemplateIdentityClaim,
} from "./agent-template-identity";
// resolvePublishDestination is the gated loader for publish destination routing.
// resolvePublishDestination is called after auth gate in importAgentTemplate (the public
// server action); importAgentTemplateCore itself is auth-free (called from startup paths too).
// Origin is persisted after successful create/update to track package coordinates.
import { resolvePublishDestination } from "@cinatra-ai/extensions/destination-resolver";
import { readInstanceIdentity } from "@/lib/instance-identity-store";
import {
  readManifestLifecycle,
  serializeLifecycleConfig,
} from "@/lib/lifecycle/lifecycle-policy";
import { suppliedEntryNameRefusal } from "@cinatra-ai/extension-types";
import { readZipEntries, type ZipEntry } from "./zip-helpers";
import { compileOasAgentJson } from "./oas-compiler";
import { assertStoredRegenerateHonoured } from "./retained-regenerate";
import { scanOasForInstallFindings } from "./validate-oas-runtime-invariants";
import { serializeArtifactBindingDeclaration } from "./artifact-binding";
import { STRICT_PACKAGE_NAME_RE } from "./package-name-alias";
import {
  detectSpdxLicense,
  LicenseDetectionRejectedError,
  LicenseAcknowledgementRequiredError,
} from "@cinatra-ai/extensions/license-detection";
// cinatra#3493 — TYPE-ONLY imports of the runtime-mount collaborators. The
// modules themselves are pulled in with `await import(...)` on the
// supplied-install branch only (see `requireRuntimeMount`): this file is
// deliberately importable from `instrumentation.node.ts` and the other
// server-startup paths, and those paths must not gain the runtime mount's
// extension-data-root -> database edge just to seed an agent at boot. A type
// import is erased, so the module graph of every existing caller is unchanged.
import type { MaterializeResult } from "./materialize-agent-package";
import { runtimeMountFailureReason } from "./wayflow-preflight";

// cinatra/oas.json is a compact OAS Flow document. Per-step approval policy,
// inputSchema, outputSchema, prompt, and
// packageName are DERIVED by compileOasAgentJson() rather than read as literal
// fields. This type intentionally models only the Flow envelope consumed here.
type AgentOasDocument = {
  component_type?: "Flow";
  id?: string;
  name?: string;
  description?: string | null;
  sourceNl?: string | null;
  metadata?: {
    cinatra?: {
      type?: string; // "leaf" | "orchestrator"
      hitlScreens?: string[];
    };
  };
};

/** The one definition file of an agent archive (cinatra#4920). */
const OAS_ARCHIVE_ENTRY = "cinatra/oas.json";

/** The files an import reads by name: each stands under exactly that name. */
const READ_BY_NAME = [OAS_ARCHIVE_ENTRY, "package.json", "manifest.json", "agent.json"];

/** Why the import does not read this entry, or null. `name` is the normal form of `entryName`. */
function importEntryRefusal(entryName: string, name: string, kind: ZipEntry["kind"]): string | null {
  const entry = `entry ${JSON.stringify(entryName)}`;
  if (kind === "link") return `${entry} is a symlink, which is not allowed`;
  if (kind === "other") return `${entry} is neither a file nor a folder`;
  if (kind === "file" && name === ".") return `${entry} names no file`;
  if (name !== entryName && READ_BY_NAME.includes(name)) return `${entry} must be written as ${JSON.stringify(name)}`;
  return null;
}

export async function importAgentTemplateCore(
  zipBase64: string,
  nameOverride?: string,
  options?: {
    redirect?: boolean;
    status?: "draft" | "published";
    /** Publish destination; callers use it to call
     *  resolvePublishDestination(destination) before registering. */
    destination?: "private" | "public";
    /** Set true after user acknowledges LicenseWarningDialog for copyleft.
     *  The server re-validates this flag before registering the template. */
    licenseAcknowledged?: boolean;
    /** User id of the import actor. Set as the new agent template's creator_id
     *  so per-template ownership checks have a starting point. Undefined for
     *  legacy callers (back-compat). */
    creatorId?: string;
    /** Does this ZIP's `package.json` carry the AUTHOR's lifecycle declaration?
     *  (cinatra#2044 GAP 2 — codex round 1.)
     *
     *  Defaults TRUE, which is right for every user-uploaded ZIP: that
     *  `package.json` IS the author's manifest, so a MISSING `cinatra.lifecycle`
     *  in it means "the author dropped the block" and is projected as an
     *  explicit clear.
     *
     *  `ensureAgentPackageFromGitFile` SYNTHESIZES the ZIP's `package.json`
     *  (identity plus whatever it copied off the sibling manifest), so for that
     *  caller the same absence is ambiguous — it means "the author dropped the
     *  block" only when a sibling manifest was actually READ. With no sibling on
     *  disk the loader has no declaration to speak for, and projecting its own
     *  hollow synthesis as an explicit clear would WIPE a correct
     *  `lifecycle_config` off an installed row (e.g. one the registry path wrote)
     *  on the next boot scan. It passes false in that case and the absence
     *  degrades to `undefined` — leave the column exactly as it is. */
    lifecycleDeclarationAuthoritative?: boolean;
    /** The organization that OWNS the template this import creates
     *  (cinatra#2619). Threaded to `createAgentTemplate`, where
     *  `withDeterminateInstallScope` turns it into the canonical determinate
     *  anchor (`org_id` + `owner_level='organization'` + `owner_id=<org>`).
     *
     *  Undefined means "no owning org is resolvable" — a genuinely org-less
     *  instance (nothing has been set up yet), or an instance with SEVERAL orgs
     *  where an instance-wide bundled agent has no determinate owner. The row is
     *  then born ownerless exactly as before and the boot/org-bootstrap
     *  reconcile picks it up once an owner IS determinate. Never guessed here.
     *
     *  This is the going-forward half of #2619: with it, a seed written on an
     *  instance that already has its organization is never damaged in the first
     *  place, so the reconcile only ever has pre-existing rows to heal. */
    orgId?: string;
    /** cinatra#2616: the organization on whose behalf this import runs — the
     *  IDENTITY CLAIMANT for the package name it writes. This path never rode
     *  `installAgentFromPackage`; it reads by package name and calls
     *  `updateAgentTemplate` directly, so it was a second, unguarded route to
     *  the same takeover. The authenticated ZIP-import action threads its
     *  session's active organization; boot seeding has none and claims as the
     *  instance operator. Defaults to `orgId` when omitted. */
    claimantOrgId?: string | null;
    /** cinatra#3493 — mark this import as a SUPPLIED INSTALL: a package a
     *  person uploaded through the import screen's File tab (or `agent_import`),
     *  which must be RUNNABLE the moment the screen says it is installed.
     *
     *  This path used to write the template row and report success while
     *  writing NOTHING to the agent runtime mount — it never called
     *  `materializeAgentPackageToDisk` and never called `triggerWayflowReload`.
     *  On a production instance the runtime therefore mounted nothing, the
     *  agent card answered 404 and the run could not start, while the screen
     *  reported "installed and published".
     *
     *  With this flag the import MATERIALIZES the uploaded package under
     *  `<extension-data-root>/.agent-mount/<vendor>/<slug>/` — the deploy-owned
     *  tree every runtime reader scans — BEFORE the template row is written,
     *  RELOADS the runtime after the row commits, and REFUSES to report success
     *  when either step leaves the agent unmounted.
     *
     *  The startup seeding callers (`ensureAgentPackage`,
     *  `ensureAgentPackageFromGitFile`) leave it unset and are byte-identical to
     *  before: they run before the runtime is necessarily reachable, and the
     *  `agent-mount-projection` boot phase owns their projection. */
    requireRuntimeMount?: boolean;
    /** cinatra#7738 — refuse an archive whose package has an install record,
     *  before any write. For a caller that does not write the files the agent
     *  runtime mounts: the template would change while runs keep the installed
     *  flow. */
    refuseInstalledPackage?: boolean;
  },
): Promise<{ templateId: string; upserted: boolean }> {
  // cinatra#2616 — WHO is claiming the package name this import writes.
  const claim = deriveAgentTemplateIdentityClaim({
    claimantOrgId: options?.claimantOrgId ?? null,
    orgId: options?.orgId ?? null,
  });
  // …and the org that claim RECORDS on the row. A refusal predicate alone is
  // not a claim: the authenticated import action supplies `claimantOrgId` but
  // no `orgId`, so without this an import would leave the name `org_id NULL` —
  // still UNCLAIMED, and the next organization's import would take it. Same
  // treatment as the install path, on BOTH branches (fresh create and the
  // adoption of an org-less row). `options.orgId`, when the caller supplies it,
  // still wins verbatim.
  const effectiveOrgId =
    options?.orgId ?? agentTemplateIdentityClaimOrgToRecord(claim, options?.orgId);
  const zipBuf = Buffer.from(zipBase64, "base64");
  // cinatra#6311: an archive has one entry per file. Every entry is a file or a
  // folder, never a link, and every name is brought to its normal form here,
  // before anything is read or staged; a name that could leave the package
  // directory, as written or in that form, is refused by the rule of the other
  // supplied roads. The files read by name stand under exactly that name, so the
  // `package.json` whose name is checked is the `package.json` that is staged,
  // and every reader of the archive, the import check too, sees the same one.
  // Two names that the file system of the staging does not tell apart refuse the
  // archive there (see below).
  const members = new Map<string, Buffer>();
  const folders = new Set<string>();
  // Every entry by the path it takes, a folder without its trailing slash.
  const paths = new Set<string>();
  for (const { name: entryName, kind, content } of readZipEntries(zipBuf)) {
    const name = posix.normalize(entryName);
    const path = name.replace(/\/$/, "");
    const refusal =
      suppliedEntryNameRefusal(entryName) ?? suppliedEntryNameRefusal(name) ?? importEntryRefusal(entryName, name, kind);
    if (refusal) throw new Error(`Invalid archive: ${refusal}.`);
    if (paths.has(path)) {
      throw new Error(`Invalid archive: entry ${JSON.stringify(entryName)} names a file the archive already carries.`);
    }
    paths.add(path);
    if (kind === "file") members.set(name, content);
    else if (path !== ".") folders.add(path);
  }
  // A file is no folder: nothing stands below it.
  for (const path of paths) {
    for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent)) {
      if (members.has(parent)) {
        throw new Error(
          `Invalid archive: entry ${JSON.stringify(path)} stands below ${JSON.stringify(parent)}, which is a file.`,
        );
      }
    }
  }
  const textOf = (name: string) => members.get(name)?.toString("utf8");

  // cinatra#4920: `cinatra/oas.json` is the one definition file of an agent. A
  // root `agent.json` is not read; an archive that has only that old file is
  // refused with the name of the file to ship.
  const agentRaw = textOf(OAS_ARCHIVE_ENTRY);
  if (!agentRaw) {
    throw new Error(
      members.has("agent.json")
        ? `Invalid archive: this archive has only a root agent.json, which is no longer read. Put the agent definition in ${OAS_ARCHIVE_ENTRY}.`
        : `Invalid archive: ${OAS_ARCHIVE_ENTRY} not found.`,
    );
  }

  const manifestRaw = textOf("manifest.json");
  if (manifestRaw) {
    const m = JSON.parse(manifestRaw) as { version?: number };
    if (m.version !== 1) throw new Error(`Unsupported manifest version: ${m.version}`);
  }

  const agent = JSON.parse(agentRaw) as AgentOasDocument;
  const importedName = nameOverride?.trim() || agent.name || "Imported Agent";

  // Compile the OAS Flow to derive DB column values.
  // The compiler reads the definition via a temp-dir fixture (callers already
  // resolved the ZIP into base64). To avoid re-serializing, we stage the ZIP
  // contents under a tmp agents/<slug>/ path and hand the compiler its
  // cinatra/oas.json.
  // The ZIP payload does NOT carry the sibling package.json; we need to derive
  // packageName/packageVersion some other way. Search the ZIP for a package.json.
  const siblingPkgRaw = textOf("package.json");
  let siblingPkgName: string | null = null;
  let siblingPkgVersion: string | null = null;
  let siblingAgentDependencies: Record<string, string> | undefined;
  // The compiled `cinatra.lifecycle` declaration this ZIP's manifest carries
  // (cinatra#2044 GAP 2 / the loader-path half of cinatra#2047 D-1).
  //
  // `undefined` and `null` are DIFFERENT here, and the difference is the whole
  // contract:
  //   - `undefined` = this ZIP carries NO manifest at all (no `package.json` —
  //     an explicitly OPTIONAL member of the agent-ZIP shape, see the format
  //     contract in import-export-actions.ts). There is nothing to project, so
  //     the column is left UNCHANGED (the patch field is omitted).
  //   - `null` = the ZIP DOES carry a manifest and that manifest declares no
  //     (or a malformed) lifecycle block. The declaration is then re-projected
  //     EXPLICITLY as null so a version that DROPS the block CLEARS the column
  //     instead of leaving a stale `repairCapable` routing repairs to a producer
  //     that no longer claims the capability — the same explicit-clear rule
  //     `installAgentFromPackage` applies on all three of its install branches
  //     (install-from-package.ts:491/596/632). An import re-projects every other
  //     compiled column off the uploaded package the same way.
  let manifestLifecycleConfig: string | null | undefined;
  if (siblingPkgRaw) {
    try {
      const parsed = JSON.parse(siblingPkgRaw) as {
        name?: string;
        version?: string;
        cinatra?: { agentDependencies?: Record<string, string> };
      };
      siblingPkgName = typeof parsed.name === "string" ? parsed.name : null;
      siblingPkgVersion = typeof parsed.version === "string" ? parsed.version : null;
      siblingAgentDependencies = parsed.cinatra?.agentDependencies;
      // readManifestLifecycle is the fail-soft reader ("quietly empty on bad
      // input, never throws"), so a hostile/legacy manifest can never crash an
      // import — it simply declares nothing.
      manifestLifecycleConfig = serializeLifecycleConfig(readManifestLifecycle(parsed));
      // …but "declares nothing" is only an authoritative CLEAR when this
      // `package.json` is the author's manifest. A caller that SYNTHESIZED it
      // without an author manifest to read (the git-file loader with no sibling
      // on disk) opts out, and the absence degrades to "leave the column
      // unchanged". A block that IS present still lands normally.
      if (
        manifestLifecycleConfig === null &&
        options?.lifecycleDeclarationAuthoritative === false
      ) {
        manifestLifecycleConfig = undefined;
      }
    } catch {
      // Malformed package.json — treated as no manifest at all (the identity
      // fields below already fall through this way), so the column is left
      // unchanged rather than cleared off unparseable input.
    }
  }

  // Stage a temp directory so the compiler's filesystem-based resolution works.
  // Layout: <tmp>/agents/<slug>/cinatra/oas.json + <tmp>/agents/<slug>/package.json
  const slug = siblingPkgName ? siblingPkgName.split("/").pop() ?? "imported" : "imported";
  const tmpRoot = join(tmpdir(), `oas-import-${randomUUID()}`);
  const cinatraDir = join(tmpRoot, "agents", slug, "cinatra");
  await mkdir(cinatraDir, { recursive: true });
  // cinatra#3493 — the staged document is `cinatra/oas.json`, THE one name the
  // runtime mount is keyed by: `materializeAgentPackageToDisk` refuses a source
  // directory that lacks it, and the compiler is handed this path explicitly, so
  // this very staging directory can be materialized into the mount below.
  const tmpOasJson = join(cinatraDir, "oas.json");
  await writeFile(tmpOasJson, agentRaw, "utf8");
  if (siblingPkgRaw) {
    await writeFile(join(tmpRoot, "agents", slug, "package.json"), siblingPkgRaw, "utf8");
  }
  // cinatra#3493 (convergence round 1) — stage the archive's REMAINING members
  // at their own relative paths. The materializer copies an allowlist out of
  // this directory (`cinatra/` whole, `skills/`, README, NOTICE, the declared
  // logo — materialize-agent-package.ts `_copyRuntimeFiles`) and atomically
  // REPLACES the mounted directory with the result, so anything the archive
  // carried that was never staged here would simply be absent from the mount.
  // Staging only the definition + `package.json` would have materialized a
  // reduction of the uploaded package. No name of `members` leaves the package
  // directory. A root `agent.json` is not staged: it is not part of the package
  // any more (cinatra#4920). Each file is written once and never over another:
  // where the file system reads two names as one (letter case, Unicode form),
  // the second write refuses the archive.
  const stagedAgentRoot = join(tmpRoot, "agents", slug);
  const stage = async (name: string, write: (stagedPath: string) => Promise<unknown>) => {
    try {
      await write(join(stagedAgentRoot, name));
    } catch (error) {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "ENOTDIR") throw error;
      throw new Error(`Invalid archive: entry ${JSON.stringify(name)} names a file the archive already carries.`);
    }
  };
  for (const [name, content] of members) {
    if (name === "agent.json" || name === OAS_ARCHIVE_ENTRY || name === "package.json") {
      continue; // the definition and package.json are staged above
    }
    await stage(name, async (stagedPath) => {
      await mkdir(dirname(stagedPath), { recursive: true });
      await writeFile(stagedPath, content, { flag: "wx" });
    });
  }
  // A folder entry is made too: one the file system reads as the name of a file refuses the archive.
  for (const folder of folders) await stage(folder, (stagedPath) => mkdir(stagedPath, { recursive: true }));

  // SPDX license detection gate.
  // The license files of the ZIP are staged above, byte for byte.
  // Runs BEFORE compile so detection failures abort early. The server
  // re-validates licenseAcknowledged flag here; client cannot bypass the modal.
  const tmpAgentDir = join(tmpRoot, "agents", slug);
  const licenseResult = await detectSpdxLicense(tmpAgentDir);
  if (licenseResult.tier === "reject") {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    throw new LicenseDetectionRejectedError(licenseResult.reason, licenseResult.message);
  }
  if (licenseResult.tier === "copyleft" && !options?.licenseAcknowledged) {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    throw new LicenseAcknowledgementRequiredError(licenseResult.spdxId);
  }

  let compiled;
  try {
    // cinatra#5061: the archive's own `package.json` name, scope included, is
    // the one identity. An archive that declares no name gets NO invented
    // scope: the compile and the install-findings scan are keyed by the
    // scope-less staging slug, which names no real package (so it matches no
    // per-package entry). Such an archive is refused below, before any write.
    const installPackageName = siblingPkgName ?? slug;
    // cinatra#4897: the one source of the install. The archive's
    // `cinatra/oas.json` is staged above, so the bytes are read from the staged
    // file, handed to the compile, and scanned: what is compiled, materialized
    // and mounted is what the scan read.
    const oasBytes = await readFile(tmpOasJson);
    const compileResult = await compileOasAgentJson({
      packageName: installPackageName,
      oasSourcePath: tmpOasJson,
      oasSource: oasBytes,
    });
    if (!compileResult.ok) {
      throw new Error(
        `failed to compile OAS cinatra/oas.json for ${siblingPkgName ?? slug}: ${compileResult.error}`,
      );
    }
    compiled = compileResult.value;
    // Use the ZIP manifest/compiler identity, never the OAS's claimed identity.
    // The compile has parsed these same bytes, so they are valid JSON here.
    const inputFindings = scanOasForInstallFindings(
      JSON.parse(oasBytes.toString("utf8")) as Record<string, unknown>,
      installPackageName,
    );
    if (inputFindings.length > 0) {
      throw new Error(`Cannot install imported agent: ${inputFindings.map(finding => finding.message).join("\n")}`);
    }
  } catch (compileErr) {
    // cinatra#3493 — the staging directory used to be removed on EVERY compile
    // outcome, which is precisely why there was never anything left to
    // materialize. It now survives a SUCCESSFUL compile and is cleaned up by
    // the `finally` of the transaction below, once the runtime files have been
    // copied out of it.
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    throw compileErr;
  }

  // Install-time dynamic object-type minting is RETIRED (cinatra#1788, epic
  // #1785): agent packages no longer register `active` types from OAS output
  // annotations. Typed output exists only by installing the artifact-kind
  // extension that CLAIMS the type; the typed-production contract (publish gate
  // + install preflight) enforces that the required artifact-kind closure
  // provides every `cinatra.produces` type, fail-closed, before any write.

  // taskSpec DB shape is `taskSpec: string | null` (store.ts:58). We narrow
  // compiled.prompt (string | null) into the same shape.
  const effectivePrompt: string | null = compiled.prompt;
  // cinatra#6311: the package name is that of the archive's own `package.json`,
  // never one the compile states.
  const effectivePackageName = siblingPkgName;
  const effectivePackageVersion = compiled.packageVersion ?? siblingPkgVersion;
  const effectiveAgentDeps = {
    ...(siblingAgentDependencies ?? {}),
    ...compiled.agentDependencies,
  };
  const effectiveType = compiled.type;

  // cinatra#3493 — the supplied-install transaction state. `materializeResult`
  // stays null on every other caller, and every branch below is then exactly
  // what it was.
  const requireRuntimeMount = options?.requireRuntimeMount === true;
  let materializeResult: MaterializeResult | null = null;
  let materializeCommitted = false;
  // cinatra#4264 A1b: the lifecycle column a row write of this import changed,
  // with the value to restore when the runtime files are rolled back.
  let lifecycleWritten: { templateId: string; prior: string | null } | null = null;

  /** cinatra#3493 — the LAST durable step of a supplied install: finalize the
   *  materialize (drop the prior-version backup) and tell the runtime to mount
   *  what was just written, then REFUSE to report success unless the runtime
   *  actually mounted it. Every other install road in this repository reloads
   *  here too — after the durable writes, exactly once per operation
   *  (`wayflow-reload-client.ts`'s caller contract). The difference is that
   *  those roads report a failed reload as `installed_pending_reload`; a person
   *  who just uploaded an archive gets an honest failure instead, because an
   *  unmounted agent is not an installed one. */
  const finalizeRuntimeMount = async (): Promise<void> => {
    if (!materializeResult || !materializeResult.materialized) return;
    const { triggerWayflowReload } = await import("./wayflow-reload-client");
    const reload = await triggerWayflowReload();
    const unmounted = runtimeMountFailureReason(
      reload,
      effectivePackageName,
      materializeResult.wasReinstall,
    );
    if (unmounted) {
      // cinatra#3493 (convergence round 1) — the reload verdict is read BEFORE
      // the materialize is committed. Committing first dropped the prior
      // version's backup, so a RE-import whose reload failed left the new files
      // on disk with no way back to the version the runtime is still serving.
      // Throwing here with the commit NOT taken lets the catch below restore
      // exactly what the mount held before this import.
      throw new Error(
        `[importAgentTemplateCore] '${effectivePackageName}' was written to the agent runtime ` +
          `mount, but the runtime did not mount it (${unmounted}). The agent is NOT installed and ` +
          "cannot run — upload the archive again once the runtime is reachable.",
      );
    }
    const { commitMaterialize } = await import("./materialize-agent-package");
    await commitMaterialize(materializeResult);
    materializeCommitted = true;
  };

  /** cinatra#3493 (convergence round 1) — write the uploaded package into the
   *  agent runtime mount.
   *
   *  Called AFTER the package name's identity claim has been resolved and
   *  BEFORE the first durable write of either branch.
   *  `resolveAgentTemplateIdentityClaim` refuses a name held by another
   *  organization by THROWING, and agent-template-identity.ts states the
   *  doctrine that refusal must land in the INERT window — before the disk
   *  materialize. Materializing ahead of it would let an upload from another
   *  organization replace an owned package's runtime files (and a concurrent
   *  reload mount those bytes) before the refusal, with a rollback that cannot
   *  unmount them again.
   *
   *  Idempotent: the second call on a path that already materialized is a
   *  no-op. */
  const ensureRuntimeMaterialized = async (): Promise<void> => {
    if (!requireRuntimeMount || materializeResult) return;
    if (!effectivePackageName) return;
    const { materializeAgentPackageToDisk } = await import("./materialize-agent-package");
    const { resolveAgentRuntimeMountDir } = await import("./agent-runtime-mount");
    materializeResult = await materializeAgentPackageToDisk({
      extractedTempDir: tmpAgentDir,
      packageName: effectivePackageName,
      agentInstallDir: resolveAgentRuntimeMountDir(),
    });
    if (!materializeResult.materialized) {
      throw new Error(
        `[importAgentTemplateCore] '${effectivePackageName}' could not be materialized under the ` +
          `agent runtime mount (${materializeResult.reason}), so the runtime could never mount it. ` +
          "The agent is NOT installed.",
      );
    }
  };

  try {
    // cinatra#3493 — MATERIALIZE BEFORE THE DB WRITE, the same ordering
    // `installAgentFromPackage` uses (install-from-package.ts): the runtime
    // files are the prerequisite for the reload, and a refusal here mutates
    // nothing, so a package that can never be mounted leaves no row behind
    // claiming it was installed. On a DB failure the catch below rolls the
    // materialize back; on success `finalizeRuntimeMount` commits it.
    //
    // This does NOT go through `resolvePublishDestination` /
    // `loadDeploymentRegistryConfig`: a LOCAL upload writes its own runtime
    // files and needs no registry identity to do it, so the loader's
    // fail-closed throw on a production build without registry env is not on
    // this road's critical path at all. The origin-persistence block further
    // down still calls the resolver and still degrades to a warning — that is
    // best-effort package-coordinate METADATA, and nothing about the install
    // reads through it.
    if (!effectivePackageName || !STRICT_PACKAGE_NAME_RE.test(effectivePackageName)) {
      // Inert refusal: nothing has been written yet. cinatra#6311 — no agent
      // row is written without a package, on every caller: only an
      // `@vendor/slug` name is a package identity the runtime can mount (an
      // empty, blank or unscoped name is not one). The boot loaders take the
      // name from the agent's own package; a supplied archive must carry it.
      throw new Error(
        "[importAgentTemplateCore] this archive declares no package name of the form " +
          "`@vendor/slug`, so no agent is written: an agent is always a package. Add a " +
          "`package.json` carrying such a name (lower case letters, digits and hyphens) to the " +
          "archive and upload it again.",
      );
    }

    // cinatra#7738 — every row counts, of any organization and status: the
    // runtime mounts one set of files per package name.
    if (options?.refuseInstalledPackage && effectivePackageName) {
      const { readInstalledExtensionsByPackageName } = await import(
        "@cinatra-ai/extensions/canonical-store"
      );
      const rows = await readInstalledExtensionsByPackageName(effectivePackageName);
      if (rows.length > 0) {
        const live = rows.some((r) => r.status === "active" || r.status === "locked");
        throw new Error(
          live
            ? `"${effectivePackageName}" is already installed. Nothing was changed.`
            : "This package is archived in the installed-extensions store — restore it from the " +
                "Archived tab on /configuration/extensions/installations to relist it. Nothing was changed.",
        );
      }
    }

    // --- Upsert path: if packageName is present, check for an existing template ---
    if (effectivePackageName) {
      // cinatra#2616 — resolve the claim instead of a bare name lookup: a name
      // held by another organization REFUSES here rather than being adopted.
      const resolved = await resolveAgentTemplateIdentityClaim({
        packageName: effectivePackageName,
        claim,
      });
      const existing = resolved.outcome === "owned" ? resolved.row : null;
      // cinatra#4264 A1b — `none` (no authoritative manifest: the column is
      // kept) must not keep a `regenerate` list the NEW flow no longer
      // honours. Checked against this archive's flow before the runtime
      // materialize and before any row write; a failure refuses the import.
      // `write` and `clear` need no check here: the manifest decides, and the
      // compile above has already checked a declared list. Stored text that
      // cannot be read refuses too (review 1).
      if (existing && manifestLifecycleConfig === undefined) {
        assertStoredRegenerateHonoured(
          existing.lifecycleConfig,
          agent,
          `[importAgentTemplateCore] '${effectivePackageName}' (the archive carries no authoritative manifest)`,
        );
      }
      if (existing) {
        // The claim rides the WRITE — the authoritative guard, as on the
        // install path.
        // cinatra#3493 — the claim above resolved; the runtime files go in
        // before the first durable write of this branch.
        await ensureRuntimeMaterialized();

        const updated = await updateAgentTemplate(existing.id, {
          name: importedName,
          // compiledPlan is always [] for OAS flows — never overwrite existing DB value.
          compiledPlan: undefined,
          inputSchema: compiled.inputSchema as CreateAgentTemplateInput["inputSchema"],
          outputSchema: (compiled.outputSchema ?? undefined) as CreateAgentTemplateInput["outputSchema"] | undefined,
          approvalPolicy: compiled.approvalPolicy as CreateAgentTemplateInput["approvalPolicy"],
          // taskSpec DB column sources from Agent.system_prompt via the compiler.
          taskSpec: effectivePrompt ?? undefined,
          description: agent.description ?? undefined,
          sourceNl: agent.sourceNl ?? "",
          packageVersion: effectivePackageVersion ?? undefined,
          hitlScreens: compiled.hitlScreens,
          status: options?.status,
          type: effectiveType === "orchestrator" ? "orchestrator" : "leaf",
          agentDependencies:
            Object.keys(effectiveAgentDeps).length > 0 ? effectiveAgentDeps : undefined,
          // cinatra#2044 GAP 2: re-project the manifest LIFECYCLE declaration on
          // re-import, exactly as installAgentFromPackage's upsert branch does.
          // `undefined` (manifest-less ZIP) leaves the column untouched;
          // an explicit null clears a dropped block. See the derivation above.
          lifecycleConfig: manifestLifecycleConfig,
          // cinatra#2498: re-project the OAS compiler's own binding-presence
          // result on re-import, exactly as installAgentFromPackage's upsert
          // branch does.
          hasArtifactBindings: compiled.hasArtifactBindings,
          // cinatra#4150: and its publishing-step declaration.
          publishingSteps: compiled.publishingSteps,
          publishRows: compiled.publishRows,
          // cinatra#3208: and the DECLARATION that presence flag is about, from
          // the same compile, in the same patch as packageVersion. The two move
          // together or the row contradicts itself — claiming bindings exist
          // while offering no way to read the ones THIS version compiled, which
          // reads as "unknown" and sends run completion back to the registry
          // re-read #3208 removes. `null` is a real compile result here (no
          // readable sibling manifest), not "leave unchanged": it is exactly the
          // case where `hasArtifactBindings` is false too.
          //
          // Written ONLY when this import carries a package VERSION to pair the
          // declaration with. `packageVersion` above is `effectivePackageVersion
          // ?? undefined`, so a re-import with no version (package.json absent,
          // or present without a `version`) deliberately LEAVES the existing
          // version in place; writing this compile's declaration beside an
          // unchanged version would pair a NEW declaration with an OLD pin, and
          // the materializer's guard compares only the version — it would hand a
          // run pinned to that old version a declaration it never executed,
          // which is the two-authority defect #3208 removes, reintroduced in
          // miniature. With no version to confirm against the declaration is
          // OMITTED and the column keeps whatever the last version-paired write
          // set, exactly as the MCP recompile writer already does.
          artifactBindings:
            effectivePackageVersion === undefined || effectivePackageVersion === null
              ? undefined
              : compiled.artifactBindings
                ? serializeArtifactBindingDeclaration(compiled.artifactBindings)
                : null,
          // cinatra#2616 — RECORD the claim when adopting an org-less row, so the
          // name does not stay up for grabs.
          orgId: effectiveOrgId,
        }, claim);
        // A null result is a REFUSAL, not a shrug — never write a version after
        // one (cinatra#2616).
        if (!updated) {
          throw new Error(
            `[importAgentTemplateCore] the identity claim on '${effectivePackageName}' could not ` +
              "be applied — the template row moved or was removed mid-import. Retry the import.",
          );
        }
        // cinatra#4264 A1b: the column this write changed, with its prior
        // value, for the catch below (a rollback of the runtime files must not
        // leave a list written for the NEW flow beside the OLD flow's files).
        if (manifestLifecycleConfig !== undefined && existing.lifecycleConfig !== undefined) {
          lifecycleWritten = { templateId: existing.id, prior: existing.lifecycleConfig ?? null };
        }

        const snapshotObj = {
          compiledPlan: [],
          inputSchema: compiled.inputSchema,
          taskSpec: effectivePrompt,
        };
        await createAgentVersion({
          id: randomUUID(),
          templateId: existing.id,
          contentHash: createHash("sha256").update(JSON.stringify(snapshotObj)).digest("hex"),
          snapshot: snapshotObj as Record<string, unknown>,
        });

        // Persist origin coordinates after successful upsert.
        if (effectivePackageName && options?.destination) {
          try {
            const zipIdentity = readInstanceIdentity();
            const zipVendorName = zipIdentity
              ? ((zipIdentity as { vendorName?: string; instanceNamespace?: string }).vendorName ??
                 (zipIdentity as { vendorName?: string; instanceNamespace?: string }).instanceNamespace)
              : undefined;
            const zipScope = zipVendorName ? `@${zipVendorName}` : "@cinatra-ai";
            const zipConfig = await resolvePublishDestination(options.destination);
            await updateAgentTemplateOrigin(effectivePackageName, {
              packageName: effectivePackageName,
              version: effectivePackageVersion ?? "0.0.0",
              destinationId: options.destination === "private"
                ? (zipConfig as { destinationId?: string }).destinationId ?? null
                : null,
              scope: zipScope,
              visibility: options.destination,
              registryUrl: zipConfig.registryUrl,
              importedFrom: { source: "zip", updatePolicy: "manual" },
            }, claim);
          } catch (originErr) {
            console.warn("[importAgentTemplateCore:upsert] Origin persistence failed:", originErr);
          }
        }

        // cinatra#3493 — mount and reload before this import can claim success.
        await finalizeRuntimeMount();

        if (options?.redirect !== false) {
          redirect("/agents");
        }
        return { templateId: existing.id, upserted: true };
      }
    }

    // --- Create path ---
    const newId = randomUUID();

    // cinatra#3493 — the claim (when this archive carries a package name) was
    // resolved above; the runtime files go in before the first durable write of
    // this branch.
    await ensureRuntimeMaterialized();

    await createAgentTemplate({
      id: newId,
      // cinatra#2619: the owning org, when the caller could resolve one. Omitted
      // (undefined) leaves the row ownerless exactly as before —
      // `withDeterminateInstallScope` early-returns on a missing orgId and
      // stamps nothing, so no scope is ever guessed at write time.
      // cinatra#2616 — the RECORDED claim (options.orgId when the caller
      // supplies one, else the claimant). Omitted only for a genuinely
      // organization-less import (boot seeding on an un-set-up instance).
      ...(effectiveOrgId ? { orgId: effectiveOrgId } : {}),
      name: importedName,
      description: agent.description ?? undefined,
      sourceNl: agent.sourceNl ?? "",
      compiledPlan: [] as CreateAgentTemplateInput["compiledPlan"],
      inputSchema: compiled.inputSchema as CreateAgentTemplateInput["inputSchema"],
      outputSchema: (compiled.outputSchema ?? undefined) as CreateAgentTemplateInput["outputSchema"] | undefined,
      approvalPolicy: compiled.approvalPolicy as CreateAgentTemplateInput["approvalPolicy"],
      taskSpec: effectivePrompt ?? undefined,
      packageName: effectivePackageName,
      packageVersion: effectivePackageVersion ?? undefined,
      hitlScreens: compiled.hitlScreens,
      // Thread the import actor's userId so the new
      // template row gets its creator_id populated. Falls through to NULL on
      // legacy callers (e.g. internal MCP-initiated installs that don't
      // resolve a session user).
      creatorId: options?.creatorId,
      agentDependencies:
        Object.keys(effectiveAgentDeps).length > 0 ? effectiveAgentDeps : undefined,
      type: effectiveType === "orchestrator" ? "orchestrator" : "leaf",
      status: options?.status ?? "draft",
      // cinatra#2044 GAP 2: the manifest LIFECYCLE declaration rides the fresh
      // create too, so a first install through the loader/ZIP path lands the
      // same column value a registry install does (createAgentTemplate
      // normalizes undefined to NULL — there is no prior value to preserve).
      lifecycleConfig: manifestLifecycleConfig,
      // cinatra#2498: the OAS compiler's own binding-presence result rides
      // the fresh create too, for the same reason.
      hasArtifactBindings: compiled.hasArtifactBindings,
      // cinatra#4150: so does its publishing-step declaration.
      publishingSteps: compiled.publishingSteps,
      publishRows: compiled.publishRows,
      // cinatra#3208: the executed declaration rides the fresh create too, so a
      // first install through the loader / ZIP path (dev-boot git-file scan,
      // hot-reload watcher, `cinatra setup`, the data/downloads system-agent
      // path, the UI and MCP ZIP imports) lands the same column value a registry
      // install does, and run completion resolves the declaration the run
      // executed instead of re-reading the registry.
      artifactBindings: compiled.artifactBindings
        ? serializeArtifactBindingDeclaration(compiled.artifactBindings)
        : null,
    });
    // cinatra#4264 A1b: a fresh row has no prior declaration to restore.
    if (manifestLifecycleConfig !== undefined && manifestLifecycleConfig !== null) {
      lifecycleWritten = { templateId: newId, prior: null };
    }

    const snapshotObj = {
      compiledPlan: [],
      inputSchema: compiled.inputSchema,
      taskSpec: effectivePrompt,
    };
    await createAgentVersion({
      id: randomUUID(),
      templateId: newId,
      contentHash: createHash("sha256").update(JSON.stringify(snapshotObj)).digest("hex"),
      snapshot: snapshotObj as Record<string, unknown>,
    });

    // Persist origin coordinates after successful create.
    if (effectivePackageName && options?.destination) {
      try {
        const createIdentity = readInstanceIdentity();
        const createVendorName = createIdentity
          ? ((createIdentity as { vendorName?: string; instanceNamespace?: string }).vendorName ??
             (createIdentity as { vendorName?: string; instanceNamespace?: string }).instanceNamespace)
          : undefined;
        const createScope = createVendorName ? `@${createVendorName}` : "@cinatra-ai";
        const createConfig = await resolvePublishDestination(options.destination);
        await updateAgentTemplateOrigin(effectivePackageName, {
          packageName: effectivePackageName,
          version: effectivePackageVersion ?? "0.0.0",
          destinationId: options.destination === "private"
            ? (createConfig as { destinationId?: string }).destinationId ?? null
            : null,
          scope: createScope,
          visibility: options.destination,
          registryUrl: createConfig.registryUrl,
          importedFrom: { source: "zip", updatePolicy: "manual" },
        }, claim);
      } catch (originErr) {
        console.warn("[importAgentTemplateCore:create] Origin persistence failed:", originErr);
      }
    }

    // cinatra#3493 — mount and reload before this import can claim success.
    await finalizeRuntimeMount();

    if (options?.redirect !== false) {
      redirect("/agents");
    }
    return { templateId: newId, upserted: false };
  } catch (err: unknown) {
    // cinatra#3493 — a failure anywhere after the materialize would leave the
    // runtime mount holding files no template row points at, so roll it back
    // (restoring any prior version) unless the install already committed.
    // `redirect()` raises its own control-flow error from INSIDE this block on
    // the success path, which is exactly why the guard is the commit flag and
    // not the presence of an error.
    if (materializeResult && !materializeCommitted) {
      const { rollbackMaterialize } = await import("./materialize-agent-package");
      await rollbackMaterialize(materializeResult);
      // cinatra#4264 A1b (review 1): the files are back on the previous flow,
      // so the lifecycle column this import wrote goes back with them; a
      // stored regenerate list must never outlive the flow it was checked
      // against. Only the column this import changed, under the same claim.
      // Best-effort like the rollback itself: the original error is rethrown.
      if (lifecycleWritten) {
        try {
          await updateAgentTemplate(
            lifecycleWritten.templateId,
            { lifecycleConfig: lifecycleWritten.prior },
            claim,
          );
        } catch (restoreErr) {
          console.warn(
            "[importAgentTemplateCore] could not restore the lifecycle declaration after the rollback",
            { packageName: effectivePackageName },
            restoreErr,
          );
        }
      }
    }
    if (
      err instanceof Error &&
      err.message.includes("agent_templates_package_name_idx")
    ) {
      throw new Error(
        `Package name "${effectivePackageName}" is already registered. Use a different package name or update the existing template.`,
      );
    }
    throw err;
  } finally {
    // cinatra#3493 — the staging directory the compiler read and the
    // materializer copied out of. Removed on every outcome, including the
    // `redirect()` control-flow throw.
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}
